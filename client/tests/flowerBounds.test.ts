import { describe, expect, it, vi } from 'vitest';
import {
  createFlowerBound, exactFlowerCandidate, searchFlowerExact, type FlowerExactCursor,
} from '@/utils/flowerExact';
import {
  createFastMultiEvalContext, estimateYieldDistribution, evaluateGarden, fastEvaluateMultiGrid,
  getFamilyRecipes, getMultiRecipeTopology, TRIAL_RECIPES, type CandidateScore,
  type FlowerPlantCell, type SolveMultiRecipeParams,
} from '@/utils/flowerHybrid';

const small: SolveMultiRecipeParams = {
  family: 'dahlia',
  recipes: getFamilyRecipes('dahlia').filter(r => r.result === 'blush'),
  spaceMode: 'custom', rows: 3, cols: 3, boundaryMode: 'open_grass',
  obstacles: Array.from({ length: 9 }, (_, i) => [0, 3, 7].includes(i)),
  quantityMode: 'fixed_pair', colorCounts: { cream: 3, pastel_pink: 2 }, totalCount: 5,
  strictNoByproduct: true, objective: 'max_expected', effectiveRate: 0.08,
};
const self: SolveMultiRecipeParams = {
  ...small, family: 'moon_rose', recipes: getFamilyRecipes('moon_rose').filter(r => r.result === 'cream'),
  boundaryMode: 'walled', quantityMode: 'unlimited', obstacles: [], effectiveRate: 0.5,
};
const mixed: SolveMultiRecipeParams = {
  ...small, family: 'winter_adonis', recipes: getFamilyRecipes('winter_adonis').slice(0, 2),
  boundaryMode: 'walled', quantityMode: 'auto_split', totalCount: 3, effectiveRate: 0.005,
};

// 直接枚举每格留空或种下某亲本，以 M3 确定性解析评分为对照。
function exhaustive(params: SolveMultiRecipeParams) {
  const { family, rows, cols, recipes, quantityMode } = params;
  const { parentColors, targetColors } = getMultiRecipeTopology(recipes);
  const ctx = createFastMultiEvalContext(
    rows, cols, params.boundaryMode === 'open_grass', family, parentColors,
    new Set(targetColors), params.effectiveRate, params.targetRanks, recipes[0].id, params.breedingModel,
  );
  const grid = new Int8Array(rows * cols);
  for (let i = 0; i < grid.length; i++) {
    if (params.obstacles?.[i]) grid[i] = -1;
  }
  const counts = new Int32Array(parentColors.length + 1);
  let attempts = 0;
  let expected = 0;
  let states = 0;
  function visit(i: number, planted: number) {
    if (i === grid.length) {
      states++;
      const score = fastEvaluateMultiGrid(grid, ctx);
      if (params.strictNoByproduct && score.byproductJudgments) return;
      attempts = Math.max(attempts, score.effectiveAttempts ?? score.targetJudgments);
      expected = Math.max(expected, score.expectedYield);
      return;
    }
    visit(i + 1, planted);
    if (params.obstacles?.[i] || (quantityMode === 'auto_split' && planted >= params.totalCount)) return;
    for (let c = 0; c < parentColors.length; c++) {
      if (quantityMode === 'fixed_pair' && counts[c + 1] >= (params.colorCounts[parentColors[c]] ?? 4)) continue;
      grid[i] = c + 1;
      counts[c + 1]++;
      visit(i + 1, planted + 1);
      counts[c + 1]--;
      grid[i] = 0;
    }
  }
  visit(0, 0);
  return { attempts, expected, states };
}

