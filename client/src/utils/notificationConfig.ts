import type {
  AppSettings,
  ExternalNotificationConfig,
  ExternalNotificationSettings,
} from '@/types/config';
import { defaultExternalNotificationSettings } from '@/types/config';
import { generateId } from '@/stores/helpers';
import { decryptSecret, encryptSecret } from '@/utils/secretCrypto';

/**
 * 外部通知配置的加载 / 持久化转换。
 *
 * 运行时 store 中保持明文；落盘时对敏感字段做与 CDK 相同的 XOR + Base64 混淆存储，
 * 前缀 `enc:v1:` 标记。CustomWebhook 的 url、headers、body 均纳入混淆范围——
 * body 是用户自定义模板，可能内嵌固定 Token 等凭据，不能默认其不敏感。
 * 读盘时带前缀的解密、不带前缀的按明文兼容（旧版本落盘的明文 body、手改配置均可读回，
 * 下次保存时自动转为混淆形式）。
 * 注意：XOR + Base64 只是混淆（防随手窥视），不是加密；系统级凭据保护（DPAPI 等）为后续增强项。
 *
 * 加载与迁移的行为定义（与方案 §4.3 对应）：
 * - `externalNotification` 结构完好（对象且 configs 为数组或缺省）：以它为准，忽略旧字段。
 *   其中未知 type 的条目会被过滤；缺失的字符串字段补空字符串；缺失的 delivery 字段用默认值。
 * - `externalNotification` 存在但结构损坏（非对象，或 configs 不是数组）：视为损坏，
 *   记警告日志并回退到旧字段迁移，避免静默丢弃可恢复的旧配置。
 * - 无（完好的）`externalNotification` 且旧 `runResultWebhook` 非空：迁成一条 legacyWebhook，
 *   投递条件默认全开，保持老用户的推送行为。迁移只在内存中进行，保存时只写
 *   `externalNotification`（旧字段不再写出），因此重复启动不会重复迁移，
 *   用户删除迁移出的渠道后也不会复活。
 * - 带 `enc:v1:` 前缀但解密失败的字段：不静默清空，保留前缀后的原始串供用户在设置页
 *   看到并修复，同时记警告日志。
 */
const ENC_PREFIX = 'enc:v1:';
const BASE_KEY = 'MXU-NOTIFICATION';

function buildKey(projectName?: string): string {
  return projectName ? `${BASE_KEY}-${projectName}` : BASE_KEY;
}

function encryptField(plaintext: string, projectName?: string): string {
  if (!plaintext) return '';
  return ENC_PREFIX + encryptSecret(plaintext, buildKey(projectName));
}

function decryptField(stored: string, projectName?: string): string {
  if (!stored) return '';
  if (!stored.startsWith(ENC_PREFIX)) return stored;
  const payload = stored.slice(ENC_PREFIX.length);
  const decrypted = decryptSecret(payload, buildKey(projectName));
  if (!decrypted && payload) {
    // 解密失败（多为配置损坏或手改错误）：保留原始串，不静默清空用户配置
    console.warn('[notification] 敏感字段解密失败，已保留原始值，请在通知设置中检查该渠道配置');
    return payload;
  }
  return decrypted;
}

function mapConfigFields(
  config: ExternalNotificationConfig,
  map: (value: string) => string,
): ExternalNotificationConfig {
  switch (config.type) {
    case 'customWebhook':
      // url / headers / body 都可能内嵌凭据，整体混淆
      return { ...config, url: map(config.url), headers: map(config.headers), body: map(config.body) };
    case 'qqBot':
      // 只有 ClientSecret 是凭据；AppID 与 openid 是公开标识，明文保存
      return { ...config, appSecret: map(config.appSecret) };
    case 'legacyWebhook':
      return { ...config, url: map(config.url) };
  }
}

/** 字段级类型校验：手改配置把字段写成数字 / 布尔等错误类型时一律按空字符串处理，
 * 避免错误类型流入 UI 与发送层导致运行时异常（无效字段被隔离，不影响其他渠道）。 */
