import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import i18n, { setLanguage } from '@/i18n';
import * as externalUrl from '@/utils/externalUrl';
import { creatureById } from '@/catalog/handbookCreatures';
import { CreatureCard } from '@/features/creatures/CreatureCard';
import { CreatureEncyclopediaButton } from '@/features/creatures/CreatureEncyclopediaButton';
import { CreatureWorkbenchModal } from '@/features/creatures/CreatureWorkbenchModal';
import { freshMarks } from './stubs/marks';
import { makeWorkbenchDom, WorkbenchEvent, type WorkbenchElement } from './stubs/workbenchDom';

vi.mock('@/components/items/HandbookItemIcon', () => ({ HandbookItemIcon: () => null }));
vi.mock('@/utils/hostClient', async (original) => (await import('./stubs/marksHost')).withMarks(await original<object>()));

let dom: ReturnType<typeof makeWorkbenchDom>;
let root: Root;
let openUrlSpy: ReturnType<typeof vi.spyOn>;

function enableDropdownLayout(doc: ReturnType<typeof makeWorkbenchDom>['document']) {
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '0px' }));
  Object.assign(doc.defaultView, { innerWidth: 1024, innerHeight: 768 });
  const originalCreate = doc.createElement.bind(doc);
  doc.createElement = (tag: string) => {
    const node = originalCreate(tag);
    return Object.assign(node, {
      getBoundingClientRect: () => ({
        top: 160,
        bottom: 192,
        left: 320,
        right: 460,
        width: 140,
        height: 32,
      }),
    });
  };
}

