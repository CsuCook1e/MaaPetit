import { describe, expect, it, vi } from 'vitest';
import { flowerCandidates, matchesFlowerInput } from '@/utils/flowerCandidates';
import {
  computeEffectiveBreedingRate,
  getFamilyRecipes,
  getMultiRecipeTopology,
  type SolveMultiRecipeParams,
} from '@/utils/flowerHybrid';
import { repairFlowerBatch } from '@/utils/flowerRepair';
import { searchFlowerPlan, type FlowerCheckpoint } from '@/utils/flowerSearch';
import { inspectFlowerLayout, solveFlowerPlan } from '@/utils/flowerSolver';

const obstacles = (n: number, blocked: number[]) => Array.from({ length: n }, (_, i) => blocked.includes(i));
const chain: SolveMultiRecipeParams = {
  family: 'agapanthus', recipes: getFamilyRecipes('agapanthus').filter((_, i) => i !== 2),
  rows: 5, cols: 9, spaceMode: 'custom', boundaryMode: 'walled',
  obstacles: obstacles(45, [2, 4, 5, 7, 9, 26, 27, 35]),
  quantityMode: 'unlimited', totalCount: 23, colorCounts: {},
  strictNoByproduct: false, objective: 'max_judgments', effectiveRate: computeEffectiveBreedingRate(0.4, 1, 4),
};
const cases: SolveMultiRecipeParams[] = [
  chain,
  {
    ...chain, rows: 9, cols: 9, obstacles: [], boundaryMode: 'open_grass', objective: 'max_expected',
    family: 'violet', recipes: getFamilyRecipes('violet').slice(0, 2), targetRanks: { fuchsia: 1, primrose: 2 },
    quantityMode: 'fixed_pair', colorCounts: { pink: 26, purple: 16, teal: 29 },
    strictNoByproduct: true, effectiveRate: 0.12,
  },
  {
    ...chain, rows: 7, cols: 7, obstacles: obstacles(49, [1, 13, 21, 33]), boundaryMode: 'open_grass',
    family: 'winter_adonis', recipes: getFamilyRecipes('winter_adonis').slice(0, 2),
    quantityMode: 'auto_split', totalCount: 41, effectiveRate: computeEffectiveBreedingRate(0.08, 3, 0),
  },
  {
    ...chain, rows: 10, cols: 5, obstacles: obstacles(50, [12, 15, 19, 22, 33]), boundaryMode: 'open_grass',
    family: 'portulaca', recipes: getFamilyRecipes('portulaca').filter((_, i) => [0, 1, 3].includes(i)),
    strictNoByproduct: true, targetRanks: { fuchsia: 1, tangerine: 2, sunset: 3 },
  },
];

describe('search for a first qualifying flower layout', () => {
  it.each(cases)('satisfies preview yields and DEEP protections in $family with $quantityMode', params => {
    const quick = solveFlowerPlan(params, 'quick');
    const baseline = solveFlowerPlan(params, 'deep', quick);
    const ref = inspectFlowerLayout(params, baseline);
    const preview = inspectFlowerLayout(params, quick);
    const { targetColors } = getMultiRecipeTopology(params.recipes);
    // 当 DEEP 未满足某一目标的预览下限时（或为某色构造更高目标下限形成冲突），验证 repairFlowerBatch 能修补达标。
    const floors = Object.fromEntries(targetColors.map((c, i) => [c, preview.expected[i]]));
    const publish = vi.fn();
    let pool = flowerCandidates(params, baseline, quick, floors, publish);
    if (pool.best) {
      publish.mockClear();
      const raised = { [targetColors[0]]: Math.max(ref.expected[0], preview.expected[0]) + 0.02 };
      pool = flowerCandidates(params, baseline, quick, raised, publish);
    }
    expect(pool.best).toBeUndefined();
    for (let round = 0; round < 6 && !pool.best; round++) {
      expect(repairFlowerBatch(params, round % 2 ? quick : baseline, { round, stop: () => false, pool })).toBe(true);
    }
    expect(publish).toHaveBeenCalledTimes(1);
    const result = pool.best!;
    expect(matchesFlowerInput(params, result.layout)).toBe(true);
    const checked = inspectFlowerLayout(params, result.layout);
    expect(checked.checks.every((n, i) => n >= pool.minChecks[i])).toBe(true);
    expect(checked.expected.every((n, i) => n + 1e-10 >= pool.floors[i])).toBe(true);
    expect(checked.blocked).toBeLessThanOrEqual(ref.blocked);
    expect(checked.isolated.length).toBeLessThanOrEqual(ref.isolated.length);
    expect(checked.score.byproductJudgments).toBeLessThanOrEqual(ref.score.byproductJudgments);
    if (params.strictNoByproduct) expect(checked.score.byproductJudgments).toBe(0);
    if (pool.protection?.keepOriginal) {
      const nextPrimary = params.objective === 'max_judgments'
        ? (checked.score.effectiveAttempts ?? checked.score.targetJudgments)
        : checked.score.expectedYield;
      const prevPrimary = params.objective === 'max_judgments'
        ? (preview.score.effectiveAttempts ?? preview.score.targetJudgments)
        : preview.score.expectedYield;
      expect(nextPrimary).toBeGreaterThanOrEqual(prevPrimary - 1e-6);
    }

    const stop = vi.fn(() => false);
    expect(repairFlowerBatch(params, baseline, { round: 6, stop, pool })).toBe(true);
    expect(stop).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('skips absent floors and interrupts an infeasible repair without changing the input', () => {
    const quick = solveFlowerPlan(chain, 'quick');
    const baseline = solveFlowerPlan(chain, 'deep', quick);
    const before = structuredClone(baseline);
    const pool = flowerCandidates(chain, baseline, quick, {});
    let calls = 0;
    const stop = () => ++calls >= 3;
    expect(repairFlowerBatch(chain, baseline, { round: 0, stop, pool })).toBe(true);
    expect(calls).toBe(0);
    const impossible = flowerCandidates(chain, baseline, quick, { blush: 100 });
    expect(repairFlowerBatch(chain, baseline, { round: 4, stop, pool: impossible })).toBe(false);
    expect(calls).toBe(3);
    expect(impossible.best).toBeUndefined();
    expect(baseline).toEqual(before);
  });

  it('delivers the first qualifying chain layout to the worker before the remaining search times out', () => {
    const quick = solveFlowerPlan(chain, 'quick');
    const preview = inspectFlowerLayout(chain, quick);
    expect(preview.checks.every(n => n > 0)).toBe(true);
    const minimums = Object.fromEntries(chain.recipes.map((r, i) => [r.result, preview.expected[i]]));
    let first: FlowerCheckpoint | undefined;
    let tick = 0;
    // Jump to the request deadline as soon as the first verified solution is published.
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => first ? 5000 : tick++);
    try {
      const final = searchFlowerPlan(chain, quick, {
        quick, deadline: 5000, minimums,
        onCheckpoint(c) { if (c.progress.feasible) first ??= structuredClone(c); },
      });
      expect(first?.progress).toMatchObject({ feasible: true, timedOut: false, proof: null });
      expect(final.progress).toMatchObject({ feasible: true, timedOut: true, proof: null });
      expect(final.layout).toEqual(first?.layout);
      const checked = inspectFlowerLayout(chain, final.layout);
      expect(checked.checks.every(n => n >= 1)).toBe(true);
      expect(checked.expected.every((n, i) => n + 1e-10 >= preview.expected[i])).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });
});
