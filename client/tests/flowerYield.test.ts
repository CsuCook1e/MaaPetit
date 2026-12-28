import { describe, expect, it } from 'vitest';
import {
  computeEffectiveBreedingRate,
  createFastMultiEvalContext,
  createFastEvalContext,
  fastEvaluateGrid,
  estimateYieldDistribution,
  evaluateGarden,
  fastEvaluateMultiGrid,
  getFamilyRecipes,
  solveMultiRecipeFlowerLayout,
  type FlowerColorId,
  type FlowerFamilyId,
  type FlowerPlantCell,
} from '@/utils/flowerHybrid';

function plant(color: FlowerColorId, family: FlowerFamilyId = 'daisy'): FlowerPlantCell {
  return { family, color };
}

describe('flowerYield distribution model', () => {
  it('uses orthogonal spawn first and only falls back to diagonal spawn when all 4 edges are blocked', () => {
    const P = plant('mauve', 'moon_rose');
    const options = {
      boundaryMode: 'walled',
      targetFamily: 'moon_rose',
      targetColor: 'black_velvet',
      baseRate: 0.1,
      guestWaterCount: 0,
      npcWaterCount: 0,
    } as const;

    // 情况 1：中心花株有 1 个正交空位 (0,1) 且也有斜角空位 (0,0)/(2,2) -> 必须只使用正交空位 (openNeighborCount = 1, diagonalFallback = false)
    // . . P
    // P P P
    // P P .
    const orthoFirst = [null, null, P, P, P, P, P, P, null];
    const ev1 = evaluateGarden(3, 3, orthoFirst, options);
    expect(ev1.perCell[4]).toMatchObject({
      blocked: false,
      diagonalFallback: false,
      openNeighborCount: 1,
      targetJudgments: 5,
    });

    // 情况 2：中心花株四向全堵，仅右下斜角 (2,2) 为空 -> 启用斜角兜底 (openNeighborCount = 1, diagonalFallback = true)
    // P P P
    // P P P
    // P P .
    const diagFallback = [P, P, P, P, P, P, P, P, null];
    const ev2 = evaluateGarden(3, 3, diagFallback, options);
    expect(ev2.perCell[4]).toMatchObject({
      blocked: false,
      diagonalFallback: true,
      openNeighborCount: 1,
      targetJudgments: 7,
    });
    expect(ev2.blockedCount).toBe(5);
    expect(ev2.activeSpawnSlots).toBe(1);
    const est2 = estimateYieldDistribution(3, 3, diagFallback, options);
    expect(est2.maxPossibleYield).toBe(1);

    // 情况 3：周围 8 格全部被堵死 -> 记为真正受阻 (blocked = true, diagonalFallback = false)
    const fullyBlocked = [P, P, P, P, P, P, P, P, P];
    const ev3 = evaluateGarden(3, 3, fullyBlocked, options);
    expect(ev3.blockedCount).toBe(9);
    expect(ev3.perCell[4]).toMatchObject({
      blocked: true,
      diagonalFallback: false,
      openNeighborCount: 0,
      targetJudgments: 0,
    });
    const est3 = estimateYieldDistribution(3, 3, fullyBlocked, options);
    expect(est3.expectedTargetYield).toBe(0);
    expect(est3.atLeastOneProb).toBe(0);
    expect(est3.maxPossibleYield).toBe(0);
  });

  it('keeps fastEvaluateMultiGrid aligned with diagonal fallback rules', () => {
    // 3×3 封闭：W 在 (0,0) 四向全堵，斜角 (1,1) 为空；O 在 (0,1)、R 在 (1,0) 正交相邻 (1,1)
    const grid = new Int8Array([1, 2, -1, 3, 0, -1, -1, -1, -1]);
    const colors: FlowerColorId[] = ['white', 'orange', 'red'];
    const targets: FlowerColorId[] = ['cream', 'blush'];
    const cells = Array.from(grid, (v) => (v > 0 ? plant(colors[v - 1], 'winter_adonis') : null));
    const obstacles = Array.from(grid, (v) => v < 0);

    const est = estimateYieldDistribution(3, 3, cells, {
      boundaryMode: 'walled',
      obstacles,
      targetFamily: 'winter_adonis',
      targetColors: targets,
      baseRate: 0.08,
      guestWaterCount: 0,
      npcWaterCount: 0,
    });
    const ctx = createFastMultiEvalContext(
      3,
      3,
      false,
      'winter_adonis',
      colors,
      new Set(targets),
      0.08,
      { cream: 1, blush: 2 },
    );
    const score = fastEvaluateMultiGrid(grid, ctx);
    expect(score).toMatchObject({ targetJudgments: 4, checksByRank: [2, 2], byproductJudgments: 0 });
    expect(est.activeSpawnSlots).toBe(1);
  });

  it('stays responsive on a 32x32 large garden edit', () => {
    const res = solveMultiRecipeFlowerLayout({
      family: 'winter_adonis',
      recipes: getFamilyRecipes('winter_adonis').slice(0, 1),
      spaceMode: 'custom',
      rows: 32,
      cols: 32,
      boundaryMode: 'open_grass',
      quantityMode: 'fixed_pair',
      colorCounts: { orange: 120, white: 120 },
      totalCount: 240,
      strictNoByproduct: true,
      objective: 'max_expected',
      effectiveRate: computeEffectiveBreedingRate(0.08, 4, 0),
    });

    const start = performance.now();
    const est = estimateYieldDistribution(res.rows, res.cols, res.cells, {
      obstacles: res.obstacles,
      boundaryMode: res.boundaryMode,
      targetFamily: 'winter_adonis',
      targetColor: 'cream',
      baseRate: 0.08,
      guestWaterCount: 4,
      npcWaterCount: 0,
    });
    const elapsedMs = performance.now() - start;

    expect(est.pmf.reduce((s, x) => s + x, 0)).toBeCloseTo(1, 10);
    const distMean = est.pmf.reduce((s, x, k) => s + k * x, 0);
    expect(distMean).toBeCloseTo(est.expectedTargetYield, 8);
    expect(elapsedMs).toBeLessThan(1000);
  });

});
