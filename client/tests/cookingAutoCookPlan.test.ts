import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CUISINE_RECIPES } from '@/utils/cuisineRecipes';
import { cookingDetails, cookingItems } from '@/utils/handbookCooking';
import {
  MATERIAL_PRICES,
  getMaterialById,
  isMaterialAllowedForAppliance,
  type MaterialPriceEntry,
} from '@/utils/materialPrices';
import {
  AUTO_COOK_MAX_DISHES,
  AUTO_COOK_PLAN_KEY,
  autoCookParams,
  estimateServings,
  loadAutoCookPlan,
  plannable,
  roundsFor,
  sanitizePlan,
  slotCandidates,
  materialShortages,
  addReserve,
  removeReserve,
  reserveParam,
  reserveStock,
  sanitizeReserve,
  setReserveKeep,
  setReserveStars,
  totalStock,
  usableStock,
} from '@/utils/cookingAutoCookPlan';

const values = new Map<string, string>();

beforeEach(() => {
  values.clear();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  vi.resetModules();
});

const recipe = (name: string) => CUISINE_RECIPES.find((entry) => entry.name === name)!;
const stock = (items: Record<string, number[]>) => ({ items, source: 'manual' as const, updated_at: null });

describe('stock that was not read', () => {
  it('estimates servings from the counts read only', () => {
    const soup = recipe('时鱼汤');
    const read = stock({ 41002: [2, 0, 0] });
    const unsure = {
      ...read,
      coverage: 'partial' as const,
      carried: { 41002: [0, 9, 0], 41006: [9] },
      carried_at: null,
      unresolved: [{ rank: 0 as const, stars: 1, count: null }, { rank: 0 as const, stars: 2, count: 4, material: '41002' }],
    };
    expect(estimateServings(soup, unsure)).toBe(estimateServings(soup, read));
    expect(usableStock(unsure, '41002')).toBe(2);
    expect(usableStock(unsure, '41006')).toBe(0);
  });
});

