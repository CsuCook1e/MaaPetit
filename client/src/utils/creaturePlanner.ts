import {
  CONCRETE_SEASONS,
  CONCRETE_TIMES,
  CONCRETE_WEATHERS,
  creatureById,
  creatureInArea,
  creatures,
  filterCreatures,
  matchesCreatureSeason,
  matchesCreatureTime,
  matchesCreatureWeather,
  resolveAllowedConditionValues,
  type Creature,
  type CreatureAreaFilter,
  type CreatureExclusions,
  type CreatureFilters,
  type CreatureKind,
} from './handbookCreatures';
import { getIsletCreatureIds, isletById, islets } from './handbookStarsea';

export type PlanSourceKind = 'home' | 'starsea-islet' | 'custom-filter';
export type PlanSortMode = 'coverage' | 'missing' | 'focused' | 'rare';
export type CompanionScope = 'same-habitat' | 'all-kinds';

export interface FarmingPlan {
  id: string;
  source: PlanSourceKind;
  area: 'hexia' | 'tafa' | 'home' | 'starsea' | 'all';
  isletId?: string;
  regionId?: string | null;
  starseaScope?: string;
  kind: 'all' | CreatureKind;
  habitat: string;
  seasons: string[];
  times: string[];
  weathers: string[];
  coveredTargetIds: string[];
  poolIds: string[];
  companionIds: string[];
  totalCount: number;
  missingCount: number;
  companionMissingCount: number;
  rareCount: number;
  companionRareCount: number;
  avgPrice: number;
  targetHitRatio: number;
}

export interface TargetPlannerOptions extends CreatureExclusions {
  targetIds: readonly string[];
  owned: ReadonlySet<string>;
  area?: CreatureAreaFilter;
  season?: string;
  time?: string;
  weather?: string;
  companionScope?: CompanionScope;
  sortBy?: PlanSortMode;
  maxPlans?: number;
}

export interface PoolSummary {
  totalCount: number;
  missingCount: number;
  rareCount: number;
  avgPrice: number;
  byKind: Record<CreatureKind, number>;
}

export interface PlanComparison {
  plans: readonly FarmingPlan[];
  sharedIds: string[];
  uniqueIdsByPlan: Record<string, string[]>;
  bestCoveredCount: number;
  smallestPoolCount: number;
  bestCompanionMissingCount: number;
  bestCompanionRareCount: number;
  bestAvgPrice: number;
}

export function summarizeCreaturePool(
  pool: readonly Creature[],
  owned: ReadonlySet<string>,
): PoolSummary {
  const byKind: Record<CreatureKind, number> = { fish: 0, shore: 0, insect: 0 };
  let missingCount = 0;
  let rareCount = 0;
  let priceSum = 0;
  let priceCount = 0;

  for (const creature of pool) {
    byKind[creature.kind] += 1;
    if (!owned.has(creature.id)) missingCount += 1;
    if (creature.rank >= 3) rareCount += 1;
    if (creature.price != null) {
      priceSum += creature.price;
      priceCount += 1;
    }
  }

  return {
    totalCount: pool.length,
    missingCount,
    rareCount,
    avgPrice: priceCount > 0 ? Math.round(priceSum / priceCount) : 0,
    byKind,
  };
}

export interface PlannerConditionFilter extends CreatureExclusions {
  area?: CreatureAreaFilter;
  season?: string;
  time?: string;
  weather?: string;
}

export function matchesPlannerConditionFilter(
  creature: Creature,
  filter: PlannerConditionFilter = {},
): boolean {
  return creatureInArea(creature, filter.area ?? 'all') &&
    matchesCreatureSeason(creature, filter.season ?? 'any', 'pool', filter.excludeSeasons) &&
    matchesCreatureTime(creature, filter.time ?? 'any', 'pool', filter.excludeTimes) &&
    matchesCreatureWeather(creature, filter.weather ?? 'any', 'pool', filter.excludeWeathers);
}

export function filterCreatureIdsByConditions(
  ids: readonly string[],
  filter: PlannerConditionFilter = {},
): string[] {
  const seen = new Set<string>();
  const matched: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const creature = creatureById.get(id);
    if (creature && matchesPlannerConditionFilter(creature, filter)) matched.push(id);
  }
  return matched;
}

