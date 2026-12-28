import { afterEach, describe, expect, it, vi } from 'vitest';
import * as anneal from '@/utils/flowerAnneal';
import { exceedsStockYield, flowerCandidates } from '@/utils/flowerCandidates';
import {
  EMPIRICAL_NEW_COLOR_SHARE,
  getFamilyRecipes,
  summarizeFlowerLayout,
  type SolveMultiRecipeParams as Params,
  type SolveMultiRecipeResult as Layout,
} from '@/utils/flowerHybrid';
import { inspectFlowerLayout, searchFlowerPlan, type FlowerCheckpoint } from '@/utils/flowerSearch';
import { solveFlowerPlan } from '@/utils/flowerSolver';

const winter = getFamilyRecipes('winter_adonis');
const pair: Params = {
  family: 'winter_adonis', recipes: winter.slice(0, 1), spaceMode: 'custom',
  boundaryMode: 'open_grass', rows: 3, cols: 3, quantityMode: 'fixed_pair',
  colorCounts: { orange: 4, white: 4 }, totalCount: 8, objective: 'max_expected',
  strictNoByproduct: true, effectiveRate: 0.08,
};
const mixed: Params = {
  ...pair, recipes: winter.slice(0, 2), objective: 'max_judgments',
  colorCounts: { orange: 4, white: 4, red: 2 },
  obstacles: Array.from({ length: 9 }, (_, i) => i === 0 || i === 2),
};
afterEach(() => { vi.restoreAllMocks(); });

