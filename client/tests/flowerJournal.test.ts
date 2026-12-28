import { describe, expect, it } from 'vitest';
import { reconcileStockNotes, availableStock, cappedYield, compactGarden, padSnapshotForManualLayout, parentNeeds, requirements, summarizeJournal,
  validSnapshot, unlockStages, type GardenSnapshot, type Observation } from '../src/utils/flowerJournal';
import { EMPIRICAL_NEW_COLOR_SHARE, estimateYieldDistribution, flowerRoutes, getFamilyRecipes, getNextUnlockableRecipes,
  TRIAL_RECIPES, FLOWER_RECIPES, getMultiRecipeByproductColors, evaluateGarden, createFastMultiEvalContext, fastEvaluateMultiGrid } from '../src/utils/flowerHybrid';
import { buildFamilyTree } from '../src/components/FlowerBreedingChart';

const garden: GardenSnapshot = { rows: 5, cols: 5, cells: Array(25).fill(null), obstacles: Array(25).fill(false),
  targets: ['lime'], boundaryMode: 'walled', family: 'daisy' };

describe('flower route and stock', () => {
  it('clears stale zero flags without losing unrelated stock notes', () => {
    const note = { zero: true, planted: 2, reserve: 1, picked: 0, reminder: 5 };
    const notes = { a: note, b: note };
    const updated = reconcileStockNotes(notes, { a: 3, c: 2 }, { c: 2 }, false);
    expect(availableStock({ c: 2 }, updated)).toEqual({ b: 0, c: 2 });
    expect(updated.a).toEqual({ ...note, zero: false });
    expect(updated.b).toBe(note);
    expect(availableStock({}, reconcileStockNotes(notes, {}, {}, true))).toEqual({});
  });

  it('uses the selected candidate recipe when checking byproducts', () => {
    const trial = TRIAL_RECIPES.find(candidate => FLOWER_RECIPES.some(known => known.family === candidate.family &&
      known.result !== candidate.result && ((known.parentA === candidate.parentA && known.parentB === candidate.parentB) ||
        (known.parentA === candidate.parentB && known.parentB === candidate.parentA))));
    expect(trial).toBeDefined();
    const known = FLOWER_RECIPES.find(recipe => recipe.family === trial!.family && recipe.result !== trial!.result &&
      ((recipe.parentA === trial!.parentA && recipe.parentB === trial!.parentB) ||
        (recipe.parentA === trial!.parentB && recipe.parentB === trial!.parentA)))!;
    expect(getMultiRecipeByproductColors([trial!], trial!.id)).not.toContain(known.result);
  });
  it.each(TRIAL_RECIPES)('substitutes only the selected trial $id', recipe => {
    const { id, family, result, parentA, parentB } = recipe;
    expect(getFamilyRecipes(family)).not.toContainEqual(recipe);
    expect(flowerRoutes(family, id).filter(r => r.result === result)).toEqual([recipe]);
    expect(buildFamilyTree(family, id).nodes.some(n => n.recipe?.id === id)).toBe(true);
    const cells = Array(12).fill(null);
    cells[5] = { family, color: parentA };
    cells[6] = { family, color: parentB };
    const options = { targetFamily: family, targetColor: result, baseRate: 0.25, guestWaterCount: 0, npcWaterCount: 0 };
    expect(evaluateGarden(3, 4, cells, options).targetJudgments).toBe(0);
    const prediction = estimateYieldDistribution(3, 4, cells, { ...options, trialRoute: id });
    const expectedIsolated = 0.25 * EMPIRICAL_NEW_COLOR_SHARE;
    expect(prediction.expectedTargetYield).toBeCloseTo(expectedIsolated, 6);
    const parents = [...new Set([parentA, parentB])];
    const ctx = createFastMultiEvalContext(3, 4, false, family, parents, new Set([result]), 0.25, undefined, id);
    const grid = Int8Array.from(cells, c => c ? parents.indexOf(c.color) + 1 : 0);
    expect(fastEvaluateMultiGrid(grid, ctx).expectedYield).toBeCloseTo(expectedIsolated, 6);
  });

  it('counts the same result once even when both routes are known', () => {
    const known = new Set(['bellflower:rose_pink']);
    const next = () => getNextUnlockableRecipes(known).filter(r => r.result === 'starlace');
    expect(next()[0].parentB).toBe('rose_pink');
    known.add('bellflower:sky_blue');
    expect(next()).toHaveLength(1);
    expect(next()[0].parentB).toBe('sky_blue');
  });

  it('distinguishes unknown, zero, reserved and shared parents', () => {
    const recipe = getFamilyRecipes('daisy').find(r => r.result === 'lime')!;
    const key = 'daisy:teal';
    expect(parentNeeds(recipe, {})[0].missing).toBeNull();
    for (const n of [0,1,2]) expect(parentNeeds(recipe, { [key]: n })[0].missing).toBe(2-n);
    const stock = availableStock({ [key]: 3 }, { [key]: { planted: 7, reserve: 2, picked: 1, reminder: 5, zero: false } });
    expect(stock[key]).toBe(1);
    expect(requirements([{ family: 'daisy', color: 'teal' }, null, { family: 'daisy', color: 'teal' }], [false,false,true])).toEqual(stock);
    expect(unlockStages([recipe], stock)).toEqual([]);
    expect(unlockStages([recipe], { [key]: 2 })).toEqual([[recipe]]);
  });
  it('grows a single owned intermediate parent before a downstream self-cross', () => {
    const makeLime = { id: 'make-lime', family: 'daisy' as const, parentA: 'teal' as const, parentB: 'white' as const, result: 'lime' as const };
    const selfCross = { id: 'lime-self', family: 'daisy' as const, parentA: 'lime' as const, parentB: 'lime' as const, result: 'pink' as const };
    expect(unlockStages([makeLime, selfCross], { 'daisy:teal': 1, 'daisy:white': 1, 'daisy:lime': 1 }))
      .toEqual([[makeLime], [selfCross]]);
  });
});

