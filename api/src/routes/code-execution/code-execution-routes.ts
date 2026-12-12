// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Code Execution API Routes
 * Gemini-compatible code execution endpoints
 *
 * Features:
 * - Multi-model orchestration (Gemini models with code_interpreter capability)
 * - Sandbox execution (E2B, Docker, etc.)
 * - Multiple languages (Python, JavaScript, etc.)
 *
 * NO HARDCODED MODELS - Dynamic selection based on code_interpreter capability
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { logger } from '@/utils/logger';
import { authenticate as authenticateRequest } from '@/middleware/auth-middleware';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';
import { CodeExecutionService, type CodeExecutionResult } from '@/services/code-execution-service';
import { EXECUTABLE_LANGUAGES, type SupportedLanguage } from '@/runtime/code-sandbox';
import { createOrchestrationContext } from '@/utils/orchestration-context';
import { executeRouteWithRetry } from '@/utils/route-retry';

const log = logger.child({ module: 'code-execution-routes' });

/**
 * HTTP status for a run that did not execute. `refused` is the client's request,
 * `unavailable` and `error` are the platform's: none of them is a verdict on the
 * code, so none is answered as a 200 `success: false`.
 * `CODE_EXECUTE_ERROR_STATUS_ENABLED=false` restores the previous 200 for them.
 */
function failureStatus(result: CodeExecutionResult): number {
  if ((process.env.CODE_EXECUTE_ERROR_STATUS_ENABLED ?? '').trim().toLowerCase() === 'false') return 200;
  switch (result.status) {
    case 'refused':
      return 400;
    case 'unavailable':
      return 503;
    case 'error':
      return 502;
    default:
      return 200;
  }
}

