// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Isolated PDF parsing (R1-37 / SEC3-F08).
 *
 * `pdf-parse` (pdfjs underneath) used to run inside the API process: a
 * pathological PDF could spend seconds of CPU on the event loop that every
 * tenant shares, or allocate until the process was killed, and nothing bounded
 * it but a size check and the magic bytes.
 *
 * Every operation now runs in a short-lived `worker_threads` worker that owns
 * the document:
 *
 *   - TIME     each call and the whole session have a wall-clock deadline; a
 *              worker that misses it is terminated, not waited for. The main
 *              thread only awaits messages, so a hostile file cannot stall it.
 *   - MEMORY   the worker has its own V8 heap ceiling (`resourceLimits`) and the
 *              main thread polls its heap and external memory, terminating it
 *              when the ceiling is crossed (V8's own limit is soft for large
 *              allocations, so the poll is the enforcing layer). Only the
 *              worker dies, the API keeps serving.
 *   - SIZE     the buffer and the page count are bounded by the caller before
 *              and during the parse (see `PdfParseLimits`).
 *
 * The worker is created from an inline source, not a file, so the same code runs
 * under `tsx`, vitest and the compiled `dist/` build without path or alias
 * plumbing; it only needs the absolute path of the `pdf-parse` CJS entry, which
 * the main thread resolves.
 *
 * `PDF_PARSE_ISOLATION=off` runs the parser in-process again (rollback only).
 */

import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { ApplicationError } from '@/utils/custom-errors';
import { logger } from '@/utils/logger';
import { narrowAs } from '@/utils/type-guards';

const log = logger.child({ service: 'pdf-isolated-parser' });

export interface PdfParseLimits {
  /** Whole-session wall clock (open to close). */
  deadlineMs: number;
  /** One call (info, text, screenshots). */
  opTimeoutMs: number;
  /** V8 old-generation ceiling of the worker, in MiB. */
  maxHeapMb: number;
}

export const DEFAULT_PDF_PARSE_LIMITS: PdfParseLimits = {
  deadlineMs: 60_000,
  opTimeoutMs: 30_000,
  maxHeapMb: 512,
};

const MiB = 1024 * 1024;
/** Parser workers alive right now (see `resolvePdfMaxConcurrent`). */
let activeWorkers = 0;
/** How often the main thread inspects the worker's memory. */
const MEMORY_POLL_MS = 50;

