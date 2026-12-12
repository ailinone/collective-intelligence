// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import type { FastifyInstance } from 'fastify';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { authenticate, isPlatformAdminRequest } from '@/middleware/auth-middleware';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';
import {
  requireTenantContext,
  getTenantContext,
} from '@/api/middleware/tenant-isolation-middleware';
import { requirePermission } from '@/middleware/require-permission-middleware';
import {
  createInvoice,
  createSubscription,
  getBillingConfig,
  getInvoice,
  listInvoices,
  listSubscriptions,
  markInvoicePaid,
  upsertBillingConfig,
  cancelSubscription,
  listAvailableBillingPlans,
  listPaymentMethodsForOrganization,
  createSetupIntentForOrganization,
  attachPaymentMethodToOrganization,
  detachPaymentMethodFromOrganization,
  findOverlappingInvoice,
} from '@/services/billing-service';
import { aggregateUsageCosts } from '@/services/billing-usage-aggregation';
import { getBillingPlan, getBillingPrice } from '@/services/billing-plan-service';
import { evaluateSelfServiceSubscription } from './subscription-self-service-policy';
import { InvoicePeriodOverlapError } from '@/utils/custom-errors';
import type {
  BillingConfig,
  BillingSubscription,
  BillingPlan,
  BillingPaymentMethod,
  BillingSetupIntent,
  CreateInvoiceRequest,
  Invoice,
  SubscriptionRequest,
} from '@/types';
import { recordSecurityEvent } from '@/services/security-audit-service';

interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
  };
}

// SECURITY (billing fraud, follow-up to #654): `BillingProfile.currency` /
// `taxRate` feed EVERY invoice for an org — including the ones the daily
// usage-reconciliation job creates with no request body at all
// (`createUsageInvoiceFromUsage` -> `createInvoice` falls back to
// `profile.currency`/`profile.taxRate` whenever the caller doesn't supply
// them). #654 stopped a self-service caller from dictating `currency` on the
// invoice body itself, but left this config route free to write an arbitrary
// string / a negative tax rate into that same profile, which every future
// invoice (self-service or automated) then reads back. Keep this list small
// and explicit; extend it only when real multi-currency billing lands, never
// widen it back to free text.
const SUPPORTED_BILLING_CURRENCIES = ['USD'] as const;

