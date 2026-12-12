// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Sibling strategy context-race fix (phase0 T3 follow-up, 2026-10-25).
 *
 * Root cause: getSiblingStrategy was injected as a closure that captured
 * `context` from injectProviderRegistry. Because strategies are singletons,
 * concurrent calls to injectProviderRegistry on the same singleton from
 * different requests overwrote each other's closure, causing request A's gate
 * check to run with request B's OrchestrationContext.
 *
 * Fix: getSiblingStrategy now accepts `ctx` as an explicit parameter. The
 * closure holds no per-request state. These source-wiring tests verify both
 * sides of the contract.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

const engineSrc = readFileSync(
  join(__dirname, '../../orchestration-engine.ts'),
  'utf8'
);
const adaptiveSrc = readFileSync(
  join(__dirname, '../adaptive-strategy.ts'),
  'utf8'
);
const baseSrc = readFileSync(
  join(__dirname, '../../base-strategy.ts'),
  'utf8'
);

describe('sibling-strategy context-race fix (phase0 T3)', () => {
  describe('orchestration-engine: getSiblingStrategy closure', () => {
    // Find the closure definition inside injectProviderRegistry.
    const injectStart = engineSrc.indexOf('private injectProviderRegistry(');
    expect(injectStart).toBeGreaterThan(-1);
    const closureAt = engineSrc.indexOf('strategyWithSiblings.getSiblingStrategy =', injectStart);

    it('closure definition exists inside injectProviderRegistry', () => {
      expect(closureAt).toBeGreaterThan(injectStart);
    });

    it('closure accepts ctx as an explicit parameter (not closing over context)', () => {
      // The function signature must include ctx: OrchestrationContext
      const signatureEnd = engineSrc.indexOf('{', closureAt);
      const signature = engineSrc.slice(closureAt, signatureEnd);
      expect(signature).toMatch(/ctx:\s*OrchestrationContext/);
    });

    it('closure does NOT reference the outer `context` variable from injectProviderRegistry', () => {
      // Find end of the closure body (the closing ); of the assignment)
      const closureBodyStart = engineSrc.indexOf('{', closureAt);
      // The getSiblingStrategy block ends before injectProviderRegistry's own closing }
      // Find the return sibling; then the closing } of the closure
      const returnSiblingAt = engineSrc.indexOf('return sibling;', closureBodyStart);
      expect(returnSiblingAt).toBeGreaterThan(closureBodyStart);
      const closureEnd = engineSrc.indexOf('};', returnSiblingAt);
      const closureBody = engineSrc.slice(closureBodyStart, closureEnd);
      // The closure body must NOT reference bare `context` (the outer param).
      // It should only use `ctx`. Allow comments and string literals to contain
      // the word 'context' (documentation), but NOT as an identifier call.
      // Strip comments first (crude but sufficient for this guard).
      const noComments = closureBody.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
      // After stripping, any bare `context` identifier (not `ctx`, not inside
      // a string) is a residue of the old race.
      expect(noComments).not.toMatch(/\bcontext\b(?!\s*\??\s*\.|\s*:\s*Orchestration)/);
    });

    it('familyGateAllows is called with ctx, not context', () => {
      const closureBodyStart = engineSrc.indexOf('{', closureAt);
      const returnAt = engineSrc.indexOf('return sibling;', closureBodyStart);
      const closureBody = engineSrc.slice(closureBodyStart, returnAt);
      expect(closureBody).toContain('this.familyGateAllows(ctx,');
    });

    it('injectProviderRegistry recursive call uses ctx, not context', () => {
      const closureBodyStart = engineSrc.indexOf('{', closureAt);
      const returnAt = engineSrc.indexOf('return sibling;', closureBodyStart);
      const closureBody = engineSrc.slice(closureBodyStart, returnAt);
      expect(closureBody).toContain('this.injectProviderRegistry(sibling, ctx)');
    });
  });

  describe('adaptive-strategy: call site threads context', () => {
    it('getSiblingStrategy call passes context as second argument', () => {
      const callAt = adaptiveSrc.indexOf('getSiblingStrategy?.(strategyName');
      expect(callAt).toBeGreaterThan(-1);
      const callLine = adaptiveSrc.slice(callAt, adaptiveSrc.indexOf(')', callAt) + 1);
      expect(callLine).toContain('context');
    });
  });

  describe('base-strategy: type declaration includes context parameter', () => {
    it('getSiblingStrategy declaration accepts OrchestrationContext', () => {
      const declAt = baseSrc.indexOf('protected getSiblingStrategy?');
      expect(declAt).toBeGreaterThan(-1);
      const declEnd = baseSrc.indexOf(';', declAt);
      const decl = baseSrc.slice(declAt, declEnd + 1);
      expect(decl).toMatch(/OrchestrationContext/);
    });
  });
});
