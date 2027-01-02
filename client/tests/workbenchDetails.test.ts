import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CookingWorkbenchModal } from '@/features/cooking/CookingWorkbenchModal';
import { CropWorkbenchModal, type CropWorkbenchTab } from '@/features/crops/CropWorkbenchModal';
import { useAlbum } from '@/flows/album';
import * as hostClient from '@/utils/hostClient';
import { FlowerWorkbenchModal } from '@/features/flowers/FlowerWorkbenchModal';
import { CreatureWorkbenchModal } from '@/features/creatures/CreatureWorkbenchModal';
import { NeighborWorkbenchModal } from '@/features/neighbors/NeighborWorkbenchModal';
import { StarseaWorkbenchModal } from '@/features/starsea/StarseaWorkbenchModal';
import { isletById, isletHandbook, islets } from '@/catalog/handbookStarsea';
import { RECIPES } from '@/catalog/recipes';
import { MAX_FERTILIZER_INPUT_ITEMS } from '@/catalog/fertilizer';
import { neighborById } from '@/catalog/handbookNeighbors';
import { cookingDetails } from '@/catalog/handbookCooking';
import { cropDetails, cropHandbook } from '@/catalog/handbookCrops';
import { flowerHandbook } from '@/catalog/handbookFlowers';
import { useFlowerInventory } from '@/records/flowerInventory/store';
import { RecipePeekCard } from '@/components/items/RecipePeekCard';
import { CropHandbookDetail } from '@/features/crops/CropHandbookDetail';
import { giftReactions } from '@/catalog/giftReactions';
import { creatureById, creatures, isCreatureAvailableInSeason } from '@/catalog/handbookCreatures';
import { CROP_CATALOG } from '@/catalog/cropPlantingData';
import i18n, { setLanguage } from '@/i18n';
import { notSavedText } from '@/records/account/recordNotice';
import { showAccount } from '@/records/account/shownAccount';
import { FLOWER_INVENTORY_KEY, readFlowers } from './stubs/flowers';
import { freshMarks } from './stubs/marks';
import { marksHost } from './stubs/marksHost';
import { makeWorkbenchDom, WorkbenchEvent, WorkbenchElement } from './stubs/workbenchDom';

vi.mock('@/components/items/HandbookItemIcon', () => ({ HandbookItemIcon: () => null }));
vi.mock('@/utils/hostClient', async (original) => (await import('./stubs/marksHost')).withMarks(await original<object>()));

const BACK = '返回列表';
let dom: ReturnType<typeof makeWorkbenchDom>;
let root: Root;
let onClose: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  setLanguage('zh-CN');
  freshMarks();
  readFlowers(new Map());
  dom = makeWorkbenchDom();
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('window', dom.document.defaultView);
  vi.stubGlobal('requestAnimationFrame', dom.scheduleFrame);
  vi.stubGlobal('cancelAnimationFrame', dom.cancelFrame);
  onClose = vi.fn();
  const container = dom.document.body.appendChild(dom.document.createElement('div'));
  // React detects native input-event support on initial import.
  const { createRoot } = await import('react-dom/client');
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await React.act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function render(element: React.ReactElement) {
  await React.act(async () => root.render(element));
  dom.flushFrames();
}

const buttons = () => dom.document.body.elements('button');
const text = (element: WorkbenchElement) => element.textContent.trim();
const fruitProgress = () => buttons().find((entry) => entry.getAttribute('aria-haspopup') === 'dialog'
  && text(entry).startsWith(i18n.t('handbook.fruitIndexPill')))!;
const wholeBook = () => buttons().find((entry) => entry.getAttribute('data-progress-all') !== null)!;
const progressGroup = (id: string) => dom.document.body.elements().find((el) => el.getAttribute('data-progress-group') === id)!
  .elements('button').find((entry) => entry.getAttribute('data-progress-batch') !== null)!;

function button(match: string | RegExp) {
  const target = buttons().find((entry) => typeof match === 'string' ? text(entry) === match : match.test(text(entry)));
  expect(target, `button ${match}`).toBeDefined();
  return target!;
}

async function click(target: WorkbenchElement) {
  await React.act(async () => target.click());
  dom.flushFrames();
}

async function rightClick(target: WorkbenchElement) {
  const event = new WorkbenchEvent('contextmenu');
  event.button = 2;
  await React.act(async () => { target.dispatchEvent(event); });
  dom.flushFrames();
  expect(event.defaultPrevented).toBe(true);
}

async function escape() {
  await React.act(async () => dom.document.escape());
  dom.flushFrames();
}

function expectBackCount(count: number) {
  const back = buttons().filter((entry) => text(entry) === BACK);
  expect(back).toHaveLength(count);
  if (count === 1) expect(dom.document.activeElement).toBe(back[0]);
  expect(dom.pendingFrames()).toBe(0);
}

describe('handbook progress', () => {
  const page = () => ({ open: true, onClose, variant: 'page' as const });
  const hint = () => dom.document.body.elements().find((el) => el.getAttribute('data-collect-icon-hint') !== null);
  const dialog = () => dom.document.body.elements().find((el) => el.getAttribute('data-testid') === 'handbook-progress');

  it.each([
    [cropHandbook, () => React.createElement(CropWorkbenchModal, { ...page(), initialTab: 'handbook' }), 'chrome.crop.searchPlaceholder'],
    [flowerHandbook, () => React.createElement(FlowerWorkbenchModal, page()), 'flowerWorkbench.searchPlaceholder'],
    [isletHandbook, () => React.createElement(StarseaWorkbenchModal, page()), 'handbook.search'],
  ] as const)('shows the entire $0.id handbook after a search and keeps the search on close', async (book, element, placeholder) => {
    const [first] = book.ids;
    marksHost.mark(book.id, [first]);
    await render(element());
    if (book === isletHandbook) {
      expect(hint()).toBeUndefined(); // Clicking the map selects an islet, it does not mark it.
      await click(buttons().find((entry) => entry.getAttribute('aria-label') === i18n.t('handbook.grid'))!);
    }
    expect(hint()).toBeDefined();
    if (book === flowerHandbook) expect(hint()!.textContent).toBe(i18n.t('flowerWorkbench.cardHint'));
    const search = () => dom.document.body.elements('input').find((el) => el.getAttribute('placeholder') === i18n.t(placeholder))!;
    await React.act(async () => search().input('no-matching-items'));
    expect(hint()).toBeUndefined();
    expect(dialog()).toBeUndefined();
    await click(buttons().find((el) => el.textContent.endsWith(`1/${book.ids.size}`))!);
    const bars = dialog()!.elements().filter((el) => el.getAttribute('role') === 'progressbar');
    const sum = (key: string) => bars.reduce((n, el) => n + Number(el.getAttribute(key)), 0);
    expect(bars.length).toBeGreaterThan(1);
    expect(sum('aria-valuemax')).toBe(book.ids.size);
    expect(sum('aria-valuenow')).toBe(1);
    await escape();
    expect(dialog()).toBeUndefined();
    expect(search().value).toBe('no-matching-items');
    expect(marksHost.asked).toHaveLength(0);

    // The header batch operates on the entire handbook, not the empty result.
    await click(buttons().find((el) => el.textContent.endsWith(`1/${book.ids.size}`))!);
    const all = wholeBook();
    await click(all);
    expect(new Set(marksHost.marked(book.id))).toEqual(new Set([...book.ids].map(String)));
    expect(wholeBook()).toBe(all);
    expect(all.getAttribute('data-batch-action')).toBe('undo');
    await rightClick(all);
    expect(marksHost.marked(book.id)).toEqual([String(first)]);
    expect(all.getAttribute('data-batch-action')).toBe('select');
    expect(marksHost.asked).toHaveLength(2);
  });

  it('changes only the marked flower colors in the chosen family, keeping plant counts intact', async () => {
    const inventory = { 'lily:white': 4, 'daisy:white': 6 };
    readFlowers(new Map([[FLOWER_INVENTORY_KEY, JSON.stringify(inventory)]]));
    marksHost.mark('flower', Object.keys(inventory));
    await render(React.createElement(FlowerWorkbenchModal, page()));
    await click(buttons().find((el) => el.getAttribute('aria-haspopup') === 'dialog'
      && text(el).startsWith(i18n.t('handbook.flowerColorPill')))!);
    const group = progressGroup('lily');
    await rightClick(group);
    expect(marksHost.marked('flower')).toEqual(['daisy:white']);
    expect(useFlowerInventory.getState().inventory).toEqual(inventory);
    expect(group.getAttribute('data-batch-action')).toBe('undo');
    await click(group);
    expect(new Set(marksHost.marked('flower'))).toEqual(new Set(Object.keys(inventory)));
    expect(useFlowerInventory.getState().inventory).toEqual(inventory);
  });

  it('marks visits for one region without changing chests or creatures', async () => {
    const target = islets.find((item) => item.region)!;
    const region = islets.filter((item) => item.region === target.region);
    marksHost.mark('chest', ['heartsea']);
    marksHost.mark('creature', ['41009']);
    marksHost.mark('islet', [target.id]);
    await render(React.createElement(StarseaWorkbenchModal, page()));
    await click(buttons().find((el) => el.getAttribute('aria-haspopup') === 'dialog'
      && text(el).startsWith(i18n.t('handbook.isletVisitPill')))!);
    const group = progressGroup(target.region!);
    await click(group);
    expect(new Set(marksHost.marked('islet'))).toEqual(new Set(region.map(({ id }) => id)));
    await rightClick(group);
    expect(marksHost.marked('islet')).toEqual([target.id]);
    expect(marksHost.marked('chest')).toEqual(['heartsea']);
    expect(marksHost.marked('creature')).toEqual(['41009']);
    for (const { changes } of marksHost.asked) expect(Object.keys(changes.ticked!)).toEqual(['islet']);
  });
});

