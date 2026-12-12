// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Minimal MCP client over the Streamable HTTP transport (R3-09), for servers an organization
 * registers. Every request goes through the single egress guard (`safeFetch`: DNS-pinned, private
 * and metadata addresses refused, bounded body, total deadline, credentials dropped on a
 * cross-origin redirect), so a server URL that points into the internal network is refused at
 * connect time, whatever it resolved to when it was registered.
 *
 * Supported: `initialize` (with the session id the server returns), `notifications/initialized`,
 * `tools/list` (paged) and `tools/call`; JSON or SSE (`text/event-stream`) responses, read whole.
 * The server-initiated GET stream is not opened: tool calls do not need it.
 */

import { safeFetch, type SafeFetchInit, type SafeFetchResponse } from '@/broadcast/infrastructure/destinations/safe-http';

const MCP_PROTOCOL_VERSION = '2025-06-18';

export type HttpTransport = (url: string, init: SafeFetchInit) => Promise<SafeFetchResponse>;

export interface McpLiveTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

interface McpCallResult {
  isError: boolean;
  text: string;
}

export class McpProtocolError extends Error {
  constructor(
    readonly code: 'http_status' | 'unauthorized' | 'bad_response' | 'rpc_error',
    message: string
  ) {
    super(message);
    this.name = 'McpProtocolError';
  }
}

interface ClientOptions {
  http?: HttpTransport;
  /** Bearer token provider (OAuth); called before every request. */
  token?: () => Promise<string | undefined>;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

const MAX_PAGES = 10;
const MAX_TOOLS = 200;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The JSON-RPC message with `id` in a JSON or SSE body. */
export function parseRpcBody(body: string, contentType: string, id: number): Record<string, unknown> {
  const candidates: unknown[] = [];
  if (contentType.includes('text/event-stream')) {
    for (const block of body.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (data) candidates.push(safeJson(data));
    }
  } else {
    candidates.push(safeJson(body));
  }
  const flat: unknown[] = candidates.flatMap((c): unknown[] => (Array.isArray(c) ? (c as unknown[]) : [c]));
  const match = flat.map(asRecord).find((message) => message?.id === id);
  if (!match) throw new McpProtocolError('bad_response', `no JSON-RPC response with id ${id}`);
  const error = asRecord(match.error);
  if (error) throw new McpProtocolError('rpc_error', `MCP error ${String(error.code)}: ${String(error.message ?? '')}`.slice(0, 500));
  return asRecord(match.result) ?? {};
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function toLiveTool(value: unknown): McpLiveTool | undefined {
  const tool = asRecord(value);
  if (!tool || typeof tool.name !== 'string' || tool.name.length === 0) return undefined;
  return {
    name: tool.name,
    description: typeof tool.description === 'string' ? tool.description : '',
    inputSchema: asRecord(tool.inputSchema) ?? { type: 'object', properties: {} },
    ...(asRecord(tool.annotations) ? { annotations: asRecord(tool.annotations) } : {}),
  };
}

/** Text of a `tools/call` result: the text parts, then the structured content when there is no text. */
function callText(result: Record<string, unknown>): string {
  const parts = Array.isArray(result.content) ? result.content : [];
  const text = parts
    .map(asRecord)
    .filter((part): part is Record<string, unknown> => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => String(part.text))
    .join('\n');
  if (text) return text;
  return result.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : '';
}

export class McpHttpClient {
  private sessionId: string | undefined;
  private nextId = 1;
  private initialized = false;
  private readonly http: HttpTransport;

  constructor(
    private readonly url: string,
    private readonly options: ClientOptions = {}
  ) {
    this.http = options.http ?? safeFetch;
  }

  async listTools(): Promise<McpLiveTool[]> {
    await this.ensureInitialized();
    const tools: McpLiveTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES && tools.length < MAX_TOOLS; page += 1) {
      const result = await this.request('tools/list', cursor ? { cursor } : {});
      const listed = Array.isArray(result.tools) ? result.tools : [];
      for (const tool of listed.map(toLiveTool)) if (tool) tools.push(tool);
      cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    return tools.slice(0, MAX_TOOLS);
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    await this.ensureInitialized();
    const result = await this.request('tools/call', { name, arguments: args });
    return { isError: result.isError === true, text: callText(result) };
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'ci-gateway', version: '1' },
    });
    this.initialized = true;
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  private async request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const response = await this.post({ jsonrpc: '2.0', id, method, params });
    const session = response.headers['mcp-session-id'];
    if (method === 'initialize' && session) this.sessionId = session;
    return parseRpcBody(response.body.toString('utf8'), response.headers['content-type'] ?? '', id);
  }

  private async post(message: Record<string, unknown>): Promise<SafeFetchResponse> {
    const token = await this.options.token?.();
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.initialized ? { 'mcp-protocol-version': MCP_PROTOCOL_VERSION } : {}),
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    const response = await this.http(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
      timeoutMs: this.options.timeoutMs ?? 15_000,
      maxResponseBytes: this.options.maxResponseBytes ?? 2 * 1024 * 1024,
    });
    if (response.status === 401 || response.status === 403) {
      throw new McpProtocolError('unauthorized', `MCP server refused the credentials (${response.status})`);
    }
    if (response.status >= 400) throw new McpProtocolError('http_status', `MCP server answered ${response.status}`);
    return response;
  }
}
