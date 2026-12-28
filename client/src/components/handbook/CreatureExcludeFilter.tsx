import { Ban, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { DisclosureChevron } from '@/components/ui/Disclosure';
import {
  CONCRETE_SEASONS,
  CONCRETE_TIMES,
  CONCRETE_WEATHERS,
  type CreatureConditionDimension,
} from '@/utils/handbookCreatures';
import {
  ALL_EXCLUDE_DIMENSIONS,
  type CreatureExcludeState,
} from '@/utils/creatureConditionFilters';

const EXCLUDE_GROUPS: ReadonlyArray<{
  dimension: CreatureConditionDimension;
  values: readonly string[];
}> = [
  { dimension: 'season', values: CONCRETE_SEASONS },
  { dimension: 'time', values: CONCRETE_TIMES },
  { dimension: 'weather', values: CONCRETE_WEATHERS },
];

export function CreatureExcludeTrigger({
  open,
  count,
  onToggleOpen,
}: {
  open: boolean;
  count: number;
  onToggleOpen: () => void;
}) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      aria-expanded={open}
      data-creature-exclude-toggle=""
      onClick={onToggleOpen}
      className={clsx('mp-btn mp-btn-sm', count > 0 && 'mp-btn-selected')}
    >
      <Ban size={13} aria-hidden="true" className={clsx(count > 0 && 'text-error')} />
      <span>{t('handbook.excludeConditions')}</span>
      {count > 0 && <span className="mp-pill danger mp-pill-sm">{count}</span>}
      <DisclosureChevron expanded={open} />
    </button>
  );
}

export function CreatureExcludeSection({
  open,
  exclusions,
  dimensions = ALL_EXCLUDE_DIMENSIONS,
  onToggle,
  onClear,
  variant = 'browse',
}: {
  open: boolean;
  exclusions: CreatureExcludeState;
  dimensions?: readonly CreatureConditionDimension[];
  onToggle: (dimension: CreatureConditionDimension, value: string) => void;
  onClear: () => void;
  variant?: 'browse' | 'planner';
}) {
  const { t } = useTranslation();
  const label = (value: string) => t(`handbook.labels.${value}`, { defaultValue: value });

  const visibleGroups = EXCLUDE_GROUPS.filter(({ dimension }) => dimensions.includes(dimension));
  const excludedByDimension: Record<CreatureConditionDimension, readonly string[]> = {
    season: exclusions.seasons,
    time: exclusions.times,
    weather: exclusions.weathers,
  };

  const activeItems = visibleGroups.flatMap(({ dimension, values }) => {
    const activeSet = new Set(excludedByDimension[dimension]);
    return values
      .filter((value) => activeSet.has(value))
      .map((value) => ({ dimension, value }));
  });

  const fullyExcludedDimensions = visibleGroups
    .filter(({ dimension, values }) => {
      const activeSet = new Set(excludedByDimension[dimension]);
      return values.every((value) => activeSet.has(value));
    })
    .map(({ dimension }) => dimension);

  if (!open && activeItems.length === 0) return null;

  return (
    <div className="space-y-2">
      {activeItems.length > 0 && (
        <div
          data-creature-active-excludes=""
          className="flex flex-wrap items-center gap-1.5 text-xs"
        >
          <span className="inline-flex items-center gap-1 font-medium text-error">
            <Ban size={12} aria-hidden="true" />
            <span>{t('handbook.excludedActiveLabel')}</span>
          </span>
          {activeItems.map(({ dimension, value }) => {
            const valueLabel = label(value);
            return (
              <button
                key={`${dimension}:${value}`}
                type="button"
                data-creature-exclude-chip={`${dimension}:${value}`}
                aria-label={t('handbook.excludeChipLabel', { label: valueLabel })}
                onClick={() => onToggle(dimension, value)}
                className="mp-pill danger mp-pill-wrap cursor-pointer hover:brightness-95"
              >
                <span>{valueLabel}</span>
                <X size={11} aria-hidden="true" />
              </button>
            );
          })}
          <button
            type="button"
            data-creature-exclude-clear=""
            onClick={onClear}
            className="mp-btn mp-btn-xs mp-btn-ghost mp-btn-destructive"
          >
            {t('handbook.clearExclusions')}
          </button>
        </div>
      )}

      {fullyExcludedDimensions.map((dimension) => (
        <p
          key={dimension}
          role="status"
          data-creature-exclude-all-warning={dimension}
          className="text-xs font-medium text-error"
        >
          {t('handbook.excludeAllDimensionHint', { dimension: label(dimension) })}
        </p>
      ))}

      {open && (
        <div
          data-creature-exclude-panel=""
          className="space-y-2 rounded-md border border-border bg-bg-canvas p-2.5"
        >
          <p className="text-xs text-text-secondary">
            {t(variant === 'planner' ? 'handbook.plannerExcludeHint' : 'handbook.excludeConditionsHint')}
          </p>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {visibleGroups.map(({ dimension, values }) => {
              const excludedSet = new Set(excludedByDimension[dimension]);
              return (
                <div
                  key={dimension}
                  role="group"
                  aria-label={`${t('handbook.excludeConditions')} · ${label(dimension)}`}
                  className="flex flex-wrap items-center gap-1.5"
                >
                  <span className="text-xs font-medium text-text-secondary">
                    {label(dimension)}
                  </span>
                  {values.map((value) => {
                    const active = excludedSet.has(value);
                    const valueLabel = label(value);
                    return (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={active}
                        aria-label={t('handbook.toggleExcludeOption', { label: valueLabel })}
                        data-creature-exclude-option={`${dimension}:${value}`}
                        onClick={() => onToggle(dimension, value)}
                        className={clsx(
                          'inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs transition-colors',
                          active
                            ? 'border-error-border bg-error-bg font-semibold text-error'
                            : 'border-border bg-bg-elevated text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                        )}
                      >
                        {active && <Ban size={11} aria-hidden="true" className="shrink-0" />}
                        <span className={clsx(active && 'line-through')}>{valueLabel}</span>
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
