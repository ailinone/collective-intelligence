// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Inventory of the route tree against the declarative route policy.
 *
 * Scans every non-test source file under src/ with the TypeScript parser, collects each route
 * registration (`<receiver>.<method>('<path>', ...)`), and checks it against
 * `ROUTE_POLICY_MANIFEST`:
 *
 *  - every route is declared, and every declaration names a route that exists;
 *  - the declared class matches how the global authentication hook treats the path, so a route
 *    declared `principal` is really authenticated before it runs and a `public` one really is not
 *    a protected path left open by accident;
 *  - `self`, `service` and `platformAdmin` declarations are backed by the route's own guard;
 *  - only the routes the dedicated keys were provisioned for admit them.
 *
 * It then derives the access matrix (caller kind x every declared route) from the same pure
 * decision function the request hook uses.
 */

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { PROTECTED_ROUTE_PREFIXES, PUBLIC_ROUTES } from '@/api/middleware/api-key-auth-middleware';
import { ROUTE_POLICY_MANIFEST } from '../route-policy-manifest';
import {
  decideRouteAccess,
  resolveRoutePolicy,
  routePolicyKey,
  type RouteCaller,
} from '../route-policy-gate';

const SRC_DIR = fileURLToPath(new URL('../../', import.meta.url));
const ROUTE_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all']);
const SKIPPED_DIRS = new Set(['__tests__', 'tests', 'generated', 'node_modules']);

/** The only routes the anonymous-guest and chat-free-tier keys exist for. */
const DEDICATED_KEY_ROUTES = new Set(['POST /v1/chat/completions', 'GET /v1/runs/:runId/events']);

interface ScannedRoute {
  method: string;
  url: string;
  file: string;
  receiver: string;
  guards: string;
}

interface DynamicRegistration {
  file: string;
  receiver: string;
  firstArg: string;
}

function listSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) files.push(...listSourceFiles(full));
    } else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.d.ts') &&
      !/\.(test|spec)\.ts$/.test(entry.name)
    ) {
      files.push(full);
    }
  }
  return files.sort();
}

function stringLiteral(node: ts.Node | undefined): string | null {
  if (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)))
    return node.text;
  return null;
}

function isFunctionLike(node: ts.Node | undefined): boolean {
  return Boolean(node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node)));
}