export function collectUnownedCreatureIds(
  owned: ReadonlySet<string>,
  filter: PlannerConditionFilter = {},
  pool: readonly Creature[] = creatures,
): string[] {
  return pool
    .filter((creature) => !owned.has(creature.id) && matchesPlannerConditionFilter(creature, filter))
    .map((creature) => creature.id);
}

interface ScenarioCell {
  season: string;
  time: string;
  weather: string;
  coveredIds: string[];
  poolIds: string[];
}

interface MergedScenario {
  seasons: string[];
  times: string[];
  weathers: string[];
  coveredIds: string[];
  poolIds: string[];
}

function normalizeMergedDimension(values: readonly string[], fullSet: readonly string[], allToken: string | null): string[] {
  const unique = fullSet.filter((item) => values.includes(item));
  if (unique.length === fullSet.length) return allToken === null ? [] : [allToken];
  return unique;
}

/**
 * Performs exact 3-pass Cartesian rectangle merging over (season, time, weather) cells
 * that yield the exact same covered targets and exact same creature pool.
 */
function mergeScenarioCells(cells: readonly ScenarioCell[]): MergedScenario[] {
  // Pass 1: merge seasons where (covered, pool, time, weather) match
  const byTimeWeather = new Map<string, {
    seasons: Set<string>;
    time: string;
    weather: string;
    coveredIds: string[];
    poolIds: string[];
    sig: string;
  }>();

  for (const cell of cells) {
    const sig = `${cell.coveredIds.join(',')}::${cell.poolIds.join(',')}`;
    const key = `${sig}|${cell.time}|${cell.weather}`;
    const existing = byTimeWeather.get(key);
    if (existing) {
      existing.seasons.add(cell.season);
    } else {
      byTimeWeather.set(key, {
        seasons: new Set([cell.season]),
        time: cell.time,
        weather: cell.weather,
        coveredIds: cell.coveredIds,
        poolIds: cell.poolIds,
        sig,
      });
    }
  }

  // Pass 2: merge times where (sig, seasons, weather) match
  const bySeasonWeather = new Map<string, {
    seasons: string[];
    times: Set<string>;
    weather: string;
    coveredIds: string[];
    poolIds: string[];
    sig: string;
    seasonsKey: string;
  }>();

  for (const entry of byTimeWeather.values()) {
    const seasons = CONCRETE_SEASONS.filter((s) => entry.seasons.has(s));
    const seasonsKey = seasons.join(',');
    const key = `${entry.sig}|${seasonsKey}|${entry.weather}`;
    const existing = bySeasonWeather.get(key);
    if (existing) {
      existing.times.add(entry.time);
    } else {
      bySeasonWeather.set(key, {
        seasons,
        times: new Set([entry.time]),
        weather: entry.weather,
        coveredIds: entry.coveredIds,
        poolIds: entry.poolIds,
        sig: entry.sig,
        seasonsKey,
      });
    }
  }

  // Pass 3: merge weathers where (sig, seasons, times) match
  const bySeasonTime = new Map<string, {
    seasons: string[];
    times: string[];
    weathers: Set<string>;
    coveredIds: string[];
    poolIds: string[];
  }>();

  for (const entry of bySeasonWeather.values()) {
    const times = CONCRETE_TIMES.filter((t) => entry.times.has(t));
    const timesKey = times.join(',');
    const key = `${entry.sig}|${entry.seasonsKey}|${timesKey}`;
    const existing = bySeasonTime.get(key);
    if (existing) {
      existing.weathers.add(entry.weather);
    } else {
      bySeasonTime.set(key, {
        seasons: entry.seasons,
        times,
        weathers: new Set([entry.weather]),
        coveredIds: entry.coveredIds,
        poolIds: entry.poolIds,
      });
    }
  }

  return [...bySeasonTime.values()].map((entry) => ({
    seasons: normalizeMergedDimension(entry.seasons, CONCRETE_SEASONS, null),
    times: normalizeMergedDimension(entry.times, CONCRETE_TIMES, 'all'),
    weathers: normalizeMergedDimension([...entry.weathers], CONCRETE_WEATHERS, 'all'),
    coveredIds: entry.coveredIds,
    poolIds: entry.poolIds,
  }));
}

