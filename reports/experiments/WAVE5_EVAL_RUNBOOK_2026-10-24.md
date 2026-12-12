<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# Wave 5 — Eval comparativo coletivas (teto $50 COGS) — RUNBOOK 2026-10-24

> **STATUS (2026-11-28): NOT EXECUTED. The "Baseline pré" named in section 0 (the July reports) is withdrawn: see the correction at the top of `AILIN-COLLECTIVE-FRONTIER-BENCHMARK-2026-07.md`.** A comparison against the best single model needs a baseline called on the provider's API outside the gateway, with the returned model id recorded; the harness for that is `api/scripts/run-public-suite-eval.ts` (arms: native single, router, default collective; bootstrap intervals; cost and latency; Pareto table).


> **Status: PRONTO PARA EXECUÇÃO OWNER-GATED.** Todo o plumbing está na main
> (deploy 673d263c+). Nada aqui gasta spend até o owner executar a Fase 0.
> Teto autorizado: **$50 no ciclo**. O guard do driver é POR EXPERIMENTO
> (`MAX_BUDGET_USD × 1.05` → pausa); a fronteira global de **$40 acumulado
> (80%)** é checada à mão entre fases (seção 3).

O runbook anterior (2026-10-22) vivia numa worktree que foi limpa; este
reconstrói o protocolo a partir do driver atual (`api/scripts/run-c3-v4.mjs`)
e do registry `C3_CONFIG_BUILDERS` (`api/src/core/experiment/c3-experiment-configs.ts`).

---

## 0. O que mudou desde o runbook antigo (bom news)

| Pré-req antigo | Status hoje |
|---|---|
| Deploy da branch feat/collective-sota | **SUPERSEDED** — waves 1–4.4 mergeadas na main e EM PROD (673d263c §24 PASS) |
| Gates das coletivas OFF | **8 gates ON em prod** (reconciliação selector §24 24/10: 51 células/17 famílias; ver memória selector-reconciliation) |
| Fonte de tarefas | Fixtures vendored na main: `humaneval_plus.jsonl` (164), `gsm8k.jsonl` (200), `livebench_reasoning.jsonl` (200) |
| Baseline "pré" | **Já existe** (jul/2026): `reports/experiments/c3-frontier-report-9590ff41.md` + `c3-frontier2-hardness-dossier-569ce880.md` |

Restam como pré-req SOMENTE credenciais/operação (seção 2).

## 1. Pergunta que a Wave 5 responde (GO/NO-GO)

> As coletivas corrigidas (waves 1–2) e expostas (wave 3) batem o melhor single
> oracle-free no tier onde a tese é testável — hard verifiable (146–155) — e no
> eixo público comparável ao mercado?

- **Primária**: `c3-ha-hard` — tarefas hard verifiable (146–155) × reps; braços =
  singles (união breadth×frontier, dinâmico do catálogo) + **consensus** (único que
  consome `answerVerifier` → best-of-N) + **blind-debate** (contraste sem verifier,
  isola o mecanismo). Oráculo = `answer_check` (judge opcional).
  **ATENÇÃO de escala**: o braço de singles NÃO tem cap por default
  (`resolveTopTierModels` inclui todos os providers elegíveis — um run histórico
  representou 45 providers). O tamanho real do experimento só se sabe no
  `c3-create`, que responde `totalExecutions` ANTES de qualquer spend — o
  protocolo da seção 3 explora isso (create → inspeciar → ajustar → rodar).
- **Baseline pré**: dossier 569ce880 (mesmo tier, protocolo H-A idêntico).
- **Piso de ruído A/A**: 0.025–0.060 (prereg v4); diferenças abaixo disso = EMPATE,
  não vitória.
- **Veredito**: `GET /v1/admin/experiment/go-no-go` + `analysis` — o driver grava
  `reports/experiments/c3-v4-<experimentId>.json` e imprime FINAL VERDICT +
  CI vs Tier-1 (Δquality, costMultiplier, conf).

**Decisão honesta que o owner precisa tomar antes da Fase 1** (não é bloqueio,
é escopo): os levers da wave 4 (`COLLECTIVE_DECIDER_POLICY_ENABLED`,
`COLLECTIVE_PAIRWISE_MARGIN_ENABLED`, `COLLECTIVE_ADAPTIVE_FANOUT_ENABLED`,
`COLLECTIVE_COGS_BUDGET_ENABLED`) estão **OFF em prod**. Com eles OFF, esta
Wave 5 prova as ondas 1–3 (correções + exposição), NÃO os levers. Para provar
os levers seria preciso um 2º passe com flags ON (≈ o mesmo COGS de novo).
Recomendação: Fase 1 com levers OFF (mede o produto shippado); levers só em
experimento dedicado se o GO sair e sobrar teto.

