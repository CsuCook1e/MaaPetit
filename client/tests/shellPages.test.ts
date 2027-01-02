import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DesktopAppShell } from '@/components/shell/DesktopAppShell';
import { usePageMemory } from '@/components/shell/pageMemory';
import { PAGES, type MenuPage, type Page, type PageView } from '@/components/shell/pages';
import { ShellProvider, useShell, type ShellContextValue } from '@/components/shell/ShellContext';
import { PageHeader } from '@/components/ui/PageFrame';
import i18n, { getSupportedLanguages, setLanguage } from '@/i18n';
import { useAppStore } from '@/stores/appStore';
import { makeWorkbenchDom, type WorkbenchElement } from './stubs/workbenchDom';

/**
 * The shell as the player meets it: which pages the side bar offers where, what a click shows, what is still there after a look at
 * another page, and where "back" leads. The pages themselves are stand-ins with a button for each link that they were given.
 */
const { standIn, nothing, mounted, parts } = await vi.hoisted(async () => {
  const { createElement: h, useEffect, useRef, useState } = await import('react');
  const mounted: string[] = [];
  /** Set below, when the modules around it have their stand-ins */
  const parts = { PageHeader: (_: { title: string }) => null as React.ReactNode };
  /** What each link of the pages is clicked with here */
  const LINKS: Record<string, unknown[]> = {
    onJumpToFlower: ['rose', 'red'], onJumpToRecipe: ['apple-pie'], onJumpToNeighbor: ['manna'],
    onJumpToCreature: ['41009'], onJumpToStarsea: ['insect-chorus', '41009'], onSearchAggregator: ['wheat'], onClose: [],
  };
  const TARGETS = ['target', 'initialTab', 'initialTarget', 'initialRecipeId', 'initialNeighborId', 'initialCreatureId', 'initialIsletId', 'initialHighlightCreatureId'];
  function standIn(name: string, hidesItself = true) {
    return function StandIn(props: Record<string, unknown>) {
      const { open = true, jumpSeq = 0 } = props as { open?: boolean; jumpSeq?: number };
      const [clicks, setClicks] = useState(0);
      useEffect(() => { mounted.push(name); }, []);
      // As in every page: a jump is followed once, when the page is on screen
      const [followed, setFollowed] = useState<object[]>([]);
      const last = useRef(0);
      useEffect(() => {
        if (!open || jumpSeq === 0 || jumpSeq === last.current) return;
        last.current = jumpSeq;
        setFollowed((all) => [...all, Object.fromEntries(TARGETS.filter((key) => props[key] != null).map((key) => [key, props[key]]))]);
      }, [open, jumpSeq]);
      if (!open && hidesItself) return null;
      return h('section', { 'data-page': name, 'data-followed': JSON.stringify(followed) },
        h(parts.PageHeader, { title: name }),
        h('button', { 'data-clicks': clicks, onClick: () => setClicks((count) => count + 1) }),
        Object.entries(LINKS).filter(([link]) => props[link]).map(([link, sample]) => h('button', {
          key: link, 'data-link': link, onClick: () => (props[link] as (...values: unknown[]) => void)(...sample),
        })));
    };
  }
  return { standIn, nothing: () => null, mounted, parts };
});

vi.mock('@/features/tasks/TasksPage', () => ({ TasksPage: standIn('main') }));
vi.mock('@/features/crops/CropWorkbenchModal', () => ({ CropWorkbenchModal: standIn('crop') }));
vi.mock('@/features/flowers/FlowerWorkbenchModal', () => ({ FlowerWorkbenchModal: standIn('flower') }));
vi.mock('@/features/cooking/CookingWorkbenchModal', () => ({ CookingWorkbenchModal: standIn('cooking') }));
vi.mock('@/features/neighbors/NeighborWorkbenchModal', () => ({ NeighborWorkbenchModal: standIn('neighbor') }));
vi.mock('@/features/creatures/CreatureWorkbenchModal', () => ({ CreatureWorkbenchModal: standIn('creature') }));
vi.mock('@/features/furniture-clothing/FurnitureWorkbenchModal', () => ({ FurnitureWorkbenchModal: standIn('furniture') }));
vi.mock('@/features/furniture-clothing/ClothingWorkbenchModal', () => ({ ClothingWorkbenchModal: standIn('clothing') }));
vi.mock('@/features/starsea/StarseaWorkbenchModal', () => ({ StarseaWorkbenchModal: standIn('starsea') }));
vi.mock('@/features/aggregator/AggregatorPage', () => ({ AggregatorRoute: standIn('aggregator') }));
vi.mock('@/features/assist/ResidentAssistModal', () => ({ ResidentAssistModal: standIn('assist') }));
vi.mock('@/features/mini-games/MiniGamesPage', () => ({ MiniGamesPage: standIn('minigames') }));
vi.mock('@/features/photo-album/PhotoAlbumPage', () => ({ PhotoAlbumPage: standIn('album', false) }));
vi.mock('@/features/tile-art/TileArtPage', () => ({ default: standIn('tileArt') }));
vi.mock('@/features/statistics/TaskStatsPage', () => ({ TaskStatsPage: standIn('statistics') }));
vi.mock('@/features/settings/SettingsPage', () => ({ SettingsPage: standIn('settings') }));

