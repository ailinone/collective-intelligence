// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Prometheus Metrics
 * Comprehensive metrics collection for production monitoring
 */

import promClient from 'prom-client';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { logger } from './logger';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';

const log = logger.child({ component: 'metrics' });
const metricsServiceName = process.env.SERVICE_NAME || process.env.OTEL_SERVICE_NAME || 'ci-api';

/**
 * Helper function to get or create a metric
 * Prevents duplicate registration errors when module is reloaded (e.g., in tests)
 */
function getOrCreateMetric<T extends promClient.Metric>(name: string, createFn: () => T): T {
  const existing = promClient.register.getSingleMetric(name);
  if (existing) {
    return existing as T;
  }
  return createFn();
}

/**
 * Initialize Prometheus client.
 *
 * `prom-client` registers the default-metrics collector on a global
 * registry. Once `collectDefaultMetrics` runs, the collector keeps
 * sampling on its own interval — we don't need to hold a handle. The
 * idempotency guard below ensures we don't double-register on hot reload.
 */
let metricsInitialized = false;

export function initializeMetrics(): void {
  if (metricsInitialized) {
    return; // Already initialized
  }

  // Check if default metrics are already being collected
  const existingDefaultMetrics = promClient.register
    .getMetricsAsArray()
    .find(
      (metric) =>
        metric.name.startsWith('ailin_dev_process_') || metric.name.startsWith('ailin_dev_nodejs_')
    );

  if (!existingDefaultMetrics) {
    // Enable default metrics (CPU, memory, event loop, etc) only if not already collected.
    // The handle is intentionally not retained — see comment above.
    promClient.collectDefaultMetrics({
      prefix: 'ailin_dev_',
      labels: { service: metricsServiceName },
    });
  } else {
    log.debug('Default metrics already collected, skipping initialization');
  }

  metricsInitialized = true;
  log.info('✅ Prometheus metrics initialized');
}

/**
 * Reset metrics (useful for tests). `register.clear()` releases any
 * existing default-metrics interval, so we just need to flip the
 * idempotency flag for the next initialize call.
 */
export function resetMetrics(): void {
  promClient.register.clear();
  metricsInitialized = false;
  log.debug('Metrics registry cleared');
}

/**
 * HTTP Request Metrics
 */
export const httpRequestDuration = getOrCreateMetric(
  'ailin_dev_http_request_duration_seconds',
  () =>
    new promClient.Histogram({
      name: 'ailin_dev_http_request_duration_seconds',
      help: 'HTTP request duration in seconds',
      labelNames: ['method', 'route', 'status_code'],
      buckets: [0.01, 0.05, 0.1, 0.5, 1, 2, 5, 10, 30],
    })
);

export const httpRequestTotal = getOrCreateMetric(
  'ailin_dev_http_requests_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_http_requests_total',
      help: 'Total HTTP requests',
      labelNames: ['method', 'route', 'status_code'],
    })
);

export const httpRequestErrors = getOrCreateMetric(
  'ailin_dev_http_request_errors_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_http_request_errors_total',
      help: 'Total HTTP request errors',
      labelNames: ['method', 'route', 'error_type'],
    })
);

/**
 * Multi-Model Selection Metrics
 */
export const modelSelectionDuration = getOrCreateMetric(
  'ailin_dev_model_selection_duration_seconds',
  () =>
    new promClient.Histogram({
      name: 'ailin_dev_model_selection_duration_seconds',
      help: 'Time spent selecting optimal model for request',
      labelNames: ['task_type', 'strategy_used'],
      buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1],
    })
);

export const modelSelectionCacheHits = getOrCreateMetric(
  'ailin_dev_model_selection_cache_hits_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_model_selection_cache_hits_total',
      help: 'Total model selection cache hits',
      labelNames: ['task_type'],
    })
);

export const modelSelectionCacheMisses = getOrCreateMetric(
  'ailin_dev_model_selection_cache_misses_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_model_selection_cache_misses_total',
      help: 'Total model selection cache misses',
      labelNames: ['task_type'],
    })
);

