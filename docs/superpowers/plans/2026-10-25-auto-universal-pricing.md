<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# Pré-requisito da Fase 1 — Pricing Backfill (Implementation Plan)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Zero no catálogo deixa de significar "grátis": 69% do pool ativo (HF + agregadores) passa a ter proveniência de pricing e custo efetivo > 0 para seleção, admissão e custeio — sem migração de 70k linhas.

**Architecture:** Função pura `catalogEffectiveCost(model)` classifica cada modelo como `priced` / `genuinely_free` / `unknown`; `unknown` recebe estimativa conservadora por família (reuso de `DEFAULT_PRICING_PER_1K` do cost-normalization-service). O choke point de aplicação é o enriquecimento de modelos no `buildContext` do engine — todos os consumidores downstream (scoring, `calculateEstimatedCost`, budget) passam a ver custo efetivo sem mudanças pontuais. Sweep novo no pricing-integrity-job marca `metadata.pricingSource`.

**Tech Stack:** TypeScript, vitest, Prisma (`$queryRaw`), prom-client.

**Spec:** `docs/superpowers/specs/2026-10-25-auto-universal-design.md` (Pré-requisito da Fase 1)

**Estado atual relevante:**
- `models`: `input_cost_per_1k`/`output_cost_per_1k` Decimal, nunca NULL; 70.500 ativos com 0.
- `metadata.pricingSource`: tagging do pricing-integrity-job (`stale-unverified`); fetchers podem taggear.
- Runtime (execução) JÁ normaliza (`cost-normalization-service.ts`: `genuinely_free` p/ self-hosted, estimativa por família) — este plano cobre o lado CATALOGO (seleção/admissão), que hoje lê `model.inputCostPer1k` cru.
- Self-hosted detection existe: `getProviderOperabilityHub().isSelfHostedProvider(provider)`.

---

### Task 1: Módulo `catalog-effective-cost`

**Files:**
- Create: `src/services/catalog-effective-cost.ts`
- Test: `src/services/__tests__/catalog-effective-cost.test.ts` (verificar convenção de `__tests__` em services)

- [ ] **Step 1: Exportar os defaults de estimativa existentes**

Em `src/services/cost-normalization-service.ts`, exportar o que hoje é privado:

```ts
export const DEFAULT_PRICING_PER_1K: Record<string, { input: number; output: number }> = { ... };
export function matchFamilyPricing(modelId: string): { family: string; input: number; output: number } | null { ... }
```

- [ ] **Step 2: Escrever testes que falham**

```ts
import { describe, it, expect } from 'vitest';
import { catalogEffectiveCost } from '../catalog-effective-cost';

const base = { inputCostPer1k: 0, outputCostPer1k: 0, id: 'x', providerId: 'p', metadata: {} };

describe('catalogEffectiveCost', () => {
  it('keeps positive prices as-is (priced)', () => {
    const r = catalogEffectiveCost({ ...base, inputCostPer1k: 0.01, outputCostPer1k: 0.03 } as never);
    expect(r.provenance).toBe('priced');
    expect(r.inputPer1k).toBe(0.01);
  });

  it('keeps 0 for genuinely-free (self-hosted provider)', () => {
    const r = catalogEffectiveCost(
      { ...base, providerId: 'ollama-local' } as never,
      { isSelfHosted: () => true } as never
    );
    expect(r.provenance).toBe('genuinely_free');
    expect(r.inputPer1k).toBe(0);
  });

  it('keeps 0 when pricingSource declares free', () => {
    const r = catalogEffectiveCost({ ...base, metadata: { pricingSource: 'genuinely-free' } } as never);
    expect(r.provenance).toBe('genuinely_free');
    expect(r.inputPer1k).toBe(0);
  });

  it('estimates > 0 for unknown zero-priced catalog rows (huggingface)', () => {
    const r = catalogEffectiveCost({ ...base, id: 'meta-llama/Llama-3-70b', providerId: 'huggingface' } as never);
    expect(r.provenance).toBe('unknown');
    expect(r.inputPer1k).toBeGreaterThan(0);
    expect(r.outputPer1k).toBeGreaterThan(0);
  });

  it('falls back to _default rate when no family matches', () => {
    const r = catalogEffectiveCost({ ...base, id: 'weird-model-xyz', providerId: 'ai302' } as never);
    expect(r.provenance).toBe('unknown');
    expect(r.inputPer1k).toBe(0.002); // DEFAULT_PRICING_PER_1K._default.input
  });
});
```