function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** 给运行时字段补默认值并做类型校验，保证 UI 与发送层拿到的都是类型正确的完整对象。 */
export function withFieldDefaults(config: ExternalNotificationConfig): ExternalNotificationConfig {
  // Only persist and dispatch fields belonging to this channel. In particular,
  // qqMarkdown is a per-send payload, never part of the saved configuration.
  const { id } = config;
  switch (config.type) {
    case 'customWebhook':
      return { id, type: config.type, url: asString(config.url), headers: asString(config.headers), body: asString(config.body) };
    case 'qqBot':
      return {
        id, type: config.type,
        format: config.format === 'markdown' ? 'markdown' : 'plain',
        appId: asString(config.appId),
        appSecret: asString(config.appSecret),
        userOpenid: asString(config.userOpenid),
      };
    case 'legacyWebhook':
      return { id, type: config.type, url: asString(config.url) };
  }
}

function normalizeSettings(
  raw: ExternalNotificationSettings | undefined,
  map: (value: string) => string,
): ExternalNotificationSettings {
  if (!raw || typeof raw !== 'object') {
    return {
      delivery: { ...defaultExternalNotificationSettings.delivery },
      configs: [],
    };
  }
  const configs = Array.isArray(raw.configs)
    ? raw.configs
        .filter(
          (c): c is ExternalNotificationConfig =>
            !!c &&
            typeof c === 'object' &&
            (c.type === 'customWebhook' || c.type === 'qqBot' || c.type === 'legacyWebhook'),
        )
        .map((c) =>
          mapConfigFields(
            withFieldDefaults({
              ...c,
              id: typeof c.id === 'string' && c.id ? c.id : generateId(),
            }),
            map,
          ),
        )
    : [];
  return {
    delivery: {
      enable: raw.delivery?.enable ?? false,
      sendWhenComplete: raw.delivery?.sendWhenComplete ?? true,
      sendWhenError: raw.delivery?.sendWhenError ?? true,
      sendWhenStopped: raw.delivery?.sendWhenStopped === true,
      sendOnRadiantCatch: raw.delivery?.sendOnRadiantCatch !== false,
      detailLevel: raw.delivery?.detailLevel === 'compact' ? 'compact' : 'detailed',
      includeFishingStats: raw.delivery?.includeFishingStats !== false,
    },
    configs,
  };
}

/** externalNotification 是否存在但结构损坏（configs 存在却不是数组等）。 */
function isMalformed(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== 'object') return true;
  const configs = (raw as ExternalNotificationSettings).configs;
  return configs !== undefined && !Array.isArray(configs);
}

/**
 * 从落盘的 AppSettings 加载外部通知设置（解密 + 旧配置迁移）。
 * 旧 `runResultWebhook` 仅在没有完好的 externalNotification 时迁成一条 legacyWebhook 配置，
 * 迁移后总开关默认开启，以保持老用户原有的推送行为不变。
 */
export function loadExternalNotificationSettings(
  settings: AppSettings,
  projectName?: string,
): ExternalNotificationSettings {
  if (settings.externalNotification && !isMalformed(settings.externalNotification)) {
    return normalizeSettings(settings.externalNotification, (v) =>
      decryptField(v, projectName),
    );
  }
  if (isMalformed(settings.externalNotification)) {
    console.warn('[notification] externalNotification 配置结构损坏，已回退到旧版推送配置迁移');
  }
  const legacyUrl = asString(settings.runResultWebhook).trim();
  if (legacyUrl) {
    return {
      delivery: { ...defaultExternalNotificationSettings.delivery, enable: true },
      configs: [{ id: generateId(), type: 'legacyWebhook', url: legacyUrl }],
    };
  }
  return {
    delivery: { ...defaultExternalNotificationSettings.delivery },
    configs: [],
  };
}

/** 将运行时设置转换为落盘形式（敏感字段混淆）。 */
export function serializeExternalNotificationSettings(
  settings: ExternalNotificationSettings,
  projectName?: string,
): ExternalNotificationSettings {
  return normalizeSettings(settings, (v) => encryptField(v, projectName));
}
