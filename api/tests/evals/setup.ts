// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Eval Test Setup
 *
 * Configures the environment for LLM evaluation tests.
 * Supports two modes:
 *   - EVAL_MODE=live  → Real LLM API calls (requires API keys, incurs costs)
 *   - EVAL_MODE=mock  → Only evals that run repository code on recorded inputs
 *                       (replay cassettes, coordination); the gateway evals are skipped
 */

import dotenv from 'dotenv';
import path from 'path';

// Load env vars from .env file
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

// Default to mock mode if not specified
if (!process.env.EVAL_MODE) {
    process.env.EVAL_MODE = 'mock';
}

/**
 * Check if we're in live eval mode (real API calls)
 */
export function isLiveMode(): boolean {
    return process.env.EVAL_MODE === 'live';
}

/**
 * Base URL used by eval tests in live mode.
 */
export function getEvalApiBaseUrl(): string {
    const baseUrl = process.env.EVAL_API_BASE_URL || 'http://localhost:3000';
    return baseUrl.replace(/\/+$/, '');
}

/**
 * Bearer token used by eval tests in live mode. Live mode requires an
 * explicit EVAL_BEARER_TOKEN; the JWT signing secret is never sent as a token.
 */
export function getEvalAuthToken(): string {
    const token = process.env.EVAL_BEARER_TOKEN;
    if (token) {
        return token;
    }
    if (isLiveMode()) {
        throw new Error('EVAL_MODE=live requires EVAL_BEARER_TOKEN.');
    }
    return 'test-token';
}

/**
 * Get the OpenAI API key for eval purposes (autoevals uses this)
 */
export function getOpenAIKey(): string | undefined {
    return process.env.OPENAI_API_KEY;
}

export const LIVE_ONLY_MESSAGE =
    'This eval scores answers of the running gateway: run it with EVAL_MODE=live. ' +
    'Mock mode never scores output the eval generated itself (R1-16).';

/** `skipIf` for the evals that need the gateway: they do not run in mock mode. */
export function liveOnly(): boolean {
    return !isLiveMode();
}

/** Throws outside live mode, so a live-only eval can never fall back to a canned answer. */
export function requireLiveMode(): void {
    if (!isLiveMode()) throw new Error(LIVE_ONLY_MESSAGE);
}

console.log(`[Eval Setup] Mode: ${process.env.EVAL_MODE}`);