function buildPlanRecord(params: {
  id: string;
  source: PlanSourceKind;
  area: FarmingPlan['area'];
  isletId?: string;
  regionId?: string | null;
  starseaScope?: string;
  kind: 'all' | CreatureKind;
  habitat: string;
  seasons: string[];
  times: string[];
  weathers: string[];
  coveredTargetIds: string[];
  poolIds: string[];
  owned: ReadonlySet<string>;
}): FarmingPlan {
  const targetSet = new Set(params.coveredTargetIds);
  const poolCreatures = params.poolIds
    .map((id) => creatureById.get(id))
    .filter((item): item is Creature => Boolean(item));
  const summary = summarizeCreaturePool(poolCreatures, params.owned);

  const companionCreatures = poolCreatures
    .filter((item) => !targetSet.has(item.id))
    .sort((a, b) => {
      const aOwned = params.owned.has(a.id) ? 1 : 0;
      const bOwned = params.owned.has(b.id) ? 1 : 0;
      if (aOwned !== bOwned) return aOwned - bOwned;
      if (b.rank !== a.rank) return b.rank - a.rank;
      return (b.price ?? -1) - (a.price ?? -1);
    });

  let companionMissingCount = 0;
  let companionRareCount = 0;
  for (const item of companionCreatures) {
    if (!params.owned.has(item.id)) companionMissingCount += 1;
    if (item.rank >= 3) companionRareCount += 1;
  }

  return {
    id: params.id,
    source: params.source,
    area: params.area,
    isletId: params.isletId,
    regionId: params.regionId,
    starseaScope: params.starseaScope,
    kind: params.kind,
    habitat: params.habitat,
    seasons: params.seasons,
    times: params.times,
    weathers: params.weathers,
    coveredTargetIds: params.coveredTargetIds,
    poolIds: params.poolIds,
    companionIds: companionCreatures.map((item) => item.id),
    totalCount: summary.totalCount,
    missingCount: summary.missingCount,
    companionMissingCount,
    rareCount: summary.rareCount,
    companionRareCount,
    avgPrice: summary.avgPrice,
    targetHitRatio: summary.totalCount > 0 ? params.coveredTargetIds.length / summary.totalCount : 0,
  };
}

function matchesCondition(creature: Creature, season: string, time: string, weather: string): boolean {
  return matchesCreatureSeason(creature, season, 'pool') &&
    matchesCreatureTime(creature, time, 'pool') &&
    matchesCreatureWeather(creature, weather, 'pool');
}

function sortPlans(plans: FarmingPlan[], sortBy: PlanSortMode): FarmingPlan[] {
  return [...plans].sort((a, b) => {
    if (sortBy === 'focused') {
      if (b.coveredTargetIds.length !== a.coveredTargetIds.length) {
        return b.coveredTargetIds.length - a.coveredTargetIds.length;
      }
      if (a.totalCount !== b.totalCount) return a.totalCount - b.totalCount;
      if (b.companionMissingCount !== a.companionMissingCount) {
        return b.companionMissingCount - a.companionMissingCount;
      }
      return b.companionRareCount - a.companionRareCount;
    }
    if (sortBy === 'missing') {
      if (b.companionMissingCount !== a.companionMissingCount) {
        return b.companionMissingCount - a.companionMissingCount;
      }
      if (b.coveredTargetIds.length !== a.coveredTargetIds.length) {
        return b.coveredTargetIds.length - a.coveredTargetIds.length;
      }
      if (b.companionRareCount !== a.companionRareCount) {
        return b.companionRareCount - a.companionRareCount;
      }
      return a.totalCount - b.totalCount;
    }
    if (sortBy === 'rare') {
      if (b.companionRareCount !== a.companionRareCount) {
        return b.companionRareCount - a.companionRareCount;
      }
      if (b.coveredTargetIds.length !== a.coveredTargetIds.length) {
        return b.coveredTargetIds.length - a.coveredTargetIds.length;
      }
      if (b.companionMissingCount !== a.companionMissingCount) {
        return b.companionMissingCount - a.companionMissingCount;
      }
      return a.totalCount - b.totalCount;
    }
    // 'coverage': maximize covered targets, then unowned bycatch, then fewer pool dilutions
    if (b.coveredTargetIds.length !== a.coveredTargetIds.length) {
      return b.coveredTargetIds.length - a.coveredTargetIds.length;
    }
    if (b.companionMissingCount !== a.companionMissingCount) {
      return b.companionMissingCount - a.companionMissingCount;
    }
    if (b.companionRareCount !== a.companionRareCount) {
      return b.companionRareCount - a.companionRareCount;
    }
    return a.totalCount - b.totalCount;
  });
}

