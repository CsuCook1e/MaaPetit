import { useTabEntry } from '@/components/ui/useTabEntry';
import { catalogTagLabel } from '@/i18n/catalogLabels';
import { AGGREGATOR_SOURCES } from '@/catalog/aggregatorSource';
import {
  aggregatorWindowStartMs, FEATURED_FLOWER_TYPES, getItemAuthorName, getItemAuthorUid, getItemDisplayPrice, getItemLikes,
  getItemOfferCount, getItemStarCode, isStillOpen, CHANNEL_ENDPOINT_MAP, getWantedMatchChannel,
  type AggregatorChannel, type AggregatorItem, type CropPrice,
} from '@/catalog/listing';
import { SortControl } from '@/components/ui/SortControl';
import { CropPriceListings, cropLayout } from './CropPriceListings';
import { VirtualRows } from '@/components/ui/VirtualRows';
import { GlennShop, shopLayout } from './GlennShop';
import { MY_POST_DELIST_ACTIONS } from '@/services/aggregatorPosts';
import { preparePublicationStore } from '@/services/publicationStore';
import { SearchInput } from '@/components/ui/SearchInput';
import { Segmented } from '@/components/ui/Segmented';
import { PageFrame, PageHeader, PageHeaderTabs } from '@/components/ui/PageFrame';
import { ActionMenu, type ActionMenuItem } from '@/components/ui/ActionMenu';
import { Button } from '@/components/ui/Button';
import type { PageProps } from '@/components/shell/pages';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useAppStore } from '@/stores/appStore';
import { isTauri } from '@/utils/paths';
import { maskUid } from '@/utils/uid';
import { Clock, FunnelX, RefreshCw, Plus, ExternalLink, LayoutGrid, List, UserRound, Heart, ShoppingCart, Copy, HandHeart, Check, CheckCircle2, PackageX, Flag, ClipboardList, TrendingUp, House, Globe, Search } from 'lucide-react';
import { useIsMobile, useMediaQuery } from '@/hooks/useIsMobile';
import { useStarVisitAvailability } from '@/hooks/useStarVisitAvailability';
import { aggregatorFetch, aggregatorMutate, getAggregatorClientToken, setAggregatorOwnerToken } from '@/services/aggregatorService';
import type { WantedOffersData } from '@/services/aggregatorContract';
import { listingCardGrid, shopCardGrid } from './cardGrid';
import { formatItemTimestamp, formatPagePrices, getVegetableReportTarget } from './listingText';
import { resetDuration } from './resetScheduler';
import { getChannelSiteUrl } from './siteLinks';
import { openExternalUrl } from '@/utils/externalUrl';
import { validateIdentityInput } from './formRules';
import { AggregatorDialog, Field, inputClass, buttonClass, primaryClass } from './AggregatorDialog';
import { IdentityDialog, IdentityFields, IdentitySwitcher, PublishDialog } from './AggregatorForms';
import { MyPostsDialog } from './MyPostsDialog';
import { responseBelongsToWindow } from './useAggregatorFeed';
import { listingIcons } from './listingIcons';
import { AggregatorItemVisual } from './AggregatorItemVisual';
import type { TabRailItem } from '@/components/ui/TabRail';
import { gameItemName } from '@/catalog/itemNames';
import { AggregatorShopFilterBar } from './AggregatorShopFilterBar';
import { extractShopItemMetadata, formatShopClassificationBadge, SHOP_COLOR_SWATCHES } from '@/catalog/shopTags';
import { StarCode, StarVisitButton } from '@/components/items/StarCode';
import { aggregatorLikeKey } from '@/records/aggregator';
import { shopCollectionEntry } from '@/records/listingFilters';
import { savedIdentities, savedIdentity, type AggregatorViewMode } from '@/records/aggregator/store';
import { normalizeShoppingName } from '@/records/shoppingList';
import { QuantityControl, ShoppingList } from './ShoppingList';
import { PriceAlertsPanel } from './PriceAlertsPanel';
import clsx from 'clsx';
import { getAggregatorErrorKey } from './errorText';
import type { AggregatorTarget } from './channelState';
import { useAggregatorChannel } from './useAggregatorChannel';
import { useAggregatorSubscriptions } from './useAggregatorSubscriptions';
import { copyTextToClipboard } from '@/utils/clipboard';
import {
  useStarVisitStore,
  type StarVisitAvailability,
  type StarVisitState,
} from '@/services/starVisitService';

const tradeCardLayout = 'mp-card min-w-0 p-3 flex flex-col gap-2';
const tradeItemLayout = 'flex items-center gap-2 min-w-0 @min-[480px]:@max-[680px]:col-span-full';
const flowerLayout = 'flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0';
const flowerCardLayout = `mp-card p-3 ${flowerLayout}`;
const flowerRowLayout = `px-3 py-1.5 ${flowerLayout}`;
const tradeRowLayout = 'grid items-center gap-x-3 gap-y-1 min-w-0 px-3 py-1.5 @min-[480px]:grid-cols-[minmax(0,1fr)_156px] @min-[680px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_156px]';

function ListingsSkeleton({ view, channel, writable, count }: {
  channel: AggregatorChannel;
  view: AggregatorViewMode;
  writable: boolean;
  count: number;
}) {
  const { t } = useTranslation();
  const card = view === 'card';
  const shop = channel === 'shop';
  const crops = channel === 'vegetable_price';
  const flowers = channel === 'featured_flower';
  const container = card ? (shop ? shopCardGrid : listingCardGrid) : 'mp-card divide-y divide-border shrink-0 @container';
  const layout = shop ? shopLayout(view) : crops ? cropLayout(view, writable)
    : flowers ? (card ? flowerCardLayout : flowerRowLayout)
    : card ? tradeCardLayout : tradeRowLayout;
  const bar = 'rounded bg-text-muted/15';
  return <div className={container} aria-label={t('common.loading')}>
    {Array.from({ length: count }, (_, i) => (
      <div key={i} aria-hidden="true" className={`${layout} animate-pulse`}>
        {flowers ? <>
          <div className={`${bar} size-9`} /><div className={`${bar} h-4 w-16`} />
          <div className={`${bar} h-7 w-28 ms-auto`} />
        </> : !shop && !crops ? <>
          <div className={tradeItemLayout}><div className={`${bar} size-9`} /><div className={`${bar} w-1/2 h-4`} /></div>
          <div className={`${bar} h-4 w-1/2`} />
          <div className={`${bar} h-7 w-28 justify-self-end`} />
        </> : crops ? <>
          <div className={`grid grid-cols-3 items-center justify-items-center ${card ? 'flex-1' : 'h-8'}`}>
            {[0, 1, 2].map(index => <div key={index} className={`${bar} w-2/3 max-w-20 ${card ? 'h-9' : 'h-4'}`} />)}
          </div>
          <div className="flex items-center justify-end h-8"><div className={`${bar} w-32 h-6`} /></div>
        </> : <>
          <div className={`flex items-center gap-2 ${card ? 'flex-1 min-h-[50px]' : 'flex-[1_1_220px] min-h-9'}`}>
            <div className={`${bar} ${card ? 'size-[50px]' : 'size-9'}`} />
            <div className={`${bar} h-4 w-1/2`} />
          </div>
          <div className={`flex items-center justify-between h-9 ${card ? '' : 'w-[458px] max-w-full ms-auto'}`}>
            <div className={`${bar} w-1/3 h-6`} /><div className={`${bar} w-12 h-4`} />
          </div>
        </>}
      </div>
    ))}
  </div>;
}

