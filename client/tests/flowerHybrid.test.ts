import { describe, expect, it } from 'vitest';
import {
  EMPIRICAL_NEW_COLOR_SHARE,
  canToggleMultiRecipe,
  computeEffectiveBreedingRate,
  createFastMultiEvalContext,
  estimateYieldDistribution,
  evaluateGarden,
  fastEvaluateMultiGrid,
  getFamilyRecipes,
  getMultiRecipeByproductColors,
  getMultiRecipeTopology,
  solveMultiRecipeFlowerLayout,
  solveOptimalFlowerLayout,
  type FlowerColorId,
  type FlowerFamilyId,
  type FlowerPlantCell,
} from '@/utils/flowerHybrid';

function plant(color: FlowerColorId, family: FlowerFamilyId = 'moon_rose'): FlowerPlantCell {
  return { family, color };
}

describe('flowerHybrid eight-way pairing and orthogonal-first spawning with diagonal fallback', () => {
  const P = plant('mauve');
  const options = {
    boundaryMode: 'walled', targetFamily: 'moon_rose', targetColor: 'black_velvet',
    baseRate: 0.08, guestWaterCount: 0, npcWaterCount: 0,
  } as const;

  it.each([
    { layout: '.P./PPP/.P.', openings: 4, fallback: true, checks: 4, total: 16, slots: 4 },
    { layout: 'P.P/.P./P.P', openings: 4, fallback: false, checks: 4, total: 8, slots: 4 },
    { layout: 'PPP/PPP/PP.', openings: 1, fallback: true, checks: 7, total: 15, slots: 1 },
  ])('uses orthogonal openings first and falls back to diagonal for the center of $layout', ({
    layout, openings, fallback, checks, total, slots,
  }) => {
    const cells = [...layout.replaceAll('/', '')].map(c => c === 'P' ? P : null);
    const garden = evaluateGarden(3, 3, cells, options);
    expect(garden.perCell[4]).toMatchObject({
      openNeighborCount: openings, diagonalFallback: fallback, blocked: !openings, judgments: checks, targetJudgments: checks,
    });
    expect(garden).toMatchObject({ targetJudgments: total, activeSpawnSlots: slots });
    const est = estimateYieldDistribution(3, 3, cells, options);
    expect(est.activeSpawnSlots).toBe(slots);
    expect(est.breedingModel).toBe('m3');
    expect(est.expectedTargetYield).toBeGreaterThan(0);
    expect(est.expectedTargetYield).toBeLessThan(slots);
    expect(est.atLeastOneProb).toBeGreaterThan(0);
    if (slots === 1) expect(est.expectedTargetYield).toBeCloseTo(est.atLeastOneProb, 6);
  });

  it('uses diagonal fallback when all four edges are blocked and prefers orthogonal edge on open grass', () => {
    // The top-left opening is diagonal to P at index 4 (all 4 edges blocked) and out of reach of P at index 5.
    const cells = [null, null, null, null, P, P, null, null, null];
    const obstacles = cells.map((cell, i) => !cell && i !== 0);
    const walled = { ...options, obstacles };
    expect(evaluateGarden(3, 3, cells, walled)).toMatchObject({
      blockedCount: 1, targetJudgments: 1, activeSpawnSlots: 1,
    });
    const walledEst = estimateYieldDistribution(3, 3, cells, walled);
    const singlePairTarget = options.baseRate * EMPIRICAL_NEW_COLOR_SHARE;
    expect(walledEst.activeSpawnSlots).toBe(1);
    expect(walledEst.expectedTargetYield).toBeCloseTo(singlePairTarget, 6);
    expect(walledEst.atLeastOneProb).toBeCloseTo(singlePairTarget, 6);

    const open = { ...walled, boundaryMode: 'open_grass' } as const;
    const garden = evaluateGarden(3, 3, cells, open);
    expect(garden.perCell[4]).toMatchObject({
      blocked: false, diagonalFallback: true, openNeighborCount: 1, judgments: 1,
    });
    // Index 5 has an orthogonal right edge on open grass, so it spawns orthogonally without diagonal fallback.
    expect(garden.perCell[5]).toMatchObject({
      blocked: false, diagonalFallback: false, openNeighborCount: 1, targetJudgments: 1,
    });
    expect(garden.activeSpawnSlots).toBe(2);
    // 孤立 1+1 对在 M3 下两株共享一次锁定配对，开放边界后仍仅执行 1 次有效尝试（不会像旧攻略那样翻倍为 2 次）。
    expect(estimateYieldDistribution(3, 3, cells, open).expectedTargetYield).toBeCloseTo(singlePairTarget, 6);
  });

  it('counts diagonal fallback collisions in a walled ring sharing the center', () => {
    const ring = [P, P, P, P, null, P, P, P, P];
    const garden = evaluateGarden(3, 3, ring, options);
    expect(garden).toMatchObject({ blockedCount: 0, targetJudgments: 24, activeSpawnSlots: 1 });
    const est = estimateYieldDistribution(3, 3, ring, {
      ...options, baseRate: 0.1, guestWaterCount: 4, npcWaterCount: 4,
    });
    expect(est.effectiveRate).toBeCloseTo(0.195, 6);
    expect(est.maxPossibleYield).toBe(1);
    expect(est.expectedTargetYield).toBeCloseTo(est.atLeastOneProb, 6);
    expect(est.expectedTargetYield).toBeGreaterThan(0.1);
    expect(est.expectedTargetYield).toBeLessThan(1);
    expect(est.distribution.reduce((s, b) => s + b.prob, 0)).toBeCloseTo(1, 8);
  });

  it('scores two recipes competing for a shared slot including diagonal fallback from the hub', () => {
    // White at (0,0) has all four edges blocked and falls back to the empty center (1,1).
    const grid = new Int8Array([1, 2, -1, 3, 0, -1, -1, -1, -1]);
    const colors: FlowerColorId[] = ['white', 'orange', 'red'];
    const targets: FlowerColorId[] = ['cream', 'blush'];
    const cells = Array.from(grid, v => v > 0 ? plant(colors[v - 1], 'winter_adonis') : null);
    const est = estimateYieldDistribution(3, 3, cells, {
      ...options, targetFamily: 'winter_adonis', targetColors: targets, obstacles: Array.from(grid, v => v < 0),
    });
    const ctx = createFastMultiEvalContext(
      3, 3, false, 'winter_adonis', colors, new Set(targets), options.baseRate, { cream: 1, blush: 2 },
    );
    const score = fastEvaluateMultiGrid(grid, ctx);
    expect(score).toMatchObject({ targetJudgments: 4, checksByRank: [2, 2], byproductJudgments: 0 });
    expect(est.activeSpawnSlots).toBe(1);
    expect(est.expectedTargetYield).toBeGreaterThan(0);
    expect(Math.abs(score.expectedYield - est.expectedTargetYield)).toBeLessThan(0.01);
    expect(est.perTargetYields).toHaveLength(2);
    const sumPerTarget = est.perTargetYields.reduce((s, t) => s + t.expectedYield, 0);
    expect(sumPerTarget).toBeCloseTo(est.expectedTargetYield, 6);
    for (const target of est.perTargetYields) {
      expect(target.judgments).toBe(2);
      expect(target.expectedYield).toBeGreaterThan(0);
    }
  });

  it('solves asymmetric 1A + 8B without boxing A into a disproven 7+1 surround', () => {
    const res = solveOptimalFlowerLayout({
      family: 'moon_rose',
      parentA: 'pink',
      parentB: 'blue',
      targetColor: 'mauve',
      spaceMode: 'unbounded',
      rows: 7,
      cols: 7,
      boundaryMode: 'open_grass',
      quantityMode: 'fixed_pair',
      countA: 1,
      countB: 8,
      totalCount: 9,
      strictNoByproduct: false,
      objective: 'max_judgments',
      effectiveRate: 0.08,
    });
    const ev = evaluateGarden(res.rows, res.cols, res.cells, {
      obstacles: res.obstacles,
      boundaryMode: res.boundaryMode,
      targetFamily: 'moon_rose',
      targetColor: 'mauve',
    });

    // M3 下 1+4 对角无干扰阵（4 株 B 互不相邻）严格优于旧攻略 7+1 围心阵。
    expect(ev.targetJudgments).toBe(8);
    expect(ev.blockedCount).toBe(0);
    expect(res.usedA).toBe(1);
    expect(res.usedB).toBe(4);
    expect(res.unusedB).toBe(4);
  });

  it.each([
    { white: 92, minChecks: 180, minYield: 1.1 },
    { white: 86, minChecks: 170, minYield: 1.05 },
  ])('avoids wasting isolated plants with 23 orange and $white white winter adonis', ({
    white, minChecks, minYield,
  }) => {
    const res = solveOptimalFlowerLayout({
      family: 'winter_adonis',
      parentA: 'orange',
      parentB: 'white',
      targetColor: 'cream',
      spaceMode: 'unbounded',
      rows: 7,
      cols: 7,
      boundaryMode: 'open_grass',
      quantityMode: 'fixed_pair',
      countA: 23,
      countB: white,
      totalCount: 23 + white,
      strictNoByproduct: true,
      objective: 'max_expected',
      effectiveRate: 0.08,
    });
    const options = {
      boundaryMode: res.boundaryMode,
      targetFamily: 'winter_adonis',
      targetColor: 'cream',
      baseRate: 0.08,
      guestWaterCount: 0,
      npcWaterCount: 0,
    } as const;
    const ev = evaluateGarden(res.rows, res.cols, res.cells, options);
    const est = estimateYieldDistribution(res.rows, res.cols, res.cells, options);

    expect(ev.targetJudgments).toBeGreaterThanOrEqual(minChecks);
    expect(est.expectedTargetYield).toBeGreaterThanOrEqual(minYield);
    expect(ev.byproductJudgments).toBe(0);
    expect(res.usedB).toBeLessThanOrEqual(white);
    // 每株花都必须有相邻配偶，不存在完全孤立废株。
    for (const [i, cell] of res.cells.entries()) {
      if (!cell || ev.perCell[i].targetJudgments > 0) continue;
      const r = Math.floor(i / res.cols);
      const c = i % res.cols;
      const hasMate = res.cells.some((other, j) =>
        other && j !== i && Math.abs(Math.floor(j / res.cols) - r) <= 1 && Math.abs((j % res.cols) - c) <= 1,
      );
      expect(hasMate).toBe(true);
    }
    expect(res.cells.filter((cell) => cell?.color === 'orange')).toHaveLength(res.usedA);
    expect(res.cells.filter((cell) => cell?.color === 'white')).toHaveLength(res.usedB);
    expect(res.unusedA).toBe(23 - res.usedA);
    expect(res.unusedB).toBe(white - res.usedB);
  });

  it.each([
    { size: 5, parentA: 'pink', parentB: 'blue', targetColor: 'mauve', minChecks: 40, minPlants: 16 },
    { size: 6, parentA: 'teal', parentB: 'teal', targetColor: 'cream', minChecks: 60, minPlants: 20 },
  ] as const)('keeps only useful blocked mates in a walled $size × $size fill', ({
    size, parentA, parentB, targetColor, minChecks, minPlants,
  }) => {
    const stock = size * size;
    const { cells } = solveOptimalFlowerLayout({
      family: 'moon_rose', parentA, parentB, targetColor,
      spaceMode: 'custom', rows: size, cols: size, boundaryMode: 'walled',
      quantityMode: 'unlimited', countA: stock, countB: parentA === parentB ? 0 : stock, totalCount: stock,
      strictNoByproduct: false, objective: 'max_judgments', effectiveRate: 0.08,
    });
    const options = { boundaryMode: 'walled', targetFamily: 'moon_rose', targetColor } as const;
    const ev = evaluateGarden(size, size, cells, options);
    expect(ev.plantedCount).toBeGreaterThanOrEqual(minPlants);
    expect(ev.targetJudgments).toBeGreaterThanOrEqual(minChecks);
    const parents = parentA === parentB ? [parentA] : [parentA, parentB];
    const ctx = createFastMultiEvalContext(size, size, false, 'moon_rose', parents, new Set([targetColor]), 0.08, undefined);
    const toGrid = (arr: typeof cells) => Int8Array.from(arr, c => c ? parents.indexOf(c.color) + 1 : 0);
    const baseScore = fastEvaluateMultiGrid(toGrid(cells), ctx);
    for (const [i, info] of ev.perCell.entries()) {
      if (!info.blocked) continue;
      const without = cells.slice();
      without[i] = null;
      const reduced = fastEvaluateMultiGrid(toGrid(without), ctx);
      expect(reduced.effectiveAttempts ?? reduced.targetJudgments).toBeLessThanOrEqual(
        (baseScore.effectiveAttempts ?? baseScore.targetJudgments) + 1e-6,
      );
    }
  });

  it('respects the strict byproduct guard on open grass', () => {
    const strictViolet = solveOptimalFlowerLayout({
      family: 'violet',
      parentA: 'primrose',
      parentB: 'twilight',
      targetColor: 'night_star',
      spaceMode: 'unbounded',
      rows: 7,
      cols: 7,
      boundaryMode: 'open_grass',
      quantityMode: 'fixed_pair',
      countA: 5,
      countB: 5,
      totalCount: 10,
      strictNoByproduct: true,
      objective: 'max_judgments',
      effectiveRate: 0.08,
    });
    const evStrict = evaluateGarden(strictViolet.rows, strictViolet.cols, strictViolet.cells, {
      obstacles: strictViolet.obstacles,
      boundaryMode: strictViolet.boundaryMode,
      targetFamily: 'violet',
      targetColor: 'night_star',
    });

    expect(evStrict.byproductJudgments).toBe(0);
    expect(evStrict.blockedCount).toBe(0);
    expect(evStrict.targetJudgments).toBeGreaterThanOrEqual(20);
  });

  it('does not regress on larger canvases (16x16 vs 16x15/15x16/11x11) for max_expected and max_judgments', { timeout: 15_000 }, () => {
    const rate = computeEffectiveBreedingRate(0.08, 4, 0);

    const solveCase = (
      rows: number,
      cols: number,
      objective: 'max_expected' | 'max_judgments',
      countA = 11,
      countB = 22,
      family: FlowerFamilyId = 'winter_adonis',
      parentA: FlowerColorId = 'orange',
      parentB: FlowerColorId = 'white',
      targetColor: FlowerColorId = 'cream',
    ) => {
      const res = solveOptimalFlowerLayout({
        family,
        parentA,
        parentB,
        targetColor,
        spaceMode: 'custom',
        rows,
        cols,
        boundaryMode: 'open_grass',
        quantityMode: 'fixed_pair',
        countA,
        countB,
        totalCount: countA + countB,
        strictNoByproduct: false,
        objective,
        effectiveRate: rate,
      });
      const ev = evaluateGarden(res.rows, res.cols, res.cells, {
        obstacles: res.obstacles,
        boundaryMode: res.boundaryMode,
        targetFamily: family,
        targetColor,
      });
      const est = estimateYieldDistribution(res.rows, res.cols, res.cells, {
        obstacles: res.obstacles,
        boundaryMode: res.boundaryMode,
        targetFamily: family,
        targetColor,
        baseRate: 0.08,
        guestWaterCount: 4,
        npcWaterCount: 0,
      });
      const parents = parentA === parentB ? [parentA] : [parentA, parentB];
      const ctx = createFastMultiEvalContext(rows, cols, true, family, parents, new Set([targetColor]), rate, undefined);
      const grid = Int8Array.from(res.cells, c => c ? parents.indexOf(c.color) + 1 : 0);
      const score = fastEvaluateMultiGrid(grid, ctx);
      return { res, ev, est, score };
    };

    // Skewed 1:2 budget (11 orange + 22 white winter_adonis): larger canvases must not lose to smaller ones.
    const exp11x11 = solveCase(11, 11, 'max_expected');
    const exp14x14 = solveCase(14, 14, 'max_expected');
    const exp15x16 = solveCase(15, 16, 'max_expected');
    const exp16x15 = solveCase(16, 15, 'max_expected');
    const exp16x16 = solveCase(16, 16, 'max_expected');

    for (const item of [exp11x11, exp14x14, exp15x16, exp16x15, exp16x16]) {
      expect(item.ev.blockedCount).toBe(0);
      expect(item.ev.byproductJudgments).toBe(0);
    }
    expect(exp16x16.est.expectedTargetYield).toBeGreaterThanOrEqual(0.6);
    expect(exp16x16.score.expectedYield).toBeGreaterThanOrEqual(
      exp11x11.score.expectedYield - 1e-6,
    );
    expect(exp16x16.score.expectedYield).toBeGreaterThanOrEqual(
      exp16x15.score.expectedYield - 1e-6,
    );
    expect(exp16x16.score.expectedYield).toBeGreaterThanOrEqual(
      exp15x16.score.expectedYield - 1e-6,
    );
    expect(exp16x15.score.expectedYield).toBeCloseTo(exp15x16.score.expectedYield, 6);

    // max_judgments transpose symmetry & monotonicity on large canvases.
    const jdg15x16 = solveCase(15, 16, 'max_judgments');
    const jdg16x15 = solveCase(16, 15, 'max_judgments');
    const jdg16x16 = solveCase(16, 16, 'max_judgments');
    expect(jdg16x16.ev.targetJudgments).toBeGreaterThanOrEqual(80);
    expect(jdg16x16.score.effectiveAttempts ?? 0).toBeGreaterThanOrEqual((jdg15x16.score.effectiveAttempts ?? 0) - 1e-6);
    expect(jdg16x16.score.effectiveAttempts ?? 0).toBeGreaterThanOrEqual((jdg16x15.score.effectiveAttempts ?? 0) - 1e-6);
    expect(jdg15x16.score.effectiveAttempts ?? 0).toBeCloseTo(jdg16x15.score.effectiveAttempts ?? 0, 6);

    // Balanced 15+15 and 20+20 budgets must also not drop past 13x13.
    const bal11 = solveCase(11, 11, 'max_expected', 15, 15, 'moon_rose', 'pink', 'blue', 'mauve');
    const bal16 = solveCase(16, 16, 'max_expected', 15, 15, 'moon_rose', 'pink', 'blue', 'mauve');
    expect(bal16.score.expectedYield).toBeGreaterThanOrEqual(
      bal11.score.expectedYield - 1e-6,
    );

    // Self-cross budget (25 teal) must stay consistent on 11x11, 14x14, 16x15, and 16x16.
    const self11 = solveCase(11, 11, 'max_expected', 25, 0, 'moon_rose', 'teal', 'teal', 'cream');
    const self16 = solveCase(16, 16, 'max_expected', 25, 0, 'moon_rose', 'teal', 'teal', 'cream');
    expect(self16.score.expectedYield).toBeGreaterThanOrEqual(
      self11.score.expectedYield - 1e-6,
    );
  });

  it('supports shared-hub multi-color stars (3-5 colors) and 4-color chains with per-target yields', () => {
    const rate = computeEffectiveBreedingRate(0.08, 4, 0);

    // 1. Winter Adonis 5-color full star (all 4 recipes share white)
    const winterRecs = getFamilyRecipes('winter_adonis');
    const starTopo = getMultiRecipeTopology(winterRecs);
    expect(starTopo.kind).toBe('star');
    expect(starTopo.hubColor).toBe('white');
    expect(starTopo.parentColors).toHaveLength(5);
    expect(starTopo.targetColors).toHaveLength(4);

    const starRes = solveMultiRecipeFlowerLayout({
      family: 'winter_adonis',
      recipes: winterRecs,
      spaceMode: 'custom',
      rows: 14,
      cols: 14,
      boundaryMode: 'open_grass',
      quantityMode: 'fixed_pair',
      colorCounts: { white: 12, orange: 6, red: 6, cream: 6, sky_blue: 6 },
      totalCount: 36,
      strictNoByproduct: false,
      objective: 'max_expected',
      effectiveRate: rate,
    });
    const starEv = evaluateGarden(starRes.rows, starRes.cols, starRes.cells, {
      obstacles: starRes.obstacles,
      boundaryMode: starRes.boundaryMode,
      targetFamily: 'winter_adonis',
      targetColors: starTopo.targetColors,
    });
    const starEst = estimateYieldDistribution(starRes.rows, starRes.cols, starRes.cells, {
      obstacles: starRes.obstacles,
      boundaryMode: starRes.boundaryMode,
      targetFamily: 'winter_adonis',
      targetColors: starTopo.targetColors,
      baseRate: 0.08,
      guestWaterCount: 4,
      npcWaterCount: 0,
    });
    expect(starEv.blockedCount).toBe(0);
    expect(starEv.byproductJudgments).toBe(0);
    expect(starEst.perTargetYields).toHaveLength(4);
    const starSum = starEst.perTargetYields.reduce((s, item) => s + item.expectedYield, 0);
    expect(starSum).toBeCloseTo(starEst.expectedTargetYield, 6);
    for (const item of starEst.perTargetYields) {
      expect(item.expectedYield).toBeGreaterThan(0.15);
    }

    // 2. Violet 4-color chain (teal - pink - purple - fuchsia)
    const violetRecs = getFamilyRecipes('violet');
    const chainRecs = [violetRecs[1], violetRecs[0], violetRecs[2]];
    const chainTopo = getMultiRecipeTopology(chainRecs);
    expect(chainTopo.kind).toBe('chain');
    expect(chainTopo.parentColors).toHaveLength(4);
    expect(canToggleMultiRecipe([violetRecs[1], violetRecs[0]], violetRecs[2])).toBe(true);
    // Removing the middle bridge recipe would disconnect teal+pink from purple+fuchsia.
    expect(canToggleMultiRecipe(chainRecs, violetRecs[0])).toBe(false);

    const chainRes = solveMultiRecipeFlowerLayout({
      family: 'violet',
      recipes: chainRecs,
      spaceMode: 'custom',
      rows: 14,
      cols: 14,
      boundaryMode: 'open_grass',
      quantityMode: 'fixed_pair',
      colorCounts: { teal: 6, pink: 8, purple: 8, fuchsia: 6 },
      totalCount: 28,
      strictNoByproduct: false,
      objective: 'max_expected',
      effectiveRate: rate,
    });
    const chainEv = evaluateGarden(chainRes.rows, chainRes.cols, chainRes.cells, {
      obstacles: chainRes.obstacles,
      boundaryMode: chainRes.boundaryMode,
      targetFamily: 'violet',
      targetColors: chainTopo.targetColors,
    });
    const chainEst = estimateYieldDistribution(chainRes.rows, chainRes.cols, chainRes.cells, {
      obstacles: chainRes.obstacles,
      boundaryMode: chainRes.boundaryMode,
      targetFamily: 'violet',
      targetColors: chainTopo.targetColors,
      baseRate: 0.08,
      guestWaterCount: 4,
      npcWaterCount: 0,
    });
    expect(chainEv.blockedCount).toBe(0);
    expect(chainEv.byproductJudgments).toBe(0);
    expect(chainEst.perTargetYields).toHaveLength(3);
    expect(chainEst.expectedTargetYield).toBeGreaterThanOrEqual(0.55);
    const chainSum = chainEst.perTargetYields.reduce((s, item) => s + item.expectedYield, 0);
    expect(chainSum).toBeCloseTo(chainEst.expectedTargetYield, 6);

    // 3. Portulaca 3-color star with byproduct-risk secondary color under strictNoByproduct
    const portRecs = getFamilyRecipes('portulaca');
    const portStar = [portRecs[1], portRecs[3]]; // purple+yellow->tangerine, yellow+blush->sunset (blush+blush->pink_sunset)
    expect(getMultiRecipeByproductColors(portStar)).toContain('pink_sunset');
    const portRes = solveMultiRecipeFlowerLayout({
      family: 'portulaca',
      recipes: portStar,
      spaceMode: 'custom',
      rows: 14,
      cols: 14,
      boundaryMode: 'open_grass',
      quantityMode: 'fixed_pair',
      colorCounts: { yellow: 10, purple: 8, blush: 8 },
      totalCount: 26,
      strictNoByproduct: true,
      objective: 'max_expected',
      effectiveRate: rate,
    });
    const portEv = evaluateGarden(portRes.rows, portRes.cols, portRes.cells, {
      obstacles: portRes.obstacles,
      boundaryMode: portRes.boundaryMode,
      targetFamily: 'portulaca',
      targetColors: ['tangerine', 'sunset'],
    });
    expect(portEv.byproductJudgments).toBe(0);
    expect(portEv.blockedCount).toBe(0);
    expect(portEv.outcomeCounts.filter((o) => o.isTarget)).toHaveLength(2);

    // 4. 5-color star in auto_split with small totalCount (5 and 6) must still include every selected color
    for (const smallTotal of [5, 6]) {
      const smallStar = solveMultiRecipeFlowerLayout({
        family: 'winter_adonis',
        recipes: winterRecs,
        spaceMode: 'unbounded',
        rows: 7,
        cols: 7,
        boundaryMode: 'open_grass',
        quantityMode: 'auto_split',
        colorCounts: {},
        totalCount: smallTotal,
        strictNoByproduct: false,
        objective: 'max_expected',
        effectiveRate: rate,
      });
      expect(smallStar.totalUsed).toBe(smallTotal);
      for (const col of starTopo.parentColors) {
        expect(smallStar.usedByColor[col]).toBeGreaterThanOrEqual(1);
        expect(smallStar.bestSplitByColor?.[col]).toBeGreaterThanOrEqual(1);
      }
      const smallEv = evaluateGarden(smallStar.rows, smallStar.cols, smallStar.cells, {
        obstacles: smallStar.obstacles,
        boundaryMode: smallStar.boundaryMode,
        targetFamily: 'winter_adonis',
        targetColors: starTopo.targetColors,
      });
      expect(smallEv.outcomeCounts.filter((o) => o.isTarget)).toHaveLength(4);
    }
  });
});
