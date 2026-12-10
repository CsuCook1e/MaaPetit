import { describe, expect, it, vi } from 'vitest';

import type { Instance } from '@/types/interface';

import zhCN from '@/i18n/locales/zh-CN';
import enUS from '@/i18n/locales/en-US';
import jaJP from '@/i18n/locales/ja-JP';
import koKR from '@/i18n/locales/ko-KR';
import zhTW from '@/i18n/locales/zh-TW';

// ---------------------------------------------------------------------------
// The scheduled-start notice is built from the real zh-CN copy in most tests
// below, while notifyScheduleStartFailure() resolves i18n itself. Mock '@/i18n'
// with the real zh-CN resource so dispatched content stays readable.
// ---------------------------------------------------------------------------
function lookupMessage(messages: Record<string, unknown>, key: string): string {
  let current: unknown = messages;
  for (const part of key.split('.')) {
    if (typeof current !== 'object' || current === null) return key;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === 'string' ? current : key;
}

function interpolate(template: string, options?: Record<string, string | number>): string {
  if (!options) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
    name in options ? String(options[name]) : match,
  );
}

const h = vi.hoisted(() => ({
  notification: {
    delivery: { enable: true, sendWhenComplete: true, sendWhenError: true },
    configs: [{ id: 'config-1', type: 'customWebhook' }] as unknown[],
  },
  dispatch: vi.fn(async (..._args: unknown[]) => {}),
}));

vi.mock('@/i18n', async () => {
  const zhCNModule = await import('@/i18n/locales/zh-CN');
  const messages = zhCNModule.default as unknown as Record<string, unknown>;
  return {
    default: {
      language: 'zh-CN',
      t: (key: string, options?: Record<string, string | number>) =>
        interpolate(lookupMessage(messages, key), options),
      changeLanguage: async () => {},
      on: () => {},
      off: () => {},
    },
    getInterfaceLangKey: () => 'zh-CN',
    setLanguage: async () => {},
  };
});

vi.mock('@/stores/appStore', () => ({
  useAppStore: {
    getState: () => ({ externalNotification: h.notification }),
  },
}));

vi.mock('@/utils/sendExternalNotification', () => ({
  dispatchExternalNotification: h.dispatch,
}));

import {
  buildScheduleStartFailureNotice,
  notifyScheduleStartFailure,
} from '@/utils/scheduleStartFailureNotice';

const t = (key: string, options?: Record<string, string | number>): string =>
  interpolate(lookupMessage(zhCN as unknown as Record<string, unknown>, key), options);

const INSTANCE = { id: 'instance-1', name: '主账号' } as unknown as Instance;
const DETAILS = { name: '主账号', policy: '每日 08:00', time: '2026-12-10 08:00' };

function resetMocks(): void {
  h.dispatch.mockClear();
  h.notification.delivery = { enable: true, sendWhenComplete: true, sendWhenError: true };
  h.notification.configs = [{ id: 'config-1', type: 'customWebhook' }];
}

