/**
 * 商店频道的筛选：选了哪些标签，只看没收集的，面板开着没有。换一个区服就从头来。
 *
 * 分成两步，因为要问什么由筛选决定，有哪些标签可选又要看问到了什么：`useAggregatorShopFilters` 在提问之前，`useShopSnapshotAndFacets` 在答案整理好以后。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AggregatorSource } from '@/catalog/aggregatorSource';
import type { AggregatorChannel, AggregatorItem, AggregatorListData } from '@/catalog/listing';
import { shopCatalogItems } from '@/catalog/shopCatalog';
import {
  clearShopFilterGroup,
  collectAggregatorShopFacets,
  CORE_SHOP_CATEGORIES,
  EMPTY_SHOP_FACETS,
  EMPTY_SHOP_FILTERS,
  hasActiveShopFilters,
  removeShopFilterChip,
  toggleShopFilterValue,
  type AggregatorShopFilters,
  type ShopFilterGroupKey,
} from '@/catalog/shopTags';
import type { AggregatorFetchResponse } from '@/services/aggregatorContract';
import { responseBelongsToWindow } from './useAggregatorFeed';
import { useShopCollection } from './useShopCollection';

/** What the shop last showed: it stays while the whole of it is being read */
interface ShopSnapshot {
  scopeKey: string;
  response: AggregatorFetchResponse<AggregatorListData> | null;
  items: AggregatorItem[];
  aggregated: boolean;
}

const EMPTY_SHOP_SNAPSHOT: ShopSnapshot = { scopeKey: '', response: null, items: [], aggregated: false };

/** Between the two steps, and nobody else's */
const SHOP_INTERNAL = Symbol('shopFiltersInternal');

export function useAggregatorShopFilters({
  channel,
  source,
  channelActive = true,
}: {
  channel: AggregatorChannel;
  source: AggregatorSource;
  channelActive?: boolean;
}) {
  const [trackedSource, setTrackedSource] = useState(source);
  const [filters, setFilters] = useState<AggregatorShopFilters>(EMPTY_SHOP_FILTERS);
  const [uncollectedOnly, setUncollectedOnly] = useState(false);
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<ShopSnapshot>(EMPTY_SHOP_SNAPSHOT);

  const sourceChanged = trackedSource !== source;
  if (sourceChanged) {
    setTrackedSource(source);
    setFilters(EMPTY_SHOP_FILTERS);
    setUncollectedOnly(false);
    setOpen(false);
    setSnapshot(EMPTY_SHOP_SNAPSHOT);
  }

  const activeFilters = sourceChanged ? EMPTY_SHOP_FILTERS : filters;
  const activeUncollectedOnly = sourceChanged ? false : uncollectedOnly;
  const activeOpen = sourceChanged ? false : open;
  const activeSnapshot = sourceChanged ? EMPTY_SHOP_SNAPSHOT : snapshot;

  const isShop = channel === 'shop';
  const canFilterCollection = isShop && source === 'cn';
  const filterCollection = canFilterCollection && activeUncollectedOnly;
  const { collection, toggle: toggleCollection } = useShopCollection(isShop && channelActive);
  const hasFilters = isShop && (filterCollection || hasActiveShopFilters(activeFilters));

  const reset = useCallback((closePanel = false) => {
    setFilters(EMPTY_SHOP_FILTERS);
    setUncollectedOnly(false);
    if (closePanel) setOpen(false);
  }, []);

  const resolveDisplay = (params: {
    scopeKey: string;
    response: AggregatorFetchResponse<AggregatorListData> | null;
    now: number;
    error: string;
    reset: boolean;
    aggregateAllPages: boolean;
  }) => {
    const keepSnapshot =
      isShop &&
      !params.response &&
      !hasFilters &&
      !params.error &&
      !params.reset &&
      activeSnapshot.scopeKey === params.scopeKey &&
      activeSnapshot.response !== null &&
      responseBelongsToWindow(activeSnapshot.response, params.now, source);
    return {
      displayResponse: params.response ?? (keepSnapshot ? activeSnapshot.response : null),
      effectiveLocalSearchPaginated: keepSnapshot ? activeSnapshot.aggregated : params.aggregateAllPages,
    };
  };

  return {
    filters: activeFilters,
    canFilterCollection,
    filterCollection,
    collection,
    toggleCollection,
    open: activeOpen,
    setOpen,
    setUncollectedOnly,
    hasFilters,
    reset,
    resolveDisplay,
    [SHOP_INTERNAL]: { snapshot: activeSnapshot, setSnapshot, setFilters },
  };
}

type ShopFilterHandle = ReturnType<typeof useAggregatorShopFilters>;

export function useShopSnapshotAndFacets({ shop, isShop, groupedProducts, scopeKey, response, baseItems, debounced, habitat, aggregated }: {
  shop: ShopFilterHandle;
  isShop: boolean;
  groupedProducts: boolean;
  scopeKey: string;
  response: AggregatorFetchResponse<AggregatorListData> | null;
  baseItems: AggregatorItem[];
  debounced: string;
  habitat: boolean;
  aggregated: boolean;
}) {
  const { snapshot, setSnapshot, setFilters } = shop[SHOP_INTERNAL];

  useEffect(() => {
    if (!isShop) {
      setSnapshot((prev) => (prev.scopeKey === '' && prev.response === null && prev.items.length === 0 ? prev : EMPTY_SHOP_SNAPSHOT));
      return;
    }
    if (response) {
      setSnapshot({ scopeKey, response, items: baseItems, aggregated });
    } else {
      setSnapshot((prev) => (prev.scopeKey === scopeKey ? prev : { ...EMPTY_SHOP_SNAPSHOT, scopeKey }));
    }
  }, [isShop, scopeKey, response, baseItems, aggregated, setSnapshot]);

  const facetSourceItems = useMemo(() => {
    if (!isShop) return [];
    const loaded = response ? baseItems : snapshot.scopeKey === scopeKey ? snapshot.items : [];
    return groupedProducts ? loaded.concat(shopCatalogItems) : loaded;
  }, [isShop, groupedProducts, response, baseItems, snapshot, scopeKey]);

  const facets = useMemo(
    () => (isShop
      ? collectAggregatorShopFacets(facetSourceItems, shop.filters, {
        defaultCategories: !debounced && !habitat && !(response && aggregated) ? CORE_SHOP_CATEGORIES : undefined,
      })
      : EMPTY_SHOP_FACETS),
    [isShop, facetSourceItems, shop.filters, debounced, habitat, response, aggregated],
  );

  const toggleTag = (group: ShopFilterGroupKey, value: string) => {
    const normalized = value.trim();
    if (!normalized) return;
    setFilters((current) => toggleShopFilterValue(current, group, normalized, facetSourceItems));
  };
  const clearGroup = (group: ShopFilterGroupKey) => setFilters((current) => clearShopFilterGroup(current, group, facetSourceItems));
  const removeChip = (group: ShopFilterGroupKey, value: string) => setFilters((current) => removeShopFilterChip(current, group, value, facetSourceItems));

  return { facets, toggleTag, clearGroup, removeChip };
}