describe('workbench detail navigation', () => {
  it('keeps a single recipe back button across repeat entry, related recipes and Escape', { timeout: 30_000 }, async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await render(React.createElement(CookingWorkbenchModal, { open: true, onClose }));
    expectBackCount(0);

    await click(button(/和煦花果茶/));
    expectBackCount(1);
    await click(button(BACK));
    expectBackCount(0);

    await click(button(/和煦花果茶/));
    expectBackCount(1);
    const related = dom.document.body.elements('section').find((section) =>
      section.elements('h3').some((heading) => text(heading) === i18n.t('handbook.relatedRecipes')));
    expect(related).toBeDefined();
    const next = related!.elements('button')[0];
    await click(next);
    expect(dom.document.body.elements('h3').some((heading) => text(heading) === text(next))).toBe(true);
    expectBackCount(1);

    await escape();
    expectBackCount(0);
    expect(onClose).not.toHaveBeenCalled();
    await escape();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls.flat().join(' ')).not.toContain('same key');
  });

  it('uses the choice foreground for active cooking controls and neutral labels elsewhere', async () => {
    await render(React.createElement(CookingWorkbenchModal, { open: true, onClose }));
    const buttons = dom.document.body.elements('button');
    const tab = buttons.find((entry) => text(entry) === i18n.t('cookingWorkbench.tabRecipes'));
    const sort = buttons.find((entry) => text(entry) === i18n.t('cookingWorkbench.sortDefault'));
    expect(tab?.className).toContain('text-choice');
    expect(sort?.getAttribute('role')).toBe('combobox');
    expect(sort?.getAttribute('aria-label')).toContain(i18n.t('handbook.sortBy'));
    // The category caption is gone. The active "All" chip and the neutral choices remain distinct.
    const all = buttons.find(entry => entry.getAttribute('data-clear-filter') === 'category')!;
    expect(all.className).toContain('active');
    const first = buttons.find(entry => entry.getAttribute('data-facet') === 'category')!;
    expect(first.className).toContain('mp-dex-chip');
    expect(first.className).not.toContain('active');
    await click(first);
    expect(first.className).toContain('active');
    expect(all.className).not.toContain('active');
  });

  it('uses high-contrast pills and active styles for handbook cards and selected controls', async () => {
    await render(React.createElement(NeighborWorkbenchModal, { open: true, onClose }));
    const badge = dom.document.body.elements('span').find((element) => text(element).includes('敲矿高手'));
    expect(badge?.className).toContain('mp-pill');
    const selected = buttons().filter((element) => element.getAttribute('aria-pressed') === 'true');
    expect(selected).toHaveLength(2);
    for (const control of selected) {
      expect(control.className).toContain('is-active');
    }
  });

  it('mounts and removes the flower detail back button on repeated opens', async () => {
    await render(React.createElement(FlowerWorkbenchModal, { open: true, onClose }));
    expectBackCount(0);
    for (let i = 0; i < 3; i++) {
      await click(button(/粉月季/));
      expectBackCount(1);
      await escape();
      expectBackCount(0);
    }
    expect(onClose).not.toHaveBeenCalled();
  });

  it('only reopens the same flower page target on a new jump', async () => {
    const page = (open: boolean, jumpSeq: number) => render(React.createElement(FlowerWorkbenchModal, {
      open, onClose, variant: 'page', jumpSeq, initialTarget: { family: 'lily', color: 'white', openDetail: true },
    }));
    const detail = () => dom.document.body.elements('div').find(el => el.getAttribute('role') === 'dialog');
    const search = () => dom.document.body.elements('input').find(el =>
      el.getAttribute('placeholder') === i18n.t('flowerWorkbench.searchPlaceholder'))!;

    await page(true, 1);
    expect(detail()?.textContent).toContain('白百合');
    await escape();
    await React.act(async () => search().input('月季'));
    await page(false, 1);
    await page(true, 1);
    expect(detail()).toBeUndefined();
    expect(search().value).toBe('月季');
    await page(true, 2);
    expect(detail()?.textContent).toContain('白百合');
    expect(search().value).toBe('');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('leaves flower detail before navigating back from a stacked modal', async () => {
    const navigationBack = vi.fn();
    const modal = (open: boolean) => render(React.createElement(FlowerWorkbenchModal, {
      open, onClose, navigationBack, initialTarget: { family: 'lily', color: 'white', openDetail: true },
    }));
    await modal(true);
    expectBackCount(1);
    await escape();
    expectBackCount(0);
    expect(navigationBack).not.toHaveBeenCalled();
    await modal(false);
    await modal(true);
    expectBackCount(0);
    await escape();
    expect(navigationBack).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([
    ['creature', () => React.createElement(CreatureWorkbenchModal, { open: true, onClose, variant: 'page' }), ['grid', 'list', 'creatureAlbum']],
    ['starsea', () => React.createElement(StarseaWorkbenchModal, { open: true, onClose, variant: 'page' }), ['map', 'grid', 'list']],
  ] as const)('shows the %s view switch as icons only, like the other handbooks', async (_name, element, views) => {
    await render(element());
    for (const view of views) {
      const label = i18n.t(`handbook.${view}`);
      const entry = buttons().find((b) => b.getAttribute('aria-label') === label);
      expect(entry, label).toBeDefined();
      expect(text(entry!), label).toBe('');
      expect(entry!.getAttribute('data-mp-tooltip')).toBe(label);
    }
  });

  it('offers to clear the stock only when it holds a flower the shop does not sell', async () => {
    const holding = (stock: Record<string, number>) => readFlowers(new Map([[FLOWER_INVENTORY_KEY, JSON.stringify(stock)]]));
    const clear = () => buttons().some((entry) => entry.getAttribute('data-flower-stock-clear') !== null);
    holding({ 'moon_rose:pink': 3 });
    await render(React.createElement(FlowerWorkbenchModal, { open: true, onClose }));
    expect(clear()).toBe(false);
    await React.act(async () => holding({ 'moon_rose:pink': 3, 'moon_rose:mauve': 2 }));
    expect(clear()).toBe(true);
  });

  it('fills a flower\'s stock on its card without changing its collection mark', async () => {
    await render(React.createElement(FlowerWorkbenchModal, { open: true, onClose }));
    const card = () => dom.document.body.elements('article').find((entry) => entry.getAttribute('data-flower-card') === 'mauve')!;
    const toggle = () => card().elements('button').find((entry) => entry.getAttribute('data-flower-collected') !== null)!;
    const chip = () => card().elements('button').find((entry) => entry.getAttribute('data-flower-stock') !== null)!;
    expect([toggle().getAttribute('aria-pressed'), chip().getAttribute('data-flower-stock')]).toEqual(['false', '0']);
    expect(toggle().getAttribute('class')).toContain('mp-chip-blue'); // the quality shows before it is collected
    await click(chip());
    const input = card().elements('input').find((entry) => entry.getAttribute('data-flower-stock-input') !== null)!;
    expect(input).toBeDefined();
    await React.act(async () => {
      input.input('3');
      input.dispatchEvent(new WorkbenchEvent('keydown', 'Enter'));
    });
    dom.flushFrames();
    expect([toggle().getAttribute('aria-pressed'), text(chip())]).toEqual(['false', '×3']);
    // Toggle the mark both ways while keeping all three plants.
    await click(toggle());
    expect([toggle().getAttribute('aria-pressed'), text(chip())]).toEqual(['true', '×3']);
    await click(toggle());
    expect([toggle().getAttribute('aria-pressed'), text(chip())]).toEqual(['false', '×3']);
    // Three mauve make a self cross: it is listed under what the stock can pair now.
    const stockToggle = buttons().find((entry) => entry.getAttribute('data-flower-stock-toggle') !== null)!;
    expect(text(stockToggle)).toMatch(/手头能配 [1-9]/);
    await click(stockToggle);
    const list = dom.document.body.elements('div').find((entry) => entry.getAttribute('data-flower-stock-list') !== null);
    expect(list?.textContent).toContain('×2');
  });

  it('marks shop flowers unlimited and searches their seed in the aggregator', async () => {
    const onSearchAggregator = vi.fn();
    await render(React.createElement(FlowerWorkbenchModal, { open: true, onClose, onSearchAggregator }));
    // 粉月季 is sold at Glenn's Goods: its corner shows ∞ and has no stock to fill in.
    const card = dom.document.body.elements('article').find((entry) => entry.getAttribute('data-flower-card') === 'pink')!;
    const badge = card.elements('span').find((entry) => entry.getAttribute('data-flower-stock') === 'unlimited');
    expect(text(badge!)).toBe('∞');
    expect(card.elements('button').some((entry) => entry.getAttribute('data-flower-stock') !== null)).toBe(false);
    // The search button sits right of the 「格连商店」 caption on the card itself; flowers not sold there have none.
    const mauve = dom.document.body.elements('article').find((entry) => entry.getAttribute('data-flower-card') === 'mauve')!;
    expect(mauve.elements('button').some((entry) => entry.getAttribute('data-shop-search') !== null)).toBe(false);
    const search = card.elements('button').find((entry) => entry.getAttribute('data-shop-search') !== null)!;
    expect(search.getAttribute('data-shop-search')).toBe('粉月季种子');
    await click(search);
    expect(onSearchAggregator).toHaveBeenCalledWith('粉月季种子', 'shop');
    // The button replaces the 「格连商店」 caption on the card.
    expect(card.textContent).not.toContain('格连商店');
  });

  it.each([
    ['crop', () => React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook' }), 'markPlanted', null],
    ['crop list', () => React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook' }), 'markPlanted', 'list'],
    ['neighbor', () => React.createElement(NeighborWorkbenchModal, { open: true, onClose }), 'markMet', null],
    ['neighbor list', () => React.createElement(NeighborWorkbenchModal, { open: true, onClose }), 'markMet', 'list'],
    ['creature', () => React.createElement(CreatureWorkbenchModal, { open: true, onClose }), 'markOwned', null],
    ['creature page', () => React.createElement(CreatureWorkbenchModal, { open: true, onClose, variant: 'page' }), 'markOwned', null],
    ['starsea', () => React.createElement(StarseaWorkbenchModal, { open: true, onClose }), 'markVisited', 'grid'],
    ['starsea list', () => React.createElement(StarseaWorkbenchModal, { open: true, onClose }), 'markVisited', 'list'],
    ['starsea page', () => React.createElement(StarseaWorkbenchModal, { open: true, onClose, variant: 'page' }), 'markVisited', 'grid'],
    ['starsea page list', () => React.createElement(StarseaWorkbenchModal, { open: true, onClose, variant: 'page' }), 'markVisited', 'list'],
  ] as const)('marks a %s card by clicking its icon, with no corner checkmark', async (_name, element, mark, view) => {
    await render(element());
    if (view) await click(buttons().find((entry) => entry.getAttribute('aria-label') === i18n.t(`handbook.${view}`))!);
    const prefix = `${i18n.t(`handbook.${mark}`)} · `;
    const label = buttons().find((entry) => entry.getAttribute('aria-label')?.startsWith(prefix))!.getAttribute('aria-label');
    const icon = () => buttons().find((entry) => entry.getAttribute('aria-label') === label)!;
    expect([icon().getAttribute('aria-pressed'), icon().getAttribute('data-collect-icon')]).toEqual(['false', 'no']);
    await click(icon());
    expect([icon().getAttribute('aria-pressed'), icon().getAttribute('data-collect-icon')]).toEqual(['true', 'yes']);
    // The icon is the only toggle on the card, and a line above the cards says how it works.
    expect(buttons().filter((entry) => entry.getAttribute('aria-label') === icon().getAttribute('aria-label'))).toHaveLength(1);
    const hint = ['p', 'span'].flatMap((tag) => dom.document.body.elements(tag)).find((entry) => entry.getAttribute('data-collect-icon-hint') !== null);
    expect(hint).toBeDefined();
    // The line sits above the cards, not in the first cell of their grid: what holds the card
    // beside it holds every card.
    const around = new Set<unknown>();
    for (let node = hint!.parentNode; node; node = node.parentNode) around.add(node);
    let holder: WorkbenchElement = icon();
    while (!around.has(holder.parentNode)) holder = holder.parentNode as WorkbenchElement;
    expect(holder.elements('button').filter((entry) => entry.getAttribute('data-collect-icon') !== null).length).toBeGreaterThan(1);
    // Neither grid nor narrow list needs room for the old overhanging checkmark.
    for (let node = holder.elements('article')[0].parentNode; node instanceof WorkbenchElement && node !== holder.parentNode; node = node.parentNode) {
      expect(node.className.split(/\s+/)).not.toContain('pr-2');
      expect(node.className.split(/\s+/)).not.toContain('pt-2');
    }
  });

  it('renders legal 2+1 king, empty-4th-tile radiant, and alternating-row alien formations', async () => {
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose }));
    const tooltipCells = () => dom.document.body.elements('div').filter((entry) =>
      entry.getAttribute('data-mp-tooltip') === i18n.t('cropWorkbench.cellPendingTip'),
    );

    await click(button(i18n.t('cropWorkbench.formKing')));
    const pendingCells = dom.document.body.elements('div').filter((entry) => text(entry) === i18n.t('cropWorkbench.cellPending'));
    expect(pendingCells).toHaveLength(1);
    expect(tooltipCells().map(text)).toEqual([i18n.t('cropWorkbench.cellPending')]);
    const giantCells = dom.document.body.elements('div').filter((entry) => text(entry) === i18n.t('cropWorkbench.cellGiant'));
    const alienCells = dom.document.body.elements('div').filter((entry) => text(entry) === i18n.t('cropWorkbench.cellAlien'));
    const emptyCells = dom.document.body.elements('div').filter((entry) => text(entry) === i18n.t('cropWorkbench.cellEmpty'));
    expect(giantCells).toHaveLength(1);
    expect(alienCells).toHaveLength(1);
    expect(emptyCells).toHaveLength(6);
    expect([...giantCells, ...alienCells, ...emptyCells].every((entry) => entry.getAttribute('data-mp-tooltip') === null)).toBe(true);

    await click(button(i18n.t('cropWorkbench.formRadiant')));
    expect(tooltipCells().map(text)).toEqual([i18n.t('cropWorkbench.cellKingShort')]);
    const radiantEmpty = dom.document.body.elements('div').filter((entry) => text(entry) === i18n.t('cropWorkbench.cellEmpty'));
    expect(radiantEmpty).toHaveLength(1);
    const radiantGrid = radiantEmpty[0].parentNode as WorkbenchElement;
    const radiantTexts = radiantGrid.elements('div').map(text);
    expect(radiantTexts).toHaveLength(9);
    expect(radiantTexts[4]).toBe(i18n.t('cropWorkbench.cellKingShort'));
    expect(radiantTexts[5]).toBe(i18n.t('cropWorkbench.cellGiantShort'));
    expect(radiantTexts[7]).toBe(i18n.t('cropWorkbench.cellAlienShort'));
    expect(radiantTexts[8]).toBe(i18n.t('cropWorkbench.cellEmpty'));

    await click(button(i18n.t('cropWorkbench.formAlien')));
    const otherCells = dom.document.body.elements('div').filter((entry) => text(entry) === i18n.t('cropWorkbench.otherCropShort'));
    expect(otherCells).toHaveLength(6);
    const alienGrid = otherCells[0].parentNode as WorkbenchElement;
    const alienCellsText = alienGrid.elements('div').map(text);
    expect(alienCellsText).toHaveLength(9);
    expect(alienCellsText.slice(0, 3)).toEqual(Array(3).fill(i18n.t('cropWorkbench.otherCropShort')));
    expect(alienCellsText.slice(6, 9)).toEqual(Array(3).fill(i18n.t('cropWorkbench.otherCropShort')));

    await click(button(i18n.t('cropWorkbench.formGiant')));
    const giantEmpty = dom.document.body.elements('div').filter((entry) => text(entry) === i18n.t('cropWorkbench.cellEmpty'));
    expect(giantEmpty).toHaveLength(5);
    const giantGrid = giantEmpty[0].parentNode as WorkbenchElement;
    const giantCellsText = giantGrid.elements('div').map(text);
    expect(giantCellsText).toHaveLength(9);
    expect(giantCellsText.slice(0, 4)).toEqual(Array(4).fill(i18n.t('cropWorkbench.cellEmpty')));
    expect(giantCellsText[6]).toBe(i18n.t('cropWorkbench.cellEmpty'));
  });

  it('shows a legal 2×2 layout with an empty 4th tile in CropHandbookDetail step 2', async () => {
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook' }));
    await click(button(/^小麦$/));
    const emptySlots = dom.document.body.elements('div').filter((entry) => entry.getAttribute('data-crop-empty-slot') === 'true');
    expect(emptySlots).toHaveLength(1);
    expect(text(emptySlots[0])).toBe(i18n.t('cropWorkbench.cellEmpty'));
    expect(emptySlots[0].className).toContain('rounded-lg');
    const grid = emptySlots[0].parentNode as WorkbenchElement;
    expect(grid.className).toContain('w-fit');
    expect(grid.className).toContain('grid-cols-2');
  });

  it('keeps forms and planting levels in the crop toolbar without repeating the progress row', async () => {
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook' }));
    expect(buttons().some((entry) => text(entry) === i18n.t('cropWorkbench.tabCodex'))).toBe(true);
    const toggle = (attr: string) => buttons().find((entry) => entry.getAttribute(attr) !== null)!;
    const section = (attr: string) => dom.document.body.elements('div').find((entry) => entry.getAttribute(attr) !== null);
    expect(fruitProgress()).toBeDefined();
    expect(section('data-crop-progress')).toBeUndefined();
    expect(wholeBook()).toBeUndefined();
    expect(section('data-crop-levels')).toBeUndefined();
    expect(section('data-crop-forms')).toBeUndefined();
    expect(toggle('data-crop-forms-toggle').parentNode).toBe(toggle('data-crop-levels-toggle').parentNode);
    await click(toggle('data-crop-forms-toggle'));
    expect(toggle('data-crop-forms-toggle').getAttribute('aria-expanded')).toBe('true');
    expect(section('data-crop-forms')!.elements('button').filter((entry) =>
      entry.getAttribute('data-progress-batch') !== null)).toHaveLength(CROP_CATALOG.length);
    expect(section('data-crop-forms')!.textContent).toContain(i18n.t('cropWorkbench.selectAllCrop'));
    await click(toggle('data-crop-levels-toggle'));
    expect(section('data-crop-forms')).toBeUndefined();
    expect(section('data-crop-levels')?.textContent).toContain('Lv.12');
    await click(toggle('data-crop-levels-toggle'));
    expect(toggle('data-crop-levels-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(section('data-crop-levels')).toBeUndefined();
  });

  it('mounts and removes the crop detail back button on repeated opens', async () => {
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook' }));
    expectBackCount(0);
    for (let i = 0; i < 3; i++) {
      await click(button(/^小麦$/));
      expectBackCount(1);
      await click(button(BACK));
      expectBackCount(0);
    }
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([
    ['neighbor', () => React.createElement(NeighborWorkbenchModal, { open: true, onClose, initialNeighborId: 'manna' })],
    ['creature', () => React.createElement(CreatureWorkbenchModal, { open: true, onClose, initialCreatureId: '41304' })],
    ['starsea', () => React.createElement(StarseaWorkbenchModal, { open: true, onClose, initialIsletId: 'insect-chorus' })],
  ] as const)('removes the back button from the %s list', async (_name, element) => {
    await render(element());
    expectBackCount(1);
    await escape();
    expectBackCount(0);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('opens the recipe peek without enlarging a copy of the gift button text', async () => {
    const recipe = RECIPES.find(({ name }) => name === '云朵小饼干')!;
    await render(React.createElement(RecipePeekCard, { recipeId: recipe.id, onClose }));
    const peek = dom.document.body.elements('div').find(el => el.getAttribute('role') === 'dialog');
    expect(peek?.getAttribute('data-mp-expand')).toBe('surface');
  });

  it('names things only in the language of the interface', async () => {
    const [neighbor, creature, islet] = [neighborById.get('medowlyn')!, creatureById.get('41304')!, isletById.get('insect-chorus')!];
    const recipe = RECIPES.find(({ name }) => name === '云朵小饼干')!;
    const crop = CROP_CATALOG[0];
    const foreign = (names: { 'zh-CN': string; 'zh-TW'?: string; en?: string }) =>
      [names.en, names['zh-TW']].filter((name) => name && name !== names['zh-CN']);
    const pages: [React.ReactElement, (string | undefined)[]][] = [
      [React.createElement(NeighborWorkbenchModal, { open: true, onClose, initialNeighborId: neighbor.id }),
        [neighbor.names, neighbor.recipe.names, neighbor.bestieOutfit!.names].flatMap(foreign)],
      [React.createElement(CreatureWorkbenchModal, { open: true, onClose, initialCreatureId: creature.id }), foreign(creature.names)],
      [React.createElement(StarseaWorkbenchModal, { open: true, onClose, initialIsletId: islet.id }), foreign(islet.names)],
      [React.createElement(CookingWorkbenchModal, { open: true, onClose, initialRecipeId: recipe.id }), [cookingDetails[recipe.name].enName]],
      [React.createElement(RecipePeekCard, { recipeId: recipe.id, onClose }), [cookingDetails[recipe.name].enName]],
      [React.createElement(CropHandbookDetail, { crop, owned: new Set<string>(), onToggle: vi.fn() } as never),
        [cropDetails[crop.seedId].enName, cropDetails[crop.seedId].seedEnName]],
    ];
    for (const [page, names] of pages) {
      await render(page);
      const shown = dom.document.body.textContent;
      expect(names.length).toBeGreaterThan(0);
      expect(names.filter((name) => shown.includes(name!))).toEqual([]);
    }
  });
});

describe('crop workbench navigation', () => {
  const tabs = () => buttons().filter(entry => entry.getAttribute('role') === 'tab');

  function tab(id: CropWorkbenchTab) {
    const target = tabs().find(entry => entry.getAttribute('data-mp-tab-id') === id);
    expect(target, id).toBeDefined();
    return target!;
  }

  function expectSelected(id: CropWorkbenchTab) {
    const selected = tabs().filter(entry => entry.getAttribute('aria-selected') === 'true');
    expect(selected.map(entry => entry.getAttribute('data-mp-tab-id'))).toEqual([id]);
  }

  it.each(['page', 'modal'] as const)('opens all four crop tools in the %s', async variant => {
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, variant, initialTab: 'handbook' }));
    expect(tabs()).toHaveLength(4);
    expectSelected('handbook');
    const panels = [
      ['radiant', 'cropWorkbench.pityTitle'],
      ['fertilizer', 'cropWorkbench.customInputTitle'],
      ['market', 'cropWorkbench.marketWindowLabel'],
    ] as const;
    for (const [id] of panels) {
      await click(tab(id));
      expectSelected(id);
      expect(panels.filter(([, label]) => dom.document.body.textContent.includes(i18n.t(label)))
        .map(([key]) => key)).toEqual([id]);
    }
    await click(tab('handbook'));
    expectSelected('handbook');
    expect(searchInput(i18n.t('chrome.crop.searchPlaceholder')).value).toBe('');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('uses host time and waits for host completion before offering one-click clearing', async () => {
    const hostNow = Date.now() - 120_000;
    const batch = {
      id: 'batch', bags: 50, minutes: 800, hostNow, handled: false,
      startedAt: hostNow - 47_940_000, dueAt: hostNow + 60_000,
    };
    const timer = [batch, { ...batch, hostNow: batch.dueAt }, { ...batch, hostNow: batch.dueAt, handled: true }];
    const { apiGet: ask } = hostClient;
    const get = vi.spyOn(hostClient, 'apiGet')
      .mockImplementation((path) => (path === '/fertilizer-timer' ? Promise.resolve(timer.shift() as never) : ask(path)));
    try {
      await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'fertilizer' }));
      expect(dom.document.body.textContent).toContain('00:01:00');
      await React.act(async () => { window.dispatchEvent(new Event('focus')); });
      expect(dom.document.body.textContent).toContain('00:00:00');
      expect(button('取消计时')).toBeDefined();
      await React.act(async () => { window.dispatchEvent(new Event('focus')); });
      expect(button('清除记录')).toBeDefined();
    } finally {
      get.mockRestore();
    }
  });

  it('retains the expanded codex section and shares the selected level with fertilizer', async () => {
    const { openMenu, options } = setupCropDropdowns();
    const page = (open: boolean) => React.createElement(CropWorkbenchModal, {
      open, onClose, variant: 'page', initialTab: 'handbook', jumpSeq: 0,
    });
    const section = (attr: string) => dom.document.body.elements('div').find(entry => entry.getAttribute(attr) !== null);
    const toggle = (attr: string) => buttons().find(entry => entry.getAttribute(attr) !== null)!;
    await render(page(true));
    await click(toggle('data-crop-levels-toggle'));
    await click(button(/^Lv\.9\b/));
    await click(tab('fertilizer'));
    const level = buttons().find(entry => entry.getAttribute('role') === 'combobox'
      && entry.getAttribute('aria-label')?.startsWith(i18n.t('cropWorkbench.plantingLevelLabel')));
    expect(level?.textContent).toContain('Lv.9');
    await openMenu();
    await click(options().find(entry => text(entry).startsWith('Lv.10 '))!);
    await click(tab('handbook'));
    expect(section('data-crop-levels')).toBeDefined();
    expect(text(toggle('data-crop-levels-toggle'))).toContain(i18n.t('cropWorkbench.levelsToggle', { lv: 10 }));
    await click(toggle('data-crop-forms-toggle'));
    await render(page(false));
    await render(page(true));
    expect(section('data-crop-levels')).toBeUndefined();
    expect(section('data-crop-forms')).toBeDefined();
  });

  it('uses the first visible modal target and preserves the session while another workbench is on top', async () => {
    const modal = (open: boolean, initialTab: CropWorkbenchTab) =>
      React.createElement(CropWorkbenchModal, { open, onClose, initialTab });
    await render(modal(false, 'radiant'));
    expect(tabs()).toHaveLength(0);
    await render(modal(true, 'handbook'));
    expectSelected('handbook');
    const search = () => searchInput(i18n.t('chrome.crop.searchPlaceholder'));
    await React.act(async () => search().input('小麦'));
    const dialogs = () => dom.document.body.elements('div').filter(entry => entry.getAttribute('role') === 'dialog');
    expect(dialogs()).toHaveLength(1);
    await render(modal(false, 'radiant'));
    expect(dialogs()).toHaveLength(0);
    await escape();
    expect(onClose).not.toHaveBeenCalled();
    await render(modal(true, 'radiant'));
    expect(dialogs()).toHaveLength(1);
    expectSelected('handbook');
    expect(search().value).toBe('小麦');
  });

  it('keeps the handbook search, collection filter and list layout through detail and tab changes', async () => {
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook' }));
    const search = () => searchInput(i18n.t('chrome.crop.searchPlaceholder'));
    const rows = () => dom.document.body.elements('article')
      .map(entry => entry.getAttribute('data-crop-list-row')).filter(Boolean);
    const markLabel = `${i18n.t('handbook.markPlanted')} · 小麦`;
    const mark = () => buttons().find(entry => entry.getAttribute('aria-label') === markLabel)!;
    await click(mark());
    await click(button(`${i18n.t('handbook.labels.owned')} 1`));
    await click(buttons().find(entry => entry.getAttribute('aria-label') === i18n.t('handbook.list'))!);
    expect(rows()).toEqual(['30212']);
    await React.act(async () => search().input('番茄'));
    expect(rows()).toHaveLength(0);
    await React.act(async () => search().input('小麦'));
    await click(button('小麦'));
    expectBackCount(1);
    await escape();
    expectBackCount(0);
    await click(tab('fertilizer'));
    await click(tab('handbook'));
    expect(search().value).toBe('小麦');
    expect(rows()).toEqual(['30212']);
    expect(mark().getAttribute('aria-pressed')).toBe('true');
    await React.act(async () => search().input(''));
    expect(rows()).toEqual(['30212']);
    await click(mark());
    expect(rows()).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('dismisses the album sync portal when another page replaces the workbench', async () => {
    setLanguage('en-US');
    const page = (open: boolean) => React.createElement(CropWorkbenchModal, {
      open, onClose, variant: 'page', initialTab: 'handbook', jumpSeq: 0,
    });
    const syncDialog = () => dom.document.body.elements('div')
      .find(entry => entry.getAttribute('data-testid') === 'album-sync-dialog');
    await render(page(true));
    const trigger = buttons().find(entry => entry.getAttribute('data-testid') === 'album-sync-trigger')!;
    const badges = () => dom.document.body.elements('span')
      .filter(entry => entry.getAttribute('data-game-language') === 'required');
    expect(badges()).toHaveLength(1);
    expect(trigger.contains(badges()[0])).toBe(false);
    await click(trigger);
    expect(syncDialog()).toBeDefined();
    expect(badges().some(entry => syncDialog()!.contains(entry))).toBe(true);
    expect(buttons().find(entry => entry.getAttribute('data-testid') === 'album-sync-start')!
      .getAttribute('disabled')).toBeNull();
    await render(page(false));
    expect(syncDialog()).toBeUndefined();
    await escape();
    expect(onClose).not.toHaveBeenCalled();
    await render(page(true));
    expect(syncDialog()).toBeUndefined();
  });

  it('lists the marks the game does not have in the album sync dialog, as the language does', async () => {
    setLanguage('en-US');
    useAlbum.setState({ pendingStale: { account: null, stale: [
      { group: 'crop', ids: [30215], names: ['Wheat'] }, { group: 'creature', ids: ['1', '2'], names: ['Carp', 'Eel'] },
    ] } });
    try {
      await render(React.createElement(CropWorkbenchModal, {
        open: true, onClose, variant: 'page', initialTab: 'handbook', jumpSeq: 0,
      }));
      await click(buttons().find(entry => entry.getAttribute('data-testid') === 'album-sync-trigger')!);
      const names = dom.document.body.elements('p').find(entry => entry.getAttribute('data-album-stale-names') !== null)!;
      expect(text(names)).toBe('Wheat, Carp, Eel');
      expect(text(names.parentNode as WorkbenchElement)).toContain(i18n.t('album.stale', { count: 3 }));
    } finally {
      useAlbum.setState({ pendingStale: null });
    }
  });

  it('asks to which account it saves before it asks about marks or names, and does not show the whole UID', async () => {
    const account = 'CN:500000001';
    const report = { lines: [], results: { crop: { count: 2, names: ['小麦', '某麦'] } } };
    useAlbum.setState({
      pendingAccount: { account, report },
      pendingStale: { account, stale: [{ group: 'crop', ids: [30215], names: ['小麦'] }] },
      review: { report, rows: [{ tab: 'crop', index: 1, raw: '某麦', candidates: ['小麦'] }] },
    });
    const box = (id: string) => dom.document.body.elements('div').find(entry => entry.getAttribute('data-testid') === id);
    const control = (id: string) => buttons().find(entry => entry.getAttribute('data-testid') === id)!;
    try {
      await render(React.createElement(CropWorkbenchModal, {
        open: true, onClose, variant: 'page', initialTab: 'handbook', jumpSeq: 0,
      }));
      await click(control('album-sync-trigger'));
      expect(text(box('album-account')!)).toContain('UID 500***001');
      expect(text(box('album-sync-dialog')!)).not.toContain('500000001');
      expect(text(box('album-sync-dialog')!)).not.toContain('某麦');
      expect(box('album-stale')).toBeUndefined();
      expect(control('album-sync-start').getAttribute('disabled')).not.toBeNull();
      await click(button(i18n.t('album.accountSkip')));
      expect(box('album-account')).toBeUndefined();
      expect(box('album-stale')).toBeDefined();
    } finally {
      useAlbum.setState({ pendingAccount: null, pendingStale: null, review: null, lines: [] });
    }
  });

  it('distinguishes the Radiant pool share from the chance given a King as pity changes', async () => {
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'radiant' }));
    await click(button(/^小麦单日/));
    await click(buttons().filter(b => text(b) === i18n.t('cropWorkbench.simulateInduce'))[1]);
    expect(button('芝粉果王小麦').getAttribute('aria-pressed')).toBe('true');
    const expectRow = (label: string, value: string) => {
      const secondVariant = dom.document.body.elements('span').filter(span => text(span) === label)[1];
      expect(secondVariant, label).toBeDefined();
      expect((secondVariant.parentNode as WorkbenchElement).elements('span').map(text)).toEqual([label, value]);
    };
    const share = i18n.t('cropWorkbench.radiantShareLabel');
    const givenKing = i18n.t('cropWorkbench.variantGivenKing');
    expectRow(share, '50.0%');
    expectRow(givenKing, '5.0%');
    const streak = i18n.t('cropWorkbench.pityStreak', { count: 2 });
    await click(buttons().find(b => b.getAttribute('aria-label')?.startsWith(streak))!);
    expectRow(share, '50.0%');
    expectRow(givenKing, '25.0%');
  });

  it('keeps the selected variant, formation and simulated colors when remounting the radiant tab', async () => {
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'radiant' }));
    await click(button(/^小麦单日/));
    await click(buttons().filter(b => text(b) === i18n.t('cropWorkbench.simulateInduce'))[1]);
    await click(button(i18n.t('cropWorkbench.formKing')));
    const red = () => buttons().find(b => b.getAttribute('aria-label') ===
      i18n.t('cropWorkbench.decreaseCount', { name: '变异红' }))!;
    expect(red().getAttribute('disabled')).toBeNull();
    await click(tab('market'));
    expect(red()).toBeUndefined();
    await click(tab('radiant'));
    expect(button('芝粉果王小麦').getAttribute('aria-pressed')).toBe('true');
    expect(button(i18n.t('cropWorkbench.formKing')).getAttribute('aria-pressed')).toBe('true');
    expect(red().getAttribute('disabled')).toBeNull();
    await click(button(/^小麦单日/));
    expect(button('湖青果王小麦').getAttribute('aria-pressed')).toBe('true');
  });

  it('distinguishes overnight finishes and uses the next morning preset after 08:00', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2026, 11, 31, 20, 0));
      const { openMenu, options } = setupCropDropdowns();
      await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'fertilizer' }));
      await openMenu();
      await click(options().find(entry => text(entry).startsWith('Lv.12 '))!);
      expect(text(button(/^10 袋/))).toContain('今日 22:40');
      await click(button(/^30 袋/));
      expect(dom.document.body.textContent).toContain('次日 04:00');
      expect(dom.document.body.textContent).toContain('截止时间 今日 23:30');
      await click(button(/08:00.*清晨/));
      expect(dom.document.body.textContent).toContain('次日 08:00');
      expect(dom.document.body.textContent).not.toContain('{{');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the fertilizer clock when switching days and drops an unavailable wizard tier', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2026, 11, 31, 7, 0));
      const { openMenu, options } = setupCropDropdowns();
      await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'fertilizer' }));
      await click(button(i18n.t('cropWorkbench.deadlineDayTomorrow')));
      expect(dom.document.body.textContent).toContain(i18n.t('cropWorkbench.deadlineBadgeTomorrow', { time: '23:30' }));
      await click(button(i18n.t('cropWorkbench.deadlineDayToday')));
      await click(button('+30m'));
      expect(dom.document.body.textContent).toContain(i18n.t('cropWorkbench.deadlineBadgeTomorrow', { time: '00:00' }));
      await click(button(/08:00.*清晨/));
      expect(dom.document.body.textContent).toContain(i18n.t('cropWorkbench.deadlineBadgeToday', { time: '08:00' }));
      await click(button(i18n.t('cropWorkbench.deadlineDayTomorrow')));
      await click(button(i18n.t('cropWorkbench.viewWizard')));
      await click(button(i18n.t('cropWorkbench.wizardNext')));
      const level = async (n: number) => {
        await openMenu();
        await click(options().find(entry => text(entry).startsWith(`Lv.${n} `))!);
      };
      await level(12);
      await click(button(/^75 袋/));
      await click(button(i18n.t('cropWorkbench.wizardNext')));
      await click(button(i18n.t('cropWorkbench.wizardPrev')));
      await level(2);
      expect(button(/^20 袋/).className).toContain('border-accent');
      expect(buttons().some(entry => text(entry).startsWith('75 袋'))).toBe(false);
      await click(button(i18n.t('cropWorkbench.wizardNext')));
      await click(button(/这套我材料够/));
      expect(dom.document.body.textContent).toContain('产出 20 袋');
    } finally {
      vi.useRealTimers();
    }
  });

  function setupCropDropdowns() {
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '0px' }));
    Object.assign(dom.document.defaultView, { innerWidth: 390, innerHeight: 850 });
    const create = dom.document.createElement.bind(dom.document);
    dom.document.createElement = tag => {
      const node = create(tag);
      const originalMatches = node.matches.bind(node);
      return Object.assign(node, {
        offsetWidth: 390,
        matches: (selector: string) => selector.split(',').some(part => {
          const attr = /^\[([\w-]+)(?:="([^"]+)")?\]$/.exec(part.trim());
          if (!attr) return originalMatches(part);
          const value = node.getAttribute(attr[1]);
          return value !== null && (attr[2] === undefined || attr[2] === value);
        }),
        querySelector: (selector: string) => node.elements().find(entry => entry.matches(selector)) ?? null,
      });
    };
    const trigger = () => buttons().find(b => b.getAttribute('role') === 'combobox');
    const options = () => buttons().filter(b => b.getAttribute('role') === 'option');
    const openMenu = async (keyboard = false) => {
      const select = trigger()!;
      Object.assign(select, {
        getBoundingClientRect: () => ({ top: 100, bottom: 132, left: 20, right: 180, width: 160 }),
      });
      select.focus();
      if (keyboard) await React.act(async () => { select.dispatchEvent(new WorkbenchEvent('keydown', 'Enter')); });
      else await click(select);
      expect(options().length).toBeGreaterThan(0);
    };

    return { trigger, options, openMenu };
  }

  async function renderCompactRadiant() {
    const observers = new Map<WorkbenchElement, () => void>();
    vi.stubGlobal('ResizeObserver', class {
      private target?: WorkbenchElement;
      constructor(private measure: () => void) {}
      observe(node: WorkbenchElement) {
        this.target = node;
        observers.set(node, this.measure);
      }
      disconnect() {
        if (this.target) observers.delete(this.target);
      }
    });
    const { trigger, options, openMenu } = setupCropDropdowns();
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'radiant' }));
    const picker = [...observers.keys()].find(node => node.contains(trigger()!))!;
    const resize = async (width: number) => {
      Object.assign(picker, { offsetWidth: width });
      await React.act(async () => observers.get(picker)!());
      dom.flushFrames();
    };
    return { trigger, options, openMenu, resize };
  }

  it('resets the variant on narrow reselect and removes menus on resize and tab changes', async () => {
    const { trigger, options, openMenu, resize } = await renderCompactRadiant();
    await openMenu();
    await click(options()[0]);
    await click(button('芝粉果王小麦'));
    await openMenu();
    await click(options()[0]);
    expect(button('湖青果王小麦').getAttribute('aria-pressed')).toBe('true');

    await openMenu();
    await resize(600);
    expect(trigger()).toBeUndefined();
    expect(options()).toHaveLength(0);
    expect(button(/^小麦单日/).getAttribute('aria-pressed')).toBe('true');
    expect(dom.document.activeElement).toBe(button(/^小麦单日/));

    await click(tab('fertilizer'));
    await openMenu();
    await click(tab('market'));
    expect(options()).toHaveLength(0);
    await click(tab('fertilizer'));
    expect(trigger()!.getAttribute('aria-expanded')).toBe('false');
  });

  it('resets the variant when Enter confirms the current crop in the narrow picker', async () => {
    const { trigger, options, openMenu } = await renderCompactRadiant();
    await click(button('瑰黄果王番茄'));
    expect(button('瑰黄果王番茄').getAttribute('aria-pressed')).toBe('true');
    await openMenu(true);
    const current = options().find(entry => entry.getAttribute('id') === trigger()!.getAttribute('aria-activedescendant'));
    expect(current?.textContent).toContain('番茄');
    await React.act(async () => { trigger()!.dispatchEvent(new WorkbenchEvent('keydown', 'Enter')); });
    expect(options()).toHaveLength(0);
    expect(button('芝粉果王番茄').getAttribute('aria-pressed')).toBe('true');
  });

  it('moves picker focus across 600px without stealing focus from the detail button', async () => {
    const { trigger, resize } = await renderCompactRadiant();
    trigger()!.focus();
    await resize(600);
    expect(dom.document.activeElement).toBe(button(/^番茄多茬/));
    await resize(599);
    expect(dom.document.activeElement).toBe(trigger());
    const details = button(i18n.t('handbook.viewDetails'));
    details.focus();
    await resize(600);
    expect(dom.document.activeElement).toBe(details);
  });

  it('preserves a full fertilizer blend and explains why its add buttons are disabled', async () => {
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'fertilizer' }));
    const add = buttons().find(b => b.getAttribute('aria-label')?.startsWith('增加'))!;
    expect(add.getAttribute('data-mp-tooltip')).toBe('');
    await React.act(async () => {
      for (let i = 0; i < MAX_FERTILIZER_INPUT_ITEMS; i++) add.click();
    });
    await click(tab('handbook'));
    await click(tab('fertilizer'));
    const full = buttons().filter(b => b.getAttribute('aria-label') ===
      i18n.t('cropWorkbench.inputLimitReached', { max: MAX_FERTILIZER_INPUT_ITEMS }));
    expect(full.length).toBeGreaterThan(0);
    for (const entry of full) {
      expect(entry.getAttribute('disabled')).not.toBeNull();
      expect(entry.getAttribute('data-mp-tooltip')).toBe('');
    }
  });

  function failFirstCodexSave() {
    marksHost.mark('crop', [30215]);
    marksHost.unwritable = 'disk full';
  }

  it('shows the last fruit as collected again, and says why, when unchecking it could not be saved', async () => {
    failFirstCodexSave();
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook' }));
    const wheat = () => buttons().find(entry =>
      entry.getAttribute('aria-label') === `${i18n.t('handbook.markPlanted')} · 小麦`)!;
    expect(wheat().getAttribute('aria-pressed')).toBe('true');
    await click(fruitProgress());
    expect(wholeBook().getAttribute('disabled')).toBeNull();
    await escape();
    await click(wheat());
    expect(wheat().getAttribute('aria-pressed')).toBe('true');
    expect(dom.document.body.textContent).toContain(notSavedText('marks'));
    expect(marksHost.marked('crop')).toEqual(['30215']);
    await click(fruitProgress());
    expect(wholeBook().getAttribute('disabled')).toBeNull();
  });

  it('retries clearing the fruit index after a failed save', async () => {
    failFirstCodexSave();
    const warning = notSavedText('marks');
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook' }));

    await click(fruitProgress());
    await rightClick(wholeBook());
    expect(marksHost.marked('crop')).toEqual(['30215']);
    expect(dom.document.body.textContent).toContain(warning);
    expect(wholeBook().getAttribute('disabled')).toBeNull();
    expect(wholeBook().getAttribute('data-batch-action')).toBe('select');

    marksHost.unwritable = null;
    await rightClick(wholeBook());
    expect(marksHost.of()).toEqual({ marks: {}, whole: { crop: true }, old_lists: { crop: ['30215'] } });
    expect(dom.document.body.textContent).not.toContain(warning);
    expect(wholeBook().getAttribute('data-batch-action')).toBe('undo');
    await click(wholeBook());
    expect(marksHost.marked('crop')).toEqual(['30215']);
  });

  it('pauses the market clock when its tab or page is hidden and keeps the quantity', async () => {
    const start = vi.spyOn(window, 'setInterval');
    const stop = vi.spyOn(window, 'clearInterval');
    const quantity = () => dom.document.body.elements('label')
      .find(entry => text(entry) === i18n.t('cropWorkbench.marketInventoryQty'))!.elements('input')[0];
    const page = (open: boolean) => React.createElement(CropWorkbenchModal, {
      open, onClose, variant: 'page', initialTab: 'handbook', jumpSeq: 0,
    });
    await render(page(true));
    expect(start).not.toHaveBeenCalled();
    await click(tab('market'));
    expect(start).toHaveBeenCalledOnce();
    await React.act(async () => quantity().input('27'));
    expect(stop).not.toHaveBeenCalled();
    await click(tab('handbook'));
    expect(stop).toHaveBeenCalledWith(start.mock.results[0].value);
    await click(tab('market'));
    expect(start).toHaveBeenCalledTimes(2);
    expect(quantity().value).toBe('27');
    await render(page(false));
    expect(stop).toHaveBeenCalledWith(start.mock.results[1].value);
    await render(page(true));
    expectSelected('market');
    expect(start).toHaveBeenCalledTimes(3);
    expect(quantity().value).toBe('27');
  });

  it('only applies fresh page jumps and opens a requested crop over the handbook', async () => {
    const page = (jumpSeq: number, initialTab: CropWorkbenchTab, initialCropSeedId?: number) =>
      React.createElement(CropWorkbenchModal, { open: true, onClose, variant: 'page', jumpSeq, initialTab, initialCropSeedId });
    const dialogs = () => dom.document.body.elements('div').filter(entry => entry.getAttribute('role') === 'dialog');
    await render(page(0, 'handbook'));
    await click(tab('market'));
    await render(page(0, 'radiant'));
    expectSelected('market');
    await render(page(1, 'radiant'));
    expectSelected('radiant');
    await render(page(1, 'radiant', 30212));
    expectSelected('radiant');
    expect(dialogs()).toHaveLength(0);
    await render(page(2, 'radiant', 30212));
    expectSelected('handbook');
    expect(dialogs().map(text)).toEqual([expect.stringContaining('小麦')]);
    await escape();
    expect(dialogs()).toHaveLength(0);
    expectSelected('handbook');
    expect(onClose).not.toHaveBeenCalled();
  });
});

