import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BREEDING_MODEL,
  EMPIRICAL_HISTORICAL_PER_NEIGHBOR,
  EMPIRICAL_NEW_COLOR_SHARE,
  MODEL_DEFAULT_BASE_RATE_PCT,
  computeEffectiveBreedingRate,
  estimateYieldDistribution,
  evaluateGarden,
  getFamilyRecipes,
  solveMultiRecipeFlowerLayout,
  type BreedingModel,
  type FlowerColorId,
  type FlowerFamilyId,
  type FlowerPlantCell,
  type SolveMultiRecipeParams,
} from '@/utils/flowerHybrid';
import {
  COMMUNITY_DAILY_CAPS, cappedSharedYield, cappedYield, summarizeJournal,
  type GardenSnapshot, type Observation,
} from '@/utils/flowerJournal';
import { exceedsStockYield } from '@/utils/flowerCandidates';
import { searchFlowerExact } from '@/utils/flowerExact';
import { inspectFlowerLayout, preservesLayout, solveFlowerPlan } from '@/utils/flowerSolver';

function makeGrid(
  rows: number,
  cols: number,
  family: FlowerFamilyId,
  coords: Array<[number, number, FlowerColorId]>,
): Array<FlowerPlantCell | null> {
  const cells = new Array<FlowerPlantCell | null>(rows * cols).fill(null);
  for (const [r, c, color] of coords) {
    cells[r * cols + c] = { family, color };
  }
  return cells;
}

/** 构造 1 株稀缺亲本 + 7 株常见亲本的旧攻略 7+1 围心阵（3×3，仅留 1 个正交空位）。 */
function makeSevenWrapOne(family: FlowerFamilyId, rare: FlowerColorId, common: FlowerColorId) {
  return makeGrid(3, 3, family, [
    [0, 0, common], [0, 1, common], [0, 2, common],
    [1, 0, common], [1, 1, rare],   [1, 2, common],
    [2, 0, common],                 [2, 2, common],
  ]);
}

/** 构造 1 株稀缺亲本 + 4 角不相邻常见亲本（3×3，0 对同色无效邻株）。 */
function makeFourCorners(family: FlowerFamilyId, rare: FlowerColorId, common: FlowerColorId) {
  return makeGrid(3, 3, family, [
    [0, 0, common], [0, 2, common],
    [1, 1, rare],
    [2, 0, common], [2, 2, common],
  ]);
}

/** 构造 10 对间距 2 格的孤立 1+1 对（20 株）。 */
function makeTenIsolatedPairs(family: FlowerFamilyId, a: FlowerColorId, b: FlowerColorId) {
  const rows = 4;
  const cols = 18;
  const coords: Array<[number, number, FlowerColorId]> = [];
  for (let rowIdx = 0; rowIdx < 2; rowIdx++) {
    for (let colIdx = 0; colIdx < 5; colIdx++) {
      const r = rowIdx * 3;
      const c = colIdx * 4;
      coords.push([r, c, a], [r, c + 1, b]);
    }
  }
  return { rows, cols, cells: makeGrid(rows, cols, family, coords) };
}

/** 构造 2×10 交错 ABAB/BABA 条带（20 株）。 */
function makeStaggeredStrip(family: FlowerFamilyId, a: FlowerColorId, b: FlowerColorId) {
  const rows = 2;
  const cols = 10;
  const coords: Array<[number, number, FlowerColorId]> = [];
  for (let c = 0; c < cols; c++) {
    coords.push([0, c, c % 2 === 0 ? a : b], [1, c, c % 2 === 0 ? b : a]);
  }
  return { rows, cols, cells: makeGrid(rows, cols, family, coords) };
}

/** 构造 5×4 密集棋盘（20 株）。 */
function makeDenseCheckerboard(family: FlowerFamilyId, a: FlowerColorId, b: FlowerColorId) {
  const rows = 5;
  const cols = 4;
  const coords: Array<[number, number, FlowerColorId]> = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      coords.push([r, c, (r + c) % 2 === 0 ? a : b]);
    }
  }
  return { rows, cols, cells: makeGrid(rows, cols, family, coords) };
}

