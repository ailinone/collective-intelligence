// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * I4 — strategy reachability policy & nested execution WIRING (source scan).
 *
 * Pure source-level assertions, no engine import: importing the engine drags
 * a transitive CJS `undici@8` require that crashes on Node 20
 * (`webidl.util.markAsUncloneable is not a function`) — the documented
 * environmental failure mode (see streaming-learning-tail.wiring.test.ts for
 * the precedent). This file pins the structural contract of the I4
 * remediation across every touched surface:
 *
 *   (a) engine: policy table consulted at the 4 automatic selection points +
 *       OI-10 escalation + shadow challenger; sibling delegation blocks
 *       explicit; scoringMethods stamped on shadow comparisons;
 *       runStrategyTool guards; deadline inheritance (never renewal);
 *   (b) triage: prompt + intent routing derived from the policy catalog;
 *   (c) archive seeding skips explicit/unregistered elites;
 *   (d) adaptive router validates the policy before delegating;
 *   (e) realtime feedback loop (OI-10) escalation is policy-guarded;
 *   (f) alias resolver no longer routes aliases at the unregistered
 *       `compositor`;
 *   (g) chat-request-processor registers the strategy_invoke tool with the
 *       media_plan safety pattern (safeForStrategies=false + quorumOnly +
 *       schema) and its fail-closed guards;
 *   (h) register-scheduled-jobs schedules the I2 shadow-promotion pass
 *       behind SHADOW_PROMOTION_ENABLED;
 *   (i) arbitration reuses the I5 injection boundary
 *       (buildVoterOutputBlock/sanitizeVoterOutputForSynthesis).
 *
 * Behavioral coverage of the policy table itself lives in
 * strategy-auto-policy.test.ts; engine-selection behavior in
 * explicit-only-strategy-policy.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const read = (...parts: string[]): string => readFileSync(join(here, ...parts), 'utf8');

const engine = read('..', 'orchestration-engine.ts');
const nested = read('..', 'nested-execution-context.ts');
const ledgerSource = read('..', 'delegation-ledger.ts');
const triage = read('..', 'triage-service.ts');
const aliasResolver = read('..', 'ailin-alias-resolver.ts');
const adaptive = read('..', 'strategies', 'adaptive-strategy.ts');
const archive = read('..', '..', 'learning', 'configuration-archive.ts');
const feedbackLoop = read('..', '..', 'feedback', 'realtime-feedback-loop.ts');
const processor = read('..', '..', '..', 'services', 'chat-request-processor.ts');
const scheduledJobs = read('..', '..', '..', 'jobs', 'register-scheduled-jobs.ts');
const arbitration = read('..', '..', 'arbitration', 'arbitration-system.ts');

function countOccurrences(source: string, needle: string): number {
  return source.split(needle).length - 1;
}

