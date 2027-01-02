import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clothingCatalog } from '@/catalog/clothingCatalog';
import { furnitureCatalog } from '@/catalog/furnitureCatalog';
import { aggregatorWindowKey, type AggregatorItem, type AggregatorListData } from '@/catalog/listing';
import { withChanges, type MarksChanges, type MarksRecord } from '@/records/marks/handbookMarks';
import type { AggregatorFetchRequest, AggregatorFetchResponse } from '@/services/aggregatorContract';
import { forget, toldRecord } from './stubs/accountRecord';
import { makeWorkbenchDom, type WorkbenchElement } from './stubs/workbenchDom';

const toastMock = vi.hoisted(() => Object.assign(vi.fn(), {
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
  dismiss: vi.fn(),
}));
const hostState = vi.hoisted(() => ({
  marks: { marks: {}, whole: {}, old_lists: {} } as MarksRecord,
  accountKey: 'CN:1',
  shopItems: [] as AggregatorItem[],
  failWrite: false,
}));

vi.mock('sonner', () => ({ toast: toastMock }));
vi.mock('@/components/ui/Modal', () => ({
  ModalPortal: ({ children }: { children: React.ReactNode }) => children,
  useModalFocusTrap: vi.fn(),
}));
vi.mock('@/hooks/useIsMobile', () => ({
  useIsMobile: () => false,
  useMediaQuery: () => false,
}));
vi.mock('@/utils/weixinSession', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/weixinSession')>()),
  useWeixinSession: () => ({ canReceiveAutomatically: false }),
}));
vi.mock('@/hooks/useStarVisitAvailability', () => ({
  useStarVisitAvailability: () => ({ available: false, reason: 'web' }),
}));
vi.mock('@/utils/hostClient', async () => {
  const { withRecords } = await import('./stubs/accountRecord');
  return withRecords({
    read: (record) => {
      if (record === 'marks') return toldRecord(hostState.accountKey, hostState.marks);
      if (record === 'neighbors') return toldRecord(hostState.accountKey, { found: {}, sent: {} });
      return toldRecord(hostState.accountKey, {});
    },
    change: (record, accountKey, changes: MarksChanges) => {
      if (record === 'marks') {
        if (hostState.failWrite) throw new Error('host write failed');
        hostState.marks = withChanges(hostState.marks, changes, '2026-12-22T10:00:00Z');
        return toldRecord(accountKey, hostState.marks);
      }
      return toldRecord(accountKey, {});
    },
  });
});
vi.mock('@/services/aggregatorService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/aggregatorService')>();
  return {
    ...actual,
    aggregatorFetch: vi.fn(async (request: AggregatorFetchRequest): Promise<AggregatorFetchResponse<AggregatorListData>> => ({
      endpoint: request.endpoint,
      cacheKey: `cn:${request.endpoint}:${request.search ?? ''}`,
      source: 'network_fresh',
      stale: false,
      degradedReason: null,
      fetchedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      cooldownUntil: 0,
      etag: null,
      upstreamStatus: 200,
      windowKey: aggregatorWindowKey(request.endpoint, Date.now(), request.source),
      data: {
        grouped: request.endpoint === 'shop_items',
        items: request.endpoint === 'shop_items' ? hostState.shopItems : [],
        pagination: { page: 1, limit: request.limit ?? 25, total: hostState.shopItems.length, totalPages: 1 },
      },
    })),
    aggregatorClearCache: vi.fn(async () => ({})),
    aggregatorWindowJitter: () => 3000,
    getAggregatorOwnerTokens: () => ({}),
  };
});

import i18n, { setLanguage } from '@/i18n';
import AggregatorPage from '@/features/aggregator/AggregatorPage';
import { notSavedText } from '@/records/account/store';
import { keepViewMode } from '@/records/aggregator/store';
import { useMarksStore } from '@/records/marks/handbookMarksStore';
import { useAppStore } from '@/stores/appStore';

const [ownedChair, missingChair] = furnitureCatalog.items;
const [ownedCoat, missingCoat] = clothingCatalog.items;

let dom: ReturnType<typeof makeWorkbenchDom>;
let root: Root;

