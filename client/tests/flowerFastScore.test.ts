import { describe, expect, it } from 'vitest';
import {
  EMPIRICAL_NEW_COLOR_SHARE,
  FLOWER_RECIPES,
  FlowerSearchInterrupted,
  TRIAL_RECIPES,
  computeEffectiveBreedingRate,
  createFastEvalContext,
  createFastMultiEvalContext,
  evaluateGarden,
  fastEvaluateGrid,
  fastEvaluateMultiGrid,
  getFamilyRecipes,
  getMultiRecipeTopology,
  solveMultiRecipeFlowerLayout,
  type BreedingModel,
  type FlowerRecipe,
  type SolveMultiRecipeParams,
} from '../src/utils/flowerHybrid';

// Independent 3×3 empirical oracle (no padded-grid / bitmask optimization).
// Verifies the zero-allocation fast evaluator reproduces the exact M3 / M1 formulas.
function naiveEmpirical(grid: Int8Array, open: boolean, self: boolean, rate: number, model: BreedingModel) {
  const slotsOf: number[][] = Array.from({ length: 9 }, () => []);
  const deg = new Int32Array(9);
  const lock = new Float64Array(9);
  const scale = new Float64Array(9);
  let judgments = 0;

  for (let i = 0; i < 9; i++) {
    if (grid[i] <= 0) continue;
    const ortho: number[] = [];
    const diag: number[] = [];
    let validNeighbors = 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const r = Math.floor(i / 3) + dy;
        const c = (i % 3) + dx;
        const v = r < 0 || c < 0 || r >= 3 || c >= 3 ? (open ? 0 : -1) : grid[r * 3 + c];
        if (v === 0) (dx && dy ? diag : ortho).push((r + 1) * 5 + c + 1);
        if (v > 0) {
          deg[i]++;
          if (self || v !== grid[i]) validNeighbors++;
        }
      }
    }
    slotsOf[i] = ortho.length ? ortho : diag;
    if (slotsOf[i].length > 0) judgments += validNeighbors;
  }

  for (let u = 0; u < 9; u++) {
    if (grid[u] <= 0 || deg[u] === 0) continue;
    const unbU = slotsOf[u].length > 0;
    const ur = Math.floor(u / 3);
    const uc = u % 3;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const vr = ur + dy;
        const vc = uc + dx;
        if (vr < 0 || vc < 0 || vr >= 3 || vc >= 3) continue;
        const v = vr * 3 + vc;
        if (grid[v] <= 0 || deg[v] === 0) continue;
        const unbV = slotsOf[v].length > 0;
        if (model === 'm1') {
          if (u >= v || (!unbU && !unbV)) continue;
          const w = unbU && unbV ? 0.5 * (1 / deg[u] + 1 / deg[v]) : unbU ? 1 / deg[u] : 1 / deg[v];
          lock[u] += w;
          lock[v] += w;
        } else {
          if (!unbU) continue;
          if (!self && grid[u] === grid[v]) continue;
          const extra = unbV ? Math.min(deg[u] - 1, deg[v] - 1) : 0;
          const w = unbV ? 1 / (deg[u] + 1 + 0.12 * extra) : 1 / deg[u];
          lock[u] += w;
          lock[v] += w;
        }
      }
    }
  }

  for (let u = 0; u < 9; u++) {
    const load = lock[u];
    if (load <= 0) scale[u] = 0;
    else if (model === 'm1') scale[u] = load > 1 ? 1 / load : 1;
    else if (load <= 1) scale[u] = 1;
    else {
      const effLoad = 1 + 0.88 * (load - 1);
      scale[u] = (1 - Math.pow(1 - rate, effLoad)) / (load * rate);
    }
  }

  const slotMiss = new Float64Array(25).fill(1);
  const slotTotalW = new Float64Array(25);
  const slotTargetW = new Float64Array(25);
  let effectiveAttempts = 0;

  for (let u = 0; u < 9; u++) {
    if (grid[u] <= 0 || !slotsOf[u].length || deg[u] === 0) continue;
    const ur = Math.floor(u / 3);
    const uc = u % 3;
    const d = slotsOf[u].length;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const vr = ur + dy;
        const vc = uc + dx;
        if (vr < 0 || vc < 0 || vr >= 3 || vc >= 3) continue;
        const v = vr * 3 + vc;
        if (grid[v] <= 0 || deg[v] === 0) continue;
        if (!self && grid[u] === grid[v]) continue;
        const unbV = slotsOf[v].length > 0;
        const sMin = Math.min(scale[u], scale[v]);
        if (sMin <= 0) continue;
        let effSpawn: number;
        if (model === 'm1') {
          const wEdge = unbV ? 0.5 * (1 / deg[u] + 1 / deg[v]) : 1 / deg[u];
          effSpawn = wEdge * sMin * rate * (unbV ? 0.5 : 1);
        } else {
          const extra = unbV ? Math.min(deg[u] - 1, deg[v] - 1) : 0;
          const wDir = unbV ? 1 / (deg[u] + 1 + 0.12 * extra) : 1 / deg[u];
          effSpawn = wDir * rate * sMin;
        }
        if (effSpawn <= 0) continue;
        effectiveAttempts += effSpawn / rate;
        const slotHit = effSpawn / d;
        const targetHit = slotHit * EMPIRICAL_NEW_COLOR_SHARE;
        for (const s of slotsOf[u]) {
          slotMiss[s] *= 1 - Math.min(1, slotHit);
          slotTotalW[s] += slotHit;
          slotTargetW[s] += targetHit;
        }
      }
    }
  }

  let expected = 0;
  for (let s = 0; s < 25; s++) {
    if (slotTotalW[s] > 0) expected += (1 - slotMiss[s]) * (slotTargetW[s] / slotTotalW[s]);
  }
  return { judgments, effectiveAttempts, expected };
}

