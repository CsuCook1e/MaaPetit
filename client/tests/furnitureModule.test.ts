import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLanguage } from '@/i18n';
import { clothingCatalog } from '@/catalog/clothingCatalog';
import { buildFurnitureGroups, furnitureCatalog } from '@/catalog/furnitureCatalog';
import { craftProfit } from '@/catalog/craftProfit';
import { livingWays, UNKNOWN_WAY } from '@/catalog/livingCatalog';
import { browseLiving } from '@/records/living';
import { emptySelection, replaceRow } from '@/records/handbookFilters';
import { groupWishes, wishMaterials, wishPrices } from '@/records/wishlist/wishlist';
import { freshMarks } from './stubs/marks';
import { marksHost } from './stubs/marksHost';
import { makeWorkbenchDom, type WorkbenchElement } from './stubs/workbenchDom';

const toastMock = vi.hoisted(() => Object.assign(vi.fn(), { dismiss: vi.fn() }));
vi.mock('sonner', () => ({ toast: toastMock }));
vi.mock('@/components/items/HandbookItemIcon', () => ({ HandbookItemIcon: () => null }));
vi.mock('@/utils/hostClient', async (original) => (await import('./stubs/marksHost')).withMarks(await original<object>()));

import { FurnitureWorkbenchModal } from '@/features/furniture-clothing/FurnitureWorkbenchModal';
import { LivingDetail } from '@/features/furniture-clothing/LivingDetail';

let dom: ReturnType<typeof makeWorkbenchDom>;
let root: Root;

beforeEach(async () => {
  setLanguage('zh-CN');
  toastMock.mockClear();
  dom = makeWorkbenchDom();
  freshMarks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('window', dom.document.defaultView);
  const { createRoot } = await import('react-dom/client');
  root = createRoot(dom.document.body.appendChild(dom.document.createElement('div')) as unknown as HTMLElement);
});