function searchInput(placeholder: string): WorkbenchElement {
  const input = dom.document.body.elements('input').find((element) => element.getAttribute('placeholder') === placeholder);
  expect(input, placeholder).toBeDefined();
  return input!;
}

function expectReadablePlaceholder(input: WorkbenchElement) {
  expect(input.className.split(/\s+/)).toEqual(expect.arrayContaining([
    'placeholder:text-text-secondary',
    'placeholder:opacity-100',
  ]));
}

describe('workbench search', () => {
  it('filters and clears the shared search with a readable placeholder', async () => {
    await render(React.createElement(NeighborWorkbenchModal, { open: true, onClose }));
    const input = searchInput(i18n.t('handbook.search'));
    const cards = () => dom.document.body.elements('article');
    expect(cards()).toHaveLength(10);

    await React.act(async () => input.input('manna'));
    expect(cards().map(text)).toEqual([expect.stringContaining('蛮蛮')]);
    expect(input.value).toBe('manna');

    await React.act(async () => input.input(''));
    expect(cards()).toHaveLength(10);
    expect(input.value).toBe('');
    expectReadablePlaceholder(input);
  });

  it('filters recipes and resets the search with the clear button', { timeout: 20_000 }, async () => {
    await render(React.createElement(CookingWorkbenchModal, { open: true, onClose }));
    const input = searchInput(i18n.t('cookingWorkbench.searchPlaceholder'));
    const cards = () => dom.document.body.elements('article');
    expect(cards()).toHaveLength(165);

    await React.act(async () => input.input('和煦花果茶'));
    expect(cards().map(text)).toEqual([expect.stringContaining('和煦花果茶')]);

    const clear = buttons().find((element) => element.getAttribute('aria-label') === i18n.t('cookingWorkbench.clearSearch'));
    expect(clear).toBeDefined();
    await click(clear!);
    expect(input.value).toBe('');
    expect(cards()).toHaveLength(165);
    expectReadablePlaceholder(input);
  });
});