- [ ] **Step 3: Rodar e ver falhar**

Run: `pnpm vitest run src/services/__tests__/catalog-effective-cost.test.ts`
Expected: FAIL (módulo não existe)

- [ ] **Step 4: Implementar**

```ts
/**
 * Catalog-level pricing provenance (Fase 1 prerequisite).
 *
 * The catalog has ~70k active rows with price 0 that are NOT free — they
 * generate real debits at their providers (huggingface inference, paid
 * aggregators). The runtime side already normalizes this
 * (cost-normalization-service); this module gives selection/admission the
 * same honesty at catalog read time, WITHOUT rewriting catalog rows.
 *
 * provenance:
 *  - 'priced'         — catalog price > 0, use as-is
 *  - 'genuinely_free' — self-hosted provider OR pricingSource declares free
 *  - 'unknown'        — zero price, no free evidence → conservative estimate
 */
import { DEFAULT_PRICING_PER_1K, matchFamilyPricing } from './cost-normalization-service';

export type CatalogPricingProvenance = 'priced' | 'genuinely_free' | 'unknown';

export interface CatalogEffectiveCost {
  inputPer1k: number;
  outputPer1k: number;
  provenance: CatalogPricingProvenance;
}

export interface CatalogCostModelLike {
  inputCostPer1k: number;
  outputCostPer1k: number;
  id: string;
  providerId: string;
  metadata?: Record<string, unknown> | null;
}

export interface SelfHostedProbe {
  isSelfHosted(providerId: string): boolean;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export function catalogEffectiveCost(
  model: CatalogCostModelLike,
  selfHosted: SelfHostedProbe = defaultProbe
): CatalogEffectiveCost {
  const inRaw = num(model.inputCostPer1k);
  const outRaw = num(model.outputCostPer1k);
  if (inRaw > 0 || outRaw > 0) {
    return { inputPer1k: inRaw, outputPer1k: outRaw, provenance: 'priced' };
  }
  const meta = model.metadata ?? {};
  if (
    meta.pricingSource === 'genuinely-free' ||
    selfHosted.isSelfHosted(model.providerId)
  ) {
    return { inputPer1k: 0, outputPer1k: 0, provenance: 'genuinely_free' };
  }
  const family = matchFamilyPricing(model.id) ?? {
    family: '_default',
    ...DEFAULT_PRICING_PER_1K._default,
  };
  return {
    inputPer1k: family.input,
    outputPer1k: family.output,
    provenance: 'unknown',
  };
}

// Lazy import pattern matches cost-normalization-service (avoids cycles).
import { getProviderOperabilityHub } from '@/core/provider-operability-hub';
const defaultProbe: SelfHostedProbe = {
  isSelfHosted: (providerId: string) => {
    try {
      return getProviderOperabilityHub().isSelfHostedProvider(providerId);
    } catch {
      return false; // fail-safe: treat as billable, never as free
    }
  },
};
```

(Ajustar imports/ordem ao estilo do arquivo real; a função pura recebe o probe injetável para testes.)

- [ ] **Step 5: Rodar e ver passar**

Run: `pnpm vitest run src/services/__tests__/catalog-effective-cost.test.ts`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/services/catalog-effective-cost.ts src/services/__tests__/catalog-effective-cost.test.ts src/services/cost-normalization-service.ts
git commit -m "feat(pricing): catalog-level effective cost with free/unknown provenance"
```

---

### Task 2: Choke point no engine (enriquecimento de modelos)

**Files:**
- Modify: `src/core/orchestration/orchestration-engine.ts:6594` (`enrichedModels`)
- Modify: `src/types/index.ts` (campo opcional no tipo `Model` de orquestração, se existir tipo próprio — `pricingProvenance?: string`)
- Test: `src/core/orchestration/__tests__/effective-cost-enrichment.test.ts` (novo)

- [ ] **Step 1: Escrever teste que falha**

Teste unitário do comportamento: dado contexto com um modelo zero-priced não-free, os models no contexto têm `inputCostPer1k > 0` e `pricingProvenance === 'unknown'`; modelo self-hosted permanece 0. (Extrair o mapeamento para função pura `applyEffectiveCatalogCosts(models, probe)` em `src/core/orchestration/effective-cost-enrichment.ts` para testar sem boot do engine.)

- [ ] **Step 2: Rodar e ver falhar**

Run: `pnpm vitest run src/core/orchestration/__tests__/effective-cost-enrichment.test.ts`
Expected: FAIL

- [ ] **Step 3: Implementar**

```ts
// src/core/orchestration/effective-cost-enrichment.ts
import { catalogEffectiveCost, type SelfHostedProbe } from '@/services/catalog-effective-cost';
import type { Model } from '@/types';

