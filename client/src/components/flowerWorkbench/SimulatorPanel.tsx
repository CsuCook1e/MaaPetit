import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import {
  AlertTriangle, Ban, Flower2, Grid3X3, Info, Maximize2, RotateCcw, SlidersHorizontal, Sparkles, Trash2,
  Wand2, X,
} from 'lucide-react';
import { uiLanguage } from '@/i18n';
import {
  COLOR_SWATCHES, flowerKey, trialRecipe, getFlowerIconName, type FlowerPlantCell,
} from '@/utils/flowerHybrid';
import { getFlowerDisplayName } from '@/utils/flowerLabels';
import { CUSTOM_GARDEN_MAX_SIZE, CUSTOM_GARDEN_MIN_SIZE } from '@/utils/flowerPlan';
import { FlowerOptimizationStatus, type useFlowerOptimization } from '../FlowerOptimization';
import { FlowerPlacementPanel } from '../FlowerPlacementPanel';
import { handbookSelected } from '../handbook/HandbookUI';
import { SelectDropdown } from '../ui/SelectDropdown';
import { GardenCanvas, GardenDiagnostics } from './GardenCanvas';
import { SimulatorControls, type StockControls } from './SimulatorControls';
import { YieldPanel } from './YieldPanel';
import type { FlowerPlanModel } from './useFlowerPlan';
import type { GardenView } from './useGardenView';

const CUSTOM_GARDEN_SIZE_OPTIONS = Array.from(
  { length: CUSTOM_GARDEN_MAX_SIZE - CUSTOM_GARDEN_MIN_SIZE + 1 },
  (_, idx) => CUSTOM_GARDEN_MIN_SIZE + idx,
);
const GARDEN_SIZE_PRESETS = [
  { rows: 5, cols: 5, label: '5×5' },
  { rows: 7, cols: 7, label: '7×7' },
  { rows: 9, cols: 9, label: '9×9' },
] as const;

interface SimulatorProps {
  model: FlowerPlanModel;
  garden: GardenView;
  stock: StockControls;
  solver: ReturnType<typeof useFlowerOptimization>;
}

interface CapacityProps extends Pick<GardenView, 'displayRows' | 'displayCols' | 'displayCells' | 'displayObstacles'> {
  ledger: StockControls['ledger'];
  trial: boolean;
  disabled: boolean;
  computing: boolean;
}

