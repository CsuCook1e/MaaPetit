import type { TFunction } from 'i18next';
import { getHandbookPackNames, type HandbookPackLocale } from './handbook';
import {
  creatureAreas,
  creatureInArea,
  creatures,
  findFishCreatureId,
  type Creature,
  type CreatureArea,
} from './handbookCreatures';
import { normalizeFishLookupName, type FishRarity } from './fishRarity';

export type FishHabitatKey = 'river' | 'sea' | 'lowlake' | 'highlake' | 'waterfall';
export type FishHabitatFilter = 'all' | 'freshwater' | FishHabitatKey | 'unclassified';
export type FishAreaKey = CreatureArea;
export type FishAreaFilter = 'all' | FishAreaKey | 'unclassified';

export const FRESHWATER_HABITATS: readonly FishHabitatKey[] = [
  'river',
  'lowlake',
  'highlake',
  'waterfall',
];

const FRESHWATER_SET: ReadonlySet<FishHabitatKey> = new Set(FRESHWATER_HABITATS);

export const FISH_HABITAT_KEYS: readonly FishHabitatKey[] = [
  'river',
  'sea',
  'lowlake',
  'highlake',
  'waterfall',
];

const VALID_HABITATS: ReadonlySet<string> = new Set(FISH_HABITAT_KEYS);

export const FISH_HABITAT_FILTERS: readonly Exclude<FishHabitatFilter, 'unclassified'>[] = [
  'all',
  'freshwater',
  'river',
  'sea',
  'lowlake',
  'highlake',
  'waterfall',
];

export const FISH_AREA_FILTERS: readonly Exclude<FishAreaFilter, 'unclassified'>[] = [
  'all',
  'hexia',
  'tafa',
  'starsea',
];

export interface FishLocationFilter {
  habitat: FishHabitatFilter;
  area: FishAreaFilter;
}

export const DEFAULT_FISH_LOCATION_FILTER: Readonly<FishLocationFilter> = {
  habitat: 'all',
  area: 'all',
};

export interface FishSpeciesHabitatInfo {
  creatureId: string | undefined;
  classified: boolean;
  habitats: readonly FishHabitatKey[];
  areas: readonly FishAreaKey[];
  where: string | undefined;
}

export interface WaterSpeciesRaritySummary {
  speciesCount: number;
  totalCatches: number;
  normalSpecies: number;
  purpleSpecies: number;
  goldSpecies: number;
  radiantSpecies: number;
  unclassifiedSpecies: number;
  normalCatches: number;
  purpleCatches: number;
  goldCatches: number;
  radiantCatches: number;
}

export interface FilteredWaterRankingResult<T> {
  items: Array<T & { sharePct: number }>;
  summary: WaterSpeciesRaritySummary;
  unclassifiedInSource: number;
}

const UNCLASSIFIED_INFO: FishSpeciesHabitatInfo = Object.freeze({
  creatureId: undefined,
  classified: false,
  habitats: Object.freeze([]),
  areas: Object.freeze([]),
  where: undefined,
});

/** Extra catalog/OCR naming variants not already canonicalized by `normalizeFishLookupName`. */
const EXTRA_FISH_NAME_ALIASES: Readonly<Record<string, string>> = {
  黄金突额隆头鱼: '金黄突额隆头鱼',
  彩虹鱵: '彩虹鱥',
  彩虹鱼: '彩虹鱥',
};

const RADIANT_PREFIX_RE = /^(?:焕彩|煥彩|radiant)[\s·・_-]+|^(?:焕彩|煥彩)/i;

const PACK_LOCALES: readonly HandbookPackLocale[] = ['zh-TW', 'en', 'ja', 'ko', 'vi'];

const fishCreatureByKey = new Map<string, Creature>();
const fishHabitatById = new Map<string, FishSpeciesHabitatInfo>();

function normalizeLookupKey(raw: string): string {
  return raw.trim().toLowerCase();
}

