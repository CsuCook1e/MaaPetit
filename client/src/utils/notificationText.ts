/**
 * 外部通知正文里的动态文本处理。
 *
 * 通知内容会离开客户端（Webhook / QQ 机器人），实例名、任务名、定时策略名等
 * 用户可控字段必须：
 * 1. 去掉换行、控制字符与零宽/bidi 字符，避免伪造新的报告行；
 * 2. 去掉常见凭据形式，避免把密钥、令牌等敏感信息写进通知；
 * 3. 限制长度，避免异常配置把整条通知撑爆。
 *
 * 这里只做保守的文本清理，不承诺识别所有敏感信息；发送前的字段白名单仍是第一道防线。
 */
export const NOTIFICATION_NAME_MAX_LENGTH = 64;

// 控制字符（含换行/回车/制表）、零宽字符与 bidi 控制符：统一折叠成普通空格。
const UNSAFE_CHARACTERS =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/g;

// 常见凭据形态：key=value、Bearer 令牌、URL 内嵌账号密码、超长随机串。
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|authorization|auth|cookie|session(?:[_-]?(?:id|token))?|credential)s?\s*[:=：]\s*)(?:"[^"]*"|'[^']*'|[^\s,;，；]+)/gi,
    '$1***',
  ],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer ***'],
  [/\bhttps?:\/\/([^\s/@:]+):([^\s/@]+)@/gi, 'https://***@'],
  [
    /(?=[A-Za-z0-9_-]{32,}\b)(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+/g,
    '***',
  ],
];

/**
 * 把用户可控文本收敛为单行、无敏感信息、有长度上限的通知文本。
 * 返回空串时由调用方决定兜底文案。
 */
export function sanitizeNotificationText(
  value: string | null | undefined,
  maxLength = NOTIFICATION_NAME_MAX_LENGTH,
): string {
  if (!value) return '';
  let text = value.replace(UNSAFE_CHARACTERS, ' ').replace(/\s+/g, ' ').trim();
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  text = text.trim();
  const characters = Array.from(text);
  if (characters.length <= maxLength) return text;
  const keep = Math.max(0, maxLength - 1);
  return `${characters
    .slice(0, keep)
    .join('')
    .trimEnd()}…`;
}
