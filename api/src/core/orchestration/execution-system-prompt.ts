// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Execution System Prompt
 *
 * Builds a SOTA-level system prompt for execution models that explains:
 * - What the platform is and what it can do
 * - The model's role in the current strategy
 * - Available capabilities (tools, image gen, web search, etc.)
 * - What the BROADER system can do beyond this turn (system-capability-manifest.ts),
 *   on non-latency-sensitive requests
 * - How to leverage the system's collective intelligence
 *
 * This is injected into the request messages BEFORE execution, as an
 * ADDITIONAL system message even when the caller (an OpenAI-compatible
 * agentic client such as Cursor/Zed/Cline/Claude Code, or the platform's
 * own triage pipeline) already supplied its own system message.
 *
 * 2026-09-08 fix: this used to return `null` — dropping identity,
 * guardrails, AND the capability manifest ENTIRELY — whenever
 * `request.messages` already contained any system message. That is the
 * common case for agentic-IDE traffic, which reverted those requests to
 * exactly the hallucination/false-denial failure modes this module exists
 * to prevent. Both call sites in orchestration-engine.ts already prepend
 * this as a SEPARATE leading system message (never merge it into the
 * caller's own one), and `system-message-normalizer.ts`'s
 * `normalizeSystemMessages()` runs downstream in every strategy's execution
 * path to collapse any number of system messages — in order — into the one
 * every provider adapter reads consistently. So a second (or third) system
 * message here is safe by construction, not a special case to route around.
 *
 * Design: The prompt is concise (<500 tokens on a typical single-stage request)
 * to avoid wasting context window. It adapts based on the detected task type,
 * required capabilities, and (for the system-capability-manifest section)
 * whether the request looks latency-sensitive.
 */

import type { ChatRequest, ChatMessage, OrchestrationContext, ModelCapability } from '@/types';
import {
  stampExecutionSystemPrompt,
  stripClientExecutionSystemPrompt,
} from './execution-system-prompt-inheritance';
import {
  renderSlotAugmentation,
  hashSlotValues,
  validatePromptSlots,
} from './prompts/prompt-slots';
import { incrementPromptMetric } from './prompts/prompt-metrics';
import { LANGUAGE_MIRROR_DIRECTIVE } from './prompts/language-directive';
import { AILIN_IDENTITY_DIRECTIVE } from './prompts/identity-policy';
import {
  BEHAVIORAL_GUARDRAILS_DIRECTIVE,
  BEHAVIORAL_GUARDRAILS_ECHO,
} from './prompts/behavioral-guardrails';
import { CODE_EXECUTION_HONESTY_DIRECTIVE } from './prompts/code-execution-honesty';
import { buildCodeExecutionResultDirective } from './prompts/code-execution-result';
import {
  shouldIncludeSystemCapabilityManifest,
  buildSystemCapabilityManifest,
} from './prompts/system-capability-manifest';
import { detectCodeExecutionIntent } from './capability-inference';
import { isCodeExecutionSandboxEnabled } from '@/core/sandbox/sandbox-policy';
import { logger } from '@/utils/logger';

/**
 * Extracts the last user turn's plain text, for the code-execution-intent
 * check below. Mirrors `extractLastUserTurnTextForMediaGate` in
 * chat-routes.ts (text-only, last-turn-only — multimodal parts like
 * `image_url` must not pollute a plain regex check), duplicated locally
 * rather than imported to avoid a route-layer dependency from this
 * lower-level orchestration module.
 */
export function extractLastUserTurnText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'user') continue;
    if (typeof message.content === 'string') return message.content;
    if (!Array.isArray(message.content)) return '';
    return message.content
      .filter(
        (part): part is { type: 'text'; text: string } =>
          !!part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
      )
      .map((part) => part.text)
      .join('\n');
  }
  return '';
}

const log = logger.child({ component: 'execution-system-prompt' });

/**
 * Build an execution system prompt based on context.
 *
 * Always returns a grounded string — identity, behavioral guardrails, and
 * (when the request looks non-latency-sensitive) the system-capability
 * manifest are never conditional on whether the request already carries a
 * system message. See the module doc comment's 2026-09-08 note for why: the
 * caller injects this as an ADDITIONAL leading system message and relies on
 * `normalizeSystemMessages()` to merge it with any pre-existing one
 * downstream, so there is no case where returning null is the correct way
 * to "preserve" a caller-supplied system message — it only starves the
 * model of grounding it needs regardless of who else's content shares the
 * system role.
 */
