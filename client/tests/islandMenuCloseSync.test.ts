import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLanguage as setLocaleLanguage } from '@/i18n';
import { makeWorkbenchDom, WorkbenchElement } from './stubs/workbenchDom';

type EventHandler<T = unknown> = (event: { payload: T }) => void;
const listeners = new Map<string, Set<EventHandler>>();

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, handler: EventHandler) => {
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }),
  emit: vi.fn(async () => {}),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string) => {
    if (cmd === 'begin_fishing_overlay_sync_session') return 1;
    return undefined;
  }),
}));

vi.mock('sonner', () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  },
}));

function emitTauriEvent(event: string, payload: unknown) {
  for (const handler of listeners.get(event) ?? []) {
    handler({ payload });
  }
}

describe('island menu close action syncs overlay enabled state', () => {
  let dom: ReturnType<typeof makeWorkbenchDom>;
  let root: Root;

  beforeEach(async () => {
    listeners.clear();
    dom = makeWorkbenchDom();
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('window', dom.document.defaultView);
    vi.stubGlobal('HTMLElement', WorkbenchElement);
    Object.assign(dom.document.defaultView, {
      HTMLElement: WorkbenchElement,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
      __TAURI__: {},
    });
    const container = dom.document.body.appendChild(dom.document.createElement('div'));
    const { createRoot } = await import('react-dom/client');
    root = createRoot(container as unknown as HTMLElement);
    setLocaleLanguage('zh-CN');
  });

  afterEach(async () => {
    if (root) await React.act(async () => root.unmount());
    listeners.clear();
    vi.unstubAllGlobals();
    setLocaleLanguage('zh-CN');
  });

  it('disables fishingOverlay.enabled and updates sidebar toggle when fishing-overlay-enabled-changed arrives', async () => {
    const { useAppStore } = await import('@/stores/appStore');
    const { FishingOverlaySyncBridge } = await import('@/hooks/useFishingOverlaySync');
    const { IslandToolbarButton } = await import('@/components/IslandToolbarButton');

    useAppStore.setState({
      backendOS: 'windows',
      fishingOverlay: {
        ...useAppStore.getState().fishingOverlay,
        enabled: true,
        uiMode: 'dynamic-island',
      },
      fishingOverlayPreview: true,
    });

    await React.act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(FishingOverlaySyncBridge, { ready: true }),
          React.createElement(IslandToolbarButton),
        ),
      );
    });

    const getBtn = () =>
      dom.document.body
        .elements('button')
        .find((el) => el.getAttribute('data-testid') === 'sidebar-island-toggle');

    expect(getBtn()?.getAttribute('aria-pressed')).toBe('true');
    expect(listeners.get('fishing-overlay-enabled-changed')?.size).toBe(1);

    await React.act(async () => {
      emitTauriEvent('fishing-overlay-enabled-changed', { enabled: false });
    });

    expect(useAppStore.getState().fishingOverlay.enabled).toBe(false);
    expect(useAppStore.getState().fishingOverlayPreview).toBe(false);
    expect(getBtn()?.getAttribute('aria-pressed')).toBe('false');
    expect(getBtn()?.getAttribute('aria-label')).toBe('开启灵动岛');
  });

  it('disables debugOverlay.enabled when debug-overlay-enabled-changed arrives', async () => {
    const { useAppStore } = await import('@/stores/appStore');
    const { DebugOverlaySyncBridge } = await import('@/components/DebugOverlaySyncBridge');

    useAppStore.setState({
      backendOS: 'windows',
      debugOverlay: {
        ...useAppStore.getState().debugOverlay,
        enabled: true,
        island: true,
      },
    });

    await React.act(async () => {
      root.render(React.createElement(DebugOverlaySyncBridge, { ready: true }));
    });

    expect(listeners.get('debug-overlay-enabled-changed')?.size).toBe(1);

    await React.act(async () => {
      emitTauriEvent('debug-overlay-enabled-changed', { enabled: false });
    });

    expect(useAppStore.getState().debugOverlay.enabled).toBe(false);
  });
});
