// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Agentic Workflow Engine
 *
 * Enables autonomous, multi-step AI workflows where the system can:
 * - Plan and decompose complex tasks
 * - Execute steps autonomously
 * - Use tools and external resources
 * - Maintain context across steps
 * - Self-correct and retry on failures
 *
 * This is a key component for true Collective Intelligence,
 * going beyond simple request-response to agentic behavior.
 *
 * Architecture:
 * - Workflow: A complete task decomposed into steps
 * - Step: An individual unit of work (LLM call, tool use, etc.)
 * - Agent: The orchestration entity that executes workflows
 * - Context: Shared state across workflow steps
 */

import type { Model, OrchestrationContext } from '@/types';
import type { ProviderAdapter } from '@/providers/base/provider-adapter';
import type { ToolExecutionContext, ToolResult } from '@/services/advanced-tool-execution-service';
import { logger } from '@/utils/logger';
import { getErrorMessage } from '@/utils/type-guards';
import { safeResponseContent } from '@/core/orchestration/base-strategy';
import { workflowOrphanBranchTotal } from '@/observability/ci-metrics';
import { nanoid } from 'nanoid';
import { randomUUID } from 'node:crypto';
import { prisma } from '@/database/client';
import { getToolsBaseDir } from '@/utils/tools-workspace-guard';
import { CHAT_AUTO_EXECUTE_BLOCKED_TOOLS, isAutoRecommendable, toolRegistry } from '@/core/tools/tool-registry';

const log = logger.child({ component: 'agentic-workflow' });

/**
 * Workflow step types
 */
export type StepType =
  | 'llm_call' // Call an LLM
  | 'tool_call' // Use a tool
  | 'human_input' // Wait for human input
  | 'condition' // Conditional branching
  | 'loop' // Iterate over items
  | 'parallel' // Execute steps in parallel
  | 'sub_workflow'; // Execute nested workflow

/**
 * Workflow step definition
 */
export interface WorkflowStep {
  id: string;
  name: string;
  type: StepType;
  config: {
    model?: string;
    prompt?: string;
    tools?: Array<{
      name: string;
      description: string;
      parameters: Record<string, unknown>;
    }>;
    condition?: string; // JavaScript expression
    items?: string; // Variable name for loop items
    steps?: WorkflowStep[]; // Sub-steps for parallel/loop/sub_workflow
    humanInput?: {
      variable?: string;
      prompt?: string;
      required?: boolean;
      defaultValue?: unknown;
    };
    maxRetries?: number;
    timeout?: number;
  };
  dependencies?: string[]; // Step IDs that must complete first
}

/**
 * Workflow definition
 */
export interface WorkflowDefinition {
  id: string;
  name: string;
  description: string;
  version: string;
  steps: WorkflowStep[];
  initialContext?: Record<string, unknown>;
  maxDuration?: number; // Max execution time in ms
  maxSteps?: number; // Max steps to prevent infinite loops
  /** Set by the creation route (V3-0006 follow-up) so registered workflows resolve org-scoped only. */
  organizationId?: string;
}

/**
 * SECURITY (ci#652 follow-up — scoped admin gate for POST /v1/workflows/execute).
 *
 * ci#652 fixed a real hole: `tool_call` steps (delete_file, file_search,
 * heal_file, ...) dispatched through `executeToolStep()` below against
 * `process.cwd()`, with no gate beyond "authenticated, non-free-tier". The
 * fix required a platform admin for the ENTIRE route and sandboxed tool
 * execution under `TOOLS_BASE_DIR` (see `executeToolStep()`).
 *
 * But `/v1/workflows/execute` is publicly documented
 * (docs/reference/endpoints/*.md, openapi-spec.json) as a tenant-facing API
 * for workflows built only from `llm_call` steps, which never touch the
 * server's filesystem or shell. Gating the whole route behind platform-admin
 * broke that documented contract for every tenant who never sends a
 * `tool_call` at all.
 *
 * This function restores that contract with a FINE-GRAINED gate: it walks
 * the actual workflow definition — recursively, at ANY nesting depth,
 * including inside `parallel`, `loop`, `sub_workflow`, and any future
 * composite step type that reuses this same `config.steps` shape — and
 * returns `true` (platform admin required) only when it finds a `tool_call`
 * step naming a tool that is:
 *
 *   (a) NOT in the triage auto-recommendable set (`isAutoRecommendable()`,
 *       tool-registry.ts) — i.e. not established as safe to run unattended
 *       on the server's own filesystem/codebase, OR
 *   (b) in the dangerous-tools blocklist (`CHAT_AUTO_EXECUTE_BLOCKED_TOOLS`,
 *       tool-registry.ts, ci#653) — which wins even when (a) would have
 *       admitted it, the same precedence `isBlockedFromStrategyAutoExecution`
 *       gives it there (e.g. the vision tools, category `image`, are
 *       auto-recommendable by category but still blocklisted).
 *
 * A workflow made only of `llm_call` (or any other step type that never
 * reaches `tool_call`) never matches, so an ordinary authenticated,
 * non-free-tier tenant keeps calling the route exactly as documented. Tool
 * execution itself stays clamped to `TOOLS_BASE_DIR` regardless (ci#652 —
 * not touched by this change) for the platform-admin-only path.
 *
 * FAILS CLOSED. Anything this function cannot positively prove safe —
 * a non-object workflow/step, a `tool_call` with a missing/empty/malformed
 * `tools` array, a tool name that isn't a registered tool, or nesting deep
 * enough to look pathological/cyclic — returns `true`. It never fails open.
 *
 * Deliberately checks EVERY entry of a `tool_call` step's `tools` array, not
 * only `tools[0]` (the only one `executeToolStep()` currently ever executes)
 * — so a later change to execute more than the first declared tool can never
 * silently slip past this gate.
 *
 * Applies equally whether the route resolved the workflow from `workflowId`
 * (a previously registered definition) or from an inline `workflow` body —
 * callers should run this against the RESOLVED `WorkflowDefinition`, not
 * just the raw request body, since `/v1/workflows/create` (which registers a
 * workflow for later execution by id) is not itself platform-admin gated.
 */
const MAX_WORKFLOW_GATE_TRAVERSAL_DEPTH = 64;

export function workflowRequiresPlatformAdmin(workflowDef: unknown): boolean {
  if (workflowDef === null || typeof workflowDef !== 'object') return true; // fail closed
  const steps = (workflowDef as { steps?: unknown }).steps;
  return stepListRequiresPlatformAdmin(steps, 0);
}

function stepListRequiresPlatformAdmin(steps: unknown, depth: number): boolean {
  // Fail closed: suspiciously deep (or, were it ever possible, cyclic) nesting.
  if (depth > MAX_WORKFLOW_GATE_TRAVERSAL_DEPTH) return true;
  // Fail closed: missing/malformed step list — can't prove it's safe.
  if (!Array.isArray(steps)) return true;
  for (const step of steps) {
    if (stepRequiresPlatformAdmin(step, depth)) return true;
  }
  return false;
}

