/**
 * 《星布谷地》（Petit Planet）的花：有哪些花系、花色和配方，一种花色怎么一代代杂交出来，哪几条配方能种在一块。
 * 一块花田怎么判定见 `flowerGarden.ts`，怎么摆最好见 `flowerLayout/`。
 */

/**
 * 《星布谷地》（Petit Planet）的花：有哪些花系、花色和配方，一种花色怎么一代代杂交出来，哪几条配方能种在一块。
 * 一块花田怎么判定见 `flowerGarden.ts`，怎么摆最好见 `flowerLayout/`。
 */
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

export type MultiRecipeTopologyKind = 'single' | 'star' | 'chain' | 'disconnected';

export interface MultiRecipeTopology {
  kind: MultiRecipeTopologyKind;
  hubColor?: FlowerColorId;
  parentColors: FlowerColorId[];
  targetColors: FlowerColorId[];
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

  ['petunia', 'white', 'red', 'morning_glory'],
  ['petunia', 'white', 'purple', 'light_purple'],
  ['petunia', 'light_purple', 'light_purple', 'light_blue'],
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

// Experimental recipes are excluded from the default catalog and automatic placement.
const alternatives: typeof RAW_RECIPES = [
  ['bellflower', 'rose_pink', 'rose_pink', 'starlace'],
  ['winter_adonis', 'white', 'cream', 'frostwhite'],
  ['dahlia', 'yellow', 'orange', 'blush'],
  ['portulaca', 'white', 'fuchsia', 'pink_sunset'],
  ['portulaca', 'white', 'fuchsia', 'sunset'],
  ['canna', 'yellow', 'yellow', 'jade_gold'],
  ['canna', 'yellow', 'yellow', 'champagne'],
  ['violet', 'purple', 'pink', 'black_velvet'],
];

export const TRIAL_RECIPES: readonly FlowerRecipe[] = alternatives.map(([family, parentA, parentB, result]) => ({
  family, parentA, parentB, result, id: `${family}:${parentA}+${parentB}->${result}`,
}));

const trials = new Map(TRIAL_RECIPES.map(r => [r.id, r]));

export function trialRecipe(id?: string) {
  return id ? trials.get(id) : undefined;
}

export function flowerRoutes(family: FlowerFamilyId, selectedId?: string) {
  const recipes = getFamilyRecipes(family);
  const trial = trialRecipe(selectedId);
  return trial?.family === family ? recipes.map(r => r.result === trial.result ? trial : r)
    : [...recipes, ...TRIAL_RECIPES.filter(r => r.family === family)];
}

export function flowerKey(family: FlowerFamilyId, color: FlowerColorId): string {
  return `${family}:${color}`;
}

export function getFamilyDef(family: FlowerFamilyId): FlowerFamilyDef {
  return FLOWER_FAMILIES.find((f) => f.id === family) ?? FLOWER_FAMILIES[0];
}

export function getFlowerZhColorName(family: FlowerFamilyId, color: FlowerColorId): string {
  return FAMILY_COLOR_NAMES[family]?.[color] ?? COLOR_NAMES[color];
}

export function getFlowerIconName(family: FlowerFamilyId, color: FlowerColorId): string {
  if (family === 'violet' && color === 'purple') return getFamilyDef(family).name;
  return `${getFlowerZhColorName(family, color)}${getFamilyDef(family).name}`;
}

/** Always returns the Chinese wiki-key flower name for exact ItemIcon lookup regardless of active UI locale. */
export function getFlowerZhDisplayName(family: FlowerFamilyId, color: FlowerColorId): string {
  return getFlowerIconName(family, color);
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
    { color: 'light_blue', generation: 2 },
  ],
};

