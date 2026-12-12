// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Acoustic voice-activity detection, frame by frame (R3-17).
 *
 * The composite realtime session used to decide "the user stopped talking"
 * from the wall-clock time since the last audio PACKET. A client that streams
 * continuously (silence included, as every browser capture does) never stops
 * sending packets, so the turn only ended at the 15 s buffer cap. This
 * detector reads the audio itself: 16-bit little-endian mono PCM, cut into
 * fixed frames (20 ms by default), each classified as voiced or not by its
 * energy against an adaptive noise floor.
 *
 *   voiced     frame RMS (dBFS) above max(minSpeechDb, noiseFloor + marginDb);
 *   onset      `startFrames` consecutive voiced frames (60 ms by default), dated
 *              at the FIRST of them, so a cough-length click does not start speech;
 *   noise      the floor is the quietest frame of the last `noiseWindowMs`
 *              (minimum statistics, capped at `maxNoiseDb`), so a noisy room
 *              raises the bar instead of keeping speech "on", and speech, which
 *              always has quieter frames between syllables and phrases, does not
 *              raise it.
 *
 * Time is audio time (samples consumed), not wall-clock: decisions are
 * reproducible from the audio, and tests run on fixtures without timers.
 */

export interface FrameVadConfig {
  sampleRate: number;
  frameMs: number;
  /** Consecutive voiced frames that make an onset. */
  startFrames: number;
  /** Absolute floor below which nothing is speech, in dBFS. */
  minSpeechDb: number;
  /** How far above the noise floor a voiced frame must be, in dB. */
  marginDb: number;
  /** Noise floor before enough frames were heard, in dBFS. */
  initialNoiseDb: number;
  /** Window of the minimum statistics, in ms. */
  noiseWindowMs: number;
  /** The floor never rises above this, in dBFS (a loud talker is not "noise"). */
  maxNoiseDb: number;
}

const DEFAULT_FRAME_VAD_CONFIG: FrameVadConfig = {
  sampleRate: 24_000,
  frameMs: 20,
  startFrames: 3,
  minSpeechDb: -50,
  marginDb: 10,
  initialNoiseDb: -60,
  noiseWindowMs: 3_000,
  maxNoiseDb: -35,
};

interface VadFrame {
  /** Audio time at the START of the frame, in ms since the detector began. */
  startMs: number;
  endMs: number;
  db: number;
  voiced: boolean;
}

type VadEvent =
  | { type: 'speech_start'; audioMs: number }
  /** A frame of the current speech run was voiced (the run is still alive). */
  | { type: 'voiced'; audioMs: number };

function frameDb(frame: Buffer): number {
  const samples = Math.floor(frame.length / 2);
  if (samples === 0) return -120;
  let sum = 0;
  for (let i = 0; i < samples; i += 1) {
    const s = frame.readInt16LE(i * 2);
    sum += s * s;
  }
  const rms = Math.sqrt(sum / samples);
  return rms > 0 ? 20 * Math.log10(rms / 32768) : -120;
}

export class FrameVad {
  readonly config: FrameVadConfig;
  private readonly frameBytes: number;
  private remainder: Buffer = Buffer.alloc(0);
  private samplesConsumed = 0;
  private readonly recentDb: number[] = [];
  private readonly windowFrames: number;
  private voicedRun = 0;
  private runStartMs = 0;
  private inSpeech = false;

  constructor(config: Partial<FrameVadConfig> = {}) {
    this.config = { ...DEFAULT_FRAME_VAD_CONFIG, ...config };
    this.frameBytes = Math.round((this.config.sampleRate * this.config.frameMs) / 1000) * 2;
    this.windowFrames = Math.max(1, Math.round(this.config.noiseWindowMs / this.config.frameMs));
  }

  /** Audio time consumed so far, in ms. */
  get audioMs(): number {
    return (this.samplesConsumed * 1000) / this.config.sampleRate;
  }

  get speaking(): boolean {
    return this.inSpeech;
  }

  get noiseFloorDb(): number {
    if (this.recentDb.length < this.config.startFrames) return this.config.initialNoiseDb;
    return Math.min(this.config.maxNoiseDb, Math.min(...this.recentDb));
  }

  /** Forget the current speech run (the turn it belonged to was committed). */
  endSpeech(): void {
    this.inSpeech = false;
    this.voicedRun = 0;
  }

  /** Feed PCM; returns the frames it completed and the events they raised. */
  push(pcm: Buffer): { frames: VadFrame[]; events: VadEvent[] } {
    const data = this.remainder.length > 0 ? Buffer.concat([this.remainder, pcm]) : pcm;
    const frames: VadFrame[] = [];
    const events: VadEvent[] = [];
    let offset = 0;
    while (offset + this.frameBytes <= data.length) {
      const frame = this.classify(data.subarray(offset, offset + this.frameBytes));
      frames.push(frame);
      const event = this.track(frame);
      if (event) events.push(event);
      offset += this.frameBytes;
    }
    this.remainder = Buffer.from(data.subarray(offset));
    return { frames, events };
  }

  private classify(frame: Buffer): VadFrame {
    const startMs = this.audioMs;
    this.samplesConsumed += frame.length / 2;
    const db = frameDb(frame);
    this.recentDb.push(db);
    if (this.recentDb.length > this.windowFrames) this.recentDb.shift();
    const threshold = Math.max(this.config.minSpeechDb, this.noiseFloorDb + this.config.marginDb);
    return { startMs, endMs: this.audioMs, db, voiced: db > threshold };
  }

  private track(frame: VadFrame): VadEvent | null {
    if (!frame.voiced) {
      this.voicedRun = 0;
      return null;
    }
    if (this.voicedRun === 0) this.runStartMs = frame.startMs;
    this.voicedRun += 1;
    if (this.inSpeech) return { type: 'voiced', audioMs: frame.endMs };
    if (this.voicedRun >= this.config.startFrames) {
      this.inSpeech = true;
      return { type: 'speech_start', audioMs: this.runStartMs };
    }
    return null;
  }
}
