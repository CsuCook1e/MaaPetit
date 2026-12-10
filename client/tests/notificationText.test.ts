import { describe, expect, it } from 'vitest';

import {
  NOTIFICATION_NAME_MAX_LENGTH,
  sanitizeNotificationText,
} from '@/utils/notificationText';

describe('sanitizeNotificationText', () => {
  it('空值与空串返回空串', () => {
    expect(sanitizeNotificationText(undefined)).toBe('');
    expect(sanitizeNotificationText(null)).toBe('');
    expect(sanitizeNotificationText('')).toBe('');
  });

  it('把换行、控制字符、零宽与 bidi 字符折叠为单行普通空格', () => {
    expect(sanitizeNotificationText('主账号\n伪造行')).toBe('主账号 伪造行');
    expect(sanitizeNotificationText('a\u0000b\u007Fc')).toBe('a b c');
    expect(sanitizeNotificationText('a\u200Bb\u202Ec\u2066d\uFEFFe')).toBe('a b c d e');
    expect(sanitizeNotificationText('  前导   空白\t\n  ')).toBe('前导 空白');
  });

  it('保留正常的中文、英文、数字与常见标点', () => {
    expect(sanitizeNotificationText('主账号（A-1）')).toBe('主账号（A-1）');
    expect(sanitizeNotificationText('Fishing Spot 3')).toBe('Fishing Spot 3');
  });

  it('清除 password/token/secret 等键值形式的凭据，保留键名', () => {
    expect(sanitizeNotificationText('token=abc123')).toBe('token=***');
    expect(sanitizeNotificationText('password：hunter2')).toBe('password：***');
    expect(sanitizeNotificationText('api_key: sk-live-1234')).toBe('api_key: ***');
  });

  it('清除 Bearer 令牌与 URL 内嵌账号密码', () => {
    expect(sanitizeNotificationText('Authorization Bearer abcdefgh12345678')).toBe(
      'Authorization Bearer ***',
    );
    expect(sanitizeNotificationText('https://user:pass@example.test/hook')).toBe(
      'https://***@example.test/hook',
    );
  });

  it('清除独立的超长字母数字混合串', () => {
    const token = 'Abcdefghijklmnopqrstuvwxyz0123456789';
    const sanitized = sanitizeNotificationText(`钩子 ${token}`);
    expect(sanitized).toBe('钩子 ***');
    expect(sanitized).not.toContain(token);
  });

  it('按码点截断并追加省略号，默认上限为 64', () => {
    const input = 'x'.repeat(100);
    const sanitized = sanitizeNotificationText(input);
    expect(Array.from(sanitized).length).toBe(NOTIFICATION_NAME_MAX_LENGTH);
    expect(sanitized.endsWith('…')).toBe(true);
    expect(sanitized).toBe(`${'x'.repeat(63)}…`);
  });

  it('支持自定义长度上限', () => {
    expect(sanitizeNotificationText('abcde', 5)).toBe('abcde');
    expect(sanitizeNotificationText('abcdef', 5)).toBe('abcd…');
  });

  it('中文按码点截断不会切坏代理对', () => {
    const sanitized = sanitizeNotificationText('🐟'.repeat(100), 10);
    expect(Array.from(sanitized)).toEqual([...Array.from('🐟'.repeat(9)), '…']);
  });
});