export const modelSelected = getOrCreateMetric(
  'ailin_dev_models_selected_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_models_selected_total',
      help: 'Total models selected by task type and provider',
      labelNames: ['task_type', 'model_name', 'provider', 'reason'],
    })
);

export const orchestrationStrategyUsed = getOrCreateMetric(
  'ailin_dev_orchestration_strategies_used_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_orchestration_strategies_used_total',
      help: 'Total orchestration strategies used',
      labelNames: ['strategy_name', 'task_type', 'model_count'],
    })
);

/**
 * LLM Provider Metrics
 */
export const llmRequestDuration = getOrCreateMetric(
  'ailin_dev_llm_request_duration_seconds',
  () =>
    new promClient.Histogram({
      name: 'ailin_dev_llm_request_duration_seconds',
      help: 'LLM provider request duration in seconds',
      labelNames: ['provider', 'model', 'status'],
      buckets: [0.1, 0.5, 1, 2, 5, 10, 30, 60, 120],
    })
);

export const llmRequestTotal = getOrCreateMetric(
  'ailin_dev_llm_requests_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_llm_requests_total',
      help: 'Total LLM provider requests',
      labelNames: ['provider', 'model', 'status'],
    })
);

export const llmRequestErrors = getOrCreateMetric(
  'ailin_dev_llm_request_errors_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_llm_request_errors_total',
      help: 'Total LLM provider errors',
      labelNames: ['provider', 'model', 'error_type'],
    })
);

export const llmTokensUsed = getOrCreateMetric(
  'ailin_dev_llm_tokens_used_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_llm_tokens_used_total',
      help: 'Total LLM tokens used',
      labelNames: ['provider', 'model', 'type'],
    })
);

export const llmCostUSD = getOrCreateMetric(
  'ailin_dev_llm_cost_usd_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_llm_cost_usd_total',
      help: 'Total LLM cost in USD',
      labelNames: ['provider', 'model'],
    })
);

/**
 * Orchestration Metrics
 */
export const orchestrationExecutions = getOrCreateMetric(
  'ailin_dev_orchestration_executions_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_orchestration_executions_total',
      help: 'Total orchestration executions',
      labelNames: ['strategy', 'status'],
    })
);

export const orchestrationDuration = getOrCreateMetric(
  'ailin_dev_orchestration_duration_seconds',
  () =>
    new promClient.Histogram({
      name: 'ailin_dev_orchestration_duration_seconds',
      help: 'Orchestration execution duration in seconds',
      labelNames: ['strategy', 'num_models'],
      buckets: [0.5, 1, 2, 5, 10, 30, 60, 120, 300],
    })
);

export const modelsPerRequest = getOrCreateMetric(
  'ailin_dev_models_per_request',
  () =>
    new promClient.Histogram({
      name: 'ailin_dev_models_per_request',
      help: 'Number of models used per request',
      buckets: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    })
);

/**
 * Cache Metrics
 */
export const cacheHits = getOrCreateMetric(
  'ailin_dev_cache_hits_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_cache_hits_total',
      help: 'Total cache hits',
      labelNames: ['cache_type', 'key_prefix'],
    })
);

export const cacheMisses = getOrCreateMetric(
  'ailin_dev_cache_misses_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_cache_misses_total',
      help: 'Total cache misses',
      labelNames: ['cache_type', 'key_prefix'],
    })
);

export const cacheLatency = getOrCreateMetric(
  'ailin_dev_cache_latency_seconds',
  () =>
    new promClient.Histogram({
      name: 'ailin_dev_cache_latency_seconds',
      help: 'Cache operation latency in seconds',
      labelNames: ['cache_type', 'operation'],
      buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1],
    })
);

/**
 * Context Caching Metrics (Prompt/Context Cache for LLM)
 */
export const contextCacheHits = getOrCreateMetric(
  'ailin_dev_context_cache_hits_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_context_cache_hits_total',
      help: 'Total context cache hits (Redis or PostgreSQL)',
      labelNames: ['cache_layer', 'ttl'],
    })
);

export const contextCacheMisses = getOrCreateMetric(
  'ailin_dev_context_cache_misses_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_context_cache_misses_total',
      help: 'Total context cache misses (context not found or expired)',
    })
);

