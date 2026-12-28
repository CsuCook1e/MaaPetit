import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CookingWorkbenchModal } from '@/components/CookingWorkbenchModal';
import { CropWorkbenchModal, type CropWorkbenchTab } from '@/components/CropWorkbenchModal';
import * as hostClient from '@/services/hostClient';
import { FlowerWorkbenchModal } from '@/components/FlowerWorkbenchModal';
import { CreatureWorkbenchModal } from '@/components/CreatureWorkbenchModal';
import { NeighborWorkbenchModal } from '@/components/NeighborWorkbenchModal';
import { StarseaWorkbenchModal } from '@/components/StarseaWorkbenchModal';
import { islets } from '@/utils/handbookStarsea';
import { CUISINE_RECIPES } from '@/utils/cuisineRecipes';
import { MAX_FERTILIZER_INPUT_ITEMS } from '@/utils/cropPlanting';
import { giftReactions } from '@/utils/cookingNeighborGifts';
import { creatureById } from '@/utils/handbookCreatures';
import { CROP_CATALOG } from '@/utils/cropPlantingData';
import i18n, { setLanguage } from '@/i18n';
import { makeWorkbenchDom, WorkbenchEvent, type WorkbenchElement } from './stubs/workbenchDom';

vi.mock('@/components/handbook/HandbookItemIcon', () => ({ HandbookItemIcon: () => null }));

const BACK = '返回列表';
let dom: ReturnType<typeof makeWorkbenchDom>;
let root: Root;
let onClose: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  setLanguage('zh-CN');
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

function button(match: string | RegExp) {
  const target = buttons().find((entry) => typeof match === 'string' ? text(entry) === match : match.test(text(entry)));
  expect(target, `button ${match}`).toBeDefined();
  return target!;
}

