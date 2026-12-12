// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Synthetic audio fixtures for the turn-taking tests: 24 kHz mono PCM16 with a
 * voiced signal (harmonics with a syllable-rate envelope, about -20 dBFS),
 * pauses inside an utterance, and a background noise bed (about -55 dBFS).
 * Seeded, so every run produces the same samples. This is NOT speech: it
 * exercises the acoustic decisions, not a recognizer.
 */

export const SAMPLE_RATE = 24_000;

export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Segment {
  kind: 'speech' | 'silence';
  ms: number;
}

/** PCM16 of the segments, with noise everywhere and voice in the speech segments. */
export function render(segments: Segment[], rand: () => number, noiseDb = -55): Buffer {
  const total = segments.reduce((sum, s) => sum + Math.round((s.ms * SAMPLE_RATE) / 1000), 0);
  const out = Buffer.alloc(total * 2);
  const noiseAmp = 32768 * 10 ** (noiseDb / 20) * Math.SQRT2;
  const pitch = 110 + rand() * 120;
  let index = 0;
  for (const segment of segments) {
    const n = Math.round((segment.ms * SAMPLE_RATE) / 1000);
    for (let i = 0; i < n; i += 1) {
      const t = index / SAMPLE_RATE;
      let sample = (rand() * 2 - 1) * noiseAmp;
      if (segment.kind === 'speech') {
        const envelope = 0.55 + 0.45 * Math.sin(2 * Math.PI * 4.5 * t);
        const voice =
          Math.sin(2 * Math.PI * pitch * t) +
          0.5 * Math.sin(2 * Math.PI * 2 * pitch * t) +
          0.25 * Math.sin(2 * Math.PI * 3 * pitch * t);
        sample += 32768 * 0.1 * envelope * voice;
      }
      out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sample))), index * 2);
      index += 1;
    }
  }
  return out;
}

/** Split PCM into packets of `ms`, as a client streams them. */
export function packets(pcm: Buffer, ms = 40): Buffer[] {
  const size = Math.round((SAMPLE_RATE * ms) / 1000) * 2;
  const out: Buffer[] = [];
  for (let i = 0; i < pcm.length; i += size) out.push(pcm.subarray(i, i + size));
  return out;
}

export interface Utterance {
  segments: Segment[];
  /** Audio time where the last speech segment ends. */
  speechEndMs: number;
  /** The transcript the fake speech-to-text returns for it. */
  transcript: string;
}

/**
 * An utterance of 2 to 4 phrases (300 to 1400 ms each) separated by pauses of
 * 120 to 320 ms (shorter than the commit silence), preceded by 300 ms of room
 * noise and followed by 2 s of it.
 */
export function utterance(rand: () => number, complete: boolean): Utterance {
  const segments: Segment[] = [{ kind: 'silence', ms: 300 }];
  const phrases = 2 + Math.floor(rand() * 3);
  let at = 300;
  for (let p = 0; p < phrases; p += 1) {
    const speech = 300 + Math.round(rand() * 1100);
    segments.push({ kind: 'speech', ms: speech });
    at += speech;
    if (p < phrases - 1) {
      const pause = 120 + Math.round(rand() * 200);
      segments.push({ kind: 'silence', ms: pause });
      at += pause;
    }
  }
  const speechEndMs = at;
  segments.push({ kind: 'silence', ms: 2_000 });
  return {
    segments,
    speechEndMs,
    transcript: complete
      ? 'I would like to book a table for two.'
      : 'I would like to book a table for',
  };
}
