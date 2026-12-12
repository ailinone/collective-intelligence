// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * What `/v1/files` accepts and how it names what it stores (R1-37 / SEC3-F07,
 * OP057-F08).
 *
 * The upload route switched its body validator off (a multipart body cannot go
 * through the JSON validator) and then validated nothing itself: `purpose` was
 * any string, including `/` and `..`, and went into the object key; the
 * client's filename went raw into the key and into `Content-Disposition`, where
 * a quote injected extra parameters and any character above U+00FF made Node
 * throw `ERR_INVALID_CHAR`, so the download answered 500.
 *
 * Everything here is pure so the route and the service apply the same rules:
 *
 *  - `purpose` is an allowlist (`UPLOAD_PURPOSES`, the values the OpenAPI
 *    contract already documents);
 *  - the filename is display metadata only: normalized (NFC, no path, no
 *    control characters, bounded), never part of the object key;
 *  - the object key is built from server-generated ids (`objectKeyFor`);
 *  - `Content-Disposition` follows RFC 6266 / 5987 (`contentDisposition`): an
 *    ASCII fallback plus `filename*=UTF-8''...`, whatever the name holds;
 *  - the content is sniffed (`validateUploadContent`): a file whose extension
 *    promises a PDF, an image, audio or video must start with that format's
 *    magic bytes, and a "text" file must not be binary.
 */

import path from 'node:path';

/** The `purpose` values the HTTP API accepts (the documented OpenAI-compatible set). */
export const UPLOAD_PURPOSES = [
  'fine-tune',
  'fine-tune-results',
  'assistants',
  'assistants_output',
  'batch',
  'batch_output',
  'vision',
  'user_data',
] as const;

export type UploadPurpose = (typeof UPLOAD_PURPOSES)[number];

export function isUploadPurpose(value: unknown): value is UploadPurpose {
  return typeof value === 'string' && (UPLOAD_PURPOSES as readonly string[]).includes(value);
}

/**
 * Shape every purpose must have, including the internal ones services pass
 * directly (`batch_error`, `media_generation`): lower-case slug, no separators.
 */
const PURPOSE_SLUG = /^[a-z][a-z0-9_-]{0,63}$/;

export function isSafePurposeSlug(value: unknown): value is string {
  return typeof value === 'string' && PURPOSE_SLUG.test(value);
}

export const MAX_FILENAME_BYTES = 255;

// C0 and C1 controls, DEL, bidirectional overrides and line/paragraph separators.
// eslint-disable-next-line no-control-regex
const UNSAFE_FILENAME_CHARS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2028\u2029\u2066-\u2069]/g;

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const ext = path.extname(value);
  const keepExt = ext.length > 0 && Buffer.byteLength(ext, 'utf8') <= 16 ? ext : '';
  const stem = keepExt ? value.slice(0, value.length - keepExt.length) : value;
  const budget = maxBytes - Buffer.byteLength(keepExt, 'utf8');
  let out = '';
  for (const ch of stem) {
    if (Buffer.byteLength(out + ch, 'utf8') > budget) break;
    out += ch;
  }
  return out + keepExt;
}

/**
 * A display name for what the client uploaded. Never empty, never a path,
 * never longer than 255 bytes, no control characters. Quotes, semicolons and
 * non-Latin letters are kept: they are legal in a name and are made safe where
 * the name is written into a header (`contentDisposition`).
 */
export function normalizeUploadFilename(raw: unknown): string {
  let name = typeof raw === 'string' ? raw : '';
  name = name.normalize('NFC').replace(UNSAFE_FILENAME_CHARS, '');
  // Keep only the last path segment, whichever separator the client's OS used.
  name = name.split(/[\\/]/).pop() ?? '';
  name = name.replace(/\s+/g, ' ').trim();
  // A name made only of dots is a path component, not a name.
  if (/^\.+$/.test(name)) name = '';
  name = truncateUtf8(name, MAX_FILENAME_BYTES).trim();
  return name.length > 0 ? name : 'file';
}

/**
 * Object key for a stored upload: only server-generated parts, so neither the
 * purpose nor the filename can shape the key.
 */
