// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { bool, mode, num, text } from './define';

/** Wallet, paid-route admission and the billing of `auto` and collective requests. */
export const BILLING_SPECS = [
  bool('PREPAID_WALLET_GATE_ENABLED', 'false', {
    owner: 'billing',
    description:
      'Prepaid wallet gate: a paid request first holds an amount on the organization wallet and is debited when it completes. Read once, at module load.',
    rollback: 'Unset or false: requests are no longer held or debited (an incident measure only).',
    production: { required: true, expect: 'true' },
  }),
  bool('BILLING_WALLET_TOTAL_ONLY_DEBIT', 'false', {
    owner: 'billing',
    description:
      'Charges the wallet, at provider cost, for surfaces that were free before (total-only debit). Turning it on starts charging; it is an owner decision.',
    rollback: 'Unset or false stops charging those surfaces.',
    production: { required: true, expect: 'true' },
  }),
  mode('PREPAID_WALLET_GATE_RESERVE_FAIL_MODE', ['open', 'bounded', 'closed'], 'bounded', {
    owner: 'billing',
    description:
      'What the wallet gate does when the hold cannot be reserved because the wallet store is unavailable: open admits, bounded admits within a time window and a USD cap, closed denies. Unknown values mean bounded.',
    rollback: 'open restores availability over revenue protection (the choice is the owner\'s).',
  }),
  mode('PAID_ROUTE_ADMISSION_MODE', ['enforce', 'off'], 'enforce', {
    owner: 'billing',
    description:
      'Admission of the paid routes (image, video, audio, realtime, translation, fine-tuning ...): 402 without balance, hold limited by the balance, `max_cost` contract. Anything but off is enforce.',
    rollback: 'off disables the admission and returns those routes to per-request counting on the daily plan quota.',
  }),
  mode('PAID_ROUTE_RESERVE_FAIL_MODE', ['open', 'bounded', 'closed'], 'closed', {
    owner: 'billing',
    description: 'Like PREPAID_WALLET_GATE_RESERVE_FAIL_MODE, for the paid routes. Unknown values mean closed.',
    rollback: 'open admits paid routes while the wallet store is down.',
  }),
  num('PAID_ROUTE_DEFAULT_MAX_COST_USD', null, { positive: true }, {
    owner: 'billing',
    description:
      'The operator\'s ceiling, in USD, for unpriced work whose client sent no `max_cost`. Unset: no operator default (the client must send `max_cost`).',
    rollback: 'Unset to remove the operator default.',
  }),
  mode('PAID_ROUTE_UNKNOWN_COST_BILLING', ['bill', 'none'], 'bill', {
    owner: 'billing',
    description: 'Whether a paid route whose provider returns no cost is billed up to the declared ceiling. Anything but none bills.',
    rollback: 'none stops billing work whose cost is unknown.',
  }),
  mode('MEDIA_N_CAP_GUARD_MODE', ['enforce', 'shadow', 'off'], 'enforce', {
    owner: 'billing',
    description: 'Cap on the `n` of image and media requests (400 above the cap). Anything but shadow or off is enforce.',
    rollback: 'shadow counts without denying; off disables the cap.',
  }),
  num('FINE_TUNING_JOB_FLAT_CHARGE_USD', null, { min: 0 }, {
    owner: 'billing',
    description:
      'Flat USD charge per fine-tuning job created. Unset, 0 or invalid keeps job creation disabled (it fails closed with 403).',
    rollback: 'A positive value opens fine-tuning job creation; unset closes it again.',
  }),
  bool('CHAT_COLLECTIVE_BILLING_CELL_ENFORCED', 'true', {
    owner: 'billing',
    description: 'Collective requests sent with a direct API key are billed by the server-side pricing cell and count on the quota.',
    rollback: 'false stops enforcing the cell.',
  }),
  bool('CHAT_STREAM_ABORT_PARTIAL_DEBIT', 'true', {
    owner: 'billing',
    description: 'An aborted stream is debited for the prompt plus what was already transmitted.',
    rollback: 'false stops debiting aborted streams.',
  }),
  bool('CHAT_AUTO_BILLING_ENFORCED', 'true', {
    owner: 'billing',
    description: '`model: auto` is a billed decision: it consumes credits and quota.',
    rollback: 'false makes `model: auto` free again.',
  }),
  bool('COLLECTIVE_STRATEGY_BILLING_ENABLED', 'true', {
    owner: 'billing',
    description: 'Collective strategies requested through `strategy` are billed.',
    rollback: 'false stops billing them.',
  }),
  bool('CHAT_AUTO_IMPLICIT_CEILING_ENABLED', 'true', {
    owner: 'billing',
    description: '`model: auto` without `max_cost` is limited by the available balance, up to CHAT_AUTO_IMPLICIT_CEILING_MAX_USD.',
    rollback: 'false removes the implicit ceiling (the request then needs `max_cost`).',
  }),
  num('CHAT_AUTO_IMPLICIT_CEILING_MAX_USD', 2, { positive: true }, {
    owner: 'billing',
    description: 'Safety limit, in USD, on an implicit hold. Anything but a positive number is the default.',
    rollback: 'Raise or lower the limit.',
  }),
  bool('RESPONSES_DECISION_BILLING_ENABLED', 'true', {
    owner: 'billing',
    description: '`/v1/responses` bills `auto` and collective decisions like the chat route does.',
    rollback: 'false stops billing them on `/v1/responses`.',
  }),
  bool('COST_ROUTE_PLAN_QUOTA_ENABLED', 'true', {
    owner: 'billing',
    description: 'Daily plan quota by request count for the cost-sensitive routes. A route also admitted by `max_cost` counts once.',
    rollback: 'false removes the per-request daily count.',
  }),
  bool('BILLING_MARGIN_RECONCILIATION_ENABLED', 'false', {
    owner: 'billing',
    description: 'Scheduled job that reconciles the billed amount with the provider cost and records the margin.',
    rollback: 'Unset or false stops the job.',
  }),
  bool('BILLING_CANARY_ENABLED', 'false', {
    owner: 'billing',
    description: 'Scheduled billing canary against BILLING_CANARY_ORGANIZATION_ID. It also needs that organization.',
    rollback: 'Unset or false stops the canary.',
  }),
  text('BILLING_CANARY_ORGANIZATION_ID', null, {
    owner: 'billing',
    description: 'The organization the billing canary runs as.',
    rollback: 'Unset to stop the canary.',
  }),
  bool('CHAT_SINGLE_STREAM_USAGE_ESTIMATE', 'true', {
    owner: 'billing',
    description:
      'A single-model stream whose provider reports no usage is settled on the estimate of what was delivered instead of at $0. Anything but false estimates.',
    rollback: 'false restores the provider-only split: a stream without provider usage is settled at $0.',
  }),
  bool('CHAT_STREAM_BILL_DISCARDED_ATTEMPTS', 'true', {
    owner: 'billing',
    description:
      'A single-model stream bills the candidates it discarded after they had streamed, and releases the hold at once when every candidate fails before delivering anything. Anything but false bills.',
    rollback: 'false stops billing discarded candidates and leaves the hold until its TTL.',
  }),
  mode('PAID_ROUTE_GATE_INVARIANT', ['enforce', 'warn', 'off'], 'enforce', {
    owner: 'billing',
    description:
      'Boot invariant: every route that spends provider money must carry the paid-route guard hooks or declare config.paidGate. enforce makes registering a route without either fail the boot; warn logs and continues; off skips the check. Anything unrecognised is enforce.',
    rollback: 'warn keeps the server starting while a route is being declared; off disables the check.',
    production: { expect: 'enforce' },
  }),
  mode('COST_TOKEN_CLASS_PRICING', ['on', 'off'], 'on', {
    owner: 'billing',
    description:
      'Provider calls are costed by token class: cache reads and cache writes (5-minute and 1-hour) at their own rates, the rest at the input and output rates. Rates come from the catalog, then the first-party rate card, then a default that never prices a class below the input rate. This cost reaches totalCost and what a request is billed when it is billed at real cost. Anything but off is on.',
    rollback: 'off prices every prompt token at the input rate again (cached tokens included).',
  }),
  mode('COST_INTERNAL_CALLS_IN_TOTAL', ['on', 'off'], 'on', {
    owner: 'billing',
    description:
      'The paid calls a strategy makes for itself (self-critique evaluations and repairs, the consensus judge of voters and synthesis, the pairwise comparison) enter totalCost and the usage of the request. Anything but off is on.',
    rollback: 'off counts only the returned answer, as before (those calls are then unbilled).',
  }),
  mode('PROVIDER_CALL_COST_LOG', ['on', 'off'], 'off', {
    owner: 'billing',
    description:
      'Writes one structured log line (`provider_call_cost`) per provider call, with tokens by class and the computed cost: the input of the invoice reconciliation script. Metrics and span attributes are recorded either way.',
    rollback: 'off (default) stops the log lines.',
  }),
  mode('EXPERIMENT_SUBCALL_COST_INTEGRITY', ['enforce', 'off'], 'enforce', {
    owner: 'data',
    description:
      'An experiment row with a successful subcall at $0 (not genuinely free), 0 ms or without tokens is recorded as failureMode cost-unattributed and success=false, so cost and quality aggregates exclude it. Anything but off is enforce.',
    rollback: 'off records the findings in structuredMetadata without gating the row.',
  }),
  text('COMMUNITY_PRICE_INDEX_PIN', null, {
    owner: 'billing',
    description:
      'Pin of the community price table: `<40-hex commit>:<64-hex SHA-256 of model_prices_and_context_window.json at that commit>`. The file is fetched at that commit and rejected when its hash differs.',
    rollback: 'Unset: with the pin enforced the community table is not fetched (discovery keeps the prices it has).',
  }),
  mode('COMMUNITY_PRICE_INDEX_PIN_MODE', ['enforce', 'off'], 'enforce', {
    owner: 'billing',
    description:
      'enforce: the community price table is used only from the pinned commit with a matching hash. off: the unpinned branch is fetched without a hash check (the previous behaviour). Anything but off is enforce.',
    rollback: 'off restores the unpinned fetch.',
  }),
  num('PRICE_CONFIRMATION_MAX_AGE_DAYS', 7, { positive: true }, {
    owner: 'billing',
    description:
      'How long the price job verdict on a route (metadata.priceProvenance) counts as a confirmation. An older verdict makes the route unconfirmed.',
    rollback: 'A larger value keeps confirmations longer when the job cannot run.',
  }),
  mode('PRICE_CONFIRMATION_POLICY', ['penalize', 'off'], 'penalize', {
    owner: 'orchestration',
    description:
      'Selection of routes whose price is not confirmed (estimate, stale, name-only community match): penalize stamps them unconfirmed (their executions carry pricingUncertain) and ranks them after every confirmed route in the pool, without removing them or changing their price. Anything but off is penalize.',
    rollback: 'off restores the previous pool order.',
  }),
  num('PRICE_REFRESH_MAX_CHANGED_FRACTION', 0.2, { positive: true, max: 1 }, {
    owner: 'billing',
    description:
      'Price job tamper guard: a refresh that would change the price of more than this fraction of the priced routes (with at least 20 priced routes) is refused whole.',
    rollback: 'Raise it to let a large legitimate repricing through, once reviewed.',
  }),
  num('PRICE_REFRESH_MAX_PRICE_RATIO', 20, { positive: true }, {
    owner: 'billing',
    description:
      'Price job tamper guard: a refresh that would move any route price by more than this factor, up or down, or remove a price, is refused whole.',
    rollback: 'Raise it to let a reviewed large price move through.',
  }),
  bool('PRICE_REFRESH_JOB_DISABLED', 'false', {
    owner: 'billing',
    description: 'Kill switch of the daily price refresh job (price, source and date per route).',
    rollback: 'true stops the job; confirmations then expire after PRICE_CONFIRMATION_MAX_AGE_DAYS.',
  }),
] as const;
