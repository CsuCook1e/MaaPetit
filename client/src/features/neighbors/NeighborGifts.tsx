/**
 * 友邻详情里的「送礼偏好」：最喜爱、喜欢、不喜欢三栏。每条右边的小按钮写着解锁了没有，点一下切换；
 * 确定没解锁的图标变灰。
 */
import { useEffect } from 'react';
import { loadBackpack, useBackpack } from '@/records/inventory/store';
import type { Entry } from '@/records/inventory';
import { BackpackCount } from '@/components/items/BackpackControls';
import { giftBonds, orderLovedGifts } from '@/records/giftPlan';
import type { GiftBond } from '@/catalog/giftBond';
import { BondBadge } from './GiftBond';
import clsx from 'clsx';
import { useDetailTrigger } from '@/hooks/useDetailTrigger';
import { useTranslation } from 'react-i18next';
import { Check } from 'lucide-react';
import type { FoundGifts } from '@/records/neighbors';
import { giftTagCount, giftTagItems, giftTagSamples } from '@/catalog/handbookGiftTags';
import type { Gift, neighbors } from '@/catalog/handbookNeighbors';
import type { LivingEntries } from '@/catalog/livingLookup';
import { GIFT_REACTIONS, type GiftReaction } from '@/catalog/neighborGifts';
import { foundState, type FoundState } from '@/records/neighbors';
import { HandbookItemIcon } from '@/components/items/HandbookItemIcon';

type Neighbor = (typeof neighbors)[number];

interface Props {
  compact?: boolean;
  neighbor: Neighbor;
  /** 家具和服饰的资料，按中文名 */
  living: LivingEntries;
  /** 这位友邻的记录；记录里没有的那条写「未记录」 */
  found: FoundGifts | undefined;
  /** 标签的名字和物品的名字，用界面语言 */
  tagLabel: (name: string) => string;
  itemLabel: (name: string) => string;
  onOpenTag: (reaction: GiftReaction, tag: Gift) => void;
  /** 点开一样礼物；没有资料可看的返回 undefined */
  opener: (name: string) => (() => void) | undefined;
  /** 还没读到记录时没有：不写解锁了没有，也不能改 */
  onToggle: ((reaction: GiftReaction, gift: Gift) => void) | undefined;
}

/** 没解锁的图标，和图鉴里没收集的一样是灰的 */
const LOCKED = 'grayscale opacity-40';

