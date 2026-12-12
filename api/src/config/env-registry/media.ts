// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { bool, int, mode, text } from './define';

/** Asynchronous video jobs, realtime voice turns and document retrieval. */
export const MEDIA_SPECS = [
  int('VIDEO_JOB_TTL_SECONDS', 604800, { min: 3600 }, {
    owner: 'orchestration',
    description: 'How long an asynchronous video job (POST /v1/videos) and its result stay readable, in seconds. Values below one hour are ignored.',
    rollback: null,
  }),
  int('VIDEO_JOB_MAX_RUNTIME_MS', 1800000, { min: 60000 }, {
    owner: 'orchestration',
    description: 'Deadline of an asynchronous video job. Once a provider accepted the paid submit, its poll runs until this deadline instead of the fallback search share.',
    rollback: null,
  }),
  int('VIDEO_JOB_CANCEL_POLL_MS', 2000, { min: 100 }, {
    owner: 'orchestration',
    description: 'How often the replica running a video job checks for a cancel and proves the job is alive (heartbeat).',
    rollback: null,
  }),
  int('VIDEO_JOB_STALE_AFTER_MS', 300000, { min: 10000 }, {
    owner: 'orchestration',
    description: 'A queued or running video job without a heartbeat for this long is reported as failed (job_worker_lost); its hold expires on its own, so nothing is charged.',
    rollback: null,
  }),
  int('VIDEO_JOB_MAX_RESULT_BYTES', 67108864, { min: 1024 }, {
    owner: 'orchestration',
    description: 'Largest inline result (URLs plus base64) a video job stores. A larger result ends the job as failed (result_too_large) and the work that ran is still charged.',
    rollback: null,
  }),
  mode('VIDEO_JOB_CANCEL_BILLING', ['charge', 'release'], 'charge', {
    owner: 'billing',
    description: 'A video job cancelled after the provider accepted the paid submit is charged at its estimate (the provider keeps running it). A cancel before that is never charged.',
    rollback: 'release waives the charge of a cancel after the paid submit.',
  }),
  bool('VIDEO_JOB_WEBHOOK_ALLOW_HTTP', 'false', {
    owner: 'safety',
    description: 'Accept plain http webhook_url values for video jobs. Only for development: production webhooks must be https.',
    rollback: null,
  }),
  mode('VIDEO_UNDERSTANDING_NATIVE', ['auto', 'off'], 'auto', {
    owner: 'orchestration',
    description: 'video_understanding sends the whole clip as model input to a provider whose adapter reads video, and falls back to sampled frames plus the transcript. Anything but off is auto.',
    rollback: 'off always uses the frame pipeline.',
  }),
  int('VIDEO_UNDERSTANDING_NATIVE_MAX_BYTES', 20971520, { min: 1 }, {
    owner: 'orchestration',
    description: 'Largest clip, in bytes, sent inline as native video input; a larger clip uses the frame pipeline.',
    rollback: null,
  }),
  mode('VECTOR_STORE_SEARCH_MODE', ['hybrid', 'vector', 'lexical'], 'hybrid', {
    owner: 'orchestration',
    description: 'Default vector-store search: hybrid fuses the HNSW kNN and full-text search by reciprocal rank; vector is the kNN alone; lexical is full-text alone. A request may choose with search_mode.',
    rollback: 'vector restores the dense-only search.',
  }),
  int('VECTOR_STORE_HNSW_EF_SEARCH', 100, { min: 1, max: 1000 }, {
    owner: 'orchestration',
    description: 'HNSW ef_search applied to each vector-store query (never below top_k), set for that query only. A request may override it with ef_search.',
    rollback: '40 is the pgvector default used before.',
  }),
  text('VECTOR_STORE_EMBEDDING_MODEL', null, {
    owner: 'orchestration',
    description: 'Embedder id vector stores are pinned to (for example openai/text-embedding-3-small@384). When set, ingest and search refuse any other active embedder. Search always filters chunks by the active embedder id.',
    rollback: 'Unset to drop the pin; the per-embedder filter stays.',
  }),
  mode('VECTOR_STORE_PDF_LAYOUT', ['on', 'off'], 'on', {
    owner: 'orchestration',
    description: 'PDF files added to a vector store are parsed in the isolated worker for layout and ingested with page, bounding box and headings per chunk. Each PDF chunk is embedded (embedding cost per page ingested). Anything but off is on.',
    rollback: 'off: PDFs yield no chunks again, as before.',
  }),
  mode('REALTIME_COMPOSITE_TURN_DETECTION', ['semantic', 'legacy'], 'semantic', {
    owner: 'orchestration',
    description: 'Composite realtime sessions end the user turn by frame VAD plus semantic end of turn and cancel the response when the user talks over it (barge-in). legacy ends a turn only when audio packets stop arriving or at the 15 s cap.',
    rollback: 'legacy restores the previous timer.',
  }),
] as const;
