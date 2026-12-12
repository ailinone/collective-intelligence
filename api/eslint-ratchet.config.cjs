// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

// Size and complexity limits for NEW code (R1-04).
//
// The limits come from the architecture baseline, the same file the architecture ratchet test
// reads (src/__tests__/architecture/architecture-ratchet.test.ts), so the editor and the CI gate
// cannot disagree. The files and functions that were already above a limit when the baseline was
// recorded are exempt from the rule they exceed: the ratchet test holds each of them to the size it
// has today and fails if it grows. Everything else is held to the limit as an error.
//
// To lock in an improvement or to record a reviewed exception, regenerate the baseline:
//   pnpm exec tsx scripts/architecture-baseline.ts
const baseline = require('./src/__tests__/architecture/architecture-baseline.json');

const { fileLines, functionLines, complexity } = baseline.limits;

const filesOverFileLimit = Object.keys(baseline.files).sort();
const filesWithLongFunctions = [];
const filesWithComplexFunctions = [];
for (const [file, entries] of Object.entries(baseline.functions)) {
  const values = Object.values(entries);
  if (values.some(([lines]) => lines > 0)) filesWithLongFunctions.push(file);
  if (values.some(([, branches]) => branches > 0)) filesWithComplexFunctions.push(file);
}

const exempt = (files, rule) => (files.length === 0 ? [] : [{ files, rules: { [rule]: 'off' } }]);

module.exports = [
  {
    files: ['src/**/*.ts'],
    ignores: ['src/**/*.d.ts'],
    rules: {
      'max-lines': ['error', { max: fileLines, skipBlankLines: false, skipComments: false }],
      'max-lines-per-function': ['error', { max: functionLines, skipBlankLines: false, skipComments: false, IIFEs: true }],
      complexity: ['error', complexity],
    },
  },
  ...exempt(filesOverFileLimit, 'max-lines'),
  ...exempt(filesWithLongFunctions.sort(), 'max-lines-per-function'),
  ...exempt(filesWithComplexFunctions.sort(), 'complexity'),
];
