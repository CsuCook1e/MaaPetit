import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FISH_LOCATION_FILTER,
  filterAndRecalculateRanking,
  getFishHabitatInfo,
  lookupFishCreature,
  matchesFishArea,
  matchesFishHabitat,
  matchesFishLocation,
  summarizeWaterSpeciesRarity,
  updateFishLocationFilter,
} from '@/utils/fishingSpeciesHabitat';
import { buildFishRanking } from '@/utils/fishingDashboard';
import { DEFAULT_FISHING_PROFIT_SETTINGS } from '@/utils/fishingProfit';
import { FishingSpeciesRankingCard } from '@/components/fishing/FishingSpeciesRankingCard';
import { FishingReportPanel, type FishingStatsResponse } from '@/components/FishingReportPanel';
import { setLanguage } from '@/i18n';
import { makeWorkbenchDom, type WorkbenchElement } from './stubs/workbenchDom';

let root: Root | undefined;

afterEach(async () => {
  if (root) await React.act(async () => root!.unmount());
  root = undefined;
  vi.unstubAllGlobals();
  setLanguage('zh-CN');
});

beforeEach(() => {
  setLanguage('zh-CN');
});

async function mount(element: React.ReactElement): Promise<WorkbenchElement> {
  const dom = makeWorkbenchDom();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('window', Object.assign(dom.document.defaultView, { setTimeout, clearTimeout }));
  const { createRoot } = await import('react-dom/client');
  const container = dom.document.body.appendChild(dom.document.createElement('div'));
  root = createRoot(container as unknown as HTMLElement);
  await React.act(async () => root!.render(element));
  return container as unknown as WorkbenchElement;
}

