/**
 * 友邻喜欢的东西里，不是料理、家具和服饰的那些：材料、果子和生物。点开小卡要写的内容从这里取。
 *
 * 材料的售价用材料价格表，怎么获得对照 gameta.gg 的材料页和树木页；生物用生物图鉴。没有资料的返回 null，不做假链接。
 * 迎客松种子没有售价资料，来源是玩家在沐雪季星区开箱得到的（不知道是哪几座星屿，所以只写到星区）。
 */
import { creatures, type Creature } from './handbookCreatures';
import type { HandbookNames } from './gameNames';
import { islets, regions } from './handbookStarsea';
import { getMaterialById, getMaterialByName, getMaterialSellPrice } from './materialPrices';
import type { LivingEntry } from './livingLookup';
import { flowerDetails } from './handbookFlowers';
import { CROP_CATALOG } from './cropPlantingData';
import { FERTILIZER_TYPES, type FertilizerTypeDef } from './fertilizer';
import { recipeByName } from './handbookCooking';
import { recipeValue } from './recipeValue';

/** 材料怎么获得：游戏物品 id → `handbook.giftWays` 下的键。「竹子」有两样，友邻要的是砍下来的材料，不是种在地里的植株（50270） */
const MATERIAL_WAYS: Readonly<Record<number, string>> = {
  30109: 'bamboo',
  30131: 'goldflux',
  30161: 'appleTree',
  30169: 'fruit',
  30266: 'fruit',
  30267: 'fruit',
  30265: 'avocadoTree',
  50000: 'gather',
};

export interface GiftItem {
  /** 游戏物品 id，背包里也用它 */
  id: string;
  /** 中文名 */
  name: string;
  /** 售价，资料里没有时是 null */
  price: number | null;
  /** `places` 是能找到它的星屿或星区 */
  material?: { way: string; places: readonly HandbookNames[] };
  creature?: Creature;
  flower?: (typeof flowerDetails)[string];
  fertilizer?: FertilizerTypeDef;
}

const items = new Map<string, GiftItem>();
for (const creature of creatures) {
  const name = creature.names['zh-CN'];
  items.set(name, { id: creature.id, name, price: creature.price, creature });
}
for (const [id, way] of Object.entries(MATERIAL_WAYS)) {
  const entry = getMaterialById(Number(id));
  if (!entry) continue;
  const places = islets.filter((islet) => islet.specialties.some(({ itemId }) => itemId === entry.id)).map(({ names }) => names);
  items.set(entry.name, { id, name: entry.name, price: entry.sellPrices[0], material: { way, places } });
}
for (const [name, flower] of Object.entries(flowerDetails)) {
  items.set(name, { id: String(flower.itemId), name, price: flower.price, flower, material: { way: 'flower', places: [] } });
}
for (const fruit of CROP_CATALOG.find(crop => crop.name === '辣椒')?.fruits ?? []) {
  items.set(fruit.name, { id: String(fruit.id), name: fruit.name, price: fruit.price, material: { way: 'pepper', places: [] } });
}
for (const type of FERTILIZER_TYPES) {
  items.set(type.zhName, { id: String(type.itemId), name: type.zhName, price: null, fertilizer: type, material: { way: 'compost', places: [] } });
}
items.set('迎客松种子', {
  id: '50367', name: '迎客松种子', price: null,
  material: { way: 'chest', places: regions.filter(({ id }) => id === 'hexia-h84').map(({ names }) => names) },
});

export const giftItem = (name: string): GiftItem | null => items.get(name) ?? null;

/** 单件礼物售价。友邻服饰没有回收价，沿用友邻衣橱的价格。料理按完美熟练度估算。 */
export function giftPrice(name: string, id: string | undefined, living: LivingEntry | undefined): number | null {
  if (living) return (living.catalog.id === 'clothing' ? living.item.neighborPrice : living.item.sell) ?? null;
  const recipe = recipeByName.get(name);
  if (recipe) return recipeValue(recipe)?.sale ?? null;
  const material = id === undefined ? getMaterialByName(name) : getMaterialById(Number(id));
  return material ? getMaterialSellPrice(material) : giftItem(name)?.price ?? null;
}
