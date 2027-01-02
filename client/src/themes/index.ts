/**
 * 主题管理器
 * 负责加载、切换和应用主题
 */

import type {
  ModeTheme,
  AccentTheme,
  ThemeMode,
  AccentColor,
  AccentInfo,
  CustomAccent,
  SemanticColors,
} from './types';
import { createLogger } from '@/utils/logger';
import { systemAppearance } from '@/utils/nativeAppearance';
import { resolveLanguagePreference, type LanguagePreference } from '@/i18n';

const logger = createLogger('Theme');

// 静态导入所有主题预设（Vite 需要静态导入才能正确打包）
import lightTheme from './presets/light.json';
import darkTheme from './presets/dark.json';
import queceAccent from './presets/accents/quece.json';
import petitAccent from './presets/accents/petit.json';
import starlightAccent from './presets/accents/starlight.json';
import sakuraAccent from './presets/accents/sakura.json';
import terracottaAccent from './presets/accents/terracotta.json';
import violetAccent from './presets/accents/violet.json';
import twilightAccent from './presets/accents/twilight.json';
import crimsonAccent from './presets/accents/crimson.json';
import lukaSpringAccent from './presets/accents/lukaSpring.json';
import lukaAmberAccent from './presets/accents/lukaAmber.json';
import lukaGoldAccent from './presets/accents/lukaGold.json';
import lukaVerdantAccent from './presets/accents/lukaVerdant.json';
import lukaPineAccent from './presets/accents/lukaPine.json';
import lukaSkyAccent from './presets/accents/lukaSky.json';
import lukaAzureAccent from './presets/accents/lukaAzure.json';
import lukaBlossomAccent from './presets/accents/lukaBlossom.json';
import chuxiAccent from './presets/accents/chuxi.json';

/** 模式主题映射 */
const modeThemes: Record<ThemeMode, ModeTheme> = {
  light: lightTheme as ModeTheme,
  dark: darkTheme as ModeTheme,
};

/** 强调色主题映射（内置预设，默认鹊可羽蓝，其次星布谷地与多色系） */
const accentThemes: Record<AccentColor, AccentTheme> = {
  quece: queceAccent as AccentTheme,
  petit: petitAccent as AccentTheme,
  starlight: starlightAccent as AccentTheme,
  sakura: sakuraAccent as AccentTheme,
  terracotta: terracottaAccent as AccentTheme,
  violet: violetAccent as AccentTheme,
  twilight: twilightAccent as AccentTheme,
  crimson: crimsonAccent as AccentTheme,
  // 露卡果实系列：配色取自游戏内果实图，预览球带闪点纹理。
  lukaSpring: lukaSpringAccent as AccentTheme,
  lukaAmber: lukaAmberAccent as AccentTheme,
  lukaGold: lukaGoldAccent as AccentTheme,
  lukaVerdant: lukaVerdantAccent as AccentTheme,
  lukaPine: lukaPineAccent as AccentTheme,
  lukaSky: lukaSkyAccent as AccentTheme,
  lukaAzure: lukaAzureAccent as AccentTheme,
  lukaBlossom: lukaBlossomAccent as AccentTheme,
  chuxi: chuxiAccent as AccentTheme,
};

const SEASONAL_ACCENTS = new Set<string>(['chuxi']);

/** 默认强调色；配置中保存的旧预设已移除时也回到这里。 */
const DEFAULT_ACCENT: AccentColor = 'quece';

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

export function isValidHexColor(hex: string): boolean {
  return HEX_COLOR_RE.test(hex.trim());
}

