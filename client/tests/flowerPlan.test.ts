import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlowerColorId, FlowerFamilyId } from '@/utils/flowerHybrid';
import {
  FLOWER_INVENTORY_KEY, getInventoryLayoutInputs, getParentStockUpdate, readInventory,
  syncParentDraft, updateFlowerStock,
} from '@/utils/flowerBoard';
import { SHOP_FLOWER_KEYS, withShopFlowers } from '@/utils/handbookFlowers';
import {
  EMPIRICAL_NEW_COLOR_SHARE,
  estimateYieldDistribution,
  evaluateGarden,
  flowerKey,
  getFamilyRecipes,
  TRIAL_RECIPES,
  solveMultiRecipeFlowerLayout,
  type FlowerColorId,
  type SolveMultiRecipeParams,
} from '@/utils/flowerHybrid';
import { inspectFlowerLayout } from '@/utils/flowerSolver';
import {
  FLOWER_PLAN_KEY,
  canEditFlowerLayout,
  customFlowerPlan,
  defaultFlowerPlan,
  defaultFlowerTrial,
  flowerPlacementLayout,
  flowerPlanSettings,
  getTargetPriority,
  loadFlowerPlan,
  switchBreedingModel,
  switchFlowerFamily,
  type FlowerPlan,
  type TargetPriority,
} from '@/utils/flowerPlan';

const winter: SolveMultiRecipeParams = {
  family: 'winter_adonis',
  recipes: getFamilyRecipes('winter_adonis').filter(r => r.result !== 'blush'),
  spaceMode: 'unbounded', rows: 7, cols: 7, boundaryMode: 'open_grass',
  quantityMode: 'fixed_pair', colorCounts: { white: 41, orange: 7, cream: 4, sky_blue: 4 },
  totalCount: 56, strictNoByproduct: false, objective: 'max_judgments', effectiveRate: 0.08,
};

function run(params: SolveMultiRecipeParams, mode: TargetPriority, order: FlowerColorId[] = []) {
  const targetColors = params.recipes.map(r => r.result);
  const priority = getTargetPriority(params.family, targetColors, mode, order);
  const layout = solveMultiRecipeFlowerLayout({ ...params, targetRanks: priority.ranks });
  const options = {
    obstacles: layout.obstacles, boundaryMode: layout.boundaryMode,
    targetFamily: params.family, targetColors,
  };
  const result = evaluateGarden(layout.rows, layout.cols, layout.cells, options);
  const inspected = inspectFlowerLayout({ ...params, targetRanks: priority.ranks }, layout);
  const checks = Object.fromEntries(result.outcomeCounts.map(o => [o.color, o.judgments]));
  const expectedByColor = Object.fromEntries(targetColors.map((c, i) => [c, inspected.expected[i]]));
  // Substitute a wall to remove both directions of a pair without creating a spawn slot.
  const contributions = (color: FlowerColorId) => layout.cells.flatMap((cell, i) => {
    if (cell?.color !== color) return [];
    const obstacles = [...layout.obstacles];
    obstacles[i] = true;
    const without = evaluateGarden(layout.rows, layout.cols, layout.cells, { ...options, obstacles });
    return [result.targetJudgments - without.targetJudgments];
  });
  return { priority, layout, result, inspected, checks, expectedByColor, contributions };
}

describe('placement bounds', () => {
  const flower = { family: winter.family, color: 'orange' as const };
  function field(rows: number, cols: number, ...positions: number[]) {
    const cells = Array.from({ length: rows * cols }, (_, i) => positions.includes(i) ? flower : null);
    return { rows, cols, cells, obstacles: Array<boolean>(cells.length).fill(false), boundaryMode: winter.boundaryMode };
  }

  it('removes only outside rows and columns without closing gaps or changing the source', () => {
    const padded = field(18, 20, 2 * 20 + 4, 16 * 20 + 18);
    expect(flowerPlacementLayout('unbounded', padded)).toEqual(field(15, 15, 0, 224));
    expect(padded).toEqual(field(18, 20, 2 * 20 + 4, 16 * 20 + 18));
    expect(flowerPlacementLayout('unbounded', field(16, 3, 5, 47))).toEqual(field(15, 3, 2, 44));
    expect(flowerPlacementLayout('unbounded', field(3, 16, 0, 14))).toEqual(field(3, 15, 0, 14));
  });

  it('keeps the original anchor for custom terrain, already valid, empty and truly oversized layouts', () => {
    const padded = field(16, 3, 3, 4);
    expect(flowerPlacementLayout('custom', padded)).toBe(padded);
    for (const layout of [
      field(15, 15, 40, 41), field(16, 3), field(16, 3, 0, 45), field(3, 16, 0, 15),
      { ...padded, boundaryMode: 'walled' as const }, { ...padded, obstacles: [true, ...padded.obstacles.slice(1)] },
    ]) expect(flowerPlacementLayout('unbounded', layout)).toBe(layout);
  });
});

