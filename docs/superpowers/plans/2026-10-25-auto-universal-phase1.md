<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# Fase 1 — Admissão Contextual (StrategyAdmission) (Implementation Plan)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Substituir a permissão categórica da policy table por admissão por custo + predicados contextuais, com teto interno de COGS calibrado, kill-switches independentes e `strategy_invoke` default ON — sem ficar mais permissivo no deploy inicial.

**Architecture:** Novo módulo puro `strategy-admission.ts` com `evaluateAdmission(name, gate)` que envolve `evaluateAutoPolicy` atrás de `CFM_CONTEXTUAL_ADMISSION`. No deploy inicial a tabela de admissão é mapeada 1:1 da policy atual (decisões idênticas, verificado por property test sobre grade de contextos) + custo efetivo no pre-flight. O COGS ceiling (flag hoje OFF vira ON) usa calibração p95 rolling por (strategy, complexity) persistida em tabela nova. Family gates e strategy tool ganham defaults ON com opt-out.

**Tech Stack:** TypeScript, vitest, Prisma (migração SQL), prom-client, BullMQ (jobs via `register-scheduled-jobs.ts`).

**Spec:** `docs/superpowers/specs/2026-10-25-auto-universal-design.md` (Fase 1)

**Pré-requisito:** planos `2026-10-25-auto-universal-phase0.md` e `2026-10-25-auto-universal-pricing.md` mergeados (admissão por custo exige custos efetivos reais).

---

### Task 1: Módulo `strategy-admission` (comportamento-preservado)

**Files:**
- Create: `src/core/orchestration/strategy-admission.ts`
- Test: `src/core/orchestration/__tests__/strategy-admission.test.ts` (novo)

- [ ] **Step 1: Escrever property test de equivalência (falha)**

```ts
import { describe, it, expect } from 'vitest';
import { evaluateAdmission } from '../strategy-admission';
import { evaluateAutoPolicy, STRATEGY_AUTO_POLICY } from '../strategy-auto-policy';

// Grade de contextos que cobre os ramos do evaluateAutoPolicy.
const GATES = [
  {},
  { budgetUsd: 0.01, estimatedCostUsd: 0.005 },
  { budgetUsd: 0.01, estimatedCostUsd: 0.02 },
  { complexity: 'simple' },
  { complexity: 'complex' },
  { complexity: 'complex', qualityTarget: 0.95 },
  { complexity: 'complex', qualityTarget: 0.95, budgetUsd: 0.5, estimatedCostUsd: 0.1 },
  { complexity: 'moderate', qualityTarget: 0.8, budgetUsd: 1, estimatedCostUsd: 0.1 },
];

describe('evaluateAdmission — behavior parity with evaluateAutoPolicy (initial mapping)', () => {
  for (const name of Object.keys(STRATEGY_AUTO_POLICY)) {
    for (const gate of GATES) {
      it(`${name} ${JSON.stringify(gate)}`, () => {
        expect(evaluateAdmission(name, gate, { contextualAdmission: true })).toEqual(
          evaluateAutoPolicy(name, gate)
        );
      });
    }
  }
});

it('kill-switch OFF routes to evaluateAutoPolicy verbatim', () => {
  expect(evaluateAdmission('debate', { complexity: 'complex' }, { contextualAdmission: false }))
    .toEqual(evaluateAutoPolicy('debate', { complexity: 'complex' }));
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `pnpm vitest run src/core/orchestration/__tests__/strategy-admission.test.ts`
Expected: FAIL (módulo não existe)

- [ ] **Step 3: Implementar**

```ts
/**
 * Contextual strategy admission (Fase 1 — spec 2026-10-25).
 *
 * Initial deployment is BEHAVIOR-PRESERVING: STRATEGY_ADMISSION maps 1:1
 * from STRATEGY_AUTO_POLICY (auto/gated/strong_gate/explicit → equivalent
 * predicates) and delegates to evaluateAutoPolicy. Subsequent tasks add:
 * effective-cost pre-flight, COGS ceiling coverage and the latency
 * predicate — each behind the same flag, each covered by an extended
 * equivalence test that documents the intentional divergence.
 */
