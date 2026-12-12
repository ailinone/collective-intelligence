<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# Authorization and session hardening (Wave 1, `authz`)

Operator reference for the controls added by the `w1/authz` batch: what each one does, the
flag that rolls it back, and the metric to watch. Every default is the safe behaviour.

## Federation (S0-10, JWKS path)

| Control | Default | Rollback |
|---|---|---|
| Roles of a federated token come only from `resource_access[<client>].roles`; top-level `roles`, `realm_access` and other clients are ignored | client `ci-api` (`AUTH_FEDERATION_ROLE_CLIENT_ID`) | `AUTH_FEDERATION_LEGACY_ROLE_CLAIMS=true` |
| A JWKS-verified token must declare itself an access token: `token_type` `access`/`cross_service`, `token_use=access`, or `typ` `at+jwt`/`Bearer` (claim or header) | on | `AUTH_FEDERATION_REQUIRE_EXPLICIT_TOKEN_TYPE=false` |
| `server.authenticate` (collective-intelligence and CI dashboard routes) verifies bearer JWTs with the same verifier as the global gate (iss, aud, algorithm, `token_use`, active user and organization) | on | none |

Metric: `ci_federation_jwks_token_total{outcome,audience}` (`accepted`, `rejected_token_kind`,
`rejected_untyped`, `rejected_claims`). The HS256 path keeps
`ci_federation_symmetric_token_total` from Wave 0.

**Developer-portal audience.** `AUTH_FEDERATION_AUDIENCES` still accepts `ailin-dev-portal` in
production because the portal forwards its users' access tokens to public routes that have no
internal service-token equivalent yet (`/v1/projects`, `/v1/agents`, `/v1/agents/:id/runs`,
`/v1/code/execute`; see `lib/ci-client.ts` `callCiPublic` in the `dev` repository). It is accepted
only for asymmetrically signed (JWKS) access tokens: the shared-secret path refuses it, and ID
tokens are refused on every path. Remove it from `AUTH_FEDERATION_AUDIENCES` once those routes have
`/v1/internal/*` equivalents and `ci_federation_jwks_token_total{audience="ailin-dev-portal"}` is
zero.

## Billable routes need an organization (R0-12)

A global `preValidation` hook (`billable-route-organization-gate.ts`), right after authentication,
refuses every inference or provider-billed route family to a principal without an organization:
403 `tenant_context_required` (401 when there is no principal). The orchestration gate also denies
an empty organization in `enforce` mode.

Rollback: `ORG_REQUIRED_GATE_MODE=shadow` (log and count only). Metric:
`ci_org_required_gate_denied_total{family,reason,mode}`.

## API keys (R0-15)

**Rotation.** The old key expires at the end of the grace period (never later than an expiry it
already had); a security rotation (`reason=security`, `gracePeriodDays: 0` or
`revokeImmediately: true`) revokes it at once. The auth cache never keeps a key past its expiry.
`API_KEY_ROTATION_GRACE_PERIOD_DAYS` (default 7) applies when neither the request nor the key names
a grace period; `API_KEY_ROTATION_MAX_GRACE_PERIOD_DAYS` (default 30) caps it. A rotation that
races a revoke fails with 409 `API_KEY_ROTATION_CONFLICT`.

**Hierarchy.** `POST /v1/admin/api-keys/rotate/:keyId` on another member's key requires a rank at
least equal to the key owner's (403 and security event `api_key.rotation.denied_rank` otherwise).

**No snapshot rewrites.** Rotations persist only the keys they create or change, with a condition
on the status that was loaded. Removing a member is a point delete under an organization row lock,
conditional on the member's `updatedAt` (409 on conflict).

**Scopes** (`api-key-scope-gate.ts`, every API-key request):

| Shape of `ApiKey.permissions` | Behaviour |
|---|---|
| JSON array of scopes, or `{"scopes": [...]}` | deny-by-default: admitted only where a scope covers the route |
| legacy flags (`{"write": false}`, `{"admin": false}`) | `write:false` refuses every POST/PUT/PATCH/DELETE, `admin:false` refuses `/v1/admin` |
| `null` / `{}` (unscoped) | previous behaviour, counted |

Scope grammar: `<family>:<read|write>`, where `<family>` is the first path segment after `/v1/`
(`chat`, `responses`, `embeddings`, `images`, `admin`, `api-keys`, ...) and the action is `read`
for GET/HEAD/OPTIONS. Wildcards: `*`, `<family>:*`, `*:read`, `*:write`; `<family>:write` covers
reads too.

