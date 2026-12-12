// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { bool, mode, secret } from './define';

/** Customer content capture, minimised PII, sidecar credentials and database least privilege. */
export const DATA_PRIVACY_SPECS = [
  secret('LOCAL_NLLB_TOKEN', {
    owner: 'platform',
    description:
      'Bearer token the api sends to the NLLB translation sidecar (the sidecar requires it on every route but /health and refuses to start without its own copy, NLLB_AUTH_TOKEN). Read on every call. Unset: no header is sent, the sidecar answers 401 and translation falls back to the LLM path.',
  }),
  mode('CONTENT_CAPTURE_POLICY', ['per_tenant', 'global'], 'per_tenant', {
    owner: 'data',
    description:
      'Who decides whether customer content (trace_payloads: input, participant outputs, final answer) is sent to Ailin Systems. per_tenant: only organizations with content_capture_policy.capture = on, never for a zero-data-retention key, never when the policy cannot be read. SYSTEMS_TRACE_CONTENT stays a global kill switch either way. Anything but global is per_tenant.',
    rollback: 'global restores the previous behaviour: content is captured for every tenant unless SYSTEMS_TRACE_CONTENT turns it off.',
  }),
  mode('CONTENT_REDACTION_MODE', ['full', 'legacy'], 'full', {
    owner: 'data',
    description:
      'Shared secret and PII redactor (utils/secret-redaction.ts) applied to Sentry events, the logger credential fields at any depth, the anonymous chat audit rows and captured Systems content. Anything but legacy is full.',
    rollback: 'legacy restores the previous Sentry scrub (sk- keys and bearer tokens only), the previous logger paths and unredacted anonymous chat rows.',
  }),
  secret('IP_HASH_PEPPER', {
    owner: 'data',
    description:
      'Key of the HMAC-SHA256 that pseudonymizes client IPs in request_logs.ip_hash, anonymous_chat_logs.ip_hash and the Systems push. At least 16 characters. Unset or shorter: no IP pseudonym is recorded (the columns stay NULL). Rotating it breaks correlation between rows written before and after.',
  }),
  mode('IP_PSEUDONYM_MODE', ['hmac', 'sha256'], 'hmac', {
    owner: 'data',
    description:
      'How the client IP is pseudonymized. hmac: HMAC-SHA256 under IP_HASH_PEPPER (fails closed to no value without the pepper). sha256: the previous plain hash, which is reversible by enumerating the address space. Anything but sha256 is hmac.',
    rollback: 'sha256 restores the previous (reversible) value, for an incident only.',
  }),
  bool('ANONYMOUS_CHAT_LOG_STORE_RAW_IP', 'false', {
    owner: 'data',
    description: 'Whether anonymous_chat_logs.visitor_ip stores the raw visitor IP. Off: the column stays NULL and only the HMAC pseudonym is kept.',
    rollback: 'true stores the raw IP again.',
  }),
  mode('ANONYMOUS_CHAT_GEO_LOOKUP', ['off', 'ip-api'], 'off', {
    owner: 'data',
    description:
      'Geolocation of anonymous visitors. off: no lookup. ip-api: the previous lookup, which sends the raw visitor IP to ip-api.com over plain HTTP. Anything but ip-api is off.',
    rollback: 'ip-api turns the lookup back on.',
  }),
  mode('DB_TENANT_CONTEXT', ['off', 'on'], 'off', {
    owner: 'data',
    description:
      'Row-level security tenant context (database/tenant-context.ts). on: withTenant and withSystemContext run their callback in a transaction that sets app.organization_id or app.rls_bypass. off: they call the callback directly, as while the application connects as the table owner, which the policies do not bind. Must be on before the application connects as ci_app.',
    rollback: 'off (and the application back on app_user) restores the previous behaviour.',
  }),
  mode('REQUEST_LOG_RETENTION_MODE', ['partition', 'delete'], 'partition', {
    owner: 'data',
    description:
      'How the retention job removes request_logs rows past REQUEST_LOG_RETENTION_DAYS. partition: whole expired monthly partitions are detached and dropped first, then the straddling month is deleted in batches. delete: batched DELETE only. The rows removed are the same. Anything but delete is partition.',
    rollback: 'delete restores the batched DELETE alone.',
  }),
] as const;
