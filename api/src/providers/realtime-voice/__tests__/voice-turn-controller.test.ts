// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R3-17 with synthetic audio (seeded fixtures, see synthetic-speech.ts):
 *
 *   - end of turn: 50 utterances with pauses inside them, 60% that read as
 *     finished and 40% that do not; the turn is handed off exactly once per
 *     utterance (never inside a pause) and within 1 s of the end of speech;
 *   - barge-in: speech over a running response aborts the LLM and TTS signal
 *     within 300 ms of the speech onset (audio time), 50 samples; room noise
 *     during the response does not;
 *   - the frame VAD adapts to a louder noise bed.
 *
 * Audio time stands in for wall time and speech-to-text answers at once, so
 * these are the decisions of the controller, not latencies of a real
 * recognizer, network or playback: those are measured on the client
 * (`ailin.turn.client_marks`).
 */
import { describe, expect, it } from 'vitest';
import { FrameVad } from '../frame-vad';
import { assessTurnCompleteness } from '../semantic-turn';
import { VoiceTurnController, type ResponseContext } from '../voice-turn-controller';
import { packets, render, seeded, utterance } from './synthetic-speech';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

interface Harness {
  controller: VoiceTurnController;
  events: Array<{ type: string; payload: Record<string, unknown> }>;
  responses: Array<{
    transcript: string;
    context: ResponseContext;
    settle: () => void;
    /** Audio time when the turn was handed to the response. */
    handoffAudioMs: number;
  }>;
}

function harness(transcripts: string[]): Harness {
  const events: Harness['events'] = [];
  const responses: Harness['responses'] = [];
  let call = 0;
  const controller: VoiceTurnController = new VoiceTurnController({
    transcribe: async () => transcripts[Math.min(call++, transcripts.length - 1)] ?? '',
    respond: (transcript, context) =>
      new Promise<void>((resolve) => {
        responses.push({
          transcript,
          context,
          settle: resolve,
          handoffAudioMs: controller.audioMs,
        });
        context.signal.addEventListener('abort', () => resolve());
      }),
    emit: (type, payload) => events.push({ type, payload }),
  });
  return { controller, events, responses };
}

async function stream(controller: VoiceTurnController, pcm: Buffer): Promise<void> {
  for (const packet of packets(pcm)) {
    controller.pushAudio(packet);
    await flush();
  }
}

describe('semantic end of turn', () => {
  it.each([
    ['I want to book a flight.', 'complete'],
    ['Quero reservar uma mesa para dois?', 'complete'],
    ['I want to book a flight to', 'incomplete'],
    ['quero falar com o', 'incomplete'],
    ['so the problem is,', 'incomplete'],
    ['e então...', 'incomplete'],
    ['thanks a lot', 'complete'],
  ])('%s -> %s', (text, expected) => {
    expect(assessTurnCompleteness(text)).toBe(expected);
  });
});

describe('frame VAD', () => {
  it('adapts to a louder noise bed and still finds the speech onset', () => {
    const rand = seeded(7);
    const vad = new FrameVad();
    const pcm = render(
      [
        { kind: 'silence', ms: 1_000 },
        { kind: 'speech', ms: 500 },
        { kind: 'silence', ms: 500 },
      ],
      rand,
      -40
    );
    const { frames, events } = vad.push(pcm);
    const onsets = events.filter((e) => e.type === 'speech_start');
    expect(onsets).toHaveLength(1);
    expect(onsets[0]!.audioMs).toBeGreaterThanOrEqual(1_000);
    expect(onsets[0]!.audioMs).toBeLessThan(1_100);
    // The noise after the speech is not voiced.
    expect(frames.filter((f) => f.startMs >= 1_600).every((f) => !f.voiced)).toBe(true);
  });
});

