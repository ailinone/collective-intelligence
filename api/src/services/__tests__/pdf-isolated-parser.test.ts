// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-37 / SEC3-F08 — PDF parsing no longer runs on the API's event loop.
 *
 * A pathological PDF used to burn CPU or heap inside the shared process, with
 * only a size check and the magic bytes in front of it. The parser now lives in
 * a short-lived worker with a wall-clock deadline and its own heap ceiling.
 * The hostile workers below stand in for such a document: one never finishes,
 * one allocates until it dies.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import PDFDocument from 'pdfkit';
import {
  PdfIsolationError,
  activePdfWorkers,
  openIsolatedPdfSession,
  resolvePdfMaxBytes,
  resolvePdfMaxConcurrent,
  resolvePdfMaxPages,
  resolvePdfParseLimits,
  type PdfSession,
} from '../pdf-isolated-parser';

const REPLY_TO_OPEN = `
const { parentPort } = require('node:worker_threads');
parentPort.on('message', (m) => {
  if (m.op === 'open') { parentPort.postMessage({ id: m.id, ok: true, result: null }); return; }
  HOSTILE
});
`;
const SPINS_FOREVER = REPLY_TO_OPEN.replace('HOSTILE', 'for (;;) {}');
// Bounded on purpose (about 100 MB, then a busy loop): the test must never be able to
// hurt the machine it runs on if the ceiling were not enforced.
const HOLDS_MEMORY_THEN_SPINS = REPLY_TO_OPEN.replace(
  'HOSTILE',
  'const hog = []; for (let i = 0; i < 60; i += 1) hog.push(new Array(200000).fill(Math.random())); for (;;) {}'
);
const ANSWERS_SLOWLY = REPLY_TO_OPEN.replace(
  'HOSTILE',
  'setTimeout(() => parentPort.postMessage({ id: m.id, ok: true, result: { total: 1, info: {} } }), 80);'
);

const LIMITS = { deadlineMs: 5_000, opTimeoutMs: 300, maxHeapMb: 64 };

let open: PdfSession | undefined;
afterEach(async () => {
  await open?.destroy();
  open = undefined;
});

/** Max gap, in ms, between 5 ms ticks of the main event loop while `fn` runs. */
async function worstEventLoopStall(fn: () => Promise<unknown>): Promise<number> {
  let last = Date.now();
  let worst = 0;
  const tick = setInterval(() => {
    const now = Date.now();
    worst = Math.max(worst, now - last - 5);
    last = now;
  }, 5);
  try {
    await fn().catch(() => undefined);
  } finally {
    clearInterval(tick);
  }
  return worst;
}