function positiveInt(name: string, fallback: number): number {
  const raw = (process.env[name] ?? '').trim();
  if (!/^\d+$/.test(raw)) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

export function resolvePdfParseLimits(): PdfParseLimits {
  return {
    deadlineMs: positiveInt('PDF_PARSE_DEADLINE_MS', DEFAULT_PDF_PARSE_LIMITS.deadlineMs),
    opTimeoutMs: positiveInt('PDF_PARSE_OP_TIMEOUT_MS', DEFAULT_PDF_PARSE_LIMITS.opTimeoutMs),
    maxHeapMb: positiveInt('PDF_PARSE_MAX_HEAP_MB', DEFAULT_PDF_PARSE_LIMITS.maxHeapMb),
  };
}

/** Parser workers that may run at once in this process (each can hold up to `maxHeapMb`). */
export function resolvePdfMaxConcurrent(): number {
  return positiveInt('PDF_PARSE_MAX_CONCURRENT', 3);
}

/** Pages one request may extract at most, whatever the caller asks for. */
export function resolvePdfMaxPages(): number {
  return positiveInt('PDF_PARSE_MAX_PAGES', 1000);
}

/** Largest PDF accepted, in bytes. */
export function resolvePdfMaxBytes(): number {
  return positiveInt('PDF_MAX_BYTES', 64 * 1024 * 1024);
}

export function pdfIsolationEnabled(): boolean {
  return (process.env.PDF_PARSE_ISOLATION ?? '').trim().toLowerCase() !== 'off';
}

export type PdfIsolationFailure = 'timeout' | 'resource_limit' | 'worker_failed' | 'busy';

/** The parse was cut short by a limit, or the worker died: the document is not served. */
export class PdfIsolationError extends ApplicationError {
  constructor(
    readonly failure: PdfIsolationFailure,
    message: string
  ) {
    super(
      message,
      failure === 'busy' ? 429 : 422,
      failure === 'timeout'
        ? 'pdf_parse_timeout'
        : failure === 'resource_limit'
          ? 'pdf_parse_resource_limit'
          : failure === 'busy'
            ? 'pdf_parse_busy'
            : 'pdf_parse_failed'
    );
    this.name = 'PdfIsolationError';
  }
}

// ─── Session contract (what pdf-service uses) ──────────────────────────────

export interface PdfInfoResult {
  total: number;
  info: Record<string, unknown>;
}
export interface PdfTextResult {
  pages: Array<{ num: number; text: string }>;
}
/** One positioned run of text, in PDF user space (origin bottom-left, points). */
export interface PdfTextItem {
  /** The text. */
  s: string;
  /** Baseline origin. */
  x: number;
  y: number;
  /** Advance width and glyph height. */
  w: number;
  h: number;
  /** Font size from the text matrix. */
  f: number;
  /** The run ends a line. */
  eol: boolean;
}
export interface PdfLayoutPage {
  num: number;
  width: number;
  height: number;
  items: PdfTextItem[];
}
interface PdfLayoutResult {
  total: number;
  pages: PdfLayoutPage[];
}
export interface PdfScreenshotResult {
  pages: Array<{ pageNumber: number; data?: Uint8Array; dataUrl?: string }>;
}

export interface PdfSession {
  getInfo(): Promise<PdfInfoResult>;
  getText(params: { first: number; pageJoiner: string }): Promise<PdfTextResult>;
  getScreenshot(params: {
    partial: number[];
    scale: number;
    imageBuffer: boolean;
    imageDataUrl: boolean;
  }): Promise<PdfScreenshotResult>;
  /** Positioned text runs of the first `maxPages` pages (layout-aware ingestion). */
  getLayout(params: { maxPages: number }): Promise<PdfLayoutResult>;
  destroy(): Promise<void>;
}

// ─── Worker side ───────────────────────────────────────────────────────────

/**
 * CommonJS source of the worker. It holds one parser for the session and
 * answers `{ id, op }` messages with `{ id, ok, result | error }`. Only plain
 * data crosses the boundary.
 */
export const PDF_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
let parser = null;
let PDFParse = null;

function plainInfo(raw) {
  const out = {};
  if (raw && typeof raw === 'object') {
    for (const key of Object.keys(raw)) {
      const value = raw[key];
      if (typeof value === 'string') out[key] = value;
    }
  }
  return out;
}

async function layoutOf(doc, maxPages) {
  const last = Math.min(Math.max(0, maxPages), doc.numPages);
  const pages = [];
  for (let num = 1; num <= last; num += 1) {
    const page = await doc.getPage(num);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const items = [];
    for (const item of content.items) {
      if (!item || typeof item.str !== 'string' || item.str.trim() === '') continue;
      const t = item.transform || [1, 0, 0, 1, 0, 0];
      const size = Math.hypot(t[2], t[3]) || item.height || 0;
      items.push({ s: item.str, x: t[4], y: t[5], w: item.width || 0, h: item.height || size, f: size, eol: !!item.hasEOL });
    }
    pages.push({ num, width: viewport.width, height: viewport.height, items });
    if (typeof page.cleanup === 'function') page.cleanup();
  }
  return { total: doc.numPages, pages };
}

parentPort.on('message', async (msg) => {
  const id = msg.id;
  try {
    if (msg.op === 'open') {
      PDFParse = require(workerData.entry).PDFParse;
      parser = new PDFParse({ data: new Uint8Array(msg.data), verbosity: 0 });
      parentPort.postMessage({ id, ok: true, result: null });
    } else if (msg.op === 'getInfo') {
      const info = await parser.getInfo();
      parentPort.postMessage({
        id,
        ok: true,
        result: { total: typeof info.total === 'number' ? info.total : 0, info: plainInfo(info.info) },
      });
    } else if (msg.op === 'getText') {
      const result = await parser.getText({ first: msg.first, pageJoiner: msg.pageJoiner });
      parentPort.postMessage({
        id,
        ok: true,
        result: { pages: result.pages.map((p) => ({ num: p.num, text: typeof p.text === 'string' ? p.text : '' })) },
      });
    } else if (msg.op === 'getScreenshot') {
      const rendered = await parser.getScreenshot({
        partial: msg.partial,
        scale: msg.scale,
        imageBuffer: msg.imageBuffer,
        imageDataUrl: msg.imageDataUrl,
      });
      const transfer = [];
      const pages = rendered.pages.map((p) => {
        const data = p.data ? new Uint8Array(p.data) : undefined;
        if (data) transfer.push(data.buffer);
        return { pageNumber: p.pageNumber, data, dataUrl: p.dataUrl };
      });
      parentPort.postMessage({ id, ok: true, result: { pages } }, transfer);
    } else if (msg.op === 'getLayout') {
      if (!parser.doc) await parser.load();
      parentPort.postMessage({ id, ok: true, result: await layoutOf(parser.doc, msg.maxPages) });
    } else if (msg.op === 'destroy') {
      if (parser) await parser.destroy().catch(() => undefined);
      parentPort.postMessage({ id, ok: true, result: null });
    } else {
      parentPort.postMessage({ id, ok: false, error: 'unknown op ' + String(msg.op) });
    }
  } catch (error) {
    parentPort.postMessage({ id, ok: false, error: error && error.message ? String(error.message) : String(error) });
  }
});
`;

interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface OpenWorkerOptions {
  /** Test seam: replaces the worker source. */
  workerSource?: string;
  /** Test seam: replaces the resolved `pdf-parse` entry. */
  entry?: string;
}

function resolvePdfParseEntry(): string {
  return createRequire(__filename).resolve('pdf-parse');
}

class WorkerPdfSession implements PdfSession {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private dead: PdfIsolationError | null = null;
  private polling = false;
  private readonly sessionTimer: ReturnType<typeof setTimeout>;
  private readonly memoryTimer: ReturnType<typeof setInterval>;
  private readonly startedAt = Date.now();

  constructor(
    private readonly worker: Worker,
    private readonly limits: PdfParseLimits
  ) {
    worker.on('message', (msg: { id: number; ok: boolean; result?: unknown; error?: string }) => {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error ?? 'pdf worker error'));
    });
    worker.on('error', (error: Error & { code?: string }) => {
      const oom = error.code === 'ERR_WORKER_OUT_OF_MEMORY';
      this.fail(
        new PdfIsolationError(
          oom ? 'resource_limit' : 'worker_failed',
          oom
            ? `The PDF exceeded the memory limit of ${limits.maxHeapMb} MiB while it was parsed`
            : `The PDF parser stopped unexpectedly: ${error.message}`
        )
      );
    });
    worker.on('exit', () => {
      activeWorkers = Math.max(0, activeWorkers - 1);
      this.fail(new PdfIsolationError('worker_failed', 'The PDF parser exited before it answered'));
    });
    this.sessionTimer = setTimeout(() => {
      this.fail(
        new PdfIsolationError(
          'timeout',
          `The PDF could not be parsed within ${limits.deadlineMs} ms`
        )
      );
    }, limits.deadlineMs);
    this.sessionTimer.unref?.();
    this.memoryTimer = setInterval(() => {
      void this.checkMemory();
    }, MEMORY_POLL_MS);
    this.memoryTimer.unref?.();
  }

  /** Terminate the worker the moment its heap plus external memory crosses the ceiling. */
  private async checkMemory(): Promise<void> {
    if (this.dead || this.polling) return;
    this.polling = true;
    try {
      const stats = await this.worker.getHeapStatistics();
      if (stats.used_heap_size + stats.external_memory > this.limits.maxHeapMb * MiB) {
        this.fail(
          new PdfIsolationError(
            'resource_limit',
            `The PDF exceeded the memory limit of ${this.limits.maxHeapMb} MiB while it was parsed`
          )
        );
      }
    } catch {
      // Not started yet, or already gone: the exit handler reports the latter.
    } finally {
      this.polling = false;
    }
  }

  private fail(error: PdfIsolationError): void {
    if (this.dead) return;
    this.dead = error;
    clearTimeout(this.sessionTimer);
    clearInterval(this.memoryTimer);
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
    void this.worker.terminate().catch(() => undefined);
  }

  call<T>(message: Record<string, unknown>, transfer: ArrayBuffer[] = []): Promise<T> {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.nextId++;
    const remaining = this.limits.deadlineMs - (Date.now() - this.startedAt);
    const budget = Math.max(1, Math.min(this.limits.opTimeoutMs, remaining));
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(
          new PdfIsolationError(
            'timeout',
            `The PDF could not be parsed within ${Math.round(budget)} ms`
          )
        );
      }, budget);
      timer.unref?.();
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        this.worker.postMessage({ id, ...message }, transfer);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  getInfo(): Promise<PdfInfoResult> {
    return this.call<PdfInfoResult>({ op: 'getInfo' });
  }

  getText(params: { first: number; pageJoiner: string }): Promise<PdfTextResult> {
    return this.call<PdfTextResult>({ op: 'getText', ...params });
  }

  getScreenshot(params: {
    partial: number[];
    scale: number;
    imageBuffer: boolean;
    imageDataUrl: boolean;
  }): Promise<PdfScreenshotResult> {
    return this.call<PdfScreenshotResult>({ op: 'getScreenshot', ...params });
  }

  getLayout(params: { maxPages: number }): Promise<PdfLayoutResult> {
    return this.call<PdfLayoutResult>({ op: 'getLayout', ...params });
  }

  async destroy(): Promise<void> {
    clearTimeout(this.sessionTimer);
    clearInterval(this.memoryTimer);
    for (const entry of this.pending.values()) clearTimeout(entry.timer);
    this.pending.clear();
    if (!this.dead) {
      this.dead = new PdfIsolationError('worker_failed', 'The PDF session was closed');
      await this.worker.terminate().catch(() => undefined);
    }
  }
}

/** Open a worker-isolated session over `pdfBuffer`. The buffer is copied, never detached. */
export async function openIsolatedPdfSession(
  pdfBuffer: Buffer,
  limits: PdfParseLimits = resolvePdfParseLimits(),
  options: OpenWorkerOptions = {}
): Promise<PdfSession> {
  // Each worker may hold up to `maxHeapMb`: bound how many exist at once so a burst of
  // uploads cannot add up to more memory than the container has (429, retryable).
  if (activeWorkers >= resolvePdfMaxConcurrent()) {
    throw new PdfIsolationError(
      'busy',
      'Too many PDFs are being parsed right now. Retry in a few seconds.'
    );
  }
  activeWorkers += 1;
  let worker: Worker;
  try {
    worker = new Worker(options.workerSource ?? PDF_WORKER_SOURCE, {
      eval: true,
      workerData: { entry: options.entry ?? resolvePdfParseEntry() },
      resourceLimits: {
        maxOldGenerationSizeMb: limits.maxHeapMb,
        maxYoungGenerationSizeMb: Math.max(16, Math.min(128, Math.floor(limits.maxHeapMb / 6))),
      },
    });
  } catch (error) {
    activeWorkers = Math.max(0, activeWorkers - 1);
    throw error;
  }
  const session = new WorkerPdfSession(worker, limits);
  try {
    const copy = new Uint8Array(pdfBuffer.length);
    copy.set(pdfBuffer);
    await session.call({ op: 'open', data: copy.buffer }, [copy.buffer]);
  } catch (error) {
    await session.destroy();
    throw error;
  }
  return session;
}

/** Test seam: workers currently alive. */
export function activePdfWorkers(): number {
  return activeWorkers;
}

// ─── In-process rollback ───────────────────────────────────────────────────

/** The slice of a pdfjs document the layout extraction reads. */
interface PdfjsDocumentLike {
  numPages: number;
  getPage(num: number): Promise<{
    getViewport(params: { scale: number }): { width: number; height: number };
    getTextContent(): Promise<{
      items: Array<{
        str?: unknown;
        transform?: number[];
        width?: number;
        height?: number;
        hasEOL?: boolean;
      }>;
    }>;
    cleanup?: () => void;
  }>;
}

/** Same extraction as the worker's `layoutOf` (kept in step with it), for the rollback path. */
async function layoutOfDocument(
  doc: PdfjsDocumentLike,
  maxPages: number
): Promise<PdfLayoutResult> {
  const last = Math.min(Math.max(0, maxPages), doc.numPages);
  const pages: PdfLayoutPage[] = [];
  for (let num = 1; num <= last; num += 1) {
    const page = await doc.getPage(num);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    const items: PdfTextItem[] = [];
    for (const item of content.items) {
      if (typeof item.str !== 'string' || item.str.trim() === '') continue;
      const t = item.transform ?? [1, 0, 0, 1, 0, 0];
      const size = Math.hypot(t[2] ?? 0, t[3] ?? 0) || item.height || 0;
      items.push({
        s: item.str,
        x: t[4] ?? 0,
        y: t[5] ?? 0,
        w: item.width ?? 0,
        h: item.height || size,
        f: size,
        eol: Boolean(item.hasEOL),
      });
    }
    pages.push({ num, width: viewport.width, height: viewport.height, items });
    page.cleanup?.();
  }
  return { total: doc.numPages, pages };
}

async function openInProcessPdfSession(pdfBuffer: Buffer): Promise<PdfSession> {
  const { PDFParse } = await import('pdf-parse');
  const parser = new PDFParse({ data: new Uint8Array(pdfBuffer), verbosity: 0 });
  return {
    getInfo: async () => {
      const info = await parser.getInfo();
      return {
        total: typeof info.total === 'number' ? info.total : 0,
        info: (info.info ?? {}) as Record<string, unknown>,
      };
    },
    getText: async (params) => {
      const result = await parser.getText(params);
      return { pages: result.pages.map((p) => ({ num: p.num, text: p.text ?? '' })) };
    },
    getScreenshot: async (params) => {
      const rendered = await parser.getScreenshot(params);
      return {
        pages: rendered.pages.map((p) => ({
          pageNumber: p.pageNumber,
          data: p.data,
          dataUrl: p.dataUrl,
        })),
      };
    },
    getLayout: async (params) => {
      const internal = narrowAs<{ doc?: PdfjsDocumentLike; load(): Promise<void> }>(parser);
      if (!internal.doc) await internal.load();
      return layoutOfDocument(internal.doc as PdfjsDocumentLike, params.maxPages);
    },
    destroy: async () => {
      await parser.destroy().catch(() => undefined);
    },
  };
}

/**
 * The session `PDFService` parses through: isolated unless
 * `PDF_PARSE_ISOLATION=off`.
 */
export async function openPdfSession(pdfBuffer: Buffer): Promise<PdfSession> {
  if (!pdfIsolationEnabled()) {
    log.warn('PDF parse isolation is off (PDF_PARSE_ISOLATION=off): parsing in the API process');
    return openInProcessPdfSession(pdfBuffer);
  }
  return openIsolatedPdfSession(pdfBuffer);
}
