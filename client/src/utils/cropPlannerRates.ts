import { getPlannerCrop } from './cropPlannerData';
import { MUTANT_COLOR_TAGS, RADIANT_PITY_TABLE, type MutantColorTag } from './cropPlantingData';
import { evaluateRadiantProbabilities } from './cropRadiant';

// king 包含焕彩，radiant 包含所有焕彩款式。单阵的几种目标事件可能重叠。
const targetKinds = ['giant', 'alien', 'king', 'radiant', 'variant'] as const;
export type CropTarget = { seedId: number } & (
  | { kind: Exclude<(typeof targetKinds)[number], 'variant'> }
  | { kind: 'variant'; fruitId: number }
);

// 观测值保留成功数与判定总数，暂估值单独标记，避免混入社区样本。
export type CropObservation = { source: 'observation'; successes: number; attempts: number };
export type CropRate =
  | { source: 'assumption'; percent: number }
  | CropObservation
  | null;

export interface CropRates {
  giant: CropRate; // 同种邻接下，一株成熟作物成为丰硕的概率
  alien: CropRate; // 混种邻接下，一株成熟作物成为奇异的概率
  king: CropRate;  // 一个满足条件的方阵一次判定成王的概率
}

export const UNKNOWN_CROP_RATES: Readonly<CropRates> = { giant: null, alien: null, king: null };

/**
 * 核验自静态配置表 BCropRankCfg 及 2,350 株受控实测（正常浇水、0% 虫害）：
 * - 无提质肥（含自浇、好友浇水、硕果肥或 2 日熟速生肥）：单次成王率 4%
 * - 精品提质肥（1 日熟 ≥1100 / 2 日熟 ≥2100 分，无虫害）：单次成王率 8%
 *   （生虫扣 50 分会让提质肥的成王率腰斩回 4%）
 */
export const KING_BASE_RATE_PCT = 4;
export const KING_SUPERIOR_RATE_PCT = 8;

/**
 * 无果王条件或除王后的紫品质（丰硕 + 奇异合计）理论基准率，核验自 BCropRankCfg：
 * rank2 / (rank1 + rank2) = 4/96 (自浇无肥)、12/96 (好友满浇无肥)、15/92 (精品提质肥)。
 */
export const PURPLE_RATE_PCT = {
  selfWatered: (4 / 96) * 100,
  friendWatered: (12 / 96) * 100,
  superiorFertilized: (15 / 92) * 100,
} as const;

// 成王率默认使用无提质肥的静表/实测基线 4%（施精品提质肥时调用方可传入 KING_SUPERIOR_RATE_PCT = 8%）。
// 丰硕与奇异出率取决于浇水、施肥与邻域阵型（紫率 4.17% / 12.50% / 16.30% × 邻域分化占比），
// 在规划器接入浇水/阵型参数前暂保留 10% 做基准试算，各项独立允许分批校准。
export const PROVISIONAL_CROP_RATES = {
  giant: { source: 'assumption', percent: 10 },
  alien: { source: 'assumption', percent: 10 },
  king: { source: 'assumption', percent: KING_BASE_RATE_PCT },
} as const satisfies CropRates;

// 每个种子 ID 各自对应一组条件。某个作物的观察值不会自动套用到其他作物。
export type CropRatesBySeed = Readonly<Partial<Record<number, Readonly<Partial<CropRates>>>>>;

/** 省略的字段使用暂估值。显式 null 表示停用该项估计，0% 或零成功样本仍按零处理。 */
function rateFor(overrides: CropRatesBySeed[number], event: keyof CropRates): CropRate {
  const rate = overrides?.[event];
  return rate === undefined ? PROVISIONAL_CROP_RATES[event] : rate;
}