export const contextCacheCreated = getOrCreateMetric(
  'ailin_dev_context_cache_created_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_context_cache_created_total',
      help: 'Total cached contexts created',
      labelNames: ['ttl'],
    })
);

export const contextCacheTokens = getOrCreateMetric(
  'ailin_dev_context_cache_tokens_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_context_cache_tokens_total',
      help: 'Total tokens saved in context cache',
      labelNames: ['operation'],
    })
);

export const contextCacheOperationDuration = getOrCreateMetric(
  'ailin_dev_context_cache_operation_duration_seconds',
  () =>
    new promClient.Histogram({
      name: 'ailin_dev_context_cache_operation_duration_seconds',
      help: 'Context cache operation duration in seconds',
      labelNames: ['operation'],
      buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1],
    })
);

export const contextCacheSize = getOrCreateMetric(
  'ailin_dev_context_cache_size_tokens',
  () =>
    new promClient.Gauge({
      name: 'ailin_dev_context_cache_size_tokens',
      help: 'Current total tokens in context cache (approximate)',
      labelNames: ['organization_id'],
    })
);

/**
 * Database Metrics
 */
export const dbQueryDuration = getOrCreateMetric(
  'ailin_dev_db_query_duration_seconds',
  () =>
    new promClient.Histogram({
      name: 'ailin_dev_db_query_duration_seconds',
      help: 'Database query duration in seconds',
      labelNames: ['operation', 'table'],
      buckets: [0.001, 0.01, 0.05, 0.1, 0.5, 1, 5],
    })
);

export const dbConnectionPoolSize = getOrCreateMetric(
  'ailin_dev_db_connection_pool_size',
  () =>
    new promClient.Gauge({
      name: 'ailin_dev_db_connection_pool_size',
      help: 'Current database connection pool size',
      labelNames: ['pool', 'state'], // pool: prisma|capability; state: total|idle|waiting
    })
);

export const dbErrors = getOrCreateMetric(
  'ailin_dev_db_errors_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_db_errors_total',
      help: 'Total database errors',
      labelNames: ['error_type'],
    })
);

export const dbSlowQueries = getOrCreateMetric(
  'ailin_dev_db_slow_queries_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_db_slow_queries_total',
      help: 'Total slow database queries (>500ms)',
      labelNames: ['operation', 'table'],
    })
);

/**
 * Circuit Breaker Metrics
 */
export const circuitBreakerState = getOrCreateMetric(
  'ailin_dev_circuit_breaker_state',
  () =>
    new promClient.Gauge({
      name: 'ailin_dev_circuit_breaker_state',
      help: 'Circuit breaker state (0=closed, 1=half-open, 2=open)',
      labelNames: ['name'],
    })
);

export const circuitBreakerFailures = getOrCreateMetric(
  'ailin_dev_circuit_breaker_failures_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_circuit_breaker_failures_total',
      help: 'Total circuit breaker failures',
      labelNames: ['name'],
    })
);

export const circuitBreakerStateChanges = getOrCreateMetric(
  'ailin_dev_circuit_breaker_state_changes_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_circuit_breaker_state_changes_total',
      help: 'Total circuit breaker state changes',
      labelNames: ['name', 'from_state', 'to_state'],
    })
);

/**
 * Queue Metrics
 */
export const queueSize = getOrCreateMetric(
  'ailin_dev_queue_size',
  () =>
    new promClient.Gauge({
      name: 'ailin_dev_queue_size',
      help: 'Current queue size',
      labelNames: ['queue_name'],
    })
);

export const queueProcessed = getOrCreateMetric(
  'ailin_dev_queue_processed_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_queue_processed_total',
      help: 'Total jobs processed from queue',
      labelNames: ['queue_name', 'status'],
    })
);

export const queueWaitTime = getOrCreateMetric(
  'ailin_dev_queue_wait_time_seconds',
  () =>
    new promClient.Histogram({
      name: 'ailin_dev_queue_wait_time_seconds',
      help: 'Time jobs spent waiting in queue',
      labelNames: ['queue_name'],
      buckets: [0.1, 0.5, 1, 5, 10, 30, 60],
    })
);

/**
 * Cost Optimization Metrics
 */