/** 对当前列出的花色按杂交代数计数，零代为基础色。 */
export function flowerColorSummary(colors: readonly { generation: number }[]) {
  const base = colors.filter(color => color.generation === 0).length;
  return { base, hybrid: colors.length - base };
}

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
  above: Set<FlowerColorId> = new Set(),
): BreedingTreeNode {
  const recipes = getFamilyRecipes(family).filter((r) => r.result === color);
  if (recipes.length === 0 || above.has(color)) {
    const registeredTier = FLOWER_COLOR_TIERS[family]?.find((tier) => tier.color === color);
    return { family, color, isBase: recipes.length === 0 && (!registeredTier || registeredTier.generation === 0), recipes: [] };
  }
  const path = new Set(above).add(color);
  return {
    family,
    color,
    isBase: false,
    recipes: recipes.map((recipe) => ({
      recipe,
      parentA: buildBreedingTree(family, recipe.parentA, path),
      parentB: buildBreedingTree(family, recipe.parentB, path),
    })),
  };
}

const qualityIndexCache = new Map<FlowerFamilyId, Map<FlowerColorId, 0 | 1 | 2 | 3>>();

/** 获取花色品质索引（0=白 1=蓝 2=紫 3=金），与全 93 色图鉴品质一致且不依赖 handbookFlowers 避免循环导入。 */
export function getFlowerQualityIndex(
  family: FlowerFamilyId,
  color: FlowerColorId,
): 0 | 1 | 2 | 3 {
  let famMap = qualityIndexCache.get(family);
  if (!famMap) {
    famMap = new Map();
    for (const tier of getFamilyColorTiers(family)) {
      const idx = Math.max(0, Math.min(3, tier.generation)) as 0 | 1 | 2 | 3;
      famMap.set(tier.color, idx);
    }
    qualityIndexCache.set(family, famMap);
  }
  return famMap.get(color) ?? 0;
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

/** 分析同一花系下多条目标配方的亲本连接拓扑（单配方 / 共享亲本星形 / 链式或复合连通 / 非连通） */
export function getMultiRecipeTopology(recipes: ReadonlyArray<FlowerRecipe>): MultiRecipeTopology {
  if (recipes.length === 0) {
    return { kind: 'single', parentColors: [], targetColors: [] };
  }
  const targetColors = Array.from(new Set(recipes.map((r) => r.result)));
  if (recipes.length === 1) {
    const r = recipes[0];
    const parents = r.parentA === r.parentB ? [r.parentA] : [r.parentA, r.parentB];
    return { kind: 'single', parentColors: parents, targetColors };
  }

  const degree = new Map<FlowerColorId, number>();
  const adj = new Map<FlowerColorId, Set<FlowerColorId>>();
  const addNode = (c: FlowerColorId) => {
    if (!adj.has(c)) adj.set(c, new Set());
    degree.set(c, (degree.get(c) ?? 0) + 1);
  };
  for (const r of recipes) {
    addNode(r.parentA);
    if (r.parentB !== r.parentA) {
      addNode(r.parentB);
      adj.get(r.parentA)!.add(r.parentB);
      adj.get(r.parentB)!.add(r.parentA);
    }
  }

  const parentColors = Array.from(adj.keys()).sort((a, b) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0));
  const hasSelfCross = recipes.some((r) => r.parentA === r.parentB);
  if (!hasSelfCross) {
    for (const candidateHub of parentColors) {
      if (recipes.every((r) => r.parentA === candidateHub || r.parentB === candidateHub)) {
        return {
          kind: 'star',
          hubColor: candidateHub,
          parentColors: [candidateHub, ...parentColors.filter((c) => c !== candidateHub)],
          targetColors,
        };
      }
    }
  }

  const visited = new Set<FlowerColorId>();
  const queue: FlowerColorId[] = [parentColors[0]];
  visited.add(parentColors[0]);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of adj.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  return {
    kind: visited.size === parentColors.length ? 'chain' : 'disconnected',
    parentColors,
    targetColors,
  };
}

/** 判断候选配方能否加入当前已选配方集合并保持亲本连通（支持星形与链式混种） */
export function canToggleMultiRecipe(
  selectedRecipes: ReadonlyArray<FlowerRecipe>,
  candidate: FlowerRecipe,
): boolean {
  if (selectedRecipes.length === 0) return true;
  if (selectedRecipes.some((r) => r.id === candidate.id)) {
    if (selectedRecipes.length <= 1) return false;
    const remaining = selectedRecipes.filter((r) => r.id !== candidate.id);
    return getMultiRecipeTopology(remaining).kind !== 'disconnected';
  }
  if (selectedRecipes[0].family !== candidate.family) return false;
  const parentSet = new Set<FlowerColorId>();
  for (const r of selectedRecipes) {
    parentSet.add(r.parentA);
    parentSet.add(r.parentB);
  }
  return parentSet.has(candidate.parentA) || parentSet.has(candidate.parentB);
}

