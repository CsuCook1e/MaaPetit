import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

const mocks = vi.hoisted(() => ({
  effects: [] as Array<() => (() => void) | void>,
  listen: vi.fn(),
  onResized: vi.fn(),
  onMoved: vi.fn(),
  isMaximized: vi.fn(),
  isMinimized: vi.fn(),
  getWindowSize: vi.fn(),
  getWindowPosition: vi.fn(),
  setWindowPin: vi.fn(),
}));

vi.mock('react', () => ({
  useEffect: (effect: () => (() => void) | void) => {
    mocks.effects.push(effect);
  },
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: mocks.listen,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(false),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    onResized: mocks.onResized,
    onMoved: mocks.onMoved,
    isMaximized: mocks.isMaximized,
    isMinimized: mocks.isMinimized,
  }),
}));

vi.mock('@/stores/appStore', () => ({
  useAppStore: {
    getState: () => ({
      setWindowPin: mocks.setWindowPin,
      accentColor: 'blue',
    }),
  },
}));

vi.mock('@/utils/logger', () => ({
  loggers: {
    app: {
      info: vi.fn(),
      warn: vi.fn(),
    },
  },
}));

vi.mock('@/themes', () => ({
  applyTheme: vi.fn(),
}));

vi.mock('@/utils/paths', () => ({
  isWindowsOS: () => false,
}));

vi.mock('@/utils/windowUtils', () => ({
  isTauri: () => true,
  isValidWindowSize: (width: number, height: number) => width >= 800 && height >= 500,
  getWindowSize: mocks.getWindowSize,
  getWindowPosition: mocks.getWindowPosition,
}));

import { useTrayCommands } from '@/hooks/app/useTrayCommands';
import { useWindowPreferences } from '@/hooks/app/useWindowPreferences';
import type { AppBindings } from '@/hooks/app/useAppBindings';

describe('useTrayCommands', () => {
  let cleanups: Array<(() => void) | void> = [];

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.effects.length = 0;
    cleanups = [];
  });

  afterEach(() => {
    for (const cleanup of cleanups) {
      cleanup?.();
    }
    vi.unstubAllGlobals();
  });

  it('skips registering listeners when unmounted before dynamic import resolves', async () => {
    useTrayCommands();
    for (const effect of mocks.effects) {
      cleanups.push(effect());
    }

    // Unmount synchronously before import('@tauri-apps/api/event') resolves
    cleanups.pop()?.();
    await flushMicrotasks(20);

    expect(mocks.listen).not.toHaveBeenCalled();
  });

  it('immediately unlistens when unmounted before async listen resolves and skips subsequent listeners', async () => {
    const restoreDeferred = deferred<() => void>();
    const unlistenRestore = vi.fn();
    let restoreHandler: (() => void) | undefined;

    mocks.listen.mockImplementationOnce((_event: string, handler: () => void) => {
      restoreHandler = handler;
      return restoreDeferred.promise;
    });

    useTrayCommands();
    for (const effect of mocks.effects) {
      cleanups.push(effect());
    }

    // Wait for dynamic import to resolve and the first listen() call to start
    await vi.waitFor(() => {
      expect(mocks.listen).toHaveBeenCalledTimes(1);
    });

    // Unmount before the first listen() resolves
    cleanups.pop()?.();

    restoreDeferred.resolve(unlistenRestore);
    await flushMicrotasks(20);

    expect(unlistenRestore).toHaveBeenCalledTimes(1);
    // Should not proceed to register tray-start-tasks or tray-stop-tasks
    expect(mocks.listen).toHaveBeenCalledTimes(1);

    // Even if a stale event arrives before unlisten takes effect, handler is a no-op
    restoreHandler?.();
    expect(mocks.setWindowPin).not.toHaveBeenCalled();
  });

  it('cleans up earlier listeners and immediately unlistens a late second listener on unmount', async () => {
    const startDeferred = deferred<() => void>();
    const unlistenRestore = vi.fn();
    const unlistenStart = vi.fn();

    mocks.listen
      .mockResolvedValueOnce(unlistenRestore)
      .mockImplementationOnce(() => startDeferred.promise);

    useTrayCommands();
    for (const effect of mocks.effects) {
      cleanups.push(effect());
    }

    // Let tray-restore-clicks finish and tray-start-tasks start awaiting
    await vi.waitFor(() => {
      expect(mocks.listen).toHaveBeenCalledTimes(2);
    });
    expect(unlistenRestore).not.toHaveBeenCalled();

    // Unmount while tray-start-tasks is still pending
    cleanups.pop()?.();
    expect(unlistenRestore).toHaveBeenCalledTimes(1);

    startDeferred.resolve(unlistenStart);
    await flushMicrotasks(20);

    expect(unlistenStart).toHaveBeenCalledTimes(1);
    expect(mocks.listen).toHaveBeenCalledTimes(2);
  });
});