Flags: `API_KEY_UNSCOPED_MODE=allow` (default) | `deny`; `API_KEY_LEGACY_PERMISSION_DENIALS=enforce`
(default) | `off`. Metrics: `ci_api_key_unscoped_requests_total{family,kind,outcome}`,
`ci_api_key_scope_denied_total{family,reason}`. Plan `API_KEY_UNSCOPED_MODE=deny` from the first
metric: it is zero only once every client key carries scopes.

## Sessions and the revocation store (SEC1-F06, SEC1-F07)

- Each login starts a session; access and refresh tokens carry its `sid`. A refresh token is
  single-use: presenting one that was already exchanged revokes the whole session (security event
  `auth.refresh_token.reuse`). Clients must store the refresh token returned by every
  `POST /v1/auth/refresh`.
- `POST /v1/auth/logout` revokes the access token, its session and the `refreshToken` sent in the
  body (optional). A password change revokes every token issued before it.
- Refresh tokens issued before this change (no `sid`) are exchanged once and join a new session.
  `AUTH_REFRESH_ACCEPT_LEGACY_TOKENS=false` refuses them (users sign in again).

**Failure policy when Redis is unreachable.** API keys never depend on the revocation store.
Session JWTs fail closed with 503 `revocation_check_unavailable` and `Retry-After`
(`TOKEN_REVOCATION_RETRY_AFTER_SECONDS`, default 2), never with 401. The client reconnects forever
with capped backoff (`TOKEN_REVOCATION_RECONNECT_MAX_DELAY_MS`, default 2000), commands time out
after `TOKEN_REVOCATION_COMMAND_TIMEOUT_MS` (default 500) and fail at once while reconnecting, so
the window is the outage itself plus at most one backoff step, and no restart is needed. Refreshes
are refused during the outage. `TOKEN_REVOCATION_FAIL_OPEN=true` admits session JWTs during an
outage instead (revoked tokens are then accepted until Redis returns); opt-in only.

Metrics: `ci_token_revocation_store_up`, `ci_token_revocation_check_total{outcome}`.

## Route policy (R1-32)

Every route declares its access class in `api/src/middleware/route-policy-manifest.ts`, keyed by
`<METHOD> <route pattern>`: `public` (the global hook skips it), `self` (the route authenticates
in its own preHandler), `service` (`/v1/internal/*`, service token) or `principal` (the global
hook authenticates it), plus `platformAdmin` and `dedicatedKeys` where they apply.

| Control | Default | Rollback |
|---|---|---|
| A route registered without a declaration stops the boot (`onReady`) | `enforce` | `ROUTE_POLICY_MODE=shadow` (log, boot) or `off` |
| At request time, a matched route without a declaration is refused (403 `route_policy_missing`) | `enforce` | same flag |
| The anonymous-guest and chat-free-tier keys get 403 `api_key_route_not_permitted` everywhere except `POST /v1/chat/completions` and `GET /v1/runs/:runId/events` | `enforce` | same flag |
| `platformAdmin` routes refuse non platform admins (403 `platform_admin_required`), on top of the route's own `requirePlatformAdmin()` | `enforce` | same flag |

Metric: `ci_route_policy_denied_total{reason,mode}`. `route-policy-inventory.test.ts` scans the
route tree, prints any missing manifest line, and checks each class against `PUBLIC_ROUTES`.

## Host processes, egress and untrusted data (R0-18, R1-36, R1-31)

| Control | Default | Rollback |
|---|---|---|
| Tenant tools that start a program on the API host (tsc, eslint, prettier, python, git) run only when `NODE_ENV` is `development` or `test` | refused elsewhere | `TOOLS_HOST_PROCESS_MODE=allow` |
| Workflow steps with a host `command`: 400 on `/v1/tools/workflows/register`, never executed | on | none |
| File tools resolve symlinks before admitting a path under the tools base | on | `TOOLS_PATH_SYMLINK_CHECK=off` |
| Provider-returned asset URLs go through `downloadProviderAsset` (SSRF guard, size per modality, total deadline) | on | limits: `PROVIDER_ASSET_MAX_BYTES_{IMAGE,AUDIO,VIDEO}`, `PROVIDER_ASSET_TIMEOUT_MS` |
| `safeFetch`: total deadline, credentials dropped on a cross-origin redirect, `BROADCAST_EGRESS_ALLOW_PRIVATE` honoured only in development/test | on | none |
| Google and Vertex keys in `x-goog-api-key`, never in the URL; `key` redacted from traces | on | none |
| A strategy tool call without an organization is refused (`tenant_context_required`) | on | `STRATEGY_TOOL_TENANT_REQUIRED=off` |
| Sandbox sessions need organization and user | on | none |
| Untrusted fields in catalog role prompts are delimited | on | `PROMPT_UNTRUSTED_DELIMITING=off` |