describe('fishingSpeciesHabitat lookup and normalization', () => {
  it('resolves simplified, traditional, OCR aliases, English, Vietnamese, and radiant-prefixed names', () => {
    // Direct simplified names across all 5 habitats
    expect(getFishHabitatInfo('草鱼')).toMatchObject({
      classified: true,
      habitats: ['river'],
      areas: ['hexia', 'tafa'],
    });
    expect(getFishHabitatInfo('红纹刺鳅')).toMatchObject({
      classified: true,
      habitats: ['lowlake'],
      areas: ['hexia', 'tafa'],
    });
    expect(getFishHabitatInfo('哲罗鲑')).toMatchObject({
      classified: true,
      habitats: ['highlake'],
      areas: ['hexia'],
    });
    expect(getFishHabitatInfo('红月雷龙')).toMatchObject({
      classified: true,
      habitats: ['waterfall'],
      areas: ['hexia', 'tafa'],
    });
    expect(getFishHabitatInfo('金黄突额隆头鱼')).toMatchObject({
      classified: true,
      habitats: ['sea'],
      areas: ['starsea'],
    });

    // Traditional Chinese names (including wording differences from zh-CN)
    expect(lookupFishCreature('紅紋刺鰍')?.names['zh-CN']).toBe('红纹刺鳅');
    expect(lookupFishCreature('玫瑰斑馬魚')?.names['zh-CN']).toBe('玫瑰鿕');
    expect(lookupFishCreature('日光燈魚')?.names['zh-CN']).toBe('红绿灯鱼');
    expect(lookupFishCreature('黑雷龍魚')?.names['zh-CN']).toBe('暗雷龙');

    // OCR aliases & alternate catalog names
    expect(lookupFishCreature('虎河豚')?.names['zh-CN']).toBe('虎河鲀');
    expect(lookupFishCreature('赤红')?.names['zh-CN']).toBe('赤魟');
    expect(lookupFishCreature('黄金突额隆头鱼')?.names['zh-CN']).toBe('金黄突额隆头鱼');
    expect(lookupFishCreature('彩石螃皱')?.names['zh-CN']).toBe('彩石鳑鲏');

    // English & Vietnamese localized names (case-insensitive)
    expect(lookupFishCreature('Fire Eel')?.names['zh-CN']).toBe('红纹刺鳅');
    expect(lookupFishCreature('taimen')?.names['zh-CN']).toBe('哲罗鲑');
    expect(lookupFishCreature('Cá Chạch Lửa')?.names['zh-CN']).toBe('红纹刺鳅');

    // Radiant-prefixed variants
    expect(lookupFishCreature('焕彩红月雷龙')?.names['zh-CN']).toBe('红月雷龙');
    expect(lookupFishCreature('煥彩·虹鱒')?.names['zh-CN']).toBe('虹鳟');

    // Multi-area fish (home + starsea regions)
    expect(getFishHabitatInfo('太阳鱼')).toMatchObject({
      classified: true,
      habitats: ['river'],
      areas: ['hexia', 'tafa', 'starsea'],
    });

    // Unknown / unrecorded fish fall back to unclassified
    expect(getFishHabitatInfo('神秘新鱼种')).toEqual({
      creatureId: undefined,
      classified: false,
      habitats: [],
      areas: [],
      where: undefined,
    });
  });

  it('filters by habitat (including freshwater shortcut), area, intersection, and unclassified cleanly', () => {
    const freshwaterNames = ['草鱼', '红纹刺鳅', '哲罗鲑', '红月雷龙'];
    for (const name of freshwaterNames) {
      expect(matchesFishHabitat(getFishHabitatInfo(name), 'freshwater'), name).toBe(true);
    }
    expect(matchesFishHabitat(getFishHabitatInfo('金翅雀鲷'), 'freshwater')).toBe(false);
    expect(matchesFishHabitat(getFishHabitatInfo('神秘新鱼种'), 'freshwater')).toBe(false);

    // Multi-area fish matches any of its regions; exclusive fish only matches its own
    expect(matchesFishArea(getFishHabitatInfo('草鱼'), 'hexia')).toBe(true);
    expect(matchesFishArea(getFishHabitatInfo('草鱼'), 'tafa')).toBe(true);
    expect(matchesFishArea(getFishHabitatInfo('草鱼'), 'starsea')).toBe(false);

    expect(matchesFishArea(getFishHabitatInfo('太阳鱼'), 'starsea')).toBe(true);
    expect(matchesFishArea(getFishHabitatInfo('玫瑰鿕'), 'hexia')).toBe(true);
    expect(matchesFishArea(getFishHabitatInfo('玫瑰鿕'), 'tafa')).toBe(false);
    expect(matchesFishArea(getFishHabitatInfo('地图鱼'), 'tafa')).toBe(true);
    expect(matchesFishArea(getFishHabitatInfo('地图鱼'), 'hexia')).toBe(false);
    expect(matchesFishArea(getFishHabitatInfo('三色锦鲤'), 'starsea')).toBe(true);
    expect(matchesFishArea(getFishHabitatInfo('三色锦鲤'), 'hexia')).toBe(false);

    // Habitat + Area AND intersection
    expect(matchesFishLocation('玫瑰鿕', { habitat: 'lowlake', area: 'hexia' })).toBe(true);
    expect(matchesFishLocation('红纹刺鳅', { habitat: 'lowlake', area: 'hexia' })).toBe(true);
    expect(matchesFishLocation('地图鱼', { habitat: 'lowlake', area: 'hexia' })).toBe(false);
    expect(matchesFishLocation('哲罗鲑', { habitat: 'lowlake', area: 'hexia' })).toBe(false);

    // Unclassified matching and frictionless filter updates
    expect(matchesFishLocation('神秘新鱼种', DEFAULT_FISH_LOCATION_FILTER)).toBe(true);
    expect(matchesFishLocation('神秘新鱼种', { habitat: 'unclassified', area: 'all' })).toBe(true);
    expect(matchesFishLocation('神秘新鱼种', { habitat: 'all', area: 'unclassified' })).toBe(true);
    expect(matchesFishLocation('草鱼', { habitat: 'unclassified', area: 'all' })).toBe(false);

    expect(updateFishLocationFilter({ habitat: 'sea', area: 'hexia' }, { habitat: 'unclassified' })).toEqual({
      habitat: 'unclassified',
      area: 'all',
    });
    expect(updateFishLocationFilter({ habitat: 'unclassified', area: 'all' }, { area: 'tafa' })).toEqual({
      habitat: 'all',
      area: 'tafa',
    });
  });

  it('recalculates catch share percentages within the filtered water body and summarizes species rarity', () => {
    const ranking = buildFishRanking(
      {
        金翅雀鲷: 80, // sea, home, normal
        红薄荷神仙鱼: 20, // sea, hexia, gold
        鳇鱼: 5, // lowlake, hexia, gold
        红纹刺鳅: 15, // lowlake, home, purple
        地图鱼: 20, // lowlake, tafa, purple
        蓝刀鱼: 10, // highlake, home, normal
        神秘新鱼种: 10, // unclassified, normal
      },
      {},
      { 鳇鱼: 2 },
    );

    // Filter to lowlake: total = 5 + 15 + 20 = 40 (sea/highlake/unclassified excluded from denominator)
    const lowlake = filterAndRecalculateRanking(ranking, { habitat: 'lowlake', area: 'all' });
    expect(lowlake.unclassifiedInSource).toBe(1);
    expect(lowlake.items.map((item) => [item.name, item.sharePct])).toEqual([
      ['地图鱼', 50],
      ['红纹刺鳅', 37.5],
      ['鳇鱼', 12.5],
    ]);
    const pctSum = lowlake.items.reduce((sum, item) => sum + item.sharePct, 0);
    expect(pctSum).toBeCloseTo(100, 1);
    expect(lowlake.summary).toMatchObject({
      speciesCount: 3,
      totalCatches: 40,
      normalSpecies: 0,
      purpleSpecies: 2,
      goldSpecies: 1,
      radiantSpecies: 1,
      unclassifiedSpecies: 0,
    });

    // Filter to freshwater: lowlake (40) + highlake (10) = 50
    const freshwater = filterAndRecalculateRanking(ranking, { habitat: 'freshwater', area: 'all' });
    expect(freshwater.summary).toMatchObject({
      speciesCount: 4,
      totalCatches: 50,
      normalSpecies: 1,
      purpleSpecies: 2,
      goldSpecies: 1,
    });

    // Summarize directly on mixed unfiltered pool keeps unclassified visible
    const allSummary = summarizeWaterSpeciesRarity(ranking);
    expect(allSummary).toMatchObject({
      speciesCount: 7,
      totalCatches: 160,
      normalSpecies: 3,
      purpleSpecies: 2,
      goldSpecies: 2,
      unclassifiedSpecies: 1,
    });
  });
});

