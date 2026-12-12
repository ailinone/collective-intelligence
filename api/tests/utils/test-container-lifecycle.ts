// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Lifecycle helpers for the Testcontainers that tests/utils/test-environment.ts
 * provisions (Postgres + Redis). Deliberately free of heavy imports so the
 * helpers can be unit-tested without the database, config or Prisma.
 *
 * Why this exists: on the self-hosted ci runner the test containers publish
 * random ports on 0.0.0.0 of the production host, so one that outlives its job
 * is reachable from the Internet (an unauthenticated Redis was found exposed
 * for 15 days). Three things keep them from surviving:
 *   - every container carries a per-job label, so the workflow can remove the
 *     job's containers in an `if: always()` step even when the test process
 *     died, hung or was killed before its own teardown ran;
 *   - every container also carries a per-vitest-run label, so the global
 *     teardown can remove the containers that test WORKERS started (a worker
 *     keeps its environment for the later files in the same process, so nothing
 *     in the worker stops it, and it cannot be stopped between files: the
 *     pg/Prisma pools those files share still point at it);
 *   - the teardown stops containers without being held up by earlier steps.
 */
import { execFile } from 'node:child_process';

/** Label key stamped on every test container; the CI workflow filters on it. */
export const TEST_CONTAINER_JOB_LABEL = 'ailin.ci.job';

/** Per-vitest-run label; the global teardown sweeps by it. */
export const TEST_CONTAINER_RUN_LABEL = 'ailin.test.run';

/**
 * Env var that carries the per-run id. The global setup sets it before any test
 * worker is forked, so containers started in a worker inherit it.
 */
export const TEST_CONTAINER_RUN_ID_ENV = 'TEST_CONTAINER_RUN_ID';

/**
 * Labels for a test container. The per-job label exists under GitHub Actions only
 * (local runs stay free of it) and its value must match what the workflow
 * cleanup step computes: `${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}-${GITHUB_JOB}`.
 * The per-run label exists whenever the global setup set TEST_CONTAINER_RUN_ID.
 */
export function testContainerLabels(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const labels: Record<string, string> = {};

  const runId = env.GITHUB_RUN_ID;
  const job = env.GITHUB_JOB;
  if (runId && job) {
    const attempt = env.GITHUB_RUN_ATTEMPT || '1';
    labels[TEST_CONTAINER_JOB_LABEL] = `${runId}-${attempt}-${job}`;
  }

  const testRunId = env[TEST_CONTAINER_RUN_ID_ENV];
  if (testRunId) {
    labels[TEST_CONTAINER_RUN_LABEL] = testRunId;
  }

  return labels;
}

/** Runs a command and resolves with its stdout. Injected so tests need no docker. */
export type CommandRunner = (file: string, args: string[]) => Promise<string>;

const runCommand: CommandRunner = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 15_000, windowsHide: true }, (error, stdout) => {
      if (error) {
        reject(error);
      } else {
        resolve(stdout);
      }
    });
  });

/**
 * Remove every container (running or not) that carries `label` (`key=value`)
 * together with its anonymous volumes, and return their ids. `keepIds` are full
 * container ids to leave alone; `docker ps -q` prints the short form, so they
 * match by prefix. Rejects when the docker CLI is missing or the daemon cannot
 * be reached; callers run it inside `boundedStep`, which reports that and
 * carries on.
 */
export async function removeLabeledContainers(
  label: string,
  run: CommandRunner = runCommand,
  keepIds: readonly string[] = []
): Promise<string[]> {
  const listed = await run('docker', ['ps', '-aq', '--filter', `label=${label}`]);
  const ids = listed
    .split(/\s+/)
    .filter(Boolean)
    .filter((id) => !keepIds.some((kept) => kept.startsWith(id)));
  if (ids.length === 0) {
    return [];
  }
  await run('docker', ['rm', '-fv', ...ids]);
  return ids;
}

/** Label Testcontainers stamps on every container it starts while its reaper (Ryuk) is on. */
export const TESTCONTAINERS_SESSION_LABEL = 'org.testcontainers.session-id';

/** Label on the reaper (Ryuk) container itself. */
export const TESTCONTAINERS_RYUK_LABEL = 'org.testcontainers.ryuk';