export const costSavings = getOrCreateMetric(
  'ailin_dev_cost_savings_usd_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_cost_savings_usd_total',
      help: 'Total cost savings in USD through optimization',
      labelNames: ['optimization_type'],
    })
);

export const costPerRequest = getOrCreateMetric(
  'ailin_dev_cost_per_request_usd',
  () =>
    new promClient.Histogram({
      name: 'ailin_dev_cost_per_request_usd',
      help: 'Distribution of cost per request in USD',
      labelNames: ['strategy'],
      buckets: [0.0001, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5],
    })
);

/**
 * Security Metrics
 */
export const securityEventsTotal = getOrCreateMetric(
  'ailin_dev_security_events_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_security_events_total',
      help: 'Total security audit events recorded',
      labelNames: ['event_type', 'severity', 'has_organization'],
    })
);

/**
 * Billing Metrics
 */
export const billingInvoicesTotal = getOrCreateMetric(
  'ailin_dev_billing_invoices_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_billing_invoices_total',
      help: 'Total invoices processed by the billing service',
      labelNames: ['source', 'status'],
    })
);

export const billingRevenueUsd = getOrCreateMetric(
  'ailin_dev_billing_revenue_usd_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_billing_revenue_usd_total',
      help: 'Total invoiced revenue in USD',
    })
);

export const billingSubscriptionEvents = getOrCreateMetric(
  'ailin_dev_billing_subscription_events_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_billing_subscription_events_total',
      help: 'Billing subscription lifecycle events',
      labelNames: ['event'],
    })
);

/**
 * API Key Job Metrics (v5.0)
 */
export const apiKeyJobDuration = getOrCreateMetric(
  'ailin_dev_api_key_job_duration_seconds',
  () =>
    new promClient.Histogram({
      name: 'ailin_dev_api_key_job_duration_seconds',
      help: 'API key maintenance job duration in seconds',
      labelNames: ['job'],
      buckets: [0.1, 0.5, 1, 2, 5, 10, 30],
    })
);

export const apiKeyRevokedTotal = getOrCreateMetric(
  'ailin_dev_api_key_revoked_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_api_key_revoked_total',
      help: 'Total API keys revoked',
      labelNames: ['reason'],
    })
);

export const apiKeyRotatedTotal = getOrCreateMetric(
  'ailin_dev_api_key_rotated_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_api_key_rotated_total',
      help: 'Total API keys rotated',
      labelNames: ['reason'],
    })
);

export const apiKeyJobErrors = getOrCreateMetric(
  'ailin_dev_api_key_job_errors_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_api_key_job_errors_total',
      help: 'Total API key job errors',
      labelNames: ['job', 'error_type'],
    })
);

/**
 * Training Data Export Job Metrics (F3.3)
 *
 * Tracks the volume + health of the daily JSONL export that feeds
 * downstream model training (outcomes, shadow evaluations, and the
 * Ailin¹ Collective Coordination Layer signals).
 */
export const trainingDataExportDuration = getOrCreateMetric(
  'ailin_dev_training_data_export_duration_seconds',
  () =>
    new promClient.Histogram({
      name: 'ailin_dev_training_data_export_duration_seconds',
      help: 'Training data export job duration in seconds',
      labelNames: ['stream'],
      buckets: [0.1, 0.5, 1, 5, 10, 30, 60, 300],
    })
);

export const trainingDataExportRowsTotal = getOrCreateMetric(
  'ailin_dev_training_data_export_rows_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_training_data_export_rows_total',
      help: 'Total rows exported from each training-data stream',
      labelNames: ['stream'], // 'outcomes' | 'shadow' | 'collective_runs' | 'collective_signals'
    })
);

export const trainingDataExportErrors = getOrCreateMetric(
  'ailin_dev_training_data_export_errors_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_training_data_export_errors_total',
      help: 'Total errors during training-data export by stream and stage',
      labelNames: ['stream', 'stage'], // stage: 'fetch' | 'write' | 'watermark' | 'pii_residual' | 'erasure_sweep'
    })
);