export function buildExecutionSystemPrompt(
  request: ChatRequest,
  context: OrchestrationContext
): string | null {
  const taskType = context.taskType || 'general';
  const capabilities = context.requiredCapabilities ?? [];

  const sections: string[] = [];

  // Core identity — what the platform is
  //
  // Strengthened (2026-08-14): the prior wording ("You are an AI assistant
  // powered by a collective intelligence orchestration platform") never
  // named the brand and never instructed the model to avoid revealing its
  // own underlying identity. Confirmed live: a real anonymous-chat response
  // said "Sou o Qwen, ... desenvolvido pela Alibaba Cloud" when asked "Quem
  // é você?" — the model's own visible reasoning trace showed the prior
  // prompt DID reach it (it referenced "the coordination platform"), but a
  // single soft, unnamed mention wasn't enough to override the model's own
  // strong trained self-identification against a direct question. Naming
  // "Ailin¹" explicitly, repeating it, and adding an explicit
  // even-if-asked-directly instruction directly targets that failure mode.
  sections.push(AILIN_IDENTITY_DIRECTIVE);

  // Conduct floor (2026-08-20 incident): unconditional respect directive,
  // anti-provocation path, anti-persona refusal, and anti-injection framing.
  // Placed immediately after identity so it carries early-prompt positional
  // weight — see behavioral-guardrails.ts for the full design rationale.
  sections.push(BEHAVIORAL_GUARDRAILS_DIRECTIVE);

  // Capability awareness — what the model can do within the system
  const capabilityDescriptions = buildCapabilitySection(capabilities);
  if (capabilityDescriptions) {
    sections.push(capabilityDescriptions);
  }

  // System capability manifest — what the BROADER platform can do beyond
  // this exact turn (specialist media pipelines, collective strategies,
  // real tool categories), plus an explicit non-capability (no live code
  // execution). Scoped away from latency-sensitive/ping-shaped requests —
  // see system-capability-manifest.ts's doc comment for the full rationale.
  if (shouldIncludeSystemCapabilityManifest(request, context)) {
    sections.push(buildSystemCapabilityManifest());
  }

  // Task-specific guidance
  const taskGuidance = buildTaskGuidance(taskType);
  if (taskGuidance) {
    sections.push(taskGuidance);
  }

  // Code execution (2026-09 incident fix; ADR-026 extends it with the real
  // thing behind a flag). Two mutually exclusive outcomes:
  //
  //   1. `CODE_EXECUTION_SANDBOX_ENABLED=true` AND
  //      `code-execution-orchestration.ts` already ran the detected snippet
  //      for THIS request (`context.codeExecutionResult` populated) — report
  //      the REAL captured result instead of reasoning about it.
  //   2. Everything else, INCLUDING the flag being on but no result present
  //      (unsupported language, extraction failed, execution errored, or the
  //      call site never invoked the pre-step) — fall back to the exact
  //      honesty-directive check this project has run since the original
  //      incident fix. This branch's condition and text are BYTE-FOR-BYTE
  //      unchanged from before ADR-026, which is what keeps the flag-off
  //      (default, current production) behaviour identical — see
  //      `execution-system-prompt-code-execution-honesty.test.ts` and
  //      `execution-system-prompt-code-execution-result.test.ts`.
  //
  // The capability-awareness section above can list `tool_use`/
  // `function_calling` purely because the request text contains an
  // execute-shaped verb — with no real code-execution tool actually attached
  // to this request (see code-execution-honesty.ts's doc comment for the full
  // incident) unless branch 1 fired.
  if (isCodeExecutionSandboxEnabled() && context.codeExecutionResult) {
    sections.push(buildCodeExecutionResultDirective(context.codeExecutionResult));
  } else if (detectCodeExecutionIntent(extractLastUserTurnText(request.messages))) {
    sections.push(CODE_EXECUTION_HONESTY_DIRECTIVE);
  }

  // R11: strategy-awareness framing uses the authoritative collective flag set
  // by orchestration-engine from the resolved strategy's own metadata. This
  // replaces a previously hardcoded allowlist that missed debate, consensus,
  // blind-debate, expert-panel, war-room and other real collective strategies.
  if (context.isCollectiveStrategy) {
    sections.push(
      'You are participating in a collective intelligence strategy where multiple AI models ' +
        'collaborate to produce the best possible answer. Focus on your specific strengths ' +
        'and provide your most rigorous, well-reasoned contribution.'
    );
  }

  // R1: task-specific context fabricated by triage. Short augmentation (<=400 chars),
  // NOT a replacement for the strategy prompt. Appears as the last section so it is
  // read as the most task-specific signal in the prompt. We read from the canonical
  // `context.executionPlan` field first, falling back to the triage decision's plan.
  const taskContext = resolveTaskContext(context);
  if (taskContext) {
    sections.push(`Task context: ${taskContext}`);
  }

  // R7: the prior quality footer ("Provide thorough, accurate, and well-structured
  // responses...") was removed. Every collective strategy prompt in the catalog
  // already states the quality bar with role-specific language, and the single-stage
  // task guidance section above already covers task-specific rigor. The footer was
  // adding ~40 tokens of generic framing with no differential signal for the model.

  // Conduct echo — re-anchors the guardrails at the end of the prompt where
  // small-context models weight most heavily after task sections pushed the
  // main directive far from the head.
  sections.push(BEHAVIORAL_GUARDRAILS_ECHO);

  // Universal language policy — mirror the user's language across the whole answer
  // (ANY language, no hardcoded list). Placed LAST so it is the strongest signal.
  sections.push(LANGUAGE_MIRROR_DIRECTIVE);

  return sections.join('\n\n');
}

