/**
 * 友邻收到一样东西的反应。除了花，都对照友邻资料里的礼物名单：点了名的，或者有名单里的标签的；
 * 标签对得上哪些东西见 handbookGiftTags。一样东西可以同时对得上几种，按最喜爱、喜欢、不喜欢排。
 *
 * 页面上列出对得上哪几种、数各有几件，用这几种反应。要拿它决定什么的（送不送、推不推荐、做不做）先问 `opinionOf`。
 */
import type { Creature } from './handbookCreatures';
import { getFlowerDetails } from './handbookFlowers';
import { flowerGiftColors, giftTagItems, hasGiftTag, isGiftable } from './handbookGiftTags';
import { neighborById, neighbors } from './handbookNeighbors';
import type { LivingCatalog, LivingItem } from './livingCatalog';
import { GIFT_REACTIONS, type GiftReaction, type ReactionTable, type GiftChoices } from './neighborGifts';
import type { FlowerColorId, FlowerFamilyId } from './flowerHybrid';

type Gift = (typeof neighbors)[number]['gifts'][GiftReaction][number];

/**
 * 合起来看，友邻喜不喜欢它：喜欢（最喜爱也算）、不喜欢、两边都对得上，或者名单里没有写，不知道。
 * 两边都对得上的不是喜欢，没有写的也不是不喜欢；各该怎么办，由问的人说（送礼推荐在 `records/giftPlan/giftPlan.ts`）
 */
export type Opinion = 'likes' | 'dislikes' | 'both' | 'unknown';

export function opinionOf(reactions: readonly GiftReaction[]): Opinion {
  const likes = reactions.some((reaction) => reaction !== 'dislike');
  if (!reactions.includes('dislike')) return likes ? 'likes' : 'unknown';
  return likes ? 'both' : 'dislikes';
}

/** 名单里这一种反应下对得上的几条 */
function matching(neighborId: string, reaction: GiftReaction, name: string, hasTag: (tag: string) => boolean): Gift[] {
  return (neighborById.get(neighborId)?.gifts[reaction] ?? [])
    .filter((gift) => (gift.kind === 'tag' ? hasTag(gift.name.replace(/^#/, '')) : gift.name === name));
}

/** 名单里哪几条对得上一道菜（或者生物、作物、材料）；`name` 是中文名 */
export function matchingGifts({ name }: { name: string }, neighborId: string, reaction: GiftReaction): Gift[] {
  return matching(neighborId, reaction, name, (tag) => giftTagItems(tag)?.items.includes(name) ?? false);
}

/** 料理、生物、作物和材料；家具、服饰和花用下面的 */
export function giftReactions(item: { name: string }, neighborId: string): GiftReaction[] {
  return GIFT_REACTIONS.filter((reaction) => matchingGifts(item, neighborId, reaction).length > 0);
}

export function creatureGiftReactions(creature: Creature, neighborId: string): GiftReaction[] {
  return giftReactions({ name: creature.names['zh-CN'] }, neighborId);
}

/** 无法赠送的没有反应 */
export function livingGiftReactions(catalog: LivingCatalog, item: LivingItem, neighborId: string): GiftReaction[] {
  const entry = { catalog, item };
  if (!isGiftable(entry, neighborId)) return [];
  return GIFT_REACTIONS.filter((reaction) =>
    matching(neighborId, reaction, item.name, (tag) => hasGiftTag(entry, tag, neighborId)).length > 0);
}

/** 花朵资料给每个花色列了喜欢它的友邻，和花朵详情里写的一致；这份资料只记最喜爱和喜欢，看不出谁不喜欢 */
export function flowerGiftReactions(family: FlowerFamilyId, color: FlowerColorId, neighborId: string): GiftReaction[] {
  const flower = getFlowerDetails(family, color);
  if (!flower) return [];
  const colors = flowerGiftColors(flower.itemId);
  return (['love', 'like'] as const).filter((reaction) =>
    flower.uses.gifts[reaction]?.includes(neighborId)
    || matching(neighborId, reaction, '', (tag) => tag === '鲜花' || colors.includes(tag)).length > 0);
}

/** 清单不是官方数据的生物标签，来自 BWIKI 玩家整理，可能不全 */
const WIKI_CREATURE_TAG = '甲虫';

/** 这位友邻的生物喜好用到了玩家整理的清单（甲虫） */
export function usesWikiCreatures(neighborId: string): boolean {
  const gifts = neighborById.get(neighborId)?.gifts;
  return gifts !== undefined && Object.values(gifts).flat().some(({ kind, name }) => kind === 'tag' && name === WIKI_CREATURE_TAG);
}

/** 资料不随筛选条件变化。按图鉴条目缓存，避免每次键入都重新遍历全部喜好。 */
const reactionsByItem = new WeakMap<object, ReactionTable>();
export function handbookReactions(item: object, reactionsOf: (id: string) => GiftReaction[]): ReactionTable {
  const cached = reactionsByItem.get(item);
  if (cached) return cached;
  const result: Record<string, GiftReaction[]> = {};
  for (const { id } of neighbors) {
    const values = reactionsOf(id);
    if (values.length) result[id] = values;
  }
  reactionsByItem.set(item, result);
  return result;
}

/** 所选友邻中，是否有人对这件物品同时有反感反应。 */
export function alsoDisliked(gifts: ReactionTable, choices: GiftChoices) {
  return Object.entries(choices).some(([id, choice]) =>
    choice.include.length && !choice.include.includes('dislike') && gifts[id]?.includes('dislike'));
}
