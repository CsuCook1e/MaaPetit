import clsx from 'clsx';
import { MapPin, RotateCcw, Waves } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { uiLanguage } from '@/i18n';
import {
  DEFAULT_FISH_LOCATION_FILTER,
  FISH_AREA_FILTERS,
  FISH_HABITAT_FILTERS,
  formatFishAreaLabel,
  formatFishHabitatLabel,
  formatWaterScopeLabel,
  isFishLocationFiltered,
  updateFishLocationFilter,
  type FishAreaFilter,
  type FishHabitatFilter,
  type FishLocationFilter,
  type WaterSpeciesRaritySummary,
} from '@/utils/fishingSpeciesHabitat';

export interface WaterRaritySummaryBarProps {
  filter: FishLocationFilter;
  summary: WaterSpeciesRaritySummary;
  compact?: boolean;
  onSelectUnclassified?: () => void;
  className?: string;
}

/**
 * Compact rarity breakdown strip for the currently filtered water body:
 * shows caught species count + normal / purple / gold species distribution (and unclassified note if present).
 */
export function WaterRaritySummaryBar({
  filter,
  summary,
  compact = false,
  onSelectUnclassified,
  className,
}: WaterRaritySummaryBarProps) {
  const { t, i18n } = useTranslation();
  const lang = uiLanguage(i18n.language);
  const num = (val: number) => val.toLocaleString(lang);
  const scopeLabel = formatWaterScopeLabel(filter, t);
  const showUnclassifiedTag =
    summary.unclassifiedSpecies > 0 &&
    filter.habitat !== 'unclassified' &&
    filter.area !== 'unclassified';

  return (
    <div
      data-water-rarity-summary="true"
      className={clsx(
        'flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-border bg-bg-canvas/75 text-xs tabular-nums text-text-secondary',
        compact ? 'px-2.5 py-1.5' : 'px-3 py-2',
        className,
      )}
    >
      <span className="font-semibold text-text-primary">
        {t('stats.fishing.locationFilter.summarySpecies', {
          scope: scopeLabel,
          species: num(summary.speciesCount),
        })}
      </span>
      <span className="text-text-muted" aria-hidden="true">·</span>
      <span className="text-text-secondary">
        {t('stats.fishing.locationFilter.summaryNormal', { n: num(summary.normalSpecies) })}
      </span>
      <span className="text-text-muted" aria-hidden="true">·</span>
      <span className="font-semibold mp-rarity-purple">
        {t('stats.fishing.locationFilter.summaryPurple', { n: num(summary.purpleSpecies) })}
      </span>
      <span className="text-text-muted" aria-hidden="true">·</span>
      <span className="font-semibold mp-rarity-gold">
        {t('stats.fishing.locationFilter.summaryGold', { n: num(summary.goldSpecies) })}
      </span>
      {showUnclassifiedTag && (
        <>
          <span className="text-text-muted" aria-hidden="true">·</span>
          {onSelectUnclassified ? (
            <button
              type="button"
              onClick={onSelectUnclassified}
              className="text-text-muted underline decoration-dotted underline-offset-2 transition-colors hover:text-accent"
            >
              {t('stats.fishing.locationFilter.summaryUnclassified', {
                n: num(summary.unclassifiedSpecies),
              })}
            </button>
          ) : (
            <span className="text-text-muted">
              {t('stats.fishing.locationFilter.summaryUnclassified', {
                n: num(summary.unclassifiedSpecies),
              })}
            </span>
          )}
        </>
      )}
      {summary.totalCatches > 0 && (
        <span className="ml-auto text-caption text-text-muted">
          {t('stats.fishing.locationFilter.summaryCatches', { catches: num(summary.totalCatches) })}
        </span>
      )}
    </div>
  );
}

export interface FishingLocationFilterBarProps {
  value: FishLocationFilter;
  onChange: (next: FishLocationFilter) => void;
  summary: WaterSpeciesRaritySummary;
  unclassifiedCount: number;
  compact?: boolean;
  showSummary?: boolean;
  className?: string;
}

const PILL_BASE =
  'inline-flex items-center gap-1 rounded-lg border text-xs font-medium whitespace-nowrap transition-[border-color,background-color,color] duration-150';

