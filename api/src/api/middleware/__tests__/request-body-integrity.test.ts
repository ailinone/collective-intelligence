// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * S0-12 contract: request bodies reach the handlers exactly as the client sent
 * them.
 *
 * A global preHandler used to rewrite EVERY request: it removed everything
 * between '<' and '>', collapsed runs of spaces, trimmed strings, truncated
 * them at 1,000,000 characters, replaced objects deeper than 10 levels by `{}`
 * and dropped `constructor` / `prototype` keys. Code prompts, base64 images and
 * tool schemas arrived corrupted, with nothing above debug in the logs.
 *
 * Two layers of protection:
 *   1. Behavioural: the JSON parser the server installs hands the handler a
 *      byte-identical body for the payloads that were being corrupted, on the
 *      inference paths under /v1, and still rejects prototype poisoning with an
 *      explicit 400 (instead of silently stripping keys).
 *   2. Structural: server.ts no longer wires any body/query/header rewriting
 *      hook (createServer() needs a full runtime, so it is checked at source
 *      level, the same way api-key-rate-limit-hook-order.test.ts does).
 */

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerJsonBodyParser } from '../json-body-parser';

const PYTHON_BLOCK = [
  'def clamp(a, b):',
  '    if a < b and b > 0:',
  '        return a',
  '    return b',
  '',
  'class Foo:',
  '\tdef bar(self):  # tab + two spaces',
  '\t\treturn [x for x in range(10) if x < 5 and x > 1]',
].join('\n');

const GENERICS_AND_JSX = [
  'const xs: Array<string> = [];',
  'function f<T extends Record<string, number>>(v: T): Map<string, T> { return new Map(); }',
  'const el = <div className="a">hi</div>;',
  '<?xml version="1.0"?><root><a>1</a></root>',
].join('\n');

/** > 1,000,000 characters: the old limit truncated every string at that length. */
const BIG_IMAGE_DATA_URL = `data:image/png;base64,${'iVBORw0KGgo'.repeat(160_000)}`;

function deepToolSchema(depth: number): Record<string, unknown> {
  // Property NAMES `constructor` and `prototype` are legitimate JSON Schema
  // keys; the old sanitizer deleted them and emptied everything below depth 10.
  let node: Record<string, unknown> = { type: 'string', description: 'leaf  with   spaces <x>' };
  for (let level = depth; level > 0; level--) {
    node = {
      type: 'object',
      properties: { constructor: { type: 'string' }, prototype: { type: 'number' }, [`l${level}`]: node },
      required: [`l${level}`],
    };
  }
  return node;
}

const PAYLOADS: Record<string, unknown> = {
  '/v1/chat/completions': {
    model: 'ailin-auto',
    stop: ['\n', '  ', '</s>'],
    messages: [
      { role: 'system', content: '  leading and trailing whitespace is content  ' },
      { role: 'user', content: PYTHON_BLOCK },
      { role: 'user', content: 'if a < b and b > 0: print(a>b)' },
      { role: 'user', content: GENERICS_AND_JSX },
      { role: 'user', content: 'family: 👨‍👩‍👧 joiner and zero​width‍chars' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'describe this' },
          { type: 'image_url', image_url: { url: BIG_IMAGE_DATA_URL } },
        ],
      },
    ],
    tools: [
      {
        type: 'function',
        function: { name: 'deep', description: 'deep schema', parameters: deepToolSchema(30) },
      },
    ],
  },
  '/v1/responses': {
    model: 'ailin-auto',
    input: [{ role: 'user', content: [{ type: 'input_text', text: PYTHON_BLOCK }] }],
    tools: [{ type: 'function', name: 'deep', parameters: deepToolSchema(24) }],
  },
  '/v1/embeddings': {
    model: 'ailin-embed',
    input: [PYTHON_BLOCK, 'a  b   c', '<b>not stripped</b>', BIG_IMAGE_DATA_URL],
  },
  '/v1/messages': {
    model: 'ailin-auto',
    messages: [{ role: 'user', content: [{ type: 'text', text: GENERICS_AND_JSX }] }],
  },
};

async function build(): Promise<FastifyInstance> {
  const app = Fastify({ bodyLimit: 50 * 1024 * 1024 });
  registerJsonBodyParser(app);
  app.route({
    method: ['POST', 'DELETE'],
    url: '/v1/*',
    handler: async (request) => ({ body: request.body ?? null, query: request.query }),
  });
  await app.ready();
  return app;
}

async function post(app: FastifyInstance, url: string, payload: string) {
  return app.inject({
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json' },
    payload,
  });
}

