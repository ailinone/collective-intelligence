// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { bool, int, mode, text } from './define';

/** Process environment, resilience and the isolation of what parses untrusted files. */
export const RUNTIME_SPECS = [
  mode('NODE_ENV', ['production', 'development', 'test'], null, {
    owner: 'platform',
    description:
      'Runtime mode. Without it, and without E2B or Daytona credentials, no code is executed on the host. Never set `development` in production.',
    rollback: 'Set `development` only outside production to run code locally.',
    production: { required: true, expect: 'production' },
  }),
  mode('ENV_REGISTRY_VALIDATION', ['warn', 'enforce', 'off'], 'warn', {
    owner: 'platform',
    description:
      'Check of the declared environment variables at boot: warn logs invalid values, enforce also stops the boot on an invalid value, off skips the check. Production expectations are only ever logged.',
    rollback: 'off skips the check; warn is the default.',
  }),
  bool('SKIP_PER_PLUGIN_DISCOVERY', 'false', {
    owner: 'platform',
    description: 'Defers per-plugin model discovery to the central discovery service. Left off, boot serializes discovery of 80+ providers (8+ minutes).',
    rollback: null,
    production: { required: true, expect: 'true' },
  }),
  bool('REDIS_FAIL_FAST', 'true', {
    owner: 'resilience',
    description: 'The auxiliary Redis clients apply a command timeout (REDIS_COMMAND_TIMEOUT_MS), so a hung Redis fails the command instead of stalling the request.',
    rollback: 'false removes the command timeout.',
  }),
  bool('CIRCUIT_BREAKER_CLASSIFY_FAILURES', 'true', {
    owner: 'resilience',
    description: 'The circuit breaker counts only failures that come from the provider, not client errors or cancellations.',
    rollback: 'false counts every failure.',
  }),
  mode('PDF_PARSE_ISOLATION', ['on', 'off'], 'on', {
    owner: 'resilience',
    description: 'PDFs are parsed in an isolated worker with a heap limit and bounded concurrency. Anything but off is on.',
    rollback: 'off parses in-process again (rollback only).',
  }),
  int('PDF_PARSE_MAX_HEAP_MB', 512, { min: 1 }, {
    owner: 'resilience',
    description: 'Heap limit, in MB, of one PDF parser worker.',
    rollback: null,
  }),
  int('PDF_PARSE_MAX_CONCURRENT', 3, { min: 1 }, {
    owner: 'resilience',
    description: 'PDF parser workers that may run at once in one process; each can hold up to the heap limit.',
    rollback: null,
  }),
  int('PDF_PARSE_DEADLINE_MS', 60000, { min: 1 }, {
    owner: 'resilience',
    description: 'Deadline, in milliseconds, of one PDF parse.',
    rollback: null,
  }),
  int('PDF_PARSE_OP_TIMEOUT_MS', 30000, { min: 1 }, {
    owner: 'resilience',
    description: 'Timeout, in milliseconds, of one operation inside the PDF worker.',
    rollback: null,
  }),
  int('PDF_PARSE_MAX_PAGES', 1000, { min: 1 }, {
    owner: 'resilience',
    description: 'Pages extracted from one PDF at most, whatever the caller asks for.',
    rollback: null,
  }),
  int('PDF_MAX_BYTES', 67108864, { min: 1 }, {
    owner: 'resilience',
    description: 'Largest PDF accepted, in bytes (64 MiB).',
    rollback: null,
  }),
  bool('CODE_EXECUTE_ERROR_STATUS_ENABLED', 'true', {
    owner: 'safety',
    description:
      'POST /v1/code/execute answers 503, 502 or 400 when the run could not happen or was refused, instead of a 200 that looked like a result. Anything but false uses the status codes.',
    rollback: 'false restores the previous 200 for those cases.',
  }),
  mode('CODE_EXECUTION_NETWORK', ['none', 'default'], 'none', {
    owner: 'safety',
    description: 'Network policy of a code-execution run: none (the default) denies all network and restricts the run to the backends that can enforce it (E2B, Daytona); default leaves the backend\'s own network policy. Anything but default is none.',
    rollback: 'default restores the previous behaviour, with the backend\'s own network policy.',
  }),
  int('PROVIDER_ASSET_TIMEOUT_MS', null, { positive: true }, {
    owner: 'safety',
    description:
      'Total deadline, in ms, to download an asset a provider returned (image, audio, video), body included. Unset: 120000 for image and audio, 300000 for video. An invalid value means the default.',
    rollback: 'Unset to use the defaults.',
  }),
  mode('ROUTE_POLICY_MODE', ['enforce', 'shadow', 'off'], 'enforce', {
    owner: 'identity',
    description:
      'Deny-by-default route policy: every route has a declaration in the manifest; a route without one stops the boot and is denied at request time. shadow logs and counts without denying or blocking the boot; off disables the gate. Anything unrecognised is enforce.',
    rollback: 'shadow while a route is being declared; off is an incident measure.',
    production: { expect: 'enforce' },
  }),
  mode('STRATEGY_TOOL_TENANT_REQUIRED', ['on', 'off'], 'on', {
    owner: 'safety',
    description:
      'A strategy tool call carries the tenant and is refused without an organization. Anything but off requires it.',
    rollback: 'off lets tool calls without a tenant run again.',
    production: { expect: 'on' },
  }),
  mode('TOOLS_HOST_PROCESS_MODE', ['deny', 'allow'], 'deny', {
    owner: 'safety',
    description:
      'Whether tenant tools (code, git, tsc, eslint, python) may start a process on the API host in production. They always may in development and test. Only allow admits them in production.',
    rollback: 'Unset (deny) is the safe state; allow is an explicit operator opt-in.',
    production: { expect: 'deny' },
  }),
  mode('TOOLS_PATH_SYMLINK_CHECK', ['on', 'off'], 'on', {
    owner: 'safety',
    description:
      'The path check of the file tools resolves symlinks before accepting a path inside the workspace. Anything but off resolves them.',
    rollback: 'off restores the check on the lexical path only.',
  }),
  text('TRANSLATION_DEFAULT_SOURCE_LANG', null, {
    owner: 'platform',
    description:
      'Source language given to a translation request that omits source_lang. Unset: the source language is detected, it is no longer assumed to be en.',
    rollback: 'Set to en to restore the previous assumption.',
  }),
  int('TRANSLATION_MAX_TEXT_CHARS', 20_000, { positive: true }, {
    owner: 'platform',
    description: 'Largest text, in characters, accepted in one translation request; above it the answer is 413.',
    rollback: null,
  }),
  int('TRANSLATION_MAX_BATCH_CHARS', 100_000, { positive: true }, {
    owner: 'platform',
    description: 'Largest total of characters in one translation batch; above it the answer is 413.',
    rollback: null,
  }),
  int('TRANSLATION_NLLB_SEGMENT_CHARS', 200, { positive: true }, {
    owner: 'platform',
    description: 'Target size, in characters, of a sentence segment sent to the NLLB translator.',
    rollback: null,
  }),
  int('TRANSLATION_LLM_SEGMENT_CHARS', 1_200, { positive: true }, {
    owner: 'platform',
    description: 'Target size, in characters, of a segment sent to the language-model translator.',
    rollback: null,
  }),
  int('TRANSLATION_LLM_TIMEOUT_MS', 20_000, { positive: true }, {
    owner: 'platform',
    description: 'Time limit, in ms, of one language-model translation call.',
    rollback: null,
  }),
] as const;
