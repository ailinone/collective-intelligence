<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# Fase 0 — Integridade do Auto (Implementation Plan)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fechar o bypass do family gate na delegação do adaptive, tornar a degradação visível (métrica + metadata + observer) e eliminar quality scores fabricados.

**Architecture:** O adaptive valida a família do sub-strategy (pretendido E fallback) contra `context.__gatedCollectiveFamiliesAllowed` antes de delegar; o closure de sibling no engine recusa siblings gated como defesa em profundidade. Toda degradação emite `ci_adaptive_degradation_total` e metadata honesta. Scores ausentes permanecem ausentes (`undefined`), e o learning deixa de tratar ausência como qualidade 0.

**Tech Stack:** TypeScript, vitest, prom-client (`src/observability/ci-metrics.ts`).

**Spec:** `docs/superpowers/specs/2026-10-25-auto-universal-design.md` (Fase 0)

**Convenções do repo:** testes vitest (`pnpm vitest run <path>`); fixtures em `src/core/orchestration/strategies/__tests__/consensus-strategy.fixtures`; commits sem co-author.

---

### Task 1: Métrica de degradação

**Files:**
- Modify: `src/observability/ci-metrics.ts` (após `modelSubstitutionTotal`, ~:92)

- [ ] **Step 1: Adicionar o counter**

```ts
/**
 * Degradation of the adaptive router's intended sub-strategy (Fase 0):
 * the request was served by a fallback because the intended strategy was
 * blocked (family gate, auto policy) or the sibling was not found.
 */
export const adaptiveDegradationTotal = createCounter({
  name: 'ci_adaptive_degradation_total',
  help: 'Total adaptive delegations degraded to a fallback strategy',
  labelNames: ['intended_strategy', 'reason'],
  registers: [registry],
});
```

- [ ] **Step 2: Commit**

```bash
git add src/observability/ci-metrics.ts
git commit -m "feat(metrics): add ci_adaptive_degradation_total counter"
```

---

### Task 2: Family gate no adaptive (fallback context-aware)

O bypass tem DOIS pontos: (a) o fallback de policy (:113-125) escolhe `'debate'` — que é família gated — sem checar o gate; (b) a delegação em si (:251-254) não checa o gate do sibling pretendido.

**Files:**
- Modify: `src/core/orchestration/strategies/adaptive-strategy.ts:100-130` (pós-seleção) e `:239-267` (`executeWithStrategy`)
- Test: `src/core/orchestration/strategies/__tests__/adaptive-strategy.family-gate.test.ts` (novo)

- [ ] **Step 1: Escrever os testes que falham**

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { OrchestrationContext } from '@/types';
import { AdaptiveStrategy } from '../adaptive-strategy';
import { makeContext, makeRequest } from './consensus-strategy.fixtures';

vi.mock('@/core/learning/auto-learning-system', () => ({
  autoLearningSystem: {
    getStrategyRecommendation: async () => null,
  },
}));

const silentLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {},
  trace: () => {}, fatal: () => {}, child: () => silentLogger } as never;

function gatedContext(allowed: string[] = []): OrchestrationContext {
  return { ...makeContext(), __gatedCollectiveFamiliesAllowed: new Set(allowed) } as OrchestrationContext;
}