describe('empirical flower breeding models (M3 / M1)', () => {
  const family: FlowerFamilyId = 'winter_adonis';
  const rare: FlowerColorId = 'orange';
  const common: FlowerColorId = 'white';
  const target: FlowerColorId = 'cream';

  it('calibrates M3 and M1 defaults to kazari-qwp 4-friend full-water measurements', () => {
    expect(DEFAULT_BREEDING_MODEL).toBe('m3');
    expect(MODEL_DEFAULT_BASE_RATE_PCT).toEqual({ m3: 28, m1: 41.7 });
    expect(EMPIRICAL_NEW_COLOR_SHARE).toBeCloseTo(0.280876, 6);
    expect(
      EMPIRICAL_HISTORICAL_PER_NEIGHBOR.newColorRate +
      EMPIRICAL_HISTORICAL_PER_NEIGHBOR.cloneRate +
      EMPIRICAL_HISTORICAL_PER_NEIGHBOR.missRate,
    ).toBeCloseTo(1, 6);

    const m3Rate = computeEffectiveBreedingRate(MODEL_DEFAULT_BASE_RATE_PCT.m3 / 100, 4, 0);
    const m1Rate = computeEffectiveBreedingRate(MODEL_DEFAULT_BASE_RATE_PCT.m1 / 100, 4, 0);
    expect(m3Rate).toBeCloseTo(0.406, 4);
    expect(m1Rate).toBeCloseTo(0.60465, 4);

    // Isolated 1+1 pair uses exact analytical distribution under both M3 and M1.
    const pairCells = makeGrid(2, 2, family, [[0, 0, rare], [0, 1, common]]);
    for (const [model, expectedSpawn] of [['m3', m3Rate], ['m1', m1Rate]] as const) {
      const est = estimateYieldDistribution(2, 2, pairCells, {
        boundaryMode: 'open_grass',
        targetFamily: family,
        targetColors: [target],
        breedingModel: model,
        baseRate: MODEL_DEFAULT_BASE_RATE_PCT[model] / 100,
        guestWaterCount: 4,
        npcWaterCount: 0,
      });
      expect(est.estimationMethod).toBe('exact');
      expect(est.effectiveTargetAttempts).toBeCloseTo(1, 8);
      expect(est.expectedTotalOffspring).toBeCloseTo(expectedSpawn, 6);
      expect(est.expectedTargetYield).toBeCloseTo(expectedSpawn * EMPIRICAL_NEW_COLOR_SHARE, 6);
      expect(est.expectedCloneYield).toBeCloseTo(expectedSpawn * (1 - EMPIRICAL_NEW_COLOR_SHARE), 6);
      expect(est.atLeastOneProb).toBeCloseTo(est.expectedTargetYield, 6);
    }
  });

  it('refutes 7+1 = 14 independent checks under M3 and M1', () => {
    const sevenWrapOne = makeSevenWrapOne(family, rare, common);
    const fourCorners = makeFourCorners(family, rare, common);
    const onePlusOne = makeGrid(3, 3, family, [[1, 1, rare], [1, 2, common]]);

    // Diagnostic counts non-recipe same-species neighbors in 7+1 vs 0 in 1+1 / 1+4 corners.
    const eval71 = evaluateGarden(3, 3, sevenWrapOne, {
      boundaryMode: 'open_grass', targetFamily: family, targetColors: [target],
    });
    const eval14 = evaluateGarden(3, 3, fourCorners, {
      boundaryMode: 'open_grass', targetFamily: family, targetColors: [target],
    });
    const eval11 = evaluateGarden(3, 3, onePlusOne, {
      boundaryMode: 'open_grass', targetFamily: family, targetColors: [target],
    });
    expect(eval71.targetJudgments).toBe(14);
    expect(eval71.invalidNeighborPairs).toBeGreaterThan(0);
    expect(eval14.invalidNeighborPairs).toBe(0);
    expect(eval11.invalidNeighborPairs).toBe(0);

    const evalModel = (cells: Array<FlowerPlantCell | null>, model: BreedingModel) =>
      estimateYieldDistribution(3, 3, cells, {
        boundaryMode: 'open_grass',
        targetFamily: family,
        targetColors: [target],
        breedingModel: model,
        baseRate: MODEL_DEFAULT_BASE_RATE_PCT[model] / 100,
        guestWaterCount: 4,
        npcWaterCount: 0,
      });


    // Under M3: 7+1 loses attempts to B-B invalid neighbors; 1+4 non-adjacent corners strictly beats 7+1 with 3 fewer plants!
    const m3_71 = evalModel(sevenWrapOne, 'm3');
    const m3_14 = evalModel(fourCorners, 'm3');
    const m3_11 = evalModel(onePlusOne, 'm3');
    expect(m3_71.effectiveTargetAttempts).toBeLessThan(2.5);
    expect(m3_14.expectedTargetYield).toBeGreaterThan(m3_71.expectedTargetYield);
    expect(m3_14.expectedTotalOffspring).toBeGreaterThan(m3_71.expectedTotalOffspring);
    expect(m3_11.expectedTotalOffspring).toBeCloseTo(0.406, 3);

    // Under M1: 7+1 gives virtually no gain over 1+1 while wasting 6 extra plants!
    const m1_71 = evalModel(sevenWrapOne, 'm1');
    const m1_11 = evalModel(onePlusOne, 'm1');
    expect(m1_71.effectiveTargetAttempts).toBeLessThanOrEqual(1.1);
    expect(Math.abs(m1_71.expectedTargetYield - m1_11.expectedTargetYield)).toBeLessThan(0.015);
  });

  it('ranks isolated 1+1 pairs > 2×n staggered ABAB/BABA > dense 5×4 checkerboard for 20 plants under M3 and M1', () => {
    const isolated = makeTenIsolatedPairs(family, rare, common);
    const strip = makeStaggeredStrip(family, rare, common);
    const dense = makeDenseCheckerboard(family, rare, common);

    for (const model of ['m3', 'm1'] as const) {
      const rate = MODEL_DEFAULT_BASE_RATE_PCT[model] / 100;
      const runEst = (g: { rows: number; cols: number; cells: Array<FlowerPlantCell | null> }) =>
        estimateYieldDistribution(g.rows, g.cols, g.cells, {
          boundaryMode: 'open_grass',
          targetFamily: family,
          targetColors: [target],
          breedingModel: model,
          baseRate: rate,
          guestWaterCount: 4,
          npcWaterCount: 0,
        });

      const eIsolated = runEst(isolated);
      const eStrip = runEst(strip);
      const eDense = runEst(dense);
      expect(eIsolated.expectedTargetYield).toBeGreaterThan(eStrip.expectedTargetYield);
      expect(eStrip.expectedTargetYield).toBeGreaterThan(eDense.expectedTargetYield);
    }
  });

  it('never rewards 7+1 over non-interfering layouts in the layout solver for 1+7 skewed stock', () => {
    const recipe = getFamilyRecipes(family).find(r => r.result === target)!;
    const sevenWrapOne = makeSevenWrapOne(family, rare, common);

    for (const model of ['m3', 'm1'] as const) {
      const effectiveRate = computeEffectiveBreedingRate(MODEL_DEFAULT_BASE_RATE_PCT[model] / 100, 4, 0);
      const params: SolveMultiRecipeParams = {
        family,
        recipes: [recipe],
        spaceMode: 'unbounded',
        rows: 7,
        cols: 7,
        boundaryMode: 'open_grass',
        quantityMode: 'fixed_pair',
        colorCounts: { [rare]: 1, [common]: 7 },
        totalCount: 8,
        strictNoByproduct: false,
        breedingModel: model,
        objective: 'max_expected',
        effectiveRate,
      };
      const solved = solveFlowerPlan(params, 'deep');
      const solvedInspect = inspectFlowerLayout(params, solved);
      const legacy71Inspect = inspectFlowerLayout(params, {
        rows: 3, cols: 3, cells: sevenWrapOne, obstacles: Array(9).fill(false), boundaryMode: 'open_grass',
      });

      // Solved layout must strictly avoid using all 8 plants in a 7+1 cluster and must beat or tie 7+1 with fewer plants.
      expect(solved.totalUsed).toBeLessThan(8);
      if (model === 'm1') {
        expect(solved.totalUsed).toBe(2);
      } else {
        expect(solved.totalUsed).toBeLessThanOrEqual(5);
      }
      expect(solvedInspect.score.expectedYield).toBeGreaterThanOrEqual(legacy71Inspect.score.expectedYield - 1e-6);

      // Verify with full empirical simulator too.
      const solvedSim = estimateYieldDistribution(solved.rows, solved.cols, solved.cells, {
        obstacles: solved.obstacles, boundaryMode: solved.boundaryMode,
        targetFamily: family, targetColors: [target], breedingModel: model,
        baseRate: MODEL_DEFAULT_BASE_RATE_PCT[model] / 100, guestWaterCount: 4, npcWaterCount: 0,
      });
      const wrap71Sim = estimateYieldDistribution(3, 3, sevenWrapOne, {
        boundaryMode: 'open_grass', targetFamily: family, targetColors: [target], breedingModel: model,
        baseRate: MODEL_DEFAULT_BASE_RATE_PCT[model] / 100, guestWaterCount: 4, npcWaterCount: 0,
      });
      expect(solvedSim.expectedTargetYield).toBeGreaterThanOrEqual(wrap71Sim.expectedTargetYield - 0.01);
    }
  });

  it('preserves #948/#965 8-direction pairing, 4-ortho-first / 4-diag-fallback spawning, obstacles and walled boundaries', () => {
    // 1. Diagonal 1+1 pair still pairs under M3 & M1.
    const diagCells = makeGrid(3, 3, family, [[0, 0, rare], [1, 1, common]]);
    for (const model of ['m3', 'm1'] as const) {
      const est = estimateYieldDistribution(3, 3, diagCells, {
        boundaryMode: 'walled', targetFamily: family, targetColors: [target], breedingModel: model,
        baseRate: MODEL_DEFAULT_BASE_RATE_PCT[model] / 100, guestWaterCount: 4, npcWaterCount: 0,
      });
      expect(est.effectiveTargetAttempts).toBeCloseTo(1, 8);
      expect(est.expectedTargetYield).toBeGreaterThan(0.1);
    }

    // 2. Plant with all 4 orthogonal neighbors blocked by obstacles still spawns via diagonal fallback.
    const fallbackCells = makeGrid(3, 3, family, [[1, 1, rare], [0, 0, common]]);
    const fallbackObstacles = [
      false, true,  false,
      true,  false, true,
      false, true,  false,
    ];
    for (const model of ['m3', 'm1'] as const) {
      const est = estimateYieldDistribution(3, 3, fallbackCells, {
        obstacles: fallbackObstacles, boundaryMode: 'walled',
        targetFamily: family, targetColors: [target], breedingModel: model,
        baseRate: MODEL_DEFAULT_BASE_RATE_PCT[model] / 100, guestWaterCount: 4, npcWaterCount: 0,
      });
      expect(est.expectedTargetYield).toBeGreaterThan(0.1);
      expect(est.activeSpawnSlots).toBeGreaterThan(0);
    }

    // 3. Fully blocked rare plant (all 8 surrounding tiles occupied/obstacles except 1 mate) cannot initiate,
    //    but unblocked mate on open_grass can still pick it as partner!
    const blockedRareCells = makeGrid(3, 3, family, [[1, 1, rare], [0, 0, common]]);
    const blockedRareObstacles = [
      false, true,  true,
      true,  false, true,
      true,  true,  true,
    ];
    const openRes = estimateYieldDistribution(3, 3, blockedRareCells, {
      obstacles: blockedRareObstacles, boundaryMode: 'open_grass',
      targetFamily: family, targetColors: [target], breedingModel: 'm3',
      baseRate: 0.28, guestWaterCount: 4, npcWaterCount: 0,
    });
    const walledRes = estimateYieldDistribution(3, 3, blockedRareCells, {
      obstacles: blockedRareObstacles, boundaryMode: 'walled',
      targetFamily: family, targetColors: [target], breedingModel: 'm3',
      baseRate: 0.28, guestWaterCount: 4, npcWaterCount: 0,
    });
    // On open_grass, (0,0) has outer grass slots so it pairs with blocked (1,1); on walled, both are blocked.
    expect(openRes.expectedTargetYield).toBeCloseTo(0.406 * EMPIRICAL_NEW_COLOR_SHARE, 3);
    expect(walledRes.expectedTargetYield).toBe(0);
  });

  it('models tentative shared daily quality caps [10, 10, 8, 6] across new colors and parent clones', () => {
    expect(COMMUNITY_DAILY_CAPS).toEqual([10, 10, 8, 6]);

    // Degenerates to cappedYield when clones = 0.
    const pmf = [0.2, 0.3, 0.3, 0.2];
    const targetMass = pmf.map((p, k) => k * p);
    expect(cappedSharedYield(pmf, targetMass, 2, 0)).toMatchObject({
      remaining: 2,
      cappedTotal: cappedYield(pmf, 2, 0).expected,
      cappedTarget: cappedYield(pmf, 2, 0).expected,
      hit: cappedYield(pmf, 2, 0).hit,
    });

    // When clones share the same quality tier as targets (n = 2 with 1 target + 1 clone), remaining = 1 halves target expectation.
    const shared = cappedSharedYield([0, 0, 1], [0, 0, 1], 1, 0);
    expect(shared.cappedTotal).toBeCloseTo(1, 8);
    expect(shared.cappedTarget).toBeCloseTo(0.5, 8);
    expect(shared.hit).toBeCloseTo(1, 8);

    // Gold-target cross (white [common=0] + sky_blue [purple=2] -> frostwhite [gold=3]) emits Purple & White parent clones!
    const goldGarden = makeTenIsolatedPairs('winter_adonis', 'white', 'sky_blue');
    const goldEst = estimateYieldDistribution(goldGarden.rows, goldGarden.cols, goldGarden.cells, {
      boundaryMode: 'open_grass',
      targetFamily: 'winter_adonis',
      targetColors: ['frostwhite'],
      breedingModel: 'm3',
      baseRate: 0.28,
      guestWaterCount: 4,
      npcWaterCount: 0,
    });
    expect(goldEst.byQuality).toBeDefined();
    const [qCommon, qBlue, qPurple, qGold] = goldEst.byQuality!;
    expect(qCommon.expectedClone).toBeGreaterThan(1.2);
    expect(qBlue.expectedTotal).toBeCloseTo(0, 8);
    expect(qPurple.expectedClone).toBeGreaterThan(1.2);
    expect(qPurple.expectedTarget).toBeCloseTo(0, 8);
    expect(qGold.expectedTarget).toBeGreaterThan(1.0);
    expect(qGold.expectedClone).toBeCloseTo(0, 8);
    // Total across all 4 quality tiers matches expectedTotalOffspring.
    const qualityTotal = goldEst.byQuality!.reduce((sum, q) => sum + q.expectedTotal, 0);
    expect(qualityTotal).toBeCloseTo(goldEst.expectedTotalOffspring, 5);

    // Mixed garden where Blue new colors (orange+white -> cream [Blue]) AND Blue parent clones (white+cream -> sky_blue [Purple])
    // directly share the Blue (10) daily quality cap!
    const mixedCoords: Array<[number, number, FlowerColorId]> = [];
    for (let i = 0; i < 5; i++) {
      mixedCoords.push([0, i * 4, 'orange'], [0, i * 4 + 1, 'white']);
      mixedCoords.push([3, i * 4, 'white'], [3, i * 4 + 1, 'cream']);
    }
    const mixedEst = estimateYieldDistribution(4, 18, makeGrid(4, 18, 'winter_adonis', mixedCoords), {
      boundaryMode: 'open_grass',
      targetFamily: 'winter_adonis',
      targetColors: ['cream', 'sky_blue'],
      breedingModel: 'm3',
      baseRate: 0.28,
      guestWaterCount: 4,
      npcWaterCount: 0,
    });
    const blueTier = mixedEst.byQuality![1];
    expect(blueTier.expectedTarget).toBeGreaterThan(0.5);
    expect(blueTier.expectedClone).toBeGreaterThan(0.6);
    expect(blueTier.expectedTotal).toBeCloseTo(blueTier.expectedTarget + blueTier.expectedClone, 5);
    // With 9 already used elsewhere out of Blue cap 10 (only 1 slot left), shared Blue clones cut Blue target expectation!
    const tightCap = cappedSharedYield(blueTier.pmfTotal, blueTier.targetMassByTotal, COMMUNITY_DAILY_CAPS[1], 9);
    expect(tightCap.remaining).toBe(1);
    expect(tightCap.cappedTarget).toBeLessThan(blueTier.expectedTarget);
    expect(tightCap.hit).toBeGreaterThan(0.6);
  });

  it('keeps deterministic seeded results, valid PMF invariants, and rigorous exact bounds under empirical models', () => {
    const strip = makeStaggeredStrip(family, rare, common);
    const opts = {
      boundaryMode: 'open_grass' as const,
      targetFamily: family,
      targetColors: [target],
      breedingModel: 'm3' as const,
      baseRate: 0.28,
      guestWaterCount: 4,
      npcWaterCount: 0,
    };
    const run1 = estimateYieldDistribution(strip.rows, strip.cols, strip.cells, opts);
    const run2 = estimateYieldDistribution(strip.rows, strip.cols, strip.cells, opts);
    expect(run1).toEqual(run2);

    const pmfSum = run1.pmf.reduce((s, p) => s + p, 0);
    const pmfMean = run1.pmf.reduce((s, p, k) => s + k * p, 0);
    expect(pmfSum).toBeCloseTo(1, 6);
    expect(pmfMean).toBeCloseTo(run1.expectedTargetYield, 6);
    expect(1 - run1.pmf[0]).toBeCloseTo(run1.atLeastOneProb, 6);

    // exceedsStockYield respects empirical new-color share & single-attempt-per-plant cap.
    const recipe = getFamilyRecipes(family).find(r => r.result === target)!;
    const smallParams: SolveMultiRecipeParams = {
      family,
      recipes: [recipe],
      spaceMode: 'custom',
      rows: 3,
      cols: 3,
      boundaryMode: 'open_grass',
      quantityMode: 'fixed_pair',
      colorCounts: { [rare]: 1, [common]: 7 },
      totalCount: 8,
      strictNoByproduct: false,
      breedingModel: 'm3',
      objective: 'max_expected',
      effectiveRate: 0.406,
    };
    // 1 rare parent can produce at most 1 * EMPIRICAL_NEW_COLOR_SHARE ≈ 0.281 target/day under M3, never 14 * 0.406!
    expect(exceedsStockYield(smallParams, 0.5)).toBe(true);
    expect(exceedsStockYield(smallParams, 0.2)).toBe(false);

    // Exact search on a 3×3 custom plot under M1 proves optimality without pruning the true 1+1 optimum.
    const m1Params: SolveMultiRecipeParams = {
      ...smallParams,
      breedingModel: 'm1',
      effectiveRate: 0.60465,
      colorCounts: { [rare]: 1, [common]: 4 },
    };
    const quick = solveMultiRecipeFlowerLayout(m1Params);
    let bestYield = -Infinity;
    const exactStatus = searchFlowerExact(m1Params, {
      consider: (_grid, score) => { bestYield = Math.max(bestYield, score.expectedYield); },
      lowerBound: () => bestYield,
      stop: () => false,
    });
    expect(exactStatus.status).toBe('complete');
    expect(bestYield).toBeCloseTo(0.60465 * EMPIRICAL_NEW_COLOR_SHARE, 6);
    expect(inspectFlowerLayout(m1Params, quick).score.expectedYield).toBeCloseTo(bestYield, 6);

    // Exact search on a 3×3 custom plot under M3 proves optimality without pruning the true 1+4 corner optimum.
    const m3Params: SolveMultiRecipeParams = {
      ...smallParams,
      breedingModel: 'm3',
      effectiveRate: 0.406,
      colorCounts: { [rare]: 1, [common]: 4 },
    };
    let bestM3Yield = -Infinity;
    const m3ExactStatus = searchFlowerExact(m3Params, {
      consider: (_grid, score) => { bestM3Yield = Math.max(bestM3Yield, score.expectedYield); },
      lowerBound: () => bestM3Yield,
      stop: () => false,
    });
    const cornersInspect = inspectFlowerLayout(m3Params, {
      rows: 3, cols: 3, cells: makeFourCorners(family, rare, common),
      obstacles: Array(9).fill(false), boundaryMode: 'open_grass',
    });
    const wrap71Inspect = inspectFlowerLayout({ ...m3Params, colorCounts: { [rare]: 1, [common]: 7 } }, {
      rows: 3, cols: 3, cells: makeSevenWrapOne(family, rare, common),
      obstacles: Array(9).fill(false), boundaryMode: 'open_grass',
    });
    expect(m3ExactStatus.status).toBe('complete');
    expect(bestM3Yield).toBeCloseTo(cornersInspect.score.expectedYield, 6);
    expect(bestM3Yield).toBeGreaterThan(wrap71Inspect.score.expectedYield);
    expect(inspectFlowerLayout(m3Params, solveMultiRecipeFlowerLayout(m3Params)).score.expectedYield)
      .toBeCloseTo(bestM3Yield, 6);
  });

  it('keeps M3 analytical surrogate within 5% of sequential simulation across canonical topologies', () => {
    const recipe = getFamilyRecipes(family).find(r => r.result === target)!;
    const selfRecipe = getFamilyRecipes('moon_rose').find(r => r.result === 'cream')!;
    const checkCase = (
      label: string,
      rows: number,
      cols: number,
      cells: Array<FlowerPlantCell | null>,
      fam: FlowerFamilyId,
      rec: typeof recipe,
    ) => {
      const params: SolveMultiRecipeParams = {
        family: fam,
        recipes: [rec],
        spaceMode: 'custom',
        rows,
        cols,
        boundaryMode: 'open_grass',
        quantityMode: 'unlimited',
        colorCounts: {},
        totalCount: 99,
        strictNoByproduct: false,
        breedingModel: 'm3',
        objective: 'max_expected',
        effectiveRate: 0.406,
      };
      const analytic = inspectFlowerLayout(params, {
        rows, cols, cells, obstacles: Array(rows * cols).fill(false), boundaryMode: 'open_grass',
      }).score.expectedYield;
      const simulated = estimateYieldDistribution(rows, cols, cells, {
        boundaryMode: 'open_grass', targetFamily: fam, targetColors: [rec.result],
        breedingModel: 'm3', baseRate: 0.28, guestWaterCount: 4, npcWaterCount: 0, sampleCount: 16384,
      }).expectedTargetYield;
      const relErr = Math.abs(analytic - simulated) / simulated;
      expect(relErr, `${label}: analytic=${analytic.toFixed(4)} vs sim=${simulated.toFixed(4)}`).toBeLessThan(0.05);
      return { analytic, simulated };
    };

    const oneOne = checkCase('1+1', 2, 2, makeGrid(2, 2, family, [[0, 0, rare], [0, 1, common]]), family, recipe);
    const oneFour = checkCase('1+4', 3, 3, makeFourCorners(family, rare, common), family, recipe);
    const oneSeven = checkCase('1+7', 3, 3, makeSevenWrapOne(family, rare, common), family, recipe);
    const twoByTwo = checkCase(
      '2×2', 2, 2, makeGrid(2, 2, 'moon_rose', [[0, 0, 'teal'], [0, 1, 'teal'], [1, 0, 'teal'], [1, 1, 'teal']]),
      'moon_rose', selfRecipe,
    );
    const strip = makeStaggeredStrip(family, rare, common);
    const twoByTen = checkCase('2×10', strip.rows, strip.cols, strip.cells, family, recipe);
    const dense = makeDenseCheckerboard(family, rare, common);
    const fiveByFour = checkCase('5×4', dense.rows, dense.cols, dense.cells, family, recipe);

    expect(oneFour.analytic).toBeGreaterThan(oneSeven.analytic);
    expect(twoByTwo.analytic).toBeGreaterThan(2 * oneOne.analytic);
    expect(10 * oneOne.analytic).toBeGreaterThan(twoByTen.analytic);
    expect(twoByTen.analytic).toBeGreaterThan(fiveByFour.analytic);
  });

  it('dynamically falls back to a diagonal slot mid-settlement when an earlier spawn occupies the only orthogonal slot', () => {
    // 4×4 walled garden:
    // Pair 1 at (0,0)=orange, (0,1)=white can ONLY spawn into (1,1).
    // Pair 2 at (2,1)=orange, (2,2)=white shares (1,1) as (2,1)'s ONLY orthogonal empty slot,
    // while (3,0) is (2,1)'s diagonal empty slot (not adjacent to Pair 1 or (2,2)).
    const cells = makeGrid(4, 4, family, [
      [0, 0, rare], [0, 1, common],
      [2, 1, rare], [2, 2, common],
    ]);
    const obstaclesWithFallback = [
      false, false, true,  true,
      true,  false, true,  true,
      true,  false, false, true,
      false, true,  true,  true,
    ];
    const obstaclesWithoutFallback = obstaclesWithFallback.slice();
    obstaclesWithoutFallback[12] = true; // block (3,0)

    for (const model of ['m3', 'm1'] as const) {
      const withoutFallback = estimateYieldDistribution(4, 4, cells, {
        obstacles: obstaclesWithoutFallback, boundaryMode: 'walled',
        targetFamily: family, targetColors: [target], breedingModel: model,
        baseRate: 0.95, guestWaterCount: 0, npcWaterCount: 0, sampleCount: 8192,
      });
      const withFallback = estimateYieldDistribution(4, 4, cells, {
        obstacles: obstaclesWithFallback, boundaryMode: 'walled',
        targetFamily: family, targetColors: [target], breedingModel: model,
        baseRate: 0.95, guestWaterCount: 0, npcWaterCount: 0, sampleCount: 8192,
      });
      expect(withoutFallback.expectedTotalOffspring).toBeLessThanOrEqual(1.0 + 1e-6);
      // Whenever Pair 1 spawns at (1,1) first (~50% of runs), (2,1) dynamically falls back to diagonal (3,0).
      expect(withFallback.expectedTotalOffspring).toBeGreaterThan(1.35);
    }
  });

  it('allows multi-recipe declumping under M3/M1 without locking raw adjacent checks', () => {
    const recipes = getFamilyRecipes('winter_adonis').filter(r => r.result === 'cream' || r.result === 'blush');
    const denseCells = makeGrid(4, 5, 'winter_adonis', [
      [0, 1, 'orange'], [0, 2, 'white'],
      [1, 0, 'white'], [1, 1, 'orange'], [1, 2, 'white'], [1, 3, 'red'],
      [2, 1, 'red'], [2, 2, 'white'], [2, 3, 'orange'], [2, 4, 'white'],
    ]);
    // Declumped layout: 3 isolated orange+white pairs + 2 isolated red+white pairs spaced by 2 empty tiles
    // (strictly fewer raw checks than dense star, yet higher M3/M1 expected yield!)
    const declumpedCells = makeGrid(7, 7, 'winter_adonis', [
      [0, 0, 'orange'], [0, 1, 'white'],
      [0, 4, 'orange'], [0, 5, 'white'],
      [3, 0, 'orange'], [3, 1, 'white'],
      [3, 4, 'red'],    [3, 5, 'white'],
      [6, 0, 'red'],    [6, 1, 'white'],
    ]);
    const baseParams: SolveMultiRecipeParams = {
      family: 'winter_adonis', recipes, spaceMode: 'unbounded', rows: 7, cols: 7,
      boundaryMode: 'open_grass', quantityMode: 'fixed_pair',
      colorCounts: { orange: 3, red: 2, white: 5 }, totalCount: 10,
      strictNoByproduct: false, objective: 'max_expected', effectiveRate: 0.406, breedingModel: 'm3',
    };
    const prior = inspectFlowerLayout(baseParams, {
      rows: 4, cols: 5, cells: denseCells, obstacles: Array(20).fill(false), boundaryMode: 'open_grass',
    });
    const next = inspectFlowerLayout(baseParams, {
      rows: 7, cols: 7, cells: declumpedCells, obstacles: Array(49).fill(false), boundaryMode: 'open_grass',
    });
    expect(next.checks[0]).toBeLessThan(prior.checks[0]);
    expect(next.checks[1]).toBeLessThan(prior.checks[1]);
    expect(next.score.expectedYield).toBeGreaterThan(prior.score.expectedYield);
    expect(preservesLayout(next, prior)).toBe(true);
  });

  it('separates journal forecast-error groups by breeding model on identical gardens', () => {
    const g: GardenSnapshot = {
      family: 'winter_adonis', rows: 3, cols: 3, boundaryMode: 'open_grass',
      cells: ['orange', 'white', null, null, null, null, null, null, null],
      obstacles: Array(9).fill(false), targets: ['cream'],
    };
    const baseRow: Observation = {
      day: '2026-12-28', version: '1.0', weather: '', stage: '', watered: true,
      guest: 4, npc: 0, rate: 0.28, garden: g, predicted: 0.11, actual: [0, 1, 0, 0],
      byproducts: 0, interference: false,
    };
    const summary = summarizeJournal([
      { ...baseRow, model: 'm3', predicted: 0.11 },
      { ...baseRow, model: 'm1', rate: 0.417, predicted: 0.17 },
      { ...baseRow, model: undefined, rate: 0.08, predicted: 0.23 },
    ]);
    expect(summary.groups).toHaveLength(2);
    expect(summary.groups.map(x => x.model)).toEqual(['m3', 'm1']);
  });
});
