// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Collective Intelligence Routes
 *
 * API endpoints for Collective Intelligence features:
 * - Semantic Memory (Vector Store)
 * - Agentic Workflows
 * - Reasoning Transparency
 * - Self-Critique
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { getSemanticMemoryStore } from '@/core/memory/semantic-memory-store';
import { registerMemoryRoutes } from './memory-routes';
import {
  getAgenticWorkflowEngine,
  validateWorkflowLimits,
  workflowRequiresPlatformAdmin,
  type WorkflowDefinition,
} from '@/core/agentic/agentic-workflow-engine';
import { paidRouteGuard, settlePaidRequest } from '@/services/paid-route-admission';
import { readMaxCostUsd, unpricedWork } from '@/services/paid-route-estimates';
import { getReasoningTransparency } from '@/core/transparency/reasoning-transparency';
import { logger } from '@/utils/logger';
import { getErrorMessage } from '@/utils/type-guards';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';
import { isPlatformAdminRequest } from '@/middleware/auth-middleware';
import { recordSecurityEvent } from '@/services/security-audit-service';
import { getLearningScopeConfig } from '@/config/learning-scope';
import { runRegistry } from '@/core/orchestration/run-registry';
import { moderationGuard } from '@/services/inference-moderation-gate';

const log = logger.child({ component: 'ci-routes' });

// Helper to extract user context from request
function getUserContext(request: FastifyRequest): { organizationId: string; userId?: string } {
  const extendedRequest = request as ExtendedFastifyRequest;
  return {
    organizationId: extendedRequest.organizationId || '',
    userId: extendedRequest.userId,
  };
}

/** 404 for a reasoning trace that does not exist and for one that another organization ran. */
function traceNotFound(reply: FastifyReply, requestId: string): FastifyReply {
  return reply.status(404).send({ error: `Trace for request ${requestId} not found` });
}

// ============================================
// Agentic Workflow Routes
// ============================================

interface CreateWorkflowBody {
  task: string;
  tools?: Array<{ name: string; description: string }>;
}

interface ExecuteWorkflowBody {
  workflowId?: string;
  workflow?: WorkflowDefinition;
  input?: Record<string, unknown>;
}

// ============================================
// Route Registration
// ============================================