describe('flower scoring equivalence', () => {
  it.each([
    getFamilyRecipes('winter_adonis').slice(0, 1),
    getFamilyRecipes('winter_adonis').slice(0, 2),
    getFamilyRecipes('violet').slice(0, 3),
  ].map(recipes => ({ kind: getMultiRecipeTopology(recipes).kind, recipes })))(
    'interrupts the $kind canvas search without changing a completed run', ({ recipes }) => {
      const params: SolveMultiRecipeParams = {
        family: recipes[0].family, recipes, targetRanks: { primrose: 1 },
        rows: 7, cols: 7, spaceMode: 'custom', boundaryMode: 'open_grass',
        quantityMode: 'auto_split', totalCount: 20, colorCounts: {},
        objective: 'max_expected', effectiveRate: 0.08, strictNoByproduct: true,
      };
      let polls = 0;
      expect(() => solveMultiRecipeFlowerLayout(params, true, () => ++polls === 4))
        .toThrow(FlowerSearchInterrupted);
      const expected = solveMultiRecipeFlowerLayout(params, true);
      expect(solveMultiRecipeFlowerLayout(params, true, () => false)).toEqual(expected);
    },
  );

  it.each([
    [false, 'm3'], [true, 'm3'], [false, 'm1'], [true, 'm1'],
  ] as const)('exhausts 3×3 grids with zero or one obstacle (open=%s, model=%s)', (open, model) => {
    for (const self of [false, true]) {
      const radix = self ? 2 : 3;
      const rate = self ? 0.005 : 0.95;
      const ctx = createFastEvalContext(3, 3, open, self, false, false, rate, model);
      const grid = new Int8Array(9);
      let worstExpectedErr = 0;
      let worstAttemptErr = 0;
      for (let blocked = -1; blocked < 9; blocked++) {
        const count = radix ** (blocked < 0 ? 9 : 8);
        for (let key = 0; key < count; key++) {
          let value = key;
          for (let i = 0; i < 9; i++) {
            if (i === blocked) grid[i] = -1;
            else {
              grid[i] = value % radix;
              value = Math.floor(value / radix);
            }
          }
          const ref = naiveEmpirical(grid, open, self, rate, model);
          const score = fastEvaluateGrid(grid, ctx);
          if (score.targetJudgments !== ref.judgments || score.byproductJudgments !== 0) {
            throw new Error(`Unexpected checks for ${grid} (self=${self}, model=${model})`);
          }
          worstExpectedErr = Math.max(worstExpectedErr, Math.abs(score.expectedYield - ref.expected));
          worstAttemptErr = Math.max(worstAttemptErr, Math.abs((score.effectiveAttempts ?? 0) - ref.effectiveAttempts));
        }
      }
      expect(worstExpectedErr).toBeLessThan(1e-12);
      expect(worstAttemptErr).toBeLessThan(1e-12);
    }
  });

  it('holds all 56 directed checks at one slot and clears them on reuse', () => {
    const grid = new Int8Array(25).fill(1);
    const ctx = createFastEvalContext(5, 5, false, true, false, false, 0.08);
    grid[12] = 0;
    const score = fastEvaluateGrid(grid, ctx);
    expect(score.targetJudgments).toBe(56);
    expect(score.expectedYield).toBeGreaterThan(0);
    expect(score.expectedYield).toBeLessThan(EMPIRICAL_NEW_COLOR_SHARE);
    expect(score.effectiveAttempts).toBeGreaterThan(0);
    expect(score.effectiveAttempts).toBeLessThanOrEqual(8);
    grid[12] = 1;
    expect(fastEvaluateGrid(grid, ctx).expectedYield).toBe(0);
    expect(fastEvaluateGrid(grid, ctx).effectiveAttempts).toBe(0);
    grid[12] = 0;
    expect(fastEvaluateGrid(grid, ctx)).toEqual(score);
  });

  it('matches garden counts, rank checks and per-target sums for all routes, priorities and competing colors', () => {
    const sets: FlowerRecipe[][] = [
      ...[...FLOWER_RECIPES, ...TRIAL_RECIPES].map(recipe => [recipe]),
      getFamilyRecipes('winter_adonis').slice(0, 3),
      // Yellow + blush and white + fuchsia are targets. Blush + blush competes.
      getFamilyRecipes('portulaca').slice(2, 4),
      getFamilyRecipes('violet').slice(0, 3),
    ];
    const expected: number[] = [], checks: number[] = [];
    for (const recipes of sets) {
      const { family, id } = recipes[0];
      const { parentColors, targetColors } = getMultiRecipeTopology(recipes);
      const ranks = Object.fromEntries(targetColors.map((t, i) => [t, -i]));
      for (const open of [false, true]) {
        const watering = { baseRate: open ? 0.5 : 0.08, guestWaterCount: 4, npcWaterCount: 4 };
        const rate = computeEffectiveBreedingRate(watering.baseRate, 4, 4);
        const ctx = createFastMultiEvalContext(3, 4, open, family, parentColors, new Set(targetColors),
          rate, ranks, id);
        for (const pattern of ['1230432#3010', '123430441200', '111111111111', '100120034#00']) {
          const grid = Int8Array.from(pattern, v =>
            v === '#' ? -1 : v === '0' ? 0 : (Number(v) - 1) % parentColors.length + 1);
          const cells = Array.from(grid, v => v > 0 ? { family, color: parentColors[v - 1] } : null);
          const options = {
            ...watering, targetFamily: family, trialRoute: id, targetColors,
            obstacles: Array.from(grid, v => v < 0),
            boundaryMode: open ? 'open_grass' as const : 'walled' as const,
          };
          const garden = evaluateGarden(3, 4, cells, options);
          const score = fastEvaluateMultiGrid(grid, ctx, undefined, expected, checks);
          expect(score).toEqual(fastEvaluateMultiGrid(grid, ctx));
          expect(score.targetJudgments).toBe(garden.targetJudgments);
          expect(score.byproductJudgments).toBe(garden.byproductJudgments);
          expect(score.effectiveAttempts ?? 0).toBeLessThanOrEqual(score.planted + 1e-10);
          expect(checks).toHaveLength(targetColors.length);
          expect(expected).toHaveLength(targetColors.length);
          expect(expected.reduce((s, x) => s + x, 0)).toBeCloseTo(score.expectedYield, 12);
          if (targetColors.length > 1) expect(score.checksByRank).toEqual([...checks].reverse());
          for (const [t, color] of targetColors.entries()) {
            const item = garden.outcomeCounts.find(x => x.color === color);
            expect(checks[t]).toBe(item?.judgments ?? 0);
            expect(expected[t]).toBeGreaterThanOrEqual(0);
          }
        }
      }
    }
  });
});
