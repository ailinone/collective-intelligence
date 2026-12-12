// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Access policy of every route the API serves (see route-policy-gate.ts for the classes).
 *
 * Keyed by `<METHOD> <route pattern>`, exactly as the route is registered. A route missing here
 * stops the boot (`ROUTE_POLICY_MODE=enforce`) and fails
 * `src/tests/security/route-policy-inventory.test.ts`, which scans the route tree and prints the
 * missing lines. Choose the class by how the route is authenticated today, never wider:
 * `PRINCIPAL` for anything under `/v1`, `/console/api` or `/internal` that the global hook
 * authenticates; `PLATFORM_ADMIN` when the route is platform-operator only;
 * `PRINCIPAL_DEDICATED_KEYS` only for the routes the anonymous-guest and chat-free-tier keys were
 * provisioned for.
 */

import type { RoutePolicy } from './route-policy-gate';

const PUBLIC: RoutePolicy = { access: 'public' };
const SELF: RoutePolicy = { access: 'self' };
const SELF_PLATFORM_ADMIN: RoutePolicy = { access: 'self', platformAdmin: true };
const SERVICE: RoutePolicy = { access: 'service' };
const PRINCIPAL: RoutePolicy = { access: 'principal' };
const PLATFORM_ADMIN: RoutePolicy = { access: 'principal', platformAdmin: true };
const PRINCIPAL_DEDICATED_KEYS: RoutePolicy = { access: 'principal', dedicatedKeys: true };