/** 即使输入复用同一组概率，快照中的每种作物、每项出率也可单独校准。 */
export function resolveCropRates(overrides: CropRatesBySeed[number]): CropRates {
  const copy = (event: keyof CropRates): CropRate => {
    const rate = rateFor(overrides, event);
    if (rate === null) return null;
    return rate.source === 'assumption'
      ? { source: rate.source, percent: rate.percent }
      : { source: rate.source, successes: rate.successes, attempts: rate.attempts };
  };
  return { giant: copy('giant'), alien: copy('alien'), king: copy('king') };
}

export function rateProbability(rate: CropRate): number | null {
  if (rate === null) return null;
  if (rate.source === 'assumption') {
    if (!Number.isFinite(rate.percent) || rate.percent < 0 || rate.percent > 100) {
      throw new RangeError('Expected a percentage between 0 and 100');
    }
    return rate.percent / 100;
  }
  const { successes, attempts } = rate;
  if (rate.source !== 'observation' || !Number.isSafeInteger(attempts) || attempts <= 0 ||
      !Number.isSafeInteger(successes) || successes < 0 || successes > attempts) {
    throw new RangeError('Invalid crop observation counts');
  }
  return successes / attempts;
}

/** 合并同一作物、同一事件、同等条件下的样本。空样本不覆盖暂估值。 */
export function poolCropObservations(samples: readonly CropObservation[]): CropObservation | undefined {
  if (!samples.length) return undefined;
  const total: CropObservation = { source: 'observation', successes: 0, attempts: 0 };
  for (const sample of samples) {
    rateProbability(sample);
    total.successes += sample.successes;
    total.attempts += sample.attempts;
  }
  rateProbability(total);
  return total;
}

export function checkCropTarget(target: CropTarget) {
  if (!target || typeof target !== 'object' || !targetKinds.includes(target.kind)) {
    throw new RangeError('Unknown crop goal');
  }
  const { crop } = getPlannerCrop(target.seedId);
  if (target.kind === 'variant' && !crop.mutants.some(m => m.fruitId === target.fruitId)) {
    throw new RangeError('Variant does not belong to the selected crop');
  }
  return crop;
}

export function checkPityCount(pity: number | null) {
  if (pity !== null && !RADIANT_PITY_TABLE.some(row => row.commonCount === pity)) {
    throw new RangeError('Invalid ordinary king streak');
  }
}

/**
 * 单株或单阵的一次判定，返回 0~1。仅计算指定目标的边际概率，不假设多阵独立。
 * 周边颜色为空表示不计诱变加成。未给保底档时仍可计算任意成王事件。
 * source 记录基础出率的来源，缺少保底档仍可能使目标概率未知。
 */
export function cropAttemptChance(
  target: CropTarget, ratesBySeed: CropRatesBySeed, pity: number | null,
  colors: Readonly<Partial<Record<MutantColorTag, number>>> = {},
) {
  const crop = checkCropTarget(target);
  checkPityCount(pity);
  for (const [tag, count] of Object.entries(colors)) {
    if (!MUTANT_COLOR_TAGS.some(info => info.tag === tag) ||
        !Number.isInteger(count) || count < 0 || count > 8) {
      throw new RangeError('Invalid neighboring color count');
    }
  }
  const event = target.kind === 'giant' || target.kind === 'alien' ? target.kind : 'king';
  const rate = rateFor(ratesBySeed[target.seedId], event);
  const base = rateProbability(rate);
  const source = rate?.source ?? 'unknown';
  if (target.kind !== 'radiant' && target.kind !== 'variant') {
    return { event, source, probability: base, conditionalOnKing: null };
  }

  const radiant = pity === null ? null : evaluateRadiantProbabilities(crop, pity, colors);
  const conditionalOnKing = target.kind === 'variant'
    ? radiant?.entries.find(item => item.mutant.fruitId === target.fruitId)?.overallProb ?? null
    : radiant?.radiantTriggerProb ?? null;
  const probability = base === 0 ? 0
    : base === null || conditionalOnKing === null ? null
    : base * conditionalOnKing;
  return { event, source, probability, conditionalOnKing };
}