describe('bounded flower search', () => {
  it('extends a deterministic prefix on longer requests and stops after prolonged stagnation', () => {
    const p: Params = { ...pair, spaceMode: 'unbounded', colorCounts: { orange: 1, white: 1 } };
    const quick = solveFlowerPlan(p, 'quick');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    const batch = vi.spyOn(anneal, 'exploreFlowerBatch').mockReturnValue(true);
    const solve = (seconds: number) => {
      batch.mockClear();
      const result = searchFlowerPlan(p, quick, { deadline: seconds * 1000 });
      expect(result.progress).toMatchObject({ feasible: true, timedOut: false, proof: null });
      return batch.mock.calls.map(([, , options]) => options.round);
    };
    const short = solve(5);
    const long = solve(30);
    expect(short.length).toBeGreaterThan(64);
    expect(long.length).toBeGreaterThan(short.length);
    expect(long.slice(0, short.length)).toEqual(short);
    let tick = 0;
    clock.mockImplementation(() => tick++);
    const interrupted = searchFlowerPlan(p, quick, { deadline: 100, minimums: { cream: 0.16 } });
    expect(interrupted.progress.timedOut).toBe(true);
  });

  it('checks a feasible warm start before claiming the constrained optimum', () => {
    const p: Params = {
      ...mixed, cols: 4,
      obstacles: [true, false, false, true, false, false, false, false, false, false, false, false],
      objective: 'max_expected', quantityMode: 'unlimited', effectiveRate: 0.406,
      targetRanks: { cream: 1, blush: 1 },
    };
    const quick = solveFlowerPlan(p, 'quick');
    const first = vi.fn();
    vi.spyOn(Date, 'now').mockReturnValue(0);
    const result = searchFlowerPlan(p, quick, {
      deadline: Date.now() + 5000, minimums: { blush: 0.27 },
      onCheckpoint: c => { if (c.progress.feasible) first(c.progress.proof); },
    });
    expect(first).toHaveBeenCalledWith(null);
    expect(result.progress.proof).toBe('optimal');
    const checked = inspectFlowerLayout(p, result.layout);
    expect(checked.expected[1]).toBeGreaterThanOrEqual(0.27);
    expect(checked.score.expectedYield).toBeCloseTo(0.508465, 5);
  }, 10000);

  it('restarts instead of proving infeasibility with a cursor that lost its qualifying layout', () => {
    const p: Params = {
      ...mixed, cols: 4,
      obstacles: [true, false, false, true, false, false, false, false, false, false, false, false],
      objective: 'max_expected', quantityMode: 'unlimited', effectiveRate: 0.406,
      targetRanks: { cream: 1, blush: 1 },
    };
    const quick = solveFlowerPlan(p, 'quick');
    let tick = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => tick += 100);
    const options = { quick, minimums: { blush: 0.27 }, deadline: 1e10 };
    let last: FlowerCheckpoint | undefined;
    const full = searchFlowerPlan(p, quick, {
      ...options, onCheckpoint: c => { if (c.progress.feasible && c.resume?.cursor?.depth) last = c; },
    });
    expect(last?.layout.cells).not.toEqual(quick.cells);
    expect(last?.resume?.cursor).toBeDefined();
    const resume = structuredClone(last!.resume);
    for (const initial of [structuredClone(last!.layout), quick]) {
      const result = searchFlowerPlan(p, initial, { ...options, resume });
      expect(result.progress).toMatchObject({ proof: 'optimal', feasible: true });
      expect(result.layout).toEqual(full.layout);
    }
  }, 10000);

  it('distinguishes invalid floors from selected targets removed by a stock shortage', () => {
    const p = { ...mixed, colorCounts: { white: 4, orange: 3, red: 0 } };
    const quick = solveFlowerPlan(p, 'quick');
    const deadline = Date.now() + 5000;
    const result = searchFlowerPlan(p, quick, {
      deadline, minimums: { blush: 0.01 }, onCandidate: () => { throw Error('unavailable parent'); },
    });
    expect(result.layout).toBe(quick);
    expect(result.progress).toMatchObject({ feasible: false, proof: 'infeasible', baselineReady: false });
    expect(searchFlowerPlan(p, quick, { deadline, minimums: { blush: 0 } }).progress.feasible).toBe(true);
    for (const minimums of [
      { frostwhite: 1 }, { cream: NaN }, { cream: Infinity }, { cream: -1 },
      { blush: 0.01, cream: -1 }, { cream: -1, blush: 0.01 }, { blush: 0.01, frostwhite: 1 },
    ]) {
      expect(() => searchFlowerPlan(p, quick, { deadline, minimums })).toThrow(RangeError);
    }
  });

  it('keeps a qualifying preview when DEEP protections rule out all non-regressing layouts', () => {
    const portRecs = getFamilyRecipes('portulaca');
    // purple+yellow->tangerine, yellow+blush->sunset（blush+blush 会触发 pink_sunset 副产物）
    // 仅左上 2×2（格 0,1,3,4）可种且开放外沿出苗：任意两株 blush 必互为八邻（必有副产物），
    // 故开启 strictNoByproduct 后任意合法布局至多放 1 株 blush，无法达到双 blush 预览的 sunset 下限。
    const p: Params = {
      ...pair, family: 'portulaca', recipes: [portRecs[1], portRecs[3]],
      rows: 3, cols: 3, objective: 'max_expected', boundaryMode: 'open_grass', effectiveRate: 0.35,
      strictNoByproduct: true, colorCounts: { yellow: 1, purple: 1, blush: 2 }, totalCount: 4,
      targetRanks: {},
      obstacles: [false, false, true, false, false, true, true, true, true],
    };
    const cells: Layout['cells'] = [
      { family: 'portulaca', color: 'yellow' }, { family: 'portulaca', color: 'blush' }, null,
      { family: 'portulaca', color: 'blush' }, { family: 'portulaca', color: 'purple' }, null,
      null, null, null,
    ];
    const quick: Layout = {
      rows: 3, cols: 3, cells, obstacles: p.obstacles!, boundaryMode: 'open_grass',
      ...summarizeFlowerLayout(p, cells),
    };
    const original = inspectFlowerLayout(p, quick);
    expect(original.score.byproductJudgments).toBeGreaterThan(0);
    vi.spyOn(Date, 'now').mockReturnValue(0);
    const result = searchFlowerPlan(p, quick, {
      deadline: Date.now() + 5000, minimums: { sunset: original.expected[1] },
      onCandidate: () => { throw Error('lower-scoring layout would replace the preview'); },
    });
    expect(result.layout).toEqual(quick);
    expect(result.progress).toMatchObject({
      feasible: false, proof: 'infeasible',
      protection: { keepOriginal: true, blocked: 0, isolated: 0, byproducts: 0 },
    });
  });

  it('can recover the unconstrained trajectory when its first improvements miss a yield floor', () => {
    const p: Params = {
      ...pair, family: 'agapanthus', recipes: getFamilyRecipes('agapanthus'),
      rows: 5, cols: 9, quantityMode: 'auto_split', colorCounts: {}, totalCount: 27,
      strictNoByproduct: false, effectiveRate: 0.406,
      targetRanks: { blue_and_white: 1, blush: 2, baby_blue: 3, black_velvet: 4 },
    };
    const quick = solveFlowerPlan(p, 'quick');
    const orig = inspectFlowerLayout(p, quick);
    const floor = orig.expected[0] + 0.08;
    expect(orig.expected[0]).toBeLessThan(floor);
    // 短时间片之间必须保留独立对照路径（alternate）与近可行起点（near），续算后找到达标阵型。
    const batch = vi.spyOn(anneal, 'exploreFlowerBatch');
    let limit = 2;
    vi.spyOn(Date, 'now').mockImplementation(() => batch.mock.calls.length >= limit ? 5000 : 0);
    const options = {
      deadline: 5000, minimums: { blue_and_white: floor }, quick,
      onCandidate: (c: { expected: number[] }) => { expect(c.expected[0]).toBeGreaterThanOrEqual(floor - 1e-10); },
    };
    const first = searchFlowerPlan(p, quick, options);
    if (!first.progress.feasible) {
      expect(first.resume?.alternate?.nextSeed).toBeGreaterThanOrEqual(0);
      limit = 60;
      const result = searchFlowerPlan(p, first.layout, { ...options, resume: structuredClone(first.resume) });
      expect(result.progress.feasible).toBe(true);
      expect(result.resume?.alternate).toBeUndefined();
      expect(result.resume?.near).toBeUndefined();
      expect(inspectFlowerLayout(p, result.layout).expected[0]).toBeGreaterThanOrEqual(floor - 1e-10);
    } else {
      expect(inspectFlowerLayout(p, first.layout).expected[0]).toBeGreaterThanOrEqual(floor - 1e-10);
    }
  }, 10000);

  it.each([
    { stage: 'single-target floor', floors: [0.24, 0, 0, 0] },
    { stage: 'multi-target mix floor', floors: [0.2, 0.25, 0.55, 0.2] },
  ])('keeps a qualifying mix below the alternate high score during $stage', ({ floors }) => {
    const p: Params = {
      ...pair, family: 'agapanthus', recipes: getFamilyRecipes('agapanthus'),
      rows: 5, cols: 9, quantityMode: 'auto_split', colorCounts: {}, totalCount: 27,
      strictNoByproduct: false, effectiveRate: 0.406,
      targetRanks: { blue_and_white: 1, blush: 2, baby_blue: 3, black_velvet: 4 },
    };
    const quick = solveFlowerPlan(p, 'quick');
    const minimums = Object.fromEntries(p.recipes.map((r, i) => [r.result, floors[i]]));
    const meets = (expected: number[]) => floors.every((floor, i) => expected[i] + 1e-10 >= floor);
    const original = inspectFlowerLayout(p, quick);
    expect(meets(original.expected)).toBe(false);
    const batch = vi.spyOn(anneal, 'exploreFlowerBatch');
    vi.spyOn(Date, 'now').mockImplementation(() => batch.mock.calls.length >= 6 ? 5000 : 0);
    const result = searchFlowerPlan(p, quick, {
      deadline: 5000, minimums,
      onCandidate: c => expect(meets(c.expected)).toBe(true),
    });
    expect(result.progress).toMatchObject({ feasible: true, proof: null });
    expect(result.resume?.alternate).toBeUndefined();
    const checked = inspectFlowerLayout(p, result.layout);
    expect(meets(checked.expected)).toBe(true);
    expect(checked.checks.every((n, i) => n >= result.progress.protection!.checks[i])).toBe(true);
  });

  it('retains an unrounded floor even when checks are unchanged, and reports only verified layouts', () => {
    vi.spyOn(Date, 'now').mockReturnValue(0);
    const quick = solveFlowerPlan(mixed, 'quick');
    const base = inspectFlowerLayout(mixed, solveFlowerPlan(mixed, 'deep', quick));
    const minimums = { blush: base.expected[1] + 0.0001 };
    const checkpoints: FlowerCheckpoint[] = [];
    const result = searchFlowerPlan(mixed, quick, {
      deadline: Date.now() + 5000, minimums, onCheckpoint: c => checkpoints.push(structuredClone(c)),
      onCandidate: c => {
        expect(c.expected[1]).toBeGreaterThanOrEqual(minimums.blush - 1e-10);
        expect(c.checks.every((n, i) => n >= Math.min(base.checks[i], 1))).toBe(true);
      },
    });
    expect(checkpoints[0].progress).toMatchObject({ baselineReady: true, feasible: false, proof: null });
    expect(checkpoints[0].layout).toEqual(quick);
    expect(result.progress).toMatchObject({ feasible: true, proof: 'optimal', rounds: 0 });
    const next = inspectFlowerLayout(mixed, result.layout);
    expect(next.checks.every(n => n >= 1)).toBe(true);
    expect(next.expected[1]).toBeGreaterThanOrEqual(minimums.blush);
    expect(next.expected[0]).toBeLessThan(base.expected[0]);
    expect(result.resume).toBeUndefined();
  });

  it('distinguishes a failed attempt from proven infeasibility and never applies an unverified layout', () => {
    vi.spyOn(Date, 'now').mockReturnValue(0);
    const quick = solveFlowerPlan(mixed, 'quick');
    const minimums = { cream: 3 };
    const deadline = Date.now();
    const expired = searchFlowerPlan(mixed, quick, { deadline, minimums });
    expect(expired.layout).toBe(quick);
    expect(expired.progress).toMatchObject({ timedOut: true, baselineReady: false, proof: null });
    const complete = searchFlowerPlan(mixed, quick, { deadline: deadline + 5000, minimums });
    expect(complete.layout).toBe(quick);
    expect(complete.progress).toMatchObject({ feasible: false, proof: 'infeasible', baselineReady: true });
  });

  it('resumes the actual enumeration stack, rejects stale terrain and ignores mismatched constraints', () => {
    const p: Params = { ...pair, rows: 3, cols: 4, quantityMode: 'unlimited', objective: 'max_judgments' };
    const quick = solveFlowerPlan(p, 'quick');
    let running = false, tick = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => running ? tick++ : 0);
    const interrupted = searchFlowerPlan(p, quick, { deadline: 8, onCheckpoint: () => { running = true; } });
    expect(interrupted.progress).toMatchObject({ proof: null, timedOut: true, phase: 'exact' });
    expect(interrupted.resume?.cursor?.depth).toBeGreaterThan(0);
    const resume = structuredClone(interrupted.resume);
    clock.mockReturnValue(0);
    const final = searchFlowerPlan(p, interrupted.layout, { deadline: 5000, quick, resume });
    expect(final.progress.proof).toBe('optimal');
    expect(final.layout).toEqual(searchFlowerPlan(p, quick, { deadline: 5000 }).layout);
    const changed = searchFlowerPlan(p, quick, { deadline: 5000, resume, minimums: { cream: 30 } });
    expect(changed.progress.proof).toBe('infeasible');
    for (const input of [
      { ...p, rows: 4 }, { ...p, boundaryMode: 'walled' as const }, { ...p, obstacles: [true] },
      { ...p, quantityMode: 'fixed_pair' as const, colorCounts: { orange: 1, white: 1 } },
      { ...p, recipes: winter.slice(1, 2) },
    ]) expect(() => searchFlowerPlan(input, quick, { deadline: 5000 })).toThrow(RangeError);
  });

  it('keeps the complete DEEP floor and advances the seed across short open-ended searches', () => {
    const p: Params = { ...pair, spaceMode: 'unbounded', colorCounts: { orange: 12, white: 48 }, totalCount: 60 };
    const quick = solveFlowerPlan(p, 'quick');
    const base = solveFlowerPlan(p, 'deep', quick);
    let running = false, tick = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => running ? tick++ : 0);
    let layout = quick;
    let resume: FlowerCheckpoint['resume'];
    for (let i = 0; i < 4; i++) {
      running = false;
      tick = 0;
      const next = searchFlowerPlan(p, layout, {
        quick, resume, deadline: 35, onCheckpoint: () => { running = true; },
      });
      expect(next.progress).toMatchObject({ baselineReady: true, proof: null, timedOut: true });
      expect(next.resume?.baseline).toEqual(base);
      expect(next.resume?.seeds.length).toBeLessThanOrEqual(5);
      if (resume && !resume.fork) expect(next.resume!.nextSeed).toBeGreaterThan(resume.nextSeed);
      expect(inspectFlowerLayout(p, next.layout).score.expectedYield)
        .toBeGreaterThanOrEqual(inspectFlowerLayout(p, layout).score.expectedYield - 1e-6);
      expect(Math.max(next.layout.rows, next.layout.cols)).toBeLessThanOrEqual(15);
      layout = next.layout;
      resume = structuredClone(next.resume);
    }
  });

  it('preserves placement bounds on continuation without shrinking the search window', () => {
    const params: Params = { ...pair, spaceMode: 'unbounded' };
    // Two equally productive pairs separated by a gap. Only the last column changes.
    const field = (last: number): Layout => {
      const cells: Layout['cells'] = Array(3 * 17).fill(null);
      for (const i of [1, last]) {
        cells[i] = { family: params.family, color: 'orange' };
        cells[i + 17] = { family: params.family, color: 'white' };
      }
      return { ...summarizeFlowerLayout(params, cells), rows: 3, cols: 17, cells,
        obstacles: Array(cells.length).fill(false), boundaryMode: 'open_grass' };
    };
    const compact = field(15), wide = field(16);
    for (const [baseline, initial] of [[compact, wide], [wide, compact]]) {
      const pool = flowerCandidates(params, baseline, initial, {});
      expect(pool.best?.layout).toEqual(compact);
      expect(pool.verify(field(14))).toBeDefined();
      expect(pool.verify(wide)).toBeUndefined();
    }
    expect(flowerCandidates(params, wide, wide, {}).verify(wide)).toBeDefined();
    expect(flowerCandidates(params, compact, wide, { cream: 0.01 }).protection?.keepOriginal).toBe(true);
  });

  it('does not accumulate the yield tie tolerance across candidates or continuations', () => {
    const p = { ...pair, rows: 5, cols: 5, effectiveRate: 0.01, colorCounts: { orange: 99, white: 99 } };
    const makeCoords = (oranges: number[], whites: number[]): Layout => {
      const cells: Layout['cells'] = Array(25).fill(null);
      for (const i of oranges) cells[i] = { family: p.family, color: 'orange' };
      for (const i of whites) cells[i] = { family: p.family, color: 'white' };
      return { ...summarizeFlowerLayout(p, cells), rows: 5, cols: 5, obstacles: Array(25).fill(false),
        boundaryMode: p.boundaryMode, cells };
    };
    // 两对孤立 1+1 在 rate=0.01 下分别共享 0/1/2 个外围出苗空位：
    // highest - middle = 7.8e-7 <= TIE(1e-6), middle - compact = 7.8e-7 <= TIE,
    // 但 highest - compact = 1.56e-6 > TIE；同时占地面积 compact(6) < middle(9) < highest(10)。
    const low = makeCoords([0], [1]);
    const compact = makeCoords([0, 10], [1, 11]);
    const middle = makeCoords([0, 11], [1, 12]);
    const highest = makeCoords([0, 20], [1, 21]);

    const pool = flowerCandidates(p, low, low, {});
    expect(pool.save(pool.verify(middle)!)).toBe(true);
    expect(pool.save(pool.verify(compact)!)).toBe(true);
    expect(pool.save(pool.verify(low)!)).toBe(false);
    const resumed = flowerCandidates(p, low, compact, {}, undefined, pool.peak);
    expect(resumed.best?.layout).toEqual(compact);
    expect(resumed.peak).toEqual(inspectFlowerLayout(p, middle).score.expectedYield);

    // 新峰值 highest 使 compact 掉出容差，但 middle 仍在同档且占地比 highest 更小。
    const tied = flowerCandidates(p, middle, middle, { cream: 0.005 });
    expect(tied.save(tied.verify(compact)!)).toBe(true);
    tied.save(tied.verify(highest)!);
    expect(tied.best?.layout).toEqual(middle);
    expect(tied.peak).toEqual(inspectFlowerLayout(p, highest).score.expectedYield);

    // middle 既不是原阵 low 也不是 DEEP，compact 掉出容差后，续算仍能从 ties 找回 middle。
    const history = flowerCandidates(p, low, low, {});
    history.save(history.verify(middle)!);
    history.save(history.verify(compact)!);
    expect(history.best?.layout).toEqual(compact);
    const continued = flowerCandidates(p, low, compact, {}, undefined, history.peak, structuredClone(history.ties));
    for (const candidates of [history, continued]) {
      candidates.save(candidates.verify(highest)!);
      expect(candidates.best?.layout).toEqual(middle);
      expect(candidates.peak).toEqual(tied.peak);
    }
  });

  it('rules out impossible floors using stock even without a fixed terrain', () => {
    const p: Params = { ...pair, spaceMode: 'unbounded', colorCounts: { orange: 1, white: 1 } };
    const quick = solveFlowerPlan(p, 'quick');
    let tick = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => tick++);
    const maxOnePair = p.effectiveRate * EMPIRICAL_NEW_COLOR_SHARE;
    // M3 库存上界为 min(maxPairs, n * rate) * q_new = 2 * rate * q_new，超出该上界无需搜索即证无解。
    const impossible = searchFlowerPlan(p, quick, { deadline: 5000, minimums: { cream: 2 * maxOnePair + 0.002 } });
    expect(impossible.progress).toMatchObject({ proof: 'infeasible', timedOut: false, rounds: 0 });
    expect(impossible.resume).toBeUndefined();
    const reachable = searchFlowerPlan(p, quick, { deadline: 5000, minimums: { cream: maxOnePair - 0.001 } });
    expect(reachable.progress).toMatchObject({ proof: null, feasible: true });
  });

  it('bounds an asymmetric cross by the rarer parent without rejecting other modes', () => {
    for (const [a, b] of [[1, 99], [99, 1], [2, 3], [14, 99]]) {
      const p: Params = { ...pair, spaceMode: 'unbounded', colorCounts: { orange: a, white: b } };
      const cap = Math.min(Math.min(a, b), (a + b) * p.effectiveRate) * EMPIRICAL_NEW_COLOR_SHARE;
      expect(exceedsStockYield(p, cap)).toBe(false);
      expect(exceedsStockYield(p, cap + 0.001)).toBe(true);
      const quick = solveFlowerPlan(p, 'quick');
      const result = searchFlowerPlan(p, quick, { deadline: Date.now() + 5000, minimums: { cream: cap + 0.001 } });
      expect(result.progress).toMatchObject({ feasible: false, rounds: 0, proof: 'infeasible' });
      const m1Cap = Math.min(a, b) * p.effectiveRate * EMPIRICAL_NEW_COLOR_SHARE;
      expect(exceedsStockYield({ ...p, breedingModel: 'm1' }, m1Cap)).toBe(false);
      expect(exceedsStockYield({ ...p, breedingModel: 'm1' }, m1Cap + 0.001)).toBe(true);
    }
    expect(exceedsStockYield({ ...pair, quantityMode: 'auto_split', totalCount: 99 }, 1)).toBe(false);
    expect(exceedsStockYield({ ...pair, quantityMode: 'unlimited' }, 10)).toBe(false);
    expect(exceedsStockYield({ ...mixed, colorCounts: { orange: 1, white: 40, red: 40 } }, 0.5)).toBe(false);
  });

  it('stops an expensive baseline without publishing a partial result', () => {
    const p: Params = { ...pair, spaceMode: 'unbounded', quantityMode: 'auto_split', totalCount: 180 };
    const quick = solveFlowerPlan(p, 'quick');
    let tick = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => tick++);
    const onCheckpoint = vi.fn();
    const result = searchFlowerPlan(p, quick, { deadline: 7, onCheckpoint });
    expect(result.layout).toBe(quick);
    expect(result.progress).toMatchObject({ timedOut: true, baselineReady: false });
    expect(onCheckpoint).not.toHaveBeenCalled();
  });
});
