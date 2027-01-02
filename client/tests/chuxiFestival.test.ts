import * as React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  CHUXI_FESTIVAL_END,
  CHUXI_FESTIVAL_START,
  chuxiWindowForYear,
  computeChuxiParticleCount,
  isChuxiFestivalSeason,
  nextChuxiBoundary,
} from '@/utils/chuxiFestival';
import {
  getAccentInfoList,
  onAccentColor,
  readableText,
  resolveCtaColors,
  type AccentTheme,
  type ModeTheme,
} from '../src/themes/index';
import { PAGES, type PageView } from '@/components/shell/pages';
import { ChuxiOverlay } from '@/components/ChuxiOverlay';
import { ChuxiPageSurprise } from '@/components/shell/ChuxiPageSurprise';
import { setLanguage } from '@/i18n';
import zhCN from '@/i18n/locales/chuxi/zh-CN';
import zhTW from '@/i18n/locales/chuxi/zh-TW';
import enUS from '@/i18n/locales/chuxi/en-US';
import jaJP from '@/i18n/locales/chuxi/ja-JP';
import koKR from '@/i18n/locales/chuxi/ko-KR';
import viVN from '@/i18n/locales/chuxi/vi-VN';
import { makeWorkbenchDom, WorkbenchEvent } from './stubs/workbenchDom';

// The workbench DOM has no layout engine or ResizeObserver.
vi.mock('@floating-ui/dom', async (original) => ({
  ...await original<typeof import('@floating-ui/dom')>(),
  autoUpdate: () => () => {},
}));

const THEMES_DIR = resolve(import.meta.dirname, '../src/themes/presets');
const readJson = <T,>(rel: string) => JSON.parse(readFileSync(resolve(THEMES_DIR, rel), 'utf8')) as T;

function relativeLuminance(hex: string): number {
  const ch = (offset: number) => {
    const v = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5);
}

function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe('Chuxi (02.05–02.08 CST) festival season window', () => {
  it('activates strictly from Feb 5 00:00 CST through Feb 8 23:59:59.999 CST', () => {
    expect(isChuxiFestivalSeason(CHUXI_FESTIVAL_START - 1)).toBe(false);
    expect(isChuxiFestivalSeason(CHUXI_FESTIVAL_START)).toBe(true);
    expect(isChuxiFestivalSeason(Date.UTC(2027, 1, 6, 4, 0, 0))).toBe(true);
    expect(isChuxiFestivalSeason(CHUXI_FESTIVAL_END - 1)).toBe(true);
    expect(isChuxiFestivalSeason(CHUXI_FESTIVAL_END)).toBe(false);
  });

  it('computes the next seasonal boundary accurately before, during, and after the window', () => {
    const w2027 = chuxiWindowForYear(2027);
    const w2028 = chuxiWindowForYear(2028);
    expect(nextChuxiBoundary(Date.UTC(2027, 0, 15))).toBe(w2027.start);
    expect(nextChuxiBoundary(w2027.start + 1000)).toBe(w2027.end);
    expect(nextChuxiBoundary(w2027.end)).toBe(w2028.start);
  });

  it('caps canvas particle count within lightweight bounds across viewports', () => {
    expect(computeChuxiParticleCount(0, 720)).toBe(0);
    expect(computeChuxiParticleCount(320, 240)).toBe(22);
    expect(computeChuxiParticleCount(1280, 720)).toBeGreaterThanOrEqual(22);
    expect(computeChuxiParticleCount(3840, 2160)).toBe(48);
  });
});

