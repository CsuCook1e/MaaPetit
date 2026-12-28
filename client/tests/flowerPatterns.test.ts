import { describe, expect, it, vi } from 'vitest';
import { flowerCandidates } from '@/utils/flowerCandidates';
import {
  computeEffectiveBreedingRate, getFamilyRecipes, summarizeFlowerLayout,
  type SolveMultiRecipeParams as Params, type SolveMultiRecipeResult as Layout,
} from '@/utils/flowerHybrid';
import { flowerPatterns } from '@/utils/flowerPatterns';
import { searchFlowerPlan } from '@/utils/flowerSearch';
import { inspectFlowerLayout, solveFlowerPlan } from '@/utils/flowerSolver';

const rose: Params = {
  family: 'moon_rose', recipes: getFamilyRecipes('moon_rose').filter(r => r.result === 'cream'),
  spaceMode: 'unbounded', boundaryMode: 'open_grass', rows: 7, cols: 7,
  quantityMode: 'fixed_pair', colorCounts: { teal: 64 }, totalCount: 64,
  objective: 'max_expected', strictNoByproduct: false, effectiveRate: computeEffectiveBreedingRate(0.25, 4, 4),
};

const winter: Params = {
  ...rose, family: 'winter_adonis', recipes: getFamilyRecipes('winter_adonis').filter(r => r.result === 'cream'),
  colorCounts: { orange: 14, white: 99 }, totalCount: 113, effectiveRate: 0.406,
  strictNoByproduct: true, breedingModel: 'm3',
};

