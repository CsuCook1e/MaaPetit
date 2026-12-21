import { useEffect } from 'react';
import { useAppStore } from '@/stores/appStore';
import { invoke } from '@tauri-apps/api/core';
import { loggers } from '@/utils/logger';
import { applyTheme } from '@/themes';
import { isTauri, isValidWindowSize, getWindowSize, getWindowPosition } from '@/utils/windowUtils';
import { isWindowsOS } from '@/utils/paths';
import type { AppBindings } from './useAppBindings';

const log = loggers.app;

export function useWindowPreferences(bindings: AppBindings) {
  const { theme, interfaceMotionEnabled, setWindowSizeStore, setWindowPositionStore } = bindings;
  useEffect(() => {
    if (interfaceMotionEnabled) {
      delete document.documentElement.dataset.mpMotion;
    } else {
      document.documentElement.dataset.mpMotion = 'off';
    }
  }, [interfaceMotionEnabled]);

  // 主题变化时更新 DOM
  useEffect(() => {
    const syncBackground = () => {
      if (!isTauri() || !isWindowsOS()) return;
      const color = document.documentElement.style.getPropertyValue('--color-bg-canvas');
      if (color) {
        const dark = document.documentElement.classList.contains('dark');
        void invoke<boolean>('set_main_canvas', { color, dark }).then((enabled) => {
          if (enabled) document.documentElement.dataset.systemBackdrop = 'mica';
          else delete document.documentElement.dataset.systemBackdrop;
        }).catch(err => log.warn('同步窗口背景色失败:', err));
      }
    };
    syncBackground();
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handleSystemThemeChange = (e: MediaQueryListEvent) => {
      if (theme === 'system') {
        const mode = e.matches ? 'dark' : 'light';
        const { accentColor } = useAppStore.getState();
        applyTheme(mode, accentColor);
        syncBackground();
      }
    };
    mediaQuery.addEventListener('change', handleSystemThemeChange);
    return () => {
      mediaQuery.removeEventListener('change', handleSystemThemeChange);
    };
  }, [theme]);

  // 监听窗口大小和位置变化
  useEffect(() => {
    if (!isTauri()) return;

    let disposed = false;
    const unlisteners: Array<() => void> = [];
    let resizeTimeout: ReturnType<typeof setTimeout> | null = null;
    let moveTimeout: ReturnType<typeof setTimeout> | null = null;

    const register = (unlisten: () => void) => {
      if (disposed) {
        unlisten();
        return false;
      }
      unlisteners.push(unlisten);
      return true;
    };

    const setupListener = async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        if (disposed) return;

        const currentWindow = getCurrentWindow();
        const shouldSkipPersistence = async () => {
          // 最大化或最小化时不保存窗口几何状态（Windows 最小化会上报异常坐标与零尺寸）
          if (await currentWindow.isMaximized()) return true;
          if (disposed) return true;
          if (await currentWindow.isMinimized()) return true;
          return disposed;
        };

        const unlistenResize = await currentWindow.onResized(() => {
          if (disposed) return;
          if (resizeTimeout) {
            clearTimeout(resizeTimeout);
          }
          resizeTimeout = setTimeout(async () => {
            if (disposed) return;
            if (await shouldSkipPersistence()) return;

            const size = await getWindowSize();
            if (disposed) return;
            if (size && isValidWindowSize(size.width, size.height)) {
              setWindowSizeStore(size);
            }
          }, 500);
        });
        if (!register(unlistenResize)) return;

        const unlistenMove = await currentWindow.onMoved(() => {
          if (disposed) return;
          if (moveTimeout) {
            clearTimeout(moveTimeout);
          }
          moveTimeout = setTimeout(async () => {
            if (disposed) return;
            if (await shouldSkipPersistence()) return;

            const position = await getWindowPosition();
            if (disposed) return;
            if (position) {
              setWindowPositionStore(position);
            }
          }, 500);
        });
        if (!register(unlistenMove)) return;
      } catch (err) {
        log.warn('监听窗口大小/位置变化失败:', err);
      }
    };

    setupListener();

    return () => {
      disposed = true;
      for (const unlisten of unlisteners.splice(0)) {
        unlisten();
      }
      if (resizeTimeout) {
        clearTimeout(resizeTimeout);
        resizeTimeout = null;
      }
      if (moveTimeout) {
        clearTimeout(moveTimeout);
        moveTimeout = null;
      }
    };
  }, [setWindowSizeStore, setWindowPositionStore]);
}
