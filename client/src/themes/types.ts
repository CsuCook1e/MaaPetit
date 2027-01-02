/**
 * 主题系统类型定义
 * 支持 Light/Dark 模式 + 多种强调色组合
 */

/** 基础模式主题配置（light/dark） */
export interface ModeTheme {
  name: string;
  bg: {
    primary: string;
    secondary: string;
    tertiary: string;
    hover: string;
    active: string;
    switchOff: string;
    panel?: string;
    chrome?: string;
    elevated?: string;
    log?: string;
  };
  text: {
    primary: string;
    secondary: string;
    tertiary: string;
    muted: string;
  };
  border: {
    default: string;
    strong: string;
    chrome?: string;
  };
  shadow: {
    sm: string;
    md: string;
    lg: string;
  };
}

/** 强调色主题配置 */
export interface AccentTheme {
  name: string;
  label: {
    'zh-CN': string;
    'zh-TW'?: string;
    'en-US': string;
    'ja-JP'?: string;
    'ko-KR'?: string;
    'vi-VN'?: string;
  };
  default: string;
  hover: string;
  cta?: string;
  ctaHover?: string;
  light: string; // 浅色模式下的背景色
  lightDark: string; // 深色模式下的背景色
  /** 深色模式的强调色前景；缺省时沿用 default / hover。 */
  dark?: { default: string; hover: string; secondary?: string; cta?: string; ctaHover?: string };
  /** 辅助色，与强调色搭配使用的点缀。缺省时沿用强调色。 */
  secondary?: string;
  /**
   * 预览球的表面质感。缺省为纯渐变；`luka` 会在球面叠加露卡果实的闪点纹理。
   * 页头沿用预览球的闪点纹理。
   */
  texture?: 'luka';
}

/** 语义色（按昼夜模式保证 WCAG AA >= 4.5:1 可读对比度） */
export interface SemanticColors {
  success: string;
  successBg: string;
  successBorder: string;
  warning: string;
  warningBg: string;
  warningBorder: string;
  error: string;
  errorBg: string;
  errorBorder: string;
  dangerCta: string;
  blueBg: string;
  blueBorder: string;
  blueText: string;
  gold: string;
  goldBg: string;
  goldBorder: string;
  goldText: string;
  purple: string;
  purpleBg: string;
  purpleBorder: string;
  purpleText: string;
  radiant: string;
  radiantBg: string;
  radiantBorder: string;
  radiantText: string;
  backdrop: string;
}

/** 支持的主题模式 */
export type ThemeMode = 'light' | 'dark';

/** 预设强调色名称（内置 — 鹊可风格、星布谷地及多色色板） */
export type PresetAccentColor =
  | 'quece' // 鹊可羽蓝
  | 'petit' // 星布谷地
  | 'starlight' // 络米星金
  | 'sakura' // 绯樱粉霞
  | 'terracotta' // 飞件暖橙
  | 'violet' // 紫藤梦境
  | 'twilight' // 星夜靛蓝
  | 'crimson' // 莓果绯红
  // 露卡果实系列：配色取自游戏内果实图
  | 'lukaSpring' // 雪泉温泉水
  | 'lukaAmber' // 萤泽石崖
  | 'lukaGold' // 塔法草地
  | 'lukaVerdant' // 禾夏草地
  | 'lukaPine' // 松塔星座
  | 'lukaSky' // 眠角落云
  | 'lukaAzure' // 仙鹤凌云
  | 'lukaBlossom' // 樱盐沙滩
  | 'chuxi'; // 岁除朱红（02.05–02.08 除夕限定）

/** 支持的强调色名称
 *
 * - 预设强调色使用字面量联合类型（便于补全和类型检查）
 * - 通过交叉类型 (string & {}) 支持运行时注册的自定义强调色名称
 */
export type AccentColor = PresetAccentColor | (string & {}); // 允许运行时扩展的自定义名称

/** 强调色信息（用于 UI 展示） */
export interface AccentInfo {
  name: AccentColor;
  label: string;
  color: string;
  /** 辅助色，用于色板预览 */
  secondary?: string;
  /** 是否为自定义强调色（用于在 UI 中区分） */
  isCustom?: boolean;
  /** 预览球的表面质感，来自预设定义。 */
  texture?: 'luka';
}

/** 自定义强调色配置（保存在配置文件中） */
export interface CustomAccent {
  id: string;
  /** 自定义强调色的名称，用于选择和应用 */
  name: AccentColor;
  /** 不同语言下的显示名称 */
  label: {
    'zh-CN': string;
    'zh-TW'?: string;
    'en-US': string;
    'ja-JP'?: string;
    'ko-KR'?: string;
    'vi-VN'?: string;
  };
  /** 颜色配置 */
  colors: {
    default: string;
    hover: string;
    light: string;
    lightDark: string;
  };
}
