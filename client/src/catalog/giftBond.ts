/** 未包装礼物的预计亲密度。只在确认了反应和可赠性后查询，绝不作为送礼流水。 */
import { cookingDetails } from './handbookCooking';
import { giftItem } from './handbookGiftItems';
import type { LivingEntry } from './livingLookup';
import { getMaterialById } from './materialPrices';

export interface GiftBond {
  /** 有明确送礼对象但基础档资料不足时为 null。 */
  points: number | null;
  breakdown?: { base: number; bonus: number };
  basis: 'reported' | 'quality' | 'usual' | 'unknown' | 'conflict';
}

/** #1888 与逐件记录一致的未包装总增量。键为友邻编号及实际送出的游戏物品编号。 */
const reported: Readonly<Record<string, number>> = {
  'heyu:50367': 3, 'medowlyn:50000': 3, 'rebella:30131': 3, 'isaki:44052': 3,
  'yunguo:30161': 3, 'yunguo:30109': 3, 'tika:30265': 3,
};

/** 家具服饰的品质从 1 起，材料从 0 起。普通家具未包含在已核对的基础值表中。 */
export function estimateGiftBond(neighborId: string, name: string, reaction: 'love' | 'like' | 'neutral', living?: LivingEntry): GiftBond {
  const bonus = reaction === 'love' ? 2 : reaction === 'like' ? 1 : 0;
  const byQuality = (base: number): GiftBond => ({ points: base + bonus, basis: 'quality', breakdown: { base, bonus } });
  if (living) {
    const quality = living.item.quality;
    return quality >= 2 && quality <= 4
      ? byQuality(quality - 1)
      : { points: null, basis: 'unknown' };
  }
  const recipe = cookingDetails[name];
  if (recipe?.favor != null) return byQuality(recipe.favor);
  const item = giftItem(name);
  if (!item) return { points: null, basis: 'unknown' };
  const total = reported[`${neighborId}:${item.id}`];
  if (total !== undefined && reaction === 'love') return { points: total, basis: 'reported' };
  // 花和肥料没有单列的基础值表。普通喜欢通常合计 +2，不能把喜好加成再叠一次。
  if (item.flower || item.fertilizer) {
    return item.flower?.quality === 'gold' ? { points: null, basis: 'unknown' } : { points: 1 + bonus, basis: 'usual' };
  }
  const material = getMaterialById(Number(item.id));
  if (!material) return { points: null, basis: 'unknown' };
  return material.quality === 0 ? { points: 1 + bonus, basis: 'usual' } : byQuality(material.quality === 3 ? 2 : 1);
}
