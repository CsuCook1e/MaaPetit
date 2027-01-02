import type { GiftUnlockHint } from '@/records/giftPlan';
import { useState } from 'react';
import { neighborText } from '@/catalog/gameNames';
import { giftItem } from '@/catalog/handbookGiftItems';
import type { LivingEntries } from '@/catalog/livingLookup';
import { RecipePeekCard } from '@/components/items/RecipePeekCard';
import { GiftItemPeek } from '@/components/items/GiftItemPeek';
import { LivingPeekCard } from '@/components/items/LivingPeekCard';
import { gameItemName } from '@/catalog/itemNames';
import type { SearchAggregator } from '@/components/items/ShopSearchButton';
import { useBackpackEntry } from '@/components/items/BackpackControls';
import { useBackpackItemIds } from './useBackpackItemIds';
import { GiftContext } from './GiftBond';
import { giftTarget } from '@/catalog/giftTarget';

interface Options {
  /** 家具和服饰的资料，按中文名 */
  living: LivingEntries;
  language: string;
  onJumpToRecipe?: (recipeId: string) => void;
  onSearchAggregator?: SearchAggregator;
  /** 去聚合站或料理页面前，还要关掉的 */
  onLeave?: () => void;
}

/** 点开一样东西弹出的小卡，友邻详情和「礼物推荐」共用；peeks 要放进页面里 */
export function useGiftPeeks({ living, language, onJumpToRecipe, onSearchAggregator, onLeave }: Options) {
  const [peek, setPeek] = useState<{
    target: NonNullable<ReturnType<typeof giftTarget>>;
    recipient?: { id: string; name: string; hint?: GiftUnlockHint };
  } | null>(null);
  const target = peek?.target;
  const recipient = peek?.recipient;
  const dish = target?.type === 'recipe' ? recipient?.name : undefined;
  const ids = useBackpackItemIds(Boolean(dish));
  const dishStock = useBackpackEntry(dish ? ids?.get(dish) ?? null : null);
  const close = () => setPeek(null);

  const itemLabel = (text: string) => {
    const own = neighborText(text, language);
    return own !== text ? own : gameItemName(text, language);
  };
  const context = recipient && <GiftContext {...recipient} label={itemLabel} living={living} />;
  const openGift = (name: string, id: string, hint?: GiftUnlockHint) => {
    const gift = giftTarget(name, living);
    return gift && (() => setPeek({ target: gift, recipient: { id, name, hint } }));
  };
  const leave = (go: () => void) => {
    close();
    onLeave?.();
    go();
  };
  const searchMarket: SearchAggregator | undefined = onSearchAggregator && ((query, channel) => leave(() => onSearchAggregator(query, channel)));

  const peeks = (
    <>
      <RecipePeekCard
        bag={dishStock}
        recipeId={target?.type === 'recipe' ? target.id : null}
        onClose={close}
        onOpenWorkbench={onJumpToRecipe && ((id) => leave(() => onJumpToRecipe(id)))}
      >{context}</RecipePeekCard>
      <LivingPeekCard
        entry={target?.type === 'living' ? living.get(target.name) ?? null : null}
        gift={Boolean(recipient)}
        onClose={close}
        onSearchAggregator={searchMarket}
      >{context}</LivingPeekCard>
      <GiftItemPeek
        item={target?.type === 'item' ? giftItem(target.name) : null}
        label={itemLabel}
        onClose={close}
        onSearchAggregator={searchMarket}
      >{context}</GiftItemPeek>
    </>
  );
  return {
    itemLabel, openGift, searchMarket, peeks,
    openRecipe: (id: string) => setPeek({ target: { type: 'recipe', id } }),
    openLiving: (name: string) => setPeek({ target: { type: 'living', name } }),
  };
}
