import { beforeAll, expect, it } from 'vitest';
import { loadLivingEntries, type LivingEntries } from '@/catalog/livingLookup';
import { loadBackpackItemIds } from '@/catalog/backpackItemIds';
import { estimateGiftBond } from '@/catalog/giftBond';
import { giftBonds, orderLovedGifts, orderPreferenceItems } from '@/records/giftPlan';
import { giftPreferenceItems, flowerGiftColors, giftTagItems } from '@/catalog/handbookGiftTags';
import { flowerDetails } from '@/catalog/handbookFlowers';
import { neighbors, neighborById } from '@/catalog/handbookNeighbors';
import { giftTarget } from '@/catalog/giftTarget';
import { inventoryOf } from './stubs/inventory';

let living: LivingEntries;
beforeAll(async () => { living = await loadLivingEntries(); });

it('keeps estimates per recipient and gives no positive number for refusal, unknown reaction or unsure furniture', () => {
  const forOne = (id: string) => giftBonds(id, living);
  expect(forOne('tika').get('苹果')?.points).toBe(2);
  expect(forOne('yunguo').get('苹果')).toEqual({ points: 3, basis: 'reported' });
  expect(forOne('yunguo').get('竹子')?.points).toBe(3);
  expect(forOne('heyu').get('鹤长生书法组')?.points).toBe(4);
  expect(forOne('heyu').get('地三鲜')?.points).toBe(3);
  expect(forOne('heyu').get('苹果')).toBeUndefined();
  expect(forOne('manna').get('辣椒')).toBeUndefined();
  expect(forOne('tika').get('鹤长生书法组')).toEqual({ points: null, basis: 'conflict' }); // 木制 and 学术用品
  expect(forOne('medowlyn').get('眠月睡袍')?.points).toBe(3); // also 白色、连衣裙
  expect(estimateGiftBond('heyu', '苹果', 'neutral').points).toBe(1);
  const unconfirmed = new Set<string>();
  const names = new Set<string>();
  for (const neighbor of neighbors) {
    for (const gift of Object.values(neighbor.gifts).flat()) {
      const list = giftPreferenceItems(gift, living, neighbor.id)!;
      for (const item of [...list.unsure, ...list.refused]) expect(forOne(neighbor.id).has(item), item).toBe(false);
      for (const item of list.unsure) unconfirmed.add(item);
      for (const item of [...list.items, ...list.inferred, ...list.unsure, ...list.refused]) names.add(item);
    }
  }
  expect(unconfirmed.size).toBe(26);
  expect([...names].filter(name => !giftTarget(name, living))).toEqual([]);
});

it('has one estimate per favorite and sorts only a copy, leaving ties in handbook order', () => {
  const scores = neighbors.flatMap(n => n.gifts.love.map(g => giftBonds(n.id, living).get(g.name)?.points));
  expect(giftBonds('tika', living).get('果果乐实验箱')).toMatchObject({ points: 4, breakdown: { base: 2, bonus: 2 } });
  expect(scores.filter(x => x === 4)).toHaveLength(9);
  expect(scores.filter(x => x === 3)).toHaveLength(25);
  expect(scores.filter(x => x === null)).toHaveLength(2);
  expect(giftBonds('msafiri', living).get('黄花仙人球盆栽')?.basis).toBe('unknown');
  expect(giftBonds('harpeno', living).get('有电充电桩')?.basis).toBe('unknown');
  const gifts = neighborById.get('msafiri')!.gifts.love;
  const before = [...gifts];
  const ordered = orderLovedGifts(gifts, giftBonds('msafiri', living), null);
  expect(ordered.map(row => row.gift.name)).toEqual(['落日原风滚草', '拾穗麦草垛', '手作虎斑猫玩偶', '骄阳橙运动鞋', '黄花仙人球盆栽']);
  expect(gifts).toEqual(before);
});

