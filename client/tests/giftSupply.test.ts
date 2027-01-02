import { beforeAll, describe, expect, it } from 'vitest';
import { loadBackpackItemIds, type BackpackItemIds } from '@/catalog/backpackItemIds';
import { recipeByName } from '@/catalog/handbookCooking';
import { giftTagItems } from '@/catalog/handbookGiftTags';
import { neighbors } from '@/catalog/handbookNeighbors';
import { loadLivingEntries, type LivingEntries } from '@/catalog/livingLookup';
import { getMaterialByName, getMaterialSellPrice } from '@/catalog/materialPrices';
import { giftUnlockHints, planGifts, type GiftUnlockHint, type Receiver } from '@/records/giftPlan/giftPlan';
import { giftReceiver, giftSupply, givenName, orderPreferenceItems, outfitsToPrepare } from '@/records/giftPlan/giftSupply';
import { giftKey } from '@/records/neighbors/neighborProgress';
import type { CookingRecord } from '@/records/cooking/cookingRecord';
import type { Inventory } from '@/records/inventory/inventory';
import { afterScans, inventoryOf, partlyKnown } from './stubs/inventory';

const idOf = (name: string) => String(getMaterialByName(name)!.id);
const priceOf = (name: string) => getMaterialSellPrice(getMaterialByName(name)!);
const [CARP, KOI, ORE, LILY] = ['草鱼', '三色锦鲤', '陨星矿石', '白百合'].map(idOf);

let living: LivingEntries;
let ids: BackpackItemIds;
beforeAll(async () => { [living, ids] = await Promise.all([loadLivingEntries(), loadBackpackItemIds()]); });

// 实测每次只计入一条。即使友邻和两条喜好相同，送不同物品也可能计入不同的喜好。
it.each([
  ['缇卡', '拾穗丰收谷仓', '木制', '农牧装饰'],
  ['蛮蛮', '黑色暖绒拖鞋', '黑色', '拖鞋'],
  ['鹤玉', '蓝色拼花瓷浴缸', '白色', '浴缸'],
  ['鹤玉', '沐芒浴缸', '白色', '浴缸'],
  ['鹤玉', '不知寒梅浴桶', '浴缸', '白色'],
  ['缇卡', '白色编织挂毯', '木制', '毛线'],
  ['绵朵莉', '冬日雪宴裙', '连衣裙', '蓝色'],
  ['哈佩诺', '映央小圆桌', '木制', '彩色'],
])('uses the observation for %s receiving %s without guaranteeing the result', (name, item, credited, other) => {
  const neighbor = neighbors.find(n => n.names['zh-CN'] === name)!;
  const receiver = giftReceiver(neighbor, undefined, living);
  const hits = receiver.likes.filter(like => like.items.has(item));
  expect(hits.map(like => like.name)).toEqual(expect.arrayContaining([credited, other]));
  const have = supply(stock({}), {});
  const available = { ...have, bag: new Map([[item, { id: have.ids.get(item)!, known: 1, possible: 1, value: 10 }]]) };
  for (const hit of hits) {
    for (const found of [true, false]) {
      const mixed = { ...receiver, likes: receiver.likes.map(like => ({ ...like, found: like === hit ? found : !found })) };
      const hint = giftUnlockHints(mixed, hit.reaction, hit.key).get(item);
      expect(hint?.kind).toBe('possible');
      if (hit.name === credited) expect(hint).toEqual({ kind: 'possible', by: other, observed: 'hit' });
      if (hit.name === other) expect(hint).toEqual({ kind: 'possible', by: credited, observed: 'miss' });
      const fresh = !mixed.likes.find(like => like.name === credited)!.found;
      expect(planGifts([mixed], available, 'cost').gifts.get(receiver.id)).toMatchObject({
        name: item, match: { name: credited }, fresh, doubtful: fresh,
      });
    }
  }
});