export function sanitizeHexColor(hex: string | undefined, fallback: string): string {
  const trimmed = hex?.trim() ?? '';
  return HEX_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

function relativeLuminance(hex: string): number {
  if (!HEX_COLOR_RE.test(hex)) return 0.5;
  const channel = (start: number) => {
    const value = parseInt(hex.slice(start, start + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/** Prefer white when legible. Black covers the remaining luminance range. */
export function onAccentColor(hex: string): string {
  if (contrastRatio('#ffffff', hex) >= 4.5) return '#ffffff';
  return contrastRatio('#181818', hex) >= 4.5 ? '#181818' : '#000000';
}

function mixHex(base: string, tint: string, amount: number): string {
  return '#' + [1, 3, 5].map(offset => {
    const from = parseInt(base.slice(offset, offset + 2), 16);
    const to = parseInt(tint.slice(offset, offset + 2), 16);
    return Math.round(from + (to - from) * amount).toString(16).padStart(2, '0');
  }).join('');
}

/** Keep the original hue when legible, otherwise blend toward the mode's primary text. */
export function readableText(color: string, mode: ModeTheme): string {
  const surfaces = [
    mode.bg.primary, mode.bg.secondary, mode.bg.tertiary,
    mode.bg.panel ?? mode.bg.tertiary,
    mode.bg.chrome ?? mode.bg.primary,
    mode.bg.elevated ?? mode.bg.secondary,
    mode.bg.log ?? mode.bg.primary,
  ];
  // Runtime selected rows have a solid fill. Preset overlays use alpha and are not hex RGB.
  if (isValidHexColor(mode.bg.active)) surfaces.push(mode.bg.active);
  const primary = mode.text.primary;
  const source = sanitizeHexColor(color, primary);
  for (let step = 0; step < 20; step++) {
    const candidate = mixHex(source, primary, step / 20);
    if (surfaces.every(bg => contrastRatio(candidate, bg) >= 4.5)) return candidate;
  }
  return primary;
}

/** 运行时注册的自定义强调色主题
 *
 * 使用索引簽名避免要求預先包含所有內建鍵
 */
const customAccentThemes: { [key: string]: AccentTheme } = {};

/** 记录当前已注册的自定义强调色名称，便于清理 */
const registeredCustomAccentNames = new Set<AccentColor>();

/**
 * 语义色配置
 * 成功、警告、错误按昼夜模式配置，信息色跟随当前模式的强调色。
 */
const semanticColors: Record<ThemeMode, SemanticColors> = {
  light: {
    success: '#047857',
    successBg: '#e6f5ef',
    successBorder: '#b6e3d1',
    warning: '#b45309',
    warningBg: '#fef4df',
    warningBorder: '#f3d28f',
    error: '#dc2626',
    errorBg: '#fdecec',
    errorBorder: '#f6bcbc',
    dangerCta: '#dc2626',
    blueBg: '#edf5ff',
    blueBorder: '#c5ddfc',
    blueText: '#1d4ed8',
    gold: '#eab308',
    goldBg: '#fff7e0',
    goldBorder: '#edd085',
    goldText: '#8c5508',
    purple: '#7c3aed',
    purpleBg: '#f4eefc',
    purpleBorder: '#d8c2f7',
    purpleText: '#682ec0',
    radiant: '#db2777',
    radiantBg: '#fcebf7',
    radiantBorder: '#f0bae0',
    radiantText: '#9d1766',
    backdrop: 'rgba(15, 23, 42, 0.36)',
  },
  dark: {
    success: '#6fd39e',
    successBg: 'rgba(111, 211, 158, 0.14)',
    successBorder: 'rgba(111, 211, 158, 0.30)',
    warning: '#f0c875',
    warningBg: 'rgba(240, 200, 117, 0.14)',
    warningBorder: 'rgba(240, 200, 117, 0.32)',
    error: '#f59891',
    errorBg: 'rgba(245, 152, 145, 0.14)',
    errorBorder: 'rgba(245, 152, 145, 0.32)',
    dangerCta: '#d13438',
    blueBg: 'rgba(96, 165, 250, 0.16)',
    blueBorder: 'rgba(96, 165, 250, 0.36)',
    blueText: '#93c5fd',
    gold: '#f0c45c',
    goldBg: 'rgba(240, 196, 92, 0.14)',
    goldBorder: 'rgba(240, 196, 92, 0.32)',
    goldText: '#f6d27d',
    purple: '#b197fc',
    purpleBg: 'rgba(177, 151, 252, 0.15)',
    purpleBorder: 'rgba(177, 151, 252, 0.34)',
    purpleText: '#c8b4fe',
    radiant: '#f58eb2',
    radiantBg: 'rgba(245, 142, 178, 0.16)',
    radiantBorder: 'rgba(245, 142, 178, 0.34)',
    radiantText: '#f9a8c9',
    backdrop: 'rgba(0, 0, 0, 0.58)',
  },
};

export interface ResolvedAccentColors {
  /** 当前外观下实际生效的强调色。 */
  default: string;
  hover: string;
  secondary: string;
  /** 当前外观下的浅色底。 */
  light: string;
  cta: {
    bg: string;
    hover: string;
    text: string;
    hoverText: string;
  };
}

/**
 * 按实际外观解析强调色。主题应用与预览球共用这一份逻辑，避免深色预览退回浅色色值。
 */
export function resolveAccentColors(accent: AccentTheme, isDark: boolean): ResolvedAccentColors {
  const dark = isDark ? accent.dark : undefined;
  const primary = sanitizeHexColor(dark?.default ?? accent.default, queceAccent.default);
  const hover = sanitizeHexColor(dark?.hover ?? accent.hover, queceAccent.hover);
  const secondary = sanitizeHexColor(
    dark?.secondary ?? accent.secondary ?? primary,
    primary,
  );
  const ctaBg = sanitizeHexColor(dark?.cta ?? accent.cta ?? accent.default, queceAccent.default);
  const ctaHover = sanitizeHexColor(
    dark?.ctaHover ?? accent.ctaHover ?? accent.hover,
    queceAccent.hover,
  );
  return {
    default: primary,
    hover,
    secondary,
    light: isDark ? accent.lightDark : accent.light,
    cta: {
      bg: ctaBg,
      hover: ctaHover,
      text: onAccentColor(ctaBg),
      hoverText: onAccentColor(ctaHover),
    },
  };
}

/** 主按钮优先使用独立的 CTA 色，未配置时沿用强调色。 */
export function resolveCtaColors(accent: AccentTheme, isDark: boolean): ResolvedAccentColors['cta'] {
  return resolveAccentColors(accent, isDark).cta;
}

/** 当前主题状态 */
let currentMode: ThemeMode = 'light';
let currentAccent: AccentColor = 'quece';

/**
 * 将主题配置应用到 CSS 变量（单一运行时令牌来源）
 */
function applyCSSVariables(base: ModeTheme, accent: AccentTheme, isDark: boolean): void {
  const root = document.documentElement;
  const resolvedAccent = resolveAccentColors(accent, isDark);
  // Derive once at the root so body portals and native dialogs share the same palette.
  // Keep the mode presets immutable across accent changes and contrast-check the tinted fills.
  const bg = base.bg;
  const tint = (surface: string, amount: number) => mixHex(surface, resolvedAccent.default, amount);
  const interaction = tint(base.text.primary, 0.66);
  const mode: ModeTheme = {
    ...base,
    bg: {
      primary: tint(bg.primary, 0.085),
      secondary: tint(bg.secondary, 0.07),
      tertiary: tint(bg.tertiary, 0.1),
      panel: tint(bg.panel ?? bg.tertiary, 0.12),
      elevated: tint(bg.elevated ?? bg.secondary, 0.045),
      chrome: tint(bg.chrome ?? bg.primary, 0.08),
      log: tint(bg.log ?? bg.primary, 0.08),
      hover: interaction + '1c',
      active: mixHex(bg.secondary, interaction, isDark ? 0.22 : 0.2),
      switchOff: tint(bg.switchOff, 0.22),
    },
  };
  root.classList.toggle('mp-luka', accent.texture === 'luka');

  // 背景色（保留旧 --color-bg-* 契约，并补充方向 B 三级浮岛语义表面令牌）
  const bgCanvas = mode.bg.primary;
  const bgPanel = mode.bg.panel ?? (isDark ? mode.bg.secondary : mode.bg.tertiary);
  const bgChrome = mode.bg.chrome ?? bgPanel;
  const bgElevated = mode.bg.elevated ?? (isDark ? mode.bg.tertiary : mode.bg.secondary);
  const bgLog = mode.bg.log ?? bgPanel;

  root.style.setProperty('--color-bg-primary', mode.bg.primary);
  root.style.setProperty('--color-bg-secondary', mode.bg.secondary);
  root.style.setProperty('--color-bg-tertiary', mode.bg.tertiary);
  root.style.setProperty('--color-bg-hover', mode.bg.hover);
  root.style.setProperty('--color-bg-active', mode.bg.active);
  root.style.setProperty('--color-switch-off', mode.bg.switchOff);
  root.style.setProperty('--color-bg-canvas', bgCanvas);
  root.style.setProperty('--color-bg-panel', bgPanel);
  root.style.setProperty('--color-bg-chrome', bgChrome);
  root.style.setProperty('--color-bg-elevated', bgElevated);
  root.style.setProperty('--color-log-bg', bgLog);

  // 文字色
  root.style.setProperty('--color-text-primary', mode.text.primary);
  root.style.setProperty('--color-text-secondary', readableText(mode.text.secondary, mode));
  root.style.setProperty('--color-text-tertiary', readableText(mode.text.tertiary, mode));
  root.style.setProperty('--color-text-muted', readableText(mode.text.muted, mode));

  // 边框色
  root.style.setProperty('--color-border', mode.border.default);
  root.style.setProperty('--color-border-strong', mode.border.strong);
  root.style.setProperty('--color-border-chrome', mode.border.chrome ?? mode.border.default);

  // 阴影
  root.style.setProperty('--shadow-sm', mode.shadow.sm);
  root.style.setProperty('--shadow-md', mode.shadow.md);
  root.style.setProperty('--shadow-lg', mode.shadow.lg);

  // 强调色（根据模式选择浅色或深色前景，并自动派生选中/CTA 表面）
  const accentText = readableText(resolvedAccent.default, mode);
  root.style.setProperty('--color-accent-text', accentText);
  root.style.setProperty('--color-accent-hover-text', readableText(resolvedAccent.hover, mode));
  root.style.setProperty('--color-accent', resolvedAccent.default);
  root.style.setProperty('--color-accent-hover', resolvedAccent.hover);
  root.style.setProperty('--color-accent-light', resolvedAccent.light);
  root.style.setProperty('--color-on-accent', onAccentColor(resolvedAccent.default));
  root.style.setProperty('--color-on-accent-hover', onAccentColor(resolvedAccent.hover));
  root.style.setProperty('--color-accent-secondary', resolvedAccent.secondary);
  root.style.setProperty('--color-cta-bg', resolvedAccent.cta.bg);
  root.style.setProperty('--color-cta-hover', resolvedAccent.cta.hover);
  root.style.setProperty('--color-cta-text', resolvedAccent.cta.text);
  root.style.setProperty('--color-cta-hover-text', resolvedAccent.cta.hoverText);

  // 语义色与稀有度徽章令牌（背景/边框/可读文本均由主题单一源头提供）
  const semantic = semanticColors[isDark ? 'dark' : 'light'];
  root.style.setProperty('--color-success', semantic.success);
  root.style.setProperty('--color-success-bg', semantic.successBg);
  root.style.setProperty('--color-success-border', semantic.successBorder);
  root.style.setProperty('--color-on-success', onAccentColor(semantic.success));
  root.style.setProperty('--color-success-text', readableText(semantic.success, mode));
  root.style.setProperty('--color-info', resolvedAccent.default);
  root.style.setProperty('--color-warning', semantic.warning);
  root.style.setProperty('--color-warning-bg', semantic.warningBg);
  root.style.setProperty('--color-warning-border', semantic.warningBorder);
  root.style.setProperty('--color-on-warning', onAccentColor(semantic.warning));
  root.style.setProperty('--color-warning-text', readableText(semantic.warning, mode));
  root.style.setProperty('--color-error', semantic.error);
  root.style.setProperty('--color-error-bg', semantic.errorBg);
  root.style.setProperty('--color-error-border', semantic.errorBorder);
  root.style.setProperty('--color-on-error', onAccentColor(semantic.error));
  root.style.setProperty('--color-error-text', readableText(semantic.error, mode));
  root.style.setProperty('--color-danger-cta', semantic.dangerCta);
  root.style.setProperty('--color-danger-cta-text', '#ffffff');
  root.style.setProperty('--color-blue-bg', semantic.blueBg);
  root.style.setProperty('--color-blue-border', semantic.blueBorder);
  root.style.setProperty('--color-blue-text', semantic.blueText);
  root.style.setProperty('--color-gold', semantic.gold);
  root.style.setProperty('--color-gold-bg', semantic.goldBg);
  root.style.setProperty('--color-gold-border', semantic.goldBorder);
  root.style.setProperty('--color-gold-text', semantic.goldText);
  root.style.setProperty('--color-purple', semantic.purple);
  root.style.setProperty('--color-purple-bg', semantic.purpleBg);
  root.style.setProperty('--color-purple-border', semantic.purpleBorder);
  root.style.setProperty('--color-purple-text', semantic.purpleText);
  root.style.setProperty('--color-radiant', semantic.radiant);
  root.style.setProperty('--color-radiant-bg', semantic.radiantBg);
  root.style.setProperty('--color-radiant-border', semantic.radiantBorder);
  root.style.setProperty('--color-radiant-text', semantic.radiantText);
  root.style.setProperty('--color-kbd-bg', bgElevated);
  root.style.setProperty('--color-kbd-border', mode.border.strong);
  root.style.setProperty('--color-kbd-text', mode.text.secondary);
  root.style.setProperty('--color-backdrop', semantic.backdrop);

  // Use the same contrast target for logs and inline accents.
  root.style.setProperty('--color-log-info', accentText);
}

/**
 * 应用主题
 * @param mode 主题模式 (light/dark)
 * @param accent 强调色名称
 */
export function applyTheme(mode: ThemeMode, accent: AccentColor): void {
  const modeTheme = modeThemes[mode];
  const accentTheme = customAccentThemes[accent] || accentThemes[accent] || accentThemes[DEFAULT_ACCENT];

  if (!modeTheme || !accentTheme) {
    logger.warn(`Theme not found: mode=${mode}, accent=${accent}`);
    return;
  }

  currentMode = mode;
  currentAccent = accent;

  // 切换 dark class 并同步 color-scheme（修复 Windows WebView2 深色原生 <select> / 滚动条）
  document.documentElement.classList.toggle('dark', mode === 'dark');
  document.documentElement.style.colorScheme = mode;

  // 应用 CSS 变量
  applyCSSVariables(modeTheme, accentTheme, mode === 'dark');
}

/**
 * 自定义强调色在指定语言下的显示名称。
 *
 * `CustomAccent.name` 是内部标识（`custom-<uuid>`），只用于选择与应用；面向用户展示时
 * 必须走 `label`，否则界面上会直接露出那串 id。
 */
export function getCustomAccentLabel(accent: CustomAccent, lang: string): string {
  const resolvedLang = resolveLanguagePreference(lang as LanguagePreference);
  return accent.label[resolvedLang] || accent.label['en-US'] || accent.name;
}

/**
 * 获取强调色信息列表（用于 UI 展示）
 * @param lang 语言代码
 */
export function getAccentInfoList(
  lang: string,
  customAccents?: CustomAccent[],
  mode: ThemeMode = 'light',
  options?: { includeSeasonal?: boolean },
): AccentInfo[] {
  const resolvedLang = resolveLanguagePreference(lang as LanguagePreference);
  const langKey = resolvedLang as keyof AccentTheme['label'];
  const includeSeasonal = Boolean(options?.includeSeasonal);
  const nonSeasonal = (Object.keys(accentThemes) as AccentColor[]).filter(
    (name) => !SEASONAL_ACCENTS.has(String(name)),
  );
  const seasonal = includeSeasonal
    ? (Object.keys(accentThemes) as AccentColor[]).filter((name) => SEASONAL_ACCENTS.has(String(name)))
    : [];
  // Surface active seasonal accents first so they are visible immediately without scrolling on compact windows.
  const base = [...seasonal, ...nonSeasonal];
  const customOrdered = (customAccents ?? []).map((a) => a.name as AccentColor);
  const seen = new Set<string>();
  const all = [...base, ...customOrdered].filter((name) => {
    if (seen.has(String(name))) return false;
    seen.add(String(name));
    // only include if exists (custom accents can be empty during boot)
    return !!(
      customAccentThemes[name as string] || accentThemes[name as keyof typeof accentThemes]
    );
  });

  return all.map((name) => {
    const accent =
      customAccentThemes[name as string] || accentThemes[name as keyof typeof accentThemes];
    if (!accent) {
      // 理论上不会发生，仅做兜底保护
      return {
        name,
        label: String(name),
        color: '#ffffff',
        isCustom: false,
      };
    }

    const isCustom = !!customAccentThemes[name as string];

    const colors = resolveAccentColors(accent, mode === 'dark');
    return {
      name,
      label: accent.label[langKey] || accent.label['en-US'],
      color: colors.default,
      secondary: colors.secondary,
      isCustom,
      // Only built-in presets carry a preview texture; custom accents stay plain.
      texture: isCustom ? undefined : accent.texture,
    };
  });
}

/**
 * 解析主题模式，将 'system' 解析为 'light' 或 'dark'
 *
 * 「跟随系统」必须问 `systemAppearance()` 而不是直接读 `matchMedia`：窗口外观被强制成
 * 具体明暗后，WebView 的 `prefers-color-scheme` 也会跟着变，直接读会得到我们自己刚写进去
 * 的值。
 */
export function resolveThemeMode(theme: ThemeMode | 'system'): ThemeMode {
  return theme === 'system' ? systemAppearance() : theme;
}

// 重新导出类型
export type {
  ModeTheme,
  AccentTheme,
  ThemeMode,
  AccentColor,
  AccentInfo,
  CustomAccent,
  SemanticColors,
} from './types';

/**
 * 注册自定义强调色
 * - 会在运行时将其加入主题映射中
 */
export function registerCustomAccent(accent: CustomAccent): void {
  const name = accent.name;
  const fallback = accentThemes[DEFAULT_ACCENT];
  const safeDefault = sanitizeHexColor(accent.colors?.default, fallback.default);

  customAccentThemes[name] = {
    name,
    label: accent.label,
    default: safeDefault,
    hover: sanitizeHexColor(accent.colors?.hover, safeDefault),
    light: sanitizeHexColor(accent.colors?.light, fallback.light),
    lightDark: sanitizeHexColor(accent.colors?.lightDark, fallback.lightDark),
  };

  registeredCustomAccentNames.add(name);

  // 如果当前正在使用这个强调色，则重新应用主题
  if (currentAccent === name) {
    applyTheme(currentMode, name);
  }
}

/**
 * 取消注册自定义强调色
 */
export function unregisterCustomAccent(name: AccentColor): void {
  delete customAccentThemes[name];
  registeredCustomAccentNames.delete(name);
}

/**
 * 清空所有自定义强调色
 */
export function clearCustomAccents(): void {
  for (const name of registeredCustomAccentNames) {
    delete customAccentThemes[name];
  }
  registeredCustomAccentNames.clear();
}