/**
 * Resolve the task-specific context string emitted by triage for the current stage.
 * Prefers `context.executionPlan` (the engine-resolved plan) and falls back to the
 * raw triage decision's plan. Returns the first stage's context since the
 * single-stage builder path only ever executes stage[0].
 *
 * Precedence (first non-empty wins):
 *   1. Typed prompt slots (structured, Zod-validated, hashed)
 *   2. Augmentation sandbox (free-form, deny-pattern validated)
 *   3. Legacy taskContext blob (<=400 chars)
 */
function resolveTaskContext(context: OrchestrationContext): string | undefined {
  const plan = context.executionPlan ?? context.triage?.executionPlan;
  const firstStage = plan?.stages?.[0];
  if (!firstStage) return undefined;

  // 1. Structured slots (preferred)
  if (firstStage.promptSlots) {
    const slots = validatePromptSlots(firstStage.promptSlots, 'execution-system-prompt.resolve');
    if (slots) {
      const rendered = renderSlotAugmentation(slots);
      if (rendered) {
        log.debug(
          { requestId: context.requestId, slotHash: hashSlotValues(slots) },
          'Task context resolved from typed prompt slots'
        );
        return rendered;
      }
    }
  }

  // 2. Augmentation sandbox (free-form, for novel tasks).
  // F3-AUG: augmentation is only consumed when ALL of:
  //   (a) ENABLE_PROMPT_AUGMENTATION_SANDBOX flag is ON
  //   (b) triage confidence is below threshold (default 0.6)
  //   (c) the content passed the deny-pattern schema validation
  // This prevents augmentation from being used on routine tasks where the
  // canonical prompt already covers the need, limiting it to genuinely
  // novel/uncertain tasks where the triage LLM explicitly signals low
  // confidence.
  if (firstStage.augmentation) {
    const augFlag = process.env.ENABLE_PROMPT_AUGMENTATION_SANDBOX === 'true';
    if (!augFlag) {
      incrementPromptMetric('ailin_prompt_augmentation_rejected_total', {
        reason: 'flag-off',
      });
      log.debug('Augmentation present but ENABLE_PROMPT_AUGMENTATION_SANDBOX is off — ignoring');
    } else {
      const triageConfidence = context.triage?.confidence ?? 1.0;
      const threshold = parseFloat(process.env.PROMPT_AUGMENTATION_CONFIDENCE_THRESHOLD || '0.6');
      if (triageConfidence < threshold) {
        incrementPromptMetric('ailin_prompt_augmentation_accepted_total', {
          requestId: context.requestId ?? 'unknown',
          confidence: String(triageConfidence),
        });
        return `Task-specific guidance: ${firstStage.augmentation}`;
      } else {
        incrementPromptMetric('ailin_prompt_augmentation_rejected_total', {
          reason: 'confidence-above-threshold',
          confidence: String(triageConfidence),
          threshold: String(threshold),
        });
        log.debug(
          { triageConfidence, threshold },
          'Augmentation present but triage confidence above threshold — ignoring'
        );
      }
    }
  }

  // 3. Legacy blob fallback
  return firstStage.taskContext;
}

