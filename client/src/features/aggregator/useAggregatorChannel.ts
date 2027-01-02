/**
 * 页面停在哪个频道，搜什么、筛什么、怎么排，和照这些显示哪几条。换频道、换区服、从别处带着一个名字跳来，哪些要从头来，都在这里定。
 *
 * 问网站什么归 `useListings`，挑哪几条归 `records/listingFilters`，商店的标签归 `useAggregatorShopFilters`，对一条信息做什么归 `useAggregatorActions`。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { toast } from 'sonner';
import { serverForSource, sourceForServer, type AggregatorSource } from '@/catalog/aggregatorSource';
import { gameItemName } from '@/catalog/itemNames';
import { aggregatorWindowStartMs, CHANNEL_ENDPOINT_MAP, getWantedMatchChannel, vegetablePrices, type AggregatorChannel, type AggregatorItem } from '@/catalog/listing';
import type { LocalItemOrder } from '@/catalog/listingSearch';
import { selectedSort } from '@/components/ui/SortControl';
import { keepViewMode, savedViewMode, type AggregatorViewMode } from '@/records/aggregator/store';
import { buildAggregatorPageView } from '@/records/listingFilters';
import { getAggregatorOwnerTokens } from '@/services/aggregatorService';
import { useAppStore } from '@/stores/appStore';
import {
  buildLocalOrderFields,
  buildVegetablePriceFields,
  fallbackChannelForSource,
  resolveInitialExactShopTarget,
  type AggregatorOverlay,
  type AggregatorPanel,
  type AggregatorTarget,
  type ExactShopTarget,
} from './channelState';
import { feedFailureDetail } from './errorText';
import { nextChannelResetMs } from './resetScheduler';
import { getChannelSiteUrl } from './siteLinks';
import { useAggregatorActions } from './useAggregatorActions';
import { responseBelongsToWindow } from './useAggregatorFeed';
import { useAggregatorShopFilters, useShopSnapshotAndFacets } from './useAggregatorShopFilters';
import { siteFor, useListings } from './useListings';

const EMPTY_OWNERS: Record<string, string> = {};

/** 从图鉴的「聚合站」按钮跳来时，直接在它给的频道带着物品名搜索 */
const searchOf = (target?: AggregatorTarget | null) => (target && 'search' in target ? target : { search: '', channel: 'shop' as const });