function registerLookupKey(key: string | undefined, creature: Creature) {
  if (!key) return;
  const trimmed = key.trim();
  if (!trimmed) return;
  if (!fishCreatureByKey.has(trimmed)) {
    fishCreatureByKey.set(trimmed, creature);
  }
  const lower = trimmed.toLowerCase();
  if (!fishCreatureByKey.has(lower)) {
    fishCreatureByKey.set(lower, creature);
  }
}

function extractCreatureHabitats(creature: Creature): readonly FishHabitatKey[] {
  const raw = Array.isArray(creature.habitat) ? creature.habitat : [creature.habitat];
  const result: FishHabitatKey[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    for (const part of item.split(/[,/|、]+/)) {
      const normalized = part.trim().toLowerCase().replace(/_/g, '');
      if (VALID_HABITATS.has(normalized) && !result.includes(normalized as FishHabitatKey)) {
        result.push(normalized as FishHabitatKey);
      }
    }
  }
  return Object.freeze(result);
}

// Pre-index all handbook fish entries for O(1) lookup across zh-CN, zh-TW, en, OCR aliases & pack locales.
const fishByZhCn = new Map<string, Creature>();
for (const creature of creatures) {
  if (creature.kind !== 'fish') continue;
  const zhCn = creature.names['zh-CN'];
  fishByZhCn.set(zhCn, creature);

  const habitats = extractCreatureHabitats(creature);
  const areas = Object.freeze(creatureAreas.filter((area) => creatureInArea(creature, area)));
  fishHabitatById.set(
    creature.id,
    Object.freeze({
      creatureId: creature.id,
      classified: habitats.length > 0 && areas.length > 0,
      habitats,
      areas,
      where: creature.where || undefined,
    }),
  );

  registerLookupKey(zhCn, creature);
  registerLookupKey(normalizeFishLookupName(zhCn), creature);
  registerLookupKey(creature.names['zh-TW'], creature);
  registerLookupKey(normalizeFishLookupName(creature.names['zh-TW']), creature);
  registerLookupKey(creature.names.en, creature);
}

for (const locale of PACK_LOCALES) {
  const pack = getHandbookPackNames(locale);
  for (const [zhCn, creature] of fishByZhCn.entries()) {
    const localized = pack[zhCn];
    if (localized) {
      registerLookupKey(localized, creature);
    }
  }
}

for (const [alias, target] of Object.entries(EXTRA_FISH_NAME_ALIASES)) {
  const creature = fishByZhCn.get(target);
  if (creature) {
    registerLookupKey(alias, creature);
    registerLookupKey(normalizeFishLookupName(alias), creature);
  }
}

function resolveFishCreatureDirect(candidate: string): Creature | undefined {
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  const direct = fishCreatureByKey.get(trimmed) ?? fishCreatureByKey.get(normalizeLookupKey(trimmed));
  if (direct) return direct;

  const normalized = normalizeFishLookupName(trimmed);
  if (normalized) {
    const byNormalized =
      fishCreatureByKey.get(normalized) ??
      fishCreatureByKey.get(EXTRA_FISH_NAME_ALIASES[normalized] ?? '');
    if (byNormalized) return byNormalized;
  }
  return undefined;
}

/**
 * Resolve any recorded fish name (Simplified/Traditional Chinese, OCR alias, English or localized name,
 * or optional radiant-prefixed form) to its handbook fish creature entry.
 */
export function lookupFishCreature(rawName: string): Creature | undefined {
  if (!rawName) return undefined;
  const direct = resolveFishCreatureDirect(rawName);
  if (direct) return direct;

  const stripped = rawName.trim().replace(RADIANT_PREFIX_RE, '').trim();
  if (stripped && stripped !== rawName.trim()) {
    return resolveFishCreatureDirect(stripped);
  }
  return undefined;
}

/** Look up habitat and area metadata for a recorded fish name; unknown names map to unclassified. */
export function getFishHabitatInfo(rawName: string): FishSpeciesHabitatInfo {
  const creature = lookupFishCreature(rawName);
  if (!creature) return UNCLASSIFIED_INFO;
  return fishHabitatById.get(creature.id) ?? UNCLASSIFIED_INFO;
}

