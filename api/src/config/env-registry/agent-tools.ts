// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { int, mode, num, secret } from './define';

/**
 * Agent tool calls: the deterministic policy, receipts and control/data separation (R3-10), human
 * approvals and organization MCP servers (R3-09).
 */
export const AGENT_TOOL_SPECS = [
  int('AGENT_TOOL_MAX_CALLS', 64, { min: 0, max: 1_000 }, {
    owner: 'safety',
    description: 'Hard limit of tool calls one agent run may make (bounded agent loop and agentic strategy); a call past it is denied by the policy (rule limit_calls).',
    rollback: 'A larger value (at most 1000).',
  }),
  int('AGENT_TOOL_MAX_NETWORK_CALLS', 32, { min: 0, max: 1_000 }, {
    owner: 'safety',
    description: 'Hard limit of calls with the external_network risk class per agent run (rule limit_external_network).',
    rollback: 'A larger value (at most 1000).',
  }),
  int('AGENT_TOOL_MAX_FILE_WRITES', 16, { min: 0, max: 1_000 }, {
    owner: 'safety',
    description: 'Hard limit of calls with the file_write risk class per agent run (rule limit_file_write).',
    rollback: 'A larger value (at most 1000).',
  }),
  int('AGENT_TOOL_MAX_IRREVERSIBLE_CALLS', 4, { min: 0, max: 100 }, {
    owner: 'safety',
    description: 'Hard limit of irreversible calls per agent run, approved or not (rule limit_irreversible).',
    rollback: 'A larger value (at most 100).',
  }),
  int('AGENT_TOOL_MAX_SPEND_CALLS', 4, { min: 0, max: 100 }, {
    owner: 'billing',
    description: 'Hard limit of calls with the spend risk class (media generation, purchases) per agent run (rule limit_spend).',
    rollback: 'A larger value (at most 100).',
  }),
  num('AGENT_TOOL_MAX_SPEND_USD', 1, { min: 0, max: 1_000 }, {
    owner: 'billing',
    description: 'Hard limit, in USD, of the declared cost of spend-class tool calls per agent run (rule limit_spend). Independent of the max_cost of the model turns.',
    rollback: 'A larger value (at most 1000).',
  }),
  mode('AGENT_TOOL_TAINTED_READS', ['approve', 'allow'], 'approve', {
    owner: 'safety',
    description:
      'Untrusted data (a tool result, an earlier step output) flowing into a call whose only effects are reading (read_only, external_network): approve asks a human (a durable run pauses; an in-request run or the agentic strategy refuses the call); allow lets it run. Any other value is approve.',
    rollback: 'allow: such reads run without a human, accepting that a network read can carry the data out.',
  }),
  mode('AGENT_TOOL_RECEIPTS', ['required', 'off'], 'required', {
    owner: 'safety',
    description:
      'Signed receipts of agent tool calls (agent_tool_receipts, HMAC per organization, hash-chained per run). required: a call runs only after its decision receipt was persisted; with no key or the store down the call is refused. Anything but off is required.',
    rollback: 'off: tool calls run without receipts (no policy record of what ran).',
    production: { expect: 'required', note: 'Needs AGENT_RECEIPT_HMAC_KEY; without it every agent tool call is refused.' },
  }),
  secret('AGENT_RECEIPT_HMAC_KEY', {
    owner: 'safety',
    description:
      'Master key of the tool-call receipts (hex or base64, at least 32 bytes); the key of each organization is derived from it by HKDF-SHA256. Unset: with AGENT_TOOL_RECEIPTS=required no agent tool call runs. Rotating it makes older receipts unverifiable by the receipts route (they stay in the table).',
    production: { required: true },
  }),
  mode('AGENT_CONTROL_DATA_SEPARATION', ['dual', 'off'], 'dual', {
    owner: 'safety',
    description:
      'Dual-model agent loop: the model that decides tool calls never reads tool results; they go to the run vault ($r1, $r2, ...), are read by a quarantined model without tools (read_untrusted, constrained answers only) and are passed to calls by reference, which taints the call for the policy. Anything but off is dual.',
    rollback: 'off: tool results are shown to the deciding model as before (bounded and screened by the injection detector).',
  }),
  mode('AGENT_TOOL_APPROVALS', ['on', 'off'], 'on', {
    owner: 'safety',
    description:
      'Human approval of tool calls the policy will not run alone (irreversible calls, untrusted data flowing into a side effect): a durable run pauses in requires_action and POST /v1/agents/runs/:runId/approvals/:approvalId resumes it. Anything but off is on.',
    rollback: 'off: those calls are denied instead of waiting for a human.',
  }),
  int('AGENT_APPROVAL_TTL_MS', 86_400_000, { min: 60_000, max: 2_592_000_000 }, {
    owner: 'safety',
    description: 'How long a paused tool call waits for a decision; past it the approval expires and the reaper fails the run with approval_expired.',
    rollback: null,
  }),
  mode('MCP_ORGANIZATION_SERVERS', ['on', 'off'], 'on', {
    owner: 'safety',
    description:
      'MCP servers registered by an organization (/v1/mcp/servers, Streamable HTTP through the egress guard, OAuth 2.1 client credentials sealed with the BYOK envelope); approved tools whose description and schema still match the pin are offered to that organization\'s agent runs. Anything but off is on (the routes also need AGENTS_API_ENABLED).',
    rollback: 'off: the routes answer 404 and no organization MCP tool is offered (rows stay).',
  }),
  mode('AGENT_SUBAGENTS', ['off', 'auto'], 'off', {
    owner: 'orchestration',
    description:
      'Subagents of an agent run (spawn_subagent, R3-06): auto offers the tool only to a run whose task the decomposability classifier finds made of independent parts (at least three, no sequence); the parent and its subagents then share one aggregate budget (the run max_cost and a turn cap). Single agent by default; only auto enables it.',
    rollback: 'off: every run is a single agent.',
  }),
  int('AGENT_SUBAGENTS_MAX', 4, { min: 1, max: 8 }, {
    owner: 'orchestration',
    description: 'Subagents one agent run may spawn (each with at most 8 steps); the aggregate turn cap is the durable step ceiling times (1 + this).',
    rollback: null,
  }),
  mode('AGENT_COLLECTIVE_DECISION', ['off', 'on'], 'off', {
    owner: 'orchestration',
    description:
      'Collective verification at agent decision points (R3-07): the agentic strategy samples its planner again and, when the valid plans disagree past the threshold, judges of other families choose the plan by majority. Off by default: judges are not calibrated (R1-18) and no ablation has shown a gain; turn on only after one shows p < 0.05 with at most +30% cost. Only on enables it.',
    rollback: 'off: the first valid plan runs, as before.',
  }),
  num('AGENT_COLLECTIVE_DECISION_THRESHOLD', 0.3, { min: 0, max: 1 }, {
    owner: 'orchestration',
    description: 'Uncertainty (share of candidate plans that differ from the most common one) at which the judges are called.',
    rollback: null,
  }),
  int('AGENT_COLLECTIVE_DECISION_SAMPLES', 2, { min: 1, max: 4 }, {
    owner: 'orchestration',
    description: 'Extra planner samples taken when the collective decision is on (each is a paid planner call).',
    rollback: null,
  }),
] as const;
