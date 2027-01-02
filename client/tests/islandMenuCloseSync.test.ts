import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLanguage as setLocaleLanguage } from '@/i18n';
import { makeWorkbenchDom, WorkbenchElement } from './stubs/workbenchDom';

type EventHandler<T = unknown> = (event: { payload: T }) => void;
const listeners = new Map<string, Set<EventHandler>>();
const invokeCalls: Array<{ cmd: string; args: unknown }> = [];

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
  invoke: vi.fn(async (cmd: string, args?: unknown) => {
    invokeCalls.push({ cmd, args });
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
  for (const handler of [...(listeners.get(event) ?? [])]) {
    handler({ payload });
  }
}

describe('island menu close action syncs overlay enabled state', () => {
  let dom: ReturnType<typeof makeWorkbenchDom>;
  let root: Root;

  beforeEach(async () => {
    listeners.clear();
    invokeCalls.length = 0;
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
    invokeCalls.length = 0;
    vi.unstubAllGlobals();
    setLocaleLanguage('zh-CN');
  });

  it('disables fishingOverlay, rejects malformed payloads, cleans up listeners, and increments enabledEpoch on re-enable', async () => {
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

    const fishingSyncs = () =>
      invokeCalls
        .filter((call) => call.cmd === 'sync_fishing_overlay')
        .map((call) => (call.args as { options: { enabled: boolean; enabledEpoch: number; visible: boolean } }).options);

    await vi.waitFor(() => {
      expect(fishingSyncs().length).toBeGreaterThanOrEqual(1);
    });
    expect(fishingSyncs().at(-1)).toMatchObject({ enabled: true, enabledEpoch: 1 });

    // Non-boolean payloads must be ignored without mutating store state.
    for (const badPayload of [null, undefined, {}, { enabled: 'false' }, { enabled: 0 }]) {
      await React.act(async () => {
        emitTauriEvent('fishing-overlay-enabled-changed', badPayload);
      });
      expect(useAppStore.getState().fishingOverlay.enabled).toBe(true);
    }

    const syncCountBeforeClose = fishingSyncs().length;
    await React.act(async () => {
      emitTauriEvent('fishing-overlay-enabled-changed', { enabled: false });
    });

    expect(useAppStore.getState().fishingOverlay.enabled).toBe(false);
    expect(useAppStore.getState().fishingOverlayPreview).toBe(false);
    expect(getBtn()?.getAttribute('aria-pressed')).toBe('false');
    expect(getBtn()?.getAttribute('aria-label')).toBe('开启灵动岛');
    // Listeners unsubscribe cleanly when disabled (zero idle overhead).
    expect(listeners.get('fishing-overlay-enabled-changed')?.size).toBe(0);

    await vi.waitFor(() => {
      expect(fishingSyncs().length).toBe(syncCountBeforeClose + 1);
    });
    expect(fishingSyncs().at(-1)).toMatchObject({ enabled: false, visible: false, enabledEpoch: 1 });

    // Re-enabling from the sidebar immediately increments enabledEpoch and re-subscribes.
    const syncCountBeforeReenable = fishingSyncs().length;
    await React.act(async () => {
      getBtn()!.click();
    });

    expect(useAppStore.getState().fishingOverlay.enabled).toBe(true);
    expect(getBtn()?.getAttribute('aria-pressed')).toBe('true');
    expect(listeners.get('fishing-overlay-enabled-changed')?.size).toBe(1);
    await vi.waitFor(() => {
      expect(fishingSyncs().length).toBe(syncCountBeforeReenable + 1);
    });
    expect(fishingSyncs().at(-1)).toMatchObject({ enabled: true, enabledEpoch: 2 });

    // Unmounting cleans up listeners cleanly.
    await React.act(async () => {
      root.unmount();
    });
    expect(listeners.get('fishing-overlay-enabled-changed')?.size).toBe(0);
  });

  it('disables debugOverlay, rejects malformed payloads, cleans up listeners, and increments enabledEpoch on re-enable', async () => {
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

    const debugSyncs = () =>
      invokeCalls
        .filter((call) => call.cmd === 'sync_debug_overlay')
        .map((call) => (call.args as { options: { enabled: boolean; enabledEpoch: number; visible: boolean } }).options);

    expect(listeners.get('debug-overlay-enabled-changed')?.size).toBe(1);
    expect(debugSyncs().at(-1)).toMatchObject({ enabled: true, enabledEpoch: 1 });

    for (const badPayload of [null, {}, { enabled: 'false' }, { enabled: 0 }]) {
      await React.act(async () => {
        emitTauriEvent('debug-overlay-enabled-changed', badPayload);
      });
      expect(useAppStore.getState().debugOverlay.enabled).toBe(true);
    }

    const syncCountBeforeClose = debugSyncs().length;
    await React.act(async () => {
      emitTauriEvent('debug-overlay-enabled-changed', { enabled: false });
    });

    expect(useAppStore.getState().debugOverlay.enabled).toBe(false);
    expect(listeners.get('debug-overlay-enabled-changed')?.size).toBe(0);
    expect(debugSyncs().length).toBe(syncCountBeforeClose + 1);
    expect(debugSyncs().at(-1)).toMatchObject({ enabled: false, visible: false, enabledEpoch: 1 });

    // Re-enabling advances enabledEpoch to 2 and re-mounts the active listener.
    await React.act(async () => {
      useAppStore.getState().setDebugOverlay({ enabled: true });
    });
    expect(listeners.get('debug-overlay-enabled-changed')?.size).toBe(1);
    expect(debugSyncs().at(-1)).toMatchObject({ enabled: true, enabledEpoch: 2 });

    await React.act(async () => {
      root.unmount();
    });
    expect(listeners.get('debug-overlay-enabled-changed')?.size).toBe(0);
  });
});
