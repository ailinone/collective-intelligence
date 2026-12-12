// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-37 — the stored object key is built from server-generated ids only, and a
 * purpose that is not a plain slug never reaches storage.
 *
 * Before: `${organizationId}/${purpose}/${fileId}/${filename}` with the purpose
 * and the client's filename taken as sent.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { validateHeaderValue } from 'node:http';

const savedKeys: string[] = [];
const upsert = vi.fn();

vi.mock('@google-cloud/storage', () => ({
  Storage: class {
    bucket() {
      return {
        file: (key: string) => {
          savedKeys.push(key);
          return { save: async () => undefined };
        },
      };
    }
  },
}));
vi.mock('@/database/client', () => ({
  prisma: { file: { upsert: (...args: unknown[]) => upsert(...args), findFirst: vi.fn() } },
}));

import { FilesService } from '../files-service';
import {
  contentDisposition,
  isSafePurposeSlug,
  normalizeUploadFilename,
  objectKeyFor,
  sniffContent,
} from '../file-upload-policy';

const USER = { organizationId: 'org-1', userId: 'user-1', requestId: 'r' };

beforeEach(() => {
  savedKeys.length = 0;
  upsert.mockReset().mockImplementation(async (args: { create: Record<string, unknown> }) => ({
    ...args.create,
    createdAt: new Date(0),
    statusDetails: null,
  }));
  process.env.GCS_FILES_BUCKET = 'test-bucket';
});

describe('FilesService.uploadFile object key', () => {
  it('contains neither the purpose nor the filename', async () => {
    const service = new FilesService();
    await service.uploadFile({
      fileBuffer: Buffer.from('x'),
      filename: '../../secret/文件 "x".pdf',
      purpose: 'assistants',
      userContext: USER as never,
      requestId: 'r',
    });
    expect(savedKeys).toHaveLength(1);
    expect(savedKeys[0]).toMatch(/^org-1\/file-[A-Za-z0-9_-]{24}$/);
    const record = upsert.mock.calls[0][0].create;
    expect(record.gcsPath).toBe(savedKeys[0]);
    expect(record.filename).toBe('文件 "x".pdf');
  });

  it.each(['../x', 'a/b', 'UPPER', '', 'x'.repeat(65), 'a b'])('refuses purpose %j before storage', async (purpose) => {
    const service = new FilesService();
    await expect(
      service.uploadFile({
        fileBuffer: Buffer.from('x'),
        filename: 'a.txt',
        purpose,
        userContext: USER as never,
        requestId: 'r',
      })
    ).rejects.toThrow(/purpose/i);
    expect(savedKeys).toHaveLength(0);
  });

  it('keeps the internal purposes services use (batch_error, media_generation)', async () => {
    const service = new FilesService();
    for (const purpose of ['batch_error', 'media_generation']) {
      await service.uploadFile({
        fileBuffer: Buffer.from('x'),
        filename: 'out.jsonl',
        purpose,
        userContext: USER as never,
        requestId: 'r',
      });
    }
    expect(savedKeys).toHaveLength(2);
  });
});

describe('file-upload-policy', () => {
  it('objectKeyFor only joins ids', () => {
    expect(objectKeyFor('org-1', 'file-1')).toBe('org-1/file-1');
  });

  it('isSafePurposeSlug', () => {
    expect(isSafePurposeSlug('batch_output')).toBe(true);
    expect(isSafePurposeSlug('fine-tune')).toBe(true);
    expect(isSafePurposeSlug('a/b')).toBe(false);
    expect(isSafePurposeSlug(undefined)).toBe(false);
  });

  it('normalizeUploadFilename keeps legal characters and drops the dangerous ones', () => {
    expect(normalizeUploadFilename('文件.pdf')).toBe('文件.pdf');
    expect(normalizeUploadFilename('a";x="')).toBe('a";x="');
    expect(normalizeUploadFilename('C:\\Users\\me\\report.pdf')).toBe('report.pdf');
    expect(normalizeUploadFilename('a\r\nb\u0000c\u202e.exe')).toBe('abc.exe');
    expect(normalizeUploadFilename('  spaced   out  .txt ')).toBe('spaced out .txt');
    expect(normalizeUploadFilename(undefined)).toBe('file');
    expect(normalizeUploadFilename('...')).toBe('file');
  });

  it.each([
    '文件.pdf',
    'a";x="',
    "o'brien (final)*.pdf",
    'ünïcødé 100%.txt',
    'line\nbreak.txt',
    '\u{1F600}.png',
    'x'.repeat(300),
  ])('contentDisposition(%j) is always a valid header value with exactly two name parameters', (name) => {
    const header = contentDisposition(name);
    expect(() => validateHeaderValue('Content-Disposition', header)).not.toThrow();
    expect(header).toMatch(/^attachment; filename="[\x20-\x7e]*"; filename\*=UTF-8''[A-Za-z0-9%._~-]+$/);
    // The quoted fallback never contains a quote, backslash, percent or semicolon of its own.
    const fallback = /filename="([^"]*)"/.exec(header)![1];
    expect(fallback).not.toMatch(/[\\%;]/);
  });

  it('sniffContent recognises the formats the extensions promise', () => {
    expect(sniffContent(Buffer.from('%PDF-1.7'))).toBe('pdf');
    expect(sniffContent(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpeg');
    expect(sniffContent(Buffer.from('GIF89a'))).toBe('gif');
    expect(sniffContent(Buffer.from('RIFF\u0000\u0000\u0000\u0000WEBPVP8 '))).toBe('webp');
    expect(sniffContent(Buffer.from('RIFF\u0000\u0000\u0000\u0000WAVEfmt '))).toBe('wav');
    expect(sniffContent(Buffer.from('OggS'))).toBe('ogg');
    expect(sniffContent(Buffer.from('ID3\u0004'))).toBe('mp3');
    expect(sniffContent(Buffer.from('\u0000\u0000\u0000\u0018ftypmp42'))).toBe('mp4');
    expect(sniffContent(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))).toBe('webm');
    expect(sniffContent(Buffer.from('hello'))).toBeNull();
  });
});
