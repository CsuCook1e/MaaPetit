/**
 * Which listings the page of 聚合站 shows, in which order: by the word and the tags that were chosen, and with 「只看没收集的」 by what the
 * player has collected.
 */
import type { AggregatorSource } from '@/catalog/aggregatorSource';
import type { AggregatorChannel, AggregatorItem, AggregatorListData, CropPrice } from '@/catalog/listing';
import { filterClientItems, mergeVegetablePlayers, sortClientItems, type LocalItemOrder } from '@/catalog/listingSearch';
import type { LivingCatalog, LivingCatalogId } from '@/catalog/livingCatalog';
import { fillShopCatalogTags } from '@/catalog/shopCatalog';
import { filterAggregatorShopItems, hasActiveShopFilters, type AggregatorShopFilters } from '@/catalog/shopTags';

export interface ShopCollectionEntry {
  readonly catalog: LivingCatalogId;
  readonly id: string;
  readonly collected: boolean;
}

/** 格连商店里哪些东西没收集：按名字对照家具图鉴和服饰图鉴里标的。图鉴里没有的（种子、杂货、路面等）判断不了，不算没收集 */
export interface ShopCollection {
  /** 图鉴里有、还没标成已收集的物品名 */
  missing: ReadonlySet<string>;
  /** 一件都没标过的图鉴：里面的物品会全部算成没收集 */
  unmarked: readonly LivingCatalogId[];
  /** 图鉴里能对上的格连商店物品（按原始中文名索引）：用于在聚合站卡片上直接标记或取消已收集 */
  byName: ReadonlyMap<string, ShopCollectionEntry>;
}

type Catalog = Pick<LivingCatalog, 'id' | 'items' | 'ids'>;

/** 每本图鉴，和里面标着的 */
export function shopCollection(catalogs: readonly (readonly [Catalog, ReadonlySet<string>])[]): ShopCollection {
  const missing = new Set<string>();
  const unmarked: LivingCatalogId[] = [];
  const byName = new Map<string, ShopCollectionEntry>();
  for (const [catalog, owned] of catalogs) {
    if (!owned.size) unmarked.push(catalog.id);
    for (const item of catalog.items) {
      const id = String(item.id);
      const collected = owned.has(id);
      if (!collected) missing.add(item.name);
      byName.set(item.name, { catalog: catalog.id, id, collected });
    }
  }
  return { missing, unmarked, byName };
}

export function shopCollectionEntry(item: AggregatorItem, collection: ShopCollection | null): ShopCollectionEntry | null {
  if (!collection) return null;
  const name = String(item.item_name ?? '').trim();
  return name ? collection.byName.get(name) ?? null : null;
}

export function isUncollected(item: AggregatorItem, collection: ShopCollection): boolean {
  return collection.missing.has(String(item.item_name ?? '').trim());
}

/** One card or row: a listing, or all prices of one player */
export interface AggregatorListing {
  key: string;
  item: AggregatorItem;
  records: AggregatorItem[];
  crops: CropPrice[] | null;
}

export interface AggregatorPageView {
  isProductCatalog: boolean;
  baseItems: AggregatorItem[];
  items: AggregatorItem[];
  listings: AggregatorListing[];
  total: number;
  totalPages: number;
  page: number;
}

/**
 * Derive visible items, grouped listings, and consistent pagination metadata.
 * When `localSearchPaginated` is enabled (for endpoints without upstream search),
 * all matched listings across fetched pages are re-paginated starting from page 1.
 */
