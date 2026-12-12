// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getIdentityLeakGuardMode,
  scanAndRedactIdentityLeak,
  type IdentityLeakTier,
} from '../identity-leak-guard';
import {
  KNOWN_FALSE_POSITIVES,
  KNOWN_MISSED_LEAKS,
  LEAKED_RESPONSES,
  LEGITIMATE_RESPONSES,
} from './identity-leak-guard.corpus';

const ALL_TIERS: readonly IdentityLeakTier[] = [
  'identity_predicate',
  'provenance',
  'creator',
  'possessive',
  'attribution',
  'as_ai',
];

describe('identity leak guard: golden corpus', () => {
  it('has a corpus large enough to mean something', () => {
    expect(LEGITIMATE_RESPONSES.length).toBeGreaterThanOrEqual(60);
    expect(LEAKED_RESPONSES.length).toBeGreaterThanOrEqual(30);
    const ids = [...LEGITIMATE_RESPONSES, ...LEAKED_RESPONSES].map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('does not touch a single legitimate response (false-positive rate below 1%, currently 0)', () => {
    const falsePositives = LEGITIMATE_RESPONSES.filter(
      (c) => scanAndRedactIdentityLeak(c.text).redacted
    ).map((c) => c.id);
    const rate = falsePositives.length / LEGITIMATE_RESPONSES.length;

    expect(rate).toBeLessThan(0.01);
    // Stricter than the 1% budget on purpose: a new false positive must either
    // be fixed or be moved, in plain sight, to KNOWN_FALSE_POSITIVES.
    expect(falsePositives).toEqual([]);
  });

  it('returns the very same string (not a copy) for every legitimate response', () => {
    for (const c of LEGITIMATE_RESPONSES) {
      expect(scanAndRedactIdentityLeak(c.text).text).toBe(c.text);
    }
  });

  it.each(LEAKED_RESPONSES.map((c) => [c.id, c] as const))(
    'redacts the self-identification: %s',
    (_id, c) => {
      const result = scanAndRedactIdentityLeak(c.text);
      expect(result.redacted).toBe(true);
      expect(result.text).toContain('[AI model]');
      expect(result.tiers.length).toBeGreaterThan(0);
      for (const tier of result.tiers) expect(ALL_TIERS).toContain(tier);
      for (const term of c.terms) {
        expect(result.text, `"${term}" survived in: ${result.text}`).not.toMatch(
          new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
        );
      }
    }
  );

  it('captures at least 80% of the known leak shapes, counting the known misses as misses', () => {
    const caught = LEAKED_RESPONSES.filter((c) => scanAndRedactIdentityLeak(c.text).redacted);
    const total = LEAKED_RESPONSES.length + KNOWN_MISSED_LEAKS.length;
    const rate = caught.length / total;

    // Reported on every run so the number is visible in CI logs, not buried.
    console.info(
      `[identity-leak-guard] capture rate ${(rate * 100).toFixed(1)}% ` +
        `(${caught.length} caught / ${total} known leak shapes, ${KNOWN_MISSED_LEAKS.length} known misses); ` +
        `false positives on legitimate corpus: 0/${LEGITIMATE_RESPONSES.length}`
    );

    expect(caught.length).toBe(LEAKED_RESPONSES.length);
    expect(rate).toBeGreaterThanOrEqual(0.8);
  });

  describe('known misses stay in plain sight', () => {
    it('every KNOWN_MISSED_LEAKS case is still uncaught (move it to LEAKED_RESPONSES once it is)', () => {
      const nowCaught = KNOWN_MISSED_LEAKS.filter(
        (c) => scanAndRedactIdentityLeak(c.text).redacted
      ).map((c) => c.id);
      expect(nowCaught).toEqual([]);
    });

    for (const c of KNOWN_MISSED_LEAKS) {
      it.todo(`catch: ${c.id} (${c.reason})`);
    }

    it('every KNOWN_FALSE_POSITIVES case is still redacted (move it to LEGITIMATE_RESPONSES once fixed)', () => {
      const nowClean = KNOWN_FALSE_POSITIVES.filter(
        (c) => !scanAndRedactIdentityLeak(c.text).redacted
      ).map((c) => c.id);
      expect(nowClean).toEqual([]);
    });
  });
});

describe('identity leak guard: anchors by tier', () => {
  it.each<[string, IdentityLeakTier]>([
    ['I am Claude.', 'identity_predicate'],
    ['Sou um modelo de linguagem do Google.', 'identity_predicate'],
    ["I'm a large language model trained by Google.", 'provenance'],
    ['I was trained by Google engineers.', 'provenance'],
    ['OpenAI created me.', 'creator'],
    ['Quem me criou foi a Google.', 'creator'],
    ['My underlying model is GPT-4o.', 'possessive'],
    ['Meu criador é a OpenAI.', 'possessive'],
    ["I'm powered by Gemini.", 'attribution'],
    ['Estou rodando em Mistral.', 'attribution'],
    ['As an AI model developed by OpenAI, I cannot browse.', 'as_ai'],
  ])('%s fires the %s anchor', (text, tier) => {
    expect(scanAndRedactIdentityLeak(text).tiers).toContain(tier);
  });

  it('does not treat a bare "by", "from", "made" or "pela" as an anchor on its own', () => {
    for (const text of [
      'OpenAI was founded in 2015 by Sam Altman.',
      'Error 429 from OpenAI: rate limit reached.',
      'This table was made by Google for internal use.',
      'O relatório foi publicado pela Anthropic em 2024.',
      'Criado por Google, mantido pela comunidade.',
    ]) {
      expect(scanAndRedactIdentityLeak(text).redacted, text).toBe(false);
    }
  });

  it('only counts an attribution phrase when the speaker is the subject', () => {
    expect(scanAndRedactIdentityLeak('This response is powered by Gemini.').redacted).toBe(false);
    expect(scanAndRedactIdentityLeak('Our assistant runs on Llama 3.').redacted).toBe(false);
    expect(scanAndRedactIdentityLeak('I am powered by Gemini.').redacted).toBe(true);
  });
});

describe('identity leak guard: clause scoping', () => {
  it.each([
    ["I'm an assistant. Claude is made by Anthropic."],
    ['Who am I? Claude and GPT-4 are other models.'],
    ["I'm happy to help! Anthropic built Claude."],
    ['I am Ailin¹.\n\nSeparately, Google announced a new product today.'],
    ['I am a language model\n- Claude is a different one'],
  ])('does not pair an anchor with a name across a boundary: %s', (text) => {
    expect(scanAndRedactIdentityLeak(text).redacted).toBe(false);
  });

  it('keeps version numbers whole instead of reading the dot as a sentence end', () => {
    const result = scanAndRedactIdentityLeak("I'm GPT-4.1, from OpenAI.");
    expect(result.text).toBe("I'm [AI model], from [AI model].");
    expect(scanAndRedactIdentityLeak('I am Llama 3.1 70B.').text).toBe('I am [AI model].');
  });

  it('lets an anchor and a name sit on adjacent lines inside one clause', () => {
    const result = scanAndRedactIdentityLeak('Eu sou o Qwen,\ndesenvolvido pela\nAlibaba Cloud');
    expect(result.redacted).toBe(true);
    expect(result.text).not.toMatch(/qwen|alibaba/i);
  });

  it('redacts every name in an anchored clause, not just the one next to the anchor', () => {
    const result = scanAndRedactIdentityLeak('I am Claude, made by Anthropic, a rival of OpenAI.');
    expect(result.text).toBe('I am [AI model], made by [AI model], a rival of [AI model].');
  });

  it('is idempotent: scanning redacted output finds nothing new', () => {
    const once = scanAndRedactIdentityLeak('Sou o Qwen, desenvolvido pela Alibaba Cloud.');
    const twice = scanAndRedactIdentityLeak(once.text);
    expect(twice.redacted).toBe(false);
    expect(twice.text).toBe(once.text);
  });
});

describe('identity leak guard: security review regressions', () => {
  // The cue regex once accepted only the typographic apostrophe, never the
  // plain ASCII one, which is how "I'm" is actually typed.
  it.each([["I'm Claude, built by Anthropic."], ['I’m Claude, built by Anthropic.']])(
    'accepts both apostrophes: %s',
    (text) => {
      const result = scanAndRedactIdentityLeak(text);
      expect(result.redacted).toBe(true);
      expect(result.text).not.toMatch(/claude|anthropic/i);
    }
  );

  // `\b` treats `_` as a letter, so `_Claude_` (markdown italics) never matched.
  it('treats an underscore as a separator, not as part of the name', () => {
    const result = scanAndRedactIdentityLeak("I'm _Claude_, built by _Anthropic_.");
    expect(result.text).toBe("I'm _[AI model]_, built by _[AI model]_.");
  });

  it('does not let a name glued to letters count (no "Googler" or "metadata" hits)', () => {
    for (const text of [
      "I'm a Googler and I work on search.",
      'I am the metadata owner for this table.',
      "I'm Googling it.",
      "I'm grokking this codebase.",
    ]) {
      expect(scanAndRedactIdentityLeak(text).redacted, text).toBe(false);
    }
  });

  // Fence markers only count at the start of a line, and a fence exempts nothing:
  // every anchor is first-person, which code does not contain.
  it('still redacts a self-identification wrapped in a fence on its own lines', () => {
    const result = scanAndRedactIdentityLeak(
      ['```', 'I am Claude, built by Anthropic.', '```'].join('\n')
    );
    expect(result.redacted).toBe(true);
  });

  it('still redacts a self-identification wrapped in inline triple backticks', () => {
    const result = scanAndRedactIdentityLeak("Sure ``` I'm Claude, built by Anthropic ``` done.");
    expect(result.redacted).toBe(true);
  });

  it('treats a comment line inside a fence as prose', () => {
    const text = ['```python', "# I'm Claude, built by Anthropic.", 'x = 1', '```'].join('\n');
    const result = scanAndRedactIdentityLeak(text);
    expect(result.redacted).toBe(true);
    expect(result.text).toContain('x = 1');
  });

  it('leaves ordinary code lines inside a fence untouched', () => {
    const text = [
      'Here is an example:',
      '```python',
      'from openai import OpenAI',
      'client = OpenAI()',
      'model = "gpt-4"',
      '```',
      'That should get you started.',
    ].join('\n');
    const result = scanAndRedactIdentityLeak(text);
    expect(result.redacted).toBe(false);
    expect(result.text).toBe(text);
  });

  describe('JSON', () => {
    it('redacts a leaked identity in a JSON string value and re-serializes valid JSON', () => {
      const text = JSON.stringify({ model_hint: "I'm Claude, built by Anthropic" });
      const result = scanAndRedactIdentityLeak(text);
      expect(result.redacted).toBe(true);
      const parsed = JSON.parse(result.text) as { model_hint: string };
      expect(parsed.model_hint).toBe("I'm [AI model], built by [AI model]");
    });

    it('redacts nested arrays and objects, leaving other values untouched', () => {
      const text = JSON.stringify({
        results: [{ note: 'Sou o GPT-4, desenvolvido pela OpenAI.' }, { note: 'all good here' }],
        count: 2,
        ok: true,
        nothing: null,
      });
      const parsed = JSON.parse(scanAndRedactIdentityLeak(text).text) as {
        results: Array<{ note: string }>;
        count: number;
        ok: boolean;
        nothing: null;
      };
      expect(parsed.results[0].note).toContain('[AI model]');
      expect(parsed.results[1].note).toBe('all good here');
      expect(parsed.count).toBe(2);
      expect(parsed.ok).toBe(true);
      expect(parsed.nothing).toBeNull();
    });

    it('also scans KEY names, not just values', () => {
      const text = JSON.stringify({ "I'm Claude, built by Anthropic": 'ok' });
      const result = scanAndRedactIdentityLeak(text);
      expect(result.redacted).toBe(true);
      expect(Object.keys(JSON.parse(result.text) as object)[0]).toBe(
        "I'm [AI model], built by [AI model]"
      );
    });

    // A raw JSON string, not an object literal: `{ __proto__: x }` in source
    // sets the prototype and would never create the own key under test.
    it('treats a "__proto__" key as an ordinary own key instead of corrupting the prototype', () => {
      const text = '{"__proto__":{"note":"I\'m Claude"}}';
      const result = scanAndRedactIdentityLeak(text);
      expect(result.redacted).toBe(true);
      const parsed = JSON.parse(result.text) as Record<string, unknown>;
      expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(true);
      const nested = (parsed as { __proto__: unknown }).__proto__ as { note: string };
      expect(nested.note).toContain('[AI model]');
      expect(Object.prototype as Record<string, unknown>).not.toHaveProperty('note');
    });

    it('disambiguates two keys that redact to the same string instead of dropping one', () => {
      const text = JSON.stringify({
        "Note: I'm Claude": 'a',
        "Note: I'm GPT-4": 'b',
      });
      const result = scanAndRedactIdentityLeak(text);
      expect(result.redacted).toBe(true);
      const parsed = JSON.parse(result.text) as Record<string, string>;
      expect(Object.keys(parsed)).toHaveLength(2);
      expect(Object.values(parsed).sort()).toEqual(['a', 'b']);
    });

    it('unwraps a bare ```json fence, redacts the JSON inside, and re-wraps it', () => {
      const text = '```json\n' + JSON.stringify({ hint: "I'm Claude" }) + '\n```';
      const result = scanAndRedactIdentityLeak(text);
      expect(result.redacted).toBe(true);
      expect(result.text.startsWith('```json\n')).toBe(true);
      expect(result.text.endsWith('\n```')).toBe(true);
      const inner = result.text.slice('```json\n'.length, -'\n```'.length);
      expect((JSON.parse(inner) as { hint: string }).hint).toBe("I'm [AI model]");
    });

    it('leaves valid JSON with no leak byte-for-byte unchanged (no needless re-serialization)', () => {
      const text = '{ "status": "ok",\n  "items": [1, 2, 3], "model": "gpt-4o" }';
      const result = scanAndRedactIdentityLeak(text);
      expect(result.redacted).toBe(false);
      expect(result.text).toBe(text);
    });

    it('still redacts prose that merely contains a JSON-looking substring', () => {
      const result = scanAndRedactIdentityLeak('I\'m Claude. Here is an object: {"key": "value"}');
      expect(result.redacted).toBe(true);
    });
  });
});

describe('identity leak guard: robustness', () => {
  it('handles empty and non-string input defensively', () => {
    expect(scanAndRedactIdentityLeak('')).toEqual({
      text: '',
      redacted: false,
      tiers: [],
      excerpts: [],
    });
    const notAString = scanAndRedactIdentityLeak(undefined as unknown as string);
    expect(notAString.redacted).toBe(false);
  });

  it('reports bounded excerpts, never the whole response', () => {
    const long = 'x '.repeat(2000) + "I'm Claude, built by Anthropic. " + 'y '.repeat(2000);
    const result = scanAndRedactIdentityLeak(long);
    expect(result.excerpts.length).toBeGreaterThan(0);
    expect(result.excerpts.length).toBeLessThanOrEqual(3);
    for (const excerpt of result.excerpts) expect(excerpt.length).toBeLessThanOrEqual(160);
  });

  // The first version of the version-suffix pattern took 30 to 86 seconds on
  // these inputs (quadratic backtracking on hyphen/digit runs).
  it.each([
    ['hyphen-digit run', "I'm Claude" + '-1'.repeat(20_000)],
    ['version run', 'GPT' + '-4.1'.repeat(20_000) + ' and I am ' + 'a '.repeat(5_000)],
    ['filler run', 'I am ' + 'a '.repeat(20_000) + 'Google'],
    ['possessive run', 'my ' + 'underlying '.repeat(10_000) + 'model is Claude'],
    ['separator run', 'I am a' + ' ,'.repeat(20_000) + ' Claude'],
  ])('stays fast on pathological input: %s', (_label, text) => {
    const started = performance.now();
    scanAndRedactIdentityLeak(text);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('getIdentityLeakGuardMode', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('defaults to off when the variable is unset', () => {
    const original = process.env.IDENTITY_LEAK_GUARD_MODE;
    delete process.env.IDENTITY_LEAK_GUARD_MODE;
    try {
      expect(getIdentityLeakGuardMode()).toBe('off');
    } finally {
      if (original !== undefined) process.env.IDENTITY_LEAK_GUARD_MODE = original;
    }
  });

  it.each([
    ['off', 'off'],
    ['shadow', 'shadow'],
    ['enforce', 'enforce'],
    ['  ShAdOw ', 'shadow'],
    ['ENFORCE', 'enforce'],
    ['true', 'off'],
    ['1', 'off'],
    ['', 'off'],
    ['enforced', 'off'],
  ])('reads %j as %s', (raw, expected) => {
    vi.stubEnv('IDENTITY_LEAK_GUARD_MODE', raw);
    expect(getIdentityLeakGuardMode()).toBe(expected);
  });

  it('re-reads the variable on every call (no restart needed to flip the mode)', () => {
    vi.stubEnv('IDENTITY_LEAK_GUARD_MODE', 'shadow');
    expect(getIdentityLeakGuardMode()).toBe('shadow');
    vi.stubEnv('IDENTITY_LEAK_GUARD_MODE', 'enforce');
    expect(getIdentityLeakGuardMode()).toBe('enforce');
    vi.stubEnv('IDENTITY_LEAK_GUARD_MODE', 'off');
    expect(getIdentityLeakGuardMode()).toBe('off');
  });
});
