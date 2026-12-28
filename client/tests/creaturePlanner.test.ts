import { describe, expect, it } from 'vitest';
import {
  CONCRETE_SEASONS,
  CONCRETE_TIMES,
  CONCRETE_WEATHERS,
  creatureById,
  creatureTimeOfDay,
  creatures,
  createDefaultCreatureFilters,
  filterCreatures,
  getHabitatsForKind,
  matchesCreatureSeason,
  matchesCreatureTime,
  matchesCreatureWeather,
  type Creature,
} from '@/utils/handbookCreatures';
import {
  buildPlanFromFilters,
  buildTargetPlans,
  collectUnownedCreatureIds,
  comparePlans,
  filterCreatureIdsByConditions,
  matchesPlannerConditionFilter,
  refreshPlanOwnedStats,
  summarizeCreaturePool,
} from '@/utils/creaturePlanner';
import {
  ALL_EXCLUDE_DIMENSIONS,
  BROWSE_EXCLUDE_DIMENSIONS,
  DEFAULT_CREATURE_CONDITION_STATE,
  applyConditionExclusionToggle,
  applyConditionSelection,
  clearConditionExclusions,
  countCreatureExclusions,
  getCreatureExclusions,
} from '@/utils/creatureConditionFilters';
import { getIsletCreatureIds, isletById } from '@/utils/handbookStarsea';

describe('enhanced creature condition filters', () => {
  it('uses server time and valid custom sunrise/sunset with a fallback to 07:00–16:00', () => {
    const now = Date.UTC(2026, 11, 28, 8, 30);
    expect(creatureTimeOfDay(now, 'cn')).toBe('night');
    expect(creatureTimeOfDay(now, 'eu')).toBe('day');
    expect(creatureTimeOfDay(now, 'us')).toBe('night');
    const hours = { sunrise: '6', sunset: '16:31' };
    expect(creatureTimeOfDay(now, 'cn', hours)).toBe('day');
    expect(creatureTimeOfDay(now + 60_000, 'cn', hours)).toBe('night');
    expect(creatureTimeOfDay(now, 'cn', { sunrise: '13:00', sunset: '18:00' })).toBe('night');
    expect(creatureTimeOfDay(now, 'cn', { sunrise: '07:00', sunset: '16:99' })).toBe('night');
  });

  it('exposes kind-scoped habitats for fishing, shore and insect catching', () => {
    expect(getHabitatsForKind('fish')).toEqual(['sea', 'river', 'highlake', 'lowlake', 'waterfall']);
    expect(getHabitatsForKind('shore')).toEqual(['intertidal']);
    expect(getHabitatsForKind('insect')).toContain('air');
    expect(getHabitatsForKind('insect')).toContain('flowers');
    expect(getHabitatsForKind('all').length).toBeGreaterThanOrEqual(14);
  });

  it('supports area=all, habitat, clear weather and exclusive matchMode', () => {
    const base = createDefaultCreatureFilters('all');
    expect(filterCreatures(base, new Set())).toHaveLength(creatures.length);

    const waterfallFish = filterCreatures({ ...base, kind: 'fish', habitat: 'waterfall' }, new Set());
    expect(waterfallFish.length).toBeGreaterThan(0);
    expect(waterfallFish.every((item) => item.kind === 'fish' && item.habitat === 'waterfall')).toBe(true);

    const clearWeather = filterCreatures({ ...base, weather: 'clear' }, new Set());
    expect(clearWeather.every((item) => item.weather === 'all')).toBe(true);
    expect(clearWeather.length).toBeLessThan(creatures.length);

    const rainPool = filterCreatures({ ...base, weather: 'rain', matchMode: 'pool' }, new Set());
    const rainExclusive = filterCreatures({ ...base, weather: 'rain', matchMode: 'exclusive' }, new Set());
    expect(rainExclusive.length).toBeGreaterThan(0);
    expect(rainExclusive.every((item) => item.weather === 'rain')).toBe(true);
    expect(rainPool.length).toBeGreaterThan(rainExclusive.length);

    const nightExclusive = filterCreatures({ ...base, time: 'night', matchMode: 'exclusive' }, new Set());
    expect(nightExclusive.length).toBeGreaterThan(0);
    expect(nightExclusive.every((item) => item.time === 'night')).toBe(true);
  });

  it('supports starsea sub-scopes, specific islet allowlists, and deterministic sorting', () => {
    const base = createDefaultCreatureFilters('starsea');
    const snowOnly = filterCreatures({ ...base, starseaScope: 'starsea-snow' }, new Set());
    expect(snowOnly.length).toBeGreaterThan(0);
    expect(snowOnly.every((item) => item.where === 'starsea-snow' || item.regions.includes('hexia-h84'))).toBe(true);

    const islet = isletById.get('ashen-ore')!;
    const allowed = new Set(getIsletCreatureIds(islet));
    const isletFiltered = filterCreatures(base, new Set(), allowed);
    expect(isletFiltered.length).toBeGreaterThan(0);
    expect(isletFiltered.every((item) => allowed.has(item.id))).toBe(true);

    const owned = new Set([waterfallSampleId()]);
    const sortedMissing = filterCreatures(
      { ...createDefaultCreatureFilters('all'), kind: 'fish', habitat: 'waterfall', sortBy: 'missingFirst' },
      owned,
    );
    expect(sortedMissing[sortedMissing.length - 1].id).toBe(waterfallSampleId());

    const sortedPrice = filterCreatures(
      { ...createDefaultCreatureFilters('all'), kind: 'fish', sortBy: 'priceDesc' },
      new Set(),
    );
    for (let i = 1; i < sortedPrice.length; i += 1) {
      expect(sortedPrice[i - 1].price ?? -1).toBeGreaterThanOrEqual(sortedPrice[i].price ?? -1);
    }
  });
});

