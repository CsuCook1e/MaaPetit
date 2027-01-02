import { beforeAll, describe, expect, it } from 'vitest';
import { furnitureGiving, giftTagCount, giftTagItems, giftTagSamples, giftTagWikiSource, isGiftable, limitedSizes, NEIGHBOR_SIZES } from '@/catalog/handbookGiftTags';
import { neighbors } from '@/catalog/handbookNeighbors';
import { loadLivingEntries, type LivingEntries } from '@/catalog/livingLookup';

const tagGifts = neighbors.flatMap((neighbor) =>
  Object.values(neighbor.gifts).flatMap((gifts) => gifts.filter((gift) => gift.kind === 'tag'))
    .map((gift) => ({ ...gift, neighborId: neighbor.id })));

let living: LivingEntries;
beforeAll(async () => { living = await loadLivingEntries(); });

describe('neighbor gift tag lists', () => {
  it('lists every preview item that can be given', () => {
    for (const gift of tagGifts) {
      const list = giftTagItems(gift.name, living, gift.neighborId);
      expect(list, gift.name).not.toBeNull();
      // The previews show some that cannot be given.
      const givable = (gift.preview ?? []).filter((name) => !living.has(name) || isGiftable(living.get(name)!, gift.neighborId));
      expect(list!.items, gift.name).toEqual(expect.arrayContaining(givable));
      expect(giftTagSamples(gift.preview, list).slice(0, givable.length), gift.name).toEqual(givable);
    }
  });

  it('shows a row of a long list, and no icons that nobody sees', () => {
    const list = giftTagItems('木制', living, 'manna')!;
    expect(list.items.length).toBeGreaterThan(300);
    const samples = giftTagSamples([], list).length;
    expect(samples).toBeGreaterThanOrEqual(22); // as many as the widest row has room for
    expect(samples).toBeLessThan(30);
  });

  it('prefers local handbook data and marks the BWIKI lists', () => {
    expect(giftTagItems('水生生物')).toMatchObject({ source: 'local' });
    expect(giftTagItems('海岸生物')).toMatchObject({ source: 'local' });
    expect(giftTagItems('鲜花')).toMatchObject({ source: 'local' });
    expect(giftTagItems('#烧烤')?.items).toHaveLength(16);
    expect(giftTagItems('神秘菜肴')?.items).toHaveLength(4);
    expect(giftTagItems('竹制', living, 'manna')).toMatchObject({ source: 'wiki' });
    expect(giftTagItems('竹制', living, 'manna')?.items).toHaveLength(10);
    expect(giftTagItems('甲虫')).toMatchObject({ source: 'wiki' });
    expect(giftTagItems('甲虫')?.items).toContain('独角仙');
    expect(giftTagItems('冰箱', living, 'manna')).toMatchObject({ source: 'local', items: expect.arrayContaining(['超市冰柜']) });
    expect(giftTagItems('没有这个标签', living, 'manna')).toBeNull();
    expect(giftTagWikiSource.license).toBe('CC BY-SA 4.0');
  });

  it('lists only outfits with a version for neighbors', () => {
    const clothes = new Set(tagGifts.flatMap((gift) => giftTagItems(gift.name, living, gift.neighborId)!.items)
      .filter((name) => living.get(name)?.catalog.id === 'clothing'));
    expect(clothes.size).toBeGreaterThan(100);
    expect([...clothes].filter((name) => !living.get(name)!.item.neighbor)).toEqual([]);
    expect(giftTagItems('头部饰品', living, 'manna')?.items).toContain('露草斗笠');
    expect(giftTagItems('眼镜', living, 'manna')?.items).toHaveLength(9);
  });

  it('knows the size of every neighbor', () => {
    expect(neighbors.filter(({ size }) => !Object.keys(NEIGHBOR_SIZES).includes(size))).toEqual([]);
  });

  it('leaves out what a neighbor cannot wear', () => {
    // Seen in the game: 星礼巡乐裤 has no large size, 露草斗笠 has all three.
    const [pants, hat] = ['星礼巡乐裤', '露草斗笠'].map((name) => living.get(name)!);
    expect([pants, hat].map((entry) => isGiftable(entry, 'dorjelang'))).toEqual([false, true]);
    expect([pants, hat].map((entry) => isGiftable(entry, 'manna'))).toEqual([true, true]);
    expect([pants, hat].map(({ item }) => limitedSizes(item))).toEqual(['M/S', '']);
    const kinds = (neighborId: string) => new Set(tagGifts.filter((gift) => gift.neighborId === neighborId)
      .flatMap((gift) => giftTagItems(gift.name, living, neighborId)!.items)
      .map((name) => living.get(name)).filter((entry) => entry?.catalog.id === 'clothing').map((entry) => entry!.item.kind));
    expect([...kinds('dorjelang')].filter((kind) => kind === 'bottoms' || kind === 'footwear')).toEqual([]);
    expect([...kinds('manna')]).toEqual(expect.arrayContaining(['bottoms', 'footwear']));
    // The same tag of two neighbors: 红色 is liked by 多杰朗 and 云果.
    const red = (neighborId: string) => giftTagItems('红色', living, neighborId)!.items;
    expect(red('yunguo').filter((name) => !red('dorjelang').includes(name)).map((name) => living.get(name)!.item.kind)
      .every((kind) => kind === 'bottoms' || kind === 'footwear')).toBe(true);
    expect(red('dorjelang').length).toBeLessThan(red('yunguo').length);
  });

  it('knows which furniture cannot be given, and what nobody has seen', () => {
    // As the gift page of the game shows it: grey ones cannot be picked.
    const giving = (...names: string[]) => names.map((name) => furnitureGiving(living.get(name)!.item));
    const refused = ['花野栖居浴缸', '花野栖居围栏', '公园拱桥', '简木斜坡', '星栖日纪念秋千', '银杏叶长椅', '红色复古邮筒', '粉兔懒人沙发', '硕果云云相片', '花栖礼盒雪橇'];
    expect(giving(...refused)).toEqual(refused.map(() => 'refused'));
    const taken = ['映央小圆桌', '手工图桌', '毛绒偶憩裁绒画', '鱼形沙包', '五角星灯柱', '趣味积木组', '红色饮料售货机'];
    expect(giving(...taken)).toEqual(taken.map(() => 'can'));
    expect(giving('大型寄售架', '夕阳流沙瓶')).toEqual(['unsure', 'unsure']);
    // The rule leaves out nothing that a neighbor is known to love, like or dislike by name.
    const named = neighbors.flatMap(({ gifts }) => Object.values(gifts).flat()).filter(({ kind, name }) => kind !== 'tag' && living.get(name)?.catalog.id === 'furniture');
    expect(named.length).toBeGreaterThan(15);
    expect(named.filter(({ name }) => giving(name)[0] !== 'can').map(({ name }) => name)).toEqual([]);
  });

  it('lists such furniture apart from the gifts, so that nobody thinks it was forgotten', () => {
    const tubs = giftTagItems('浴缸', living, 'heyu')!;
    expect(tubs).toMatchObject({ refused: ['花野栖居浴缸'], unsure: [] });
    expect(tubs.items).not.toContain('花野栖居浴缸');
    expect(giftTagCount(tubs)).toBe(tubs.items.length + 1);
    expect(giftTagSamples(['花野栖居浴缸'], tubs)).not.toContain('花野栖居浴缸');
    const white = giftTagItems('白色', living, 'heyu')!;
    expect(new Set([...white.items, ...white.inferred, ...white.refused, ...white.unsure]).size).toBe(giftTagCount(white));
    // Outfits nobody can be given are not listed at all.
    for (const name of [...white.refused, ...white.unsure]) expect(living.get(name)!.catalog.id, name).toBe('furniture');
    expect(giftTagItems('水生生物')).toMatchObject({ refused: [], unsure: [] });
  });

  it('has no list before the furniture and clothes are loaded, instead of one with what cannot be given', () => {
    for (const tag of ['白色', '拖鞋', '冰箱']) expect(giftTagItems(tag), tag).toBeNull();
  });

  it('uses the verified gift colors rather than spelling and counts each flower only once', () => {
    expect(giftTagItems('白色', living, 'manna')?.inferred).not.toContain('白百合');
    expect(giftTagItems('白色', living, 'manna')?.items).toEqual(expect.arrayContaining(['白百合', '玉金美人蕉']));
    expect(giftTagItems('黄色', living, 'isaki')?.items).toContain('玉金美人蕉');
    expect(giftTagItems('木制', living, 'manna')?.inferred).toEqual([]);
    expect(giftTagItems('鲜花')?.inferred).toEqual([]);
  });

  it('counts a dish only when its recipe names that kind of ingredient', () => {
    // What the BWIKI pages of the dishes are tagged with; lobster and crab have tags of their own.
    expect([...giftTagItems('含海鲜')!.items].sort()).toEqual([
      '梦幻炝爆辣鲜饭', '梦幻蒜蓉海鲜咖', '海岸风情烤串', '海烩焗饭', '海鲜大铺面', '海鲜粥', '美味海风披萨', '蒸海鲜', '轰炸大菇肉', '鲜果叻沙海鲜',
    ].sort());
    expect(giftTagItems('含番茄')!.items).toHaveLength(11);
    const fruit = giftTagItems('含水果')!;
    expect(fruit).toMatchObject({ source: 'recipe', items: expect.arrayContaining(['竹香苹果冰', '百果甜甜圈']) });
    expect(fruit.items).toHaveLength(36);
    expect(fruit.items).not.toContain('草莓奶蛋糕'); // only strawberries
    expect(fruit.items).not.toContain('和煦花果茶'); // fruit or flowers
  });

  it('has no duplicate items within a tag', () => {
    for (const gift of tagGifts) {
      const items = giftTagItems(gift.name, living, gift.neighborId)?.items ?? [];
      expect(new Set(items).size, gift.name).toBe(items.length);
    }
  });
});