/**
 * Resolve a recorded fish name to its handbook fish creature id, supporting Traditional Chinese
 * variants, OCR/catalog aliases, localized names, and optional radiant prefixes.
 */
export function resolveFishCreatureId(rawName: string): string | undefined {
  return getFishHabitatInfo(rawName).creatureId ?? findFishCreatureId(rawName);
}

export function isFishLocationFiltered(filter: FishLocationFilter): boolean {
  return filter.habitat !== 'all' || filter.area !== 'all';
}

export function matchesFishHabitat(info: FishSpeciesHabitatInfo, filter: FishHabitatFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'unclassified') return !info.classified || info.habitats.length === 0;
  if (!info.classified) return false;
  if (filter === 'freshwater') {
    return info.habitats.some((habitat) => FRESHWATER_SET.has(habitat));
  }
  return info.habitats.includes(filter);
}

export function matchesFishArea(info: FishSpeciesHabitatInfo, filter: FishAreaFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'unclassified') return !info.classified || info.areas.length === 0;
  if (!info.classified) return false;
  return info.areas.includes(filter);
}

export function matchesFishLocation(rawName: string, filter: FishLocationFilter): boolean {
  if (!isFishLocationFiltered(filter)) return true;
  const info = getFishHabitatInfo(rawName);
  return matchesFishHabitat(info, filter.habitat) && matchesFishArea(info, filter.area);
}

/**
 * Update habitat/area filters with frictionless handling of `unclassified`:
 * - Selecting `unclassified` on either dimension clears any incompatible concrete filter on the other.
 * - Selecting a concrete habitat/area clears an active `unclassified` selection on the other dimension.
 */
export function updateFishLocationFilter(
  current: FishLocationFilter,
  patch: Partial<FishLocationFilter>,
): FishLocationFilter {
  let habitat = patch.habitat ?? current.habitat;
  let area = patch.area ?? current.area;

  if (patch.habitat !== undefined && patch.area === undefined) {
    if (patch.habitat === 'unclassified' && area !== 'all' && area !== 'unclassified') {
      area = 'all';
    } else if (patch.habitat !== 'all' && patch.habitat !== 'unclassified' && area === 'unclassified') {
      area = 'all';
    }
  } else if (patch.area !== undefined && patch.habitat === undefined) {
    if (patch.area === 'unclassified' && habitat !== 'all' && habitat !== 'unclassified') {
      habitat = 'all';
    } else if (patch.area !== 'all' && patch.area !== 'unclassified' && habitat === 'unclassified') {
      habitat = 'all';
    }
  }

  return { habitat, area };
}

export function countUnclassifiedSpecies(names: Iterable<string>): number {
  let count = 0;
  for (const name of names) {
    if (!getFishHabitatInfo(name).classified) count += 1;
  }
  return count;
}

export function summarizeWaterSpeciesRarity<
  T extends { name: string; count: number; rarity: FishRarity; radiantCount?: number },
>(items: readonly T[]): WaterSpeciesRaritySummary {
  let totalCatches = 0;
  let normalSpecies = 0;
  let purpleSpecies = 0;
  let goldSpecies = 0;
  let radiantSpecies = 0;
  let unclassifiedSpecies = 0;
  let normalCatches = 0;
  let purpleCatches = 0;
  let goldCatches = 0;
  let radiantCatches = 0;

  for (const item of items) {
    const qty = Math.max(0, item.count);
    const radiant = Math.max(0, item.radiantCount ?? 0);
    totalCatches += qty;
    radiantCatches += radiant;
    if (radiant > 0) radiantSpecies += 1;
    if (!getFishHabitatInfo(item.name).classified) unclassifiedSpecies += 1;

    if (item.rarity === 'gold') {
      goldSpecies += 1;
      goldCatches += qty;
    } else if (item.rarity === 'purple') {
      purpleSpecies += 1;
      purpleCatches += qty;
    } else {
      normalSpecies += 1;
      normalCatches += qty;
    }
  }

  return {
    speciesCount: items.length,
    totalCatches,
    normalSpecies,
    purpleSpecies,
    goldSpecies,
    radiantSpecies,
    unclassifiedSpecies,
    normalCatches,
    purpleCatches,
    goldCatches,
    radiantCatches,
  };
}

