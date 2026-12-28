import { describe, expect, it, vi } from 'vitest';
import {
  computeEffectiveBreedingRate,
  evaluateGarden,
  estimateYieldDistribution,
  getFamilyRecipes,
  solveMultiRecipeFlowerLayout,
  type SolveMultiRecipeParams,
  type SolveMultiRecipeResult,
} from '@/utils/flowerHybrid';
import { annealFlowerCandidate } from '@/utils/flowerAnneal';
import { inspectFlowerLayout, solveFlowerPlan } from '@/utils/flowerSolver';

const winter = getFamilyRecipes('winter_adonis');
const baseParams: SolveMultiRecipeParams = {
  family: 'winter_adonis',
  recipes: winter.slice(0, 1),
  spaceMode: 'unbounded',
  rows: 7,
  cols: 7,
  boundaryMode: 'open_grass',
  quantityMode: 'fixed_pair',
  colorCounts: { orange: 25, white: 58 },
  totalCount: 83,
  strictNoByproduct: true,
  objective: 'max_judgments',
  effectiveRate: 0.08,
};

function stats(params: SolveMultiRecipeParams, layout: SolveMultiRecipeResult) {
  const { rows, cols, cells, boundaryMode, obstacles } = layout;
  const targetColors = params.recipes.map(r => r.result);
  const options = { boundaryMode, obstacles, targetFamily: params.family, targetColors };
  const garden = evaluateGarden(rows, cols, cells, options);
  const estimate = estimateYieldDistribution(rows, cols, cells, {
    ...options,
    baseRate: params.effectiveRate,
    guestWaterCount: 0,
    npcWaterCount: 0,
  });
  return {
    judgments: garden.targetJudgments,
    blocked: garden.blockedCount,
    byproducts: garden.byproductJudgments,
    checks: targetColors.map(color => garden.outcomeCounts.find(o => o.color === color)?.judgments ?? 0),
    expected: estimate.expectedTargetYield,
  };
}

