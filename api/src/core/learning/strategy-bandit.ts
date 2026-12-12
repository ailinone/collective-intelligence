// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Thompson Sampling Bandit for Strategy Selection
 *
 * Maintains Beta(α, β) distributions per (taskType, complexity, strategy).
 * At selection time, samples from each distribution and picks the highest.
 * After execution, updates the posterior from the measured quality.
 *
 * State (R1-26):
 * - posterior = Beta(1 + prior.α + observed.α, 1 + prior.β + observed.β)
 * - OBSERVED pseudo-counts are the only learned state. Without Redis they live
 *   in memory; with BANDIT_USE_REDIS=true they live in the noeviction Redis,
 *   updated by one atomic script per observation (strategy-bandit-store.ts)
 *   and re-read by every replica every `refreshIntervalMs`.
 * - PRIORS are kept apart and never written to the shared counters, so a boot
 *   seed can no longer race with or overwrite what was learned. DB priors use
 *   the same success rule as the online update, from the measured average
 *   quality, with a capped strength.
 * - Every observation passes learning-admission.ts (per-organization cap,
 *   trust weight, outlier damping) before it is counted.
 *
 * Success rule (shared by the update and the DB prior), from the calibration:
 * - quality >= successThreshold → success 1
 * - quality < failureThreshold  → success 0
 * - in between → linear fraction
 */

import { prisma } from '@/database/client';
import { logger } from '@/utils/logger';
import { narrowAs } from '@/utils/type-guards';
import {
  learningBanditsAlpha,
  learningBanditsBeta,
  banditRollbacksTotal,
} from '@/observability/ci-metrics';
import { getSelectionCalibration } from '@/config/selection-calibration';
import { normalizeSelectionTaskType } from '@/core/selection/selection-scoring';
import { TASK_TYPE_LINEAGE, type TaskType } from '@/types';
import { admissionParamsFor, type AdmissionResult } from './learning-admission';
import {
  MemoryBanditCounterStore,
  RedisBanditCounterStore,
  type BanditCounterStore,
  type BanditRedisClient,
  type ObservedCounts,
} from './strategy-bandit-store';
import {
  DEFAULT_ROLLBACK_CONFIG,
  NicheRollbackMonitor,
  type BanditSnapshot,
  type RollbackDecision,
} from './strategy-bandit-rollback';
import {
  DEFAULT_PROPENSITY_SAMPLES,
  mixWithChallenger,
  sampleFromDistribution,
  thompsonDistribution,
  uniformDistribution,
  type SelectionPropensity,
} from './strategy-propensity';
import { activeRolloutFor, rolloutNicheKey } from './strategy-rollouts';

const log = logger.child({ component: 'strategy-bandit' });

const FLUSH_INTERVAL_MS = 30_000;

function banditCalibration() {
  return getSelectionCalibration().bandit;
}

/**
 * Success fraction of one quality score under the calibrated thresholds. Used
 * by the online update AND by the DB prior, so both mean the same thing.
 */
export function successFractionOf(qualityScore: number): number {
  const { successThreshold, failureThreshold } = banditCalibration();
  if (!Number.isFinite(qualityScore)) return 0;
  if (qualityScore >= successThreshold) return 1;
  if (qualityScore < failureThreshold) return 0;
  return (qualityScore - failureThreshold) / (successThreshold - failureThreshold);
}

interface BetaParams {
  alpha: number; // successes + 1
  beta: number; // failures  + 1
}

type BanditKey = string; // `${taskType}|${complexity}|${strategy}`

/**
 * D-4 (A10c deep-dive): canonical complexity vocabulary.
 *
 * Two vocabularies coexist in the codebase:
 *  - ENGINE : 'simple' | 'moderate' | 'complex' — estimateComplexity()
 *    (orchestration-engine.ts), used by every bandit SELECT/UPDATE call site.
 *  - TRIAGE : 'low' | 'medium' | 'high' — TriageDecision.complexity
 *    (types/index.ts), the vocabulary triage-learning-system writes into
 *    strategy_weights.
 *
 * Bandit state is keyed by (taskType, complexity, strategy): if writers and
 * readers disagree on the vocabulary, warm-started priors (strategy_weights)
 * and the theoretical seeds below become unreachable orphans — nothing ever
 * reads the keys they populate. Canonical vocabulary = ENGINE's. This is the
 * SINGLE documented mapping; every bandit boundary funnels through key()
 * below, so selects, updates, DB seeds and theoretical priors all land in the
 * same key-space regardless of which vocabulary the caller speaks.
 */