function waterfallSampleId(): string {
  return creatures.find((item) => item.kind === 'fish' && item.habitat === 'waterfall')!.id;
}

describe('creature planner target import and spawn-condition filters', () => {
  it('collects all unowned creatures and filters them by area, time and weather', () => {
    const owned = new Set(creatures.slice(0, 3).map((item) => item.id));
    const allUnowned = collectUnownedCreatureIds(owned);
    expect(allUnowned).toHaveLength(creatures.length - 3);
    expect(allUnowned.every((id) => !owned.has(id))).toBe(true);

    const nightHexia = collectUnownedCreatureIds(owned, { area: 'hexia', time: 'night' });
    expect(nightHexia.length).toBeGreaterThan(0);
    for (const id of nightHexia) {
      const creature = creatureById.get(id)!;
      expect(owned.has(id)).toBe(false);
      expect(matchesPlannerConditionFilter(creature, { area: 'hexia', time: 'night' })).toBe(true);
      expect(creature.time).toMatch(/^(all|night)$/);
      expect(['home', 'hexia']).toContain(creature.where);
    }

    const dayOnly = collectUnownedCreatureIds(owned, { area: 'hexia', time: 'day' });
    expect(dayOnly.every((id) => {
      const creature = creatureById.get(id)!;
      return creature.time === 'all' || creature.time === 'day';
    })).toBe(true);
    expect(dayOnly).not.toEqual(nightHexia);
  });

  it('filters selected target ids by conditions while preserving order and deduplicating', () => {
    const filtered = filterCreatureIdsByConditions(
      creatures.map((item) => item.id),
      { area: 'hexia', time: 'day', weather: 'clear' },
    );
    expect(filtered.length).toBeGreaterThan(0);
    for (const id of filtered) {
      const creature = creatureById.get(id)!;
      expect(creature.weather).toBe('all');
      expect(creature.time === 'all' || creature.time === 'day').toBe(true);
      expect(['home', 'hexia']).toContain(creature.where);
    }
    expect(filterCreatureIdsByConditions([filtered[0], filtered[0], 'missing-id'], { area: 'all' }))
      .toEqual([filtered[0]]);
  });
});