describe('cooking ingredient card reverse lookup', () => {
  it.each([
    ['甜饼果茶', '小麦', ['新春饺子', '姜饼曲奇', '琉璃水果派'], ['新春汤圆', '年有余庆羹', '潮汐优格']],
    ['和煦花果茶', '苹果', ['羊羊得意糕'], ['潮汐优格', '琉璃水果派']],
  ] as const)('filters by an ingredient in %s and clears back to all recipes', { timeout: 20_000 }, async (recipe, ingredient, included, excluded) => {
    await render(React.createElement(CookingWorkbenchModal, { open: true, onClose, initialRecipeId: recipe }));
    await click(button(new RegExp(`^${ingredient} · \\d+$`)));
    expectBackCount(0);
    const cards = () => dom.document.body.elements('article').map(text);
    for (const name of included) expect(cards().some((card) => card.includes(name)), name).toBe(true);
    for (const name of excluded) expect(cards().some((card) => card.includes(name)), name).toBe(false);
    const remove = buttons().find(entry => entry.getAttribute('data-remove-filter') === 'item')!;
    expect(text(remove)).toContain(ingredient);
    await click(remove);
    expect(cards()).toHaveLength(165);
  });
});

describe('cooking handbook filter by neighbor', () => {
  it('shows the dishes a neighbor reacts to, split by reaction, and clears back to all recipes', { timeout: 20_000 }, async () => {
    await render(React.createElement(CookingWorkbenchModal, { open: true, onClose }));
    const cards = () => dom.document.body.elements('article');
    await click(buttons().find(entry => entry.getAttribute('data-handbook-gifts-toggle') !== null)!);
    const reaction = (id: string) => buttons().find(entry =>
      entry.getAttribute('data-facet') === 'gift:harpeno' && entry.getAttribute('data-value') === id)!;
    const any = RECIPES.filter(recipe => giftReactions(recipe, 'harpeno').length > 0).length;
    for (const id of ['love', 'like', 'dislike']) await click(reaction(id));
    expect(cards()).toHaveLength(any);
    for (const id of ['like', 'dislike']) await click(reaction(id));
    expect(text(reaction('love'))).toContain('1');
    expect(cards().map(text)).toEqual([expect.stringContaining('卡拉红汁炖肉')]);
    await click(buttons().find(entry => entry.getAttribute('data-remove-filter') === 'gift:harpeno')!);
    expect(cards()).toHaveLength(165);
  });
});