export function normalizeComplexity(complexity: string): 'simple' | 'moderate' | 'complex' {
  switch (complexity) {
    case 'simple':
    case 'low':
      return 'simple';
    case 'complex':
    case 'high':
      return 'complex';
    case 'moderate':
    case 'medium':
      return 'moderate';
    default:
      // Unknown vocabulary: collapse to the middle bucket rather than
      // minting a fourth key nothing will ever read back.
      return 'moderate';
  }
}

/**
 * Niche key. The task type is canonicalized against TASK_TYPES (anything else
 * is 'general'), so a free-form `task_type` from a request cannot mint
 * unbounded keys (CI7-F02).
 */
export function banditKey(taskType: string, complexity: string, strategy: string): BanditKey {
  return `${normalizeSelectionTaskType(taskType)}|${normalizeComplexity(complexity)}|${strategy}`;
}
const key = banditKey;

/**
 * R2-12: largest pseudo-count a niche of a new task type inherits from the niche its traffic was
 * recorded under before the type existed (`TASK_TYPE_LINEAGE`). Small, so the type's own
 * observations take over after a few executions; the inherited history is never moved or copied.
 */
export const LINEAGE_PRIOR_MAX_PSEUDO_COUNT = 10;

/** The niche of the same complexity and strategy under the lineage task type, if any. */
export function lineageNiche(niche: BanditKey): BanditKey | null {
  const [taskType, complexity, strategy] = niche.split('|');
  const parent = TASK_TYPE_LINEAGE[taskType as TaskType];
  return parent ? `${parent}|${complexity}|${strategy}` : null;
}

/** Standard normal draw via Box–Muller. */
function gaussianSample(): number {
  let u = 0;
  while (u === 0) u = Math.random(); // avoid log(0)
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random());
}

/**
 * Gamma(shape, 1) draw via Marsaglia & Tsang (2000) squeeze method. For
 * shape < 1 we boost to shape+1 and rescale by U^(1/shape), keeping the
 * method exact across the whole domain (bandit priors can be fractional).
 * The rejection loop accepts in ~1.0–1.5 iterations on average.
 */
