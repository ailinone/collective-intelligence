// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { bool, int, list, mode, secret } from './define';

/** Login, sessions, federation, proxies and tenant settings. */
export const IDENTITY_SPECS = [
  bool('API_KEY_RATE_LIMIT_ATOMIC', 'true', {
    owner: 'identity',
    description:
      'Per-API-key rate limit window (sliding window in Redis). true: the whole window, the check and the count run as one Redis script, so concurrent requests on one key cannot all pass the check before any of them is counted. Only the literal false disables it.',
    rollback:
      'false restores the previous four separate Redis commands (the window can be overshot under concurrency).',
  }),
  bool('AUTH_ENFORCE_ORG_LOGIN_MODE', 'true', {
    owner: 'identity',
    description: 'Accounts of an organization in `sso` mode refuse password and e-mail-code login.',
    rollback: 'false lets those accounts use password and code again.',
  }),
  int('AUTH_ACCOUNT_MAX_FAILURES', 5, { min: 1 }, {
    owner: 'identity',
    description: 'Failed logins on one account, inside the window, before it is locked.',
    rollback: 'Raise the number. A lockout can be used to deny service to a targeted account.',
  }),
  int('AUTH_ACCOUNT_FAILURE_WINDOW_SEC', 900, { min: 1 }, {
    owner: 'identity',
    description: 'Window, in seconds, in which failed logins accumulate.',
    rollback: null,
  }),
  int('AUTH_ACCOUNT_LOCKOUT_SEC', 900, { min: 1 }, {
    owner: 'identity',
    description: 'First lock duration in seconds; it doubles on each repeated lock.',
    rollback: null,
  }),
  int('AUTH_ACCOUNT_LOCKOUT_MAX_SEC', 86400, { min: 1 }, {
    owner: 'identity',
    description: 'Ceiling, in seconds, of the progressive lock.',
    rollback: null,
  }),
  list('TRUSTED_PROXY_CIDRS', null, {
    owner: 'identity',
    description:
      'IPs and CIDRs of the proxies in front of the API (edge and WAF), comma separated; `none` trusts no proxy. Unset trusts loopback, private ranges and IPv6 ULA and link-local. An invalid entry stops the boot.',
    rollback: '`0.0.0.0/0,::/0` restores the previous client-IP resolution (insecure).',
    production: { required: true, note: 'Set it to the real proxy subnets (docker network inspect); the default is wider than needed.' },
  }),
  bool('TOKEN_REVOCATION_ENABLED', 'true', {
    owner: 'identity',
    description: 'Refresh tokens rotate, reuse drops the token family, logout ends the session, and revoked access tokens are refused.',
    rollback: 'false turns revocation off.',
  }),
  bool('TOKEN_REVOCATION_FAIL_OPEN', 'false', {
    owner: 'identity',
    description: 'When Redis is down, admit the session instead of refusing it (revocation cannot be checked).',
    rollback: 'Unset or false refuses sessions while revocation cannot be checked.',
  }),
  bool('AUTH_FEDERATION_HS256_LEGACY_PROVISIONING', 'false', {
    owner: 'identity',
    description: 'Tokens signed with the shared HS256 secret may provision users and assert roles. A temporary rollback only.',
    rollback: 'Unset or false: a user never provisioned here, arriving with only an `id` token, gets 401.',
  }),
  bool('AUTH_FEDERATION_ALLOW_HS256_FALLBACK', 'true', {
    owner: 'identity',
    description: 'Federated tokens may be verified with the shared secret when JWKS verification does not apply.',
    rollback: 'false (the target state) verifies federated tokens through JWKS only.',
  }),
  bool('AUTH_FEDERATION_SYMMETRIC_DISABLED', 'false', {
    owner: 'identity',
    description: 'Refuses every symmetric federation token. Conflicts with AUTH_FEDERATION_ALLOW_HS256_FALLBACK=true (the boot stops).',
    rollback: 'Unset or false accepts symmetric tokens again.',
  }),
  list('AUTH_FEDERATION_ALLOWED_ALGORITHMS', 'RS256,HS256', {
    owner: 'identity',
    description: 'Signature algorithms accepted for federated tokens, comma separated; at least one.',
    rollback: 'Set `RS256` once no symmetric token is accepted any more.',
  }),
  bool('ORG_SETTINGS_TENANT_OPEN_KEYS', 'false', {
    owner: 'identity',
    description: 'Tenants may write any organization setting key, not only the allowed ones.',
    rollback: 'Unset or false restricts tenants to the allowed keys.',
  }),
  mode('CLIENT_USAGE_EVENT_TYPE_POLICY', ['allowlist', 'denylist'], 'allowlist', {
    owner: 'identity',
    description: 'Event types a client may send: only the `app.`, `client.`, `custom.` and `ui.` prefixes (allowlist), or anything not reserved (denylist).',
    rollback: 'denylist restores the previous behaviour.',
  }),
  secret('AILIN_SHARED_JWT_SECRET', {
    owner: 'identity',
    description: 'Secret shared with the identity service for HS256 federation. To be removed once federation is RS256 only.',
  }),
] as const;