describe('editing calculated layouts', () => {
  it.each([[13, 13, 15, 15], [15, 14, 15, 15], [32, 31, 32, 32]])(
    'keeps every plant from a %i by %i layout, including the far corner', (rows, cols, height, width) => {
      const cells = Array.from({ length: rows * cols }, (_, i) =>
        i === 0 || i === rows * cols - 1 ? { family: winter.family, color: 'orange' as const } : null);
      const result = customFlowerPlan(rows, cols, cells)!;
      expect(result).toMatchObject({
        customRows: height, customCols: width, customTool: 'plant', boundaryMode: 'open_grass',
      });
      const start = Math.floor((height - rows) / 2) * width + Math.floor((width - cols) / 2);
      expect(result.manualCells.filter(Boolean)).toHaveLength(2);
      expect(result.manualCells[start]).toEqual(cells[0]);
      expect(result.manualCells[start + (rows - 1) * width + cols - 1]).toEqual(cells.at(-1));
    },
  );

  it('never truncates a larger result to the custom limit', () => {
    expect(customFlowerPlan(33, 14, Array(33 * 14).fill(null))).toBeNull();
  });
});

describe('flower layout target priority', () => {
  it('assigns all four best spots to the parents of gold Frostwhite without losing effective attempts', () => {
    const balanced = run(winter, 'balanced');
    const quality = run(winter, 'quality');
    expect(balanced.layout).toEqual(solveMultiRecipeFlowerLayout(winter));
    expect(quality.priority.ordered).toEqual(['frostwhite', 'sky_blue', 'cream']);
    expect(Math.min(...quality.contributions('sky_blue'))).toBeGreaterThanOrEqual(
      Math.max(...quality.contributions('cream'), ...quality.contributions('orange')),
    );
    expect(quality.expectedByColor.frostwhite).toBeGreaterThanOrEqual(quality.expectedByColor.sky_blue - 1e-6);
    expect(quality.checks.frostwhite).toBeGreaterThanOrEqual(balanced.checks.frostwhite);
    // M3 下 4 株稀缺亲本各占无干扰 1+4 优质位（每株 8 判定，共 32），不再构造旧攻略 7+1 虚高围心阵。
    expect(quality.checks.frostwhite).toBeGreaterThanOrEqual(32);
    expect(quality.layout.usedByColor).toEqual(winter.colorCounts);
    expect(quality.result.targetJudgments).toBe(balanced.result.targetJudgments);
    expect(quality.inspected.score.effectiveAttempts).toBeCloseTo(
      balanced.inspected.score.effectiveAttempts ?? 0, 6,
    );
  });

  it('lets custom order override quality and keeps unranked targets in quality order', () => {
    const custom = run(winter, 'custom', ['blush', 'sky_blue']);
    expect(custom.priority.ordered).toEqual(['sky_blue', 'frostwhite', 'cream']);
    expect(Math.min(...custom.contributions('cream'))).toBeGreaterThanOrEqual(
      Math.max(...custom.contributions('sky_blue'), ...custom.contributions('orange')),
    );
    expect(custom.expectedByColor.sky_blue).toBeGreaterThanOrEqual(custom.expectedByColor.frostwhite - 1e-6);
    expect(custom.checks.sky_blue).toBeGreaterThanOrEqual(32);
    expect(custom.result.targetJudgments).toBeGreaterThanOrEqual(110);
    const equal = getTargetPriority('winter_adonis', ['white', 'blush', 'cream'], 'quality', []);
    expect(equal.ranks.blush).toBe(equal.ranks.cream);
    expect(equal.ordered.at(-1)).toBe('white');
  });

  it('counts checks initiated by the shared parent when ranking tied secondary positions', () => {
    // Both secondary positions can pair with whites while one gains an extra reverse check from a shared parent.
    const params: SolveMultiRecipeParams = {
      ...winter, recipes: getFamilyRecipes('winter_adonis').slice(0, 2),
      spaceMode: 'custom', rows: 3, cols: 4, boundaryMode: 'walled', objective: 'max_expected',
      obstacles: Array.from({ length: 12 }, (_, i) => [1, 2, 4].includes(i)),
      colorCounts: { white: 5, orange: 1, red: 1 },
    };
    const blush = run(params, 'custom', ['blush', 'cream']);
    const cream = run(params, 'custom', ['cream', 'blush']);
    expect(blush.checks).toEqual({ blush: 6, cream: 5 });
    expect(cream.checks).toEqual({ cream: 6, blush: 5 });
    expect(blush.expectedByColor.blush).toBeGreaterThan(blush.expectedByColor.cream);
    expect(cream.expectedByColor.cream).toBeGreaterThan(cream.expectedByColor.blush);
  });

  it('reserves scarce spots before filling the highest-priority parent budget', () => {
    const limited: SolveMultiRecipeParams = {
      ...winter, spaceMode: 'custom', rows: 3, cols: 3,
      obstacles: Array.from({ length: 9 }, (_, i) => i === 1),
      colorCounts: { white: 8, orange: 50, cream: 2, sky_blue: 3 },
    };
    const quality = run(limited, 'quality');
    // M3 在开放草地 3×3 8 格上优选 4 白 + 4 副亲本（1:1 低干扰平衡），同时为全部副亲本预留保底位。
    expect(quality.layout.usedByColor).toEqual({ white: 4, orange: 1, cream: 1, sky_blue: 2 });
    expect(quality.checks.sky_blue).toBeGreaterThan(0);
    const custom = run(limited, 'custom', ['sky_blue', 'frostwhite', 'cream']);
    expect(custom.layout.usedByColor).toEqual({ white: 4, orange: 1, cream: 2, sky_blue: 1 });
    const balanced = run(limited, 'balanced');
    expect(balanced.layout).toEqual(solveMultiRecipeFlowerLayout(limited));
    expect(quality.result.targetJudgments).toBe(balanced.result.targetJudgments);
  });

  it('keeps terrain, wall and quantity constraints with max expected yield', () => {
    const obstacles = Array.from({ length: 49 }, (_, i) => i % 8 === 0);
    const params: SolveMultiRecipeParams = {
      ...winter, spaceMode: 'custom', obstacles, boundaryMode: 'walled',
      objective: 'max_expected', quantityMode: 'auto_split', totalCount: 21,
    };
    const { layout, contributions } = run(params, 'custom', ['cream', 'sky_blue', 'frostwhite']);
    expect(layout.boundaryMode).toBe('walled');
    expect(layout.totalUsed).toBeLessThanOrEqual(21);
    expect(layout.cells.every((c, i) => !obstacles[i] || !c)).toBe(true);
    expect(Math.min(...contributions('orange'))).toBeGreaterThanOrEqual(Math.max(...contributions('cream')));
    expect(Math.min(...contributions('cream'))).toBeGreaterThanOrEqual(Math.max(...contributions('sky_blue')));
    expect(layout.bestSplitByColor).toEqual(layout.usedByColor);
  });

  it('uses custom target checks to distinguish tied layouts in a four-color chain', () => {
    const params: SolveMultiRecipeParams = {
      ...winter, family: 'violet', recipes: getFamilyRecipes('violet').slice(0, 3),
      spaceMode: 'custom', rows: 5, cols: 5,
      colorCounts: { purple: 3, teal: 3, pink: 3, fuchsia: 3 },
    };
    // 四色链 teal—(primrose)—pink—(fuchsia)—purple—(twilight)—fuchsia 两端对称，
    // 自定义优先级切换两端顺序时，总等效尝试不变，高优端获得更多判定与期望。
    const a = run(params, 'custom', ['primrose', 'fuchsia', 'twilight']);
    const b = run(params, 'custom', ['twilight', 'fuchsia', 'primrose']);
    expect(a.inspected.score.effectiveAttempts).toBeCloseTo(b.inspected.score.effectiveAttempts ?? 0, 6);
    expect(a.result.targetJudgments).toBe(b.result.targetJudgments);
    expect(a.checks.primrose).toBeGreaterThan(b.checks.primrose);
    expect(b.checks.twilight).toBeGreaterThan(a.checks.twilight);
  });

  it('keeps the balanced solution as a candidate when priorities change the search path', () => {
    const params: SolveMultiRecipeParams = {
      ...winter, family: 'violet', recipes: getFamilyRecipes('violet').slice(0, 3),
      spaceMode: 'custom', rows: 5, cols: 5,
      colorCounts: { purple: 6, teal: 6, pink: 6, fuchsia: 6 },
    };
    const balanced = run(params, 'balanced');
    const custom = run(params, 'custom', ['twilight', 'fuchsia', 'primrose']);
    expect(custom.inspected.score.effectiveAttempts).toBeGreaterThanOrEqual(
      (balanced.inspected.score.effectiveAttempts ?? 0) - 1e-6,
    );

    const expected = (mode: TargetPriority) => {
      const { inspected } = run({ ...params, objective: 'max_expected' }, mode, ['primrose', 'twilight', 'fuchsia']);
      return inspected.score.expectedYield;
    };
    expect(expected('custom')).toBeGreaterThanOrEqual(expected('balanced') - 1e-6);
    expect(EMPIRICAL_NEW_COLOR_SHARE).toBeGreaterThan(0);
  });

  it('keeps strict byproduct avoidance ahead of target priority', () => {
    const recipes = getFamilyRecipes('portulaca');
    const { result } = run({
      ...winter, family: 'portulaca', recipes: [recipes[1], recipes[3]],
      spaceMode: 'custom', strictNoByproduct: true, colorCounts: { yellow: 7, purple: 3, blush: 4 },
    }, 'custom', ['sunset', 'tangerine']);
    expect(result.byproductJudgments).toBe(0);
    expect(result.outcomeCounts.filter(o => o.isTarget)).toHaveLength(2);
  });
});

