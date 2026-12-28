import { memo, useDeferredValue, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { BarChart3, Info } from 'lucide-react';
import clsx from 'clsx';
import { ColorChip } from '../FlowerColorChip';
import { FlowerInsights } from '../FlowerInsights';
import { handbookSelected } from '../handbook/HandbookUI';
import { Slider } from '../ui/Slider';
import type { FlowerInventory } from '@/utils/flowerBoard';
import {
  estimateYieldDistribution, flowerKey, getWaterBonusPct, trialRecipe,
  type BreedingModel, type FlowerColorId, type FlowerRecipe, type GardenEvaluation,
  type SolveMultiRecipeResult, type YieldEstimate,
} from '@/utils/flowerHybrid';
import type { GardenSnapshot } from '@/utils/flowerJournal';
import { switchBreedingModel, type FlowerPlan } from '@/utils/flowerPlan';

type YieldSettings = Pick<FlowerPlan, 'breedingModel' | 'baseRatePct' | 'guestWaterCount' | 'npcWaterCount'>;

interface YieldPanelProps extends YieldSettings,
  Pick<SolveMultiRecipeResult, 'rows' | 'cols' | 'cells' | 'obstacles' | 'boundaryMode'> {
  evaluation: GardenEvaluation;
  activeRecipe: FlowerRecipe | undefined;
  targetColors: readonly FlowerColorId[];
  available: FlowerInventory;
  computing: boolean;
  updatePlan: (changes: Partial<YieldSettings>) => void;
  restore: (garden: GardenSnapshot) => boolean;
}

const MODEL_OPTIONS: ReadonlyArray<{ id: BreedingModel; labelKey: string }> = [
  { id: 'm3', labelKey: 'flowerWorkbench.modelM3' },
  { id: 'm1', labelKey: 'flowerWorkbench.modelM1' },
];

function YieldStatCards({ evaluation, yieldEstimate }: {
  evaluation: GardenEvaluation;
  yieldEstimate: YieldEstimate;
}) {
  const { t } = useTranslation();
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      <div className="mp-surface px-3.5 py-3">
        <p className="text-xs font-medium text-text-secondary">
          {t('flowerWorkbench.effectiveAttemptsLabel')}
        </p>
        <p className="mt-1 text-2xl font-bold text-text-primary tabular-nums">
          {yieldEstimate.effectiveTargetAttempts.toFixed(2)}
        </p>
        <p className="mt-0.5 text-micro text-text-secondary tabular-nums">
          {t('flowerWorkbench.adjacentTargetPairsSub', { count: evaluation.targetJudgments })}
        </p>
      </div>
      <div className="mp-surface px-3.5 py-3">
        <p className="text-xs font-medium text-text-secondary">
          {t('flowerWorkbench.byproductJudgments')}
        </p>
        <p
          className={clsx(
            'mt-1 w-fit rounded px-1 text-2xl font-bold tabular-nums text-text-primary',
            evaluation.byproductJudgments > 0 ? 'bg-warning/15' : 'bg-success/15',
          )}
        >
          {evaluation.byproductJudgments}
        </p>
      </div>
      <div className="mp-surface px-3.5 py-3">
        <p className="text-xs font-medium text-text-secondary">
          {t('flowerWorkbench.plantedAndSlots')}
        </p>
        <p className="mt-1 text-2xl font-bold text-text-primary tabular-nums">
          {evaluation.plantedCount}{' '}
          <span className="text-sm font-medium text-text-secondary">
            / {evaluation.activeSpawnSlots}
          </span>
        </p>
      </div>
      <div className="mp-surface px-3.5 py-3">
        <p className="text-xs font-medium text-text-secondary">
          {t('flowerWorkbench.blockedCount')}
        </p>
        <p
          className={clsx(
            'mt-1 w-fit rounded px-1 text-2xl font-bold tabular-nums text-text-primary',
            evaluation.blockedCount > 0 ? 'bg-error/15' : 'bg-success/15',
          )}
        >
          {evaluation.blockedCount}
        </p>
      </div>
    </div>
  );
}

