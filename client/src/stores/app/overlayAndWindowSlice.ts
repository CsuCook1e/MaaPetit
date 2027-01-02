import {
  clampAddTaskPanelHeight,
  clampHdrBrightness,
  defaultFishingOverlaySettings,
  normalizeDebugOverlaySettings,
  normalizeFishingOverlaySettings,
  normalizeHdrCaptureMode,
  normalizeWindowPinSettings,
  type HdrCaptureMode,
} from '@/types/config';
import { loggers } from '@/utils/logger';
import { invoke } from '@tauri-apps/api/core';
import { patchWebUILayout } from '@/stores/appearanceStorage';
import { isTauri } from '@/utils/paths';
import type { AppState } from '../types';
import type { AppStore } from './storeTypes';

export async function syncHdrCaptureSettings(mode: HdrCaptureMode, brightness: number): Promise<void> {
  if (!isTauri()) return;
  await invoke('set_hdr_capture_settings', { mode, brightness: clampHdrBrightness(brightness) });
}

/** 将“最小化到托盘”设置同步到 Tauri 后端；非 Tauri 环境（WebUI）无托盘，直接跳过 */
export async function syncMinimizeToTray(enabled: boolean): Promise<void> {
  if (!isTauri()) return;
  await invoke('set_minimize_to_tray', { enabled });
}

export function createOverlayAndWindowSlice(set: AppStore['setState'], get: AppStore['getState']) {
  return {
    // 右侧面板折叠状态
    toggleSidePanelExpanded: () => {
      set((state) => ({ sidePanelExpanded: !state.sidePanelExpanded }));
      if (!isTauri()) patchWebUILayout({ sidePanelExpanded: get().sidePanelExpanded });
    },

    // 右侧面板宽度和折叠状态
    setRightPanelWidth: (width) => {
      set({ rightPanelWidth: width });
      if (!isTauri()) patchWebUILayout({ rightPanelWidth: width });
    },
    setRightPanelCollapsed: (collapsed) => {
      set({ rightPanelCollapsed: collapsed });
      if (!isTauri()) patchWebUILayout({ rightPanelCollapsed: collapsed });
    },

    // 添加任务面板高度
    setAddTaskPanelHeight: (height) => {
      const clamped = clampAddTaskPanelHeight(height);
      set({ addTaskPanelHeight: clamped });
      if (!isTauri()) patchWebUILayout({ addTaskPanelHeight: clamped });
    },

    // 卡片展开状态
    setConnectionPanelExpanded: (expanded) => {
      set({ connectionPanelExpanded: expanded });
      if (!isTauri()) patchWebUILayout({ connectionPanelExpanded: expanded });
    },

    // 窗口大小
    setWindowSize: (size) => {
      set({ windowSize: size });
      if (!isTauri()) patchWebUILayout({ windowSize: size });
    },

    // 窗口位置
    setWindowPosition: (position) => {
      set({ windowPosition: position });
      if (!isTauri()) patchWebUILayout({ windowPosition: position });
    },

    // 独立调试信息悬浮窗
    setDebugOverlay: (patch) =>
      set((state) => ({
        debugOverlay: normalizeDebugOverlaySettings({ ...state.debugOverlay, ...patch }),
      })),

    // 托盘设置
    setMinimizeToTray: async (enabled) => {
      set({ minimizeToTray: enabled });
      try {
        await syncMinimizeToTray(enabled);
      } catch (err) {
        loggers.app.error('设置托盘选项失败:', err);
      }
    },

    // Windows HDR 画面兼容设置（亮度与 auto<->force 热更新，无需重连）
    setHdrCaptureMode: (mode) => {
      const normalized = normalizeHdrCaptureMode(mode);
      set({ hdrCaptureMode: normalized });
      syncHdrCaptureSettings(normalized, get().hdrBrightness).catch((err) => {
        loggers.app.warn('更新 HDR 采集模式失败:', err);
      });
    },
    setHdrBrightness: (brightness) => {
      const clamped = clampHdrBrightness(brightness);
      set({ hdrBrightness: clamped });
      syncHdrCaptureSettings(get().hdrCaptureMode, clamped).catch((err) => {
        loggers.app.warn('更新 HDR 亮度补偿失败:', err);
      });
    },

    // 手动选择的游戏窗口（可指向 Moonlight 等串流窗口）；为空时沿用自动识别
    setSelectedWindow: (selected) => set({ selectedWindow: selected }),

    // 钓鱼数据悬浮窗设置
    fishingOverlayPreview: false,
    fishingOverlayPreviewResetNonce: 0,
    setFishingOverlay: (patch) =>
      set((state) => {
        const next = normalizeFishingOverlaySettings({
          ...state.fishingOverlay,
          ...patch,
        });
        return {
          fishingOverlay: next,
          fishingOverlayPreview: next.enabled ? state.fishingOverlayPreview : false,
        };
      }),
    setFishingOverlayPreview: (preview) =>
      set((state) => ({
        fishingOverlayPreview: state.fishingOverlay.enabled && Boolean(preview),
      })),
    bumpFishingOverlayPreviewReset: () =>
      set((state) => ({
        fishingOverlayPreviewResetNonce: state.fishingOverlayPreviewResetNonce + 1,
      })),
    resetFishingOverlayPosition: () =>
      set((state) => ({
        fishingOverlay: normalizeFishingOverlaySettings({
          ...state.fishingOverlay,
          position: defaultFishingOverlaySettings.position,
          ...(state.fishingOverlay.placementMode === 'desktop'
            ? { desktopCustomX: undefined, desktopCustomY: undefined }
            : { customX: undefined, customY: undefined }),
        }),
        fishingOverlayPreviewResetNonce: state.fishingOverlayPreviewResetNonce + 1,
      })),

    // 主窗口置顶（Pin）设置
    setWindowPin: (patch) =>
      set((state) => ({
        windowPin: normalizeWindowPinSettings({ ...state.windowPin, ...patch }),
      })),
  } satisfies Partial<AppState>;
}
