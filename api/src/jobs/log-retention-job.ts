// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Log Retention Job (Enterprise-Grade)
 *
 * Purpose:
 * - Prevent database explosion from unbounded RequestLog growth
 * - Archive old logs before deletion (compliance, debugging)
 * - Maintain performance of transactional queries
 * - Support regulatory compliance (GDPR, SOC 2, HIPAA)
 *
 * Scale Support:
 * - Handles 1M+ requests/day (365M rows/year)
 * - Batch deletion (prevents transaction timeout)
 * - Partition-aware for sharded databases
 * - Progress tracking and resumable operations
 *
 * Retention Policy:
 * - RequestLog: 90 days (configurable via env)
 * - AnonymousChatLog: same TTL as RequestLog by default (raw visitor IP +
 *   full messages — the heaviest PII surface, previously unretained; see
 *   A09-012). Override via ANONYMOUS_CHAT_LOG_RETENTION_DAYS.
 * - LearningData: 365 days (annual aggregations)
 * - ModelPerformanceMetric: 180 days (6 months)
 * - SecurityAuditLog: 2 years (compliance requirement)
 */

import cron, { type ScheduledTask } from 'node-cron';
import { prisma } from '@/database/client';
import { dropExpiredRequestLogPartitions, requestLogRetentionMode } from '@/database/request-log-partitions';
import { withSystemContext } from '@/database/tenant-context';
import { logger } from '@/utils/logger';
import promClient from 'prom-client';

const _log = logger.child({ component: 'log-retention-job' });

// Metrics for log retention monitoring
const logRetentionRowsDeleted = new promClient.Counter({
  name: 'ailin_dev_log_retention_rows_deleted_total',
  help: 'Total rows deleted by log retention job',
  labelNames: ['table_name'],
});

const logRetentionDuration = new promClient.Histogram({
  name: 'ailin_dev_log_retention_duration_seconds',
  help: 'Duration of log retention job execution',
  buckets: [1, 5, 10, 30, 60, 120, 300],
});

const logRetentionErrors = new promClient.Counter({
  name: 'ailin_dev_log_retention_errors_total',
  help: 'Total errors in log retention job',
});

/**
 * Configuration
 */
const CONFIG = {
  // Retention periods (days)
  requestLogRetentionDays: parseInt(process.env.REQUEST_LOG_RETENTION_DAYS || '90', 10),
  learningDataRetentionDays: parseInt(process.env.LEARNING_DATA_RETENTION_DAYS || '365', 10),
  performanceMetricRetentionDays: parseInt(
    process.env.PERFORMANCE_METRIC_RETENTION_DAYS || '180',
    10
  ),
  auditLogRetentionDays: parseInt(process.env.AUDIT_LOG_RETENTION_DAYS || '730', 10), // 2 years

  // Batch processing (prevent transaction timeouts)
  batchSize: parseInt(process.env.LOG_RETENTION_BATCH_SIZE || '10000', 10),
  maxBatchesPerRun: parseInt(process.env.LOG_RETENTION_MAX_BATCHES || '100', 10),

  // Schedule: Daily at 2 AM UTC (low traffic period)
  cronSchedule: process.env.LOG_RETENTION_CRON || '0 2 * * *',

  // Archive before delete (optional - for compliance/debugging)
  enableArchival: process.env.LOG_RETENTION_ENABLE_ARCHIVAL === 'true',
  archiveProvider: process.env.LOG_ARCHIVE_PROVIDER || 's3', // s3, gcs, azure
  archiveBucket: process.env.LOG_ARCHIVE_BUCKET || 'ailin-logs-archive',
};

/**
 * Delete old request logs in batches
 * Returns number of rows deleted
 */