const elements = () => dom.document.body.elements() as WorkbenchElement[];
const cards = () => elements().filter((el) => el.getAttribute('data-aggregator-card') === 'shop' || el.getAttribute('data-aggregator-list-row') === 'shop');
const cardByName = (name: string) => cards().find((el) => el.textContent.includes(name));
const collectToggleIn = (card: WorkbenchElement) => card.elements('button').find((btn) => btn.getAttribute('data-shop-collect-toggle') !== null);
const click = async (el: WorkbenchElement) => {
  await React.act(async () => { el.click(); });
  await React.act(async () => { await Promise.resolve(); await Promise.resolve(); });
};

beforeEach(async () => {
  await setLanguage('zh-CN');
  toastMock.mockClear();
  toastMock.error.mockClear();
  toastMock.dismiss.mockClear();
  hostState.accountKey = 'CN:1';
  hostState.failWrite = false;
  hostState.marks = {
    marks: {
      furniture: { [String(ownedChair.id)]: '2026-12-01T00:00:00Z' },
      clothing: { [String(ownedCoat.id)]: '2026-12-01T00:00:00Z' },
    },
    whole: { furniture: true, clothing: true },
    old_lists: {},
  };
  hostState.shopItems = [
    { id: '1', item_name: ownedChair.name, catalog_category: '家具', price: 200, codes: [] },
    { id: '2', item_name: missingChair.name, catalog_category: '家具', price: 320, codes: [] },
    { id: '3', item_name: missingCoat.name, catalog_category: '服饰', price: 450, codes: [] },
    { id: '4', item_name: '不在图鉴里的种子', catalog_category: '种子', price: 50, codes: [] },
  ];
  forget(useMarksStore);
  useAppStore.setState({ gameServer: 'cn' });
  keepViewMode('card');
  dom = makeWorkbenchDom();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('window', Object.assign(dom.document.defaultView, {
    setTimeout,
    clearTimeout,
    matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
  }));
  const { createRoot } = await import('react-dom/client');
  root = createRoot(dom.document.body.appendChild(dom.document.createElement('div')) as unknown as HTMLElement);
});

afterEach(async () => {
  await React.act(async () => root.unmount());
  forget(useMarksStore);
  vi.unstubAllGlobals();
});