export function buildTargetPlans(options: TargetPlannerOptions): FarmingPlan[] {
  const uniqueTargetIds = [...new Set(options.targetIds)].filter((id) => creatureById.has(id));
  if (uniqueTargetIds.length === 0) return [];

  const targets = uniqueTargetIds.map((id) => creatureById.get(id)!);
  const area = options.area ?? 'all';
  const seasonFilter = options.season ?? 'any';
  const timeFilter = options.time ?? 'any';
  const weatherFilter = options.weather ?? 'any';
  const companionScope = options.companionScope ?? 'same-habitat';
  const sortBy = options.sortBy ?? 'coverage';
  const maxPlans = options.maxPlans ?? 24;

  const candidateSeasons = resolveAllowedConditionValues(seasonFilter, options.excludeSeasons, CONCRETE_SEASONS);
  const candidateTimes = resolveAllowedConditionValues(timeFilter, options.excludeTimes, CONCRETE_TIMES);
  const candidateWeathers = resolveAllowedConditionValues(weatherFilter, options.excludeWeathers, CONCRETE_WEATHERS);

  if (candidateSeasons.length === 0 || candidateTimes.length === 0 || candidateWeathers.length === 0) {
    return [];
  }

  const homeRawPlans: FarmingPlan[] = [];
  const homePlanets: Array<'hexia' | 'tafa'> =
    area === 'starsea' ? [] : area === 'all' ? ['hexia', 'tafa'] : [area];

  for (const planet of homePlanets) {
    const planetCreatures = creatures.filter((item) => creatureInArea(item, planet));
    const planetTargets = targets.filter((item) => creatureInArea(item, planet));
    if (planetTargets.length === 0) continue;

    const scopes: Array<{ kind: 'all' | CreatureKind; habitat: string; poolBase: Creature[] }> = [];
    if (companionScope === 'all-kinds') {
      scopes.push({ kind: 'all', habitat: 'any', poolBase: planetCreatures });
    } else {
      const seenScopes = new Set<string>();
      for (const target of planetTargets) {
        const key = `${target.kind}|${target.habitat}`;
        if (seenScopes.has(key)) continue;
        seenScopes.add(key);
        scopes.push({
          kind: target.kind,
          habitat: target.habitat,
          poolBase: planetCreatures.filter((item) => item.kind === target.kind && item.habitat === target.habitat),
        });
      }
    }

    for (const scope of scopes) {
      const scopeTargets = planetTargets.filter((item) =>
        (scope.kind === 'all' || item.kind === scope.kind) &&
        (scope.habitat === 'any' || item.habitat === scope.habitat),
      );
      if (scopeTargets.length === 0) continue;

      const cells: ScenarioCell[] = [];
      for (const season of candidateSeasons) {
        for (const time of candidateTimes) {
          for (const weather of candidateWeathers) {
            const coveredIds = scopeTargets
              .filter((item) => matchesCondition(item, season, time, weather))
              .map((item) => item.id);
            if (coveredIds.length === 0) continue;
            const poolIds = scope.poolBase
              .filter((item) => matchesCondition(item, season, time, weather))
              .map((item) => item.id);
            cells.push({ season, time, weather, coveredIds, poolIds });
          }
        }
      }

      for (const merged of mergeScenarioCells(cells)) {
        const id = [
          'home',
          planet,
          scope.kind,
          scope.habitat,
          merged.seasons.join('-') || 'all',
          merged.times.join('-'),
          merged.weathers.join('-'),
        ].join(':');
        homeRawPlans.push(buildPlanRecord({
          id,
          source: 'home',
          area: planet,
          kind: scope.kind,
          habitat: scope.habitat,
          seasons: merged.seasons,
          times: merged.times,
          weathers: merged.weathers,
          coveredTargetIds: merged.coveredIds,
          poolIds: merged.poolIds,
          owned: options.owned,
        }));
      }
    }
  }

  // Merge hexia + tafa plans when they produce the exact same pool & conditions
  const mergedHomePlans: FarmingPlan[] = [];
  const homeBySignature = new Map<string, FarmingPlan>();
  for (const plan of homeRawPlans) {
    const sig = [
      plan.kind,
      plan.habitat,
      plan.seasons.join(','),
      plan.times.join(','),
      plan.weathers.join(','),
      plan.coveredTargetIds.join(','),
      plan.poolIds.join(','),
    ].join('|');
    const existing = homeBySignature.get(sig);
    if (existing && existing.area !== plan.area) {
      existing.area = 'home';
      existing.id = existing.id.replace(/^home:(hexia|tafa):/, 'home:both:');
    } else if (!existing) {
      homeBySignature.set(sig, plan);
      mergedHomePlans.push(plan);
    }
  }

  const isletPlans: FarmingPlan[] = [];
  if (area === 'all' || area === 'starsea') {
    for (const islet of islets) {
      const isletCreatures = getIsletCreatureIds(islet)
        .map((id) => creatureById.get(id))
        .filter((item): item is Creature => Boolean(item));
      const isletCreatureIdSet = new Set(isletCreatures.map((item) => item.id));
      const isletTargets = targets.filter((item) => isletCreatureIdSet.has(item.id));
      if (isletTargets.length === 0) continue;

      const scopes: Array<{ kind: 'all' | CreatureKind; habitat: string; poolBase: Creature[] }> = [];
      if (companionScope === 'all-kinds') {
        scopes.push({ kind: 'all', habitat: 'any', poolBase: isletCreatures });
      } else {
        const seenScopes = new Set<string>();
        for (const target of isletTargets) {
          const key = `${target.kind}|${target.habitat}`;
          if (seenScopes.has(key)) continue;
          seenScopes.add(key);
          scopes.push({
            kind: target.kind,
            habitat: target.habitat,
            poolBase: isletCreatures.filter((item) => item.kind === target.kind && item.habitat === target.habitat),
          });
        }
      }

      for (const scope of scopes) {
        const scopeTargets = isletTargets.filter((item) =>
          (scope.kind === 'all' || item.kind === scope.kind) &&
          (scope.habitat === 'any' || item.habitat === scope.habitat),
        );
        if (scopeTargets.length === 0) continue;

        const cells: ScenarioCell[] = [];
        for (const season of candidateSeasons) {
          for (const time of candidateTimes) {
            for (const weather of candidateWeathers) {
              const coveredIds = scopeTargets
                .filter((item) => matchesCondition(item, season, time, weather))
                .map((item) => item.id);
              if (coveredIds.length === 0) continue;
              const poolIds = scope.poolBase
                .filter((item) => matchesCondition(item, season, time, weather))
                .map((item) => item.id);
              cells.push({ season, time, weather, coveredIds, poolIds });
            }
          }
        }

        for (const merged of mergeScenarioCells(cells)) {
          const id = [
            'islet',
            islet.id,
            scope.kind,
            scope.habitat,
            merged.seasons.join('-') || 'all',
            merged.times.join('-'),
            merged.weathers.join('-'),
          ].join(':');
          isletPlans.push(buildPlanRecord({
            id,
            source: 'starsea-islet',
            area: 'starsea',
            isletId: islet.id,
            regionId: islet.region,
            kind: scope.kind,
            habitat: scope.habitat,
            seasons: merged.seasons,
            times: merged.times,
            weathers: merged.weathers,
            coveredTargetIds: merged.coveredIds,
            poolIds: merged.poolIds,
            owned: options.owned,
          }));
        }
      }
    }
  }

  return sortPlans([...mergedHomePlans, ...isletPlans], sortBy).slice(0, maxPlans);
}