/** 1 while the last export run of a stream stopped at its page limit with rows still waiting. */
export const trainingDataExportBacklog = getOrCreateMetric(
  'ailin_dev_training_data_export_backlog',
  () =>
    new promClient.Gauge({
      name: 'ailin_dev_training_data_export_backlog',
      help: 'Whether the last training-data export run of a stream left rows unread (1) or drained it (0)',
      labelNames: ['stream'],
    })
);

/**
 * Unix time of the OLDEST stream state update of the training export, read from the database at
 * each scrape (so it survives restarts and is the same on every replica). Each successful run moves
 * every stream's state forward, so this is the last time the whole export advanced; the alert
 * fires when it is more than a day and two hours old (R1-44).
 */
export const trainingDataExportLastSuccess = getOrCreateMetric(
  'ailin_dev_training_data_export_last_success_timestamp_seconds',
  () =>
    new promClient.Gauge({
      name: 'ailin_dev_training_data_export_last_success_timestamp_seconds',
      help: 'Unix time at which the training-data export last advanced every stream',
      async collect() {
        try {
          const { prisma } = await import('@/database/client');
          const rows = await prisma.$queryRaw<Array<{ ts: number | null }>>`
            SELECT EXTRACT(EPOCH FROM MIN(updated_at))::float8 AS ts FROM feedback_extraction_state
          `;
          const ts = rows[0]?.ts;
          if (typeof ts === 'number' && Number.isFinite(ts)) this.set(ts);
        } catch {
          // keep the previous value: a database blip must not read as a stale export
        }
      },
    })
);

/** What the engine's trace capture did for each finished request (R1-44). */
export const trainingTraceCaptureTotal = getOrCreateMetric(
  'ailin_dev_training_trace_capture_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_training_trace_capture_total',
      help: 'Training trace v2 capture attempts by result',
      labelNames: ['result'], // captured | skipped_no_consent | skipped_disabled | skipped_no_pepper | error
    })
);

/**
 * Get Prometheus registry for /metrics endpoint
 */
export function getMetricsRegistry(): typeof promClient.register {
  return promClient.register;
}

/**
 * Get all metrics
 */
export function getMetrics(): Promise<string> {
  return promClient.register.metrics();
}

// Note: resetMetrics is defined at the top of this file

const _METRICS_START_KEY = Symbol('metrics_start');

function resolveRoutePath(request: FastifyRequest): string {
  const routerPath = (request as { routerPath?: string }).routerPath;
  const routeOptions = (request as { routeOptions?: { url?: string } }).routeOptions;
  const context = (request as { context?: { config?: { url?: string } } }).context;
  const url = request.url;

  return (
    routerPath ||
    routeOptions?.url ||
    context?.config?.url ||
    (url ? url.split('?')[0] : undefined) ||
    'unknown'
  );
}

export function registerHttpMetrics(server: FastifyInstance): void {
  server.addHook('onRequest', (request, _reply, done) => {
    const extendedRequest = request as ExtendedFastifyRequest;
    extendedRequest.metricsStartTime = process.hrtime.bigint();
    done();
  });

  server.addHook('onResponse', (request, reply, done) => {
    const extendedRequest = request as ExtendedFastifyRequest;
    const start = extendedRequest.metricsStartTime;
    if (typeof start === 'bigint') {
      const end = process.hrtime.bigint();
      const durationSeconds = Number(end - start) / 1_000_000_000;
      const route = resolveRoutePath(request);
      const method = request.method || 'UNKNOWN';
      const statusCode = reply.statusCode ?? 0;

      httpRequestDuration.observe({ method, route, status_code: statusCode }, durationSeconds);
      httpRequestTotal.inc({ method, route, status_code: statusCode });

      if (statusCode >= 400) {
        httpRequestErrors.inc({
          method,
          route,
          error_type: statusCode >= 500 ? 'server_error' : 'client_error',
        });
      }
    }

    done();
  });
}

/**
 * Performance Profiler - Enterprise-grade performance tracking
 * Provides real performance profiling with metrics integration
 */
export interface PerformanceProfiler {
  profile<T>(name: string, fn: () => Promise<T>): Promise<T>;
  profileSync<T>(name: string, fn: () => T): T;
}

class PerformanceProfilerImpl implements PerformanceProfiler {
  private readonly log = logger.child({ component: 'performance-profiler' });