describe('buildScheduleStartFailureNotice', () => {
  it('提交前失败与异步启动/部分提交后失败使用同一份保守文案', () => {
    // The actual outcome value is 'failed' in both cases; the builder must not
    // try to distinguish them or imply that no task was submitted.
    const scenarios = [
      { label: '提交前失败（没有任何任务提交）', details: DETAILS },
      { label: '异步启动/部分提交后失败', details: { ...DETAILS, name: '小号' } },
    ];

    for (const scenario of scenarios) {
      const notice = buildScheduleStartFailureNotice(t, scenario.details);
      expect(notice.title).toBe('MaaPetit：定时启动未完成');
      expect(notice.content).toContain('定时启动未完成');
      expect(notice.content).toContain('任务执行情况请在本地确认');
      expect(notice.content).not.toMatch(/没有执行|未执行|未提交|零提交|没启动/);
      expect(notice.content).toContain(`配置「${scenario.details.name}」`);
      expect(notice.content).toContain(`定时策略「${scenario.details.policy}」`);
      expect(notice.content).toContain(`（${scenario.details.time}）`);
    }
  });

  it('对实例名、策略名、时段做单行化与敏感信息清理', () => {
    const notice = buildScheduleStartFailureNotice(t, {
      name: '主账号\n伪造行 token=secret123456',
      policy: 'Bearer abcdefgh12345678',
      time: '每天\u202E 08:00',
    });

    expect(notice.content).not.toContain('\n');
    expect(notice.content).not.toContain('secret123456');
    expect(notice.content).not.toContain('abc12345678');
    expect(notice.content).toContain('token=***');
    expect(notice.content).toContain('主账号 伪造行 token=***');
    expect(notice.content).toContain('任务执行情况请在本地确认');
    // injection attempt stays on the existing line instead of forging a new one
    expect(notice.content.split('\n')).toHaveLength(1);
  });

  it('五种语言的定时启动失败文案都不宣称未执行且提示本地确认', () => {
    const cases: Array<{
      label: string;
      content: string;
      forbidden: RegExp[];
      required: string;
    }> = [
      {
        label: 'zh-CN',
        content: (zhCN as any).taskRuntime.notifyScheduleStartFailedContent,
        forbidden: [/没有执行|未执行|未提交|没启动/],
        required: '本地确认',
      },
      {
        label: 'zh-TW',
        content: (zhTW as any).taskRuntime.notifyScheduleStartFailedContent,
        forbidden: [/沒有執行|未執行|未提交|沒啟動/],
        required: '本機確認',
      },
      {
        label: 'en-US',
        content: (enUS as any).taskRuntime.notifyScheduleStartFailedContent,
        forbidden: [/did not (?:execute|run)|didn't run|not executed|never ran/i],
        required: 'confirm on this device',
      },
      {
        label: 'ja-JP',
        content: (jaJP as any).taskRuntime.notifyScheduleStartFailedContent,
        forbidden: [/実行されません|実行していません|未実行/],
        required: 'この端末で確認',
      },
      {
        label: 'ko-KR',
        content: (koKR as any).taskRuntime.notifyScheduleStartFailedContent,
        forbidden: [/실행되지 않았|실행하지 않았|미실행/],
        required: '이 기기에서 확인',
      },
    ];

    for (const entry of cases) {
      expect(typeof entry.content, entry.label).toBe('string');
      for (const forbidden of entry.forbidden) {
        expect(entry.content, entry.label).not.toMatch(forbidden);
      }
      expect(entry.content, entry.label).toContain(entry.required);
      expect(entry.content, entry.label).toContain('{{name}}');
      expect(entry.content, entry.label).toContain('{{policy}}');
      expect(entry.content, entry.label).toContain('{{time}}');
    }
  });
});

describe('notifyScheduleStartFailure', () => {
  it('仅在启用通知且开启「有任务失败时发送」时发送', async () => {
    resetMocks();
    await notifyScheduleStartFailure(INSTANCE, '每日 08:00', '2026-12-10 08:00');
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    const [configs, title, content] = h.dispatch.mock.calls[0];
    expect(configs).toEqual(h.notification.configs);
    expect(title).toBe('MaaPetit：定时启动未完成');
    expect(content).toContain('任务执行情况请在本地确认');
    expect(content).toContain('配置「主账号」');
  });

  it.each([
    ['通知总开关关闭', { enable: false, sendWhenComplete: true, sendWhenError: true }],
    ['「有任务失败时发送」关闭', { enable: true, sendWhenComplete: true, sendWhenError: false }],
  ])('%s 时不发送', async (_label, delivery) => {
    resetMocks();
    h.notification.delivery = delivery;
    await notifyScheduleStartFailure(INSTANCE, '每日 08:00', '2026-12-10 08:00');
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('没有通知渠道时不发送', async () => {
    resetMocks();
    h.notification.configs = [];
    await notifyScheduleStartFailure(INSTANCE, '每日 08:00', '2026-12-10 08:00');
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('实例名为空时回退到实例 ID，并清理动态字段', async () => {
    resetMocks();
    const unnamed = { id: 'instance-7', name: '' } as unknown as Instance;
    await notifyScheduleStartFailure(unnamed, 'policy\ntoken=leak123456', '08:00');
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    const content = String(h.dispatch.mock.calls[0][2]);
    expect(content).toContain('配置「instance-7」');
    expect(content).not.toContain('leak123456');
    expect(content.split('\n')).toHaveLength(1);
  });
});