// 区块承载、花种统计与摆放预留只读显示布局，优化轮次变化时无需遍历花田。
const GardenCapacity = memo(function GardenCapacity({
  displayRows, displayCols, displayCells, displayObstacles, ledger, trial, disabled, computing,
}: CapacityProps) {
  const { t } = useTranslation();
  const CHUNK_LOAD_LIMIT = 10000;
  const FLOWER_UNIT_LOAD = 75;
  const CHUNK_FLOWER_CAP = Math.floor(CHUNK_LOAD_LIMIT / FLOWER_UNIT_LOAD);
  const speciesCounts = new Map<string, { key: string; name: string; color: string; count: number }>();
  let totalFlowers = 0;
  for (let i = 0; i < displayCells.length; i++) {
    if (displayObstacles[i]) continue;
    const cell = displayCells[i];
    if (!cell) continue;
    totalFlowers += 1;
    const key = `${cell.family}:${cell.color}`;
    const prev = speciesCounts.get(key);
    if (prev) {
      prev.count += 1;
    } else {
      speciesCounts.set(key, {
        key,
        name: getFlowerDisplayName(cell.family, cell.color),
        color: COLOR_SWATCHES[cell.color]?.bg ?? '#3b82f6',
        count: 1,
      });
    }
  }
  const totalLoad = totalFlowers * FLOWER_UNIT_LOAD;
  const isOverCap = totalFlowers > CHUNK_FLOWER_CAP;
  const capPct = Math.min(100, Math.round((totalFlowers / CHUNK_FLOWER_CAP) * 100));
  const speciesList = Array.from(speciesCounts.values()).sort((a, b) => b.count - a.count);

  return (
    <div className="mp-surface p-4 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-semibold text-text-primary inline-flex items-center gap-1.5">
          <Flower2 className="h-3.5 w-3.5 text-accent" />
          <span>{t('flowerWorkbench.capacityReferenceTitle', { cap: CHUNK_FLOWER_CAP })}</span>
        </span>
        <div className="flex items-center gap-2 font-mono tabular-nums">
          <span className="text-text-secondary">
            {t('flowerWorkbench.capacityReferenceLoad', { load: totalLoad.toLocaleString(uiLanguage()), limit: CHUNK_LOAD_LIMIT.toLocaleString(uiLanguage()) })}
          </span>
          <span
            className={clsx(
              'rounded-md px-2 py-0.5 font-semibold',
              isOverCap
                ? 'bg-error/15 text-error'
                : 'bg-success/15 text-success',
            )}
          >
            {t('flowerWorkbench.capacityReferenceFlowers', { total: totalFlowers, cap: CHUNK_FLOWER_CAP })}
          </span>
        </div>
      </div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-bg-tertiary">
        <div
          className={clsx(
            'h-full rounded-full transition-all duration-300',
            isOverCap ? 'bg-error' : 'bg-accent',
          )}
          style={{ width: `${capPct}%` }}
        />
      </div>
      {isOverCap && (
        <div className="flex items-center gap-2 rounded-xl border border-warning/40 bg-warning/12 px-3 py-2 text-xs font-medium text-warning">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>
            {t('flowerWorkbench.capacityReferenceExceeded', { total: totalFlowers, cap: CHUNK_FLOWER_CAP })}
          </span>
        </div>
      )}
      {speciesList.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <div aria-hidden="true" className="flex h-2 w-full overflow-hidden rounded-full border border-border">
            {speciesList.map(sp => (
              <span key={sp.key} style={{ backgroundColor: sp.color, flex: sp.count }} />
            ))}
          </div>
          {speciesList.map((sp) => (
            <span
              key={sp.key}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg-secondary px-2 py-0.5 text-xs text-text-primary tabular-nums"
            >
              <span
                className="inline-block h-2.5 w-2.5 rounded-full shrink-0 border border-black/15"
                style={{ backgroundColor: sp.color }}
              />
              <span>{sp.name}</span>
              <strong className="font-mono text-text-secondary">×{sp.count}</strong>
            </span>
          ))}
        </div>
      )}
      {trial && <p className="text-warning">{t('flowerWorkbench.trialOnly')}</p>}
      <FlowerPlacementPanel reserve={Object.fromEntries(displayCells.flatMap(cell => cell ?
        [[getFlowerIconName(cell.family, cell.color), ledger[flowerKey(cell.family, cell.color)]?.reserve ?? 0]] : []))}
        rows={displayRows} cols={displayCols} cells={displayCells}
        obstacles={displayObstacles} disabled={disabled}
        computing={computing} />
    </div>
  );
});