describe('starsea creature references', () => {
  it('clears the previous creature highlight when a new islet jump omits it', async () => {
    const page = (jumpSeq: number, initialIsletId: string, initialHighlightCreatureId?: string) =>
      render(React.createElement(StarseaWorkbenchModal, {
        open: true, onClose, variant: 'page', jumpSeq, initialIsletId, initialHighlightCreatureId,
      }));
    const clear = () => buttons().find(entry => text(entry) === i18n.t('handbook.clear'));
    await page(1, 'lakebend-luca', '41001');
    expect(clear()).toBeDefined();
    await page(2, 'goldenfields');
    expect(Boolean(clear())).toBe(false);
    await page(3, 'lakebend-luca', '41001');
    await click(clear()!);
    await page(3, 'lakebend-luca', '41001');
    expect(Boolean(clear())).toBe(false);
  });

  const creatureSection = () => dom.document.body.elements('section').find((section) =>
    section.elements('h3').some((heading) => text(heading) === i18n.t('handbook.isletCreatures')))!;

  it('shows which creatures on an islet are caught, from the creature record', async () => {
    const islet = islets.find((entry) => entry.creatures.fish.length > 1)!;
    const [first] = islet.creatures.fish.map(String);
    marksHost.mark('creature', [first]);
    await render(React.createElement(StarseaWorkbenchModal, { open: true, onClose, initialIsletId: islet.id }));
    const cards = creatureSection().elements('article');
    expect(cards.find((entry) => entry.getAttribute('data-creature-id') === first)?.getAttribute('data-creature-caught')).toBe('yes');
    expect(cards.filter((entry) => entry.getAttribute('data-creature-caught') === 'yes').length).toBeGreaterThan(0);
    expect(cards.some((entry) => entry.getAttribute('data-creature-caught') === 'no')).toBe(true);
    await click(button(BACK));
    const gridCard = dom.document.body.elements('article').find((entry) =>
      entry.elements('span').some((span) => text(span) === islet.names['zh-CN']));
    const uniqueCount = new Set(Object.values(islet.creatures).flat().map(String)).size;
    expect(gridCard && text(gridCard)).toContain(`生物收集 1 / ${uniqueCount}`);

    // The Starsea page only reads the creature record; it never writes it.
    expect([marksHost.marked('creature'), marksHost.asked]).toEqual([[first], []]);
  });

  it('keeps the list\'s creatures column to the numbers, with the wording as its tooltip', async () => {
    const islet = islets.find((entry) => entry.creatures.fish.length > 1)!;
    const [first] = islet.creatures.fish.map(String);
    marksHost.mark('creature', [first]);
    await render(React.createElement(StarseaWorkbenchModal, { open: true, onClose, variant: 'page', initialIsletId: islet.id }));
    await click(buttons().find((entry) => entry.getAttribute('aria-label') === i18n.t('handbook.list'))!);
    const cells = () => dom.document.body.elements('div').filter((entry) => entry.getAttribute('data-islet-caught') !== null);
    const known = new Set(Object.values(islet.creatures).flat().map(String).filter((id) => creatureById.has(id))).size;
    const cell = cells().find((entry) => entry.getAttribute('data-islet-caught') === islet.id)!;
    expect([text(cell), cell.getAttribute('data-mp-tooltip')]).toEqual([`1 / ${known}`, `生物收集 1 / ${known}`]);
    // An islet with nothing the creature handbook can register shows a dash.
    for (const entry of cells()) {
      const target = islets.find(({ id }) => id === entry.getAttribute('data-islet-caught'))!;
      if (!Object.values(target.creatures).flat().some((id) => creatureById.has(String(id)))) expect(text(entry)).toBe('—');
    }
  });

  it.each(islets)('renders every source reference under its group on $id', async (islet) => {
    const onJumpToCreature = vi.fn();
    await render(React.createElement(StarseaWorkbenchModal, {
      open: true, onClose, initialIsletId: islet.id, onJumpToCreature,
    }));
    const groups = [['fish', 'fish'], ['shore', 'shore'], ['insects', 'insect']] as const;
    const sourceCount = Object.values(islet.creatures).flat().length;
    const section = creatureSection();
    const cards = section.elements('article');
    // The summary button jumps to the creatures with their collection progress.
    const registered = new Set(Object.values(islet.creatures).flat().map(String).filter((id) => creatureById.has(id))).size;
    expect.soft(text(button(/^生物收集/))).toBe(`${registered ? `生物收集 0 / ${registered}` : i18n.t('handbook.isletCaughtNone')} ↓`);
    expect.soft(cards).toHaveLength(sourceCount);
    for (const [group, label] of groups) {
      const ids = islet.creatures[group].map(String);
      if (!ids.length) continue;
      // Nothing is caught in a fresh record, so every group reads 0 of what the creature
      // handbook can register (once each); a group with none of those shows no count.
      const known = new Set(ids.filter((id) => creatureById.has(id))).size;
      const title = i18n.t(`handbook.labels.${label}`) + (known ? ` (0/${known})` : '');
      const heading = section.elements('h4').find((entry) => text(entry) === title);
      expect.soft(heading, group).toBeDefined();
      if (!heading) continue;
      const entries = (heading.parentNode as WorkbenchElement).elements('article');
      expect.soft(entries.map((entry) => entry.getAttribute('data-creature-id'))).toEqual(ids);
    }
    expect.soft(section.elements('p').some((entry) => text(entry) === i18n.t('handbook.noResults'))).toBe(sourceCount === 0);

    await click(button(BACK));
    const gridCard = dom.document.body.elements('article').find((entry) =>
      entry.elements('span').some((span) => text(span) === islet.names['zh-CN']));
    const knownCount = new Set(Object.values(islet.creatures).flat().map(String).filter((id) => creatureById.has(id))).size;
    expect.soft(gridCard && text(gridCard)).toContain(knownCount ? `生物收集 0 / ${knownCount}` : i18n.t('handbook.isletCaughtNone'));
  });

  it.each([
    ['duskshore', '42015', 0],
    ['bluehole-cliffs', '42016', 10],
  ] as const)('shows the named shore reference on %s without invalid actions', async (isletId, id, knownCount) => {
    const onJumpToCreature = vi.fn();
    await render(React.createElement(StarseaWorkbenchModal, {
      open: true, onClose, initialIsletId: isletId, onJumpToCreature,
    }));
    const section = creatureSection();
    expect(section.elements('article')).toHaveLength(knownCount + 1);
    const card = section.elements('article').find((entry) => entry.getAttribute('data-creature-id') === id)!;
    expect(text(card)).toContain('贝壳');
    // The creature handbook cannot register it, so it is never shown as not yet caught.
    expect(card.className).not.toContain('grayscale');
    expect(text(card)).toContain(`未收录于生物图鉴 · 原始 ID #${id}`);
    expect(card.elements('button')).toHaveLength(0);
    expect(card.elements('a')).toHaveLength(0);
    expect(section.elements('button').filter((entry) => text(entry).includes(i18n.t('handbook.highlightMap')))).toHaveLength(knownCount);
    expect(section.elements('p').some((entry) => text(entry) === i18n.t('handbook.noResults'))).toBe(false);
    if (knownCount) {
      await click(section.elements('button').find((entry) => text(entry).endsWith('›'))!);
      expect(onJumpToCreature).toHaveBeenCalledWith('43004');
    }
  });
});