describe('end of turn on 50 synthetic utterances', () => {
  it('hands off each turn once, never inside a pause, within 1 s of the end of speech (p95)', async () => {
    const rand = seeded(1717);
    const latencies: number[] = [];
    const completeLatencies: number[] = [];
    for (let sample = 0; sample < 50; sample += 1) {
      const complete = sample % 5 < 3;
      const u = utterance(rand, complete);
      const h = harness([u.transcript]);
      await stream(h.controller, render(u.segments, rand));
      const committed = h.events.filter((e) => e.type === 'input_audio_buffer.committed');
      expect(committed, `sample ${sample}`).toHaveLength(1);
      expect(h.responses).toHaveLength(1);
      expect(h.responses[0]!.transcript).toBe(u.transcript);
      const marks = committed[0]!.payload;
      // Latency against the fixture's truth: end of the last speech segment to hand-off.
      const latency = Math.round(h.responses[0]!.handoffAudioMs - u.speechEndMs);
      latencies.push(latency);
      if (complete) completeLatencies.push(latency);
      // The controller's own measure agrees with the truth within a packet.
      expect(Math.abs(Number(marks.end_of_turn_ms) - latency)).toBeLessThanOrEqual(60);
      expect(marks.semantic).toBe(complete ? 'complete' : 'incomplete');
      expect(marks.held).toBe(!complete);
      h.controller.close();
    }
    const p95 = percentile(latencies, 95);
    // eslint-disable-next-line no-console
    console.info(
      `[R3-17] end of turn (synthetic, STT instant): p50=${percentile(latencies, 50)} ms p95=${p95} ms max=${Math.max(...latencies)} ms; finished utterances p95=${percentile(completeLatencies, 95)} ms`
    );
    expect(p95).toBeLessThanOrEqual(1_000);
    expect(percentile(completeLatencies, 95)).toBeLessThanOrEqual(500);
  }, 120_000);

  it('end_of_turn_ms matches the true end of speech of the fixture within one frame window', async () => {
    const rand = seeded(99);
    const u = utterance(rand, true);
    const h = harness([u.transcript]);
    await stream(h.controller, render(u.segments, rand));
    const handoffMarks = h.events.find((e) => e.type === 'ailin.turn.marks');
    // The response is still running: marks arrive when it ends.
    expect(handoffMarks).toBeUndefined();
    h.responses[0]!.settle();
    await flush();
    const marks = h.events.find((e) => e.type === 'ailin.turn.marks')!.payload;
    const measuredEnd = Number(marks.speech_ended_audio_ms);
    expect(Math.abs(measuredEnd - u.speechEndMs)).toBeLessThanOrEqual(60);
    expect(Number(marks.handoff_audio_ms) - u.speechEndMs).toBeLessThanOrEqual(500);
  });
});

describe('barge-in on 50 synthetic samples', () => {
  it('speech over the response aborts the LLM and TTS within 300 ms of its onset', async () => {
    const rand = seeded(2024);
    const interruptions: number[] = [];
    for (let sample = 0; sample < 50; sample += 1) {
      const u = utterance(rand, true);
      const h = harness([u.transcript, 'stop.']);
      await stream(h.controller, render(u.segments, rand));
      expect(h.controller.currentState).toBe('responding');
      const response = h.responses[0]!;
      const onsetAt = h.controller.audioMs;
      await stream(
        h.controller,
        render(
          [
            { kind: 'speech', ms: 400 },
            { kind: 'silence', ms: 100 },
          ],
          rand
        )
      );
      expect(response.context.signal.aborted, `sample ${sample}`).toBe(true);
      const cancelled = h.events.find((e) => e.type === 'response.cancelled');
      expect(cancelled?.payload.reason).toBe('barge_in');
      await flush();
      const marks = h.events.find((e) => e.type === 'ailin.turn.marks')!.payload;
      expect(marks.interrupted).toBe(true);
      interruptions.push(Number(marks.interruption_ms));
      // The interrupting speech opened the next turn.
      expect(h.events.filter((e) => e.type === 'input_audio_buffer.speech_started')).toHaveLength(
        2
      );
      expect(onsetAt).toBeGreaterThan(0);
      h.controller.close();
    }
    const worst = Math.max(...interruptions);
    // eslint-disable-next-line no-console
    console.info(
      `[R3-17] barge-in onset->abort (synthetic, audio time): p50=${percentile(interruptions, 50)} ms max=${worst} ms`
    );
    expect(worst).toBeLessThanOrEqual(300);
  }, 120_000);

  it('room noise during the response does not interrupt it', async () => {
    const rand = seeded(5);
    const u = utterance(rand, true);
    const h = harness([u.transcript]);
    await stream(h.controller, render(u.segments, rand));
    await stream(h.controller, render([{ kind: 'silence', ms: 3_000 }], rand));
    expect(h.responses[0]!.context.signal.aborted).toBe(false);
    expect(h.events.some((e) => e.type === 'response.cancelled')).toBe(false);
  });

  it('with barge-in off the response keeps running', async () => {
    const rand = seeded(6);
    const u = utterance(rand, true);
    const events: string[] = [];
    let signal: AbortSignal | undefined;
    const controller = new VoiceTurnController(
      {
        transcribe: async () => u.transcript,
        respond: (_t, context) => {
          signal = context.signal;
          return new Promise(() => undefined);
        },
        emit: (type) => events.push(type),
      },
      { bargeIn: false }
    );
    await stream(controller, render(u.segments, rand));
    await stream(controller, render([{ kind: 'speech', ms: 400 }], rand));
    expect(signal?.aborted).toBe(false);
    expect(events).not.toContain('response.cancelled');
    controller.close();
  });
});
