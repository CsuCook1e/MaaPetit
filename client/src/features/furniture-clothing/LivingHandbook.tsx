/**
 * 家具和服饰两个页面共用的骨架：页头、图鉴页签（搜索、筛选、卡片、详情）和愿望单页签。
 *
 * 两边只传自己的资料和名字（FurnitureWorkbenchModal、ClothingWorkbenchModal）。以后某一边单独加的页签
 * 通过 `extraTabs` 传进来，不影响另一边。
 */
import { useDeferredValue, useEffect, useMemo, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { BookOpen } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { catalogTagLabel } from '@/i18n/catalogLabels';
import { lastRead } from '@/records/account';
import { together, useRecordNotice } from '@/records/account/store';
import { isMarked, type Marked } from '@/records/marks';
import { useHandbookMarks, useMarks } from '@/records/marks/store';
import { loadBackpack, useBackpack } from '@/records/inventory/store';
import { useWishlistStore } from '@/records/wishlist/store';
import type { BackpackSectionId } from '@/catalog/backpackTabs';
import type { Inventory } from '@/records/inventory';
import { handbookReactions, livingGiftReactions } from '@/catalog/giftReactions';
import { NEIGHBOR_SIZES } from '@/catalog/handbookGiftTags';
import { livingItemName, livingLabel, type LivingCatalog, type LivingItem } from '@/catalog/livingCatalog';
import { emptySelection, hasGifts, replaceRow, type Selection } from '@/records/handbookFilters';
import { browseLiving, changeLivingTags, livingSorts, type LivingSort } from '@/records/living';
import { HandbookProgress, ProgressBreakdown } from '@/components/items/HandbookProgress';
import { useProgressBatch } from '@/components/items/ProgressBatch';
import { DialogFrame } from '@/components/ui/DialogFrame';
import { PageHeaderTabs } from '@/components/ui/PageFrame';
import { SortControl } from '@/components/ui/SortControl';
import { AlbumControls } from '@/components/items/AlbumControls';
import { HandbookBatchMarkButton } from '@/components/items/HandbookBatchMarkButton';
import { CollectIconHint } from '@/components/items/CollectIcon';
import { GiftMatches, HandbookFilters, type Field } from '@/components/items/HandbookFilters';
import { useOldMarksNotice } from '@/components/items/oldMarksNotice';
import {
  HandbookViewButton,
  HandbookLayoutToggle,
  HandbookModal,
  HandbookEmpty,
  HandbookSearch,
  HandbookTabLabel,
  handbookControl,
  type HandbookLayout,
} from '@/components/ui/HandbookUI';
import { BackpackControls } from '@/components/items/BackpackControls';
import { LivingCard, LivingListHead } from './LivingCard';
import { LivingDetail } from './LivingDetail';
import { livingWayLabel } from '@/components/items/livingCardInfo';
import { countText } from '@/utils/uiText';
import { Wishlist } from './Wishlist';

const PAGE_SIZE = 48;
const SORT_KEYS: Readonly<Record<LivingSort, string>> = {
  default: 'handbook.sortDefault',
  missingFirst: 'handbook.sortMissingFirst',
  qualityDesc: 'handbook.living.sortQualityDesc',
  priceAsc: 'handbook.living.sortPriceAsc',
  profitDesc: 'handbook.living.sortProfitDesc',
};

export interface LivingPageProps {
  open: boolean;
  onClose: () => void;
  navigationBack?: () => void;
  variant?: 'modal' | 'page';
  onSearchAggregator?: (query: string) => void;
  onJumpToNeighbor?: (id: string) => void;
}

export interface LivingTab {
  id: string;
  label: string;
  /** 名字后面的小数字，0 不显示 */
  count?: number;
  /** `onOpen` 打开一件物品的详情 */
  content: (onOpen: (id: string) => void) => ReactNode;
  /** 排在愿望单前面 */
  beforeWishlist?: boolean;
  /** 在这个页签里点「扫描背包」时默认扫哪几个页签；不写时是页面自己的那一类 */
  bagSections?: readonly BackpackSectionId[];
}

const BROWSE = 'browse';
const WISHLIST = 'wishlist';

export function LivingHandbook({
  catalog, title, browseLabel, pillLabel, extraTabs = [],
  open, onClose, navigationBack, variant = 'modal', onSearchAggregator, onJumpToNeighbor,
}: LivingPageProps & {
  catalog: LivingCatalog;
  /** 页面名，和侧边栏一致 */
  title: string;
  /** 第一个页签的名字 */
  browseLabel: string;
  pillLabel: string;
  extraTabs?: readonly LivingTab[];
}) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? i18n.language;
  const isPage = variant === 'page';
  const { notice, toggle, mark, accountKey, markBatch } = useHandbookMarks(catalog, open);
  // 只照这个账号本次读到的记录筛选。读不到时保留条件，等记录到齐再算。
  const owned = useMarks(open ? catalog : undefined);
  const batch = useProgressBatch(accountKey, owned, markBatch);
  const allIds = useMemo(() => [...catalog.ids], [catalog]);
  const oldMarks = useOldMarksNotice();
  const backpack = useBackpack(state => state.record);
  useEffect(() => {
    if (open) void loadBackpack();
  }, [open]);
  const [tab, setTab] = useState<string>(BROWSE);
  const [view, setView] = useState<LivingView>(START_VIEW);
  const [itemId, setItemId] = useState<string | null>(null);
  const { load: loadWishes, ...wishState } = useWishlistStore();
  const wishlist = lastRead(wishState);
  const [wishNotice, backpackNotice] = [useRecordNotice(useWishlistStore), useRecordNotice(useBackpack)];
  useEffect(() => {
    if (open) void loadWishes();
  }, [open, loadWishes]);
  const wanted = wishlist ? Object.keys(wishlist.wishes).filter((id) => catalog.ids.has(id)).length : undefined;
  const tabs: readonly Pick<LivingTab, 'id' | 'label' | 'count'>[] = [
    { id: BROWSE, label: browseLabel },
    ...extraTabs.filter(({ beforeWishlist }) => beforeWishlist),
    { id: WISHLIST, label: t('handbook.living.wishTab'), count: wanted },
    ...extraTabs.filter(({ beforeWishlist }) => !beforeWishlist),
  ];
  const extraTab = extraTabs.find(({ id }) => id === tab);
  const query = useDeferredValue(view.query);
  const inventory = backpack?.inventory ?? null;
  const wishes = wishState.record?.wishes;
  const result = useMemo(() => tab === BROWSE ? browseLiving(catalog, view.selection, query, language,
    view.sortBy, owned, inventory, wishes ? new Set(Object.keys(wishes)) : null) : null,
    [tab, catalog, view.selection, query, language, view.sortBy, owned, inventory, wishes]);
  const waiting = !!result?.waiting.length;
  useEffect(() => { if (open && waiting) setItemId(null); }, [open, waiting]);
  const item = !waiting && itemId ? catalog.byId.get(itemId) ?? null : null;
  const detail = item && (
    <>
      {tab === BROWSE && <GiftMatches selection={view.selection} gifts={handbookReactions(item, id => livingGiftReactions(catalog, item, id))} />}
      <LivingDetail
        catalog={catalog}
        item={item}
        named={isPage}
        owned={owned}
        inventory={inventory}
        onToggle={toggle}
        onOpen={setItemId}
        onSearchAggregator={onSearchAggregator}
        onJumpToNeighbor={onJumpToNeighbor}
      />
    </>
  );

  return (
    <HandbookModal
      open={open}
      onClose={onClose}
      variant={variant}
      navigationBack={navigationBack}
      onBack={!isPage && item ? () => setItemId(null) : undefined}
      title={title}
      notices={[...together([notice, wishNotice, backpackNotice]), oldMarks]}
      tabKey={tab}
      navigation={isPage ? (
        <PageHeaderTabs
          overflowLabel={t('common.more')}
          ariaLabel={title}
          activeId={tab}
          items={tabs.map(({ id, label, count }) => ({ id, content: <HandbookTabLabel label={label} count={count} /> }))}
          layoutKey={tabs.map(({ label, count }) => `${label}${count ?? ''}`).join('|')}
          onSelect={setTab}
        />
      ) : undefined}
      context={isPage ? (
        <HandbookProgress label={pillLabel} marked={owned} total={catalog.items.length} batch={batch} ids={allIds}>
          {marked => {
            const row = (id: string, label: string, items: readonly LivingItem[]) => ({
              id, label, icon: items[0]?.name, ids: items.map(item => String(item.id)),
            });
            return <ProgressBreakdown batch={batch} categoryLabel={t('filters.category')} marked={marked} setLabel={t('handbook.living.set')}
              categories={catalog.groups.map(group => row(group.id,
                catalog.id === 'clothing' ? t('handbook.living.groups.' + group.id) : livingLabel(group.id, language),
                catalog.items.filter(item => group.kinds.includes(item.kind))))}
              sets={[
                ...Array.from(catalog.sets, ([id, items]) => row(id, livingLabel(id, language), items)),
                row('?', t('filters.noSet'), catalog.items.filter(item => !item.set)),
              ]} />;
          }}
        </HandbookProgress>
      ) : undefined}
      actions={isPage ? <><BackpackControls section={extraTab?.bagSections ?? catalog.id} /><AlbumControls section={catalog.id} /></> : undefined}
    >
      {!isPage && detail ? detail : tab === WISHLIST ? wishlist && (
        <Wishlist
          catalog={catalog}
          wishes={wishlist.wishes}
          browseLabel={browseLabel}
          inventory={backpack?.accountKey === wishlist.accountKey ? backpack.inventory : null}
          onCraft={catalog.id === 'furniture' ? () => setTab('craft') : undefined}
          owned={owned}
          onOpen={setItemId}
          onSearchAggregator={onSearchAggregator}
        />
      ) : (
        extraTab?.content(setItemId) ?? (
          result && <LivingBrowser
            catalog={catalog}
            result={result}
            pending={query !== view.query}
            view={view}
            onView={(change) => setView((previous) => ({ ...previous, ...change }))}
            owned={owned}
            inventory={inventory}
            onToggle={toggle}
            onMark={mark}
            onOpen={setItemId}
            onSearchAggregator={onSearchAggregator}
          />
        )
      )}
      {isPage && item && (
        <DialogFrame open onClose={() => setItemId(null)} title={livingItemName(item, language)} width={760} closeLabel={t('common.close')}>
          {detail}
        </DialogFrame>
      )}
    </HandbookModal>
  );
}

