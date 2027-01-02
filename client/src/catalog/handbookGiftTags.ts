/**
 * 友邻礼物 #标签 → 物品清单。
 *
 * 友邻资料（neighbors.json，第三方整理）里的礼物标签只带几件预览（preview），没有完整清单。
 * - 水生生物（就是鱼）、海岸生物、鲜花、料理类、作物（辣椒）标签：直接用本地图鉴数据归类。
 * - 「含水果」「含番茄」「含海鲜」：食谱里有一格写明就是这类食材的菜。用龙虾、草莓的菜在游戏里标的是
 *   「含龙虾」「含草莓」，「水果类/鲜花」二选一的格子和什锦类都不标。结果和 BWIKI 菜肴页的标签一致。
 * - 甲虫、树生水果、肥料：来自 BWIKI 玩家整理的分类（neighborGiftTags.json 的 source 字段记录出处），可能不全。
 * - 家具和服饰的颜色、材质、风格、种类：见 hasGiftTag。两份图鉴比较大，由调用方加载好了传进来。
 *   服饰只列可以赠送的友邻版；无法赠送的家具单独列在 refused 中，避免误认为遗漏。
 * 赠礼花色按物品编号合并，可有多个颜色。不从花名、诱变方向或示例次序推断命中顺序。
 * 查不到的标签返回 null，卡片保持纯展示。
 */
import wiki from '@/data/handbook/neighborGiftTags.json';
import { CROP_CATALOG } from './cropPlantingData';
import { RECIPES, type CookingTag } from './recipes';
import { creatures } from './handbookCreatures';
import { flowerDetails } from './handbookFlowers';
import { neighborById, neighbors, type Gift } from './handbookNeighbors';
import type { LivingItem } from './livingCatalog';
import type { LivingEntries, LivingEntry } from './livingLookup';

/** `wiki` 用到了玩家整理的清单，可能不全；`recipe` 是菜，按料理资料归类 */
export type GiftTagSource = 'local' | 'wiki' | 'recipe';

export interface GiftTagItems {
  source: GiftTagSource;
  /** 物品中文名（与图标、翻译包的键一致） */
  items: readonly string[];
  /** 按花色推测属于这个标签的花（不在 items 里） */
  inferred: readonly string[];
  /** 符合标签但无法赠送的家具，以及尚未确认能否赠送的家具（均不包含在 items 中） */
  refused: readonly string[];
  unsure: readonly string[];
}

export const giftTagWikiSource = wiki.source;

/** 清单的总件数，包含无法赠送的家具；标签卡片与展开后的清单显示同一数字 */
export const giftTagCount = ({ items, inferred, refused, unsure }: GiftTagItems) => items.length + inferred.length + refused.length + unsure.length;

/** 赠送实测，每条只说明这一位友邻收到这一件时计入了哪一项，不推断标签之间的优先级。 */
const observedCredits: readonly [neighbor: string, item: string, credited: string, other: string][] = [
  ['tika', '拾穗丰收谷仓', '木制', '农牧装饰'],
  ['tika', '白色编织挂毯', '木制', '毛线'],
  ['manna', '黑色暖绒拖鞋', '黑色', '拖鞋'],
  ['heyu', '蓝色拼花瓷浴缸', '白色', '浴缸'],
  ['heyu', '沐芒浴缸', '白色', '浴缸'],
  ['heyu', '不知寒梅浴桶', '浴缸', '白色'],
  ['medowlyn', '冬日雪宴裙', '连衣裙', '蓝色'],
  ['harpeno', '映央小圆桌', '木制', '彩色'],
];

export function observedGiftCredit(neighborId: string, item: string) {
  const row = observedCredits.find(([id, name]) => id === neighborId && name === item);
  if (!row) return;
  const [, , credited, other] = row;
  return { credited, other };
}

/** 标签卡片上的示例最多取这么多：只露出一行，最宽的时候（窗口窄，三栏叠成一栏）放得下 22 个 */
const MAX_SAMPLES = 24;