function stepRequiresPlatformAdmin(step: unknown, depth: number): boolean {
  if (step === null || typeof step !== 'object') return true; // fail closed
  const type = (step as { type?: unknown }).type;
  if (typeof type !== 'string' || type.length === 0) return true; // fail closed

  const config = (step as { config?: unknown }).config;

  if (type === 'tool_call' && toolCallStepRequiresPlatformAdmin(config)) {
    return true;
  }

  // Composite step types (`parallel`, `loop`, `sub_workflow`, and any future
  // type that reuses this shape) nest their sub-steps at `config.steps`.
  // Recurse whenever that shape is present, regardless of `type`, so a new
  // composite step type added later is covered without this function
  // needing to know its name.
  if (config !== null && typeof config === 'object') {
    const nestedSteps = (config as { steps?: unknown }).steps;
    if (nestedSteps !== undefined && stepListRequiresPlatformAdmin(nestedSteps, depth + 1)) {
      return true;
    }
  }

  return false;
}

function toolCallStepRequiresPlatformAdmin(config: unknown): boolean {
  if (config === null || typeof config !== 'object') return true; // fail closed
  const tools = (config as { tools?: unknown }).tools;
  // Fail closed: no declared tool means we cannot prove the step is safe.
  if (!Array.isArray(tools) || tools.length === 0) return true;
  return tools.some((tool) => !isToolSafeForTenantWorkflow(tool));
}

function isToolSafeForTenantWorkflow(tool: unknown): boolean {
  if (tool === null || typeof tool !== 'object') return false; // fail closed
  const name = (tool as { name?: unknown }).name;
  if (typeof name !== 'string' || name.length === 0) return false; // fail closed

  // Rule (b): the blocklist wins unconditionally, even over an
  // auto-recommendable category (mirrors isBlockedFromStrategyAutoExecution).
  if (CHAT_AUTO_EXECUTE_BLOCKED_TOOLS.has(name)) return false;

  const reg = toolRegistry.get(name);
  if (!reg) return false; // fail closed: unregistered/unknown tool name
  if (CHAT_AUTO_EXECUTE_BLOCKED_TOOLS.has(reg.name)) return false; // canonical name, in case `name` was an alias

  // Rule (a): must be established as auto-recommendable (safe to run
  // unattended on the server's own filesystem/codebase).
  return isAutoRecommendable(reg);
}

/**
 * Step execution result
 */
export interface StepResult {
  stepId: string;
  status: 'success' | 'failed' | 'skipped' | 'pending';
  output: unknown;
  error?: string;
  durationMs: number;
  cost: number;
  tokensUsed: number;
  retries: number;
}

/**
 * Workflow execution result
 */
export interface WorkflowResult {
  workflowId: string;
  status: 'completed' | 'failed' | 'cancelled' | 'timeout';
  steps: StepResult[];
  finalOutput: unknown;
  totalDuration: number;
  totalCost: number;
  totalTokens: number;
  /** Provider calls the run made (failed attempts included): 0 means nothing was spent. */
  llmCalls: number;
  context: Record<string, unknown>;
}

/**
 * Workflow execution context
 */
/**
 * Server-side ceilings for a tenant-supplied workflow (S0-04). The workflow body
 * is client-controlled, and `loop` / `parallel` / retries multiply provider
 * calls, so every dimension that multiplies spend has a ceiling the client
 * cannot raise. Each is an env override whose default is the safe value:
 *   WORKFLOW_MAX_STEPS (50)       top-level steps executed per run
 *   WORKFLOW_MAX_TOTAL_STEPS (100) every step of the definition, nested included
 *   WORKFLOW_MAX_DEPTH (4)         composite nesting
 *   WORKFLOW_MAX_PARALLEL (8)      branches of one `parallel` step
 *   WORKFLOW_MAX_LOOP_ITEMS (25)   items a `loop` may iterate
 *   WORKFLOW_MAX_RETRIES (3)       attempts per step
 *   WORKFLOW_MAX_LLM_CALLS (60)    provider calls per run, retries included
 *   WORKFLOW_MAX_DURATION_MS (300000) wall clock per run
 */
export interface WorkflowLimits {
  maxSteps: number;
  maxTotalSteps: number;
  maxDepth: number;
  maxParallel: number;
  maxLoopItems: number;
  maxRetries: number;
  maxLlmCalls: number;
  maxDurationMs: number;
}

function limitFromEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveWorkflowLimits(): WorkflowLimits {
  return {
    maxSteps: limitFromEnv('WORKFLOW_MAX_STEPS', 50),
    maxTotalSteps: limitFromEnv('WORKFLOW_MAX_TOTAL_STEPS', 100),
    maxDepth: limitFromEnv('WORKFLOW_MAX_DEPTH', 4),
    maxParallel: limitFromEnv('WORKFLOW_MAX_PARALLEL', 8),
    maxLoopItems: limitFromEnv('WORKFLOW_MAX_LOOP_ITEMS', 25),
    maxRetries: limitFromEnv('WORKFLOW_MAX_RETRIES', 3),
    maxLlmCalls: limitFromEnv('WORKFLOW_MAX_LLM_CALLS', 60),
    maxDurationMs: limitFromEnv('WORKFLOW_MAX_DURATION_MS', 300_000),
  };
}

export type WorkflowLimitCheck =
  | { ok: true; maxLlmCalls: number }
  | { ok: false; reason: string };

/**
 * Structural check of a definition against the ceilings above, plus the static
 * upper bound of provider calls it can make (`maxLlmCalls`, retries excluded;
 * it sizes the wallet hold). Fails closed on anything it cannot read.
 */
export function validateWorkflowLimits(workflow: unknown): WorkflowLimitCheck {
  const limits = resolveWorkflowLimits();
  if (workflow === null || typeof workflow !== 'object') {
    return { ok: false, reason: 'workflow must be an object' };
  }
  const steps = (workflow as { steps?: unknown }).steps;
  if (!Array.isArray(steps)) {
    return { ok: false, reason: 'workflow.steps must be an array' };
  }
  if (steps.length > limits.maxSteps) {
    return { ok: false, reason: `workflow has more than ${limits.maxSteps} top-level steps` };
  }

  let total = 0;
  let failure: string | undefined;
  const walk = (list: unknown[], depth: number): number => {
    if (failure) return 0;
    if (depth > limits.maxDepth) {
      failure = `workflow nesting is deeper than ${limits.maxDepth} levels`;
      return 0;
    }
    let calls = 0;
    for (const step of list) {
      total++;
      if (total > limits.maxTotalSteps) {
        failure = `workflow defines more than ${limits.maxTotalSteps} steps in total`;
        return 0;
      }
      if (step === null || typeof step !== 'object') {
        failure = 'every workflow step must be an object';
        return 0;
      }
      const type = (step as { type?: unknown }).type;
      const config = (step as { config?: unknown }).config;
      const nested =
        config && typeof config === 'object' ? (config as { steps?: unknown }).steps : undefined;
      if (nested !== undefined && !Array.isArray(nested)) {
        failure = 'step.config.steps must be an array';
        return 0;
      }
      const nestedList: unknown[] = Array.isArray(nested) ? nested : [];
      if (type === 'llm_call') {
        calls += 1;
      } else if (type === 'parallel') {
        if (nestedList.length > limits.maxParallel) {
          failure = `a parallel step has more than ${limits.maxParallel} branches`;
          return 0;
        }
        calls += walk(nestedList, depth + 1);
      } else if (type === 'loop') {
        calls += limits.maxLoopItems * walk(nestedList, depth + 1);
      } else if (nestedList.length > 0) {
        calls += walk(nestedList, depth + 1);
      }
    }
    return calls;
  };
  const staticCalls = walk(steps, 1);
  if (failure) return { ok: false, reason: failure };
  return { ok: true, maxLlmCalls: Math.min(staticCalls, limits.maxLlmCalls) };
}