afterEach(async () => {
  await React.act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const render = (node: React.ReactNode) => React.act(async () => root.render(node));
const elements = () => dom.document.body.elements() as WorkbenchElement[];
const click = (element: WorkbenchElement) => React.act(async () => element.click());

describe('furniture module catalog, sources and crafting rules', () => {
  it('builds groups in data order', () => {
    expect(furnitureCatalog.groups.map((group) => group.id)).toEqual([
      '基础家具', '功能', '硬装', '日用装饰', '绿植', '户外', '其他',
    ]);
    expect(buildFurnitureGroups({
      a: { name: 'A', group: '第一组' },
      b: { name: 'B' },
      c: { name: 'C', group: '第二组' },
      d: { name: 'D', group: '第一组' },
    })).toEqual([
      { id: '第一组', kinds: ['a', 'd'] },
      { id: '第二组', kinds: ['c'] },
    ]);
  });

  it('classifies item 1753 as unknown source and item 2519 with raw material key fallback', () => {
    const unknownItem = furnitureCatalog.byId.get('1753')!;
    expect(unknownItem.name).toBe('花香花箱2号');
    expect(livingWays(unknownItem)).toEqual([UNKNOWN_WAY]);
    expect(craftProfit(unknownItem)).toBeNull();

    const fallbackItem = furnitureCatalog.byId.get('2519')!;
    expect(fallbackItem.name).toBe('人和家顺红包塔');
    expect(Object.entries(fallbackItem.craft ?? {}).map(([key, count]) => [furnitureCatalog.materialName(key), count])).toEqual([
      ['新春红包封面', 3],
    ]);
    expect(craftProfit(fallbackItem)).toBeNull();
  });

  it('filters combined group, set and missing progress and aggregates furniture wishlist materials', () => {
    const setName = '灿烂星';
    const members = furnitureCatalog.sets.get(setName)!;
    const owned = new Set([String(members[0].id)]);

    const selection = replaceRow(replaceRow(emptySelection(), 'set', [setName]), 'progress', ['missing']);
    const missingInSet = browseLiving(furnitureCatalog, selection, '', 'zh-CN', 'default', owned, null, null).found;
    expect(missingInSet).toHaveLength(members.length - 1);
    expect(missingInSet.some((item) => item.id === members[0].id)).toBe(false);

    const chair = furnitureCatalog.items.find((item) => item.name === '灿烂月亮椅')!;
    const stool = furnitureCatalog.items.find((item) => item.name === '布艺小方凳')!;
    const groups = groupWishes(furnitureCatalog, {
      '2519': { count: 2 },
      [String(chair.id)]: { count: 3 },
      [String(stool.id)]: { count: 4 },
      '60270': { count: 5 }, // clothing item must not leak into furniture wishlist
    });
    expect(groups.craft.map((row) => row.id)).toContain('2519');
    expect(groups.glenn.map((row) => row.id)).toEqual([String(stool.id)]);
    expect(wishMaterials(furnitureCatalog, groups.craft)).toEqual([
      { name: '陨星矿石', count: 30 },
      { name: '新春红包封面', count: 6 },
    ]);
    expect(wishPrices('glenn', groups.glenn)).toEqual([{ currency: '碎钱', amount: stool.glenn! * 4 }]);
  });
});

describe('furniture workbench details, shop lookup and clothing isolation', () => {
  it('renders unknown source for 1753 and raw material key for 2519 without crashing', async () => {
    await render(React.createElement(LivingDetail, {
      catalog: furnitureCatalog,
      item: furnitureCatalog.byId.get('1753')!,
      owned: new Set<string>(),
      named: false,
      inventory: null,
      onToggle: vi.fn(),
      onOpen: vi.fn(),
    }));
    expect(elements().some((el) => el.getAttribute('data-living-way') === UNKNOWN_WAY)).toBe(true);

    await render(React.createElement(LivingDetail, {
      catalog: furnitureCatalog,
      item: furnitureCatalog.byId.get('2519')!,
      owned: new Set<string>(),
      named: false,
      inventory: null,
      onToggle: vi.fn(),
      onOpen: vi.fn(),
    }));
    expect(dom.document.body.textContent).toContain('新春红包封面 ×3');
  });

  it('isolates furniture collection marks and undo from the marks of clothing', async () => {
    marksHost.mark(clothingCatalog.id, ['60270']);
    const onSearchAggregator = vi.fn();
    await render(React.createElement(FurnitureWorkbenchModal, {
      open: true,
      variant: 'page',
      onClose: vi.fn(),
      onSearchAggregator,
    }));

    const firstCard = elements().find((el) => el.getAttribute('data-living-card') !== null)!;
    const itemId = firstCard.getAttribute('data-living-card')!;
    const collectBtn = firstCard.elements('button').find((el) => el.getAttribute('data-collect-icon') !== null)!;
    await click(collectBtn);
    expect(marksHost.marked(furnitureCatalog.id)).toEqual([itemId]);
    expect(marksHost.marked(clothingCatalog.id)).toEqual(['60270']);

    const undo = toastMock.mock.calls.at(-1)?.[1]?.action?.onClick as (() => void) | undefined;
    expect(undo).toBeTypeOf('function');
    await React.act(async () => undo!());
    expect(marksHost.marked(furnitureCatalog.id)).toEqual([]);
    expect(marksHost.marked(clothingCatalog.id)).toEqual(['60270']);
  });

  it('preserves open item detail when hiding to search aggregator and returning with updated marks', async () => {
    const [chair, other] = furnitureCatalog.items;
    const id = String(chair.id);
    marksHost.mark(furnitureCatalog.id, [String(other.id)]);
    const onSearchAggregator = vi.fn();
    const page = (open: boolean) => React.createElement(FurnitureWorkbenchModal, {
      open,
      variant: 'page',
      onClose: vi.fn(),
      onSearchAggregator,
    });
    await render(page(true));

    const missingFacet = elements().find((el) => el.getAttribute('data-facet') === 'progress' && el.getAttribute('data-value') === 'missing')!;
    await click(missingFacet);
    const titleBtn = elements().find((el) => el.tagName.toLowerCase() === 'button' && el.textContent.includes(chair.name))!;
    await click(titleBtn);
    expect(elements().find((el) => el.getAttribute('data-living-detail') === id)).toBeDefined();

    // Hide handbook while visiting aggregator and marking the item as collected there.
    await render(page(false));
    expect(elements().find((el) => el.getAttribute('data-living-detail') === id)).toBeUndefined();
    marksHost.mark(furnitureCatalog.id, [String(other.id), id]);

    // Returning via Back reopens the same item detail with the newly collected state.
    await render(page(true));
    const detail = elements().find((el) => el.getAttribute('data-living-detail') === id);
    expect(detail).toBeDefined();
    expect(detail!.elements('button').some((el) => el.getAttribute('aria-pressed') === 'true')).toBe(true);
  });
});