async function click(target: WorkbenchElement) {
  await React.act(async () => target.click());
  dom.flushFrames();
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
    for (const label of [
      i18n.t('cookingWorkbench.category'),
    ]) {
      const element = dom.document.body.elements('span').find((entry) => text(entry) === label);
      expect(element, label).toBeDefined();
      let current: WorkbenchElement | null = element!;
      while (current && !/(^| )(mp-pill-neutral|text-(accent|on-accent|text-\w+))( |$)/.test(current.className)) {
        current = current.parentNode as WorkbenchElement | null;
      }
      expect(current?.className, label).toMatch(/(^| )(mp-pill-neutral|text-text-(primary|secondary))( |$)/);
    }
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
    let saved = JSON.stringify({ 'moon_rose:pink': 3 });
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => (key === 'maapetit-flower-inventory-v1' ? saved : null),
      setItem: () => {},
      removeItem: () => {},
    });
    const clear = () => buttons().some((entry) => entry.getAttribute('data-flower-stock-clear') !== null);
    await render(React.createElement(FlowerWorkbenchModal, { open: true, onClose }));
    expect(clear()).toBe(false);
    await React.act(async () => root.unmount());
    const { createRoot } = await import('react-dom/client');
    root = createRoot(dom.document.body.appendChild(dom.document.createElement('div')) as unknown as HTMLElement);
    saved = JSON.stringify({ 'moon_rose:pink': 3, 'moon_rose:mauve': 2 });
    await render(React.createElement(FlowerWorkbenchModal, { open: true, onClose }));
    expect(clear()).toBe(true);
  });

  it('fills a flower\'s stock on its card and counts it as collected', async () => {
    await render(React.createElement(FlowerWorkbenchModal, { open: true, onClose }));
    const card = () => dom.document.body.elements('article').find((entry) => entry.getAttribute('data-flower-card') === 'mauve')!;
    const toggle = () => card().elements('button').find((entry) => entry.getAttribute('data-flower-collected') !== null)!;
    const chip = () => card().elements('button').find((entry) => entry.getAttribute('data-flower-stock') !== null)!;
    expect([toggle().getAttribute('aria-pressed'), chip().getAttribute('data-flower-stock')]).toEqual(['false', '0']);
    await click(chip());
    const input = card().elements('input').find((entry) => entry.getAttribute('data-flower-stock-input') !== null)!;
    expect(input).toBeDefined();
    await React.act(async () => {
      input.input('3');
      input.dispatchEvent(new WorkbenchEvent('keydown', 'Enter'));
    });
    dom.flushFrames();
    expect([toggle().getAttribute('aria-pressed'), text(chip())]).toEqual(['true', '×3']);
    // The icon toggles the collection on its own; the stock stays.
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
    expect(onSearchAggregator).toHaveBeenCalledWith('粉月季种子');
    // The button replaces the 「格连商店」 caption on the card.
    expect(card.textContent).not.toContain('格连商店');
  });

  it.each([
    ['crop', () => React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook' }), 'markPlanted', null],
    ['neighbor', () => React.createElement(NeighborWorkbenchModal, { open: true, onClose }), 'markMet', null],
    ['creature', () => React.createElement(CreatureWorkbenchModal, { open: true, onClose }), 'markOwned', null],
    ['creature page', () => React.createElement(CreatureWorkbenchModal, { open: true, onClose, variant: 'page' }), 'markOwned', null],
    ['starsea', () => React.createElement(StarseaWorkbenchModal, { open: true, onClose }), 'markVisited', 'grid'],
    ['starsea list', () => React.createElement(StarseaWorkbenchModal, { open: true, onClose }), 'markVisited', 'list'],
    ['starsea page', () => React.createElement(StarseaWorkbenchModal, { open: true, onClose, variant: 'page' }), 'markVisited', 'grid'],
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
    const hint = dom.document.body.elements('p').find((entry) => entry.getAttribute('data-collect-icon-hint') !== null);
    expect(hint).toBeDefined();
    // The line sits above the cards, not in the first cell of their grid: what holds the card
    // next to it holds every card.
    let holder: WorkbenchElement = icon();
    while (holder.parentNode !== hint!.parentNode) holder = holder.parentNode as WorkbenchElement;
    expect(holder.elements('button').filter((entry) => entry.getAttribute('data-collect-icon') !== null).length).toBeGreaterThan(1);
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

  it('folds the fruit index and level roadmap into the crop page', async () => {
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook' }));
    // No separate index tab any more: its progress, forms and level roadmap sit above the cards.
    expect(buttons().some((entry) => text(entry) === i18n.t('cropWorkbench.tabCodex'))).toBe(true);
    const toggle = (attr: string) => buttons().find((entry) => entry.getAttribute(attr) !== null)!;
    const section = (attr: string) => dom.document.body.elements('div').find((entry) => entry.getAttribute(attr) !== null);
    expect(section('data-crop-forms')).toBeUndefined();
    await click(toggle('data-crop-forms-toggle'));
    expect(section('data-crop-forms')?.textContent).toContain(i18n.t('cropWorkbench.selectAllCrop'));
    await click(toggle('data-crop-levels-toggle'));
    expect(section('data-crop-forms')).toBeUndefined();
    expect(section('data-crop-levels')?.textContent).toContain('Lv.12');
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
    ['creature', () => React.createElement(CreatureWorkbenchModal, { open: true, onClose, initialCreatureId: '41009' })],
    ['starsea', () => React.createElement(StarseaWorkbenchModal, { open: true, onClose, initialIsletId: 'insect-chorus' })],
  ] as const)('removes the back button from the %s list', async (_name, element) => {
    await render(element());
    expectBackCount(1);
    await escape();
    expectBackCount(0);
    expect(onClose).not.toHaveBeenCalled();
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
    const query = vi.spyOn(hostClient, 'query')
      .mockResolvedValueOnce(batch)
      .mockResolvedValueOnce({ ...batch, hostNow: batch.dueAt })
      .mockResolvedValueOnce({ ...batch, hostNow: batch.dueAt, handled: true });
    try {
      await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'fertilizer' }));
      expect(dom.document.body.textContent).toContain('00:01:00');
      await React.act(async () => { window.dispatchEvent(new Event('focus')); });
      expect(dom.document.body.textContent).toContain('00:00:00');
      expect(button('取消计时')).toBeDefined();
      await React.act(async () => { window.dispatchEvent(new Event('focus')); });
      expect(button('清除记录')).toBeDefined();
    } finally {
      query.mockRestore();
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
    const ownedKey = 'maapetit-crop-owned-v1';
    const storage = new Map([[ownedKey, '[30215]']]);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: vi.fn((key: string, value: string) => { storage.set(key, value); })
        .mockImplementationOnce(() => { throw new Error('Storage unavailable'); }),
    });
    const clear = () => buttons().find(entry => entry.getAttribute('data-crop-codex-clear') !== null)!;
    return { ownedKey, storage, clear };
  }

  it('keeps clear disabled if saving an unchecked last fruit fails without a confirmed clear', async () => {
    const { ownedKey, storage, clear } = failFirstCodexSave();
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook' }));
    const wheat = () => buttons().find(entry =>
      entry.getAttribute('aria-label') === `${i18n.t('handbook.markPlanted')} · 小麦`)!;
    expect(wheat().getAttribute('aria-pressed')).toBe('true');
    expect(clear().getAttribute('disabled')).toBeNull();
    await click(wheat());
    expect(wheat().getAttribute('aria-pressed')).toBe('false');
    expect(dom.document.body.textContent).toContain(i18n.t('common.workbenchSaveFailed'));
    expect(storage.get(ownedKey)).toBe('[30215]');
    expect(clear().getAttribute('disabled')).not.toBeNull();
  });

  it('retries clearing the fruit index after a failed save', async () => {
    const { ownedKey, storage, clear } = failFirstCodexSave();
    const dialog = () => dom.document.body.elements('div').find(entry =>
      entry.getAttribute('role') === 'dialog' && text(entry).startsWith(i18n.t('cropWorkbench.codexClear')));
    const warning = i18n.t('common.workbenchSaveFailed');
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook' }));

    await click(clear());
    expect(text(dialog()!)).toContain(i18n.t('cropWorkbench.codexClearConfirm', { count: 1 }));
    await click(dialog()!.elements('button').find(entry => text(entry) === i18n.t('cropWorkbench.codexClear'))!);
    expect(dialog()).toBeUndefined();
    expect(storage.get(ownedKey)).toBe('[30215]');
    expect(dom.document.body.textContent).toContain(warning);
    expect(clear().getAttribute('disabled')).toBeNull();

    await click(clear());
    expect(dialog()).toBeUndefined();
    expect(storage.get(ownedKey)).toBe('[]');
    expect(dom.document.body.textContent).not.toContain(warning);
    expect(clear().getAttribute('disabled')).not.toBeNull();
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
    await click(button(`${ingredient} ×`));
    expect(cards()).toHaveLength(165);
  });
});

