// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Vertex AI Provider Adapter
 * Implements ProviderAdapter for Google Cloud Vertex AI Model Garden
 * Supports models from Vertex AI including Google models and third-party models
 */

import { ProviderAdapter, type HealthCheckResult } from '../base/provider-adapter';
import {
  MODERATION_ANALYZER_SYSTEM_PROMPT,
  buildModerationUserPrompt,
  parseModerationAnalysis,
} from '../base/moderation-prompt';
import type {
  ChatRequest,
  ChatResponse,
  ChatMessage,
  ProviderConfig,
  Provider,
  Model,
  EmbeddingRequest,
  EmbeddingResponse,
  ToolCall,
} from '@/types';
import type {
  ModerationRequest,
  ModerationResponse,
  ImageEditRequest,
  ImageEditResponse,
  ImageVariationRequest,
  ImageVariationResponse,
  ImageGenRequest,
  ImageGenResponse,
} from '@/types/model-client';
import { logger } from '@/utils/logger';
import { getModelsByProvider } from '@/services/model-catalog-service';
import { recordProviderPromptCacheUsage } from '@/observability/ci-metrics';
import { spawn } from 'child_process';

/**
 * Surface Vertex AI's own reported context-cache tokens into ci's
 * provider-cache observability metric (ADR-025 follow-up, 2026-09).
 *
 * Vertex AI's Gemini models get IMPLICIT context caching enabled by default
 * (no request-side field to set) for Gemini 2.5+ — the same mechanism and
 * the same `UsageMetadata.cachedContentTokenCount` response field as the
 * standalone Gemini API that `google-adapter.ts` already surfaces (confirmed
 * live against Vertex AI's `GenerateContentResponse.UsageMetadata` reference,
 * 2026-09-09: "the number of tokens in the cached part of your input").
 * Vertex only reports the hit count directly, so the miss count is derived
 * the same way the Gemini/xAI/Moonshot adapters do
 * (`promptTokenCount - cachedContentTokenCount`). A no-op when the field is
 * absent (e.g. a model/response that never populated it).
 */
function recordVertexAICacheUsage(usageMetadata: Record<string, unknown> | undefined): void {
  if (!usageMetadata) return;
  const cachedTokens = usageMetadata.cachedContentTokenCount;
  if (typeof cachedTokens !== 'number') return;
  const promptTokens = usageMetadata.promptTokenCount;

  recordProviderPromptCacheUsage({
    provider: 'vertex-ai',
    hitTokens: cachedTokens,
    missTokens: typeof promptTokens === 'number' ? Math.max(0, promptTokens - cachedTokens) : undefined,
  });
}

/**
 * Vertex AI Adapter
 * Supports Google models through Vertex AI and Model Garden providers
 */
export class VertexAIAdapter extends ProviderAdapter {
  protected config: ProviderConfig & {
    projectId: string;
    location?: string;
    useExpressMode?: boolean;
  };

  private providerLog = logger.child({ provider: 'vertex-ai' });

  constructor(
    config: ProviderConfig & { projectId: string; location?: string; useExpressMode?: boolean }
  ) {
    super('vertex-ai', 'Google Cloud Vertex AI', config);
    this.config = config;

    // Validate configuration
    if (!config.projectId) {
      throw new Error('VertexAIAdapter requires projectId in configuration');
    }

    if (config.useExpressMode && !config.apiKey) {
      throw new Error('Express mode requires apiKey in configuration');
    }

    if (!config.useExpressMode && !config.apiKey) {
      // For standard mode, we'll use gcloud auth
      this.providerLog.info('Using standard Vertex AI authentication (gcloud)');
    }

    this.providerLog.info(
      {
        projectId: config.projectId,
        location: config.location || 'global',
        useExpressMode: config.useExpressMode,
      },
      'VertexAIAdapter initialized'
    );
  }

  /**
   * Get provider name
   */
  getName(): string {
    return 'vertex-ai';
  }

  /**
   * Get provider information
   */
  async getProvider(): Promise<Provider> {
    const models = await this.getModels();

    // For development/testing, always return active status
    // In production, you might want to use health check
    const status = models.length > 0 ? 'active' : 'disabled';

    return {
      id: 'vertex-ai',
      name: 'vertex-ai',
      displayName: 'Google Cloud Vertex AI',
      status,
      health: { status: 'healthy' as const, lastCheck: new Date(), latency: 0 },
      models,
      metadata: {
        projectId: this.config.projectId,
        location: this.config.location || 'global',
        useExpressMode: this.config.useExpressMode,
        modelGarden: true,
      },
    };
  }

  /**
   * Get available models
   */
  async getModels(): Promise<Model[]> {
    return getModelsByProvider('vertex-ai');
  }

