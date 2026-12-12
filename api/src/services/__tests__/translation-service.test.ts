// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-29: translation never comes back truncated, blank, reordered or as its own
 * source text, and the language pair and the input size are checked first.
 *
 * The sidecar is replaced by a fake that behaves like the real one where it
 * matters here: it reads at most 256 tokens of a text (a token is a word in
 * this fake) and flags it. No network is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TranslationError,
  TranslationService,
  resolveLanguage,
  translationErrorStatus,
} from '../translation-service';

const NLLB = 'http://localhost:8087';
const LLM = 'http://localhost:11434';
const SIDECAR_MAX_TOKENS = 256;

interface SidecarCall {
  path: string;
  texts: string[];
  source: string;
  target: string;
}

interface SidecarOptions {
  translate?: (text: string, source: string, target: string) => string;
  /** Answer every text with this (blank) translation. */
  blank?: boolean;
  /** Reply with an HTTP error. */
  status?: number;
  /** Report `truncated: true` for every text. */
  alwaysTruncated?: boolean;
  /** Drop the last result of a batch answer. */
  shortBatch?: boolean;
}

function installSidecar(options: SidecarOptions = {}): { calls: SidecarCall[] } {
  const calls: SidecarCall[] = [];
  const translate = options.translate ?? ((t: string) => t.toUpperCase());

  const run = (text: string, source: string, target: string) => {
    const words = text.split(/\s+/).filter(Boolean);
    const cut = words.length > SIDECAR_MAX_TOKENS;
    const kept = cut ? words.slice(0, SIDECAR_MAX_TOKENS).join(' ') : text;
    return {
      text,
      translated_text: options.blank ? '' : translate(kept, source, target),
      truncated: options.alwaysTruncated === true || cut,
    };
  };

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { body?: string }) => {
      const path = new URL(url).pathname;
      if (!path.startsWith('/v1/translations')) {
        return new Response('{}', { status: 404 });
      }
      const body = JSON.parse(init?.body ?? '{}') as {
        text?: string;
        texts?: string[];
        source_lang: string;
        target_lang: string;
      };
      const texts = body.texts ?? [body.text ?? ''];
      calls.push({ path, texts, source: body.source_lang, target: body.target_lang });
      if (options.status) return new Response('boom', { status: options.status });
      const results = texts.map((t) => run(t, body.source_lang, body.target_lang));
      if (path.endsWith('/batch')) {
        const out = options.shortBatch ? results.slice(0, -1) : results;
        return Response.json({ results: out, latency_ms: 1 });
      }
      return Response.json({ ...results[0], source_lang: body.source_lang, latency_ms: 1 });
    })
  );
  return { calls };
}

function service(llm = false): TranslationService {
  return new TranslationService({ nllbUrl: NLLB, llmFallbackUrl: llm ? LLM : undefined });
}

function sentences(n: number, seed: string): string {
  return Array.from(
    { length: n },
    (_, i) => `${seed} sentence number ${i + 1} says something specific about topic ${i % 7}.`
  ).join(' ');
}

async function rejection(promise: Promise<unknown>): Promise<TranslationError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(TranslationError);
    return error as TranslationError;
  }
  throw new Error('expected the translation to be rejected');
}