describe('creature planner workbench navigation', () => {
  it('pins the full seasonal encounter pool even when handbook filters narrow the list', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 0, 15).getTime());
    marksHost.mark('creature', ['41304']);
    await render(React.createElement(CreatureWorkbenchModal, { open: true, onClose }));
    expect(dom.document.body.textContent).toContain('当前池子共 255 种');
    await click(buttons().find(entry => entry.getAttribute('data-facet') === 'progress' && entry.getAttribute('data-value') === 'owned')!);
    expect(dom.document.body.textContent).toContain('当前池子共 1 种');
    await click(button(i18n.t('handbook.pinCurrentScenario')));
    await click(button(/^刷取规划/));
    const metric = dom.document.body.elements('dt').find((el) => text(el) === i18n.t('handbook.compareMetricPool'));
    expect(metric?.parentNode?.textContent).toContain('255');
  });

  it('plans co-occurring bycatch from creature detail and pins plans in modal variant', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 3, 15).getTime());
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await render(React.createElement(CreatureWorkbenchModal, {
      open: true, onClose, initialCreatureId: '41009',
    }));
    expectBackCount(1);

    await click(button(new RegExp(i18n.t('handbook.planForCreature').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))));
    expectBackCount(0);

    const planArticles = () => dom.document.body.elements('article');
    expect(planArticles().length).toBeGreaterThan(0);

    const pinButtons = buttons().filter((entry) => text(entry).includes(i18n.t('handbook.pinCurrentScenario')));
    expect(pinButtons.length).toBeGreaterThan(0);
    await click(pinButtons[0]);
    expect(buttons().some((entry) => text(entry) === i18n.t('handbook.compareClear'))).toBe(true);

    expect(errors.mock.calls.flat().join(' ')).not.toContain('same key');
  });

  it('keeps planner and browse areas independent after jumping from the detail dialog', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 3, 15).getTime());
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await render(React.createElement(CreatureWorkbenchModal, {
      open: true, onClose, variant: 'page', initialCreatureId: '41009', jumpSeq: 1,
    }));

    // In page variant, detail opens inside DialogFrame; clicking planForCreature closes it and activates planner mode
    await click(button(new RegExp(i18n.t('handbook.planForCreature').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))));
    expect(dom.document.body.elements('article').length).toBeGreaterThan(0);

    // Area choices stay local to the planner and mark the active one.
    const hexiaChoice = buttons().find(
      (entry) => entry.getAttribute('aria-pressed') !== null && text(entry).includes(i18n.t('handbook.labels.hexia')),
    )!;
    await click(hexiaChoice);
    expect(hexiaChoice.getAttribute('aria-pressed')).toBe('true');

    // Mode toggle switches back to condition search with mp-dex-card grid
    await click(button(i18n.t('handbook.creatureBrowseTab')));
    expect(dom.document.body.elements('article').length).toBeGreaterThan(0);
    const browseArea = () => buttons().find(entry => entry.getAttribute('data-remove-filter') === 'area');
    expect(browseArea()?.getAttribute('data-value')).toBe('hexia');
    await click(browseArea()!);
    expect(browseArea()).toBeUndefined();
    expect(dom.document.body.textContent).toContain('当前池子共 282 种');
    await click(button(new RegExp(`^${i18n.t('handbook.creaturePlannerTab')}`)));
    const preservedArea = buttons().find(
      (entry) => entry.getAttribute('aria-pressed') !== null && text(entry).includes(i18n.t('handbook.labels.hexia')),
    );
    expect(preservedArea?.getAttribute('aria-pressed')).toBe('true');

    expect(errors.mock.calls.flat().join(' ')).not.toContain('same key');
  });
});

