import { describe, it, expect } from 'vitest';
import { islandResources } from '@/hooks/useIslandResources';
import i18n from '@/i18n';

describe('native island configuration', () => {
  it.each(['zh-CN', 'zh-TW', 'en-US', 'ko-KR', 'ja-JP', 'vi-VN'] as const)('sends language and prices for %s', lang => {
    const { prices, shorePrices, words } = islandResources(lang);
    const bundle = i18n.getResourceBundle(lang, 'translation');
    const assist = bundle.fishingOverlay.residentAssistStatus;
    expect(new Set([assist.enabled, assist.disabled, assist.paused, assist.pausedByTask]).size).toBe(4);
    for (const label of [assist.enabled, assist.disabled, assist.paused, assist.pausedByTask]) {
      expect(label).toBeTruthy();
    }
    expect(words['mode.coastal']).toBeTruthy();
    expect(words.liveHooked).toBeTruthy();
    expect(words.seriesCatches).toBeTruthy();
    expect(words.catchesShort).toContain('{{n}}');
    expect(words.beachCaughtLabel).toBeTruthy();
    expect(words.beachLiveClawWarn).toBeTruthy();
    expect(words.beachClampOrdinal).toContain('{{n}}');
    for (const key of ['menuTop', 'menuLock', 'menuUnlock', 'menuCollapse', 'menuCloseIsland'] as const) {
      expect(bundle.fishingIsland[key]).toBeTruthy();
      expect(words[key]).toBe(bundle.fishingIsland[key]);
    }
    expect(Object.keys(prices).length).toBeGreaterThan(100);
    expect(prices['蓝带荷包鱼'].prices).toHaveLength(3);
    expect(prices['黄金突额隆头鱼'].book).toBe(192);
    expect(prices['黄金突额隆头鱼']).toEqual(prices['金黄突额隆头鱼']);
    expect(Object.keys(shorePrices).length).toBeGreaterThan(50);
    expect(Object.values(shorePrices)[0].prices).toHaveLength(3);
  });
});
