import { describe, expect, it } from 'vitest';
import { defaultExternalNotificationSettings, type AppSettings, type ExternalNotificationSettings } from '@/types/config';
import { sanitizeCredentialBackup } from '@/services/configService';
import {
  loadExternalNotificationSettings,
  serializeExternalNotificationSettings,
} from '@/utils/notificationConfig';

describe('external notification config migration and normalization', () => {
  it('migrates legacy runResultWebhook to legacyWebhook with delivery enabled', () => {
    const s = loadExternalNotificationSettings({
      runResultWebhook: 'https://hook.example/{title}',
    });
    expect(s.configs).toHaveLength(1);
    expect(s.configs[0].type).toBe('legacyWebhook');
    expect(s.delivery.enable).toBe(true);
  });

  it('preserves effective presentation defaults on legacy migration and restores saved preferences', () => {
    const legacy = loadExternalNotificationSettings({ runResultWebhook: 'https://hook.example/secret={content}' });
    expect(legacy.delivery).toEqual({ ...defaultExternalNotificationSettings.delivery, enable: true });
    const delivery = { ...legacy.delivery, detailLevel: 'compact' as const, includeFishingStats: false };
    const saved = serializeExternalNotificationSettings({ delivery, configs: legacy.configs }, 'project');
    const previous = { ...saved, delivery: { ...saved.delivery, includeConfigName: false } };
    const backup = sanitizeCredentialBackup(JSON.stringify({ settings: { externalNotification: previous } }));
    expect(backup).not.toContain('https://hook.example');
    expect(loadExternalNotificationSettings(JSON.parse(backup!).settings, 'project'))
      .toEqual({ delivery, configs: legacy.configs });
  });

  it('defaults to disabled with empty configs when no settings exist', () => {
    const s = loadExternalNotificationSettings({});
    expect(s.configs).toHaveLength(0);
    expect(s.delivery.enable).toBe(false);
    expect(s.delivery.sendOnRadiantCatch).toBe(true);
  });

  it('defaults missing radiant catch delivery to enabled and preserves an explicit opt-out', () => {
    const missing = loadExternalNotificationSettings({
      externalNotification: {
        delivery: { enable: true },
        configs: [],
      } as unknown as ExternalNotificationSettings,
    });
    expect(missing.delivery.sendOnRadiantCatch).toBe(true);

    const optedOut = loadExternalNotificationSettings({
      externalNotification: {
        delivery: { enable: true, sendOnRadiantCatch: false },
        configs: [],
      } as unknown as ExternalNotificationSettings,
    });
    expect(optedOut.delivery.sendOnRadiantCatch).toBe(false);
  });

  it('prefers valid externalNotification over legacy runResultWebhook', () => {
    const s = loadExternalNotificationSettings({
      runResultWebhook: 'https://legacy.example/',
      externalNotification: {
        delivery: { enable: true, sendWhenComplete: true, sendWhenError: true },
        configs: [
          {
            id: 'c1',
            type: 'customWebhook',
            url: 'https://a.example/',
            headers: '',
            body: '{}',
          },
        ],
      },
    });
    expect(s.configs).toHaveLength(1);
    expect(s.configs[0].type).toBe('customWebhook');
  });

  it('migrates idempotently and does not resurrect deleted migrated channels', () => {
    const once = loadExternalNotificationSettings({
      runResultWebhook: 'https://hook.example/',
    });
    const saved = serializeExternalNotificationSettings(once);
    const twice = loadExternalNotificationSettings({ externalNotification: saved });
    expect(twice.configs).toHaveLength(1);
    expect(twice.configs[0].type).toBe('legacyWebhook');

    const emptied = serializeExternalNotificationSettings({
      delivery: once.delivery,
      configs: [],
    });
    const reloaded = loadExternalNotificationSettings({
      runResultWebhook: 'https://hook.example/',
      externalNotification: emptied,
    });
    expect(reloaded.configs).toHaveLength(0);
  });

  it('falls back to legacy migration when externalNotification is malformed', () => {
    const s = loadExternalNotificationSettings({
      runResultWebhook: 'https://hook.example/',
      externalNotification: {
        configs: 'not-an-array',
      } as unknown as ExternalNotificationSettings,
    });
    expect(s.configs).toHaveLength(1);
    expect(s.configs[0].type).toBe('legacyWebhook');

    const s2 = loadExternalNotificationSettings({
      externalNotification: { configs: 42 } as unknown as ExternalNotificationSettings,
    });
    expect(s2.configs).toHaveLength(0);
  });

  it('filters unknown channel types while keeping supported ones', () => {
    const s = loadExternalNotificationSettings({
      externalNotification: {
        configs: [
          { id: 'x1', type: 'serverChan', sendKey: 'k' },
          { id: 'x2', type: 'legacyWebhook', url: 'https://a.example/' },
        ],
      } as unknown as ExternalNotificationSettings,
    });
    expect(s.configs).toHaveLength(1);
    expect(s.configs[0].id).toBe('x2');
  });

  it('obfuscates customWebhook url, headers, and body on save and round-trips cleanly', () => {
    const runtime = loadExternalNotificationSettings({
      externalNotification: {
        delivery: { enable: true, sendWhenComplete: true, sendWhenError: true },
        configs: [
          {
            id: 'c1',
            type: 'customWebhook',
            url: 'https://a.example/token',
            headers: 'Authorization: Bearer abc',
            body: '{"k":"{title}"}',
          },
        ],
      },
    });
    const saved = serializeExternalNotificationSettings(runtime);
    const savedCfg = saved.configs[0];
    expect(savedCfg.type).toBe('customWebhook');
    if (savedCfg.type === 'customWebhook') {
      expect(savedCfg.url.startsWith('enc:v1:')).toBe(true);
      expect(savedCfg.headers.startsWith('enc:v1:')).toBe(true);
      expect(savedCfg.body.startsWith('enc:v1:')).toBe(true);
    }

    const back = loadExternalNotificationSettings({ externalNotification: saved });
    const backCfg = back.configs[0];
    expect(backCfg.type).toBe('customWebhook');
    if (backCfg.type === 'customWebhook') {
      expect(backCfg.url).toBe('https://a.example/token');
      expect(backCfg.headers).toBe('Authorization: Bearer abc');
      expect(backCfg.body).toBe('{"k":"{title}"}');
    }
  });

  it('reads unprefixed plaintext fields and preserves undecryptable values without clearing', () => {
    const plain = loadExternalNotificationSettings({
      externalNotification: {
        delivery: { enable: false, sendWhenComplete: true, sendWhenError: true },
        configs: [
          {
            id: 'c1',
            type: 'customWebhook',
            url: 'https://a.example/',
            headers: '',
            body: 'plain-body',
          },
        ],
      },
    });
    expect(plain.configs[0].type === 'customWebhook' && plain.configs[0].body).toBe('plain-body');

    const corrupted = loadExternalNotificationSettings({
      externalNotification: {
        delivery: { enable: false, sendWhenComplete: true, sendWhenError: true },
        configs: [
          {
            id: 'c1',
            type: 'customWebhook',
            url: 'enc:v1:%%%invalid%%%',
            headers: '',
            body: '',
          },
        ],
      },
    });
    expect(corrupted.configs[0].type === 'customWebhook' && corrupted.configs[0].url).toBe(
      '%%%invalid%%%',
    );
  });

  it('obfuscates only appSecret for qqBot while keeping appId and userOpenid readable', () => {
    const runtime = loadExternalNotificationSettings({
      externalNotification: {
        delivery: { enable: true, sendWhenComplete: true, sendWhenError: true },
        configs: [
          {
            id: 'q1',
            type: 'qqBot',
            appId: '1024',
            appSecret: 'plain-secret',
            userOpenid: 'OPENID_X',
          },
        ],
      },
    });
    expect(runtime.configs).toHaveLength(1);
    expect(runtime.configs[0]).toMatchObject({ type: 'qqBot', format: 'plain' });
    if (runtime.configs[0].type === 'qqBot') runtime.configs[0].format = 'markdown';

    const saved = serializeExternalNotificationSettings(runtime);
    const savedQq = saved.configs[0];
    expect(savedQq.type).toBe('qqBot');
    if (savedQq.type === 'qqBot') {
      expect(savedQq.format).toBe('markdown');
      expect(savedQq.appSecret.startsWith('enc:v1:')).toBe(true);
      expect(savedQq.appId).toBe('1024');
      expect(savedQq.userOpenid).toBe('OPENID_X');
    }

    const back = loadExternalNotificationSettings({ externalNotification: saved });
    expect(back.configs[0]).toMatchObject({ format: 'markdown' });
    expect(back.configs[0].type === 'qqBot' && back.configs[0].appSecret).toBe('plain-secret');
  });

  it('fills missing defaults and isolates fields with invalid runtime types', () => {
    const missing = loadExternalNotificationSettings({
      externalNotification: {
        delivery: { enable: true },
        configs: [{ id: 'c1', type: 'customWebhook' }],
      } as unknown as ExternalNotificationSettings,
    });
    expect(missing.delivery.sendWhenComplete).toBe(true);
    expect(missing.delivery.sendWhenError).toBe(true);
    if (missing.configs[0].type === 'customWebhook') {
      expect(missing.configs[0].url).toBe('');
      expect(missing.configs[0].body).toBe('');
    }

    const wrongTypes = loadExternalNotificationSettings({
      externalNotification: {
        configs: [
          { id: 123, type: 'customWebhook', url: 456, headers: true, body: null, format: 123 },
          { id: 'q1', type: 'qqBot', format: 42, qqMarkdown: false, appId: 999, appSecret: 's', userOpenid: 'o' },
        ],
      } as unknown as ExternalNotificationSettings,
    } as AppSettings);
    expect(wrongTypes.configs[0]).not.toHaveProperty('format');
    expect(wrongTypes.configs[1]).toMatchObject({ format: 'plain' });
    expect(wrongTypes.configs[1]).not.toHaveProperty('qqMarkdown');
    expect(typeof wrongTypes.configs[0].id).toBe('string');
    expect(wrongTypes.configs[0].id).not.toBe('123');
    if (wrongTypes.configs[0].type === 'customWebhook') {
      expect(wrongTypes.configs[0].url).toBe('');
      expect(wrongTypes.configs[0].headers).toBe('');
      expect(wrongTypes.configs[0].body).toBe('');
    }
    if (wrongTypes.configs[1].type === 'qqBot') {
      expect(wrongTypes.configs[1].appId).toBe('');
      expect(wrongTypes.configs[1].appSecret).toBe('s');
    }
  });
});

it('keeps manual stop notifications off by default and persists opt-in', () => {
  const settings = loadExternalNotificationSettings({});
  expect(settings.delivery.sendWhenStopped).toBe(false);
  settings.delivery.sendWhenStopped = true;
  const externalNotification = serializeExternalNotificationSettings(settings);
  expect(loadExternalNotificationSettings({ externalNotification }).delivery.sendWhenStopped).toBe(true);
});