describe('(a) engine — every automatic path consults STRATEGY_AUTO_POLICY', () => {
  it('the legacy local EXPLICIT_ONLY_STRATEGIES list is gone', () => {
    expect(engine).not.toContain('EXPLICIT_ONLY_STRATEGIES =');
    expect(engine).not.toContain('const EXPLICIT_ONLY_STRATEGIES');
  });

  it('re-exports the policy API from ./strategy-auto-policy (compat)', () => {
    const reExport = engine.match(
      /export \{[\s\S]*?\} from '\.\/strategy-auto-policy';/
    );
    expect(reExport).not.toBeNull();
    expect(reExport![0]).toContain('isAutoSelectableStrategy');
    expect(reExport![0]).toContain('evaluateAutoPolicy');
    expect(reExport![0]).toContain('STRATEGY_AUTO_POLICY');
  });

  it('evaluateAutoPolicy gates the 4 selection points + OI-10 escalation + shadow challenger', () => {
    // 4 selection cascade points (triage/archive/pareto/bandit pool) plus the
    // escalation and shadow challenger bypasses all route the request gate
    // through autoPolicyGateFor.
    expect(countOccurrences(engine, 'this.autoPolicyGateFor(request, context')).toBe(6);
    expect(engine).toContain('private autoPolicyGateFor(');
  });

  it('sibling delegation never hands out an explicit-level strategy', () => {
    expect(engine).toContain(`getStrategyAutoPolicy(name)?.autoPolicy === 'explicit'`);
  });

  it('shadow comparison stamps scoringMethods for the I2 validator', () => {
    expect(engine).toContain("'{scoringMethods}'");
    const stampSlice = engine.slice(
      engine.indexOf("'{scoringMethods}'") - 1500,
      engine.indexOf("'{scoringMethods}'") + 1500
    );
    expect(stampSlice).toContain('chosen');
    expect(stampSlice).toContain('shadow');
  });

  it('runStrategyTool fails closed with typed refusal codes', () => {
    expect(engine).toContain('async runStrategyTool(');
    for (const code of [
      'no_active_execution',
      'max_depth_reached',
      'invalid_strategy',
      'no_parent_context',
      'strategy_requirements_not_met',
      'strategy_budget_exceeded',
    ]) {
      expect(engine).toContain(`code: '${code}'`);
    }
    expect(engine).toContain('runWithNestedExecution');
    expect(engine).toContain('nested_execution');
  });

  it('execute/executeStream inherit (never renew) the deadline and bind the parent context', () => {
    expect(countOccurrences(engine, 'enterOrInheritExecution(')).toBeGreaterThanOrEqual(2);
    expect(engine).toContain('Math.min(startTime + executeOverallDeadlineMs(), inheritedDeadlineAt)');
    expect(engine).toContain('Math.min(Date.now() + requestDeadlineMs, inheritedStreamDeadlineAt)');
    expect(countOccurrences(engine, 'bindParentContext(')).toBeGreaterThanOrEqual(2);
  });
});

describe('(b) triage — data-driven strategy advertisement and routing', () => {
  it('derives the prompt list from TRIAGE_STRATEGY_CATALOG', () => {
    expect(triage).toContain('TRIAGE_STRATEGY_CATALOG.map(');
  });

  it('never hard-codes a strategy literal (catalog-derived since I4/G6)', () => {
    // The only allowed mention is the backticked history comment; a quoted
    // literal would mean code still references a strategy by name instead
    // of TRIAGE_STRATEGY_CATALOG. `hierarchical` is registered since SOTA
    // wave 2 — it reaches the prompt through the catalog, never a literal.
    expect(triage.match(/'hierarchical'/g)).toBeNull();
    expect(triage).toMatch(/the old array once included `hierarchical`/);
  });

  it('maps intents via routeIntentToStrategy validated by isAutoSelectableStrategy', () => {
    const mapSlice = triage.slice(
      triage.indexOf('private mapIntentToStrategy('),
      triage.indexOf('private mapIntentToStrategy(') + 3000
    );
    expect(mapSlice).toContain('routeIntentToStrategy(');
    expect(mapSlice).toContain('isAutoSelectableStrategy(');
  });
});

describe('(c) configuration archive — explicit/unregistered elites never seeded', () => {
  it('seedFromDB filters by the policy table', () => {
    expect(archive).toContain('getStrategyAutoPolicy(');
    expect(archive).toContain(`policy.autoPolicy === 'explicit'`);
  });
});

describe('(d) adaptive router — policy check before sibling delegation', () => {
  it('routes sub-strategy admission through evaluateAdmission', () => {
    // Since the contextual-admission choke point (Fase 1), the adaptive
    // delegator consults evaluateAdmission (which delegates verbatim to
    // evaluateAutoPolicy while the contextual predicates are inert).
    expect(adaptive).toContain('evaluateAdmission(');
    expect(adaptive).not.toContain('evaluateAutoPolicy(');
  });
});