/** 图鉴页签看到哪里了：切到别的页签再回来时保持原样 */
interface LivingView {
  query: string;
  sortBy: LivingSort;
  selection: Selection;
  layout: HandbookLayout | 'sets';
  page: number;
}
const START_VIEW: LivingView = {
  query: '', sortBy: 'default', selection: emptySelection(), layout: 'grid', page: 0,
};

type LivingResult = ReturnType<typeof browseLiving>;

/** 图鉴页签：搜索和筛选、卡片、翻页 */
function LivingBrowser({ catalog, view, onView, result, pending, owned, inventory, onToggle, onMark, onOpen, onSearchAggregator }: {
  catalog: LivingCatalog;
  view: LivingView;
  onView: (change: Partial<LivingView>) => void;
  result: LivingResult;
  pending: boolean;
  owned: Marked;
  inventory: Inventory | null;
  onToggle: (id: string) => void;
  onMark: (ids: readonly string[], checked: boolean) => Promise<boolean>;
  onOpen: (id: string) => void;
  onSearchAggregator?: (query: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? i18n.language;
  const { query, selection, sortBy, layout, page } = view;
  const { found: visible, missing, version: neighborVersion, setProgress } = result;
  const waiting = result.waiting.length > 0;
  const clothing = catalog.id === 'clothing';
  const text = (value: string) => livingLabel(value, language);
  const name = (v: string) => v === '?' ? t('filters.unknown') : catalogTagLabel(v, language);
  const groupLabel = (id: string) => clothing ? t('handbook.living.groups.' + id) : text(id);
  const wayLabel = (value: string) => livingWayLabel(value, language, t);
  const setLabel = (id: string) => id === '?' ? t('filters.noSet') : text(id);
  const showSets = layout === 'sets';
  const maxPage = Math.max(0, Math.ceil(visible.length / PAGE_SIZE) - 1);
  const shownPage = Math.min(page, maxPage);
  const fields: Field[] = [
    { key: 'progress', quickTags: true, order: ['missing', 'owned'], title: t('handbook.progress'), single: true,
      label: v => t('handbook.labels.' + v) },
    { key: 'bag', title: t('filters.bag'), flag: true },
    { key: 'wish', title: t('handbook.living.wishTab'), flag: true },
    ...(clothing ? [
      { key: 'neighbor', title: t('handbook.living.neighborOutfits'), flag: true,
        hidden: !selection.tags.neighbor && (hasGifts(selection) || !!selection.tags.size?.include.length) },
    ] : [
      { key: 'craft', title: t('filters.craft'), flag: true },
      { key: 'dye', title: t('handbook.living.dye'), flag: true },
    ]),
    { key: 'quality', title: t('handbook.living.quality'), order: ['1', '2', '3', '4', '5'], label: v => t('handbook.living.qualities.' + v) },
    { key: 'kind', title: t('filters.kind'), label: id => text(catalog.kindName(id)) },
    { key: 'sub', parent: 'kind', title: t('filters.sub'), label: name,
      hidden: !selection.tags.kind?.include.length || (!selection.tags.sub && result.counts.sub?.size <= 1) },
    { key: 'wayGroup', title: t('handbook.living.way'), multiple: true,
      label: v => t('handbook.living.wayGroups.' + v, { defaultValue: wayLabel(v) }) },
    { key: 'way', parent: 'wayGroup', title: t('handbook.living.wayDetail'), label: wayLabel,
      hidden: !selection.tags.wayGroup?.include.length || (!selection.tags.way && result.counts.way?.size <= 1) },
    ...(clothing ? [{ key: 'style', title: t('handbook.living.style'), multiple: true, label: name }] : []),
    { key: 'color', title: t('handbook.living.color'), multiple: true, label: name },
    { key: 'set', title: t('handbook.living.set'), hideEmpty: true, label: setLabel },
    { key: 'material', title: t('handbook.living.material'), multiple: true, label: name },
  ];
  if (clothing) {
    fields.push({ key: 'size', title: t('filters.size'), order: ['small', 'medium', 'large'], multiple: true,
      label: v => NEIGHBOR_SIZES[v as keyof typeof NEIGHBOR_SIZES] ?? v });
  } else {
    fields.push({ key: 'footprint', title: t('filters.footprint'), label: v => v === '?' ? t('filters.unknown') : v });
  }

  return (
    <div className="flex flex-1 flex-col gap-3" data-living-browser={catalog.id}>
      <div className="mp-surface space-y-2.5 px-3.5 py-3">
        <HandbookFilters
          value={selection}
          result={result}
          onChange={(next, key) => onView({ selection: changeLivingTags(catalog, next, key), page: 0 })}
          category={{ key: 'category', title: t('filters.category'), order: catalog.groups.map(g => g.id), label: groupLabel }}
          fields={fields}
          query={query}
          onRestore={({ value, query }) => onView({ query, selection: value, page: 0 })}
          toggleProps={{ 'data-living-filters-toggle': true }}
          search={<HandbookSearch
            value={query}
            onChange={value => onView({ query: value, page: 0 })}
            placeholder={t('handbook.living.searchPlaceholder')}
          />}
          tools={<>
            <SortControl
              ariaLabel={t('handbook.sortBy')}
              value={sortBy}
              onChange={value => onView({ sortBy: value, page: 0 })}
              options={livingSorts(catalog).map(value => ({ value, label: t(SORT_KEYS[value]) }))}
            />
            <div className="ml-auto flex items-center gap-2">
              {!waiting && <HandbookBatchMarkButton
                ids={visible.map(item => String(item.id))}
                owned={owned}
                onApply={onMark}
                pending={pending}
              />}
              <HandbookLayoutToggle value={showSets ? null : layout} onChange={next => onView({ layout: next })}>
                <HandbookViewButton label={t('handbook.living.set')} active={showSets} onClick={() => onView({ layout: 'sets' })}>
                  <BookOpen size={14} />
                </HandbookViewButton>
              </HandbookLayoutToggle>
            </div>
          </>}
        />
      </div>

      {neighborVersion && !waiting && (
        <p className="text-caption text-text-secondary" data-neighbor-note>
          {t(onSearchAggregator ? 'handbook.living.neighborMarket' : 'handbook.living.neighborFirst')}
        </p>
      )}

      {!waiting && <CollectIconHint known={owned !== null && !showSets} count={visible.length} total={catalog.items.length}>
        {visible.length < catalog.items.length ? (
          <span data-living-found>{t('handbook.living.summary', { total: visible.length, missing: countText(missing) })}</span>
        ) : setProgress && <span data-set-progress>{t('filters.setsComplete', setProgress)}</span>}
      </CollectIconHint>}
      {waiting ? null : !visible.length ? (
        <HandbookEmpty />
      ) : showSets ? (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-2">
          {result.sets.map(({ id, count, total, owned }) => (
            <button key={id} type="button" className="mp-surface p-3 text-left hover:border-accent"
              onClick={() => onView({ selection: replaceRow(selection, 'set', [id]), layout: 'grid', page: 0 })}>
              <span className="font-semibold">{setLabel(id)}</span>
              <span className="block text-caption text-text-secondary">{t('filters.summary', { count, total })}
                {owned !== null && ' · ' + t('handbook.labels.owned') + ' ' + owned + '/' + total}</span>
            </button>
          ))}
        </div>
      ) : (
        <div className={layout === 'grid' ? 'grid grid-cols-[repeat(auto-fill,minmax(270px,1fr))] gap-3' : '@container flex flex-col gap-2'}>
          {layout === 'list' && <LivingListHead />}
          {visible.slice(shownPage * PAGE_SIZE, (shownPage + 1) * PAGE_SIZE).map((item) => (
            <LivingCard
              key={item.id}
              catalog={catalog}
              item={item}
              checked={isMarked(owned, String(item.id))}
              inventory={inventory}
              layout={layout}
              reactions={<GiftMatches selection={selection} gifts={handbookReactions(item, id => livingGiftReactions(catalog, item, id))} />}
              onOpen={onOpen}
              onToggle={onToggle}
              onSearchAggregator={onSearchAggregator}
              neighborVersion={neighborVersion}
            />
          ))}
        </div>
      )}

      {!showSets && maxPage > 0 && (
        <nav
          aria-label={t('handbook.pagination')}
          className="mt-auto flex flex-wrap items-center justify-center gap-3 border-t border-border pt-3 text-sm"
        >
          <button className={clsx(handbookControl, 'disabled:opacity-40')} type="button" disabled={shownPage === 0} onClick={() => onView({ page: shownPage - 1 })}>
            {t('handbook.previous')}
          </button>
          <span aria-live="polite" className="text-xs tabular-nums text-text-secondary">{shownPage + 1} / {maxPage + 1}</span>
          <button className={clsx(handbookControl, 'disabled:opacity-40')} type="button" disabled={shownPage >= maxPage} onClick={() => onView({ page: shownPage + 1 })}>
            {t('handbook.next')}
          </button>
        </nav>
      )}
      <p className="text-center text-caption text-text-muted">{t('handbook.living.dataNote')}</p>
    </div>
  );
}