function scanRouteTree(): { routes: ScannedRoute[]; dynamic: DynamicRegistration[] } {
  const routes: ScannedRoute[] = [];
  const dynamic: DynamicRegistration[] = [];
  for (const file of listSourceFiles(SRC_DIR)) {
    const text = readFileSync(file, 'utf8');
    if (!/\.(get|post|put|patch|delete|head|options|all)\s*[<(]/.test(text)) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const rel = path.relative(SRC_DIR, file).split(path.sep).join('/');

    // Variable initialisers, so a guard array named in `preHandler: adminGuard` can be read.
    const declarations = new Map<string, string>();
    const collect = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        declarations.set(node.name.text, node.initializer.getText(source));
      }
      ts.forEachChild(node, collect);
    };
    collect(source);
    const expand = (guardText: string): string => {
      let expanded = guardText;
      for (const match of guardText.matchAll(/\b[A-Za-z_$][\w$]*\b/g)) {
        const declared = declarations.get(match[0]);
        if (declared) expanded += ` ${declared}`;
      }
      return expanded;
    };

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        const args = node.arguments;
        if (ROUTE_METHODS.has(method) && args.length >= 2) {
          const url = stringLiteral(args[0]);
          const receiver = node.expression.expression.getText(source);
          if (url !== null && url.startsWith('/')) {
            const options = args.length >= 3 ? args[1] : undefined;
            let guards = '';
            if (options && ts.isObjectLiteralExpression(options)) {
              for (const property of options.properties) {
                if (
                  ts.isPropertyAssignment(property) &&
                  ['preHandler', 'onRequest', 'preValidation'].includes(
                    property.name.getText(source)
                  )
                ) {
                  guards += ` ${expand(property.initializer.getText(source))}`;
                }
              }
            } else if (options) {
              guards = expand(options.getText(source));
            }
            routes.push({ method: method.toUpperCase(), url, file: rel, receiver, guards });
          } else if (url === null && isFunctionLike(args[args.length - 1])) {
            dynamic.push({ file: rel, receiver, firstArg: args[0].getText(source).slice(0, 80) });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { routes, dynamic };
}

function isGatePublic(url: string): boolean {
  return PUBLIC_ROUTES.some((route) =>
    route.endsWith('/') ? url.startsWith(route) : url === route || url.startsWith(`${route}/`)
  );
}

function isGateProtected(url: string): boolean {
  return PROTECTED_ROUTE_PREFIXES.some((prefix) => url === prefix || url.startsWith(`${prefix}/`));
}

function isInternal(url: string): boolean {
  return url === '/v1/internal' || url.startsWith('/v1/internal/');
}

const { routes, dynamic } = scanRouteTree();
const routeReceivers = new Set(routes.map((route) => route.receiver));
const scannedKeys = new Set(routes.map((route) => routePolicyKey(route.method, route.url)));

describe('route policy inventory (static scan of the route tree)', () => {
  it('finds the route tree (a broken scan must not pass vacuously)', () => {
    expect(routes.length).toBeGreaterThan(350);
    expect(scannedKeys).toContain('POST /v1/chat/completions');
    expect(scannedKeys).toContain('GET /health');
    expect(scannedKeys).toContain('POST /v1/internal/wallet/topup');
  });

  it('every route has a declared policy', () => {
    const missing = routes
      .filter((route) => !resolveRoutePolicy(route.method, route.url))
      .map((route) => `  '${routePolicyKey(route.method, route.url)}': <CLASS>, // ${route.file}`);
    expect(
      missing,
      'Declare these routes in src/middleware/route-policy-manifest.ts (the boot refuses them too)'
    ).toEqual([]);
  });

  it('every declaration names a route that exists (no stale entries)', () => {
    const stale = Object.keys(ROUTE_POLICY_MANIFEST).filter((key) => !scannedKeys.has(key));
    expect(stale).toEqual([]);
  });

  it('no route on a route receiver is registered with a computed path the scan cannot read', () => {
    const unreadable = dynamic.filter((entry) => routeReceivers.has(entry.receiver));
    expect(unreadable).toEqual([]);
  });

  it('the declared class matches how the global authentication hook treats the path', () => {
    const mismatched: string[] = [];
    for (const route of routes) {
      const key = routePolicyKey(route.method, route.url);
      const policy = ROUTE_POLICY_MANIFEST[key];
      if (!policy) continue;
      const authenticatedByGate = isGateProtected(route.url) && !isGatePublic(route.url);
      switch (policy.access) {
        case 'principal':
          if (!authenticatedByGate)
            mismatched.push(`${key}: principal, but the global hook skips it`);
          break;
        case 'public':
        case 'self':
          if (authenticatedByGate)
            mismatched.push(`${key}: ${policy.access}, but the path is protected`);
          if (isInternal(route.url))
            mismatched.push(`${key}: /v1/internal must be declared service`);
          break;
        case 'service':
          if (!isInternal(route.url)) mismatched.push(`${key}: service outside /v1/internal`);
          break;
      }
    }
    expect(mismatched).toEqual([]);
  });

  it('self routes authenticate in their own preHandler', () => {
    const unguarded = routes
      .filter(
        (route) => ROUTE_POLICY_MANIFEST[routePolicyKey(route.method, route.url)]?.access === 'self'
      )
      .filter((route) => !/\bauthenticate(Request)?\b|\.authenticate\b/.test(route.guards))
      .map((route) => `${routePolicyKey(route.method, route.url)} (${route.file})`);
    expect(unguarded).toEqual([]);
  });

  it('service routes live in files that use service-token authentication', () => {
    const files = new Set(
      routes
        .filter(
          (route) =>
            ROUTE_POLICY_MANIFEST[routePolicyKey(route.method, route.url)]?.access === 'service'
        )
        .map((route) => route.file)
    );
    expect(files.size).toBeGreaterThan(0);
    const without = [...files].filter(
      (file) => !readFileSync(path.join(SRC_DIR, file), 'utf8').includes('requireServiceAuth')
    );
    expect(without).toEqual([]);
  });

  it('platformAdmin is declared exactly where the route guards itself with requirePlatformAdmin', () => {
    const undeclared: string[] = [];
    const unbacked: string[] = [];
    for (const route of routes) {
      const key = routePolicyKey(route.method, route.url);
      const declared = ROUTE_POLICY_MANIFEST[key]?.platformAdmin === true;
      const guarded = route.guards.includes('requirePlatformAdmin');
      if (guarded && !declared) undeclared.push(`${key} (${route.file})`);
      if (declared && !guarded) unbacked.push(`${key} (${route.file})`);
    }
    expect(undeclared).toEqual([]);
    expect(unbacked).toEqual([]);
  });

  it('only the provisioned routes admit the dedicated keys', () => {
    const admitting = Object.entries(ROUTE_POLICY_MANIFEST)
      .filter(([, policy]) => policy.dedicatedKeys === true)
      .map(([key]) => key)
      .sort();
    expect(admitting).toEqual([...DEDICATED_KEY_ROUTES].sort());
  });
});

describe('route access matrix (caller kind x every declared route)', () => {
  const GUEST = ['guest', 'key'].join('-');
  const FREE = ['free', 'key'].join('-');
  const dedicated = { anonymousGuest: GUEST, chatFreeTier: FREE };
  const callers: Record<string, RouteCaller> = {
    anonymous: { authenticated: false, platformAdmin: false },
    guestKey: { authenticated: true, apiKeyId: GUEST, platformAdmin: false },
    freeTierKey: { authenticated: true, apiKeyId: FREE, platformAdmin: false },
    tenantKey: { authenticated: true, apiKeyId: ['tenant', 'key'].join('-'), platformAdmin: false },
    tenantSession: { authenticated: true, platformAdmin: false },
    platformAdmin: { authenticated: true, platformAdmin: true },
  };
  const protectedEntries = Object.entries(ROUTE_POLICY_MANIFEST).filter(([key]) =>
    isGateProtected(key.slice(key.indexOf(' ') + 1))
  );

  it('covers every declared route under /v1, /console/api and /internal', () => {
    expect(protectedEntries.length).toBeGreaterThan(350);
  });

  it('an anonymous caller is refused on every principal route', () => {
    const admitted = protectedEntries
      .filter(([, policy]) => policy.access === 'principal')
      .filter(([, policy]) => decideRouteAccess(policy, callers.anonymous, dedicated).allow)
      .map(([key]) => key);
    expect(admitted).toEqual([]);
  });

  it('the guest and free-tier keys get 403 on 100% of principal routes outside their allowance', () => {
    for (const kind of ['guestKey', 'freeTierKey'] as const) {
      const admitted = protectedEntries
        .filter(([, policy]) => policy.access === 'principal')
        .filter(([key, policy]) => {
          const decision = decideRouteAccess(policy, callers[kind], dedicated);
          return DEDICATED_KEY_ROUTES.has(key) ? !decision.allow : decision.allow;
        })
        .map(([key]) => key);
      expect(admitted, kind).toEqual([]);
    }
  });

  it('platform-admin routes refuse every caller but a platform admin', () => {
    const adminRoutes = protectedEntries.filter(([, policy]) => policy.platformAdmin === true);
    expect(adminRoutes.length).toBeGreaterThan(40);
    for (const [key, policy] of adminRoutes) {
      for (const [kind, caller] of Object.entries(callers)) {
        const decision = decideRouteAccess(policy, caller, dedicated);
        expect(decision.allow, `${kind} on ${key}`).toBe(kind === 'platformAdmin');
      }
    }
  });

  it('ordinary tenant callers keep access to every principal route without an extra requirement', () => {
    const refused = protectedEntries
      .filter(([, policy]) => policy.access === 'principal' && policy.platformAdmin !== true)
      .filter(
        ([, policy]) =>
          !decideRouteAccess(policy, callers.tenantKey, dedicated).allow ||
          !decideRouteAccess(policy, callers.tenantSession, dedicated).allow
      )
      .map(([key]) => key);
    expect(refused).toEqual([]);
  });
});