export function FishingLocationFilterBar({
  value,
  onChange,
  summary,
  unclassifiedCount,
  compact = false,
  showSummary = true,
  className,
}: FishingLocationFilterBarProps) {
  const { t, i18n } = useTranslation();
  const lang = uiLanguage(i18n.language);
  const filtered = isFishLocationFiltered(value);
  const showUnclassifiedHabitat = unclassifiedCount > 0 || value.habitat === 'unclassified';
  const showUnclassifiedArea = unclassifiedCount > 0 || value.area === 'unclassified';

  const habitatOptions: FishHabitatFilter[] = showUnclassifiedHabitat
    ? [...FISH_HABITAT_FILTERS, 'unclassified']
    : [...FISH_HABITAT_FILTERS];

  const areaOptions: FishAreaFilter[] = showUnclassifiedArea
    ? [...FISH_AREA_FILTERS, 'unclassified']
    : [...FISH_AREA_FILTERS];

  const pillSize = compact ? 'h-6 px-2 text-caption' : 'h-7 px-2.5 text-xs';

  const pillClass = (active: boolean) =>
    clsx(
      PILL_BASE,
      pillSize,
      active
        ? 'active mp-btn-selected ring-1 ring-accent/35'
        : 'border-border bg-bg-elevated/85 text-text-secondary hover:border-border-strong hover:bg-bg-hover hover:text-text-primary',
    );

  return (
    <div className={clsx('flex flex-col', compact ? 'gap-2' : 'gap-2.5', className)}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {/* Habitat filter row */}
        <div
          role="group"
          aria-label={t('stats.fishing.locationFilter.habitatLabel')}
          className="flex flex-wrap items-center gap-1"
        >
          <span className="inline-flex items-center gap-1 pr-1 text-caption font-semibold text-text-muted">
            <Waves className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
            <span>{t('stats.fishing.locationFilter.habitatLabel')}</span>
          </span>
          {habitatOptions.map((option) => {
            const active = value.habitat === option;
            const label =
              option === 'unclassified' && unclassifiedCount > 0
                ? t('stats.fishing.locationFilter.unclassifiedCount', {
                    n: unclassifiedCount.toLocaleString(lang),
                  })
                : formatFishHabitatLabel(option, t);
            return (
              <button
                key={option}
                type="button"
                aria-pressed={active}
                data-habitat-option={option}
                data-mp-tooltip={
                  option === 'freshwater'
                    ? t('stats.fishing.locationFilter.freshwaterHint')
                    : undefined
                }
                onClick={() => onChange(updateFishLocationFilter(value, { habitat: option }))}
                className={pillClass(active)}
              >
                {label}
              </button>
            );
          })}
        </div>

        {/* Area filter row */}
        <div
          role="group"
          aria-label={t('stats.fishing.locationFilter.areaLabel')}
          className="flex flex-wrap items-center gap-1"
        >
          <span className="inline-flex items-center gap-1 pr-1 text-caption font-semibold text-text-muted">
            <MapPin className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
            <span>{t('stats.fishing.locationFilter.areaLabel')}</span>
          </span>
          {areaOptions.map((option) => {
            const active = value.area === option;
            const label =
              option === 'unclassified' && unclassifiedCount > 0
                ? t('stats.fishing.locationFilter.unclassifiedCount', {
                    n: unclassifiedCount.toLocaleString(lang),
                  })
                : formatFishAreaLabel(option, t);
            return (
              <button
                key={option}
                type="button"
                aria-pressed={active}
                data-area-option={option}
                onClick={() => onChange(updateFishLocationFilter(value, { area: option }))}
                className={pillClass(active)}
              >
                {label}
              </button>
            );
          })}
        </div>

        {filtered && (
          <button
            type="button"
            onClick={() => onChange(DEFAULT_FISH_LOCATION_FILTER)}
            className="inline-flex h-6 items-center gap-1 rounded-lg px-2 text-caption font-medium text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary"
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            <span>{t('stats.fishing.locationFilter.reset')}</span>
          </button>
        )}
      </div>

      {showSummary && (
        <WaterRaritySummaryBar
          filter={value}
          summary={summary}
          compact={compact}
          onSelectUnclassified={
            unclassifiedCount > 0
              ? () => onChange({ habitat: 'unclassified', area: 'all' })
              : undefined
          }
        />
      )}
    </div>
  );
}
