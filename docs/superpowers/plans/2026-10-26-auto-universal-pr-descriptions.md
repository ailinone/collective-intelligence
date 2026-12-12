<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# auto-universal — PR descriptions e checklist Fase 1

Preparado 2026-10-26. Merge order: **PR 1 primeiro**; PR 2 é empilhado (muda base para main após o merge do PR 1, se preferir).

---

## PR 1 — `feat/auto-universal-phase0` → `main` (11 commits, `3386d213..0634182f`)

**Title:** `fix(auto): Fase 0 — family gate na delegação do adaptive, telemetria de degradação e quality scores honestos`

**Body:**

```markdown
## Summary

Fecha o bypass do family gate na delegação do adaptive (meta-strategy), torna toda degradação visível e elimina quality scores fabricados que contaminavam o learning (CFM2-F06). Espec: `docs/superpowers/specs/2026-10-25-auto-universal-design.md` §Fase 0; plano: `docs/superpowers/plans/2026-10-25-auto-universal-phase0.md`.

- **Family gate em duas camadas**: o adaptive valida a família do sub-strategy pretendido E do fallback contra o allowlist per-request (`__gatedCollectiveFamiliesAllowed`, fallback fail-safe para env) antes de delegar; o closure `getSiblingStrategy` do engine recusa siblings gated como defesa em profundidade (`injectProviderRegistry(strategy, context?)` — 9 call sites). Fallback ladder context-aware (complex/moderate → collaborative, simple → single) com re-validação contra a policy table (fallback que falha policy OU gate → single).
- **Telemetria**: counter `ci_adaptive_degradation_total{intended_strategy, reason∈family_gate_blocked|policy_blocked|sibling_not_found}` + metadata honesta (`degraded`, `degradationReason`, `intendedSubStrategy`) + evento de observer.
- **Quality score honesto (CFM2-F06)**: removidos `?? 0.8` e `0.8` hardcoded do adaptive; scores ausentes permanecem ausentes (`undefined` ativa a medição real do engine em `__finalize`); `strategy_weights` upsert com CASE guard (NaN/ausente nunca entra no agregado).
- **Limpeza C3**: comentários/notas da policy table reescritos com critérios estruturais (evidência C3 obsoleta); contagem 33 estratégias corrigida.

## Test plan

- [x] Suítes novas: `adaptive-strategy.family-gate` (3), `adaptive-strategy.honest-quality` (3), `strategy-family-gate-auto-dispatch` estendida (+5), `strategy-weights-honest-quality` (4) — todas green
- [x] Orquestração completa: 2.264+ testes, 1 falha pré-existente conhecida (`media-planner-safety-net`, verificada idêntica no base)
- [x] **Runtime validation (boot local + HTTP real)**: gate OFF → `degraded: true` + métrica `family_gate_blocked`; gate ON → debate executa normalmente; learning registrou o score REAL do delegate (0.50), não 0.8
- [ ] CI

Follow-ups registrados no plano: corrida de re-arm em singletons (preexistente, agora security-relevante), NaN guard no upsert `learning_data`.
```

---

## PR 2 — `feat/auto-universal-pricing` → `feat/auto-universal-phase0` (10 commits, `0634182f..efa399bc`; rebase p/ main após PR 1)

**Title:** `feat(pricing): custo efetivo de catálogo — proveniência free/unknown, estimativas e pricingUncertain`

**Body:**

