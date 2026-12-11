/**
 * 《星布谷地》（Petit Planet）花朵杂交数据、路线反查、网格判定与最优阵型计算引擎。
 *
 * 杂交规则：
 * - 花朵九宫格（周围 8 邻域，含斜角）至少存在 1 个空位时，才会参与当天杂交判定；仅当周围 8 格全满（3×3 实心包围）时受阻；
 * - 满足空位条件的花朵会与其九宫格 8 邻域内所有可配对的同花系花朵各产生 1 次判定，新花苞落在周围 8 邻域的有效空位上；
 * - 浇水加成（核验自客户端官方配置表 BFlowerGuestWaterParticipCfg / BFlowerNpcWaterParticipCfg）：
 *   好友帮浇水 1~4 次：+10% / +25% / +35% / +45%
 *   友邻(NPC)帮浇水 1~4 次：+15% / +25% / +35% / +50%
 */

import i18n from '@/i18n';

export type FlowerCategoryId = 'permanent' | 'starsea' | 'seasonal';

export type FlowerFamilyId =
  | 'daisy'
  | 'moon_rose'
  | 'lily'
  | 'sunflower'
  | 'king_protea'
  | 'amaryllis'
  | 'dahlia'
  | 'bellflower'
  | 'violet'
  | 'canna'
  | 'portulaca'
  | 'agapanthus'
  | 'winter_adonis'
  | 'petunia';

export type FlowerColorId =
  | 'white'
  | 'yellow'
  | 'teal'
  | 'champagne'
  | 'lime'
  | 'deep_violet'
  | 'pink'
  | 'blue'
  | 'mauve'
  | 'cream'
  | 'black_velvet'
  | 'golden_yellow'
  | 'red'
  | 'tangerine'
  | 'green'
  | 'pastel_pink'
  | 'purple'
  | 'blush'
  | 'russet'
  | 'sunset'
  | 'orange'
  | 'canary'
  | 'amethyst'
  | 'coral'
  | 'sky_blue'
  | 'rose_pink'
  | 'starlace'
  | 'fuchsia'
  | 'primrose'
  | 'twilight'
  | 'night_star'
  | 'saffron'
  | 'blue_and_white'
  | 'baby_blue'
  | 'frostwhite'
  | 'jade_gold'
  | 'pink_sunset'
  | 'light_purple'
  | 'morning_glory'
  | 'light_blue';

export interface FlowerFamilyDef {
  id: FlowerFamilyId;
  name: string;
  category: FlowerCategoryId;
}

export interface FlowerRecipe {
  id: string;
  family: FlowerFamilyId;
  parentA: FlowerColorId;
  parentB: FlowerColorId;
  result: FlowerColorId;
}

export interface FlowerPlantCell {
  family: FlowerFamilyId;
  color: FlowerColorId;
}

export type BoundaryMode = 'open_grass' | 'walled';
export type SpaceMode = 'unbounded' | 'custom';
export type QuantityMode = 'fixed_pair' | 'auto_split' | 'unlimited';
export type SolveObjective = 'max_judgments' | 'max_expected';

export interface CellEvalResult {
  judgments: number;
  targetJudgments: number;
  byproductJudgments: number;
  openNeighborCount: number;
  blocked: boolean;
  producedColors: FlowerColorId[];
}

export interface GardenEvaluationOptions {
  obstacles?: ReadonlyArray<boolean>;
  boundaryMode?: BoundaryMode;
  targetFamily?: FlowerFamilyId;
  targetColor?: FlowerColorId;
}

export interface GardenEvaluation {
  totalJudgments: number;
  targetJudgments: number;
  byproductJudgments: number;
  plantedCount: number;
  blockedCount: number;
  obstacleCount: number;
  playableCount: number;
  activeSpawnSlots: number;
  boundingBoxRows: number;
  boundingBoxCols: number;
  perCell: CellEvalResult[];
  outcomeCounts: Array<{
    family: FlowerFamilyId;
    color: FlowerColorId;
    judgments: number;
    isTarget: boolean;
  }>;
}

export interface YieldDistributionBin {
  count: number;
  label: string;
  prob: number;
}

export interface YieldEstimate {
  baseRate: number;
  guestBonusPct: number;
  npcBonusPct: number;
  effectiveRate: number;
  rawExpectedTarget: number;
  expectedTargetYield: number;
  collisionLoss: number;
  atLeastOneProb: number;
  activeSpawnSlots: number;
  distribution: YieldDistributionBin[];
}

export interface SolveLayoutParams {
  family: FlowerFamilyId;
  parentA: FlowerColorId;
  parentB: FlowerColorId;
  targetColor: FlowerColorId;
  spaceMode: SpaceMode;
  rows: number;
  cols: number;
  obstacles?: ReadonlyArray<boolean>;
  boundaryMode: BoundaryMode;
  quantityMode: QuantityMode;
  countA: number;
  countB: number;
  totalCount: number;
  strictNoByproduct: boolean;
  objective: SolveObjective;
  effectiveRate: number;
}

export interface SolveLayoutResult {
  rows: number;
  cols: number;
  cells: Array<FlowerPlantCell | null>;
  obstacles: boolean[];
  boundaryMode: BoundaryMode;
  usedA: number;
  usedB: number;
  unusedA: number;
  unusedB: number;
  bestSplit?: { countA: number; countB: number };
}

export interface BreedingTreeNode {
  family: FlowerFamilyId;
  color: FlowerColorId;
  isBase: boolean;
  recipes: Array<{
    recipe: FlowerRecipe;
    parentA: BreedingTreeNode;
    parentB: BreedingTreeNode;
  }>;
}

export const FLOWER_CATEGORIES: ReadonlyArray<{ id: FlowerCategoryId | 'all'; label: string }> = [
  { id: 'all', label: '全部花系' },
  { id: 'permanent', label: '常驻花卉' },
  { id: 'starsea', label: '星海花种' },
  { id: 'seasonal', label: '赛季限定' },
];

export const FLOWER_FAMILIES: readonly FlowerFamilyDef[] = [
  { id: 'daisy', name: '雏菊', category: 'permanent' },
  { id: 'moon_rose', name: '月季', category: 'permanent' },
  { id: 'lily', name: '百合', category: 'permanent' },
  { id: 'sunflower', name: '向日葵', category: 'permanent' },
  { id: 'king_protea', name: '帝王花', category: 'permanent' },
  { id: 'amaryllis', name: '朱顶红', category: 'permanent' },
  { id: 'dahlia', name: '小丽花', category: 'starsea' },
  { id: 'bellflower', name: '风铃草', category: 'starsea' },
  { id: 'violet', name: '紫罗兰', category: 'starsea' },
  { id: 'canna', name: '美人蕉', category: 'starsea' },
  { id: 'portulaca', name: '大花马齿苋', category: 'starsea' },
  { id: 'agapanthus', name: '百子莲', category: 'starsea' },
  { id: 'petunia', name: '矮牵牛', category: 'permanent' },
  { id: 'winter_adonis', name: '冰凌花', category: 'seasonal' },
];

export const WATER_BONUS_INFO = {
  guest: [
    { count: 1, percent: 10 },
    { count: 2, percent: 25 },
    { count: 3, percent: 35 },
    { count: 4, percent: 45 },
  ],
  npc: [
    { count: 1, percent: 15 },
    { count: 2, percent: 25 },
    { count: 3, percent: 35 },
    { count: 4, percent: 50 },
  ],
} as const;

const FAMILY_COLOR_NAMES: Partial<Record<FlowerFamilyId, Partial<Record<FlowerColorId, string>>>> = {
  bellflower: { coral: '浅粉', sky_blue: '淡蓝', rose_pink: '绯粉', starlace: '星漫' },
  amaryllis: { orange: '橘' },
  winter_adonis: { sky_blue: '浅蓝' },
  agapanthus: { baby_blue: '摇蓝' },
  portulaca: { sunset: '绮霞' },
  violet: { fuchsia: '嫣红', primrose: '鹅黄', twilight: '嫣夜', black_velvet: '雾绒' },
};

const COLOR_NAMES: Record<FlowerColorId, string> = {
  white: '白',
  yellow: '黄',
  teal: '青',
  champagne: '香槟',
  lime: '青夏',
  deep_violet: '堇紫',
  pink: '粉',
  blue: '蓝',
  mauve: '紫霞',
  cream: '奶黄',
  black_velvet: '黑绒',
  golden_yellow: '灿黄',
  red: '红',
  tangerine: '炽橙',
  green: '绿',
  pastel_pink: '淡粉',
  purple: '紫',
  blush: '奶桃',
  russet: '瑰茶',
  sunset: '炽霞',
  orange: '橙',
  canary: '雀黄',
  amethyst: '嫣紫',
  coral: '浅粉',
  sky_blue: '淡蓝',
  rose_pink: '绯粉',
  starlace: '星漫',
  fuchsia: '嫣红',
  primrose: '鹅黄',
  twilight: '嫣夜',
  night_star: '星什',
  saffron: '炽金',
  blue_and_white: '蓝白',
  baby_blue: '宝蓝',
  frostwhite: '寒霜',
  jade_gold: '玉金',
  pink_sunset: '霞粉',
  light_purple: '浅紫',
  morning_glory: '朝颜',
  light_blue: '浅蓝',
};