export function buildPlanFromFilters(
  filters: CreatureFilters,
  owned: ReadonlySet<string>,
  options?: { isletId?: string; targetIds?: readonly string[] },
): FarmingPlan {
  const islet = options?.isletId ? isletById.get(options.isletId) : undefined;
  const allowedIds = islet ? new Set(getIsletCreatureIds(islet)) : undefined;
  const pool = filterCreatures({ ...filters, query: '', progress: 'all' }, owned, allowedIds);
  const poolIds = pool.map((item) => item.id);
  const poolSet = new Set(poolIds);
  const coveredTargetIds = (options?.targetIds ?? []).filter((id) => poolSet.has(id));
  const habitat = filters.habitat ?? 'any';

  const matchMode = filters.matchMode ?? 'pool';
  const allowedSeasons = resolveAllowedConditionValues(filters.season, filters.excludeSeasons, CONCRETE_SEASONS);
  const allowedTimes = resolveAllowedConditionValues(filters.time, filters.excludeTimes, CONCRETE_TIMES);
  const allowedWeathers = resolveAllowedConditionValues(filters.weather, filters.excludeWeathers, CONCRETE_WEATHERS);

  const canonicalDimension = (
    selected: string,
    allowed: readonly string[],
    concreteValues: readonly string[],
  ): string => {
    if (allowed.length === 0) return 'none';
    if (allowed.length === concreteValues.length) return 'any';
    const base = allowed.join(',');
    return matchMode === 'exclusive' && selected !== 'any' ? `${base}~exclusive` : base;
  };

  const id = [
    'custom',
    islet ? `islet-${islet.id}` : filters.area,
    filters.starseaScope ?? 'any',
    filters.kind,
    habitat,
    canonicalDimension(filters.season, allowedSeasons, CONCRETE_SEASONS),
    canonicalDimension(filters.time, allowedTimes, CONCRETE_TIMES),
    canonicalDimension(filters.weather, allowedWeathers, CONCRETE_WEATHERS),
    filters.rank,
    matchMode,
  ].join(':');

  return buildPlanRecord({
    id,
    source: islet ? 'starsea-islet' : 'custom-filter',
    area: islet ? 'starsea' : filters.area,
    isletId: islet?.id,
    regionId: islet?.region,
    starseaScope: filters.area === 'starsea' ? filters.starseaScope : undefined,
    kind: filters.kind,
    habitat,
    seasons: allowedSeasons.length > 0
      ? normalizeMergedDimension(allowedSeasons, CONCRETE_SEASONS, null)
      : [],
    times: allowedTimes.length > 0
      ? normalizeMergedDimension(allowedTimes, CONCRETE_TIMES, 'all')
      : [],
    weathers: allowedWeathers.length > 0
      ? normalizeMergedDimension(allowedWeathers, CONCRETE_WEATHERS, 'all')
      : [],
    coveredTargetIds,
    poolIds,
    owned,
  });
}