export const ROUTE_POLICY_MANIFEST: Readonly<Record<string, RoutePolicy>> = Object.freeze({
  // api/routes/admin/discovery.ts
  'POST /v1/admin/discovery/trigger': PRINCIPAL,
  'GET /v1/admin/discovery/stats': PRINCIPAL,
  'POST /v1/admin/discovery/scheduled': PRINCIPAL,
  // broadcast/api/routes/broadcast-admin.routes.ts
  'POST /v1/admin/broadcast/erasure': PRINCIPAL,
  'POST /v1/admin/broadcast/dlq/:id/replay': PRINCIPAL,
  'GET /v1/admin/broadcast/dlq': PRINCIPAL,
  // broadcast/api/routes/broadcast-destinations.routes.ts
  'POST /v1/broadcast/destinations': PRINCIPAL,
  'GET /v1/broadcast/destinations': PRINCIPAL,
  'GET /v1/broadcast/destinations/:id': PRINCIPAL,
  'PATCH /v1/broadcast/destinations/:id': PRINCIPAL,
  'DELETE /v1/broadcast/destinations/:id': PRINCIPAL,
  // index.ts
  'GET /documentation': PUBLIC,
  // routes/admin/admin-routes.ts
  'GET /v1/admin/users': PRINCIPAL,
  'DELETE /v1/admin/users/:id': PRINCIPAL,
  // routes/admin/api-key-rotation-routes.ts
  'POST /v1/admin/api-keys/rotate/:keyId': PRINCIPAL,
  'GET /v1/admin/api-keys/rotation-status': PRINCIPAL,
  'POST /v1/admin/api-keys/auto-rotate/enable': PRINCIPAL,
  'GET /v1/admin/api-keys/rotation-logs': PRINCIPAL,
  // routes/admin/benchmark-admin-routes.ts
  'GET /v1/admin/benchmark/status': PLATFORM_ADMIN,
  'POST /v1/admin/benchmark/run': PLATFORM_ADMIN,
  'GET /v1/admin/benchmark/runs': PLATFORM_ADMIN,
  'GET /v1/admin/benchmark/runs/:runId': PLATFORM_ADMIN,
  'GET /v1/admin/benchmark/reward-integrity': PLATFORM_ADMIN,
  'GET /v1/admin/benchmark/gaming-signals': PLATFORM_ADMIN,
  'GET /v1/admin/benchmark/bandit': PLATFORM_ADMIN,
  'GET /v1/admin/benchmark/bandit/snapshots': PLATFORM_ADMIN,
  'POST /v1/admin/benchmark/bandit/snapshot': PLATFORM_ADMIN,
  'GET /v1/admin/benchmark/suite-stats': PLATFORM_ADMIN,
  'GET /v1/admin/benchmark/archive': PLATFORM_ADMIN,
  'GET /v1/admin/benchmark/archive/recommend': PLATFORM_ADMIN,
  'GET /v1/admin/benchmark/triage': PLATFORM_ADMIN,
  'POST /v1/admin/benchmark/triage/calibrate': PLATFORM_ADMIN,
  'POST /v1/admin/benchmark/triage/reset-rules': PLATFORM_ADMIN,
  'GET /v1/admin/benchmark/quality-targets': PLATFORM_ADMIN,
  'POST /v1/admin/benchmark/quality-targets/refresh': PLATFORM_ADMIN,
  'GET /v1/admin/benchmark/pareto': PLATFORM_ADMIN,
  'GET /v1/admin/benchmark/pareto/history': PLATFORM_ADMIN,
  'GET /v1/admin/benchmark/knowledge-graph': PLATFORM_ADMIN,
  // routes/admin/catalog-attribute-drafts-admin-routes.ts
  'GET /v1/admin/catalog/attribute-drafts': PLATFORM_ADMIN,
  'POST /v1/admin/catalog/attribute-drafts/:id/promote': PLATFORM_ADMIN,
  // routes/admin/dlq-routes.ts
  'GET /admin/queues/dlq': SELF_PLATFORM_ADMIN,
  'GET /admin/queues/dlq/:queue': SELF_PLATFORM_ADMIN,
  'POST /admin/queues/dlq/:queue/:jobId/replay': SELF_PLATFORM_ADMIN,
  // routes/admin/evaluation-admin-routes.ts
  'GET /v1/admin/evaluation/drift': PLATFORM_ADMIN,
  'POST /v1/admin/evaluation/drift/detect': PLATFORM_ADMIN,
  'GET /v1/admin/evaluation/learning': PLATFORM_ADMIN,
  'POST /v1/admin/evaluation/learning/validate': PLATFORM_ADMIN,
  'GET /v1/admin/evaluation/outcomes': PLATFORM_ADMIN,
  'GET /v1/admin/evaluation/health': PLATFORM_ADMIN,
  'GET /v1/admin/evaluation/shadow': PLATFORM_ADMIN,
  'POST /v1/admin/evaluation/shadow/promote': PLATFORM_ADMIN,
  'GET /v1/admin/evaluation/competitive': PLATFORM_ADMIN,
  'GET /v1/admin/evaluation/rollbacks': PLATFORM_ADMIN,
  'POST /v1/admin/evaluation/pipeline': PLATFORM_ADMIN,
  // routes/admin/experiment-admin-routes.ts
  'POST /v1/admin/experiment/create': PLATFORM_ADMIN,
  'POST /v1/admin/experiment/run': PLATFORM_ADMIN,
  'GET /v1/admin/experiment/status': PLATFORM_ADMIN,
  'POST /v1/admin/experiment/pause': PLATFORM_ADMIN,
  'GET /v1/admin/experiment/results': PLATFORM_ADMIN,
  'GET /v1/admin/experiment/analysis': PLATFORM_ADMIN,
  'GET /v1/admin/experiment/report': PLATFORM_ADMIN,
  'GET /v1/admin/experiment/history': PLATFORM_ADMIN,
  'GET /v1/admin/experiment/suite': PLATFORM_ADMIN,
  'GET /v1/admin/experiment/go-no-go': PLATFORM_ADMIN,
  'GET /v1/admin/experiment/segmented-benchmark': PLATFORM_ADMIN,
  'GET /v1/admin/experiment/strategy-matrix': PLATFORM_ADMIN,
  'POST /v1/admin/experiment/calibrate-judge': PLATFORM_ADMIN,
  'GET /v1/admin/experiment/c3-configs': PLATFORM_ADMIN,
  'POST /v1/admin/experiment/c3-create': PLATFORM_ADMIN,
  // routes/admin/operability-admin-routes.ts
  'GET /v1/admin/operability/health': PLATFORM_ADMIN,
  'GET /v1/admin/operability/discovery': PLATFORM_ADMIN,
  'GET /v1/admin/operability/pool': PLATFORM_ADMIN,
  'GET /v1/admin/operability/traces': PLATFORM_ADMIN,
  'GET /v1/admin/operability/semantic-index': PLATFORM_ADMIN,
  'POST /v1/admin/operability/discover-now': PLATFORM_ADMIN,
  'POST /v1/admin/operability/rebuild-index': PLATFORM_ADMIN,
  // routes/admin/org-governance-routes.ts
  'PUT /v1/admin/organizations/:id/budget': PRINCIPAL,
  'GET /v1/admin/organizations/:id/cost-status': PRINCIPAL,
  'POST /v1/admin/organizations/:id/policy': PRINCIPAL,
  'GET /v1/admin/audit': PRINCIPAL,
  // routes/admin/organization-media-planner-routes.ts
  'PATCH /v1/admin/organizations/:id/media-planner-config': PRINCIPAL,
  'GET /v1/admin/organizations/:id/media-planner-config': PRINCIPAL,
  // routes/admin/training-consent-routes.ts
  'GET /v1/admin/organizations/:id/training-consent': PRINCIPAL,
  'PUT /v1/admin/organizations/:id/training-consent': PRINCIPAL,
  'DELETE /v1/admin/organizations/:id/training-consent': PRINCIPAL,
  // routes/admin/provider-credential-routes.ts
  'GET /v1/admin/organizations/:id/provider-credentials': PRINCIPAL,
  'PUT /v1/admin/organizations/:id/provider-credentials/:provider': PRINCIPAL,
  'DELETE /v1/admin/organizations/:id/provider-credentials/:provider': PRINCIPAL,
  // routes/admin/training-data-admin-routes.ts
  'POST /v1/admin/training-data/export': PLATFORM_ADMIN,
  'GET /v1/admin/training-data/state': PLATFORM_ADMIN,
  // routes/agents/agents-routes.ts
  'POST /v1/agents': PRINCIPAL,
  'GET /v1/agents': PRINCIPAL,
  'GET /v1/agents/:agentId': PRINCIPAL,
  'PATCH /v1/agents/:agentId': PRINCIPAL,
  'DELETE /v1/agents/:agentId': PRINCIPAL,
  'POST /v1/agents/:agentId/runs': PRINCIPAL,
  'GET /v1/agents/:agentId/runs': PRINCIPAL,
  'GET /v1/agents/runs/:runId': PRINCIPAL,
  'POST /v1/agents/runs/:runId/cancel': PRINCIPAL,
  // routes/agents/agent-memory-routes.ts
  'POST /v1/agents/:agentId/memories': PRINCIPAL,
  'GET /v1/agents/:agentId/memories': PRINCIPAL,
  'DELETE /v1/agents/:agentId/memories': PRINCIPAL,
  // routes/agents/agent-approval-routes.ts
  'GET /v1/agents/runs/:runId/approvals': PRINCIPAL,
  'POST /v1/agents/runs/:runId/approvals/:approvalId': PRINCIPAL,
  'GET /v1/agents/runs/:runId/receipts': PRINCIPAL,
  'GET /v1/agents/runs/:runId/events': PRINCIPAL,
  // routes/agents/mcp-server-routes.ts
  'GET /v1/mcp/servers': PRINCIPAL,
  'POST /v1/mcp/servers': PRINCIPAL,
  'DELETE /v1/mcp/servers/:serverId': PRINCIPAL,
  'POST /v1/mcp/servers/:serverId/discover': PRINCIPAL,
  'GET /v1/mcp/servers/:serverId/tools': PRINCIPAL,
  'POST /v1/mcp/servers/:serverId/tools/:toolName/approve': PRINCIPAL,
  // routes/api-keys/api-keys-routes-clean.ts
  'GET /v1/api-keys': PRINCIPAL,
  'POST /v1/api-keys/:keyId/rotate': PRINCIPAL,
  // routes/assistants/assistants-routes.ts
  'POST /v1/assistants': PRINCIPAL,
  'GET /v1/assistants/:assistant_id': PRINCIPAL,
  'POST /v1/assistants/:assistant_id': PRINCIPAL,
  'DELETE /v1/assistants/:assistant_id': PRINCIPAL,
  'GET /v1/assistants': PRINCIPAL,
  'POST /v1/assistants/:assistant_id/files': PRINCIPAL,
  'GET /v1/assistants/:assistant_id/files': PRINCIPAL,
  'GET /v1/assistants/:assistant_id/files/:file_id': PRINCIPAL,
  'DELETE /v1/assistants/:assistant_id/files/:file_id': PRINCIPAL,
  // routes/audio/audio-routes.ts
  'POST /v1/audio/speech': PRINCIPAL,
  'POST /v1/audio/transcriptions': PRINCIPAL,
  'POST /v1/audio/translations': PRINCIPAL,
  // routes/auth/auth-routes-clean.ts
  'POST /v1/auth/challenge': PUBLIC,
  'POST /v1/auth/email-challenge': PUBLIC,
  'POST /v1/auth/register': PUBLIC,
  'POST /v1/auth/login': PUBLIC,
  'POST /v1/auth/login-with-code': PRINCIPAL,
  'POST /v1/auth/logout': PRINCIPAL,
  'POST /v1/auth/refresh': PUBLIC,
  'GET /v1/auth/api-keys': PRINCIPAL,
  'POST /v1/auth/api-keys': PRINCIPAL,
  'DELETE /v1/auth/api-keys/:id': PRINCIPAL,
  // routes/batches/batches-routes.ts
  'POST /v1/batches': PRINCIPAL,
  'GET /v1/batches/:batch_id': PRINCIPAL,
  'POST /v1/batches/:batch_id/cancel': PRINCIPAL,
  'GET /v1/batches': PRINCIPAL,
  // routes/cache/cache-routes.ts
  'GET /v1/cache/value': PRINCIPAL,
  'POST /v1/cache/value': PRINCIPAL,
  'DELETE /v1/cache/value': PRINCIPAL,
  'POST /v1/cache/clear': PRINCIPAL,
  'GET /v1/cache/stats': PRINCIPAL,
  // routes/capabilities/capabilities-routes.ts
  'POST /v1/capabilities/:capability/execute': PRINCIPAL,
  'POST /v1/capabilities/:capability/stream': PRINCIPAL,
  'GET /v1/capabilities/:capability/health': PRINCIPAL,
  'GET /v1/capabilities': PRINCIPAL,
  'POST /v1/capabilities/media-plan/execute': PRINCIPAL,
  // routes/capabilities/capabilities-search-routes.ts
  'GET /v1/capabilities/ontology/search': PRINCIPAL,
  'GET /v1/capabilities/models/search': PRINCIPAL,
  // routes/capabilities/hcra-search-routes.ts
  'GET /v1/hcra/health': PUBLIC,
  'GET /v1/hcra/capabilities': PRINCIPAL,
  'GET /v1/hcra/capabilities/expand': PRINCIPAL,
  'GET /v1/hcra/capabilities/facets': PRINCIPAL,
  'GET /v1/hcra/capabilities/*': PRINCIPAL,
  'GET /v1/hcra/models': PRINCIPAL,
  // routes/chat/chat-routes.ts
  'GET /v1/runs/:runId/events': PRINCIPAL_DEDICATED_KEYS,
  'POST /v1/chat/completions': PRINCIPAL_DEDICATED_KEYS,
  'GET /v1/provider-capabilities': PRINCIPAL,
  // routes/code-execution/code-execution-routes.ts
  'POST /v1/code/execute': PRINCIPAL,
  // routes/codebase/codebase-analysis-routes.ts
  'POST /v1/codebase/analysis': PRINCIPAL,
  'POST /v1/search/semantic': PRINCIPAL,
  'GET /v1/codebase/symbols': PRINCIPAL,
  'GET /v1/codebase/references': PRINCIPAL,
  'GET /v1/codebase/dependencies': PRINCIPAL,
  'GET /v1/codebase/checkpoint': PRINCIPAL,
  'GET /v1/codebase/stats': PRINCIPAL,
  // routes/codebase/codebase-routes.ts
  'POST /v1/codebase/sync': PRINCIPAL,
  'POST /v1/search/codebase': PRINCIPAL,
  'POST /v1/codebase/analysis/sync': PRINCIPAL,
  'POST /v1/codebase/search/semantic': PRINCIPAL,
  'GET /v1/codebase/symbols/references': PRINCIPAL,
  'GET /v1/codebase/files/symbols': PRINCIPAL,
  // routes/collective-intelligence/ci-routes.ts
  'GET /v1/collective-intelligence/learning-scope': PRINCIPAL,
  'GET /v1/memory/stats': PRINCIPAL,
  'POST /v1/workflows/create': PRINCIPAL,
  'POST /v1/workflows/execute': PRINCIPAL,
  'GET /v1/runs/:runId': PRINCIPAL,
  'POST /v1/runs/:runId/cancel': PRINCIPAL,
  'GET /v1/reasoning/:requestId': PRINCIPAL,
  'GET /v1/reasoning/:requestId/explain': PRINCIPAL,
  'GET /v1/critique/config': PRINCIPAL,
  // routes/collective-intelligence/memory-routes.ts
  'POST /v1/memory': PRINCIPAL,
  'POST /v1/memory/search': PRINCIPAL,
  'GET /v1/memory': PRINCIPAL,
  'DELETE /v1/memory': PRINCIPAL,
  'DELETE /v1/memory/:memoryId': PRINCIPAL,
  // routes/collective/collective-routes.ts
  'GET /v1/collective/runs/:id': PRINCIPAL,
  'GET /v1/collective/runs/:id/trace': PRINCIPAL,
  'GET /v1/collective/runs': PRINCIPAL,
  // routes/context-caching/context-caching-routes.ts
  'POST /v1/caching/contexts': PRINCIPAL,
  'GET /v1/caching/contexts': PRINCIPAL,
  'GET /v1/caching/contexts/:context_id': PRINCIPAL,
  'DELETE /v1/caching/contexts/:context_id': PRINCIPAL,
  'POST /v1/caching/contexts/:context_id/use': PRINCIPAL,
  // routes/decisions/decisions-routes.ts
  'POST /v1/decisions': PRINCIPAL,
  'GET /v1/decisions': PRINCIPAL,
  'GET /v1/decisions/:decisionId': PRINCIPAL,
  'PATCH /v1/decisions/:decisionId': PRINCIPAL,
  'GET /v1/routing-decisions': PRINCIPAL,
  // routes/feedback/feedback-routes.ts
  'POST /v1/feedback': PRINCIPAL,
  // routes/feedback/ensemble-decide-routes.ts (R2-07: learned router in shadow, calls no provider)
  'POST /v1/ensemble/decide': PRINCIPAL,
  // routes/embeddings/embeddings-routes.ts
  'POST /v1/embeddings': PRINCIPAL,
  'POST /v1/embeddings/create': PRINCIPAL,
  // routes/enterprise/billing-routes.ts
  'GET /v1/enterprise/billing/config': PRINCIPAL,
  'GET /v1/enterprise/billing/payment-methods': PRINCIPAL,
  'POST /v1/enterprise/billing/payment-methods/setup-intent': PRINCIPAL,
  'POST /v1/enterprise/billing/payment-methods/attach': PRINCIPAL,
  'DELETE /v1/enterprise/billing/payment-methods/:paymentMethodId': PRINCIPAL,
  'PUT /v1/enterprise/billing/config': PRINCIPAL,
  'GET /v1/enterprise/billing/plans': PRINCIPAL,
  'POST /v1/enterprise/billing/invoices': PRINCIPAL,
  'GET /v1/enterprise/billing/invoices': PRINCIPAL,
  'GET /v1/enterprise/billing/invoices/:invoiceId': PRINCIPAL,
  'POST /v1/enterprise/billing/invoices/:invoiceId/pay': PRINCIPAL,
  'POST /v1/enterprise/billing/subscriptions': PRINCIPAL,
  'GET /v1/enterprise/billing/subscriptions': PRINCIPAL,
  'POST /v1/enterprise/billing/subscriptions/:subscriptionId/cancel': PRINCIPAL,
  // routes/enterprise/billing-webhooks.ts
  'POST /v1/billing/webhooks/stripe': PRINCIPAL,
  // routes/enterprise/quotas-routes.ts
  'GET /v1/enterprise/quotas': PRINCIPAL,
  'POST /v1/enterprise/quotas': PLATFORM_ADMIN,
  'POST /v1/enterprise/quotas/check': PRINCIPAL,
  'POST /v1/enterprise/quotas/usage': PRINCIPAL,
  'POST /v1/enterprise/quotas/reset': PLATFORM_ADMIN,
  'GET /v1/enterprise/quotas/current': PRINCIPAL,
  // routes/enterprise/usage-analytics-routes.ts
  'POST /v1/enterprise/usage/events': PRINCIPAL,
  'GET /v1/enterprise/usage/metrics': PRINCIPAL,
  // routes/extended-thinking/extended-thinking-routes.ts
  'POST /v1/chat/completions/extended-thinking': PRINCIPAL,
  'POST /v1/chat/completions/ultra-thinking': PRINCIPAL,
  // routes/files/files-routes.ts
  'POST /v1/files': PRINCIPAL,
  'GET /v1/files': PRINCIPAL,
  'GET /v1/files/:file_id': PRINCIPAL,
  'DELETE /v1/files/:file_id': PRINCIPAL,
  'GET /v1/files/:file_id/content': PRINCIPAL,
  // routes/fine-tuning/fine-tuning-routes.ts
  'POST /v1/fine_tuning/jobs': PRINCIPAL,
  'GET /v1/fine_tuning/jobs': PRINCIPAL,
  'GET /v1/fine_tuning/jobs/:job_id': PRINCIPAL,
  'POST /v1/fine_tuning/jobs/:job_id/cancel': PRINCIPAL,
  'GET /v1/fine_tuning/jobs/:job_id/events': PRINCIPAL,
  'GET /v1/fine_tuning/jobs/:job_id/checkpoints': PRINCIPAL,
  'DELETE /v1/fine_tuning/jobs/:job_id': PRINCIPAL,
  // routes/google-maps/google-maps-routes.ts
  'POST /v1/tools/google-maps/search': PRINCIPAL,
  'POST /v1/tools/google-maps/geocode': PRINCIPAL,
  'POST /v1/tools/google-maps/reverse-geocode': PRINCIPAL,
  'POST /v1/tools/google-maps/directions': PRINCIPAL,
  'POST /v1/tools/google-maps/place-details': PRINCIPAL,
  'POST /v1/tools/google-maps': PRINCIPAL,
  // routes/health/health-probes.ts
  'GET /health': PUBLIC,
  'GET /health/live': PUBLIC,
  'GET /health/ready': PUBLIC,
  'GET /health/providers': PUBLIC,
  'GET /health/startup': PUBLIC,
  // routes/health/provider-health-routes.ts
  'GET /v1/health/providers': PRINCIPAL,
  'GET /v1/health/providers/:providerName': PRINCIPAL,
  // routes/images/images-routes.ts
  'POST /v1/images/generations': PRINCIPAL,
  'POST /v1/images/edits': PRINCIPAL,
  'POST /v1/images/variations': PRINCIPAL,
  // routes/internal/internal-api-keys-routes.ts
  'GET /v1/internal/api-keys': SERVICE,
  'POST /v1/internal/api-keys': SERVICE,
  'DELETE /v1/internal/api-keys/:id': SERVICE,
  // routes/internal/internal-usage-routes.ts
  'GET /v1/internal/usage': SERVICE,
  // routes/internal/internal-wallet-routes.ts
  'GET /v1/internal/wallet/balance': SERVICE,
  'POST /v1/internal/wallet/topup': SERVICE,
  'GET /v1/internal/wallet/org-balance': SERVICE,
  'POST /v1/internal/wallet/grant': SERVICE,
  'POST /v1/internal/wallet/grant/reverse': SERVICE,
  'POST /v1/internal/billing/checkout-credits': SERVICE,
  // routes/jobs/jobs-routes.ts
  'GET /v1/jobs': PRINCIPAL,
  'GET /v1/jobs/:id': PRINCIPAL,
  // routes/jwks-routes.ts
  'GET /.well-known/jwks.json': PUBLIC,
  'GET /console/api/v1/jwks': PUBLIC,
  'GET /internal/jwks/status': PRINCIPAL,
  // routes/legal/source-offer.ts
  'GET /source': PUBLIC,
  'GET /license': PUBLIC,
  // routes/logs/logs-routes.ts
  'GET /v1/logs': PRINCIPAL,
  'GET /v1/logs/:requestId': PRINCIPAL,
  // routes/metrics/metrics-route.ts
  'GET /metrics': PUBLIC,
  'GET /metrics/prompts': PUBLIC,
  // routes/models/models-config-routes.ts
  'POST /v1/models/configure': SELF,
  // routes/models/models-routes.ts
  'GET /v1/models': PUBLIC,
  'GET /v1/models/list': PUBLIC,
  'GET /v1/models/:id': PUBLIC,
  // routes/models/models-strategies-routes.ts
  'GET /v1/models/strategies': PUBLIC,
  // routes/moderations/moderations-routes.ts
  'POST /v1/moderations': PRINCIPAL,
  'POST /v1/moderations/policies': PRINCIPAL,
  'GET /v1/moderations/policies': PRINCIPAL,
  'GET /v1/moderations/policies/:id': PRINCIPAL,
  'DELETE /v1/moderations/policies/:id': PRINCIPAL,
  // routes/nonce-routes.ts
  'GET /v1/nonce': PRINCIPAL,
  // routes/observability/ci-dashboard-routes.ts
  'GET /v1/ci/dashboard/health': PRINCIPAL,
  'GET /v1/ci/dashboard/strategies': PRINCIPAL,
  'GET /v1/ci/dashboard/models': PRINCIPAL,
  'GET /v1/ci/dashboard/learning': PRINCIPAL,
  'GET /v1/ci/dashboard/cache': PRINCIPAL,
  'GET /v1/ci/dashboard/overview': PRINCIPAL,
  // routes/orchestration/orchestration-routes.ts
  'GET /v1/orchestration/strategies': PRINCIPAL,
  // routes/organization/organization-routes-clean.ts
  'GET /v1/organizations': PLATFORM_ADMIN,
  'GET /v1/organizations/:id': PRINCIPAL,
  'PUT /v1/organizations/:id': PRINCIPAL,
  'GET /v1/organizations/:id/members': PRINCIPAL,
  'DELETE /v1/organizations/:id/members/:userId': PRINCIPAL,
  // routes/organization/organization-settings-routes.ts
  'PATCH /v1/organization/settings': PRINCIPAL,
  // routes/pdf/pdf-routes.ts
  'POST /v1/pdf/analyze': PRINCIPAL,
  // routes/projects/projects-routes-clean.ts
  'GET /v1/projects': PRINCIPAL,
  'POST /v1/projects': PRINCIPAL,
  'GET /v1/projects/:idOrSlug': PRINCIPAL,
  'PATCH /v1/projects/:idOrSlug': PRINCIPAL,
  'POST /v1/projects/:idOrSlug/archive': PRINCIPAL,
  'POST /v1/projects/:idOrSlug/restore': PRINCIPAL,
  // routes/providers/providers-routes.ts
  'GET /v1/providers': PRINCIPAL,
  'GET /v1/providers/:id': PRINCIPAL,
  // routes/queue/queue-routes.ts
  'GET /v1/queue/status/:id': PRINCIPAL,
  'DELETE /v1/queue/status/:id': PRINCIPAL,
  // routes/realtime/realtime-routes.ts
  'POST /v1/realtime/session': PRINCIPAL,
  'GET /v1/realtime': PRINCIPAL,
  // routes/rerank/rerank-routes.ts
  'POST /v1/rerank': PRINCIPAL,
  'POST /v1/retrieval': PRINCIPAL,
  // routes/responses/responses-routes.ts
  'POST /v1/responses': PRINCIPAL,
  'GET /v1/responses/:response_id': PRINCIPAL,
  'DELETE /v1/responses/:response_id': PRINCIPAL,
  // routes/search/search-routes.ts
  'POST /v1/search': PRINCIPAL,
  'POST /v1/grounding/extract': PRINCIPAL,
  // routes/status/status-routes.ts
  'GET /v1/status/health': PUBLIC,
  'GET /v1/status/ready': PUBLIC,
  'GET /v1/status': PUBLIC,
  // routes/threads/threads-routes.ts
  'POST /v1/threads': PRINCIPAL,
  'GET /v1/threads/:thread_id': PRINCIPAL,
  'POST /v1/threads/:thread_id': PRINCIPAL,
  'DELETE /v1/threads/:thread_id': PRINCIPAL,
  'POST /v1/threads/:thread_id/messages': PRINCIPAL,
  'GET /v1/threads/:thread_id/messages': PRINCIPAL,
  'POST /v1/threads/:thread_id/runs': PRINCIPAL,
  'GET /v1/threads/:thread_id/runs': PRINCIPAL,
  'GET /v1/threads/:thread_id/runs/:run_id': PRINCIPAL,
  'GET /v1/threads/:thread_id/messages/:message_id': PRINCIPAL,
  'POST /v1/threads/:thread_id/messages/:message_id': PRINCIPAL,
  'DELETE /v1/threads/:thread_id/messages/:message_id': PRINCIPAL,
  'POST /v1/threads/:thread_id/runs/:run_id/submit_tool_outputs': PRINCIPAL,
  'POST /v1/threads/:thread_id/runs/:run_id/cancel': PRINCIPAL,
  'GET /v1/threads/:thread_id/runs/:run_id/steps': PRINCIPAL,
  'GET /v1/threads/:thread_id/runs/:run_id/steps/:step_id': PRINCIPAL,
  // routes/tools/tools-catalog-routes.ts
  'GET /v1/tools/catalog': PRINCIPAL,
  // routes/tools/tools-routes.ts
  'POST /v1/tools/search-replace': PRINCIPAL,
  'POST /v1/tools/grep': PRINCIPAL,
  'POST /v1/tools/list-directory': PRINCIPAL,
  'POST /v1/tools/file-search': PRINCIPAL,
  'POST /v1/tools/batch-search-replace': PRINCIPAL,
  'POST /v1/tools/apply-multi-file-changes': PRINCIPAL,
  'POST /v1/tools/git/status': PRINCIPAL,
  'POST /v1/tools/git/commit': PRINCIPAL,
  'POST /v1/tools/git/diff': PRINCIPAL,
  'POST /v1/tools/git/push': PRINCIPAL,
  'POST /v1/tools/git/pull': PRINCIPAL,
  'POST /v1/tools/git/create-branch': PRINCIPAL,
  'POST /v1/tools/git/merge': PRINCIPAL,
  'POST /v1/tools/git/rebase': PRINCIPAL,
  'POST /v1/tools/git/resolve-conflict': PRINCIPAL,
  'POST /v1/tools/codebase-search': PRINCIPAL,
  'POST /v1/tools/semantic-search': PRINCIPAL,
  'POST /v1/tools/find-symbol-references': PRINCIPAL,
  'POST /v1/tools/analyze-codebase': PRINCIPAL,
  'POST /v1/tools/dependency-graph': PRINCIPAL,
  'POST /v1/tools/explore-codebase': PRINCIPAL,
  'POST /v1/tools/extract-function': PRINCIPAL,
  'POST /v1/tools/rename-symbol': PRINCIPAL,
  'POST /v1/tools/extract-variable': PRINCIPAL,
  'POST /v1/tools/inline-function': PRINCIPAL,
  'POST /v1/tools/heal-file': PRINCIPAL,
  'POST /v1/tools/detect-errors': PRINCIPAL,
  'POST /v1/tools/validate-code': PRINCIPAL,
  'POST /v1/tools/generate-tests': PRINCIPAL,
  'POST /v1/tools/analyze-image': PRINCIPAL,
  'POST /v1/tools/compare-images': PRINCIPAL,
  'POST /v1/tools/extract-code-from-screenshot': PRINCIPAL,
  'POST /v1/tools/todos/create': PRINCIPAL,
  'POST /v1/tools/todos/update': PRINCIPAL,
  'POST /v1/tools/todos/check': PRINCIPAL,
  'POST /v1/tools/todos/list': PRINCIPAL,
  'POST /v1/tools/workflows/execute': PRINCIPAL,
  'GET /v1/tools/workflows': PRINCIPAL,
  'POST /v1/tools/workflows/register': PRINCIPAL,
  'POST /v1/tools/jina/reader': PRINCIPAL,
  'POST /v1/tools/jina/search': PRINCIPAL,
  'POST /v1/tools/jina/embeddings': PRINCIPAL,
  'POST /v1/tools/jina/rerank': PRINCIPAL,
  'POST /v1/tools/jina/classify': PRINCIPAL,
  'POST /v1/tools/jina/segment': PRINCIPAL,
  'POST /v1/tools/jina/deepsearch': PRINCIPAL,
  'POST /v1/tools/web-search': PRINCIPAL,
  // routes/translation/translation-routes.ts
  'POST /v1/translation/session': PRINCIPAL,
  'DELETE /v1/translation/session/:id': PRINCIPAL,
  'POST /v1/translation/text': PRINCIPAL,
  'POST /v1/translation/batch': PRINCIPAL,
  'GET /v1/translation/languages': PRINCIPAL,
  // routes/usage/usage-routes.ts
  'GET /v1/usage/stats': PRINCIPAL,
  // routes/user/user-management-routes.ts
  'GET /v1/users': PRINCIPAL,
  'GET /v1/users/:id': PRINCIPAL,
  'PUT /v1/users/:id': PRINCIPAL,
  'PATCH /v1/users/:id': PRINCIPAL,
  'DELETE /v1/users/:id': PRINCIPAL,
  'POST /v1/users/:id/change-password': PRINCIPAL,
  'GET /v1/users/:id/api-keys': PRINCIPAL,
  // routes/user/user-routes-clean.ts
  'GET /v1/user/profile': PRINCIPAL,
  'PUT /v1/user/profile': PRINCIPAL,
  // routes/vector-stores/vector-stores-routes.ts
  'POST /v1/vector_stores': PRINCIPAL,
  'GET /v1/vector_stores': PRINCIPAL,
  'GET /v1/vector_stores/:vector_store_id': PRINCIPAL,
  'POST /v1/vector_stores/:vector_store_id': PRINCIPAL,
  'DELETE /v1/vector_stores/:vector_store_id': PRINCIPAL,
  'POST /v1/vector_stores/:vector_store_id/files': PRINCIPAL,
  'POST /v1/vector_stores/:vector_store_id/search': PRINCIPAL,
  'GET /v1/vector_stores/:vector_store_id/files': PRINCIPAL,
  'DELETE /v1/vector_stores/:vector_store_id/files/:file_id': PRINCIPAL,
  // routes/videos/video-jobs-routes.ts
  'POST /v1/videos': PRINCIPAL,
  'GET /v1/videos/:video_id': PRINCIPAL,
  'POST /v1/videos/:video_id/cancel': PRINCIPAL,
  // routes/videos/videos-routes.ts
  'POST /v1/videos/generations': PRINCIPAL,
});