it.each(['cost', 'visits'] as const)('keeps the shop bathtubs as regular white gifts when optimizing %s', goal => {
  const heyu = neighbors.find(n => n.id === 'heyu')!;
  const receiver = giftReceiver(heyu, { like: { '#白色': true, '#浴缸': false } }, living);
  const names = ['蓝色拼花瓷浴缸', '沐芒浴缸'];
  const have = supply(stock({}), {});
  const shop = new Map(names.map(item => [item, have.shop.get(item)!]));
  const plan = planGifts([receiver], { ...have, shop, purchases: 1 }, goal);
  expect(plan.gifts.get('heyu')).toMatchObject({ source: 'shop', match: { name: '白色' }, fresh: false });
});

it('does not prepare the only available slippers for a tag they missed for this neighbor', () => {
  const item = '黑色暖绒拖鞋';
  const receiver = giftReceiver(neighbors.find(n => n.id === 'manna')!, undefined, living);
  const likes = receiver.likes.filter(like => like.items.has(item)).map(like => ({
    ...like, items: new Set([item]), found: like.name !== '拖鞋',
  }));
  const prepare = (id: string) => outfitsToPrepare({ ...receiver, id, likes }, supply(stock({}), {}), living, new Set());
  expect(prepare('manna')).toEqual([]);
  expect(prepare('other')).toMatchObject([{ gift: '拖鞋', item: { name: item } }]);
});

it('counts an observed dress like an unambiguous one when deciding what to prepare for Medowlyn', () => {
  const winter = '冬日雪宴裙', red = '榴红背带裙';
  const receiver = giftReceiver(neighbors.find(n => n.id === 'medowlyn')!, { like: { '#蓝色': true, '#连衣裙': false } }, living);
  const likes = receiver.likes.filter(like => like.name === '蓝色' || like.name === '连衣裙').map(like => ({
    ...like, items: new Set([winter, red].filter(item => like.items.has(item))),
  }));
  const empty = supply(stock({}), {});
  const prepare = (have: typeof empty, ...owned: string[]) => outfitsToPrepare(
    { ...receiver, likes }, have, living, new Set(owned.map(name => String(living.get(name)!.item.id))),
  );
  const held = supply(stock({ [empty.ids.get(winter)!]: [1] }), {});
  expect(prepare(held)).toEqual([]);
  expect(prepare(empty, winter)).toMatchObject([{ gift: '连衣裙', item: { name: winter }, owned: true }]);
  expect(prepare(empty, winter, red)).toMatchObject([{ gift: '连衣裙', item: { name: red }, owned: true }]);
});

it.each(['hit', 'miss'] as const)('treats an observed %s as a tie with its tier before comparing stock and price', observed => {
  const hints = new Map<string, GiftUnlockHint>([
    ['手工图桌', { kind: 'possible', by: 'other', observed }],
    ['布艺小方凳', observed === 'hit' ? { kind: 'clear' } : { kind: 'blocked', by: 'dislike' }],
    ['竹子', { kind: 'possible', by: 'other' }],
  ]);
  const items = [...hints.keys()];
  const sorted = (inventory: Inventory | null) =>
    orderPreferenceItems(items, { inventory, living, ids }, hints, '布艺小方凳').map(row => row.name);
  const withBench = inventoryOf({ [ids.get('布艺小方凳')!]: [1] });
  expect(sorted(null)).toEqual(observed === 'hit' ? ['手工图桌', '布艺小方凳', '竹子'] : ['竹子', '手工图桌', '布艺小方凳']);
  expect(sorted(withBench)).toEqual(observed === 'hit' ? ['布艺小方凳', '手工图桌', '竹子'] : ['竹子', '布艺小方凳', '手工图桌']);
});

