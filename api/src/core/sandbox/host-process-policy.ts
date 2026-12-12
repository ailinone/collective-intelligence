// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Which processes the API may start on its own host.
 *
 * Every module that imports `child_process` is listed, with its purpose, in
 * `src/core/sandbox/__tests__/host-process-inventory.test.ts`; a new importer fails that test.
 * Two kinds of purpose exist:
 *
 *  - Platform binaries with an argv the platform builds (Prisma migrations at boot, ffmpeg for
 *    media probing, the docker CLI that runs the container sandbox, gcloud for a Vertex token).
 *    Their inputs are files or flags the platform controls; they are allowed.
 *  - Tenant tools: code-quality tools (tsc, eslint, prettier, python), git, and the tools API's
 *    workflow steps, which run a program over files a caller names. On the API host they are
 *    refused unless the runtime is an explicit development/test one, or the operator opts in with
 *    `TOOLS_HOST_PROCESS_MODE=allow` (rollback only; the safe default is deny). Tenant code belongs
 *    in a sandbox backend, never in the API process's container.
 */

import { isLocalSandboxAdmitted } from '@/runtime/code-sandbox';

export type HostProcessPurpose =
  | 'database-migration'
  | 'media-probe'
  | 'container-runtime'
  | 'cloud-cli-credentials'
  | 'local-sandbox'
  | 'tenant-tool';

export class HostProcessRefusedError extends Error {
  readonly code = 'host_process_refused';
  readonly statusCode = 403;

  constructor(readonly purpose: HostProcessPurpose) {
    super(
      purpose === 'tenant-tool'
        ? 'This tool runs a program on the API host and is disabled in this runtime. Run it in a sandbox (POST /v1/code/execute).'
        : `Host process for ${purpose} is not admitted in this runtime`
    );
    this.name = 'HostProcessRefusedError';
  }
}

export function tenantToolHostProcessesAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  if (isLocalSandboxAdmitted(env)) return true;
  return (env.TOOLS_HOST_PROCESS_MODE ?? '').trim().toLowerCase() === 'allow';
}

export function isHostProcessAllowed(
  purpose: HostProcessPurpose,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  switch (purpose) {
    case 'tenant-tool':
      return tenantToolHostProcessesAllowed(env);
    case 'local-sandbox':
      return isLocalSandboxAdmitted(env);
    case 'database-migration':
    case 'media-probe':
    case 'container-runtime':
    case 'cloud-cli-credentials':
      return true;
  }
}

/** Throws `HostProcessRefusedError` when `purpose` may not start a process here. */
export function assertHostProcessAllowed(
  purpose: HostProcessPurpose,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (!isHostProcessAllowed(purpose, env)) {
    throw new HostProcessRefusedError(purpose);
  }
}