function BreedingModelSelector({ breedingModel, onSelect }: {
  breedingModel: BreedingModel;
  onSelect: (model: BreedingModel) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-medium text-text-secondary">
          {t('flowerWorkbench.breedingModelLabel')}
        </span>
        <div className="inline-flex flex-wrap rounded-xl border border-border bg-bg-secondary p-0.5">
          {MODEL_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={breedingModel === option.id}
              onClick={() => {
                if (breedingModel !== option.id) onSelect(option.id);
              }}
              className={clsx(
                'rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors',
                breedingModel === option.id
                  ? handbookSelected
                  : 'text-text-secondary hover:text-text-primary',
              )}
            >
              {t(option.labelKey)}
            </button>
          ))}
        </div>
      </div>

      <div className="flex items-start gap-2 rounded-xl border border-accent/25 bg-accent/6 px-3 py-2 text-xs text-text-secondary leading-relaxed">
        <Info className="h-4 w-4 mt-0.5 shrink-0 text-accent" />
        <span>
          {breedingModel === 'm3'
            ? t('flowerWorkbench.empiricalModelNoticeM3')
            : t('flowerWorkbench.empiricalModelNoticeM1')}
        </span>
      </div>
    </div>
  );
}

function WateringControls({ baseRatePct, guestWaterCount, npcWaterCount, updatePlan }: {
  baseRatePct: number;
  guestWaterCount: number;
  npcWaterCount: number;
  updatePlan: (changes: Partial<YieldSettings>) => void;
}) {
  const { t } = useTranslation();
  const baseRateDisplay = Number.isInteger(baseRatePct) ? `${baseRatePct}%` : `${baseRatePct.toFixed(1)}%`;

  return (
    <>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-text-secondary">
              {t('flowerWorkbench.friendWater')}
            </span>
            <span className="font-semibold text-text-primary tabular-nums">
              +{getWaterBonusPct('guest', guestWaterCount)}%
            </span>
          </div>
          <div className="grid grid-cols-5 gap-1">
            {[0, 1, 2, 3, 4].map((n) => (
              <button
                key={n}
                type="button"
                onClick={() => updatePlan({ guestWaterCount: n })}
                className={clsx(
                  'rounded-lg border py-1 text-xs font-semibold tabular-nums transition-colors',
                  guestWaterCount === n
                    ? handbookSelected
                    : 'border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover',
                )}
              >
                {n === 0 ? '0' : t('flowerWorkbench.waterCount', { count: n })}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-text-secondary">
              {t('flowerWorkbench.npcWater')}
            </span>
            <span className="font-semibold text-text-primary tabular-nums">
              +{getWaterBonusPct('npc', npcWaterCount)}%
            </span>
          </div>
          <div className="grid grid-cols-5 gap-1">
            {[0, 1, 2, 3, 4].map((n) => (
              <button
                key={n}
                type="button"
                onClick={() => updatePlan({ npcWaterCount: n })}
                className={clsx(
                  'rounded-lg border py-1 text-xs font-semibold tabular-nums transition-colors',
                  npcWaterCount === n
                    ? handbookSelected
                    : 'border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover',
                )}
              >
                {n === 0 ? '0' : t('flowerWorkbench.waterCount', { count: n })}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="space-y-1">
        <div className="flex items-center justify-between text-xs">
          <span className="font-medium text-text-secondary">
            {t('flowerWorkbench.baseSpawnRateLabel')}
          </span>
          <span className="font-mono font-semibold text-text-primary tabular-nums">
            {baseRateDisplay}
          </span>
        </div>
        <Slider
          label={t('flowerWorkbench.baseSpawnRateLabel')}
          min={5}
          max={65}
          step={0.1}
          percent
          value={baseRatePct}
          onChange={next => updatePlan({ baseRatePct: next })}
          className="w-full"
        />
      </div>
    </>
  );
}

function YieldDistributionChart({ yieldEstimate }: { yieldEstimate: YieldEstimate }) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2 pt-1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-semibold text-text-secondary">
          {t('flowerWorkbench.distributionChartTitle')}
        </p>
        <span
          className="rounded-md bg-bg-tertiary px-2 py-0.5 text-micro font-medium text-text-secondary tabular-nums"
          data-mp-tooltip={
            yieldEstimate.estimationMethod === 'exact'
              ? t('flowerWorkbench.estimationMethodExactHint')
              : t('flowerWorkbench.estimationMethodSampledHint', {
                  count: yieldEstimate.sampleCount ?? 4096,
                })
          }
        >
          {yieldEstimate.estimationMethod === 'exact'
            ? t('flowerWorkbench.estimationMethodExact')
            : t('flowerWorkbench.estimationMethodSampled', {
                count: yieldEstimate.sampleCount ?? 4096,
              })}
        </span>
      </div>
      <div className="space-y-1.5">
        {yieldEstimate.distribution.map((bin) => {
          const pct = Math.max(0, Math.min(100, bin.prob * 100));
          return (
            <div key={bin.label} className="flex items-center gap-2.5 text-xs">
              <span className="w-12 shrink-0 text-right font-medium text-text-secondary tabular-nums">
                {t('flowerWorkbench.distributionBinLabel', { label: bin.label })}
              </span>
              <div className="h-3.5 flex-1 overflow-hidden rounded-md bg-bg-tertiary">
                <div
                  className={clsx(
                    'h-full rounded-md transition-all duration-200',
                    bin.count === 0 ? 'bg-text-muted/45' : 'bg-accent',
                  )}
                  style={{ width: `${Math.max(pct > 0.2 ? 1.5 : 0, pct)}%` }}
                />
              </div>
              <span className="w-12 shrink-0 font-mono font-semibold text-text-primary tabular-nums">
                {pct.toFixed(1)}%
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export const YieldPanel = memo(function YieldPanel({
  rows, cols, cells, obstacles, boundaryMode, evaluation, activeRecipe, targetColors,
  breedingModel, baseRatePct, guestWaterCount, npcWaterCount, available, computing, updatePlan, restore,
}: YieldPanelProps) {
  const { t } = useTranslation();
  const yieldInput = useMemo(() => ({
    rows, cols, cells, obstacles, boundaryMode,
    trialRoute: trialRecipe(activeRecipe?.id)?.id,
    targetFamily: activeRecipe?.family,
    targetColors,
    breedingModel,
    baseRate: baseRatePct / 100,
    guestWaterCount,
    npcWaterCount,
  }), [rows, cols, cells, obstacles, boundaryMode, activeRecipe, targetColors,
    breedingModel, baseRatePct, guestWaterCount, npcWaterCount]);
  // 记录和恢复必须使用同一版阵型与产量，等待计算时禁用整组操作。
  const deferredYieldInput = useDeferredValue(yieldInput);
  const yieldEstimate = useMemo(() => {
    const { rows, cols, cells, ...options } = deferredYieldInput;
    return estimateYieldDistribution(rows, cols, cells, options);
  }, [deferredYieldInput]);

  return (
    <>
      <YieldStatCards evaluation={evaluation} yieldEstimate={yieldEstimate} />

      <div className="mp-surface p-4 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <BarChart3 className="h-4.5 w-4.5 text-accent" />
            <h3 className="text-sm font-semibold text-text-primary">
              {t('flowerWorkbench.probPanelTitle')}
            </h3>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="rounded-lg bg-accent/12 px-2.5 py-1 text-xs font-semibold text-text-primary tabular-nums">
              {t('flowerWorkbench.effectiveRateLabel')}：
              {(yieldEstimate.effectiveRate * 100).toFixed(1)}%
            </span>
            <span className="rounded-lg border border-border bg-bg-secondary px-2 py-1 text-micro font-medium text-text-secondary tabular-nums">
              {t('flowerWorkbench.newColorCloneSplit', {
                newPct: (yieldEstimate.effectiveRate * yieldEstimate.newColorShare * 100).toFixed(1),
                clonePct: (yieldEstimate.effectiveRate * (1 - yieldEstimate.newColorShare) * 100).toFixed(1),
              })}
            </span>
          </div>
        </div>

        <BreedingModelSelector
          breedingModel={breedingModel}
          onSelect={(model) => updatePlan(switchBreedingModel(model))}
        />

        <div className="flex items-start gap-2 px-3 py-1.5 text-xs text-text-secondary leading-relaxed">
          <Info className="h-4 w-4 mt-0.5 shrink-0 text-accent" />
          <span>{t('flowerWorkbench.probDisclaimer')}</span>
        </div>

        <WateringControls
          baseRatePct={baseRatePct}
          guestWaterCount={guestWaterCount}
          npcWaterCount={npcWaterCount}
          updatePlan={updatePlan}
        />

        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <div className="px-3 py-2.5">
            <p className="text-caption font-medium text-text-secondary">
              {t('flowerWorkbench.expectedDailyYield')}
            </p>
            <p className="mt-0.5 text-lg font-bold text-text-primary tabular-nums">
              {t('flowerWorkbench.expectedUnit', {
                value: yieldEstimate.expectedTargetYield.toFixed(2),
              })}
            </p>
          </div>
          <div className="px-3 py-2.5">
            <p className="text-caption font-medium text-text-secondary">
              {t('flowerWorkbench.atLeastOneProb')}
            </p>
            <p className="mt-0.5 text-lg font-bold text-text-primary tabular-nums">
              {(yieldEstimate.atLeastOneProb * 100).toFixed(1)}%
            </p>
          </div>
          <div className="px-3 py-2.5">
            <p className="text-caption font-medium text-text-secondary">
              {t('flowerWorkbench.expectedCloneYieldLabel')}
            </p>
            <p className="mt-0.5 text-lg font-bold text-text-primary tabular-nums">
              {t('flowerWorkbench.expectedUnit', {
                value: yieldEstimate.expectedCloneYield.toFixed(2),
              })}
            </p>
          </div>
          <div className="px-3 py-2.5">
            <p className="text-caption font-medium text-text-secondary">
              {t('flowerWorkbench.expectedTotalOffspringLabel')}
            </p>
            <p className="mt-0.5 text-lg font-bold text-text-primary tabular-nums">
              {t('flowerWorkbench.expectedUnit', {
                value: yieldEstimate.expectedTotalOffspring.toFixed(2),
              })}
            </p>
          </div>
        </div>

        {yieldEstimate.perTargetYields.length > 1 && (
          <div className="space-y-1.5">
            <p className="text-xs font-semibold text-text-secondary">
              {t('flowerWorkbench.perTargetYieldTitle')}
            </p>
            <div className="flex flex-wrap gap-2">
              {yieldEstimate.perTargetYields.map((item) => (
                <div
                  key={flowerKey(item.family, item.color)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-accent/35 bg-accent/8 px-2.5 py-1 text-xs"
                >
                  <ColorChip family={item.family} color={item.color} size="sm" />
                  <span className="font-mono font-bold text-text-primary tabular-nums">
                    {t('flowerWorkbench.expectedUnit', {
                      value: item.expectedYield.toFixed(2),
                    })}
                  </span>
                  <span className="text-caption text-text-secondary tabular-nums">
                    ({t('flowerWorkbench.judgmentsCount', { count: item.judgments })})
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        <YieldDistributionChart yieldEstimate={yieldEstimate} />
      </div>

      {evaluation.outcomeCounts.length > 0 && (
        <div className="mp-surface p-4 space-y-3">
          <h3 className="text-sm font-semibold text-text-primary">
            {t('flowerWorkbench.outcomesTitle')}
          </h3>
          <div className="flex flex-wrap gap-2">
            {evaluation.outcomeCounts.map((item) => (
              <div
                key={flowerKey(item.family, item.color)}
                className={clsx(
                  'inline-flex items-center gap-2 rounded-xl border px-3 py-1.5 text-xs',
                  item.isTarget
                    ? 'border-accent/45 bg-accent/10'
                    : 'border-warning/40 bg-warning/10',
                )}
              >
                <ColorChip family={item.family} color={item.color} size="sm" showFamily />
                <span
                  className={clsx(
                    'rounded px-1.5 py-0.5 text-micro font-semibold',
                    item.isTarget ? handbookSelected : 'bg-warning/20 text-text-primary',
                  )}
                >
                  {item.isTarget ? t('flowerWorkbench.targetTag') : t('flowerWorkbench.byproductTag')}
                </span>
                <span className="font-mono font-bold text-text-primary tabular-nums">
                  {t('flowerWorkbench.judgmentsCount', { count: item.judgments })}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      <fieldset className="min-w-0 space-y-3" disabled={deferredYieldInput !== yieldInput || computing}>
        <FlowerInsights
          input={deferredYieldInput}
          estimate={yieldEstimate}
          available={available}
          restore={restore}
        />
      </fieldset>
    </>
  );
});