it('ranks unlock chance before finished stock, using the recommendation only to break ties', () => {
  const items = ['blocked', 'suggested', 'missing', 'old', 'inferred', 'ready', 'zero'];
  const stock = {
    living, ids: new Map(items.map((name, i) => [name, `${9000 + i}` as const])),
    inventory: inventoryOf({ 9000: [1], 9003: [{ old: 4 }], 9004: [1], 9005: [1], 9006: [0] }),
  };
  const hints = new Map<string, GiftUnlockHint>([
    ['missing', { kind: 'clear' }], ['old', { kind: 'clear' }], ['zero', { kind: 'clear' }],
    ['ready', { kind: 'clear' }], ['suggested', { kind: 'possible', by: 'other' }],
    ['inferred', { kind: 'inferred' }], ['blocked', { kind: 'blocked', by: 'dislike' }],
  ]);
  expect(orderPreferenceItems(items, stock, hints, 'suggested').map(row => row.name)).toEqual([
    'ready', 'missing', 'old', 'zero', 'inferred', 'suggested', 'blocked',
  ]);
  expect(orderPreferenceItems(items, stock, hints, 'zero').map(row => row.name).slice(0, 3)).toEqual(['ready', 'zero', 'missing']);
});

it('uses sale price after unlock chance and stock, ahead of a suggestion or an unknown price', () => {
  const items = ['迎客松种子', '菱纹双纽毛衣', '布艺小方凳', '手工图桌'];
  const order = (inventory: Inventory | null) => orderPreferenceItems(items, { inventory, living, ids }, undefined, '菱纹双纽毛衣');
  expect(order(null).map(row => [row.name, row.price])).toEqual([
    ['手工图桌', 12], ['布艺小方凳', 44], ['菱纹双纽毛衣', 160], ['迎客松种子', null],
  ]);
  const bench = ids.get('布艺小方凳')!;
  expect(order(afterScans({ furniture: { [bench]: null } }))[0].name).toBe('布艺小方凳');
  expect(order(afterScans({ furniture: { [bench]: null } }, null, [bench]))[0].name).toBe('手工图桌');
});

it('uses the same unit values as the gift planner for materials, dishes and furniture', () => {
  const names = ['竹子', '拾贝粥', '布艺小方凳'];
  const inventory = inventoryOf(Object.fromEntries(names.map(name => [ids.get(name)!, [1]])));
  const { bag } = supply(inventory, {});
  for (const row of orderPreferenceItems(names, { inventory, living, ids })) {
    expect(row.price).toBeGreaterThan(0);
    expect(row.price).toBe(bag.get(row.name)?.value);
  }
});

const stock = inventoryOf;
const learned = (...names: string[]): CookingRecord['recipes'] =>
  Object.fromEntries(names.map((name) => [recipeByName.get(name)!.id, { state: 'unlocked', proficiency: 1, source: 'scan', updated_at: null }]));

function supply(inventory: Inventory | null, recipes: CookingRecord['recipes']) {
  const record: CookingRecord = { cooking_level: null, recipes };
  return giftSupply({ living, ids, inventory, record, purchases: 0, giveLast: true, collected: new Set() });
}
const made = (...stocked: Parameters<typeof supply>) => supply(...stocked).made;