  async profile<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const startTime = process.hrtime.bigint();
    try {
      const result = await fn();
      const endTime = process.hrtime.bigint();
      const durationMs = Number(endTime - startTime) / 1_000_000;
      const durationSeconds = durationMs / 1000;

      // Record to Prometheus metrics
      llmRequestDuration.observe(
        { provider: 'internal', model: name, status: 'success' },
        durationSeconds
      );

      // Log slow operations (>1s)
      if (durationMs > 1000) {
        this.log.warn(
          { operation: name, durationMs: durationMs.toFixed(2) },
          `⚠️  Slow operation detected: ${name} took ${durationMs.toFixed(2)}ms (threshold: 1000ms)`
        );
      }

      return result;
    } catch (error) {
      const endTime = process.hrtime.bigint();
      const durationSeconds = Number(endTime - startTime) / 1_000_000_000;
      llmRequestDuration.observe(
        { provider: 'internal', model: name, status: 'error' },
        durationSeconds
      );
      llmRequestErrors.inc({ provider: 'internal', model: name, error_type: 'execution_error' });
      throw error;
    }
  }

  profileSync<T>(name: string, fn: () => T): T {
    const startTime = process.hrtime.bigint();
    try {
      const result = fn();
      const endTime = process.hrtime.bigint();
      const durationMs = Number(endTime - startTime) / 1_000_000;
      const durationSeconds = durationMs / 1000;

      llmRequestDuration.observe(
        { provider: 'internal', model: name, status: 'success' },
        durationSeconds
      );

      if (durationMs > 1000) {
        this.log.warn(
          { operation: name, durationMs: durationMs.toFixed(2) },
          `⚠️  Slow operation detected: ${name} took ${durationMs.toFixed(2)}ms`
        );
      }

      return result;
    } catch (error) {
      const endTime = process.hrtime.bigint();
      const durationSeconds = Number(endTime - startTime) / 1_000_000_000;
      llmRequestDuration.observe(
        { provider: 'internal', model: name, status: 'error' },
        durationSeconds
      );
      llmRequestErrors.inc({ provider: 'internal', model: name, error_type: 'execution_error' });
      throw error;
    }
  }
}

let profilerInstance: PerformanceProfiler | null = null;

/**
 * Get singleton instance of PerformanceProfiler
 * Enterprise pattern: Singleton for shared services
 */
export function getPerformanceProfiler(): PerformanceProfiler {
  if (!profilerInstance) {
    profilerInstance = new PerformanceProfilerImpl();
  }
  return profilerInstance;
}

/**
 * Strategy target-policy decision telemetry (OPS-001a) — the A3 gate
 * (strategy-target-policy.ts) turns every `(org, family)` decision into a
 * scraped Prometheus series, not just a log line, so the shadow→enforce flip
 * (ENT-001 Phase 1) has an alertable signal: specifically
 * `ailin_dev_target_policy_shadow_would_deny_total`, the rate at which shadow
 * mode is absorbing would-be denials.
 */
export const targetPolicyDecisions = getOrCreateMetric(
  'ailin_dev_target_policy_decisions_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_target_policy_decisions_total',
      help: 'Strategy target-policy (A3 gate) decisions by outcome, mode, entitlement basis and family risk class',
      labelNames: ['decision', 'mode', 'basis', 'family_risk'],
    })
);

export const targetPolicyShadowWouldDeny = getOrCreateMetric(
  'ailin_dev_target_policy_shadow_would_deny_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_target_policy_shadow_would_deny_total',
      help: 'A3 gate decisions that would deny in enforce mode but were allowed in shadow (OPS-001 alert series)',
    })
);

/** The `decision` label vocabulary of `ailin_dev_target_policy_decisions_total`
 * — mirrors the structured log line's semantics: a shadow-mode would-be deny is
 * recorded as `shadow_would_deny` (the request was allowed), never as `deny`. */
export type TargetPolicyDecisionLabel = 'allow' | 'deny' | 'shadow_would_deny';

/** Record one A3 gate decision (never throws — telemetry must not, same
 * contract as noteFailOpen). Mode `off` never reaches here: the gate is
 * compute-free by design and must stay silent on the wire. */
