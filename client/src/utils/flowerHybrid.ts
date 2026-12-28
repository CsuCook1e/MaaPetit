/**
 * 《星布谷地》（Petit Planet）花朵杂交数据、路线反查、网格判定与最优阵型计算引擎。
 *
 * 模型来源与版本：
 * - 实测模型来源：社区研究仓库 kazari-qwp/petit-planet-flower-breeding（截至 2026-12-26/27，171 块田 / 890 株子代）。
 * - M3（默认实测模型 · 发起花锁定）：全田花株按随机顺位依次行动；每株至多主动发起 1 次，在周围 8 格
 *   未锁定的同花系邻株中均匀随机选 1 株（含无配方的同花系邻株，因而无效同种邻株会抢占配对机会）。
 *   配方无效或判定失败时仅锁定发起花，成功时锁定双方并落苗（满 4 访客浇水单次产出率 ≈ 40.6%，
 *   其中新色占比 q_new ≈ 28.09%、亲本复制占比 ≈ 71.91%）。
 * - M1（候选对照模型 · 双亲锁定）：同 M3 的随机顺位与同花系随机选邻，但配方无效或失败时双方同时锁定
 *   （满 4 访客浇水单次产出率 ≈ 60.4%）。M1 与 M3 仍待社区 #12 受控实验进一步区分，并非已确认游戏源码。
 * - 空间与出苗规则（保留 #948 / #965 修正）：
 *   八方向配对；出苗优先使用上下左右 4 格空位，四向全堵时兜底使用四个斜角空位；
 *   仅当周围 8 格均无有效空位时本株才记为受阻（不发起判定，但仍可作为邻株的配对亲本）。
 * - 浇水加成（核验自客户端官方配置表 BFlowerGuestWaterParticipCfg / BFlowerNpcWaterParticipCfg）：
 *   好友帮浇水 1~4 次：+10% / +25% / +35% / +45%
 *   友邻(NPC)帮浇水 1~4 次：+15% / +25% / +35% / +50%
 */

import {
  DEFAULT_BREEDING_MODEL,
  EMPIRICAL_HISTORICAL_PER_NEIGHBOR,
  EMPIRICAL_NEW_COLOR_SHARE,
  MODEL_DEFAULT_BASE_RATE_PCT,
  QUALITY_GRADE_NAMES,
  computeEmpiricalYieldDistribution,
  type BreedingModel,
  type EmpiricalNeighborEdge,
  type EmpiricalPlantInput,
  type QualityGradeName,
  type QualityYieldBreakdown,
  type YieldDistributionOptions,
  type YieldEstimationMethod,
} from './flowerYield';

export {
  DEFAULT_BREEDING_MODEL,
  EMPIRICAL_HISTORICAL_PER_NEIGHBOR,
  EMPIRICAL_NEW_COLOR_SHARE,
  MODEL_DEFAULT_BASE_RATE_PCT,
  QUALITY_GRADE_NAMES,
};
export type {
  BreedingModel,
  QualityGradeName,
  QualityYieldBreakdown,
  YieldDistributionOptions,
  YieldEstimationMethod,
};

import {
  DIAG_SPAWN_DIRS,
  EXPANDED_SEARCH_SIDE,
  FlowerSearchInterrupted,
  NEIGHBOR_DC8,
  NEIGHBOR_DR8,
  PAIR_DIRS,
  SPAWN_COUNT,
  SPAWN_DIRS,
  createFastEvalContext,
  createScoringContext,
  fastEvaluateGrid,
  fastEvaluateMultiGrid,
  isBetterScore,
  preferredSpawnMask,
  resolveSpawnMask,
  scanPaddedFlower,
  type CandidateScore,
  type FastMultiEvalContext,
} from './flowerEmpiricalEval';
import { solveOptimalPairLayout } from './flowerPairSolver';
import {
  MULTI_SEARCH_SIDE,
  assignStarSecondaryColors,
  cropUnboundedMultiGrid,
  solveMultiColorOnCanvas,
} from './flowerMultiSolver';

export {
  EXPANDED_SEARCH_SIDE,
  FlowerSearchInterrupted,
  SPAWN_COUNT,
  createFastEvalContext,
  fastEvaluateGrid,
  fastEvaluateMultiGrid,
  isBetterScore,
  preferredSpawnMask,
  resolveSpawnMask,
  scanPaddedFlower,
};
export type { CandidateScore, FastMultiEvalContext };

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

export const CUSTOM_GARDEN_MAX_SIZE = 32;
export const MAX_PLACEMENT_SIDE = 15;