describe('AdaptiveStrategy — family gate at delegation (Fase 0)', () => {
  beforeEach(() => {
    process.env.COLLECTIVE_STRATEGY_DEBATE_ENABLED = 'false';
    process.env.COLLECTIVE_STRATEGY_BLIND_DEBATE_ENABLED = 'false';
  });

  it('does NOT delegate to a gated sibling when family is blocked, falls back to collaborative', async () => {
    const strategy = new AdaptiveStrategy();
    const s = strategy as unknown as Record<string, unknown>;
    s.log = silentLogger;
    s.emitObserverEvent = vi.fn();
    const executed: string[] = [];
    s.getSiblingStrategy = (name: string) => ({
      execute: async () => {
        executed.push(name);
        throw new Error('gated sibling should never execute');
      },
    }) as never;
    // Heuristic path will pick 'debate' for complex/general; gate blocks it.
    const result = await strategy.execute(
      { ...makeRequest(), messages: [{ role: 'user', content: 'x'.repeat(150) }] } as never,
      gatedContext([])
    );
    expect(executed).toEqual([]);
    expect(result.metadata.degraded).toBe(true);
    expect(result.metadata.degradationReason).toBe('family_gate_blocked');
    expect(result.metadata.intendedSubStrategy).toBe('debate');
    expect(['collaborative', 'single']).toContain(result.metadata.selectedSubStrategy);
  });

  it('delegates normally when the family gate allows the strategy', async () => {
    const strategy = new AdaptiveStrategy();
    const s = strategy as unknown as Record<string, unknown>;
    s.log = silentLogger;
    s.emitObserverEvent = vi.fn();
    s.getSiblingStrategy = (name: string) => ({
      execute: async () => ({
        finalResponse: { content: 'ok' },
        totalCost: 0.001,
        qualityScore: 0.9,
        modelsUsed: [],
        toolArtifacts: [],
      }),
    }) as never;
    const result = await strategy.execute(
      { ...makeRequest(), messages: [{ role: 'user', content: 'x'.repeat(150) }] } as never,
      gatedContext(['debate'])
    );
    expect(result.metadata.degraded).toBeUndefined();
    expect(result.metadata.selectedSubStrategy).toBe('debate');
  });
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `pnpm vitest run src/core/orchestration/strategies/__tests__/adaptive-strategy.family-gate.test.ts`
Expected: FAIL (degradação não existe / gated executa)

- [ ] **Step 3: Implementar**

Em `adaptive-strategy.ts`, substituir o bloco de policy (:108-125) por versão gate-aware:

```ts
import { isGatedCollectiveFamily } from '@/services/strategy-family';
import { adaptiveDegradationTotal } from '@/observability/ci-metrics';

// ... dentro de execute(), após a escolha de selectedStrategy:

const familyBlocked = (name: string): boolean => {
  if (!isGatedCollectiveFamily(name)) return false;
  if (context.__gatedCollectiveFamiliesAllowed) {
    return !context.__gatedCollectiveFamiliesAllowed.has(name);
  }
  // Contexto sem precompute (fixtures/path aninhado): fail-safe env read.
  return process.env[`COLLECTIVE_STRATEGY_${name.replace(/-/g, '_').toUpperCase()}_ENABLED`]
    ?.trim().toLowerCase() !== 'true';
};

let degraded: { intendedStrategy: string; reason: 'family_gate_blocked' | 'policy_blocked'; fallback: string } | undefined;

const policyDecision = evaluateAutoPolicy(selectedStrategy, {
  complexity: analysis.complexity,
  qualityTarget: context.qualityTarget,
  budgetUsd: context.budget ?? context.maxCost,
});
if (!policyDecision.allowed) {
  degraded = { intendedStrategy: selectedStrategy, reason: 'policy_blocked', fallback: '' };
  selectedStrategy = analysis.complexity === 'simple' ? 'single' : 'collaborative';
  degraded.fallback = selectedStrategy;
} else if (familyBlocked(selectedStrategy)) {
  degraded = {
    intendedStrategy: selectedStrategy,
    reason: 'family_gate_blocked',
    fallback: analysis.complexity === 'simple' ? 'single' : 'collaborative',
  };
  selectedStrategy = degraded.fallback;
}
if (degraded && familyBlocked(selectedStrategy)) {
  // Escada também bloqueada (collaborative nunca é gated, mas defesa extra).
  selectedStrategy = 'single';
}
if (degraded) {
  adaptiveDegradationTotal.inc({
    intended_strategy: degraded.intendedStrategy,
    reason: degraded.reason,
  });
  this.log.info(
    { intended: degraded.intendedStrategy, reason: degraded.reason, fallback: selectedStrategy },
    'Adaptive: degraded to fallback (gate/policy)'
  );
  this.emitObserverEvent(context, {
    type: 'phase_update',
    summary: `Adaptive: ${degraded.intendedStrategy} unavailable — using ${selectedStrategy}.`,
  });
}
```

- [ ] **Step 4: Rodar os testes**

Run: `pnpm vitest run src/core/orchestration/strategies/__tests__/adaptive-strategy.family-gate.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/orchestration/strategies/adaptive-strategy.ts src/core/orchestration/strategies/__tests__/adaptive-strategy.family-gate.test.ts
git commit -m "fix(adaptive): enforce family gate on intended sub-strategy with context-aware fallback"
```

---

### Task 3: Sibling closure recusa gated (defesa em profundidade)

**Files:**
- Modify: `src/core/orchestration/orchestration-engine.ts:9668-9687` (closure `getSiblingStrategy`)
- Test: `src/core/orchestration/__tests__/strategy-family-gate-auto-dispatch.test.ts` (estender)

- [ ] **Step 1: Escrever teste que falha**

No arquivo existente de family-gate do engine, adicionar caso: closure injetado num contexto com `__gatedCollectiveFamiliesAllowed` vazio retorna `undefined` para `'debate'` e retorna a estratégia com a família permitida.

```ts
it('sibling closure refuses gated siblings when the family is not allowed', () => {
  // Arrange: engine de teste com context gate-vazio; injetar closure via o
  // mesmo path de execute() (o teste existente já constrói o engine stub).
  const sibling = strategyWithSiblings.getSiblingStrategy?.('debate');
  expect(sibling).toBeUndefined();
  const allowed = strategyWithSiblings.getSiblingStrategy?.('debate'); // contexto com debate permitido
  expect(allowed).toBeDefined();
});
```

(Adaptar ao harness já usado no arquivo — o teste existente já sabe construir engine + contexto.)

- [ ] **Step 2: Rodar e ver falhar**

Run: `pnpm vitest run src/core/orchestration/__tests__/strategy-family-gate-auto-dispatch.test.ts`
Expected: FAIL (closure atual entrega sibling gated)

- [ ] **Step 3: Implementar**

No closure (engine :9677), o comentário diz "the calling strategy owns the full evaluateAutoPolicy check (it has the request/context this closure does not)". O closure precisa do contexto: capturá-lo no escopo onde é criado (o método que injeta o closure roda por-request com `context` em mão — se não tiver, adicionar parâmetro `context` à chamada que injeta):

```ts
strategyWithSiblings.getSiblingStrategy = (name: string): BaseStrategy | undefined => {
  if (getStrategyAutoPolicy(name)?.autoPolicy === 'explicit') {
    return undefined;
  }
  // D-01 defense-in-depth (Fase 0): sibling delegation is an automatic
  // path — gated families must pass the same per-request gate the
  // selection cascade applies. Adaptive also self-checks (Task 2); this
  // covers any future meta-strategy that forgets.
  if (!this.familyGateAllows(context, name)) {
    return undefined;
  }
  const sibling = this.strategies.get(name as ExecutionStrategyName);
  if (sibling) {
    this.injectProviderRegistry(sibling);
  }
  return sibling;
};
```

Se o método que injeta o closure não tiver `context` no escopo, propagá-lo como parâmetro do call site (o closure é injetado por-execução, não no construtor).

- [ ] **Step 4: Rodar os testes**

Run: `pnpm vitest run src/core/orchestration/__tests__/strategy-family-gate-auto-dispatch.test.ts && pnpm vitest run src/core/orchestration/strategies/__tests__/adaptive-strategy.family-gate.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/orchestration/orchestration-engine.ts src/core/orchestration/__tests__/strategy-family-gate-auto-dispatch.test.ts
git commit -m "fix(engine): sibling closure enforces per-request family gate (defense-in-depth)"
```

---

### Task 4: Metadata de degradação honesta

**Files:**
- Modify: `src/core/orchestration/strategies/adaptive-strategy.ts:132-165` (metadata do resultado)

- [ ] **Step 1: Incluir degraded no metadata (já testado na Task 2)**

No retorno de `execute()`, o metadata já ganha `selectedSubStrategy` correto (Task 2 renomeou? — não: `selectedSubStrategy` já existe). Adicionar:

```ts
metadata: {
  // ...campos existentes...
  ...(degraded
    ? {
        degraded: true,
        degradationReason: degraded.reason,
        intendedSubStrategy: degraded.intendedStrategy,
      }
    : {}),
  // ...
},
```

Nota: hoje o metadata afirma `selectedSubStrategy` como se fosse a intenção — com `intendedSubStrategy` separado, ambos ficam verdadeiros.

Completar a métrica da Task 1 com o terceiro motivo da spec — no branch de sibling não encontrado (`executeWithStrategy`, fallback de execução direta), emitir:

```ts
adaptiveDegradationTotal.inc({ intended_strategy: strategyName, reason: 'sibling_not_found' });
```

- [ ] **Step 2: Rodar a suíte do adaptive**

Run: `pnpm vitest run src/core/orchestration/strategies/__tests__/adaptive-strategy`
Expected: PASS (inclui tool-artifacts e family-gate)

- [ ] **Step 3: Commit**

```bash
git add src/core/orchestration/strategies/adaptive-strategy.ts
git commit -m "feat(adaptive): expose degradation metadata (degraded/degradationReason/intendedSubStrategy)"
```

---

### Task 5: Quality score honesto

**Files:**
- Modify: `src/core/orchestration/strategies/adaptive-strategy.ts:243-311` (`executeWithStrategy` retorno + fallback)
- Modify: `src/core/learning/auto-learning-system.ts:435-448` (`updateStrategyWeights`)
- Test: `src/core/orchestration/strategies/__tests__/adaptive-strategy.honest-quality.test.ts` (novo)

- [ ] **Step 1: Escrever teste que falha**

```ts
it('propagates undefined qualityScore when the delegate does not measure quality', async () => {
  // sibling execute retorna qualityScore: undefined
  const result = await strategy.execute(request, context);
  expect(result.qualityScore).toBeUndefined();
});

it('records insight with qualityMeasured=false and does NOT fabricate 0.8 in the fallback path', async () => {
  // sem sibling: executa direto; resultado NÃO tem qualityScore 0.8
  const result = await strategy.execute(request, context);
  expect(result.qualityScore).toBeUndefined();
});
```

- [ ] **Step 2: Rodar e ver falhar**

Run: `pnpm vitest run src/core/orchestration/strategies/__tests__/adaptive-strategy.honest-quality.test.ts`
Expected: FAIL (hoje retorna 0.8 fabricado)

- [ ] **Step 3: Implementar**

`executeWithStrategy`: mudar o tipo de retorno para `qualityScore: number | undefined`; `:258` → `qualityScore: result.qualityScore`; `:307` → remover o `0.8` (retorno direto sem qualityScore). O `OrchestrationResult.qualityScore` já é opcional (`src/types/index.ts:1528`).

`updateStrategyWeights` (auto-learning-system.ts:438-441): não tratar ausente como 0:

```ts
const qualityMeasured =
  insight.qualityMeasured === true &&
  insight.qualityScore !== undefined &&
  Number.isFinite(Number(insight.qualityScore));
const safeQuality = qualityMeasured
  ? Number(Math.min(Math.max(Number(insight.qualityScore), 0), 1).toFixed(6))
  : null;
const costEfficiency = qualityMeasured && costValue > 0 ? safeQuality! / costValue : null;
```

E no upsert SQL de `strategy_weights`: `avg_quality`/`avg_cost_efficiency` só agregam quando não-null — usar no `DO UPDATE`:

```sql
avg_quality = CASE WHEN $measured THEN (strategy_weights.avg_quality * strategy_weights.sample_count + $q) / (strategy_weights.sample_count + 1) ELSE strategy_weights.avg_quality END,
avg_cost_efficiency = CASE WHEN $measured AND $cost > 0 THEN ... ELSE strategy_weights.avg_cost_efficiency END,
```

(Verificar o SQL atual de upsert e aplicar o CASE; CFM2-F06: ausente nunca vira 0.)

- [ ] **Step 4: Rodar as suítes**

Run: `pnpm vitest run src/core/orchestration/strategies/__tests__/adaptive-strategy src/core/learning`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/orchestration/strategies/adaptive-strategy.ts src/core/learning/auto-learning-system.ts src/core/orchestration/strategies/__tests__/adaptive-strategy.honest-quality.test.ts
git commit -m "fix(learning): never fabricate quality scores; missing stays missing (CFM2-F06)"
```

---

### Task 6: Limpeza de C3 obsoleto

**Files:**
- Modify: `src/core/orchestration/strategies/adaptive-strategy.ts:200-208` (comentário do heurístico)
- Modify: `src/core/orchestration/strategy-auto-policy.ts:169,174,179` (notas "fragile tier")
- Modify: `src/core/orchestration/strategy-auto-policy.ts:26-31` ("31 strategies" → 33)

- [ ] **Step 1: Reescrever comentários sem números C3**

`adaptive-strategy.ts` — substituir o comentário "based on frozen benchmark results" por:

```ts
// Heuristic cold-start routing (no learned data yet): multi-model
// deliberation for complex tasks, single model for simple. Once the
// bandit/learning layer warms up with current-traffic data it overrides
// this ladder entirely.
```

`strategy-auto-policy.ts` — notas dos explicit-only trocam "fragile tier (quality 0.198 in C3 evidence)" por critérios estruturais: ex. `'swarm-explore': note: 'N-way parallel exploration, high fan-out cost'`; `'double-diamond': note: 'worst cost multiplier in the portfolio (10x)'`; `'persona-exploration': note: '6x cost, 10-20 persona fan-out'`. Corrigir ":27 — exactly the 31 strategies" → 33.

**Decisão de escopo (spec §0.4):** o fallback heurístico em si (`selectHeuristicStrategy`) é mantido como cold-start — o bandit o sobrepõe quando quente. Re-ancoragem é decisão de planning posterior.

- [ ] **Step 2: Rodar suíte de policy**

Run: `pnpm vitest run src/core/orchestration/__tests__/strategy-auto-policy.test.ts src/core/orchestration/__tests__/strategy-family-gate-auto-dispatch.test.ts`
Expected: PASS (nenhum teste deve asserir texto de nota)

- [ ] **Step 3: Commit**

```bash
git add src/core/orchestration/strategies/adaptive-strategy.ts src/core/orchestration/strategy-auto-policy.ts
git commit -m "chore(policy): remove obsolete C3 benchmark citations from notes and comments"
```

---

### Follow-up registrado (da review da Task 3)

- **Corrida de re-arm em singletons (pré-existente, agora security-relevante):** o closure `getSiblingStrategy` captura o allowlist per-request em estratégias singleton compartilhadas; sob concorrência, um request B pode re-armar o closure enquanto A consulta (expondo o allowlist de B a A). Enforcement primário continua race-free (o self-check do adaptive usa o próprio contexto do request, e o gate de rota/backstop idem) — o closure é camada secundária. Follow-up de refactor para escopo request-scoped das injeções em singletons.

### Follow-up registrado (da review da Task 5)

- **`learning_data` upsert (:271) ainda usa `insight.qualityMeasured` cru + `qualityScore ?? 0`** — um producer NaN que sobreviva até lá envenena esse agregado; assimetria com o `strategy_weights` agora endurecido. Aplicar o mesmo guard (qualityMeasured === true && isFinite) no upsert de `learning_data` e nos model buckets, como follow-up.

### Task 7: Validação runtime (obrigatória)

**Padrão do projeto:** validação em runtime ao vivo, não só inspeção de fonte.

- [ ] **Step 1: Suíte completa**

Run: `pnpm vitest run`
Expected: PASS (sem regressões)

- [ ] **Step 2: Boot local**

```bash
nvm use 24
NODE_ENV=test PORT=3997 \
  DATABASE_URL=postgresql://postgres@localhost:55432/ailin_dev_test \
  JWT_SECRET=<secret-forte> \
  DEFER_CATALOG_LOAD=true SKIP_PER_PLUGIN_DISCOVERY=true \
  pnpm dev
```

Stash user WIP se bloquear o boot (`c3-experiment-configs.ts` importa `./a07-task-set` inexistente).

- [ ] **Step 3: Exercitar cenários por HTTP**

1. Family gate OFF + request auto que o adaptive rotearia a debate → resposta OK, `metadata.degraded=true`, `degradationReason=family_gate_blocked`; `curl localhost:3997/metrics` (rota de metrics na porta do boot) contém `ci_adaptive_degradation_total{intended_strategy="debate",reason="family_gate_blocked"}`.
2. Family gate ON (env do teste) → metadata sem `degraded`, sub-strategy executa.
3. Insight de learning com delegate sem juiz → linha em `strategy_weights` não altera `avg_quality` para 0.

- [ ] **Step 4: Commit final (se houver ajustes de runtime)**

```bash
git add <arquivos ajustados> && git commit -m "fix(adaptive): runtime validation adjustments for phase 0"
```