export function NeighborGifts({ compact, neighbor, living, found, tagLabel, itemLabel, onOpenTag, opener, onToggle }: Props) {
  const { t } = useTranslation();
  const inventory = useBackpack(state => state.record?.inventory ?? null);
  useEffect(() => { void loadBackpack(); }, []);
  const bonds = giftBonds(neighbor.id, living);
  const loved = orderLovedGifts(neighbor.gifts.love, bonds, inventory);
  return (
    <div className={clsx('grid gap-3', compact ? 'sm:grid-cols-2' : 'md:grid-cols-3')}>
      {GIFT_REACTIONS.map((reaction) => (
        <div
          key={reaction}
          className={clsx('grid min-w-0 grid-cols-1 content-start gap-2 rounded-md border border-border bg-bg-canvas p-3',
            compact && reaction === 'like' && 'sm:col-start-2 sm:row-span-2 sm:row-start-1')}
        >
          <h4 className="text-sm font-semibold" data-mp-tooltip={reaction === 'love' ? t('handbook.bondOrder') : undefined}>
            {t(`handbook.${reaction}`)}
          </h4>
          {(reaction === 'love' ? loved : neighbor.gifts[reaction].map(gift => ({ gift, entry: undefined }))).map(({ gift, entry }) => gift.kind === 'tag' ? (
            <TagGift
              key={gift.name}
              tag={gift}
              list={giftTagItems(gift.name, living, neighbor.id)}
              state={foundState(found, reaction, gift)}
              label={tagLabel(gift.name)}
              itemLabel={itemLabel}
              onOpen={() => onOpenTag(reaction, gift)}
              onToggle={onToggle && (() => onToggle(reaction, gift))}
            />
          ) : (
            <ItemGift
              entry={entry}
              bond={bonds.get(gift.name)}
              key={gift.name}
              name={gift.name}
              label={itemLabel(gift.name)}
              state={foundState(found, reaction, gift)}
              onOpen={compact ? () => onOpenTag(reaction, gift) : opener(gift.name)}
              onToggle={onToggle && (() => onToggle(reaction, gift))}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

const STATE_LABELS = { found: 'handbook.giftFound', locked: 'handbook.giftLocked', unknown: 'handbook.giftUnknown' } as const;

/** 解锁了没有，点一下换成下一种（`NEXT_FOUND`）。压在整张卡的点开区域上面 */
export function FoundToggle({ state, label, onToggle, ...props }: {
  state: FoundState;
  label: string;
  onToggle: () => void;
} & Partial<Record<`data-${string}`, boolean>>) {
  const { t } = useTranslation();
  const text = t(STATE_LABELS[state]);
  return (
    <button
      {...props}
      type="button"
      aria-pressed={state === 'found'}
      aria-label={`${text} · ${label}`}
      data-gift-state={state}
      onClick={onToggle}
      className={clsx(
        'relative z-10 ml-auto shrink-0 rounded-xs border px-1.5 py-0.5 text-caption transition-colors hover:border-accent/60',
        state === 'found' ? 'border-transparent bg-[var(--mp-accent-soft)] font-medium text-accent' : 'border-border bg-bg-elevated text-text-secondary',
      )}
    >
      {/* 三种字叠着占位：按钮一样宽，点的时候不会换行跳开 */}
      <span className="grid">
        {(['found', 'locked', 'unknown'] as const).map((each) => (
          <span key={each} className={clsx('col-start-1 row-start-1 inline-flex items-center justify-center gap-0.5', each !== state && 'invisible')}>
            {each === 'found' && <Check className="h-3 w-3" />}
            {t(STATE_LABELS[each])}
          </span>
        ))}
      </span>
    </button>
  );
}

const CARD = 'relative w-full rounded-sm border border-border bg-bg-elevated p-2 text-left text-xs';
/** 名字里最长的词和按钮放不下一行时，按钮换到下面，不把词从中间断开 */
const NAME = 'min-w-min flex-1 basis-16 text-left break-words';
const OPEN = `${NAME} after:absolute after:inset-0 after:rounded-sm`;

function ItemGift({ name, label, state, onOpen, onToggle, bond, entry }: {
  entry?: Entry | null;
  bond?: GiftBond;
  name: string;
  label: string;
  state: FoundState;
  onOpen: (() => void) | undefined;
  onToggle: (() => void) | undefined;
}) {
  return (
    <div className={clsx(CARD, 'flex flex-wrap items-center gap-2', onOpen && 'transition-colors hover:border-accent/60')} data-named-gift={name}>
      <span className={clsx('shrink-0', state === 'locked' && LOCKED)}><HandbookItemIcon name={name} size={28} /></span>
      <div className="min-w-0 flex-1 basis-20">
        {onOpen ? <button type="button" aria-haspopup="dialog" onClick={onOpen} className={OPEN}><strong>{label}</strong> ›</button> : <strong>{label}</strong>}
        {(bond || entry) && (
          <div className="mt-0.5 flex flex-wrap items-center gap-1">
            <BondBadge bond={bond} />
            {entry && <BackpackCount entry={entry} compact />}
          </div>
        )}
      </div>
      {onToggle && <FoundToggle state={state} label={label} onToggle={onToggle} />}
    </div>
  );
}

function TagGift({ tag, list, state, label, itemLabel, onOpen, onToggle }: {
  tag: Gift;
  /** 没有清单的（家具和服饰的资料还没加载完）只写名字，不能点 */
  list: ReturnType<typeof giftTagItems>;
  state: FoundState;
  label: string;
  itemLabel: (name: string) => string;
  onOpen: () => void;
  onToggle: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  const { trigger, openFromContent } = useDetailTrigger();
  const count = list && giftTagCount(list);
  const title = (
    <>
      <strong>{label}</strong>
      {count ? ` · ${t(list.source === 'recipe' ? 'handbook.giftTagRecipe' : 'handbook.itemCount', { count })}` : ''}
    </>
  );
  return (
    <div className={clsx(CARD, list && 'transition-colors hover:border-accent/60')} data-gift-tag-card={tag.name}>
      <div className="flex flex-wrap items-start gap-2">
        {list ? (
          <button ref={trigger} type="button" aria-haspopup="dialog" data-gift-tag={tag.name} data-mp-tooltip={t('handbook.giftTagShowAll')} onClick={onOpen} className={OPEN}>
            {title}<span className="text-text-secondary"> ›</span>
          </button>
        ) : <span className={NAME}>{title}</span>}
        {onToggle && <FoundToggle state={state} label={label} onToggle={onToggle} />}
      </div>
      {/*
        只露出一行：这一栏放得下几个就显示几个，放不下的换到下一行，被裁掉。
        压在点开的区域上面，鼠标放上去才有名字；点它也一样打开清单
      */}
      <span
        className={clsx('relative z-10 mt-1 flex h-6 flex-wrap gap-1 overflow-hidden', list && 'cursor-pointer', state === 'locked' && LOCKED)}
        onClick={list ? openFromContent : undefined}
        data-gift-tag-samples
      >
        {giftTagSamples(tag.preview, list).map((itemName) => (
          <span key={itemName} data-mp-tooltip={itemLabel(itemName)}>
            <HandbookItemIcon name={itemName} size={24} />
          </span>
        ))}
      </span>
    </div>
  );
}
