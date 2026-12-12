// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-37 / SEC3-F07 / OP057-F08 — `/v1/files` validates what it accepts and
 * never writes a client-supplied name into a header or an object key.
 *
 * Before: the route disabled its body validator (multipart) and validated
 * nothing itself. `purpose` was any string (including `/` and `..`) and went
 * into the object key; the client's filename went raw into the key and into
 * `Content-Disposition`, where a quote injected parameters and a character
 * above U+00FF made Node throw `ERR_INVALID_CHAR` (download answered 500).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { validateHeaderValue } from 'node:http';

const uploadFile = vi.fn();
const getFileContent = vi.fn();

vi.mock('@/services/files-service', () => ({
  FilesService: class {
    uploadFile = uploadFile;
    getFileContent = getFileContent;
    listFiles = vi.fn();
    getFile = vi.fn();
    deleteFile = vi.fn();
  },
}));
vi.mock('@/middleware/auth-middleware', () => ({
  authenticate: async (request: Record<string, unknown>) => {
    request.organizationId = 'org-1';
    request.userId = 'user-1';
  },
}));
vi.mock('@/services/anonymous-quota-gate', () => ({
  rejectAnonymousGuestKeyPreHandler: async () => undefined,
}));
vi.mock('@/services/free-tier-quota-gate', () => ({
  rejectChatFreeTierKeyPreHandler: async () => undefined,
}));

import { registerFilesRoutes } from '../files-routes';

const BOUNDARY = '----r137boundary';

/**
 * How the file's name travels in the part header:
 *  - `plain`: a quoted ASCII name (quotes and backslashes escaped), what browsers send for ASCII;
 *  - `raw`: the UTF-8 bytes inside the quotes, what browsers send for any other name
 *    (HTML multipart encoding; RFC 7578 says `filename*` is not for multipart/form-data);
 *  - `extended`: only `filename*=UTF-8''...` (RFC 5987), what some non-browser clients send;
 *  - `both`: an ASCII fallback plus `filename*`. Which of the two wins is the multipart parser's
 *    choice (it changed between @fastify/busboy 3.2.0 and 3.2.6), so only safety is asserted.
 * `auto` picks `plain` for printable ASCII and `extended` otherwise.
 */
type NameStyle = 'auto' | 'plain' | 'raw' | 'extended' | 'both';

function multipartBody(
  file: { filename: string; bytes: Buffer; style?: NameStyle },
  fields: Record<string, string>
): Buffer {
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        'utf8'
      )
    );
  }
  const printable = /^[\x20-\x7e]*$/.test(file.filename);
  const quoted = `"${file.filename.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const extended = `filename*=UTF-8''${encodeURIComponent(file.filename)}`;
  const style: NameStyle =
    file.style && file.style !== 'auto' ? file.style : printable ? 'plain' : 'extended';
  const disposition =
    style === 'plain' || style === 'raw'
      ? `filename=${quoted}`
      : style === 'extended'
        ? extended
        : `filename="upload"; ${extended}`;
  parts.push(
    Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; ${disposition}\r\nContent-Type: application/octet-stream\r\n\r\n`,
      'utf8'
    )
  );
  parts.push(file.bytes, Buffer.from(`\r\n--${BOUNDARY}--\r\n`, 'utf8'));
  return Buffer.concat(parts);
}

const PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

let app: FastifyInstance;

async function upload(
  file: { filename: string; bytes: Buffer; style?: NameStyle },
  fields: Record<string, string> = { purpose: 'assistants' }
) {
  return app.inject({
    method: 'POST',
    url: '/v1/files',
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    payload: multipartBody(file, fields),
  });
}

