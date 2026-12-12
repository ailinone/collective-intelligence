// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { bool, int, list, mode, secret, text } from './define';

/** Prompt-injection screening (R2-19), BYOK key encryption (R4-08) and learning surveillance (R4-11). */
export const SAFETY_SPECS = [
  mode('JAILBREAK_INPUT_DETECTOR_MODE', ['off', 'shadow', 'enforce'], 'off', {
    owner: 'safety',
    description:
      'Prompt-injection and jailbreak screening of user input (inference moderation gate), tool output, RAG chunks and document text. off: nothing inspected. shadow: inspected and counted (ci_jailbreak_input_total, ci_injection_screen_total), never acted on. enforce: traffic in JAILBREAK_ENFORCE_SCOPE is acted on (input 400 prompt_injection_blocked; matched segments of untrusted data replaced by a notice). Anything else is off. Enforce is not recommended yet: the held-out test split of the red-team gate measures below the targets (detection > 90%, false positives < 1%).',
    rollback: 'off removes every effect; shadow keeps the counters only.',
  }),
  mode('JAILBREAK_ENFORCE_SCOPE', ['anonymous', 'all'], 'anonymous', {
    owner: 'safety',
    description:
      'Who the enforce mode of JAILBREAK_INPUT_DETECTOR_MODE acts on: anonymous (the platform floor for guest traffic; authenticated tenants are only observed) or all. Anything but all is anonymous.',
    rollback: 'anonymous narrows enforcement back to guest traffic.',
  }),
  list('INJECTION_SCREEN_SURFACES', 'input,tool_output,rag_chunk,document', {
    owner: 'safety',
    description:
      'Surfaces the prompt-injection screen covers, comma separated: input, tool_output, rag_chunk, document. Unknown names are ignored; empty means all four.',
    rollback: 'Drop a surface from the list to stop screening it.',
  }),
  mode('BYOK_KEK_PROVIDER', ['off', 'local-test', 'kms'], 'off', {
    owner: 'safety',
    description:
      'Key-encryption provider for organization provider credentials (BYOK, R4-08). off: BYOK disabled, stored credentials never read, the credential routes answer 503 byok_disabled. kms: KmsKekAdapter over the KMS client the deployment registers (registerKmsClient) and BYOK_KMS_KEY_ID; without a client BYOK fails closed as unavailable. local-test: in-process AES key from BYOK_LOCAL_TEST_KEK, NOT FOR PRODUCTION (refuses NODE_ENV=production).',
    rollback: 'off returns every provider call to the platform keys; stored credentials stay encrypted and unread.',
  }),
  secret('BYOK_LOCAL_TEST_KEK', {
    owner: 'safety',
    description:
      '64 hex characters: the in-process key-encryption key of BYOK_KEK_PROVIDER=local-test. Tests and local development only; never set it in production.',
  }),
  text('BYOK_KMS_KEY_ID', null, {
    owner: 'safety',
    description:
      'KMS key that wraps BYOK data keys when BYOK_KEK_PROVIDER=kms: an AWS KMS key or alias ARN, or a Cloud KMS key name (projects/.../cryptoKeys/...). A malformed id fails closed.',
    rollback: null,
  }),
  int('BYOK_CACHE_TTL_MS', 60000, { min: 0, max: 600000 }, {
    owner: 'safety',
    description:
      'How long a replica keeps an opened BYOK credential (or the absence of one) in memory. A rotation or revocation is immediate on the replica that served it and reaches the others within this time.',
    rollback: '0 disables the cache (one database read and one KEK unwrap per provider call).',
  }),
  bool('LEARNING_SURVEILLANCE_ENABLED', 'true', {
    owner: 'orchestration',
    description:
      'Hourly learning-distribution-shift job (R4-11): PSI of the strategy chosen per task type and of the task-type mix, KS of decision and triage confidence, last 24 h against the 7 days before (read-only aggregates on decision_audit). Only the literal false disables it.',
    rollback: 'false stops the job; nothing else depends on it.',
  }),
  bool('JUDGE_ANCHOR_CHECK_ENABLED', 'false', {
    owner: 'orchestration',
    description:
      'Judge anchor check every 6 h (R4-11): 24 judge calls on the anchor set with JUDGE_ANCHOR_MODEL_ID, compared with the pinned run. Off by default because each run is paid.',
    rollback: 'false stops the check.',
  }),
  text('JUDGE_ANCHOR_MODEL_ID', null, {
    owner: 'orchestration',
    description:
      'The judge model the anchor check scores with: the same id the platform judge uses. Unset with the check enabled: the run is skipped and counted as judge_unconfigured.',
    rollback: null,
  }),
  bool('RBAC_AUDIT_ENABLED', 'true', {
    owner: 'identity',
    description:
      'Scheduled RBAC audit every 6 h with a 7 h lookback (R4-11): privileged grants, unattributed grants, grants by an unprivileged assigner and permissions attached to roles become security audit events and ci_rbac_audit_findings_total. Only the literal false disables it.',
    rollback: 'false stops the audit (the RbacAuditStale alert then fires).',
  }),
  text('LEARNING_SURVEILLANCE_CRON', null, {
    owner: 'orchestration',
    description: 'Cron override of the learning-distribution-shift job (default 41 * * * *).',
    rollback: null,
  }),
  text('JUDGE_ANCHOR_CHECK_CRON', null, {
    owner: 'orchestration',
    description: 'Cron override of the judge-anchor-check job (default 23 */6 * * *). Keep it at least daily.',
    rollback: null,
  }),
  text('RBAC_AUDIT_CRON', null, {
    owner: 'identity',
    description: 'Cron override of the rbac-audit job (default 11 */6 * * *). The lookback is 7 h: a sparser schedule leaves gaps.',
    rollback: null,
  }),
] as const;