describe('creature album layout', () => {
  const view = (name: 'creatureAlbum' | 'list' | 'grid') =>
    click(buttons().find((b) => b.getAttribute('aria-label') === i18n.t(`handbook.${name}`))!);
  const live = () => buttons().find(el => el.getAttribute('data-creature-now') !== null)!;
  const liveLabel = () => text(buttons().find(el => el.getAttribute('data-remove-filter') === 'now')!);
  const clear = () => click(buttons().find(el => el.getAttribute('data-clear-filters') !== null)!);
  const pagination = () => dom.document.body.elements('nav')[0].textContent;

  it('refreshes the local season and page at midnight and on reopen', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 1, 28, 23, 59, 58, 750).getTime());
    const timer = vi.spyOn(window, 'setTimeout');
    const page = (open: boolean) => render(React.createElement(CreatureWorkbenchModal, { open, onClose, variant: 'page' }));
    await page(true);
    const body = dom.document.body;
    expect(body.textContent).not.toContain('当前季节：');
    expect(body.textContent).toContain('当前池子共 255 种');
    expect(buttons().some(item => item.getAttribute('role') === 'switch' || /当前季节/.test(item.getAttribute('aria-label') ?? ''))).toBe(false);
    expect(body.elements('div').filter(item => item.getAttribute('data-filter-group') === 'season')).toHaveLength(1);
    await click(button(i18n.t('handbook.next')));
    expect(pagination()).toContain('2 / 8');
    clock.mockReturnValue(new Date(2026, 2, 1).getTime());
    const tick = timer.mock.calls.find(([, delay]) => delay === 1_250)![0] as () => void;
    await React.act(async () => tick());
    expect(body.textContent).not.toContain('当前季节：');
    expect(body.textContent).toContain('当前池子共 282 种');
    expect(pagination()).toContain('1 / 8');
    await page(false);
    clock.mockReturnValue(new Date(2026, 6, 15).getTime());
    await page(true);
    expect(body.textContent).not.toContain('当前季节：');
    expect(body.textContent).toContain('当前池子共 257 种');
    clock.mockReturnValue(new Date(2026, 8, 1).getTime());
    await React.act(async () => { dom.document.dispatchEvent(new WorkbenchEvent('visibilitychange')); });
    expect(body.textContent).not.toContain('当前季节：');
    expect(body.textContent).toContain('当前池子共 210 种');
    expect(pagination()).toContain('1 / 6');
  });

  it('starts the new time pool at page one without resetting on each clock tick', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 28, 7, 58));
    const tick = async (ms: number) => {
      clock.mockReturnValue(ms);
      await React.act(async () => { dom.document.dispatchEvent(new WorkbenchEvent('visibilitychange')); });
    };
    try {
      await render(React.createElement(CreatureWorkbenchModal, { open: true, onClose, variant: 'page' }));
      await click(live());
      await click(button(i18n.t('handbook.next')));
      await tick(Date.UTC(2026, 11, 28, 7, 59));
      expect(pagination()).toContain('2 /');
      await tick(Date.UTC(2026, 11, 28, 8));
      expect(liveLabel()).toContain('夜晚');
      expect(pagination()).toContain('1 /');
    } finally {
      clock.mockRestore();
    }
  });

  it('updates collection links and seasonal set progress on rollover', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 1, 28).getTime());
    await render(React.createElement(CreatureWorkbenchModal, { open: true, onClose, initialCreatureId: '41059' }));
    const progress = () => dom.document.body.elements('span')
      .find((el) => el.getAttribute('aria-label') === `${i18n.t('handbook.labels.owned')} 0/18`);
    expect(progress()).toBeDefined();
    expect(buttons().some((el) => text(el).includes('红钻吸鳅'))).toBe(false);
    clock.mockReturnValue(new Date(2026, 2, 1).getTime());
    await React.act(async () => { dom.document.dispatchEvent(new WorkbenchEvent('visibilitychange')); });
    expect(buttons().some((el) => text(el).includes('红钻吸鳅'))).toBe(true);
    expect(progress()).toBeDefined();
  });

  it('updates the pool summary, paged layouts and original album slots together', { timeout: 20_000 }, async () => {
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 0, 15).getTime());
    await render(React.createElement(CreatureWorkbenchModal, { open: true, onClose, variant: 'page' }));
    const body = dom.document.body;
    expect(body.textContent).toContain(i18n.t('handbook.poolSummary', { total: 255, missing: 255, rare: 68, avgPrice: 75 }));
    expect(body.elements('article')).toHaveLength(36);
    expect(pagination()).toContain('1 / 8');
    for (let i = 1; i < 8; i++) await click(button(i18n.t('handbook.next')));
    expect(pagination()).toContain('8 / 8');
    expect(body.elements('article')).toHaveLength(3);
    await view('list');
    expect(body.elements('article').filter((row) => row.getAttribute('data-creature-list-row'))).toHaveLength(3);
    await click(live());
    await clear();
    expect(pagination()).toContain('1 / 8');
    expect(body.textContent).not.toContain('当前季节：');
    expect(body.textContent).toContain('当前池子共 255 种');
    await view('creatureAlbum');
    expect(body.elements('nav')).toHaveLength(0);
    expect(body.elements('details')).toHaveLength(24);
    expect(body.elements('article')).toHaveLength(255);
    expect(body.textContent).not.toContain('红钻吸鳅');
    expect(button('13蛇仔鱼')).toBeDefined(); // slot 12 is rain-only
    expect(body.elements('details').find((group) => text(group).includes('蛇仔鱼'))?.textContent).toContain('0 / 18');
  });

  it('follows the server clock only while the current-time filter is selected', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 28, 7, 59)); // 15:59 CN
    const timer = vi.spyOn(window, 'setTimeout');
    const visibleTimes = () => new Set(dom.document.body.elements('article')
      .map((card) => creatureById.get(card.getAttribute('data-creature-card')!)?.time));
    try {
      await render(React.createElement(CreatureWorkbenchModal, { open: true, onClose, variant: 'page' }));
      expect(live().getAttribute('aria-pressed')).toBe('false');
      await click(live());
      expect(live().getAttribute('aria-pressed')).toBe('true');
      expect(visibleTimes()).toEqual(new Set(['day', 'all']));

      clock.mockReturnValue(Date.UTC(2026, 11, 28, 8));
      const tick = timer.mock.calls.find(([, delay]) => delay === 60_000)![0] as () => void;
      await React.act(async () => tick());
      expect(visibleTimes()).toEqual(new Set(['night', 'all']));
      expect(liveLabel()).toContain('夜晚');
      await click(live());
      expect(visibleTimes()).toEqual(new Set(['day', 'night', 'all']));
      await click(live());
      await clear();
      expect(live().getAttribute('aria-pressed')).toBe('false');
      expect(visibleTimes()).toEqual(new Set(['day', 'night', 'all']));
    } finally {
      clock.mockRestore();
      timer.mockRestore();
    }
  });

  it('switches layouts, marks collection progress and opens details from a game slot', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 0, 15).getTime());
    await render(React.createElement(CreatureWorkbenchModal, { open: true, onClose, variant: 'page' }));
    await click(buttons().find((b) => b.getAttribute('aria-label') === i18n.t('handbook.creatureAlbum'))!);
    expect(dom.document.body.elements('details')).toHaveLength(24);
    expect(dom.document.body.elements('nav')).toHaveLength(0);
    expect(button(i18n.t('handbook.albumDetailed')).getAttribute('aria-pressed')).toBe('true');
    const card = (id: string) => dom.document.body.elements('article').find((entry) => entry.getAttribute('data-creature-card') === id)!;
    expect(text(card('43070'))).toContain(`${i18n.t('handbook.labels.winter')} · ${i18n.t('handbook.labels.day')} · ${i18n.t('handbook.labels.snow')}`);
    expect(card('41009')).toBeUndefined();
    // One that lives on both planets says only what waters it is in.
    expect(text(card('41013'))).toContain(i18n.t('handbook.labels.lowlake'));
    expect(text(card('41013'))).not.toContain(i18n.t('handbook.whereShort.home'));
    expect(text(card('41104'))).toContain(i18n.t('handbook.whereShort.starsea'));
    // The background tells the quality, as in the game, and the icon names it; common ones are grey.
    const icon = (id: string) => card(id).elements('button').find((entry) => entry.getAttribute('data-collect-icon') !== null)!;
    const common = creatures.find((creature) => creature.rank === 1 && isCreatureAvailableInSeason(creature, 'winter'))!.id;
    expect(icon('41104').getAttribute('class')).toContain('mp-chip-gold');
    expect(icon('41104').getAttribute('aria-label')).toContain(i18n.t('handbook.labels.gold'));
    expect(icon(common).getAttribute('class')).not.toContain('mp-chip');
    expect(icon(common).getAttribute('aria-label')).toContain(i18n.t('handbook.labels.common'));
    // Only the part that narrows it down stands out.
    const limited = (id: string) => card(id).elements('span').filter((entry) => entry.getAttribute('data-creature-limited') !== null).map(text);
    expect(limited('43070')).toEqual([i18n.t('handbook.labels.winter'), `${i18n.t('handbook.labels.day')} · ${i18n.t('handbook.labels.snow')}`]);
    expect(limited('41104')).toEqual([]);
    expect(text(card('41104'))).toContain(`${i18n.t('handbook.labels.yearRound')} · ${i18n.t('handbook.labels.allDay')}`);
    expect(text(card('41104'))).toContain(i18n.t('handbook.coinsAmount', { price: 152 }));
    await click(buttons().find(entry => entry.getAttribute('data-facet') === 'category' && entry.getAttribute('data-value') === 'shore')!);
    expect(dom.document.body.elements('details')).toHaveLength(6);
    const first = dom.document.body.elements('details')[0];
    expect(text(first)).toContain('浪潮涌岸·沐雪');
    const mark = buttons().find((b) => b.getAttribute('aria-label')?.startsWith(`${i18n.t('handbook.markOwned')} · 拟海螯虾`))!;
    await click(mark);
    expect(mark.getAttribute('aria-pressed')).toBe('true');
    expect(text(first)).toContain('1 / 12');
    expect(text(card('43118'))).not.toContain(i18n.t('handbook.labels.missing'));
    await click(button(i18n.t('handbook.albumCompact')));
    expect(text(card('43118'))).not.toContain(i18n.t('handbook.coinsAmount', { price: 59 }));
    expect(text(first)).toContain('1 / 12');
    expect(button(/^09拟海螯虾/)).toBeDefined();
    await click(button(i18n.t('handbook.albumDetailed')));
    expect(text(card('43118'))).toContain(i18n.t('handbook.coinsAmount', { price: 59 }));
    await click(button(/^09拟海螯虾/));
    expect(button(new RegExp(i18n.t('handbook.planForCreature').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))).toBeDefined();
    await escape();
    await click(buttons().find((b) => b.getAttribute('aria-label') === i18n.t('handbook.grid'))!);
    expect(dom.document.body.elements('details')).toHaveLength(0);
    expect(dom.document.body.elements('article')).toHaveLength(36);
  });
});

describe('starsea creature progress', () => {
  it('counts only what the creature handbook can register, so every islet can be completed', async () => {
    const { caughtProgress } = await import('@/records/marks/creatureProgress');
    const { getIsletCreatureIds } = await import('@/catalog/handbookStarsea');
    const all = new Set([...creatureById.keys(), '42015', '42016']);
    for (const islet of islets) {
      const progress = caughtProgress(getIsletCreatureIds(islet), all);
      expect(progress.caught, islet.id).toBe(progress.count);
    }
    const byId = (id: string) => caughtProgress(getIsletCreatureIds(islets.find((islet) => islet.id === id)!), all);
    expect(byId('bluehole-cliffs')).toEqual({ caught: 10, count: 10 });
    expect(byId('duskshore')).toEqual({ caught: 0, count: 0 });
  });
});

