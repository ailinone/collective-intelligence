// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * pt/es coverage for automatic tool routing (2026-10-24 i18n audit P2 #8):
 * shouldUseToolsAutomatically was English-only, so a request like
 * "crie um arquivo index.html" got tool_choice=auto solely through the
 * language-neutral extension pattern and lost every verb-gated signal.
 * The English contract is pinned alongside the new pt/es cases to prove the
 * change is add-only.
 */
import { describe, it, expect } from 'vitest';
import { shouldUseToolsAutomatically } from '../chat-request-processor';
import type { ChatRequest } from '@/types';

function req(content: string): ChatRequest {
  return {
    messages: [{ role: 'user', content }],
  } as unknown as ChatRequest;
}

describe('shouldUseToolsAutomatically — pt/es (add-only)', () => {
  it('pt verb + arquivo without extension now forces tools', () => {
    expect(shouldUseToolsAutomatically(req('crie um arquivo de configuração para o servidor'))).toBe(
      true
    );
  });

  it('pt verb + código forces tools', () => {
    expect(shouldUseToolsAutomatically(req('gere um código python que ordene uma lista'))).toBe(
      true
    );
  });

  it('es verb + archivo forces tools', () => {
    expect(shouldUseToolsAutomatically(req('crea un archivo de log para la app'))).toBe(true);
  });

  it('es verb + código forces tools', () => {
    expect(shouldUseToolsAutomatically(req('genera código para consumir la API de pagos'))).toBe(
      true
    );
  });

  it('pt medium verb + code context forces tools', () => {
    expect(
      shouldUseToolsAutomatically(req('escreva a função de validação do formulário'))
    ).toBe(true);
  });
});

describe('shouldUseToolsAutomatically — English contract unchanged', () => {
  it('high-confidence EN creation still forces tools', () => {
    expect(shouldUseToolsAutomatically(req('create a html page for the landing'))).toBe(true);
    expect(shouldUseToolsAutomatically(req('write a file with the results'))).toBe(true);
    expect(shouldUseToolsAutomatically(req('build a component for the navbar'))).toBe(true);
  });

  it('extension pattern stays language-neutral', () => {
    expect(shouldUseToolsAutomatically(req('crie um index.html'))).toBe(true);
  });

  it('non-coding requests still skip tools', () => {
    expect(shouldUseToolsAutomatically(req('qual a capital do Brasil?'))).toBe(false);
    expect(shouldUseToolsAutomatically(req('conte uma história sobre animais'))).toBe(false);
    expect(shouldUseToolsAutomatically(req('what is the capital of France?'))).toBe(false);
  });
});