it('does not take the player version while the other catalog is late', async () => {
  const ids = await loadBackpackItemIds();
  const inventory = inventoryOf({ 60515: [7], 1160515: [2], 30109: [4], 50270: [99] });
  const names = ['眠月睡袍', '竹子'];
  for (const partial of [{ ids, living: new Map() }, { ids: null, living }]) {
    expect(orderPreferenceItems(names, { inventory, ...partial }).every(r => !r.stocked && !r.entry)).toBe(true);
  }
  const full = orderPreferenceItems(names, { ids, living, inventory });
  expect(full.find(r => r.name === names[0])?.entry?.count).toBe(2);
  expect(full.find(r => r.name === names[1])?.entry?.count).toBe(4);
});

it('merges the 84 color entries by flower id and deduplicates beetle previews', () => {
  const colors = Object.values(flowerDetails).map(f => flowerGiftColors(f.itemId));
  expect(colors.filter(c => c.length)).toHaveLength(74);
  expect(colors.flat()).toHaveLength(84);
  expect(flowerGiftColors(56237)).toEqual(expect.arrayContaining(['白色', '黄色']));
  const beetles = giftTagItems('甲虫')!.items;
  for (const name of ['绿罗花金龟', '麋鹿鬼艳锹', '彩艳吉丁虫', '宽缘窗萤']) {
    expect(beetles.filter(n => n === name)).toHaveLength(1);
    expect(giftBonds('isaki', living).has(name)).toBe(true);
    expect(giftBonds('dorjelang', living).has(name)).toBe(false);
  }
});

it('ranks stock presence before Bond, never by the number held, and reads the gift version directly', () => {
  const gifts = neighborById.get('msafiri')!.gifts.love;
  const bonds = giftBonds('msafiri', living);
  const order = (stock: Parameters<typeof inventoryOf>[0]) =>
    orderLovedGifts(gifts, bonds, inventoryOf(stock));
  const mixed = order({ 2121: [0], 1584: [1], 1666: [42], 60371: [9], 1528: [1] });
  expect(mixed.map(row => row.gift.name)).toEqual(['拾穗麦草垛', '手作虎斑猫玩偶', '黄花仙人球盆栽', '落日原风滚草', '骄阳橙运动鞋']);
  expect(mixed.map(row => row.stocked)).toEqual([true, true, true, false, false]);
  expect(mixed[3].entry).toBeNull();
  expect(mixed[4].entry).toBeNull();
  const available = order({ 2121: [1], 1584: [30], 60371: [9], 1160371: [2], 1666: [{ old: 8 }] });
  expect(available.map(x => x.gift.name).slice(0, 3)).toEqual(['落日原风滚草', '拾穗麦草垛', '骄阳橙运动鞋']);
  expect(available[2].entry?.count).toBe(2);
  expect(available[3].entry).toBeNull();
  expect(available[3].stocked).toBe(false);
  expect(orderLovedGifts(gifts, bonds, null).every(row => row.entry === null)).toBe(true);
});

it('recomputes the preference bonus per recipient even when a different neighbor loves the same item', () => {
  const score = (id: string, name: string) => giftBonds(id, living).get(name);
  expect(score('heyu', '鹤长生书法组')).toMatchObject({ points: 4, breakdown: { base: 2, bonus: 2 } });
  expect(score('isaki', '鹤长生书法组')).toMatchObject({ points: 3, breakdown: { base: 2, bonus: 1 } });
  expect(score('tika', '鹤长生书法组')?.basis).toBe('conflict');
  expect(score('medowlyn', '眠月睡袍')?.points).toBe(3);
  expect(score('manna', '眠月睡袍')?.points).toBe(2);
  expect(score('heyu', '鹤长生书法组')?.points).toBe(4);
  const named = new Set(neighbors.flatMap(n => n.gifts.love.map(g => g.name)));
  for (const n of neighbors) {
    const own = new Set(n.gifts.love.map(g => g.name));
    for (const [name, bond] of giftBonds(n.id, living)) {
      if (own.has(name) || !named.has(name) || bond.points == null) continue;
      expect(bond.basis).not.toBe('reported');
      if (bond.breakdown) expect(bond.breakdown.bonus).toBe(1);
    }
  }
});