export interface ReaperDiagnostics {
  /** TESTCONTAINERS_* and DOCKER_HOST as the test process sees them (names and values). */
  env: Record<string, string>;
  /** `<id> <status>` of every Ryuk container on the daemon right now. */
  ryukContainers: string[];
  /** Containers of this vitest run that were not started by the global process. */
  workerContainers: { total: number; withSessionLabel: number };
}

/**
 * Evidence for one open question: why the Testcontainers reaper did not remove
 * containers that outlived their job on the self-hosted runner. It answers three
 * things without guessing: is the reaper switched off by the runner's environment,
 * does a Ryuk container exist, and do the containers carry the session label Ryuk
 * reaps by (they do not when the reaper was disabled when they were started).
 * Read-only; rejects when docker is unreachable so `boundedStep` can report it.
 */
export async function describeReaperState(
  runLabel: string,
  env: NodeJS.ProcessEnv = process.env,
  run: CommandRunner = runCommand,
  keepIds: readonly string[] = []
): Promise<ReaperDiagnostics> {
  const relevantEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if ((key.startsWith('TESTCONTAINERS_') || key === 'DOCKER_HOST') && value !== undefined) {
      relevantEnv[key] = value;
    }
  }

  const ryukListing = await run('docker', [
    'ps',
    '-a',
    '--filter',
    `label=${TESTCONTAINERS_RYUK_LABEL}=true`,
    '--format',
    '{{.ID}} {{.Status}}',
  ]);
  const ryukContainers = ryukListing
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  const listed = await run('docker', ['ps', '-aq', '--filter', `label=${runLabel}`]);
  const ids = listed
    .split(/\s+/)
    .filter(Boolean)
    .filter((id) => !keepIds.some((kept) => kept.startsWith(id)));

  let withSessionLabel = 0;
  if (ids.length > 0) {
    const inspected = await run('docker', [
      'inspect',
      '--format',
      `{{index .Config.Labels "${TESTCONTAINERS_SESSION_LABEL}"}}`,
      ...ids,
    ]);
    withSessionLabel = inspected
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && line !== '<no value>').length;
  }

  return { env: relevantEnv, ryukContainers, workerContainers: { total: ids.length, withSessionLabel } };
}

/** One log line for `describeReaperState`, easy to grep in a CI log. */
export function formatReaperDiagnostics(state: ReaperDiagnostics): string {
  const env = Object.entries(state.env)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
  const ryuk = state.ryukContainers.length > 0 ? state.ryukContainers.join('; ') : 'none';
  return (
    `Testcontainers reaper diagnostics: env=[${env || 'none'}] ryuk-containers=[${ryuk}] ` +
    `worker-containers=${state.workerContainers.total} ` +
    `with-session-label=${state.workerContainers.withSessionLabel}`
  );
}

/**
 * Run one teardown step with an upper bound. Never throws: a step that fails or
 * hangs is reported and the caller moves on, so the steps after it (stopping
 * the containers) still run. The timer is always cleared.
 */
export async function boundedStep(
  name: string,
  work: () => Promise<unknown>,
  timeoutMs: number,
  warn: (message: string) => void = (message) => console.warn(message)
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });

  try {
    const outcome = await Promise.race([work().then(() => 'done' as const), timeout]);
    if (outcome === 'timeout') {
      warn(`[test-environment] ${name} did not finish within ${timeoutMs}ms; continuing teardown`);
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    warn(`[test-environment] ${name} failed: ${message}`);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Stop every target, all of them attempted even if one fails or is slow (the
 * previous sequential stop skipped Postgres whenever Redis threw). Throws once
 * at the end listing every failure.
 */
export async function stopAll(
  targets: ReadonlyArray<{ name: string; stop: () => Promise<void> }>
): Promise<void> {
  const results = await Promise.allSettled(targets.map((target) => target.stop()));

  const failures: string[] = [];
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      const reason = result.reason;
      failures.push(`${targets[index]!.name}: ${reason instanceof Error ? reason.message : String(reason)}`);
    }
  });

  if (failures.length > 0) {
    throw new Error(`Failed to stop test containers (${failures.join('; ')})`);
  }
}
