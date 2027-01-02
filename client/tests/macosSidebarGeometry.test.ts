import { readFileSync } from 'node:fs';
import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopAppShell } from '@/components/shell/DesktopAppShell';
import { ShellProvider } from '@/components/shell/ShellContext';
import { hasCustomTitleBar } from '@/components/TopBarUpdateIndicator';
import { useAppStore } from '@/stores/appStore';
import { makeWorkbenchDom, type WorkbenchElement } from './stubs/workbenchDom';

const nothing = vi.hoisted(() => () => null);

vi.mock('@/features/tasks/TasksPage', () => ({ TasksPage: nothing }));
vi.mock('@/features/crops/CropWorkbenchModal', () => ({ CropWorkbenchModal: nothing }));
vi.mock('@/features/flowers/FlowerWorkbenchModal', () => ({ FlowerWorkbenchModal: nothing }));
vi.mock('@/features/cooking/CookingWorkbenchModal', () => ({ CookingWorkbenchModal: nothing }));
vi.mock('@/features/neighbors/NeighborWorkbenchModal', () => ({ NeighborWorkbenchModal: nothing }));
vi.mock('@/features/creatures/CreatureWorkbenchModal', () => ({ CreatureWorkbenchModal: nothing }));
vi.mock('@/features/furniture-clothing/FurnitureWorkbenchModal', () => ({ FurnitureWorkbenchModal: nothing }));
vi.mock('@/features/furniture-clothing/ClothingWorkbenchModal', () => ({ ClothingWorkbenchModal: nothing }));
vi.mock('@/features/starsea/StarseaWorkbenchModal', () => ({ StarseaWorkbenchModal: nothing }));
vi.mock('@/features/aggregator/AggregatorPage', () => ({ AggregatorRoute: nothing }));
vi.mock('@/features/assist/ResidentAssistModal', () => ({ ResidentAssistModal: nothing }));
vi.mock('@/features/mini-games/MiniGamesPage', () => ({ MiniGamesPage: nothing }));
vi.mock('@/features/photo-album/PhotoAlbumPage', () => ({ PhotoAlbumPage: nothing }));
vi.mock('@/features/tile-art/TileArtPage', () => ({ default: nothing }));
vi.mock('@/features/statistics/TaskStatsPage', () => ({ TaskStatsPage: nothing }));
vi.mock('@/features/settings/SettingsPage', () => ({ SettingsPage: nothing }));