export const COLOR_SWATCHES: Record<FlowerColorId, { bg: string; fg: string; accent?: string }> = {
  white: { bg: '#f4f6f9', fg: '#2b3340' },
  yellow: { bg: '#f5d24e', fg: '#3d2d06' },
  teal: { bg: '#3cb8a8', fg: '#ffffff' },
  champagne: { bg: '#ead2a8', fg: '#443012' },
  lime: { bg: '#9ad85c', fg: '#1f360a' },
  deep_violet: { bg: '#5a3f9c', fg: '#ffffff' },
  pink: { bg: '#f398b8', fg: '#4a1428' },
  blue: { bg: '#4b8be8', fg: '#ffffff' },
  mauve: { bg: '#a478c4', fg: '#ffffff' },
  cream: { bg: '#f7e7a8', fg: '#47360d' },
  black_velvet: { bg: '#2b2633', fg: '#f4e6ff', accent: '#7c4d94' },
  golden_yellow: { bg: '#f4b728', fg: '#3e2902' },
  red: { bg: '#dc4545', fg: '#ffffff' },
  tangerine: { bg: '#f27830', fg: '#ffffff' },
  green: { bg: '#4aa865', fg: '#ffffff' },
  pastel_pink: { bg: '#f8bdd0', fg: '#4c1b2c' },
  purple: { bg: '#8458c9', fg: '#ffffff' },
  blush: { bg: '#f7b6a8', fg: '#4e2018' },
  russet: { bg: '#a84d3a', fg: '#ffffff' },
  sunset: { bg: '#e86652', fg: '#ffffff', accent: '#f5b74c' },
  orange: { bg: '#ee8833', fg: '#ffffff' },
  canary: { bg: '#f7df65', fg: '#3f3205' },
  amethyst: { bg: '#a855c9', fg: '#ffffff' },
  coral: { bg: '#f49a96', fg: '#4d1917' },
  sky_blue: { bg: '#88c9f9', fg: '#14334d' },
  rose_pink: { bg: '#e35d8a', fg: '#ffffff' },
  starlace: { bg: '#7aa7f5', fg: '#ffffff', accent: '#f6d687' },
  fuchsia: { bg: '#d63e78', fg: '#ffffff' },
  primrose: { bg: '#f4e684', fg: '#3d3408' },
  twilight: { bg: '#504282', fg: '#ffffff', accent: '#e089b8' },
  night_star: { bg: '#2f3d73', fg: '#f8e6a2', accent: '#80b6ff' },
  saffron: { bg: '#e89d22', fg: '#3c2503' },
  blue_and_white: { bg: '#7cb5f2', fg: '#162d47', accent: '#ffffff' },
  baby_blue: { bg: '#4c96e6', fg: '#ffffff' },
  frostwhite: { bg: '#dceeff', fg: '#1e3954' },
  jade_gold: { bg: '#b4c964', fg: '#2b340c', accent: '#f0c659' },
  light_purple: { bg: '#d9c2ee', fg: '#42295f' },
  morning_glory: { bg: '#a873ce', fg: '#251135' },
  light_blue: { bg: '#afd9f7', fg: '#193957' },
  pink_sunset: { bg: '#f07fa4', fg: '#ffffff', accent: '#f7bc6c' },
};

const RAW_RECIPES: ReadonlyArray<[FlowerFamilyId, FlowerColorId, FlowerColorId, FlowerColorId]> = [
  ['daisy', 'white', 'yellow', 'pastel_pink'],
  ['daisy', 'teal', 'teal', 'lime'],
  ['daisy', 'pastel_pink', 'lime', 'deep_violet'],

  ['moon_rose', 'pink', 'blue', 'mauve'],
  ['moon_rose', 'teal', 'teal', 'cream'],
  ['moon_rose', 'mauve', 'mauve', 'black_velvet'],

  ['lily', 'yellow', 'white', 'golden_yellow'],
  ['lily', 'teal', 'teal', 'mauve'],
  ['lily', 'mauve', 'mauve', 'black_velvet'],

  ['sunflower', 'yellow', 'red', 'tangerine'],
  ['sunflower', 'green', 'green', 'cream'],
  ['sunflower', 'tangerine', 'cream', 'pastel_pink'],

  ['king_protea', 'purple', 'white', 'blush'],
  ['king_protea', 'red', 'red', 'russet'],
  ['king_protea', 'russet', 'russet', 'sunset'],

  ['amaryllis', 'red', 'white', 'blush'],
  ['amaryllis', 'orange', 'orange', 'canary'],
  ['amaryllis', 'canary', 'canary', 'lime'],

  ['dahlia', 'yellow', 'teal', 'cream'],
  ['dahlia', 'yellow', 'orange', 'pastel_pink'],
  ['dahlia', 'cream', 'pastel_pink', 'blush'],
  ['dahlia', 'pastel_pink', 'pastel_pink', 'amethyst'],

  ['bellflower', 'white', 'white', 'coral'],
  ['bellflower', 'yellow', 'teal', 'sky_blue'],
  ['bellflower', 'yellow', 'coral', 'rose_pink'],
  ['bellflower', 'rose_pink', 'sky_blue', 'starlace'],

  ['violet', 'purple', 'pink', 'fuchsia'],
  ['violet', 'pink', 'teal', 'primrose'],
  ['violet', 'purple', 'fuchsia', 'twilight'],
  ['violet', 'twilight', 'twilight', 'black_velvet'],
  ['violet', 'primrose', 'twilight', 'night_star'],

  ['canna', 'red', 'orange', 'blush'],
  ['canna', 'yellow', 'yellow', 'saffron'],
  ['canna', 'saffron', 'saffron', 'jade_gold'],
  ['canna', 'blush', 'jade_gold', 'champagne'],

  ['portulaca', 'purple', 'white', 'fuchsia'],
  ['portulaca', 'purple', 'yellow', 'tangerine'],
  ['portulaca', 'white', 'fuchsia', 'blush'],
  ['portulaca', 'yellow', 'blush', 'sunset'],
  ['portulaca', 'blush', 'blush', 'pink_sunset'],

  ['agapanthus', 'blue', 'white', 'blue_and_white'],
  ['agapanthus', 'purple', 'white', 'blush'],
  ['agapanthus', 'white', 'blue_and_white', 'baby_blue'],
  ['agapanthus', 'purple', 'blush', 'black_velvet'],

  ['winter_adonis', 'orange', 'white', 'cream'],
  ['winter_adonis', 'red', 'white', 'blush'],
  ['winter_adonis', 'white', 'cream', 'sky_blue'],
  ['winter_adonis', 'white', 'sky_blue', 'frostwhite'],
];

export const FLOWER_RECIPES: readonly FlowerRecipe[] = RAW_RECIPES.map(
  ([family, parentA, parentB, result], idx) => ({
    id: `${family}:${parentA}+${parentB}->${result}#${idx}`,
    family,
    parentA,
    parentB,
    result,
  }),
);

export function flowerKey(family: FlowerFamilyId, color: FlowerColorId): string {
  return `${family}:${color}`;
}

const EN_FLOWER_CATEGORIES: Record<FlowerCategoryId | 'all', string> = {
  all: 'All Families',
  permanent: 'Permanent',
  starsea: 'Starsea',
  seasonal: 'Seasonal',
};

const EN_FLOWER_FAMILY_NAMES: Record<FlowerFamilyId, string> = {
  daisy: 'Daisy',
  moon_rose: 'Moon Rose',
  lily: 'Lily',
  sunflower: 'Sunflower',
  king_protea: 'King Protea',
  amaryllis: 'Amaryllis',
  dahlia: 'Dahlia',
  bellflower: 'Bellflower',
  violet: 'Violet',
  canna: 'Canna',
  portulaca: 'Portulaca',
  agapanthus: 'Agapanthus',
  winter_adonis: 'Winter Adonis',
  petunia: 'Petunia',
};

const EN_FAMILY_COLOR_NAMES: Partial<Record<FlowerFamilyId, Partial<Record<FlowerColorId, string>>>> = {
  bellflower: { coral: 'Soft Pink', sky_blue: 'Pale Blue', rose_pink: 'Rose Pink', starlace: 'Starlace' },
  amaryllis: { orange: 'Tangerine' },
  winter_adonis: { sky_blue: 'Ice Blue' },
  agapanthus: { baby_blue: 'Cradle Blue' },
  portulaca: { sunset: 'Rosy Sunset' },
  violet: { fuchsia: 'Fuchsia', primrose: 'Primrose', twilight: 'Twilight', black_velvet: 'Mist Velvet' },
};