describe('(e) realtime feedback loop — OI-10 escalation is admission-guarded', () => {
  it('escalation routes through the evaluateAdmission choke point (A4-07 migration)', () => {
    // Since the A4-07 (CFM v4) migration, the OI-10 escalation boundary
    // check consults evaluateAdmission like every other automatic path —
    // the direct evaluateAutoPolicy call was the last admission bypass.
    expect(feedbackLoop).toContain("from '@/core/orchestration/strategy-admission'");
    expect(feedbackLoop).toContain('evaluateAdmission(');
    expect(feedbackLoop).not.toContain('evaluateAutoPolicy(');
  });
});

describe('(f) alias resolver — no alias points at the unregistered compositor', () => {
  it('no alias target resolves to compositor', () => {
    // The defect (A05b G7): 'ailin-pipeline'/'ailin-compositor'/
    // 'ailin-workflow' mapped to strategy 'compositor', guaranteeing 400
    // invalid_strategy. They are removed; canonical Record maps in
    // strategy-contract.ts may keep a 'compositor' KEY (type
    // exhaustiveness), but no alias may TARGET it.
    const aliasTargets = aliasResolver.matchAll(/:\s*'compositor'/g);
    expect(Array.from(aliasTargets)).toHaveLength(0);
  });

  it('the removal is documented with the roadmap note', () => {
    expect(aliasResolver).toContain('I4/A05b');
    expect(aliasResolver).toContain('compositor');
  });
});

describe('(g) chat-request-processor — strategy_invoke tool (media_plan pattern)', () => {
  const regIndex = processor.indexOf("'strategy_invoke'");
  const toolSlice = processor.slice(regIndex, processor.indexOf('STRATEGY_INVOKE_TOOL_PARAM_SCHEMA', regIndex) + 100);

  it('registers the tool', () => {
    expect(regIndex).toBeGreaterThan(-1);
    expect(toolSlice.length).toBeGreaterThan(0);
  });

  it('safeForStrategies=false and strategyExecutionMode quorumOnly', () => {
    // The registration call's fixed args: category 'workflow', false,
    // handler, undefined (aliases), undefined (autoRecommendable),
    // 'quorumOnly', schema.
    expect(toolSlice).toContain("'workflow'");
    expect(toolSlice).toMatch(/'workflow',\s*\n\s*false,/);
    expect(toolSlice).toMatch(/undefined,\s*\n\s*undefined,\s*\n\s*'quorumOnly',/);
    expect(toolSlice).toContain('STRATEGY_INVOKE_TOOL_PARAM_SCHEMA');
  });

  it('handler is fail-closed: feature flag + nested guards + engine refusal path', () => {
    expect(toolSlice).toContain('isStrategyToolEnabled()');
    expect(toolSlice).toContain('checkStrategyToolGuards()');
    expect(toolSlice).toContain('runStrategyTool(');
    expect(toolSlice).toContain('strategy_invoke refused:');
  });

  it('imports the guards/schema from nested-execution-context', () => {
    expect(processor).toContain(
      "'@/core/orchestration/nested-execution-context'"
    );
  });
});

describe('(h) register-scheduled-jobs — shadow promotion scheduled behind its gate', () => {
  it('has a lazy handler importing runShadowPromotionNow', () => {
    expect(scheduledJobs).toContain("'shadow-promotion': async () =>");
    expect(scheduledJobs).toContain("import('@/core/evaluation/shadow-promotion.js')");
    expect(scheduledJobs).toContain('runShadowPromotionNow');
  });

  it('registers the schedule gated on SHADOW_PROMOTION_ENABLED', () => {
    expect(scheduledJobs).toContain("name: 'shadow-promotion'");
    expect(scheduledJobs).toContain("envOverride: 'SHADOW_PROMOTION_CRON'");
    expect(scheduledJobs).toContain(
      "enabled: () => process.env.SHADOW_PROMOTION_ENABLED === 'true'"
    );
  });

  it('runs the off-policy rollout pass in the same job, behind STRATEGY_ROLLOUT_ENABLED (R2-09)', () => {
    expect(scheduledJobs).toContain("import('@/core/evaluation/strategy-rollout-job.js')");
    expect(scheduledJobs).toContain('runStrategyRolloutPass');
    expect(scheduledJobs).toContain("process.env.STRATEGY_ROLLOUT_ENABLED === 'true'");
  });
});