describe('creature farming planner and comparison', () => {
  it('derives deduplicated home plans with co-occurring bycatch for a target fish', () => {
    // 41009 = Fire Eel (home, lowlake, night, spring/summer)
    const plans = buildTargetPlans({
      targetIds: ['41009'],
      owned: new Set(),
      companionScope: 'same-habitat',
      sortBy: 'coverage',
    });
    expect(plans.length).toBeGreaterThan(0);
    for (const plan of plans) {
      expect(plan.coveredTargetIds).toEqual(['41009']);
      expect(plan.habitat).toBe('lowlake');
      expect(plan.times).toEqual(['night']);
      expect(plan.seasons.every((s) => s === 'spring' || s === 'summer')).toBe(true);
      expect(plan.poolIds).toContain('41009');
      expect(plan.companionIds).not.toContain('41009');
      expect(plan.totalCount).toBe(plan.poolIds.length);
      expect(plan.companionIds.length).toBe(plan.totalCount - 1);
    }
  });

  it('merges identical hexia and tafa pools into home area and ranks focused vs missing plans', () => {
    const waterfallId = waterfallSampleId();
    const focused = buildTargetPlans({
      targetIds: [waterfallId],
      owned: new Set(),
      companionScope: 'same-habitat',
      sortBy: 'focused',
    });
    expect(focused.length).toBeGreaterThan(0);
    expect(focused[0].area).toBe('home');

    // Verify focused mode puts smallest pool first for a fish whose pool grows on rain/night
    const riverHomeFish = creatures.find(
      (item) => item.kind === 'fish' && item.habitat === 'river' && item.where === 'home' && item.time === 'all' && item.weather === 'all',
    )!;
    const focusedRiver = buildTargetPlans({
      targetIds: [riverHomeFish.id],
      owned: new Set(),
      area: 'hexia',
      companionScope: 'same-habitat',
      sortBy: 'focused',
    });
    const missingRiver = buildTargetPlans({
      targetIds: [riverHomeFish.id],
      owned: new Set(),
      area: 'hexia',
      companionScope: 'same-habitat',
      sortBy: 'missing',
    });
    expect(focusedRiver[0].totalCount).toBeLessThanOrEqual(missingRiver[0].totalCount);
    expect(missingRiver[0].companionMissingCount).toBeGreaterThanOrEqual(focusedRiver[0].companionMissingCount);
  });

  it('supports shore and insect targets as well as multi-target whole-location plans and starsea islets', () => {
    const shoreTarget = creatures.find((item) => item.kind === 'shore' && item.where === 'tafa')!;
    const insectTarget = creatures.find((item) => item.kind === 'insect' && item.where === 'home' && item.seasons.length === 0)!;

    const combined = buildTargetPlans({
      targetIds: [shoreTarget.id, insectTarget.id],
      owned: new Set(),
      area: 'tafa',
      companionScope: 'all-kinds',
      sortBy: 'coverage',
    });
    expect(combined.length).toBeGreaterThan(0);
    expect(combined[0].coveredTargetIds).toEqual(expect.arrayContaining([shoreTarget.id, insectTarget.id]));

    const starseaCreature = creatures.find((item) => item.where === 'starsea-hexia')!;
    const starseaPlans = buildTargetPlans({
      targetIds: [starseaCreature.id],
      owned: new Set(),
      area: 'starsea',
      companionScope: 'same-habitat',
    });
    expect(starseaPlans.length).toBeGreaterThan(0);
    expect(starseaPlans.every((plan) => plan.source === 'starsea-islet' && Boolean(plan.isletId))).toBe(true);
  });

  it('snapshots custom filter scenarios, refreshes owned metrics, and compares plans side by side', () => {
    const planA = buildPlanFromFilters(
      { ...createDefaultCreatureFilters('hexia'), kind: 'fish', habitat: 'river', season: 'spring', time: 'day', weather: 'clear' },
      new Set(),
    );
    const planB = buildPlanFromFilters(
      { ...createDefaultCreatureFilters('tafa'), kind: 'fish', habitat: 'river', season: 'spring', time: 'night', weather: 'rain' },
      new Set(),
    );

    const summaryA = summarizeCreaturePool(
      planA.poolIds.map((id) => creatureById.get(id)!),
      new Set(),
    );
    expect(summaryA.totalCount).toBe(planA.totalCount);

    const comparison = comparePlans([planA, planB]);
    expect(comparison.plans).toHaveLength(2);
    expect(comparison.smallestPoolCount).toBe(Math.min(planA.totalCount, planB.totalCount));
    expect(comparison.sharedIds.every((id) => planA.poolIds.includes(id) && planB.poolIds.includes(id))).toBe(true);
    expect(comparison.uniqueIdsByPlan[planA.id].every((id) => !planB.poolIds.includes(id))).toBe(true);
    expect(comparison.uniqueIdsByPlan[planB.id].every((id) => !planA.poolIds.includes(id))).toBe(true);

    const owned = new Set(planA.poolIds.slice(0, 3));
    const refreshed = refreshPlanOwnedStats(planA, owned, [planA.poolIds[0]]);
    expect(refreshed.missingCount).toBe(planA.totalCount - 3);
    expect(refreshed.coveredTargetIds).toEqual([planA.poolIds[0]]);
    expect(refreshed.companionMissingCount).toBe(planA.totalCount - 3);
  });
});

