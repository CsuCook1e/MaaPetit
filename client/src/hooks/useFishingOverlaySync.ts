import { useEffect, useMemo } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useShallow } from 'zustand/react/shallow';

import { useExplorationStore } from '@/services/explorationService';
import { useFishingStore } from '@/services/fishingService';
import { useAppStore } from '@/stores/appStore';
import { isTauri } from '@/utils/paths';
import { loggers } from '@/utils/logger';

const FISHING_TASK_ENTRIES = new Set([
  'MaaPetit_Fishing',
  'MaaPetit_CoastalFishing',
  'MaaPetit_BazaarBridgeFishing',
]);

/**
 * 在桌面端主窗口中同步钓鱼数据悬浮窗的开关、显示时机、交互状态与自由拖动位置回写。
 */
export function useFishingOverlaySync(ready: boolean) {
  const {
    fishingOverlay,
    setFishingOverlay,
    instances,
    projectInterface,
    explorationSettings,
    language,
  } = useAppStore(
    useShallow((state) => ({
      fishingOverlay: state.fishingOverlay,
      setFishingOverlay: state.setFishingOverlay,
      instances: state.instances,
      projectInterface: state.projectInterface,
      explorationSettings: state.explorationSettings,
      language: state.language,
    })),
  );

  const quickFishingStatus = useFishingStore((state) => state.status);
  const explorationEnabled = useExplorationStore((state) => state.enabled);

  const fishingActive = useMemo(() => {
    if (quickFishingStatus !== 'idle') return true;
    if (explorationEnabled && explorationSettings?.AssistFishing) return true;

    const taskEntriesByName = new Map<string, string>();
    for (const def of projectInterface?.task ?? []) {
      taskEntriesByName.set(def.name, def.entry);
    }

    for (const inst of instances) {
      if (!inst.isRunning) continue;
      for (const task of inst.selectedTasks) {
        if (!task.enabled) continue;
        const entry = taskEntriesByName.get(task.taskName) ?? '';
        if (
          FISHING_TASK_ENTRIES.has(entry) ||
          /fishing/i.test(task.taskName) ||
          /钓鱼/.test(task.customName ?? '')
        ) {
          return true;
        }
      }
    }
    return false;
  }, [
    quickFishingStatus,
    explorationEnabled,
    explorationSettings,
    instances,
    projectInterface,
  ]);

  // 监听悬浮窗内的交互回写（拖动位置、点击抬头展开/收起、切换穿透锁定）
  useEffect(() => {
    if (!isTauri() || !ready) return;
    let disposed = false;
    const unlisteners: Array<() => void> = [];

    void listen<{ position?: string; customX?: number; customY?: number }>(
      'fishing-overlay-position-changed',
      (event) => {
        if (disposed || !event.payload) return;
        const { customX, customY } = event.payload;
        if (typeof customX === 'number' && typeof customY === 'number') {
          setFishingOverlay({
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

    void listen<{ collapsed?: boolean }>('fishing-overlay-collapsed-changed', (event) => {
      if (disposed || typeof event.payload?.collapsed !== 'boolean') return;
      setFishingOverlay({ collapsed: event.payload.collapsed });
    }).then((fn) => {
      if (disposed) fn();
      else unlisteners.push(fn);
    });

    void listen<{ clickThroughLocked?: boolean }>('fishing-overlay-lock-changed', (event) => {
      if (disposed || typeof event.payload?.clickThroughLocked !== 'boolean') return;
      setFishingOverlay({ clickThroughLocked: event.payload.clickThroughLocked });
    }).then((fn) => {
      if (disposed) fn();
      else unlisteners.push(fn);
    });

    return () => {
      disposed = true;
      unlisteners.forEach((fn) => fn());
    };
  }, [ready, setFishingOverlay]);

  // 同步最新配置与显示态到 Rust 悬浮窗控制器
  useEffect(() => {
    if (!isTauri() || !ready) return;
    const visible =
      fishingOverlay.enabled &&
      (fishingOverlay.showMode === 'always' || fishingActive);

    void invoke('sync_fishing_overlay', {
      options: {
        enabled: fishingOverlay.enabled,
        visible,
        position: fishingOverlay.position,
        customX: fishingOverlay.customX ?? null,
        customY: fishingOverlay.customY ?? null,
        collapsed: fishingOverlay.collapsed,
        clickThroughLocked: fishingOverlay.clickThroughLocked,
        opacity: fishingOverlay.opacity / 100,
        headerHeight: 36,
        fishingActive,
        language,
      },
    }).catch((err) => {
      loggers.app.warn('同步钓鱼数据悬浮窗失败:', err);
    });
  }, [ready, fishingOverlay, fishingActive, language]);
}