describe('what can be made as a gift', () => {
  it('is a learned dish, with the cheapest of the ingredients there are', () => {
    expect(priceOf('草鱼')).toBeLessThan(priceOf('三色锦鲤'));
    const soup = made(stock({ [KOI]: [2, 0, 0], [CARP]: [1, 0, 0] }), learned('时鱼汤')).get('时鱼汤');
    expect(soup).toEqual({ source: 'cook', materials: new Map([[CARP, 1], [KOI, 1]]), value: priceOf('草鱼') + priceOf('三色锦鲤') });
    expect(made(stock({ [CARP]: [9, 0, 0] }), learned('时鱼汤')).get('时鱼汤')!.materials).toEqual(new Map([[CARP, 2]]));
  });

  it('is no dish that is not learned, or whose ingredients may be missing', () => {
    expect(made(stock({ [CARP]: [9, 0, 0] }), {}).has('时鱼汤')).toBe(false);
    expect(made(stock({ [CARP]: [1, 0, 0] }), learned('时鱼汤')).has('时鱼汤')).toBe(false);
    expect(made(partlyKnown({ [CARP]: [1, 0, 0] }), learned('时鱼汤')).has('时鱼汤')).toBe(false);
    expect(made(null, learned('时鱼汤')).size).toBe(0);
  });

  it('is furniture with enough of every material', () => {
    const chair = living.get('灿烂月亮椅')!.item;
    expect(chair.craft).toEqual({ [ORE]: 10 });
    const planting = (count: number | null) => made(afterScans({ planting: { [ORE]: count } }), {});
    expect(planting(10).get(chair.name)).toMatchObject({ source: 'craft', materials: new Map([[ORE, 10]]), untried: true });
    for (const count of [9, null]) expect(planting(count).has(chair.name)).toBe(false);
  });

  it('counts what was read of a material, though another cell of it was not', () => {
    // 白百合 is an ingredient and a material of furniture; those two were counted in two ways, and the dish lost.
    const flowers = stock({ [LILY]: [{ count: 20, unread: true }] });
    const found = supply(flowers, learned('和煦花果茶'));
    expect(found.materials.get(LILY)).toBe(20);
    const tea = { reaction: 'like', key: '2010024', name: '和煦花果茶', found: true, items: new Set(['和煦花果茶']), inferred: new Set<string>() } as const;
    const friend: Receiver = { id: 'friend', likes: [tea], dislikes: [], skipped: new Set() };
    expect(planGifts([friend], found, 'cost').gifts.get('friend')).toMatchObject({ name: '和煦花果茶', source: 'cook' });
    // The same goes for furniture: enough was read for this one.
    const vase = [...found.made].find(([, { source, materials }]) => source === 'craft' && materials.has(LILY));
    expect(vase).toBeDefined();
    // And for giving the flower itself, though nobody knows how many there are altogether.
    const two = ['a', 'b'].map((id): Receiver => ({ ...friend, id, likes: [{ ...tea, name: '白百合', items: new Set(['白百合']) }] }));
    expect([...planGifts(two, found, 'cost').gifts.values()].map(({ name, source }) => [name, source])).toEqual([['白百合', 'bag'], ['白百合', 'bag']]);
    expect(found.bag.get('白百合')).toMatchObject({ known: 20, possible: Infinity });
  });
});

describe('what a gift is known by in the records', () => {
  it('is the id of the thing, the same in the lists of the neighbors and in the backpack, and the name of a tag', () => {
    const { ids: known } = supply(null, {});
    for (const gift of neighbors.flatMap(({ gifts }) => Object.values(gifts).flat())) {
      expect(giftKey(gift), gift.name).toBe(gift.kind === 'tag' ? `#${gift.name}` : known.get(gift.name));
    }
  });

  it('is there for everything that some neighbor likes, and tells its name again', () => {
    const plan = supply(null, {});
    const tags = neighbors.flatMap(({ id, gifts }) => [...gifts.love, ...gifts.like].filter(({ kind }) => kind === 'tag').map(({ name }) => giftTagItems(name, living, id)));
    const names = new Set(tags.flatMap((list) => [...list?.items ?? [], ...list?.inferred ?? []]));
    expect(names.size).toBeGreaterThan(1000);
    expect([...names].filter((name) => givenName(plan, plan.ids.get(name) ?? null) !== name)).toEqual([]);
  });
});

it('uses the same per-recipient gains as the preview without overriding a new preference', () => {
  const heyu = neighbors.find(n => n.id === 'heyu')!;
  const have = supply(afterScans({ furniture: { 2289: 1, 2417: 1 } }), {});
  const both = giftReceiver(heyu, undefined, living);
  const plan = planGifts([both], have, 'bond');
  expect(plan.gifts.get('heyu')?.name).toBe('鹤长生书法组');
  expect(plan.bond).toEqual({ points: 4, unknown: 0 });
  expect(planGifts([both], have, 'cost').gifts.get('heyu')?.name).toBe('得闲茶炉');
  const missing = giftReceiver(heyu, { love: { '2289': false, '2417': true } }, living);
  expect(planGifts([missing], have, 'bond').gifts.get('heyu')?.name).toBe('得闲茶炉');
});