describe('parent quantities before solving', () => {
  const stock = {
    'winter_adonis:white': 41, 'winter_adonis:orange': 7, 'winter_adonis:cream': 4,
    'winter_adonis:sky_blue': 4, 'daisy:white': 12,
  };

  it('keeps a trial zero editable and excludes only the affected recipes and budgets', () => {
    const trial = (cream: number) => getInventoryLayoutInputs(winter.recipes, stock, { cream });
    const partial = trial(0);
    expect(partial.displayCounts.cream).toBe(0);
    expect(partial.missing.map(r => r.result)).toEqual(['sky_blue']);
    expect(partial.recipes.map(r => r.result)).toEqual(['cream', 'frostwhite']);
    expect(partial.colorCounts).toEqual({ white: 41, orange: 7, sky_blue: 4 });
    expect(run({ ...winter, ...partial }, 'quality').layout.usedByColor.cream).toBeUndefined();
    expect(trial(5).recipes).toEqual(winter.recipes);
    expect(trial(5).colorCounts.cream).toBe(5);
    expect(stock['winter_adonis:cream']).toBe(4);
  });

  it('passes no recipes or parent budgets when the shared parent is zero', () => {
    const empty = getInventoryLayoutInputs(winter.recipes, stock, { white: 0 });
    expect(empty.recipes).toEqual([]);
    expect(empty.colorCounts).toEqual({});
    expect(empty.displayCounts).toEqual({ white: 0, orange: 7, cream: 4, sky_blue: 4 });
    expect(run({ ...winter, ...empty }, 'quality').layout.totalUsed).toBe(0);
    expect(getInventoryLayoutInputs(winter.recipes, stock).colorCounts).toEqual(winter.colorCounts);
  });

  it('skips self-crosses in trials until two plants are available', () => {
    const self = getFamilyRecipes('daisy').find(r => r.parentA === r.parentB)!;
    const trial = (n: number) => getInventoryLayoutInputs([self], stock, { [self.parentA]: n });
    for (const n of [0, 1]) {
      expect(trial(n).displayCounts[self.parentA]).toBe(n);
      expect(trial(n).recipes).toEqual([]);
      expect(trial(n).colorCounts).toEqual({});
    }
    expect(trial(2).recipes).toEqual([self]);
  });

  it('previews edits without filling missing stock or overwriting another family', () => {
    const draft = { orange: 8, cream: 0, sky_blue: 108 };
    const trial = getInventoryLayoutInputs(winter.recipes, stock, draft);
    expect(trial.displayCounts).toEqual({ white: 41, ...draft });
    expect(getInventoryLayoutInputs(winter.recipes, stock).displayCounts).toEqual(winter.colorCounts);
    expect(getInventoryLayoutInputs(winter.recipes, {}).recipes).toEqual([]);
    const saved = updateFlowerStock(stock, winter.family, 'orange', draft.orange);
    expect(saved).toEqual({ ...stock, 'winter_adonis:orange': 8 });
    expect(saved['daisy:white']).toBe(12);
  });

  it('replaces only drafts whose own board counts changed, including a change to zero', () => {
    const draft = { orange: 10, cream: 12, sky_blue: 0 };
    const next = { ...stock, 'winter_adonis:orange': 6, 'daisy:white': 7 };
    const parents: FlowerColorId[] = ['white', 'orange', 'cream', 'sky_blue'];
    const { affectsPlan, remaining } = syncParentDraft(winter.family, parents, draft, stock, next);
    expect(affectsPlan).toBe(true);
    expect(remaining).toEqual({ cream: 12, sky_blue: 0 });
    expect(getInventoryLayoutInputs(winter.recipes, next, remaining).displayCounts).toEqual({
      white: 41, orange: 6, cream: 12, sky_blue: 0,
    });
    const withoutCream = updateFlowerStock(next, winter.family, 'cream', 0);
    expect(syncParentDraft(winter.family, parents, remaining, next, withoutCream).remaining).toEqual({ sky_blue: 0 });
    const unrelated = updateFlowerStock(next, 'daisy', 'white', 0);
    const unchanged = syncParentDraft(winter.family, parents, remaining, next, unrelated);
    expect(unchanged.affectsPlan).toBe(false);
    expect(unchanged.remaining).toBe(remaining);
    expect(draft).toEqual({ orange: 10, cream: 12, sky_blue: 0 });
  });

  it('keeps a typed trial count of a shop flower when a scan changes its stock: the trial takes it as unlimited', () => {
    const shop = [...SHOP_FLOWER_KEYS][0];
    const [family, color] = shop.split(':') as [FlowerFamilyId, FlowerColorId];
    const before = { [shop]: 5 };
    const after = { [shop]: 9 };
    const draft = { [color]: 2 } as Partial<Record<FlowerColorId, number>>;
    // The raw stock changed, so a raw comparison would drop the typed 2 ...
    expect(syncParentDraft(family, [color], draft, before, after).remaining).toEqual({});
    // ... but the trial sees a shop flower as unlimited either way, so the 2 stays.
    const kept = syncParentDraft(family, [color], draft, withShopFlowers(before), withShopFlowers(after));
    expect(kept).toEqual({ affectsPlan: false, remaining: draft });
  });

  it('caps the trial without truncating untouched inventory when saving a different parent', () => {
    const board = { ...stock, 'winter_adonis:white': 80 };
    const capped = getInventoryLayoutInputs(winter.recipes, board, {}, 50);
    expect(capped.displayCounts.white).toBe(50);
    expect(capped.colorCounts.white).toBe(50);
    expect(getParentStockUpdate(board, winter.family, capped.editedCounts).pending).toBeNull();
    const trial = getInventoryLayoutInputs(winter.recipes, board, { orange: 0, cream: 12 }, 10);
    expect(trial.displayCounts).toMatchObject({ white: 10, orange: 0, cream: 10 });
    expect(trial.missing.map(r => r.result)).toEqual(['cream']);
    const { pending } = getParentStockUpdate(board, winter.family, trial.editedCounts);
    expect(pending?.['winter_adonis:white']).toBe(80);
    expect(pending?.['winter_adonis:orange']).toBeUndefined();
    expect(pending?.['winter_adonis:cream']).toBe(10);
    expect(getInventoryLayoutInputs(winter.recipes, board, {}, 100).displayCounts.white).toBe(80);
  });

  it('reports only capped board counts, once per visible color, and clears the hint when edited or uncapped', () => {
    const board = {
      ...stock, 'winter_adonis:white': 80, 'winter_adonis:cream': 51, 'winter_adonis:red': 99,
    };
    const capped = getInventoryLayoutInputs(winter.recipes, board, {}, 50);
    expect(capped.cappedStock).toEqual(new Map([['white', 80], ['cream', 51]]));
    const edited = getInventoryLayoutInputs(winter.recipes, board, { white: 0 }, 50);
    expect([...edited.cappedStock]).toEqual([['cream', 51]]);
    expect(getInventoryLayoutInputs(winter.recipes, board, {}, 80).cappedStock.size).toBe(0);
  });

  it('saves visible changes together, with no partial updates above the board limit', () => {
    const edit = (cream: number) => getParentStockUpdate(stock, winter.family, {
      white: 41, orange: 0, cream,
    });
    const { pending, exceedsStockLimit } = edit(99);
    expect(exceedsStockLimit).toBe(false);
    expect(pending).toEqual({
      'winter_adonis:white': 41, 'winter_adonis:cream': 99, 'winter_adonis:sky_blue': 4, 'daisy:white': 12,
    });
    expect(edit(100)).toEqual({ pending: null, exceedsStockLimit: true });
    expect(getParentStockUpdate(stock, winter.family, { white: 41 })).toEqual({
      pending: null, exceedsStockLimit: false,
    });
    expect(stock['winter_adonis:orange']).toBe(7);
  });

  it('uses the full board range and removes zero quantities', () => {
    const next = updateFlowerStock(stock, winter.family, 'cream', 80);
    expect(getInventoryLayoutInputs(winter.recipes, next).colorCounts.cream).toBe(80);
    const empty = updateFlowerStock(next, winter.family, 'cream', 0);
    expect(empty['winter_adonis:cream']).toBeUndefined();
    expect(empty['daisy:white']).toBe(12);
    expect(getInventoryLayoutInputs(winter.recipes, empty).displayCounts.cream).toBe(0);
    expect(updateFlowerStock(empty, winter.family, 'cream', 0)).toBe(empty);
    expect(stock['winter_adonis:cream']).toBe(4);
  });
});