/**
 * Filter a species list by habitat/area, recalculate catch share percentages within the filtered
 * water body only, and compute its rarity composition summary.
 */
export function filterAndRecalculateRanking<
  T extends { name: string; count: number; rarity: FishRarity; radiantCount?: number },
>(items: readonly T[], filter: FishLocationFilter): FilteredWaterRankingResult<T> {
  const unclassifiedInSource = countUnclassifiedSpecies(items.map((item) => item.name));
  const filtered = isFishLocationFiltered(filter)
    ? items.filter((item) => matchesFishLocation(item.name, filter))
    : items;

  const summary = summarizeWaterSpeciesRarity(filtered);
  const denom = summary.totalCatches;
  const recalculated = filtered.map((item) => ({
    ...item,
    sharePct: denom > 0 ? Math.round((item.count / denom) * 1000) / 10 : 0,
  }));

  return {
    items: recalculated,
    summary,
    unclassifiedInSource,
  };
}

export function formatFishHabitatLabel(filter: FishHabitatFilter, t: TFunction): string {
  if (filter === 'all') return t('stats.fishing.locationFilter.all');
  if (filter === 'freshwater') return t('stats.fishing.locationFilter.freshwater');
  if (filter === 'unclassified') return t('stats.fishing.locationFilter.unclassified');
  return t(`handbook.labels.${filter}`, { defaultValue: filter });
}

export function formatFishAreaLabel(filter: FishAreaFilter, t: TFunction): string {
  if (filter === 'all') return t('stats.fishing.locationFilter.all');
  if (filter === 'unclassified') return t('stats.fishing.locationFilter.unclassified');
  return t(`handbook.whereShort.${filter}`, { defaultValue: filter });
}

/** Compact scope title for the rarity summary bar (e.g. "低处湖泊", "禾夏 · 低处湖泊", "全部水域"). */
export function formatWaterScopeLabel(filter: FishLocationFilter, t: TFunction): string {
  if (!isFishLocationFiltered(filter)) {
    return t('stats.fishing.locationFilter.allWaters');
  }
  if (filter.habitat === 'unclassified' || filter.area === 'unclassified') {
    return t('stats.fishing.locationFilter.unclassified');
  }
  const parts: string[] = [];
  if (filter.area !== 'all') parts.push(formatFishAreaLabel(filter.area, t));
  if (filter.habitat !== 'all') parts.push(formatFishHabitatLabel(filter.habitat, t));
  return parts.join(' · ');
}

/** Compact area + habitat label for a single fish (e.g. "家园 · 河域", "禾夏 · 低处湖泊", "未分类"). */
export function formatFishLocationTag(info: FishSpeciesHabitatInfo, t: TFunction): string {
  if (!info.classified) {
    return t('stats.fishing.locationFilter.unclassified');
  }

  const hasHexia = info.areas.includes('hexia');
  const hasTafa = info.areas.includes('tafa');
  const hasStarsea = info.areas.includes('starsea');

  let areaLabel: string;
  if (hasHexia && hasTafa && hasStarsea) {
    areaLabel = `${t('handbook.whereShort.home')} / ${t('handbook.whereShort.starsea')}`;
  } else if (hasHexia && hasTafa) {
    areaLabel = t('handbook.whereShort.home');
  } else {
    areaLabel = info.areas.map((area) => t(`handbook.whereShort.${area}`, { defaultValue: area })).join(' / ');
  }

  const habitatLabel = info.habitats
    .map((habitat) => t(`handbook.labels.${habitat}`, { defaultValue: habitat }))
    .join(' / ');

  return `${areaLabel} · ${habitatLabel}`;
}
