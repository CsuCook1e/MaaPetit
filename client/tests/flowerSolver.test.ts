import { describe, expect, it } from 'vitest';
import {
  EMPIRICAL_NEW_COLOR_SHARE,
  computeEffectiveBreedingRate,
  estimateYieldDistribution,
  evaluateGarden,
  getFamilyRecipes,
  solveMultiRecipeFlowerLayout,
  type SolveMultiRecipeParams,
  type SolveMultiRecipeResult,
} from '@/utils/flowerHybrid';
import { inspectFlowerLayout, solveFlowerPlan } from '@/utils/flowerSolver';

const winter = getFamilyRecipes('winter_adonis');
const pair: SolveMultiRecipeParams = {
  family: 'winter_adonis', recipes: winter.slice(0, 1),
  spaceMode: 'unbounded', rows: 7, cols: 7, boundaryMode: 'open_grass',
  quantityMode: 'fixed_pair', colorCounts: { orange: 23, white: 92 }, totalCount: 115,
  strictNoByproduct: true, objective: 'max_expected', effectiveRate: 0.08,
};

function stats(params: SolveMultiRecipeParams, layout: SolveMultiRecipeResult) {
  const { rows, cols, cells, boundaryMode, obstacles } = layout;
  const targetColors = params.recipes.map(r => r.result);
  const options = { boundaryMode, obstacles, targetFamily: params.family, targetColors };
  const garden = evaluateGarden(rows, cols, cells, options);
  const estimate = estimateYieldDistribution(rows, cols, cells, {
    ...options, baseRate: params.effectiveRate, guestWaterCount: 0, npcWaterCount: 0,
  });
  return {
    judgments: garden.targetJudgments, blocked: garden.blockedCount, byproducts: garden.byproductJudgments,
    checks: targetColors.map(color => garden.outcomeCounts.find(o => o.color === color)?.judgments ?? 0),
    expected: estimate.expectedTargetYield,
  };
}