describe('flower statistics', () => {
  it('caps the distribution and includes exhausted quotas', () => {
    expect(cappedYield([0.5,0,0.5], 3, 2)).toEqual({ remaining: 1, expected: 0.5, hit: 0.5 });
    expect(cappedYield([0.5,0,0.5], 1, 2)).toEqual({ remaining: 0, expected: 0, hit: 1 });
  });
  it('rejects invalid layouts and preserves a spawn border', () => {
    expect(validSnapshot({ ...garden, rows: 10 })).toBe(false);
    expect(validSnapshot({ ...garden, targets: ['starlace'] })).toBe(false);
    const g = compactGarden({ ...garden, cells: garden.cells.map((_,i) => i === 12 ? 'teal' : null) });
    expect(validSnapshot(g)).toBe(true);
    expect(g.rows).toBe(3);
    expect(g.cells[4]).toBe('teal');
  });
  it('pads saved 2×2 unbounded layouts so they can be restored manually', () => {
    const small: GardenSnapshot = { ...garden, rows: 2, cols: 2, cells: ['teal', null, null, null], obstacles: [false, false, false, true] };
    const padded = padSnapshotForManualLayout(small);
    expect([padded.rows, padded.cols]).toEqual([3, 3]);
    expect(padded.cells[0]).toBe('teal');
    expect(padded.obstacles[4]).toBe(true);
    expect(validSnapshot(padded)).toBe(true);
  });
  it('retains observed zero, excludes failures/interference, and keeps untagged historical rows out of M1/M3 calibration groups', () => {
    const row: Observation = { garden, day: '2026-01-01', actual: [0,0,0,0], predicted: 1, interference: false,
      byproducts: 0, version: '', weather: '', stage: '', guest: 0, npc: 0, watered: false, rate: 0.406, model: 'm3' };
    const historicalUntagged: Observation = { ...row, day: '2025-12-31', actual: [1, 0, 0, 0], model: undefined };
    const stats = summarizeJournal([row, historicalUntagged, { ...row, actual: null }, { ...row, interference: true }]);
    expect(stats.days).toEqual([['2025-12-31', 1], [row.day, 0]]);
    expect(stats.totals).toEqual([1, 0, 0, 0]);
    expect(stats.groups).toHaveLength(1);
    expect(stats.groups[0]).toMatchObject({ model: 'm3', n: 1, delta: -1 });
  });
});