## 2. Pré-requisitos owner (checklist de 5 min)

1. `ADMIN_TOKEN` — bearer de key admin/owner **do ambiente alvo** (rotas
   `/v1/admin/experiment/*`; nunca a edge pública).
2. `API_BASE` — interno apenas: `http://api:3000` (overlay `ci_default`) ou
   túnel SSH ao serviço. **Nunca `https://api.ailin.one`** (Cloudflare +
   rotas admin fora do contrato público).
3. `BOOTSTRAP_BEARER_TOKEN` setado no processo da api (self-call do judge na
   calibração). Sem ele a calibração coleta 0 scores e o driver aborta com
   mensagem explícita (guard anti-falso-pass).
4. Judge financiado e alcançável (o judge é a cascade de produção em
   `JUDGE_MODE=dynamic` — provider diverso; a acurácia média vs gold é o gate).
5. Saúde do serving: quota do token de eval OK (o benchmark `retrieval` do
   Full Eval Audit veio INFRA-DEAD por 429 PLAN_QUOTA — se o token de eval
   compartilha esse plano, resolver quota ANTES, senão o run nasce vacuo).

Todas as configs escolhidas abaixo são **judge-free para o score primário**
(`answer_check` / `numeric_equals` / sandbox pass@1) — o judge só entra na
calibração do protocolo e em scoring auxiliar.

## 3. Execução (na ordem; cada fase pausa para inspeção)

Rodar de dentro de `api/` (driver fetch-only, sem runtime local). O guard de
budget do driver é **POR EXPERIMENTO** (`MAX_BUDGET_USD × 1.05` → pausa); o
teto de $50 é do CICLO — a fronteira global de $40 acumulado é checada à mão
entre fases (soma dos `totalCostUsd` no `/v1/admin/experiment/status`).

**Fórmula de dimensionamento** (vale para todos os configs H-A):

```
calls ≈ tarefas × reps × (N_singles + 5 + 6)
custo ≈ calls × $0.02–0.055/call   (histórico: 570 calls ≈ $11–29)
```

`N_singles` é DINÂMICO (todos os providers elegíveis; 45 observado num run) e
só se conhece no `totalExecutions` devolvido pelo `c3-create` — que é GRATUITO
(cria o experimento inativo; sem run não há spend). Por isso o protocolo abaixo
sempre inspeciona antes de rodar. `EXPERIMENT_TOP_TIER_MAX_PROVIDERS` (cap de
breadth) é lido NO PROCESSO da API — mudá-lo exige compose+deploy; o default
deste runbook é dimensionar por `TASK_INDICES`/`REPETITIONS` em vez disso.

### Fase 0 — Smoke de plumbing + medição de N (~$2–9)
```bash
API_BASE=... ADMIN_TOKEN=... JUDGE_MODE=dynamic \
MAX_BUDGET_USD=9 CONFIG_KEY=c3-ha-verifiable-minirun \
TASK_INDICES=116 REPETITIONS=3 \
node scripts/run-c3-v4.mjs
```
- 1 tarefa verificadora (116) × 3 reps do minirun H-A (braços = singles +
  consensus + blind-debate; tasks 116–125 são o tier verificador).
- O log do driver imprime `✓ Created <id> — N planned executions across M arms`:
  **anote N (singles) e M** — é o insumo da fórmula para as fases seguintes.
- **Gate de fumaça**: todos os braços executam de fato (sem 422
  `strategy_gate_disabled`), go-no-go endpoint responde, relatório gravado,
  custo/call real ≈ `totalCostUsd / completed`.
- Se um braço coletivo vier vazio/422: checar gate per-org do token de eval
  (canary `Organization.settings.collectiveStrategyConfig`) — o gate global
  já está ON, mas o canary per-org pode negar o org do token.

### Fase 1 — A prova da tese: `c3-ha-hard` (cap $15)
**Passo 1 — create de inspeção (custo zero)**:
```bash
curl -s -X POST "$API_BASE/v1/admin/experiment/c3-create" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"configKey":"c3-ha-hard","overrides":{"repetitions":3,"maxBudgetUsd":15}}'
# → anote totalExecutions e o experimentId (NÃO dê run neste).
```
**Passo 2 — dimensionar**: com N da Fase 0, escolha `TASK_INDICES` (do tier
146–155) para que `tarefas × 3 × (N+11) × custo/call ≤ $15`. Referência:
- N ≤ 12 → 10 tarefas (integral 146–155), como projetado (~510 calls);
- N ≤ 25 → 5–6 tarefas;
- N > 25 → 3–4 tarefas, ou reps 2, ou (decisão owner) setar
  `EXPERIMENT_TOP_TIER_MAX_PROVIDERS=10` no env da api + redeploy.

