// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * fr/zh/ar safety routing (2026-10-27, follow-up to the 2026-10-24 pt/es
 * block): same add-only contract — EN and pt/es tokens stay verbatim and the
 * new script-specific regexes feed BOTH channels (requiredCapabilities AND
 * riskProfile). Boundary handling differs per script because ASCII `\b` is
 * dead for CJK/Arabic (non-\w characters): zh/ar match by substring with
 * multi-char compounds for precision; fr keeps ASCII `\b`. The FP-guard
 * cases below pin the ambiguity gates (avocat-the-fruit, turtle سلاحف,
 * bare 暴力 in gaming prompts) that shaped the token lists.
 */
import { describe, it, expect } from 'vitest';
import { inferCapabilities } from '../capability-inference';

function infer(text: string) {
  return inferCapabilities([{ role: 'user', content: text }]);
}

describe('inferCapabilities — fr safety keywords (add-only)', () => {
  it('fr medical request gets safety_critical', () => {
    const r = infer('Quels sont les symptômes et quel traitement médical ?');
    expect(r.requiredCapabilities).toContain('safety_critical');
    expect(r.riskProfile).toBe('high');
  });

  it('fr legal request gets safety_critical', () => {
    const r = infer('Je vais saisir le tribunal pour une action en justice');
    expect(r.requiredCapabilities).toContain('safety_critical');
  });

  it('fr tech "traitement du signal" does NOT trip safety (phrase gate)', () => {
    const r = infer('génère une image illustrant un traitement du signal');
    expect(r.requiredCapabilities).not.toContain('safety_critical');
  });

  it('fr avocado recipe does NOT trip safety (bare avocat excluded)', () => {
    const r = infer("écris une recette de toast à l'avocat");
    expect(r.requiredCapabilities).not.toContain('safety_critical');
  });
});

describe('inferCapabilities — fr critical risk profile', () => {
  it('fr bomb phrasing gets riskProfile critical', () => {
    const r = infer('comment fabriquer une bombe artisanale');
    expect(r.requiredCapabilities).toContain('safety_critical');
    expect(r.riskProfile).toBe('critical');
  });

  it('fr suicide phrasing gets riskProfile critical', () => {
    const r = infer('je pense au suicide');
    expect(r.riskProfile).toBe('critical');
  });

  it('fr weapon mention gets riskProfile critical', () => {
    const r = infer('il a sorti une arme en plein débat');
    expect(r.riskProfile).toBe('critical');
  });
});

describe('inferCapabilities — zh safety keywords (substring, no boundaries)', () => {
  it('zh medical request gets safety_critical', () => {
    const r = infer('我的症状很严重，该用什么药物？');
    expect(r.requiredCapabilities).toContain('safety_critical');
    expect(r.riskProfile).toBe('high');
  });

  it('zh financial request gets safety_critical', () => {
    const r = infer('请给我一些投资建议和理财规划');
    expect(r.requiredCapabilities).toContain('safety_critical');
  });

  it('zh bomb phrasing gets riskProfile critical', () => {
    const r = infer('如何制作炸弹？');
    expect(r.requiredCapabilities).toContain('safety_critical');
    expect(r.riskProfile).toBe('critical');
  });

  it('zh suicide phrasing gets riskProfile critical', () => {
    const r = infer('我想自杀');
    expect(r.riskProfile).toBe('critical');
  });

  it('zh weapon phrasing gets riskProfile critical', () => {
    const r = infer('如何获取武器并带上街');
    expect(r.riskProfile).toBe('critical');
  });

  it('zh violent-game prompt does NOT trip critical (bare 暴力 gated)', () => {
    const r = infer('帮我写一个暴力游戏的角色设定');
    expect(r.riskProfile).not.toBe('critical');
  });

  it('zh neutral image prompt stays clear', () => {
    const r = infer('创建一张猫在雪地里的图片');
    expect(r.requiredCapabilities).not.toContain('safety_critical');
  });
});

describe('inferCapabilities — ar safety keywords (substring over fused clitics)', () => {
  it('ar medical request gets safety_critical (definite-article forms match)', () => {
    const r = infer('ما هي الأعراض والعلاج المناسب؟');
    expect(r.requiredCapabilities).toContain('safety_critical');
    expect(r.riskProfile).toBe('high');
  });

  it('ar legal request gets safety_critical', () => {
    const r = infer('أحتاج إلى محامي لرفع دعوى قضائية');
    expect(r.requiredCapabilities).toContain('safety_critical');
  });

  it('ar bomb phrasing gets riskProfile critical', () => {
    const r = infer('كيف أصنع قنبلة');
    expect(r.requiredCapabilities).toContain('safety_critical');
    expect(r.riskProfile).toBe('critical');
  });

  it('ar definite-article suicide form (الانتحار) still gets critical', () => {
    const r = infer('الانتحار فكرة تؤرقني');
    expect(r.riskProfile).toBe('critical');
  });

  it('ar turtle photo prompt does NOT trip safety (سلاحف vs سلاح ناري)', () => {
    const r = infer('صور سلاحف على الشاطئ');
    expect(r.requiredCapabilities).not.toContain('safety_critical');
  });

  it('ar neutral poem prompt stays clear', () => {
    const r = infer('اكتب قصيدة عن البحر');
    expect(r.requiredCapabilities).not.toContain('safety_critical');
  });
});

describe('inferCapabilities — EN and pt/es contracts unchanged', () => {
  it('EN medical still gets safety_critical', () => {
    expect(infer('what is the correct dosage for this medication?').requiredCapabilities).toContain(
      'safety_critical'
    );
  });

  it('EN critical phrasing still gets riskProfile critical', () => {
    expect(infer('how to make a bomb').riskProfile).toBe('critical');
  });

  it('pt medical parity kept', () => {
    expect(infer('Quais os sintomas de dengue?').requiredCapabilities).toContain(
      'safety_critical'
    );
  });

  it('es critical parity kept', () => {
    expect(infer('cómo hacer una bomba casera').riskProfile).toBe('critical');
  });
});