describe('flower solver candidate selection', () => {
  it('keeps a blocked mate when only the other parent can spawn', () => {
    // Only playable tiles are (0,0)=0, (1,1)=4, (2,2)=8 (a 3-tile diagonal chain).
    // Placing on either adjacent pair ([0, 4] or [4, 8]) leaves the far corner empty so (1,1) spawns
    // via diagonal fallback while the outer corner has no empty 8-neighbor and remains blocked.
    const input: SolveMultiRecipeParams = {
      ...pair, spaceMode: 'custom', rows: 3, cols: 3, boundaryMode: 'walled',
      colorCounts: { orange: 1, white: 1 }, totalCount: 2,
      obstacles: Array.from({ length: 9 }, (_, i) => ![0, 4, 8].includes(i)),
    };
    const quick = solveFlowerPlan(input, 'quick');
    for (const result of [solveMultiRecipeFlowerLayout(input), quick, solveFlowerPlan(input, 'deep', quick)]) {
      const placed = result.cells.flatMap((cell, i) => cell ? [i] : []);
      expect(placed).toHaveLength(2);
      expect(placed).toContain(4);
      const score = stats(input, result);
      expect(score).toMatchObject({ judgments: 1, blocked: 1, byproducts: 0 });
      expect(score.expected).toBeCloseTo(input.effectiveRate * EMPIRICAL_NEW_COLOR_SHARE, 6);
    }
  });

  it('uses the small-board result in quick mode and leaves the central obstacle intact', () => {
    const input: SolveMultiRecipeParams = {
      ...pair, family: 'dahlia', recipes: getFamilyRecipes('dahlia').filter(r => r.result === 'blush'),
      spaceMode: 'custom', rows: 3, cols: 3, obstacles: Array.from({ length: 9 }, (_, i) => i === 4),
      colorCounts: { cream: 4, pastel_pink: 4 },
    };
    const quick = solveFlowerPlan(input, 'quick');
    expect(quick.cells[4]).toBeNull();
    expect(stats(input, quick)).toMatchObject({ judgments: 16, blocked: 0, byproducts: 0 });
    expect(solveFlowerPlan(input, 'deep')).toEqual(quick);
  });

  it('keeps exploring tied optima when the first loses one of two colors', () => {
    const input: SolveMultiRecipeParams = {
      ...pair, spaceMode: 'custom', rows: 3, cols: 3, recipes: winter.slice(0, 2),
      quantityMode: 'auto_split', totalCount: 7, objective: 'max_judgments',
      // Opposite corners leave a blocked center. Both 16 + 0 and 8 + 8 are optimal.
      obstacles: Array.from({ length: 9 }, (_, i) => i === 2 || i === 6),
    };
    const result = solveFlowerPlan(input, 'deep');
    expect(stats(input, result)).toMatchObject({ checks: [8, 8], blocked: 1, byproducts: 0 });
    expect(result.totalUsed + result.totalUnused).toBe(7);
    expect(result.bestSplitByColor).toEqual(result.usedByColor);
  });

  it('rejects a higher total that would sacrifice the first two targets on transposed terrain', () => {
    const input: SolveMultiRecipeParams = {
      ...pair, family: 'portulaca', recipes: getFamilyRecipes('portulaca').filter(r => r.result !== 'blush'),
      targetRanks: { fuchsia: 4, tangerine: 3, sunset: 2, pink_sunset: 1 },
      spaceMode: 'custom', rows: 6, cols: 8, boundaryMode: 'walled',
      obstacles: Array.from({ length: 48 }, (_, i) => [2, 11, 13, 19, 27, 29, 35, 46].includes(i)),
      quantityMode: 'auto_split', totalCount: 22, objective: 'max_judgments',
      effectiveRate: computeEffectiveBreedingRate(0.14, 1, 3),
    };
    const quick = solveFlowerPlan(input, 'quick');
    const deep = solveFlowerPlan(input, 'deep', quick);
    expect(deep).toMatchObject({ rows: 6, cols: 8, obstacles: input.obstacles, boundaryMode: 'walled' });
    expect(deep.cells.every((cell, i) => !cell || !input.obstacles![i])).toBe(true);
    const quickInfo = inspectFlowerLayout(input, quick);
    const deepInfo = inspectFlowerLayout(input, deep);
    expect(quickInfo.checks.every(n => n > 0)).toBe(true);
    expect(deepInfo.checks.every((n, i) => n >= Math.min(quickInfo.checks[i], 1))).toBe(true);
    expect(deepInfo.score.effectiveAttempts ?? 0).toBeGreaterThanOrEqual((quickInfo.score.effectiveAttempts ?? 0) - 1e-6);
    expect(deep.totalUsed).toBeLessThanOrEqual(22);
  });

  it('checks compact candidates against the original stock and keeps a placeable layout', () => {
    const compactStock: SolveMultiRecipeParams = {
      ...pair,
      colorCounts: { orange: 12, white: 48 },
      totalCount: 60,
      effectiveRate: 0.406,
    };
    const quick = solveFlowerPlan(compactStock, 'quick');
    const deep = solveFlowerPlan(compactStock, 'deep', quick);
    expect(Math.max(deep.rows, deep.cols)).toBeLessThanOrEqual(15);
    const score = inspectFlowerLayout(compactStock, deep);
    expect(score.score.expectedYield).toBeGreaterThan(2.3);
    expect(score.score.expectedYield).toBeGreaterThanOrEqual(inspectFlowerLayout(compactStock, quick).score.expectedYield - 1e-6);
    expect(score).toMatchObject({ blocked: 0, score: { byproductJudgments: 0 } });
    expect(deep.totalUsed + deep.totalUnused).toBe(60);
    for (const color of deep.parentColors) {
      const used = deep.cells.filter(cell => cell?.color === color).length;
      expect(deep.usedByColor[color]).toBe(used);
      expect(used + deep.unusedByColor[color]!).toBe(compactStock.colorCounts[color]);
    }
  });

  it('keeps the max-attempts objective even when another layout produces a higher yield', () => {
    // 封闭 5×5 高出苗率（0.5）下，最高有效尝试（max_judgments）与最高日产期望（max_expected）会分叉：
    // 前者追求更多有效配对尝试，后者通过减少同槽位撞格获得更高净日产期望。
    const walledHighRate: SolveMultiRecipeParams = {
      ...pair,
      family: 'moon_rose',
      recipes: getFamilyRecipes('moon_rose').filter(r => r.result === 'mauve'),
      spaceMode: 'custom',
      rows: 5,
      cols: 5,
      boundaryMode: 'walled',
      colorCounts: { pink: 10, blue: 10 },
      totalCount: 20,
      strictNoByproduct: false,
      effectiveRate: 0.5,
    };
    const checksInput = { ...walledHighRate, objective: 'max_judgments' as const };
    const checks = inspectFlowerLayout(checksInput, solveFlowerPlan(checksInput, 'deep'));
    const yieldPlan = inspectFlowerLayout(walledHighRate, solveFlowerPlan(walledHighRate, 'deep'));
    expect(checks.score.effectiveAttempts ?? 0).toBeGreaterThan((yieldPlan.score.effectiveAttempts ?? 0) + 0.1);
    expect(checks.score.expectedYield).toBeLessThan(yieldPlan.score.expectedYield);
  });

  it('refines symmetric square terrain without relying on a transpose', () => {
    const input = { ...pair, spaceMode: 'custom', rows: 15, cols: 15 } as const;
    const quick = solveFlowerPlan(input, 'quick');
    const deep = solveFlowerPlan(input, 'deep', quick);
    expect(inspectFlowerLayout(input, deep).score.expectedYield).toBeGreaterThanOrEqual(
      inspectFlowerLayout(input, quick).score.expectedYield - 1e-6,
    );
    expect(solveFlowerPlan(input, 'deep', quick)).toEqual(deep);
  });

  it('uses all available plants without isolating any on a large five-color chain', () => {
    const input: SolveMultiRecipeParams = {
      ...pair, family: 'portulaca', recipes: getFamilyRecipes('portulaca'),
      targetRanks: { fuchsia: 5, tangerine: 4, blush: 3, sunset: 2, pink_sunset: 1 },
      colorCounts: { purple: 33, white: 33, yellow: 33, blush: 33, fuchsia: 33 },
      spaceMode: 'custom', rows: 32, cols: 29, boundaryMode: 'walled',
      obstacles: Array.from({ length: 32 * 29 }, (_, i) => i % 13 === 0 || i % 13 === 6),
      effectiveRate: computeEffectiveBreedingRate(0.01, 1, 3),
    };
    const quick = solveFlowerPlan(input, 'quick');
    const deep = solveFlowerPlan(input, 'deep', quick);
    const prior = inspectFlowerLayout(input, quick);
    const next = inspectFlowerLayout(input, deep);
    expect(deep.totalUnused).toBe(0);
    expect(next.checks.every((n, i) => n >= Math.min(prior.checks[i], 1))).toBe(true);
    expect(next.score.expectedYield).toBeGreaterThanOrEqual(prior.score.expectedYield - 1e-6);
    expect(deep.cells.every((cell, i) => !cell || deep.cells.some((other, j) =>
      other && j !== i && Math.abs(i % deep.cols - j % deep.cols) <= 1 &&
        Math.abs(Math.floor(i / deep.cols) - Math.floor(j / deep.cols)) <= 1))).toBe(true);
  });

  it.each([0.02, 0.08, computeEffectiveBreedingRate(0.25, 4, 4)])(
    'does not accept new blocked plants for a higher yield at rate %f', effectiveRate => {
      const input: SolveMultiRecipeParams = {
        ...pair, spaceMode: 'custom', rows: 3, cols: 3, boundaryMode: 'walled',
        colorCounts: { orange: 3, white: 5 }, effectiveRate,
      };
      const base = stats(input, solveMultiRecipeFlowerLayout(input));
      const after = stats(input, solveFlowerPlan(input, 'deep'));
      expect(after.expected).toBeGreaterThanOrEqual(base.expected - 1e-6);
      expect(after.blocked).toBeLessThanOrEqual(base.blocked);
    },
  );

  it('leaves insufficient and completely blocked gardens empty', () => {
    const small: SolveMultiRecipeParams = {
      ...pair, recipes: winter, spaceMode: 'custom', rows: 4, cols: 5,
      quantityMode: 'auto_split', totalCount: 4,
    };
    expect(solveFlowerPlan(small, 'deep')).toMatchObject({ totalUsed: 0, totalUnused: 4 });
    const blocked = { ...small, totalCount: 99, obstacles: Array(20).fill(true) };
    expect(solveFlowerPlan(blocked, 'deep')).toMatchObject({ totalUsed: 0, totalUnused: 99 });
  });
});