// What stands around the pages
vi.mock('@/components/BackgroundOverlay', () => ({ BackgroundOverlay: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/components/ui/FloatingScroll', () => ({ FloatingScroll: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/components/ui/Tooltip', () => ({ Tooltip: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/components/ui/SelectionIndicator', () => ({ SelectionIndicator: nothing }));
vi.mock('@/components/SnowfallOverlay', () => ({ SnowfallOverlay: nothing }));
vi.mock('@/components/ChuxiOverlay', () => ({ ChuxiOverlay: nothing }));
vi.mock('@/components/app/ConnectionLostOverlay', () => ({ ConnectionLostOverlay: nothing }));
vi.mock('@/components/app/WebUIBetaBanner', () => ({ WebUIBetaBanner: nothing }));
vi.mock('@/components/TitleBar', () => ({ TitleBar: nothing }));
vi.mock('@/features/tasks/toolbar/Toolbar', () => ({ Toolbar: nothing }));
vi.mock('@/components/connection/ConnectionPanel', () => ({ ConnectionPanel: nothing }));
vi.mock('@/components/shell/ConnectPopover', () => ({ ConnectPopover: nothing }));
vi.mock('@/components/shell/IntegrityNotice', () => ({ IntegrityBadge: nothing }));
vi.mock('@/components/shell/WindowPinControl', () => ({ WindowPinControl: nothing }));
vi.mock('@/components/MinimapToolbarButtons', () => ({ MinimapToolbarButtons: nothing }));
vi.mock('@/components/IslandToolbarButton', () => ({ IslandToolbarButton: nothing }));
vi.mock('@/components/TopBarUpdateIndicator', () => ({ TopBarUpdateIndicator: nothing }));

parts.PageHeader = PageHeader;

const PLATFORMS = {
  Windows: { system: { platform: 'Win32', userAgent: 'Windows NT 10.0' }, desktop: true },
  macOS: { system: { platform: 'MacIntel', userAgent: 'Macintosh' }, desktop: true },
  browser: { system: { platform: 'Linux armv81', userAgent: 'Android' }, desktop: false },
} as const;

type Platform = keyof typeof PLATFORMS;

const works = (page: Page, platform: Platform) =>
  ({ everywhere: true, desktop: platform !== 'browser' })[page.worksIn];
/** The pages that have a stand-in above. A new page needs none: the shell treats all of them alike */
const PAGES_HERE: readonly PageView[] = ['main', 'crop', 'flower', 'cooking', 'neighbor', 'creature', 'furniture', 'clothing', 'starsea',
  'aggregator', 'assist', 'minigames', 'album', 'tileArt', 'statistics', 'settings'];

let dom: ReturnType<typeof makeWorkbenchDom>;
let root: Root;
let shell: ShellContextValue;

async function start(platform: Platform = 'Windows', page: PageView = 'main') {
  const { system, desktop } = PLATFORMS[platform];
  dom = makeWorkbenchDom();
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('navigator', system);
  vi.stubGlobal('window', Object.assign(dom.document.defaultView, {
    setTimeout, clearTimeout, matchMedia: () => Object.assign(new EventTarget(), { matches: false }), ...(desktop && { __TAURI__: {} }),
  }));
  useAppStore.setState({ currentPage: page });
  const { createRoot } = await import('react-dom/client');
  root = createRoot(dom.document.body.appendChild(dom.document.createElement('div')) as unknown as HTMLElement);
  await React.act(async () => root.render(React.createElement(App)));
  await settled();
}

function App() {
  usePageMemory();
  return React.createElement(ShellProvider, { showAddTaskPanel: false, setShowAddTaskPanel: () => {}, children: React.createElement(Inside) });
}

function Inside() {
  shell = useShell();
  return React.createElement(DesktopAppShell, { globalModals: null, toaster: null });
}

const settled = () => React.act(async () => { await vi.dynamicImportSettled(); });
const find = (attribute: string, value?: string, within = dom.document.body) => within.elements()
  .filter((element) => (value === undefined ? element.getAttribute(attribute) !== null : element.getAttribute(attribute) === value));
/** The pages on screen, which should be one */
const pages = () => find('data-page').filter((element) => (element.parentNode as WorkbenchElement).className !== 'hidden');
const shown = () => pages().map((element) => element.getAttribute('data-page'));
const inPage = (attribute: string, value?: string) => find(attribute, value, pages()[0])[0];
const menu = () => find('data-selection-key').map((element) => element.getAttribute('data-selection-key'));
/** What the page on screen has been opened at so far */
const followed = () => JSON.parse(pages()[0].getAttribute('data-followed')!);
const wayBack = () => dom.document.body.elements('button').filter((element) => element.className.includes('mp-dex-crumb'));

async function click(element: WorkbenchElement) {
  await React.act(async () => element.click());
  await settled();
}
const visit = (page: string) => click(find('data-selection-key', page)[0]);
const follow = (link: string) => click(inPage('data-link', link));
const back = () => click(wayBack()[0]);

beforeEach(() => {
  setLanguage('zh-CN');
  mounted.length = 0;
});
afterEach(async () => {
  await React.act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe.each(Object.keys(PLATFORMS) as Platform[])('the side bar on %s', (platform) => {
  it('offers the pages that work there, and a click shows that page and no other', async () => {
    await start(platform);
    const offered = Object.entries(PAGES).filter(([, page]) => works(page, platform)).map(([name]) => name);
    expect(menu().sort()).toEqual(offered.sort());
    expect(shown()).toEqual(['main']);
    for (const page of [...PAGES_HERE.filter((name) => works(PAGES[name], platform)), 'main']) {
      await visit(page);
      expect(shown()).toEqual([page]);
      expect(wayBack()).toEqual([]);
    }
  });

  it('is headed in groups, with a name for each page', async () => {
    await start(platform);
    const [, ...parts] = dom.document.body.elements('aside')[0].textContent.split(/规划|星布谷图鉴|社区与工具/);
    for (const [i, group] of (['planning', 'handbooks', 'communityAndTools'] as const).entries()) {
      const pages = Object.values<Page | MenuPage>(PAGES).filter((page): page is MenuPage => 'group' in page && page.group === group && works(page, platform));
      expect(pages.length).toBeGreaterThan(0);
      for (const { title, shortTitle = title } of pages) expect(parts[i]).toContain(i18n.t(shortTitle));
    }
  });
});

it.each(getSupportedLanguages())('has a name for every page in %s', (language) => {
  for (const page of Object.values(PAGES)) {
    for (const name of ['shortTitle' in page ? page.shortTitle : page.title, page.title]) expect(i18n.exists(name, { lng: language }), name).toBe(true);
  }
});

it('shows the home page for a page that does not work here', async () => {
  await start('browser', 'assist');
  expect(shown()).toEqual(['main']);
  await React.act(async () => useAppStore.setState({ currentPage: 'album' }));
  expect(shown()).toEqual(['main']);
});

it('opens at the page that the store says, as after a reload', async () => {
  await start('browser', 'starsea');
  expect(shown()).toEqual(['starsea']);
  expect(followed()).toEqual([]);
});

it.each([['browser', 'starsea'], ['Windows', undefined]] as const)('after a reload on %s it is at %s', async (platform, page) => {
  const session = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => session.get(key) ?? null, setItem: (key: string, value: string) => void session.set(key, value),
  });
  await start(platform);
  await visit('flower');
  await follow('onJumpToStarsea');
  expect(session.get('mxu-last-page')).toBe(page);
});

it('does not load a page before it is opened', async () => {
  await start();
  expect(mounted).toEqual(['main']);
  await visit('cooking');
  await visit('main');
  await visit('cooking');
  expect(mounted).toEqual(['main', 'cooking', 'main']);
});

it('keeps what was done in a page while another one is looked at', async () => {
  await start();
  for (const page of PAGES_HERE) {
    await visit(page);
    await click(inPage('data-clicks'));
    await visit(page === 'main' ? 'crop' : 'main');
    await visit(page);
    expect([page, inPage('data-clicks').getAttribute('data-clicks')]).toEqual([page, 'startsAnew' in PAGES[page] ? '0' : '1']);
  }
});

it('hides a page that does not hide itself', async () => {
  await start();
  await visit('album');
  expect(shown()).toEqual(['album']);
  await visit('cooking');
  expect(find('data-page', 'album')).toHaveLength(1);
  expect(shown()).toEqual(['cooking']);
});

describe('going from page to page', () => {
  it.each<[PageView, string, PageView, object, string]>([
    ['crop', 'onJumpToFlower', 'flower', { initialTarget: { family: 'rose', color: 'red', openDetail: true } }, '作物堆肥'],
    ['crop', 'onJumpToRecipe', 'cooking', { initialRecipeId: 'apple-pie' }, '作物堆肥'],
    ['flower', 'onJumpToNeighbor', 'neighbor', { initialNeighborId: 'manna' }, '花朵杂交'],
    ['flower', 'onJumpToStarsea', 'starsea', { initialIsletId: 'insect-chorus' }, '花朵杂交'],
    ['cooking', 'onJumpToNeighbor', 'neighbor', { initialNeighborId: 'manna' }, '料理食谱'],
    ['neighbor', 'onJumpToRecipe', 'cooking', { initialRecipeId: 'apple-pie' }, '友邻手册'],
    ['neighbor', 'onJumpToStarsea', 'starsea', { initialIsletId: 'insect-chorus' }, '友邻手册'],
    ['creature', 'onJumpToStarsea', 'starsea', { initialIsletId: 'insect-chorus', initialHighlightCreatureId: '41009' }, '生物手册'],
    ['furniture', 'onJumpToNeighbor', 'neighbor', { initialNeighborId: 'manna' }, '家具'],
    ['clothing', 'onJumpToNeighbor', 'neighbor', { initialNeighborId: 'manna' }, '服饰'],
    ['starsea', 'onJumpToCreature', 'creature', { initialCreatureId: '41009' }, '星海探索'],
    ['starsea', 'onJumpToFlower', 'flower', { initialTarget: { family: 'rose', color: 'red', openDetail: true } }, '星海探索'],
    ['starsea', 'onJumpToNeighbor', 'neighbor', { initialNeighborId: 'manna' }, '星海探索'],
  ])('%s, %s: opens %s at the right place, and leads back', async (from, link, to, target, name) => {
    await start();
    await visit(from);
    await follow(link);
    expect(shown()).toEqual([to]);
    expect(followed()).toEqual([target]);
    expect(new Set(wayBack().map((element) => element.textContent))).toEqual(new Set([i18n.t('handbook.backTo', { label: name })]));
    await back();
    expect(shown()).toEqual([from]);
    expect(wayBack()).toEqual([]);
  });

  it('leads back from any page that another one opened', async () => {
    await start();
    for (const page of PAGES_HERE.filter((name) => name !== 'cooking')) {
      await visit('cooking');
      await React.act(async () => shell.openPage(page));
      await settled();
      expect(shown()).toEqual([page]);
      await back();
      expect(shown()).toEqual(['cooking']);
    }
  });

  it('does not lead back from a page that was not opened by another one, such as the settings by a notice', async () => {
    await start();
    await visit('flower');
    await follow('onJumpToNeighbor');
    await React.act(async () => useAppStore.setState({ currentPage: 'settings' }));
    await settled();
    expect(shown()).toEqual(['settings']);
    expect(wayBack()).toEqual([]);
  });

  it('retraces several steps, one at a time', async () => {
    await start();
    await visit('flower');
    await follow('onJumpToNeighbor');
    await follow('onJumpToStarsea');
    await follow('onJumpToCreature');
    expect(shown()).toEqual(['creature']);
    for (const page of ['starsea', 'neighbor', 'flower']) {
      await back();
      expect(shown()).toEqual([page]);
    }
    expect(wayBack()).toEqual([]);
  });

  it('goes to the same place again when it is asked again, and nowhere when the page is opened by the side bar', async () => {
    await start();
    await visit('flower');
    await follow('onJumpToNeighbor');
    await visit('flower');
    await follow('onJumpToNeighbor');
    const twice = [{ initialNeighborId: 'manna' }, { initialNeighborId: 'manna' }];
    expect(followed()).toEqual(twice);
    await visit('neighbor');
    expect(followed()).toEqual(twice);
    expect(wayBack()).toEqual([]);
  });

  it('leaves the pages it comes back to as they were', async () => {
    await start();
    await visit('flower');
    await follow('onJumpToNeighbor');
    await follow('onJumpToStarsea');
    await back();
    expect(followed()).toEqual([{ initialNeighborId: 'manna' }]);
  });

  it('forgets the way back when the player goes elsewhere by the side bar', async () => {
    await start();
    await visit('starsea');
    await follow('onJumpToCreature');
    await visit('cooking');
    await visit('creature');
    expect(wayBack()).toEqual([]);
  });

  it.each<[PageView, string]>([
    ['flower', '花朵杂交'],
    ['neighbor', '友邻手册'],
    ['furniture', '家具'],
    ['clothing', '服饰'],
  ])('%s searches the market with a way back, and sidebar visit clears the trail', async (from, name) => {
    await start();
    await visit(from);
    await click(inPage('data-clicks'));
    await follow('onSearchAggregator');
    expect(shown()).toEqual(['aggregator']);
    expect(followed()).toEqual([{ target: { search: 'wheat', channel: 'shop' } }]);
    expect(new Set(wayBack().map((element) => element.textContent))).toEqual(new Set([i18n.t('handbook.backTo', { label: name })]));
    await back();
    expect(shown()).toEqual([from]);
    expect(inPage('data-clicks').getAttribute('data-clicks')).toBe('1');
    expect(wayBack()).toEqual([]);
    await visit('aggregator');
    expect(shown()).toEqual(['aggregator']);
    expect(wayBack()).toEqual([]);
    expect(followed()).toEqual([]);
  });

  it('retraces multi-step trail through the aggregator back to the origin handbook', async () => {
    await start();
    await visit('flower');
    await follow('onJumpToNeighbor');
    await follow('onSearchAggregator');
    expect(shown()).toEqual(['aggregator']);
    expect(new Set(wayBack().map((element) => element.textContent))).toEqual(new Set([i18n.t('handbook.backTo', { label: '友邻手册' })]));
    await back();
    expect(shown()).toEqual(['neighbor']);
    expect(new Set(wayBack().map((element) => element.textContent))).toEqual(new Set([i18n.t('handbook.backTo', { label: '花朵杂交' })]));
    await back();
    expect(shown()).toEqual(['flower']);
    expect(wayBack()).toEqual([]);
  });

  it('does not push a duplicate self entry onto the trail when opening the current page again', async () => {
    await start();
    await visit('aggregator');
    expect(wayBack()).toEqual([]);

    await React.act(async () => shell.openAggregatorSearch('apple', 'shop'));
    await settled();
    expect(shown()).toEqual(['aggregator']);
    expect(followed()).toEqual([{ target: { search: 'apple', channel: 'shop' } }]);
    expect(wayBack()).toEqual([]);

    // From a handbook, another same-page search updates the target while keeping the handbook as back target.
    await visit('furniture');
    await follow('onSearchAggregator');
    expect(new Set(wayBack().map((element) => element.textContent))).toEqual(new Set([i18n.t('handbook.backTo', { label: '家具' })]));
    await React.act(async () => shell.openAggregatorSearch('chair', 'shop'));
    await settled();
    expect(shown()).toEqual(['aggregator']);
    expect(followed()).toEqual([
      { target: { search: 'wheat', channel: 'shop' } },
      { target: { search: 'chair', channel: 'shop' } },
    ]);
    expect(new Set(wayBack().map((element) => element.textContent))).toEqual(new Set([i18n.t('handbook.backTo', { label: '家具' })]));
    await back();
    expect(shown()).toEqual(['furniture']);
    expect(wayBack()).toEqual([]);
  });

  it('closes a page to the home page', async () => {
    await start();
    await visit('starsea');
    await follow('onJumpToFlower');
    await follow('onClose');
    expect(shown()).toEqual(['main']);
    await visit('flower');
    expect(followed()).toHaveLength(1);
    expect(wayBack()).toEqual([]);
  });
});
