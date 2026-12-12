// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Script para configurar organizações enterprise em produção
 * 
 * Este script usa os serviços existentes da aplicação para:
 * 1. Criar/verificar usuários
 * 2. Criar/verificar organizações
 * 3. Atribuir role owner aos usuários
 * 4. Atualizar tier para enterprise
 * 5. Criar subscription enterprise (opcional)
 * 
 * IMPORTANTE: Este script NÃO hardcodeia dados no código.
 * Todos os dados são criados através dos serviços existentes,
 * como um cliente real faria ao se cadastrar.
 */

import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { logger } from '@/utils/logger';
import { assignRoleToUser } from '@/services/rbac-service';
import {
  ensureOrganizationByName,
  ensureUserInOrganization,
} from './lib/provision-principal';
import { createSubscription } from '@/services/billing-service';
import { prisma } from '@/database/client';
import { syncDefaultRoles } from '@/services/rbac-sync-service';
import { requireSecretEnv } from './lib/provisioning-secrets';

const log = logger.child({ script: 'setup-enterprise-organizations' });

interface OrganizationSetup {
  name: string;
  ownerEmail: string;
  ownerName: string;
  ownerPassword: string;
  tier: 'enterprise';
  trialDays?: number;
}

/**
 * Configuração das organizações a serem criadas
 * 
 * IMPORTANTE: Este array deve ser configurado via variáveis de ambiente
 * ou passado como parâmetro. NÃO hardcode dados de clientes aqui.
 * 
 * Para adicionar uma nova organização, configure as variáveis de ambiente:
 * - SETUP_ORG_<n>_NAME: Nome da organização
 * - SETUP_ORG_<n>_OWNER_EMAIL: Email do owner
 * - SETUP_ORG_<n>_OWNER_NAME: Nome do owner
 * - SETUP_ORG_<n>_OWNER_PASSWORD (ou SETUP_OWNER_PASSWORD): Senha do owner,
 *   obrigatória (sem valor padrão; o script falha se ausente)
 * - SETUP_ORG_<n>_TRIAL_DAYS: Dias de trial (opcional)
 *
 * A senha só é usada quando o usuário ainda não existe e nunca é impressa.
 */
export function buildOrganizationsToSetup(
  env: Record<string, string | undefined> = process.env
): OrganizationSetup[] {
  const organizations: OrganizationSetup[] = [];

  // Carregar configuração da Ailin One, Inc. (organização interna)
  if (env.SETUP_AILIN_ORG === 'true' || env.SETUP_ALL_ORGS === 'true') {
    organizations.push({
      name: env.AILIN_ORG_NAME || 'Ailin One, Inc.',
      ownerEmail: env.AILIN_OWNER_EMAIL || 'admin@ailin.one',
      ownerName: env.AILIN_OWNER_NAME || 'Ailin Admin',
      ownerPassword: requireSecretEnv(
        env,
        ['AILIN_OWNER_PASSWORD', 'SETUP_OWNER_PASSWORD'],
        'Owner password for the internal organization'
      ),
      tier: 'enterprise',
    });
  }

  // Formato: SETUP_ORG_1_NAME, SETUP_ORG_1_OWNER_EMAIL, etc.
  let orgIndex = 1;
  while (env[`SETUP_ORG_${orgIndex}_NAME`]) {
    const name = env[`SETUP_ORG_${orgIndex}_NAME`]!;
    const ownerEmail = env[`SETUP_ORG_${orgIndex}_OWNER_EMAIL`];
    const ownerName = env[`SETUP_ORG_${orgIndex}_OWNER_NAME`] || ownerEmail?.split('@')[0] || 'Owner';
    const trialDaysRaw = env[`SETUP_ORG_${orgIndex}_TRIAL_DAYS`];
    const trialDays = trialDaysRaw ? parseInt(trialDaysRaw, 10) : undefined;

    if (!ownerEmail) {
      log.warn({ orgIndex, name }, 'Skipping organization: missing owner email');
      orgIndex++;
      continue;
    }

    organizations.push({
      name,
      ownerEmail,
      ownerName,
      ownerPassword: requireSecretEnv(
        env,
        [`SETUP_ORG_${orgIndex}_OWNER_PASSWORD`, 'SETUP_OWNER_PASSWORD'],
        `Owner password for SETUP_ORG_${orgIndex}`
      ),
      tier: 'enterprise',
      trialDays,
    });

    orgIndex++;
  }

  return organizations;
}

/**
 * Cria ou obtém a organização e o seu usuário owner.
 *
 * SECURITY: este script provisiona DIRETAMENTE (scripts/lib/provision-principal).
 * Antes ele reutilizava `RegisterUserHandler`, ou seja, o caminho do endpoint
 * anônimo `POST /v1/auth/register` — que agora (corretamente) recusa entrar em
 * qualquer organização pré-existente e nunca concede papel acima do baseline.
 * Provisionamento de operador é uma decisão humana explícita e por isso concede
 * o papel `owner` logo abaixo, em `ensureOwnerRole`.
 */
async function ensureUser(
  email: string,
  name: string,
  password: string,
  organizationName: string,
  tier: string
): Promise<{ userId: string; organizationId: string; created: boolean }> {
  const organization = await ensureOrganizationByName(organizationName, tier);
  log.info(
    { organizationName, organizationId: organization.id, created: organization.created },
    'Organization ready'
  );

  const user = await ensureUserInOrganization({
    email,
    name,
    password,
    organizationId: organization.id,
  });

  return {
    userId: user.userId,
    organizationId: organization.id,
    created: user.created,
  };
}

/**
 * Atribui role owner a um usuário em uma organização
 */
