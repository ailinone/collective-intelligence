// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import type { PromptSlotValues } from '../prompt-slots';

/**
 * Deterministic argument sets for every parameterized role in the SOTA
 * catalog. Used to pin the flag-off output byte for byte against the baseline
 * captured from the catalog before delimiting existed.
 */
export const SLOTS: PromptSlotValues = {
  domainFraming: 'Token vesting compliance',
  criticalDimensions: ['cliff period', 'lock-up'],
  pitfallHints: ['Rule 144 versus Rule 144A'],
  evidencePriorities: ['cite release numbers'],
  qualityFocus: 'precision',
  outputConstraints: 'markdown table',
};

export interface BaselineCase {
  /** Fixture key. */
  id: string;
  /** Catalog key. */
  role: string;
  args: unknown[];
}

export const BASELINE_CASES: BaselineCase[] = [
  { id: 'debateOpening()', role: 'debateOpening', args: ['Model A'] },
  { id: 'debateOpening(slots)', role: 'debateOpening', args: ['Model A', SLOTS] },
  { id: 'debateRound()', role: 'debateRound', args: ['Model A', 3] },
  { id: 'debateModerator()', role: 'debateModerator', args: ['Moderator M'] },
  { id: 'consensusVoter()', role: 'consensusVoter', args: [] },
  { id: 'consensusVoter(slots)', role: 'consensusVoter', args: [SLOTS] },
  { id: 'blindRespondent()', role: 'blindRespondent', args: [] },
  { id: 'blindRespondent(slots)', role: 'blindRespondent', args: [SLOTS] },
  { id: 'blindAdjudicator()', role: 'blindAdjudicator', args: [4] },
  {
    id: 'expertSpecialist()',
    role: 'expertSpecialist',
    args: ['code quality', 'Code Quality Specialist'],
  },
  {
    id: 'expertSpecialist(slots)',
    role: 'expertSpecialist',
    args: ['code quality', 'Code Quality Specialist', SLOTS],
  },
  { id: 'warRoomSpecialist()', role: 'warRoomSpecialist', args: ['Write the parser module'] },
  {
    id: 'warRoomSpecialist(multiline,slots)',
    role: 'warRoomSpecialist',
    args: ['Write the parser module.\nCover edge cases:\n- empty input\n- nested input', SLOTS],
  },
  { id: 'stigmergicDrafter()', role: 'stigmergicDrafter', args: [] },
  { id: 'stigmergicDrafter(slots)', role: 'stigmergicDrafter', args: [SLOTS] },
  { id: 'swarmExplorer()', role: 'swarmExplorer', args: ['practical implementation'] },
  { id: 'swarmAggregator()', role: 'swarmAggregator', args: [3] },
  {
    id: 'stigmergicCritic()',
    role: 'stigmergicCritic',
    args: [
      'What is the capital of France?',
      'The capital of France is Paris.\n\nIt lies on the Seine.',
    ],
  },
  { id: 'clarificationSynthesizer()', role: 'clarificationSynthesizer', args: [3] },
  {
    id: 'researchInvestigator()',
    role: 'researchInvestigator',
    args: ['Compare Postgres and MySQL replication'],
  },
  {
    id: 'researchInvestigator(multiline)',
    role: 'researchInvestigator',
    args: ['Compare Postgres and MySQL\nreplication under load'],
  },
  { id: 'researchEvidenceRanker()', role: 'researchEvidenceRanker', args: [4] },
  {
    id: 'multiHopAnswerer(prev)',
    role: 'multiHopAnswerer',
    args: ['q2', 'Which treaty followed?', '### q1: Who won?\nThe coalition won.'],
  },
  {
    id: 'multiHopAnswerer(noPrev)',
    role: 'multiHopAnswerer',
    args: ['q1', 'Who won the war?', ''],
  },
  { id: 'multiHopSynthesizer()', role: 'multiHopSynthesizer', args: [3] },
  {
    id: 'hierarchicalWorker(upstream)',
    role: 'hierarchicalWorker',
    args: ['t2', 'Implement the cache layer', '### t1\nSchema: users(id, name)'],
  },
  {
    id: 'hierarchicalWorker(noUpstream)',
    role: 'hierarchicalWorker',
    args: ['t1', 'Design the schema', ''],
  },
  { id: 'hierarchicalSynthesizer()', role: 'hierarchicalSynthesizer', args: [3] },
  { id: 'personaExplorer()', role: 'personaExplorer', args: ['A skeptical startup CTO'] },
  { id: 'personaAggregator()', role: 'personaAggregator', args: [10] },
];