function ResetCountdown({ resetAt, hint }: { resetAt: number; hint: string }) {
  const { t, i18n } = useTranslation();
  const [now, setNow] = useState(Date.now);
  const remaining = resetAt - now;
  useEffect(() => {
    if (remaining <= 0) return;
    const step = remaining > 60_000 ? 60_000 : 1000;
    const timer = window.setTimeout(() => setNow(Date.now()), remaining % step + 1);
    return () => window.clearTimeout(timer);
  }, [remaining]);
  const duration = useMemo(() => resetDuration(remaining, i18n.language), [remaining, i18n.language]);
  return <span className="hidden xl:inline-flex items-center gap-1 text-xs text-text-muted tabular-nums whitespace-nowrap" data-mp-tooltip={hint}>
    <Clock size={14} aria-hidden />{t('aggregator.resetRemaining', { duration })}
  </span>;
}

export function AggregatorRoute({ target }: PageProps<AggregatorTarget>) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let active = true;
    preparePublicationStore().catch(() => {
      if (active) toast.error(tRef.current('aggregator.publicationUnavailable'));
    }).finally(() => { if (active) setReady(true); });
    return () => { active = false; };
  }, []);
  return ready ? <AggregatorPage target={target} /> : null;
}

// Keep shell-only changes (especially automatic sidebar collapse) out of the catalog.
const AggregatorPage = memo(function AggregatorPage({ target }: { target?: AggregatorTarget | null }) {
  const { t, i18n } = useTranslation();
  const isMobile = useIsMobile();
  const isDesktopRuntime = isTauri();
  const starVisit = useStarVisitStore();
  const starVisitAvailability = useStarVisitAvailability();
  const {
    source: aggregatorSource, site, currentSiteUrl, channel, activePanel, setActivePanel, switchSource, switchChannel, trade, useShopCatalog,
    overlay, setOverlay, view, changeViewMode, search, filters, shop, feed: feedGroup, pageView, actions, openMatchInChannel,
  } = useAggregatorChannel({ target, isDesktopRuntime, language: i18n.language, t });
  const visibleChannels = site.channels;
  const feed = feedGroup.state;
  const { isProductCatalog, items, listings, total } = pageView;
  const { notificationConfigured, quantities, totalQuantity, changeQuantity, reminderProduct, setReminderProduct, priceAlertCount } =
    useAggregatorSubscriptions({ activePanel, isDesktopRuntime, setOverlay, t });
  const publishIcon = site.canPost ? <Plus className="size-4" /> : <ExternalLink className="size-4" />;
  const handlePublishClick = () => {
    if (!site.canPost) {
      void openExternalUrl(currentSiteUrl).catch(() => toast.error(t('aggregator.operationFailed')));
      return;
    }
    setOverlay({ type: 'publish' });
  };
  // Only the generic listing table switches to a compact view at this width.
  const isCompactList = useMediaQuery(view === 'list' && !trade && !isProductCatalog ? '(max-width: 1023px)' : 'not all');
  const copy = useCallback(async (value: string) => {
    if (await copyTextToClipboard(value)) toast.success(t('aggregator.copied'));
    else toast.error(t('aggregator.copyFailed'));
  }, [t]);
  const openNotificationSettings = () => {
    const store = useAppStore.getState();
    store.setSettingsTargetSection('notification');
    store.setCurrentPage('settings');
  };
  const desktopTabs = useMemo<TabRailItem<string>[]>(() => {
    return [
      {
        id: 'shoppingList',
        domId: 'aggregator-tab-shopping-list',
        content: (
          <>
            <ShoppingCart className="size-4 shrink-0" />
            <span className="sr-only">{t('aggregator.shoppingList')}</span>
            <span className="tabular-nums">{totalQuantity}</span>
          </>
        ),
        title: t('aggregator.shoppingList'),
        ariaLabel: t('aggregator.shoppingList') + ' · ' + totalQuantity,
        controls: 'aggregator-panel',
      },
      ...(isDesktopRuntime ? [
        {
          id: 'priceSubscriptions',
          domId: 'aggregator-tab-price-subscriptions',
          content: (
            <>
              <TrendingUp className="size-4 shrink-0" />
              <span className="sr-only">{t('aggregator.priceSubscriptions.tabTitle')}</span>
              <span className="tabular-nums">{priceAlertCount}</span>
            </>
          ),
          title: t('aggregator.priceSubscriptions.tabTitle'),
          ariaLabel: t('aggregator.priceSubscriptions.tabTitle') + ' · ' + priceAlertCount,
          controls: 'aggregator-panel',
        },
      ] : []),
      ...visibleChannels.map((name) => {
        const label = t(`aggregator.channels.${name}`);
        return {
          id: `channel:${name}`,
          domId: `aggregator-tab-${name}`,
          content: label,
          ariaLabel: label,
          controls: 'aggregator-panel',
        };
      }),
    ];
  }, [visibleChannels, t, totalQuantity, isDesktopRuntime, priceAlertCount]);
  const selectedPanelValue = activePanel === 'channel' ? `channel:${channel}` : activePanel;
  const panelRef = useTabEntry(selectedPanelValue);
  const handlePanelChange = (nextValue: string) => {
    if (nextValue === 'shoppingList') {
      setActivePanel('shoppingList');
    } else if (nextValue === 'priceSubscriptions') {
      setActivePanel('priceSubscriptions');
    } else if (nextValue.startsWith('channel:')) {
      switchChannel(nextValue.slice('channel:'.length) as AggregatorChannel);
    }
  };
  const published = (matches: AggregatorItem[]) => { setOverlay(matches.length ? { type: 'matches', items: matches } : null); void feed.load(true); };
  const markingSoldOut = overlay?.type === 'confirm' && overlay.action.action === 'mark_consignment_sold_out';
  const compactBtn = `${buttonClass} ${trade ? 'mp-btn-xs' : 'mp-btn-sm'}`;
  const itemActions = (item: AggregatorItem, showCompletedInline = true, updateSeller?: (delta: number) => void) => {
    const id = String(item.id), ownerToken = feedGroup.owners[id], isBusy = actions.busyKeys.some(key => key.endsWith(`:${id}`));
    const closeAction = MY_POST_DELIST_ACTIONS[channel];
    const buttons: ReactNode[] = [];
    const writable = site.canPost && channel !== 'featured_flower' && !item.codes;
    if (writable) {
      const isLiked = actions.liked.has(aggregatorLikeKey(channel, id));
      const itemLabel = String(item.item_name ?? item.title ?? '');
      buttons.push(
        <button key="like" type="button" className={`mp-btn ${channel === 'vegetable_price' || trade ? 'mp-btn-xs px-1' : 'mp-btn-sm'} mp-btn-ghost mp-heart-btn ${isLiked ? 'is-liked' : ''} font-semibold tabular-nums`} disabled={isBusy} onClick={() => void actions.like(item, updateSeller)} aria-label={`${t(isLiked ? 'aggregator.unlike' : 'aggregator.like')} ${itemLabel}`} aria-pressed={isLiked} data-mp-tooltip={t(isLiked ? 'aggregator.unlike' : 'aggregator.like')}><Heart className={`w-3.5 h-3.5 ${isLiked ? 'fill-rose-500 text-rose-500' : ''}`} />{getItemLikes(item)}</button>,
      );
    }
    if (channel === 'shop' && !updateSeller) {
      const name = String(item.item_name ?? '').trim();
      const collectionEntry = shopCollectionEntry(item, shop.collection);
      if (collectionEntry) {
        const collected = collectionEntry.collected;
        const collectLabel = t(collected ? 'aggregator.unmarkCollected' : 'aggregator.markCollected');
        const displayName = name ? gameItemName(name, i18n.language) : '';
        buttons.push(
          <Button
            key="collect"
            variant="quiet"
            iconOnly
            icon={<CheckCircle2 size={18} strokeWidth={collected ? 2.25 : 2} aria-hidden="true" />}
            ariaLabel={displayName ? `${collectLabel} ${displayName}` : collectLabel}
            tooltip={collectLabel}
            aria-pressed={collected}
            data-shop-collect-toggle={collectionEntry.catalog}
            data-collected={collected ? 'true' : 'false'}
            className={collected ? 'bg-[var(--color-success-bg)] border-[var(--color-success-border)] text-success hover:brightness-95' : undefined}
            onClick={() => void shop.toggleCollection(collectionEntry, displayName)}
          />,
        );
      }
      if (name) {
        const quantity = quantities.get(normalizeShoppingName(name)) ?? 0;
        const product = {
          itemName: name,
          catalogCategory: typeof item.catalog_category === 'string' ? item.catalog_category : undefined,
          catalogQuality: typeof item.catalog_quality === 'string' ? item.catalog_quality : undefined,
        };
        const add = t('aggregator.addShoppingItem');
        buttons.push(
          <div key="cart" className={view === 'list' ? 'flex w-[94px] justify-center' : 'flex'}>
            {quantity > 0
              ? <QuantityControl item={{ ...product, quantity }} allowRemoval
                  onChange={value => changeQuantity(product, value)} />
              : <Button variant="quiet" iconOnly icon={
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                    strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M2 3h2l3 11.5A2 2 0 0 0 9 16h9a2 2 0 0 0 2-1.5l.5-2M5 7h5" />
                    <path d="M18 1.5v8m-4-4h8" />
                    <circle cx="9" cy="20.5" r="1" /><circle cx="18" cy="20.5" r="1" />
                  </svg>
                }
                  ariaLabel={add} tooltip={add} onClick={() => changeQuantity(product, 1)} />}
          </div>,
        );
      }
    }
    if (writable && channel === 'vegetable_price' && !ownerToken && isStillOpen(item)) {
      buttons.push(
        <Button key="report-risk" variant="quiet" size="sm" iconOnly icon={<Flag size={15} />}
          ariaLabel={t('aggregator.reportRiskAction')} tooltip={t('aggregator.reportRiskAction')}
          onClick={() => setOverlay({ type: 'report_risk', item })} />,
      );
    }
    if (writable && ownerToken && closeAction && isStillOpen(item)) {
      buttons.push(
        <button key="close" type="button" className={compactBtn} onClick={() => setOverlay({ type: 'confirm', item, action: { action: closeAction, id, data: { ownerToken } } })}>{channel === 'vegetable_price' || channel === 'consignment' ? t('common.delete') : t('aggregator.closePost')}</button>,
      );
    }
    if (writable && channel === 'consignment' && isStillOpen(item)) {
      const ruleId = `consignment-sold-out-${id}`;
      buttons.push(
        <button
          key="sold-out"
          type="button"
          disabled={isBusy}
          className="mp-btn mp-btn-xs mp-btn-ghost aspect-square px-0"
          aria-label={t('aggregator.soldOut')}
          data-mp-tooltip={`${t('aggregator.soldOut')}\n${t('aggregator.soldOutRule')}`}
          aria-describedby={ruleId}
          onClick={() => setOverlay({ type: 'confirm', item, action: { action: 'mark_consignment_sold_out', id, data: { clientToken: getAggregatorClientToken() } } })}
        ><PackageX size={16} aria-hidden /></button>,
        <p key="sold-out-rule" id={ruleId} className="sr-only">
          {t('aggregator.soldOutRule')}
        </p>,
      );
    }
    if (writable && channel === 'wanted') {
      if (ownerToken) {
        buttons.push(
          <button key="offers" type="button" className={`${compactBtn} mp-btn-selected`} onClick={() => setOverlay({ type: 'offers', item })}>{t('aggregator.viewHelpers')} ({getItemOfferCount(item)})</button>,
        );
      } else if (isStillOpen(item)) {
        if (actions.offerIds.includes(id)) {
          buttons.push(
            <span key="offered" className="inline-flex items-center gap-1 min-h-8 px-2 sm:px-2.5 rounded-md border border-success/35 bg-success/12 text-xs font-medium text-success whitespace-nowrap"><Check className="w-3.5 h-3.5" />{t('aggregator.offered')}</span>,
            <button key="withdraw" type="button" disabled={isBusy} className={compactBtn} onClick={async () => { if (await actions.run(`withdraw:${id}`, { action: 'withdraw_wanted_offer', id, data: { clientToken: getAggregatorClientToken() } })) actions.noteOffer(id, false); }}>{t('aggregator.withdraw')}</button>,
          );
        } else {
          buttons.push(
            <button key="help" type="button" className={`${compactBtn} mp-btn-selected`} onClick={() => setOverlay({ type: 'help', item })}><HandHeart className="w-3.5 h-3.5" />{t('aggregator.offerHelp')}</button>,
          );
        }
      }
    }
    if (showCompletedInline && !isStillOpen(item)) {
      buttons.push(<span key="completed" className="text-xs text-text-muted">{t('aggregator.completed')}</span>);
    }
    if (!buttons.length) return null;
    const actionsClass = channel === 'vegetable_price'
      ? 'flex flex-wrap justify-center items-center'
      : isProductCatalog && !updateSeller
        ? clsx('flex items-center gap-1.5 shrink-0', view === 'list' && shop.collection !== null && 'w-[134px] justify-end')
        : 'flex flex-wrap items-center gap-1.5 min-w-0';
    return <div className={actionsClass}>{buttons}</div>;
  };
  const localName = (name: string) => gameItemName(name, i18n.language);
  const itemName = (item: AggregatorItem) => {
    const raw = item.item_name ?? item.flower ?? item.title;
    return raw == null ? t('aggregator.unnamed') : localName(String(raw));
  };
  const meaningfulNote = (item: AggregatorItem, crops: CropPrice[] | null) => {
    const raw = String(item.notes ?? item.description ?? item.content ?? '').trim();
    if (!raw) return '';
    // 今日菜价上游在未填备注时会自动把 content 填成「星空码: XXX」或「UID: XXX」，与下方身份栏重复
    if (channel === 'vegetable_price' && /^(?:星空码|UID)\s*[:：]\s*[A-Za-z0-9]+$/i.test(raw)) return '';
    if (channel === 'vegetable_price') {
      if (raw === '今日菜价' || /^星空码\s*[:：]\s*[A-Za-z0-9-]+\s*\|\s*UID\s*[:：]\s*\d+$/i.test(raw)) return '';
      // Ignore generated price summaries only when every pair is already visible.
      const summary = raw.split(/[,，、;；\n]+/).every(part => {
        const pair = /^(.+?)\s*[:：]\s*(\d+)\s*(?:碎钱)?$/.exec(part.trim());
        return pair && crops?.some(row => row.crop === pair[1].trim() && row.price === Number(pair[2]));
      });
      if (summary) return '';
    }
    return localName(raw);
  };
  const details = (item: AggregatorItem, mode: AggregatorViewMode = view) => {
    const note = meaningfulNote(item, null);
    const displayPrice = getItemDisplayPrice(item);
    const shopTags = channel === 'shop' ? [item.catalog_category, item.catalog_quality].filter(Boolean) : [];
    const shopMeta = channel === 'shop' ? extractShopItemMetadata(item) : null;
    const classificationParts = shopMeta ? formatShopClassificationBadge(shopMeta) : [];
    const classificationText = shopMeta && classificationParts.length > 0
      ? classificationParts
        .map(part => catalogTagLabel(part, i18n.language))
        .join(' · ')
      : '';
    const hasShopAttrs = Boolean(
      shopMeta && (shopMeta.colors.length > 0 || shopMeta.materials.length > 0 || shopMeta.styles.length > 0),
    );
    return <>
      <div className="flex flex-wrap items-baseline gap-[5px] min-w-0">
        {displayPrice !== null && <span className="inline-flex items-baseline gap-1 mr-2 text-body tabular-nums"><span className="text-text-secondary">{t('aggregator.price')}</span><strong className={mode === 'card' ? 'text-title font-bold text-accent' : 'text-reading font-bold text-accent'}>{displayPrice}</strong><span className="text-caption text-text-muted">{t('aggregator.currency')}</span></span>}
        <span className="inline-flex items-baseline gap-1 text-body text-text-secondary tabular-nums">{t('aggregator.quantity')}: <strong className="font-semibold text-text-primary">{String(item.item_count ?? 1)}</strong></span>
        {(shopTags.length > 0 || classificationText) && <div className="flex flex-wrap gap-1 basis-full">
          {shopTags.map((tag, index) => <span key={index} className="mp-badge mp-badge-neutral">{catalogTagLabel(String(tag), i18n.language)}</span>)}
          {classificationText && <span className="mp-badge mp-badge-neutral">{classificationText}</span>}
        </div>}
      </div>
      {hasShopAttrs && shopMeta && (
        <div data-shop-item-attrs="true" className="flex flex-wrap items-center gap-1 min-w-0">
          {shopMeta.colors.map(color => {
            const active = shop.filters.colors.includes(color);
            const swatch = SHOP_COLOR_SWATCHES[color];
            return (
              <button
                key={`c:${color}`}
                type="button"
                aria-pressed={active}
                onClick={() => shop.toggleTag('colors', color)}
                className={`inline-flex items-center gap-1 h-5 px-1.5 rounded-xs border text-caption transition-colors cursor-pointer ${active ? 'border-accent bg-[var(--mp-accent-soft)] text-accent font-medium' : 'border-border/80 bg-bg-canvas text-text-muted hover:text-text-primary hover:border-border-strong'}`}
              >
                {swatch && <span aria-hidden="true" className={`w-2 h-2 rounded-full shrink-0 ${color === '白色' || color === '银色' ? 'ring-1 ring-border-strong' : 'ring-1 ring-black/15 dark:ring-white/20'}`} style={{ background: swatch }} />}
                <span>{catalogTagLabel(color, i18n.language)}</span>
              </button>
            );
          })}
          {shopMeta.materials.map(material => {
            const active = shop.filters.materials.includes(material);
            return (
              <button
                key={`m:${material}`}
                type="button"
                aria-pressed={active}
                onClick={() => shop.toggleTag('materials', material)}
                className={`inline-flex items-center h-5 px-1.5 rounded-xs border text-caption transition-colors cursor-pointer ${active ? 'border-accent bg-[var(--mp-accent-soft)] text-accent font-medium' : 'border-border/80 bg-bg-canvas text-text-muted hover:text-text-primary hover:border-border-strong'}`}
              >
                {catalogTagLabel(material, i18n.language)}
              </button>
            );
          })}
          {shopMeta.styles.map(style => {
            const active = shop.filters.styles.includes(style);
            return (
              <button
                key={`s:${style}`}
                type="button"
                aria-pressed={active}
                onClick={() => shop.toggleTag('styles', style)}
                className={`inline-flex items-center h-5 px-1.5 rounded-xs border text-caption transition-colors cursor-pointer ${active ? 'border-accent bg-[var(--mp-accent-soft)] text-accent font-medium' : 'border-border/80 bg-bg-canvas text-text-muted hover:text-text-primary hover:border-border-strong'}`}
              >
                {catalogTagLabel(style, i18n.language)}
              </button>
            );
          })}
        </div>
      )}
      {note && <p className="text-xs leading-relaxed text-text-muted whitespace-pre-wrap break-words line-clamp-2 lg:line-clamp-3">{note}</p>}
    </>;
  };
  const codeControl = useCallback((code: string, { targetLabel, active = true }: { targetLabel?: string; active?: boolean } = {}) => (
    <StarCode code={code} onCopy={() => void copy(code)} targetLabel={targetLabel} active={active}
      starVisit={starVisit} availability={starVisitAvailability} />
  ), [copy, starVisit, starVisitAvailability]);
  const copyUid = (uid: string) => (
    <button type="button" className="text-xs font-mono text-text-muted hover:text-accent transition-colors"
      data-mp-tooltip={t('aggregator.copyUid')} onClick={() => void copy(uid)}>UID {maskUid(uid)}</button>
  );
  const identity = (item: AggregatorItem, timestamp?: string, canVisit = isStillOpen(item), cardActions?: ReactNode) => {
    const code = getItemStarCode(item), uid = getItemAuthorUid(item);
    const author = getItemAuthorName(item);
    const showAuthor = author ? author !== code && author !== uid : !code && !uid;
    if (channel === 'vegetable_price' || (trade && view === 'list')) {
      return <div className="flex items-center gap-2 min-w-0">
        <div className="flex-1 min-w-0 text-caption text-text-secondary">
          <div className="flex items-center gap-1">
            {showAuthor && <span className="truncate" data-mp-tooltip={author}>{author || t('aggregator.anonymous')}</span>}
            {timestamp && <time className="text-text-muted tabular-nums">{timestamp}</time>}
          </div>
          {uid && copyUid(uid)}
        </div>
        {code ? codeControl(code, { targetLabel: author || itemName(item), active: canVisit })
          : !uid && <span className="text-xs text-text-muted">{t('aggregator.noCode')}</span>}
      </div>;
    }
    const stacked = view === 'card' && channel !== 'shop';
    return <div className={stacked ? 'w-full min-w-0 space-y-2' : 'flex items-center flex-wrap gap-x-2 gap-y-1 min-w-0'}>
      {(showAuthor || timestamp || (stacked && code && uid)) && (
        <div className="flex items-center gap-2 min-w-0 text-body text-text-secondary">
          {showAuthor && <span className="font-medium truncate">{author || t('aggregator.anonymous')}</span>}
          {timestamp && <time className="text-xs text-text-muted tabular-nums shrink-0">{timestamp}</time>}
          {stacked && code && uid && <span className="ms-auto shrink-0">{copyUid(uid)}</span>}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 min-w-0 min-h-[var(--mp-control-sm)]">
        {code ? codeControl(code, { targetLabel: author || itemName(item), active: canVisit })
          : uid ? copyUid(uid) : <span className="text-xs text-text-muted">{t('aggregator.noCode')}</span>}
        {!stacked && code && uid && copyUid(uid)}
        {cardActions && <div className="ms-auto min-w-0">{cardActions}</div>}
      </div>
    </div>;
  };
  const tableActions = view === 'list' && !isCompactList && !trade && channel !== 'vegetable_price'
    ? listings.map(({ records }) => itemActions(records[0])) : [];
  const showActionColumn = tableActions.some(Boolean);

  const isCropChannel = channel === 'vegetable_price';
  const copyPricesButton = isCropChannel && (
    <Button variant="quiet" iconOnly icon={<Copy size={16} />}
      ariaLabel={t('aggregator.copyPagePrices')} tooltip={t('aggregator.copyPagePrices')}
      disabled={!listings.length || feed.loading || feed.resetPending || search.value.trim() !== search.debounced}
      onClick={async () => {
        if (!feedGroup.response || !responseBelongsToWindow(feedGroup.response, Date.now(), aggregatorSource)) return toast.info(t('aggregator.resetNotice'));
        const rows = formatPagePrices(listings, localName);
        if (rows.length && await copyTextToClipboard(rows.join('\n'))) {
          toast.success(t('aggregator.pricesCopied', { count: rows.length }));
        } else {
          toast.error(t('aggregator.copyFailed'));
        }
      }} />
  );
  const sortControl = isCropChannel ? (
    <SortControl
      ariaLabel={t('aggregator.sort')}
      value={filters.ascending ? filters.activePrice.reverse : filters.activePrice?.value ?? ''}
      options={filters.priceFields}
      onChange={filters.setPriceSort}
    />
  ) : (
    <SortControl ariaLabel={t(useShopCatalog ? 'aggregator.catalogSort' : 'aggregator.pageSort')} value={filters.localOrder}
      options={filters.fields} onChange={filters.setLocalOrder} />
  );
  const habitatFilter = site.groupedProducts && channel === 'shop' && (
    <button type="button" className="mp-dex-chip shrink-0" aria-pressed={filters.habitat}
      data-mp-tooltip={t('aggregator.habitatHint')}
      onClick={() => filters.setHabitat(value => !value)}>
      <House size={14} />{t('aggregator.habitatOnly')}
    </button>
  );
  const flowerFilters = channel === 'featured_flower' && <>
    <Button variant="quiet" size="sm" iconOnly icon={<ExternalLink size={15} />}
      tooltip={t('aggregator.openSite')}
      onClick={() => void openExternalUrl(currentSiteUrl).catch(() => toast.error(t('aggregator.operationFailed')))} />
    {['', ...FEATURED_FLOWER_TYPES].map(value => (
      <button key={value} type="button" className="mp-dex-chip shrink-0"
        aria-pressed={filters.flower === value}
        onClick={() => filters.setFlower(value)}>
        {value ? localName(value) : t('aggregator.all')}
      </button>
    ))}
  </>;
  const clearFiltersButton = (
    <Button variant="quiet" iconOnly icon={<FunnelX size={16} />}
      ariaLabel={t('aggregator.clearFilters')} tooltip={t('aggregator.clearFilters')}
      data-testid="shop-filter-clear-all" disabled={!filters.hasActive} onClick={filters.clearAll} />
  );
  const searchInput = (
    <SearchInput
      aria-label={t('aggregator.search')}
      placeholder={t('aggregator.searchHint')}
      value={search.value}
      onChange={search.update}
      clear={{ label: t('aggregator.clearFilters'), onClick: () => search.applyImmediate('') }}
    />
  );

  const viewModeControl = (
    <Segmented
      semantic="toggle"
      size="sm"
      ariaLabel={`${t('aggregator.cardView')} / ${t('aggregator.listView')}`}
      value={view}
      onChange={changeViewMode}
      options={[
        {
          value: 'card',
          label: <LayoutGrid className="w-3.5 h-3.5" />,
          title: t('aggregator.cardView'),
          ariaLabel: t('aggregator.cardView'),
        },
        {
          value: 'list',
          label: <List className="w-3.5 h-3.5" />,
          title: t('aggregator.listView'),
          ariaLabel: t('aggregator.listView'),
        },
      ]}
    />
  );
  const sourceLabel = t(`settings.aggregatorSource.short.${aggregatorSource}`);
  const accountMenuItems: ActionMenuItem[] = [
    ...(site.canPost
      ? [
          {
            label: t('aggregator.identityTitle'),
            icon: <UserRound className="size-4" />,
            onSelect: () => setOverlay({ type: 'identity' }),
          },
          {
            label: t('aggregator.myPosts.title'),
            icon: <ClipboardList className="size-4" />,
            onSelect: () => setOverlay({ type: 'my_posts' }),
          },
        ]
      : []),
    {
      label: t('aggregator.openSite'),
      icon: <ExternalLink className="size-4" />,
      onSelect: () => {
        void openExternalUrl(currentSiteUrl).catch(() => toast.error(t('aggregator.operationFailed')));
      },
      separatorBefore: site.canPost,
    },
  ];

  // Keep the header mounted across tabs. The cart owns its scroll panes.
  return <PageFrame as="section" scrollKey={feedGroup.scrollKey} className={clsx('aggregator-surface w-full', activePanel === 'shoppingList' && 'mp-page-split')} aria-label={t('aggregator.tabTitle')} data-testid="aggregator-page">
    <PageHeader
      title={t('aggregator.tabTitle')}
      navigation={
        <PageHeaderTabs
          overflowLabel={t('aggregator.moreTabs')}
          items={desktopTabs}
          activeId={selectedPanelValue}
          onSelect={handlePanelChange}
          ariaLabel={t('aggregator.channelsLabel')}
          testId="aggregator-tab-rail"
        />
      }
      context={
        <ActionMenu
          label={sourceLabel}
          icon={<Globe className="size-4 text-accent" />}
          showLabel
          collapseLabel
          tooltip={t('settings.aggregatorSource.switchTooltip')}
          items={AGGREGATOR_SOURCES.map(source => ({
            id: source,
            label: t(`settings.aggregatorSource.short.${source}`),
            checked: source === aggregatorSource,
            onSelect: () => switchSource(source),
          }))}
        />
      }
      actions={
        <>
          {activePanel === 'channel' && <ActionMenu
            label={t('aggregator.identityTitle')}
            icon={<UserRound className="size-4" />}
            items={accountMenuItems}
          />}
          {activePanel === 'channel' && (
            <Button
              variant="primary"
              icon={publishIcon}
              collapseLabel
              tooltip={site.canPost ? t('aggregator.publish') : t('aggregator.publishExternalHint')}
              onClick={handlePublishClick}
              className="aggregator-primary"
            >
              {t('aggregator.publish')}
            </Button>
          )}
        </>
      }
    />
    <div ref={panelRef} id="aggregator-panel" aria-label={t('aggregator.channelsLabel')} aria-busy={activePanel === 'channel' && feed.loading} className={activePanel === 'shoppingList'
      ? '@container flex min-h-0 flex-1 flex-col' : '@container grow shrink-0 px-[var(--mp-page-gutter)] py-3 md:py-4 flex flex-col gap-3'}>
      {activePanel === 'priceSubscriptions' ? <PriceAlertsPanel notificationConfigured={notificationConfigured} onOpenNotificationSettings={openNotificationSettings} /> : activePanel === 'shoppingList' ? (
        <ShoppingList shopWindow={aggregatorWindowStartMs('shop_items', feed.now, aggregatorSource)}
          nameOf={localName} onQuantity={changeQuantity}
          source={aggregatorSource} renderCode={codeControl}
          selected={isDesktopRuntime ? reminderProduct : null} closePanel={() => setReminderProduct(null)}
          onReminder={isDesktopRuntime ? setReminderProduct : undefined}
          notificationConfigured={notificationConfigured} onOpenNotificationSettings={openNotificationSettings} />
      ) : (
      <>
      <div className={clsx('shrink-0 flex flex-col gap-2 min-w-0', (!isMobile || useShopCatalog) && 'rounded-panel border border-border bg-bg-elevated px-3.5 py-2.5 shadow-[var(--mp-card-shadow)]')}>
      {isMobile ? (
        <div className="shrink-0 flex flex-col gap-2 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <form role="search" onSubmit={search.submit} className="relative flex-1 min-w-0">{searchInput}</form>
            {viewModeControl}
            <Button
              variant="quiet"
              size="sm"
              iconOnly
              icon={<RefreshCw className={clsx('size-4', feed.loading && 'animate-spin')} />}
              ariaLabel={t('aggregator.refresh')}
              tooltip={feedGroup.cooldown ? `${feedGroup.cooldown}s` : t('aggregator.refresh')}
              disabled={activePanel !== 'channel' || feed.loading || feedGroup.cooldown > 0 || feed.resetPending}
              onClick={() => void feed.load(true, Boolean(feed.error && feed.failure?.append))}
            />
          </div>
          <div className="flex items-center gap-1.5 min-w-0">
            {sortControl}
            <div data-tab-wheel-scroll="true" className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto overflow-y-hidden overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {habitatFilter}
              {copyPricesButton}
              {flowerFilters}
              {filters.hasActive && clearFiltersButton}
            </div>
          </div>
        </div>
      ) : (
      <div className="flex flex-wrap lg:flex-nowrap items-start lg:items-center justify-between gap-2 min-w-0">
        <div className="flex flex-wrap lg:flex-nowrap items-center gap-2 min-w-0 flex-1">
          <form role="search" onSubmit={search.submit} className="relative flex-1 min-w-[160px] max-w-[268px] lg:flex-none lg:w-[210px] xl:w-[248px] shrink-0">{searchInput}</form>
          {habitatFilter}
          {channel === 'featured_flower' && <div data-tab-wheel-scroll="true" className="flex items-center gap-1.5 min-w-0 overflow-x-auto overflow-y-hidden overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">{flowerFilters}</div>}
          {sortControl}
          {copyPricesButton}
          {clearFiltersButton}
        </div>
        <div className="flex items-center gap-2 shrink-0 ml-auto">
          {feedGroup.nextReset && <ResetCountdown key={feedGroup.nextReset} resetAt={feedGroup.nextReset}
            hint={t(channel === 'shop' ? 'aggregator.shopReset' : 'aggregator.vegetableReset')} />}
          {viewModeControl}
          <Button
            variant="quiet"
            size="sm"
            iconOnly
            icon={<RefreshCw className={clsx('size-4', feed.loading && 'animate-spin')} />}
            ariaLabel={t('aggregator.refresh')}
            tooltip={feedGroup.cooldown ? `${feedGroup.cooldown}s` : t('aggregator.refresh')}
            disabled={activePanel !== 'channel' || feed.loading || feedGroup.cooldown > 0 || feed.resetPending}
            onClick={() => void feed.load(true, Boolean(feed.error && feed.failure?.append))}
          />
        </div>
      </div>
      )}

      {useShopCatalog && (
        <AggregatorShopFilterBar
          filters={shop.filters}
          facets={shop.facets}
          expanded={shop.open}
          isMobile={isMobile}
          loading={feedGroup.aggregateAllPages && (feed.loading || (!feed.aggregated && !feed.error) || (shop.filterCollection && !shop.collection))}
          uncollectedOnly={shop.filterCollection}
          unmarkedCatalogs={shop.collection?.unmarked}
          onToggleUncollected={shop.canFilterCollection ? () => shop.setUncollectedOnly(value => !value) : undefined}
          aggregated={Boolean(feedGroup.response && feed.aggregated)}
          scannedCount={shop.scannedCount}
          upstreamTotal={shop.upstreamTotal}
          matchedCount={total}
          onToggleExpanded={() => shop.setOpen(open => !open)}
          onToggleTag={shop.toggleTag}
          onClearGroup={shop.clearGroup}
          onRemoveChip={shop.removeChip}
          extraChips={[
            ...(filters.habitat ? [{ key: 'habitat', label: t('aggregator.habitatOnly'), remove: () => filters.setHabitat(false) }] : []),
            ...(search.debounced ? [{ key: 'search', label: search.debounced, remove: () => search.applyImmediate('') }] : []),
          ]}
        />
      )}
      </div>

      {search.localPinyin && <div role="note" className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-md border border-border bg-bg-elevated text-xs text-text-secondary">
        <span>{search.habitatLocalPinyin ? t('aggregator.pinyinSearchHabitatHint') : t('aggregator.pinyinSearchPageHint')}</span>
        {!search.habitatLocalPinyin && <button type="button" className="mp-btn mp-btn-sm mp-btn-ghost shrink-0" onClick={() => search.setServerFallback(true)}>{t('aggregator.searchTextFallback')}</button>}
      </div>}

      {feedGroup.searchingTrades || (feed.loading || (feedGroup.aggregateAllPages && !feed.aggregated && !feed.error && !feed.reset)) && !feedGroup.displayResponse ? (
        <ListingsSkeleton view={view} channel={channel} writable={site.canPost} count={24} />
      )
        : !items.length ? (
          <p role="status" className="flex-1 min-h-56 grid place-items-center text-center text-text-muted">
            {feed.reset && !feed.error ? t('aggregator.resetNotice') : t('aggregator.emptyTitle')}
          </p>
        )
          : isCropChannel ? (
            <CropPriceListings season={filters.season} listings={listings} view={view} note={meaningfulNote}
              seller={({ item, records }) => identity(item, formatItemTimestamp(item.published_at ?? item.created_at, feed.now),
                records.some(isStillOpen))}
              writable={site.canPost} actions={record => itemActions(record, false)}
            />
          )
          : isProductCatalog ? <>
            <GlennShop items={items}
              loadMore={feedGroup.loadMore}
              key={`${shop.scopeKey}:${feedGroup.displayResponse?.fetchedAt}`} renderSeller={(seller, update) => <>
                <div className="min-w-0">
                  {identity(seller)}
                  {seller.notes && <p className="text-xs text-text-secondary break-words">{seller.notes}</p>}
                </div>
                {itemActions(seller, false, update)}
              </>} source={aggregatorSource} view={view}
              nameOf={itemName} actions={itemActions}
              renderCode={codeControl} />
          </>
          : trade ? <VirtualRows key={channel} items={listings} card={view === 'card'} gridClass={listingCardGrid}
            cardHeight={channel === 'featured_flower' ? 66 : 128} loadMore={feedGroup.loadMore}
            render={({ key, item, records }) => {
              const flower = channel === 'featured_flower';
              const card = view === 'card';
              const name = itemName(item);
              const price = getItemDisplayPrice(item);
              const note = meaningfulNote(item, null);
              const buttons = itemActions(records[0], false);
              const timestamp = formatItemTimestamp(item.published_at ?? item.created_at, feed.now);
              return <article key={key} data-aggregator-card={card ? channel : undefined}
                data-aggregator-list-row={!card ? channel : undefined} className={flower
                  ? (card ? flowerCardLayout : flowerRowLayout)
                  : (card ? tradeCardLayout : tradeRowLayout)}>
                <div className={flower ? 'flex items-center gap-2 min-w-0 flex-1' : tradeItemLayout}>
                  <AggregatorItemVisual variant="compact" icons={listingIcons(channel, item)} language={i18n.language} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                      <h3 className="font-semibold break-words min-w-0 line-clamp-2" data-mp-tooltip={name}>{name}</h3>
                      {(!flower || Number(item.item_count) > 1) && <span className="font-medium text-accent tabular-nums"><span className="sr-only">{t('aggregator.quantity')}</span>×{item.item_count ?? 1}</span>}
                      {price !== null && <span className="text-caption tabular-nums text-text-secondary"><strong className="text-accent">{price}</strong> {t('aggregator.currency')}</span>}
                      {records.some(record => feedGroup.owners[String(record.id)]) && <span className="mp-pill mp-pill-accent">{t('aggregator.mine')}</span>}
                      {!isStillOpen(item) && <span className="mp-pill mp-pill-neutral">{t('aggregator.completed')}</span>}
                    </div>
                    {flower && card && <time className="block text-caption text-text-muted tabular-nums">{timestamp}</time>}
                    {note && <p data-mp-tooltip={note} className="line-clamp-2 break-words text-caption text-text-secondary">{note}</p>}
                  </div>
                </div>
                <div className={flower ? (card ? 'max-w-full ms-auto' : 'min-w-0 flex-[1_1_210px]') : card ? 'mt-auto min-w-0' : 'min-w-0'}>
                  {identity(item, flower && card ? undefined : timestamp, records.some(isStillOpen), card ? buttons : undefined)}
                </div>
                {!card && buttons && <div className="min-w-0 justify-self-end [&>div]:justify-end">{buttons}</div>}
              </article>;
            }} />
          : view === 'card' ? <div className={listingCardGrid}>{listings.map(({ key, item, records }) => {
            const isMine = records.some(record => feedGroup.owners[String(record.id)]);
            const isSingleClosed = !isStillOpen(item);
            const timestamp = formatItemTimestamp(item.published_at ?? item.created_at, feed.now);
            const actionsNode = itemActions(records[0], false);
            return <article key={key} data-aggregator-card={channel} className="mp-card @container mp-card-panel flex flex-col min-w-0 hover:border-border-strong transition-colors">
              <div className="flex-1 min-w-0 p-3 flex flex-col gap-2">
                <div className="flex items-start gap-3 min-w-0">
                  <AggregatorItemVisual variant="list" icons={listingIcons(channel, item)} language={i18n.language} />
                  <div className="flex-1 min-w-0 space-y-1">
                    <div className="flex items-start justify-between gap-1.5 min-w-0">
                      <h3 className="font-semibold break-words line-clamp-2 lg:line-clamp-3 min-w-0 flex-1">{itemName(item)}</h3>
                      {(isMine || isSingleClosed) && <div className="flex items-center gap-1 shrink-0">{isMine && <span className="mp-pill mp-pill-accent">{t('aggregator.mine')}</span>}{isSingleClosed && <span className="mp-pill mp-pill-neutral">{t('aggregator.completed')}</span>}</div>}
                    </div>
                    {details(item, 'card')}
                  </div>
                </div>
                <div className="mt-auto flex flex-wrap items-center justify-between gap-1.5 min-w-0">
                  {identity(item, timestamp, records.some(isStillOpen), actionsNode)}
                </div>
              </div>
            </article>;
          })}</div>
            : isCompactList ? <div data-aggregator-mobile-list="true" data-aggregator-compact-list="true" className="mp-card mp-card-panel w-full min-w-0 shrink-0 divide-y divide-border overflow-hidden">{listings.map(({ key, item, records }) => {
              const isMine = records.some(record => feedGroup.owners[String(record.id)]);
              const isSingleClosed = !isStillOpen(item);
              const timestamp = formatItemTimestamp(item.published_at ?? item.created_at, feed.now);
              const actionsNode = itemActions(records[0], false);
              return <div key={key} data-aggregator-list-row={channel} className="py-2 px-3 flex flex-col gap-1.5 min-w-0">
                <div className="flex items-start gap-3 min-w-0">
                  <AggregatorItemVisual variant="list" icons={listingIcons(channel, item)} language={i18n.language} />
                  <div className="flex-1 min-w-0 flex flex-col gap-1.5">
                    <div className="flex items-start justify-between gap-1.5 min-w-0">
                      <h3 className="font-bold text-heading leading-5 text-text-primary break-words line-clamp-2 min-w-0 flex-1">{itemName(item)}</h3>
                      {(isMine || isSingleClosed) && <div className="flex items-center gap-1 shrink-0">{isMine && <span className="mp-pill mp-pill-accent">{t('aggregator.mine')}</span>}{isSingleClosed && <span className="mp-pill mp-pill-neutral">{t('aggregator.completed')}</span>}</div>}
                    </div>
                    {details(item, 'list')}
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  {identity(item, timestamp, records.some(isStillOpen))}
                  {actionsNode}
                </div>
              </div>;
            })}</div>
              : <div className="mp-card mp-card-panel w-full min-w-0 shrink-0 overflow-x-auto"><table className="mp-table table-fixed w-full min-w-[720px]"><colgroup><col className="w-[26%]" /><col className="w-[22%]" /><col />{showActionColumn && <col className="w-[22%]" />}</colgroup><thead><tr><th className="!pl-4">{t('aggregator.itemName')}</th><th>{t('aggregator.publisher')}</th><th>{t('aggregator.details')}</th>{showActionColumn && <th className="r !pr-4">{t('aggregator.actions')}</th>}</tr></thead><tbody>{listings.map(({ key, item, records }, index) => <tr key={key} className="transition-colors"><td className="font-medium !pl-4 !py-1.5"><div className="flex items-start gap-3 min-w-0"><AggregatorItemVisual variant="list" icons={listingIcons(channel, item)} language={i18n.language} /><div className="min-w-0 break-words pt-0.5"><div className="text-heading font-bold leading-5 text-text-primary">{itemName(item)}</div><time className="block text-xs font-normal text-text-muted mt-1 tabular-nums">{formatItemTimestamp(item.published_at ?? item.created_at, feed.now)}</time></div></div></td><td className="!py-1.5">{identity(item, undefined, records.some(isStillOpen))}</td><td className="space-y-1 !py-1.5">{details(item, 'list')}</td>{showActionColumn && <td className="!pr-4 !py-1.5"><div className="flex justify-end">{tableActions[index]}</div></td>}</tr>)}</tbody></table></div>}
      {feed.hasNextPage && feed.loading && (
        <div role="status" className="shrink-0 text-center text-caption text-text-muted">{t('common.loading')}</div>
      )}
      </>
      )}
    </div>
    {overlay?.type === 'identity' && <IdentityDialog onClose={() => setOverlay(null)} />}
    {overlay?.type === 'my_posts' && <MyPostsDialog onClose={() => setOverlay(null)} onChanged={changed => { if (activePanel === 'channel' && changed === channel) void feed.load(true); }} />}
    {overlay?.type === 'publish' && <PublishDialog key={channel} channel={channel} onClose={() => setOverlay(null)} onPublished={published} />}
    {overlay?.type === 'report_risk' && (
      <AggregatorDialog
        title={t('aggregator.reportRiskAction')}
        busy={false}
        onClose={() => setOverlay(null)}
        footer={
          <>
            <button type="button" className={buttonClass} onClick={() => setOverlay(null)}>{t('common.cancel')}</button>
            <button
              type="button"
              className="mp-btn mp-btn-sm mp-btn-primary font-semibold"
              onClick={() => {
                setOverlay(null);
                void openExternalUrl(getChannelSiteUrl('vegetable_price', aggregatorSource, i18n.language)).catch(() => toast.error(t('aggregator.operationFailed')));
              }}
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>{t('aggregator.reportRiskOpenSite')}</span>
            </button>
          </>
        }
      >
        <div className="space-y-3 text-body">
          <div className="flex items-center gap-2 flex-wrap">
            <strong>{getVegetableReportTarget(overlay.item, itemName(overlay.item), localName)}</strong>
            <span className="text-text-secondary">{getItemAuthorName(overlay.item)}</span>
            {getItemStarCode(overlay.item) && (
              <button type="button" className="mp-btn mp-btn-sm font-mono" data-mp-tooltip={t('aggregator.copyIdentity')}
                onClick={() => void copy(getItemStarCode(overlay.item))}>
                <Copy size={14} />{getItemStarCode(overlay.item)}
              </button>
            )}
          </div>
          <p>{t('aggregator.reportRiskDialogBody')}</p>
          <p className="text-text-secondary">{t('aggregator.reportPriceCheck')}</p>
        </div>
      </AggregatorDialog>
    )}
    {overlay?.type === 'removeShoppingItem' && (
      <AggregatorDialog
        title={t('aggregator.removeShoppingItem')}
        width={420}
        onClose={() => setOverlay(null)}
        footer={<>
          <button className={buttonClass} onClick={() => setOverlay(null)}>{t('common.cancel')}</button>
          <button className={primaryClass} onClick={() => {
            changeQuantity(overlay.product, 0, true);
            setOverlay(null);
          }}>{t('aggregator.removeShoppingItem')}</button>
        </>}
      >
        <p className="text-sm">{t('aggregator.removeWithReminders', { name: localName(overlay.product.itemName) })}</p>
      </AggregatorDialog>
    )}
    {overlay?.type === 'confirm' && (
      <AggregatorDialog
        title={markingSoldOut ? t('aggregator.soldOut') : t('aggregator.confirmTitle')}
        busy={actions.busyKeys.length > 0}
        onClose={() => setOverlay(null)}
        footer={<>
          <button className={buttonClass} disabled={actions.busyKeys.length > 0} onClick={() => setOverlay(null)}>{t('common.cancel')}</button>
          <button className={primaryClass} disabled={actions.busyKeys.length > 0} onClick={async () => {
            const id = String(overlay.item.id);
            if (await actions.run(`confirm:${id}`, overlay.action)) {
              if (!markingSoldOut) setAggregatorOwnerToken(CHANNEL_ENDPOINT_MAP[channel], id, null);
              setOverlay(null);
            }
          }}>{t('common.confirm')}</button>
        </>}
      >
        <p className="text-sm text-text-secondary break-words">
          {t(markingSoldOut ? 'aggregator.confirmSoldOut' : 'aggregator.confirmMessage', { name: itemName(overlay.item) })}
        </p>
        {markingSoldOut && <p className="text-sm text-text-secondary">{t('aggregator.soldOutRule')}</p>}
      </AggregatorDialog>
    )}
    {overlay?.type === 'help' && <HelpDialog item={overlay.item} onClose={() => setOverlay(null)} onSuccess={id => { actions.noteOffer(id, true); setOverlay(null); void feed.load(true); }} />}
    {overlay?.type === 'offers' && <OffersDialog item={overlay.item} ownerToken={feedGroup.owners[String(overlay.item.id)]} starVisit={starVisit} starVisitAvailability={starVisitAvailability} onClose={() => setOverlay(null)} onClaimed={() => { setOverlay(null); void feed.load(true); }} />}
    {overlay?.type === 'matches' && <WantedMatchesDialog items={overlay.items} onClose={() => setOverlay(null)} itemName={itemName} renderCode={codeControl} renderUid={copyUid} onOpenInChannel={openMatchInChannel} />}
  </PageFrame>;
});
export default AggregatorPage;

export function WantedMatchesDialog({
  items,
  onClose,
  itemName,
  renderCode,
  renderUid,
  onOpenInChannel,
}: {
  items: AggregatorItem[];
  onClose: () => void;
  itemName: (item: AggregatorItem) => string;
  renderCode: (code: string, options: { targetLabel?: string; active?: boolean }) => ReactNode;
  renderUid: (uid: string) => ReactNode;
  onOpenInChannel: (item: AggregatorItem) => void;
}) {
  const { t } = useTranslation();
  const hasCode = items.some(item => Boolean(getItemStarCode(item)));
  return (
    <AggregatorDialog title={t('aggregator.matchesTitle')} onClose={onClose}>
      <p className="text-sm text-text-secondary">{t(hasCode ? 'aggregator.matchesHint' : 'aggregator.matchesSearchHint')}</p>
      {items.map((item, index) => {
        const matchChannel = getWantedMatchChannel(item);
        const name = itemName(item);
        const author = getItemAuthorName(item);
        const price = getItemDisplayPrice(item);
        const meta = [author, price !== null ? `${price} ${t('aggregator.currency')}` : ''].filter(Boolean).join(' · ');
        const code = getItemStarCode(item);
        const uid = getItemAuthorUid(item);
        return (
          <div key={`${matchChannel ?? 'match'}-${String(item.id)}-${index}`} className="py-3 border-b border-border flex items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <div className="flex items-center gap-1.5 min-w-0">
                {matchChannel && <span className="shrink-0 rounded px-1.5 py-0.5 text-caption font-medium bg-[var(--mp-accent-soft)] text-accent">{t(`aggregator.channels.${matchChannel}`)}</span>}
                <span className="text-sm font-medium min-w-0 truncate">{name}</span>
              </div>
              {meta && <p className="text-xs text-text-secondary truncate">{meta}</p>}
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {code ? renderCode(code, { targetLabel: author || name, active: isStillOpen(item) }) : (
                <>
                  {uid && renderUid(uid)}
                  <button type="button" className={`${buttonClass} mp-btn-sm`} onClick={() => onOpenInChannel(item)}>
                    <Search className="size-3.5 shrink-0" />
                    <span>{t('aggregator.matchesViewInChannel', { channel: t(`aggregator.channels.${matchChannel ?? 'shop'}`) })}</span>
                  </button>
                </>
              )}
            </div>
          </div>
        );
      })}
    </AggregatorDialog>
  );
}

function HelpDialog({ item, onClose, onSuccess }: { item: AggregatorItem; onClose: () => void; onSuccess: (id: string) => void }) {
  const { t } = useTranslation(); const [identityStore] = useState(savedIdentities); const [identity, setIdentity] = useState(savedIdentity), [note, setNote] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState(''); const lock = useRef(false);
  const offer = async () => {
    if (lock.current) return; const issue = validateIdentityInput({ ...identity, requireStarCode: true }); if (issue) { setError(t(`aggregator.validation.${issue.code}`)); return; }
    lock.current = true; setBusy(true); setError('');
    try { await aggregatorMutate({ action: 'offer_wanted_help', id: String(item.id), data: { starCode: identity.starCode, uid: identity.authorUid, name: identity.authorName, note, clientToken: getAggregatorClientToken() } }); onSuccess(String(item.id)); }
    catch (cause) { setError(t(getAggregatorErrorKey(cause))); }
    finally { lock.current = false; setBusy(false); }
  };
  return <AggregatorDialog title={t('aggregator.offerHelp')} onClose={onClose} busy={busy} closeOnBackdrop={!note.trim()} footer={<button className={primaryClass} disabled={busy} onClick={() => void offer()}>{busy ? t('common.loading') : t('aggregator.offerHelp')}</button>}><IdentitySwitcher profiles={identityStore.profiles} defaultId={identityStore.defaultId} value={identity} onSelect={setIdentity} disabled={busy} /><IdentityFields value={identity} onChange={setIdentity} /><Field label={t('aggregator.note')}><textarea className={inputClass} value={note} maxLength={500} onChange={e => setNote(e.target.value)} /></Field>{error && <p role="alert" className="text-error text-sm">{error}</p>}</AggregatorDialog>;
}
function OffersDialog({ item, ownerToken, starVisit, starVisitAvailability, onClose, onClaimed }: { item: AggregatorItem; ownerToken?: string; starVisit: StarVisitState; starVisitAvailability: StarVisitAvailability; onClose: () => void; onClaimed: () => void }) {
  const { t } = useTranslation(); const [offers, setOffers] = useState<Record<string, unknown>[]>([]), [loading, setLoading] = useState(true), [error, setError] = useState(''), [claimId, setClaimId] = useState<string | null>(null), [busy, setBusy] = useState(false); const lock = useRef(false);
  useEffect(() => { let ignore = false; if (!ownerToken) { setLoading(false); setError(t('aggregator.noOwnerToken')); return; } void aggregatorFetch<WantedOffersData>({ endpoint: 'wanted_offers', id: String(item.id), ownerToken }).then(r => { if (!ignore) setOffers(r.data.offers ?? []); }).catch(() => { if (!ignore) setError(t('aggregator.loadFailed')); }).finally(() => { if (!ignore) setLoading(false); }); return () => { ignore = true; }; }, [item.id, ownerToken, t]);
  const claim = async () => { if (!claimId || !ownerToken || lock.current) return; lock.current = true; setBusy(true); try { await aggregatorMutate({ action: 'claim_wanted_offer', id: String(item.id), data: { ownerToken, offerId: claimId } }); onClaimed(); } catch (cause) { setError(t(getAggregatorErrorKey(cause))); } finally { lock.current = false; setBusy(false); } };
  return <AggregatorDialog title={t('aggregator.viewHelpers')} onClose={onClose} busy={busy} footer={claimId ? <><button className={buttonClass} disabled={busy} onClick={() => setClaimId(null)}>{t('common.cancel')}</button><button className={primaryClass} disabled={busy} onClick={() => void claim()}><Check className="w-4 h-4" />{t('aggregator.confirmHelper')}</button></> : undefined}>
    {loading ? <p role="status">{t('common.loading')}</p> : !offers.length ? <p className="text-sm text-text-muted">{t('aggregator.noHelpers')}</p> : offers.map(offer => {
      const offerName = String(offer.name ?? offer.author_name ?? t('aggregator.anonymous'));
      const offerCode = getItemStarCode(offer);
      return <label key={String(offer.id)} className="flex gap-3 items-start border-b border-border py-3 cursor-pointer"><input type="radio" name="helper" checked={claimId === String(offer.id)} onChange={() => setClaimId(String(offer.id))} className="mt-1" /><div className="min-w-0 flex-1"><p className="text-sm font-medium">{offerName}</p><div className="flex flex-wrap items-center gap-1.5 mt-0.5"><span className="font-mono text-sm text-accent">{offerCode || maskUid(String(offer.uid ?? ''))}</span><StarVisitButton rawCode={offerCode} targetLabel={offerName} starVisit={starVisit} availability={starVisitAvailability} stopPropagation /></div><p className="text-xs text-text-secondary break-words">{String(offer.note ?? '')}</p></div></label>;
    })}
    {claimId && <p className="text-sm text-text-secondary">{t('aggregator.confirmHelperHint')}</p>}{error && <p role="alert" className="text-error text-sm">{error}</p>}
  </AggregatorDialog>;
}
