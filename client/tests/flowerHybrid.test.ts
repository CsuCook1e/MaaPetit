import { describe, expect, it } from 'vitest';
import {
  computeEffectiveBreedingRate,
  estimateYieldDistribution,
  evaluateGarden,
  solveOptimalFlowerLayout,
  type FlowerColorId,
  type FlowerFamilyId,
  type FlowerPlantCell,
} from '@/utils/flowerHybrid';

function plant(color: FlowerColorId, family: FlowerFamilyId = 'moon_rose'): FlowerPlantCell {
  return { family, color };
}

describe('flowerHybrid 8-neighbor (3x3) spawn and blocking rules', () => {
  it('does not block a flower when only its 4 orthogonal neighbors are occupied but a diagonal tile is empty', () => {
    // In this 4x5 layout (open grass outside), cell (2, 2) has all 4 orthogonal neighbors
    // occupied (up=pink, down=pink, left=blue, right=pink) while its top-right diagonal
    // (1, 3) is empty.
    const P = plant('pink');
    const B = plant('blue');
    const cells: Array<FlowerPlantCell | null> = [
      null, B, B, null, null,
      null, P, P, null, null,
      null, B, B, P,    null,
      null, P, P, P,    null,
    ];

    const ev = evaluateGarden(4, 5, cells, {
      boundaryMode: 'open_grass',
      targetFamily: 'moon_rose',
      targetColor: 'mauve',
    });

    const centerIdx = 2 * 5 + 2;
    expect(ev.blockedCount).toBe(0);
    expect(ev.perCell[centerIdx].blocked).toBe(false);
    expect(ev.perCell[centerIdx].openNeighborCount).toBe(1);
    expect(ev.perCell[centerIdx].targetJudgments).toBe(6);

    // Filling the last empty diagonal (1, 3) completes the 3x3 block around (2, 2),
    // which must now block (2, 2).
    const full3x3 = [...cells];
    full3x3[1 * 5 + 3] = P;
    const evBlocked = evaluateGarden(4, 5, full3x3, {
      boundaryMode: 'open_grass',
      targetFamily: 'moon_rose',
      targetColor: 'mauve',
    });

    expect(evBlocked.blockedCount).toBe(1);
    expect(evBlocked.perCell[centerIdx].blocked).toBe(true);
    expect(evBlocked.perCell[centerIdx].openNeighborCount).toBe(0);
    expect(evBlocked.perCell[centerIdx].targetJudgments).toBe(0);
  });

  it('allows diagonal budding slots in a walled 3x3 ring and preserves slot-collision bounds', () => {
    const T = plant('teal');
    const ring: Array<FlowerPlantCell | null> = [
      T, T, T,
      T, null, T,
      T, T, T,
    ];

    const ev = evaluateGarden(3, 3, ring, {
      boundaryMode: 'walled',
      targetFamily: 'moon_rose',
      targetColor: 'cream',
    });

    // All 8 outer flowers touch the central empty tile (4 orthogonally + 4 diagonally).
    expect(ev.blockedCount).toBe(0);
    expect(ev.activeSpawnSlots).toBe(1);
    for (let i = 0; i < 9; i++) {
      if (i === 4) continue;
      expect(ev.perCell[i].openNeighborCount).toBe(1);
      expect(ev.perCell[i].blocked).toBe(false);
    }

    const est = estimateYieldDistribution(3, 3, ring, {
      boundaryMode: 'walled',
      targetFamily: 'moon_rose',
      targetColor: 'cream',
      baseRate: 0.1,
      guestWaterCount: 4,
      npcWaterCount: 4,
    });
    expect(computeEffectiveBreedingRate(0.1, 4, 4)).toBeCloseTo(0.195, 6);
    const probSum = est.distribution.reduce((s, b) => s + b.prob, 0);
    expect(probSum).toBeCloseTo(1, 6);
    expect(est.expectedTargetYield).toBeLessThanOrEqual(1.0001);
    expect(est.collisionLoss).toBeGreaterThan(1);
    expect(est.atLeastOneProb).toBeCloseTo(1 - est.distribution[0].prob, 6);
  });

  it('keeps 4 diagonal empty corners active for a plus-shaped cluster', () => {
    const P = plant('pink');
    const B = plant('blue');
    const cells: Array<FlowerPlantCell | null> = [
      null, P, null,
      P,    B, P,
      null, P, null,
    ];

    const ev = evaluateGarden(3, 3, cells, {
      boundaryMode: 'walled',
      targetFamily: 'moon_rose',
      targetColor: 'mauve',
    });

    const center = ev.perCell[4];
    expect(ev.blockedCount).toBe(0);
    expect(center.blocked).toBe(false);
    expect(center.openNeighborCount).toBe(4);
    expect(center.targetJudgments).toBe(4);
    expect(ev.activeSpawnSlots).toBe(4);
  });

  it('solves asymmetric 1A + 8B without boxing A into a full 3x3', () => {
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

    expect(ev.targetJudgments).toBe(14);
    expect(ev.blockedCount).toBe(0);
    expect(res.usedA).toBe(1);
    expect(res.usedB).toBe(7);
    expect(res.unusedB).toBe(1);
  });

  it('uses 8-neighbor density in walled 5x5 fill mode with zero blocked flowers and strict byproduct guard', () => {
    const walled5x5 = solveOptimalFlowerLayout({
      family: 'moon_rose',
      parentA: 'pink',
      parentB: 'blue',
      targetColor: 'mauve',
      spaceMode: 'custom',
      rows: 5,
      cols: 5,
      boundaryMode: 'walled',
      quantityMode: 'unlimited',
      countA: 25,
      countB: 25,
      totalCount: 25,
      strictNoByproduct: false,
      objective: 'max_judgments',
      effectiveRate: 0.08,
    });
    const ev5x5 = evaluateGarden(5, 5, walled5x5.cells, {
      obstacles: walled5x5.obstacles,
      boundaryMode: 'walled',
      targetFamily: 'moon_rose',
      targetColor: 'mauve',
    });

    expect(ev5x5.blockedCount).toBe(0);
    expect(ev5x5.plantedCount).toBeGreaterThanOrEqual(21);
    expect(ev5x5.targetJudgments).toBeGreaterThanOrEqual(74);

    // In walled 6x6 fill mode, 3x3 center-hole tiling achieves 8/9 density (32/36 flowers, 0 blocked).
    const walled6x6 = solveOptimalFlowerLayout({
      family: 'moon_rose',
      parentA: 'teal',
      parentB: 'teal',
      targetColor: 'cream',
      spaceMode: 'custom',
      rows: 6,
      cols: 6,
      boundaryMode: 'walled',
      quantityMode: 'unlimited',
      countA: 36,
      countB: 0,
      totalCount: 36,
      strictNoByproduct: false,
      objective: 'max_judgments',
      effectiveRate: 0.08,
    });
    const ev6x6 = evaluateGarden(6, 6, walled6x6.cells, {
      obstacles: walled6x6.obstacles,
      boundaryMode: 'walled',
      targetFamily: 'moon_rose',
      targetColor: 'cream',
    });
    expect(ev6x6.blockedCount).toBe(0);
    expect(ev6x6.plantedCount).toBe(32);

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
});