export function comparePlans(plans: readonly FarmingPlan[]): PlanComparison {
  if (plans.length === 0) {
    return {
      plans: [],
      sharedIds: [],
      uniqueIdsByPlan: {},
      bestCoveredCount: 0,
      smallestPoolCount: 0,
      bestCompanionMissingCount: 0,
      bestCompanionRareCount: 0,
      bestAvgPrice: 0,
    };
  }

  const poolSets = plans.map((plan) => new Set(plan.poolIds));
  const sharedIds = plans[0].poolIds.filter((id) => poolSets.every((set) => set.has(id)));

  const uniqueIdsByPlan: Record<string, string[]> = {};
  for (let i = 0; i < plans.length; i += 1) {
    const plan = plans[i];
    uniqueIdsByPlan[plan.id] = plan.poolIds.filter((id) =>
      poolSets.every((set, index) => index === i || !set.has(id)),
    );
  }

  return {
    plans,
    sharedIds,
    uniqueIdsByPlan,
    bestCoveredCount: Math.max(...plans.map((p) => p.coveredTargetIds.length)),
    smallestPoolCount: Math.min(...plans.map((p) => p.totalCount)),
    bestCompanionMissingCount: Math.max(...plans.map((p) => p.companionMissingCount)),
    bestCompanionRareCount: Math.max(...plans.map((p) => p.companionRareCount)),
    bestAvgPrice: Math.max(...plans.map((p) => p.avgPrice)),
  };
}

export function refreshPlanOwnedStats(
  plan: FarmingPlan,
  owned: ReadonlySet<string>,
  targetIds?: readonly string[],
): FarmingPlan {
  const poolSet = new Set(plan.poolIds);
  const coveredTargetIds = targetIds
    ? [...new Set(targetIds)].filter((id) => poolSet.has(id))
    : plan.coveredTargetIds;
  return buildPlanRecord({
    id: plan.id,
    source: plan.source,
    area: plan.area,
    isletId: plan.isletId,
    regionId: plan.regionId,
    starseaScope: plan.starseaScope,
    kind: plan.kind,
    habitat: plan.habitat,
    seasons: plan.seasons,
    times: plan.times,
    weathers: plan.weathers,
    coveredTargetIds,
    poolIds: plan.poolIds,
    owned,
  });
}