/** Spend and call counters shared by every (sub-)context of one run. */
interface WorkflowMeter {
  costUsd: number;
  tokens: number;
  llmCalls: number;
}

interface ExecutionContext {
  workflowId: string;
  variables: Record<string, unknown>;
  stepResults: Map<string, StepResult>;
  startTime: number;
  stepsExecuted: number;
  maxSteps: number;
  maxDuration: number;
  /** Shared by reference: loop iterations copy the context, never the meter. */
  meter: WorkflowMeter;
  limits: WorkflowLimits;
  organizationId: string;
  userId?: string;
}

export interface HumanInputRequest {
  workflowExecutionId: string;
  stepId: string;
  stepName: string;
  variable: string;
  prompt?: string;
  required: boolean;
  organizationId: string;
  userId?: string;
  context: Record<string, unknown>;
}

export type HumanInputResolver = (request: HumanInputRequest) => Promise<unknown>;

/**
 * Restricted, non-executing evaluator for workflow `condition` strings.
 *
 * `condition` can come directly from an API-supplied inline workflow
 * definition (POST body — see ci-routes.ts) or from an LLM-generated
 * workflow plan (see parseWorkflowPlan below), so it must never be handed
 * to eval / new Function / vm — any of those would let a crafted condition
 * string run arbitrary JavaScript inside the API process.
 *
 * Instead this parses the small, safe expression grammar conditions
 * actually need — literals, variable lookups, property access,
 * comparisons, boolean/arithmetic operators, parentheses — and evaluates
 * it directly against the workflow's own variables. There is no
 * function-call syntax and no way to reach anything outside the
 * `variables` map, so there is no code-execution surface regardless of
 * input.
 */
type ConditionToken =
  | { kind: 'number'; value: number }
  | { kind: 'string'; value: string }
  | { kind: 'identifier'; value: string }
  | { kind: 'operator'; value: string }
  | { kind: 'punct'; value: string };

function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string') return value.trim() === '' ? 0 : Number(value);
  if (value === null) return 0;
  return NaN;
}

function toDisplayString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function valuesEqual(a: unknown, b: unknown, loose: boolean): boolean {
  if (!loose) {
    return a === b;
  }
  if (a === b) {
    return true;
  }
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a === null || a === undefined) && (b === null || b === undefined);
  }
  return toNumber(a) === toNumber(b);
}

function compareRelational(op: string, left: unknown, right: unknown): boolean {
  let comparison: number;
  if (typeof left === 'string' && typeof right === 'string') {
    comparison = left < right ? -1 : left > right ? 1 : 0;
  } else {
    const l = toNumber(left);
    const r = toNumber(right);
    if (Number.isNaN(l) || Number.isNaN(r)) {
      return false;
    }
    comparison = l < r ? -1 : l > r ? 1 : 0;
  }
  if (op === '<') return comparison < 0;
  if (op === '<=') return comparison <= 0;
  if (op === '>') return comparison > 0;
  return comparison >= 0; // '>='
}

function isUnsafePropertyName(name: string): boolean {
  return name === '__proto__' || name === 'prototype' || name === 'constructor';
}

function isPlainObjectOrArray(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readSafeProperty(target: unknown, key: string): unknown {
  if (target === null || target === undefined) {
    throw new Error(
      `Cannot read property "${key}" of ${target === null ? 'null' : 'undefined'} in condition expression`
    );
  }
  if (isUnsafePropertyName(key)) {
    return undefined;
  }
  if (typeof target === 'string') {
    return key === 'length' ? target.length : undefined;
  }
  if (isPlainObjectOrArray(target)) {
    if (Array.isArray(target) && key === 'length') {
      return target.length;
    }
    return Object.prototype.hasOwnProperty.call(target, key) ? target[key] : undefined;
  }
  return undefined;
}

function tokenizeCondition(source: string): ConditionToken[] {
  const tokens: ConditionToken[] = [];
  const isDigit = (c: string): boolean => c >= '0' && c <= '9';
  const isIdentStart = (c: string): boolean => /[A-Za-z_$]/.test(c);
  const isIdentPart = (c: string): boolean => /[A-Za-z0-9_$]/.test(c);
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i];

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      let value = '';
      i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < n) {
          const next = source[i + 1];
          if (next === 'n') value += '\n';
          else if (next === 't') value += '\t';
          else if (next === 'r') value += '\r';
          else value += next;
          i += 2;
        } else {
          value += source[i];
          i++;
        }
      }
      if (i >= n) {
        throw new Error('Unterminated string literal in condition expression');
      }
      i++; // closing quote
      tokens.push({ kind: 'string', value });
      continue;
    }

    if (isDigit(ch) || (ch === '.' && i + 1 < n && isDigit(source[i + 1]))) {
      const start = i;
      while (i < n && (isDigit(source[i]) || source[i] === '.')) {
        i++;
      }
      tokens.push({ kind: 'number', value: parseFloat(source.slice(start, i)) });
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      while (i < n && isIdentPart(source[i])) {
        i++;
      }
      tokens.push({ kind: 'identifier', value: source.slice(start, i) });
      continue;
    }

    const three = source.slice(i, i + 3);
    if (three === '===' || three === '!==') {
      tokens.push({ kind: 'operator', value: three });
      i += 3;
      continue;
    }

    const two = source.slice(i, i + 2);
    if (
      two === '==' ||
      two === '!=' ||
      two === '<=' ||
      two === '>=' ||
      two === '&&' ||
      two === '||'
    ) {
      tokens.push({ kind: 'operator', value: two });
      i += 2;
      continue;
    }

    if ('<>+-*/%!'.includes(ch)) {
      tokens.push({ kind: 'operator', value: ch });
      i++;
      continue;
    }

    if (ch === '(' || ch === ')' || ch === '.' || ch === '[' || ch === ']') {
      tokens.push({ kind: 'punct', value: ch });
      i++;
      continue;
    }

    throw new Error(`Unexpected character "${ch}" in condition expression`);
  }

  return tokens;
}

class ConditionEvaluator {
  private position = 0;

  constructor(
    private readonly tokens: ConditionToken[],
    private readonly variables: Record<string, unknown>
  ) {}

  evaluate(): unknown {
    const value = this.parseOr();
    if (this.position < this.tokens.length) {
      throw new Error('Unexpected trailing content in condition expression');
    }
    return value;
  }

  private peek(): ConditionToken | undefined {
    return this.tokens[this.position];
  }

  private takeOperator(...candidates: string[]): string | undefined {
    const token = this.peek();
    if (token && token.kind === 'operator' && candidates.includes(token.value)) {
      this.position++;
      return token.value;
    }
    return undefined;
  }

  private parseOr(): unknown {
    let left = this.parseAnd();
    let op = this.takeOperator('||');
    while (op !== undefined) {
      const right = this.parseAnd();
      left = Boolean(left) || Boolean(right);
      op = this.takeOperator('||');
    }
    return left;
  }

  private parseAnd(): unknown {
    let left = this.parseEquality();
    let op = this.takeOperator('&&');
    while (op !== undefined) {
      const right = this.parseEquality();
      left = Boolean(left) && Boolean(right);
      op = this.takeOperator('&&');
    }
    return left;
  }