describe('auto-cook plan', () => {
  it('keeps only recipes the agent can find in the recipe list, once each, with bounded portions', () => {
    const free = CUISINE_RECIPES.find((entry) => !plannable(entry))!;
    const plan = sanitizePlan({
      entries: [
        { recipe: '时鱼汤', portions: 12 },
        { recipe: '时鱼汤', portions: 9 },
        { recipe: free.id, portions: 1 },
        { recipe: '不存在的菜', portions: 1 },
        { recipe: '乡蔬小麦面', portions: 5000 },
        { recipe: '天然沙拉', portions: -2 },
        { recipe: '菌菇汤', rounds: 3 },
        'oops',
      ],
      maxQuality: 'rainbow',
      stopWhenFull: true,
    });
    expect(plan.entries.map(({ recipe, portions }) => [recipe, portions])).toEqual([
      ['时鱼汤', 12],
      ['乡蔬小麦面', 999],
      ['天然沙拉', 0],
      ['菌菇汤', 15], // saved by an earlier dev build in rounds
    ]);
    expect(plan).toMatchObject({ maxQuality: 'blue', stopWhenFull: true });
    const many = sanitizePlan({ entries: CUISINE_RECIPES.filter(plannable).map((entry) => ({ recipe: entry.id, portions: 1 })) });
    expect(many.entries).toHaveLength(AUTO_COOK_MAX_DISHES);
  });

  it('splits portions into rounds of five', () => {
    expect([1, 5, 6, 12, 0].map(roundsFor)).toEqual([1, 1, 2, 3, null]);
  });

  it('keeps a chosen ingredient only when the slot accepts it', () => {
    const soup = recipe('时鱼汤');
    const [first, second] = slotCandidates(soup);
    const plan = sanitizePlan({ entries: [{ recipe: '时鱼汤', portions: 5, materials: [first[1], 'nope', 'extra'] }] });
    expect(plan.entries[0].materials).toEqual([first[1], null]);
    expect(second.length).toBeGreaterThan(1);
  });

  it('reads a broken saved plan as empty and hands the agent every setting', () => {
    values.set(AUTO_COOK_PLAN_KEY, '{not json');
    expect(loadAutoCookPlan().entries).toEqual([]);
    const soup = recipe('时鱼汤');
    const fish = slotCandidates(soup)[0][0];
    const plan = sanitizePlan({
      entries: [{ recipe: '时鱼汤', portions: 7, materials: [fish] }],
      maxQuality: 'purple',
      maxStars: 2,
      reserve: { [fish]: { stars: [1], keep: { 1: 4, 2: 0 } }, 41006: { keep: { 3: 0 } }, 41002: 3 },
    });
    expect(sanitizePlan({ maxStars: 5 }).maxStars).toBe(3);
    expect(autoCookParams(plan)).toEqual({
      plan: [{ recipe: '时鱼汤', portions: 7, materials: [fish, null] }],
      max_portions: 0,
      max_quality: 'purple',
      max_stars: 2,
      // A row of zeros stays on the tab but keeps nothing back; an old-format count goes as it was.
      reserve: { [fish]: { stars: [1], keep: { 1: 4 } }, 41002: 3 },
      auto_max_batch: true,
      stop_when_daily_full: false,
    });
    // Only the Auto-Explore tab says so: elsewhere the agent runs no entry to explore.
    expect(autoCookParams(plan).explore).toBeUndefined();
    expect(autoCookParams(plan, true).explore).toBe(true);
  });

  it('saves every change and keeps its own order', async () => {
    const { useAutoCookPlanStore } = await import('@/stores/cookingAutoCookPlanStore');
    const store = useAutoCookPlanStore.getState();
    store.add('时鱼汤', 2);
    store.add('天然沙拉');
    store.add('时鱼汤', 7);
    store.move('天然沙拉', -1);
    store.setPortions('时鱼汤', 12);
    store.setQuality('gold');
    store.setStars(1);
    const fish = slotCandidates(recipe('时鱼汤'))[1][0];
    store.setMaterial('时鱼汤', 1, fish);
    store.setReserve(fish, { stars: [1], keep: { 1: 6 } });
    store.setReserve('41006', { keep: { 1: 2 } });
    store.setReserve('41006', null);
    expect(useAutoCookPlanStore.getState().plan.entries.map(({ recipe, portions, materials }) => [recipe, portions, materials]))
      .toEqual([
        ['天然沙拉', 5, slotCandidates(recipe('天然沙拉')).map(() => null)],
        ['时鱼汤', 12, [null, fish]],
      ]);
    expect(JSON.parse(values.get(AUTO_COOK_PLAN_KEY)!))
      .toMatchObject({ maxQuality: 'gold', maxStars: 1, reserve: { [fish]: { stars: [1], keep: { 1: 6 } } } });
    store.setReserve(fish, { keep: { 1: 5000, 2: -3 } });
    expect(useAutoCookPlanStore.getState().plan.reserve).toEqual({ [fish]: { keep: { 1: 999, 2: 0 } } });
    store.remove('天然沙拉');
    expect(useAutoCookPlanStore.getState().plan.entries.map((entry) => entry.recipe)).toEqual(['时鱼汤']);
  });
});