export function buildAggregatorPageView(
  channel: AggregatorChannel,
  response: { data: AggregatorListData } | null,
  options: {
    search?: string;
    shopFilters?: AggregatorShopFilters;
    /** 有值时只留图鉴里还没收集的 */
    shopCollection?: ShopCollection | null;
    localOrder: LocalItemOrder;
    cropOrder?: { crop: string; ascending: boolean };
    page?: number;
    limit?: number;
    localSearchPaginated: boolean;
    continuous?: boolean;
    now: number;
    language?: string;
    source?: AggregatorSource;
  },
): AggregatorPageView {
  const safeLimit = Math.max(1, Math.trunc(options.limit ?? 24) || 24);
  const data = response?.data;
  const isProductCatalog = channel === 'shop' && Boolean(data?.grouped || data?.items[0]?.codes || data?.items[0]?.gameta_catalog_item);
  const rawItems = data?.grouped && channel === 'shop'
    ? data.items.map(item => ({ ...item, id: `product:${item.item_name}`, codes: item.codes ?? [] }))
    : data?.items ?? [];
  // Both shop sources supply shopFilters even when no tag is selected. Enrich before
  // keyword matching so cards, facets, filtered totals and pagination agree.
  const viewItems = channel === 'shop' && options.shopFilters ? rawItems.map(fillShopCatalogTags) : rawItems;
  const baseItems = filterClientItems(channel, viewItems, {
    search: options.search,
    now: options.now,
    language: options.language, source: options.source,
  });
  const taggedItems = channel === 'shop' && options.shopFilters && hasActiveShopFilters(options.shopFilters)
    ? filterAggregatorShopItems(baseItems, options.shopFilters)
    : baseItems;
  const { shopCollection } = options;
  const filteredItems = channel === 'shop' && shopCollection
    ? taggedItems.filter((item) => isUncollected(item, shopCollection))
    : taggedItems;
  // Keep the original per-page sort so new batches cannot displace already visible rows.
  const batchSize = options.continuous && !options.localSearchPaginated ? Number(data?.pagination?.limit) : 0;
  const orderedItems = channel === 'vegetable_price'
    ? filteredItems
    : batchSize > 0 && batchSize < filteredItems.length
      ? Array.from({ length: Math.ceil(filteredItems.length / batchSize) }, (_, i) =>
        sortClientItems(filteredItems.slice(i * batchSize, (i + 1) * batchSize), options.localOrder)).flat()
      : sortClientItems(filteredItems, options.localOrder);
  if (isProductCatalog) {
    // Products have their own virtual viewport. Do not slice twice or allocate ticket listings.
    const total = options.localSearchPaginated ? orderedItems.length : Number(data?.pagination?.total ?? orderedItems.length);
    return { isProductCatalog, baseItems, items: orderedItems, listings: [], total, totalPages: 1, page: 1 };
  }
  const seenListingKeys = new Map<string, number>();
  const uniqueListingKey = (raw: string) => {
    const count = seenListingKeys.get(raw) ?? 0;
    seenListingKeys.set(raw, count + 1);
    return count === 0 ? raw : `${raw}#${count}`;
  };
  const allListings: AggregatorListing[] = channel === 'vegetable_price'
    ? mergeVegetablePlayers(orderedItems).map((player) => ({
      key: uniqueListingKey(player.key),
      item: player.items[0],
      records: player.items,
      crops: player.crops as CropPrice[] | null,
    }))
    : orderedItems.map((item) => ({
      key: uniqueListingKey(String(item.id)),
      item,
      records: [item],
      crops: null as CropPrice[] | null,
    }));

  if (channel === 'vegetable_price' && options.cropOrder) {
    const { crop, ascending } = options.cropOrder;
    const extreme = ascending ? Math.min : Math.max;
    const prices = new Map<AggregatorListing, number>();
    for (const listing of allListings) {
      for (const quote of listing.crops ?? []) {
        if (quote.crop === crop) prices.set(listing, extreme(prices.get(listing) ?? quote.price, quote.price));
      }
    }
    allListings.sort((left, right) => {
      const a = prices.get(left), b = prices.get(right);
      if (a === undefined || b === undefined) return Number(a === undefined) - Number(b === undefined);
      return ascending ? a - b : b - a;
    });
  }

  if (options.continuous) {
    const total = options.localSearchPaginated ? orderedItems.length : Number(data?.pagination?.total ?? orderedItems.length);
    return { isProductCatalog, baseItems, items: orderedItems, listings: allListings, total, totalPages: 1, page: 1 };
  }
  if (options.localSearchPaginated) {
    const totalPages = Math.max(1, Math.ceil(allListings.length / safeLimit));
    const page = Math.max(1, Math.min(Math.trunc(options.page ?? 1) || 1, totalPages));
    const start = (page - 1) * safeLimit;
    const listings = allListings.slice(start, start + safeLimit);
    return {
      isProductCatalog,
      baseItems,
      items: listings.flatMap((entry) => entry.records),
      listings,
      total: orderedItems.length,
      totalPages,
      page,
    };
  }

  const total = Number(response?.data.pagination?.total ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const page = Math.max(1, Math.min(Math.trunc(options.page ?? 1) || 1, totalPages));
  return {
    isProductCatalog,
    baseItems,
    items: orderedItems,
    listings: allListings,
    total,
    totalPages,
    page,
  };
}