import {
  evaluateAutoPolicy,
  type AutoPolicyDecision,
  type AutoPolicyGateInput,
} from './strategy-auto-policy';

export interface AdmissionGateInput extends AutoPolicyGateInput {
  /** Effective (provenance-aware) cost ceiling available to this request. */
  cogsCeilingUsd?: number;
  /** Request prefers speed (deprioritizes multi-stage strategies — soft signal). */
  preferSpeed?: boolean;
}

export interface AdmissionOptions {
  contextualAdmission: boolean; // CFM_CONTEXTUAL_ADMISSION !== 'false'
}

export function isContextualAdmissionEnabled(): boolean {
  return process.env.CFM_CONTEXTUAL_ADMISSION !== 'false';
}

export function evaluateAdmission(
  name: string,
  gate: AdmissionGateInput,
  options?: AdmissionOptions
): AutoPolicyDecision {
  const contextual = options?.contextualAdmission ?? isContextualAdmissionEnabled();
  if (!contextual) {
    return evaluateAutoPolicy(name, gate);
  }
  // Task 1: identical behavior. Tasks 2-4 extend the gate input handling.
  return evaluateAutoPolicy(name, gate);
}
```

- [ ] **Step 4: Rodar e ver passar**

Run: `pnpm vitest run src/core/orchestration/__tests__/strategy-admission.test.ts`
Expected: PASS (264 casos de grade)

- [ ] **Step 5: Commit**

```bash
git add src/core/orchestration/strategy-admission.ts src/core/orchestration/__tests__/strategy-admission.test.ts
git commit -m "feat(admission): contextual admission module with behavior-parity property test"
```

**Follow-up Fase 2 (registrado, fora do escopo deste plano):** as 7 estratégias explicit-only ganham entradas de admissão com predicados conservadores (`awaitingUserOk` / cobertura de budget estrita) na Fase 2 — o deploy inicial da Fase 1 é deliberadamente behavior-preserving e não as torna alcançáveis.

---

### Task 2: Choke point do engine usa `evaluateAdmission`

**Files:**
- Modify: `src/core/orchestration/orchestration-engine.ts` — TODOS os 6 call sites de `evaluateAutoPolicy`: :2730, :3937, :9185, :9226, :~9275 (pareto auto-dispatch) e :9307. **Localizar por grep** (`grep -n "evaluateAutoPolicy" src/core/orchestration/orchestration-engine.ts`) — os números têm drift de ±2 linhas.
- Modify: `src/core/orchestration/strategies/adaptive-strategy.ts:108` (call site do adaptive)
- Test: suítes existentes de policy/engine

- [ ] **Step 1: Trocar imports e call sites**

Todos os call sites passam a chamar `evaluateAdmission(name, gate)` (mesma assinatura — `AutoPolicyGateInput` é subtipo de `AdmissionGateInput`). O gate input do engine (`autoPolicyGateFor`, :9023) ganha `cogsCeilingUsd: context.cogsBudgetUsd` (já existe no contexto, :6628) e `preferSpeed: context.preferSpeed`. O call site do pareto (:~9275) precisa do ceiling também — senão o path pareto escapa do COGS ceiling.

- [ ] **Step 2: Rodar suítes**

Run: `pnpm vitest run src/core/orchestration tests/core/orchestration`
Expected: PASS (parity garante zero mudança de comportamento)

- [ ] **Step 3: Commit**

```bash
git add src/core/orchestration/orchestration-engine.ts src/core/orchestration/strategies/adaptive-strategy.ts
git commit -m "refactor(admission): engine choke points route through evaluateAdmission"
```

---

### Task 3: Pre-flight de custo efetivo + métrica de rejeição

**Files:**
- Modify: `src/core/orchestration/strategy-admission.ts` (extensão do gate)
- Modify: `src/observability/ci-metrics.ts` (counter)
- Test: `src/core/orchestration/__tests__/strategy-admission.test.ts` (estender)

- [ ] **Step 1: Teste que falha**

```ts
it('gated strategy rejected when effective estimated cost exceeds min(budget, cogs ceiling)', () => {
  const decision = evaluateAdmission('blind-debate', {
    budgetUsd: 1,               // user max_cost generoso
    estimatedCostUsd: 0.5,
    cogsCeilingUsd: 0.1,        // teto interno aperta
  }, { contextualAdmission: true });
  expect(decision.allowed).toBe(false);
  expect(decision.reason).toContain('cogs ceiling');
});