describe('Chuxi Direction M-A accent preset & visibility', () => {
  it('meets WCAG AA >= 4.5:1 contrast across light and dark surfaces and CTAs', () => {
    const light = readJson<ModeTheme>('light.json');
    const dark = readJson<ModeTheme>('dark.json');
    const chuxi = readJson<AccentTheme>('accents/chuxi.json');

    for (const isDark of [false, true]) {
      const mode = isDark ? dark : light;
      for (const key of ['default', 'hover'] as const) {
        const fill = (isDark && chuxi.dark?.[key]) || chuxi[key];
        expect(contrastRatio(fill, onAccentColor(fill))).toBeGreaterThanOrEqual(4.5);
        const text = readableText(fill, mode);
        for (const bg of [mode.bg.chrome!, mode.bg.primary, mode.bg.panel!, mode.bg.elevated!]) {
          expect(contrastRatio(text, bg), `dark=${isDark} ${key} on ${bg}`).toBeGreaterThanOrEqual(4.5);
        }
      }
      const cta = resolveCtaColors(chuxi, isDark);
      expect(cta.text).toBe('#ffffff');
      expect(cta.hoverText).toBe('#ffffff');
      expect(contrastRatio(cta.text, cta.bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(cta.hoverText, cta.hover)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('exposes the chuxi accent orb first during the Chuxi window and hides it after expiry', () => {
    const outside = getAccentInfoList('zh-CN', [], 'dark', { includeSeasonal: false });
    expect(outside.some((a) => a.name === 'chuxi')).toBe(false);

    const inside = getAccentInfoList('zh-CN', [], 'dark', { includeSeasonal: true });
    expect(inside[0].name).toBe('chuxi');
  });
});

describe('Per-page Chuxi surprises across all 18 MaaPetit pages', () => {
  const allPages = Object.keys(PAGES) as PageView[];

  it('defines bespoke Chuxi badge, title, and 3 blessings for every single page in all 6 languages', () => {
    for (const [lang, pack] of Object.entries({ zhCN, zhTW, enUS, jaJP, koKR, viVN })) {
      expect(pack.windowLabel.trim(), `${lang}.windowLabel`).toBeTruthy();
      expect(pack.drawFortune.trim(), `${lang}.drawFortune`).toBeTruthy();
      for (const page of allPages) {
        const entry = pack.pages[page];
        expect(entry, `${lang}.pages.${page}`).toBeDefined();
        expect(entry.badge.trim(), `${lang}.${page}.badge`).toBeTruthy();
        expect(entry.title.trim(), `${lang}.${page}.title`).toBeTruthy();
        expect(entry.blessing1.trim(), `${lang}.${page}.blessing1`).toBeTruthy();
        expect(entry.blessing2.trim(), `${lang}.${page}.blessing2`).toBeTruthy();
        expect(entry.blessing3.trim(), `${lang}.${page}.blessing3`).toBeTruthy();
      }
    }
  });

  it('renders an interactive page-specific surprise pill that opens a fortune popover and cycles blessings', async () => {
    const dom = makeWorkbenchDom();
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('window', dom.document.defaultView);

    await setLanguage('zh-CN');
    const { act } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const mount = dom.document.body.appendChild(dom.document.createElement('div')) as unknown as HTMLElement;
    const root = createRoot(mount);

    try {
      await act(async () => {
        root.render(React.createElement(ChuxiPageSurprise, { page: 'creature' }));
      });

      const trigger = dom.document.body.querySelectorAll('[data-chuxi-page="creature"]')[0];
      expect(trigger).toBeDefined();
      expect(trigger.textContent).toContain('年年有余');
      expect(trigger.getAttribute('aria-label')).toContain(trigger.textContent);
      trigger.focus();
      vi.spyOn(trigger, 'matches').mockImplementation((s) => s === ':focus-visible');
      expect(dom.document.body.querySelectorAll('[role="dialog"]')).toHaveLength(0);

      await act(async () => {
        trigger.click();
      });

      const dialog = dom.document.body.querySelectorAll('[role="dialog"]')[0];
      expect(dialog).toBeDefined();
      expect(dom.document.activeElement).toBe(dialog);
      expect(dialog.getAttribute('id')).toBe(trigger.getAttribute('aria-controls'));
      const live = dialog.querySelectorAll('[aria-live="polite"]')[0];
      const first = live.textContent;
      expect(dialog.textContent).toContain('锦鲤跃岁 · 年年有余');
      expect(dialog.textContent).toContain('1 / 3');

      const fortuneBtn = dom.document.body.querySelectorAll('.mp-chuxi-fortune-btn')[0];
      expect(fortuneBtn).toBeDefined();
      await act(async () => {
        fortuneBtn.click();
      });
      expect(dom.document.body.querySelectorAll('[role="dialog"]')[0]?.textContent).toContain('2 / 3');
      expect(live.textContent).not.toBe(first);

      await act(async () => {
        dom.document.escape();
      });
      expect(dom.document.activeElement).toBe(trigger);
      expect(dom.document.body.querySelectorAll('[role="dialog"]')).toHaveLength(0);

      // Re-open and click the explicit close button: focus returns to the trigger.
      await act(async () => {
        trigger.click();
      });
      const closeBtn = dom.document.body.querySelectorAll('.mp-chuxi-popover-close')[0];
      expect(closeBtn).toBeDefined();
      await act(async () => {
        closeBtn.click();
      });
      expect(dom.document.activeElement).toBe(trigger);
      expect(dom.document.body.querySelectorAll('[role="dialog"]')).toHaveLength(0);

      // Re-open and click an outside element: popover closes without stealing focus back to the trigger.
      const outsideBtn = dom.document.body.appendChild(dom.document.createElement('button'));
      await act(async () => {
        trigger.click();
      });
      expect(dom.document.body.querySelectorAll('[role="dialog"]')).toHaveLength(1);
      await act(async () => {
        outsideBtn.focus();
        outsideBtn.dispatchEvent(new WorkbenchEvent('mousedown'));
      });
      expect(dom.document.body.querySelectorAll('[role="dialog"]')).toHaveLength(0);
      expect(dom.document.activeElement).toBe(outsideBtn);

      // Re-open and trigger window blur: popover closes without pulling focus back to the trigger.
      await act(async () => {
        trigger.click();
      });
      expect(dom.document.body.querySelectorAll('[role="dialog"]')).toHaveLength(1);
      await act(async () => {
        outsideBtn.focus();
        dom.document.defaultView.dispatchEvent(new Event('blur'));
      });
      expect(dom.document.body.querySelectorAll('[role="dialog"]')).toHaveLength(0);
      expect(dom.document.activeElement).toBe(outsideBtn);
    } finally {
      await act(async () => {
        root.unmount();
      });
      vi.unstubAllGlobals();
    }
  });

  it('repaints the static ChuxiOverlay canvas when html.dark toggles in reduced-motion mode', async () => {
    const dom = makeWorkbenchDom();
    const fillStyles: string[] = [];
    const clearRect = vi.fn();
    const fakeCtx = {
      setTransform: vi.fn(),
      clearRect,
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      ellipse: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      globalAlpha: 1,
      lineWidth: 1,
      lineCap: 'round',
      strokeStyle: '',
      get fillStyle() {
        return fillStyles[fillStyles.length - 1] ?? '';
      },
      set fillStyle(val: string) {
        fillStyles.push(String(val));
      },
    };
    const mutationCallbacks: Array<() => void> = [];
    class FakeMutationObserver {
      constructor(private cb: () => void) {
        mutationCallbacks.push(cb);
      }
      observe() {}
      disconnect() {}
    }
    class FakeResizeObserver {
      observe() {}
      disconnect() {}
    }

    const classes = new Set<string>();
    Object.assign(dom.document.documentElement, {
      classList: {
        contains: (c: string) => classes.has(c),
        add: (c: string) => classes.add(c),
        remove: (c: string) => classes.delete(c),
      },
    });
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('window', {
      ...dom.document.defaultView,
      devicePixelRatio: 1,
      matchMedia: () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    });
    vi.stubGlobal('MutationObserver', FakeMutationObserver);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('requestAnimationFrame', dom.scheduleFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.cancelFrame);

    const origCreateElement = dom.document.createElement.bind(dom.document);
    vi.spyOn(dom.document, 'createElement').mockImplementation((tag: string) => {
      const el = origCreateElement(tag);
      if (tag === 'canvas') {
        Object.assign(el, {
          getContext: () => fakeCtx,
          getBoundingClientRect: () => ({ width: 1280, height: 720 }),
        });
      }
      return el;
    });

    const { act } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const mount = dom.document.body.appendChild(dom.document.createElement('div')) as unknown as HTMLElement;
    const root = createRoot(mount);

    try {
      await act(async () => {
        root.render(React.createElement(ChuxiOverlay, { animate: false }));
      });
      const initialCalls = clearRect.mock.calls.length;
      expect(initialCalls).toBeGreaterThanOrEqual(1);
      expect(fillStyles).toContain('#dc2626'); // light palette ember

      fillStyles.length = 0;
      classes.add('dark');
      for (const cb of mutationCallbacks) cb();

      expect(clearRect.mock.calls.length).toBeGreaterThan(initialCalls);
      expect(fillStyles).toContain('#fde68a'); // dark palette ember
    } finally {
      await act(async () => {
        root.unmount();
      });
      vi.unstubAllGlobals();
    }
  });
});
