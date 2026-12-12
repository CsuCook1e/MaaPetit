import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { NotificationSection } from '@/components/settings/NotificationSection';
import { defaultExternalNotificationSettings } from '@/types/config';

const settings = vi.hoisted(() => ({
  markdown: false,
  detailLevel: 'detailed' as 'detailed' | 'compact',
}));

vi.mock('@/utils/paths', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/utils/paths')>(),
  isTauri: () => true,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/stores/appStore', async () => {
  const { defaultExternalNotificationSettings } = await import('@/types/config');
  return {
    useAppStore: (select: (state: unknown) => unknown) => select({
      notificationDeliveryHistory: { generation: 0, pendingTests: new Map(), channels: {}, latest: null },
      externalNotification: {
        configs: settings.markdown ? [
          { id: 'sample', type: 'qqBot', appId: '', appSecret: '', userOpenid: '', format: 'markdown' },
        ] : [],
        delivery: { ...defaultExternalNotificationSettings.delivery, detailLevel: settings.detailLevel },
      },
    }),
  };
});

function fishingToggle(markup: string): string | undefined {
  return markup.match(
    /<button[^>]*aria-label="notificationReport\.includeFishingStats"[^>]*>/,
  )?.[0];
}

function activeDetailLabel(markup: string): string | undefined {
  return markup.match(
    /<button[^>]*aria-pressed="true"[^>]*>(notificationReport\.detail(?:Compact|Detailed))<\/button>/,
  )?.[1];
}

it('keeps fishing statistics enabled in both detail modes', () => {
  expect(defaultExternalNotificationSettings.delivery.includeFishingStats).toBe(true);

  settings.detailLevel = 'compact';
  const compact = renderToStaticMarkup(createElement(NotificationSection));
  const compactToggle = fishingToggle(compact);
  expect(compactToggle).toBeDefined();
  expect(compactToggle).toContain('aria-checked="true"');
  expect(compactToggle).not.toContain('disabled=""');
  expect(activeDetailLabel(compact)).toBe('notificationReport.detailCompact');
  expect(compact).not.toContain('<select');
  expect(compact).not.toContain('type="checkbox"');

  settings.detailLevel = 'detailed';
  const detailed = renderToStaticMarkup(createElement(NotificationSection));
  const detailedToggle = fishingToggle(detailed);
  expect(detailedToggle).toBeDefined();
  expect(detailedToggle).toContain('aria-checked="true"');
  expect(detailedToggle).not.toContain('disabled=""');
  expect(activeDetailLabel(detailed)).toBe('notificationReport.detailDetailed');
});

it('marks the chosen QQ format and shows its experimental preview', () => {
  settings.markdown = true;
  try {
    const markup = renderToStaticMarkup(createElement(NotificationSection));
    expect(markup).toMatch(/aria-pressed="true"[^>]*>Markdown [(]β[)]/);
    expect(markup).toContain('notification.qqExperiment');
    expect(markup).toContain('🎣');
  } finally {
    settings.markdown = false;
  }
});