/** 检查多配方混种组合中，已选亲本两两组合是否会触发目标集合之外的串色副产物 */
export function getMultiRecipeByproductColors(
  recipes: ReadonlyArray<FlowerRecipe>,
  trialRoute?: string,
): FlowerColorId[] {
  if (recipes.length === 0) return [];
  const family = recipes[0].family;
  const targetSet = new Set<FlowerColorId>(recipes.map((r) => r.result));
  const parentSet = new Set<FlowerColorId>();
  for (const r of recipes) {
    parentSet.add(r.parentA);
    parentSet.add(r.parentB);
  }
  const parents = Array.from(parentSet);
  const byproducts = new Set<FlowerColorId>();
  const candidate = trialRecipe(trialRoute);
  const possible =
    candidate?.family === family
      ? [
          ...FLOWER_RECIPES.filter(
            (r) =>
              !(
                r.family === family &&
                ((r.parentA === candidate.parentA && r.parentB === candidate.parentB) ||
                  (r.parentA === candidate.parentB && r.parentB === candidate.parentA))
              ),
          ),
          candidate,
        ]
      : FLOWER_RECIPES;
  for (let i = 0; i < parents.length; i++) {
    for (let j = i; j < parents.length; j++) {
      const c1 = parents[i];
      const c2 = parents[j];
      for (const r of possible) {
        if (
          r.family === family &&
          ((r.parentA === c1 && r.parentB === c2) || (r.parentA === c2 && r.parentB === c1)) &&
          !targetSet.has(r.result)
        ) {
          byproducts.add(r.result);
        }
      }
    }
  }
  return Array.from(byproducts);
}

/** 同色亲本可跨配方共享，自交颜色需额外保留一株。 */
export function minimumFlowerParents(recipes: readonly FlowerRecipe[]): number {
  const parents = new Set<FlowerColorId>();
  const selfCrosses = new Set<FlowerColorId>();
  for (const { parentA, parentB } of recipes) {
    parents.add(parentA);
    parents.add(parentB);
    if (parentA === parentB) selfCrosses.add(parentA);
  }
  return parents.size + selfCrosses.size;
}

/** 找出当前已解锁花色中「可直接一步杂交出、但尚未解锁」的新花配方 */
export function getNextUnlockableRecipes(ownedKeys: ReadonlySet<string>): FlowerRecipe[] {
  const seen = new Set<string>();
  return [...FLOWER_RECIPES, ...TRIAL_RECIPES].filter((r) => {
    const key = flowerKey(r.family, r.result);
    if (
      seen.has(key) ||
      ownedKeys.has(key) ||
      !ownedKeys.has(flowerKey(r.family, r.parentA)) ||
      !ownedKeys.has(flowerKey(r.family, r.parentB))
    ) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

/** 返回全部花系的默认基础色（商店/野外可直接获得的初代花） */
export function getAllBaseFlowerKeys(): string[] {
  const keys: string[] = [];
  for (const fam of FLOWER_FAMILIES) {
    for (const tier of getFamilyColorTiers(fam.id)) {
      if (tier.generation === 0) keys.push(flowerKey(fam.id, tier.color));
    }
  }
  return keys;
}

export function selectedFlowerRecipes(recipes: readonly FlowerRecipe[], targets: readonly FlowerColorId[]) {
  return recipes.filter(recipe => targets.includes(recipe.result));
}

/** 这么几株够不够杂交一次：两个亲本各要一株，自交要同色的两株 */
export function hasParents({ parentA, parentB }: FlowerRecipe, a: number, b: number) {
  return parentA === parentB ? a >= 2 : a >= 1 && b >= 1;
}