it('cogs ceiling alone does NOT restrict when contextual admission is off', () => {
  const decision = evaluateAdmission('blind-debate', {
    budgetUsd: 1, estimatedCostUsd: 0.5, cogsCeilingUsd: 0.1,
  }, { contextualAdmission: false });
  expect(decision.allowed).toBe(true); // parity: hoje o ceiling não binda
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `pnpm vitest run src/core/orchestration/__tests__/strategy-admission.test.ts`
Expected: FAIL

- [ ] **Step 3: Implementar**

Em `evaluateAdmission` (ramo contextual), após o budget pre-flight do `evaluateAutoPolicy`:

```ts
const base = evaluateAutoPolicy(name, gate);
if (!base.allowed) return withMetric(name, base, gate);
const ceiling = Math.min(gate.budgetUsd ?? Infinity, gate.cogsCeilingUsd ?? Infinity);
if (
  Number.isFinite(ceiling) &&
  gate.estimatedCostUsd !== undefined &&
  gate.estimatedCostUsd > ceiling &&
  (gate.budgetUsd === undefined || gate.cogsCeilingUsd !== undefined)
) {
  const rejected: AutoPolicyDecision = {
    allowed: false,
    level: base.level,
    reason: `estimated cost ${gate.estimatedCostUsd.toFixed(6)} exceeds effective ceiling ${ceiling.toFixed(6)} (cogs ceiling)`,
  };
  return withMetric(name, rejected, gate);
}
return withMetric(name, base, gate);
```

`withMetric` incrementa `admissionRejectedTotal` (novo counter: `ci_admission_rejected_total{strategy, reason_label}` com `reason_label ∈ {policy, budget, cogs_ceiling, strong_gate_signal, legacy_kill_switch, explicit}` derivado do reason — mapear de forma determinística).

Nota: no modo contextual, `cogsCeilingUsd` só aperta quando definido; quando `context.cogsBudgetUsd` é undefined (flag COGS OFF), parity total.

- [ ] **Step 4: Atualizar property test de parity**

A grade ganha casos com `cogsCeilingUsd` — agora divergência INTENCIONAL: parity esperada apenas quando `cogsCeilingUsd` ausente. Documentar no teste.

- [ ] **Step 5: Rodar e commitar**

Run: `pnpm vitest run src/core/orchestration/__tests__/strategy-admission.test.ts`
Expected: PASS

```bash
git add src/core/orchestration/strategy-admission.ts src/core/orchestration/__tests__/strategy-admission.test.ts src/observability/ci-metrics.ts
git commit -m "feat(admission): effective-cost pre-flight with COGS ceiling and rejection metric"
```

---

### Task 4: Calibração p95 do COGS ceiling

**Files:**
- Create: `src/jobs/cogs-calibration-job.ts` (escrita/agregação)
- Create: `src/services/cogs-calibration.ts` (leitor `getCogsCalibratedP95` — camada de serviço, para `pricing-tiers.ts` não importar de `src/jobs/`)
- Modify: `prisma/schema.prisma` (tabela `CogsCalibration`) + migração
- Modify: `src/jobs/register-scheduled-jobs.ts` (registro diário)
- Modify: `src/services/pricing-tiers.ts` (fallback estático por família — `resolveRequestCogsBudgetUsd` consulta calibração primeiro)
- Modify: `src/observability/ci-metrics.ts` (gauge `ci_cogs_ceiling_calibration_samples`)
- Test: `src/jobs/__tests__/cogs-calibration-job.test.ts`

- [ ] **Step 1: Migração**

```sql
CREATE TABLE cogs_calibration (
  strategy VARCHAR(64) NOT NULL,
  complexity VARCHAR(16) NOT NULL,
  p95_cost_usd NUMERIC(12,8) NOT NULL,
  sample_count INT NOT NULL,
  calibrated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (strategy, complexity)
);
```

- [ ] **Step 2: Teste do job (falha primeiro)**

Casos: (1) job agrega `execution_outcomes` de 7d por (strategy, complexity) e grava p95; (2) célula com < N amostras (default 20 — `COGS_CALIBRATION_MIN_SAMPLES`) não grava (fallback estático permanece); (3) leitura `getCogsCalibratedP95(strategy, complexity)` retorna p95 com cache 5min.

- [ ] **Step 3: Implementar job + leitor**

Job segue o padrão do `pricing-integrity-job` (batch cursor, `$queryRaw`). Query de agregação:

```sql
SELECT strategy, complexity,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY total_cost) AS p95,
       COUNT(*) AS n
  FROM execution_outcomes
 WHERE created_at > NOW() - INTERVAL '7 days'
   AND success = true
 GROUP BY strategy, complexity
HAVING COUNT(*) >= $1
```

**Confirmar nomes de colunas contra o schema real de `execution_outcomes`** (`\d execution_outcomes` no DB test) antes de escrever o SQL — não confiar nos nomes acima. Registrar em `register-scheduled-jobs.ts` com schedule diário (padrão BullMQ upsertJobScheduler do arquivo). No fim da execução, setar o gauge `ci_cogs_ceiling_calibration_samples` (número de células calibradas).

Leitor `getCogsCalibratedP95(strategy, complexity)` em `src/services/cogs-calibration.ts` com cache em memória (5min, padrão do gate de canary 60s).

- [ ] **Step 4: Integrar no ceiling**

`resolveRequestCogsBudgetUsd` (pricing-tiers.ts:392): após cálculo atual, se `getCogsCalibratedP95(strategy, complexity)` existe, ceiling = min(atual, p95_calibrado). Se calibração fria → fallback estático por família (comportamento atual).

- [ ] **Step 5: Rodar, migrar DB test, commitar**

```bash
pnpm vitest run src/jobs/__tests__/cogs-calibration-job.test.ts
npx prisma migrate dev --name cogs_calibration  # (ou padrão do repo para migrações)
git add -A && git commit -m "feat(cogs): rolling p95 calibration for the internal COGS ceiling"
```

---

### Task 5: Flips de default (COGS budget, strategy tool, family gates)

**Files:**
- Modify: `src/core/orchestration/orchestration-engine.ts:6558` (`COLLECTIVE_COGS_BUDGET_ENABLED`)
- Modify: `src/core/orchestration/nested-execution-context.ts:66-68` (`STRATEGY_TOOL_ENABLED`)
- Modify: `src/services/strategy-family.ts:158-163` (`collectiveStrategyEnabledFromEnv`)
- Test: suítes existentes de cada módulo

- [ ] **Step 1: Flips (cada um com teste atualizado)**

1. Engine :6558: `process.env.COLLECTIVE_COGS_BUDGET_ENABLED === 'true'` → `!== 'false'`. Atualizar teste que assera default OFF.
2. `isStrategyToolEnabled()`: `=== 'true'` → `!== 'false'`. Atualizar teste do choke-point guard (`checkStrategyToolGuards`).
3. `collectiveStrategyEnabledFromEnv`: `=== 'true'` → `!== 'false'` (opt-out). ATENÇÃO: o gate impuro (`collective-strategy-gate.ts`) usa esta função como fallback de env — o canary por org continua prevalecendo quando configurado; verificar que canary `false` explícito ainda vence o default ON (ler `collective-strategy-gate.ts` e ajustar precedence se necessário). Atualizar `collectiveStrategyEnvState` e boot assertion se houver.

Risco: flip 3 muda o default do código para os 8 gated families — em prod os flags já estão ON (verificado 2026-10-25 via env do serviço), então o deploy não muda comportamento de prod; muda para DEPLOYS NOVOS. Documentar no commit.

- [ ] **Step 2: Rodar suítes dos três módulos**

Run: `pnpm vitest run src/core/orchestration src/services/strategy-family src/jobs/__tests__`
Expected: PASS

- [ ] **Step 3: Commit**

```bash
git add -A && git commit -m "feat(flags): defaults ON for COGS budget, strategy tool and collective family gates (opt-out)"
```

---

### Task 6: Predicado de latência (prefer_speed)

**Files:**
- Modify: `src/core/orchestration/orchestration-engine.ts:9300-9318` (pool de `suitableStrategies`)
- Test: `tests/core/orchestration/orchestration-engine.test.ts` (estender)

- [ ] **Step 1: Teste que falha**

Com `prefer_speed: true`, estratégias multi-estágio caras (maxCostMultiplier ≥ 4 na policy) têm score **depriorizado** (não bloqueado): continuam no pool mas ordenadas depois de equivalentes leves.

- [ ] **Step 2: Implementar**

No map do pool, penalidade multiplicativa no score (ex.: ×0.5) quando `context.preferSpeed && (getStrategyAutoPolicy(name)?.maxCostMultiplier ?? 1) >= 4`. Soft signal — sem recusa.

- [ ] **Step 3: Rodar e commitar**

Run: `pnpm vitest run tests/core/orchestration/orchestration-engine.test.ts`
```bash
git add -A && git commit -m "feat(selection): deprioritize heavy multi-stage strategies under prefer_speed"
```

---

### Task 7: Higiene (decay de weights + comentários stale)

**Files:**
- Modify: `src/core/learning/auto-learning-system.ts` (`decayStrategyWeights` :1091 — agendar no ciclo existente, ex. learning-snapshots-job)
- Modify: `src/core/orchestration/strategy-auto-policy.ts:26-28` ("31 strategies" → 33)
- Modify: comentário do engine :964-966 ("7 gated/6 explicit" → "8 gated/7 explicit")

- [ ] **Step 1: Agendar decay** — chamada diária no job de snapshots existente; decaimento por idade de amostra (fator exponencial suave). Teste unitário do fator.

- [ ] **Step 2: Corrigir contagens** nos comentários (cosmético, sem mudança de comportamento).

- [ ] **Step 3: Rodar suíte de learning + commitar**

Run: `pnpm vitest run src/core/learning tests/core/learning`
```bash
git add -A && git commit -m "chore(learning): schedule strategy weight decay; fix stale strategy counts"
```

---

### Task 8: Validação runtime (obrigatória)

- [ ] **Step 1: Suíte completa** — `pnpm vitest run` → PASS
- [ ] **Step 2: Boot local** (padrão do projeto; DB test com migração aplicada)
- [ ] **Step 3: Cenários HTTP**
  1. `max_cost` baixo + estratégia gated cujo p95 estimado excede min(max_cost, ceiling) → downgrade observável + `ci_admission_rejected_total{reason_label="cogs_ceiling"}` no /metrics.
  2. `CFM_CONTEXTUAL_ADMISSION=false` via env → comportamento idêntico ao pré-fase (comparar decisão de seleção no metadata).
  3. `strategy_invoke` disponível sem env extra; depth 2 recusada; 9ª invocação recusada; budget herdado visível no log do ledger.
  4. Calibração: inserir outcomes de fixture no DB test → job grava p95 → ceiling efetivo muda em requisição subsequente.
- [ ] **Step 4: Commit final**

---

## Follow-ups / next-phase (Fase 2)

- **Decay migration jump accepted:** rows accumulated under the old weekly flat-factor scheme take a one-shot age-based cut on the first daily run (e.g., a 30d-stale row halves immediately vs ~20% under the old scheme) — bounded by the GREATEST(0.1) floor + sample_count stability threshold. Accepted 2026-10-28.
- **Floor-pinned recovery is narrow:** `updateStrategyWeights` never raises weight; only `optimizeStrategyWeights` does (requires score > 0.9 AND successRate > 0.95 AND sample_count >= 10) — so a floor-pinned row with sample_count < 10 stays at 0.1. Selection doesn't order by weight, so impact is limited. Candidate fixes in Fase 2: (a) optimizer floors decreases at 0.5 vs decay floor 0.1 inconsistency; (b) floor-pinned no-op decay still refreshes updated_at in `decayStrategyWeights` (resets the staleDays age gate on a row whose weight didn't change).