  private parseEquality(): unknown {
    let left = this.parseRelational();
    let op = this.takeOperator('===', '!==', '==', '!=');
    while (op !== undefined) {
      const right = this.parseRelational();
      if (op === '===') {
        left = valuesEqual(left, right, false);
      } else if (op === '==') {
        left = valuesEqual(left, right, true);
      } else if (op === '!==') {
        left = !valuesEqual(left, right, false);
      } else {
        left = !valuesEqual(left, right, true);
      }
      op = this.takeOperator('===', '!==', '==', '!=');
    }
    return left;
  }

  private parseRelational(): unknown {
    let left = this.parseAdditive();
    let op = this.takeOperator('<', '<=', '>', '>=');
    while (op !== undefined) {
      const right = this.parseAdditive();
      left = compareRelational(op, left, right);
      op = this.takeOperator('<', '<=', '>', '>=');
    }
    return left;
  }

  private parseAdditive(): unknown {
    let left = this.parseMultiplicative();
    let op = this.takeOperator('+', '-');
    while (op !== undefined) {
      const right = this.parseMultiplicative();
      if (op === '+') {
        left =
          typeof left === 'string' || typeof right === 'string'
            ? toDisplayString(left) + toDisplayString(right)
            : toNumber(left) + toNumber(right);
      } else {
        left = toNumber(left) - toNumber(right);
      }
      op = this.takeOperator('+', '-');
    }
    return left;
  }

  private parseMultiplicative(): unknown {
    let left = this.parseUnary();
    let op = this.takeOperator('*', '/', '%');
    while (op !== undefined) {
      const right = this.parseUnary();
      const l = toNumber(left);
      const r = toNumber(right);
      if (op === '*') left = l * r;
      else if (op === '/') left = l / r;
      else left = l % r;
      op = this.takeOperator('*', '/', '%');
    }
    return left;
  }

  private parseUnary(): unknown {
    if (this.takeOperator('!') !== undefined) {
      return !this.parseUnary();
    }
    if (this.takeOperator('-') !== undefined) {
      return -toNumber(this.parseUnary());
    }
    if (this.takeOperator('+') !== undefined) {
      return toNumber(this.parseUnary());
    }
    return this.parsePostfix();
  }

  private parsePostfix(): unknown {
    let value = this.parsePrimary();
    for (;;) {
      const token = this.peek();
      if (token && token.kind === 'punct' && token.value === '.') {
        this.position++;
        const propertyToken = this.peek();
        if (!propertyToken || propertyToken.kind !== 'identifier') {
          throw new Error('Expected property name after "." in condition expression');
        }
        this.position++;
        value = readSafeProperty(value, propertyToken.value);
        continue;
      }
      if (token && token.kind === 'punct' && token.value === '[') {
        this.position++;
        const key = this.parseOr();
        const closeToken = this.peek();
        if (!closeToken || closeToken.kind !== 'punct' || closeToken.value !== ']') {
          throw new Error('Expected "]" in condition expression');
        }
        this.position++;
        value = readSafeProperty(value, toDisplayString(key));
        continue;
      }
      break;
    }
    return value;
  }

  private parsePrimary(): unknown {
    const token = this.peek();
    if (!token) {
      throw new Error('Unexpected end of condition expression');
    }

    if (token.kind === 'number') {
      this.position++;
      return token.value;
    }

    if (token.kind === 'string') {
      this.position++;
      return token.value;
    }

    if (token.kind === 'punct' && token.value === '(') {
      this.position++;
      const value = this.parseOr();
      const closeToken = this.peek();
      if (!closeToken || closeToken.kind !== 'punct' || closeToken.value !== ')') {
        throw new Error('Expected ")" in condition expression');
      }
      this.position++;
      return value;
    }

    if (token.kind === 'identifier') {
      this.position++;
      if (token.value === 'true') return true;
      if (token.value === 'false') return false;
      if (token.value === 'null') return null;
      if (token.value === 'undefined') return undefined;
      return this.lookupVariable(token.value);
    }

    throw new Error(`Unexpected token in condition expression: "${token.value}"`);
  }

  private lookupVariable(name: string): unknown {
    if (isUnsafePropertyName(name)) {
      return undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(this.variables, name)) {
      throw new Error(`Unknown variable "${name}" in condition expression`);
    }
    return this.variables[name];
  }
}

/**
 * Evaluate a workflow `condition` string against the current execution
 * variables without ever executing it as code (see ConditionEvaluator).
 */
function evaluateWorkflowCondition(
  expression: string,
  variables: Record<string, unknown>
): unknown {
  const tokens = tokenizeCondition(expression);
  if (tokens.length === 0) {
    return false;
  }
  return new ConditionEvaluator(tokens, variables).evaluate();
}

/**
 * Agentic Workflow Engine
 */
export class AgenticWorkflowEngine {
  private activeWorkflows: Map<string, ExecutionContext> = new Map();
  private registeredWorkflows: Map<string, WorkflowDefinition> = new Map();
  private humanInputResolver: HumanInputResolver | null = null;

  /**
   * Configure async resolver for human input steps.
   * Resolver can be wired to queue/UI/webhook without changing workflow definitions.
   */
  setHumanInputResolver(resolver: HumanInputResolver | null): void {
    this.humanInputResolver = resolver;
  }

  /**
   * Register a reusable workflow definition
   */
  registerWorkflow(workflow: WorkflowDefinition): void {
    this.registeredWorkflows.set(workflow.id, workflow);
    log.info({ workflowId: workflow.id, name: workflow.name }, 'Workflow registered');
  }

  /**
   * Get registered workflow by ID
   */
  getWorkflow(workflowId: string): WorkflowDefinition | undefined {
    return this.registeredWorkflows.get(workflowId);
  }

  /**
   * Create a new workflow from a natural language task description
   */
  async createWorkflowFromTask(params: {
    task: string;
    context: OrchestrationContext;
    availableTools?: Array<{ name: string; description: string }>;
  }): Promise<WorkflowDefinition> {
    const { task, context: _context, availableTools } = params;

    log.info({ task: task.substring(0, 100) }, 'Creating workflow from task');

    // Use LLM to plan the workflow
    const planningPrompt = this.buildPlanningPrompt(task, availableTools);

    const { getProviderRegistry } = await import('@/providers/provider-registry.js');
    const registry = getProviderRegistry();
    const allModels = await registry.getAllModels();

    // Select planning model (high quality). V3-0010 fix: the catalog's
    // default-quality regime pins entries into the ~0.80–0.825 band, so the
    // old `quality >= 0.85` filter matched NOTHING and made
    // /v1/workflows/create a structural 503. The bar stays preferred; when
    // empty we degrade deterministically to the best-quality catalog models
    // instead of hard-failing, and walk the pool until findModel resolves an
    // operational adapter (the top-quality id may only exist under dead
    // providers — same pattern as the planner failover in agentic-strategy).
    const PLANNING_QUALITY_BAR = 0.85;
    const byQualityDesc = (a: Model, b: Model): number =>
      (b.performance?.quality ?? 0) - (a.performance?.quality ?? 0) ||
      a.id.localeCompare(b.id);

    const aboveBar = allModels
      .filter((m) => (m.performance?.quality ?? 0) >= PLANNING_QUALITY_BAR)
      .sort(byQualityDesc);
    const degradedPool = aboveBar.length === 0;
    const pool = degradedPool
      ? allModels.filter((m) => typeof m.performance?.quality === 'number').sort(byQualityDesc)
      : aboveBar;
    if (degradedPool && pool.length > 0) {
      log.warn(
        { candidates: pool.length, topQuality: pool[0].performance?.quality },
        'Workflow planner: no model above the 0.85 quality bar — degrading to best catalog quality'
      );
    }

    if (pool.length === 0) {
      throw new Error('No suitable model for workflow planning');
    }

    let planningModel: Model | undefined;
    let result: { model: Model; adapter: ProviderAdapter } | null = null;
    const maxAttempts = Math.min(pool.length, 10);
    for (let i = 0; i < maxAttempts; i++) {
      planningModel = pool[i];
      result = await registry.findModel(planningModel.id);
      if (result) break;
      log.warn(
        { modelId: planningModel.id, rank: i },
        'Workflow planner: candidate has no operational adapter, walking pool'
      );
    }
    if (!result || !planningModel) {
      throw new Error('Planning model not found');
    }

    const planResponse = await result.adapter.chatCompletion({
      model: planningModel.id,
      messages: [
        {
          role: 'system',
          content: `You are an expert workflow planner. Decompose tasks into clear, executable steps.
Output ONLY valid JSON.`,
        },
        {
          role: 'user',
          content: planningPrompt,
        },
      ],
      temperature: 0.3,
      max_tokens: 2000,
    });

    const planContentStr = safeResponseContent(planResponse);

    return this.parseWorkflowPlan(planContentStr, task);
  }

