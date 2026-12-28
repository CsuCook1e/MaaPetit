import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import { Ban } from 'lucide-react';
import clsx from 'clsx';
import { columnLabel, heatColor } from '@/utils/flowerGardenView';
import { COLOR_SWATCHES, getFlowerIconName } from '@/utils/flowerHybrid';
import { getColorName, getFlowerDisplayName } from '@/utils/flowerLabels';
import { HandbookItemIcon } from '../handbook/HandbookItemIcon';
import { useFlowerCopy } from '../FlowerStock';
import type { GardenView } from './useGardenView';
import '../flowerGarden.css';

interface GardenProps {
  garden: GardenView;
}

export const GardenDiagnostics = memo(function GardenDiagnostics({ garden }: GardenProps) {
  const { t } = useTranslation();
  const l = useFlowerCopy();
  const {
    diagnose, setDiagnose, inspected, inspect, canEdit, evaluation, displayCols, displayCells, displayObstacles,
  } = garden;

  return (
    <div className="mp-surface space-y-2 p-3 text-xs">
      <label className="flex items-center gap-2"><input type="checkbox" checked={diagnose}
        onChange={e => { setDiagnose(e.target.checked); inspect(null); }} />
        {l('inspect_cells_painting_paused_during_inspection')}</label>
      {diagnose && <p>{l('active_blocked_byproduct_competing_checks')}</p>}
      {(diagnose || !canEdit) && inspected !== null && evaluation.perCell[inspected] && <p role="status">
        <b>{columnLabel(inspected % displayCols)}{Math.floor(inspected / displayCols)+1}</b> ·
        {displayCells[inspected] && !displayObstacles[inspected] && (
          <span>{getFlowerDisplayName(displayCells[inspected].family, displayCells[inspected].color)} · </span>
        )}
        {displayObstacles[inspected] ? t('flowerWorkbench.obstacleBadge') : displayCells[inspected]
          ? [t('flowerWorkbench.targetRecipeTitle')+' ×'+evaluation.perCell[inspected].targetJudgments,
            l('byproduct')+' ×'+evaluation.perCell[inspected].byproductJudgments,
            evaluation.perCell[inspected].invalidNeighbors > 0
              ? l('invalid_neighbors')+' ×'+evaluation.perCell[inspected].invalidNeighbors : '',
            l('spawn_slots')+' ×'+evaluation.perCell[inspected].openNeighborCount,
            evaluation.perCell[inspected].diagonalFallback ? l('diagonal') : ''].filter(Boolean).join(' · ')
          : l('competing_checks')+evaluation.spawnCompetition[inspected]}
      </p>}
    </div>
  );
});