export async function registerEnterpriseBillingRoutes(server: FastifyInstance): Promise<void> {
  const hasSchema = (schemaId: string): boolean => {
    // Fastify has getSchema method but it's not in the public types
    // We check if the method exists at runtime
    interface FastifyWithSchema {
      getSchema?: (id: string) => unknown;
    }
    const fastifyInstance = server as FastifyWithSchema;
    if (typeof fastifyInstance.getSchema === 'function') {
      return Boolean(fastifyInstance.getSchema(schemaId));
    }
    return false;
  };

  if (!hasSchema('InvoiceItem')) {
    server.addSchema({
      $id: 'InvoiceItem',
      type: 'object',
      properties: {
        id: { type: 'string' },
        description: { type: 'string' },
        quantity: { type: 'number' },
        unitPrice: { type: 'number' },
        total: { type: 'number' },
        metadata: { type: 'object' },
      },
      required: ['description', 'quantity', 'unitPrice', 'total'],
      additionalProperties: true,
    });
  }

  if (!hasSchema('Invoice')) {
    server.addSchema({
      $id: 'Invoice',
      type: 'object',
      properties: {
        id: { type: 'string' },
        organizationId: { type: 'string' },
        userId: { type: 'string' },
        periodStart: { type: 'number' },
        periodEnd: { type: 'number' },
        items: {
          type: 'array',
          items: { $ref: 'InvoiceItem' },
        },
        subtotal: { type: 'number' },
        tax: { type: 'number' },
        total: { type: 'number' },
        currency: { type: 'string' },
        status: {
          type: 'string',
          enum: ['draft', 'pending', 'paid', 'overdue', 'cancelled'],
        },
        dueDate: { type: 'number' },
        createdAt: { type: 'number' },
        paidAt: { type: 'number' },
        hostedInvoiceUrl: { type: 'string' },
        stripeInvoiceId: { type: 'string' },
        stripePaymentIntentId: { type: 'string' },
        stripeCustomerId: { type: 'string' },
        lastSyncedAt: { type: 'number' },
        metadata: { type: 'object' },
      },
      required: [
        'id',
        'organizationId',
        'periodStart',
        'periodEnd',
        'subtotal',
        'tax',
        'total',
        'currency',
        'status',
        'dueDate',
        'createdAt',
      ],
      additionalProperties: true,
    });
  }

  if (!hasSchema('BillingSubscription')) {
    server.addSchema({
      $id: 'BillingSubscription',
      type: 'object',
      properties: {
        id: { type: 'string' },
        organizationId: { type: 'string' },
        plan: { type: 'string' },
        status: { type: 'string', enum: ['active', 'cancelled', 'expired'] },
        billingCycle: { type: 'string', enum: ['monthly', 'yearly'] },
        amount: { type: 'number' },
        currency: { type: 'string' },
        startDate: { type: 'number' },
        endDate: { type: 'number' },
        priceId: { type: 'string' },
        stripeSubscriptionId: { type: 'string' },
        stripeCustomerId: { type: 'string' },
        stripeStatus: { type: 'string' },
        currentPeriodStart: { type: 'number' },
        currentPeriodEnd: { type: 'number' },
        cancelAtPeriodEnd: { type: 'boolean' },
        defaultPaymentMethodId: { type: 'string' },
        metadata: { type: 'object' },
      },
      required: [
        'id',
        'organizationId',
        'plan',
        'status',
        'billingCycle',
        'amount',
        'currency',
        'startDate',
      ],
      additionalProperties: true,
    });
  }

  server.get<{ Reply: { config: BillingConfig | null } | ApiErrorResponse }>(
    '/v1/enterprise/billing/config',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'Get billing configuration',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
        requirePermission('billing:read'),
      ],
    },
    async (request, reply) => {
      const { organizationId } = getTenantContext(request);
      const config = await getBillingConfig(organizationId);
      return reply.send({ config });
    }
  );

  server.get<{ Reply: { methods: BillingPaymentMethod[] } | ApiErrorResponse }>(
    '/v1/enterprise/billing/payment-methods',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'List payment methods',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        response: {
          200: {
            type: 'object',
            properties: {
              methods: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    brand: { type: 'string' },
                    last4: { type: 'string' },
                    expMonth: { type: 'number' },
                    expYear: { type: 'number' },
                    funding: { type: 'string' },
                    country: { type: 'string' },
                    customerId: { type: 'string' },
                    default: { type: 'boolean' },
                  },
                },
              },
            },
          },
        },
      },
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
        requirePermission('billing:read'),
      ],
    },
    async (request, reply) => {
      const { organizationId } = getTenantContext(request);
      const methods = await listPaymentMethodsForOrganization(organizationId);
      return reply.send({ methods });
    }
  );

  server.post<{ Reply: BillingSetupIntent | ApiErrorResponse }>(
    '/v1/enterprise/billing/payment-methods/setup-intent',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'Create payment method setup intent',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
        requirePermission('billing:update'),
      ],
    },
    async (request, reply) => {
      const { organizationId } = getTenantContext(request);
      const intent = await createSetupIntentForOrganization(organizationId);
      return reply.send(intent);
    }
  );

  server.post<{
    Body: { paymentMethodId: string; setDefault?: boolean };
    Reply: BillingPaymentMethod | ApiErrorResponse;
  }>(
    '/v1/enterprise/billing/payment-methods/attach',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'Attach payment method to organization',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        body: {
          type: 'object',
          properties: {
            paymentMethodId: { type: 'string' },
            setDefault: { type: 'boolean' },
          },
          required: ['paymentMethodId'],
          additionalProperties: false,
        },
      },
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
        requirePermission('billing:update'),
      ],
    },
    async (request, reply) => {
      const { organizationId } = getTenantContext(request);
      const method = await attachPaymentMethodToOrganization(
        organizationId,
        request.body.paymentMethodId,
        request.body.setDefault ?? true
      );
      return reply.send(method);
    }
  );

  server.delete<{ Params: { paymentMethodId: string }; Reply: ApiErrorResponse | void }>(
    '/v1/enterprise/billing/payment-methods/:paymentMethodId',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'Detach payment method',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
        requirePermission('billing:update'),
      ],
    },
    async (request, reply) => {
      const { organizationId } = getTenantContext(request);
      await detachPaymentMethodFromOrganization(organizationId, request.params.paymentMethodId);
      return reply.status(204).send();
    }
  );

  server.put<{
    Body: {
      billingEmail: string;
      paymentMethod?: string;
      defaultPaymentMethodId?: string;
      autoPay?: boolean;
      taxRate?: number;
      currency?: string;
      metadata?: Record<string, unknown>;
    };
    Reply: ApiErrorResponse | void;
  }>(
    '/v1/enterprise/billing/config',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'Update billing configuration',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        body: {
          type: 'object',
          properties: {
            billingEmail: { type: 'string', format: 'email' },
            paymentMethod: { type: 'string' },
            defaultPaymentMethodId: { type: 'string' },
            autoPay: { type: 'boolean' },
            taxRate: { type: 'number', minimum: 0, maximum: 1 },
            currency: { type: 'string', enum: [...SUPPORTED_BILLING_CURRENCIES] },
            metadata: { type: 'object' },
          },
          required: ['billingEmail'],
          additionalProperties: false,
        },
      },
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
        requirePermission('billing:update'),
      ],
    },
    async (request, reply) => {
      const { organizationId, userId } = getTenantContext(request);

      // SECURITY (billing fraud, follow-up to #654): currency/taxRate are
      // written into the org's billing profile and read back by every future
      // invoice (self-service AND the daily usage job), so — unlike
      // billingEmail/paymentMethod/autoPay/metadata, which any org admin may
      // still manage here — only a platform admin may change them.
      if (
        (request.body.currency !== undefined || request.body.taxRate !== undefined) &&
        !isPlatformAdminRequest(request)
      ) {
        await recordSecurityEvent({
          eventType: 'billing_config_currency_tax_rate_denied',
          severity: 'critical',
          message: 'Non-platform-admin attempted to change billing currency/taxRate.',
          organizationId,
          userId,
          metadata: {
            route: request.url,
          },
        });
        return reply.status(403).send({
          error: {
            code: 'billing_currency_tax_rate_forbidden',
            message:
              'Currency and tax rate are restricted to platform administrators; contact support to change them.',
          },
        });
      }

      await upsertBillingConfig({
        ...request.body,
        organizationId,
      });

      return reply.status(204).send();
    }
  );

  server.get<{
    Querystring: { refresh?: string };
    Reply: { plans: BillingPlan[] } | ApiErrorResponse;
  }>(
    '/v1/enterprise/billing/plans',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'List available billing plans',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        querystring: {
          type: 'object',
          properties: {
            refresh: { type: 'string', enum: ['true', 'false'] },
          },
        },
      },
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
      ],
    },
    async (request, reply) => {
      getTenantContext(request); // Ensures tenant context is present
      // `refresh` re-syncs the GLOBAL plan catalog from Stripe (writes shared
      // rows, calls the platform's Stripe account): an operator action. For
      // anyone else the flag is ignored and the cached catalog is served.
      const refresh = request.query.refresh === 'true' && isPlatformAdminRequest(request);
      const plans = await listAvailableBillingPlans(refresh);
      return reply.send({ plans });
    }
  );

  server.post<{
    Body: Omit<CreateInvoiceRequest, 'organizationId'> & { organizationId?: string };
    Reply: Invoice | ApiErrorResponse;
  }>(
    '/v1/enterprise/billing/invoices',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'Create invoice',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        body: {
          type: 'object',
          properties: {
            organizationId: { type: 'string' },
            periodStart: { type: 'number' },
            periodEnd: { type: 'number' },
            costMetrics: { type: 'object' },
            costEvents: {
              type: 'array',
              items: { type: 'object' },
            },
            items: {
              type: 'array',
              items: { $ref: 'InvoiceItem' },
            },
            currency: { type: 'string' },
            metadata: { type: 'object' },
          },
          required: ['periodStart', 'periodEnd'],
          additionalProperties: false,
        },
        response: {
          200: { $ref: 'Invoice' },
          403: {
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  code: { type: 'string' },
                  message: { type: 'string' },
                },
                required: ['code', 'message'],
                additionalProperties: false,
              },
            },
            required: ['error'],
            additionalProperties: false,
          },
        },
      },
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
        requirePermission('billing:update'),
      ],
    },
    async (request, reply) => {
      const extendedRequest = request as ExtendedFastifyRequest;
      const tenantContext = extendedRequest.tenantContext || getTenantContext(request);
      if (!tenantContext || !tenantContext.organizationId) {
        if (!reply.sent) {
          return reply.status(403).send({
            error: {
              code: 'tenant_context_required',
              message: 'Tenant context is required for this operation.',
            },
          });
        }
        return reply;
      }

      if (
        request.body.organizationId &&
        request.body.organizationId !== tenantContext.organizationId
      ) {
        await recordSecurityEvent({
          eventType: 'organization_mismatch',
          severity: 'critical',
          message: 'Attempted to create invoice for mismatched organization.',
          organizationId: tenantContext.organizationId,
          userId: tenantContext.userId,
          metadata: {
            attemptedOrganizationId: request.body.organizationId,
            route: request.url,
          },
        });
        return reply.status(403).send({
          error: {
            code: 'organization_mismatch',
            message: 'Organization in payload does not match authenticated tenant.',
          },
        });
      }

      // SECURITY (billing fraud): self-service callers must never dictate
      // their own invoice line-item amounts — `items`/`costMetrics`/
      // `costEvents` are only trustworthy when computed server-side from real
      // usage. A caller-supplied `items`/`costMetrics`/`costEvents` payload is
      // only honoured for genuine platform admins (e.g. correcting billing);
      // everyone else gets amounts computed here from actual usage data.
      const suppliesManualLineItems =
        request.body.items !== undefined ||
        request.body.costMetrics !== undefined ||
        request.body.costEvents !== undefined;

      if (suppliesManualLineItems && !isPlatformAdminRequest(request)) {
        await recordSecurityEvent({
          eventType: 'billing_manual_invoice_items_denied',
          severity: 'critical',
          message: 'Non-platform-admin attempted to submit manual invoice line items.',
          organizationId: tenantContext.organizationId,
          userId: tenantContext.userId,
          metadata: {
            route: request.url,
          },
        });
        return reply.status(403).send({
          error: {
            code: 'manual_invoice_items_forbidden',
            message:
              'Manual invoice items are restricted to platform administrators; self-service invoices are computed from usage.',
          },
        });
      }

      const invoicePayload: Omit<CreateInvoiceRequest, 'organizationId'> & {
        organizationId: string;
      } = {
        ...request.body,
        organizationId: tenantContext.organizationId,
      };

      if (!isPlatformAdminRequest(request)) {
        // SECURITY (billing fraud): the period must be closed and already
        // elapsed. The daily usage job (createUsageInvoiceFromUsage) skips any
        // period that already has an invoice with the exact same bounds, so a
        // self-service invoice for a still-open window (e.g. today, created
        // early with little usage) would suppress the real invoice for it.
        const { periodStart, periodEnd } = request.body;
        if (
          !Number.isFinite(periodStart) ||
          !Number.isFinite(periodEnd) ||
          periodStart >= periodEnd ||
          periodEnd > Date.now()
        ) {
          return reply.status(400).send({
            error: {
              code: 'invalid_invoice_period',
              message:
                'Self-service invoices must cover a period that has already ended (periodStart < periodEnd <= now).',
            },
          });
        }

        // Never invoice the same usage twice: amounts are now computed from
        // real usage and charged automatically, so a period that overlaps an
        // existing invoice would double-bill the organization.
        const overlapping = await findOverlappingInvoice(
          tenantContext.organizationId,
          new Date(periodStart),
          new Date(periodEnd)
        );
        if (overlapping) {
          return reply.status(409).send({
            error: {
              code: 'invoice_period_overlap',
              message: 'An existing invoice already covers part of this period.',
            },
          });
        }

        const { metrics, events } = await aggregateUsageCosts({
          organizationId: tenantContext.organizationId,
          periodStart: new Date(periodStart),
          periodEnd: new Date(periodEnd),
        });
        invoicePayload.costMetrics = metrics;
        invoicePayload.costEvents = events;
        // Usage costs are USD-denominated and there is no FX conversion: a
        // caller-chosen currency would re-denominate the same number (e.g.
        // 42 USD billed as 42 of a weaker currency). The server decides it.
        delete invoicePayload.currency;
      }

      try {
        const invoice = await createInvoice(invoicePayload);
        return reply.send(invoice);
      } catch (error: unknown) {
        // Belt-and-suspenders backstop to the findOverlappingInvoice check
        // above: that SELECT-then-INSERT is still check-then-act, so a
        // concurrent request (another self-service call, or the daily usage
        // job) can slip in between. createInvoice() turns the resulting DB
        // exclusion-constraint violation into InvoicePeriodOverlapError —
        // surface it the same way the pre-check above already does, instead
        // of letting a raw 500 leak.
        if (error instanceof InvoicePeriodOverlapError) {
          return reply.status(409).send({
            error: {
              code: 'invoice_period_overlap',
              message: 'An existing invoice already covers part of this period.',
            },
          });
        }
        throw error;
      }
    }
  );

  server.get<{ Reply: { invoices: Invoice[] } | ApiErrorResponse }>(
    '/v1/enterprise/billing/invoices',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'List invoices',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
        requirePermission('billing:read'),
      ],
    },
    async (request, reply) => {
      const { organizationId } = getTenantContext(request);
      const invoices = await listInvoices(organizationId);
      return reply.send({ invoices });
    }
  );

  server.get<{ Params: { invoiceId: string }; Reply: Invoice | ApiErrorResponse }>(
    '/v1/enterprise/billing/invoices/:invoiceId',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'Get invoice by ID',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        params: {
          type: 'object',
          required: ['invoiceId'],
          properties: {
            invoiceId: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          200: { $ref: 'Invoice' },
          404: {
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  code: { type: 'string' },
                  message: { type: 'string' },
                },
              },
            },
          },
        },
      },
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
        requirePermission('billing:read'),
      ],
    },
    async (request, reply) => {
      const { organizationId } = getTenantContext(request);
      const invoice = await getInvoice(organizationId, request.params.invoiceId);
      if (!invoice) {
        return reply.status(404).send({
          error: {
            code: 'invoice_not_found',
            message: 'Invoice not found or inaccessible.',
          },
        });
      }
      return reply.send(invoice);
    }
  );

  server.post<{ Params: { invoiceId: string } }>(
    '/v1/enterprise/billing/invoices/:invoiceId/pay',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'Mark invoice as paid',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        params: {
          type: 'object',
          required: ['invoiceId'],
          properties: {
            invoiceId: { type: 'string', format: 'uuid' },
          },
        },
      },
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
        requirePermission('billing:update'),
      ],
    },
    async (request, reply) => {
      const { organizationId } = getTenantContext(request);
      await markInvoicePaid(organizationId, request.params.invoiceId, {
        allowManualMark: isPlatformAdminRequest(request),
      });
      return reply.status(204).send();
    }
  );

  server.post<{
    Body: Omit<SubscriptionRequest, 'organizationId'> & { organizationId?: string };
    Reply: BillingSubscription | ApiErrorResponse;
  }>(
    '/v1/enterprise/billing/subscriptions',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'Create subscription',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        body: {
          type: 'object',
          required: ['plan', 'billingCycle'],
          properties: {
            organizationId: { type: 'string' },
            // No fixed enum: `plan` is not drawn from a single closed set in this
            // system (see the `SubscriptionRequest.plan` doc comment in
            // types/index.ts for why) — but it was previously unbounded (any
            // string, including empty), before being persisted and sent to
            // Stripe subscription metadata. Bound it to a slug-shaped string,
            // matching real plan identifiers seen across this codebase
            // (e.g. 'sandbox', 'professional', 'team', 'starter', 'enterprise').
            plan: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' },
            billingCycle: { type: 'string', enum: ['monthly', 'yearly'] },
            amount: { type: 'number', minimum: 0 },
            currency: { type: 'string' },
            paymentMethodId: { type: 'string' },
            priceId: { type: 'string' },
            trialDays: { type: 'number', minimum: 0 },
            cancelAtPeriodEnd: { type: 'boolean' },
            metadata: { type: 'object' },
          },
          additionalProperties: false,
        },
        response: {
          200: { $ref: 'BillingSubscription' },
          403: {
            type: 'object',
            properties: {
              error: {
                type: 'object',
                properties: {
                  code: { type: 'string' },
                  message: { type: 'string' },
                },
                required: ['code', 'message'],
                additionalProperties: false,
              },
            },
            required: ['error'],
            additionalProperties: false,
          },
        },
      },
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
        requirePermission('billing:update'),
      ],
    },
    async (request, reply) => {
      const extendedRequest = request as ExtendedFastifyRequest;
      const tenantContext = extendedRequest.tenantContext || getTenantContext(request);
      if (!tenantContext || !tenantContext.organizationId) {
        if (!reply.sent) {
          return reply.status(403).send({
            error: {
              code: 'tenant_context_required',
              message: 'Tenant context is required for this operation.',
            },
          });
        }
        return reply;
      }

      if (
        request.body.organizationId &&
        request.body.organizationId !== tenantContext.organizationId
      ) {
        await recordSecurityEvent({
          eventType: 'organization_mismatch',
          severity: 'critical',
          message: 'Attempted to create subscription for mismatched organization.',
          organizationId: tenantContext.organizationId,
          userId: tenantContext.userId,
          metadata: {
            attemptedOrganizationId: request.body.organizationId,
            route: request.url,
          },
        });
        return reply.status(403).send({
          error: {
            code: 'organization_mismatch',
            message: 'Organization in payload does not match authenticated tenant.',
          },
        });
      }

      const { organizationId: _ignoredOrgId, ...payload } = request.body;

      // Tenant self-service: price fields and the plan come from the catalog only.
      if (!isPlatformAdminRequest(request)) {
        const price = payload.priceId ? await getBillingPrice(payload.priceId) : null;
        const plan = price ? await getBillingPlan(price.billingPlanId) : null;
        const decision = evaluateSelfServiceSubscription(
          payload,
          price,
          plan,
          tenantContext.organizationId
        );
        if (!decision.ok) {
          return reply.status(decision.status).send({
            error: { code: decision.code, message: decision.message },
          });
        }
        payload.plan = decision.plan;
      }

      const subscription = await createSubscription({
        ...payload,
        organizationId: tenantContext.organizationId,
      });

      return reply.send(normalizeSubscriptionResponse(subscription, tenantContext.organizationId));
    }
  );

  server.get<{ Reply: { subscriptions: BillingSubscription[] } | ApiErrorResponse }>(
    '/v1/enterprise/billing/subscriptions',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'List subscriptions',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
        requirePermission('billing:read'),
      ],
    },
    async (request, reply) => {
      const { organizationId } = getTenantContext(request);
      const subscriptions = await listSubscriptions(organizationId);
      return reply.send({ subscriptions });
    }
  );

  server.post<{
    Params: { subscriptionId: string };
    Body: { cancelAtPeriodEnd?: boolean };
    Reply: ApiErrorResponse | void;
  }>(
    '/v1/enterprise/billing/subscriptions/:subscriptionId/cancel',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'Cancel subscription',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
        requirePermission('billing:update'),
      ],
    },
    async (request, reply) => {
      const { organizationId } = getTenantContext(request);
      await cancelSubscription(
        organizationId,
        request.params.subscriptionId,
        request.body.cancelAtPeriodEnd ?? true
      );

      return reply.status(204).send();
    }
  );
}

function normalizeSubscriptionResponse(
  subscription: BillingSubscription,
  fallbackOrganizationId: string
): BillingSubscription {
  const now = Date.now();
  return {
    ...subscription,
    organizationId: subscription.organizationId ?? fallbackOrganizationId,
    amount: typeof subscription.amount === 'number' ? subscription.amount : 0,
    currency: subscription.currency ?? 'USD',
    startDate: typeof subscription.startDate === 'number' ? subscription.startDate : now,
  };
}