const EN_COLOR_NAMES: Record<FlowerColorId, string> = {
  white: 'White',
  yellow: 'Yellow',
  teal: 'Teal',
  champagne: 'Champagne',
  lime: 'Lime',
  deep_violet: 'Deep Violet',
  pink: 'Pink',
  blue: 'Blue',
  mauve: 'Mauve',
  cream: 'Cream',
  black_velvet: 'Black Velvet',
  golden_yellow: 'Golden',
  red: 'Red',
  tangerine: 'Tangerine',
  green: 'Green',
  pastel_pink: 'Pastel Pink',
  purple: 'Purple',
  blush: 'Blush Peach',
  russet: 'Russet',
  sunset: 'Sunset',
  orange: 'Orange',
  canary: 'Canary',
  amethyst: 'Amethyst',
  coral: 'Coral',
  sky_blue: 'Sky Blue',
  rose_pink: 'Rose Pink',
  starlace: 'Starlace',
  fuchsia: 'Fuchsia',
  primrose: 'Primrose',
  twilight: 'Twilight',
  night_star: 'Night Star',
  saffron: 'Saffron',
  blue_and_white: 'Blue & White',
  baby_blue: 'Sapphire',
  frostwhite: 'Frostwhite',
  jade_gold: 'Jade Gold',
  pink_sunset: 'Pink Sunset',
  light_purple: 'Light Purple',
  morning_glory: 'Morning Glory',
  light_blue: 'Light Blue',
};

function isZhLocale(): boolean {
  return (i18n.language || '').toLowerCase().startsWith('zh');
}

export function getFlowerCategoryLabel(id: FlowerCategoryId | 'all'): string {
  if (!isZhLocale()) return EN_FLOWER_CATEGORIES[id];
  return FLOWER_CATEGORIES.find((c) => c.id === id)?.label ?? id;
}

export function getFamilyDef(family: FlowerFamilyId): FlowerFamilyDef {
  return FLOWER_FAMILIES.find((f) => f.id === family) ?? FLOWER_FAMILIES[0];
}

export function getFamilyName(family: FlowerFamilyId): string {
  if (!isZhLocale()) return EN_FLOWER_FAMILY_NAMES[family] ?? family;
  return getFamilyDef(family).name;
}

export function getColorName(family: FlowerFamilyId, color: FlowerColorId): string {
  if (!isZhLocale()) {
    return EN_FAMILY_COLOR_NAMES[family]?.[color] ?? EN_COLOR_NAMES[color];
  }
  return FAMILY_COLOR_NAMES[family]?.[color] ?? COLOR_NAMES[color];
}

export function getFlowerDisplayName(family: FlowerFamilyId, color: FlowerColorId): string {
  if (!isZhLocale()) {
    return `${getColorName(family, color)} ${getFamilyName(family)}`;
  }
  return getFlowerIconName(family, color);
}

export function getFlowerIconName(family: FlowerFamilyId, color: FlowerColorId): string {
  if (family === 'violet' && color === 'purple') return getFamilyDef(family).name;
  const label = FAMILY_COLOR_NAMES[family]?.[color] ?? COLOR_NAMES[color];
  return `${label}${getFamilyDef(family).name}`;
}

/** Always returns the Chinese wiki-key flower name for exact ItemIcon lookup regardless of active UI locale. */
export function getFlowerZhDisplayName(family: FlowerFamilyId, color: FlowerColorId): string {
  if (family === 'violet' && color === 'purple') {
    return getFamilyDef(family).name;
  }
  const colorZh = FAMILY_COLOR_NAMES[family]?.[color] ?? COLOR_NAMES[color];
  return `${colorZh}${getFamilyDef(family).name}`;
}

export function getFamilyRecipes(family: FlowerFamilyId): FlowerRecipe[] {
  return FLOWER_RECIPES.filter((r) => r.family === family);
}

const FLOWER_COLOR_TIERS: Partial<Record<FlowerFamilyId, ReadonlyArray<{ color: FlowerColorId; generation: number }>>> = {
  petunia: [
    { color: 'white', generation: 0 },
    { color: 'red', generation: 0 },
    { color: 'purple', generation: 0 },
    { color: 'light_purple', generation: 1 },
    { color: 'morning_glory', generation: 1 },
    { color: 'light_blue', generation: 1 },
  ],
};

/** 获取某花系的全部颜色及其杂交代数（0=基础色，1=一代，2=二代…） */
export function getFamilyColorTiers(
  family: FlowerFamilyId,
): Array<{ color: FlowerColorId; generation: number }> {
  const registered = FLOWER_COLOR_TIERS[family];
  if (registered) return registered.map((entry) => ({ ...entry }));
  const recipes = getFamilyRecipes(family);
  const allColors = new Set<FlowerColorId>();
  const resultColors = new Set<FlowerColorId>();
  for (const r of recipes) {
    allColors.add(r.parentA);
    allColors.add(r.parentB);
    allColors.add(r.result);
    resultColors.add(r.result);
  }
  const gen = new Map<FlowerColorId, number>();
  for (const c of allColors) {
    if (!resultColors.has(c)) gen.set(c, 0);
  }
  for (let pass = 0; pass < 6; pass++) {
    for (const r of recipes) {
      const ga = gen.get(r.parentA);
      const gb = gen.get(r.parentB);
      if (ga !== undefined && gb !== undefined) {
        const next = Math.max(ga, gb) + 1;
        const prev = gen.get(r.result);
        if (prev === undefined || next < prev) {
          gen.set(r.result, next);
        }
      }
    }
  }
  return Array.from(allColors)
    .map((color) => ({ color, generation: gen.get(color) ?? 1 }))
    .sort((a, b) => a.generation - b.generation);
}

/** 递归构建目标花色的多代繁育路径树 */
export function buildBreedingTree(
  family: FlowerFamilyId,
  color: FlowerColorId,
  visited: Set<FlowerColorId> = new Set(),
): BreedingTreeNode {
  const recipes = getFamilyRecipes(family).filter((r) => r.result === color);
  if (recipes.length === 0 || visited.has(color)) {
    const registeredTier = FLOWER_COLOR_TIERS[family]?.find((tier) => tier.color === color);
    return { family, color, isBase: recipes.length === 0 && (!registeredTier || registeredTier.generation === 0), recipes: [] };
  }
  const nextVisited = new Set(visited);
  nextVisited.add(color);
  return {
    family,
    color,
    isBase: false,
    recipes: recipes.map((recipe) => ({
      recipe,
      parentA: buildBreedingTree(family, recipe.parentA, nextVisited),
      parentB: buildBreedingTree(family, recipe.parentB, nextVisited),
    })),
  };
}

function findMatchingRecipes(
  a: FlowerPlantCell,
  b: FlowerPlantCell,
): FlowerRecipe[] {
  if (a.family !== b.family) return [];
  return FLOWER_RECIPES.filter(
    (r) =>
      r.family === a.family &&
      ((r.parentA === a.color && r.parentB === b.color) ||
        (r.parentA === b.color && r.parentB === a.color)),
  );
}

/** 根据官方浇水次数表查询加成百分比（0~4 次） */
export function getWaterBonusPct(type: 'guest' | 'npc', count: number): number {
  const clamped = Math.max(0, Math.min(4, Math.floor(count)));
  if (clamped === 0) return 0;
  return WATER_BONUS_INFO[type][clamped - 1].percent;
}

/** 结合可调基础参考概率与官方浇水倍率，计算单次判定参考成功率 */
export function computeEffectiveBreedingRate(
  baseRate: number,
  guestWaterCount: number,
  npcWaterCount: number,
): number {
  const safeBase = Math.max(0.005, Math.min(0.5, baseRate));
  const guestPct = getWaterBonusPct('guest', guestWaterCount);
  const npcPct = getWaterBonusPct('npc', npcWaterCount);
  return Math.min(0.95, safeBase * (1 + (guestPct + npcPct) / 100));
}

/** 检查一条异色配方是否存在「亲本自交串色」副产物风险 */
export function getRecipeByproductColors(
  family: FlowerFamilyId,
  parentA: FlowerColorId,
  parentB: FlowerColorId,
  targetColor: FlowerColorId,
): FlowerColorId[] {
  const colors = new Set<FlowerColorId>();
  const candidates: Array<[FlowerColorId, FlowerColorId]> =
    parentA === parentB
      ? [[parentA, parentA]]
      : [
          [parentA, parentA],
          [parentB, parentB],
          [parentA, parentB],
        ];
  for (const [c1, c2] of candidates) {
    for (const r of FLOWER_RECIPES) {
      if (
        r.family === family &&
        ((r.parentA === c1 && r.parentB === c2) || (r.parentA === c2 && r.parentB === c1)) &&
        r.result !== targetColor
      ) {
        colors.add(r.result);
      }
    }
  }
  return Array.from(colors);
}

const NEIGHBOR_DIRS_8: ReadonlyArray<readonly [number, number]> = [
  [-1, -1],
  [-1, 0],
  [-1, 1],
  [0, -1],
  [0, 1],
  [1, -1],
  [1, 0],
  [1, 1],
];

