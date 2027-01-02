import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n, { setLanguage } from '@/i18n';
import type { AggregatorFetchResponse } from '@/services/aggregatorContract';
import type { AggregatorItem, AggregatorListData } from '@/catalog/listing';
import { clothingCatalog } from '@/catalog/clothingCatalog';
import { furnitureCatalog } from '@/catalog/furnitureCatalog';
import { AggregatorShopFilterBar } from '../src/features/aggregator/AggregatorShopFilterBar';
import { collectAggregatorShopFacets, EMPTY_SHOP_FILTERS } from '../src/catalog/shopTags';
import { buildAggregatorPageView, isUncollected, shopCollection, shopCollectionEntry } from '@/records/listingFilters/listingFilters';

const [ownedChair, missingChair] = furnitureCatalog.items;
const [ownedCoat, missingCoat] = clothingCatalog.items;
const listing = (id: string, item_name: string, extra: Partial<AggregatorItem> = {}): AggregatorItem => ({
  id,
  item_name,
  created_at: '2026-12-22T09:00:00+08:00',
  ...extra,
});

/** What is marked in the two handbooks */
let marked: Record<'furniture' | 'clothing', readonly string[]>;
beforeEach(async () => {
  marked = { furniture: [], clothing: [] };
  await setLanguage('zh-CN');
});
afterEach(() => vi.unstubAllGlobals());

const mark = (catalog: typeof furnitureCatalog, ...ids: string[]) => { marked[catalog.id] = ids; };
const collected = () => shopCollection([[furnitureCatalog, new Set(marked.furniture)], [clothingCatalog, new Set(marked.clothing)]]);

describe('shopCollection', () => {
  it('leaves only the names that are not marked as collected in either handbook', () => {
    mark(furnitureCatalog, String(ownedChair.id));
    mark(clothingCatalog, String(ownedCoat.id));
    const collection = collected();

    expect(collection.unmarked).toEqual([]);
    expect(isUncollected(listing('1', ownedChair.name), collection)).toBe(false);
    expect(isUncollected(listing('2', missingChair.name), collection)).toBe(true);
    expect(isUncollected(listing('3', ownedCoat.name), collection)).toBe(false);
    expect(isUncollected(listing('4', ` ${missingCoat.name} `), collection)).toBe(true);
  });

  it('does not call items outside the handbooks uncollected', () => {
    const collection = collected();
    expect(isUncollected(listing('1', '不在图鉴里的种子'), collection)).toBe(false);
    expect(isUncollected({ id: '2' } as AggregatorItem, collection)).toBe(false);
  });

  it('names the handbooks that have no marks at all', () => {
    expect(collected().unmarked).toEqual(['furniture', 'clothing']);
    mark(furnitureCatalog, String(ownedChair.id));
    expect(collected().unmarked).toEqual(['clothing']);
  });

  it('resolves matched furniture and clothing entries with collected state, and returns null for unmatched items', () => {
    mark(furnitureCatalog, String(ownedChair.id));
    mark(clothingCatalog, String(ownedCoat.id));
    const collection = collected();

    expect(shopCollectionEntry(listing('1', ownedChair.name), collection)).toEqual({
      catalog: 'furniture',
      id: String(ownedChair.id),
      collected: true,
    });
    expect(shopCollectionEntry(listing('2', ` ${missingChair.name} `), collection)).toEqual({
      catalog: 'furniture',
      id: String(missingChair.id),
      collected: false,
    });
    expect(shopCollectionEntry(listing('3', ownedCoat.name), collection)).toEqual({
      catalog: 'clothing',
      id: String(ownedCoat.id),
      collected: true,
    });
    expect(shopCollectionEntry(listing('4', missingCoat.name), collection)).toEqual({
      catalog: 'clothing',
      id: String(missingCoat.id),
      collected: false,
    });
    expect(shopCollectionEntry(listing('5', '不在图鉴里的种子'), collection)).toBeNull();
    expect(shopCollectionEntry({ id: '6' } as AggregatorItem, collection)).toBeNull();
    expect(shopCollectionEntry(listing('1', ownedChair.name), null)).toBeNull();
  });
});

describe('buildAggregatorPageView with the collection record', () => {
  const items = [
    listing('owned', ownedChair.name, { catalog_category: '家具', catalog_quality: '蓝色' }),
    listing('blue', missingChair.name, { catalog_category: '家具', catalog_quality: '蓝色' }),
    listing('purple', missingCoat.name, { catalog_category: '服饰', catalog_quality: '紫色' }),
    listing('seed', '不在图鉴里的种子', { catalog_category: '种子' }),
  ];
  const response = { data: { items } } as unknown as AggregatorFetchResponse<AggregatorListData>;
  const view = (options: Partial<Parameters<typeof buildAggregatorPageView>[2]>) =>
    buildAggregatorPageView('shop', response, {
      localOrder: 'recent',
      page: 1,
      limit: 20,
      localSearchPaginated: true,
      now: Date.parse('2026-12-22T10:00:00+08:00'),
      ...options,
    });
  const ids = (options: Parameters<typeof view>[0]) => view(options).listings.map(({ item }) => item.id).sort();

  beforeEach(() => mark(furnitureCatalog, String(ownedChair.id)));

  it('keeps every listing until the record is given', () => {
    expect(ids({})).toEqual(['blue', 'owned', 'purple', 'seed']);
    expect(ids({ shopCollection: null })).toEqual(['blue', 'owned', 'purple', 'seed']);
  });

  it('works alone and together with the other filters', () => {
    const shopCollection = collected();
    expect(ids({ shopCollection })).toEqual(['blue', 'purple']);
    expect(view({ shopCollection }).total).toBe(2);
    expect(ids({ shopCollection, shopFilters: { ...EMPTY_SHOP_FILTERS, categories: ['家具'] } })).toEqual(['blue']);
  });
});

describe('AggregatorShopFilterBar switch', () => {
  const render = (props: Record<string, unknown>) =>
    renderToStaticMarkup(createElement(AggregatorShopFilterBar, {
      filters: EMPTY_SHOP_FILTERS,
      facets: collectAggregatorShopFacets([listing('a', missingChair.name, { catalog_category: '家具' })], EMPTY_SHOP_FILTERS),
      expanded: false,
      isMobile: false,
      loading: false,
      aggregated: true,
      scannedCount: 10,
      upstreamTotal: 10,
      matchedCount: 3,
      uncollectedOnly: false,
      onToggleUncollected: vi.fn(),
      onToggleExpanded: vi.fn(),
      onToggleTag: vi.fn(),
      onClearGroup: vi.fn(),
      onRemoveChip: vi.fn(),
      extraChips: [],
      ...props,
    } as never));

  it('is off by default and shows no chip or reminder', () => {
    const html = render({ unmarkedCatalogs: ['furniture'] });
    expect(html).toContain('data-testid="shop-filter-uncollected" aria-pressed="false"');
    expect(html).not.toContain('data-shop-active-chip="uncollected"');
    expect(html).not.toContain('data-shop-unmarked');
  });

  it('can be cleared like the other filters and reminds about handbooks without marks', () => {
    const html = render({ uncollectedOnly: true, unmarkedCatalogs: ['clothing'] });
    expect(html).toContain('data-testid="shop-filter-uncollected" aria-pressed="true"');
    expect(html).toContain('data-shop-active-chip="uncollected"');
    expect(html).toContain(i18n.t('aggregator.itemFilter.scopeExact', { matched: 3 }));
    expect(html).toContain('data-shop-unmarked="clothing"');
    expect(html).not.toContain('data-shop-unmarked="furniture"');
  });
});