describe('useWindowPreferences', () => {
  let cleanups: Array<(() => void) | void> = [];
  const setWindowSizeStore = vi.fn();
  const setWindowPositionStore = vi.fn();

  function makeBindings(): AppBindings {
    return {
      theme: 'light',
      interfaceMotionEnabled: true,
      setWindowSizeStore,
      setWindowPositionStore,
    } as unknown as AppBindings;
  }

  function mountWindowPreferences() {
    vi.stubGlobal('document', {
      documentElement: {
        dataset: {},
        style: { getPropertyValue: () => '' },
        classList: { contains: () => false },
      },
    });
    vi.stubGlobal('window', {
      matchMedia: () => ({
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    });

    useWindowPreferences(makeBindings());
    // The 3rd effect in useWindowPreferences registers resize/move listeners
    const listenerCleanup = mocks.effects[2]();
    cleanups.push(listenerCleanup);
    return listenerCleanup;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mocks.effects.length = 0;
    cleanups = [];
    mocks.isMaximized.mockResolvedValue(false);
    mocks.isMinimized.mockResolvedValue(false);
    mocks.getWindowSize.mockResolvedValue({ width: 1200, height: 800 });
    mocks.getWindowPosition.mockResolvedValue({ x: 100, y: 120 });
  });

  afterEach(() => {
    for (const cleanup of cleanups) {
      cleanup?.();
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('immediately unlistens when unmounted before async onResized resolves and skips onMoved', async () => {
    const resizeDeferred = deferred<() => void>();
    const unlistenResize = vi.fn();
    mocks.onResized.mockReturnValueOnce(resizeDeferred.promise);

    const cleanup = mountWindowPreferences();
    await flushMicrotasks(20);
    expect(mocks.onResized).toHaveBeenCalledTimes(1);

    cleanup?.();
    cleanups.pop();

    resizeDeferred.resolve(unlistenResize);
    await flushMicrotasks(20);

    expect(unlistenResize).toHaveBeenCalledTimes(1);
    expect(mocks.onMoved).not.toHaveBeenCalled();
  });

  it('cleans up resize listener and immediately unlistens late onMoved on unmount', async () => {
    const moveDeferred = deferred<() => void>();
    const unlistenResize = vi.fn();
    const unlistenMove = vi.fn();
    mocks.onResized.mockResolvedValueOnce(unlistenResize);
    mocks.onMoved.mockReturnValueOnce(moveDeferred.promise);

    const cleanup = mountWindowPreferences();
    await flushMicrotasks(20);
    expect(mocks.onResized).toHaveBeenCalledTimes(1);
    expect(mocks.onMoved).toHaveBeenCalledTimes(1);

    cleanup?.();
    cleanups.pop();
    expect(unlistenResize).toHaveBeenCalledTimes(1);

    moveDeferred.resolve(unlistenMove);
    await flushMicrotasks(20);
    expect(unlistenMove).toHaveBeenCalledTimes(1);
  });

  it('skips persisting size and position while window is minimized', async () => {
    let resizeHandler!: () => void;
    let moveHandler!: () => void;
    mocks.onResized.mockImplementationOnce(async (cb: () => void) => {
      resizeHandler = cb;
      return vi.fn();
    });
    mocks.onMoved.mockImplementationOnce(async (cb: () => void) => {
      moveHandler = cb;
      return vi.fn();
    });
    mocks.isMinimized.mockResolvedValue(true);
    mocks.getWindowPosition.mockResolvedValue({ x: -32000, y: -32000 });
    mocks.getWindowSize.mockResolvedValue({ width: 0, height: 0 });

    mountWindowPreferences();
    await flushMicrotasks(20);

    resizeHandler();
    moveHandler();
    await vi.advanceTimersByTimeAsync(500);

    expect(mocks.isMinimized).toHaveBeenCalledTimes(2);
    expect(mocks.getWindowSize).not.toHaveBeenCalled();
    expect(mocks.getWindowPosition).not.toHaveBeenCalled();
    expect(setWindowSizeStore).not.toHaveBeenCalled();
    expect(setWindowPositionStore).not.toHaveBeenCalled();
  });

  it('persists size and position when window is neither maximized nor minimized', async () => {
    let resizeHandler!: () => void;
    let moveHandler!: () => void;
    mocks.onResized.mockImplementationOnce(async (cb: () => void) => {
      resizeHandler = cb;
      return vi.fn();
    });
    mocks.onMoved.mockImplementationOnce(async (cb: () => void) => {
      moveHandler = cb;
      return vi.fn();
    });

    mountWindowPreferences();
    await flushMicrotasks(20);

    resizeHandler();
    moveHandler();
    await vi.advanceTimersByTimeAsync(500);

    expect(setWindowSizeStore).toHaveBeenCalledExactlyOnceWith({ width: 1200, height: 800 });
    expect(setWindowPositionStore).toHaveBeenCalledExactlyOnceWith({ x: 100, y: 120 });
  });

  it('does not persist after unmount even if in-flight window geometry awaits resolve later', async () => {
    let resizeHandler!: () => void;
    const minDeferred = deferred<boolean>();
    mocks.onResized.mockImplementationOnce(async (cb: () => void) => {
      resizeHandler = cb;
      return vi.fn();
    });
    mocks.onMoved.mockResolvedValueOnce(vi.fn());
    mocks.isMinimized.mockReturnValueOnce(minDeferred.promise);

    const cleanup = mountWindowPreferences();
    await flushMicrotasks(20);

    resizeHandler();
    await vi.advanceTimersByTimeAsync(500);

    cleanup?.();
    cleanups.pop();

    minDeferred.resolve(false);
    await flushMicrotasks(20);

    expect(mocks.getWindowSize).not.toHaveBeenCalled();
    expect(setWindowSizeStore).not.toHaveBeenCalled();
  });
});