describe('isolated PDF session', () => {
  it('parses a real PDF off the main thread', async () => {
    const pdf = await new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ info: { Title: 'Isolated' } });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      doc.fontSize(14).text('Hello from a worker thread', 72, 100);
      doc.end();
    });
    open = await openIsolatedPdfSession(pdf, { ...LIMITS, opTimeoutMs: 20_000 });
    const info = await open.getInfo();
    expect(info.total).toBe(1);
    expect(info.info.Title).toBe('Isolated');
    const text = await open.getText({ first: 1, pageJoiner: '' });
    expect(text.pages[0].text).toContain('Hello from a worker thread');
  });

  it('does not detach the caller’s buffer', async () => {
    const buffer = Buffer.from('%PDF-1.4 not really a pdf');
    open = await openIsolatedPdfSession(buffer, LIMITS, { workerSource: ANSWERS_SLOWLY }).catch(
      () => undefined
    );
    expect(buffer.length).toBe(25);
    expect(buffer.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('a document that never finishes is aborted at the deadline, and the event loop stays free', async () => {
    open = await openIsolatedPdfSession(Buffer.from('%PDF-1.4'), LIMITS, {
      workerSource: SPINS_FOREVER,
    });
    const startedAt = Date.now();
    let error: unknown;
    const stall = await worstEventLoopStall(async () => {
      try {
        await open!.getText({ first: 10, pageJoiner: '' });
      } catch (e) {
        error = e;
      }
    });
    expect(error).toBeInstanceOf(PdfIsolationError);
    expect((error as PdfIsolationError).failure).toBe('timeout');
    expect((error as PdfIsolationError).code).toBe('pdf_parse_timeout');
    expect((error as PdfIsolationError).statusCode).toBe(422);
    expect(Date.now() - startedAt).toBeLessThan(LIMITS.opTimeoutMs + 1500);
    // The same loop in-process would have frozen this thread for the whole call.
    expect(stall).toBeLessThan(100);
  });

  it('a document that holds more memory than the ceiling kills only its worker', async () => {
    open = await openIsolatedPdfSession(
      Buffer.from('%PDF-1.4'),
      { deadlineMs: 20_000, opTimeoutMs: 20_000, maxHeapMb: 32 },
      { workerSource: HOLDS_MEMORY_THEN_SPINS }
    );
    const startedAt = Date.now();
    let error: unknown;
    try {
      await open.getInfo();
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(PdfIsolationError);
    expect((error as PdfIsolationError).failure).toBe('resource_limit');
    expect((error as PdfIsolationError).code).toBe('pdf_parse_resource_limit');
    // Cut by the memory poll, not by waiting out the deadline.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it('the whole session has a deadline even when every call is individually fast', async () => {
    open = await openIsolatedPdfSession(
      Buffer.from('%PDF-1.4'),
      { deadlineMs: 700, opTimeoutMs: 5_000, maxHeapMb: 64 },
      { workerSource: ANSWERS_SLOWLY }
    ).catch((e: unknown) => {
      // Under heavy load the worker may need most of the budget just to start.
      expect(e).toBeInstanceOf(PdfIsolationError);
      return undefined;
    });
    if (!open) return;
    const startedAt = Date.now();
    let error: unknown;
    for (let i = 0; i < 20 && !error; i += 1) {
      try {
        await open.getInfo(); // ~80 ms each, far below the 5 s call budget
      } catch (e) {
        error = e;
      }
    }
    expect(error).toBeInstanceOf(PdfIsolationError);
    expect((error as PdfIsolationError).failure).toBe('timeout');
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  it('after a failure every later call fails fast with the same error', async () => {
    open = await openIsolatedPdfSession(Buffer.from('%PDF-1.4'), LIMITS, {
      workerSource: SPINS_FOREVER,
    });
    await expect(open.getInfo()).rejects.toBeInstanceOf(PdfIsolationError);
    const t0 = Date.now();
    await expect(open.getText({ first: 1, pageJoiner: '' })).rejects.toBeInstanceOf(PdfIsolationError);
    expect(Date.now() - t0).toBeLessThan(100);
    await expect(open.destroy()).resolves.toBeUndefined();
  });

  it('a worker that cannot load the parser fails the open, not the process', async () => {
    await expect(
      openIsolatedPdfSession(Buffer.from('%PDF-1.4'), LIMITS, { entry: '/nonexistent/pdf-parse.cjs' })
    ).rejects.toThrow();
  });
});

describe('concurrent parser workers are bounded', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('refuses a new worker with a retryable 429 when the cap is reached, and frees the slot on close', async () => {
    vi.stubEnv('PDF_PARSE_MAX_CONCURRENT', '1');
    const first = await openIsolatedPdfSession(Buffer.from('%PDF-1.4'), LIMITS, {
      workerSource: ANSWERS_SLOWLY,
    });
    const before = activePdfWorkers();
    await expect(
      openIsolatedPdfSession(Buffer.from('%PDF-1.4'), LIMITS, { workerSource: ANSWERS_SLOWLY })
    ).rejects.toMatchObject({ failure: 'busy', code: 'pdf_parse_busy', statusCode: 429 });
    expect(activePdfWorkers()).toBe(before);

    await first.destroy();
    await vi.waitFor(() => expect(activePdfWorkers()).toBe(before - 1), { timeout: 5_000 });
    const again = await openIsolatedPdfSession(Buffer.from('%PDF-1.4'), LIMITS, {
      workerSource: ANSWERS_SLOWLY,
    });
    await again.destroy();
  });
});

describe('limits come from the environment with safe defaults', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('defaults', () => {
    expect(resolvePdfParseLimits()).toEqual({ deadlineMs: 60_000, opTimeoutMs: 30_000, maxHeapMb: 512 });
    expect(resolvePdfMaxConcurrent()).toBe(3);
    expect(resolvePdfMaxPages()).toBe(1000);
    expect(resolvePdfMaxBytes()).toBe(64 * 1024 * 1024);
  });

  it('overrides, and garbage falls back to the default instead of disabling the limit', () => {
    vi.stubEnv('PDF_PARSE_DEADLINE_MS', '1234');
    vi.stubEnv('PDF_PARSE_OP_TIMEOUT_MS', 'soon');
    vi.stubEnv('PDF_PARSE_MAX_HEAP_MB', '0');
    vi.stubEnv('PDF_PARSE_MAX_PAGES', '50');
    expect(resolvePdfParseLimits()).toEqual({ deadlineMs: 1234, opTimeoutMs: 30_000, maxHeapMb: 512 });
    expect(resolvePdfMaxPages()).toBe(50);
  });
});