/** 开放草地外仍有出苗位。仅不限空间的无障碍自动阵型可按花株占地判限。 */
export function canTrimForPlacement(
  spaceMode: SpaceMode, boundary: BoundaryMode,
  garden: Pick<GardenEvaluation, 'obstacleCount' | 'boundingBoxRows' | 'boundingBoxCols'>,
) {
  const { obstacleCount, boundingBoxRows, boundingBoxCols } = garden;
  return spaceMode === 'unbounded' && boundary === 'open_grass' && !obstacleCount &&
    boundingBoxRows > 0 && boundingBoxCols > 0 && Math.max(boundingBoxRows, boundingBoxCols) <= MAX_PLACEMENT_SIDE;
}

export interface CellEvalResult {
  judgments: number;
  targetJudgments: number;
  byproductJudgments: number;
  /** 周围 8 格中无配方的同花系邻株数（在 M1/M3 实测模型下会抢占本株的随机配对机会）。 */
  invalidNeighbors: number;
  /** 实际生效的出苗空位数（优先上下左右 1～4 格；四向全堵时兜底统计斜角 1～4 格；全堵为 0）。 */
  openNeighborCount: number;
  /** 是否因上下左右四向全被遮挡而启用了斜角出苗兜底。 */
  diagonalFallback: boolean;
  blocked: boolean;
  producedColors: FlowerColorId[];
}

export interface GardenEvaluationOptions {
  trialRoute?: string;
  obstacles?: ReadonlyArray<boolean>;
  boundaryMode?: BoundaryMode;
  targetFamily?: FlowerFamilyId;
  targetColor?: FlowerColorId;
  /** 多配方混种时可同时指定多个目标产出花色（优先级高于 targetColor） */
  targetColors?: ReadonlyArray<FlowerColorId>;
  breedingModel?: BreedingModel;
}