async function ensureOwnerRole(userId: string, organizationId: string): Promise<void> {
  // Verificar se o role owner já está atribuído
  const ownerRole = await prisma.role.findUnique({
    where: { name: 'owner' },
  });

  if (!ownerRole) {
    throw new Error('Owner role not found. Ensure default RBAC roles are created.');
  }

  const existingAssignment = await prisma.userRole.findUnique({
    where: {
      userId_organizationId_roleId: {
        userId,
        organizationId,
        roleId: ownerRole.id,
      },
    },
  });

  if (existingAssignment) {
    log.info({ userId, organizationId }, 'User already has owner role');
    return;
  }

  log.info({ userId, organizationId }, 'Assigning owner role');
  // Operator-run script: an owner grant here is a deliberate human action, so
  // it opts in explicitly. assignRoleToUser keeps the denormalized
  // `users.role` column coherent via updatePrimaryRole — no direct write.
  await assignRoleToUser(userId, organizationId, 'owner', {
    allowOwner: true,
    assignedBy: 'script:setup-enterprise-organizations',
  });
}

/**
 * Atualiza o tier de uma organização
 */
async function updateOrganizationTier(
  organizationId: string,
  tier: 'free' | 'starter' | 'pro' | 'enterprise'
): Promise<void> {
  const current = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { tier: true },
  });

  if (current?.tier === tier) {
    log.info({ organizationId, tier }, 'Organization already has this tier');
    return;
  }

  log.info({ organizationId, oldTier: current?.tier, newTier: tier }, 'Updating organization tier');
  
  await prisma.organization.update({
    where: { id: organizationId },
    data: { tier },
  });
}

/**
 * Cria uma subscription enterprise para uma organização
 */
async function ensureEnterpriseSubscription(
  organizationId: string,
  trialDays?: number
): Promise<void> {
  // Verificar se já existe uma subscription ativa
  const existingSubscription = await prisma.billingSubscription.findFirst({
    where: {
      organizationId,
      status: 'active',
      plan: 'enterprise',
    },
  });

  if (existingSubscription) {
    log.info({ organizationId, subscriptionId: existingSubscription.id }, 'Enterprise subscription already exists');
    return;
  }

  log.info({ organizationId, trialDays }, 'Creating enterprise subscription');

  // Criar subscription usando o serviço existente
  // Nota: Se não houver preço configurado, criamos uma subscription sem Stripe
  try {
    await createSubscription({
      organizationId,
      plan: 'enterprise',
      billingCycle: 'monthly',
      amount: 0, // Pode ser ajustado conforme necessário
      currency: 'USD',
      trialDays,
      metadata: {
        source: 'admin_setup',
        setupDate: new Date().toISOString(),
      },
    });
    log.info({ organizationId }, 'Enterprise subscription created successfully');
  } catch (error) {
    // Se falhar (ex: Stripe não configurado), apenas logar aviso
    log.warn({ organizationId, error }, 'Failed to create subscription, but continuing (subscription may be optional)');
  }
}

/**
 * Função principal
 */
async function setupEnterpriseOrganizations(): Promise<void> {
  try {
    log.info('Starting enterprise organization setup');

    const ORGANIZATIONS_TO_SETUP = buildOrganizationsToSetup(process.env);

    // Validar que há organizações para configurar
    if (ORGANIZATIONS_TO_SETUP.length === 0) {
      log.warn('No organizations configured to setup');
      log.info('Configure organizations via environment variables:');
      log.info('  - SETUP_AILIN_ORG=true (for Ailin One, Inc.)');
      log.info('  - SETUP_ORG_1_NAME, SETUP_ORG_1_OWNER_EMAIL, etc. (for additional orgs)');
      return;
    }

    log.info({ count: ORGANIZATIONS_TO_SETUP.length }, 'Organizations to setup');

    // 1. Garantir que os roles padrão existem
    log.info('Syncing default RBAC roles');
    await syncDefaultRoles();

    // 2. Processar cada organização
    for (const orgSetup of ORGANIZATIONS_TO_SETUP) {
      log.info({ organizationName: orgSetup.name, ownerEmail: orgSetup.ownerEmail }, 'Processing organization');

      // 2.1. Criar ou obter usuário e organização
      const { userId, organizationId, created } = await ensureUser(
        orgSetup.ownerEmail,
        orgSetup.ownerName,
        orgSetup.ownerPassword,
        orgSetup.name,
        orgSetup.tier
      );

      log.info(
        {
          userId,
          organizationId,
          userCreated: created,
        },
        'User and organization ready'
      );

      // 2.2. Atribuir role owner
      await ensureOwnerRole(userId, organizationId);

      // 2.3. Atualizar tier para enterprise
      await updateOrganizationTier(organizationId, orgSetup.tier);

      // 2.4. Criar subscription enterprise (opcional, se trialDays for especificado)
      if (orgSetup.trialDays !== undefined) {
        await ensureEnterpriseSubscription(organizationId, orgSetup.trialDays);
      }

      log.info(
        {
          organizationId,
          organizationName: orgSetup.name,
          ownerEmail: orgSetup.ownerEmail,
        },
        'Organization setup completed'
      );
    }

    log.info('Enterprise organization setup completed successfully');
  } catch (error) {
    log.error({ error }, 'Failed to setup enterprise organizations');
    throw error;
  }
}

// Executar se chamado diretamente
if (require.main === module) {
  setupEnterpriseOrganizations()
    .then(() => {
      log.info('Script completed successfully');
      process.exit(0);
    })
    .catch((error) => {
      log.error({ error }, 'Script failed');
      process.exit(1);
    });
}

export { setupEnterpriseOrganizations };