export async function registerCodeExecutionRoutes(server: FastifyInstance): Promise<void> {
  const codeExecService = new CodeExecutionService();

  // POST /v1/code/execute
  server.post('/v1/code/execute', {
    schema: {
      tags: ['Code Execution'],
      summary: 'Execute code in sandbox',
      description:
        'Executes Python or JavaScript in an isolated sandbox with no network (E2B primary, Daytona fallback, each needing its API key and vendor SDK; OpenSandbox when enabled and network is allowed; a local process backend exists for development only and is never used in production). ' +
        'Send `code` alone to run it as a program (stdout, stderr and the exit code come back), or `code`, `functionName` and `tests` to call that function against the cases. ' +
        '`status` says how the run ended: `passed`, `failed`, `completed`, `timeout`, `error`, `unavailable` or `refused`; `success` is true only for `passed` and `completed`. ' +
        'A run the sandbox could not take is a 503 (`unavailable`), an unusable request a 400 (`refused`), a sandbox fault a 502 (`error`); none is reported as failed code.',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      body: {
        type: 'object',
        required: ['code', 'language'],
        properties: {
          code: {
            type: 'string',
            description: 'Code to execute',
          },
          language: {
            type: 'string',
            enum: [...EXECUTABLE_LANGUAGES],
            description: 'Programming language the sandbox can run',
          },
          functionName: {
            type: 'string',
            description: 'Name of the function to call; required with `tests`, ignored without them',
          },
          tests: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                args: { type: 'array' },
                expected: {},
              },
            },
            description: 'Test cases; each is called as functionName(...args) and compared with `expected`',
          },
          timeoutMs: {
            type: 'integer',
            minimum: 1000,
            maximum: 300000,
            default: 30000,
            description: 'Execution timeout in milliseconds (1000-300000)',
          },
        },
      },
      response: {
        200: {
          description: 'Code executed successfully',
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            status: {
              type: 'string',
              enum: ['passed', 'failed', 'completed', 'timeout', 'error', 'unavailable', 'refused'],
            },
            reason: { type: 'string', nullable: true },
            output: { type: 'string' },
            stdout: { type: 'string', nullable: true },
            stderr: { type: 'string', nullable: true },
            exitCode: { type: 'integer', nullable: true },
            outputTruncated: { type: 'boolean' },
            error: { type: 'string', nullable: true },
            executionTime: { type: 'number' },
            testsPassed: { type: 'integer', nullable: true },
            testsTotal: { type: 'integer', nullable: true },
            testResult: {
              type: 'object',
              nullable: true,
              additionalProperties: true,
              properties: {
                passed: { type: 'boolean' },
                passedCases: { type: 'integer' },
                totalCases: { type: 'integer' },
                failures: { type: 'array', items: { type: 'object', additionalProperties: true } },
              },
            },
            executionReceipt: { type: 'object', nullable: true, additionalProperties: true },
            sandboxBackend: { type: 'string', nullable: true },
            sandboxFallbackChain: {
              type: 'array',
              items: { type: 'string' },
            },
            _ailin: {
              type: 'object',
              properties: {
                model_used: { type: 'string' },
                provider_used: { type: 'string' },
                duration_ms: { type: 'number' },
              },
            },
          },
        },
        400: {
          description: 'Bad request (invalid input)',
          type: 'object',
          properties: {
            error: {
              type: 'object',
              properties: {
                message: {
                  type: 'string',
                  description: 'Error message describing the validation failure',
                },
                type: { type: 'string', description: 'Error type (e.g., "invalid_request_error")' },
                code: {
                  type: 'string',
                  description:
                    'Error code (e.g., "invalid_code", "unsupported_language", "invalid_parameter")',
                },
              },
            },
          },
        },
        401: {
          description: 'Unauthorized (invalid or missing authentication token)',
          type: 'object',
          properties: {
            error: {
              type: 'object',
              properties: {
                message: { type: 'string', description: 'Error message' },
                type: { type: 'string', description: 'Error type (e.g., "authentication_error")' },
                code: { type: 'string', description: 'Error code (e.g., "unauthorized")' },
              },
            },
          },
        },
        404: {
          description: 'Resource not found (e.g., sandbox environment or model unavailable)',
          type: 'object',
          properties: {
            error: {
              type: 'object',
              properties: {
                message: {
                  type: 'string',
                  description: 'Error message indicating the requested resource was not found',
                },
                type: { type: 'string', description: 'Error type (e.g., "not_found_error")' },
                code: { type: 'string', description: 'Error code (e.g., "resource_not_found")' },
              },
            },
          },
        },
        500: {
          description: 'Internal server error',
          type: 'object',
          properties: {
            error: {
              type: 'object',
              properties: {
                message: { type: 'string' },
                type: { type: 'string' },
                code: { type: 'string' },
              },
            },
          },
        },
      },
    },
    preHandler: [
      authenticateRequest,
      rejectAnonymousGuestKeyPreHandler,
      rejectChatFreeTierKeyPreHandler,
    ],
    handler: async (request: FastifyRequest, reply: FastifyReply) => {
      const userContext = createOrchestrationContext(request, {
        taskType: 'code-generation',
        contextSize: 0,
      });

      try {
        const body = request.body;
        if (!body || typeof body !== 'object' || !('code' in body) || !('language' in body)) {
          return reply.code(400).send({
            error: {
              message: 'Missing required fields: code, language',
              type: 'invalid_request_error',
              code: 'missing_required_field',
            },
          });
        }

        // Safely extract code and language without type assertions
        let codeValue: unknown;
        let languageValue: unknown;

        if (body && typeof body === 'object' && body !== null) {
          const codeDescriptor = Object.getOwnPropertyDescriptor(body, 'code');
          if (codeDescriptor) {
            codeValue = codeDescriptor.value;
          }

          const languageDescriptor = Object.getOwnPropertyDescriptor(body, 'language');
          if (languageDescriptor) {
            languageValue = languageDescriptor.value;
          }
        }

        if (typeof codeValue !== 'string' || typeof languageValue !== 'string') {
          return reply.code(400).send({
            error: {
              message: 'Invalid field types: code and language must be strings',
              type: 'invalid_request_error',
              code: 'invalid_field_type',
            },
          });
        }

        const validLanguages: readonly string[] = EXECUTABLE_LANGUAGES;
        if (!validLanguages.includes(languageValue)) {
          return reply.code(400).send({
            error: {
              message: `Invalid language. Must be one of: ${validLanguages.join(', ')}`,
              type: 'invalid_request_error',
              code: 'invalid_language',
            },
          });
        }

        const functionNameValue =
          'functionName' in body &&
          typeof (body as { functionName?: unknown }).functionName === 'string'
            ? (body as { functionName: string }).functionName
            : undefined;
        const testsValue =
          'tests' in body && Array.isArray((body as { tests?: unknown }).tests)
            ? (body as { tests: Array<{ args: unknown[]; expected: unknown }> }).tests
            : undefined;
        const timeoutMsValue =
          'timeoutMs' in body && typeof (body as { timeoutMs?: unknown }).timeoutMs === 'number'
            ? (body as { timeoutMs: number }).timeoutMs
            : 30000;

        const result = await executeRouteWithRetry(
          () =>
            codeExecService.executeCode({
              code: codeValue,
              language: languageValue as SupportedLanguage,
              functionName: functionNameValue,
              tests: testsValue,
              timeoutMs: timeoutMsValue,
              userContext,
              requestId: request.id,
            }),
          {
            operationName: 'POST /v1/code/execute',
            requestId: request.id,
            log,
            // Running code is not retried: the service reports every outcome
            // (including an unavailable sandbox) as a status instead of throwing.
            isIdempotent: false,
            maxAttempts: 1,
            baseDelayMs: 200,
            maxDelayMs: 1200,
          }
        );

        const httpStatus = failureStatus(result);
        if (httpStatus !== 200) {
          if (httpStatus === 503) reply.header('Retry-After', '30');
          return reply.code(httpStatus).send({
            error: {
              message: result.error ?? 'Code execution did not run.',
              type: httpStatus === 400 ? 'invalid_request_error' : 'service_unavailable',
              code: result.reason ?? 'execution_not_run',
            },
            status: result.status,
            success: false,
          });
        }

        return reply.send({
          ...result,
          output: result.stdout ?? '',
          executionTime: result.durationMs ?? 0,
          testsPassed: result.testResult?.passedCases ?? null,
          testsTotal: result.testResult?.totalCases ?? null,
        });
      } catch (error: unknown) {
        const { getErrorMessage, extractStatusCode, extractErrorType, extractErrorCodeFromObject } =
          await import('@/utils/type-guards');

        const errorMessage = getErrorMessage(error) || 'Code execution failed';
        const statusCode = extractStatusCode(error) ?? 500;
        const errorType = extractErrorType(error) ?? 'internal_error';
        const errorCode = extractErrorCodeFromObject(error) ?? 'internal_error';

        log.error({ error: errorMessage, requestId: request.id }, 'Code execution failed');
        return reply.code(statusCode).send({
          error: {
            message: errorMessage,
            type: errorType,
            code: errorCode,
          },
        });
      }
    },
  });

  log.info('Code Execution API routes registered successfully');
}