export interface GardenEvaluation {
  totalJudgments: number;
  targetJudgments: number;
  byproductJudgments: number;
  /** 全盘活跃花株指向无配方同花系邻株的有向邻接总数（反映无效同种干扰强度）。 */
  invalidNeighborPairs: number;
  plantedCount: number;
  blockedCount: number;
  obstacleCount: number;
  playableCount: number;
  activeSpawnSlots: number;
  boundingBoxRows: number;
  boundingBoxCols: number;
  spawnCompetition: number[];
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

export interface PerTargetYield {
  family: FlowerFamilyId;
  color: FlowerColorId;
  judgments: number;
  expectedYield: number;
}

export interface YieldEstimate {
  breedingModel: BreedingModel;
  newColorShare: number;
  baseRate: number;
  guestBonusPct: number;
  npcBonusPct: number;
  effectiveRate: number;
  effectiveTargetAttempts: number;
  rawExpectedTarget: number;
  expectedTargetYield: number;
  expectedByproductYield: number;
  expectedCloneYield: number;
  expectedTotalOffspring: number;
  atLeastOneProb: number;
  activeSpawnSlots: number;
  maxPossibleYield: number;
  estimationMethod: YieldEstimationMethod;
  sampleCount?: number;
  pmf: number[];
  distribution: YieldDistributionBin[];
  perTargetYields: PerTargetYield[];
  /** M1/M3 实测模型下的分品质（白/蓝/紫/金）新色与亲本复制联合分布，用于共享每日限额试算。 */
  byQuality: QualityYieldBreakdown[];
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
  breedingModel?: BreedingModel;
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

export type MultiRecipeTopologyKind = 'single' | 'star' | 'chain' | 'disconnected';

export interface MultiRecipeTopology {
  kind: MultiRecipeTopologyKind;
  hubColor?: FlowerColorId;
  parentColors: FlowerColorId[];
  targetColors: FlowerColorId[];
}

export interface SolveMultiRecipeParams {
  family: FlowerFamilyId;
  recipes: ReadonlyArray<FlowerRecipe>;
  /** 目标花色的优先级，数字越大越优先。同级目标沿用均衡分配。 */
  targetRanks?: Partial<Record<FlowerColorId, number>>;
  spaceMode: SpaceMode;
  rows: number;
  cols: number;
  obstacles?: ReadonlyArray<boolean>;
  boundaryMode: BoundaryMode;
  quantityMode: QuantityMode;
  /** 每种亲本花色的株数预算（仅 fixed_pair 模式生效） */
  colorCounts: Partial<Record<FlowerColorId, number>>;
  totalCount: number;
  strictNoByproduct: boolean;
  objective: SolveObjective;
  effectiveRate: number;
  breedingModel?: BreedingModel;
}

export interface SolveMultiRecipeResult {
  rows: number;
  cols: number;
  cells: Array<FlowerPlantCell | null>;
  obstacles: boolean[];
  boundaryMode: BoundaryMode;
  parentColors: FlowerColorId[];
  usedByColor: Partial<Record<FlowerColorId, number>>;
  unusedByColor: Partial<Record<FlowerColorId, number>>;
  totalUsed: number;
  totalUnused: number;
  bestSplitByColor?: Partial<Record<FlowerColorId, number>>;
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
  trialRoute?: string,
): FlowerRecipe[] {
  if (a.family !== b.family) return [];
  // A disputed alternative replaces the product of that pair for this simulation only.
  const trial = trialRecipe(trialRoute);
  if (trial?.family === a.family && ((a.color === trial.parentA && b.color === trial.parentB) ||
    (a.color === trial.parentB && b.color === trial.parentA))) return [trial];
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

const qualityIndexCache = new Map<FlowerFamilyId, Map<FlowerColorId, 0 | 1 | 2 | 3>>();

/** 获取花色品质索引（0=白 1=蓝 2=紫 3=金），与全 93 色图鉴品质一致且不依赖 handbookFlowers 避免循环导入。 */
export function getFlowerQualityIndex(
  family: FlowerFamilyId,
  color: FlowerColorId,
): 0 | 1 | 2 | 3 {
  if (family === 'petunia' && color === 'light_blue') return 2;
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

/** 结合可调基础参考概率与官方浇水倍率，计算单次判定参考成功率 */
export function computeEffectiveBreedingRate(
  baseRate: number,
  guestWaterCount: number,
  npcWaterCount: number,
): number {
  const safeBase = Math.max(0.005, Math.min(0.95, baseRate));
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


/** 计算整块花田的杂交判定次数、串色副产物与产出分布。 */
export function evaluateGarden(
  rows: number,
  cols: number,
  cells: ReadonlyArray<FlowerPlantCell | null>,
  options: GardenEvaluationOptions = {},
): GardenEvaluation {
  const total = rows * cols;
  const obstacles = options.obstacles;
  const boundaryMode: BoundaryMode = options.boundaryMode ?? 'walled';
  const targetColorSet =
    options.targetColors && options.targetColors.length > 0
      ? new Set<FlowerColorId>(options.targetColors)
      : options.targetColor !== undefined
        ? new Set<FlowerColorId>([options.targetColor])
        : null;
  const hasTarget = options.targetFamily !== undefined && targetColorSet !== null;

  const spawnCompetition = new Array<number>(total).fill(0);
  const perCell: CellEvalResult[] = new Array(total);
  let totalJudgments = 0;
  let targetJudgments = 0;
  let byproductJudgments = 0;
  let invalidNeighborPairs = 0;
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
        invalidNeighbors: 0,
        openNeighborCount: 0,
        diagonalFallback: false,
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
        invalidNeighbors: 0,
        openNeighborCount: 0,
        diagonalFallback: false,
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

    const mask = resolveSpawnMask(r, c, isEmpty);
    const diagonalFallback = mask > 15;
    const openNeighborCoords: Array<[number, number]> = [];
    for (let di = 0; di < PAIR_DIRS.length; di++) {
      if (mask & (1 << di)) openNeighborCoords.push([r + NEIGHBOR_DR8[di], c + NEIGHBOR_DC8[di]]);
    }

    if (openNeighborCoords.length === 0) {
      blockedCount++;
      perCell[i] = {
        judgments: 0,
        targetJudgments: 0,
        byproductJudgments: 0,
        invalidNeighbors: 0,
        openNeighborCount: 0,
        diagonalFallback: false,
        blocked: true,
        producedColors: [],
      };
      continue;
    }

    let count = 0;
    let cellTarget = 0;
    let cellByproduct = 0;
    let cellInvalid = 0;
    const produced = new Set<FlowerColorId>();

    for (const [dr, dc] of PAIR_DIRS) {
      const nr = r + dr;
      const nc = c + dc;
      if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
      const nIdx = nr * cols + nc;
      if (obstacles?.[nIdx]) continue;
      const neighbor = cells[nIdx];
      if (!neighbor) continue;
      const matches = findMatchingRecipes(plant, neighbor, options.trialRoute);
      if (matches.length === 0) {
        if (neighbor.family === plant.family) {
          cellInvalid++;
          invalidNeighborPairs++;
        }
        continue;
      }
      count++;
      totalJudgments++;
      let matchedTarget = false;
      for (const m of matches) {
        const isT =
          !hasTarget ||
          (m.family === options.targetFamily && (targetColorSet?.has(m.result) ?? false));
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

    if (count > 0) {
      for (const [er, ec] of openNeighborCoords) {
        if (er >= 0 && ec >= 0 && er < rows && ec < cols) spawnCompetition[er * cols + ec] += count;
        activeSpawnKeys.add(`${er},${ec}`);
      }
    }

    perCell[i] = {
      judgments: count,
      targetJudgments: cellTarget,
      byproductJudgments: cellByproduct,
      invalidNeighbors: cellInvalid,
      openNeighborCount: openNeighborCoords.length,
      diagonalFallback,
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
    invalidNeighborPairs,
    plantedCount,
    blockedCount,
    obstacleCount,
    playableCount: total - obstacleCount,
    activeSpawnSlots: activeSpawnKeys.size,
    boundingBoxRows: maxR >= minR ? maxR - minR + 1 : 0,
    boundingBoxCols: maxC >= minC ? maxC - minC + 1 : 0,
    spawnCompetition,
    perCell,
    outcomeCounts,
  };
}

/** 将离散 PMF 合并为柱状展示桶：0, 1, ..., maxExplicit (超出时合并为 maxExplicit+)。 */
function buildYieldDistributionBins(pmf: readonly number[]): YieldDistributionBin[] {
  const maxYield = Math.max(0, pmf.length - 1);
  const maxExplicit = Math.min(5, maxYield);
  const distribution: YieldDistributionBin[] = [];
  for (let k = 0; k < maxExplicit; k++) {
    distribution.push({
      count: k,
      label: `${k}`,
      prob: pmf[k] ?? 0,
    });
  }
  let tailProb = 0;
  for (let k = maxExplicit; k < pmf.length; k++) {
    tailProb += pmf[k];
  }
  distribution.push({
    count: maxExplicit,
    label: maxYield > maxExplicit ? `${maxExplicit}+` : `${maxExplicit}`,
    prob: tailProb,
  });
  return distribution;
}

/**
 * 估算当前阵型在指定杂交模型、参考概率与浇水加成下的次日目标花色产出期望与概率分布：
 * - breedingModel = 'm3' / 'm1'：按社区实测逐株选邻锁定模型（含无效同种邻株抢占与亲本复制分品质统计）；
 */
export function estimateYieldDistribution(
  rows: number,
  cols: number,
  cells: ReadonlyArray<FlowerPlantCell | null>,
  options: GardenEvaluationOptions &
    YieldDistributionOptions & {
      baseRate: number;
      guestWaterCount: number;
      npcWaterCount: number;
      newColorShare?: number;
    },
): YieldEstimate {
  const breedingModel: BreedingModel = options.breedingModel ?? 'm3';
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
  const targetColorSet =
    options.targetColors && options.targetColors.length > 0
      ? new Set<FlowerColorId>(options.targetColors)
      : options.targetColor !== undefined
        ? new Set<FlowerColorId>([options.targetColor])
        : null;
  const hasTarget = options.targetFamily !== undefined && targetColorSet !== null;

  const isEmpty = (r: number, c: number): boolean => {
    if (r < 0 || r >= rows || c < 0 || c >= cols) {
      return boundaryMode === 'open_grass';
    }
    const idx = r * cols + c;
    return !obstacles?.[idx] && cells[idx] === null;
  };

  const targetOutcomes = evalResult.outcomeCounts.filter((o) => o.isTarget);
  const targetKeyToIdx = new Map<string, number>();
  for (let i = 0; i < targetOutcomes.length; i++) {
    targetKeyToIdx.set(flowerKey(targetOutcomes[i].family, targetOutcomes[i].color), i);
  }

    const newColorShare = Math.max(
      0,
      Math.min(1, options.newColorShare ?? EMPIRICAL_NEW_COLOR_SHARE),
    );
    const totalCells = rows * cols;
    const cellToPlantIdx = new Int32Array(totalCells).fill(-1);
    const plantedIndices: number[] = [];
    for (let i = 0; i < totalCells; i++) {
      if (obstacles?.[i] || !cells[i]) continue;
      cellToPlantIdx[i] = plantedIndices.length;
      plantedIndices.push(i);
    }

    const slotKeyToId = new Map<string, number>();
    const getSlotId = (er: number, ec: number): number => {
      const key = `${er},${ec}`;
      let id = slotKeyToId.get(key);
      if (id === undefined) {
        id = slotKeyToId.size;
        slotKeyToId.set(key, id);
      }
      return id;
    };

    const empPlants: EmpiricalPlantInput[] = plantedIndices.map((cellIdx) => {
      const plant = cells[cellIdx]!;
      const r = Math.floor(cellIdx / cols);
      const c = cellIdx % cols;
      const orthoSlots: number[] = [];
      const diagSlots: number[] = [];
      for (let di = 0; di < SPAWN_DIRS.length; di++) {
        const er = r + SPAWN_DIRS[di][0];
        const ec = c + SPAWN_DIRS[di][1];
        if (isEmpty(er, ec)) orthoSlots.push(getSlotId(er, ec));
      }
      for (let di = 0; di < DIAG_SPAWN_DIRS.length; di++) {
        const er = r + DIAG_SPAWN_DIRS[di][0];
        const ec = c + DIAG_SPAWN_DIRS[di][1];
        if (isEmpty(er, ec)) diagSlots.push(getSlotId(er, ec));
      }

      const neighbors: EmpiricalNeighborEdge[] = [];
      for (const [dr, dc] of PAIR_DIRS) {
        const nr = r + dr;
        const nc = c + dc;
        if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
        const nIdx = nr * cols + nc;
        const neighborPlantIdx = cellToPlantIdx[nIdx];
        if (neighborPlantIdx === -1) continue;
        const neighbor = cells[nIdx]!;
        if (neighbor.family !== plant.family) continue;

        const matches = findMatchingRecipes(plant, neighbor, options.trialRoute);
        if (matches.length === 0) {
          neighbors.push({
            neighborIdx: neighborPlantIdx,
            recipeKind: 0,
            targetIdx: -1,
            resultQuality: 0,
          });
          continue;
        }
        // Each canonical (family, parentA, parentB) pair in FLOWER_RECIPES has a unique result
        // (and trialRoute substitutes that single outcome); prefer a target-matching recipe defensively
        // if multiple outcomes are ever registered for the same parent pair.
        const m =
          matches.find(
            (r) =>
              !hasTarget ||
              (r.family === options.targetFamily && (targetColorSet?.has(r.result) ?? false)),
          ) ?? matches[0];
        const isT =
          !hasTarget ||
          (m.family === options.targetFamily && (targetColorSet?.has(m.result) ?? false));
        const tk = flowerKey(m.family, m.result);
        const tIdx = isT ? (targetKeyToIdx.get(tk) ?? -1) : -1;
        neighbors.push({
          neighborIdx: neighborPlantIdx,
          recipeKind: isT && tIdx !== -1 ? 1 : 2,
          targetIdx: tIdx,
          resultQuality: getFlowerQualityIndex(m.family, m.result),
        });
      }

      return {
        quality: getFlowerQualityIndex(plant.family, plant.color),
        orthoSlots,
        diagSlots,
        neighbors,
      };
    });

    const empRes = computeEmpiricalYieldDistribution(
      empPlants,
      slotKeyToId.size,
      targetOutcomes.length,
      breedingModel,
      effectiveRate,
      { seed: options.seed, sampleCount: options.sampleCount, newColorShare },
    );

    const rawExpectedTarget = empRes.effectiveTargetAttempts * effectiveRate * newColorShare;
    const perTargetYields: PerTargetYield[] = targetOutcomes.map((o, idx) => ({
      family: o.family,
      color: o.color,
      judgments: o.judgments,
      expectedYield: empRes.perTargetExpected[idx] ?? 0,
    }));

    return {
      breedingModel,
      newColorShare,
      baseRate: options.baseRate,
      guestBonusPct,
      npcBonusPct,
      effectiveRate,
      effectiveTargetAttempts: empRes.effectiveTargetAttempts,
      rawExpectedTarget,
      expectedTargetYield: empRes.expectedTargetYield,
      expectedByproductYield: empRes.expectedByproductYield,
      expectedCloneYield: empRes.expectedCloneYield,
      expectedTotalOffspring: empRes.expectedTotalOffspring,
      atLeastOneProb: empRes.atLeastOneProb,
      activeSpawnSlots: evalResult.activeSpawnSlots,
      maxPossibleYield: empRes.maxPossibleYield,
      estimationMethod: empRes.estimationMethod,
      ...(empRes.sampleCount !== undefined ? { sampleCount: empRes.sampleCount } : {}),
      pmf: empRes.pmf,
      distribution: buildYieldDistributionBins(empRes.pmf),
      perTargetYields,
      byQuality: empRes.byQuality,
    };
}

const customSide = (side: number) => Math.max(3, Math.min(CUSTOM_GARDEN_MAX_SIZE, side));

/**
 * 空间 + 数量双约束最优杂交阵型求解器。
 * 支持：不限空间（无限草地自动紧凑裁剪）、自由圈定地形（含障碍物 + 开放/封闭边界切换）、
 * 指定亲本数量、按总株数自动配比 A:B、避串色/严格防串色，以及最高判定 / 最高期望双目标。
 */
export function solveOptimalFlowerLayout(
  params: SolveLayoutParams,
  expanded = false,
  stop?: () => boolean,
): SolveLayoutResult {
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
  return solveOptimalPairLayout(params, aByproduct, bByproduct, expanded, stop);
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

export function createFastMultiEvalContext(
  rows: number,
  cols: number,
  openGrass: boolean,
  family: FlowerFamilyId,
  parentColors: ReadonlyArray<FlowerColorId>,
  targetColorSet: ReadonlySet<FlowerColorId>,
  effectiveRate: number,
  targetRanks: SolveMultiRecipeParams['targetRanks'],
  trialRoute?: string,
  breedingModel: BreedingModel = 'm3',
): FastMultiEvalContext {
  const numColors = parentColors.length;
  const stride = numColors + 1;
  const pairRel = new Int8Array(stride * stride);
  const pairRanks = new Uint8Array(pairRel.length);
  const pairTargets = new Int8Array(pairRel.length).fill(-1);
  const targets = [...targetColorSet];
  const levels = [...new Set(targets.map((c) => targetRanks?.[c] ?? 0))].sort((a, b) => a - b);
  const trial = trialRecipe(trialRoute);
  const famRecipes = getFamilyRecipes(family);
  if (trial?.family === family) famRecipes.unshift(trial);
  for (let i = 0; i < numColors; i++) {
    for (let j = i; j < numColors; j++) {
      const c1 = parentColors[i];
      const c2 = parentColors[j];
      const ab = (i + 1) * stride + j + 1;
      const ba = (j + 1) * stride + i + 1;
      for (const r of famRecipes) {
        if ((r.parentA === c1 && r.parentB === c2) || (r.parentA === c2 && r.parentB === c1)) {
          if (targetColorSet.has(r.result)) {
            pairRel[ab] = pairRel[ba] = 1;
            pairRanks[ab] = pairRanks[ba] = levels.indexOf(targetRanks?.[r.result] ?? 0);
            pairTargets[ab] = pairTargets[ba] = targets.indexOf(r.result);
            break;
          }
          pairRel[ab] = pairRel[ba] = 2;
          if (r === trial) break;
        }
      }
    }
  }
  return createScoringContext(
    rows, cols, openGrass, effectiveRate, stride, pairRel, targets.length,
    pairTargets, levels.length, pairRanks, breedingModel,
  );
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

/** 各求解路径共用同一预算。未传数量时沿用默认值，显式零库存不得补足。 */
export function flowerBudget(params: SolveMultiRecipeParams) {
  const quantityMode =
    params.spaceMode === 'unbounded' && params.quantityMode === 'unlimited'
      ? 'fixed_pair'
      : params.quantityMode;
  const count = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0);
  const totalCount = count(params.totalCount);
  const { parentColors } = getMultiRecipeTopology(params.recipes);
  const colorCounts: SolveMultiRecipeParams['colorCounts'] = {};
  for (const color of parentColors) colorCounts[color] = count(params.colorCounts[color] ?? 4);
  const recipes =
    quantityMode === 'fixed_pair'
      ? params.recipes.filter(({ parentA, parentB }) =>
          parentA === parentB
            ? colorCounts[parentA]! >= 2
            : colorCounts[parentA]! > 0 && colorCounts[parentB]! > 0,
        )
      : params.recipes;
  const insufficient = quantityMode === 'auto_split' && totalCount < minimumFlowerParents(recipes);
  return { ...params, quantityMode, totalCount, colorCounts, recipes, insufficient };
}

/** 按最终阵型统计。自动配比的预算属于整阵，未用株数不预分配给具体花色。 */
export function summarizeFlowerLayout(
  params: SolveMultiRecipeParams,
  cells: SolveMultiRecipeResult['cells'],
) {
  const { parentColors } = getMultiRecipeTopology(params.recipes);
  const usedByColor: SolveMultiRecipeResult['usedByColor'] = {};
  const unusedByColor: SolveMultiRecipeResult['unusedByColor'] = {};
  for (const color of parentColors) usedByColor[color] = 0;
  let totalUsed = 0;
  for (const cell of cells) {
    if (!cell) continue;
    usedByColor[cell.color] = (usedByColor[cell.color] ?? 0) + 1;
    totalUsed++;
  }
  const auto = params.quantityMode === 'auto_split';
  let totalUnused = auto ? params.totalCount - totalUsed : 0;
  for (const color of parentColors) {
    const remaining =
      params.quantityMode === 'fixed_pair'
        ? (params.colorCounts[color] ?? 4) - usedByColor[color]!
        : 0;
    unusedByColor[color] = remaining;
    totalUnused += remaining;
  }
  return {
    parentColors,
    usedByColor,
    unusedByColor,
    totalUsed,
    totalUnused,
    bestSplitByColor: auto ? { ...usedByColor } : undefined,
  };
}

function checkStarFastPath(
  family: FlowerFamilyId,
  topology: MultiRecipeTopology,
  targetColorSet: ReadonlySet<FlowerColorId>,
): { canUse: boolean; hubHasSelfByproduct: boolean } {
  if (topology.kind !== 'star' || !topology.hubColor) {
    return { canUse: false, hubHasSelfByproduct: false };
  }
  const famRecipes = getFamilyRecipes(family);
  const hub = topology.hubColor;
  const secondaries = topology.parentColors.slice(1);
  let hubHasSelfByproduct = false;

  for (const r of famRecipes) {
    if (r.parentA === hub && r.parentB === hub) {
      if (targetColorSet.has(r.result)) return { canUse: false, hubHasSelfByproduct: false };
      hubHasSelfByproduct = true;
    }
  }
  for (let i = 0; i < secondaries.length; i++) {
    for (let j = i; j < secondaries.length; j++) {
      const s1 = secondaries[i];
      const s2 = secondaries[j];
      if (famRecipes.some((r) => (r.parentA === s1 && r.parentB === s2) || (r.parentA === s2 && r.parentB === s1))) {
        return { canUse: false, hubHasSelfByproduct: false };
      }
    }
  }
  return { canUse: true, hubHasSelfByproduct };
}

function solveStarFastPath(
  params: SolveMultiRecipeParams,
  budget: ReturnType<typeof flowerBudget>,
  topology: MultiRecipeTopology,
  hubHasSelfByproduct: boolean,
  expanded: boolean,
  stop?: () => boolean,
): SolveMultiRecipeResult {
  const { recipes, quantityMode: effectiveQuantityMode, totalCount, colorCounts } = budget;
  const hub = topology.hubColor!;
  const secondaries = topology.parentColors.slice(1);
  const rankOf = (color: FlowerColorId) => {
    const recipe = recipes.find((r) => r.parentA === color || r.parentB === color);
    return recipe ? (params.targetRanks?.[recipe.result] ?? 0) : 0;
  };
  secondaries.sort((a, b) => rankOf(b) - rankOf(a));
  const ranks = secondaries.map(rankOf);
  const reqHub = colorCounts[hub]!;
  const reqSecs = secondaries.map((c) => colorCounts[c]!);
  const sumReqSecs = reqSecs.reduce((s, v) => s + v, 0);
  const repSec = secondaries[0];
  const repRecipe =
    recipes.find((r) => (r.parentA === hub && r.parentB === repSec) || (r.parentA === repSec && r.parentB === hub)) ??
    recipes[0];
  const basePairParams = {
    family: params.family,
    parentA: hub,
    parentB: repSec,
    targetColor: repRecipe.result,
    spaceMode: params.spaceMode,
    rows: params.rows,
    cols: params.cols,
    obstacles: params.obstacles,
    boundaryMode: params.boundaryMode,
    totalCount,
    strictNoByproduct: params.strictNoByproduct && hubHasSelfByproduct,
    objective: params.objective,
    effectiveRate: params.effectiveRate,
    breedingModel: params.breedingModel,
  };

  let baseRes = solveOptimalFlowerLayout(
    { ...basePairParams, quantityMode: effectiveQuantityMode, countA: reqHub, countB: sumReqSecs },
    expanded,
    stop,
  );
  if (effectiveQuantityMode === 'auto_split' && baseRes.usedB < secondaries.length) {
    baseRes = solveOptimalFlowerLayout(
      {
        ...basePairParams,
        quantityMode: 'fixed_pair',
        countA: totalCount - secondaries.length,
        countB: secondaries.length,
      },
      expanded,
      stop,
    );
  }

  const { perCell } = evaluateGarden(baseRes.rows, baseRes.cols, baseRes.cells, {
    obstacles: baseRes.obstacles,
    boundaryMode: baseRes.boundaryMode,
    targetFamily: params.family,
    targetColor: repRecipe.result,
  });
  const outCells = assignStarSecondaryColors({
    family: params.family,
    hub,
    secondaries,
    ranks,
    reqSecs,
    effectiveQuantityMode,
    baseRes,
    effectiveRate: params.effectiveRate,
    hubHasSelfByproduct,
    breedingModel: params.breedingModel ?? 'm3',
    perCell,
  });

  return {
    rows: baseRes.rows,
    cols: baseRes.cols,
    cells: outCells,
    obstacles: baseRes.obstacles,
    boundaryMode: baseRes.boundaryMode,
    ...summarizeFlowerLayout(budget, outCells),
  };
}

/**
 * 多配方 / 多色杂交阵型统一求解器（自动兼容单配方 2 色、共享亲本星形 3~5 色，以及链式混种）。
 * - 共享亲本无副产物星形：先求二色布局，再按实测等效尝试贡献与目标优先级分配优质格位；
 * - 链式混种或含副产物风险的多配方组合：走通用 K 色拓扑分段、局部搜索与自同构对齐引擎。
 */
export function solveMultiRecipeFlowerLayout(
  params: SolveMultiRecipeParams,
  expanded = false,
  stop?: () => boolean,
): SolveMultiRecipeResult {
  if (stop?.()) throw new FlowerSearchInterrupted();
  const budget = flowerBudget(params);
  const { recipes, quantityMode: effectiveQuantityMode, totalCount, colorCounts } = budget;
  if (recipes.length === 0 || budget.insufficient) {
    const r = customSide(params.rows);
    const c = customSide(params.cols);
    return {
      rows: r,
      cols: c,
      cells: new Array(r * c).fill(null),
      obstacles: Array.from({ length: r * c }, (_, i) => Boolean(params.obstacles?.[i])),
      boundaryMode: params.spaceMode === 'unbounded' ? 'open_grass' : params.boundaryMode,
      parentColors: [],
      usedByColor: {},
      unusedByColor: {},
      totalUsed: 0,
      totalUnused: budget.insufficient ? totalCount : 0,
    };
  }

  const topology = getMultiRecipeTopology(recipes);
  const parentColors = topology.parentColors;
  const targetColorSet = new Set<FlowerColorId>(topology.targetColors);
  const unbounded = params.spaceMode === 'unbounded';

  if (recipes.length === 1) {
    const r0 = recipes[0];
    const selfCross = r0.parentA === r0.parentB;
    const reqA = selfCross && effectiveQuantityMode === 'auto_split' ? totalCount : colorCounts[r0.parentA]!;
    const reqB = selfCross ? 0 : colorCounts[r0.parentB]!;
    const res = solveOptimalFlowerLayout(
      {
        family: params.family,
        parentA: r0.parentA,
        parentB: r0.parentB,
        targetColor: r0.result,
        spaceMode: params.spaceMode,
        rows: params.rows,
        cols: params.cols,
        obstacles: params.obstacles,
        boundaryMode: params.boundaryMode,
        quantityMode: effectiveQuantityMode,
        countA: reqA,
        countB: reqB,
        totalCount,
        strictNoByproduct: params.strictNoByproduct,
        objective: params.objective,
        effectiveRate: params.effectiveRate,
        breedingModel: params.breedingModel,
      },
      expanded,
      stop,
    );
    return {
      rows: res.rows,
      cols: res.cols,
      cells: res.cells,
      obstacles: res.obstacles,
      boundaryMode: res.boundaryMode,
      ...summarizeFlowerLayout(budget, res.cells),
    };
  }

  const star = checkStarFastPath(params.family, topology, targetColorSet);
  if (star.canUse) {
    return solveStarFastPath(params, budget, topology, star.hubHasSelfByproduct, expanded, stop);
  }

  const perColorBudget = new Int32Array(parentColors.length);
  let targetTotal = 0;
  for (let i = 0; i < parentColors.length; i++) {
    const v = colorCounts[parentColors[i]]!;
    perColorBudget[i] = v;
    targetTotal += v;
  }
  if (effectiveQuantityMode === 'auto_split') targetTotal = totalCount;

  const openGrass = unbounded ? true : params.boundaryMode === 'open_grass';
  const needsSparse = params.strictNoByproduct && getMultiRecipeByproductColors(recipes).length > 0;
  const areaFactor = targetTotal <= 60 ? 3.2 : needsSparse ? 2.6 : 2.2;
  const maxSide = expanded ? EXPANDED_SEARCH_SIDE : MULTI_SEARCH_SIDE;
  const baseSide = Math.min(maxSide, Math.ceil(Math.sqrt(targetTotal * areaFactor)) + 3);
  const workRows = unbounded ? Math.max(6, baseSide) : customSide(params.rows);
  const workCols = unbounded ? Math.max(7, baseSide) : customSide(params.cols);
  const workObstacles = unbounded
    ? new Array<boolean>(workRows * workCols).fill(false)
    : Array.from({ length: workRows * workCols }, (_, i) => Boolean(params.obstacles?.[i]));

  const ctx = createFastMultiEvalContext(
    workRows, workCols, openGrass, params.family, parentColors, targetColorSet,
    params.effectiveRate, params.targetRanks, undefined, params.breedingModel,
  );
  ctx.stop = stop;
  const solve = (context: FastMultiEvalContext, balancedGrid?: Int8Array) =>
    solveMultiColorOnCanvas(
      context, workObstacles, effectiveQuantityMode, perColorBudget, targetTotal,
      params.strictNoByproduct, params.objective, expanded, balancedGrid,
    );
  const balancedGrid = ctx.rankCount > 1 ? solve({ ...ctx, rankCount: 1 }).grid : undefined;
  const sol = solve(ctx, balancedGrid);

  const output = unbounded
    ? cropUnboundedMultiGrid(params.family, parentColors, workRows, workCols, sol.grid)
    : {
        rows: workRows,
        cols: workCols,
        cells: Array.from(sol.grid, (v) =>
          v > 0 && v <= parentColors.length ? { family: params.family, color: parentColors[v - 1] } : null,
        ),
        obstacles: workObstacles,
      };

  return {
    ...output,
    boundaryMode: openGrass ? 'open_grass' : 'walled',
    ...summarizeFlowerLayout(budget, output.cells),
  };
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