beforeEach(async () => {
  uploadFile.mockReset().mockImplementation(async (options: { filename: string; purpose: string; fileBuffer: Buffer }) => ({
    id: 'file-1',
    bytes: options.fileBuffer.length,
    created_at: 1,
    filename: options.filename,
    purpose: options.purpose,
    status: 'uploaded',
  }));
  getFileContent.mockReset();
  app = Fastify();
  await app.register(multipart);
  await registerFilesRoutes(app);
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

describe('purpose allowlist', () => {
  it.each(['../../etc', 'a/b', 'media_generation', 'FINE-TUNE', ' assistants', '', 'x'.repeat(5000)])(
    'rejects purpose %j with 400 invalid_purpose before any storage call',
    async (purpose) => {
      const res = await upload({ filename: 'a.pdf', bytes: PDF }, { purpose });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toMatch(/invalid_purpose|missing_purpose/);
      expect(uploadFile).not.toHaveBeenCalled();
    }
  );

  it.each(['fine-tune', 'fine-tune-results', 'assistants', 'assistants_output', 'batch', 'batch_output', 'vision', 'user_data'])(
    'accepts the documented purpose %s',
    async (purpose) => {
      const res = await upload({ filename: 'a.pdf', bytes: PDF }, { purpose });
      expect(res.statusCode).toBe(200);
      expect(res.json().purpose).toBe(purpose);
    }
  );
});

describe('filename handling', () => {
  it('uploads 文件.pdf with 200 and downloads it with a valid header (no ERR_INVALID_CHAR 500)', async () => {
    const up = await upload({ filename: '文件.pdf', bytes: PDF });
    expect(up.statusCode).toBe(200);
    expect(up.json().filename).toBe('文件.pdf');

    getFileContent.mockResolvedValue({
      content: PDF,
      contentType: 'application/pdf',
      filename: '文件.pdf',
    });
    const down = await app.inject({ method: 'GET', url: '/v1/files/file-1/content' });
    expect(down.statusCode).toBe(200);
    const header = String(down.headers['content-disposition']);
    expect(() => validateHeaderValue('Content-Disposition', header)).not.toThrow();
    expect(header).toContain("filename*=UTF-8''%E6%96%87%E4%BB%B6.pdf");
    expect(header).toMatch(/^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''/);
    expect(down.headers['x-content-type-options']).toBe('nosniff');
  });

  it('keeps a non-ASCII name sent the way browsers send it (raw UTF-8 inside the quotes)', async () => {
    const up = await upload({ filename: '文件.pdf', bytes: PDF, style: 'raw' });
    expect(up.statusCode).toBe(200);
    expect(up.json().filename).toBe('文件.pdf');
    expect(uploadFile.mock.calls[0][0].filename).toBe('文件.pdf');
  });

  it('accepts a name that carries both an ASCII fallback and filename*, whichever the parser picks', async () => {
    const up = await upload({ filename: '文件.pdf', bytes: PDF, style: 'both' });
    expect(up.statusCode).toBe(200);
    const stored: string = uploadFile.mock.calls[0][0].filename;
    expect(['upload', '文件.pdf']).toContain(stored);

    getFileContent.mockResolvedValue({ content: PDF, contentType: 'application/pdf', filename: stored });
    const down = await app.inject({ method: 'GET', url: '/v1/files/file-1/content' });
    expect(down.statusCode).toBe(200);
    expect(() =>
      validateHeaderValue('Content-Disposition', String(down.headers['content-disposition']))
    ).not.toThrow();
  });

  it('uploads a name with quotes and a semicolon with 200, and the header carries exactly one name', async () => {
    const hostile = 'a";x="';
    const up = await upload({ filename: hostile, bytes: Buffer.from('plain text') });
    expect(up.statusCode).toBe(200);

    getFileContent.mockResolvedValue({
      content: Buffer.from('plain text'),
      contentType: 'application/octet-stream',
      filename: up.json().filename,
    });
    const down = await app.inject({ method: 'GET', url: '/v1/files/file-1/content' });
    expect(down.statusCode).toBe(200);
    const header = String(down.headers['content-disposition']);
    expect(() => validateHeaderValue('Content-Disposition', header)).not.toThrow();
    // Parameters of the header: the disposition type, `filename` and `filename*` — nothing else.
    const withoutQuoted = header.replace(/"[^"]*"/g, '""');
    const params = withoutQuoted.split(';').map((p) => p.trim().split('=')[0]);
    expect(params).toEqual(['attachment', 'filename', 'filename*']);
    expect(header).toContain("filename*=UTF-8''a%22%3Bx%3D%22");
  });

  it('strips paths and control characters from the stored name', async () => {
    const up = await upload({ filename: '..\\..\\etc/passwd\u0007', bytes: Buffer.from('x') });
    expect(up.statusCode).toBe(200);
    expect(uploadFile.mock.calls[0][0].filename).toBe('passwd');
  });

  it('a name that is only dots or empty becomes "file"', async () => {
    const up = await upload({ filename: '..', bytes: Buffer.from('x') });
    expect(up.statusCode).toBe(200);
    expect(uploadFile.mock.calls[0][0].filename).toBe('file');
  });

  it('a very long name is bounded to 255 bytes and keeps its extension', async () => {
    const up = await upload({ filename: `${'é'.repeat(400)}.pdf`, bytes: PDF });
    expect(up.statusCode).toBe(200);
    const stored: string = uploadFile.mock.calls[0][0].filename;
    expect(Buffer.byteLength(stored, 'utf8')).toBeLessThanOrEqual(255);
    expect(stored.endsWith('.pdf')).toBe(true);
  });
});

describe('content sniffing', () => {
  it('rejects an HTML page uploaded as .pdf', async () => {
    const res = await upload({ filename: 'report.pdf', bytes: Buffer.from('<html><script>alert(1)</script></html>') });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_file_format');
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it('rejects a PDF uploaded as .png and a binary blob uploaded as .jsonl', async () => {
    expect((await upload({ filename: 'x.png', bytes: PDF })).statusCode).toBe(400);
    expect((await upload({ filename: 'x.jsonl', bytes: Buffer.from([0x7b, 0x00, 0x01]) })).statusCode).toBe(400);
  });

  it('accepts files whose bytes match their extension', async () => {
    expect((await upload({ filename: 'x.png', bytes: PNG })).statusCode).toBe(200);
    expect((await upload({ filename: 'x.jsonl', bytes: Buffer.from('{"a":1}\n') })).statusCode).toBe(200);
    expect((await upload({ filename: 'x.bin', bytes: Buffer.from([0, 1, 2]) })).statusCode).toBe(200);
  });
});