describe('cooking handbook filter by neighbor', () => {
  it('shows the dishes a neighbor reacts to, split by reaction, and clears back to all recipes', { timeout: 20_000 }, async () => {
    await render(React.createElement(CookingWorkbenchModal, { open: true, onClose }));
    const cards = () => dom.document.body.elements('article');
    const toggle = dom.document.body.elements('button').find((entry) => entry.getAttribute('data-cooking-filters-toggle') !== null)!;
    await click(toggle);
    const option = dom.document.body.elements('button').find((entry) => entry.getAttribute('data-neighbor-option') === 'harpeno')!;
    const any = CUISINE_RECIPES.filter((recipe) => giftReactions(recipe, 'harpeno').length > 0).length;
    expect(text(option)).toContain(String(any));
    await click(option);
    expect(cards()).toHaveLength(any);
    await click(button(new RegExp(`^${i18n.t('handbook.love')}\\s*1$`)));
    expect(cards().map(text)).toEqual([expect.stringContaining('卡拉红汁炖肉')]);
    await click(option);
    expect(cards()).toHaveLength(165);
  });
});

describe('starsea creature references', () => {
  const creatureSection = () => dom.document.body.elements('section').find((section) =>
    section.elements('h3').some((heading) => text(heading) === i18n.t('handbook.isletCreatures')))!;

  it('shows which creatures on an islet are caught, from the creature record', async () => {
    const islet = islets.find((entry) => entry.creatures.fish.length > 1)!;
    const [first] = islet.creatures.fish.map(String);
    const stored = new Map([['maapetit-creature-owned-v1', JSON.stringify([first])]]);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    });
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
    expect(stored.get('maapetit-creature-owned-v1')).toBe(JSON.stringify([first]));
  });

  it('keeps the list\'s creatures column to the numbers, with the wording as its tooltip', async () => {
    const islet = islets.find((entry) => entry.creatures.fish.length > 1)!;
    const [first] = islet.creatures.fish.map(String);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => (key === 'maapetit-creature-owned-v1' ? JSON.stringify([first]) : null),
      setItem: () => {},
      removeItem: () => {},
    });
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
  it('plans co-occurring bycatch from creature detail and pins plans in modal variant', async () => {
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
    expect(button(new RegExp(`^${i18n.t('handbook.labels.hexia')}`))).toBeDefined();
    await click(button(i18n.t('handbook.resetFilters')));
    expect(button(new RegExp(`^${i18n.t('handbook.labels.allAreas')}`))).toBeDefined();
    await click(button(new RegExp(`^${i18n.t('handbook.creaturePlannerTab')}`)));
    const preservedArea = buttons().find(
      (entry) => entry.getAttribute('aria-pressed') !== null && text(entry).includes(i18n.t('handbook.labels.hexia')),
    );
    expect(preservedArea?.getAttribute('aria-pressed')).toBe('true');

    expect(errors.mock.calls.flat().join(' ')).not.toContain('same key');
  });
});