  /**
   * Execute a workflow
   */
  async execute(params: {
    workflow: WorkflowDefinition;
    input?: Record<string, unknown>;
    organizationId: string;
    userId?: string;
  }): Promise<WorkflowResult> {
    const { workflow, input, organizationId, userId } = params;

    // The checkpoint row's id column is a UUID: a `wf_<nanoid>` id made every
    // checkpoint INSERT fail on the cast, and the failure was only logged.
    const executionId = randomUUID();
    const startTime = Date.now();

    log.info(
      {
        executionId,
        workflowId: workflow.id,
        stepCount: workflow.steps.length,
      },
      'Starting workflow execution'
    );

    // Initialize execution context. The definition is client-controlled: its own
    // maxSteps/maxDuration can only LOWER the server ceilings, never raise them.
    const limits = resolveWorkflowLimits();
    const context: ExecutionContext = {
      workflowId: executionId,
      variables: {
        ...workflow.initialContext,
        ...input,
        _workflowId: executionId,
        _startTime: startTime,
      },
      stepResults: new Map(),
      startTime,
      stepsExecuted: 0,
      maxSteps: Math.min(workflow.maxSteps || limits.maxSteps, limits.maxSteps),
      maxDuration: Math.min(workflow.maxDuration || limits.maxDurationMs, limits.maxDurationMs),
      meter: { costUsd: 0, tokens: 0, llmCalls: 0 },
      limits,
      organizationId,
      userId,
    };

    this.activeWorkflows.set(executionId, context);

    const stepResults: StepResult[] = [];
    let status: WorkflowResult['status'] = 'completed';
    let finalOutput: unknown = null;

    try {
      // Execute steps in order, respecting dependencies
      for (const step of workflow.steps) {
        // Check execution limits
        if (context.stepsExecuted >= context.maxSteps) {
          status = 'failed';
          log.warn({ executionId }, 'Workflow max steps exceeded');
          break;
        }

        if (Date.now() - startTime > context.maxDuration) {
          status = 'timeout';
          log.warn({ executionId }, 'Workflow timeout');
          break;
        }

        // Check dependencies
        if (step.dependencies && step.dependencies.length > 0) {
          const allDepsComplete = step.dependencies.every((depId) => {
            const depResult = context.stepResults.get(depId);
            return depResult && depResult.status === 'success';
          });

          if (!allDepsComplete) {
            stepResults.push({
              stepId: step.id,
              status: 'skipped',
              output: null,
              error: 'Dependencies not met',
              durationMs: 0,
              cost: 0,
              tokensUsed: 0,
              retries: 0,
            });
            continue;
          }
        }

        // Execute step
        const stepResult = await this.executeStep(step, context);
        stepResults.push(stepResult);
        context.stepResults.set(step.id, stepResult);
        context.stepsExecuted++;

        // Update context with step output
        context.variables[`${step.id}_output`] = stepResult.output;

        // Checkpoint: persist state to DB after each step. Awaited so the row
        // exists, in step order, before the final status is written; a failure
        // is logged and never fails work the providers already delivered.
        try {
          await this.checkpoint(executionId, workflow, context, stepResults);
        } catch (err) {
          log.warn({ error: getErrorMessage(err), executionId }, 'Workflow checkpoint failed');
        }

        if (stepResult.status === 'failed') {
          status = 'failed';
          break;
        }

        // Last successful step output becomes final output
        finalOutput = stepResult.output;
      }
    } catch (error) {
      status = 'failed';
      log.error({ executionId, error: getErrorMessage(error) }, 'Workflow execution failed');
    } finally {
      this.activeWorkflows.delete(executionId);
    }

    const result: WorkflowResult = {
      workflowId: executionId,
      status,
      steps: stepResults,
      finalOutput,
      totalDuration: Date.now() - startTime,
      // The meter, not the per-step sum: it also counts provider calls made by
      // attempts that failed, which the platform paid for all the same.
      totalCost: context.meter.costUsd,
      totalTokens: context.meter.tokens,
      llmCalls: context.meter.llmCalls,
      context: context.variables,
    };

    log.info(
      {
        executionId,
        status,
        duration: result.totalDuration,
        cost: result.totalCost,
        steps: stepResults.length,
      },
      'Workflow execution completed'
    );

    // Finalize checkpoint in DB (never throws)
    await this.finalizeCheckpoint(executionId, status);

    return result;
  }

  /**
   * Cancel an active workflow
   */
  cancelWorkflow(executionId: string): boolean {
    const context = this.activeWorkflows.get(executionId);
    if (context) {
      this.activeWorkflows.delete(executionId);
      log.info({ executionId }, 'Workflow cancelled');
      return true;
    }
    return false;
  }

  /**
   * Get active workflow status
   */
  getWorkflowStatus(executionId: string): {
    active: boolean;
    stepsExecuted: number;
    elapsed: number;
  } | null {
    const context = this.activeWorkflows.get(executionId);
    if (!context) return null;

    return {
      active: true,
      stepsExecuted: context.stepsExecuted,
      elapsed: Date.now() - context.startTime,
    };
  }

  /**
   * Execute a single workflow step
   */
  private async executeStep(step: WorkflowStep, context: ExecutionContext): Promise<StepResult> {
    const startTime = Date.now();
    let retries = 0;
    const maxRetries = Math.min(
      Math.max(1, Math.floor(step.config.maxRetries || 3)),
      context.limits.maxRetries
    );
    const meterBefore = { costUsd: context.meter.costUsd, tokens: context.meter.tokens };
    const spent = (): { cost: number; tokensUsed: number } => ({
      cost: context.meter.costUsd - meterBefore.costUsd,
      tokensUsed: context.meter.tokens - meterBefore.tokens,
    });

    while (retries < maxRetries) {
      try {
        const output = await this.executeStepInternal(step, context);

        return {
          stepId: step.id,
          status: 'success',
          output,
          durationMs: Date.now() - startTime,
          ...spent(),
          retries,
        };
      } catch (error) {
        retries++;
        log.warn(
          {
            stepId: step.id,
            retry: retries,
            error: getErrorMessage(error),
          },
          'Step execution failed, retrying'
        );

        if (retries >= maxRetries) {
          return {
            stepId: step.id,
            status: 'failed',
            output: null,
            error: getErrorMessage(error),
            durationMs: Date.now() - startTime,
            ...spent(),
            retries,
          };
        }

        // Wait before retry (exponential backoff)
        await new Promise((resolve) => setTimeout(resolve, 1000 * retries));
      }
    }

    // Should never reach here
    return {
      stepId: step.id,
      status: 'failed',
      output: null,
      error: 'Max retries exceeded',
      durationMs: Date.now() - startTime,
      ...spent(),
      retries,
    };
  }