async function mountPage() {
  await React.act(async () => root.render(React.createElement(AggregatorPage)));
  await React.act(async () => { await vi.dynamicImportSettled(); });
  await React.act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

describe('Aggregator Glenn Shop direct collected toggle', () => {
  it.each(['card', 'list'] as const)('shows collected toggle only for matched furniture/clothing items in %s view', async (viewMode) => {
    await mountPage();
    if (viewMode === 'list') {
      const listViewBtn = elements().find((el) => el.getAttribute('aria-label') === i18n.t('aggregator.listView'))!;
      await click(listViewBtn);
    }

    const ownedCard = cardByName(ownedChair.name)!;
    const missingFurnitureCard = cardByName(missingChair.name)!;
    const missingClothingCard = cardByName(missingCoat.name)!;
    const seedCard = cardByName('不在图鉴里的种子')!;

    expect(ownedCard).toBeDefined();
    expect(missingFurnitureCard).toBeDefined();
    expect(missingClothingCard).toBeDefined();
    expect(seedCard).toBeDefined();
    expect(ownedCard.getAttribute(viewMode === 'card' ? 'data-aggregator-card' : 'data-aggregator-list-row')).toBe('shop');

    const ownedBtn = collectToggleIn(ownedCard)!;
    const missingFurnitureBtn = collectToggleIn(missingFurnitureCard)!;
    const missingClothingBtn = collectToggleIn(missingClothingCard)!;
    expect(ownedBtn.getAttribute('data-shop-collect-toggle')).toBe('furniture');
    expect(ownedBtn.getAttribute('aria-pressed')).toBe('true');
    expect(ownedBtn.getAttribute('data-collected')).toBe('true');

    expect(missingFurnitureBtn.getAttribute('data-shop-collect-toggle')).toBe('furniture');
    expect(missingFurnitureBtn.getAttribute('aria-pressed')).toBe('false');
    expect(missingFurnitureBtn.getAttribute('data-collected')).toBe('false');

    expect(missingClothingBtn.getAttribute('data-shop-collect-toggle')).toBe('clothing');
    expect(missingClothingBtn.getAttribute('aria-pressed')).toBe('false');

    expect(collectToggleIn(seedCard)).toBeUndefined();
    if (viewMode === 'list') {
      expect(ownedCard.elements('div').some((div) => div.className.includes('w-[134px]'))).toBe(true);
      expect(seedCard.elements('div').some((div) => div.className.includes('w-[134px]'))).toBe(true);
    }
  });

  it('toggles collected state in useMarks, removes item immediately under uncollected filter, and restores on 5s undo toast', async () => {
    await mountPage();

    // Enable "只看没收集的" filter.
    const uncollectedSwitch = elements().find((el) => el.getAttribute('data-testid') === 'shop-filter-uncollected')!;
    await click(uncollectedSwitch);

    expect(cardByName(ownedChair.name)).toBeUndefined();
    expect(cardByName('不在图鉴里的种子')).toBeUndefined();
    expect(cardByName(missingChair.name)).toBeDefined();
    expect(cardByName(missingCoat.name)).toBeDefined();

    // Click collect toggle on uncollected clothing item.
    const coatBtn = collectToggleIn(cardByName(missingCoat.name)!)!;
    await click(coatBtn);

    // Persisted in marks store and immediately removed from uncollected-only results.
    expect(useMarksStore.getState().record?.marks.clothing?.[String(missingCoat.id)]).toBeDefined();
    expect(cardByName(missingCoat.name)).toBeUndefined();
    expect(cardByName(missingChair.name)).toBeDefined();

    // Shows the 5-second undo toast matching handbooks.
    expect(toastMock).toHaveBeenCalledTimes(1);
    const [message, options] = toastMock.mock.calls[0] as [string, { duration: number; action: { label: string; onClick: () => void } }];
    expect(message).toContain(missingCoat.name);
    expect(options.duration).toBe(5000);
    expect(options.action.label).toBe(i18n.t('common.undo'));

    // Click Undo in toast -> restores uncollected state and brings card back immediately.
    await React.act(async () => { options.action.onClick(); });
    await React.act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(useMarksStore.getState().record?.marks.clothing?.[String(missingCoat.id)]).toBeUndefined();
    expect(cardByName(missingCoat.name)).toBeDefined();
  });

  it('allows unmarking an already collected item and undoing back to collected', async () => {
    await mountPage();

    const ownedBtn = collectToggleIn(cardByName(ownedChair.name)!)!;
    expect(ownedBtn.getAttribute('aria-pressed')).toBe('true');

    await click(ownedBtn);
    expect(useMarksStore.getState().record?.marks.furniture?.[String(ownedChair.id)]).toBeUndefined();
    expect(collectToggleIn(cardByName(ownedChair.name)!)!.getAttribute('aria-pressed')).toBe('false');

    const [, options] = toastMock.mock.calls.at(-1) as [string, { action: { onClick: () => void } }];
    await React.act(async () => { options.action.onClick(); });
    await React.act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(useMarksStore.getState().record?.marks.furniture?.[String(ownedChair.id)]).toBeDefined();
    expect(collectToggleIn(cardByName(ownedChair.name)!)!.getAttribute('aria-pressed')).toBe('true');
  });

  it('shows an error toast and no undo toast when saving the mark fails', async () => {
    await mountPage();
    hostState.failWrite = true;

    const missingBtn = collectToggleIn(cardByName(missingChair.name)!)!;
    await click(missingBtn);

    expect(toastMock.error).toHaveBeenCalledWith(notSavedText('marks'));
    expect(toastMock).not.toHaveBeenCalled();
    expect(useMarksStore.getState().record?.marks.furniture?.[String(missingChair.id)]).toBeUndefined();
  });

  it('dismisses active collection undo toast when leaving shop channel for shopping list', async () => {
    await mountPage();

    const missingBtn = collectToggleIn(cardByName(missingChair.name)!)!;
    await click(missingBtn);
    expect(toastMock).toHaveBeenCalledTimes(1);

    const shoppingListTab = elements().find((el) => el.getAttribute('id') === 'aggregator-tab-shopping-list')!;
    await click(shoppingListTab);
    expect(toastMock.dismiss).toHaveBeenCalledWith('workbench-progress-furniture');
  });
});
