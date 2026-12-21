import { useEffect } from 'react';
import { useAppStore } from '@/stores/appStore';
import { loggers } from '@/utils/logger';
import { isTauri } from '@/utils/windowUtils';

const log = loggers.app;

export function useTrayCommands() {
  // 监听托盘菜单事件（开始/停止任务）
  useEffect(() => {
    if (!isTauri()) return;

    let disposed = false;
    const unlisteners: Array<() => void> = [];
    const register = (unlisten: () => void) => {
      if (disposed) {
        unlisten();
        return false;
      }
      unlisteners.push(unlisten);
      return true;
    };

    const setupTrayListeners = async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        if (disposed) return;

        const unlistenRestore = await listen('tray-restore-clicks', () => {
          if (disposed) return;
          useAppStore.getState().setWindowPin({ clickThrough: false });
        });
        if (!register(unlistenRestore)) return;

        const unlistenStart = await listen('tray-start-tasks', () => {
          if (disposed) return;
          log.info('收到托盘开始任务事件');
          document.dispatchEvent(
            new CustomEvent('mxu-start-tasks', { detail: { source: 'tray' } }),
          );
        });
        if (!register(unlistenStart)) return;

        const unlistenStop = await listen('tray-stop-tasks', () => {
          if (disposed) return;
          log.info('收到托盘停止任务事件');
          document.dispatchEvent(new CustomEvent('mxu-stop-tasks', { detail: { source: 'tray' } }));
        });
        if (!register(unlistenStop)) return;

        log.info('托盘事件监听已注册');
      } catch (err) {
        log.warn('注册托盘事件监听失败:', err);
      }
    };

    setupTrayListeners();

    return () => {
      disposed = true;
      for (const unlisten of unlisteners.splice(0)) {
        unlisten();
      }
    };
  }, []);
}