  /**
   * Execute step based on type
   */
  private async executeStepInternal(
    step: WorkflowStep,
    context: ExecutionContext,
    signal?: AbortSignal
  ): Promise<unknown> {
    switch (step.type) {
      case 'llm_call':
        return this.executeLLMStep(step, context, signal);

      case 'tool_call':
        return this.executeToolStep(step, context);

      case 'condition':
        return this.executeConditionStep(step, context);

      case 'loop':
        return this.executeLoopStep(step, context);

      case 'parallel':
        return this.executeParallelStep(step, context, signal);

      case 'sub_workflow':
        return this.executeSubWorkflow(step, context);

      case 'human_input':
        return this.executeHumanInputStep(step, context);

      default:
        throw new Error(`Unknown step type: ${step.type}`);
    }
  }

  private async executeHumanInputStep(
    step: WorkflowStep,
    context: ExecutionContext
  ): Promise<{
    variable: string;
    value: unknown;
    source: 'context' | 'resolver' | 'default' | 'optional_empty';
    prompt?: string;
  }> {
    const humanInputConfig = step.config.humanInput || {};
    const variable =
      typeof humanInputConfig.variable === 'string' && humanInputConfig.variable.trim().length > 0
        ? humanInputConfig.variable.trim()
        : `${step.id}_input`;
    const templatePrompt =
      typeof humanInputConfig.prompt === 'string'
        ? humanInputConfig.prompt
        : typeof step.config.prompt === 'string'
          ? step.config.prompt
          : '';
    const prompt =
      templatePrompt.trim().length > 0
        ? this.interpolateTemplate(templatePrompt, context.variables)
        : undefined;
    const required = humanInputConfig.required !== false;

    const existingValue = context.variables[variable];
    if (existingValue !== undefined && existingValue !== null) {
      return {
        variable,
        value: existingValue,
        source: 'context',
        prompt,
      };
    }

    if (this.humanInputResolver) {
      const resolvedValue = await this.humanInputResolver({
        workflowExecutionId: context.workflowId,
        stepId: step.id,
        stepName: step.name,
        variable,
        prompt,
        required,
        organizationId: context.organizationId,
        userId: context.userId,
        context: { ...context.variables },
      });

      if (resolvedValue !== undefined && resolvedValue !== null) {
        context.variables[variable] = resolvedValue;
        return {
          variable,
          value: resolvedValue,
          source: 'resolver',
          prompt,
        };
      }
    }

    if (humanInputConfig.defaultValue !== undefined) {
      context.variables[variable] = humanInputConfig.defaultValue;
      return {
        variable,
        value: humanInputConfig.defaultValue,
        source: 'default',
        prompt,
      };
    }

    if (!required) {
      context.variables[variable] = null;
      return {
        variable,
        value: null,
        source: 'optional_empty',
        prompt,
      };
    }

    throw new Error(
      `Human input required for step '${step.id}' (variable '${variable}') but no resolver/context/default provided`
    );
  }

  /**
   * Execute LLM call step
   */
  private async executeLLMStep(
    step: WorkflowStep,
    context: ExecutionContext,
    signal?: AbortSignal
  ): Promise<string> {
    // Budgets are checked BEFORE the provider is called: loop x parallel x retry
    // multiplies calls dynamically, so the static structure check is not enough.
    if (context.meter.llmCalls >= context.limits.maxLlmCalls) {
      throw new Error(`Workflow exceeded its budget of ${context.limits.maxLlmCalls} model calls`);
    }
    if (Date.now() - context.startTime > context.maxDuration) {
      throw new Error('Workflow exceeded its maximum duration');
    }

    const { getProviderRegistry } = await import('@/providers/provider-registry.js');
    const registry = getProviderRegistry();

    const modelId = step.config.model || 'auto';
    const prompt = this.interpolateTemplate(step.config.prompt || '', context.variables);

    // Find model
    const allModels = await registry.getAllModels();
    const model =
      modelId === 'auto'
        ? allModels.find((m) => m.performance?.quality >= 0.8)
        : allModels.find((m) => m.id === modelId || m.name === modelId);

    if (!model) {
      throw new Error(`Model ${modelId} not found`);
    }

    const result = await registry.findModel(model.id);
    if (!result) {
      throw new Error(`Model ${model.id} not in registry`);
    }

    // Counted before the await: a call that fails after the provider accepted it
    // was still paid for, and it must still use up the run's budget.
    context.meter.llmCalls += 1;
    const response = await result.adapter.chatCompletion(
      {
        model: model.id,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.7,
        max_tokens: 2000,
      },
      { signal }
    );

    const promptTokens = response.usage?.prompt_tokens ?? 0;
    const completionTokens = response.usage?.completion_tokens ?? 0;
    context.meter.tokens += response.usage?.total_tokens ?? promptTokens + completionTokens;
    try {
      const callCost = result.adapter.calculateCost(model, promptTokens, completionTokens);
      context.meter.costUsd += Number.isFinite(callCost) && callCost > 0 ? callCost : 0;
    } catch (error) {
      // A pricing failure must not fail work the provider already delivered; the
      // tokens above still let the settlement price the call at the base tier.
      log.warn({ stepId: step.id, error: getErrorMessage(error) }, 'Workflow step cost not priced');
    }

    return safeResponseContent(response);
  }