describe('creature condition exclusion filters and planner linkage (#1726)', () => {
  it('hides only creatures exclusively bound to excluded weather, time, or seasons', () => {
    const base = createDefaultCreatureFilters('all');
    const rainOnlyCount = creatures.filter((item) => item.weather === 'rain').length;
    const snowOnlyCount = creatures.filter((item) => item.weather === 'snow').length;
    expect(rainOnlyCount).toBeGreaterThan(0);
    expect(snowOnlyCount).toBeGreaterThan(0);

    // Exclude rain: hides rain-only, keeps all-weather and snow-only
    const noRain = filterCreatures({ ...base, excludeWeathers: ['rain'] }, new Set());
    expect(noRain).toHaveLength(creatures.length - rainOnlyCount);
    expect(noRain.some((item) => item.weather === 'rain')).toBe(false);
    expect(noRain.some((item) => item.weather === 'snow')).toBe(true);
    expect(noRain.some((item) => item.weather === 'all')).toBe(true);

    // Stacked exclude rain + snow: leaves only all-weather creatures
    const noRainNoSnow = filterCreatures({ ...base, excludeWeathers: ['rain', 'snow'] }, new Set());
    expect(noRainNoSnow).toHaveLength(creatures.length - rainOnlyCount - snowOnlyCount);
    expect(noRainNoSnow.every((item) => item.weather === 'all')).toBe(true);

    // Exclude clear on synthetic clear-only vs all-weather creatures
    const clearOnlyCreature: Creature = { ...creatures[0], id: 'synthetic-clear', weather: 'clear' };
    const allWeatherCreature: Creature = { ...creatures[0], id: 'synthetic-all', weather: 'all' };
    expect(matchesCreatureWeather(clearOnlyCreature, 'any', 'pool', ['clear'])).toBe(false);
    expect(matchesCreatureWeather(allWeatherCreature, 'any', 'pool', ['clear'])).toBe(true);

    // Exclude time: night hides night-only while retaining day and all-day
    const nightOnlyCount = creatures.filter((item) => item.time === 'night').length;
    const noNight = filterCreatures({ ...base, excludeTimes: ['night'] }, new Set());
    expect(noNight).toHaveLength(creatures.length - nightOnlyCount);
    expect(noNight.some((item) => item.time === 'night')).toBe(false);
    expect(noNight.some((item) => item.time === 'day')).toBe(true);
    expect(noNight.some((item) => item.time === 'all')).toBe(true);
    expect(matchesCreatureTime(creatures.find((item) => item.time === 'day')!, 'any', 'pool', ['day'])).toBe(false);

    // Multi-season creatures: ['winter', 'spring'] survives excluding winter alone, hidden when both excluded
    const winterOnly = creatures.find((item) => item.seasons.length === 1 && item.seasons[0] === 'winter')!;
    const winterSpring = creatures.find((item) => item.seasons.includes('winter') && item.seasons.includes('spring'))!;
    const springSummer = creatures.find((item) => item.seasons.includes('spring') && item.seasons.includes('summer'))!;
    const yearRound = creatures.find((item) => item.seasons.length === 0)!;

    expect(matchesCreatureSeason(winterOnly, 'any', 'pool', ['winter'])).toBe(false);
    expect(matchesCreatureSeason(winterSpring, 'any', 'pool', ['winter'])).toBe(true);
    expect(matchesCreatureSeason(yearRound, 'any', 'pool', ['winter'])).toBe(true);

    expect(matchesCreatureSeason(winterSpring, 'any', 'pool', ['winter', 'spring'])).toBe(false);
    expect(matchesCreatureSeason(springSummer, 'any', 'pool', ['winter', 'spring'])).toBe(true);
    expect(matchesCreatureSeason(yearRound, 'any', 'pool', ['winter', 'spring'])).toBe(true);
  });

  it('composes positive filters with exclusions and handles contradictory or all-excluded dimensions safely', () => {
    const base = createDefaultCreatureFilters('all');

    // Positive season=winter + exclude rain: winter-compatible and not rain-only
    const winterNoRain = filterCreatures(
      { ...base, season: 'winter', excludeWeathers: ['rain'] },
      new Set(),
    );
    expect(winterNoRain.length).toBeGreaterThan(0);
    expect(winterNoRain.every((item) =>
      (item.seasons.length === 0 || item.seasons.includes('winter')) && item.weather !== 'rain',
    )).toBe(true);

    // Positive + matchMode=exclusive + stacked exclusions across dimensions
    const winterExclusiveNoRainNoNight = filterCreatures(
      {
        ...base,
        season: 'winter',
        matchMode: 'exclusive',
        excludeWeathers: ['rain'],
        excludeTimes: ['night'],
      },
      new Set(),
    );
    expect(winterExclusiveNoRainNoNight.length).toBeGreaterThan(0);
    expect(winterExclusiveNoRainNoNight.every((item) =>
      item.seasons.includes('winter') && item.weather !== 'rain' && item.time !== 'night',
    )).toBe(true);

    // Contradictory positive include + same value exclude -> clean empty set
    expect(filterCreatures({ ...base, weather: 'rain', excludeWeathers: ['rain'] }, new Set())).toEqual([]);
    expect(filterCreatures({ ...base, time: 'night', excludeTimes: ['night'] }, new Set())).toEqual([]);
    expect(filterCreatures({ ...base, season: 'winter', excludeSeasons: ['winter'] }, new Set())).toEqual([]);

    // Excluding every concrete value of any dimension -> clean empty set with zero throws/NaNs
    const allWeatherExcluded = filterCreatures({ ...base, excludeWeathers: [...CONCRETE_WEATHERS] }, new Set());
    expect(allWeatherExcluded).toEqual([]);
    expect(summarizeCreaturePool(allWeatherExcluded, new Set())).toEqual({
      totalCount: 0,
      missingCount: 0,
      rareCount: 0,
      avgPrice: 0,
      byKind: { fish: 0, shore: 0, insect: 0 },
    });
    expect(filterCreatures({ ...base, excludeTimes: [...CONCRETE_TIMES] }, new Set())).toEqual([]);
    expect(filterCreatures({ ...base, excludeSeasons: [...CONCRETE_SEASONS] }, new Set())).toEqual([]);
  });

  it('prevents home and starsea planner scenarios from generating excluded weather, time, or season options', () => {
    // Pick an all-weather home fish so plans could otherwise generate rain/snow/clear
    const riverFish = creatures.find(
      (item) => item.kind === 'fish' && item.habitat === 'river' && item.where === 'home' && item.weather === 'all' && item.time === 'all',
    )!;

    const noRainPlans = buildTargetPlans({
      targetIds: [riverFish.id],
      owned: new Set(),
      area: 'hexia',
      excludeWeathers: ['rain'],
      companionScope: 'same-habitat',
    });
    expect(noRainPlans.length).toBeGreaterThan(0);
    for (const plan of noRainPlans) {
      expect(plan.weathers).not.toContain('rain');
      expect(plan.weathers).not.toContain('all');
      expect(plan.weathers.every((w) => w === 'clear' || w === 'snow')).toBe(true);
    }

    const clearDayOnlyPlans = buildTargetPlans({
      targetIds: [riverFish.id],
      owned: new Set(),
      area: 'hexia',
      excludeWeathers: ['rain', 'snow'],
      excludeTimes: ['night'],
      excludeSeasons: ['winter'],
      companionScope: 'same-habitat',
    });
    expect(clearDayOnlyPlans.length).toBeGreaterThan(0);
    for (const plan of clearDayOnlyPlans) {
      expect(plan.weathers).toEqual(['clear']);
      expect(plan.times).toEqual(['day']);
      expect(plan.seasons.length).toBeGreaterThan(0);
      expect(plan.seasons).not.toContain('winter');
    }

    // Starsea islet plans also respect exclusions
    const starseaTarget = creatures.find((item) => item.where === 'starsea-hexia' && item.weather === 'all')!;
    const starseaNoRainNoNight = buildTargetPlans({
      targetIds: [starseaTarget.id],
      owned: new Set(),
      area: 'starsea',
      excludeWeathers: ['rain'],
      excludeTimes: ['night'],
    });
    expect(starseaNoRainNoNight.length).toBeGreaterThan(0);
    for (const plan of starseaNoRainNoNight) {
      expect(plan.source).toBe('starsea-islet');
      expect(plan.weathers).not.toContain('rain');
      expect(plan.weathers).not.toContain('all');
      expect(plan.times).toEqual(['day']);
    }

    // Excluding all options in any dimension produces zero plans cleanly
    expect(buildTargetPlans({
      targetIds: [riverFish.id],
      owned: new Set(),
      excludeWeathers: [...CONCRETE_WEATHERS],
    })).toEqual([]);
    expect(buildTargetPlans({
      targetIds: [riverFish.id],
      owned: new Set(),
      excludeTimes: [...CONCRETE_TIMES],
    })).toEqual([]);
    expect(buildTargetPlans({
      targetIds: [riverFish.id],
      owned: new Set(),
      excludeSeasons: [...CONCRETE_SEASONS],
    })).toEqual([]);
  });

  it('keeps target filtering, unowned import, recommended plans, and pinned comparisons on the same target set (#1474)', () => {
    const rainTarget = creatures.find((item) => item.weather === 'rain' && item.where !== 'starsea')!;
    const allWeatherTarget = creatures.find((item) => item.weather === 'all' && item.where === 'home' && item.kind === 'fish')!;
    const snowTarget = creatures.find((item) => item.weather === 'snow')!;
    const allTargets = [rainTarget.id, allWeatherTarget.id, snowTarget.id];

    const filter = { excludeWeathers: ['rain'] as const };
    const matchedTargets = filterCreatureIdsByConditions(allTargets, filter);
    expect(matchedTargets).toEqual([allWeatherTarget.id, snowTarget.id]);
    expect(matchedTargets).not.toContain(rainTarget.id);

    const unownedNoRain = collectUnownedCreatureIds(new Set(), filter);
    expect(unownedNoRain).not.toContain(rainTarget.id);
    expect(unownedNoRain).toContain(allWeatherTarget.id);
    expect(unownedNoRain).toContain(snowTarget.id);

    // Pinned plan that originally covered rainTarget + allWeatherTarget refreshes to the filtered target set
    const pinnedRainyPlan = buildPlanFromFilters(
      { ...createDefaultCreatureFilters('all'), weather: 'rain' },
      new Set(),
      { targetIds: allTargets },
    );
    expect(pinnedRainyPlan.coveredTargetIds).toContain(rainTarget.id);
    const refreshed = refreshPlanOwnedStats(pinnedRainyPlan, new Set(), matchedTargets);
    expect(refreshed.coveredTargetIds).not.toContain(rainTarget.id);
    expect(refreshed.coveredTargetIds).toContain(allWeatherTarget.id);

    // Custom filter snapshots canonicalize IDs so equivalent conditions cannot pin twice
    const basePlan = buildPlanFromFilters(createDefaultCreatureFilters('all'), new Set());
    const excludedPlan = buildPlanFromFilters(
      { ...createDefaultCreatureFilters('all'), excludeWeathers: ['rain'] },
      new Set(),
    );
    expect(excludedPlan.id).not.toBe(basePlan.id);
    expect(excludedPlan.weathers).toEqual(['clear', 'snow']);
    expect(excludedPlan.poolIds).not.toContain(rainTarget.id);
    expect(excludedPlan.poolIds).toContain(allWeatherTarget.id);
    expect(excludedPlan.poolIds).toContain(snowTarget.id);

    const clearPlain = buildPlanFromFilters(
      { ...createDefaultCreatureFilters('all'), weather: 'clear', excludeWeathers: [] },
      new Set(),
    );
    const clearWithRedundantExclude = buildPlanFromFilters(
      { ...createDefaultCreatureFilters('all'), weather: 'clear', excludeWeathers: ['rain'] },
      new Set(),
    );
    const clearViaExcludes = buildPlanFromFilters(
      { ...createDefaultCreatureFilters('all'), weather: 'any', excludeWeathers: ['rain', 'snow'] },
      new Set(),
    );
    expect(clearWithRedundantExclude.id).toBe(clearPlain.id);
    expect(clearViaExcludes.id).toBe(clearPlain.id);
    expect(clearViaExcludes.poolIds).toEqual(clearPlain.poolIds);

    const winterPlain = buildPlanFromFilters(
      { ...createDefaultCreatureFilters('all'), season: 'winter', excludeSeasons: [] },
      new Set(),
    );
    const winterWithRedundantExclude = buildPlanFromFilters(
      { ...createDefaultCreatureFilters('all'), season: 'winter', excludeSeasons: ['spring'] },
      new Set(),
    );
    expect(winterWithRedundantExclude.id).toBe(winterPlain.id);

    // Exclusive mode keeps distinct IDs when positive-exclusive vs exclude-all-others yield different pools
    const winterExclusive = buildPlanFromFilters(
      { ...createDefaultCreatureFilters('all'), season: 'winter', matchMode: 'exclusive' },
      new Set(),
    );
    const winterOnlyViaExcludesInExclusiveMode = buildPlanFromFilters(
      { ...createDefaultCreatureFilters('all'), season: 'any', excludeSeasons: ['spring', 'summer', 'autumn'], matchMode: 'exclusive' },
      new Set(),
    );
    expect(winterOnlyViaExcludesInExclusiveMode.id).not.toBe(winterExclusive.id);
    expect(winterOnlyViaExcludesInExclusiveMode.poolIds.length).toBeGreaterThan(winterExclusive.poolIds.length);

    // Programmatic empty-allowed snapshot returns clean empty stats with zero NaNs
    const allWeatherExcludedPlan = buildPlanFromFilters(
      { ...createDefaultCreatureFilters('all'), excludeWeathers: [...CONCRETE_WEATHERS] },
      new Set(),
    );
    const contradictoryWeatherPlan = buildPlanFromFilters(
      { ...createDefaultCreatureFilters('all'), weather: 'rain', excludeWeathers: ['rain'] },
      new Set(),
    );
    expect(allWeatherExcludedPlan.id).toBe(contradictoryWeatherPlan.id);
    expect(allWeatherExcludedPlan.poolIds).toEqual([]);
    expect(allWeatherExcludedPlan.totalCount).toBe(0);
    expect(allWeatherExcludedPlan.weathers).toEqual([]);
    expect(allWeatherExcludedPlan.avgPrice).toBe(0);
    expect(allWeatherExcludedPlan.targetHitRatio).toBe(0);
  });

  it('reconciles positive selections, exclusions, and dimension scopes via shared condition helpers', () => {
    // Selecting positive condition removes conflicting exclusion while keeping non-conflicting exclusions
    let state = applyConditionExclusionToggle(DEFAULT_CREATURE_CONDITION_STATE, 'weather', 'rain');
    state = applyConditionExclusionToggle(state, 'weather', 'snow');
    expect(state.excludeWeathers).toEqual(['rain', 'snow']);

    state = applyConditionSelection(state, 'weather', 'rain');
    expect(state.weather).toBe('rain');
    expect(state.excludeWeathers).toEqual(['snow']);

    // Selecting 'any' preserves existing exclusions
    state = applyConditionSelection(state, 'weather', 'any');
    expect(state.weather).toBe('any');
    expect(state.excludeWeathers).toEqual(['snow']);

    // Re-excluding the active positive season resets positive season to 'any'
    state = applyConditionSelection(state, 'season', 'winter');
    state = applyConditionExclusionToggle(state, 'season', 'winter');
    expect(state.season).toBe('any');
    expect(state.excludeSeasons).toEqual(['winter']);

    // Selecting live 'current' time clears ALL excludeTimes; excluding ANY time clears 'current'
    state = applyConditionExclusionToggle(state, 'time', 'night');
    state = applyConditionSelection(state, 'time', 'current');
    expect(state.time).toBe('current');
    expect(state.excludeTimes).toEqual([]);

    state = applyConditionExclusionToggle(state, 'time', 'day');
    expect(state.time).toBe('any');
    expect(state.excludeTimes).toEqual(['day']);

    // Dimension-scoped exclusion projection hides season exclusions for Browse while keeping all for Planner
    const browseExclusions = getCreatureExclusions(state, BROWSE_EXCLUDE_DIMENSIONS);
    expect(browseExclusions).toEqual({ seasons: [], times: ['day'], weathers: ['snow'] });
    expect(countCreatureExclusions(browseExclusions)).toBe(2);

    const plannerExclusions = getCreatureExclusions(state, ALL_EXCLUDE_DIMENSIONS);
    expect(plannerExclusions).toEqual({ seasons: ['winter'], times: ['day'], weathers: ['snow'] });
    expect(countCreatureExclusions(plannerExclusions)).toBe(3);

    // Clear resets all exclusion arrays without disturbing positive selections
    state = applyConditionSelection(state, 'season', 'spring');
    const cleared = clearConditionExclusions(state);
    expect(cleared.season).toBe('spring');
    expect(cleared.excludeSeasons).toEqual([]);
    expect(cleared.excludeTimes).toEqual([]);
    expect(cleared.excludeWeathers).toEqual([]);
  });
});
