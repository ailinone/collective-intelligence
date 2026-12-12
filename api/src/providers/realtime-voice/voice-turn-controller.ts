// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Turn taking of the composite realtime session (R3-17): when the user's turn
 * ends, and what happens when the user talks over the assistant.
 *
 *   listening    no speech; a 200 ms pre-roll of audio is kept so the first
 *                syllable is not lost when speech starts;
 *   speaking     the frame VAD heard an onset; audio accumulates;
 *   transcribing `commitSilenceMs` of silence (400 ms) committed the audio and
 *                speech-to-text runs; speech that resumes meanwhile reopens the
 *                turn and the transcript is discarded;
 *   holding      the transcript reads as unfinished (semantic-turn.ts): the
 *                turn stays open until the silence reaches `maxTurnSilenceMs`
 *                (960 ms) or speech resumes;
 *   responding   the response (LLM + TTS) runs with an AbortSignal. Speech that
 *                starts now is a barge-in: the signal aborts the LLM stream and
 *                the TTS at once, `response.cancelled` (reason `barge_in`) is
 *                emitted and the new speech opens the next turn.
 *
 * Every turn reports its marks (`ailin.turn.marks`): audio times measured from
 * the stream and wall-clock times of each stage, so the client can join them
 * with its own playback clock (`realtime-turn-metrics.ts`).
 *
 * Pure apart from the injected collaborators and clock: the tests drive it
 * with synthetic audio.
 */

import { FrameVad, type FrameVadConfig } from './frame-vad';
import { assessTurnCompleteness } from './semantic-turn';

interface VoiceTurnConfig {
  commitSilenceMs: number;
  maxTurnSilenceMs: number;
  prerollMs: number;
  maxUtteranceMs: number;
  bargeIn: boolean;
  vad: Partial<FrameVadConfig>;
}

const DEFAULT_VOICE_TURN_CONFIG: VoiceTurnConfig = {
  commitSilenceMs: 400,
  maxTurnSilenceMs: 960,
  prerollMs: 200,
  maxUtteranceMs: 15_000,
  bargeIn: true,
  vad: {},
};

type TurnState = 'listening' | 'speaking' | 'transcribing' | 'holding' | 'responding';

interface TurnMarks {
  turn_id: string;
  speech_started_audio_ms: number;
  speech_ended_audio_ms: number;
  committed_audio_ms?: number;
  /** Audio time when the turn was handed to the response (after any semantic hold). */
  handoff_audio_ms?: number;
  /** End of turn: silence waited (audio) plus speech-to-text time (wall), in ms. */
  end_of_turn_ms?: number;
  semantic?: 'complete' | 'incomplete';
  held?: boolean;
  stt_ms?: number;
  response_started_at?: number;
  first_text_at?: number;
  first_audio_at?: number;
  response_done_at?: number;
  interrupted?: boolean;
  /** Audio time from the onset of the interrupting speech to the abort, in ms. */
  interruption_ms?: number;
}

export interface ResponseContext {
  turnId: string;
  signal: AbortSignal;
  /** Record a wall-clock mark of the response (first text, first audio). */
  mark(name: 'first_text_at' | 'first_audio_at'): void;
}

interface VoiceTurnDeps {
  transcribe(audio: Buffer, signal: AbortSignal): Promise<string>;
  respond(transcript: string, context: ResponseContext): Promise<void>;
  emit(type: string, payload: Record<string, unknown>): void;
  now?: () => number;
}

interface Turn {
  id: string;
  audio: Buffer[];
  speechStartMs: number;
  lastVoicedMs: number;
  marks: TurnMarks;
  transcript?: string;
  sttAbort?: AbortController;
  sttStartedAt?: number;
}

export class VoiceTurnController {
  readonly config: VoiceTurnConfig;
  private readonly vad: FrameVad;
  private readonly now: () => number;
  private state: TurnState = 'listening';
  private preroll: Buffer[] = [];
  private prerollBytes = 0;
  private turn: Turn | null = null;
  private responding: { turn: Turn; abort: AbortController } | null = null;
  private turnCounter = 0;
  private closed = false;
  private lastPushAt = 0;