/** 按游戏真实规则计算整块花田的杂交判定次数、串色副产物与产出分布 */
export function evaluateGarden(
  rows: number,
  cols: number,
  cells: ReadonlyArray<FlowerPlantCell | null>,
  options: GardenEvaluationOptions = {},
): GardenEvaluation {
  const total = rows * cols;
  const obstacles = options.obstacles;
  const boundaryMode: BoundaryMode = options.boundaryMode ?? 'walled';
  const hasTarget = options.targetFamily !== undefined && options.targetColor !== undefined;

  const perCell: CellEvalResult[] = new Array(total);
  let totalJudgments = 0;
  let targetJudgments = 0;
  let byproductJudgments = 0;
  let plantedCount = 0;
  let blockedCount = 0;
  let obstacleCount = 0;
  let minR = rows;
  let maxR = -1;
  let minC = cols;
  let maxC = -1;

  const activeSpawnKeys = new Set<string>();
  const outcomeMap = new Map<
    string,
    { family: FlowerFamilyId; color: FlowerColorId; judgments: number; isTarget: boolean }
  >();

  const isEmpty = (r: number, c: number): boolean => {
    if (r < 0 || r >= rows || c < 0 || c >= cols) {
      return boundaryMode === 'open_grass';
    }
    const idx = r * cols + c;
    return !obstacles?.[idx] && cells[idx] === null;
  };

  for (let i = 0; i < total; i++) {
    if (obstacles?.[i]) {
      obstacleCount++;
      perCell[i] = {
        judgments: 0,
        targetJudgments: 0,
        byproductJudgments: 0,
        openNeighborCount: 0,
        blocked: false,
        producedColors: [],
      };
      continue;
    }
    const plant = cells[i];
    if (!plant) {
      perCell[i] = {
        judgments: 0,
        targetJudgments: 0,
        byproductJudgments: 0,
        openNeighborCount: 0,
        blocked: false,
        producedColors: [],
      };
      continue;
    }
    plantedCount++;
    const r = Math.floor(i / cols);
    const c = i % cols;
    if (r < minR) minR = r;
    if (r > maxR) maxR = r;
    if (c < minC) minC = c;
    if (c > maxC) maxC = c;

    const openNeighborCoords: Array<[number, number]> = [];
    for (const [dr, dc] of NEIGHBOR_DIRS_8) {
      const er = r + dr;
      const ec = c + dc;
      if (isEmpty(er, ec)) openNeighborCoords.push([er, ec]);
    }

    if (openNeighborCoords.length === 0) {
      blockedCount++;
      perCell[i] = {
        judgments: 0,
        targetJudgments: 0,
        byproductJudgments: 0,
        openNeighborCount: 0,
        blocked: true,
        producedColors: [],
      };
      continue;
    }

    let count = 0;
    let cellTarget = 0;
    let cellByproduct = 0;
    const produced = new Set<FlowerColorId>();

    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (dr === 0 && dc === 0) continue;
        const nr = r + dr;
        const nc = c + dc;
        if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
        const nIdx = nr * cols + nc;
        if (obstacles?.[nIdx]) continue;
        const neighbor = cells[nIdx];
        if (!neighbor) continue;
        const matches = findMatchingRecipes(plant, neighbor);
        if (matches.length === 0) continue;
        count++;
        totalJudgments++;

        let matchedTarget = false;
        for (const m of matches) {
          const isT =
            !hasTarget || (m.family === options.targetFamily && m.result === options.targetColor);
          if (isT) matchedTarget = true;
          produced.add(m.result);
          const key = flowerKey(m.family, m.result);
          const existing = outcomeMap.get(key);
          if (existing) {
            existing.judgments++;
          } else {
            outcomeMap.set(key, {
              family: m.family,
              color: m.result,
              judgments: 1,
              isTarget: isT,
            });
          }
        }
        if (matchedTarget) {
          cellTarget++;
          targetJudgments++;
        } else {
          cellByproduct++;
          byproductJudgments++;
        }
      }
    }

    if (count > 0) {
      for (const [er, ec] of openNeighborCoords) {
        activeSpawnKeys.add(`${er},${ec}`);
      }
    }

    perCell[i] = {
      judgments: count,
      targetJudgments: cellTarget,
      byproductJudgments: cellByproduct,
      openNeighborCount: openNeighborCoords.length,
      blocked: false,
      producedColors: Array.from(produced),
    };
  }

  const outcomeCounts = Array.from(outcomeMap.values()).sort((a, b) => {
    if (a.isTarget !== b.isTarget) return a.isTarget ? -1 : 1;
    return b.judgments - a.judgments;
  });

  return {
    totalJudgments,
    targetJudgments: hasTarget ? targetJudgments : totalJudgments,
    byproductJudgments: hasTarget ? byproductJudgments : 0,
    plantedCount,
    blockedCount,
    obstacleCount,
    playableCount: total - obstacleCount,
    activeSpawnSlots: activeSpawnKeys.size,
    boundingBoxRows: maxR >= minR ? maxR - minR + 1 : 0,
    boundingBoxCols: maxC >= minC ? maxC - minC + 1 : 0,
    perCell,
    outcomeCounts,
  };
}

/**
 * 基于空位碰撞模型 + 精确泊松二项分布（Poisson-Binomial DP），
 * 估算当前阵型在给定参考概率与浇水加成下的次日目标花色产出期望与概率分布。
 */
export function estimateYieldDistribution(
  rows: number,
  cols: number,
  cells: ReadonlyArray<FlowerPlantCell | null>,
  options: GardenEvaluationOptions & {
    baseRate: number;
    guestWaterCount: number;
    npcWaterCount: number;
  },
): YieldEstimate {
  const boundaryMode: BoundaryMode = options.boundaryMode ?? 'walled';
  const obstacles = options.obstacles;
  const guestBonusPct = getWaterBonusPct('guest', options.guestWaterCount);
  const npcBonusPct = getWaterBonusPct('npc', options.npcWaterCount);
  const effectiveRate = computeEffectiveBreedingRate(
    options.baseRate,
    options.guestWaterCount,
    options.npcWaterCount,
  );
  const evalResult = evaluateGarden(rows, cols, cells, options);

  const isEmpty = (r: number, c: number): boolean => {
    if (r < 0 || r >= rows || c < 0 || c >= cols) {
      return boundaryMode === 'open_grass';
    }
    const idx = r * cols + c;
    return !obstacles?.[idx] && cells[idx] === null;
  };

  // 为每个可出苗空位累积「落入任意新花概率」以及「目标 vs 副产物到达强度」
  const slotMap = new Map<string, { noHit: number; lambdaTarget: number; lambdaByproduct: number }>();

  for (let i = 0; i < rows * cols; i++) {
    const info = evalResult.perCell[i];
    if (!info || info.blocked || info.judgments <= 0 || info.openNeighborCount <= 0) continue;
    const r = Math.floor(i / cols);
    const c = i % cols;
    const d = info.openNeighborCount;
    const hitPerRoll = Math.min(0.9999, effectiveRate / d);
    const negLogNoHit = -Math.log(1 - hitPerRoll);
    const factorAll = Math.pow(1 - hitPerRoll, info.judgments);
    const lTarget = info.targetJudgments * negLogNoHit;
    const lByproduct = info.byproductJudgments * negLogNoHit;

    for (const [dr, dc] of NEIGHBOR_DIRS_8) {
      const er = r + dr;
      const ec = c + dc;
      if (!isEmpty(er, ec)) continue;
      const key = `${er},${ec}`;
      const existing = slotMap.get(key);
      if (existing) {
        existing.noHit *= factorAll;
        existing.lambdaTarget += lTarget;
        existing.lambdaByproduct += lByproduct;
      } else {
        slotMap.set(key, {
          noHit: factorAll,
          lambdaTarget: lTarget,
          lambdaByproduct: lByproduct,
        });
      }
    }
  }

  const slotTargetProbs: number[] = [];
  for (const slot of slotMap.values()) {
    const totalLambda = slot.lambdaTarget + slot.lambdaByproduct;
    if (totalLambda <= 0 || slot.lambdaTarget <= 0) continue;
    const anyProb = 1 - slot.noHit;
    const targetProb = anyProb * (slot.lambdaTarget / totalLambda);
    if (targetProb > 1e-9) {
      slotTargetProbs.push(Math.min(1, targetProb));
    }
  }

  // 精确泊松二项分布 DP：O(E^2)，E <= 60 时耗时 < 0.05ms
  let dp = [1];
  for (const pe of slotTargetProbs) {
    const next = new Array<number>(dp.length + 1).fill(0);
    const oneMinus = 1 - pe;
    for (let k = 0; k < dp.length; k++) {
      next[k] += dp[k] * oneMinus;
      next[k + 1] += dp[k] * pe;
    }
    dp = next;
  }

  const expectedTargetYield = slotTargetProbs.reduce((s, p) => s + p, 0);
  const rawExpectedTarget = evalResult.targetJudgments * effectiveRate;
  const collisionLoss = Math.max(0, rawExpectedTarget - expectedTargetYield);
  const atLeastOneProb = dp.length > 1 ? Math.max(0, Math.min(1, 1 - dp[0])) : 0;

  // 合并展示柱状桶：0, 1, 2, ..., maxBin+
  const maxExplicit = Math.min(5, Math.max(3, dp.length - 1));
  const distribution: YieldDistributionBin[] = [];
  for (let k = 0; k < maxExplicit; k++) {
    distribution.push({
      count: k,
      label: `${k}`,
      prob: dp[k] ?? 0,
    });
  }
  let tailProb = 0;
  for (let k = maxExplicit; k < dp.length; k++) {
    tailProb += dp[k];
  }
  if (dp.length - 1 > maxExplicit) {
    distribution.push({
      count: maxExplicit,
      label: `${maxExplicit}+`,
      prob: tailProb,
    });
  } else if (maxExplicit < dp.length) {
    distribution.push({
      count: maxExplicit,
      label: `${maxExplicit}`,
      prob: tailProb,
    });
  }

  return {
    baseRate: options.baseRate,
    guestBonusPct,
    npcBonusPct,
    effectiveRate,
    rawExpectedTarget,
    expectedTargetYield,
    collisionLoss,
    atLeastOneProb,
    activeSpawnSlots: slotMap.size,
    distribution,
  };
}