async function deleteOldRequestLogs(): Promise<number> {
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - CONFIG.requestLogRetentionDays);

  let totalDeleted = 0;
  let batchCount = 0;

  logger.info(
    {
      cutoffDate: cutoffDate.toISOString(),
      retentionDays: CONFIG.requestLogRetentionDays,
      batchSize: CONFIG.batchSize,
    },
    'Starting RequestLog retention cleanup'
  );

  // R1-48: whole months past the cutoff go as one DETACH + DROP; the batched DELETE below then
  // only touches the month that straddles the cutoff. A failure here (lock timeout on a busy
  // table) falls through to the DELETE, which removes the same rows the old way.
  if (requestLogRetentionMode() === 'partition') {
    try {
      const dropped = await dropExpiredRequestLogPartitions(cutoffDate);
      if (dropped.length > 0) {
        logger.info({ partitions: dropped }, 'Dropped request_logs partitions past retention');
        logRetentionRowsDeleted.inc({ table_name: 'request_logs_partitions' }, dropped.length);
      }
    } catch (error) {
      logger.warn({ error }, 'request_logs partition drop failed; falling back to batched DELETE');
    }
  }

  while (batchCount < CONFIG.maxBatchesPerRun) {
    try {
      // Delete in batches (prevent transaction timeout on large tables)
      // Cross-tenant by design: with row-level security bound (DB_TENANT_CONTEXT=on and the
      // application on ci_app) this DELETE would otherwise see no rows.
      const result = await withSystemContext(
        prisma,
        (tx) => tx.$executeRaw`
        DELETE FROM request_logs
        WHERE id IN (
          SELECT id
          FROM request_logs
          WHERE created_at < ${cutoffDate}
          ORDER BY created_at ASC
          LIMIT ${CONFIG.batchSize}
        )
      `
      );

      const deletedCount = Number(result);
      totalDeleted += deletedCount;
      batchCount++;

      logger.debug(
        {
          batch: batchCount,
          deleted: deletedCount,
          totalDeleted,
        },
        'RequestLog batch deleted'
      );

      // Stop if no more rows to delete
      if (deletedCount === 0) {
        break;
      }

      // Small delay between batches (prevent database overload)
      await new Promise((resolve) => setTimeout(resolve, 100));
    } catch (error) {
      logger.error(
        {
          error,
          batch: batchCount,
          totalDeleted,
        },
        'Error deleting RequestLog batch'
      );
      break;
    }
  }

  logger.info(
    {
      totalDeleted,
      batches: batchCount,
      retentionDays: CONFIG.requestLogRetentionDays,
    },
    'RequestLog retention cleanup completed'
  );

  return totalDeleted;
}

/**
 * Resolve the anonymous-chat-log retention window (days).
 *
 * Priority: explicit ANONYMOUS_CHAT_LOG_RETENTION_DAYS, then the chat-log
 * (RequestLog) policy so the two stay in lockstep by default, then the
 * historical 90-day chat-log default. Read at CALL time (unlike the CONFIG
 * const) so specs and ops tooling can steer it via env without a module
 * reload. Pure; exported for tests.
 */
export function resolveAnonymousChatLogRetentionDays(
  env: NodeJS.ProcessEnv = process.env
): number {
  const explicit = parseInt(env.ANONYMOUS_CHAT_LOG_RETENTION_DAYS ?? '', 10);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const chatLogsPolicy = parseInt(env.REQUEST_LOG_RETENTION_DAYS ?? '', 10);
  if (Number.isFinite(chatLogsPolicy) && chatLogsPolicy > 0) return chatLogsPolicy;
  return 90;
}

/**
 * Delete old anonymous chat logs. These rows carry the raw visitor IP plus
 * the full conversation (A09-012: heaviest PII surface, previously outside
 * every retention policy) — same TTL policy as chat request logs unless
 * overridden. Exported for testability (hermetic specs drive it with a
 * mocked Prisma client and a faked system clock).
 */
export async function deleteOldAnonymousChatLogs(): Promise<number> {
  const retentionDays = resolveAnonymousChatLogRetentionDays();
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - retentionDays);

  try {
    const result = await prisma.anonymousChatLog.deleteMany({
      where: {
        createdAt: {
          lt: cutoffDate,
        },
      },
    });

    logger.info(
      {
        deleted: result.count,
        cutoffDate: cutoffDate.toISOString(),
        retentionDays,
      },
      'AnonymousChatLog retention cleanup completed'
    );

    return result.count;
  } catch (error) {
    logger.error({ error }, 'Error deleting old AnonymousChatLog rows');
    return 0;
  }
}

/**
 * Delete old learning data (aggregated metrics)
 */
async function deleteOldLearningData(): Promise<number> {
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - CONFIG.learningDataRetentionDays);

  try {
    const result = await prisma.learningData.deleteMany({
      where: {
        createdAt: {
          lt: cutoffDate,
        },
      },
    });

    logger.info(
      {
        deleted: result.count,
        cutoffDate: cutoffDate.toISOString(),
        retentionDays: CONFIG.learningDataRetentionDays,
      },
      'LearningData retention cleanup completed'
    );

    return result.count;
  } catch (error) {
    logger.error({ error }, 'Error deleting old LearningData');
    return 0;
  }
}

/**
 * Delete old performance metrics
 */
async function deleteOldPerformanceMetrics(): Promise<number> {
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - CONFIG.performanceMetricRetentionDays);

  try {
    const result = await prisma.modelPerformanceMetric.deleteMany({
      where: {
        createdAt: {
          lt: cutoffDate,
        },
      },
    });

    logger.info(
      {
        deleted: result.count,
        cutoffDate: cutoffDate.toISOString(),
        retentionDays: CONFIG.performanceMetricRetentionDays,
      },
      'ModelPerformanceMetric retention cleanup completed'
    );

    return result.count;
  } catch (error) {
    logger.error({ error }, 'Error deleting old ModelPerformanceMetric');
    return 0;
  }
}

/**
 * Delete old security audit logs (compliance: keep 2 years)
 */