describe('starsea bountiful chests', () => {
  const chestRow = () => dom.document.body.elements('div').find((entry) => entry.getAttribute('data-islet-chest'));
  const filter = () => buttons().find((entry) => entry.getAttribute('data-islet-chest-filter') !== null);
  const cards = () => dom.document.body.elements('article').map((entry) => entry.getAttribute('data-starsea-card')).filter(Boolean);
  const page = (props = {}) => React.createElement(StarseaWorkbenchModal, { open: true, onClose, variant: 'page', ...props });

  it.each(['page', 'modal'] as const)('shows one visit total for encounters and keeps distinct filtered totals in the %s', async variant => {
    const encounters = islets.filter(item => !item.region);
    const first = encounters[0];
    marksHost.mark('islet', [first.id]);
    await render(page({ variant }));
    await click(button(new RegExp(i18n.t('handbook.encounters'))));
    const visits = () => dom.document.body.textContent.match(/去过 \d+\/\d+/g);
    const total = `去过 1/${encounters.length}`;
    expect(visits()).toEqual([total]);
    const input = searchInput(i18n.t('handbook.search'));
    await React.act(async () => input.input(first.names['zh-CN']));
    expect(visits()).toEqual([total, '去过 1/1']);
    await React.act(async () => input.input(''));
    expect(visits()).toEqual([total]);
  });

  it('are kept apart from visits', async () => {
    await render(page({ initialIsletId: 'heartsea' }));
    expect(chestRow()!.getAttribute('data-islet-chest')).toBe('unopened');
    await click(chestRow()!.elements('button')[0]);
    expect(chestRow()!.getAttribute('data-islet-chest')).toBe('opened');
    expect([marksHost.marked('chest'), marksHost.marked('islet')]).toEqual([['heartsea'], []]);
  });

  it('are not offered on islets without one', async () => {
    const { chestIsletIds } = await import('@/catalog/handbookStarsea');
    expect(chestIsletIds.size).toBe(35);
    for (const id of ['boardwalk-maze-luca', 'insect-chorus']) {
      await render(page({ key: id, initialIsletId: id }));
      expect(chestRow(), id).toBeUndefined();
    }
    expect(filter()).toBeUndefined();
  });

  it('filter the islets to those not opened yet', async () => {
    const { filterIslets } = await import('@/catalog/handbookStarsea');
    marksHost.mark('chest', ['lakeheart']);
    await render(page({ initialIsletId: 'lakeheart' }));
    await click(buttons().find((entry) => text(entry) === '网格' || entry.getAttribute('aria-label') === '网格')!);
    expect(cards()).toHaveLength(filterIslets('hexia-h84', '').length);
    await click(filter()!);
    expect(cards()).toHaveLength(filterIslets('hexia-h84', '').length - 2);
    expect(cards()).not.toContain('lakeheart');
    expect(cards()).not.toContain('boardwalk-maze-luca');
  });
});

describe('neighbor gift tags', () => {
  it('opens the full item list from every tag card', async () => {
    await render(React.createElement(NeighborWorkbenchModal, { open: true, onClose, initialNeighborId: 'manna' }));
    const tagButtons = buttons().filter((entry) => entry.getAttribute('data-gift-tag'));
    expect(tagButtons.map((entry) => entry.getAttribute('data-gift-tag'))).toEqual(['黑色', '白色', '含水果', '拖鞋', '辣椒']);
    expect(tagButtons[2].textContent).toContain(i18n.t('handbook.giftTagRecipe', { count: 36 }));

    // Every card has examples, also where the neighbor data gives few or none; the row hides what does not fit.
    const samples = (entry: WorkbenchElement) => entry.elements('span').filter((span) => span.getAttribute('data-gift-tag-samples') !== null)
      .flatMap((row) => row.elements('span')).filter((span) => span.getAttribute('data-mp-tooltip') !== null).length;
    const card = (entry: WorkbenchElement) => dom.document.body.elements('div')
      .find((element) => element.getAttribute('data-gift-tag-card') === entry.getAttribute('data-gift-tag')) as WorkbenchElement;
    expect(tagButtons.map(card).map(samples)).toEqual([24, 24, 24, 7, 9]);

    await click(tagButtons[3]);
    const peek = dom.document.body.elements('div').find((entry) => entry.getAttribute('data-gift-tag-peek') === '拖鞋');
    expect(peek).toBeDefined();
    expect(text(peek!)).toContain('眠月拖鞋');
    const source = peek!.elements('p').find((entry) => entry.getAttribute('data-gift-tag-source'));
    expect(source?.getAttribute('data-gift-tag-source')).toBe('wiki');
    // The card and the list it opens give the same number.
    const shown = String(peek!.elements('li').length);
    expect(text(source!)).toContain(shown);
    expect(tagButtons[3].textContent).toContain(i18n.t('handbook.itemCount', { count: Number(shown) }));

    await escape();
    expect(dom.document.body.elements('div').some((entry) => entry.getAttribute('data-gift-tag-peek'))).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('returns to the same gift tag after opening its list from a sample', async () => {
    await render(React.createElement(NeighborWorkbenchModal, { open: true, onClose, initialNeighborId: 'manna' }));
    const card = dom.document.body.elements('div').find((entry) => entry.getAttribute('data-gift-tag-card') === '拖鞋')!;
    const title = card.elements('button').find((button) => button.getAttribute('data-gift-tag') === '拖鞋')!;
    const samples = card.elements('span').find((span) => span.getAttribute('data-gift-tag-samples') !== null)!;
    await click(samples);
    const peek = dom.document.body.elements('div').find((entry) => entry.getAttribute('data-gift-tag-peek') === '拖鞋');
    expect(peek?.getAttribute('data-mp-expand')).toBe('surface');
    await escape();
    expect(dom.document.activeElement).toBe(title);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('names every item in the current language, falling back to the market names', async () => {
    setLanguage('en-US');
    await render(React.createElement(NeighborWorkbenchModal, { open: true, onClose, initialNeighborId: 'manna' }));
    await click(buttons().find((entry) => entry.getAttribute('data-gift-tag') === '拖鞋')!);
    const peek = dom.document.body.elements('div').find((entry) => entry.getAttribute('data-gift-tag-peek') === '拖鞋')!;
    const names = peek.elements('li').map(text);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => /\p{Script=Han}/u.test(name))).toEqual([]);
  });
});

describe('crop codex batches', () => {
  const forms = () => buttons().find((entry) => entry.getAttribute('data-crop-forms-toggle') !== null)!;
  const batch = (name: string) => buttons().find((entry) => entry.getAttribute('data-progress-batch') === name)!;

  it('expires the old clear when leaving an account and starts a fresh undo on return', async () => {
    const first = marksHost.inUse();
    const other = 'CN:500000002';
    marksHost.mark('crop', [CROP_CATALOG[0].fruits[0].id]);
    marksHost.mark('crop', [CROP_CATALOG[1].fruits[0].id], { account: other });
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook', variant: 'page' }));
    await click(fruitProgress());
    await rightClick(wholeBook());
    expect(wholeBook().getAttribute('data-batch-action')).toBe('undo');
    await React.act(async () => showAccount(other));
    expect(wholeBook()).toBeUndefined();
    await click(fruitProgress());
    expect(wholeBook().getAttribute('data-batch-action')).toBe('select');
    expect(marksHost.marked('crop', first)).toEqual([]);
    expect(marksHost.marked('crop', other)).toEqual([String(CROP_CATALOG[1].fruits[0].id)]);
    await React.act(async () => showAccount(first));
    await click(fruitProgress());
    expect(wholeBook().getAttribute('data-batch-action')).toBe('select');
    expect(marksHost.marked('crop', first)).toEqual([]);
    await click(wholeBook());
    expect(wholeBook().getAttribute('data-batch-action')).toBe('undo');
    await click(wholeBook());
    expect(marksHost.marked('crop', first)).toEqual([]);
    expect(marksHost.asked.map(({ account }) => account)).toEqual([first, first, first]);
  });

  it('disables form batches and keeps the progress dialog unavailable without a readable account', async () => {
    marksHost.unreadable = 'unavailable';
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook' }));
    expect(fruitProgress()).toBeUndefined();
    expect(wholeBook()).toBeUndefined();
    await click(forms());
    const group = batch(CROP_CATALOG[0].name);
    expect(group.getAttribute('disabled')).not.toBeNull();
    await click(group);
    await rightClick(group);
    expect(marksHost.asked).toHaveLength(0);
  });

  it('undoes only the newly selected forms from the same crop button', async () => {
    const [crop, other] = CROP_CATALOG;
    const sticky = [crop.fruits[0].id, other.fruits[0].id];
    marksHost.mark('crop', sticky);
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook' }));
    await click(forms());
    const action = batch(crop.name);
    expect(action.getAttribute('data-batch-action')).toBe('select');
    await click(action);
    expect(batch(crop.name)).toBe(action);
    expect(action.getAttribute('data-batch-action')).toBe('undo');
    expect(text(action)).toBe(i18n.t('handbook.batchUndo'));
    expect(action.getAttribute('aria-label')).toContain(i18n.t('handbook.undoSelection'));
    expect(new Set(marksHost.marked('crop'))).toEqual(new Set([...crop.fruits.map((fruit) => String(fruit.id)), String(sticky[1])]));
    await click(action);
    expect(new Set(marksHost.marked('crop'))).toEqual(new Set(sticky.map(String)));
    expect(batch(crop.name).getAttribute('data-batch-action')).toBe('select');
    expect(marksHost.asked).toHaveLength(2);
  });

  it('keeps a full crop on left click, clears only that crop on right click and undoes in place', async () => {
    const [crop, other] = CROP_CATALOG;
    const ids = crop.fruits.map((fruit) => fruit.id);
    const initial = [...ids, other.fruits[0].id];
    marksHost.mark('crop', initial);
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook', variant: 'page' }));
    await click(forms());
    const action = batch(crop.name);
    expect(action.getAttribute('data-batch-action')).toBe('select');
    await click(action);
    expect(marksHost.asked).toHaveLength(0);
    await rightClick(action);
    expect(marksHost.marked('crop')).toEqual([String(other.fruits[0].id)]);
    expect(batch(crop.name)).toBe(action);
    expect(action.getAttribute('data-batch-action')).toBe('undo');
    await rightClick(action);
    expect(new Set(marksHost.marked('crop'))).toEqual(new Set(initial.map(String)));
  });

  it('keeps the radiant count current and restores the exact set after clearing the whole book', async () => {
    const initial = [CROP_CATALOG[0].mutants[0].fruitId, CROP_CATALOG[1].fruits[0].id];
    marksHost.mark('crop', initial);
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook', variant: 'page' }));
    const summary = () => dom.document.body.elements().find((entry) => entry.getAttribute('data-testid') === 'handbook-progress')!;
    const radiantTotal = CROP_CATALOG.reduce((n, crop) => n + crop.mutants.length, 0);
    const count = (radiantOwned: number) => i18n.t('cropWorkbench.codexSub', { radiantOwned, radiantTotal });
    expect(wholeBook()).toBeUndefined();
    expect(dom.document.body.textContent).not.toContain(count(1));
    await click(fruitProgress());
    expect(text(summary())).toContain(count(1));
    const action = wholeBook();
    expect(marksHost.asked).toHaveLength(0);
    await rightClick(action);
    expect(wholeBook()).toBe(action);
    expect(action.getAttribute('data-batch-action')).toBe('undo');
    expect(action.getAttribute('aria-label')).toContain(i18n.t('handbook.undoClear'));
    expect(summary().elements('button').some((entry) => entry.getAttribute('data-progress-undo') !== null)).toBe(false);
    expect(text(summary())).toContain(count(0));
    expect(marksHost.marked('crop')).toHaveLength(0);
    await click(action);
    expect(new Set(marksHost.marked('crop'))).toEqual(new Set(initial.map(String)));
    expect(text(summary())).toContain(count(1));
    expect(action.getAttribute('data-batch-action')).toBe('select');
  });
});