export function applyEffectiveCatalogCosts<T extends Model>(models: T[], probe?: SelfHostedProbe): T[] {
  return models.map((m) => {
    const eff = catalogEffectiveCost(
      {
        inputCostPer1k: m.inputCostPer1k as unknown as number,
        outputCostPer1k: m.outputCostPer1k as unknown as number,
        id: m.id,
        providerId: m.providerId,
        metadata: m.metadata as Record<string, unknown> | null,
      },
      probe
    );
    if (eff.provenance === 'priced') return m;
    return {
      ...m,
      inputCostPer1k: eff.inputPer1k,
      outputCostPer1k: eff.outputPer1k,
      pricingProvenance: eff.provenance,
    } as T;
  });
}
```

No engine (`buildContext`, :6594):

```ts
const enrichedModels = applyEffectiveCatalogCosts(
  constrainedModels.map((m) => modelPerformanceTracker.applyToModel(m))
);
```

Kill-switch `CFM_EFFECTIVE_COST` (default ON): `process.env.CFM_EFFECTIVE_COST !== 'false'` — OFF preserva o comportamento cru.

NOTA: `Decimal` do Prisma → garantir conversão numérica consistente com o mapping existente do model-repository (`inputCostPer1k` já chega como número no tipo de orquestração — confirmar no mapping :551-600).

- [ ] **Step 4: Rodar testes do engine**

Run: `pnpm vitest run src/core/orchestration/__tests__/effective-cost-enrichment.test.ts tests/core/orchestration/orchestration-engine.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/orchestration/effective-cost-enrichment.ts src/core/orchestration/__tests__/effective-cost-enrichment.test.ts src/core/orchestration/orchestration-engine.ts src/types/index.ts
git commit -m "feat(engine): selection pool uses effective catalog costs (CFM_EFFECTIVE_COST)"
```

---

### Task 3: Sweep de proveniência no pricing-integrity-job

**Files:**
- Modify: `src/jobs/pricing-integrity-job.ts` (nova sweep + stats)
- Test: `src/jobs/__tests__/pricing-integrity-job.test.ts` (estender; verificar existente)

- [ ] **Step 1: Escrever teste que falha**

Casos: (1) modelo self-hosted zero-priced ganha `pricingSource: 'genuinely-free'`; (2) modelo zero-priced sem evidência ganha `pricingSource: 'unknown'`; (3) modelo precificado não é tocado; (4) stats retornam contagem por provider.

- [ ] **Step 2: Rodar e ver falhar**

Run: `pnpm vitest run src/jobs/__tests__/pricing-integrity-job`
Expected: FAIL

- [ ] **Step 3: Implementar a sweep**

Adicionar `classifyCatalogPricing()` seguindo o padrão batch/cursor de `quarantineStaleModels` (:244):

```sql
SELECT uid, metadata, id, provider_id FROM models
 WHERE status = 'active'
   AND input_cost_per_1k = 0 AND output_cost_per_1k = 0
   AND ((metadata->>'pricingSource') IS NULL
        OR (metadata->>'pricingSource') NOT IN ('genuinely-free','unknown','stale-unverified'))
```

Para cada batch: self-hosted (via operability hub) → `genuinely-free`; senão → `unknown`. Preservar metadata existente (spread) e `priorPricingSource` quando sobrescrever. Estender `PricingIntegrityStats` com `classified: number` e `classifiedUnknownByProvider: Record<string, number>`.

Métrica: `ci_pricing_unknown_total{provider}` (gauge, `createGauge` em ci-metrics.ts) setada no fim da sweep.

Registrar no job runner existente (mesmo entry de `runPricingIntegrityCheckNow`, :671).

- [ ] **Step 4: Rodar e ver passar**

Run: `pnpm vitest run src/jobs/__tests__/pricing-integrity-job`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/jobs/pricing-integrity-job.ts src/jobs/__tests__/pricing-integrity-job.test.ts src/observability/ci-metrics.ts
git commit -m "feat(pricing-integrity): classify zero-priced catalog rows (genuinely-free vs unknown)"
```

---

### Task 4: Custeio marca incerteza