function gammaSample(shape: number): number {
  if (shape < 1) {
    let u = 0;
    while (u === 0) u = Math.random();
    return gammaSample(shape + 1) * Math.pow(u, 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number;
    let v: number;
    do {
      x = gaussianSample();
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = Math.random();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

/**
 * TRUE Beta(α, β) draw via two Gamma draws: X/(X+Y) with X~Gamma(α), Y~Gamma(β).
 *
 * This must be a real Beta draw, not a mean±noise approximation: an unexplored
 * arm has Beta(1,1) = Uniform(0,1) and needs a fair chance of sampling above an
 * incumbent's posterior mean for Thompson exploration to work at all. The
 * previous approximation kept fresh arms pinned near 0.5, which froze
 * exploration of never-selected strategies (audit: cold-start trap) — and its
 * docstring wrongly claimed "Johnk's method".
 *
 * Inputs are floored at 1e-6 (seeded priors can be fractional/zero); output is
 * clamped to [0.01, 0.99] to preserve the exploration contract (never fully
 * exploit/discard an arm on a single draw). Exported for statistical tests.
 */
export function betaSample(alpha: number, beta: number): number {
  const a = alpha > 0 ? alpha : 1e-6;
  const b = beta > 0 ? beta : 1e-6;
  const x = gammaSample(a);
  const y = gammaSample(b);
  const sum = x + y;
  if (!Number.isFinite(sum) || sum <= 0) return a / (a + b); // degenerate guard
  return Math.max(0.01, Math.min(0.99, x / sum));
}

/** Rollback configuration (per niche; see strategy-bandit-rollback.ts). */
const ROLLBACK_CONFIG = {
  ...DEFAULT_ROLLBACK_CONFIG,
  snapshotIntervalMs: parseInt(
    process.env.BANDIT_SNAPSHOT_INTERVAL_MS || String(6 * 60 * 60 * 1000),
    10
  ),
  maxSnapshots: parseInt(process.env.BANDIT_MAX_SNAPSHOTS || '20', 10),
  minSamples: parseInt(process.env.BANDIT_MIN_EXECUTIONS || '30', 10),
  minEffect: parseFloat(process.env.BANDIT_ROLLBACK_MIN_EFFECT || '0.05'),
};

export type BanditSelection = {
  strategy: string;
  sampledScore: number;
  propensity: SelectionPropensity;
};

/** Replays local counts into a shared store with admission that cannot reject them. */
async function replayCounts(
  store: BanditCounterStore,
  niche: BanditKey,
  counts: ObservedCounts
): Promise<void> {
  const total = counts.alpha + counts.beta;
  if (!(total > 0)) return;
  await store.apply({
    niche,
    organizationId: '__replay__',
    successFraction: counts.alpha / total,
    params: {
      cap: Number.MAX_SAFE_INTEGER,
      windowMs: 60_000,
      weight: total,
      minOrgSamples: Number.MAX_SAFE_INTEGER,
      minGlobalSamples: Number.MAX_SAFE_INTEGER,
      maxDeviation: 1,
      outlierWeight: 1,
    },
  });
}

export class StrategyBandit {
  /** Observed pseudo-counts (the learned state), mirrored from the store. */
  private readonly observed = new Map<BanditKey, ObservedCounts>();
  /** Prior pseudo-counts (DB and theoretical). Never written to the store. */
  private readonly priors = new Map<BanditKey, ObservedCounts>();
  private store: BanditCounterStore = new MemoryBanditCounterStore();
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private snapshotTimer: ReturnType<typeof setInterval> | null = null;
  private initialized = false;
  private readonly pending = new Set<Promise<unknown>>();

  private readonly rollback = new NicheRollbackMonitor(ROLLBACK_CONFIG);
  private recentExecutionCount = 0;
  /** Persists snapshots (strategy_bandit_snapshots); replaced in tests. */
  persistSnapshot: (snapshot: BanditSnapshot) => Promise<void> = persistSnapshotRow;

  constructor(options: { timers?: boolean } = {}) {
    if (options.timers !== false) {
      this.startFlushTimer();
      this.startSnapshotTimer();
    }
    // Warm up from DB on first use (lazy)
  }

  /**
   * Prior of a niche: its own (DB or theoretical) when it has one; otherwise, for a task type
   * added after its traffic was recorded elsewhere, the lineage niche's evidence shrunk to at
   * most LINEAGE_PRIOR_MAX_PSEUDO_COUNT pseudo-counts.
   */
  private effectivePrior(k: BanditKey): ObservedCounts | undefined {
    const own = this.priors.get(k);
    if (own) return own;
    const parent = lineageNiche(k);
    if (!parent) return undefined;
    const pp = this.priors.get(parent);
    const po = this.observed.get(parent);
    const alpha = (pp?.alpha ?? 0) + (po?.alpha ?? 0);
    const beta = (pp?.beta ?? 0) + (po?.beta ?? 0);
    const total = alpha + beta;
    if (!(total > 0)) return undefined;
    const scale = Math.min(1, LINEAGE_PRIOR_MAX_PSEUDO_COUNT / total);
    return { alpha: alpha * scale, beta: beta * scale };
  }

  /** Effective Beta parameters of a niche: uniform base + prior + observed. */
  private posterior(k: BanditKey): BetaParams {
    const p = this.effectivePrior(k);
    const o = this.observed.get(k);
    return {
      alpha: 1 + (p?.alpha ?? 0) + (o?.alpha ?? 0),
      beta: 1 + (p?.beta ?? 0) + (o?.beta ?? 0),
    };
  }

  /**
   * Use shared counters on the noeviction Redis (BANDIT_USE_REDIS=true).
   * Local observations recorded before the connection are replayed into the
   * shared counters, then the local view is replaced by the shared one and
   * re-read every `refreshIntervalMs`. Boot order no longer matters: priors
   * are not part of the shared state.
   */
  async connectRedis(client?: BanditRedisClient): Promise<void> {
    if (!client && process.env.BANDIT_USE_REDIS !== 'true') return;
    try {
      let redis = client;
      if (!redis) {
        const { getQueueRedisClient } = await import('@/cache/redis-client.js');
        redis = narrowAs<BanditRedisClient>(getQueueRedisClient());
      }
      await this.useStore(
        new RedisBanditCounterStore(redis, process.env.BANDIT_REDIS_PREFIX || undefined)
      );
      log.info({ niches: this.observed.size }, 'Strategy bandit shared counters connected');
    } catch (err) {
      log.warn(
        { err },
        'Failed to connect shared counters for the strategy bandit — operating local-only'
      );
    }
  }

  /** Swap the counter store (tests use it to simulate replicas). */
  async useStore(next: BanditCounterStore): Promise<void> {
    const local = this.store;
    await this.settle();
    if (local.kind === 'memory' && next.kind === 'redis') {
      // Replay what this process observed while local-only. Admission already
      // ran when they were recorded, so they are replayed with a weight equal
      // to their pseudo-count and a cap that cannot reject them.
      for (const [niche, c] of await local.readAll()) {
        await replayCounts(next, niche, c);
      }
    }
    this.store = next;
    await this.refresh();
    this.startRefreshTimer();
  }

  /** Re-read the shared counters into the local view. */
  async refresh(): Promise<void> {
    try {
      const all = await this.store.readAll();
      this.observed.clear();
      for (const [k, v] of all) this.observed.set(k, v);
    } catch (err) {
      log.warn({ error: String(err) }, 'Strategy bandit refresh failed; keeping the local view');
    }
  }

  /** Wait for in-flight shared writes (tests and shutdown). */
  async settle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  /**
   * Select a strategy for a (taskType, complexity) pair by Thompson sampling,
   * with the logged propensity of the choice (strategy-propensity.ts). An
   * active rollout of the niche mixes its challenger in. Returns null when
   * there are no candidates.
   */
  selectStrategy(
    taskType: string,
    complexity: string,
    candidateStrategies: string[],
    rng: () => number = Math.random
  ): BanditSelection | null {
    if (candidateStrategies.length === 0) return null;

    if (!this.initialized) {
      this.seedFromDB().catch((e) => log.warn({ error: String(e) }, 'Bandit seed failed'));
      void this.loadPersistedSnapshots();
      this.initialized = true;
    }

    const arms = candidateStrategies.map((strategy) => ({
      strategy,
      ...this.posterior(key(taskType, complexity, strategy)),
    }));
    const thompson = thompsonDistribution(arms, DEFAULT_PROPENSITY_SAMPLES, betaSample);
    const rollout = activeRolloutFor(rolloutNicheKey(taskType, normalizeComplexity(complexity)));
    let propensity: SelectionPropensity;
    let strategy: string;
    if (rollout && candidateStrategies.includes(rollout.challenger)) {
      const canary = rng() < rollout.fraction;
      strategy = canary ? rollout.challenger : sampleFromDistribution(thompson, rng);
      const candidates = mixWithChallenger(thompson, rollout.challenger, rollout.fraction);
      propensity = {
        loggingPolicy: 'thompson-mc+canary',
        propensity: candidates[strategy],
        candidates,
        samples: DEFAULT_PROPENSITY_SAMPLES,
        rollout: {
          rolloutId: rollout.id,
          challenger: rollout.challenger,
          fraction: rollout.fraction,
          bucket: canary ? 'canary' : 'control',
        },
      };
    } else {
      strategy = sampleFromDistribution(thompson, rng);
      propensity = {
        loggingPolicy: 'thompson-mc',
        propensity: thompson[strategy],
        candidates: thompson,
        samples: DEFAULT_PROPENSITY_SAMPLES,
      };
    }
    const sampledScore = this.getPosteriorMean(taskType, complexity, strategy);
    log.debug({ taskType, complexity, selected: strategy, propensity: propensity.propensity }, 'Bandit selected strategy');
    return { strategy, sampledScore, propensity };
  }

  /**
   * Get the estimated win rate for each strategy (mean of Beta distribution).
   * Useful for logging and metrics.
   */
  getWinRates(taskType: string, complexity: string, strategies: string[]): Record<string, number> {
    const rates: Record<string, number> = {};
    for (const strategy of strategies) {
      const p = this.posterior(key(taskType, complexity, strategy));
      rates[strategy] = p.alpha / (p.alpha + p.beta);
    }
    return rates;
  }

  /**
   * Update the bandit after an execution result.
   *
   * @param qualityScore 0–1 MEASURED quality (callers pass only scores that
   *   passed the learning gate in quality-signal.ts)
   * @param organizationId the tenant the observation came from; it bounds how
   *   much one tenant can move the shared posterior (learning-admission.ts)
   */
  update(params: {
    taskType: string;
    complexity: string;
    strategy: string;
    qualityScore: number;
    organizationId?: string | null;
  }): void {
    const { taskType, complexity, strategy, qualityScore, organizationId } = params;
    if (!Number.isFinite(qualityScore)) return;
    const k = key(taskType, complexity, strategy);
    this.rollback.observe(k, qualityScore);
    this.maybeRollBack(k);
    const applied = this.store.apply({
      niche: k,
      organizationId,
      successFraction: successFractionOf(qualityScore),
      params: admissionParamsFor(organizationId),
    });
    if (applied instanceof Promise) {
      const tracked: Promise<unknown> = applied
        .then((r) => this.applyLocal(k, r))
        .catch((err) => log.warn({ error: String(err) }, 'Shared bandit update failed'))
        .finally(() => this.pending.delete(tracked));
      this.pending.add(tracked);
    } else {
      this.applyLocal(k, applied);
    }
  }

  private applyLocal(k: BanditKey, r: AdmissionResult): void {
    if (r.outcome === 'capped' || r.outcome === 'zero_weight') {
      log.debug({ niche: k, outcome: r.outcome }, 'Bandit observation not admitted');
      return;
    }
    const cur = this.observed.get(k) ?? { alpha: 0, beta: 0 };
    this.observed.set(k, { alpha: cur.alpha + r.alphaDelta, beta: cur.beta + r.betaDelta });
    const [taskType, complexity, strategy] = k.split('|');
    const post = this.posterior(k);
    learningBanditsAlpha.set({ task_type: taskType, complexity, strategy }, post.alpha);
    learningBanditsBeta.set({ task_type: taskType, complexity, strategy }, post.beta);
  }

  /**
   * Read-only export of every niche's Beta parameters, for longitudinal
   * learning snapshots (P1-3 / LN-02). No side effects — unlike
   * takeSnapshot(), which participates in the success-story rollback cycle.
   */
  getAllParams(): Array<{ niche: BanditKey; alpha: number; beta: number }> {
    const niches = new Set<BanditKey>([...this.priors.keys(), ...this.observed.keys()]);
    return [...niches].map((niche) => ({ niche, ...this.posterior(niche) }));
  }

  /**
   * Observed (not prior) pseudo-observations for a niche. Priors are excluded
   * on purpose: the bandit takes over from the heuristic only on evidence
   * (CI7-F04 — a seeded prior used to count as observations).
   */
  getObservationCount(taskType: string, complexity: string, strategy: string): number {
    const o = this.observed.get(key(taskType, complexity, strategy));
    if (!o) return 0;
    return Math.max(0, Math.round(o.alpha + o.beta));
  }

  /** Prior pseudo-observations for a niche (DB or theoretical seed). */
  getPriorStrength(taskType: string, complexity: string, strategy: string): number {
    const p = this.priors.get(key(taskType, complexity, strategy));
    return p ? p.alpha + p.beta : 0;
  }

  /** Posterior mean of one niche (prior + observed). */
  getPosteriorMean(taskType: string, complexity: string, strategy: string): number {
    const p = this.posterior(key(taskType, complexity, strategy));
    return p.alpha / (p.alpha + p.beta);
  }

  /**
   * Whether the bandit has enough observations to override a static recommendation.
   */
  hasConfidence(taskType: string, complexity: string, strategy: string): boolean {
    // A rollout challenger entered its niche through the off-policy gate.
    const rollout = activeRolloutFor(rolloutNicheKey(taskType, normalizeComplexity(complexity)));
    if (rollout?.challenger === strategy) return true;
    return (
      this.getObservationCount(taskType, complexity, strategy) >=
      banditCalibration().minObservationsForOverride
    );
  }

  /**
   * Seed bandit PRIORS from the strategy_weights table and theoretical priors.
   *
   * CI7-F04: the old seed used `success_rate` (an operational "some call
   * succeeded" rate, close to 1) with the raw lifetime sample_count, while the
   * online update counts success as quality >= successThreshold. Every arm
   * started near Beta(n+1, 1), arms tied at the 0.99 sampling clamp and the
   * first candidate won. Now the prior uses the SAME success rule applied to
   * the measured average quality, with strength min(sample_count,
   * dbPriorMaxStrength). Rows whose avg_quality is 0 are skipped: the first
   * insert of an unmeasured run writes 0, which is not a measurement.
   * Priors live apart from the learned counters, so seeding cannot overwrite
   * or race with what was learned.
   */
  async seedFromDB(): Promise<void> {
    const cal = banditCalibration();
    try {
      const rows = await prisma.$queryRaw<
        Array<{
          task_type: string;
          complexity: string;
          strategy: string;
          avg_quality: string | number | null;
          sample_count: number;
        }>
      >`
        SELECT task_type, complexity, strategy, avg_quality, sample_count
        FROM strategy_weights
        WHERE sample_count >= 5
      `;

      const seeded = new Map<BanditKey, ObservedCounts>();
      for (const row of rows) {
        const quality = Number(row.avg_quality);
        const n =
          typeof row.sample_count === 'number'
            ? row.sample_count
            : parseInt(String(row.sample_count), 10);
        if (!Number.isFinite(quality) || quality <= 0 || !Number.isFinite(n) || n <= 0) continue;
        const strength = Math.min(n, cal.dbPriorMaxStrength);
        const f = successFractionOf(quality);
        seeded.set(key(row.task_type, row.complexity, row.strategy), {
          alpha: f * strength,
          beta: (1 - f) * strength,
        });
      }

      // Theoretical priors for strategies with no DB history.
      const theoreticalPriors: Array<{
        strategy: string;
        successRate: number;
        taskTypes: string[];
      }> = [
        {
          strategy: 'blind-debate',
          successRate: 0.7,
          taskTypes: ['analysis', 'reasoning', 'code-review'],
        },
        {
          strategy: 'devil-advocate-consensus',
          successRate: 0.72,
          taskTypes: ['analysis', 'code-review', 'debugging'],
        },
        { strategy: 'safety-quorum', successRate: 0.8, taskTypes: ['general'] },
        {
          strategy: 'diversity-ensemble',
          successRate: 0.68,
          taskTypes: ['analysis', 'reasoning', 'creative'],
        },
        {
          strategy: 'stigmergic-refinement',
          successRate: 0.75,
          taskTypes: ['documentation', 'creative'],
        },
        {
          strategy: 'swarm-explore',
          successRate: 0.65,
          taskTypes: ['analysis', 'creative', 'reasoning'],
        },
        {
          strategy: 'clarification-first',
          successRate: 0.7,
          taskTypes: ['general', 'analysis', 'creative'],
        },
        {
          strategy: 'research-synthesize',
          successRate: 0.75,
          taskTypes: ['factual-qa', 'analysis', 'reasoning'],
        },
        {
          strategy: 'critique-repair',
          successRate: 0.8,
          taskTypes: ['code-generation', 'documentation', 'analysis'],
        },
        {
          strategy: 'double-diamond',
          successRate: 0.7,
          taskTypes: ['analysis', 'creative', 'general'],
        },
        {
          strategy: 'multi-hop-qa',
          successRate: 0.75,
          taskTypes: ['reasoning', 'factual-qa', 'analysis'],
        },
        {
          strategy: 'persona-exploration',
          successRate: 0.7,
          taskTypes: ['creative', 'analysis', 'general'],
        },
        {
          strategy: 'agentic',
          successRate: 0.65,
          taskTypes: ['code-generation', 'refactoring', 'testing', 'debugging'],
        },
      ];
      // D-4: priors are seeded in the CANONICAL (engine) vocabulary — see
      // normalizeComplexity().
      const strength = cal.theoreticalPriorStrength;
      for (const prior of theoreticalPriors) {
        for (const taskType of prior.taskTypes) {
          for (const complexity of ['simple', 'moderate', 'complex'] as const) {
            const k = key(taskType, complexity, prior.strategy);
            if (!seeded.has(k)) {
              seeded.set(k, {
                alpha: prior.successRate * strength,
                beta: (1 - prior.successRate) * strength,
              });
            }
          }
        }
      }

      this.priors.clear();
      for (const [k, v] of seeded) this.priors.set(k, v);

      log.info(
        { seeded: rows.length, theoreticalPriors: theoreticalPriors.length },
        'Bandit priors seeded from strategy_weights DB + theoretical priors'
      );
    } catch (err) {
      log.warn({ error: String(err) }, 'Bandit DB seed failed; using uninformative priors');
    }
  }

  private startRefreshTimer(): void {
    if (this.refreshTimer || this.store.kind !== 'redis') return;
    if (typeof setInterval === 'undefined') return;
    this.refreshTimer = setInterval(() => {
      void this.refresh();
    }, banditCalibration().refreshIntervalMs);
    if (this.refreshTimer && typeof this.refreshTimer === 'object' && 'unref' in this.refreshTimer) {
      (this.refreshTimer as NodeJS.Timeout).unref();
    }
  }

  private startFlushTimer(): void {
    if (typeof setInterval === 'undefined') return;
    this.flushTimer = setInterval(() => {
      this.flushToMetrics();
    }, FLUSH_INTERVAL_MS);
    if (this.flushTimer && typeof this.flushTimer === 'object' && 'unref' in this.flushTimer) {
      (this.flushTimer as NodeJS.Timeout).unref();
    }
  }

  private flushToMetrics(): void {
    for (const { niche: k, ...p } of this.getAllParams()) {
      const [taskType, complexity, strategy] = k.split('|');
      if (!taskType || !complexity || !strategy) continue;
      learningBanditsAlpha.set({ task_type: taskType, complexity, strategy }, p.alpha);
      learningBanditsBeta.set({ task_type: taskType, complexity, strategy }, p.beta);
    }
  }

  // ─── Success-story rollback, per niche (R2-09; strategy-bandit-rollback.ts) ──

  /**
   * Count an execution. It no longer drives the rollback: the old global
   * quality/latency ratio rolled back on traffic-mix changes (CI7-F08). The
   * rollback now watches each niche's admitted reward inside update().
   */
  recordExecution(_qualityScore: number, _durationMs: number): void {
    this.recentExecutionCount += 1;
  }

  /** Snapshot every niche with enough reward samples, and persist it. */
  takeSnapshot(): BanditSnapshot | null {
    const snapshot = this.rollback.takeSnapshot(this.observed);
    if (!snapshot) return null;
    const write: Promise<unknown> = this.persistSnapshot(snapshot)
      .catch((err) => log.warn({ error: String(err) }, 'Bandit snapshot not persisted'))
      .finally(() => this.pending.delete(write));
    this.pending.add(write);
    log.info({ snapshotId: snapshot.snapshotId, niches: Object.keys(snapshot.niches).length }, 'Bandit snapshot taken');
    return snapshot;
  }

  /** Add snapshots (from persistence) to the rollback baseline. */
  loadSnapshots(snapshots: readonly BanditSnapshot[]): void {
    this.rollback.load(snapshots);
  }

  /** Reload the newest persisted snapshots. Never throws. */
  async loadPersistedSnapshots(): Promise<void> {
    try {
      const rows = await prisma.$queryRaw<Array<{ snapshot_id: string; taken_at: Date; niches: unknown }>>`
        SELECT snapshot_id, taken_at, niches FROM strategy_bandit_snapshots
        ORDER BY taken_at DESC LIMIT ${ROLLBACK_CONFIG.maxSnapshots}
      `;
      this.loadSnapshots(
        rows.map((r) => ({
          snapshotId: r.snapshot_id,
          timestamp: new Date(r.taken_at).getTime(),
          niches: narrowAs<BanditSnapshot['niches']>(r.niches ?? {}),
        }))
      );
    } catch (err) {
      log.warn({ error: String(err) }, 'Bandit snapshots not loaded; the rollback starts without a baseline');
    }
  }

  private maybeRollBack(niche: BanditKey): void {
    const decision = this.rollback.check(niche);
    if (decision) this.rollBackNiche(decision);
  }

  /** Restore one niche's learned counts from its best snapshot. */
  private rollBackNiche(decision: RollbackDecision): void {
    if (decision.restore) this.observed.set(decision.niche, { ...decision.restore });
    else this.observed.delete(decision.niche);
    const restore = new Map<BanditKey, ObservedCounts>(this.observed);
    const write: Promise<unknown> = this.store
      .replaceAll(restore)
      .catch((err) => log.warn({ error: String(err) }, 'Bandit rollback did not reach the store'))
      .finally(() => this.pending.delete(write));
    this.pending.add(write);
    banditRollbacksTotal.inc();
    log.error(
      {
        niche: decision.niche,
        snapshotId: decision.snapshotId,
        currentMean: decision.current.mean,
        baselineMean: decision.baseline.mean,
        upperBound: decision.upperBound,
      },
      'Bandit niche rolled back: its reward is significantly below its best snapshot'
    );
  }

  getSuccessStoryState(): {
    currentRewardRate: number | null;
    snapshotCount: number;
    bestRewardRate: number;
    recentExecutionCount: number;
    lastRollbackAt: number;
  } {
    const state = this.rollback.state();
    return {
      currentRewardRate: null,
      snapshotCount: state.snapshotCount,
      bestRewardRate: 0,
      recentExecutionCount: this.recentExecutionCount,
      lastRollbackAt: state.lastRollbackAt,
    };
  }

  private startSnapshotTimer(): void {
    if (typeof setInterval === 'undefined') return;
    this.snapshotTimer = setInterval(() => {
      this.takeSnapshot();
    }, ROLLBACK_CONFIG.snapshotIntervalMs);
    if (
      this.snapshotTimer &&
      typeof this.snapshotTimer === 'object' &&
      'unref' in this.snapshotTimer
    ) {
      (this.snapshotTimer as NodeJS.Timeout).unref();
    }
  }

  dispose(): void {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.snapshotTimer) {
      clearInterval(this.snapshotTimer);
      this.snapshotTimer = null;
    }
  }

  /**
   * C3 P0.2: Random strategy selection (ablation baseline).
   * Used when bandit is ablated to isolate its contribution.
   */
  selectStrategyRandom(candidateStrategies: string[]): BanditSelection | null {
    if (candidateStrategies.length === 0) return null;
    const idx = Math.floor(Math.random() * candidateStrategies.length);
    const candidates = uniformDistribution(candidateStrategies);
    return {
      strategy: candidateStrategies[idx],
      sampledScore: 0,
      propensity: { loggingPolicy: 'uniform', propensity: candidates[candidateStrategies[idx]], candidates, samples: 0 },
    };
  }

  /**
   * C3 P1.5: Epsilon-greedy selection (learning baseline comparison).
   */
  selectStrategyEpsilonGreedy(
    taskType: string,
    complexity: string,
    candidateStrategies: string[],
    epsilon = 0.1
  ): { strategy: string; sampledScore: number } | null {
    if (candidateStrategies.length === 0) return null;
    if (Math.random() < epsilon) {
      return this.selectStrategyRandom(candidateStrategies);
    }
    let bestStrategy = candidateStrategies[0];
    let bestRate = -1;
    for (const strategy of candidateStrategies) {
      const p = this.posterior(key(taskType, complexity, strategy));
      const rate = p.alpha / (p.alpha + p.beta);
      if (rate > bestRate) {
        bestRate = rate;
        bestStrategy = strategy;
      }
    }
    return { strategy: bestStrategy, sampledScore: bestRate };
  }
}

async function persistSnapshotRow(snapshot: BanditSnapshot): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO strategy_bandit_snapshots (snapshot_id, taken_at, niches)
    VALUES (${snapshot.snapshotId}, ${new Date(snapshot.timestamp)}, ${JSON.stringify(snapshot.niches)}::jsonb)
    ON CONFLICT (snapshot_id) DO NOTHING
  `;
}

// Singleton
export const strategyBandit = new StrategyBandit();
