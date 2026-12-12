// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * One record per paid provider call (R1-06, R4-05): tokens by class and the computed cost, as
 * metrics, as GenAI span attributes, and (opt-in) as a structured log line that the invoice
 * reconciliation reads (scripts/billing/reconcile-provider-invoice.ts).
 *
 * Span attributes follow the OpenTelemetry GenAI semantic conventions where a name exists
 * (`gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.operation.name`,
 * `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cache_read.input_tokens`,
 * `gen_ai.usage.cache_creation.input_tokens`). Cost and reasoning tokens have no name in the
 * conventions; they use `gen_ai.usage.cost_usd` (the name the broadcast OTLP export already uses)
 * and `gen_ai.usage.reasoning.output_tokens`.
 *
 * `PROVIDER_CALL_COST_LOG=on` writes the log line (off by default: one line per provider call).
 */

import { trace, type Span } from '@opentelemetry/api';
import { Counter, register } from 'prom-client';
import { tokenClassesOf, type TokenClasses } from '@/providers/base/token-class-cost';
import type { Usage } from '@/types';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'provider-call-ledger' });

function counter(name: string, help: string, labelNames: string[]): Counter<string> {
  const existing = register.getSingleMetric(name);
  return (existing as Counter<string> | undefined) ?? new Counter({ name, help, labelNames, registers: [register] });
}

const tokensTotal = counter(
  'ci_provider_tokens_total',
  'Tokens consumed by provider calls, by billing class (uncached_input, cache_read, cache_write_5m, cache_write_1h, output, reasoning; reasoning is a subset of output)',
  ['provider', 'token_class']
);
const costTotal = counter('ci_provider_cost_usd_total', 'Computed cost in USD of provider calls', ['provider']);

interface ProviderCallRecord {
  readonly provider: string;
  readonly requestedModel: string;
  /** The model the provider says answered, when it said. */
  readonly responseModel?: string;
  readonly role?: string;
  readonly requestId?: string;
  readonly usage: Partial<Usage> | undefined | null;
  readonly costUsd: number;
  readonly operation?: 'chat' | 'judge';
}

function isProviderCallCostLogEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return (env.PROVIDER_CALL_COST_LOG ?? 'off').trim().toLowerCase() === 'on';
}

/** The GenAI span attributes of one call (exported for the tests and for other span sites). */
export function genAiAttributes(record: ProviderCallRecord, classes: TokenClasses = tokenClassesOf(record.usage)): Record<string, string | number> {
  const cost = Number.isFinite(record.costUsd) && record.costUsd > 0 ? record.costUsd : 0;
  return {
    'gen_ai.provider.name': record.provider,
    'gen_ai.operation.name': record.operation ?? 'chat',
    'gen_ai.request.model': record.requestedModel,
    ...(record.responseModel ? { 'gen_ai.response.model': record.responseModel } : {}),
    'gen_ai.usage.input_tokens': classes.uncachedInput + classes.cacheRead + classes.cacheWrite5m + classes.cacheWrite1h,
    'gen_ai.usage.output_tokens': classes.output,
    'gen_ai.usage.cache_read.input_tokens': classes.cacheRead,
    'gen_ai.usage.cache_creation.input_tokens': classes.cacheWrite5m + classes.cacheWrite1h,
    'gen_ai.usage.reasoning.output_tokens': classes.reasoning,
    'gen_ai.usage.cost_usd': cost,
  };
}

/** Records one provider call. Never throws. */
export function recordProviderCall(record: ProviderCallRecord, span?: Span): void {
  try {
    const classes = tokenClassesOf(record.usage);
    const provider = record.provider || 'unknown';
    const byClass: Array<[string, number]> = [
      ['uncached_input', classes.uncachedInput],
      ['cache_read', classes.cacheRead],
      ['cache_write_5m', classes.cacheWrite5m],
      ['cache_write_1h', classes.cacheWrite1h],
      ['output', classes.output],
      ['reasoning', classes.reasoning],
    ];
    for (const [tokenClass, value] of byClass) {
      if (value > 0) tokensTotal.inc({ provider, token_class: tokenClass }, value);
    }
    const cost = Number.isFinite(record.costUsd) && record.costUsd > 0 ? record.costUsd : 0;
    if (cost > 0) costTotal.inc({ provider }, cost);

    if (span) {
      span.setAttributes(genAiAttributes(record, classes));
    } else {
      // A call made outside the strategy funnel (the judges) gets a span of its own, so the
      // spans of a request add up to its cost.
      const own = trace
        .getTracer('ci-orchestration')
        .startSpan(`${record.operation ?? 'chat'} ${record.requestedModel}`, { attributes: genAiAttributes(record, classes) });
      own.end();
    }

    if (isProviderCallCostLogEnabled()) {
      log.info(
        {
          event: 'provider_call_cost',
          provider,
          model: record.requestedModel,
          responseModel: record.responseModel,
          role: record.role,
          requestId: record.requestId,
          tokens: {
            uncached_input: classes.uncachedInput,
            cache_read: classes.cacheRead,
            cache_write_5m: classes.cacheWrite5m,
            cache_write_1h: classes.cacheWrite1h,
            output: classes.output,
            reasoning: classes.reasoning,
          },
          costUsd: cost,
        },
        'provider_call_cost'
      );
    }
  } catch {
    /* accounting telemetry never breaks a request */
  }
}
