#!/usr/bin/env node
// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

// Dependency-vulnerability gate (R0-26, PL4-F10).
//
// Why not `pnpm audit`: it needs an npm registry audit endpoint that has been
// retired and replaced more than once, so a CI step built on it breaks for reasons
// unrelated to the code. This script resolves the dependency set and queries the
// OSV.dev batch API (stable, public, no auth).
//
// Inputs
//   --pnpm-list <file>        output of `pnpm --dir api list --prod --depth Infinity --json`
//                             (the exact production closure; preferred). Without it
//                             the positional argument (default api/pnpm-lock.yaml)
//                             is scanned, prod and dev together, which is noisier.
//   --pip-requirements <file> a requirements file whose lines are exact `name==version`
//                             pins; queried as PyPI. Repeatable. A line that is not an
//                             exact pin cannot be audited and fails the run.
//   --exceptions <file>       the exceptions file (default: osv-exceptions.json next
//                             to this script).
//
// Policy: the gate fails closed.
//   - A vulnerability of severity CRITICAL or HIGH blocks. So does one whose severity
//     cannot be determined (UNKNOWN): an unreadable rating is not a low rating.
//     MODERATE and LOW are counted and ignored.
//   - If any query fails (the batch query, or the detail lookup of a single advisory),
//     the run fails. A vulnerability is never dropped because its details could not be
//     fetched, which is what the previous version did.
//   - An advisory is accepted only through an entry of osv-exceptions.json: advisory id
//     (or alias), the exact packages it covers, a reason and an expiry date. Once the
//     date passes, the entry stops covering anything and the run fails again; an entry
//     that is malformed, or expires more than MAX_EXCEPTION_DAYS ahead, fails the run.
//   - A scan that inspected nothing (no packages) fails.
//
// OSV_API_BASE may point the script at a local server (http://127.0.0.1:<port> or
// http://localhost:<port>) for the tests in test_osv_audit.py; any other value is
// refused so the gate cannot be pointed at an endpoint that always answers "clean".

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_EXCEPTIONS = path.join(HERE, 'osv-exceptions.json');

export const BLOCKING_SEVERITIES = new Set(['CRITICAL', 'HIGH', 'UNKNOWN']);
export const MAX_EXCEPTION_DAYS = 180;
const SEVERITY_RANK = { UNKNOWN: 5, CRITICAL: 4, HIGH: 3, MODERATE: 2, LOW: 1 };
const DAY_MS = 24 * 60 * 60 * 1000;

function osvBase() {
  const raw = process.env.OSV_API_BASE;
  if (!raw) return 'https://api.osv.dev';
  if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(raw)) {
    throw new Error(`OSV_API_BASE=${raw} refused: only a local http://127.0.0.1 or http://localhost address is accepted`);
  }
  return raw.replace(/\/+$/, '');
}

// ---------------------------------------------------------------------------
// Severity
// ---------------------------------------------------------------------------

const CVSS3 = {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
  AC: { L: 0.77, H: 0.44 },
  UI: { N: 0.85, R: 0.62 },
  CIA: { H: 0.56, L: 0.22, N: 0 },
};

function roundUp1(value) {
  const scaled = Math.round(value * 100000);
  return scaled % 10000 === 0 ? scaled / 100000 : (Math.floor(scaled / 10000) + 1) / 10;
}

/** Base score of a CVSS v3.0/v3.1 vector, or NaN when the vector is not a complete v3 one. */
export function cvss3Score(vector) {
  if (typeof vector !== 'string' || !/^CVSS:3\.[01]\//.test(vector)) return NaN;
  const m = Object.fromEntries(vector.split('/').slice(1).map((part) => part.split(':')));
  const scopeChanged = m.S === 'C';
  const av = CVSS3.AV[m.AV];
  const ac = CVSS3.AC[m.AC];
  const ui = CVSS3.UI[m.UI];
  const pr = ({ N: 0.85, L: scopeChanged ? 0.68 : 0.62, H: scopeChanged ? 0.5 : 0.27 })[m.PR];
  const c = CVSS3.CIA[m.C];
  const i = CVSS3.CIA[m.I];
  const a = CVSS3.CIA[m.A];
  if ([av, ac, ui, pr, c, i, a].some((x) => x === undefined) || !['U', 'C'].includes(m.S)) return NaN;
  const iss = 1 - (1 - c) * (1 - i) * (1 - a);
  const impact = scopeChanged ? 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15) : 6.42 * iss;
  if (impact <= 0) return 0;
  const exploitability = 8.22 * av * ac * pr * ui;
  return scopeChanged ? roundUp1(Math.min(1.08 * (impact + exploitability), 10)) : roundUp1(Math.min(impact + exploitability, 10));
}