interface CandidateScore {
  targetJudgments: number;
  byproductJudgments: number;
  expectedYield: number;
  planted: number;
  bboxArea: number;
  bboxPerim: number;
}

/** 判断两个候选阵型谁更优（支持最高判定 / 最高期望，严格防串色，以及同分避串色/少撞格/少废株/紧凑度排序） */
function isBetterScore(
  a: CandidateScore,
  b: CandidateScore,
  strictNoByproduct: boolean,
  objective: SolveObjective,
): boolean {
  if (strictNoByproduct) {
    const aValid = a.byproductJudgments === 0;
    const bValid = b.byproductJudgments === 0;
    if (aValid !== bValid) return aValid;
    if (!aValid && a.byproductJudgments !== b.byproductJudgments) {
      return a.byproductJudgments < b.byproductJudgments;
    }
  }

  if (objective === 'max_expected') {
    if (Math.abs(a.expectedYield - b.expectedYield) > 1e-6) {
      return a.expectedYield > b.expectedYield;
    }
    if (a.targetJudgments !== b.targetJudgments) {
      return a.targetJudgments > b.targetJudgments;
    }
    if (a.byproductJudgments !== b.byproductJudgments) {
      return a.byproductJudgments < b.byproductJudgments;
    }
  } else {
    if (a.targetJudgments !== b.targetJudgments) {
      return a.targetJudgments > b.targetJudgments;
    }
    if (a.byproductJudgments !== b.byproductJudgments) {
      return a.byproductJudgments < b.byproductJudgments;
    }
    if (Math.abs(a.expectedYield - b.expectedYield) > 1e-6) {
      return a.expectedYield > b.expectedYield;
    }
  }

  if (a.planted !== b.planted) return a.planted < b.planted;
  if (a.bboxArea !== b.bboxArea) return a.bboxArea < b.bboxArea;
  if (a.bboxPerim !== b.bboxPerim) return a.bboxPerim < b.bboxPerim;
  return false;
}

interface FastEvalContext {
  rows: number;
  cols: number;
  openGrass: boolean;
  selfCross: boolean;
  aByproduct: boolean;
  bByproduct: boolean;
  effectiveRate: number;
  oneMinusHitByOpen: Float64Array;
  negLogByOpen: Float64Array;
  padCols: number;
  slotNoHit: Float64Array;
  slotLambdaT: Float64Array;
  slotLambdaB: Float64Array;
  touchedSlots: Int32Array;
}

function createFastEvalContext(
  rows: number,
  cols: number,
  openGrass: boolean,
  selfCross: boolean,
  aByproduct: boolean,
  bByproduct: boolean,
  effectiveRate: number,
): FastEvalContext {
  const padRows = rows + 2;
  const padCols = cols + 2;
  const padTotal = padRows * padCols;
  const slotNoHit = new Float64Array(padTotal);
  slotNoHit.fill(1);
  const clampedRate = Math.max(0.005, Math.min(0.95, effectiveRate));
  const oneMinusHitByOpen = new Float64Array(9);
  const negLogByOpen = new Float64Array(9);
  for (let d = 1; d <= 8; d++) {
    const h = Math.min(0.9999, clampedRate / d);
    oneMinusHitByOpen[d] = 1 - h;
    negLogByOpen[d] = -Math.log(1 - h);
  }
  return {
    rows,
    cols,
    openGrass,
    selfCross,
    aByproduct,
    bByproduct,
    effectiveRate: clampedRate,
    oneMinusHitByOpen,
    negLogByOpen,
    padCols,
    slotNoHit,
    slotLambdaT: new Float64Array(padTotal),
    slotLambdaB: new Float64Array(padTotal),
    touchedSlots: new Int32Array(padTotal),
  };
}

/** 高速零分配评估函数（grid: -1=障碍, 0=空位, 1=A, 2=B） */
function fastEvaluateGrid(grid: Int8Array, ctx: FastEvalContext): CandidateScore {
  const {
    rows,
    cols,
    openGrass,
    selfCross,
    aByproduct,
    bByproduct,
    oneMinusHitByOpen,
    negLogByOpen,
    padCols,
    slotNoHit,
    slotLambdaT,
    slotLambdaB,
    touchedSlots,
  } = ctx;

  let targetJudgments = 0;
  let byproductJudgments = 0;
  let planted = 0;
  let minR = rows;
  let maxR = -1;
  let minC = cols;
  let maxC = -1;
  let touchedCount = 0;

  for (let r = 0; r < rows; r++) {
    const rowOff = r * cols;
    for (let c = 0; c < cols; c++) {
      const v = grid[rowOff + c];
      if (v <= 0) continue;
      planted++;
      if (r < minR) minR = r;
      if (r > maxR) maxR = r;
      if (c < minC) minC = c;
      if (c > maxC) maxC = c;

      let openCnt = 0;
      let openMask = 0;
      let cellT = 0;
      let cellB = 0;
      const wantTarget = selfCross ? 1 : v === 1 ? 2 : 1;
      const hasSelfByproduct = !selfCross && (v === 1 ? aByproduct : bByproduct);

      for (let di = 0; di < 8; di++) {
        const nr = r + NEIGHBOR_DIRS_8[di][0];
        const nc = c + NEIGHBOR_DIRS_8[di][1];
        if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) {
          if (openGrass) {
            openCnt++;
            openMask |= 1 << di;
          }
          continue;
        }
        const nv = grid[nr * cols + nc];
        if (nv === 0) {
          openCnt++;
          openMask |= 1 << di;
        } else if (nv > 0) {
          if (nv === wantTarget) {
            cellT++;
          } else if (hasSelfByproduct && nv === v) {
            cellB++;
          }
        }
      }

      if (openCnt === 0 || (cellT === 0 && cellB === 0)) continue;
      targetJudgments += cellT;
      byproductJudgments += cellB;

      const negLogNoHit = negLogByOpen[openCnt];
      const baseNoHit = oneMinusHitByOpen[openCnt];
      const rolls = cellT + cellB;
      let factorAll = baseNoHit;
      for (let k = 1; k < rolls; k++) factorAll *= baseNoHit;
      const lT = cellT * negLogNoHit;
      const lB = cellB * negLogNoHit;

      const pr = r + 1;
      const pc = c + 1;
      for (let di = 0; di < 8; di++) {
        if ((openMask & (1 << di)) === 0) continue;
        const si = (pr + NEIGHBOR_DIRS_8[di][0]) * padCols + (pc + NEIGHBOR_DIRS_8[di][1]);
        if (slotLambdaT[si] === 0 && slotLambdaB[si] === 0) touchedSlots[touchedCount++] = si;
        slotNoHit[si] *= factorAll;
        slotLambdaT[si] += lT;
        slotLambdaB[si] += lB;
      }
    }
  }

  let expectedYield = 0;
  for (let t = 0; t < touchedCount; t++) {
    const si = touchedSlots[t];
    const totalL = slotLambdaT[si] + slotLambdaB[si];
    if (totalL > 0 && slotLambdaT[si] > 0) {
      expectedYield += (1 - slotNoHit[si]) * (slotLambdaT[si] / totalL);
    }
    slotNoHit[si] = 1;
    slotLambdaT[si] = 0;
    slotLambdaB[si] = 0;
  }

  const bboxRows = maxR >= minR ? maxR - minR + 1 : 0;
  const bboxCols = maxC >= minC ? maxC - minC + 1 : 0;

  return {
    targetJudgments,
    byproductJudgments,
    expectedYield,
    planted,
    bboxArea: bboxRows * bboxCols,
    bboxPerim: bboxRows + bboxCols,
  };
}