describe('unbounded flower patterns', () => {
  it('retires 7+1 surround blocks and generates isolated 1+1 pairs and 2×n staggered ABAB/BABA strips', () => {
    const quick = solveFlowerPlan(winter, 'quick');
    const maxSide = Math.max(15, quick.rows, quick.cols);
    const patterns = [...flowerPatterns(winter, quick, maxSide)];
    expect(patterns.length).toBeGreaterThanOrEqual(2);
    const [pairs, strips] = patterns;
    // Never surrounds 14 rare parents with 98 common parents (7+1 retired).
    for (const candidate of patterns) {
      expect(candidate.usedByColor).toEqual({ orange: 14, white: 14 });
      expect(candidate.totalUsed).toBe(28);
      expect(Math.max(candidate.rows, candidate.cols)).toBeLessThanOrEqual(15);
    }
    // Isolated 1+1 pattern has zero invalid same-species neighbors and 14 disjoint pairs.
    const checkedPairs = inspectFlowerLayout(winter, pairs);
    expect(checkedPairs).toMatchObject({ blocked: 0, isolated: [], score: { targetJudgments: 28, byproductJudgments: 0 } });
    // Staggered 2×n ABAB/BABA strip alternates parent colors across columns.
    const checkedStrips = inspectFlowerLayout(winter, strips);
    expect(checkedStrips).toMatchObject({ blocked: 0, isolated: [], score: { byproductJudgments: 0 } });
    expect(strips.rows).toBe(2);
    expect(strips.cells[0]?.color).not.toBe(strips.cells[1]?.color);
    expect(strips.cells[0]?.color).not.toBe(strips.cells[strips.cols]?.color);
  });

  it('meets an empirical yield floor from isolated 1+1 patterns and resumes cleanly after patternIndex', () => {
    const p: Params = { ...winter, colorCounts: { orange: 8, white: 56 }, totalCount: 64 };
    const quick = solveFlowerPlan(p, 'quick');
    const [pairs] = flowerPatterns(p, quick, 15);
    const expectedPairs = inspectFlowerLayout(p, pairs).expected[0];
    const minimums = { cream: expectedPairs - 1e-4 };
    let now = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now += 0.1);
    try {
      const result = searchFlowerPlan(p, quick, {
        deadline: 1000, quick, minimums, onCandidate: () => { now = 1000; },
      });
      expect(result.progress.feasible).toBe(true);
      expect(inspectFlowerLayout(p, result.layout).expected[0]).toBeGreaterThanOrEqual(minimums.cream - 1e-6);
      clock.mockImplementation(() => now += 10);
      const next = searchFlowerPlan(p, result.layout, {
        deadline: 2000, quick, minimums, resume: result.resume,
      });
      expect(next.progress.feasible).toBe(true);
      expect(inspectFlowerLayout(p, next.layout).expected[0]).toBeGreaterThanOrEqual(
        inspectFlowerLayout(p, result.layout).expected[0] - 1e-6,
      );
    } finally {
      clock.mockRestore();
    }
  });

  it('avoids same-color adjacency when a parent self-cross produces a byproduct', () => {
    for (const [cream, pink] of [[3, 12], [21, 3]]) {
      const p: Params = {
        ...winter, family: 'dahlia', recipes: getFamilyRecipes('dahlia').filter(r => r.result === 'blush'),
        colorCounts: { cream, pastel_pink: pink }, totalCount: cream + pink,
      };
      const base = solveFlowerPlan(p, 'quick');
      const patterns = [...flowerPatterns(p, base, 15)];
      expect(patterns.length).toBeGreaterThanOrEqual(2);
      for (const layout of patterns) {
        expect(layout.usedByColor).toEqual({ cream: 3, pastel_pink: 3 });
        expect(inspectFlowerLayout(p, layout)).toMatchObject({
          blocked: 0, isolated: [], score: { targetJudgments: 6, byproductJudgments: 0 },
        });
      }
    }
  });

  it('finds separated self-cross blocks under a high yield floor within automatic placement bounds', () => {
    const base = solveFlowerPlan(rose, 'deep');
    const pool = flowerCandidates(rose, base, base, { cream: 5.1 });
    const [blocks] = flowerPatterns(rose, base, pool.maxSide);
    expect(blocks).toMatchObject({ rows: 14, cols: 14, totalUsed: 64, totalUnused: 0 });
    const checked = pool.verify(blocks)!;
    expect(checked.score.expectedYield).toBeCloseTo(5.11576998, 6);
    expect(checked).toMatchObject({ blocked: 0, isolated: [], score: { byproductJudgments: 0 } });
  });

  it('spends shared stock on outside strips without changing any original cell or reducing any target', () => {
    const p: Params = {
      ...rose, family: 'portulaca', recipes: getFamilyRecipes('portulaca'),
      quantityMode: 'auto_split', totalCount: 999, colorCounts: {},
      targetRanks: { fuchsia: 5, tangerine: 4, blush: 3, sunset: 2, pink_sunset: 1 },
      effectiveRate: computeEffectiveBreedingRate(0.08, 0, 4),
    };
    const base = solveFlowerPlan(p, 'deep');
    const pool = flowerCandidates(p, base, base, {});
    const reference = inspectFlowerLayout(p, base);
    const saved = structuredClone(base);
    const patterns = [...flowerPatterns(p, base, pool.maxSide)];
    expect(patterns).toHaveLength(p.recipes.length);
    expect(base).toEqual(saved);
    for (const field of patterns) {
      expect(field.totalUsed).toBe(999);
      expect(field.bestSplitByColor).toEqual(field.usedByColor);
      for (let r = 0; r < base.rows; r++) {
        expect(field.cells.slice(r * field.cols, r * field.cols + base.cols))
          .toEqual(base.cells.slice(r * base.cols, (r + 1) * base.cols));
      }
      const checked = pool.verify(field)!;
      expect(checked.expected.every((n, i) => n >= reference.expected[i] - 1e-9)).toBe(true);
    }
    expect(pool.verify(patterns[0])!.score.expectedYield).toBeGreaterThan(20);
  }, 20_000);

  it('honors fixed stock, odd tails and forbidden self-cross byproducts', () => {
    const p: Params = {
      ...rose, family: 'dahlia', recipes: getFamilyRecipes('dahlia').filter(r => r.result === 'blush'),
      strictNoByproduct: true, colorCounts: { cream: 11, pastel_pink: 5 },
    };
    const cells = Array(9).fill(null);
    const field: Layout = {
      rows: 3, cols: 3, cells, obstacles: Array(9).fill(false), boundaryMode: 'open_grass',
      ...summarizeFlowerLayout(p, cells),
    };
    const pool = flowerCandidates(p, field, field, {});
    const patterns = [...flowerPatterns(p, field, 15)];
    expect(patterns.length).toBeGreaterThan(0);
    for (const candidate of patterns) {
      expect(candidate.usedByColor).toEqual({ cream: 5, pastel_pink: 5 });
      expect(pool.verify(candidate)).toMatchObject({ isolated: [], score: { byproductJudgments: 0 } });
    }
    expect([...flowerPatterns({ ...p, spaceMode: 'custom' }, field, 15)]).toEqual([]);
    expect([...flowerPatterns(p, { ...field, boundaryMode: 'walled' }, 15)]).toEqual([]);
    expect([...flowerPatterns(p, { ...field, obstacles: [true, ...field.obstacles.slice(1)] }, 15)]).toEqual([]);
    expect([...flowerPatterns(p, field, 2)]).toEqual([]);
  });
});