function bucket(score) {
  if (score >= 9) return 'CRITICAL';
  if (score >= 7) return 'HIGH';
  if (score >= 4) return 'MODERATE';
  return 'LOW';
}

function normalizeLabel(label) {
  const upper = String(label || '').toUpperCase();
  if (upper === 'MEDIUM') return 'MODERATE';
  return SEVERITY_RANK[upper] && upper !== 'UNKNOWN' ? upper : null;
}

/**
 * Worst severity the record gives. Every source is read (the database rating, an
 * ecosystem rating, a computable CVSS v3 vector) and the highest wins; a record
 * with no readable source is UNKNOWN, which blocks.
 */
export function severityOf(vuln) {
  const found = [];
  const database = normalizeLabel(vuln && vuln.database_specific && vuln.database_specific.severity);
  if (database) found.push(database);
  for (const affected of (vuln && vuln.affected) || []) {
    const eco = normalizeLabel(affected && affected.ecosystem_specific && affected.ecosystem_specific.severity);
    if (eco) found.push(eco);
  }
  for (const entry of (vuln && vuln.severity) || []) {
    const score = cvss3Score(entry && entry.score);
    if (!Number.isNaN(score)) found.push(bucket(score));
  }
  if (found.length === 0) return 'UNKNOWN';
  return found.reduce((worst, next) => (SEVERITY_RANK[next] > SEVERITY_RANK[worst] ? next : worst));
}

// ---------------------------------------------------------------------------
// Exceptions
// ---------------------------------------------------------------------------

function parseDay(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const time = Date.parse(`${text}T00:00:00Z`);
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== text) return null;
  return time;
}

/** Entries of the exceptions document plus every problem found in it. */
export function loadExceptions(doc, nowMs) {
  const problems = [];
  const entries = [];
  const list = doc && Array.isArray(doc.exceptions) ? doc.exceptions : null;
  if (!list) return { entries, problems: ['the exceptions file needs an "exceptions" array'] };
  const today = Math.floor(nowMs / DAY_MS) * DAY_MS;
  list.forEach((raw, index) => {
    const label = `exceptions[${index}]${raw && raw.id ? ` (${raw.id})` : ''}`;
    const entryProblems = [];
    if (!raw || typeof raw.id !== 'string' || !raw.id.trim()) entryProblems.push('missing "id"');
    if (!raw || !Array.isArray(raw.packages) || raw.packages.length === 0 || raw.packages.some((p) => typeof p !== 'string' || !p.trim())) {
      entryProblems.push('"packages" must list the affected packages as "name" or "name@version"');
    }
    if (!raw || typeof raw.reason !== 'string' || raw.reason.trim().length < 30) {
      entryProblems.push('"reason" must explain, in at least 30 characters, why the advisory is accepted and what removes it');
    }
    const expires = raw ? parseDay(raw.expires) : null;
    if (expires === null) {
      entryProblems.push('"expires" must be a real date in YYYY-MM-DD form');
    } else if (expires - today > MAX_EXCEPTION_DAYS * DAY_MS) {
      entryProblems.push(`"expires" is more than ${MAX_EXCEPTION_DAYS} days away; an exception is reviewed at least that often`);
    }
    if (entryProblems.length) {
      problems.push(`${label}: ${entryProblems.join('; ')}`);
      return;
    }
    entries.push({
      id: raw.id.trim(),
      packages: raw.packages.map((p) => p.trim()),
      reason: raw.reason.trim(),
      expires: raw.expires,
      expired: expires < today,
    });
  });
  return { entries, problems };
}

function packageMatches(listed, pkg) {
  return listed === pkg || listed === pkg.slice(0, pkg.lastIndexOf('@'));
}

/** Splits the packages of one advisory into those an exception covers and those it does not. */
export function applyExceptions(ids, packages, entries) {
  const covered = [];
  const uncovered = [];
  const expiredFor = [];
  for (const pkg of packages) {
    const hits = entries.filter((e) => ids.has(e.id) && e.packages.some((listed) => packageMatches(listed, pkg)));
    const live = hits.find((e) => !e.expired);
    if (live) covered.push({ pkg, entry: live });
    else {
      uncovered.push(pkg);
      for (const e of hits) expiredFor.push(e);
    }
  }
  return { covered, uncovered, expiredFor };
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

function collectFromPnpmList(json) {
  const set = new Map();
  const roots = Array.isArray(json) ? json : [json];
  const visit = (deps) => {
    for (const name of Object.keys(deps || {})) {
      const node = deps[name];
      if (!node || typeof node !== 'object') continue;
      if (node.version && /^\d/.test(node.version)) set.set(`${name}@${node.version}`, { name, version: node.version, ecosystem: 'npm' });
      visit(node.dependencies);
    }
  };
  for (const r of roots) {
    visit(r.dependencies);
    visit(r.devDependencies); // present only if --prod was NOT used; harmless otherwise
    visit(r.optionalDependencies);
  }
  return [...set.values()];
}

function collectFromLockfile(text) {
  const set = new Map();
  const re = /^\s+'?((?:@[a-z0-9-][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)@(\d[^:'()\s]*)/i;
  for (const line of text.split('\n')) {
    const m = re.exec(line);
    if (!m) continue;
    if (m[2].includes('link:') || m[2].includes('file:')) continue;
    set.set(`${m[1]}@${m[2]}`, { name: m[1], version: m[2], ecosystem: 'npm' });
  }
  return [...set.values()];
}