  constructor(
    private readonly deps: VoiceTurnDeps,
    config: Partial<VoiceTurnConfig> = {}
  ) {
    this.config = { ...DEFAULT_VOICE_TURN_CONFIG, ...config };
    this.vad = new FrameVad(this.config.vad);
    this.now = deps.now ?? Date.now;
  }

  get currentState(): TurnState {
    return this.state;
  }

  get audioMs(): number {
    return this.vad.audioMs;
  }

  pushAudio(pcm: Buffer): void {
    if (this.closed || pcm.length === 0) return;
    this.lastPushAt = this.now();
    const { events } = this.vad.push(pcm);
    this.keepAudio(pcm);
    for (const event of events) {
      if (event.type === 'speech_start') this.onSpeechStart(event.audioMs);
      else if (this.turn) this.turn.lastVoicedMs = event.audioMs;
    }
    this.advance();
  }

  /** The client committed the buffer itself (`input_audio_buffer.commit`, push-to-talk). */
  commitNow(): boolean {
    if (this.state !== 'speaking' || !this.turn) return false;
    this.commit(this.turn);
    return true;
  }

  /**
   * Wall-clock fallback for a client that stops sending audio when the user
   * stops talking: without audio there is no audio time, so the silence is
   * measured since the last packet instead.
   */
  tick(): void {
    const turn = this.turn;
    if (this.closed || !turn) return;
    const idle = this.now() - this.lastPushAt;
    if (this.state === 'speaking' && idle >= this.config.commitSilenceMs) this.commit(turn);
    else if (
      this.state === 'holding' &&
      idle >= this.config.maxTurnSilenceMs - this.config.commitSilenceMs
    ) {
      this.handOff(turn, true);
    }
  }

  /** Cancel the response in flight (client `response.cancel`). */
  cancelResponse(reason: string): boolean {
    const active = this.responding;
    if (!active) return false;
    active.abort.abort();
    this.responding = null;
    active.turn.marks.interrupted = true;
    this.deps.emit('response.cancelled', { reason, turn_id: active.turn.id });
    this.emitMarks(active.turn);
    if (this.state === 'responding') this.state = 'listening';
    return true;
  }

  close(): void {
    this.closed = true;
    this.turn?.sttAbort?.abort();
    this.responding?.abort.abort();
    this.responding = null;
    this.turn = null;
  }

  // ── audio bookkeeping ──────────────────────────────────────────────────

  private keepAudio(pcm: Buffer): void {
    if (this.turn && this.state !== 'responding') {
      this.turn.audio.push(pcm);
      return;
    }
    this.preroll.push(pcm);
    this.prerollBytes += pcm.length;
    const limit = Math.round((this.vad.config.sampleRate * this.config.prerollMs) / 1000) * 2;
    while (this.preroll.length > 1 && this.prerollBytes - this.preroll[0]!.length >= limit) {
      this.prerollBytes -= this.preroll.shift()!.length;
    }
  }

  private onSpeechStart(onsetMs: number): void {
    if (this.state === 'responding' && this.config.bargeIn && this.responding) {
      const active = this.responding;
      active.turn.marks.interruption_ms = Math.max(0, this.vad.audioMs - onsetMs);
      this.cancelResponse('barge_in');
    }
    this.deps.emit('input_audio_buffer.speech_started', { audio_start_ms: Math.round(onsetMs) });
    if (this.turn && (this.state === 'transcribing' || this.state === 'holding')) {
      // The user kept talking: the committed audio and this speech are one turn.
      this.turn.sttAbort?.abort();
      this.turn.transcript = undefined;
      this.turn.lastVoicedMs = this.vad.audioMs;
      this.state = 'speaking';
      return;
    }
    this.openTurn(onsetMs);
  }

  private openTurn(onsetMs: number): void {
    this.turnCounter += 1;
    const id = `turn_${this.turnCounter}`;
    this.turn = {
      id,
      audio: [...this.preroll],
      speechStartMs: onsetMs,
      lastVoicedMs: this.vad.audioMs,
      marks: {
        turn_id: id,
        speech_started_audio_ms: Math.round(onsetMs),
        speech_ended_audio_ms: 0,
      },
    };
    this.preroll = [];
    this.prerollBytes = 0;
    this.state = 'speaking';
  }