describe('servings from the inventory', () => {
  it('counts whole servings, taking one unit per slot', () => {
    const soup = recipe('时鱼汤'); // two fish slots
    expect(estimateServings(soup, null)).toBeNull();
    expect(estimateServings(soup, stock({ 41002: [1, 0, 0] }))).toBe(0);
    expect(estimateServings(soup, stock({ 41002: [2, 1, 2] }))).toBe(2);
    expect(estimateServings(soup, stock({ 41002: [3], 41006: [0, 0, 4] }))).toBe(3);
    const feast = CUISINE_RECIPES.find((entry) => entry.ingredients.length === 0)!;
    expect(estimateServings(feast, stock({ 41002: [5] }))).toBeNull();
  });

  it('counts only the stars within the limit; ingredients without stars always count', () => {
    const soup = recipe('时鱼汤');
    const items = stock({ 41002: [2, 1, 2] });
    expect([1, 2, 3].map((maxStars) => estimateServings(soup, items, { maxStars: maxStars as 1 | 2 | 3 }))).toEqual([1, 1, 2]);
    expect(usableStock(items, '41002', { maxStars: 2 })).toBe(3);
    expect(usableStock(stock({ 41002: [4] }), '41002', { maxStars: 1 })).toBe(4);
  });

  it('leaves out ingredients above the quality limit', () => {
    const soup = recipe('时鱼汤');
    const fancy = slotCandidates(soup)[0].find((id) => (cookingItems[id]?.quality ?? 0) >= 2)!;
    expect(fancy).toBeDefined();
    const items = stock({ [fancy]: [0, 0, 4] });
    expect(estimateServings(soup, items, { maxQuality: 'blue' })).toBe(0);
    expect(estimateServings(soup, items, { maxQuality: 'gold' })).toBe(2);
  });

  it('does not undercount an ingredient that several slots can use', () => {
    // 香米糕: the first slot takes rice or 120027 among others, the second only rice like 120027.
    // Taking 120027 for the first slot first (it has the most) would leave the second short after 2.
    const cake = recipe('香米糕');
    expect(estimateServings(cake, stock({ 120027: [4], 120097: [2], 2000052: [4] }))).toBe(3);
  });

  it('gives 0 at once when a slot has nothing in range, however wide the other slots are', () => {
    const banquet = CUISINE_RECIPES.find((entry) => {
      const slots = cookingDetails[entry.name]?.slotItems ?? [];
      return slots.length === 4 && slots[3].every((id) => (cookingItems[id]?.quality ?? 0) >= 3)
        && slots.slice(0, 3).reduce((product, slot) => product * new Set(slot).size, 1) > 5000;
    })!;
    expect(banquet).toBeDefined();
    const everything = stock(Object.fromEntries(
      (cookingDetails[banquet.name]?.slotItems ?? []).flat().map((id) => [id, [40]])));
    expect(estimateServings(banquet, everything, { maxQuality: 'blue' })).toBe(0);
    expect(estimateServings(banquet, everything, { maxQuality: 'gold' })).toBeGreaterThan(0);
  });

  it('matches a max flow of the stock into the slots', () => {
    // An independent check: the most servings k for which every slot can draw k units.
    const maxFlow = (slots: string[][], units: Map<string, number>, k: number) => {
      const ids = [...new Set(slots.flat())];
      const nodes = 2 + slots.length + ids.length;
      const sink = nodes - 1;
      const capacity = Array.from({ length: nodes }, () => new Array<number>(nodes).fill(0));
      slots.forEach((slot, index) => {
        capacity[0][1 + index] = k;
        for (const id of slot) capacity[1 + index][1 + slots.length + ids.indexOf(id)] = k;
      });
      ids.forEach((id, index) => { capacity[1 + slots.length + index][sink] = units.get(id) ?? 0; });
      let flow = 0;
      for (;;) {
        const parent = new Array<number>(nodes).fill(-1);
        parent[0] = 0;
        const queue = [0];
        while (queue.length && parent[sink] < 0) {
          const node = queue.shift()!;
          for (let next = 0; next < nodes; next += 1) {
            if (parent[next] < 0 && capacity[node][next] > 0) { parent[next] = node; queue.push(next); }
          }
        }
        if (parent[sink] < 0) return flow;
        let push = Infinity;
        for (let node = sink; node !== 0; node = parent[node]) push = Math.min(push, capacity[parent[node]][node]);
        for (let node = sink; node !== 0; node = parent[node]) {
          capacity[parent[node]][node] -= push;
          capacity[node][parent[node]] += push;
        }
        flow += push;
      }
    };
    let seed = 11;
    const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const dishes = CUISINE_RECIPES.filter((entry) => {
      const slots = cookingDetails[entry.name]?.slotItems ?? [];
      return slots.length >= 2 && new Set(slots.flat()).size <= 16;
    }).slice(0, 25);
    expect(dishes.length).toBeGreaterThan(10);
    for (const dish of dishes) {
      const slots = (cookingDetails[dish.name]?.slotItems ?? []).map((slot) => [...new Set(slot)]);
      for (let trial = 0; trial < 8; trial += 1) {
        const items = Object.fromEntries([...new Set(slots.flat())].map((id) => [id, [random(6)]]));
        const units = new Map(Object.entries(items).map(([id, [count]]) => [id, count]));
        let best = 0;
        while (maxFlow(slots, units, best + 1) === (best + 1) * slots.length) best += 1;
        expect(estimateServings(dish, stock(items)), `${dish.name} ${JSON.stringify(items)}`).toBe(best);
      }
    }
  });

  it('uses only the chosen ingredient in a slot that has one', () => {
    const soup = recipe('时鱼汤');
    const items = stock({ 41002: [3], 41006: [0, 0, 4] });
    expect(estimateServings(soup, items, {}, ['41002', '41002'])).toBe(1);
    expect(estimateServings(soup, items, {}, ['41006', null])).toBe(3);
  });
});

