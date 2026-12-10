import { useEffect, useMemo, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useShallow } from 'zustand/react/shallow';

import { useExplorationStore } from '@/services/explorationService';
import { useFishingStore } from '@/services/fishingService';
import { useAppStore } from '@/stores/appStore';
import { isTauri } from '@/utils/paths';
import { loggers } from '@/utils/logger';

/**
 * 在桌面端主窗口中同步独立调试悬浮窗的开关、显示时机、交互回写以及主窗口运行日志转发。
 */
export function useDebugOverlaySync(ready: boolean) {
  const {
    debugOverlay,
    setDebugOverlay,
    instances,
    instanceLogs,
    activeInstanceId,
    language,
    backendOS,
  } = useAppStore(
    useShallow((state) => ({
      debugOverlay: state.debugOverlay,
      setDebugOverlay: state.setDebugOverlay,
      instances: state.instances,
      instanceLogs: state.instanceLogs,
      activeInstanceId: state.activeInstanceId,
      language: state.language,
      backendOS: state.backendOS,
    })),
  );

  const quickFishingStatus = useFishingStore((state) => state.status);
  const explorationEnabled = useExplorationStore((state) => state.enabled);

  const taskRunning = useMemo(() => {
    if (quickFishingStatus !== 'idle') return true;
    if (explorationEnabled) return true;
    return instances.some((inst) => inst.isRunning);
  }, [quickFishingStatus, explorationEnabled, instances]);

  // 监听调试悬浮窗内的交互回写（拖动位置、点击抬头展开/收起、切换穿透锁定、明细日志过滤）
  useEffect(() => {
    // 调试悬浮窗仅 Windows 支持；Linux/macOS 不创建窗口，也不订阅或同步。
    if (!isTauri() || !ready || backendOS !== 'windows') return;
    let disposed = false;
    const unlisteners: Array<() => void> = [];

    void listen<{ position?: string; customX?: number; customY?: number }>(
      'debug-overlay-position-changed',
      (event) => {
        if (disposed || !event.payload) return;
        const { customX, customY } = event.payload;
        if (typeof customX === 'number' && typeof customY === 'number') {
          setDebugOverlay({
            position: 'custom',
            customX: Math.round(customX),
            customY: Math.round(customY),
          });
        }
      },
    ).then((fn) => {
      if (disposed) fn();
      else unlisteners.push(fn);
    });

    void listen<{ collapsed?: boolean }>('debug-overlay-collapsed-changed', (event) => {
      if (disposed || typeof event.payload?.collapsed !== 'boolean') return;
      setDebugOverlay({ collapsed: event.payload.collapsed });
    }).then((fn) => {
      if (disposed) fn();
      else unlisteners.push(fn);
    });

    void listen<{ clickThroughLocked?: boolean }>('debug-overlay-lock-changed', (event) => {
      if (disposed || typeof event.payload?.clickThroughLocked !== 'boolean') return;
      setDebugOverlay({ clickThroughLocked: event.payload.clickThroughLocked });
    }).then((fn) => {
      if (disposed) fn();
      else unlisteners.push(fn);
    });

    void listen<{ showDetailLogs?: boolean }>('debug-overlay-detail-changed', (event) => {
      if (disposed || typeof event.payload?.showDetailLogs !== 'boolean') return;
      setDebugOverlay({ showDetailLogs: event.payload.showDetailLogs });
    }).then((fn) => {
      if (disposed) fn();
      else unlisteners.push(fn);
    });

    return () => {
      disposed = true;
      unlisteners.forEach((fn) => fn());
    };
  }, [ready, backendOS, setDebugOverlay]);

  // 同步最新配置与显示态到 Rust 调试悬浮窗控制器
  useEffect(() => {
    // 调试悬浮窗仅 Windows 支持；Linux/macOS 不创建窗口，也不发送同步请求。
    if (!isTauri() || !ready || backendOS !== 'windows') return;
    const visible =
      debugOverlay.enabled && (debugOverlay.showMode === 'always' || taskRunning);

    void invoke('sync_debug_overlay', {
      options: {
        enabled: debugOverlay.enabled,
        visible,
        position: debugOverlay.position,
        customX: debugOverlay.customX ?? null,
        customY: debugOverlay.customY ?? null,
        collapsed: debugOverlay.collapsed,
        clickThroughLocked: debugOverlay.clickThroughLocked,
        opacity: debugOverlay.opacity / 100,
        headerHeight: 36,
        showDetailLogs: debugOverlay.showDetailLogs,
        maxLogLines: debugOverlay.maxLogLines,
        taskRunning,
        language,
      },
    }).catch((err) => {
      loggers.app.warn('同步调试悬浮窗失败:', err);
    });
  }, [ready, backendOS, debugOverlay, taskRunning, language]);

  // 当调试悬浮窗开启时，将主窗口新增的运行日志增量转发到调试悬浮窗缓冲（关闭时零开销）
  const lastSeenLogIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!isTauri() || !ready || backendOS !== 'windows' || !debugOverlay.enabled) {
      lastSeenLogIdsRef.current.clear();
      return;
    }

    const activeInst =
      instances.find((i) => i.isRunning) ??
      instances.find((i) => i.id === activeInstanceId) ??
      instances[0];
    if (!activeInst) return;

    const instLogs = instanceLogs[activeInst.id] ?? [];
    const recent = instLogs.slice(-30);
    const seen = lastSeenLogIdsRef.current;

    // 首次开启时仅补发最近 12 条，其余记为已见
    if (seen.size === 0) {
      const seedStart = Math.max(0, recent.length - 12);
      recent.forEach((entry, idx) => {
        seen.add(entry.id);
        if (idx >= seedStart) {
          void invoke('push_debug_overlay_ui_log', {
            entry: {
              id: entry.id,
              ts:
                entry.timestamp instanceof Date
                  ? entry.timestamp.toISOString()
                  : String(entry.timestamp),
              level: entry.type,
              detail: false,
              message: entry.message,
              source: 'ui',
            },
          }).catch(() => {});
        }
      });
      return;
    }

    for (const entry of recent) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      if (seen.size > 400) {
        const first = seen.values().next().value;
        if (first) seen.delete(first);
      }
      void invoke('push_debug_overlay_ui_log', {
        entry: {
          id: entry.id,
          ts:
            entry.timestamp instanceof Date
              ? entry.timestamp.toISOString()
              : String(entry.timestamp),
          level: entry.type,
          detail: false,
          message: entry.message,
          source: 'ui',
        },
      }).catch(() => {});
    }
  }, [ready, backendOS, debugOverlay.enabled, instances, instanceLogs, activeInstanceId]);
}