/** 在指定画布与数量预算 (maxA, maxB) 内求解最优阵型（核心底层求解器） */
function solveOnCanvas(
  rows: number,
  cols: number,
  obstacles: ReadonlyArray<boolean>,
  openGrass: boolean,
  selfCross: boolean,
  aByproduct: boolean,
  bByproduct: boolean,
  maxA: number,
  maxB: number,
  unlimitedQuantity: boolean,
  strictNoByproduct: boolean,
  objective: SolveObjective,
  effectiveRate: number,
): { grid: Int8Array; score: CandidateScore; usedA: number; usedB: number } {
  const total = rows * cols;
  const ctx = createFastEvalContext(
    rows,
    cols,
    openGrass,
    selfCross,
    aByproduct,
    bByproduct,
    effectiveRate,
  );

  const playable: number[] = [];
  for (let i = 0; i < total; i++) {
    if (!obstacles[i]) playable.push(i);
  }

  const baseGrid = new Int8Array(total);
  for (let i = 0; i < total; i++) {
    if (obstacles[i]) baseGrid[i] = -1;
  }

  const effMaxA = unlimitedQuantity ? playable.length : Math.min(playable.length, Math.max(0, maxA));
  const effMaxB = selfCross
    ? 0
    : unlimitedQuantity
      ? playable.length
      : Math.min(playable.length, Math.max(0, maxB));

  if (playable.length === 0 || (effMaxA === 0 && effMaxB === 0)) {
    return { grid: baseGrid, score: fastEvaluateGrid(baseGrid, ctx), usedA: 0, usedB: 0 };
  }

  // 计算可种区域重心，用于居中构造
  let centerR = 0;
  let centerC = 0;
  for (const idx of playable) {
    centerR += Math.floor(idx / cols);
    centerC += idx % cols;
  }
  centerR /= playable.length;
  centerC /= playable.length;

  const playableSortedCenter = [...playable].sort((ia, ib) => {
    const da = Math.hypot(Math.floor(ia / cols) - centerR, (ia % cols) - centerC);
    const db = Math.hypot(Math.floor(ib / cols) - centerR, (ib % cols) - centerC);
    return da - db;
  });

  const countColors = (g: Int8Array): [number, number] => {
    let a = 0;
    let b = 0;
    for (let i = 0; i < total; i++) {
      if (g[i] === 1) a++;
      else if (g[i] === 2) b++;
    }
    return [a, b];
  };

  /** 将任意初始晶格修剪到 (effMaxA, effMaxB) 预算内 */
  const fitToBudget = (raw: Int8Array): Int8Array => {
    const g = new Int8Array(raw);
    let [ua, ub] = countColors(g);
    const excess = Math.max(0, ua - effMaxA) + Math.max(0, ub - effMaxB);
    if (excess === 0) return g;

    // 大画布或超额较多时直接按距重心由近到远保留紧凑核心，避免 O(excess * planted * cells) 退化
    if (playable.length > 64 || excess > 16) {
      let keptA = 0;
      let keptB = 0;
      for (const idx of playableSortedCenter) {
        const v = g[idx];
        if (v === 1) {
          if (keptA < effMaxA) keptA++;
          else g[idx] = 0;
        } else if (v === 2) {
          if (keptB < effMaxB) keptB++;
          else g[idx] = 0;
        }
      }
      return g;
    }

    // 小画布小超额时贪心删掉边际贡献最小的对应花色
    while (ua > effMaxA || ub > effMaxB) {
      const targetColor = ua > effMaxA ? 1 : 2;
      let bestIdx = -1;
      let bestSc: CandidateScore | null = null;
      for (const idx of playable) {
        if (g[idx] !== targetColor) continue;
        g[idx] = 0;
        const sc = fastEvaluateGrid(g, ctx);
        g[idx] = targetColor;
        if (!bestSc || isBetterScore(sc, bestSc, strictNoByproduct, objective)) {
          bestSc = sc;
          bestIdx = idx;
        }
      }
      if (bestIdx === -1) break;
      g[bestIdx] = 0;
      if (targetColor === 1) ua--;
      else ub--;
    }
    return g;
  };

  /** 从空画布贪心生长构造（覆盖 1A+7B 环形、不规则地形、紧凑团块等各种非对称场景） */
  const buildGreedySeed = (startIdx: number, preferOpposite: boolean): Int8Array => {
    const g = new Int8Array(baseGrid);
    let ua = 0;
    let ub = 0;

    // 先放第一株花（异色时优先放稀缺的那一色到中心）
    const firstColor = selfCross ? 1 : effMaxA <= effMaxB && effMaxA > 0 ? 1 : effMaxB > 0 ? 2 : 1;
    g[startIdx] = firstColor;
    if (firstColor === 1) ua++;
    else ub++;

    let bestGrid = new Int8Array(g);
    let bestScore = fastEvaluateGrid(g, ctx);

    const maxSteps = Math.min(playable.length, effMaxA + effMaxB);
    for (let step = 1; step < maxSteps; step++) {
      const tryColors: number[] = [];
      if (selfCross) {
        if (ua < effMaxA) tryColors.push(1);
      } else {
        if (ua < effMaxA) tryColors.push(1);
        if (ub < effMaxB) tryColors.push(2);
      }
      if (tryColors.length === 0) break;

      // 只考虑已有花朵的 2 格邻域内空位，若全为空则考虑全部可种位
      const candidateCells: number[] = [];
      for (const idx of playableSortedCenter) {
        if (g[idx] !== 0) continue;
        const r = Math.floor(idx / cols);
        const c = idx % cols;
        let near = false;
        for (let dr = -2; dr <= 2 && !near; dr++) {
          const nr = r + dr;
          if (nr < 0 || nr >= rows) continue;
          for (let dc = -2; dc <= 2; dc++) {
            const nc = c + dc;
            if (nc < 0 || nc >= cols) continue;
            if (g[nr * cols + nc] > 0) {
              near = true;
              break;
            }
          }
        }
        if (near) candidateCells.push(idx);
      }
      const pool = candidateCells.length > 0 ? candidateCells : playableSortedCenter;

      let chosenIdx = -1;
      let chosenColor = 0;
      let chosenScore: CandidateScore | null = null;
      let chosenDist = Infinity;

      for (const idx of pool) {
        if (g[idx] !== 0) continue;
        const dist = Math.hypot(Math.floor(idx / cols) - centerR, (idx % cols) - centerC);
        for (const col of tryColors) {
          g[idx] = col;
          const sc = fastEvaluateGrid(g, ctx);
          g[idx] = 0;

          let better = false;
          if (!chosenScore) {
            better = true;
          } else if (isBetterScore(sc, chosenScore, strictNoByproduct, objective)) {
            better = true;
          } else if (
            !isBetterScore(chosenScore, sc, strictNoByproduct, objective) &&
            (preferOpposite
              ? col !== firstColor && chosenColor === firstColor
              : dist < chosenDist)
          ) {
            better = true;
          }

          if (better) {
            chosenScore = sc;
            chosenIdx = idx;
            chosenColor = col;
            chosenDist = dist;
          }
        }
      }

      if (chosenIdx === -1 || !chosenScore) break;
      g[chosenIdx] = chosenColor;
      if (chosenColor === 1) ua++;
      else ub++;

      if (isBetterScore(chosenScore, bestScore, strictNoByproduct, objective)) {
        bestScore = chosenScore;
        bestGrid = new Int8Array(g);
      }
    }

    return bestGrid;
  };

  // 构建多起点候选集合
  const candidates: Int8Array[] = [];
  const makeLatticeSeed = (
    isEmptyFn: (r: number, c: number) => boolean,
    colorFn: (r: number, c: number) => number,
  ) => {
    const g = new Int8Array(baseGrid);
    for (const idx of playable) {
      const r = Math.floor(idx / cols);
      const c = idx % cols;
      g[idx] = isEmptyFn(r, c) ? 0 : selfCross ? 1 : colorFn(r, c);
    }
    candidates.push(unlimitedQuantity ? g : fitToBudget(g));
  };

  const budgetTotal = selfCross ? effMaxA : effMaxA + effMaxB;
  const hasObstacles = playable.length < total;
  const skewedSmall = !selfCross && Math.min(effMaxA, effMaxB) <= 6 && budgetTotal <= 60;

  // 起点 1：贪心生长（中小株数、极偏配比或含地形障碍时效果最佳；大株数由下方晶格 + 局部搜索主导）
  if (budgetTotal <= 36 || skewedSmall || (hasObstacles && playable.length <= 121)) {
    candidates.push(buildGreedySeed(playableSortedCenter[0], true));
    if (playableSortedCenter.length > 2 && budgetTotal <= 28) {
      candidates.push(buildGreedySeed(playableSortedCenter[0], false));
    }
  }

  // 起点 2：开放草地下极高效的 2 行紧凑条带（适合中小株数）
  if (openGrass && rows >= 2 && cols >= 2 && budgetTotal <= cols * 2) {
    const startR = Math.max(0, Math.floor((rows - 2) / 2));
    const stripCols = Math.min(cols, Math.max(2, Math.ceil(budgetTotal / 2)));
    const startC = Math.max(0, Math.floor((cols - stripCols) / 2));
    const inStrip = (r: number, c: number) =>
      r >= startR && r < startR + 2 && c >= startC && c < startC + stripCols;
    makeLatticeSeed((r, c) => !inStrip(r, c), (r) => ((r - startR) % 2 === 0 ? 1 : 2));
    makeLatticeSeed((r, c) => !inStrip(r, c), (r, c) => ((r + c) % 2 === 0 ? 1 : 2));
  }

  // 起点 3：3×3 中心留空晶格（九宫格 8 邻域出苗下理论最高密度 8/9，无受阻花株）
  for (const [sr, sc] of [
    [1, 1],
    [0, 0],
    [1, 2],
  ] as const) {
    makeLatticeSeed(
      (r, c) => r % 3 === sr && c % 3 === sc,
      (r, c) => ((r + c) % 2 === 0 ? 1 : 2),
    );
    makeLatticeSeed((r, c) => r % 3 === sr && c % 3 === sc, (r) => (r % 2 === 0 ? 1 : 2));
    if (!selfCross) {
      makeLatticeSeed((r, c) => r % 3 === sr && c % 3 === sc, (_, c) => (c % 2 === 0 ? 1 : 2));
    }
  }

  // 起点 4：经典骑士稀疏空位晶格（兼顾更高空位冗余与更低撞格损耗）
  for (let shift = 0; shift < 5; shift += 2) {
    makeLatticeSeed((r, c) => (r + 2 * c) % 5 === shift, (r, c) => ((r + c) % 2 === 0 ? 1 : 2));
    makeLatticeSeed((r, c) => (r + 2 * c) % 5 === shift, (r) => (r % 2 === 0 ? 1 : 2));
    if (!selfCross) {
      makeLatticeSeed((r, c) => (r + 2 * c) % 5 === shift, (_, c) => (c % 2 === 0 ? 1 : 2));
    }
  }

  // 起点 5：3 行/列空位通道 + 棋盘格（适合封闭边界与严格防串色）
  for (let shift = 0; shift < 3; shift++) {
    makeLatticeSeed((r) => r % 3 === shift, (r, c) => ((r + c) % 2 === 0 ? 1 : 2));
    makeLatticeSeed((_, c) => c % 3 === shift, (r, c) => ((r + c) % 2 === 0 ? 1 : 2));
  }
  makeLatticeSeed((r, c) => (r + c) % 2 === 0, (r) => (r % 2 === 0 ? 1 : 2));
  if (!selfCross) {
    makeLatticeSeed((r, c) => (r + c) % 2 === 0, (_, c) => (c % 2 === 0 ? 1 : 2));
  }

  // 选出前若干个表现最好且互不相同的起点做精细局部搜索
  const maxSeeds = total <= 144 ? 4 : total <= 289 ? 3 : 2;
  const maxPasses = total <= 144 ? 4 : total <= 289 ? 3 : 2;
  const scoredSeeds = candidates
    .map((g) => ({ g, sc: fastEvaluateGrid(g, ctx) }))
    .sort((x, y) => (isBetterScore(x.sc, y.sc, strictNoByproduct, objective) ? -1 : 1));

  const seenKeys = new Set<string>();
  const topSeeds: Array<{ g: Int8Array; sc: CandidateScore }> = [];
  for (const item of scoredSeeds) {
    const key = item.g.join(',');
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    topSeeds.push(item);
    if (topSeeds.length >= maxSeeds) break;
  }

  let globalBestGrid = topSeeds[0].g;
  let globalBestScore = topSeeds[0].sc;

  const singleValues: number[] = selfCross ? [0, 1] : [0, 1, 2];

  for (const seed of topSeeds) {
    const cur = new Int8Array(seed.g);
    let curScore = seed.sc;
    let [ua, ub] = countColors(cur);

    for (let pass = 0; pass < maxPasses; pass++) {
      let improved = false;

      // 移动 1：单格调整（在预算允许范围内删除、添加或变色）
      for (const idx of playableSortedCenter) {
        const orig = cur[idx];
        let bestVal = orig;
        let localBest = curScore;

        for (const v of singleValues) {
          if (v === orig) continue;
          const nextUa = ua - (orig === 1 ? 1 : 0) + (v === 1 ? 1 : 0);
          const nextUb = ub - (orig === 2 ? 1 : 0) + (v === 2 ? 1 : 0);
          if (nextUa > effMaxA || nextUb > effMaxB) continue;

          cur[idx] = v;
          const sc = fastEvaluateGrid(cur, ctx);
          if (isBetterScore(sc, localBest, strictNoByproduct, objective)) {
            localBest = sc;
            bestVal = v;
          }
        }
        cur[idx] = bestVal;
        if (bestVal !== orig) {
          ua = ua - (orig === 1 ? 1 : 0) + (bestVal === 1 ? 1 : 0);
          ub = ub - (orig === 2 ? 1 : 0) + (bestVal === 2 ? 1 : 0);
          curScore = localBest;
          improved = true;
        }
      }

      // 移动 2：固定数量下的位置挪动（小画布搜全活跃空位；大画布仅搜 2 格邻域以控复杂度）
      if (!unlimitedQuantity) {
        const plantedList: number[] = [];
        const emptyList: number[] = [];
        for (const idx of playableSortedCenter) {
          if (cur[idx] > 0) plantedList.push(idx);
          else if (cur[idx] === 0) emptyList.push(idx);
        }

        const useGlobalRelocate = plantedList.length * emptyList.length <= 900;
        if (useGlobalRelocate) {
          const activeEmpties = emptyList.filter((eIdx) => {
            const er = Math.floor(eIdx / cols);
            const ec = eIdx % cols;
            for (const pIdx of plantedList) {
              if (
                Math.abs(Math.floor(pIdx / cols) - er) <= 2 &&
                Math.abs((pIdx % cols) - ec) <= 2
              ) {
                return true;
              }
            }
            return false;
          });

          for (const fromIdx of plantedList) {
            const col = cur[fromIdx];
            if (col <= 0) continue;
            let bestTo = -1;
            let localBest = curScore;
            cur[fromIdx] = 0;
            for (const toIdx of activeEmpties) {
              if (cur[toIdx] !== 0) continue;
              cur[toIdx] = col;
              const sc = fastEvaluateGrid(cur, ctx);
              cur[toIdx] = 0;
              if (isBetterScore(sc, localBest, strictNoByproduct, objective)) {
                localBest = sc;
                bestTo = toIdx;
              }
            }
            if (bestTo !== -1) {
              cur[bestTo] = col;
              curScore = localBest;
              improved = true;
            } else {
              cur[fromIdx] = col;
            }
          }
        } else if (total <= 169) {
          for (const fromIdx of plantedList) {
            const col = cur[fromIdx];
            if (col <= 0) continue;
            const fr = Math.floor(fromIdx / cols);
            const fc = fromIdx % cols;
            const r0 = Math.max(0, fr - 2);
            const r1 = Math.min(rows - 1, fr + 2);
            const c0 = Math.max(0, fc - 2);
            const c1 = Math.min(cols - 1, fc + 2);
            let bestTo = -1;
            let localBest = curScore;
            cur[fromIdx] = 0;
            for (let nr = r0; nr <= r1; nr++) {
              const rowOff = nr * cols;
              for (let nc = c0; nc <= c1; nc++) {
                const toIdx = rowOff + nc;
                if (toIdx === fromIdx || cur[toIdx] !== 0) continue;
                cur[toIdx] = col;
                const sc = fastEvaluateGrid(cur, ctx);
                cur[toIdx] = 0;
                if (isBetterScore(sc, localBest, strictNoByproduct, objective)) {
                  localBest = sc;
                  bestTo = toIdx;
                }
              }
            }
            if (bestTo !== -1) {
              cur[bestTo] = col;
              curScore = localBest;
              improved = true;
            } else {
              cur[fromIdx] = col;
            }
          }
        }
      }

      // 移动 3：异色 A/B 互换位置（不改变总株数，专治配色局部极值）
      if (!selfCross) {
        const aList: number[] = [];
        const bList: number[] = [];
        for (const idx of playableSortedCenter) {
          if (cur[idx] === 1) aList.push(idx);
          else if (cur[idx] === 2) bList.push(idx);
        }
        if (aList.length * bList.length <= 225) {
          for (const ai of aList) {
            if (cur[ai] !== 1) continue;
            let bestBi = -1;
            let localBest = curScore;
            for (const bi of bList) {
              if (cur[bi] !== 2) continue;
              cur[ai] = 2;
              cur[bi] = 1;
              const sc = fastEvaluateGrid(cur, ctx);
              cur[ai] = 1;
              cur[bi] = 2;
              if (isBetterScore(sc, localBest, strictNoByproduct, objective)) {
                localBest = sc;
                bestBi = bi;
              }
            }
            if (bestBi !== -1) {
              cur[ai] = 2;
              cur[bestBi] = 1;
              curScore = localBest;
              improved = true;
            }
          }
        }
      }

      if (!improved) break;
    }

    if (isBetterScore(curScore, globalBestScore, strictNoByproduct, objective)) {
      globalBestScore = curScore;
      globalBestGrid = new Int8Array(cur);
    }
  }

  const [usedA, usedB] = countColors(globalBestGrid);
  return { grid: globalBestGrid, score: globalBestScore, usedA, usedB };
}

