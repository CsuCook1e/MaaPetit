import { describe, expect, it } from 'vitest';
import {
  getFamilyRecipes,
  minimumFlowerParents,
  solveMultiRecipeFlowerLayout,
  type SolveMultiRecipeParams,
} from '@/utils/flowerHybrid';
import { inspectFlowerLayout } from '@/utils/flowerSolver';

const winter = getFamilyRecipes('winter_adonis');
const chain = getFamilyRecipes('violet').slice(0, 3);
const garden: SolveMultiRecipeParams = {
  family: 'winter_adonis', recipes: winter,
  spaceMode: 'custom', rows: 3, cols: 3, boundaryMode: 'open_grass',
  quantityMode: 'auto_split', colorCounts: {}, totalCount: 20,
  strictNoByproduct: true, objective: 'max_expected', effectiveRate: 0.08,
};

describe('flower solver budgets', () => {
  it.each([
    { family: 'winter_adonis', recipes: winter.slice(0, 1), minimum: 2 },
    { family: 'winter_adonis', recipes: winter, minimum: 5 },
    { family: 'violet', recipes: chain, minimum: 4 },
  ] as const)('respects a total below $minimum and counts unused capacity for $family', ({
    family, recipes, minimum,
  }) => {
    const params = { ...garden, family, recipes };
    expect(minimumFlowerParents(recipes)).toBe(minimum);
    const empty = solveMultiRecipeFlowerLayout({
      ...params, totalCount: minimum - 1, rows: 4, cols: 5, obstacles: [true], boundaryMode: 'walled',
    });
    expect(empty.cells).toEqual(new Array(20).fill(null));
    expect(empty.obstacles[0]).toBe(true);
    expect(empty.boundaryMode).toBe('walled');
    expect(empty.totalUnused).toBe(minimum - 1);

    const limited = solveMultiRecipeFlowerLayout(params);
    expect(limited.totalUsed).toBeGreaterThan(0);
    expect(limited.totalUsed).toBeLessThanOrEqual(9);
    expect(limited.totalUsed + limited.totalUnused).toBe(20);
    expect(limited.bestSplitByColor).toEqual(limited.usedByColor);
    for (const color of limited.parentColors) {
      expect(limited.cells.filter(c => c?.color === color)).toHaveLength(limited.usedByColor[color]!);
    }
  });

  it('reserves the second self-cross parent even when another target shares that color', () => {
    const recipes = getFamilyRecipes('dahlia').filter(r => r.result === 'blush' || r.result === 'amethyst');
    const params = { ...garden, family: 'dahlia', recipes } as const;
    expect(minimumFlowerParents([])).toBe(0);
    expect(minimumFlowerParents([...recipes, ...recipes])).toBe(3);
    expect(solveMultiRecipeFlowerLayout({ ...params, totalCount: 2 })).toMatchObject({
      totalUsed: 0, totalUnused: 2,
    });
    expect(solveMultiRecipeFlowerLayout({ ...params, totalCount: 3 }).usedByColor)
      .toEqual({ cream: 1, pastel_pink: 2 });
  });

  it('filters missing parents before choosing a solver and keeps defaults for omitted counts', () => {
    const layout = solveMultiRecipeFlowerLayout({
      ...garden, quantityMode: 'fixed_pair', colorCounts: { orange: 0, white: 4, cream: 0, sky_blue: 0 },
    });
    expect(layout.usedByColor).toEqual({ white: 4, red: 4 });
    expect(layout.cells.every(c => !c || c.color === 'white' || c.color === 'red')).toBe(true);
  });

  it('never creates a missing self-cross parent or exceeds a self-cross total', () => {
    const params = { ...garden, family: 'moon_rose', recipes: getFamilyRecipes('moon_rose').slice(1, 2) } as const;
    expect(solveMultiRecipeFlowerLayout({
      ...params, quantityMode: 'fixed_pair', colorCounts: { teal: 1 },
    }).totalUsed).toBe(0);
    const result = solveMultiRecipeFlowerLayout({ ...params, totalCount: 2 });
    expect(result.usedByColor).toEqual({ teal: 2 });
    expect(result.totalUnused).toBe(0);
  });
});

const pair: SolveMultiRecipeParams = {
  family: 'winter_adonis', recipes: getFamilyRecipes('winter_adonis').slice(0, 1),
  spaceMode: 'unbounded', rows: 7, cols: 7, boundaryMode: 'open_grass',
  quantityMode: 'fixed_pair', colorCounts: { orange: 100, white: 100 }, totalCount: 200,
  objective: 'max_expected', strictNoByproduct: true, effectiveRate: 0.08,
};

describe('large flower gardens', () => {
  it('still searches local moves above 160 plants on the same canvas', () => {
    const quick = solveMultiRecipeFlowerLayout(pair);
    const expanded = solveMultiRecipeFlowerLayout(pair, true);
    const score = (layout: typeof quick) => inspectFlowerLayout(pair, layout).score.expectedYield;
    expect(quick.totalUsed).toBeGreaterThan(160);
    expect(expanded.usedByColor).toEqual(quick.usedByColor);
    expect(score(expanded)).toBeGreaterThan(score(quick) + 1e-6);
  });

  it('respects the requested dimensions and obstacles beyond row 20', () => {
    const obstacles = Array.from({ length: 32 * 27 }, (_, i) => i < 31 * 27);
    for (const recipes of [[], pair.recipes, getFamilyRecipes('portulaca')]) {
      const result = solveMultiRecipeFlowerLayout({
        ...pair, recipes, family: recipes[0]?.family ?? pair.family,
        spaceMode: 'custom', rows: 32, cols: 27, obstacles, quantityMode: 'unlimited',
      });
      expect([result.rows, result.cols]).toEqual([32, 27]);
      expect(result.obstacles).toEqual(obstacles);
      expect(result.cells.every((cell, i) => !cell || !obstacles[i])).toBe(true);
      if (recipes.length) expect(result.totalUsed).toBeGreaterThan(0);
    }
  });

  it.each([
    { family: 'winter_adonis', recipes: pair.recipes },
    { family: 'portulaca', recipes: getFamilyRecipes('portulaca') },
  ] as const)('expands the search within the total budget for $family', ({ family, recipes }) => {
    const result = solveMultiRecipeFlowerLayout({
      ...pair, family, recipes, quantityMode: 'auto_split', totalCount: 999, colorCounts: {},
    }, true);
    expect(Math.min(result.rows, result.cols)).toBeGreaterThan(32);
    expect(Math.max(result.rows, result.cols)).toBeLessThanOrEqual(48);
    expect(result.totalUsed).toBeLessThanOrEqual(999);
    expect(result.totalUsed + result.totalUnused).toBe(999);
    expect(result.cells.filter(Boolean)).toHaveLength(result.totalUsed);
  });
});