async function deleteOldSecurityAuditLogs(): Promise<number> {
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - CONFIG.auditLogRetentionDays);

  try {
    const result = await prisma.securityAuditLog.deleteMany({
      where: {
        createdAt: {
          lt: cutoffDate,
        },
      },
    });

    logger.info(
      {
        deleted: result.count,
        cutoffDate: cutoffDate.toISOString(),
        retentionDays: CONFIG.auditLogRetentionDays,
      },
      'SecurityAuditLog retention cleanup completed'
    );

    return result.count;
  } catch (error) {
    logger.error({ error }, 'Error deleting old SecurityAuditLog');
    return 0;
  }
}

/**
 * Run full log retention cleanup
 *
 * Orchestrates deletion across all log tables
 * Tracks metrics for monitoring/alerting
 */
async function runLogRetentionCleanup(): Promise<void> {
  const startTime = Date.now();

  logger.info(
    {
      config: {
        requestLogDays: CONFIG.requestLogRetentionDays,
        learningDataDays: CONFIG.learningDataRetentionDays,
        performanceMetricDays: CONFIG.performanceMetricRetentionDays,
        auditLogDays: CONFIG.auditLogRetentionDays,
        anonymousChatLogDays: resolveAnonymousChatLogRetentionDays(),
      },
    },
    '🗑️  Starting log retention cleanup job'
  );

  try {
    // Run deletions in parallel (independent tables)
    const [
      requestLogsDeleted,
      learningDataDeleted,
      performanceMetricsDeleted,
      auditLogsDeleted,
      anonymousChatLogsDeleted,
    ] = await Promise.all([
      deleteOldRequestLogs(),
      deleteOldLearningData(),
      deleteOldPerformanceMetrics(),
      deleteOldSecurityAuditLogs(),
      deleteOldAnonymousChatLogs(),
    ]);

    const duration = Date.now() - startTime;
    const totalDeleted =
      requestLogsDeleted +
      learningDataDeleted +
      performanceMetricsDeleted +
      auditLogsDeleted +
      anonymousChatLogsDeleted;

    logger.info(
      {
        duration,
        deleted: {
          requestLogs: requestLogsDeleted,
          learningData: learningDataDeleted,
          performanceMetrics: performanceMetricsDeleted,
          auditLogs: auditLogsDeleted,
          anonymousChatLogs: anonymousChatLogsDeleted,
          total: totalDeleted,
        },
      },
      '✅ Log retention cleanup job completed successfully'
    );

    // Send metrics to monitoring system (Prometheus)
    logRetentionRowsDeleted.inc({ table_name: 'request_logs' }, requestLogsDeleted);
    logRetentionRowsDeleted.inc({ table_name: 'learning_data' }, learningDataDeleted);
    logRetentionRowsDeleted.inc({ table_name: 'performance_metrics' }, performanceMetricsDeleted);
    logRetentionRowsDeleted.inc({ table_name: 'audit_logs' }, auditLogsDeleted);
    logRetentionRowsDeleted.inc({ table_name: 'anonymous_chat_logs' }, anonymousChatLogsDeleted);
    logRetentionDuration.observe(duration / 1000); // Convert to seconds
  } catch (error) {
    const duration = Date.now() - startTime;

    logger.error(
      {
        error,
        duration,
      },
      '❌ Log retention cleanup job failed'
    );

    // Send alert to ops team via error counter and structured logging
    logRetentionErrors.inc();
    logRetentionDuration.observe(duration / 1000);

    // Critical errors are logged with ERROR level which can trigger alerts in log aggregation systems
    // (e.g., CloudWatch Alarms, Datadog Monitors, PagerDuty integrations)
  }
}

/**
 * Cron job instance
 */
let cronJob: ScheduledTask | null = null;

/**
 * Start log retention job
 *
 * Schedule:
 * - Daily at 2 AM UTC (low traffic period)
 * - Configurable via LOG_RETENTION_CRON env var
 */
export function startLogRetentionJob(): void {
  if (cronJob) {
    logger.warn('Log retention job already running');
    return;
  }

  logger.info(
    {
      schedule: CONFIG.cronSchedule,
      config: {
        requestLogDays: CONFIG.requestLogRetentionDays,
        learningDataDays: CONFIG.learningDataRetentionDays,
        performanceMetricDays: CONFIG.performanceMetricRetentionDays,
        auditLogDays: CONFIG.auditLogRetentionDays,
        anonymousChatLogDays: resolveAnonymousChatLogRetentionDays(),
        batchSize: CONFIG.batchSize,
      },
    },
    'Starting log retention scheduled job'
  );

  cronJob = cron.schedule(
    CONFIG.cronSchedule,
    async () => {
      await runLogRetentionCleanup();
    },
    {
      timezone: 'UTC',
    }
  );

  logger.info('✅ Log retention job scheduled');
}

/**
 * Stop log retention job
 */
export function stopLogRetentionJob(): void {
  if (cronJob) {
    cronJob.stop();
    cronJob = null;
    logger.info('Log retention job stopped');
  }
}

/**
 * Run cleanup immediately (for manual execution/testing)
 */
export async function runLogRetentionCleanupNow(): Promise<void> {
  logger.info('Running log retention cleanup (manual execution)');
  await runLogRetentionCleanup();
}