export function recordTargetPolicyDecision(telemetry: {
  decision: TargetPolicyDecisionLabel;
  mode: 'off' | 'shadow' | 'enforce';
  basis: 'fresh' | 'stale' | 'unavailable';
  familyRisk: 'low' | 'high';
}): void {
  try {
    targetPolicyDecisions.inc({
      decision: telemetry.decision,
      mode: telemetry.mode,
      basis: telemetry.basis,
      family_risk: telemetry.familyRisk,
    });
    if (telemetry.decision === 'shadow_would_deny') {
      targetPolicyShadowWouldDeny.inc();
    }
  } catch {
    // Metrics registry unavailable (not initialized / cleared mid-flight):
    // the caller already logged the decision; nothing else to do.
  }
}

/**
 * Fail-open degradation events (audit 2026-09-29 item 11: "fail-open as a
 * posture" — entitlements, usage-report, wallet and quota gates all degrade
 * SILENTLY, so a billing outage is invisible until someone reads warn logs).
 *
 * One counter, one label: which gate degraded. Alert on
 *   increase(rate(...[5m]) > 0)
 * per gate; the label values are a CLOSED set kept in sync with the call
 * sites below (grep noteFailOpen). Not instrumented: "flag off" and
 * "not configured" states — those are design, not degradation.
 */
export const failOpenEvents = getOrCreateMetric(
  'ailin_dev_fail_open_events_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_fail_open_events_total',
      help: 'Degradation events where a billing/quota integration failed open (allowed) instead of erroring',
      labelNames: ['gate'],
    })
);

/** Record one fail-open degradation (never throws — telemetry must not). */
export function noteFailOpen(gate: string, context?: Record<string, unknown>): void {
  try {
    failOpenEvents.inc({ gate });
  } catch {
    // Metrics registry unavailable (not initialized / cleared mid-flight):
    // the caller already logged its own warn; nothing else to do.
  }
  if (context) {
    log.debug({ gate, ...context }, 'fail-open degradation recorded');
  }
}

/**
 * Usage-invoicing runs REFUSED by a safety interlock (audit 2026-11-27). Today's
 * only reason is `prepaid_wallet_gate_enabled`: the daily Stripe usage-invoice
 * job would re-bill usage the prepaid wallet already debited. ANY increment is
 * an operator-facing event (a config that would double-bill reached the job) —
 * alert on `increase(...[1d]) > 0`.
 */
export const usageInvoicingSkipped = getOrCreateMetric(
  'ailin_dev_usage_invoicing_skipped_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_usage_invoicing_skipped_total',
      help: 'Daily usage-invoicing runs refused by a safety interlock instead of risking a double bill',
      labelNames: ['reason'],
    })
);

/** Record one refused usage-invoicing run (never throws — telemetry must not). */
export function recordUsageInvoicingSkipped(reason: string): void {
  try {
    usageInvoicingSkipped.inc({ reason });
  } catch {
    // Metrics registry unavailable: the caller already logged at error level.
  }
}

/**
 * Origin-side catalog dedup (ci#735): duplicate logical-model rows collapsed
 * per GET /v1[,/list] request while MODELS_CATALOG_DEDUP is on. The rate is
 * the user-visible duplication the catalog aggregation used to ship — near
 * zero on a healthy discovery pass, spiky when a provider mass-relists the
 * same ids. The counter only exports after the first increment (prom-client
 * semantics), which is expected while the flag is off.
 */
export const catalogDedupCollapsed = getOrCreateMetric(
  'ailin_dev_catalog_dedup_collapsed_total',
  () =>
    new promClient.Counter({
      name: 'ailin_dev_catalog_dedup_collapsed_total',
      help: 'Duplicate catalog rows collapsed by the origin-side dedup pass on GET /v1/models (ci#735)',
      labelNames: ['path'],
    })
);

/** Record collapsed rows for one request (never throws — telemetry must not). */
export function recordCatalogDedupCollapsed(collapsedRows: number, path: 'page' | 'stream'): void {
  try {
    catalogDedupCollapsed.inc({ path }, collapsedRows);
  } catch {
    // Registry unavailable — the request log line already carries the count.
  }
}