**Files:**
- Modify: ponto onde `execution_outcomes`/metadata de run é gravado com custo (localizar `recordExecution` / cost persistence — engine :3078/:3488 e base-strategy cost normalization)
- Test: `tests/core/orchestration/pricing-uncertain-outcome.test.ts` (novo)

- [ ] **Step 1: Escrever teste que falha**

Teste com pool contendo um modelo zero-priced (provenance `unknown` da Task 2): o outcome persistido carrega `pricingUncertain: true`. Modelo `priced`/`genuinely_free`: campo ausente.

Run: `pnpm vitest run tests/core/orchestration/pricing-uncertain-outcome.test.ts`
Expected: FAIL (campo não existe)

- [ ] **Step 2: Propagar flag**

Quando o modelo executado tinha `pricingProvenance === 'unknown'`, o outcome/metadata ganha `pricingUncertain: true`. Localizar o shape do resultado persistido e adicionar o campo do model enriquecido (já presente no pool da Task 2).

- [ ] **Step 3: Rodar teste**

Run: `pnpm vitest run tests/core/orchestration/pricing-uncertain-outcome.test.ts`
Expected: PASS

- [ ] **Step 3: Commit**

```bash
git add -A
git commit -m "feat(costs): mark outcomes of unknown-provenance models as pricingUncertain"
```

---

### Task 5: Validação runtime (obrigatória)

- [ ] **Step 1: Suíte completa**

Run: `pnpm vitest run`
Expected: PASS

- [ ] **Step 2: Boot local + verificação de custo efetivo**

Boot no padrão do projeto (Node 24, PORT=3997, DB test localhost:55432). Verificar as TRÊS superfícies do critério de aceitação 4 da spec:
1. **Seleção**: requisição com `max_cost` baixo — modelo HF unknown entra no pool com custo estimado (não 0) — visível em log de seleção/metadata.
2. **Custeio**: `recordExecution` contabiliza o custo efetivo (outcome de modelo unknown com custo estimado > 0 e `pricingUncertain: true`).
3. Modelo self-hosted (se disponível no DB test) continua custo 0 com `pricingProvenance: 'genuinely_free'`.
4. **Sweep**: rodar `runPricingIntegrityCheckNow()` contra o DB test com linhas de fixture → metadata classificado corretamente.

- [ ] **Step 3: Commit final**

```bash
git add -A && git commit -m "feat(pricing): runtime-validated effective catalog costs"
```

## Follow-ups registrados (das reviews)

- **(Task 2, minor)** `base-strategy.ts:1301-1319`: com rates enriquecidos, o `normalizeCost` pode rotular estimativa de família como `costSource` "DB-authoritative" em registros de auditoria de execução. O marcador honesto por-run vem na Task 4 (`pricingUncertain`); revisitar o label do costSource se a auditoria de custos reclamar.
- **(Task 2, fix ce47e6b7)** `ultraContext.models` do extended-thinking era decorativo (engine.execute não consome context; pool reconstruído via buildContext já enriquecido) — wrap aplicado como blindagem de refactor. Flag adjacente: `realtime-routes.ts:279-280` também monta pools próprios (seleção direta de sessão realtime, não é override de context.models) — não tocado; reavaliar se realtime ganhar budget pre-flight.
- **(Task 3, minors — precedência herdada da sweep 1)** read-modify-write de metadata inteira pode clobber escrita concorrente de fetcher; increments do counter no fim da sweep (crash mid-run sub-conta o backfill). Revisitar apenas se reconciliação de pricing reclamar.

## Follow-ups da revisão final (branch pronto p/ merge)

- **Estoque unknown não observável**: o counter mede o FLUXO de classificação; linhas taggadas `unknown` mantêm a tag mesmo se fetchers as precificarem depois. Fase 2: gauge de estoque por provider OU limpeza da tag no reprice (preferir a limpeza — tag vira "preço conhecido" de novo).
- **Mediana por provider vs tabela estática**: desvio já documentado no plano (estimador de família conservador, consistente com o runtime); aceito.
- **Literals de taxonomia em teste**: intencional — asserções com o literal fixam o valor de contrato no fio (usar a const tornaria o teste tautológico).
- **Primeiro tick prod (~70k linhas)**: updates sequenciais batch 500, timeout 30min do job — pode truncar (idempotente, retoma no dia seguinte; counter sub-conta, conhecido). Esperar churn de updatedAt + salto único do counter (~67k). Observar duração do tick e `ci_pricing_unknown_classified_total`.