describe('editing a deferred flower layout', () => {
  const plan: FlowerPlan = {
    ...defaultFlowerPlan(), simFamily: winter.family, spaceMode: 'custom',
    customRows: 3, customCols: 5, customObstacles: new Array<boolean>(15).fill(false),
  };
  const solved: SolveMultiRecipeParams = { ...winter, spaceMode: 'custom', rows: 3, cols: 5 };

  it('waits for the matching custom grid even when the previous grid has the same area', () => {
    expect(canEditFlowerLayout(plan, { ...solved, spaceMode: 'unbounded' })).toBe(false);
    expect(canEditFlowerLayout(plan, { ...solved, rows: 5, cols: 3 })).toBe(false);
    expect(canEditFlowerLayout(plan, { ...solved, cols: 4 })).toBe(false);
    expect(canEditFlowerLayout(plan, solved)).toBe(true);
  });

  it('does not paint the previous family or an unbounded grid', () => {
    expect(canEditFlowerLayout({ ...plan, simFamily: 'lily' }, solved)).toBe(false);
    expect(canEditFlowerLayout({ ...plan, spaceMode: 'unbounded' }, solved)).toBe(false);
  });
});

describe('last flower layout', () => {
  afterEach(() => vi.unstubAllGlobals());

  function restore(value: unknown) {
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === FLOWER_PLAN_KEY ? JSON.stringify(value) : null,
    });
    return loadFlowerPlan();
  }

  it('defaults to empirical M3 model with max_expected and keeps the last objective/model across reloads (#426)', () => {
    const initial = defaultFlowerPlan();
    expect(initial.breedingModel).toBe('m3');
    expect(initial.objective).toBe('max_expected');
    expect(initial.guestWaterCount).toBe(4);
    expect(initial.npcWaterCount).toBe(0);
    expect(initial.baseRatePct).toBe(28);

    const reopen = (plan: FlowerPlan, objective: FlowerPlan['objective']) =>
      restore({ plan: flowerPlanSettings({ ...plan, objective }), showSimulator: false });
    const judgments = reopen(initial, 'max_judgments');
    expect(judgments.showSimulator).toBe(false);
    expect(judgments.plan.objective).toBe('max_judgments');
    expect(reopen(judgments.plan, 'max_expected').plan.objective).toBe('max_expected');

    // Persisting and restoring each breeding model restores its calibrated baseRatePct.
    expect(switchBreedingModel('m1')).toEqual({ breedingModel: 'm1', baseRatePct: 41.7 });
    expect(switchBreedingModel('m3')).toEqual({ breedingModel: 'm3', baseRatePct: 28 });

    const m1Loaded = restore({ plan: flowerPlanSettings({ ...initial, breedingModel: 'm1' }), showSimulator: true });
    expect(m1Loaded.plan.breedingModel).toBe('m1');
    expect(m1Loaded.plan.baseRatePct).toBe(41.7);

  });

  it('gracefully migrates legacy saved plans lacking breedingModel or with invalid values to M3 default', () => {
    const { breedingModel: _omitted, ...legacySettings } = flowerPlanSettings({
      ...defaultFlowerPlan(),
      simFamily: winter.family,
      activeTargets: winter.recipes.map(r => r.result),
      objective: 'max_judgments',
      spaceMode: 'custom',
      customRows: 5,
      customCols: 6,
      customObstacles: new Array<boolean>(30).fill(false),
    });
    const migrated = restore({ plan: { ...legacySettings, baseRatePct: 8 }, showSimulator: true });
    expect(migrated.showSimulator).toBe(true);
    expect(migrated.plan.breedingModel).toBe('m3');
    expect(migrated.plan.baseRatePct).toBe(28);
    expect(migrated.plan.guestWaterCount).toBe(4);
    expect(migrated.plan.simFamily).toBe(winter.family);
    expect(migrated.plan.objective).toBe('max_judgments');
    expect(migrated.plan.customRows).toBe(5);
    expect(migrated.plan.customCols).toBe(6);

    const invalidModel = restore({ plan: { ...legacySettings, breedingModel: 'unknown_model' }, showSimulator: false });
    expect(invalidModel.plan.breedingModel).toBe('m3');
    expect(invalidModel.plan.baseRatePct).toBe(28);
  });

  it('clears trial counts and hand placement without resetting session preferences', () => {
    const prefs = { strictNoByproduct: true, guestWaterCount: 2, npcWaterCount: 3, baseRatePct: 10 };
    const trial: FlowerPlan = {
      ...defaultFlowerPlan(), ...prefs, quantityMode: 'fixed_pair', totalCount: 28,
      colorCounts: { white: 13 }, customTool: 'plant', manualCells: [null],
    };
    const reset = { ...trial, ...defaultFlowerTrial('white') };
    expect(reset).toEqual({ ...defaultFlowerPlan(), ...prefs, brushColor: 'white' });
    const reopened = restore({ plan: flowerPlanSettings(reset), showSimulator: true });
    expect(reopened.plan).toEqual(defaultFlowerPlan());
  });

  it('persists a selected trial route and rejects invalid route-to-target pairs', () => {
    const candidate = TRIAL_RECIPES[0];
    const plan: FlowerPlan = { ...defaultFlowerPlan(), simFamily: candidate.family,
      activeTargets: [candidate.result], trialRoute: candidate.id };
    const loaded = restore({ plan: flowerPlanSettings(plan), showSimulator: true });
    expect(loaded.plan)
      .toMatchObject({ simFamily: candidate.family, activeTargets: [candidate.result], trialRoute: candidate.id });
    expect(restore({ plan: flowerPlanSettings({ ...plan, activeTargets: [candidate.parentA] }), showSimulator: true }).plan.trialRoute)
      .toBeUndefined();
  });

  it('retains recipes, priority and terrain while dropping old counts and saved cells', () => {
    const customObstacles = new Array<boolean>(49).fill(false);
    customObstacles[5] = true;
    const plan: FlowerPlan = {
      ...defaultFlowerPlan(), simFamily: winter.family,
      activeTargets: winter.recipes.map(r => r.result),
      customOrder: ['sky_blue', 'cream', 'frostwhite'], priorityMode: 'custom', objective: 'max_expected',
      spaceMode: 'custom', boundaryMode: 'walled', customObstacles,
      quantityMode: 'fixed_pair', colorCounts: winter.colorCounts, totalCount: 56,
      customTool: 'plant', brushColor: 'frostwhite', manualCells: new Array(49).fill(null),
      guestWaterCount: 2, npcWaterCount: 4, baseRatePct: 11, strictNoByproduct: true,
    };
    const settings = flowerPlanSettings(plan);
    expect(settings).toEqual({
      simFamily: winter.family, activeTargets: ['cream', 'sky_blue', 'frostwhite'], otherFamilies: {},
      breedingModel: 'm3', trialRoute: undefined,
      customOrder: ['sky_blue', 'cream', 'frostwhite'], priorityMode: 'custom', objective: 'max_expected',
      spaceMode: 'custom', boundaryMode: 'walled', customRows: 7, customCols: 7, customObstacles,
    });
    const old = restore({
      plan: { ...plan, otherFamilies: undefined }, showSimulator: true, layout: run(winter, 'quality').layout,
    });
    const current = restore({ plan: settings, showSimulator: true });
    expect(old).toEqual(current);
    expect(current).toEqual({
      plan: { ...defaultFlowerPlan(), ...settings, brushColor: winter.recipes[0].parentA },
      showSimulator: true,
    });
  });

  it('restores each family’s targets and custom order across switches and a reload', () => {
    const ice: FlowerPlan = {
      ...defaultFlowerPlan(), simFamily: winter.family, activeTargets: winter.recipes.map(r => r.result),
      priorityMode: 'custom', customOrder: ['sky_blue', 'frostwhite', 'cream'],
      quantityMode: 'fixed_pair', colorCounts: { white: 0 }, manualCells: new Array(49).fill(null),
    };
    expect(switchFlowerFamily(ice, winter.family)).toBe(ice);
    const lily = switchFlowerFamily(ice, 'lily');
    expect(lily).toMatchObject({
      activeTargets: ['golden_yellow'], priorityMode: 'quality', customOrder: [],
      quantityMode: 'fixed_pair', colorCounts: {}, manualCells: null,
    });
    expect(lily.otherFamilies[winter.family]).toEqual({
      activeTargets: ice.activeTargets, customOrder: ice.customOrder, priorityMode: 'custom',
    });
    const settings = flowerPlanSettings({ ...lily, activeTargets: ['mauve'], priorityMode: 'balanced' });
    const reopened = restore({ plan: settings, showSimulator: true });
    const restored = switchFlowerFamily(reopened.plan, winter.family);
    expect(restored).toMatchObject({
      activeTargets: ice.activeTargets, customOrder: ice.customOrder, priorityMode: 'custom',
      quantityMode: 'fixed_pair', colorCounts: {}, brushColor: winter.recipes[0].parentA,
    });
    expect(restored.otherFamilies[winter.family]).toBeUndefined();
    const back = switchFlowerFamily(restored, 'lily');
    expect(back).toMatchObject({ activeTargets: ['mauve'], priorityMode: 'balanced', brushColor: 'teal' });
    expect(flowerPlanSettings(back)).toEqual(settings);
  });

  it('drops only invalid family memories and keeps the most recent selection', () => {
    const saved = { activeTargets: ['mauve'], priorityMode: 'quality', customOrder: ['mauve', 'obsolete'] };
    const plan = {
      ...flowerPlanSettings(defaultFlowerPlan()),
      otherFamilies: {
        lily: saved, daisy: saved, unknown: saved,
        moon_rose: { ...saved, activeTargets: [] },
        winter_adonis: { ...saved, activeTargets: ['cream', 'cream'] },
      },
    };
    const restored = restore({ plan, showSimulator: true });
    expect(restored.showSimulator).toBe(true);
    expect(restored.plan.otherFamilies).toEqual({ lily: { ...saved, customOrder: ['mauve'] } });
    expect(switchFlowerFamily(restored.plan, 'lily').activeTargets).toEqual(['mauve']);
    expect(switchFlowerFamily(restored.plan, 'daisy').activeTargets).toEqual(['pastel_pink']);
  });

  it('resets only the active family when its recipe disappears, including after another save', () => {
    const ice = {
      activeTargets: winter.recipes.map(r => r.result),
      priorityMode: 'custom', customOrder: ['sky_blue', 'frostwhite', 'cream'],
    };
    const plan = {
      ...flowerPlanSettings(defaultFlowerPlan()), simFamily: 'lily', activeTargets: ['obsolete'],
      objective: 'max_expected', boundaryMode: 'walled', otherFamilies: { winter_adonis: ice },
    };
    const restored = restore({ plan, showSimulator: true });
    expect(restored.showSimulator).toBe(true);
    expect(restored.plan).toMatchObject({
      simFamily: 'lily', activeTargets: ['golden_yellow'], brushColor: 'yellow',
      objective: 'max_expected', boundaryMode: 'walled', otherFamilies: { winter_adonis: ice },
    });
    const reloaded = restore({ plan: flowerPlanSettings(restored.plan), showSimulator: true });
    expect(switchFlowerFamily(reloaded.plan, winter.family)).toMatchObject(ice);
  });

  it('recomputes a three-target layout from the latest board counts and respects the inventory key', () => {
    const stock = {
      'winter_adonis:white': 41, 'winter_adonis:orange': 7, 'winter_adonis:cream': 4,
      'winter_adonis:sky_blue': 4, 'daisy:white': 10,
    };
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === FLOWER_INVENTORY_KEY ? JSON.stringify(stock) : null,
    });
    const fromBoard = () => run({
      ...winter, ...getInventoryLayoutInputs(winter.recipes, readInventory()),
    }, 'quality');
    expect(fromBoard().layout.usedByColor).toEqual(winter.colorCounts);
    stock['winter_adonis:cream'] = 5;
    const updated = fromBoard();
    expect(updated.layout.totalUsed).toBe(57);
    expect(updated.layout.usedByColor).toEqual({ ...winter.colorCounts, cream: 5 });
    stock['winter_adonis:cream'] = 0;
    const partial = fromBoard();
    expect(partial.layout.usedByColor).toMatchObject({ orange: 7, sky_blue: 4 });
    expect(partial.layout.usedByColor.cream).toBeUndefined();
    expect(partial.layout.usedByColor.white! + partial.layout.unusedByColor.white!).toBe(41);
    expect(partial.checks.sky_blue).toBeUndefined();
    stock['winter_adonis:white'] = 0;
    expect(fromBoard().layout.totalUsed).toBe(0);
  });

  it('uses the full board count and requires two parents for self-crosses', () => {
    const self = getFamilyRecipes('daisy').find(r => r.parentA === r.parentB)!;
    const key = flowerKey(self.family, self.parentA);
    const inputs = (n: number) => getInventoryLayoutInputs([self], { [key]: n });
    expect(inputs(1).recipes).toHaveLength(0);
    expect(inputs(2).recipes).toEqual([self]);
    expect(inputs(80).colorCounts[self.parentA]).toBe(80);
  });

  it('ignores obsolete recipes or broken terrain and can start without local storage', () => {
    const fallback = { plan: defaultFlowerPlan(), showSimulator: false };
    expect(restore({ plan: { ...defaultFlowerPlan(), activeTargets: ['obsolete'] } })).toEqual(fallback);
    expect(restore({ plan: { ...defaultFlowerPlan(), customRows: 900 } })).toEqual(fallback);
    vi.stubGlobal('localStorage', { getItem: () => '{' });
    expect(loadFlowerPlan()).toEqual(fallback);
    vi.stubGlobal('localStorage', { getItem() { throw new Error('storage unavailable'); } });
    expect(loadFlowerPlan()).toEqual(fallback);
  });
});