```markdown
## Summary

Zero no catálogo deixa de significar grátis: 69% do pool ativo (102k modelos) tem preço 0 mas gera débito real (huggingface, agregadores). Pré-requisito da Fase 1 (admissão por custo precisa de custos reais). Espec §Pré-requisito; plano: `docs/superpowers/plans/2026-10-25-auto-universal-pricing.md`.

- **`catalog-effective-cost`** (novo módulo puro): classifica cada modelo em `priced` / `genuinely_free` (self-hosted ou `pricingSource: 'genuinely-free'`) / `unknown` (zero sem evidência → estimativa conservadora por família, coerção Decimal safe).
- **Choke point único**: `buildContext` enriquece o pool via `applyEffectiveCatalogCosts` (kill-switch `CFM_EFFECTIVE_COST`, default ON, OFF = comportamento exato pré-branch; priced passa por referência, zero alocação). Wrap adicional no pool do extended-thinking (hoje decorativo — blindagem de refactor).
- **Sweep 4 no pricing-integrity-job**: `classifyCatalogPricing` taggeia linhas zero-priced no DB (`genuinely-free` p/ self-hosted, `unknown` caso contrário), batch/cursor idempotente, `priorPricingSource` preservado, roda DEPOIS da quarentena de staleness (stale nunca é sobrescrito). Counter `ci_pricing_unknown_classified_total{provider}`.
- **`pricingUncertain`**: runs que executam modelo unknown carregam a flag em `execution_outcomes.observed_metrics` — stamp no funil `createModelExecution` (executeModel* family), propagado no remap do cost-cascade e no sintetizador do consensus (herança por modelId). Reflete EXECUTADOS, não o pool.

## Test plan

- [x] Suítes novas: `catalog-effective-cost` (6), `effective-cost-enrichment` (8), `pricing-integrity-classify` (9), `pricing-uncertain-outcome` (15) — green
- [x] Regressão: `vitest.ci.config.ts` 927 arquivos / 11.044 testes; orquestração 234 arquivos / 2.288 (1 falha pré-existente conhecida)
- [x] **Runtime validation**: S1 seleção (unknown estimado $0.00609 no pre-flight vs $0 cru; priced inalterado; A/B `CFM_EFFECTIVE_COST=false` → comportamento legado), S2 custeio (flag iff unknown executou — A/B isola causa), S3 sweep em DB descartável (4/4 classificados, idempotente, priced intocado), S4 métrica exportada
- [ ] CI

## Deploy notes

- Primeiro tick 05:00 UTC classifica **~70k linhas** (updates sequenciais, batch 500, timeout 30min) — idempotente; pode truncar e retomar no dia seguinte. Esperar churn de `updatedAt` + salto único do counter (~67k). Monitorar duração do tick.
- Rollback: `CFM_EFFECTIVE_COST=false` restaura o comportamento legado de seleção sem redeploy.
- Follow-ups no plano: estoque unknown não observável (gauge ou limpeza de tag no reprice — Fase 2).
```

---

## Checklist de kickoff — Fase 1 (`feat/auto-universal-phase1`, empilhar no pricing após merge)

Plano: `docs/superpowers/plans/2026-10-25-auto-universal-phase1.md` (8 tarefas, ordem fixa).

1. Branch: `git checkout -b feat/auto-universal-phase1` (do pricing ou do main pós-merges).
2. **Task 1** `strategy-admission.ts` — property test de parity (33 estratégias × grade de contextos) ANTES de qualquer semântica nova; kill-switch `CFM_CONTEXTUAL_ADMISSION`.
3. **Task 2** trocar os **6** call sites de `evaluateAutoPolicy` no engine (grep, não line numbers — inclui pareto ~:9275) + `cogsCeilingUsd`/`preferSpeed` no gate input.
4. **Task 3** pre-flight de custo efetivo + `ci_admission_rejected_total{strategy, reason_label}`; parity test atualizado para divergência intencional do ceiling.
5. **Task 4** tabela `cogs_calibration` + job diário (min. 20 amostras/célula, `COGS_CALIBRATION_MIN_SAMPLES`) + leitor em `src/services/cogs-calibration.ts` (5min cache) + gauge `ci_cogs_ceiling_calibration_samples`; confirmar colunas reais de `execution_outcomes` antes do SQL.
6. **Task 5** flips de default (COGS budget `!== 'false'`; `isStrategyToolEnabled` `!== 'false'`; family gates opt-out — verificar precedence do canary por org em `collective-strategy-gate.ts`).
7. **Task 6** predicado de latência (depriorização ×0.5 sob `prefer_speed`, nunca bloqueio).
8. **Task 7** decay agendado de `strategy_weights` + correção de contagens stale nos comentários.
9. **Task 8** validação runtime completa (cenários do plano: max_cost baixo → downgrade observável + métrica; kill-switch OFF → paridade; strategy_invoke depth 2 recusada, 9ª invocação recusada, budget herdado; calibração muda ceiling).

**Ambiente (aprendizados validados):** Node ≥24 (`~/.nvm/versions/node/v24.5.0/bin`); `pnpm vitest` quebrado — `./node_modules/.bin/vitest run --config <config-dono>` (orquestração → `vitest.orchestration.config.ts`; broad → `vitest.ci.config.ts`; default exige Postgres via globalSetup); NUNCA `pnpm install`/`pnpm dev` sem restaurar `pnpm-lock.yaml` depois; boot local: PORT=3997, DB test `postgresql://ailin_dev:ailin_dev_password@localhost:55432/ailin_dev_test`, `DATABASE_STATEMENT_TIMEOUT=120000`, `MODEL_DISCOVERY_RUN_ON_START=false`, `MODEL_DISCOVERY_AUTO_SYNC=false`, mock OpenAI em :3998, API key seed pós-boot; Docker Desktop pode precisar de restart-cycle se travar (containers ailin-test-*).
```