describe('the reserve per star level', () => {
  // 草鱼 (41002) has star levels; 30161 (苹果) has none, so it keeps under "0".
  const items = stock({ 41002: [10, 5, 8], 30161: [7] });

  it('keeps only known ingredients, the levels they have and whole counts from 0 to 999', () => {
    const reserve = sanitizeReserve({
      41002: { stars: [3, 1, 4, 1], keep: { 1: 3.7, 2: -2, 3: 1200, 0: 5, 9: 1 } },
      30161: { stars: [1], keep: { 0: 4, 1: 2 } },
      41006: { stars: [], keep: {} },
      99999999: { keep: { 1: 5 } },
    });
    expect(reserve).toEqual({
      41002: { stars: [1, 3], keep: { 1: 3, 2: 0, 3: 999 } },
      30161: { keep: { 0: 4 } }, // no star levels: no star range, only "0"
      41006: { keep: {} }, // an empty range means the global one
    });
    expect(sanitizePlan({ reserve: [1, 2] }).reserve).toEqual({});
    expect(sanitizePlan(null).reserve).toEqual({});
  });

  it('reads only numbers as an old-format count, and an empty star range as the global one', () => {
    // Review of #955: null, false, "" and [] are not 0, true is not 1.
    expect(sanitizeReserve({ 41002: null, 30161: true, 41006: '', 41012: [], 41001: false })).toEqual({});
    expect(sanitizeReserve({ 41002: '6', 30161: 2 })).toEqual({ 41002: 6, 30161: 2 });
    const empty = { stars: [] as (1 | 2 | 3)[], keep: { 1: 2 } };
    expect(reserveParam({ 41002: empty })).toEqual({ 41002: { keep: { 1: 2 } } });
    expect(reserveStock(items, '41002', empty, { maxStars: 1 })?.levels.map((entry) => entry.allowed)).toEqual([
      true,
      false,
      false,
    ]);
  });

  it('gives each level its stock less its reserve, within the ingredient\'s own range or the global one', () => {
    const only1 = { stars: [1 as const], keep: { 1: 4 } };
    expect(reserveStock(items, '41002', only1)).toEqual({
      levels: [
        { level: 1, have: 10, keep: 4, allowed: true, usable: 6, over: false },
        { level: 2, have: 5, keep: 0, allowed: false, usable: 0, over: false },
        { level: 3, have: 8, keep: 0, allowed: false, usable: 0, over: false },
      ],
      usable: 6,
      qualityOut: false,
    });
    // However much of 2★ is kept, 1★ only still gives 6.
    expect(usableStock(items, '41002', { reserve: { 41002: { stars: [1], keep: { 1: 4, 2: 999 } } } })).toBe(6);
    // Without a range of its own the global one applies; each level stops at its own reserve.
    expect(usableStock(items, '41002', { maxStars: 2, reserve: { 41002: { keep: { 1: 4, 2: 9 } } } })).toBe(6);
    expect(usableStock(items, '41002', { maxStars: 1, reserve: { 41002: { stars: [3], keep: {} } } })).toBe(8);
    expect(usableStock(items, '30161', { maxStars: 1, reserve: { 30161: { keep: { 0: 4 } } } })).toBe(3);
  });

  it('flags a level kept beyond its stock and an ingredient with nothing left to use', () => {
    const stockOf = (value: Parameters<typeof reserveStock>[2]) => reserveStock(items, '41002', value)!;
    const over = stockOf({ stars: [1, 2], keep: { 1: 12, 2: 1 } });
    expect(over.levels.map((level) => [level.level, level.over, level.usable])).toEqual([[1, true, 0], [2, false, 4], [3, false, 0]]);
    expect(over.usable).toBe(4);
    expect(stockOf({ stars: [1], keep: { 1: 300 } }).usable).toBe(0);
    expect(reserveStock(null, '41002', { keep: { 1: 3 } })).toBeNull(); // no record: no estimate
    const fancy = slotCandidates(recipe('时鱼汤'))[0].find((id) => (cookingItems[id]?.quality ?? 0) >= 2)!;
    expect(reserveStock(stock({ [fancy]: [0, 0, 4] }), fancy, undefined, { maxQuality: 'blue' })).toMatchObject({ usable: 0, qualityOut: true });
  });

  it('switches an old-format row to per star level on the first change, without splitting the total', () => {
    const old = { 41002: 4, 41006: 2 };
    expect(setReserveKeep(old, '41002', 2, 3)).toEqual({ 41002: { keep: { 2: 3 } }, 41006: 2 });
    expect(setReserveStars(old, '41002', [1])).toEqual({ 41002: { stars: [1], keep: {} }, 41006: 2 });
    expect(setReserveStars({ 41002: { stars: [1], keep: { 1: 2 } } }, '41002', [])).toEqual({ 41002: { keep: { 1: 2 } } });
    expect(setReserveStars({}, '41002', [3, 1])).toEqual({ 41002: { stars: [1, 3], keep: {} } });
    expect(addReserve(old, '41003')).toEqual({ ...old, 41003: { keep: {} } });
    expect(addReserve(old, '41002')).toEqual(old);
    expect(removeReserve(old, '41002')).toEqual({ 41006: 2 });
    expect(reserveParam({ 41002: { keep: { 1: 0, 2: 3 } }, 41006: { keep: {} }, 41003: 0, 41001: { stars: [2], keep: {} } }))
      .toEqual({ 41002: { keep: { 2: 3 } }, 41001: { stars: [2], keep: {} } });
  });

  it('estimates servings by the new rule, per star level and the ingredient\'s own range', () => {
    const soup = recipe('时鱼汤'); // two fish slots
    const reserve = { 41002: { stars: [1 as const], keep: { 1: 4 } } };
    expect(estimateServings(soup, items, { reserve }, ['41002', '41002'])).toBe(3); // 6 usable 1★, two slots
    expect(estimateServings(soup, items, { reserve: { 41002: { stars: [1 as const, 2 as const], keep: { 1: 4 } } } }, ['41002', '41002'])).toBe(5);
    expect(estimateServings(soup, items, {}, ['41002', '41002'])).toBe(11);
  });

  it('still reads the old format: every star level together', () => {
    expect(sanitizePlan({ reserve: { 41002: 3.7, 41006: -2, 99999999: 5, 41001: 'x', 41003: 1200 } }).reserve)
      .toEqual({ 41002: 3, 41006: 0, 41003: 999 });
  });

  it('leaves at least the reserve of all stars together, whatever the range (old format)', () => {
    const items = stock({ 41002: [2, 1, 6] }); // 9 in all
    expect(totalStock(items, '41002')).toBe(9);
    expect(usableStock(items, '41002', { reserve: { 41002: 4 } })).toBe(5);
    // 2★ & below holds 3; keeping 4 of 9 still leaves those 3 to use
    expect(usableStock(items, '41002', { maxStars: 2, reserve: { 41002: 4 } })).toBe(3);
    expect(usableStock(items, '41002', { maxStars: 2, reserve: { 41002: 7 } })).toBe(2);
    expect(usableStock(items, '41002', { reserve: { 41002: 20 } })).toBe(0);
    expect(usableStock(items, '41002', { reserve: { 41002: 0, 41006: 3 } })).toBe(9);
  });

  it('counts the stock above the quality range toward what is left', () => {
    const soup = recipe('时鱼汤');
    const fancy = slotCandidates(soup)[0].find((id) => (cookingItems[id]?.quality ?? 0) >= 2)!;
    const items = stock({ [fancy]: [0, 0, 4] });
    expect(usableStock(items, fancy, { maxQuality: 'blue', reserve: { [fancy]: 1 } })).toBe(0);
    expect(usableStock(items, fancy, { maxQuality: 'gold', reserve: { [fancy]: 1 } })).toBe(3);
  });

  it('takes the reserve off the servings and the shortage check', () => {
    const soup = recipe('时鱼汤');
    const items = stock({ 41002: [6], 41006: [0, 0, 4] });
    expect(estimateServings(soup, items)).toBe(5);
    expect(estimateServings(soup, items, { reserve: { 41002: 4 } })).toBe(3);
    expect(estimateServings(soup, items, { reserve: { 41002: 4 } }, ['41002', '41002'])).toBe(1);
    const limits = { reserve: { 41002: 4 } };
    expect(materialShortages({ recipe: '时鱼汤', portions: 3, materials: ['41002', null] }, (id) => usableStock(items, id, limits)))
      .toEqual([{ id: '41002', have: 2, need: 3 }]);
  });
});