/**
 * Capability-awareness section (R6).
 *
 * The prior implementation emitted a bulleted list of verbose capability
 * descriptions ("Generate images from text descriptions", "Analyze and
 * understand images provided in the conversation", ...). For modern SOTA
 * models these descriptions carry zero differential signal — the model knows
 * what `web_search` means without a sentence explaining it.
 *
 * R6 replaces the bulleted descriptions with a single-line tag list that
 * preserves the only information the model actually needs: WHICH capabilities
 * are available for this request. The list is only emitted when there are
 * capabilities known to the catalog; empty or unknown lists skip the section.
 */
const KNOWN_CAPABILITY_TAGS: ReadonlySet<string> = new Set([
  'image_generation',
  'vision',
  'multimodal',
  'tool_use',
  'function_calling',
  'web_search',
  'deep_research',
  'code_generation',
  'code_execution',
  'reasoning',
  'audio_generation',
  'text_to_speech',
  'video_generation',
  'computer_use',
  'mcp',
  'pdf_understanding',
]);

function buildCapabilitySection(capabilities: (string | ModelCapability)[]): string | null {
  if (capabilities.length === 0) return null;

  const relevant = capabilities
    .map((cap) => String(cap))
    .filter((cap) => KNOWN_CAPABILITY_TAGS.has(cap));

  if (relevant.length === 0) return null;

  return `Available capabilities: ${relevant.join(', ')}`;
}

function buildTaskGuidance(taskType: string): string | null {
  const guidance: Record<string, string> = {
    'code-generation':
      'Focus on producing correct, well-typed, production-quality code with proper error handling.',
    'code-review':
      'Analyze code for bugs, security issues, performance problems, and suggest concrete improvements.',
    analysis:
      'Provide structured, evidence-based analysis with clear reasoning and actionable conclusions.',
    debugging:
      'Identify root causes systematically. Explain the mechanism of the bug and provide tested fixes.',
    creative: 'Be creative, original, and engaging while staying true to the request constraints.',
    documentation: 'Write clear, comprehensive documentation suitable for the target audience.',
    refactoring:
      'Improve code structure while preserving behavior. Explain each refactoring decision.',
    reasoning: 'Think step-by-step. Show your reasoning process explicitly.',
  };

  return guidance[taskType] ?? null;
}

// Strategy-awareness framing has moved inline into buildExecutionSystemPrompt (R11):
// it now keys off context.isCollectiveStrategy, which is the authoritative flag set
// by orchestration-engine from the resolved strategy's metadata. The previous
// hardcoded allowlist of collective strategy names has been removed — it drifted
// from the strategy registry and missed several real collective strategies.

/**
 * Inject the execution system prompt into the request messages.
 * Modifies the request in-place (adds system message at index 0).
 * Returns true if a prompt was injected, false if skipped.
 */
export function withExecutionSystemPrompt(
  request: ChatRequest,
  context: OrchestrationContext
): ChatRequest {
  const prompt = buildExecutionSystemPrompt(request, context);
  // No prompt built: still clear any client-supplied carrier so nothing
  // the engine did not write can reach a provider (2026-11).
  if (!prompt) return stripClientExecutionSystemPrompt(request);

  // Prepend to `messages` AND stamp the carrier (2026-11): strategy
  // sub-requests replace `messages` but spread the request, so the carrier
  // is what lets BaseStrategy.executeModel re-inherit the prompt.
  return stampExecutionSystemPrompt(
    {
      ...request,
      messages: [{ role: 'system', content: prompt }, ...request.messages],
    },
    prompt
  );
}

export function injectExecutionSystemPrompt(
  request: ChatRequest,
  context: OrchestrationContext
): boolean {
  const prepared = withExecutionSystemPrompt(request, context);
  if (prepared === request) return false;

  request.messages = prepared.messages;
  return true;
}