vi.mock('@/components/BackgroundOverlay', () => ({
  BackgroundOverlay: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/components/ui/FloatingScroll', () => ({
  FloatingScroll: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/components/ui/Tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/components/ui/SelectionIndicator', () => ({ SelectionIndicator: nothing }));
vi.mock('@/components/SnowfallOverlay', () => ({ SnowfallOverlay: nothing }));
vi.mock('@/components/ChuxiOverlay', () => ({ ChuxiOverlay: nothing }));
vi.mock('@/components/app/ConnectionLostOverlay', () => ({ ConnectionLostOverlay: nothing }));
vi.mock('@/components/TitleBar', () => ({ TitleBar: nothing }));
vi.mock('@/features/tasks/toolbar/Toolbar', () => ({ Toolbar: nothing }));
vi.mock('@/components/connection/ConnectionPanel', () => ({ ConnectionPanel: nothing }));
vi.mock('@/components/shell/ConnectPopover', () => ({ ConnectPopover: nothing }));
vi.mock('@/components/shell/IntegrityNotice', () => ({ IntegrityBadge: nothing }));
vi.mock('@/components/shell/WindowPinControl', () => ({ WindowPinControl: nothing }));
vi.mock('@/components/MinimapToolbarButtons', () => ({ MinimapToolbarButtons: nothing }));
vi.mock('@/components/IslandToolbarButton', () => ({ IslandToolbarButton: nothing }));

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

function hasClass(element: WorkbenchElement, className: string): boolean {
  return element.className.split(/\s+/).includes(className);
}

/**
 * Evaluates the exact CSS sibling/descendant selector relationship used for macOS traffic-light clearance:
 * `[data-window-platform='macos'] .mp-shell-banners:empty ~ * .mp-nav-shell > .mp-nav-rail`
 */
function findMacosBannerClearedRails(root: WorkbenchElement): WorkbenchElement[] {
  const macRoots = root.querySelectorAll('[data-window-platform="macos"]');
  const matched: WorkbenchElement[] = [];

  for (const macRoot of macRoots) {
    for (const banners of macRoot.querySelectorAll('.mp-shell-banners')) {
      if (banners.childNodes.length !== 0) continue; // :empty
      const siblings = banners.parentNode?.childNodes ?? [];
      const bannerIdx = siblings.indexOf(banners);
      if (bannerIdx < 0) continue;
      for (const sibling of siblings.slice(bannerIdx + 1)) {
        if (!('querySelectorAll' in sibling)) continue;
        for (const navShell of (sibling as WorkbenchElement).querySelectorAll('.mp-nav-shell')) {
          for (const child of navShell.childNodes) {
            if ('className' in child && hasClass(child as WorkbenchElement, 'mp-nav-rail')) {
              matched.push(child as WorkbenchElement);
            }
          }
        }
      }
    }
  }
  return matched;
}

describe('macOS sidebar geometry and traffic-light clearance (#1822)', () => {
  let root: Root | null = null;

  afterEach(async () => {
    if (root) {
      await React.act(async () => root!.unmount());
      root = null;
    }
    vi.unstubAllGlobals();
  });

  it('removes legacy macOS sidebar geometry overrides while preserving banner and narrow-window traffic-light clearance', () => {
    const css = read('../src/maapetit.css');
    const libRs = read('../src-tauri/src/lib.rs');

    // Legacy macOS-only geometry divergences are removed so rail geometry matches Windows.
    expect(css).not.toMatch(/\[data-window-platform='macos'\]\s*\{\s*--mp-sidebar-collapsed-width:\s*80px;/s);
    expect(css).not.toContain("[data-window-platform='macos'] #desktop-sidebar[data-collapsed='true']");
    expect(css).not.toContain("[data-window-platform='macos'] .mp-nav-primary");
    expect(css).not.toMatch(/\[data-window-platform='macos'\]\s+\.mp-sidebar-caption\s*\{/);

    // Top banner keeps left clearance for native macOS traffic lights.
    expect(css).toMatch(
      /\[data-window-platform='macos'\]\s+\.mp-shell-banners:not\(:empty\)\s*\{\s*padding-left:\s*80px;\s*\}/s,
    );

    // Wide-window (>= 768px) rail offset applies ONLY when the top banner container is empty.
    expect(css).not.toMatch(
      /\[data-window-platform='macos'\]\s+\.mp-nav-shell\s*>\s*\.mp-nav-rail\s*\{[^}]*margin-top:\s*24px;/s,
    );
    expect(css).toMatch(
      /@media\s*\(min-width:\s*768px\)\s*\{[\s\S]*?\[data-window-platform='macos'\]\s+\.mp-shell-banners:empty\s*~\s*\*\s+\.mp-nav-shell\s*>\s*\.mp-nav-rail\s*\{\s*margin-top:\s*24px;\s*\}/s,
    );

    // Narrow-window (< 768px) keeps top clearance via .mp-sidebar-caption when no top banner is present.
    expect(css).toMatch(
      /@media\s*\(max-width:\s*767\.98px\)\s*\{\s*\[data-window-platform='macos'\]\s+\.mp-shell-banners:empty\s*~\s*\*\s+\.mp-nav-shell\s*>\s*\.mp-nav-rail\s+\.mp-sidebar-caption\s*\{\s*height:\s*34px;\s*flex-shrink:\s*0;\s*\}\s*\}/s,
    );

    // macOS native window keeps vibrancy + overlay title bar + traffic lights at (12, 18).
    expect(libRs).toContain('.effects(EffectsBuilder::new().effect(Effect::Sidebar).build())');
    expect(libRs).toContain('.traffic_light_position(LogicalPosition::new(12.0, 18.0))');
  });

  it('keeps custom title bar disabled on macOS and enabled on Windows Tauri', () => {
    vi.stubGlobal('window', { __TAURI__: {} });
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' });
    expect(hasCustomTitleBar()).toBe(false);

    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
    expect(hasCustomTitleBar()).toBe(true);
  });

  it('matches the real DesktopAppShell DOM structure when banners are empty and stops matching once a banner is rendered', async () => {
    const dom = makeWorkbenchDom();
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: 'Macintosh' });
    vi.stubGlobal(
      'window',
      Object.assign(dom.document.defaultView, {
        __TAURI__: {},
        matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
      }),
    );
    vi.stubGlobal('requestAnimationFrame', dom.scheduleFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.cancelFrame);
    useAppStore.setState({ currentPage: 'main' });

    const container = dom.document.body.appendChild(dom.document.createElement('div'));
    const { createRoot } = await import('react-dom/client');
    root = createRoot(container as unknown as HTMLElement);

    await React.act(async () => {
      root!.render(
        React.createElement(
          ShellProvider,
          null,
          React.createElement(DesktopAppShell, { globalModals: null, toaster: null }),
        ),
      );
    });

    const banners = dom.document.body.querySelectorAll('.mp-shell-banners')[0];
    expect(banners).toBeDefined();
    expect(banners.childNodes.length).toBe(0);

    // No top banner: both wide-window rail margin and narrow-window caption selectors match real DOM.
    const matchedWhenEmpty = findMacosBannerClearedRails(dom.document.body);
    expect(matchedWhenEmpty).toHaveLength(1);
    expect(matchedWhenEmpty[0].getAttribute('id')).toBe('desktop-sidebar');

    const caption = matchedWhenEmpty[0].querySelectorAll('.mp-sidebar-caption')[0];
    expect(caption).toBeDefined();
    expect(caption.getAttribute('data-tauri-drag-region')).not.toBeNull();

    // Non-empty top banner: banners:not(:empty) takes over traffic-light clearance and rail offset turns off.
    const injectedBanner = dom.document.createElement('div');
    banners.appendChild(injectedBanner);
    expect(banners.childNodes.length).toBe(1);
    expect(findMacosBannerClearedRails(dom.document.body)).toHaveLength(0);
  });
});