/**
 * 空间 + 数量双约束最优杂交阵型求解器。
 * 支持：不限空间（无限草地自动紧凑裁剪）、自由圈定地形（含障碍物 + 开放/封闭边界切换）、
 * 指定亲本数量、按总株数自动配比 A:B、避串色/严格防串色，以及最高判定 / 最高期望双目标。
 */
export function solveOptimalFlowerLayout(params: SolveLayoutParams): SolveLayoutResult {
  const selfCross = params.parentA === params.parentB;
  const aByproduct =
    !selfCross &&
    FLOWER_RECIPES.some(
      (r) =>
        r.family === params.family &&
        r.parentA === params.parentA &&
        r.parentB === params.parentA &&
        r.result !== params.targetColor,
    );
  const bByproduct =
    !selfCross &&
    FLOWER_RECIPES.some(
      (r) =>
        r.family === params.family &&
        r.parentA === params.parentB &&
        r.parentB === params.parentB &&
        r.result !== params.targetColor,
    );

  const unbounded = params.spaceMode === 'unbounded';
  const effectiveQuantityMode: QuantityMode =
    unbounded && params.quantityMode === 'unlimited' ? 'fixed_pair' : params.quantityMode;
  const openGrass = unbounded ? true : params.boundaryMode === 'open_grass';

  const targetTotal =
    effectiveQuantityMode === 'auto_split'
      ? Math.max(2, params.totalCount)
      : selfCross
        ? Math.max(1, params.countA)
        : Math.max(1, params.countA) + Math.max(1, params.countB);

  const needsSparse = params.strictNoByproduct && (aByproduct || bByproduct);
  const areaFactor = needsSparse ? 2.4 : 1.65;
  const baseSide = Math.ceil(Math.sqrt(targetTotal * areaFactor)) + 2;
  const workRows = unbounded
    ? Math.max(6, Math.min(32, baseSide))
    : Math.max(3, Math.min(20, params.rows));
  const workCols = unbounded
    ? targetTotal <= 22
      ? Math.max(7, Math.min(14, Math.max(workRows, Math.ceil(targetTotal / 2) + 2)))
      : Math.max(7, Math.min(32, baseSide))
    : Math.max(3, Math.min(20, params.cols));
  const workObstacles = unbounded
    ? new Array<boolean>(workRows * workCols).fill(false)
    : Array.from({ length: workRows * workCols }, (_, i) => Boolean(params.obstacles?.[i]));

  let bestSolution: {
    grid: Int8Array;
    score: CandidateScore;
    usedA: number;
    usedB: number;
    reqA: number;
    reqB: number;
  } | null = null;

  if (!selfCross && effectiveQuantityMode === 'auto_split') {
    const N = Math.max(2, params.totalCount);
    const minA = Math.max(1, Math.floor(N / 3));
    const maxA = aByproduct === bByproduct ? Math.floor(N / 2) : N - minA;
    const tested = new Set<number>();

    const trySplit = (ca: number) => {
      const cb = N - ca;
      if (ca < minA || ca > maxA || cb < 1 || tested.has(ca)) return;
      tested.add(ca);
      const sol = solveOnCanvas(
        workRows,
        workCols,
        workObstacles,
        openGrass,
        false,
        aByproduct,
        bByproduct,
        ca,
        cb,
        false,
        params.strictNoByproduct,
        params.objective,
        params.effectiveRate,
      );
      if (
        !bestSolution ||
        isBetterScore(sol.score, bestSolution.score, params.strictNoByproduct, params.objective)
      ) {
        bestSolution = { ...sol, reqA: ca, reqB: cb };
      }
    };

    if (maxA - minA <= 6) {
      for (let ca = minA; ca <= maxA; ca++) {
        trySplit(ca);
      }
    } else {
      const coarse = new Set<number>([minA, maxA, Math.floor(N / 2)]);
      const midCeil = Math.ceil(N / 2);
      if (midCeil >= minA && midCeil <= maxA) coarse.add(midCeil);
      const probes = 5;
      for (let k = 1; k < probes; k++) {
        coarse.add(Math.round(minA + ((maxA - minA) * k) / probes));
      }
      for (const ca of coarse) {
        trySplit(ca);
      }
      const peakA = (bestSolution as { reqA: number } | null)?.reqA ?? Math.floor(N / 2);
      for (let delta = -2; delta <= 2; delta++) {
        trySplit(peakA + delta);
      }
    }
  } else {
    const reqA = Math.max(0, params.countA);
    const reqB = selfCross ? 0 : Math.max(0, params.countB);
    const sol = solveOnCanvas(
      workRows,
      workCols,
      workObstacles,
      openGrass,
      selfCross,
      aByproduct,
      bByproduct,
      reqA,
      reqB,
      effectiveQuantityMode === 'unlimited',
      params.strictNoByproduct,
      params.objective,
      params.effectiveRate,
    );
    bestSolution = { ...sol, reqA, reqB };
  }

  if (!bestSolution) {
    return {
      rows: workRows,
      cols: workCols,
      cells: new Array(workRows * workCols).fill(null),
      obstacles: workObstacles,
      boundaryMode: openGrass ? 'open_grass' : 'walled',
      usedA: 0,
      usedB: 0,
      unusedA: 0,
      unusedB: 0,
    };
  }

  // 不限空间模式：自动紧凑裁剪到花朵外接矩形（最小 3×3）
  if (unbounded) {
    let minR = workRows;
    let maxR = -1;
    let minC = workCols;
    let maxC = -1;
    for (let r = 0; r < workRows; r++) {
      for (let c = 0; c < workCols; c++) {
        if (bestSolution.grid[r * workCols + c] > 0) {
          if (r < minR) minR = r;
          if (r > maxR) maxR = r;
          if (c < minC) minC = c;
          if (c > maxC) maxC = c;
        }
      }
    }
    const rawR = maxR >= minR ? maxR - minR + 1 : 3;
    const rawC = maxC >= minC ? maxC - minC + 1 : 3;
    const outRows = Math.max(2, rawR);
    const outCols = Math.max(2, rawC);
    const padTop = Math.floor((outRows - rawR) / 2);
    const padLeft = Math.floor((outCols - rawC) / 2);
    const outCells = new Array<FlowerPlantCell | null>(outRows * outCols).fill(null);

    if (maxR >= minR) {
      for (let r = minR; r <= maxR; r++) {
        for (let c = minC; c <= maxC; c++) {
          const v = bestSolution.grid[r * workCols + c];
          if (v > 0) {
            const nr = r - minR + padTop;
            const nc = c - minC + padLeft;
            outCells[nr * outCols + nc] = {
              family: params.family,
              color: v === 1 ? params.parentA : params.parentB,
            };
          }
        }
      }
    }

    return {
      rows: outRows,
      cols: outCols,
      cells: outCells,
      obstacles: new Array<boolean>(outRows * outCols).fill(false),
      boundaryMode: 'open_grass',
      usedA: bestSolution.usedA,
      usedB: bestSolution.usedB,
      unusedA: Math.max(0, bestSolution.reqA - bestSolution.usedA),
      unusedB: Math.max(0, bestSolution.reqB - bestSolution.usedB),
      bestSplit:
        !selfCross && effectiveQuantityMode === 'auto_split'
          ? { countA: bestSolution.reqA, countB: bestSolution.reqB }
          : undefined,
    };
  }

  const outCells = Array.from(bestSolution.grid, (v) =>
    v <= 0 ? null : { family: params.family, color: v === 1 ? params.parentA : params.parentB },
  );

  return {
    rows: workRows,
    cols: workCols,
    cells: outCells,
    obstacles: workObstacles,
    boundaryMode: openGrass ? 'open_grass' : 'walled',
    usedA: bestSolution.usedA,
    usedB: bestSolution.usedB,
    unusedA:
      effectiveQuantityMode === 'unlimited'
        ? 0
        : Math.max(0, bestSolution.reqA - bestSolution.usedA),
    unusedB:
      effectiveQuantityMode === 'unlimited'
        ? 0
        : Math.max(0, bestSolution.reqB - bestSolution.usedB),
    bestSplit:
      !selfCross && effectiveQuantityMode === 'auto_split'
        ? { countA: bestSolution.reqA, countB: bestSolution.reqB }
        : undefined,
  };
}