describe('fishing habitat/area interactive UI', () => {
  it('filters Daily Ranking card by habitat/area, recalculates shares, and keeps rarity/radiant/funnel controls', async () => {
    const items = buildFishRanking(
      {
        金翅雀鲷: 70, // sea, home, normal
        鳇鱼: 2, // lowlake, hexia, gold
        红纹刺鳅: 8, // lowlake, home, purple
        地图鱼: 10, // lowlake, tafa, purple
        神秘新鱼种: 10, // unclassified, normal
      },
      {},
      { 鳇鱼: 1 },
    );
    const onFilterSpecies = vi.fn();

    const container = await mount(
      React.createElement(FishingSpeciesRankingCard, {
        items,
        fishFilter: 'all',
        profitSettings: DEFAULT_FISHING_PROFIT_SETTINGS,
        onSelectSpecies: vi.fn(),
        onFilterSpecies,
      }),
    );

    // Unfiltered summary shows all 5 species including unclassified note
    const summaryEl = () => container.elements('div').find((el) => el.getAttribute('data-water-rarity-summary') === 'true')!;
    expect(summaryEl().textContent).toContain('全部水域已钓 5 种');
    expect(summaryEl().textContent).toContain('普通 2');
    expect(summaryEl().textContent).toContain('紫 2');
    expect(summaryEl().textContent).toContain('金 1');
    expect(summaryEl().textContent).toContain('未分类 1');

    // Filter to lowlake
    const lowlakeBtn = container.elements('button').find((b) => b.getAttribute('data-habitat-option') === 'lowlake')!;
    await React.act(async () => lowlakeBtn.click());

    expect(container.textContent).not.toContain('金翅雀鲷');
    expect(container.textContent).not.toContain('神秘新鱼种');
    expect(container.textContent).toContain('鳇鱼');
    expect(container.textContent).toContain('红纹刺鳅');
    expect(container.textContent).toContain('地图鱼');
    // Shares recalculated within lowlake (2 + 8 + 10 = 20 -> 50%, 40%, 10%)
    expect(container.textContent).toContain('50%');
    expect(container.textContent).toContain('40%');
    expect(container.textContent).toContain('10%');
    expect(container.textContent).toContain('焕彩');
    expect(summaryEl().textContent).toContain('低处湖泊已钓 3 种');
    expect(summaryEl().textContent).toContain('紫 2');
    expect(summaryEl().textContent).toContain('金 1');

    // Intersect with Hexia -> excludes 地图鱼 (tafa-only), recalculates 鳇鱼 (20%) & 红纹刺鳅 (80%)
    const hexiaBtn = container.elements('button').find((b) => b.getAttribute('data-area-option') === 'hexia')!;
    await React.act(async () => hexiaBtn.click());
    expect(container.textContent).not.toContain('地图鱼');
    expect(container.textContent).toContain('80%');
    expect(container.textContent).toContain('20%');

    // Funnel filter button still works for a filtered fish
    const funnelBtn = container
      .elements('button')
      .find((b) => (b.getAttribute('aria-label') ?? '').includes('鳇鱼'))!;
    expect(funnelBtn).toBeDefined();
    await React.act(async () => funnelBtn.click());
    expect(onFilterSpecies).toHaveBeenCalledWith('鳇鱼', false);

    // Switch to unclassified cleanly reveals the unknown fish
    const unclassifiedBtn = container
      .elements('button')
      .find((b) => b.getAttribute('data-habitat-option') === 'unclassified')!;
    await React.act(async () => unclassifiedBtn.click());
    expect(container.textContent).toContain('神秘新鱼种');
    expect(container.textContent).toContain('100%');
    expect(container.textContent).not.toContain('鳇鱼');
  });

  it('filters Daily Detail species chips and Single Session stream by habitat while recalculating shares', async () => {
    const day = '2026-12-10';
    const response: FishingStatsResponse = {
      selected_key: 'uid-1',
      accounts: [],
      stats: {
        schema_version: 1,
        scope: 'account',
        account_key: 'uid-1',
        days: {
          [day]: {
            summary: {
              sessions: 2,
              casts: 40,
              catches: 30,
              gold_catches: 1,
              gold_rarity_catches: 2,
              purple_catches: 8,
              radiant_catches: 1,
              new_catches: 0,
              unidentified_catches: 0,
              eats: 0,
              escaped: 0,
              timeouts: 0,
              duration_secs: 3600,
            },
            fish: { 金翅雀鲷: 20, 红纹刺鳅: 8, 鳇鱼: 2 },
            radiant_fish: { 鳇鱼: 1 },
            sessions: [
              {
                id: 'sea-sess',
                session_id: 'sea-sess',
                mode: 'coastal',
                started_at: `${day}T08:00:00+08:00`,
                ended_at: `${day}T08:30:00+08:00`,
                duration_secs: 1800,
                status: 'completed',
                casts: 20,
                catches: 20,
                gold_catches: 0,
                new_catches: 0,
                eats: 0,
                escaped: 0,
                timeouts: 0,
                fish: { 金翅雀鲷: 20 },
              },
              {
                id: 'pond-sess',
                session_id: 'pond-sess',
                mode: 'inland_lake',
                started_at: `${day}T10:00:00+08:00`,
                ended_at: `${day}T10:30:00+08:00`,
                duration_secs: 1800,
                status: 'completed',
                casts: 20,
                catches: 10,
                gold_catches: 1,
                gold_rarity_catches: 2,
                purple_catches: 8,
                radiant_catches: 1,
                new_catches: 0,
                eats: 0,
                escaped: 0,
                timeouts: 0,
                fish: { 红纹刺鳅: 8, 鳇鱼: 2 },
                radiant_fish: { 鳇鱼: 1 },
              },
            ],
          },
        },
      },
    };

    const container = await mount(
      React.createElement(FishingReportPanel, {
        data: response,
        expectedAccountKey: 'uid-1',
        loading: false,
        error: '',
        clearing: false,
        monthKey: '2026-12',
        selectedDay: day,
        onRefresh: vi.fn(),
        onClear: vi.fn(),
      }),
    );

    // Detail section comes first in default FishingLayout order; pick the first lowlake button (inside detail)
    const detailLowlakeBtn = container
      .elements('button')
      .find((b) => b.getAttribute('data-habitat-option') === 'lowlake')!;
    await React.act(async () => detailLowlakeBtn.click());

    // Day summary chips (h-9) should only contain lowlake fish with recalculated shares (80% & 20%)
    const dayChips = container
      .elements('button')
      .filter((b) => b.className.includes('mp-fish-chip') && b.className.includes('h-9'));
    expect(dayChips.map((c) => c.textContent)).toEqual([
      expect.stringContaining('鳇鱼'),
      expect.stringContaining('红纹刺鳅'),
    ]);
    expect(dayChips[0].textContent).toContain('20%');
    expect(dayChips[1].textContent).toContain('80%');

    // Session stream should keep only the pond session (1 session) and hide the sea-only session
    expect(container.textContent).toContain('1 场');
    const sessionChips = container
      .elements('button')
      .filter((b) => b.className.includes('mp-fish-chip') && b.className.includes('h-7'));
    expect(sessionChips).toHaveLength(2);
    expect(sessionChips.some((c) => c.textContent.includes('金翅雀鲷'))).toBe(false);
    expect(sessionChips.some((c) => c.textContent.includes('鳇鱼') && c.textContent.includes('20%'))).toBe(true);
    expect(sessionChips.some((c) => c.textContent.includes('红纹刺鳅') && c.textContent.includes('80%'))).toBe(true);
  });
});