  /**
   * Health check
   */
  async healthCheck(): Promise<HealthCheckResult> {
    const startTime = Date.now();

    try {
      // Test connectivity by attempting to get access token or API key validation
      if (this.config.useExpressMode) {
        // Express mode - just validate API key format (`AIza` legacy, `AQ.`
        // newer format — both work as x-goog-api-key against Google APIs)
        const key = this.config.apiKey ?? '';
        if (!key.startsWith('AIza') && !key.startsWith('AQ.')) {
          throw new Error('Invalid API key format for express mode');
        }
      } else {
        // Standard mode - test gcloud auth
        await this.executeGcloudCommand(['auth', 'application-default', 'print-access-token']);
      }

      const latency = Date.now() - startTime;
      return {
        healthy: true,
        latency,
        checkedAt: new Date(),
      };
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.providerLog.error({ error: errorMessage }, 'Vertex AI health check failed');

      return {
        healthy: false,
        error: errorMessage,
        checkedAt: new Date(),
      };
    }
  }

  /**
   * Execute gcloud command
   */
  private async executeGcloudCommand(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      // Use PowerShell to execute gcloud on Windows to avoid spawn issues
      const gcloud = spawn(
        process.platform === 'win32' ? 'powershell' : 'gcloud',
        process.platform === 'win32' ? ['-Command', `& { gcloud ${args.join(' ')} }`] : args,
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, GOOGLE_CLOUD_PROJECT: this.config.projectId },
        }
      );

      let stdout = '';
      let stderr = '';

      // `data` is `Buffer | string` from child_process; type explicitly so
      // `.toString()` is safe rather than going through `any`.
      gcloud.stdout.on('data', (data: Buffer | string) => {
        stdout += typeof data === 'string' ? data : data.toString();
      });

      gcloud.stderr.on('data', (data: Buffer | string) => {
        stderr += typeof data === 'string' ? data : data.toString();
      });

      gcloud.on('close', (code) => {
        if (code === 0) {
          resolve(stdout.trim());
        } else {
          reject(new Error(`gcloud command failed: ${stderr}`));
        }
      });

      gcloud.on('error', (error) => {
        reject(new Error(`Failed to execute gcloud: ${error.message}`));
      });
    });
  }

  /**
   * Chat completion
   */
  async chatCompletion(request: ChatRequest): Promise<ChatResponse> {
    try {
      const modelId = request.model;
      this.providerLog.debug(
        { modelId, messageCount: request.messages.length },
        'Processing chat completion'
      );

      // Model validation is delegated to upstream (ProviderRegistry + DB catalog) and
      // to Vertex AI itself (404 for unknown publisher models). We do NOT maintain a
      // hardcoded allowlist here — that would drift from the DB-backed catalog and
      // silently reject valid models added via discovery.
      if (!modelId) {
        throw new Error('Model is required for Vertex AI chat completion');
      }

      // Build Vertex AI request payload
      const payload = this.buildVertexAIPayload(request);

      // Execute request
      const response = await this.makeVertexAIRequest(modelId, payload);

      // Parse and return response
      return this.parseVertexAIResponse(response, request);
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.providerLog.error(
        { error: errorMessage, model: request.model },
        'Chat completion failed'
      );
      throw error;
    }
  }

  /**
   * Build Vertex AI request payload
   */
  private buildVertexAIPayload(request: ChatRequest): Record<string, unknown> {
    // Gemini has no "system" role in `contents`: a system message sent as a
    // regular turn is read as `user` text and loses its positional weight
    // (identity, guardrails, language directives). Hoist it into the REST
    // API's dedicated `systemInstruction` field instead, the same field
    // `google-adapter.ts` fills for the same underlying Gemini API.
    const systemParts = request.messages
      .filter((message) => message.role === 'system')
      .flatMap((message) => this.convertMessageParts(message));

    const turns = request.messages
      .filter((message) => message.role !== 'system')
      .map((message) => ({
        role: message.role === 'assistant' ? 'model' : 'user',
        parts: this.convertMessageParts(message),
      }));

    // With nothing but system messages, `contents` would be empty and Gemini
    // rejects a request without any turn. Send the system text as the single
    // user turn instead (and skip `systemInstruction`, so it is not sent twice).
    const systemOnly = turns.length === 0 && systemParts.length > 0;
    const contents = systemOnly ? [{ role: 'user', parts: systemParts }] : turns;

    const payload: Record<string, unknown> = {
      contents,
      ...(systemParts.length > 0 && !systemOnly
        ? { systemInstruction: { parts: systemParts } }
        : {}),
      generationConfig: {
        temperature: request.temperature || 0.7,
        maxOutputTokens: request.max_tokens || 2048,
        topP: request.top_p || 1.0,
        topK: 32, // Default topK for Vertex AI
      },
    };

    // Add safety settings for Gemini models
    if (request.model && request.model.includes('gemini')) {
      payload.safetySettings = [
        {
          category: 'HARM_CATEGORY_HARASSMENT',
          threshold: 'BLOCK_MEDIUM_AND_ABOVE',
        },
        {
          category: 'HARM_CATEGORY_HATE_SPEECH',
          threshold: 'BLOCK_MEDIUM_AND_ABOVE',
        },
        {
          category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT',
          threshold: 'BLOCK_MEDIUM_AND_ABOVE',
        },
        {
          category: 'HARM_CATEGORY_DANGEROUS_CONTENT',
          threshold: 'BLOCK_MEDIUM_AND_ABOVE',
        },
      ];
    }

    // Add tools if present
    if (request.tools && request.tools.length > 0) {
      payload.tools = request.tools.map((tool) => ({
        function_declarations: [tool.function],
      }));
      const toolConfig = this.convertToolChoiceToVertex(request.tool_choice);
      if (toolConfig) {
        payload.toolConfig = toolConfig;
      }
    }

    return payload;
  }

  /**
   * Map the canonical OpenAI-shaped `tool_choice` onto Vertex AI's native
   * `toolConfig.functionCallingConfig` shape for the classic `:generateContent`
   * / `:streamGenerateContent` endpoints this adapter calls — verbatim per
   * Google's REST reference (`toolConfig`, `functionCallingConfig`, `mode`,
   * `allowedFunctionNames` are all camelCase; `mode` is `AUTO` (model
   * decides, the default), `ANY` (must call a function), or `NONE` (must
   * not)). Same shape as the native Google adapter's Gemini SDK path
   * (`google-adapter.ts`'s `convertToolChoiceToGemini`) since both target
   * the same underlying Gemini API — kept as a separate method because this
   * adapter posts a raw JSON payload rather than going through the
   * `@google/generative-ai` SDK, so the two request-body shapes are built
   * independently even where the target field happens to match.
   *
   * OpenAI's `'required'` maps to `ANY`, not `AUTO` — "must call some tool"
   * and "may call a tool" are different constraints. `ChatRequest['tool_choice']`
   * doesn't carry a `'required'` literal in its type today, but a real
   * OpenAI-compatible caller can still send the string at runtime, so it's
   * handled defensively here rather than only through the type.
   *
   * Only called when `tools` is non-empty (see `buildVertexAIPayload` above)
   * — a `toolConfig` with no declared functions has nothing to constrain.
   */
  private convertToolChoiceToVertex(
    toolChoice: ChatRequest['tool_choice'] | 'required'
  ):
    | { functionCallingConfig: { mode: 'AUTO' | 'ANY' | 'NONE'; allowedFunctionNames?: string[] } }
    | undefined {
    if (toolChoice === undefined) return undefined;
    if (toolChoice === 'auto') return { functionCallingConfig: { mode: 'AUTO' } };
    if (toolChoice === 'none') return { functionCallingConfig: { mode: 'NONE' } };
    if (toolChoice === 'required') return { functionCallingConfig: { mode: 'ANY' } };
    if (typeof toolChoice === 'object' && toolChoice.type === 'function') {
      return {
        functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [toolChoice.function.name] },
      };
    }
    return undefined;
  }

  /**
   * Convert message parts for Vertex AI format
   */
  private convertMessageParts(
    message: ChatMessage
  ): Array<{
    text?: string;
    inlineData?: { mimeType: string; data: string };
    fileData?: { fileUri: string; mimeType: string };
  }> {
    if (typeof message.content === 'string') {
      return [{ text: message.content }];
    }

    if (Array.isArray(message.content)) {
      return message.content.map((part) => {
        if (part.type === 'text') {
          return { text: part.text };
        } else if (part.type === 'image_url') {
          return {
            fileData: {
              mimeType: this.getMimeType(part.image_url.url),
              fileUri: part.image_url.url,
            },
          };
        }
        return { text: JSON.stringify(part) };
      });
    }

    return [{ text: String(message.content) }];
  }

  /**
   * Get MIME type from URL
   */
  private getMimeType(url: string): string {
    if (url.includes('.png')) return 'image/png';
    if (url.includes('.jpg') || url.includes('.jpeg')) return 'image/jpeg';
    if (url.includes('.gif')) return 'image/gif';
    if (url.includes('.webp')) return 'image/webp';
    return 'image/jpeg'; // Default
  }

  /**
   * Make Vertex AI API request (non-streaming — `chatCompletion`'s call site).
   *
   * Endpoint-swap fix (2026-09-08): this previously hit `:streamGenerateContent`
   * — the STREAMING endpoint — for a plain, non-streaming call, then read the
   * whole body with `response.text()` and `JSON.parse`d it as one object.
   * Per the Gemini REST reference
   * (https://ai.google.dev/api/generate-content, fetched 2026-09-08), the
   * non-streaming REST verb is `:generateContent` (returns a single JSON
   * response object matching `parseVertexAIResponse`'s expected shape);
   * `:streamGenerateContent` without `alt=sse` instead returns a JSON ARRAY
   * of partial response chunks over one chunked connection — an array has no
   * top-level `.candidates`, so every non-streaming Vertex AI chat call was
   * silently throwing "No response candidates from Vertex AI" in
   * `parseVertexAIResponse` below. See `chatCompletionStream`'s doc comment
   * for the other half of this swap.
   */
  private async makeVertexAIRequest(
    modelId: string,
    payload: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const location = this.config.location || 'global';
    const publisher = 'google';
    const model = this.mapModelId(modelId);

    let url: string;
    let headers: Record<string, string>;

    if (this.config.useExpressMode) {
      // Express mode
      url = `https://aiplatform.googleapis.com/v1/publishers/${publisher}/models/${model}:generateContent`;
      headers = {
        'Content-Type': 'application/json',
        'x-goog-api-key': this.config.apiKey ?? '',
      };
    } else {
      // Standard mode with gcloud auth
      const accessToken = await this.executeGcloudCommand([
        'auth',
        'application-default',
        'print-access-token',
      ]);
      url = `https://aiplatform.googleapis.com/v1/projects/${this.config.projectId}/locations/${location}/publishers/${publisher}/models/${model}:generateContent`;
      headers = {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      };
    }

    // Route the provider API call through the resilience stack (bulkhead →
    // breaker → timeout) so a Vertex AI outage fast-fails and is isolated
    // per-provider. The gcloud access-token retrieval above is auth (not the
    // LLM call), so it deliberately stays outside the bulkhead slot.
    return this.executeThroughBulkhead(async () => {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Vertex AI API error ${response.status}: ${errorText}`);
      }

      // `:generateContent` (see this method's doc comment) always returns
      // one complete JSON response object — no chunking/SSE to handle here.
      const responseText = await response.text();
      const parsed: unknown = JSON.parse(responseText);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      throw new Error('Invalid response format from Vertex AI');
    }, 'chat completion');
  }

  /**
   * Map model ID to Vertex AI format
   */
  private mapModelId(modelId: string): string {
    // Remove provider prefix if present
    const cleanId = modelId.replace('vertex-ai/', '').replace('google/', '');

    // Map to Vertex AI model names
    const modelMap: Record<string, string> = {
      'gemini-2.5-pro': 'gemini-2.5-pro',
      'gemini-2.0-flash': 'gemini-2.0-flash-001',
      'gemini-1.5-pro': 'gemini-1.5-pro',
      'gemini-1.5-flash': 'gemini-1.5-flash',
      'gemini-1.0-pro': 'gemini-1.0-pro',
    };

    return modelMap[cleanId] || cleanId;
  }

  /**
   * Extract `functionCall` parts from a Gemini `content.parts[]` array into
   * OpenAI-shaped `ToolCall[]`.
   *
   * Per the Gemini API's `FunctionCall` schema — corroborated across
   * https://ai.google.dev/api/generate-content and
   * https://ai.google.dev/gemini-api/docs/function-calling (fetched
   * 2026-09-08) — a `functionCall` part is `{ name: string, args: object,
   * id?: string }`: `args` is already a complete JSON OBJECT (not a string
   * to be parsed), and `id` (when present) correlates a call with its later
   * `functionResponse.id` for parallel/composed calls. Unlike Anthropic's
   * `input_json_delta` or OpenAI's `function.arguments` fragments, Gemini's
   * wire contract has no documented mechanism to fragment a structured
   * `args` object into partial-JSON string deltas — every real-world sample
   * and the official function-calling guide's own streaming examples treat
   * a `functionCall` part as arriving whole. Each call is therefore surfaced
   * as one complete, immediately-usable `ToolCall` the moment its part is
   * seen, rather than split across synthetic argument fragments (a client
   * doing the standard `arguments += delta` reconstruction still gets the
   * right result, since there is exactly one fragment).
   *
   * Audit finding, 2026-09-08: previously never called anywhere in this
   * adapter — every `functionCall` part (streaming or non-streaming) was
   * silently ignored, so `tools` + a Vertex/Gemini model never actually
   * surfaced a tool call to the caller.
   */
  private extractFunctionCallParts(parts: Array<Record<string, unknown>>): ToolCall[] {
    const calls: ToolCall[] = [];
    let index = 0;
    for (const part of parts) {
      const fc = part.functionCall as { name?: unknown; args?: unknown; id?: unknown } | undefined;
      if (!fc || typeof fc !== 'object' || typeof fc.name !== 'string') continue;
      const args = fc.args && typeof fc.args === 'object' ? fc.args : {};
      calls.push({
        id: typeof fc.id === 'string' && fc.id.length > 0 ? fc.id : `vertex-call-${Date.now()}-${index}`,
        type: 'function',
        function: { name: fc.name, arguments: JSON.stringify(args) },
        index,
      });
      index++;
    }
    return calls;
  }

  /**
   * Map a Gemini `finishReason` to the shared OAI-shaped `finish_reason`.
   *
   * Bug fix, 2026-09-08: this previously mapped `'RECITATION'` to
   * `'tool_calls'` — RECITATION means the model's output too closely matched
   * training/source data (a content-safety-adjacent stoppage per
   * https://ai.google.dev/api/generate-content's `FinishReason` enum), which
   * has nothing to do with function calling; it is grouped here with the
   * other content-safety reasons instead. The real signal for "the model
   * called a tool" is the presence of `functionCall` parts in the
   * candidate's content — passed in via `hasFunctionCalls` — which takes
   * precedence over the raw `finishReason` the same way OpenAI's own
   * `finish_reason: 'tool_calls'` overrides what would otherwise just be a
   * normal stop.
   */
  private mapGeminiFinishReason(
    finishReasonValue: unknown,
    hasFunctionCalls: boolean
  ): 'stop' | 'length' | 'tool_calls' | 'content_filter' | null {
    if (hasFunctionCalls) return 'tool_calls';
    if (finishReasonValue === 'STOP' || finishReasonValue === 'stop') return 'stop';
    if (finishReasonValue === 'MAX_TOKENS' || finishReasonValue === 'length') return 'length';
    if (
      finishReasonValue === 'SAFETY' ||
      finishReasonValue === 'RECITATION' ||
      finishReasonValue === 'BLOCKLIST' ||
      finishReasonValue === 'PROHIBITED_CONTENT' ||
      finishReasonValue === 'SPII' ||
      finishReasonValue === 'content_filter'
    ) {
      return 'content_filter';
    }
    return 'stop';
  }

  /**
   * Parse Vertex AI response
   */
  private parseVertexAIResponse(
    response: Record<string, unknown>,
    request: ChatRequest
  ): ChatResponse {
    const candidates = Array.isArray(response.candidates) ? response.candidates : [];
    const candidate = candidates[0] as Record<string, unknown> | undefined;

    if (!candidate) {
      throw new Error('No response candidates from Vertex AI');
    }

    const content = candidate.content as Record<string, unknown> | undefined;
    let responseText = '';
    let toolCalls: ToolCall[] = [];

    if (content && Array.isArray(content.parts)) {
      const parts = content.parts as Array<Record<string, unknown>>;
      responseText = parts.map((part) => (typeof part.text === 'string' ? part.text : '')).join('');
      toolCalls = this.extractFunctionCallParts(parts);
    }

    const validFinishReason = this.mapGeminiFinishReason(
      candidate.finishReason,
      toolCalls.length > 0
    );

    // Type guard for usageMetadata
    const usageMetadata = response.usageMetadata;
    recordVertexAICacheUsage(
      usageMetadata && typeof usageMetadata === 'object'
        ? (usageMetadata as Record<string, unknown>)
        : undefined
    );
    const promptTokens =
      usageMetadata &&
      typeof usageMetadata === 'object' &&
      'promptTokenCount' in usageMetadata &&
      typeof usageMetadata.promptTokenCount === 'number'
        ? usageMetadata.promptTokenCount
        : 0;
    const completionTokens =
      usageMetadata &&
      typeof usageMetadata === 'object' &&
      'candidatesTokenCount' in usageMetadata &&
      typeof usageMetadata.candidatesTokenCount === 'number'
        ? usageMetadata.candidatesTokenCount
        : 0;
    const totalTokens =
      usageMetadata &&
      typeof usageMetadata === 'object' &&
      'totalTokenCount' in usageMetadata &&
      typeof usageMetadata.totalTokenCount === 'number'
        ? usageMetadata.totalTokenCount
        : 0;

    return {
      id: `vertex-ai-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: request.model!,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: responseText,
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: validFinishReason,
          logprobs: null,
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens,
      },
    };
  }

  /**
   * Calculate cost for Vertex AI
   * Uses pricing from model catalog (database-backed)
   */
  calculateCost(model: Model, promptTokens: number, completionTokens: number): number {
    // Validate that pricing is available
    if (!model.inputCostPer1k || !model.outputCostPer1k) {
      this.providerLog.warn(
        { modelId: model.id },
        'Model pricing not available in catalog, using fallback pricing'
      );
      // Fallback pricing for Vertex AI models (conservative estimates)
      const inputCostPer1K = 0.001;
      const outputCostPer1K = 0.004;

      const inputCost = (promptTokens / 1000) * inputCostPer1K;
      const outputCost = (completionTokens / 1000) * outputCostPer1K;

      return inputCost + outputCost;
    }

    // Use pricing from model catalog
    const inputCostPer1K = Math.max(0, Number(model.inputCostPer1k) || 0);
    const outputCostPer1K = Math.max(0, Number(model.outputCostPer1k) || 0);

    const cost =
      (promptTokens / 1000) * inputCostPer1K + (completionTokens / 1000) * outputCostPer1K;

    return Math.max(0, cost);
  }

  /**
   * Chat completion streaming for Vertex AI
   *
   * Endpoint-swap fix (2026-09-08): this previously hit `:generateContent` —
   * the NON-streaming endpoint — and then tried to parse its single JSON
   * response body as if it were an SSE stream (splitting on `\n`, looking
   * for `data: ` prefixes). A plain `:generateContent` body never contains
   * `data: ` lines, so this loop silently found zero matches and the whole
   * stream yielded NOTHING — no text, no tool calls, no finish reason —
   * every time. Per https://ai.google.dev/api/generate-content (fetched
   * 2026-09-08), real SSE (`data: {...}` lines, which the loop below is
   * written to parse) requires BOTH the `:streamGenerateContent` verb AND
   * the `alt=sse` query parameter — without `alt=sse`, `:streamGenerateContent`
   * returns a JSON array instead. See `makeVertexAIRequest`'s doc comment
   * for the other half of this swap (the non-streaming path was hitting
   * `:streamGenerateContent`).
   */
  async *chatCompletionStream(request: ChatRequest): AsyncGenerator<ChatResponse, void, unknown> {
    const startTime = Date.now();

    try {
      const modelId = request.model;
      if (!modelId) {
        throw new Error('Model is required for Vertex AI streaming');
      }

      // Build Vertex AI request payload
      const payload = this.buildVertexAIPayload(request);
      const model = this.mapModelId(modelId);

      // Make streaming request to Vertex AI
      const location = this.config.location || 'global';
      const publisher = 'google';

      let url: string;
      let headers: Record<string, string>;

      if (this.config.useExpressMode) {
        // Express mode
        url = `https://aiplatform.googleapis.com/v1/publishers/${publisher}/models/${model}:streamGenerateContent?alt=sse`;
        headers = {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.config.apiKey ?? '',
        };
      } else {
        // Standard mode with gcloud auth
        const accessToken = await this.executeGcloudCommand([
          'auth',
          'application-default',
          'print-access-token',
        ]);
        url = `https://aiplatform.googleapis.com/v1/projects/${this.config.projectId}/locations/${location}/publishers/${publisher}/models/${model}:streamGenerateContent?alt=sse`;
        headers = {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        };
      }

      // Make streaming request
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Vertex AI API error ${response.status}: ${errorText}`);
      }

      // `isStreaming` previously declared and unused — content-type detection
      // is now logged once below for diagnostics, then drained via the SSE
      // reader regardless of declared content-type (Vertex AI sometimes
      // mislabels chunked JSON; the reader handles both cases uniformly).
      const contentType = response.headers.get('content-type') || '';
      this.providerLog.debug({ contentType }, 'Vertex AI chat: parsing response stream');

      if (!response.body) {
        throw new Error('Response body is null');
      }

      // Parse SSE stream
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let firstChunk = true;
      let chunkId = `chatcmpl-${Date.now()}`;
      let accumulatedContent = '';
      let finishReason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | null = null;
      let totalTokens = 0;
      let sawToolCalls = false;
      let nextToolCallIndex = 0;

      try {
        let streamDone = false;
        while (!streamDone) {
          const result = await reader.read();
          streamDone = result.done;
          if (streamDone) break;
          const value: unknown = result.value;
          if (!(value instanceof Uint8Array)) continue;

          // Decode chunk
          buffer += decoder.decode(value, { stream: true });

          // Process complete SSE messages (lines ending with \n\n)
          const lines = buffer.split('\n');
          buffer = lines.pop() || ''; // Keep incomplete line in buffer

          for (const line of lines) {
            if (!line.trim()) continue;

            // Parse SSE format: "data: {...}"
            if (line.startsWith('data: ')) {
              const dataStr = line.slice(6).trim();

              if (dataStr === '[DONE]') {
                // End of stream. Only fills in a default — a real
                // `candidate.finishReason` seen earlier (e.g. 'tool_calls'
                // via `sawToolCalls`) must not be downgraded back to 'stop'.
                finishReason = finishReason ?? 'stop';
                continue;
              }

              try {
                const data = JSON.parse(dataStr) as Record<string, unknown>;

                // Extract candidate from Vertex AI response
                const candidates = Array.isArray(data.candidates) ? data.candidates : [];
                const candidate = candidates[0] as Record<string, unknown> | undefined;

                if (candidate) {
                  const content = candidate.content as Record<string, unknown> | undefined;
                  const parts = Array.isArray(content?.parts) ? content.parts : [];

                  for (const part of parts as Array<Record<string, unknown>>) {
                    const text = part.text;
                    if (typeof text === 'string' && text) {
                      accumulatedContent += text;

                      if (firstChunk) {
                        const duration = Date.now() - startTime;
                        this.providerLog.debug({ duration }, 'First chunk received');
                        firstChunk = false;
                      }

                      // Yield chunk
                      yield {
                        id: chunkId,
                        object: 'chat.completion.chunk',
                        created: Math.floor(Date.now() / 1000),
                        model: modelId,
                        choices: [
                          {
                            index: 0,
                            delta: {
                              role: 'assistant',
                              content: text,
                            },
                            finish_reason: null,
                            logprobs: null,
                          },
                        ],
                        usage: undefined,
                      };
                    }
                  }

                  // `functionCall` parts (see `extractFunctionCallParts`'s doc
                  // comment): Gemini delivers each call whole — id, name, and
                  // COMPLETE args — in the chunk it first appears in, so each
                  // one becomes exactly one tool_calls delta here (no
                  // argument-fragment accumulation to do, unlike Anthropic's
                  // `input_json_delta`). `nextToolCallIndex` stays scoped to
                  // the whole stream (not reset per SSE data chunk) so
                  // multiple calls across chunks still get distinct,
                  // sequential `ToolCall.index` values.
                  const toolCallsInChunk = this.extractFunctionCallParts(
                    parts as Array<Record<string, unknown>>
                  ).map((tc) => ({ ...tc, index: nextToolCallIndex++ }));
                  if (toolCallsInChunk.length > 0) {
                    sawToolCalls = true;
                    if (firstChunk) {
                      const duration = Date.now() - startTime;
                      this.providerLog.debug({ duration }, 'First chunk received');
                      firstChunk = false;
                    }
                    yield {
                      id: chunkId,
                      object: 'chat.completion.chunk',
                      created: Math.floor(Date.now() / 1000),
                      model: modelId,
                      choices: [
                        {
                          index: 0,
                          delta: { role: 'assistant', tool_calls: toolCallsInChunk },
                          finish_reason: null,
                          logprobs: null,
                        },
                      ],
                      usage: undefined,
                    };
                  }

                  // Check for finish reason — see `mapGeminiFinishReason`'s
                  // doc comment for why `sawToolCalls` takes precedence over
                  // the raw `finishReason` string.
                  if (typeof candidate.finishReason === 'string' || sawToolCalls) {
                    finishReason = this.mapGeminiFinishReason(candidate.finishReason, sawToolCalls);
                  }

                  // Extract usage if available
                  const usageMetadata = data.usageMetadata as Record<string, unknown> | undefined;
                  if (usageMetadata) {
                    recordVertexAICacheUsage(usageMetadata);
                    const promptTokens =
                      typeof usageMetadata.promptTokenCount === 'number'
                        ? usageMetadata.promptTokenCount
                        : 0;
                    const completionTokens =
                      typeof usageMetadata.candidatesTokenCount === 'number'
                        ? usageMetadata.candidatesTokenCount
                        : 0;
                    totalTokens = promptTokens + completionTokens;
                  }
                }
              } catch (parseError) {
                // Skip invalid JSON chunks
                this.providerLog.warn(
                  {
                    error: parseError instanceof Error ? parseError.message : String(parseError),
                    line,
                  },
                  'Failed to parse SSE data chunk'
                );
              }
            }
          }
        }

        // Yield final chunk with finish reason. Bug fix, 2026-09-08: this
        // previously required `accumulatedContent` to be truthy too — a
        // tool-call-only turn (no text at all, the common case for an
        // agentic tool call) has an empty `accumulatedContent`, so the
        // terminal `finish_reason` chunk was silently never sent, leaving a
        // client with no signal the stream had actually finished.
        if (finishReason) {
          yield {
            id: chunkId,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: modelId,
            choices: [
              {
                index: 0,
                delta: {},
                finish_reason: finishReason,
                logprobs: null,
              },
            ],
            usage:
              totalTokens > 0
                ? {
                    prompt_tokens: 0, // Will be calculated from request
                    completion_tokens: Math.floor(totalTokens * 0.8), // Estimate
                    total_tokens: totalTokens,
                  }
                : undefined,
          };
        }

        const totalDuration = Date.now() - startTime;
        this.providerLog.debug(
          { duration: totalDuration, contentLength: accumulatedContent.length },
          'Streaming completed'
        );
      } finally {
        reader.releaseLock();
      }
    } catch (error: unknown) {
      const duration = Date.now() - startTime;
      this.providerLog.error(
        {
          error: error instanceof Error ? error.message : String(error),
          duration,
          model: request.model,
        },
        'Streaming chat completion failed'
      );
      throw error;
    }
  }

  /**
   * Generate embeddings (not supported by Vertex AI)
   */
  async generateEmbeddings(_request: EmbeddingRequest): Promise<EmbeddingResponse> {
    throw new Error('Embeddings not supported by Vertex AI');
  }

  /**
   * Normalize model name for Vertex AI
   */
  normalizeModelName(modelName: string): string {
    return modelName; // Vertex AI model names are already normalized
  }

  /**
   * Content Moderation
   * Vertex AI uses Google's safety settings, not a separate moderation API
   * Uses chat completion to analyze content for policy violations
   */
  async moderate(model: Model, request: ModerationRequest): Promise<ModerationResponse> {
    // Any failure (provider error, unparseable reply) propagates: the
    // moderation orchestrator then tries the next candidate and the gate
    // blocks when none answers. A classifier never answers "safe" by failing.
    const chatResponse = await this.chatCompletion({
      model: model.id,
      messages: [
        { role: 'system', content: MODERATION_ANALYZER_SYSTEM_PROMPT },
        { role: 'user', content: buildModerationUserPrompt(request.text) },
      ],
      temperature: 0.1,
      max_tokens: 500,
    });

    const messageContent = chatResponse.choices[0]?.message?.content;
    return parseModerationAnalysis(
      typeof messageContent === 'string' ? messageContent : JSON.stringify(messageContent ?? ''),
      'vertex-ai'
    );
  }

  /**
   * Image Generation
   *
   * Vertex AI has no dedicated Imagen model in this provider's catalog today
   * (`SELECT ... WHERE provider_id='vertex-ai'` shows zero `imagen-*` rows) —
   * every model currently tagged `image_generation` here is a `gemini-*-image`
   * chat-multimodal model that emits an image inline in a normal
   * `:generateContent` turn, the exact same shape `google-adapter.ts` already
   * handles for the standalone Gemini API's own `gemini-*-image` models
   * (its "Gemini-image path": plain `{contents, generationConfig:{}}`,
   * image pulled from `candidates[0].content.parts[].inlineData`). Reuses
   * `buildVertexAIPayload`/`makeVertexAIRequest` as-is (same auth, same
   * `:generateContent` endpoint already proven for `chatCompletion`) instead
   * of a separate Imagen `:predict` integration, since there is no Imagen
   * model in the catalog to build or validate that against yet.
   */
  async imageGenerate(model: Model, request: ImageGenRequest): Promise<ImageGenResponse> {
    try {
      const modelId = model.id;
      this.providerLog.debug({ modelId }, 'Processing image generation');

      const payload = this.buildVertexAIPayload({
        model: modelId,
        messages: [{ role: 'user', content: request.prompt }],
      });

      const response = await this.makeVertexAIRequest(modelId, payload);
      return this.parseVertexAIImageResponse(response);
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.providerLog.error(
        { error: errorMessage, model: model.id },
        'Image generation failed'
      );
      throw error;
    }
  }

  /**
   * Parse an inline-image `:generateContent` response into `ImageGenResponse`.
   *
   * Same `candidates[0].content.parts[]` shape `parseVertexAIResponse` reads
   * for text, but looking for `inlineData` instead — a part carries either
   * `text` or `inlineData`, never both. Throws rather than returning an empty
   * buffer when no part has image data, since that silently masks a safety
   * block or a model that (despite its catalog tag) didn't actually return
   * an image for this prompt.
   */
  private parseVertexAIImageResponse(response: Record<string, unknown>): ImageGenResponse {
    const candidates = Array.isArray(response.candidates) ? response.candidates : [];
    const candidate = candidates[0] as Record<string, unknown> | undefined;
    const content = candidate?.content as Record<string, unknown> | undefined;
    const parts = Array.isArray(content?.parts)
      ? (content.parts as Array<Record<string, unknown>>)
      : [];

    for (const part of parts) {
      const inlineData = part.inlineData as { mimeType?: unknown; data?: unknown } | undefined;
      if (inlineData && typeof inlineData.data === 'string') {
        const mimeType = typeof inlineData.mimeType === 'string' ? inlineData.mimeType : 'image/png';
        const format = mimeType.split('/')[1] || 'png';
        return {
          image: Buffer.from(inlineData.data, 'base64'),
          format,
          raw: response,
        };
      }
    }

    const finishReason = candidate?.finishReason;
    throw new Error(
      `No image data in Vertex AI response (finishReason: ${String(finishReason ?? 'unknown')}) — ` +
        'the model may have refused the prompt (safety filter) or does not actually return inline images.'
    );
  }

  /**
   * Image Edit
   * Vertex AI/Imagen does not have image editing via API
   */
  async imageEdit(_model: Model, _request: ImageEditRequest): Promise<ImageEditResponse> {
    throw new Error(
      'Vertex AI image editing is not yet implemented. Vertex AI/Imagen does not provide image editing via API. Use OpenAI DALL-E for image editing.'
    );
  }

  /**
   * Image Variation
   * Vertex AI/Imagen does not have image variation via API
   */
  async imageVariation(
    _model: Model,
    _request: ImageVariationRequest
  ): Promise<ImageVariationResponse> {
    throw new Error(
      'Vertex AI image variation is not yet implemented. Vertex AI/Imagen does not provide image variation via API. Use OpenAI DALL-E for image variations.'
    );
  }
}