describe('bounded flower search', () => {
  it('matches exhaustive empirical scores under all stock modes and trial route overrides', () => {
    const trial: SolveMultiRecipeParams = {
      ...small, family: TRIAL_RECIPES[2].family, recipes: [TRIAL_RECIPES[2]],
      quantityMode: 'unlimited', strictNoByproduct: false,
    };
    for (const params of [small, self, mixed, trial]) {
      const reference = exhaustive(params);
      for (const objective of ['max_expected', 'max_judgments'] as const) {
        let best = -Infinity;
        let visited = 0;
        const result = searchFlowerExact({ ...params, objective }, {
          lowerBound: () => best,
          stop: () => false,
          consider: (_, score) => {
            visited++;
            if (params.strictNoByproduct && score.byproductJudgments) return;
            best = Math.max(best, objective === 'max_expected'
              ? score.expectedYield
              : (score.effectiveAttempts ?? score.targetJudgments));
          },
        });
        expect(result.status).toBe('complete');
        expect(visited).toBeLessThan(reference.states);
        expect(best).toBeCloseTo(objective === 'max_expected' ? reference.expected : reference.attempts, 10);
      }
    }
  });

  it('never underestimates a completion of a random frozen prefix', () => {
    let seed = 0x6e8617a3;
    const random = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n;
    const chain = { family: 'portulaca' as const, recipes: getFamilyRecipes('portulaca').slice(0, 3) };
    for (let t = 0; t < 180; t++) {
      const { family, recipes } = [small, self, chain][t % 3];
      const { parentColors, targetColors } = getMultiRecipeTopology(recipes);
      const rows = 3 + random(2);
      const cols = 3 + random(2);
      const context = createFastMultiEvalContext(rows, cols, t % 2 === 0, family, parentColors,
        new Set(targetColors), [0.005, 0.08, 0.95][random(3)], undefined);
      const grid = new Int8Array(rows * cols);
      const free: number[] = [];
      for (let i = 0; i < grid.length; i++) {
        if (random(5)) free.push(i);
        else grid[i] = -1;
      }
      const { order, upperBound } = createFlowerBound(context, free);
      const depth = Math.max(0, order.length - random(6));
      for (let i = 0; i < depth; i++) grid[order[i]] = random(parentColors.length + 1);
      const remaining = random(6);
      const limit = upperBound(grid, depth, remaining);
      let attempts = 0;
      let rawChecks = 0;
      let expected = 0;
      let products = Infinity;
      function finish(i: number, left: number) {
        if (i === order.length || !left) {
          const score = fastEvaluateMultiGrid(grid, context);
          attempts = Math.max(attempts, score.effectiveAttempts ?? score.targetJudgments);
          rawChecks = Math.max(rawChecks, score.targetJudgments);
          expected = Math.max(expected, score.expectedYield);
          products = Math.min(products, score.byproductJudgments);
          return;
        }
        for (let v = 0; v <= parentColors.length; v++) {
          grid[order[i]] = v;
          finish(i + 1, left - Number(v > 0));
        }
        grid[order[i]] = 0;
      }
      finish(depth, remaining);
      expect(attempts).toBeLessThanOrEqual(limit.judgments + 1e-10);
      expect(rawChecks).toBeLessThanOrEqual(limit.maxRawChecks);
      expect(expected).toBeLessThanOrEqual(limit.expectedYield + 1e-10);
      expect(products).toBeGreaterThanOrEqual(limit.forcedByproducts);
    }
  });

  it('resumes exactly once per layout, including empties, across structured-clone boundaries', () => {
    const params = {
      ...small, strictNoByproduct: false, colorCounts: { cream: 2, pastel_pink: 2 },
      obstacles: Array.from({ length: 9 }, (_, i) => i === 4),
    };
    const run = (pause: boolean) => {
      const layouts: string[] = [];
      let resume: FlowerExactCursor | undefined;
      do {
        let ticks = 0;
        const step = searchFlowerExact(params, {
          resume,
          lowerBound: () => -Infinity,
          stop: () => pause && ++ticks === 2,
          consider: grid => layouts.push(grid.join(',')),
        });
        expect(step.status).toBe(step.cursor ? 'interrupted' : 'complete');
        resume = structuredClone(step.cursor);
      } while (resume);
      return layouts;
    };
    const once = run(false);
    // 8 格选 0/1/2 株第一色，在剩余 8/7/6 格中选 0/1/2 株第二色。
    expect(once.length).toBe(37 + 8 * 29 + 28 * 22);
    expect(new Set(once).size).toBe(once.length);
    expect(run(true)).toEqual(once);
  });

  it('can prune an unattainable minimum before finding a feasible incumbent', () => {
    const consider = vi.fn();
    const result = searchFlowerExact({
      ...small, rows: 4, cols: 4, quantityMode: 'unlimited', obstacles: [], objective: 'max_judgments',
    }, { consider, minimumYield: 12, lowerBound: () => -Infinity, stop: () => false });
    expect(result.status).toBe('complete');
    expect(consider).not.toHaveBeenCalled();
  });

  it('can replay an active checkpoint without skipping or repeating any layouts', () => {
    const layouts: string[] = [];
    const params = { ...mixed, strictNoByproduct: false };
    let cursor: FlowerExactCursor | undefined;
    let count = 0;
    const options = { stop: () => false, lowerBound: () => -Infinity };
    searchFlowerExact(params, {
      ...options,
      onCursor: current => {
        if (cursor || !layouts.length) return;
        cursor = structuredClone(current);
        count = layouts.length;
      },
      consider: grid => layouts.push(grid.join(',')),
    });
    expect(count).toBeGreaterThan(0);
    const replay: string[] = [];
    searchFlowerExact(params, {
      ...options, resume: cursor,
      consider: grid => replay.push(grid.join(',')),
    });
    expect(replay).toEqual(layouts.slice(count));
  });

  it('seeds large constrained enumerations only once and shares the stop signal', () => {
    const params = { ...mixed, cols: 4, obstacles: [], quantityMode: 'unlimited' as const, effectiveRate: 0.08 };
    let timedOut = false;
    const warmStart = vi.fn(() => { timedOut = true; });
    const options = {
      lowerBound: () => -Infinity, stop: () => timedOut, consider: vi.fn(),
      minimums: [0, 0.05], minChecks: [2, 2], warmStart,
    };
    const first = searchFlowerExact(params, options);
    expect(first.status).toBe('interrupted');
    expect(first.cursor?.depth).toBe(0);
    expect(warmStart).toHaveBeenCalledOnce();
    expect(options.consider).not.toHaveBeenCalled();
    timedOut = false;
    let calls = 0;
    const pause = () => ++calls > 1;
    const resume = searchFlowerExact(params, { ...options, stop: pause, resume: first.cursor });
    expect(resume.status).toBe('interrupted');
    expect(resume.cursor!.depth).toBeGreaterThan(0);
    expect(searchFlowerExact({ ...params, rows: 7 }, options).status).toBe('skipped');
    expect(searchFlowerExact(mixed, { ...options, minimums: [0, 0.005], minChecks: [] }).status).toBe('complete');
    expect(searchFlowerExact(params, { ...options, lowerBound: () => 2, stop: pause }).status).toBe('interrupted');
    expect(searchFlowerExact(params, { ...options, minimums: [], stop: pause }).status).toBe('interrupted');
    expect(warmStart).toHaveBeenCalledOnce();
  });

  it('combines per-color checks and expected floors conservatively before a feasible solution exists', () => {
    const params = { ...mixed, boundaryMode: 'open_grass' as const, effectiveRate: 0.08 };
    const { parentColors, targetColors } = getMultiRecipeTopology(params.recipes);
    const ctx = createFastMultiEvalContext(3, 3, true, params.family, parentColors,
      new Set(targetColors), params.effectiveRate, undefined);
    const options = { lowerBound: () => -Infinity, stop: () => false };
    const run = (prune: boolean) => {
      const layouts: string[] = [];
      let count = 0;
      const checks: number[] = [], expected: number[] = [];
      const minimums = [0, 0.015];
      searchFlowerExact(params, {
        ...options, minChecks: prune ? [2, 0] : [], minimums: prune ? minimums : [],
        consider: grid => {
          count++;
          fastEvaluateMultiGrid(grid, ctx, undefined, expected, checks);
          if (checks[0] >= 2 && expected[1] + 1e-10 >= minimums[1]) layouts.push(grid.join(','));
        },
      });
      return { layouts, count };
    };
    const full = run(false);
    const bounded = run(true);
    expect(full.layouts.length).toBeGreaterThan(0);
    expect(bounded.layouts).toEqual(full.layouts);
    expect(bounded.count).toBeLessThan(full.count);

    // 至多三株，每株最多两次判定。两个目标分别要求 4 次判定和正期望时总判定至少需要 5 次（> 上界或期望超限），应在根结点剪枝。
    const consider = vi.fn();
    searchFlowerExact(params, { ...options, consider, minChecks: [6, 0], minimums: [0, 0.05] });
    expect(consider).not.toHaveBeenCalled();
  });

  it('distinguishes an interrupted baseline from a completed enumeration with no accepted candidate', () => {
    const complete = vi.fn();
    let ticks = 0;
    expect(exactFlowerCandidate(self, 'deep', undefined, complete, () => ++ticks === 2)).toBeNull();
    expect(complete).not.toHaveBeenCalled();
    expect(exactFlowerCandidate({ ...self, objective: 'max_judgments' }, 'deep', () => false, complete)).toBeNull();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0][0]).toBeCloseTo(4.354583282157146, 6);
  });

  it('uses playable states for sparse fields and never proves an unbounded window optimal', () => {
    const large = { ...small, rows: 32, cols: 32, obstacles: [] };
    const seen = vi.fn((_grid: Int8Array, _score: CandidateScore) => {});
    const options = { consider: seen, stop: () => false, lowerBound: () => -Infinity };
    expect(searchFlowerExact(large, options).status).toBe('skipped');
    expect(searchFlowerExact({ ...small, spaceMode: 'unbounded' }, options).status).toBe('skipped');
    expect(seen).not.toHaveBeenCalled();
    const sparse = { ...large, obstacles: Array.from({ length: 1024 }, (_, i) => i >= 8) };
    expect(searchFlowerExact({ ...sparse, colorCounts: { cream: 0, pastel_pink: 1 } }, options).status)
      .toBe('complete');
    expect(seen).toHaveBeenCalledTimes(9);
  });
});