  /**
   * Execute tool call step
   */
  private async executeToolStep(step: WorkflowStep, context: ExecutionContext): Promise<unknown> {
    const tools = step.config.tools || [];

    if (tools.length === 0) {
      log.warn({ stepId: step.id }, 'Tool step has no tools configured');
      return { toolResult: null, error: 'No tools configured for step' };
    }

    // Execute first tool (for now, execute tools sequentially if multiple)
    const tool = tools[0];
    const toolCallId = `tool-${step.id}-${nanoid(8)}`;

    log.info({ stepId: step.id, toolName: tool.name, toolCallId }, 'Executing tool step');

    try {
      // Create tool execution context
      const toolContext: ToolExecutionContext = {
        // SECURITY: was `process.cwd()` — the SAME clamped, operator-configured
        // sandbox root the /v1/tools/* direct-call routes already enforce (see
        // routes/tools/tools-routes.ts's createContext()/getToolsBaseDir()),
        // not the raw process working directory.
        workingDirectory: getToolsBaseDir(),
        timeout: step.config.timeout || 30000,
        log: log.child({ toolName: tool.name, toolCallId }),
        organizationId: context.organizationId,
        userId: context.userId,
      };

      // Substitute variables in parameters
      const resolvedParams = this.substituteVariables(tool.parameters || {}, context.variables);

      // SECURITY (single-decision-point refactor, follow-up to ci#652/#653):
      // this used to import advanced-tool-execution-service's executors
      // directly and switch on `tool.name` by hand — a call-site PARALLEL to
      // chat-request-processor.ts's executeRealTool, base-strategy.ts's
      // executeModelWithTools and strategy-tool-executor.ts's
      // executeToolForStrategy, none of which it went through. It ran
      // whatever it imported, with no `safeForStrategies` check at all, and
      // an unknown tool name silently fell through to a "not supported"
      // result instead of being refused outright. It was only ever safe in
      // practice because the ROUTE gates the entire request behind
      // `workflowRequiresPlatformAdmin()` above — a future caller of
      // `AgenticWorkflowEngine.execute()` that omits that gate would have
      // reopened the hole with no protection left in this function.
      //
      // Routing through the SAME central registry every other tool-calling
      // call site uses closes that: an unregistered/unknown tool name and a
      // tool registered `safeForStrategies: false` are now both refused by
      // `executeForStrategy()` itself, not by whichever caller remembered to
      // ask first.
      //
      // KNOWN BEHAVIOR CHANGE (documented in the PR, not silently patched
      // over): `delete_file` is registered `safeForStrategies: false`
      // (chat-request-processor.ts's registerToolsInRegistry), so it is now
      // refused here too — including for the platform-admin-gated
      // `/v1/workflows/execute` path, which previously could reach
      // `executeDeleteFileTool` directly. The registry has no notion of
      // "blocked for tenants but allowed for platform admins": the single
      // existing bypass in this codebase
      // (`executeQuorumApprovedToolForStrategy`, strategy-tool-executor.ts)
      // is a narrow, caller-verified exception for the quorum mechanism, and
      // `ExecutionContext` here carries no admin/authorization signal to
      // condition an equivalent bypass on. Threading one through from the
      // route is a real architecture decision left for a follow-up, not
      // decided unilaterally in this refactor. A platform admin who needs to
      // delete a file should use `/v1/tools/*` (tools-routes.ts) directly.
      const toolResult: ToolResult = await toolRegistry.executeForStrategy(
        tool.name,
        resolvedParams,
        toolCallId,
        toolContext
      );

      if (!toolResult.success) {
        log.error(
          { stepId: step.id, toolName: tool.name, error: toolResult.error },
          'Tool execution failed'
        );
        throw new Error(toolResult.error || 'Tool execution failed');
      }

      // Store result in context for use in subsequent steps
      context.variables[`${step.name}_result`] = toolResult.output;
      context.variables[`${tool.name}_result`] = toolResult.output;

      log.info(
        { stepId: step.id, toolName: tool.name, success: toolResult.success },
        'Tool step executed successfully'
      );

      return {
        toolName: tool.name,
        toolCallId,
        success: toolResult.success,
        output: toolResult.output,
        metadata: toolResult.metadata,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      log.error(
        { stepId: step.id, toolName: tool.name, error: errorMessage },
        'Tool execution failed'
      );

      // Store error in context
      context.variables[`${step.name}_error`] = errorMessage;
      context.variables[`${tool.name}_error`] = errorMessage;

      throw error;
    }
  }

  /**
   * Substitute variables in parameters using {{variable}} syntax
   */
  private substituteVariables(
    params: Record<string, unknown>,
    variables: Record<string, unknown>
  ): Record<string, unknown> {
    const result: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(params)) {
      if (typeof value === 'string') {
        // Replace {{variable}} syntax — explicit replacer signature so the
        // callback args don't widen to `any` (String.prototype.replace types
        // the replacer with `...args: any[]` for back-compat).
        result[key] = value.replace(/\{\{(\w+)\}\}/g, (match: string, varName: string) => {
          return variables[varName] !== undefined ? String(variables[varName]) : match;
        });
      } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        // Recursively substitute in nested objects
        result[key] = this.substituteVariables(value as Record<string, unknown>, variables);
      } else {
        result[key] = value;
      }
    }