describe('request bodies reach the handler byte-identical', () => {
  for (const [route, payload] of Object.entries(PAYLOADS)) {
    it(`${route}: code, comparisons, generics, JSX, data URLs and deep tool schemas are untouched`, async () => {
      const app = await build();
      try {
        const sent = JSON.stringify(payload);
        const res = await post(app, route, sent);
        expect(res.statusCode).toBe(200);
        // Re-serialising what the handler saw must give back the exact bytes sent.
        expect(JSON.stringify(res.json<{ body: unknown }>().body)).toBe(sent);
      } finally {
        await app.close();
      }
    });
  }

  it('keeps the exact strings the old sanitizer destroyed', async () => {
    const app = await build();
    try {
      const res = await post(
        app,
        '/v1/chat/completions',
        JSON.stringify({
          messages: [
            { role: 'user', content: PYTHON_BLOCK },
            { role: 'user', content: 'if a < b and b > 0:' },
            { role: 'user', content: BIG_IMAGE_DATA_URL },
          ],
        })
      );
      const { messages } = res.json<{ body: { messages: Array<{ content: string }> } }>().body;
      expect(messages[0].content).toBe(PYTHON_BLOCK);
      expect(messages[0].content).toContain('\n    if a < b and b > 0:\n        return a');
      expect(messages[1].content).toBe('if a < b and b > 0:');
      expect(messages[2].content).toHaveLength(BIG_IMAGE_DATA_URL.length);
      expect(messages[2].content.length).toBeGreaterThan(1_000_000);
    } finally {
      await app.close();
    }
  });

  it('keeps tool-schema properties named constructor/prototype at every depth', async () => {
    const app = await build();
    try {
      const res = await post(
        app,
        '/v1/chat/completions',
        JSON.stringify({ tools: [{ function: { parameters: deepToolSchema(30) } }] })
      );
      let node = res.json<{ body: { tools: Array<{ function: { parameters: unknown } }> } }>().body
        .tools[0].function.parameters as Record<string, unknown>;
      for (let level = 1; level <= 30; level++) {
        const properties = node.properties as Record<string, unknown>;
        expect(properties).toHaveProperty('constructor');
        expect(properties).toHaveProperty('prototype');
        node = properties[`l${level}`] as Record<string, unknown>;
      }
      expect(node.type).toBe('string');
    } finally {
      await app.close();
    }
  });

  it('does not rewrite query parameters either', async () => {
    const app = await build();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/embeddings?filter=a%3Cb%20and%20c%3Ed&pad=%20%20x%20%20',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(res.json<{ query: Record<string, string> }>().query).toEqual({
        filter: 'a<b and c>d',
        pad: '  x  ',
      });
    } finally {
      await app.close();
    }
  });
});

describe('JSON parser validation (content is never altered)', () => {
  it('rejects a __proto__ key with an explicit 400 instead of silently stripping it', async () => {
    const app = await build();
    try {
      const res = await post(app, '/v1/chat/completions', '{"model":"x","__proto__":{"admin":true}}');
      expect(res.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('rejects a constructor.prototype chain with an explicit 400', async () => {
    const app = await build();
    try {
      const res = await post(
        app,
        '/v1/chat/completions',
        '{"constructor":{"prototype":{"admin":true}}}'
      );
      expect(res.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('answers malformed JSON with 400 (not a 500)', async () => {
    const app = await build();
    try {
      const res = await post(app, '/v1/chat/completions', '{"model": ');
      expect(res.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('still accepts an empty JSON body (e.g. DELETE) as "no body"', async () => {
    const app = await build();
    try {
      const res = await app.inject({
        method: 'DELETE',
        url: '/v1/things/1',
        headers: { 'content-type': 'application/json' },
        payload: '',
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ body: unknown }>().body).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('accepts a string value that merely mentions __proto__', async () => {
    const app = await build();
    try {
      const sent = JSON.stringify({ messages: [{ role: 'user', content: 'explain obj.__proto__' }] });
      const res = await post(app, '/v1/chat/completions', sent);
      expect(res.statusCode).toBe(200);
      expect(JSON.stringify(res.json<{ body: unknown }>().body)).toBe(sent);
    } finally {
      await app.close();
    }
  });
});

describe('server wiring: no global request rewriting', () => {
  const root = join(__dirname, '..', '..', '..');
  const serverSource = readFileSync(join(root, 'server.ts'), 'utf8');

  it('server.ts does not register the body-mutating sanitization hook', () => {
    expect(serverSource).not.toMatch(/sanitization-?middleware/i);
    expect(serverSource).not.toMatch(/addHook\(\s*'preHandler',\s*sanitiz/i);
  });

  it('server.ts installs the non-rewriting JSON parser', () => {
    expect(serverSource).toContain('registerJsonBodyParser(server)');
    expect(serverSource).not.toMatch(/JSON\.parse\(body\)/);
  });

  it('the rewriting middleware module is gone', () => {
    expect(existsSync(join(root, 'api', 'middleware', 'sanitization-middleware.ts'))).toBe(false);
  });
});