beforeEach(async () => {
  setLanguage('zh-CN');
  freshMarks();
  dom = makeWorkbenchDom();
  enableDropdownLayout(dom.document);
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('window', dom.document.defaultView);
  vi.stubGlobal('requestAnimationFrame', dom.scheduleFrame);
  vi.stubGlobal('cancelAnimationFrame', dom.cancelFrame);
  openUrlSpy = vi.spyOn(externalUrl, 'openExternalUrl').mockResolvedValue(undefined);

  const container = dom.document.body.appendChild(dom.document.createElement('div'));
  const { createRoot } = await import('react-dom/client');
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await React.act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function render(element: React.ReactElement) {
  await React.act(async () => root.render(element));
  dom.flushFrames();
}

const byTestId = (id: string) =>
  dom.document.body.elements().find((el) => el.getAttribute('data-testid') === id);

async function click(target: WorkbenchElement) {
  await React.act(async () => target.click());
  dom.flushFrames();
}

async function escape() {
  await React.act(async () => dom.document.escape());
  dom.flushFrames();
}

describe('CreatureEncyclopediaButton', () => {
  it('opens verified Baidu Baike URL and displays mapped lemma tooltip for aliases', async () => {
    await render(
      React.createElement(CreatureEncyclopediaButton, {
        creatureId: '44052',
        zhName: '独角仙',
        language: 'zh-CN',
      }),
    );

    const primary = byTestId('creature-encyclopedia-primary')!;
    expect(primary).toBeDefined();
    expect(primary.textContent.trim()).toBe('百度百科');
    expect(primary.getAttribute('data-mp-tooltip')).toContain('双叉犀金龟');

    await click(primary);
    expect(openUrlSpy).toHaveBeenCalledWith(
      'https://baike.baidu.com/item/%E5%8F%8C%E5%8F%89%E7%8A%80%E9%87%91%E9%BE%9F/8712983',
    );
  });

  it('omits mapped lemma note and mapped tooltip for same-title domestic species', async () => {
    await render(
      React.createElement(CreatureEncyclopediaButton, {
        creatureId: '41054',
        zhName: '草绳恐龙鱼',
        language: 'zh-CN',
      }),
    );

    const primary = byTestId('creature-encyclopedia-primary')!;
    expect(primary.getAttribute('data-mp-tooltip')).toBe('在百度百科查看真实物种百科');
    expect(primary.getAttribute('data-mp-tooltip')).not.toContain('对应词条');

    await click(byTestId('creature-encyclopedia-menu-toggle')!);
    const menu = byTestId('creature-encyclopedia-menu')!;
    expect(menu.textContent).toContain('Erpetoichthys calabaricus');
    expect(menu.textContent).not.toContain('词条映射：');
  });

  it('opens verified Kuaidong Baike URL for kuaidong-mapped species', async () => {
    await render(
      React.createElement(CreatureEncyclopediaButton, {
        creatureId: '41271',
        zhName: '小黄鱼',
        language: 'zh-CN',
      }),
    );

    const primary = byTestId('creature-encyclopedia-primary')!;
    expect(primary.textContent.trim()).toBe('快懂百科');
    await click(primary);
    expect(openUrlSpy).toHaveBeenCalledWith('https://www.baike.com/wikiid/7166416394425204775');
  });

  it('explicitly indicates foreign network and target Wikipedia language in zh-CN and cross-language fallbacks', async () => {
    await render(
      React.createElement(CreatureEncyclopediaButton, {
        creatureId: '41010',
        zhName: '玫瑰鿕',
        language: 'zh-CN',
      }),
    );

    const wikiPrimary = byTestId('creature-encyclopedia-primary')!;
    expect(wikiPrimary.textContent.trim()).toBe('维基百科（需外网）');
    expect(wikiPrimary.getAttribute('data-mp-tooltip')).toContain('英文维基百科');
    await click(wikiPrimary);
    expect(openUrlSpy).toHaveBeenCalledWith('https://en.wikipedia.org/wiki/Rose_danio');

    // Cross-language English Wikipedia fallback for 41010 in zh-TW
    await React.act(async () => setLanguage('zh-TW'));
    await render(
      React.createElement(CreatureEncyclopediaButton, {
        creatureId: '41010',
        zhName: '玫瑰鿕',
        language: 'zh-TW',
      }),
    );
    expect(byTestId('creature-encyclopedia-primary')!.getAttribute('data-mp-tooltip')).toContain(
      '英文維基百科',
    );

    // Cross-language Japanese Wikipedia alternative for 44135 雪虫 in zh-CN popover, and iNaturalist primary in en-US
    await React.act(async () => setLanguage('zh-CN'));
    await render(
      React.createElement(CreatureEncyclopediaButton, {
        creatureId: '44135',
        zhName: '雪虫',
        language: 'zh-CN',
      }),
    );
    await click(byTestId('creature-encyclopedia-menu-toggle')!);
    expect(byTestId('creature-encyclopedia-menu')!.textContent).toContain('日文维基百科');

    await React.act(async () => setLanguage('en-US'));
    await render(
      React.createElement(CreatureEncyclopediaButton, {
        creatureId: '44135',
        zhName: '雪虫',
        language: 'en-US',
      }),
    );
    expect(byTestId('creature-encyclopedia-primary')!.getAttribute('data-mp-tooltip')).toContain(
      'iNaturalist',
    );
  });

  it('uses role="region" for info-only popovers without menu items and suppresses toggle tooltip while open', async () => {
    await render(
      React.createElement(CreatureEncyclopediaButton, {
        creatureId: '43076',
        zhName: '紫礁螯虾',
        language: 'zh-CN',
      }),
    );

    const inatPrimary = byTestId('creature-encyclopedia-primary')!;
    expect(inatPrimary.textContent.trim()).toBe('iNaturalist（需外网）');
    await click(inatPrimary);
    expect(openUrlSpy).toHaveBeenCalledWith('https://www.inaturalist.org/taxa/100003');

    const toggle = byTestId('creature-encyclopedia-menu-toggle')!;
    expect(toggle.getAttribute('aria-haspopup')).toBeNull();
    expect(toggle.getAttribute('data-mp-tooltip')).toBe('更多百科来源与学名');

    await click(toggle);
    expect(toggle.getAttribute('data-mp-tooltip')).toBeNull();
    const popover = byTestId('creature-encyclopedia-menu')!;
    expect(popover.getAttribute('role')).toBe('region');
    expect(popover.textContent).toContain('Enoplometopus debelius');
  });

  it('opens bounded-width menu popover, returns focus on Escape, and closes on select and outside click', async () => {
    await render(
      React.createElement(CreatureEncyclopediaButton, {
        creatureId: '44052',
        zhName: '独角仙',
        language: 'zh-CN',
      }),
    );

    const toggle = byTestId('creature-encyclopedia-menu-toggle')!;
    expect(toggle.getAttribute('aria-haspopup')).toBe('menu');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(byTestId('creature-encyclopedia-menu')).toBeUndefined();

    // Open popover
    await click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('data-mp-tooltip')).toBeNull();
    const menu = byTestId('creature-encyclopedia-menu')!;
    expect(menu).toBeDefined();
    expect(menu.getAttribute('role')).toBe('menu');
    expect(menu.style.width).toBe('240px');
    expect(menu.style.maxWidth).toBe('calc(100vw - 16px)');
    expect(menu.textContent).toContain('Trypoxylus dichotomus');
    expect(menu.textContent).toContain('词条映射：双叉犀金龟');
    expect(menu.textContent).toContain('海外备选（需外网）');
    expect(menu.textContent).toContain('中文维基百科');
    expect(menu.textContent).toContain('iNaturalist');

    // Click alternative backup link
    const inatItem = menu.elements('button').find((btn) => btn.getAttribute('data-encyclopedia-alt') === 'inat')!;
    await click(inatItem);
    expect(openUrlSpy).toHaveBeenCalledWith('https://www.inaturalist.org/taxa/324733');
    expect(byTestId('creature-encyclopedia-menu')).toBeUndefined();

    // Reopen and close via Escape — focus returns to toggle
    await click(toggle);
    expect(byTestId('creature-encyclopedia-menu')).toBeDefined();
    await escape();
    expect(byTestId('creature-encyclopedia-menu')).toBeUndefined();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(dom.document.activeElement).toBe(toggle);

    // Reopen and close via outside mousedown
    await click(toggle);
    expect(byTestId('creature-encyclopedia-menu')).toBeDefined();
    await React.act(async () => {
      dom.document.body.dispatchEvent(new WorkbenchEvent('mousedown'));
    });
    dom.flushFrames();
    expect(byTestId('creature-encyclopedia-menu')).toBeUndefined();
  });

  it('handles rejected openExternalUrl cleanly with an error toast', async () => {
    const toastSpy = vi.spyOn(toast, 'error').mockReturnValue('toast-id');
    openUrlSpy.mockRejectedValueOnce(new Error('opener failed'));

    await render(
      React.createElement(CreatureEncyclopediaButton, {
        creatureId: '44052',
        zhName: '独角仙',
        language: 'zh-CN',
      }),
    );

    await click(byTestId('creature-encyclopedia-primary')!);
    await Promise.resolve();
    expect(toastSpy).toHaveBeenCalledWith('无法打开外部链接');
  });

  it('localizes primary button and popover for non-Chinese languages', async () => {
    setLanguage('en-US');
    await render(
      React.createElement(CreatureEncyclopediaButton, {
        creatureId: '44052',
        zhName: '独角仙',
        language: 'en-US',
      }),
    );

    const primary = byTestId('creature-encyclopedia-primary')!;
    expect(primary.textContent.trim()).toBe('Wikipedia');
    await click(primary);
    expect(openUrlSpy).toHaveBeenCalledWith('https://en.wikipedia.org/wiki/Japanese_rhinoceros_beetle');

    await click(byTestId('creature-encyclopedia-menu-toggle')!);
    const menu = byTestId('creature-encyclopedia-menu')!;
    expect(menu.textContent).toContain('Scientific name');
    expect(menu.textContent).toContain('Trypoxylus dichotomus');
    expect(menu.textContent).toContain('Other encyclopedias');
    expect(menu.textContent).toContain('iNaturalist');
  });

  it('renders detail hero split button only inside creature detail dialog, resets open popover on linked species switch, and lets Escape dismiss popover first', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 0, 15).getTime());
    const onClose = vi.fn();

    // Grid view: zero detail-hero split buttons on cards (cards use compact quick-link icon)
    await render(
      React.createElement(CreatureWorkbenchModal, {
        open: true,
        variant: 'page',
        onClose,
      }),
    );
    expect(byTestId('creature-encyclopedia-primary')).toBeUndefined();

    // Detail dialog view (winter species 41304 赤魟)
    await render(
      React.createElement(CreatureWorkbenchModal, {
        open: true,
        variant: 'page',
        onClose,
        initialCreatureId: '41304',
        jumpSeq: 1,
      }),
    );
    expect(byTestId('creature-encyclopedia-primary')).toBeDefined();
    await click(byTestId('creature-encyclopedia-menu-toggle')!);
    expect(byTestId('creature-encyclopedia-menu')).toBeDefined();

    // Switching to another creature via set link (41309 东星斑) closes/resets the popover
    const linkedMember = dom.document.body
      .elements('button')
      .find((btn) => btn.textContent.includes('东星斑'))!;
    expect(linkedMember).toBeDefined();
    await click(linkedMember);
    expect(byTestId('creature-encyclopedia-menu')).toBeUndefined();
    expect(byTestId('creature-encyclopedia-primary')).toBeDefined();

    // Reopen popover, then first Escape closes only the popover and keeps the detail dialog open
    await click(byTestId('creature-encyclopedia-menu-toggle')!);
    expect(byTestId('creature-encyclopedia-menu')).toBeDefined();
    await escape();
    expect(byTestId('creature-encyclopedia-menu')).toBeUndefined();
    expect(byTestId('creature-encyclopedia-primary')).toBeDefined();

    // Second Escape closes the detail dialog
    await escape();
    expect(byTestId('creature-encyclopedia-primary')).toBeUndefined();
  });

  it('renders quick-jump encyclopedia button next to creature name on Grid CreatureCard without nesting buttons or triggering onOpen', async () => {
    const beetle = creatureById.get('44052')!;
    const onOpen = vi.fn();
    const onToggle = vi.fn();

    await render(
      React.createElement(CreatureCard, {
        item: beetle,
        checked: false,
        onOpen,
        onToggle,
      }),
    );

    const card = dom.document.body.elements('article')[0];
    const quick = byTestId('creature-encyclopedia-quick-link')!;
    expect(quick).toBeDefined();
    expect(quick.getAttribute('data-creature-encyclopedia-quick')).toBe('44052');
    expect(quick.getAttribute('data-encyclopedia-source')).toBe('baidu');
    expect(quick.getAttribute('data-mp-tooltip')).toContain('双叉犀金龟');
    expect(quick.getAttribute('aria-label')).toContain('独角仙');
    expect(quick.getAttribute('aria-label')).toContain('双叉犀金龟');

    // Quick-link button is a sibling of the name button (never nested inside another button)
    const nameBtn = card.elements('button').find((btn) => btn.textContent.trim() === '独角仙')!;
    expect(nameBtn).toBeDefined();
    expect(nameBtn.parentNode).toBe(quick.parentNode);
    for (const btn of card.elements('button')) {
      expect(btn.elements('button')).toHaveLength(0);
    }

    // Clicking quick link opens Baidu URL and does NOT open detail modal
    await click(quick);
    expect(openUrlSpy).toHaveBeenCalledWith(
      'https://baike.baidu.com/item/%E5%8F%8C%E5%8F%89%E7%8A%80%E9%87%91%E9%BE%9F/8712983',
    );
    expect(onOpen).not.toHaveBeenCalled();

    // Clicking name button still triggers onOpen
    await click(nameBtn);
    expect(onOpen).toHaveBeenCalledWith('44052');

    // Foreign-only species card shows explicit foreign hint in tooltip and aria-label
    const reefLobster = creatureById.get('43076')!;
    openUrlSpy.mockClear();
    onOpen.mockClear();
    await render(
      React.createElement(CreatureCard, {
        item: reefLobster,
        checked: false,
        onOpen,
        onToggle,
      }),
    );
    const foreignQuick = byTestId('creature-encyclopedia-quick-link')!;
    expect(foreignQuick.getAttribute('data-encyclopedia-source')).toBe('inaturalist');
    expect(foreignQuick.getAttribute('data-mp-tooltip')).toContain('iNaturalist');
    expect(foreignQuick.getAttribute('data-mp-tooltip')).toContain('需外网');
    expect(foreignQuick.getAttribute('aria-label')).toContain('紫礁螯虾');
    await click(foreignQuick);
    expect(openUrlSpy).toHaveBeenCalledWith('https://www.inaturalist.org/taxa/100003');
    expect(onOpen).not.toHaveBeenCalled();

    // Compact album tile omits quick-link icon to keep dense 6-col tiles uncluttered
    await render(
      React.createElement(CreatureCard, {
        item: beetle,
        slot: 1,
        compact: true,
        checked: false,
        onOpen,
        onToggle,
      }),
    );
    expect(byTestId('creature-encyclopedia-quick-link')).toBeUndefined();
  });

  it('renders quick-jump encyclopedia button next to creature name in List view rows without opening detail', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 0, 15).getTime());
    await render(
      React.createElement(CreatureWorkbenchModal, {
        open: true,
        variant: 'page',
        onClose: vi.fn(),
      }),
    );

    const listBtn = dom.document.body
      .elements('button')
      .find((btn) => btn.getAttribute('aria-label') === i18n.t('handbook.list'))!;
    await click(listBtn);

    const rows = dom.document.body
      .elements('article')
      .filter((el) => el.getAttribute('data-creature-list-row') !== null);
    expect(rows.length).toBeGreaterThan(0);

    const firstRow = rows[0];
    const creatureId = firstRow.getAttribute('data-creature-list-row')!;
    const quick = firstRow
      .elements('button')
      .find((btn) => btn.getAttribute('data-testid') === 'creature-encyclopedia-quick-link')!;
    expect(quick).toBeDefined();
    expect(quick.getAttribute('data-creature-encyclopedia-quick')).toBe(creatureId);

    for (const btn of firstRow.elements('button')) {
      expect(btn.elements('button')).toHaveLength(0);
    }

    await click(quick);
    expect(openUrlSpy).toHaveBeenCalledTimes(1);
    // Detail dialog did not open
    expect(byTestId('creature-encyclopedia-primary')).toBeUndefined();
  });
});