    return result;
  }

  /**
   * Execute condition step
   */
  private async executeConditionStep(
    step: WorkflowStep,
    context: ExecutionContext
  ): Promise<boolean> {
    const condition = step.config.condition || 'true';

    try {
      // Evaluate the condition with a restricted, non-executing expression
      // parser (ConditionEvaluator, above) instead of eval/new Function/vm —
      // `condition` may originate from an API-supplied workflow definition
      // or an LLM-generated plan, so it must never run as actual code.
      return Boolean(evaluateWorkflowCondition(condition, context.variables));
    } catch (error) {
      log.warn(
        { stepId: step.id, condition, error: getErrorMessage(error) },
        'Condition evaluation failed'
      );
      return false;
    }
  }

  /**
   * Execute loop step
   */
  private async executeLoopStep(step: WorkflowStep, context: ExecutionContext): Promise<unknown[]> {
    const itemsVar = step.config.items || '';
    const itemsValue = context.variables[itemsVar];

    // Type guard: ensure items is an array
    const items: unknown[] = Array.isArray(itemsValue) ? itemsValue : [];
    if (items.length > context.limits.maxLoopItems) {
      throw new Error(
        `Loop step '${step.id}' has ${items.length} items; the maximum is ${context.limits.maxLoopItems}`
      );
    }
    const results: unknown[] = [];

    for (const item of items) {
      // Execute sub-steps with item in context
      const itemContext = { ...context, variables: { ...context.variables, _item: item } };

      for (const subStep of step.config.steps || []) {
        const result = await this.executeStepInternal(subStep, itemContext);
        results.push(result);
      }
    }

    return results;
  }

  /**
   * Execute parallel step
   *
   * ci#937: a bare Promise.all rejects on the first branch failure but the
   * siblings keep running server-side — invisible in the run result, and
   * executeStep's retry re-spawns the whole fan-out each attempt on top of
   * the orphans still in flight. Each attempt therefore owns an
   * AbortController: the first branch rejection aborts it (LLM adapters
   * honor the signal via fetch), the abort is counted/logged, and the step
   * still fails with the FIRST branch's error so the retry/backoff contract
   * is unchanged. A parent signal (an enclosing parallel step today, the
   * V3-0006 durable-run cancel when this engine gets wired to it) aborts
   * this controller as well.
   */
  private async executeParallelStep(
    step: WorkflowStep,
    context: ExecutionContext,
    signal?: AbortSignal
  ): Promise<unknown[]> {
    const subSteps = step.config.steps || [];
    if (subSteps.length > context.limits.maxParallel) {
      throw new Error(
        `Parallel step '${step.id}' has ${subSteps.length} branches; the maximum is ${context.limits.maxParallel}`
      );
    }

    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
      const firstFailure: { stepId: string; error: unknown; recorded: boolean } = {
        stepId: '',
        error: null,
        recorded: false,
      };
      const inFlight = new Set<Promise<unknown>>();

      const tracked = subSteps.map((subStep) => {
        const p = this.executeStepInternal(subStep, context, controller.signal);
        inFlight.add(p);
        void p.catch((error) => {
          if (firstFailure.recorded) return;
          firstFailure.recorded = true;
          firstFailure.error = error;
          firstFailure.stepId = subStep.id;
          const orphaned = Math.max(inFlight.size - 1, 0);
          log.warn(
            {
              stepId: step.id,
              failedBranch: subStep.id,
              siblingsInFlight: orphaned,
              error: getErrorMessage(error),
            },
            'Parallel branch failed — aborting in-flight siblings'
          );
          workflowOrphanBranchTotal.inc({ step_id: step.id }, orphaned);
          controller.abort();
        });
        return p.finally(() => inFlight.delete(p));
      });

      let results: unknown[];
      try {
        results = await Promise.all(tracked);
      } catch {
        // A branch rejected — rethrown below as the FIRST failure so the
        // reported error is deterministic, not whichever rejection
        // Promise.all happened to surface first.
        results = [];
      }

      if (firstFailure.recorded) {
        throw firstFailure.error;
      }

      return results;
    } finally {
      signal?.removeEventListener('abort', onParentAbort);
    }
  }

  /**
   * Execute sub-workflow
   */
  private async executeSubWorkflow(
    step: WorkflowStep,
    context: ExecutionContext
  ): Promise<unknown> {
    const subSteps = step.config.steps || [];
    const results: unknown[] = [];

    for (const subStep of subSteps) {
      const result = await this.executeStepInternal(subStep, context);
      results.push(result);
    }

    return results[results.length - 1];
  }

  /**
   * Build planning prompt for workflow generation
   */
  private buildPlanningPrompt(
    task: string,
    tools?: Array<{ name: string; description: string }>
  ): string {
    let prompt = `Create a detailed workflow plan for the following task:

TASK: ${task}

`;

    if (tools && tools.length > 0) {
      prompt += `AVAILABLE TOOLS:\n`;
      for (const tool of tools) {
        prompt += `- ${tool.name}: ${tool.description}\n`;
      }
      prompt += '\n';
    }

    prompt += `Create a workflow with clear steps. Output JSON in this format:
{
  "name": "Workflow name",
  "description": "Brief description",
  "steps": [
    {
      "id": "step_1",
      "name": "Step name",
      "type": "llm_call|tool_call|condition|loop|parallel",
      "config": {
        "prompt": "For LLM calls",
        "tools": ["For tool calls"],
        "condition": "For conditions"
      },
      "dependencies": ["step_ids that must complete first"]
    }
  ]
}

Keep the workflow focused and efficient. Use 3-7 steps.`;

    return prompt;
  }

  /**
   * Parse workflow plan from LLM response
   */
  private parseWorkflowPlan(content: string, task: string): WorkflowDefinition {
    try {
      // Extract JSON from response
      let jsonStr = content;
      const jsonMatch = content.match(/```(?:json)?\s*([\s\S]*?)```/);
      if (jsonMatch) {
        jsonStr = jsonMatch[1];
      }

      const jsonObjectMatch = jsonStr.match(/\{[\s\S]*\}/);
      if (jsonObjectMatch) {
        jsonStr = jsonObjectMatch[0];
      }

      // JSON.parse returns `unknown` — narrow each accessed field structurally
      // so we only forward fields we can prove are well-typed.
      const parsed: unknown = JSON.parse(jsonStr);
      const parsedObj: { name?: unknown; description?: unknown; steps?: unknown } =
        typeof parsed === 'object' && parsed !== null
          ? (parsed as { name?: unknown; description?: unknown; steps?: unknown })
          : {};
      const parsedName = typeof parsedObj.name === 'string' ? parsedObj.name : 'Generated Workflow';
      const parsedDesc =
        typeof parsedObj.description === 'string' ? parsedObj.description : task.substring(0, 100);
      const parsedSteps: unknown[] = Array.isArray(parsedObj.steps) ? parsedObj.steps : [];

      const workflow: WorkflowDefinition = {
        id: `wf_def_${nanoid(12)}`,
        name: parsedName,
        description: parsedDesc,
        version: '1.0.0',
        steps: parsedSteps.map((rawStep, index): WorkflowDefinition['steps'][number] => {
          const step: Record<string, unknown> =
            typeof rawStep === 'object' && rawStep !== null
              ? (rawStep as Record<string, unknown>)
              : {};
          return {
            id: typeof step.id === 'string' ? step.id : `step_${index + 1}`,
            name: typeof step.name === 'string' ? step.name : `Step ${index + 1}`,
            type:
              typeof step.type === 'string'
                ? (step.type as WorkflowDefinition['steps'][number]['type'])
                : 'llm_call',
            config:
              typeof step.config === 'object' && step.config !== null
                ? (step.config as Record<string, unknown>)
                : {},
            dependencies: Array.isArray(step.dependencies)
              ? step.dependencies.filter((dep): dep is string => typeof dep === 'string')
              : [],
          };
        }),
      };

      return workflow;
    } catch (error) {
      log.warn({ error: getErrorMessage(error) }, 'Failed to parse workflow plan, using default');

      // Return simple single-step workflow as fallback
      return {
        id: `wf_def_${nanoid(12)}`,
        name: 'Simple Task Workflow',
        description: task.substring(0, 100),
        version: '1.0.0',
        steps: [
          {
            id: 'main',
            name: 'Execute Task',
            type: 'llm_call',
            config: {
              prompt: task,
            },
          },
        ],
      };
    }
  }

  /**
   * Interpolate template string with context variables
   */
  private interpolateTemplate(template: string, variables: Record<string, unknown>): string {
    return template.replace(/\{\{(\w+)\}\}/g, (_match: string, key: string) => {
      const value = variables[key];
      return value !== undefined ? String(value) : `{{${key}}}`;
    });
  }

  /**
   * Checkpoint workflow state to DB for crash recovery.
   * Non-blocking — failures are logged but don't interrupt execution.
   */
  private async checkpoint(
    executionId: string,
    workflow: WorkflowDefinition,
    context: ExecutionContext,
    stepResults: StepResult[]
  ): Promise<void> {
    const serializedResults = stepResults.map((r) => ({
      stepId: r.stepId,
      status: r.status,
      durationMs: r.durationMs,
      cost: r.cost,
      tokensUsed: r.tokensUsed,
      retries: r.retries,
      error: r.error,
      // Omit output to keep serialization small
    }));

    await prisma.$executeRaw`
      INSERT INTO workflow_executions (
        id, workflow_id, organization_id, user_id,
        status, current_step_idx, total_steps,
        variables, step_results, updated_at
      ) VALUES (
        ${executionId}::uuid, ${workflow.id}, ${context.organizationId}::uuid,
        ${context.userId ?? null}::uuid,
        'running', ${context.stepsExecuted}, ${workflow.steps.length},
        ${JSON.stringify(context.variables)}::jsonb,
        ${JSON.stringify(serializedResults)}::jsonb,
        NOW()
      )
      ON CONFLICT (id) DO UPDATE
        SET
          current_step_idx = EXCLUDED.current_step_idx,
          variables = EXCLUDED.variables,
          step_results = EXCLUDED.step_results,
          updated_at = NOW()
    `;
  }

  /**
   * Finalize workflow state in DB.
   */
  async finalizeCheckpoint(
    executionId: string,
    status: 'completed' | 'failed' | 'timeout' | 'cancelled',
    error?: string
  ): Promise<void> {
    try {
      await prisma.$executeRaw`
        UPDATE workflow_executions
        SET status = ${status},
            error = ${error ?? null},
            completed_at = NOW(),
            updated_at = NOW()
        WHERE id = ${executionId}::uuid
      `;
    } catch (err) {
      log.warn({ error: getErrorMessage(err), executionId }, 'Workflow finalize checkpoint failed');
    }
  }
}

/**
 * Singleton instance
 */
let workflowEngineInstance: AgenticWorkflowEngine | null = null;

/**
 * Get workflow engine instance
 */
export function getAgenticWorkflowEngine(): AgenticWorkflowEngine {
  if (!workflowEngineInstance) {
    workflowEngineInstance = new AgenticWorkflowEngine();
  }
  return workflowEngineInstance;
}
