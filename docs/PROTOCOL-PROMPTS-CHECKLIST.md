<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# Protocol prompts checklist

A protocol prompt is any instruction that gives a model a role inside a collective strategy: judge, critic, reviewer, adjudicator, synthesizer, planner, arbitrator. It must reach the model with `role: 'system'`. Sent as a `role: 'user'` turn, the instructions are read as user input, and a sub-request that has no system message at all never receives the identity policy, the behavioral guardrails or the language directive.

The static test `api/src/core/orchestration/__tests__/protocol-prompts-system-role.test.ts` enforces this on every change. It reads the sources with the TypeScript parser, needs no network and does not look at the clock.

## Adding a strategy or a protocol prompt

1. Put the role text in the catalog (`api/src/core/orchestration/prompts/sota-system-prompts.ts`, exported as `PROMPTS`). Do not write role text inline in the strategy and do not name models in it.
2. Build the sub-request with the role prompt as the leading system message and data only in the user turn:

   ```ts
   const subRequest: ChatRequest = {
     ...request,
     messages: [
       { role: 'system', content: PROMPTS.myRole },
       { role: 'user', content: `ORIGINAL QUESTION:\n${question}\n\nCANDIDATES:\n${candidates}` },
     ],
   };
   ```

3. Wrap other models' output with `wrapUntrustedModelOutput` (or an equivalent delimiter) before it goes into the user turn, and keep user content out of log lines.
4. A refinement or follow-up turn that continues the same conversation spreads it: `[...request.messages, { role: 'assistant', ... }, { role: 'user', ... }]`. The engine's system prompt is already in the conversation.
5. Run non-streamed sub-requests through the strategy base helpers `executeModel` or `executeModelWithRetry`. They call `normalizeSystemMessages`, which merges several system messages into one so every provider adapter reads the same instructions. Streamed synthesis goes through `streamSynthesisWithFallback`.
6. Any code outside a strategy that dispatches to `MediaPlannerStrategy` must call `withExecutionSystemPrompt(request, { ...context, isCollectiveStrategy: true })` first and pass the result to `strategy.execute`. A new file that does this must be added to `MEDIA_PLANNER_DISPATCH_FILES` in the test.

## What the test flags

| Rule | Meaning |
| --- | --- |
| `user-only-protocol-messages` | An array literal with `role: 'user'` entries and no system literal, no spread of an existing conversation and no opaque element. |
| `role-prompt-in-user-turn` | A user message whose content references `PROMPTS`, `PROMPT_VARIANTS` or `buildIndependentRespondentPrompt`, even if a system message is present. |
| `media-planner-dispatch-unprepared` | `execute` or `executeStream` on a MediaPlanner instance with a request that did not come from `withExecutionSystemPrompt`. |

Limits of a static check: content assembled in a variable and passed by name is not inspected, namespace imports of the catalog are not tracked, and an array element that is not an object literal (for example `built.messages[0]`) is trusted. The test is a tripwire for the common shapes, not a proof.

## Asking for an exception

Prefer fixing the site. If a literal cannot be changed in the same PR:

1. Add an entry to `PROTOCOL_PROMPT_ALLOWLIST` in the test with `rule`, `file` (relative to `api/src`), `symbol` (`Class.method` as the test prints it), `count` (exact number of sites in that symbol), `reason` (why the site cannot comply yet, not what the code does) and `since` (ISO date, documentation only).
2. Explain the exception in the PR description and name the follow-up that removes it. Reviewers should push back on entries without one.

The allowlist only shrinks. The test fails when an entry no longer matches (file deleted, symbol renamed, site fixed), so the PR that fixes a site must delete its entry or lower its `count` in the same change. Never raise a `count` and never add an entry to silence a new violation in code you are writing.

To run the test from `api/`:

```
pnpm exec vitest run --config vitest.orchestration.config.ts src/core/orchestration/__tests__/protocol-prompts-system-role.test.ts
```