describe('flowerAnneal deterministic simulated annealing', () => {
  it.each([
    { label: '10 orange + 15 white', orange: 10, white: 15 },
    { label: '25 orange + 58 white', orange: 25, white: 58 },
    { label: '27 orange + 60 white', orange: 27, white: 60 },
  ])('improves or matches quick layout deterministically for $label', ({ orange, white }) => {
    const input: SolveMultiRecipeParams = {
      ...baseParams,
      colorCounts: { orange, white },
      totalCount: orange + white,
    };
    const quick = solveFlowerPlan(input, 'quick');
    const deep = solveFlowerPlan(input, 'deep', quick);
    const repeat = solveFlowerPlan(input, 'deep', quick);

    expect(repeat).toEqual(deep);

    const qStats = stats(input, quick);
    const dStats = stats(input, deep);
    expect(dStats.judgments).toBeGreaterThanOrEqual(qStats.judgments);
    expect(dStats.blocked).toBeLessThanOrEqual(qStats.blocked);
    expect(dStats.byproducts).toBe(0);
    expect(deep.usedByColor.orange ?? 0).toBeLessThanOrEqual(orange);
    expect(deep.usedByColor.white ?? 0).toBeLessThanOrEqual(white);
    expect(deep.totalUsed + deep.totalUnused).toBe(orange + white);
  });

  it('respects custom obstacles and walled boundary in deep annealing', () => {
    const obstacles = Array.from({ length: 49 }, (_, i) => i === 0 || i === 24 || i === 48);
    const input: SolveMultiRecipeParams = {
      ...baseParams,
      spaceMode: 'custom',
      rows: 7,
      cols: 7,
      obstacles,
      boundaryMode: 'walled',
      colorCounts: { orange: 10, white: 15 },
      totalCount: 25,
      objective: 'max_expected',
    };
    const quick = solveFlowerPlan(input, 'quick');
    const deep = solveFlowerPlan(input, 'deep', quick);

    expect(deep.cells.every((cell, i) => !cell || !obstacles[i])).toBe(true);
    const qStats = stats(input, quick);
    const dStats = stats(input, deep);
    expect(dStats.expected).toBeGreaterThanOrEqual(qStats.expected - 1e-6);
    expect(dStats.blocked).toBeLessThanOrEqual(qStats.blocked);
    expect(dStats.byproducts).toBe(0);
  });

  it('supports auto_split budget without exceeding totalCount', () => {
    const input: SolveMultiRecipeParams = {
      ...baseParams,
      spaceMode: 'custom',
      rows: 7,
      cols: 7,
      boundaryMode: 'walled',
      quantityMode: 'auto_split',
      totalCount: 24,
      objective: 'max_expected',
    };
    const quick = solveFlowerPlan(input, 'quick');
    const deep = solveFlowerPlan(input, 'deep', quick);
    const qStats = stats(input, quick);
    const dStats = stats(input, deep);

    expect(deep.totalUsed).toBeLessThanOrEqual(24);
    expect(deep.totalUsed + deep.totalUnused).toBe(24);
    expect(dStats.expected).toBeGreaterThanOrEqual(qStats.expected - 1e-6);
    expect(dStats.blocked).toBeLessThanOrEqual(qStats.blocked);
    expect(dStats.byproducts).toBe(0);
  });

  it('supports unlimited quantity mode on custom terrain', () => {
    const input: SolveMultiRecipeParams = {
      ...baseParams,
      spaceMode: 'custom',
      rows: 6,
      cols: 6,
      boundaryMode: 'walled',
      quantityMode: 'unlimited',
      totalCount: 36,
      objective: 'max_judgments',
    };
    const quick = solveFlowerPlan(input, 'quick');
    const deep = solveFlowerPlan(input, 'deep', quick);
    const qStats = stats(input, quick);
    const dStats = stats(input, deep);

    expect(dStats.judgments).toBeGreaterThanOrEqual(qStats.judgments);
    expect(dStats.blocked).toBeLessThanOrEqual(qStats.blocked);
    expect(dStats.byproducts).toBe(0);
  });

  it('never increases byproducts when strictNoByproduct is false', () => {
    const input: SolveMultiRecipeParams = {
      ...baseParams,
      family: 'portulaca',
      recipes: getFamilyRecipes('portulaca').slice(0, 1),
      spaceMode: 'custom',
      rows: 7,
      cols: 7,
      boundaryMode: 'walled',
      quantityMode: 'auto_split',
      totalCount: 25,
      strictNoByproduct: false,
      objective: 'max_judgments',
    };
    const quick = solveFlowerPlan(input, 'quick');
    const deep = solveFlowerPlan(input, 'deep', quick);
    const qStats = stats(input, quick);
    const dStats = stats(input, deep);

    expect(dStats.byproducts).toBeLessThanOrEqual(qStats.byproducts);
    expect(dStats.judgments).toBeGreaterThanOrEqual(qStats.judgments);
    expect(dStats.blocked).toBeLessThanOrEqual(qStats.blocked);
  });

  it('preserves per-target floors on multi-recipe targetRanks walled terrain without stalling', () => {
    const input: SolveMultiRecipeParams = {
      ...baseParams,
      family: 'portulaca',
      recipes: getFamilyRecipes('portulaca').filter(r => r.result !== 'blush'),
      targetRanks: { fuchsia: 4, tangerine: 3, sunset: 2, pink_sunset: 1 },
      spaceMode: 'custom',
      rows: 13,
      cols: 13,
      boundaryMode: 'walled',
      quantityMode: 'auto_split',
      totalCount: 80,
      objective: 'max_judgments',
      effectiveRate: computeEffectiveBreedingRate(0.14, 1, 3),
    };
    const quick = solveFlowerPlan(input, 'quick');
    const t0 = performance.now();
    const deep = solveFlowerPlan(input, 'deep', quick);
    const elapsedMs = performance.now() - t0;

    const qStats = inspectFlowerLayout(input, quick);
    const dStats = inspectFlowerLayout(input, deep);
    // M3 下拆分拥挤团块可提升有效尝试数并同时保持各目标非零，不再锁死原始邻接判定数。
    expect(dStats.checks.every((n, i) => n >= Math.min(qStats.checks[i], 1))).toBe(true);
    expect(dStats.score.effectiveAttempts ?? 0).toBeGreaterThanOrEqual((qStats.score.effectiveAttempts ?? 0) - 1e-6);
    expect(dStats.blocked).toBeLessThanOrEqual(qStats.blocked);
    expect(dStats.score.byproductJudgments).toBeLessThanOrEqual(qStats.score.byproductJudgments);
    expect(elapsedMs).toBeLessThan(2000);
  });

  it('skips annealing when cellCount exceeds MAX_ANNEAL_CELLS (260)', () => {
    const input: SolveMultiRecipeParams = {
      ...baseParams,
      spaceMode: 'custom',
      rows: 17,
      cols: 17,
      boundaryMode: 'walled',
      quantityMode: 'auto_split',
      totalCount: 40,
    };
    const layout = solveMultiRecipeFlowerLayout(input);
    const onImprove = vi.fn(() => true);
    annealFlowerCandidate(input, layout, onImprove);
    expect(onImprove).not.toHaveBeenCalled();
  });
});