describe('(i) arbitration — I5 injection boundary reused', () => {
  it('imports the aggregator sanitizers', () => {
    expect(arbitration).toContain("'@/core/aggregation/response-aggregator'");
    expect(arbitration).toContain('buildVoterOutputBlock');
    expect(arbitration).toContain('sanitizeVoterOutputForSynthesis');
  });

  it('arbiter prompt wraps solutions in voter_output blocks, not bare SOLUTION text', () => {
    const promptSlice = arbitration.slice(
      arbitration.indexOf('private buildArbiterPrompt('),
      arbitration.indexOf('private buildArbiterPrompt(') + 2500
    );
    expect(promptSlice).toContain('buildVoterOutputBlock(');
    expect(promptSlice).toContain('UNTRUSTED DATA');
    expect(promptSlice).not.toContain('=== SOLUTION ${index + 1} ===');
  });

  it('refinement prompt sanitizes the prior solution and the arbiter feedback', () => {
    const revisionSlice = arbitration.slice(
      arbitration.indexOf('requestRevision'),
      arbitration.indexOf('requestRevision') + 4000
    );
    expect(revisionSlice).toContain('sanitizeVoterOutputForSynthesis(originalContentStr');
    expect(revisionSlice.match(/sanitizeVoterOutputForSynthesis\((w|i), 300\)/g)?.length).toBe(2);
  });
});

describe('(j) B12 — per-run delegation ledger (DeerFlow subagent_limit pattern)', () => {
  it('runStrategyTool adds the invocation-cap refusal code and debits real spend', () => {
    const stoolSlice = engine.slice(
      engine.indexOf('async runStrategyTool('),
      engine.indexOf('async runStrategyTool(') + 9_000
    );
    expect(stoolSlice).toContain("code: 'max_invocations_reached'");
    expect(stoolSlice).toContain('strategyToolMaxInvocationsPerRun()');
    // Budget pre-flight consults the EFFECTIVE (diminishing) budget...
    expect(stoolSlice).toContain('effectiveRemainingBudgetUsd(');
    // ...and both completion AND failure paths debit the ledger.
    expect(countOccurrences(stoolSlice, 'delegationLedger.record({')).toBe(2);
    expect(stoolSlice).toContain('delegation_ledger');
  });

  it('the choke-point guard refuses at the cap and the state carries the ledger', () => {
    expect(nested).toContain('strategyToolMaxInvocationsPerRun()');
    expect(nested).toContain('invocation cap');
    expect(nested).toContain('readonly delegationLedger: DelegationLedger');
    // Propagated BY REFERENCE in both child-derivation paths (breadth bound).
    expect(nested).toContain('delegationLedger: parent.delegationLedger');
  });

  it('the ledger is request-scoped — no module-level singleton to leak across runs', () => {
    expect(ledgerSource).toContain('export class DelegationLedger');
    expect(ledgerSource.match(/export (const|let) [a-zA-Z]+ = new DelegationLedger/g)).toBeNull();
    // Fail-safe default 8 + DeerFlow merge invariants stated in the module.
    expect(ledgerSource).toContain('STRATEGY_TOOL_MAX_INVOCATIONS ?? 8');
    expect(ledgerSource).toContain('terminal status never regresses');
  });

  it('the model-facing tool description discloses the per-run cap', () => {
    const regIndex = processor.indexOf("'strategy_invoke'");
    const toolSlice = processor.slice(regIndex, processor.indexOf('STRATEGY_INVOKE_TOOL_PARAM_SCHEMA', regIndex) + 100);
    expect(toolSlice).toContain('total delegations per run capped');
    expect(toolSlice).toContain('per-run invocation-cap');
  });
});