describe('chosen ingredients and stock', () => {
  it('flags a chosen ingredient with less stock than the portions need', () => {
    const entry = { recipe: 'r', portions: 5, materials: ['a', 'b', 'a'] };
    const stock: Record<string, number> = { a: 9, b: 5 };
    expect(materialShortages(entry, (id) => stock[id] ?? 0)).toEqual([{ id: 'a', have: 9, need: 10 }]);
    expect(materialShortages({ ...entry, portions: 0 }, (id) => stock[id] ?? 0)).toEqual([]);
    expect(materialShortages({ ...entry, materials: [null, null, null] }, () => 0)).toEqual([]);
  });

  it('aligns every recipe slot definition with its handbook slotCandidates at the exact same index', () => {
    let checked = 0;
    for (const dish of CUISINE_RECIPES) {
      const candidateSlots = slotCandidates(dish);
      if (candidateSlots.length === 0) continue;
      checked += 1;
      expect(candidateSlots, dish.name).toHaveLength(dish.ingredients.length);
      candidateSlots.forEach((candidateIds, index) => {
        const slot = dish.ingredients[index];
        const known = candidateIds
          .map((id) => getMaterialById(Number(id)))
          .filter((entry): entry is MaterialPriceEntry => entry !== undefined);
        expect(known.length, `${dish.name}[${index}]`).toBeGreaterThan(0);

        const accepts = new Set(slot.accepts);
        for (const material of known) {
          const tags = material.cookingTags ?? [];
          expect(
            tags.some((tag) => accepts.has(tag)),
            `${dish.name}[${index}] (${slot.label}) unexpected candidate ${material.name}`,
          ).toBe(true);
        }
        for (const tag of slot.accepts) {
          expect(
            known.some((material) => material.cookingTags?.includes(tag)),
            `${dish.name}[${index}] (${slot.label}) tag ${tag} unrepresented`,
          ).toBe(true);
        }

        const qualities = new Set(known.map((material) => material.quality));
        if (slot.quality === 'purple') {
          expect([...qualities], `${dish.name}[${index}] purple quality`).toEqual([2]);
        } else if (slot.quality === 'gold') {
          expect([...qualities], `${dish.name}[${index}] gold quality`).toEqual([3]);
        } else {
          const hasLowQuality = MATERIAL_PRICES.some(
            (material) =>
              material.quality < 2 &&
              isMaterialAllowedForAppliance(material, dish.appliance) &&
              (material.cookingTags ?? []).some((tag) => accepts.has(tag)),
          );
          if (hasLowQuality) {
            expect(Math.min(...qualities), `${dish.name}[${index}] normal quality`).toBeLessThan(2);
          }
        }
      });
    }
    expect(checked).toBeGreaterThan(140);

    expect(recipe('甜瓜珍色花茶').ingredients.map((s) => [s.label, s.quality])).toEqual([
      ['甜瓜', 'normal'],
      ['鲜花', 'purple'],
      ['甜瓜', 'normal'],
    ]);
    expect(recipe('珍蔬麦饮').ingredients.map((s) => [s.label, s.quality])).toEqual([
      ['小麦', 'normal'],
      ['蔬菜类', 'purple'],
      ['小麦', 'normal'],
    ]);
  });
});
