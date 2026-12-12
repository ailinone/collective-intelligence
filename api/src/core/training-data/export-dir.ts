// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/** Where the training export writes, shared by the export job and the erasure. */
export function resolveExportDir(): string {
  return process.env.FEEDBACK_EXPORT_DIR || './data/feedback-export';
}