/** Exact pins of a requirements file as PyPI packages, and the lines that could not be audited. */
export function collectFromRequirements(text) {
  const packages = new Map();
  const unauditable = [];
  // A hash-locked file continues a requirement over several lines (`name==1.0 \` then
  // one `--hash=` per line); join them so each requirement is read whole.
  for (const raw of text.replace(/\\\r?\n/g, ' ').split('\n')) {
    const line = raw.replace(/\s+#.*$/, '').replace(/\s*;.*$/, '').trim();
    if (!line || line.startsWith('#') || line.startsWith('-')) continue;
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*==\s*([A-Za-z0-9][A-Za-z0-9._!+-]*)(?:\s+--hash=\S+)*$/.exec(line);
    if (!m) {
      unauditable.push(line);
      continue;
    }
    const name = m[1].toLowerCase().replace(/[._]+/g, '-');
    packages.set(`${name}@${m[2]}`, { name, version: m[2], ecosystem: 'PyPI' });
  }
  return { packages: [...packages.values()], unauditable };
}

// ---------------------------------------------------------------------------
// OSV
// ---------------------------------------------------------------------------

const retryDelay = () => Number(process.env.OSV_AUDIT_RETRY_DELAY_MS || 500);

async function fetchJson(url, opts, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      lastErr = e;
      await new Promise((res) => setTimeout(res, retryDelay() * (i + 1)));
    }
  }
  throw lastErr;
}

const queryOf = (p) => ({ package: { ecosystem: p.ecosystem, name: p.name }, version: p.version });

async function listVulnIds(base, chunk) {
  const resp = await fetchJson(`${base}/v1/querybatch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ queries: chunk.map(queryOf) }),
  });
  if (!resp || !Array.isArray(resp.results) || resp.results.length !== chunk.length) {
    throw new Error(`querybatch answered ${resp && Array.isArray(resp.results) ? resp.results.length : 'no'} result(s) for ${chunk.length} package(s)`);
  }
  const found = [];
  for (let idx = 0; idx < chunk.length; idx++) {
    const r = resp.results[idx] || {};
    const ids = (r.vulns || []).map((v) => v.id);
    let token = r.next_page_token;
    for (let page = 0; token && page < 20; page++) {
      const more = await fetchJson(`${base}/v1/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...queryOf(chunk[idx]), page_token: token }),
      });
      ids.push(...(more.vulns || []).map((v) => v.id));
      token = more.next_page_token;
    }
    if (token) throw new Error(`${chunk[idx].name}@${chunk[idx].version} has more advisories than the gate can page through`);
    for (const id of ids) found.push({ pkg: chunk[idx], id });
  }
  return found;
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = { pnpmList: null, pip: [], exceptions: DEFAULT_EXCEPTIONS, lockfile: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--pnpm-list') out.pnpmList = argv[++i];
    else if (a === '--pip-requirements') out.pip.push(argv[++i]);
    else if (a === '--exceptions') out.exceptions = argv[++i];
    else if (!a.startsWith('--')) out.lockfile = a;
    else throw new Error(`unknown option ${a}`);
  }
  if (!out.pnpmList && !out.lockfile && out.pip.length === 0) out.lockfile = 'api/pnpm-lock.yaml';
  return out;
}

