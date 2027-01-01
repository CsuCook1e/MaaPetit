import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLanguage } from '@/i18n';
import * as externalUrl from '@/utils/externalUrl';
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

  it('explicitly indicates foreign network requirement for foreign-only species in zh-CN', async () => {
    await render(
      React.createElement(CreatureEncyclopediaButton, {
        creatureId: '41010',
        zhName: '玫瑰鿕',
        language: 'zh-CN',
      }),
    );

    const wikiPrimary = byTestId('creature-encyclopedia-primary')!;
    expect(wikiPrimary.textContent.trim()).toBe('维基百科（需外网）');
    await click(wikiPrimary);
    expect(openUrlSpy).toHaveBeenCalledWith('https://en.wikipedia.org/wiki/Rose_danio');

    openUrlSpy.mockClear();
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
  });

  it('opens popover with scientific name, mapped entry note, and backup links; closes on select, Escape, and outside click', async () => {
    await render(
      React.createElement(CreatureEncyclopediaButton, {
        creatureId: '44052',
        zhName: '独角仙',
        language: 'zh-CN',
      }),
    );

    const toggle = byTestId('creature-encyclopedia-menu-toggle')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(byTestId('creature-encyclopedia-menu')).toBeUndefined();

    // Open popover
    await click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const menu = byTestId('creature-encyclopedia-menu')!;
    expect(menu).toBeDefined();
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

    // Reopen and close via Escape
    await click(toggle);
    expect(byTestId('creature-encyclopedia-menu')).toBeDefined();
    await escape();
    expect(byTestId('creature-encyclopedia-menu')).toBeUndefined();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    // Reopen and close via outside mousedown
    await click(toggle);
    expect(byTestId('creature-encyclopedia-menu')).toBeDefined();
    await React.act(async () => {
      dom.document.body.dispatchEvent(new WorkbenchEvent('mousedown'));
    });
    dom.flushFrames();
    expect(byTestId('creature-encyclopedia-menu')).toBeUndefined();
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

  it('renders only inside creature detail hero (never on grid cards) and lets Escape dismiss popover before detail dialog', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 0, 15).getTime());
    const onClose = vi.fn();

    // Grid view: zero encyclopedia buttons on cards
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

    // First Escape closes only the encyclopedia popover, keeping the detail dialog open
    await escape();
    expect(byTestId('creature-encyclopedia-menu')).toBeUndefined();
    expect(byTestId('creature-encyclopedia-primary')).toBeDefined();

    // Second Escape closes the detail dialog
    await escape();
    expect(byTestId('creature-encyclopedia-primary')).toBeUndefined();
  });
});
