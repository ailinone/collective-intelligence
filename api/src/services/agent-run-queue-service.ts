// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Agent Run Queue Service (BullMQ)
 *
 * Mirrors thread-run-queue-service.ts for the Agents API (A03): async
 * execution of bounded agent runs (ADR-024) on the `agent-runs` queue.
 *
 * Flow:
 *   1. Run created via API → status: 'queued' (row in agent_runs)
 *   2. Job added to BullMQ queue (jobId = runId, for dedupe + removal)
 *   3. Worker picks up job → status: 'in_progress'
 *   4. Bounded agent loop executes → 'completed' | 'failed' | 'cancelled'
 *
 * The worker processor lives in workers/agent-run-worker.ts and is wired in
 * src/index.ts next to the thread-run worker, gated by the same
 * queue-runtime state (enabled + runWorkersInApiProcess).
 */

import type { PaidHandOff } from '@/services/paid-route-admission';
import type { Redis } from 'ioredis';
import { Queue, Worker, type Job } from 'bullmq';
import { createRedisClient, releaseRedisClient } from '@/cache/redis-client';
import { logger } from '@/utils/logger';
import { config } from '@/config';
import { getQueueRuntimeState } from '@/queue/queue-runtime-state';
import { serializeError } from '@/utils/type-guards';

const QUEUE_NAME = 'agent-runs';

export interface AgentRunJobData {
  runId: string;
  agentId: string;
  organizationId: string;
  userId?: string;
  /** 1-10000, lower = higher priority (house convention). */
  priority: number;
  queuedAt: number;
  /** The wallet hold the route reserved for this run; the worker settles it. */
  billing?: PaidHandOff;
}

export type AgentRunProcessor = (job: Job<AgentRunJobData>) => Promise<unknown>;

type ManagedWorker = {
  worker: Worker<AgentRunJobData, unknown>;
  connection: Redis;
};

class AgentRunQueueService {
  private queue: Queue<AgentRunJobData> | null = null;
  private workers: ManagedWorker[] = [];
  private queueConnection: Redis | null = null;
  private readonly log = logger.child({ component: 'agent-run-queue' });

  constructor() {
    const runtimeState = getQueueRuntimeState();
    if (!runtimeState.enabled) {
      this.log.warn(
        { reason: runtimeState.reason, details: runtimeState.details },
        'Agent run queue disabled via runtime state'
      );
      return;
    }

    try {
      this.queueConnection = createRedisClient('agent-run-queue');

      this.queue = new Queue(QUEUE_NAME, {
        connection: this.queueConnection,
        defaultJobOptions: {
          attempts: 3,
          backoff: {
            type: 'exponential',
            delay: 2000,
          },
          removeOnComplete: {
            age: 3600,
            count: 1000,
          },
          removeOnFail: {
            age: 86400,
            count: 5000,
          },
        },
      }) as Queue<AgentRunJobData>;

      this.log.info({ queueName: QUEUE_NAME }, 'Agent run queue initialized');

      import('@/queue/dlq-manager.js')
        .then(({ setupDLQ }) => setupDLQ(this.queue!))
        .catch((err) =>
          this.log.warn({ err: serializeError(err) }, 'Failed to setup DLQ for agent-runs queue')
        );
    } catch (error) {
      this.queue = null;
      if (this.queueConnection) {
        releaseRedisClient(this.queueConnection).catch((releaseError) => {
          this.log.warn(
            { error: serializeError(releaseError) },
            'Failed to release queue Redis connection after initialization error'
          );
        });
        this.queueConnection = null;
      }
      this.log.error({ error }, 'Failed to initialize agent run queue');
    }
  }

  isAvailable(): boolean {
    return this.queue !== null;
  }

  /**
   * `jobId` defaults to the run id (dedupe of the first enqueue). A resumed run (R3-02 reaper)
   * passes its own id: BullMQ ignores an add whose id is still held by a kept job.
   */
  async enqueue(data: AgentRunJobData, options: { jobId?: string } = {}): Promise<{ position: number }> {
    if (!this.queue) {
      throw new Error('Agent run queue not initialized');
    }
    const job = await this.queue.add('execute-agent-run', data, {
      priority: data.priority,
      jobId: options.jobId ?? data.runId,
    });
    const waiting = await this.queue.getWaitingCount();
    this.log.info(
      { runId: data.runId, agentId: data.agentId, jobId: job.id, position: waiting },
      'Agent run queued for execution'
    );
    return { position: waiting };
  }

  /** Best-effort removal of a still-queued job (cancel path). */
  async removeJob(runId: string): Promise<void> {
    if (!this.queue) {
      return;
    }
    const job = await this.queue.getJob(runId);
    if (job) {
      await job.remove();
    }
  }

  async startWorkers(processor: AgentRunProcessor): Promise<void> {
    if (!this.queue) {
      this.log.warn('Cannot start workers - queue not initialized');
      return;
    }

    const workerCount = Math.min(config.queue.workerCount, 3); // bounded agent runs are heavier than chat turns

    for (let i = 0; i < workerCount; i++) {
      try {
        const connection = createRedisClient(`agent-run-worker-${i}`);

        const worker = new Worker<AgentRunJobData, unknown>(
          QUEUE_NAME,
          async (job) => processor(job),
          {
            connection,
            concurrency: 5,
            limiter: {
              max: 30,
              duration: 60000,
            },
          }
        );

        worker.on('completed', (job) => {
          this.log.info({ jobId: job.id, runId: job.data.runId }, 'Agent run completed');
        });

        worker.on('failed', (job, error) => {
          this.log.error(
            {
              jobId: job?.id,
              runId: job?.data.runId,
              error: error.message,
            },
            'Agent run failed'
          );
        });

        worker.on('error', (error) => {
          this.log.error({ error: error.message }, 'Worker error');
        });

        this.workers.push({ worker, connection });
        this.log.info({ workerId: i }, 'Agent run worker started');
      } catch (error) {
        this.log.error({ workerId: i, error }, 'Failed to start agent run worker');
      }
    }

    this.log.info({ workerCount: this.workers.length }, 'Agent run workers running');
  }

  async stopWorkers(): Promise<void> {
    this.log.info({ workerCount: this.workers.length }, 'Stopping agent run workers...');

    const closePromises = this.workers.map(async ({ worker, connection }, index) => {
      try {
        await worker.close();
        await releaseRedisClient(connection);
        this.log.debug({ workerId: index }, 'Worker stopped');
      } catch (error) {
        this.log.warn({ workerId: index, error }, 'Error stopping worker');
      }
    });

    await Promise.all(closePromises);
    this.workers = [];

    if (this.queue) {
      await this.queue.close();
      this.queue = null;
    }

    if (this.queueConnection) {
      await releaseRedisClient(this.queueConnection);
      this.queueConnection = null;
    }

    this.log.info('Agent run queue shutdown complete');
  }
}

// Singleton instance
export const agentRunQueueService = new AgentRunQueueService();
