/** 「礼物推荐」先顾哪样、最后一件送不送 */
import { createDeviceRecord } from '@/records/device';
import { GIFT_GOALS, type GiftGoal } from './giftPlan';

interface GiftPlanOptions {
  goal: GiftGoal;
  /** 只剩一件的家具也送 */
  giveLast: boolean;
}

export const giftPlanOptions = createDeviceRecord<GiftPlanOptions>('maapetit-gift-plan-v1', {
  read: (stored) => {
    const { goal, giveLast } = Object(stored) as Partial<Record<keyof GiftPlanOptions, unknown>>;
    return { goal: GIFT_GOALS.find(id => id === goal) ?? 'cost', giveLast: giveLast !== false };
  },
});