describe('creature album layout', () => {
  it('follows the server clock only while the current-time filter is selected', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 28, 7, 59)); // 15:59 CN
    const timer = vi.spyOn(window, 'setInterval');
    const current = () => button(/^当前时段可遇/);
    const visibleTimes = () => new Set(dom.document.body.elements('article')
      .map((card) => creatureById.get(card.getAttribute('data-creature-card')!)?.time));
    try {
      await render(React.createElement(CreatureWorkbenchModal, { open: true, onClose, variant: 'page' }));
      expect(current().getAttribute('aria-pressed')).toBe('false');
      await click(current());
      expect(current().getAttribute('aria-pressed')).toBe('true');
      expect(visibleTimes()).toEqual(new Set(['day', 'all']));

      clock.mockReturnValue(Date.UTC(2026, 11, 28, 8));
      const tick = timer.mock.calls.find(([, delay]) => delay === 60_000)![0] as () => void;
      await React.act(async () => tick());
      expect(visibleTimes()).toEqual(new Set(['night', 'all']));
      expect(text(current())).toContain('夜晚');
      await click(current());
      expect(visibleTimes()).toEqual(new Set(['day', 'night', 'all']));
      await click(current());
      await click(button(i18n.t('handbook.resetFilters')));
      expect(current().getAttribute('aria-pressed')).toBe('false');
      expect(visibleTimes()).toEqual(new Set(['day', 'night', 'all']));
    } finally {
      clock.mockRestore();
      timer.mockRestore();
    }
  });

  it('switches layouts, marks collection progress and opens details from a game slot', async () => {
    await render(React.createElement(CreatureWorkbenchModal, { open: true, onClose, variant: 'page' }));
    await click(buttons().find((b) => b.getAttribute('aria-label') === i18n.t('handbook.creatureAlbum'))!);
    expect(dom.document.body.elements('details')).toHaveLength(27);
    expect(dom.document.body.elements('nav')).toHaveLength(0);
    expect(button(i18n.t('handbook.albumDetailed')).getAttribute('aria-pressed')).toBe('true');
    const card = (id: string) => dom.document.body.elements('article').find((entry) => entry.getAttribute('data-creature-card') === id)!;
    expect(text(card('43070'))).toContain(`${i18n.t('handbook.labels.winter')} · ${i18n.t('handbook.labels.day')} · ${i18n.t('handbook.labels.snow')}`);
    expect(text(card('41009'))).toContain(`${i18n.t('handbook.whereShort.home')} · ${i18n.t('handbook.labels.lowlake')}`);
    expect(text(card('41104'))).toContain(i18n.t('handbook.labels.gold'));
    expect(text(card('41104'))).toContain(`${i18n.t('handbook.labels.yearRound')} · ${i18n.t('handbook.labels.allDay')}`);
    expect(text(card('41104'))).toContain(i18n.t('handbook.coinsAmount', { price: 152 }));
    await click(button(i18n.t('album.star')));
    expect(dom.document.body.elements('details')).toHaveLength(7);
    const first = dom.document.body.elements('details')[0];
    expect(text(first)).toContain('浪潮涌岸·沐雪');
    const mark = buttons().find((b) => b.getAttribute('aria-label') === `${i18n.t('handbook.markOwned')} · 拟海螯虾`)!;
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
    const { caughtProgress } = await import('@/components/StarseaWorkbenchModal');
    const { getIsletCreatureIds } = await import('@/utils/handbookStarsea');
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
  const KEY = 'maapetit-starsea-chest-v1';
  let values: Map<string, string>;
  beforeEach(() => {
    values = new Map();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
  });
  const chestRow = () => dom.document.body.elements('div').find((entry) => entry.getAttribute('data-islet-chest'));
  const filter = () => buttons().find((entry) => entry.getAttribute('data-islet-chest-filter') !== null);
  const cards = () => dom.document.body.elements('article').map((entry) => entry.getAttribute('data-starsea-card')).filter(Boolean);
  const page = (props = {}) => React.createElement(StarseaWorkbenchModal, { open: true, onClose, variant: 'page', ...props });

  it('are kept apart from visits', async () => {
    await render(page({ initialIsletId: 'heartsea' }));
    expect(chestRow()!.getAttribute('data-islet-chest')).toBe('unopened');
    await click(chestRow()!.elements('button')[0]);
    expect(chestRow()!.getAttribute('data-islet-chest')).toBe('opened');
    expect(JSON.parse(values.get(KEY)!)).toEqual(['heartsea']);
    expect(JSON.parse(values.get('maapetit-starsea-visited-v1') ?? '[]')).toEqual([]);
  });

  it('are not offered on islets without one', async () => {
    const { chestIsletIds } = await import('@/utils/handbookStarsea');
    expect(chestIsletIds.size).toBe(35);
    for (const id of ['boardwalk-maze-luca', 'insect-chorus']) {
      await render(page({ key: id, initialIsletId: id }));
      expect(chestRow(), id).toBeUndefined();
    }
    expect(filter()).toBeUndefined();
  });

  it('filter the islets to those not opened yet', async () => {
    const { filterIslets } = await import('@/utils/handbookStarsea');
    values.set(KEY, JSON.stringify(['lakeheart']));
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
    // The data gives no count for this one, and that is not zero.
    expect(tagButtons[2].textContent).not.toMatch(/\d/);

    await click(tagButtons[3]);
    const peek = dom.document.body.elements('div').find((entry) => entry.getAttribute('data-gift-tag-peek') === '拖鞋');
    expect(peek).toBeDefined();
    expect(text(peek!)).toContain('简单人字拖');
    const source = peek!.elements('p').find((entry) => entry.getAttribute('data-gift-tag-source'));
    expect(source?.getAttribute('data-gift-tag-source')).toBe('wiki');
    expect(text(source!)).toContain('15');

    await escape();
    expect(dom.document.body.elements('div').some((entry) => entry.getAttribute('data-gift-tag-peek'))).toBe(false);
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

describe('crop codex clear', () => {
  it('asks before clearing every form of every crop, and cancel keeps the progress', async () => {
    const values = new Map<string, string>([['maapetit-crop-owned-v1', JSON.stringify([CROP_CATALOG[0].fruits[0].id, CROP_CATALOG[1].fruits[0].id])]]);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
    await render(React.createElement(CropWorkbenchModal, { open: true, onClose, initialTab: 'handbook' }));
    const clear = () => buttons().find((entry) => entry.getAttribute('data-crop-codex-clear') !== null)!;
    const dialog = () => dom.document.body.elements('div').find((entry) =>
      entry.getAttribute('role') === 'dialog' && text(entry).startsWith(i18n.t('cropWorkbench.codexClear')));
    await click(clear());
    expect(text(dialog()!)).toContain(i18n.t('cropWorkbench.codexClearConfirm', { count: 2 }));
    await click(dialog()!.elements('button').find((entry) => text(entry) === i18n.t('common.cancel'))!);
    expect(dialog()).toBeUndefined();
    expect(clear().getAttribute('disabled')).toBeNull(); // nothing cleared
    await click(clear());
    await click(dialog()!.elements('button').find((entry) => text(entry) === i18n.t('cropWorkbench.codexClear'))!);
    expect(clear().getAttribute('disabled')).not.toBeNull();
  });
});
