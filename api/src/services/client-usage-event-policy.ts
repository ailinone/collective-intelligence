// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * client-usage-event-policy.ts — what a tenant may write through
 * POST /v1/enterprise/usage/events.
 *
 * Client analytics events used to land in the same table, with the same free
 * `eventType`, cost metadata and timestamp as the server's billing events
 * (`chat.completion`, written by billing-usage-tracker), and the invoice
 * aggregation summed them. A member could lower (negative cost) or inflate an
 * invoice, back-date series, or attribute spend to other users.
 *
 * Client events are now a separate class: billing event types and reserved
 * namespaces are refused, cost fields must be non-negative finite numbers,
 * the batch and the time window are bounded, and every accepted event is
 * stamped `metadata.source = 'client'`, which billing aggregation skips.
 *
 * Event types are an ALLOWLIST: a client event must live in one of the client
 * analytics namespaces (`app.`, `client.`, `custom.`, `ui.`) or be named in
 * CLIENT_USAGE_EVENT_TYPES_ALLOWED (comma list; `name` for one type, `prefix.*`
 * for a namespace). Anything else is refused with 400, so a new server-side
 * event type can never be written by a tenant before someone remembers to
 * reserve it. CLIENT_USAGE_EVENT_TYPE_POLICY=denylist restores the previous
 * check (any well-formed type outside the reserved namespaces).
 */

import type { UsageEvent } from '@/types';

export const CLIENT_EVENT_SOURCE = 'client';
export const MAX_CLIENT_USAGE_EVENTS = 100;
export const CLIENT_EVENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const CLIENT_EVENT_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

/** Event types written by the server for billing and metering. */
const BILLING_EVENT_TYPES: ReadonlySet<string> = new Set(['chat.completion']);
const RESERVED_EVENT_TYPE_PREFIXES = ['billing.', 'wallet.', 'quota.', 'chat.'];
const EVENT_TYPE_PATTERN = /^[a-z][a-z0-9_.:-]{0,63}$/;
/** Namespaces a tenant may write analytics events into. */
export const CLIENT_EVENT_TYPE_NAMESPACES: readonly string[] = ['app.', 'client.', 'custom.', 'ui.'];

function allowlistEnforced(): boolean {
  return process.env.CLIENT_USAGE_EVENT_TYPE_POLICY?.trim().toLowerCase() !== 'denylist';
}

/** The operator's additions to the allowlist: exact types and `prefix.*` namespaces. */
function operatorAllowlist(): { exact: Set<string>; prefixes: string[] } {
  const exact = new Set<string>();
  const prefixes: string[] = [];
  for (const raw of (process.env.CLIENT_USAGE_EVENT_TYPES_ALLOWED ?? '').split(',')) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry.endsWith('.*')) prefixes.push(entry.slice(0, -1));
    else exact.add(entry);
  }
  return { exact, prefixes };
}

/** Whether a well-formed, non-reserved `eventType` is one a tenant may write. */
export function isAllowedClientEventType(eventType: string): boolean {
  if (!allowlistEnforced()) return true;
  if (CLIENT_EVENT_TYPE_NAMESPACES.some((prefix) => eventType.startsWith(prefix))) return true;
  const { exact, prefixes } = operatorAllowlist();
  return exact.has(eventType) || prefixes.some((prefix) => eventType.startsWith(prefix));
}
const COST_METADATA_KEYS = [
  'total_cost_usd',
  'provider_cost_usd',
  'billed_cost_usd',
  'cost_usd',
  'cost',
] as const;

export type ClientUsageEventsDecision =
  | { ok: true; events: UsageEvent[] }
  | { ok: false; status: 400; code: string; message: string; index?: number };

function refuse(code: string, message: string, index?: number): ClientUsageEventsDecision {
  return { ok: false, status: 400, code, message, index };
}

export function validateClientUsageEvents(
  events: UsageEvent[],
  organizationId: string,
  now: number = Date.now()
): ClientUsageEventsDecision {
  if (!Array.isArray(events) || events.length === 0) {
    return refuse('usage_events_empty', 'At least one event is required');
  }
  if (events.length > MAX_CLIENT_USAGE_EVENTS) {
    return refuse(
      'usage_events_too_many',
      `At most ${MAX_CLIENT_USAGE_EVENTS} events per request`
    );
  }

  const accepted: UsageEvent[] = [];
  for (const [index, event] of events.entries()) {
    const eventType = typeof event.eventType === 'string' ? event.eventType.trim() : '';
    if (!EVENT_TYPE_PATTERN.test(eventType)) {
      return refuse('usage_event_type_invalid', 'Invalid eventType', index);
    }
    if (
      BILLING_EVENT_TYPES.has(eventType) ||
      RESERVED_EVENT_TYPE_PREFIXES.some((prefix) => eventType.startsWith(prefix))
    ) {
      return refuse(
        'usage_event_type_reserved',
        `eventType "${eventType}" is reserved for server-side metering`,
        index
      );
    }
    if (!isAllowedClientEventType(eventType)) {
      return refuse(
        'usage_event_type_not_allowed',
        `eventType "${eventType}" is not an allowed client analytics type; use the ${CLIENT_EVENT_TYPE_NAMESPACES.join(', ')} namespaces`,
        index
      );
    }

    const metadata: Record<string, unknown> =
      event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)
        ? { ...(event.metadata as Record<string, unknown>) }
        : {};
    for (const key of COST_METADATA_KEYS) {
      if (!(key in metadata)) continue;
      const value = metadata[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        return refuse(
          'usage_event_cost_invalid',
          `metadata.${key} must be a non-negative number`,
          index
        );
      }
    }

    let timestamp = now;
    if (event.timestamp !== undefined) {
      if (
        typeof event.timestamp !== 'number' ||
        !Number.isFinite(event.timestamp) ||
        event.timestamp < now - CLIENT_EVENT_MAX_AGE_MS ||
        event.timestamp > now + CLIENT_EVENT_MAX_FUTURE_SKEW_MS
      ) {
        return refuse(
          'usage_event_timestamp_out_of_window',
          'timestamp must be within the last 7 days',
          index
        );
      }
      timestamp = event.timestamp;
    }

    accepted.push({
      ...event,
      organizationId,
      eventType,
      timestamp,
      metadata: { ...metadata, source: CLIENT_EVENT_SOURCE },
    });
  }
  return { ok: true, events: accepted };
}
