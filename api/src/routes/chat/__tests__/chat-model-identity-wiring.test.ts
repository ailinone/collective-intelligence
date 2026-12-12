// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Wiring: who is allowed to see the real model identity in the chat wire.
 *
 * `applyBranding` masks `subcalls[]`, `verification.verified_model_id` and the
 * other internal provenance fields under AILIN_HIDE_MODELS unless
 * `preserveInternalIdentity` is true. That flag is what keeps the experiment
 * runner and the smart canary working, so it must come from the AUTHENTICATED
 * principal only (admin/owner of the platform org), never from anything a
 * client can send, and background workers must default to masked.
 *
 * Source assertions, in the style of chat-stream-abort-metrics-wiring.test.ts:
 * driving the 4000-line streaming handler needs the whole app.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const apiSrc = join(__dirname, '..', '..', '..');
const read = (...parts: string[]): string => readFileSync(join(apiSrc, ...parts), 'utf8');

// The route and its streaming half (chat-streaming-handler.ts).
const chatRoutes = [
  read('routes', 'chat', 'chat-routes.ts'),
  read('routes', 'chat', 'chat-streaming-handler.ts'),
].join('\n');
const processor = read('services', 'chat-request-processor.ts');

describe('preserveInternalIdentity wiring', () => {
  it('both processChatRequest call sites in chat-routes derive it from the authenticated request', () => {
    const calls = chatRoutes.match(/processChatRequest\(\{[\s\S]*?\}\)/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const call of calls) {
      expect(call).toMatch(/preserveInternalIdentity:\s*isPlatformAdminRequest\(request\)/);
    }
  });

  it('the streaming branding options use the same authenticated check', () => {
    expect(chatRoutes).toMatch(
      /const brandingOptions: BrandingOptions = \{[\s\S]*?preserveInternalIdentity:\s*isPlatformAdminRequest\(request\)[\s\S]*?\};/
    );
  });

  it('no client-controlled value ever feeds the flag', () => {
    const everyUse = chatRoutes.match(/preserveInternalIdentity:[^\n]*/g) ?? [];
    expect(everyUse.length).toBeGreaterThanOrEqual(3);
    for (const use of everyUse) {
      expect(use).not.toMatch(/chatRequest|request\.(body|headers|query)|include_subcall_content/);
      expect(use).toMatch(/isPlatformAdminRequest\(request\)/);
    }
  });

  it('the processor passes only a strict boolean true into the branding options', () => {
    expect(processor).toMatch(/preserveInternalIdentity:\s*preserveInternalIdentity === true/);
    expect(processor).toMatch(/preserveInternalIdentity\?:\s*boolean;/);
  });

  it('background workers do not pass the flag, so their output is masked by default', () => {
    expect(read('workers', 'chat-request-worker.ts')).not.toContain('preserveInternalIdentity');
    expect(read('workers', 'batch-worker.ts')).not.toContain('preserveInternalIdentity');
  });

  it('every branding choke point on the buffered path still goes through applyBranding with the options', () => {
    const calls = processor.match(/applyBranding\([a-zA-Z]+,\s*brandingOptions\)/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(3);
  });
});

describe('collective routes wiring', () => {
  const collective = read('routes', 'collective', 'collective-routes.ts');

  it('every success payload goes through the caller-aware mask', () => {
    const sends = collective.match(/reply\.status\(200\)\.send\(/g) ?? [];
    const masked = collective.match(/reply\.status\(200\)\.send\(\s*maskForCaller\(req,/g) ?? [];
    expect(sends.length).toBeGreaterThanOrEqual(3);
    expect(masked.length).toBe(sends.length);
  });

  it('the mask is skipped only for the flag-off case and for platform operators', () => {
    expect(collective).toMatch(
      /if \(!isModelIdentityHidden\(\) \|\| isPlatformAdminRequest\(req\)\) return payload;/
    );
  });
});