export function useAggregatorChannel({ target, isDesktopRuntime, language, t }: {
  target?: AggregatorTarget | null;
  isDesktopRuntime: boolean;
  language: string;
  t: TFunction;
}) {
  const source = useAppStore((state) => sourceForServer(state.gameServer));
  const site = siteFor(source);
  const { search: initialSearch, channel: initialChannel } = searchOf(target);
  const initialQuery = initialSearch ? gameItemName(initialSearch, language) : '';
  const [trackedSource, setTrackedSource] = useState(source);
  const [channel, setChannel] = useState<AggregatorChannel>(fallbackChannelForSource(source, initialChannel));
  const [activePanel, setActivePanel] = useState<AggregatorPanel>(isDesktopRuntime && target && 'panel' in target ? target.panel : 'channel');
  const [search, setSearch] = useState(initialQuery);
  const [debounced, setDebounced] = useState(initialQuery);
  const [exactShopTarget, setExactShopTarget] = useState<ExactShopTarget | null>(() => resolveInitialExactShopTarget(initialSearch, initialQuery));
  const [serverSearchFallback, setServerSearchFallback] = useState(false);
  const [flower, setFlower] = useState('');
  const [habitat, setHabitat] = useState(false);
  const [priceSort, setPriceSort] = useState('');
  const [view, setView] = useState<AggregatorViewMode>(savedViewMode);
  const [overlay, setOverlay] = useState<AggregatorOverlay>(null);
  const [selectedOrder, setLocalOrder] = useState<LocalItemOrder>('recent');

  // 换了区服，当场就从头来，不等画完再改：不然第一次提问会带着上一个区服搜的词，或者问一个这里没有的频道
  const sourceChanged = trackedSource !== source;
  const activeChannel = sourceChanged ? fallbackChannelForSource(source, channel) : channel;
  const activeSearch = sourceChanged ? '' : search;
  const activeDebounced = sourceChanged ? '' : debounced;
  const activeExactShopTarget = sourceChanged ? null : exactShopTarget;
  const activeServerSearchFallback = sourceChanged ? false : serverSearchFallback;
  const activeFlower = sourceChanged ? '' : flower;
  const activeHabitat = sourceChanged ? false : habitat;
  const activePriceSort = sourceChanged ? '' : priceSort;
  const activeSelectedOrder = sourceChanged ? 'recent' : selectedOrder;
  const activeOverlay = sourceChanged ? null : overlay;

  if (sourceChanged) {
    setTrackedSource(source);
    setChannel(activeChannel);
    setSearch('');
    setDebounced('');
    setPriceSort('');
    setFlower('');
    setHabitat(false);
    setExactShopTarget(null);
    setServerSearchFallback(false);
    setLocalOrder('recent');
    setOverlay(null);
  }

  const shop = useAggregatorShopFilters({ channel: activeChannel, source, channelActive: activePanel === 'channel' });
  const resetShop = shop.reset;

  const searchTimer = useRef<number | null>(null);
  const cancelSearchDebounce = useCallback(() => {
    if (searchTimer.current !== null) {
      window.clearTimeout(searchTimer.current);
      searchTimer.current = null;
    }
  }, []);

  const applySearchImmediate = useCallback((next: string, exactCanonical?: string) => {
    cancelSearchDebounce();
    const trimmed = next.trim();
    setServerSearchFallback(false);
    setExactShopTarget(exactCanonical && trimmed ? { display: trimmed, canonical: exactCanonical } : null);
    setSearch(next);
    setDebounced(trimmed);
  }, [cancelSearchDebounce]);

  const switchSource = (nextSource: AggregatorSource) => {
    if (nextSource === source) return;
    cancelSearchDebounce();
    useAppStore.getState().setGameServer(serverForSource(nextSource));
  };

  useEffect(() => {
    const trimmed = search.trim();
    if (trimmed === debounced) return;
    searchTimer.current = window.setTimeout(() => {
      searchTimer.current = null;
      setDebounced(trimmed);
    }, 350);
    return cancelSearchDebounce;
  }, [source, search, debounced, cancelSearchDebounce]);

  /** A channel from its beginning, with nothing set in it and nothing open over it */
  const openChannelAnew = useCallback((next: AggregatorChannel) => {
    cancelSearchDebounce();
    setChannel(next);
    setActivePanel('channel');
    setSearch('');
    setDebounced('');
    setExactShopTarget(null);
    setServerSearchFallback(false);
    setPriceSort('');
    setFlower('');
    setHabitat(false);
    resetShop(true);
    setLocalOrder('recent');
    setOverlay(null);
  }, [cancelSearchDebounce, resetShop]);

  // 页面已经开着时也要换频道搜：每次跳来只照着做一次，之后玩家自己换到哪就是哪
  const followed = useRef(target);
  useEffect(() => {
    if (followed.current === target) return;
    followed.current = target;
    if (!initialSearch) return;
    openChannelAnew(fallbackChannelForSource(source, initialChannel));
    applySearchImmediate(initialQuery, initialSearch);
  }, [target, source, initialSearch, initialChannel, initialQuery, openChannelAnew, applySearchImmediate]);

  const trade = activeChannel === 'consignment' || activeChannel === 'wanted' || activeChannel === 'featured_flower';
  const useShopCatalog = activeChannel === 'shop';
  const fields = buildLocalOrderFields(useShopCatalog, site.canPost, t);
  const localOrder = selectedSort(fields, activeSelectedOrder) ? activeSelectedOrder : fields[0].value;

  const { query, feed, localFilters, aggregateAllPages, localPinyinSearch, habitatLocalPinyin, clientSearch } = useListings({
    source,
    channel: activeChannel,
    language,
    search: activeDebounced,
    exact: activeExactShopTarget?.display === activeDebounced ? activeExactShopTarget.canonical : null,
    serverSearchFallback: activeServerSearchFallback,
    filters: shop.filters,
    fullShop: shop.filterCollection || activeSelectedOrder !== 'recent',
    habitat: activeHabitat,
    flower: activeFlower,
  });

  const actions = useAggregatorActions({ channel: activeChannel, loadFeed: feed.load, updateFeedItem: feed.updateItem, t });

  const response =
    feed.response &&
    feed.responseMatchesRequest !== false &&
    feed.response.endpoint === query.endpoint &&
    (!aggregateAllPages || feed.aggregated === true) &&
    responseBelongsToWindow(feed.response, feed.now, source)
      ? feed.response
      : null;

  const shopScopeKey = JSON.stringify([source, activeChannel, activeDebounced, activeHabitat, shop.filters]);
  const { displayResponse, effectiveLocalSearchPaginated } = shop.resolveDisplay({
    scopeKey: shopScopeKey,
    response,
    now: feed.now,
    error: feed.error,
    reset: feed.reset,
    aggregateAllPages,
  });

  const season = useMemo(() => {
    if (activeChannel !== 'vegetable_price') return [];
    if (feed.crops?.length) return feed.crops;
    return [...new Set(displayResponse?.data.items.flatMap((item) => vegetablePrices(item).map((row) => row.crop)))];
  }, [activeChannel, feed.crops, displayResponse]);
  const priceFields = buildVegetablePriceFields(season, language);
  const activePrice = priceFields.find((field) => field.value === activePriceSort || field.reverse === activePriceSort) ?? priceFields[0];
  const sortCrop = activePrice?.crop;
  const ascending = activePrice?.reverse === activePriceSort;

  // Rebuild the catalog on window rollover, not on every countdown tick.
  const windowStart = aggregatorWindowStartMs(query.endpoint, feed.now, source);
  const pageView = useMemo(
    () => buildAggregatorPageView(activeChannel, displayResponse, {
      search: clientSearch,
      shopFilters: useShopCatalog ? localFilters : undefined,
      shopCollection: shop.filterCollection ? shop.collection : null,
      localOrder,
      cropOrder: sortCrop ? { crop: sortCrop, ascending } : undefined,
      localSearchPaginated: effectiveLocalSearchPaginated,
      continuous: true,
      now: windowStart,
      language,
      source,
    }),
    [
      activeChannel, source, displayResponse, clientSearch, useShopCatalog, localFilters, shop.filterCollection, shop.collection,
      localOrder, sortCrop, ascending, effectiveLocalSearchPaginated, windowStart, language,
    ],
  );

  const shopFacets = useShopSnapshotAndFacets({
    shop,
    isShop: useShopCatalog,
    groupedProducts: site.groupedProducts,
    scopeKey: shopScopeKey,
    response,
    baseItems: pageView.baseItems,
    debounced: activeDebounced,
    habitat: activeHabitat,
    aggregated: Boolean(feed.aggregated),
  });

  const switchChannel = (next: AggregatorChannel) => {
    if (next === activeChannel) setActivePanel('channel');
    else openChannelAnew(next);
  };

  const updateSearch = (value: string) => {
    setSearch(value);
    setExactShopTarget(null);
    setServerSearchFallback(false);
  };

  const searchSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    // 回车只提前结束输入等待，保留玩家选择的服务端搜索和图鉴带来的精确名称。
    cancelSearchDebounce();
    setDebounced(activeSearch.trim());
  };

  const openMatchInChannel = (item: AggregatorItem) => {
    const targetChannel = getWantedMatchChannel(item) ?? 'shop';
    const rawName = String(item.item_name ?? item.flower ?? item.title ?? '').trim();
    const displayQuery = rawName ? gameItemName(rawName, language) : '';
    switchChannel(targetChannel);
    if (targetChannel === 'shop') {
      setHabitat(false);
      resetShop(true);
    }
    setOverlay(null);
    if (displayQuery) applySearchImmediate(displayQuery, targetChannel === 'shop' ? rawName : undefined);
  };

  const clearAllFilters = () => {
    applySearchImmediate('');
    setFlower('');
    setHabitat(false);
    resetShop();
  };

  const appendPage = useCallback(() => { void feed.load(false, true); }, [feed.load]);
  const loadMore = feed.hasNextPage && !feed.loading && !feed.error && feed.visible ? appendPage : undefined;
  // With no local matches there is no virtual row to trigger the next page.
  const searchingTrades =
    activePanel === 'channel' && trade && localPinyinSearch && activeSearch.trim() === activeDebounced &&
    !pageView.items.length && feed.hasNextPage && !feed.failure;
  useEffect(() => {
    if (searchingTrades) loadMore?.();
  }, [searchingTrades, loadMore]);

  const reportedFailure = useRef<typeof feed.failure>(null);
  useEffect(() => {
    const failure = feed.failure;
    if (!failure || reportedFailure.current === failure) return;
    reportedFailure.current = failure;
    if (activePanel !== 'channel') return;
    const description = feedFailureDetail(failure.reason, (key) => t(key));
    toast.error(t('aggregator.loadFailed'), {
      id: 'aggregator-sync',
      duration: 5000,
      description: failure.cached ? description + '  ' + t('aggregator.errors.cached') : description,
    });
  }, [activePanel, feed.failure, t]);

  const shopScannedCount = response?.data.items?.length ?? 0;
  const shopUpstreamTotal = Number(response?.data.pagination?.upstreamTotal ?? response?.data.pagination?.total ?? shopScannedCount);

  return {
    source,
    site,
    currentSiteUrl: getChannelSiteUrl(activeChannel, source, language),
    channel: activeChannel,
    activePanel,
    setActivePanel,
    switchSource,
    switchChannel,
    trade,
    useShopCatalog,
    overlay: activeOverlay,
    setOverlay,
    view,
    changeViewMode: (mode: AggregatorViewMode) => { setView(mode); keepViewMode(mode); },
    search: {
      value: activeSearch,
      debounced: activeDebounced,
      update: updateSearch,
      applyImmediate: applySearchImmediate,
      submit: searchSubmit,
      localPinyin: localPinyinSearch,
      habitatLocalPinyin,
      setServerFallback: setServerSearchFallback,
    },
    filters: {
      flower: activeFlower,
      setFlower,
      habitat: activeHabitat,
      setHabitat,
      fields,
      localOrder,
      setLocalOrder,
      season,
      priceFields,
      activePrice,
      ascending,
      setPriceSort,
      clearAll: clearAllFilters,
      hasActive: Boolean(activeSearch.trim() || activeDebounced.trim() || activeFlower || activeHabitat || shop.hasFilters),
    },
    shop: {
      filters: shop.filters,
      canFilterCollection: shop.canFilterCollection,
      filterCollection: shop.filterCollection,
      collection: shop.collection,
      toggleCollection: shop.toggleCollection,
      open: shop.open,
      setOpen: shop.setOpen,
      setUncollectedOnly: shop.setUncollectedOnly,
      ...shopFacets,
      scopeKey: shopScopeKey,
      scannedCount: shopScannedCount,
      upstreamTotal: shopUpstreamTotal,
    },
    feed: {
      state: feed,
      response,
      displayResponse,
      aggregateAllPages,
      owners: site.canPost ? getAggregatorOwnerTokens(CHANNEL_ENDPOINT_MAP[activeChannel], feed.now) : EMPTY_OWNERS,
      cooldown: Math.max(0, Math.ceil(((response?.cooldownUntil ?? 0) - feed.now) / 1000)),
      nextReset: site.hasResetSchedule ? nextChannelResetMs(activeChannel, feed.now) : null,
      loadMore,
      searchingTrades,
      scrollKey: useShopCatalog
        ? JSON.stringify([activePanel, shopScopeKey, shop.filterCollection, activeSelectedOrder, view])
        : JSON.stringify([activePanel, activeChannel, source, activePriceSort, activeFlower, activeDebounced, localOrder, view]),
    },
    pageView,
    actions,
    openMatchInChannel,
  };
}
