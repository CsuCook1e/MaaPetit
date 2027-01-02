/**
 * WebUI 本地设置存储服务
 *
 * 在 WebUI（浏览器）模式下，外观和布局设置独立于 MxuConfig 存储在 localStorage 中，
 * 避免与 Tauri 桌面端互相覆盖。哪些设置归浏览器自己存，看下面的 WebUIAppearance 和 WebUILayout；
 * 加一项时 `settings.ts` 的清单里也写上 `own`，漏了一边类型检查会说。
 */

import { clampBackgroundBlur, DEFAULT_BACKGROUND_BLUR } from '@/utils/wallpaper';
import { isChuxiFestivalSeason } from '@/utils/chuxiFestival';
import type { AccentColor, CustomAccent } from '@/themes/types';
import type { AppSettings, WindowSize, WindowPosition } from '@/types/config';
import { loggers } from '@/utils/logger';

const log = loggers.config;

// ── 外观 ──────────────────────────────────────────────

const APPEARANCE_KEY = 'mxu-webui-appearance';

export interface WebUIAppearance {
  theme: AppSettings['theme'];
  accentColor: AccentColor;
  preSeasonalAccent?: AccentColor;
  language: AppSettings['language'];
  backgroundImage?: string;
  backgroundOpacity: number;
  winterSnowEnabled: boolean;
  creatureRadiantEffects: boolean;
  chuxiThemeEnabled: boolean;
  backgroundBlur: number;
  customAccents: CustomAccent[];
}

const defaultAppearance: WebUIAppearance = {
  theme: 'system',
  accentColor: 'quece',
  language: 'system',
  backgroundOpacity: 50,
  winterSnowEnabled: true,
  creatureRadiantEffects: true,
  chuxiThemeEnabled: true,
  backgroundBlur: DEFAULT_BACKGROUND_BLUR,
  customAccents: [],
};

export function loadWebUIAppearance(): WebUIAppearance | null {
  try {
    const raw = localStorage.getItem(APPEARANCE_KEY);
    if (!raw) return null;
    const appearance = { ...defaultAppearance, ...JSON.parse(raw) };
    appearance.backgroundBlur = clampBackgroundBlur(appearance.backgroundBlur);
    appearance.creatureRadiantEffects = appearance.creatureRadiantEffects !== false;
    if (appearance.accentColor === 'chuxi' && !isChuxiFestivalSeason()) {
      const previous = appearance.preSeasonalAccent;
      appearance.accentColor = previous && previous !== 'chuxi' ? previous : defaultAppearance.accentColor;
      delete appearance.preSeasonalAccent;
      saveWebUIAppearance(appearance);
    }
    return appearance;
  } catch {
    log.warn('WebUI 外观设置加载失败，将使用默认值');
    return null;
  }
}

export function saveWebUIAppearance(appearance: WebUIAppearance): void {
  try {
    localStorage.setItem(APPEARANCE_KEY, JSON.stringify(appearance));
  } catch {
    log.warn('WebUI 外观设置保存失败');
  }
}

export function patchWebUIAppearance(patch: Partial<WebUIAppearance>): void {
  const current = loadWebUIAppearance() || defaultAppearance;
  saveWebUIAppearance({ ...current, ...patch });
}

// ── 布局 ──────────────────────────────────────────────

const LAYOUT_KEY = 'mxu-webui-layout';

export interface WebUILayout {
  windowSize?: WindowSize;
  windowPosition?: WindowPosition;
  lastActiveInstanceId?: string;
  sidePanelExpanded: boolean;
  rightPanelWidth: number;
  rightPanelCollapsed: boolean;
  addTaskPanelHeight: number;
  connectionPanelExpanded: boolean;
  showOptionPreview: boolean;
}

const defaultLayout: WebUILayout = {
  sidePanelExpanded: true,
  rightPanelWidth: 320,
  rightPanelCollapsed: false,
  addTaskPanelHeight: 192,
  connectionPanelExpanded: true,
  showOptionPreview: true,
};

export function loadWebUILayout(): WebUILayout | null {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY);
    if (!raw) return null;
    return { ...defaultLayout, ...JSON.parse(raw) };
  } catch {
    log.warn('WebUI 布局设置加载失败，将使用默认值');
    return null;
  }
}

export function saveWebUILayout(layout: WebUILayout): void {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    log.warn('WebUI 布局设置保存失败');
  }
}

export function patchWebUILayout(patch: Partial<WebUILayout>): void {
  const current = loadWebUILayout() || defaultLayout;
  saveWebUILayout({ ...current, ...patch });
}