export const GardenCanvas = memo(function GardenCanvas({ garden }: GardenProps) {
  const { t } = useTranslation();
  const {
    displayRows, displayCols, displayCells, displayObstacles, displayBoundary, showHalo,
    canEdit, evaluation, histogram, gardenView, setGardenView, diagnose, inspected, inspect,
    isPainting, setIsPainting, applyCustomCellAction,
  } = garden;
  const peak = Math.max(1, ...histogram.map(bin => bin.count));
  const maxChecks = histogram[histogram.length - 1]?.checks ?? 0;
  const gridRows = showHalo ? displayRows + 2 : displayRows;
  const gridCols = showHalo ? displayCols + 2 : displayCols;
  const compactText = gridCols >= 8;
  const denseGrid = gridCols >= 13;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flower-modes">
          {(['flowers', 'text', 'heat'] as const).map(view => (
            <button type="button" key={view} aria-pressed={gardenView === view}
              onClick={() => setGardenView(view)}>
              {t(view === 'flowers' ? 'flowerWorkbench.gardenFlowers'
                : view === 'text' ? 'flowerWorkbench.gardenText' : 'flowerWorkbench.gardenHeat')}
            </button>
          ))}
        </div>
        <span className="flex items-center gap-2 text-text-secondary">
          {gardenView === 'heat' && maxChecks > 0 && <>
            <span>×0</span><i className="flower-ramp" /><span>×{maxChecks}</span>
          </>}
          {t('flowerWorkbench.targetJudgments')}
        </span>
      </div>
      <div className="overflow-x-auto pb-1">
        <div
          className={clsx(
            'flower-bed mx-auto rounded-2xl',
            displayBoundary === 'walled' && 'is-walled',
          )}
          style={{
            maxWidth: Math.min(gridCols * 74 + 54, 940),
            minWidth: gridCols * (denseGrid ? 43 : 46) + 46,
          }}
        >
          <div
            className="grid gap-1"
            style={{ gridTemplateColumns: `24px repeat(${gridCols}, minmax(0, 1fr))` }}
          >
            <span />
            {Array.from({ length: gridCols }, (_, x) => (
              <span className="flower-axis" key={'col'+x}>
                {showHalo && (x === 0 || x === gridCols-1) ? '' : columnLabel(x - Number(showHalo))}
              </span>
            ))}
            {Array.from({ length: gridRows * (gridCols + 1) }, (_, renderIdx) => {
              const rr = Math.floor(renderIdx / (gridCols + 1));
              const rc = renderIdx % (gridCols + 1) - 1;
              const r = rr - Number(showHalo);
              const c = rc - Number(showHalo);
              if (rc < 0) return (
                <span className="flower-axis" key={'row'+rr}>
                  {r >= 0 && r < displayRows ? r + 1 : ''}
                </span>
              );
              const distance = inspected === null || (canEdit && !diagnose) ? Infinity :
                Math.max(Math.abs(r - Math.floor(inspected / displayCols)), Math.abs(c - inspected % displayCols));

              if (
                showHalo &&
                (rr === 0 || rr === gridRows - 1 || rc === 0 || rc === gridCols - 1)
              ) {
                return (
                  <div
                    key={`halo-${renderIdx}`}
                    className={clsx(
                      'flower-grass aspect-square rounded-lg grid place-items-center',
                      distance === 1 && 'is-near',
                    )}
                    data-mp-tooltip={t('flowerWorkbench.boundaryOpenHint')}
                  >
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
                      <path d="M6 14Q6 10 3 8M10 14V5M14 14Q14 10 17 8" />
                    </svg>
                  </div>
                );
              }

              const idx = r * displayCols + c;
              const isObstacle = Boolean(displayObstacles[idx]);
              const cell = isObstacle ? null : displayCells[idx];
              const info = evaluation.perCell[idx];
              const sw = cell ? COLOR_SWATCHES[cell.color] : null;

              return (
                <button
                  key={idx}
                  type="button"
                  aria-label={[`${columnLabel(c)}${r+1}`, isObstacle ? t('flowerWorkbench.obstacleBadge') :
                    cell ? getFlowerDisplayName(cell.family, cell.color) : t('flowerWorkbench.emptyBadge'),
                    cell && (info.blocked ? t('flowerWorkbench.blockedBadge') :
                      `×${info.targetJudgments} +${info.byproductJudgments}`)].filter(Boolean).join(' ')}
                  onClick={diagnose || !canEdit ? () => inspect(idx === inspected ? null : idx)
                    : e => { if (e.detail === 0) applyCustomCellAction(idx, false); }}
                  onMouseDown={(e) => {
                    if (!canEdit || diagnose || e.button === 1) return;
                    e.preventDefault();
                    setIsPainting(true);
                    applyCustomCellAction(idx, e.button === 2);
                  }}
                  onMouseEnter={(e) => {
                    if (!diagnose && canEdit && isPainting) {
                      applyCustomCellAction(idx, (e.buttons & 2) !== 0);
                    }
                  }}
                  onContextMenu={(e) => {
                    if (!canEdit || diagnose) return;
                    e.preventDefault();
                    applyCustomCellAction(idx, true);
                  }}
                  data-mp-tooltip={
                    isObstacle
                      ? t('flowerWorkbench.obstacleCellTooltip')
                      : cell
                        ? info?.blocked
                          ? t('flowerWorkbench.cellBlockedTooltip', {
                              name: getFlowerDisplayName(cell.family, cell.color),
                            })
                          : t('flowerWorkbench.cellActiveTooltip', {
                              name: getFlowerDisplayName(cell.family, cell.color),
                              target: info?.targetJudgments ?? 0,
                              byproduct:
                                ((info?.byproductJudgments ?? 0) > 0
                                  ? t('flowerWorkbench.cellByproductSuffix', {
                                      count: info?.byproductJudgments ?? 0,
                                    })
                                  : '') +
                                (info?.diagonalFallback
                                  ? t('flowerWorkbench.cellDiagonalFallbackSuffix')
                                  : ''),
                            })
                        : t('flowerWorkbench.emptyCellTooltip')
                  }
                  className={clsx(
                    'flower-tile relative aspect-square flex flex-col items-center justify-center text-center',
                    distance === 0 && 'is-selected',
                    distance === 1 && 'is-near',
                    !cell && !isObstacle && 'is-empty',
                    denseGrid ? 'rounded-md border p-0.5' : 'rounded-xl border-2 p-1',
                    isObstacle
                      ? 'border-text-muted/40 bg-bg-tertiary text-text-secondary'
                      : cell
                        ? info?.blocked
                          ? 'border-error ring-2 ring-error/45'
                          : 'border-black/15 shadow-xs'
                        : 'border-dashed border-border bg-bg-secondary/65',
                    canEdit && 'hover:border-accent/60 cursor-pointer',
                  )}
                  style={
                    isObstacle
                      ? {
                          backgroundImage:
                            'repeating-linear-gradient(135deg, transparent, transparent 6px, rgba(128,128,128,0.16) 6px, rgba(128,128,128,0.16) 12px)',
                        }
                      : sw && gardenView === 'heat' && !info.blocked
                        ? heatColor(info.targetJudgments, maxChecks)
                        : sw
                        ? {
                            background: sw.accent
                              ? `linear-gradient(135deg, ${sw.bg} 55%, ${sw.accent} 100%)`
                              : sw.bg,
                            color: sw.fg,
                          }
                        : undefined
                  }
                >
                  {diagnose && !isObstacle && <span className="absolute -top-1 -right-1 z-10 rounded bg-bg-primary px-1 text-micro font-bold !text-text-primary">
                    {cell ? info.blocked ? '×' : info.byproductJudgments ? '!' : info.targetJudgments ? '✓' : '–'
                      : '#'+evaluation.spawnCompetition[idx]}
                  </span>}
                  {isObstacle ? (
                    <>
                      <Ban className="h-3.5 w-3.5 opacity-75" />
                      {!compactText && (
                        <span className="mt-0.5 text-micro font-semibold">
                          {t('flowerWorkbench.obstacleBadge')}
                        </span>
                      )}
                    </>
                  ) : cell ? (
                    <>
                      {gardenView === 'flowers' ? (
                        <HandbookItemIcon name={getFlowerIconName(cell.family, cell.color)}
                          size={denseGrid ? 18 : 23} className="pointer-events-none !bg-transparent !p-0"
                          fallbackIcon={<span className="flower-label">{getColorName(cell.family, cell.color)}</span>} />
                      ) : (
                        <span className="flower-label">
                          {getColorName(cell.family, cell.color)}
                        </span>
                      )}
                      {info?.blocked ? (
                        <span className="flower-label text-micro">
                          {t('flowerWorkbench.blockedBadge')}
                        </span>
                      ) : (
                        <span className="flower-count">
                          ×{info?.targetJudgments ?? 0}
                          {(info?.byproductJudgments ?? 0) > 0 && (
                            <span>
                              +{info?.byproductJudgments}
                            </span>
                          )}
                        </span>
                      )}
                    </>
                  ) : (
                    !denseGrid && (
                      <span
                        className={clsx(
                          'font-medium text-text-secondary',
                          compactText ? 'text-micro' : 'text-xs',
                        )}
                      >
                        {t('flowerWorkbench.emptyBadge')}
                      </span>
                    )
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>
      {histogram.length > 0 && (
        <div className="flower-histogram">
          <span>{t('flowerWorkbench.gardenDistribution')}</span>
          {histogram.map(({ checks, count }) => (
            <span key={checks} className="flower-bin">
              ×{checks}
              <i style={{ width: `${count / peak * 100}%`,
                background: gardenView === 'heat' ? heatColor(checks, maxChecks).background : undefined }} />
              <b>{count}</b>
            </span>
          ))}
        </div>
      )}
    </>
  );
});