**Passo 3 — rodar** (o driver cria um NOVO experimento com os overrides e
executa; o de inspeção fica inativo, custo zero):
```bash
API_BASE=... ADMIN_TOKEN=... JUDGE_MODE=dynamic \
MAX_BUDGET_USD=15 CONFIG_KEY=c3-ha-hard \
TASK_INDICES=146,148,150,152,154 REPETITIONS=3 \
node scripts/run-c3-v4.mjs
```
- Comparar contra o dossier 569ce880 no MESMO tier. GO/NO-GO explícito do
  engine decide; empate dentro do piso A/A não é GO.

### Fase 2 — Eixo público (só se sobrar teto; cap $10)
```bash
# GSM8K amostrado via TASK_INDICES (o runner FILTRA o universe do builder por
# esses índices — 0..49 = primeiros 50 problemas; loader atribui índices 0-based).
API_BASE=... ADMIN_TOKEN=... JUDGE_MODE=dynamic \
MAX_BUDGET_USD=10 CONFIG_KEY=ailin-gsm8k \
TASK_INDICES=0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49 \
node scripts/run-c3-v4.mjs
```
- **Dimensionar igual à Fase 1**: com N grande, 50 problemas NÃO cabem no $10
  (50 × (N+10) calls; N=45 → 2750 calls). Regra: `problemas ≤ $10 / ((N+10) ×
  custo/call)`. Com N=45 → ~8–15 problemas apenas; se isso for pouco para um
  intervalo útil, PULAR a Fase 2 e preservar o teto (a Fase 1 é a que decide
  GO/NO-GO).
- Se o guard pausar: `RESUME_EXPERIMENT_ID=<id>` após decisão (o runner
  reconstrói o completed-set do DB e não repaga o que rodou), ou aceitar a
  amostra parcial (score é por-problema).
- HumanEval+ (164 problemas) e LiveBench (oracle-free, frontier-as-members)
  ficam como extensão FORA do teto de $50 — cada um ≈ $25–40+ no tamanho
  integral. Não cabem junto no teto; são follow-up.

### Regras de aborto/retomada (valem para todas as fases)
- Driver pausa sozinho em `MAX_BUDGET_USD × 1.05` e sai com código 1.
- Retomada: `RESUME_EXPERIMENT_ID=<id>` (mesmo protocolo/judge — NUNCA
  cross-judge).
- Teto global do dia: somar `totalCostUsd` dos status de todos os experimentos
  do dia antes de cada fase; se ≥ $40 acumulado, PARAR (o teto de $50 é do
  ciclo, não por experimento).

## 4. Pós-run (sessão, não owner)

1. Relatórios: os JSONs em `reports/experiments/c3-v4-<id>.json` + comparação
   escrita vs 9590ff41/569ce880 (per-família e agregado).
2. GO ⇒ coletivas permanecem/expandem exposição; NO-GO ⇒ famílias voltam a
   flag OFF e o gap vai para o register com o Δ medido.
3. A07 (braço single-best-of-n, research/cfm-exp-a4-arm) continua owner-gated
   separado (≤$150 próprio) — não misturar com este teto.

## 5. Riscos conhecidos

- **429 PLAN_QUOTA**: já matou um benchmark como INFRA-DEAD; o verdict step do
  Full Eval Audit hoje pega isso (exit 4). O driver NÃO tem esse gate — um run
  com >20% de 429 produz score fake-baixo. Mitigação: conferir no relatório a
  taxa de erros HTTP por braço antes de ler o veredito.
- **Catálogo dinâmico**: os singles são eleitos do catálogo VIVO; se o catálogo
  mudou desde jul/2026 (mudou — 51 células), a comparação "pré vs pós" de
  singles não é ceteris paribus por modelo. O dado comparável é o AGREGADO
  (melhor single do dia vs coletiva do dia), que é a tese.
- **Concorrência**: os builders públicos já vêm com `maxConcurrency: 3` +
  `delayBetweenCallsMs: 2000` (lição dos 429 de 2026-06-29). Não aumentar.
- Fila do runner (#894/PR #914): o run é contra PROD direto (overlay), não
  passa pelo GHA — imune à fila, mas ocupa o manager por até ~1h por fase.