describe('TranslationService', () => {
  beforeEach(() => {
    vi.stubEnv('OLLAMA_URL', '');
    vi.stubEnv('TRANSLATION_MAX_TEXT_CHARS', '');
    vi.stubEnv('TRANSLATION_MAX_BATCH_CHARS', '');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  describe('long text', () => {
    // The fake reads at most 256 words. Sent whole, these texts would come back cut.
    const pairs: Array<[string, string, string]> = [
      ['en', 'pt', sentences(80, 'English')],
      ['pt', 'es', sentences(80, 'Portuguese')],
      ['ja', 'en', '日本語のとても長い文章がここにあります。'.repeat(260)],
    ];

    it.each(pairs)(
      'translates 5.000+ characters %s -> %s in full, in order, within the length band',
      async (src, tgt, text) => {
        expect(text.length).toBeGreaterThanOrEqual(5000);
        const { calls } = installSidecar();
        const result = await service().translateText(text, src, tgt);

        // Every request stays below what the engine reads; nothing was cut.
        expect(calls.length).toBeGreaterThan(0);
        for (const call of calls) {
          for (const sent of call.texts) expect(sent.length).toBeLessThanOrEqual(200);
        }
        expect(
          calls
            .flatMap((c) => c.texts)
            .join('')
            .replace(/\s/g, '')
        ).toBe(text.replace(/\s/g, ''));
        const ratio = result.translatedText.length / text.length;
        expect(ratio).toBeGreaterThanOrEqual(0.6);
        expect(ratio).toBeLessThanOrEqual(1.6);
        expect(result.translatedText).toBe(text.toUpperCase());
        expect(result.segments).toBeGreaterThan(1);
      }
    );

    it('preserves line breaks, blank lines and code fences', async () => {
      installSidecar();
      const text = 'Title line\n\nFirst paragraph.\n```js\nconst keep = 1;\n```\nLast one.\r\n';
      const result = await service().translateText(text, 'en', 'pt');
      expect(result.translatedText).toBe(
        'TITLE LINE\n\nFIRST PARAGRAPH.\n```js\nconst keep = 1;\n```\nLAST ONE.\r\n'
      );
    });

    it('would have lost text without segmentation (the fake engine really cuts)', async () => {
      installSidecar();
      const text = sentences(60, 'English');
      const res = (await fetch(`${NLLB}/v1/translations`, {
        method: 'POST',
        body: JSON.stringify({ text, source_lang: 'en', target_lang: 'pt' }),
      }).then((r) => r.json())) as { translated_text: string; truncated: boolean };
      expect(res.truncated).toBe(true);
      expect(res.translated_text.length).toBeLessThan(text.length);
    });
  });

  describe('sidecar authentication (R1-42)', () => {
    const headerOf = (call: unknown[]): string | undefined => {
      const init = call[1] as { headers?: Record<string, string> } | undefined;
      return init?.headers?.Authorization;
    };

    it('sends LOCAL_NLLB_TOKEN as a bearer token on translation calls', async () => {
      const value = ['sidecar', 'test', 'value'].join('-');
      vi.stubEnv('LOCAL_NLLB_TOKEN', value);
      installSidecar();
      const result = await service().translateText('Good morning.', 'en', 'pt');
      expect(result.translatedText).toBe('GOOD MORNING.');
      const calls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(headerOf(call)).toBe(`Bearer ${value}`);
    });

    it('sends no Authorization header when no token is configured', async () => {
      vi.stubEnv('LOCAL_NLLB_TOKEN', '');
      installSidecar();
      await service().translateText('Good morning.', 'en', 'pt');
      const calls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(headerOf(call)).toBeUndefined();
    });
  });

  describe('blank and cut-off answers are errors', () => {
    it('a blank NLLB answer is a 502 empty_translation, not the source text', async () => {
      installSidecar({ blank: true });
      const error = await rejection(service().translateText('Good morning.', 'en', 'pt'));
      expect(error.code).toBe('empty_translation');
      expect(translationErrorStatus(error.code)).toBe(502);
    });

    it('a text the engine reports as cut short is a 502 truncated_translation', async () => {
      installSidecar({ alwaysTruncated: true });
      const error = await rejection(service().translateText('Good morning.', 'en', 'pt'));
      expect(error.code).toBe('truncated_translation');
      expect(translationErrorStatus(error.code)).toBe(502);
    });

    it('a batch answer with the wrong number of results is not accepted', async () => {
      installSidecar({ shortBatch: true });
      const error = await rejection(
        service().translateBatch(['Good morning.', 'Good night.'], 'en', 'pt')
      );
      expect(error.code).toBe('translation_unavailable');
    });

    it('an empty NLLB answer falls through to the LLM, whose answer is what is returned', async () => {
      installSidecar({ blank: true });
      const llm = vi.fn(async () =>
        Response.json({
          choices: [{ message: { content: 'Bom dia.' }, finish_reason: 'stop' }],
          model: 'llm-x',
        })
      );
      const nllbFetch = fetch as unknown as ReturnType<typeof vi.fn>;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: unknown) =>
          url.startsWith(LLM) ? llm() : nllbFetch(url, init)
        )
      );
      const result = await service(true).translateText('Good morning.', 'en', 'pt');
      expect(result.translatedText).toBe('Bom dia.');
      expect(result.model).toBe('llm-x');
    });

    it('an LLM answer cut by max_tokens is truncated_translation', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) =>
          url.startsWith(LLM)
            ? Response.json({ choices: [{ message: { content: 'Bom' }, finish_reason: 'length' }] })
            : new Response('down', { status: 503 })
        )
      );
      const error = await rejection(service(true).translateText('Good morning.', 'en', 'pt'));
      expect(error.code).toBe('truncated_translation');
    });

    it('a blank LLM answer is empty_translation, not the source text', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) =>
          url.startsWith(LLM)
            ? Response.json({ choices: [{ message: { content: '  ' }, finish_reason: 'stop' }] })
            : new Response('down', { status: 503 })
        )
      );
      const error = await rejection(service(true).translateText('Good morning.', 'en', 'pt'));
      expect(error.code).toBe('empty_translation');
    });

    it('with every engine down the answer is translation_unavailable (503)', async () => {
      installSidecar({ status: 500 });
      const error = await rejection(service().translateText('Good morning.', 'en', 'pt'));
      expect(error.code).toBe('translation_unavailable');
      expect(translationErrorStatus(error.code)).toBe(503);
    });
  });

  describe('languages', () => {
    it('sends the source and target the caller asked for, region tags reduced to the language', async () => {
      const { calls } = installSidecar();
      await service().translateText('Good morning.', 'en-US', 'pt-BR');
      expect(calls[0]).toMatchObject({ source: 'en', target: 'pt' });
    });

    it('rejects an unsupported target or source language before any engine runs', async () => {
      const { calls } = installSidecar();
      const target = await rejection(service().translateText('Hi.', 'en', 'xx'));
      const source = await rejection(service().translateText('Hi.', 'qq', 'pt'));
      expect(target.code).toBe('invalid_language');
      expect(source.code).toBe('invalid_language');
      expect(translationErrorStatus('invalid_language')).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it('does not assume English when the source is omitted: without an LLM it is a 400', async () => {
      const { calls } = installSidecar();
      const error = await rejection(service().translateText('Bom dia.', '', 'en'));
      expect(error.code).toBe('source_language_required');
      expect(translationErrorStatus(error.code)).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it('with an LLM configured an omitted source is detected by the LLM, never sent to NLLB as English', async () => {
      const seen: unknown[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: { body?: string }) => {
          seen.push({ url, body: JSON.parse(init?.body ?? '{}') });
          return Response.json({
            choices: [{ message: { content: 'Good morning.' }, finish_reason: 'stop' }],
          });
        })
      );
      const result = await service(true).translateText('Bom dia.', 'auto', 'en');
      expect(result.translatedText).toBe('Good morning.');
      expect(result.sourceLang).toBe('auto');
      expect(seen).toHaveLength(1);
      const call = seen[0] as { url: string; body: { messages: Array<{ content: string }> } };
      expect(call.url.startsWith(LLM)).toBe(true);
      expect(call.body.messages[0].content).toMatch(/detect the source language/i);
    });

    it('same source and target is answered without calling an engine', async () => {
      const { calls } = installSidecar();
      const result = await service().translateText('Bom dia.', 'pt-BR', 'pt');
      expect(result.translatedText).toBe('Bom dia.');
      expect(result.model).toBe('passthrough');
      expect(calls).toHaveLength(0);
    });

    it('resolves Traditional Chinese and Flores codes', () => {
      expect(resolveLanguage('zh-TW', 'target')).toMatchObject({ flores: 'zho_Hant' });
      expect(resolveLanguage('zh', 'target')).toMatchObject({ flores: 'zho_Hans' });
      expect(resolveLanguage('eng_Latn', 'source')).toMatchObject({ code: 'eng_Latn' });
      expect(resolveLanguage('', 'source')).toBeNull();
      expect(() => resolveLanguage('', 'target')).toThrow(TranslationError);
    });
  });

  describe('size and fan-out', () => {
    it('refuses a text above the limit (413) before calling an engine', async () => {
      vi.stubEnv('TRANSLATION_MAX_TEXT_CHARS', '1000');
      const { calls } = installSidecar();
      const ok = await service().translateText('a'.repeat(1000), 'en', 'pt');
      expect(ok.translatedText).toBe('A'.repeat(1000));
      const error = await rejection(service().translateText('a'.repeat(1001), 'en', 'pt'));
      expect(error.code).toBe('text_too_long');
      expect(translationErrorStatus(error.code)).toBe(413);
      expect(calls.length).toBeGreaterThan(0);
      const before = calls.length;
      await rejection(service().translateText('a'.repeat(1001), 'en', 'pt'));
      expect(calls).toHaveLength(before);
    });

    it('refuses a batch above the total limit', async () => {
      vi.stubEnv('TRANSLATION_MAX_BATCH_CHARS', '100');
      installSidecar();
      const error = await rejection(
        service().translateBatch(['a'.repeat(60), 'b'.repeat(60)], 'en', 'pt')
      );
      expect(error.code).toBe('text_too_long');
    });

    it('translates a batch keeping each text in its own slot and in order', async () => {
      const { calls } = installSidecar();
      const texts = ['First text.', sentences(30, 'Long'), '', 'Last text.'];
      const results = await service().translateBatch(texts, 'en', 'pt');
      expect(results.map((r) => r.translatedText)).toEqual(texts.map((t) => t.toUpperCase()));
      // One request per group of segments, not one per text.
      expect(calls.length).toBeLessThan(texts.length + 4);
    });

    it('sends the segments of one text with bounded fan-out to the LLM', async () => {
      let inFlight = 0;
      let peak = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (!url.startsWith(LLM)) return new Response('down', { status: 503 });
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise((r) => setTimeout(r, 5));
          inFlight -= 1;
          return Response.json({
            choices: [{ message: { content: 'ok.' }, finish_reason: 'stop' }],
          });
        })
      );
      vi.stubEnv('TRANSLATION_LLM_SEGMENT_CHARS', '100');
      const result = await service(true).translateText(sentences(40, 'Long'), 'en', 'pt');
      expect(result.segments).toBeGreaterThan(10);
      expect(peak).toBeLessThanOrEqual(3);
    });
  });
});