export async function run(argv, now = Date.now()) {
  const args = parseArgs(argv);
  const base = osvBase();

  let exceptionsDoc;
  try {
    exceptionsDoc = JSON.parse(readFileSync(args.exceptions, 'utf8'));
  } catch (e) {
    console.error(`Cannot read the exceptions file ${args.exceptions}: ${e.message}`);
    return 1;
  }
  const { entries, problems } = loadExceptions(exceptionsDoc, now);
  if (problems.length) {
    console.error(`Invalid exceptions file ${args.exceptions}:`);
    for (const p of problems) console.error(`  ${p}`);
    return 1;
  }

  let pkgs = [];
  if (args.pnpmList) {
    const list = collectFromPnpmList(JSON.parse(readFileSync(args.pnpmList, 'utf8')));
    console.log(`OSV scan (npm, production scope): ${list.length} packages from ${args.pnpmList}`);
    pkgs = pkgs.concat(list);
  } else if (args.lockfile) {
    const list = collectFromLockfile(readFileSync(args.lockfile, 'utf8'));
    console.log(`OSV scan (npm, full lockfile): ${list.length} packages from ${args.lockfile}`);
    pkgs = pkgs.concat(list);
  }
  for (const file of args.pip) {
    const { packages, unauditable } = collectFromRequirements(readFileSync(file, 'utf8'));
    console.log(`OSV scan (PyPI): ${packages.length} pinned packages from ${file}`);
    if (unauditable.length) {
      console.error(`${file}: ${unauditable.length} requirement(s) are not exact name==version pins and cannot be audited:`);
      for (const line of unauditable) console.error(`  ${line}`);
      return 1;
    }
    pkgs = pkgs.concat(packages);
  }
  if (pkgs.length === 0) {
    console.error('No packages parsed - refusing to pass a scan that inspected nothing.');
    return 1;
  }

  const byId = new Map();
  for (let i = 0; i < pkgs.length; i += 500) {
    const chunk = pkgs.slice(i, i + 500);
    for (const { pkg, id } of await listVulnIds(base, chunk)) {
      if (!byId.has(id)) byId.set(id, new Set());
      byId.get(id).add(`${pkg.name}@${pkg.version}`);
    }
  }

  const blocking = [];
  const accepted = [];
  const lookupFailures = [];
  let lowerSeverity = 0;
  const usedEntries = new Set();
  const ids = [...byId.keys()];
  for (let i = 0; i < ids.length; i += 8) {
    await Promise.all(ids.slice(i, i + 8).map(async (id) => {
      let detail;
      try {
        detail = await fetchJson(`${base}/v1/vulns/${encodeURIComponent(id)}`);
      } catch (e) {
        lookupFailures.push({ id, pkgs: [...byId.get(id)].join(', '), error: e && e.message ? e.message : String(e) });
        return;
      }
      if (detail && detail.withdrawn) return;
      const sev = severityOf(detail);
      if (!BLOCKING_SEVERITIES.has(sev)) {
        lowerSeverity++;
        return;
      }
      const aliases = new Set([id, ...((detail && detail.aliases) || [])]);
      const { covered, uncovered, expiredFor } = applyExceptions(aliases, [...byId.get(id)], entries);
      const summary = (detail && detail.summary) || '';
      for (const { entry } of covered) usedEntries.add(entry);
      if (covered.length) accepted.push({ id, sev, pkgs: covered.map((c) => c.pkg).join(', '), entry: covered[0].entry, summary });
      if (uncovered.length) blocking.push({ id, sev, pkgs: uncovered.join(', '), summary, expired: expiredFor });
    }));
  }

  if (accepted.length) {
    console.log(`\nAccepted advisories (${accepted.length}), each covered by a dated exception:`);
    for (const r of accepted.sort((a, b) => a.id.localeCompare(b.id))) {
      console.log(`  [${r.sev}] ${r.id}  ${r.pkgs}\n      until ${r.entry.expires}: ${r.entry.reason}`);
    }
  }
  const unused = entries.filter((e) => !usedEntries.has(e));
  for (const e of unused) {
    console.log(`\nNote: the exception for ${e.id} (${e.packages.join(', ')}) matched nothing${e.expired ? ' and has expired' : ''}; remove it from the exceptions file.`);
  }
  if (lowerSeverity) console.log(`\n${lowerSeverity} MODERATE/LOW advisory(ies) ignored by policy.`);

  let failed = false;
  if (lookupFailures.length) {
    failed = true;
    console.error(`\nFAIL: the details of ${lookupFailures.length} advisory(ies) could not be fetched; the gate does not guess a severity:`);
    for (const f of lookupFailures) console.error(`  ${f.id}  ${f.pkgs}\n      ${f.error}`);
  }
  if (blocking.length) {
    failed = true;
    console.error(`\nFAIL: ${blocking.length} CRITICAL/HIGH/unrated advisory(ies) without a valid exception:`);
    for (const r of blocking.sort((a, b) => a.id.localeCompare(b.id))) {
      console.error(`  [${r.sev}] ${r.id}  ${r.pkgs}\n      ${r.summary}\n      https://osv.dev/vulnerability/${r.id}`);
      for (const e of r.expired) console.error(`      the exception for ${e.id} expired on ${e.expires}`);
    }
    console.error('\nFix by updating the package (or a pnpm override for a transitive one). An advisory with no fix yet\ngoes into scripts/ci/osv-exceptions.json with a reason and an expiry date.');
  }
  if (failed) return 1;

  console.log('\nOK: no unaccepted CRITICAL, HIGH or unrated advisory in the scanned dependencies.');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  run(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error('OSV scan failed to run (fail-closed):', e && e.message ? e.message : e);
      process.exit(1);
    },
  );
}