  // ── decisions on audio time ────────────────────────────────────────────

  private advance(): void {
    const turn = this.turn;
    if (!turn) return;
    const silence = this.vad.audioMs - turn.lastVoicedMs;
    if (this.state === 'speaking') {
      const tooLong = this.vad.audioMs - turn.speechStartMs >= this.config.maxUtteranceMs;
      if (silence >= this.config.commitSilenceMs || tooLong) this.commit(turn);
    } else if (this.state === 'holding' && silence >= this.config.maxTurnSilenceMs) {
      this.handOff(turn, true);
    }
  }

  private commit(turn: Turn): void {
    this.vad.endSpeech();
    turn.marks.speech_ended_audio_ms = Math.round(turn.lastVoicedMs);
    turn.marks.committed_audio_ms = Math.round(this.vad.audioMs);
    this.deps.emit('input_audio_buffer.speech_stopped', {
      audio_end_ms: Math.round(turn.lastVoicedMs),
      turn_id: turn.id,
    });
    this.state = 'transcribing';
    const abort = new AbortController();
    turn.sttAbort = abort;
    turn.sttStartedAt = this.now();
    const audio = Buffer.concat(turn.audio);
    this.deps
      .transcribe(audio, abort.signal)
      .then((text) => this.onTranscript(turn, abort, text))
      .catch((error: unknown) => {
        if (abort.signal.aborted || this.turn !== turn) return;
        this.deps.emit('error', {
          error: {
            type: 'transcription_error',
            message: error instanceof Error ? error.message : String(error),
          },
        });
        this.resetToListening();
      });
  }

  private onTranscript(turn: Turn, abort: AbortController, text: string): void {
    if (abort.signal.aborted || this.turn !== turn || this.state !== 'transcribing') return;
    turn.marks.stt_ms = this.now() - (turn.sttStartedAt ?? this.now());
    turn.transcript = text;
    this.deps.emit('conversation.item.input_audio_transcription.completed', {
      transcript: text,
      turn_id: turn.id,
    });
    if (!text.trim()) {
      this.resetToListening();
      return;
    }
    const semantic = assessTurnCompleteness(text);
    turn.marks.semantic = semantic;
    const silence = this.vad.audioMs - turn.lastVoicedMs;
    if (semantic === 'incomplete' && silence < this.config.maxTurnSilenceMs) {
      this.state = 'holding';
      return;
    }
    this.handOff(turn, false);
  }

  private resetToListening(): void {
    this.turn = null;
    this.state = 'listening';
  }

  // ── the response ───────────────────────────────────────────────────────

  private handOff(turn: Turn, held: boolean): void {
    const transcript = turn.transcript ?? '';
    turn.marks.held = held;
    turn.marks.handoff_audio_ms = Math.round(this.vad.audioMs);
    turn.marks.end_of_turn_ms =
      Math.round(this.vad.audioMs - turn.lastVoicedMs) + (turn.marks.stt_ms ?? 0);
    this.deps.emit('input_audio_buffer.committed', {
      turn_id: turn.id,
      end_of_turn_ms: turn.marks.end_of_turn_ms,
      semantic: turn.marks.semantic,
      held,
    });
    this.turn = null;
    const abort = new AbortController();
    this.responding = { turn, abort };
    this.state = 'responding';
    turn.marks.response_started_at = this.now();
    const context: ResponseContext = {
      turnId: turn.id,
      signal: abort.signal,
      mark: (name) => {
        turn.marks[name] ??= this.now();
      },
    };
    this.deps
      .respond(transcript, context)
      .catch((error: unknown) => {
        if (!abort.signal.aborted) {
          this.deps.emit('error', {
            error: {
              type: 'processing_error',
              message: error instanceof Error ? error.message : String(error),
            },
          });
        }
      })
      .finally(() => {
        if (this.responding?.abort !== abort) return;
        this.responding = null;
        turn.marks.response_done_at = this.now();
        this.emitMarks(turn);
        if (this.state === 'responding') this.state = 'listening';
      });
  }

  private emitMarks(turn: Turn): void {
    this.deps.emit('ailin.turn.marks', { ...turn.marks });
  }
}