/** 标签卡片上的示例：资料中预选的几件在前，其后为清单中的物品，不包含无法赠送的 */
export function giftTagSamples(preview: readonly string[] = [], list: GiftTagItems | null): string[] {
  if (!list) return [];
  const all = new Set([...list.items, ...list.inferred]);
  return [...new Set([...preview.filter((name) => all.has(name)), ...all])].slice(0, MAX_SAMPLES);
}

const wikiTags: Readonly<Record<string, readonly string[]>> = wiki.tags;

const previews = new Map<string, Set<string>>();
for (const neighbor of neighbors) {
  for (const gift of Object.values(neighbor.gifts).flat()) {
    if (gift.kind !== 'tag' || !gift.preview?.length) continue;
    const key = gift.name.replace(/^#/, '');
    const set = previews.get(key) ?? new Set<string>();
    for (const item of gift.preview) set.add(item);
    previews.set(key, set);
  }
}

const NONE: ReadonlySet<string> = new Set();
/** 每个标签在 BWIKI 清单和友邻资料的预览里列到的物品，服饰里混有不能送的普通款 */
const listed = new Map(Object.entries(wikiTags).map(([tag, names]) => [tag, new Set([...names, ...(previews.get(tag) ?? [])])]));

/** 友邻的体型，从大到小；友邻服饰的尺码也是这三种，写法和游戏里一样 */
export const NEIGHBOR_SIZES = { large: 'L', medium: 'M', small: 'S' } as const;
const ALL_SIZES: readonly string[] = Object.keys(NEIGHBOR_SIZES);
/** 尺码不全的部位：下装和鞋子没有大号 */
const SIZES_BY_KIND: Readonly<Record<string, readonly string[]>> = { bottoms: ['medium', 'small'], footwear: ['medium', 'small'] };

export const sizesOf = (item: Pick<LivingItem, 'kind'>): readonly string[] => SIZES_BY_KIND[item.kind] ?? ALL_SIZES;
const sizeOf = (neighborId: string): string => neighborById.get(neighborId)?.size ?? '';

/** 这件友邻服饰有的尺码，例如「M/S」；三种都有时是空，不用写 */
export function limitedSizes(item: Pick<LivingItem, 'kind'>): string {
  const sizes = sizesOf(item);
  return sizes === ALL_SIZES ? '' : Object.entries(NEIGHBOR_SIZES).filter(([size]) => sizes.includes(size)).map(([, letter]) => letter).join('/');
}

/** 任务奖励与友邻纪念礼的来源。其中无法自行制作的家具，只有在送礼界面见过的才能确认能否赠送 */
const REWARDS: ReadonlySet<string> = new Set(['完成相关备忘事项', '完成友邻亲密度事项', '友邻纪念礼获得']);
const SEEN_TO_GIVE: ReadonlySet<string> = new Set(['五角星灯柱', '小雏菊墙纸', '金竹翠影屏风', '青竹翠影床帘', '草野小花沙发', '趣味积木组']);
/** 在送礼界面确认不可选、又不属于下述类别的家具；「银杏叶长椅」可以自行制作，但同样不可选 */
const SEEN_REFUSED: ReadonlySet<string> = new Set([
  '红色复古邮筒', '旧时街区电线杆', '框式车站信息牌', '新生活薄荷小床', '生态缸', '寄念柜桌椅组', '“庆祝开业”沙发', '“博古通今”椅', '失而复得纸箱塔',
  '省时省力扫地机', '汽水啵啵灯', '星礼雪漫球', '羽栖吊椅', '粉兔懒人沙发', '松果地毯', '遥远时空香薰', '咕叽立式麦克风', '花栖礼盒雪橇', '花栖圆舞曲立柱',
  '花栖秘境双人椅', '银杏叶长椅',
]);

/** 可以赠送、无法赠送，或尚未确认 */
export type Giving = 'can' | 'refused' | 'unsure';

/**
 * 家具能否赠送。资料中没有记载，依据游戏内的送礼界面归纳：某一背包的 222 件家具中有 66 件不可选，以下规则与全部 222 件一致，
 * 未见过的可能存在例外。桥梁与坡道、星海唤舟获得的家具、相片、没有出售价格的家具，见过的均不可选；其他来源未见过不可选的，视为可以赠送。
 */
export function furnitureGiving({ name, kind, sell, craft, sources = [] }: LivingItem): Giving {
  if (kind === 'infrastructure' || sell === undefined || sources.includes('星海唤舟获得') || name.endsWith('相片') || SEEN_REFUSED.has(name)) return 'refused';
  return craft !== undefined || SEEN_TO_GIVE.has(name) || !sources.some((source) => REWARDS.has(source)) ? 'can' : 'unsure';
}

/** 能不能送给这位友邻：服饰只有友邻衣橱卖的友邻版能送，还要有对方穿的尺码 */
export const isGiftable = ({ catalog, item }: LivingEntry, neighborId: string): boolean =>
  (catalog.id === 'clothing' ? Boolean(item.neighbor) && sizesOf(item).includes(sizeOf(neighborId)) : furnitureGiving(item) === 'can');

/** 颜色、材质、风格或种类与标签同名，或列在玩家整理的清单中（「连衣裙」「眼镜」等资料中没有对应属性的标签） */
const fitsTag = ({ catalog, item }: LivingEntry, tag: string): boolean =>
  item.sub === tag || catalog.kindName(item.kind) === tag
  || [item.colors, item.materials, item.styles].some((values) => values?.includes(tag))
  || (listed.get(tag) ?? NONE).has(item.name);

/** 该家具或服饰能否凭此标签赠送给这位友邻；友邻手册的清单与图鉴的友邻筛选使用同一判断 */
export const hasGiftTag = (entry: LivingEntry, tag: string, neighborId: string): boolean => isGiftable(entry, neighborId) && fitsTag(entry, tag);

/** 清单里没有家具和服饰的玩家整理的标签 */
const OTHER_WIKI_TAGS: ReadonlySet<string> = new Set(['甲虫', '树生水果', '肥料']);

const colorsByFlower = new Map<number, string[]>();
for (const [color, ids] of Object.entries(wiki.flowerColors)) {
  for (const id of ids) colorsByFlower.set(id, [...colorsByFlower.get(id) ?? [], color]);
}

export function flowerGiftColors(id: number): readonly string[] {
  return colorsByFlower.get(id) ?? [];
}

for (const creature of creatures) {
  if (wiki.beetles.includes(Number(creature.id))) listed.get('甲虫')?.add(creature.names['zh-CN']);
}

const RECIPE_TAGS = new Set(['素菜', '荤菜', '甜点', '饮品', '烧烤', '炖菜']);
const DISH_TAGS: ReadonlySet<string> = new Set([...RECIPE_TAGS, '神秘菜肴']);

/** 「含…」标签对应的食材：只算写明这一类的格子，写明草莓、龙虾的另有「含草莓」「含龙虾」 */
const INGREDIENT_TAGS: Readonly<Record<string, readonly CookingTag[]>> = {
  含水果: ['any_fruit', 'red_fruit', 'green_fruit', 'yellow_fruit', 'blue_fruit'],
  含番茄: ['tomato'],
  含海鲜: ['any_seafood'],
};

/** 食谱里有一格写明就是这类食材的菜 */
function recipesWith(accepted: readonly CookingTag[]): string[] {
  return RECIPES
    .filter(({ ingredients }) => ingredients.some(({ accepts }) => accepts.every((id) => accepted.includes(id))))
    .map((recipe) => recipe.name);
}

function localItems(tag: string): string[] {
  switch (tag) {
    case '水生生物':
      return creatures.filter((item) => item.kind === 'fish').map((item) => item.names['zh-CN']);
    case '海岸生物':
      return creatures.filter((item) => item.kind === 'shore').map((item) => item.names['zh-CN']);
    case '鲜花':
      return Object.keys(flowerDetails);
    case '神秘菜肴':
      return RECIPES.filter((recipe) => recipe.category === 'mysterious').map((recipe) => recipe.name);
    case '辣椒':
      return CROP_CATALOG.find((crop) => crop.name === tag)?.fruits.map((fruit) => fruit.name) ?? [];
    default:
      return RECIPE_TAGS.has(tag)
        ? RECIPES.filter((recipe) => recipe.tags.includes(tag)).map((recipe) => recipe.name)
        : [];
  }
}

/** 不用家具和服饰资料就能列的标签 */
const known = new Map<string, GiftTagItems | null>();
const byLiving = new WeakMap<LivingEntries, Map<string, GiftTagItems | null>>();

function cached(lists: Map<string, GiftTagItems | null>, tag: string, make: (tag: string) => GiftTagItems | null): GiftTagItems | null {
  if (!lists.has(tag)) lists.set(tag, make(tag));
  return lists.get(tag) ?? null;
}

/** 标签和点名礼物都能从推荐理由展开。推荐与预览用同一份可赠送清单。 */
export function giftPreferenceItems(gift: Gift, living: LivingEntries, neighborId: string): GiftTagItems | null {
  if (gift.kind === 'tag') return giftTagItems(gift.name, living, neighborId);
  const entry = living.get(gift.name);
  const giving = !entry || isGiftable(entry, neighborId) ? 'can'
    : entry.catalog.id === 'furniture' ? furnitureGiving(entry.item) : 'refused';
  return {
    source: 'local', items: giving === 'can' ? [gift.name] : [], inferred: [],
    refused: giving === 'refused' ? [gift.name] : [], unsure: giving === 'unsure' ? [gift.name] : [],
  };
}

/**
 * `living` 是家具和服饰的资料；没传或还没加载完时，用得到它们的标签当作没有清单。
 * 传了就要说是哪位友邻：同一个标签，对方穿不上的服饰不在里面
 */
export function giftTagItems(tag: string): GiftTagItems | null;
export function giftTagItems(tag: string, living: LivingEntries, neighborId: string): GiftTagItems | null;
export function giftTagItems(tag: string, living?: LivingEntries, neighborId = ''): GiftTagItems | null {
  const key = tag.replace(/^#/, '');
  const own = cached(known, key, knownItems);
  if (own || !living?.size) return own;
  if (!byLiving.has(living)) byLiving.set(living, new Map());
  return cached(byLiving.get(living)!, `${sizeOf(neighborId)} ${key}`, () => livingItems(key, living, neighborId));
}

function knownItems(key: string): GiftTagItems | null {
  const all = (source: GiftTagSource, items: readonly string[]): GiftTagItems => ({ source, items, inferred: [], refused: [], unsure: [] });
  const ingredient = INGREDIENT_TAGS[key];
  if (ingredient) return all('recipe', recipesWith(ingredient));
  if (OTHER_WIKI_TAGS.has(key)) return all('wiki', [...(listed.get(key) ?? NONE)]);
  const items = localItems(key);
  return items.length ? all(DISH_TAGS.has(key) ? 'recipe' : 'local', items) : null;
}

function livingItems(key: string, living: LivingEntries, neighborId: string): GiftTagItems | null {
  const fitting = [...living.values()].filter((entry) => fitsTag(entry, key));
  const names = (entries: readonly LivingEntry[]) => entries.map(({ item }) => item.name);
  const items = names(fitting.filter((entry) => isGiftable(entry, neighborId)));
  for (const [name, detail] of Object.entries(flowerDetails)) {
    if (flowerGiftColors(detail.itemId).includes(key)) items.push(name);
  }
  const furniture = (giving: Giving) => names(fitting.filter(({ catalog, item }) => catalog.id === 'furniture' && furnitureGiving(item) === giving));
  const refused = furniture('refused');
  const unsure = furniture('unsure');
  if (!items.length && !refused.length && !unsure.length) return null;
  return { source: listed.has(key) ? 'wiki' : 'local', items, inferred: [], refused, unsure };
}