export async function registerCollectiveIntelligenceRoutes(server: FastifyInstance): Promise<void> {
  const authenticatedServer = server as FastifyInstance & {
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  };
  // The planner and the workflow steps pick their models at run time, so
  // neither route has a catalog price up front: both are bounded by the
  // client's max_cost (see paid-route-admission).
  const paidCreate = paidRouteGuard({
    endpoint: '/v1/workflows/create',
    family: 'workflows',
  });
  // /v1/workflows/execute admits in the handler, once the definition has been
  // resolved and checked against the server-side limits.
  const paidExecute = paidRouteGuard({
    endpoint: '/v1/workflows/execute',
    family: 'workflows',
  });

  /**
   * Learning scope and guardrails
   * GET /v1/collective-intelligence/learning-scope
   */
  server.get(
    '/v1/collective-intelligence/learning-scope',
    {
      preHandler: [
        authenticatedServer.authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
      ],
      schema: {
        description: 'Returns active collective learning scope and guardrails',
        tags: ['Collective Intelligence'],
        response: {
          200: {
            type: 'object',
            properties: {
              mode: { type: 'string' },
              localModelTrainingEnabled: { type: 'boolean' },
              offlineReflectionEnabled: { type: 'boolean' },
              offlineReflectionCron: { type: 'string' },
              optimizeRoutingEnabled: { type: 'boolean' },
              semanticMemoryEnabled: { type: 'boolean' },
              notes: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userContext = getUserContext(request);

      if (!userContext.organizationId) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }

      return reply.send(getLearningScopeConfig());
    }
  );

  // ==========================================
  // SEMANTIC MEMORY ROUTES
  // ==========================================

  // Store, search, list and delete: memory-routes.ts (end-user scoped).
  await registerMemoryRoutes(server);

  /**
   * Get memory statistics
   * GET /v1/memory/stats
   */
  server.get(
    '/v1/memory/stats',
    {
      preHandler: [
        authenticatedServer.authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
      ],
      schema: {
        description: 'Get semantic memory statistics for organization',
        tags: ['Collective Intelligence'],
        response: {
          200: {
            type: 'object',
            properties: {
              total: { type: 'number' },
              byType: { type: 'object' },
              avgImportance: { type: 'number' },
              avgAccessCount: { type: 'number' },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userContext = getUserContext(request);

      if (!userContext.organizationId) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }

      try {
        const memoryStore = getSemanticMemoryStore();
        const stats = await memoryStore.getStats(userContext.organizationId);

        return reply.send(stats);
      } catch (error) {
        log.error({ error: getErrorMessage(error) }, 'Failed to get memory stats');
        return reply.status(500).send({ error: 'Failed to get memory stats' });
      }
    }
  );

  // ==========================================
  // AGENTIC WORKFLOW ROUTES
  // ==========================================

  /**
   * Create workflow from natural language task
   * POST /v1/workflows/create
   */
  server.post<{
    Body: CreateWorkflowBody;
  }>(
    '/v1/workflows/create',
    {
      preHandler: [
        authenticatedServer.authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        moderationGuard({ route: 'collective' }),
        paidCreate.preHandler,
      ],
      onResponse: paidCreate.onResponse,
      schema: {
        description: 'Create an agentic workflow from a natural language task description',
        tags: ['Collective Intelligence'],
        body: {
          type: 'object',
          required: ['task'],
          properties: {
            max_cost: {
              type: 'number',
              minimum: 0,
              description:
                'Most, in USD, this request may be charged. Required when the work has no catalog price (unless the deployment defines a default); a request whose catalog estimate already exceeds it is refused with 422 max_cost_exceeded.',
            },
            task: { type: 'string', description: 'Natural language task description' },
            tools: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  description: { type: 'string' },
                },
              },
            },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              description: { type: 'string' },
              steps: { type: 'array' },
            },
          },
        },
      },
    },
    async (request: FastifyRequest<{ Body: CreateWorkflowBody }>, reply: FastifyReply) => {
      const { task, tools } = request.body;
      const userContext = getUserContext(request);

      if (!userContext.organizationId) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }

      try {
        const workflowEngine = getAgenticWorkflowEngine();
        const workflow = await workflowEngine.createWorkflowFromTask({
          task,
          context: {
            organizationId: userContext.organizationId,
            userId: userContext.userId,
            requestId: request.id,
            models: [],
            taskType: 'general',
            contextSize: 0,
          },
          availableTools: tools,
        });

        // Stamp the creating organization so the later workflowId lookup in
        // /v1/workflows/execute resolves org-scoped (cross-org ids 404).
        workflow.organizationId = userContext.organizationId;
        workflowEngine.registerWorkflow(workflow);

        log.info({ workflowId: workflow.id, stepCount: workflow.steps.length }, 'Workflow created');

        return reply.send({
          id: workflow.id,
          name: workflow.name,
          description: workflow.description,
          steps: workflow.steps.map((s) => ({
            id: s.id,
            name: s.name,
            type: s.type,
          })),
        });
      } catch (error) {
        const errorMessage = getErrorMessage(error);
        if (errorMessage.includes('No suitable model')) {
          return reply.status(503).send({
            error: {
              code: 'no_suitable_model',
              message: 'No suitable model for workflow planning',
            },
          });
        }
        log.error({ error: errorMessage, requestId: request.id }, 'Failed to create workflow');
        const statusCode =
          error &&
          typeof error === 'object' &&
          'statusCode' in error &&
          typeof (error as { statusCode?: unknown }).statusCode === 'number'
            ? (error as { statusCode: number }).statusCode
            : 500;
        const code =
          error &&
          typeof error === 'object' &&
          'code' in error &&
          typeof (error as { code?: unknown }).code === 'string'
            ? (error as { code: string }).code
            : 'workflow_creation_failed';
        return reply.status(statusCode).send({
          error: {
            code,
            message: errorMessage || 'Failed to create workflow',
            requestId: request.id,
          },
        });
      }
    }
  );

  /**
   * Execute a workflow
   * POST /v1/workflows/execute
   */
  server.post<{
    Body: ExecuteWorkflowBody;
  }>(
    '/v1/workflows/execute',
    {
      // Paid gate (boot invariant, paid-route-gate-invariant.ts): paidExecute.admit
      // once the definition is resolved and checked against the server limits.
      config: { paidGate: 'paid-route-guard:handler' },
      preHandler: [
        authenticatedServer.authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        // SECURITY (ci#652, scoped by the ci#652 follow-up): this route is
        // publicly documented (docs/reference/endpoints/*.md,
        // openapi-spec.json) as tenant-facing for `llm_call`-only workflows,
        // so it CANNOT be gated behind platform-admin unconditionally here —
        // that broke the documented contract. Instead,
        // `workflowRequiresPlatformAdmin()` (agentic-workflow-engine.ts) is
        // run in the handler below, against the RESOLVED workflow
        // definition, and only denies (403) a non-platform-admin caller when
        // the workflow reaches a `tool_call` step (at any nesting depth —
        // parallel/loop/sub_workflow included) naming a tool outside the
        // triage auto-recommendable set or inside
        // `CHAT_AUTO_EXECUTE_BLOCKED_TOOLS`. Those tools (delete_file,
        // file_search, heal_file, ...) still run sandboxed under
        // `TOOLS_BASE_DIR`, never `process.cwd()` (see executeToolStep) —
        // that part of ci#652 is unchanged.
      ],
      onResponse: paidExecute.onResponse,
      schema: {
        description: 'Execute an agentic workflow',
        tags: ['Collective Intelligence'],
        body: {
          type: 'object',
          properties: {
            max_cost: {
              type: 'number',
              minimum: 0,
              description:
                'Most, in USD, this request may be charged. Required when the work has no catalog price (unless the deployment defines a default); a request whose catalog estimate already exceeds it is refused with 422 max_cost_exceeded.',
            },
            workflowId: { type: 'string', description: 'ID of registered workflow to execute' },
            workflow: { type: 'object', description: 'Inline workflow definition' },
            input: { type: 'object', description: 'Input variables for the workflow' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              workflowId: { type: 'string' },
              status: { type: 'string' },
              finalOutput: {},
              totalDuration: { type: 'number' },
              totalCost: { type: 'number' },
              steps: { type: 'array' },
            },
          },
        },
      },
    },
    async (request: FastifyRequest<{ Body: ExecuteWorkflowBody }>, reply: FastifyReply) => {
      const { workflowId, workflow: inlineWorkflow, input } = request.body;
      const userContext = getUserContext(request);

      if (!userContext.organizationId) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }

      try {
        const workflowEngine = getAgenticWorkflowEngine();

        // Get workflow from ID or use inline definition
        let workflow: WorkflowDefinition | undefined;

        if (workflowId) {
          const found = workflowEngine.getWorkflow(workflowId);
          // SECURITY: a registered workflow belongs to the organization that
          // created it. Cross-org ids (and unknown ids) are indistinguishable
          // 404s — existence is not leaked and execution never starts.
          // FAIL CLOSED: a registered workflow with no organization stamp belongs to
          // nobody, so nobody may execute it (the creation route always stamps).
          if (!found || !found.organizationId || found.organizationId !== userContext.organizationId) {
            return reply.status(404).send({ error: `Workflow ${workflowId} not found` });
          }
          workflow = found;
        } else if (inlineWorkflow) {
          workflow = inlineWorkflow;
        } else {
          return reply
            .status(400)
            .send({ error: 'Either workflowId or workflow must be provided' });
        }

        // SECURITY: scoped platform-admin gate (see the preHandler comment
        // above). Runs against the RESOLVED workflow — whether it came from
        // `workflowId` or the inline body — since `/v1/workflows/create`
        // (which registers a workflow for later execution by id) is not
        // itself platform-admin gated.
        if (workflowRequiresPlatformAdmin(workflow) && !isPlatformAdminRequest(request)) {
          log.warn(
            {
              userId: userContext.userId,
              organizationId: userContext.organizationId,
              workflowId: workflowId || workflow.id,
            },
            'workflows/execute: denied — workflow reaches a tool_call outside the tenant-safe set and caller is not a platform admin'
          );
          await recordSecurityEvent({
            eventType: 'platform_admin_check_failed',
            severity: 'warning',
            message: 'Non-platform-admin tenant attempted to execute a workflow with a gated tool_call',
            userId: userContext.userId,
            organizationId: userContext.organizationId,
            metadata: { workflowId: workflowId || workflow.id, route: '/v1/workflows/execute' },
          });
          return reply.status(403).send({
            error: 'Forbidden',
            message: 'Platform administrator privileges required to execute this workflow',
          });
        }

        // The definition is client-controlled; ceilings are server-side (S0-04).
        const limitCheck = validateWorkflowLimits(workflow);
        if (!limitCheck.ok) {
          return reply.status(400).send({
            error: { code: 'workflow_limits_exceeded', message: limitCheck.reason },
          });
        }

        // Hold the client's ceiling before any provider call.
        if (!(await paidExecute.admit(request, reply, unpricedWork(readMaxCostUsd(request.body))))) {
          return reply;
        }

        const result = await workflowEngine.execute({
          workflow,
          input,
          organizationId: userContext.organizationId,
          userId: userContext.userId,
        });

        // Charge what the run measured: the adapter-priced cost of every provider
        // call (failed attempts included), the base tier on the tokens when a
        // provider priced nothing, and nothing when no call was made.
        await settlePaidRequest(request, {
          costUsd: result.totalCost,
          usage:
            result.totalTokens > 0
              ? {
                  promptTokens: Math.floor(result.totalTokens * 0.75),
                  completionTokens: result.totalTokens - Math.floor(result.totalTokens * 0.75),
                }
              : undefined,
          free: result.llmCalls === 0,
          strategy: 'agentic-workflow',
        });

        log.info(
          {
            workflowId: result.workflowId,
            status: result.status,
            duration: result.totalDuration,
          },
          'Workflow executed'
        );

        return reply.send({
          workflowId: result.workflowId,
          status: result.status,
          finalOutput: result.finalOutput,
          totalDuration: result.totalDuration,
          totalCost: result.totalCost,
          steps: result.steps.map((s) => ({
            stepId: s.stepId,
            status: s.status,
            output: s.output,
            error: s.error,
            durationMs: s.durationMs,
          })),
        });
      } catch (error) {
        log.error({ error: getErrorMessage(error) }, 'Failed to execute workflow');
        return reply.status(500).send({ error: 'Failed to execute workflow' });
      }
    }
  );

  // ==========================================
  // DURABLE RUN ROUTES (V3-0006)
  // ==========================================

  /**
   * Get a durable run with its branch tasks. Org-scoped: another
   * organization's run is a 404, identical to an unknown id.
   * GET /v1/runs/:runId
   */
  server.get<{ Params: { runId: string } }>(
    '/v1/runs/:runId',
    {
      preHandler: [
        authenticatedServer.authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
      ],
    },
    async (request: FastifyRequest<{ Params: { runId: string } }>, reply: FastifyReply) => {
      const userContext = getUserContext(request);
      if (!userContext.organizationId) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }
      const run = await runRegistry.getRun(request.params.runId, userContext.organizationId);
      if (!run) {
        return reply.status(404).send({ error: 'Not found' });
      }
      return reply.send({
        run: {
          runId: run.runId,
          status: run.status,
          strategy: run.strategy,
          startedAt: run.startedAt,
          tasks: Array.from(run.tasks.values()).map((t) => ({
            branchKey: t.branchKey,
            seq: t.seq,
            type: t.type,
            status: t.status,
            attempt: t.attempt,
            dependsOn: t.dependsOn,
            modelId: t.modelId ?? null,
            errorClass: t.errorClass ?? null,
            latencyMs: t.latencyMs ?? null,
            totalTokens: t.totalTokens ?? null,
            costUsd: t.costUsd ?? null,
          })),
        },
      });
    }
  );

  /**
   * Cooperative cancel for a durable run. Org-scoped (the org check happens
   * BEFORE the abort fires) and idempotent: cancelling an already-terminal
   * run reports its current status.
   * POST /v1/runs/:runId/cancel
   */
  server.post<{ Params: { runId: string } }>(
    '/v1/runs/:runId/cancel',
    {
      preHandler: [
        authenticatedServer.authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
      ],
    },
    async (request: FastifyRequest<{ Params: { runId: string } }>, reply: FastifyReply) => {
      const userContext = getUserContext(request);
      if (!userContext.organizationId) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }
      const run = await runRegistry.getRun(request.params.runId, userContext.organizationId);
      if (!run) {
        return reply.status(404).send({ error: 'Not found' });
      }
      if (run.status === 'running') {
        await runRegistry.cancelRun(request.params.runId);
      }
      const after = await runRegistry.getRun(request.params.runId, userContext.organizationId);
      return reply.send({ runId: request.params.runId, status: after?.status ?? 'cancelled' });
    }
  );

  // ==========================================
  // REASONING TRANSPARENCY ROUTES
  // ==========================================

  /**
   * Get reasoning trace for a request
   * GET /v1/reasoning/:requestId
   */
  server.get<{
    Params: { requestId: string };
  }>(
    '/v1/reasoning/:requestId',
    {
      preHandler: [
        authenticatedServer.authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
      ],
      schema: {
        description: 'Get reasoning transparency trace for a request',
        tags: ['Collective Intelligence'],
        params: {
          type: 'object',
          properties: {
            requestId: { type: 'string' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              requestId: { type: 'string' },
              timestamp: { type: 'number' },
              summary: { type: 'string' },
              modelSelection: { type: 'object' },
              strategySelection: { type: 'object' },
              execution: { type: 'object' },
              quality: { type: 'object' },
            },
          },
        },
      },
    },
    async (request: FastifyRequest<{ Params: { requestId: string } }>, reply: FastifyReply) => {
      const { requestId } = request.params;

      try {
        const { organizationId } = getUserContext(request);
        const trace = getReasoningTransparency().getTraceForOrganization(requestId, organizationId);
        if (!trace) return traceNotFound(reply, requestId);

        return reply.send(trace);
      } catch (error) {
        log.error({ error: getErrorMessage(error) }, 'Failed to get reasoning trace');
        return reply.status(500).send({ error: 'Failed to get reasoning trace' });
      }
    }
  );

  /**
   * Get human-readable explanation for a request
   * GET /v1/reasoning/:requestId/explain
   */
  server.get<{
    Params: { requestId: string };
  }>(
    '/v1/reasoning/:requestId/explain',
    {
      preHandler: [
        authenticatedServer.authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
      ],
      schema: {
        description: 'Get human-readable explanation of AI decision-making for a request',
        tags: ['Collective Intelligence'],
        params: {
          type: 'object',
          properties: {
            requestId: { type: 'string' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              explanation: { type: 'string' },
            },
          },
        },
      },
    },
    async (request: FastifyRequest<{ Params: { requestId: string } }>, reply: FastifyReply) => {
      const { requestId } = request.params;

      try {
        const { organizationId } = getUserContext(request);
        const transparency = getReasoningTransparency();
        const explanation = transparency.explainDecisionForOrganization(requestId, organizationId);
        if (explanation === null) return traceNotFound(reply, requestId);

        return reply.send({ explanation });
      } catch (error) {
        log.error({ error: getErrorMessage(error) }, 'Failed to explain decision');
        return reply.status(500).send({ error: 'Failed to explain decision' });
      }
    }
  );

  // ==========================================
  // SELF-CRITIQUE ROUTES
  // ==========================================

  /**
   * Get self-critique configuration
   * GET /v1/critique/config
   */
  server.get(
    '/v1/critique/config',
    {
      preHandler: [
        authenticatedServer.authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
      ],
      schema: {
        description: 'Get self-critique engine configuration',
        tags: ['Collective Intelligence'],
        response: {
          200: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
              mode: { type: 'string' },
              maxIterations: { type: 'number' },
              minQualityThreshold: { type: 'number' },
            },
          },
        },
      },
    },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      try {
        // Return default configuration
        return reply.send({
          enabled: true,
          mode: 'same-model',
          maxIterations: 2,
          minQualityThreshold: 0.8,
          includeImprovement: true,
        });
      } catch (error) {
        log.error({ error: getErrorMessage(error) }, 'Failed to get critique config');
        return reply.status(500).send({ error: 'Failed to get critique config' });
      }
    }
  );

  log.info('✅ Collective Intelligence routes registered');
}
