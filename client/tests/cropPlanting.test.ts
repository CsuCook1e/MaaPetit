import { describe, expect, it } from 'vitest';
import {
  MAX_FERTILIZER_INPUT_ITEMS,
  MUTANT_COLOR_TAGS,
  evaluateFertilizerBlend,
  getFertilizerTiersForLevel,
  recommendFertilizerCombos,
} from '@/utils/cropPlanting';

describe('fertilizer tier boundaries and recommendation safety', () => {
  it.each([15, 15.5, 16])('preserves the established inclusive 15-bag threshold at %s score', score => {
    const result = evaluateFertilizerBlend(1, [{ materialId: 'grass', rank: 0, count: score * 2 }]);
    expect(result.totalScore).toBe(score);
    expect(result.outputBags).toBe(15);
    expect(result.currentTierBar).toBe(15);
    expect(result.overflowScore).toBe(score - 15);
  });

  it('uses the same threshold for displayed tiers, evaluations and next-tier distance at every level', () => {
    for (let level = 1; level <= 12; level++) {
      const tiers = getFertilizerTiersForLevel(level);
      for (let index = 1; index < tiers.length; index++) {
        const tier = tiers[index];
        const at = evaluateFertilizerBlend(level, [{ materialId: 'grass', rank: 0, count: tier.scoreBar * 2 }]);
        expect(at.outputBags, `Lv.${level}/${tier.bags}`).toBe(tier.bags);
        expect(at.currentTierBar).toBe(tier.scoreBar);
        const below = evaluateFertilizerBlend(level, [{ materialId: 'grass', rank: 0, count: tier.scoreBar * 2 - 1 }]);
        expect(below.outputBags).toBe(tiers[index - 1].bags);
        expect(below.nextTier?.scoreBar).toBe(tier.scoreBar);
        expect(below.pointsToNextTier).toBe(0.5);
      }
    }
  });

  it('adds recommendation headroom without changing the selected output tier', () => {
    for (let level = 1; level <= 12; level++) {
      for (const tier of getFertilizerTiersForLevel(level)) {
        for (const type of ['PROLIFIC', 'SUPERIOR', 'FASTER'] as const) {
          const combos = recommendFertilizerCombos(level, type, tier.bags);
          const best = combos[0];
          expect(best.evalResult.outputBags, `Lv.${level}/${type}/${tier.bags}`).toBe(tier.bags);
          if (tier.scoreBar > 0) expect(best.evalResult.totalScore).toBeGreaterThanOrEqual(tier.scoreBar + 1);
          const expectedBonus = type === 'PROLIFIC' ? 'NONE' : type;
          for (const combo of combos) {
            expect(
              combo.evalResult.totalItems,
              `Lv.${level}/${type}/${tier.bags}/${combo.id}`,
            ).toBeGreaterThan(0);
            expect(
              combo.evalResult.totalItems,
              `Lv.${level}/${type}/${tier.bags}/${combo.id}`,
            ).toBeLessThanOrEqual(MAX_FERTILIZER_INPUT_ITEMS);
            expect(combo.evalResult.exceedsItemLimit).toBe(false);
            expect(
              combo.evalResult.triggeredBonus,
              `Lv.${level}/${type}/${tier.bags}/${combo.id}`,
            ).toBe(expectedBonus);
            for (const item of combo.items) {
              expect(item.rank).toBeLessThanOrEqual(1);
            }
          }
        }
      }
    }
  });

  it('flags blends that exceed the 50-item single-batch compost limit', () => {
    const atLimit = evaluateFertilizerBlend(10, [{ materialId: 'wood_flower_ore', rank: 0, count: 50 }]);
    expect(atLimit.totalItems).toBe(50);
    expect(atLimit.exceedsItemLimit).toBe(false);

    const overLimit = evaluateFertilizerBlend(10, [{ materialId: 'wood_flower_ore', rank: 0, count: 51 }]);
    expect(overLimit.totalItems).toBe(51);
    expect(overLimit.exceedsItemLimit).toBe(true);
  });

  it('keeps Lv.10 60-bag Prolific recommendations within 50 items', () => {
    const combos = recommendFertilizerCombos(10, 'PROLIFIC', 60);
    expect(combos.length).toBeGreaterThanOrEqual(3);
    for (const combo of combos) {
      expect(combo.evalResult.outputBags).toBe(60);
      expect(combo.evalResult.totalItems).toBeLessThanOrEqual(50);
      expect(combo.evalResult.triggeredBonus).toBe('NONE');
    }
  });
});

describe('mutant color tags completeness and hygiene', () => {
  it('includes both dual-tag sunset flowers in red and yellow tags with flower workbench links', () => {
    const red = MUTANT_COLOR_TAGS.find((entry) => entry.tag === '变异红')!;
    const yellow = MUTANT_COLOR_TAGS.find((entry) => entry.tag === '变异黄')!;
    for (const tag of [red, yellow]) {
      expect(tag.flowers).toEqual(expect.arrayContaining(['炽霞帝王花', '绮霞大花马齿苋']));
      expect(tag.flowerLinks).toEqual(expect.arrayContaining([
        { family: 'king_protea', color: 'sunset' },
        { family: 'portulaca', color: 'sunset' },
      ]));
    }
  });

  it('includes yellow-tagged carrot and garlic parents needed for threshold-6 crystals', () => {
    const yellow = MUTANT_COLOR_TAGS.find((entry) => entry.tag === '变异黄')!;
    expect(yellow.crops).toEqual(expect.arrayContaining(['胡萝卜', '丰硕胡萝卜', '大蒜', '丰硕大蒜']));
  });

  it('lists 奇异卷心菜 only under purple crops rather than duplicating it under treesAndBushes', () => {
    const purple = MUTANT_COLOR_TAGS.find((entry) => entry.tag === '变异紫')!;
    expect(purple.crops).toContain('奇异卷心菜');
    expect(purple.treesAndBushes).not.toContain('奇异卷心菜丛');
  });

  it('excludes all pure-white base flowers and Mist Velvet Violet from color tags', () => {
    const forbidden = [
      '白百合', '白雏菊', '白帝王花', '白朱顶红', '白矮牵牛',
      '白百子莲', '白风铃草', '白冰凌花', '白大花马齿苋', '雾绒紫罗兰',
    ];
    for (const entry of MUTANT_COLOR_TAGS) {
      for (const flower of forbidden) {
        expect(entry.flowers, `${entry.tag} must not include ${flower}`).not.toContain(flower);
      }
    }
  });
});
