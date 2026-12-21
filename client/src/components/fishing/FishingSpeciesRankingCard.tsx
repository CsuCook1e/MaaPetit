import { DisclosureChevron } from '@/components/ui/Disclosure';
import { useMemo, useState, type MouseEvent as ReactMouseEvent } from 'react';
import clsx from 'clsx';
import { Crown, Filter, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { uiLanguage } from '@/i18n';
import { FishAvatar } from '@/components/fishing/FishAvatar';
import { RarityStarPill } from '@/components/fishing/FishingCuteDecor';
import { FishingLocationFilterBar } from '@/components/fishing/FishingLocationFilterBar';
import { RadiantBadge } from '@/components/fishing/RadiantBadge';
import { Segmented } from '@/components/ui/Segmented';
import type { FishRankingItem } from '@/utils/fishingDashboard';
import {
  calcWeightedUnitPrice,
  formatDough,
  formatUnitDough,
  lookupFishPriceInfo,
  type FishingProfitSettings,
} from '@/utils/fishingProfit';
import { raritySortRank } from '@/utils/fishRarity';
import {
  DEFAULT_FISH_LOCATION_FILTER,
  filterAndRecalculateRanking,
  formatFishLocationTag,
  getFishHabitatInfo,
  isFishLocationFiltered,
  type FishLocationFilter,
} from '@/utils/fishingSpeciesHabitat';
import { localizedCreatureName } from '@/utils/handbookCreatures';

export interface FishingSpeciesRankingCardProps {
  items: FishRankingItem[];
  fishFilter: string;
  profitSettings: FishingProfitSettings;
  onSelectSpecies: (name: string, active: boolean, event: ReactMouseEvent<HTMLButtonElement>) => void;
  onFilterSpecies: (name: string, active: boolean) => void;
  locationFilter?: FishLocationFilter;
  onLocationFilterChange?: (next: FishLocationFilter) => void;
  className?: string;
}

const DEFAULT_VISIBLE_ROWS = 6;

const RANK_BADGE_STYLE = [
  'bg-amber-400/20 text-[#9a5508] ring-1 ring-amber-400/50 dark:bg-amber-400/20 dark:text-amber-200 dark:ring-amber-300/40',
  'bg-slate-400/20 text-slate-700 ring-1 ring-slate-400/45 dark:bg-slate-300/18 dark:text-slate-200 dark:ring-slate-300/35',
  'bg-orange-400/20 text-[#9a3412] ring-1 ring-orange-400/45 dark:bg-orange-400/20 dark:text-orange-200 dark:ring-orange-300/35',
] as const;

export function FishingSpeciesRankingCard({
  items,
  fishFilter,
  profitSettings,
  onSelectSpecies,
  onFilterSpecies,
  locationFilter: controlledLocationFilter,
  onLocationFilterChange,
  className,
}: FishingSpeciesRankingCardProps) {
  const { t, i18n } = useTranslation();
  const lang = uiLanguage(i18n.language);
  const num = (val: number) => val.toLocaleString(lang);
  const T = (key: string, vars?: Record<string, unknown>) => t(`stats.fishing.dashboard.ranking.${key}`, vars);
  const [expanded, setExpanded] = useState(false);
  const [sortBy, setSortBy] = useState<'count' | 'rarity'>('count');
  const [internalLocationFilter, setInternalLocationFilter] = useState<FishLocationFilter>(
    DEFAULT_FISH_LOCATION_FILTER,
  );

  const locationFilter = controlledLocationFilter ?? internalLocationFilter;
  const setLocationFilter = (next: FishLocationFilter) => {
    if (onLocationFilterChange) onLocationFilterChange(next);
    else setInternalLocationFilter(next);
  };

  const filtered = useMemo(
    () => filterAndRecalculateRanking(items, locationFilter),
    [items, locationFilter],
  );

  const sortedItems = useMemo(() => {
    const list = [...filtered.items];
    list.sort((a, b) => {
      if (sortBy === 'rarity') {
        const ra = raritySortRank(a.rarity);
        const rb = raritySortRank(b.rarity);
        if (ra !== rb) return ra - rb;
      }
      if (b.count !== a.count) return b.count - a.count;
      const ra = raritySortRank(a.rarity);
      const rb = raritySortRank(b.rarity);
      if (ra !== rb) return ra - rb;
      return localizedCreatureName(a.name, lang).localeCompare(localizedCreatureName(b.name, lang), lang);
    });
    return list;
  }, [filtered.items, lang, sortBy]);

  const maxCount = useMemo(
    () => sortedItems.reduce((mx, item) => Math.max(mx, item.count), 1),
    [sortedItems],
  );
  const visibleItems = expanded ? sortedItems : sortedItems.slice(0, DEFAULT_VISIBLE_ROWS);
  const hasMore = sortedItems.length > DEFAULT_VISIBLE_ROWS;
  const locationActive = isFishLocationFiltered(locationFilter);

  return (
    <section className={clsx('mp-card mp-fish-card flex flex-col shrink-0', className)}>
      <div className="mp-card-head flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <h2 className="mp-card-title truncate">{T('title')}</h2>
          <span className="mp-pill mp-pill-neutral">
            {T('speciesCount', { n: num(sortedItems.length) })}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-text-muted hidden md:inline">
            {T('subtitle')}
          </span>
          {items.length > 0 && (
            <Segmented
              size="sm"
              semantic="toggle"
              ariaLabel={t('stats.page.ranking.sortLabel')}
              value={sortBy}
              onChange={setSortBy}
              options={
                [
                  { value: 'count', label: t('stats.page.ranking.sortCount') },
                  { value: 'rarity', label: t('stats.page.ranking.sortRarity') },
                ] as const
              }
            />
          )}
        </div>
      </div>

      <div className="p-4 flex-1 flex flex-col gap-3">
        {items.length > 0 && (
          <FishingLocationFilterBar
            value={locationFilter}
            onChange={setLocationFilter}
            summary={filtered.summary}
            unclassifiedCount={filtered.unclassifiedInSource}
            compact
          />
        )}

        {items.length === 0 ? (
          <div className="flex-1 rounded-xl border border-dashed border-border bg-bg-canvas/70 px-4 py-7 text-center text-xs text-text-muted">
            {T('empty')}
          </div>
        ) : sortedItems.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-bg-canvas/70 px-4 py-7 text-center text-xs text-text-muted">
            <span>{t('stats.fishing.locationFilter.emptyMatch')}</span>
            {locationActive && (
              <button
                type="button"
                onClick={() => setLocationFilter(DEFAULT_FISH_LOCATION_FILTER)}
                className="mp-btn mp-btn-sm mp-btn-ghost"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{t('stats.fishing.locationFilter.reset')}</span>
              </button>
            )}
          </div>
        ) : (
          <>
            <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
              {visibleItems.map((item, idx) => {
                const displayName = localizedCreatureName(item.name, lang);
                const active = fishFilter === item.name;
                const barWidth = Math.max(6, Math.round((item.count / Math.max(1, maxCount)) * 100));
                const locationTag = formatFishLocationTag(getFishHabitatInfo(item.name), t);
                const locationTip = t('stats.fishing.locationFilter.locationTooltip', {
                  location: locationTag,
                });
                const priceInfo = lookupFishPriceInfo(item.name, item.rarity);
                const unitWeighted = priceInfo
                  ? calcWeightedUnitPrice(priceInfo.sellPrices, profitSettings.starWeights)
                  : null;
                const priceTitle =
                  priceInfo && unitWeighted !== null
                    ? t('stats.fishing.panel.detail.chipTitle', {
                        name: displayName,
                        unit: formatUnitDough(unitWeighted),
                        p1: priceInfo.sellPrices[0],
                        p2: priceInfo.sellPrices[1],
                        p3: priceInfo.sellPrices[2],
                        qty: item.count,
                        total: formatDough(unitWeighted * item.count),
                      })
                    : displayName;
                const rowTitle = `${priceTitle}\n${locationTip}`;

                const barColorClass =
                  item.rarity === 'gold'
                    ? 'bg-gradient-to-r from-amber-400 to-amber-500'
                    : item.rarity === 'purple'
                      ? 'bg-gradient-to-r from-purple-400 to-violet-500'
                      : 'bg-gradient-to-r from-sky-400 to-accent';

                return (
                  <div
                    key={item.name}
                    className={clsx(
                      'group flex items-center gap-2.5 rounded-xl border px-2.5 py-2 transition-[border-color,background-color] duration-150',
                      active
                        ? 'border-accent bg-[var(--mp-accent-soft)]'
                        : 'border-border bg-bg-canvas/75 hover:border-border-strong hover:bg-bg-elevated',
                    )}
                  >
                    {/* Rank Badge */}
                    <span
                      className={clsx(
                        'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-caption font-bold tabular-nums',
                        idx < 3
                          ? RANK_BADGE_STYLE[idx]
                          : 'bg-bg-panel text-text-muted',
                      )}
                    >
                      {idx === 0 ? (
                        <Crown className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : (
                        idx + 1
                      )}
                    </span>

                    {/* Clickable fish info & proportional bar */}
                    <button
                      type="button"
                      data-mp-tooltip={rowTitle}
                      onClick={(event) => onSelectSpecies(item.name, active, event)}
                      onDoubleClick={() => onFilterSpecies(item.name, active)}
                      className="flex flex-1 min-w-0 items-center gap-2.5 text-left"
                    >
                      <FishAvatar
                        name={item.name}
                        rarity={item.rarity}
                        size={30}
                        className="group-hover:scale-105 transition-transform duration-150"
                      />
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                            <span className="text-reading font-semibold text-text-primary whitespace-nowrap">
                              {displayName}
                            </span>
                            <RarityStarPill rarity={item.rarity} compact />
                            <RadiantBadge count={item.radiantCount} />
                            <span className="text-caption text-text-muted whitespace-nowrap">
                              {locationTag}
                            </span>
                          </div>
                          <div className="flex items-baseline gap-1.5 shrink-0 tabular-nums text-xs ml-auto">
                            <strong className="font-bold text-text-primary">
                              ×{num(item.count)}
                            </strong>
                            <span className="w-10 text-right text-caption text-text-muted">
                              {item.sharePct}%
                            </span>
                          </div>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-panel" aria-hidden="true">
                          <div
                            className={clsx('h-full rounded-full transition-[width] duration-200 ease-out', barColorClass)}
                            style={{ width: `${barWidth}%` }}
                          />
                        </div>
                      </div>
                    </button>

                    {/* Quick Filter Toggle Button */}
                    <button
                      type="button"
                      onClick={() => onFilterSpecies(item.name, active)}
                      data-mp-tooltip={active ? T('clearFilter') : T('filterByFish', { name: displayName })}
                      aria-label={active ? T('clearFilter') : T('filterByFish', { name: displayName })}
                      aria-pressed={active}
                      className={clsx(
                        'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border transition-[border-color,background-color,color] duration-150',
                        active
                          ? 'mp-btn-selected'
                          : 'border-transparent text-text-muted hover:border-border hover:bg-bg-hover hover:text-text-primary',
                      )}
                    >
                      <Filter className="h-3.5 w-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>

            {hasMore && (
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpanded((prev) => !prev)}
                className="mt-1 inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-border bg-bg-canvas/70 py-1.5 text-xs font-medium text-text-secondary transition-[border-color,color,background-color] duration-150 hover:border-border-strong hover:bg-bg-hover hover:text-text-primary"
              >
                <DisclosureChevron expanded={expanded} />
                <span>{expanded ? T('collapse') : T('expandMore', { n: sortedItems.length - DEFAULT_VISIBLE_ROWS })}</span>
              </button>
            )}
          </>
        )}
      </div>
    </section>
  );
}