/** 兼容旧调用：在封闭矩形内不限数量生成高判定最优阵型 */
export function generateOptimalLayout(
  rows: number,
  cols: number,
  family: FlowerFamilyId,
  parentA: FlowerColorId,
  parentB: FlowerColorId,
): Array<FlowerPlantCell | null> {
  const matched = FLOWER_RECIPES.find(
    (r) =>
      r.family === family &&
      ((r.parentA === parentA && r.parentB === parentB) ||
        (r.parentA === parentB && r.parentB === parentA)),
  );
  return solveOptimalFlowerLayout({
    family,
    parentA,
    parentB,
    targetColor: matched?.result ?? parentA,
    spaceMode: 'custom',
    rows,
    cols,
    boundaryMode: 'walled',
    quantityMode: 'unlimited',
    countA: rows * cols,
    countB: rows * cols,
    totalCount: rows * cols,
    strictNoByproduct: false,
    objective: 'max_judgments',
    effectiveRate: 0.08,
  }).cells;
}

/** 找出当前已解锁花色中「可直接一步杂交出、但尚未解锁」的新花配方 */
export function getNextUnlockableRecipes(ownedKeys: ReadonlySet<string>): FlowerRecipe[] {
  return FLOWER_RECIPES.filter(
    (r) =>
      ownedKeys.has(flowerKey(r.family, r.parentA)) &&
      ownedKeys.has(flowerKey(r.family, r.parentB)) &&
      !ownedKeys.has(flowerKey(r.family, r.result)),
  );
}

/** 返回全部花系的默认基础色（商店/野外可直接获得的初代花） */
export function getAllBaseFlowerKeys(): string[] {
  const keys: string[] = [];
  for (const fam of FLOWER_FAMILIES) {
    for (const tier of getFamilyColorTiers(fam.id)) {
      if (tier.generation === 0) {
        keys.push(flowerKey(fam.id, tier.color));
      }
    }
  }
  return keys;
}