export function objectKeyFor(organizationId: string, fileId: string): string {
  return `${organizationId}/${fileId}`;
}

function percentEncodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * `Content-Disposition: attachment` for a download, per RFC 6266: a quoted
 * ASCII fallback for old clients and `filename*` carrying the real name in
 * UTF-8 (RFC 5987). The result contains only printable ASCII, so it is always a
 * valid header value and the name cannot add parameters.
 */
export function contentDisposition(filename: string): string {
  const name = normalizeUploadFilename(filename);
  const fallback = name
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\%;]/g, '_')
    .trim();
  const safeFallback = fallback.length > 0 ? fallback : 'file';
  return `attachment; filename="${safeFallback}"; filename*=UTF-8''${percentEncodeRfc5987(name)}`;
}

// ─── Content sniffing ──────────────────────────────────────────────────────

type Sniffed = 'pdf' | 'png' | 'jpeg' | 'gif' | 'webp' | 'mp3' | 'wav' | 'ogg' | 'mp4' | 'webm' | null;

function startsWith(buf: Buffer, bytes: number[], offset = 0): boolean {
  if (buf.length < offset + bytes.length) return false;
  return bytes.every((b, i) => buf[offset + i] === b);
}

export function sniffContent(buf: Buffer): Sniffed {
  if (startsWith(buf, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'pdf';
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (startsWith(buf, [0x47, 0x49, 0x46, 0x38])) return 'gif';
  if (startsWith(buf, [0x52, 0x49, 0x46, 0x46]) && startsWith(buf, [0x57, 0x45, 0x42, 0x50], 8)) {
    return 'webp';
  }
  if (startsWith(buf, [0x52, 0x49, 0x46, 0x46]) && startsWith(buf, [0x57, 0x41, 0x56, 0x45], 8)) {
    return 'wav';
  }
  if (startsWith(buf, [0x4f, 0x67, 0x67, 0x53])) return 'ogg';
  if (startsWith(buf, [0x49, 0x44, 0x33]) || (buf.length > 1 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) {
    return 'mp3';
  }
  if (startsWith(buf, [0x66, 0x74, 0x79, 0x70], 4)) return 'mp4';
  if (startsWith(buf, [0x1a, 0x45, 0xdf, 0xa3])) return 'webm';
  return null;
}

const BINARY_EXTENSIONS: Record<string, readonly Exclude<Sniffed, null>[]> = {
  '.pdf': ['pdf'],
  '.png': ['png'],
  '.jpg': ['jpeg'],
  '.jpeg': ['jpeg'],
  '.gif': ['gif'],
  '.webp': ['webp'],
  '.mp3': ['mp3'],
  '.wav': ['wav'],
  '.ogg': ['ogg'],
  '.opus': ['ogg'],
  '.mp4': ['mp4'],
  '.mpeg': ['mp4', 'mp3'],
  '.webm': ['webm'],
};

const TEXT_EXTENSIONS = new Set(['.txt', '.json', '.jsonl', '.csv', '.md']);

export interface ContentCheck {
  ok: boolean;
  reason?: string;
  /** What the bytes are, when they are a known binary format. */
  sniffed: Sniffed;
}

/**
 * Does the content match what the extension promises? Unknown extensions pass
 * (stored as `application/octet-stream`, served as an attachment).
 */
export function validateUploadContent(filename: string, content: Buffer): ContentCheck {
  const extension = path.extname(filename).toLowerCase();
  const sniffed = sniffContent(content);
  const expected = BINARY_EXTENSIONS[extension];
  if (expected) {
    if (!sniffed || !expected.includes(sniffed)) {
      return {
        ok: false,
        sniffed,
        reason: `The content of the file does not look like a ${extension.slice(1)} file`,
      };
    }
    return { ok: true, sniffed };
  }
  if (TEXT_EXTENSIONS.has(extension)) {
    const head = content.subarray(0, 8192);
    if (head.includes(0)) {
      return { ok: false, sniffed, reason: `A ${extension.slice(1)} file must be text, not binary` };
    }
  }
  return { ok: true, sniffed };
}