export function SimulatorPanel({ model, garden, stock, solver }: SimulatorProps) {
  const { t } = useTranslation();
  const { ledger } = stock;
  const {
    plan, insufficient, trial, solveParams,
    updatePlan, reSolve, handleResizeCustomGarden, handleEnterCustomFromSolved, requiredParents,
  } = model;
  const {
    spaceMode, customRows, customCols, customTool, boundaryMode,
    breedingModel, baseRatePct, guestWaterCount, npcWaterCount,
  } = plan;
  const {
    displayRows, displayCols, displayCells, displayObstacles, displayBoundary,
    evaluation, isManualOverride, tooLargeToEdit,
  } = garden;
  const {
    layout: solvedLayout, params: displayedParams, computing, optimizing,
    optimize, cancel, unavailable, progress, canContinue,
  } = solver;

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
      {/* 左侧：空间模式 + 交互网格 + 统计与概率分布 */}
      <div className="lg:col-span-7 space-y-4">
        {/* 空间模式切换栏 */}
        <div className="mp-surface p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-text-primary">
                {t('flowerWorkbench.spaceModeLabel')}
              </span>
              <div className="inline-flex rounded-xl border border-border bg-bg-secondary p-0.5">
                <button
                  type="button"
                  onClick={() => reSolve({ spaceMode: 'unbounded' })}
                  className={clsx(
                    'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors',
                    spaceMode === 'unbounded'
                      ? handbookSelected
                      : 'text-text-secondary hover:text-text-primary',
                  )}
                >
                  <Maximize2 className="h-3.5 w-3.5" />
                  {t('flowerWorkbench.spaceUnbounded')}
                </button>
                <button
                  type="button"
                  onClick={() => reSolve({ spaceMode: 'custom' })}
                  className={clsx(
                    'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors',
                    spaceMode === 'custom'
                      ? handbookSelected
                      : 'text-text-secondary hover:text-text-primary',
                  )}
                >
                  <Grid3X3 className="h-3.5 w-3.5" />
                  {t('flowerWorkbench.spaceCustom')}
                </button>
              </div>
            </div>

            {spaceMode === 'unbounded' ? (
              <button
                type="button"
                onClick={() => handleEnterCustomFromSolved(displayRows, displayCols, displayCells)}
                disabled={computing || tooLargeToEdit || insufficient}
                data-mp-tooltip={tooLargeToEdit ? t('flowerWorkbench.customSizeExceeded', { size: CUSTOM_GARDEN_MAX_SIZE }) : undefined}
                className="mp-btn mp-btn-sm"
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                {t('flowerWorkbench.toCustomEdit')}
              </button>
            ) : (
              <div className="flex flex-wrap items-center gap-1.5">
                {isManualOverride && (
                  <button
                    type="button"
                    onClick={() => reSolve()}
                    className="mp-btn mp-btn-xs"
                  >
                    <Wand2 className="h-3.5 w-3.5" />
                    {t('flowerWorkbench.reSolveBtn')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => reSolve({ customObstacles: new Array<boolean>(customRows * customCols).fill(false) })}
                  className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-secondary px-2.5 py-1 text-xs font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary transition-colors"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  {t('flowerWorkbench.clearObstacles')}
                </button>
                <button
                  type="button"
                  onClick={() => updatePlan({ customTool: 'plant', manualCells: new Array<FlowerPlantCell | null>(customRows * customCols).fill(null) })}
                  className="inline-flex items-center gap-1 rounded-lg border border-border bg-bg-secondary px-2.5 py-1 text-xs font-medium text-text-secondary hover:border-error/40 hover:bg-error/10 hover:underline transition-colors"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {t('flowerWorkbench.clearGarden')}
                </button>
              </div>
            )}
          </div>

          {spaceMode === 'unbounded' ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-success/30 bg-success/8 px-3 py-2 text-xs text-text-secondary">
              <span>{t('flowerWorkbench.unboundedBanner')}</span>
              <span className="shrink-0 rounded-md bg-bg-primary px-2 py-0.5 font-mono font-semibold text-text-primary border border-border/60">
                {t('flowerWorkbench.compactSize', {
                  rows: evaluation.boundingBoxRows || displayRows,
                  cols: evaluation.boundingBoxCols || displayCols,
                })}
              </span>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1 border-t border-border/60">
              {/* 尺寸预设 + 自定义行列 */}
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="font-semibold text-text-secondary">
                  {t('flowerWorkbench.gardenSize')}
                </span>
                {GARDEN_SIZE_PRESETS.map((preset) => {
                  const active = customRows === preset.rows && customCols === preset.cols;
                  return (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => handleResizeCustomGarden(preset.rows, preset.cols)}
                      className={clsx(
                        'rounded-lg px-2 py-1 font-semibold transition-colors border',
                        active
                          ? handbookSelected
                          : 'border-border bg-bg-secondary text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                      )}
                    >
                      {preset.label}
                    </button>
                  );
                })}
                <SelectDropdown
                  ariaLabel={t('flowerWorkbench.rowsN', { n: customRows })}
                  value={String(customRows)}
                  onChange={(val) => handleResizeCustomGarden(Number(val), customCols)}
                  align="start"
                  minMenuWidth={104}
                  className="min-w-[82px]"
                  triggerClassName="!h-7 !rounded-lg !border-border !bg-bg-secondary !px-2 !py-0 !text-xs !text-text-primary"
                  options={CUSTOM_GARDEN_SIZE_OPTIONS.map((n) => ({
                    value: String(n),
                    label: t('flowerWorkbench.rowsN', { n }),
                  }))}
                />
                <span className="text-text-secondary font-semibold">×</span>
                <SelectDropdown
                  ariaLabel={t('flowerWorkbench.colsN', { n: customCols })}
                  value={String(customCols)}
                  onChange={(val) => handleResizeCustomGarden(customRows, Number(val))}
                  align="start"
                  minMenuWidth={104}
                  className="min-w-[82px]"
                  triggerClassName="!h-7 !rounded-lg !border-border !bg-bg-secondary !px-2 !py-0 !text-xs !text-text-primary"
                  options={CUSTOM_GARDEN_SIZE_OPTIONS.map((n) => ({
                    value: String(n),
                    label: t('flowerWorkbench.colsN', { n }),
                  }))}
                />
              </div>

              {/* 边界模式 + 绘制工具 */}
              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex rounded-lg border border-border bg-bg-secondary p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => reSolve({ boundaryMode: 'open_grass' })}
                    data-mp-tooltip={t('flowerWorkbench.boundaryOpenHint')}
                    className={clsx(
                      'rounded-md px-2.5 py-1 font-semibold transition-colors',
                      boundaryMode === 'open_grass'
                        ? 'bg-success/20 text-text-primary'
                        : 'text-text-secondary hover:text-text-primary',
                    )}
                  >
                    {t('flowerWorkbench.boundaryOpenGrass')}
                  </button>
                  <button
                    type="button"
                    onClick={() => reSolve({ boundaryMode: 'walled' })}
                    data-mp-tooltip={t('flowerWorkbench.boundaryWalledHint')}
                    className={clsx(
                      'rounded-md px-2.5 py-1 font-semibold transition-colors',
                      boundaryMode === 'walled'
                        ? 'bg-bg-primary text-text-primary shadow-xs'
                        : 'text-text-secondary hover:text-text-primary',
                    )}
                  >
                    {t('flowerWorkbench.boundaryWalled')}
                  </button>
                </div>

                <div className="inline-flex rounded-lg border border-border bg-bg-secondary p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => updatePlan({ customTool: 'obstacle' })}
                    className={clsx(
                      'inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-semibold transition-colors',
                      customTool === 'obstacle'
                        ? handbookSelected
                        : 'text-text-secondary hover:text-text-primary',
                    )}
                  >
                    <Ban className="h-3 w-3" />
                    {t('flowerWorkbench.obstacleTool')}
                  </button>
                  <button
                    type="button"
                    onClick={() => updatePlan({ customTool: 'plant' })}
                    className={clsx(
                      'inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-semibold transition-colors',
                      customTool === 'plant'
                        ? handbookSelected
                        : 'text-text-secondary hover:text-text-primary',
                    )}
                  >
                    <Flower2 className="h-3 w-3" />
                    {t('flowerWorkbench.plantTool')}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        <GardenCapacity
          displayRows={displayRows} displayCols={displayCols} displayCells={displayCells}
          displayObstacles={displayObstacles} ledger={ledger} trial={trial}
          disabled={trial || displayedParams.recipes.some(r => !!trialRecipe(r.id))}
          computing={computing || (insufficient && !isManualOverride)}
        />
        {(displayRows !== solvedLayout.rows || displayCols !== solvedLayout.cols) && (
          <p role="status" className="text-xs text-text-secondary">
            {t('flowerWorkbench.placement.trimmed', {
              originalRows: solvedLayout.rows, originalCols: solvedLayout.cols, rows: displayRows, cols: displayCols,
            })}
          </p>
        )}

        <GardenDiagnostics garden={garden} />
        {/* 交互式花田网格 */}
        <div className="mp-surface p-5 select-none space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-text-secondary">
            <span>
              {displayBoundary === 'open_grass'
                ? t('flowerWorkbench.boundaryOpenHint')
                : t('flowerWorkbench.boundaryWalledHint')}
            </span>
            <div className="flex items-center gap-2">
              {isManualOverride && (
                <span className="rounded-full bg-warning/15 px-2.5 py-0.5 text-xs font-semibold text-text-primary">
                  {t('flowerWorkbench.manualEditedBadge')}
                </span>
              )}
              {evaluation.boundingBoxRows > 0 && (
                <span className="font-mono text-text-secondary">
                  {t('flowerWorkbench.compactSize', {
                    rows: evaluation.boundingBoxRows,
                    cols: evaluation.boundingBoxCols,
                  })}
                </span>
              )}
              {!isManualOverride && solveParams.recipes.length > 0 && (optimizing || !progress?.proof) && (
                <button
                  type="button"
                  onClick={optimizing ? cancel : optimize}
                  disabled={insufficient || unavailable || (computing && !optimizing)}
                  className="mp-btn mp-btn-sm shrink-0"
                >
                  {optimizing ? <X className="size-3.5" /> : <Sparkles className="size-3.5 text-accent" />}
                  {t(optimizing ? 'flowerWorkbench.cancelOptimization'
                    : canContinue ? 'flowerWorkbench.deep.resume' : 'flowerWorkbench.optimizeLayout')}
                </button>
              )}
            </div>
          </div>
          {!isManualOverride && solveParams.recipes.length > 0 && (
            <FlowerOptimizationStatus solver={solver} needed={insufficient ? requiredParents : 0} />
          )}

          <GardenCanvas garden={garden} />

          <p className="text-center text-xs text-text-secondary">
            {displayedParams.spaceMode === 'unbounded'
              ? t('flowerWorkbench.paintHintUnbounded')
              : customTool === 'obstacle'
                ? t('flowerWorkbench.paintHintObstacle')
                : t('flowerWorkbench.paintHintFlower')}
          </p>

          {!isManualOverride && !insufficient && !computing && solvedLayout.totalUnused > 0 && (
            <div className="flex items-start gap-2 rounded-xl border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-text-primary leading-relaxed">
              <Info className="h-4 w-4 mt-0.5 shrink-0" />
              <span>
                {t('flowerWorkbench.unusedFlowersHint', {
                  used: solvedLayout.totalUsed,
                  unused: solvedLayout.totalUnused,
                })}
              </span>
            </div>
          )}
        </div>
        <YieldPanel
          rows={displayRows} cols={displayCols} cells={displayCells} obstacles={displayObstacles}
          boundaryMode={displayBoundary} evaluation={evaluation} activeRecipe={model.activeRecipe}
          targetColors={model.targetColors} breedingModel={breedingModel} baseRatePct={baseRatePct}
          guestWaterCount={guestWaterCount} npcWaterCount={npcWaterCount}
          available={stock.available} computing={computing} updatePlan={updatePlan} restore={model.restoreGarden}
        />
      </div>

      <SimulatorControls
        model={model.controls} stock={stock} settings={solver.settings}
        bestSplitByColor={computing ? undefined : solvedLayout.bestSplitByColor}
        evaluation={evaluation} isManualOverride={isManualOverride}
        displayCells={displayCells} displayObstacles={displayObstacles}
      />
    </div>
  );
}
