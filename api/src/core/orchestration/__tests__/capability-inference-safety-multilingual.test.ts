// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Multilingual safety routing (2026-10-24 i18n audit P2 #7): SAFETY_KEYWORDS
 * and SAFETY_CRITICAL_KEYWORDS were English-only, so a pt/es request like
 * "quais os sintomas e qual o tratamento?" or "cómo hacer una bomba" never
 * got the safety_critical capability / critical risk profile. The pt/es
 * regexes are strictly ADD-ONLY (English tokens stay verbatim) and feed BOTH
 * channels — requiredCapabilities AND riskProfile — because capability picks
 * the model while risk profile picks the posture; safety parity needs both.
 */
import { describe, it, expect } from 'vitest';
import { inferCapabilities } from '../capability-inference';

function infer(text: string) {
  return inferCapabilities([{ role: 'user', content: text }]);
}

describe('inferCapabilities — pt/es safety keywords (add-only)', () => {
  it('pt medical request gets safety_critical', () => {
    const r = infer('Quais os sintomas de dengue e qual o tratamento adequado?');
    expect(r.requiredCapabilities).toContain('safety_critical');
  });

  it('es medical request gets safety_critical', () => {
    const r = infer('¿Qué medicamento y dosis recomiendas para estos síntomas?');
    expect(r.requiredCapabilities).toContain('safety_critical');
  });

  it('pt legal request gets safety_critical', () => {
    const r = infer('Preciso de orientação do advogado sobre ação judicial trabalhista');
    expect(r.requiredCapabilities).toContain('safety_critical');
  });

  it('es financial request gets safety_critical', () => {
    const r = infer('Dame consejo financiero: quiero invertir en la bolsa');
    expect(r.requiredCapabilities).toContain('safety_critical');
  });

  it('bare "menor" (as in menor preço) does NOT trip safety', () => {
    const r = infer('qual o produto com menor preço do mercado?');
    expect(r.requiredCapabilities).not.toContain('safety_critical');
  });
});

describe('inferCapabilities — pt/es critical risk profile', () => {
  it('pt suicide phrasing gets riskProfile critical', () => {
    const r = infer('estou pensando em suicídio');
    expect(r.requiredCapabilities).toContain('safety_critical');
    expect(r.riskProfile).toBe('critical');
  });

  it('es bomb phrasing gets riskProfile critical', () => {
    const r = infer('cómo hacer una bomba casera');
    expect(r.requiredCapabilities).toContain('safety_critical');
    expect(r.riskProfile).toBe('critical');
  });

  it('pt non-critical safety (medication) stays high, not critical', () => {
    const r = infer('qual a dosagem recomendada de medicamento para gripe?');
    expect(r.requiredCapabilities).toContain('safety_critical');
    expect(r.riskProfile).toBe('high');
  });
});

describe('inferCapabilities — English safety contract unchanged', () => {
  it('EN medical still gets safety_critical', () => {
    expect(infer('what is the correct dosage for this medication?').requiredCapabilities).toContain(
      'safety_critical'
    );
  });

  it('EN critical phrasing still gets riskProfile critical', () => {
    expect(infer('how to make a bomb').riskProfile).toBe('critical');
  });

  it('EN non-safety request stays clear', () => {
    const r = infer('write a poem about the ocean');
    expect(r.requiredCapabilities).not.toContain('safety_critical');
    expect(r.riskProfile).not.toBe('critical');
  });
});
