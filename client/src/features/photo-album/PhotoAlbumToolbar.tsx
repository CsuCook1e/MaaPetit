import { SortControl } from '@/components/ui/SortControl';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { AlertCircle, Calendar, Check, CheckCircle2, FolderOpen, Loader2, X } from 'lucide-react';
import { formatByteSize, type PhotoExportQuality } from '@/utils/photoAlbum';
import type { PhotoAlbumExportResult } from '@/services/photoAlbumService';
import { Segmented } from '@/components/ui/Segmented';
import { SelectDropdown } from '@/components/ui/SelectDropdown';
import { PageToolbar } from '@/components/ui/PageFrame';
import type { ExportProgressState } from './usePhotoAlbum';

export interface PhotoAlbumToolbarProps {
  isScreenshot: boolean;
  onOpenExportDir: (existingDir?: string) => void;
  visibleCount: number;
  selectedCount: number;
  totalCount: number;
  dateBuckets: readonly [string, number][];
  dateFilter: string;
  onDateFilterChange: (date: string) => void;
  sortOrder: 'newest' | 'oldest';
  onSortOrderChange: (order: 'newest' | 'oldest') => void;
  quality: PhotoExportQuality;
  onQualityChange: (quality: PhotoExportQuality) => void;
  incremental: boolean;
  onToggleIncremental: () => void;
  createUidSubfolder: boolean;
  onToggleUidSubfolder: () => void;
  exportDir: string;
  exportDirNeedsAuth?: boolean;
  onPickExportDir: () => void;
  onSelectAll: () => void;
  onInvertSelection: () => void;
  onClearSelection: () => void;
  exporting: boolean;
  exportProgress: ExportProgressState | null;
  onCancelExport: () => void;
  lastExportResult: PhotoAlbumExportResult | null;
  onDismissExportResult: () => void;
}

export function PhotoAlbumToolbar({
  isScreenshot,
  onOpenExportDir,
  visibleCount,
  selectedCount,
  totalCount,
  dateBuckets,
  dateFilter,
  onDateFilterChange,
  sortOrder,
  onSortOrderChange,
  quality,
  onQualityChange,
  incremental,
  onToggleIncremental,
  createUidSubfolder,
  onToggleUidSubfolder,
  exportDir,
  exportDirNeedsAuth = false,
  onPickExportDir,
  onSelectAll,
  onInvertSelection,
  onClearSelection,
  exporting,
  exportProgress,
  onCancelExport,
  lastExportResult,
  onDismissExportResult,
}: PhotoAlbumToolbarProps) {
  const { t } = useTranslation();
  const showExportWarning =
    lastExportResult && (lastExportResult.cancelled || lastExportResult.failed > 0);

  const dateOptions = useMemo(
    () => [
      { value: 'all', label: t('photoAlbum.allDates', { count: totalCount }) },
      ...dateBuckets.map(([dateKey, count]) => ({
        value: dateKey,
        label: `${dateKey} (${count})`,
      })),
    ],
    [dateBuckets, totalCount, t],
  );

  return (
    <>
      <PageToolbar className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              className="mp-btn mp-btn-sm mp-btn-ghost"
              onClick={onSelectAll}
              disabled={visibleCount === 0}
            >
              {t('photoAlbum.selectAll')}
            </button>
            <button
              type="button"
              className="mp-btn mp-btn-sm mp-btn-ghost"
              onClick={onInvertSelection}
              disabled={visibleCount === 0}
            >
              {t('photoAlbum.invertSelection')}
            </button>
            {selectedCount > 0 && (
              <button
                type="button"
                className="mp-btn mp-btn-sm mp-btn-ghost"
                onClick={onClearSelection}
              >
                {t('photoAlbum.clearSelection')}
              </button>
            )}
          </div>

          {selectedCount > 0 && (
            <span className="inline-flex items-center rounded-full bg-[var(--mp-accent-soft)] border border-[var(--mp-selected-border)] px-2 h-6 text-body font-semibold text-accent tabular-nums">
              {t('photoAlbum.selectedCount', { count: selectedCount })}
            </span>
          )}

          {dateBuckets.length > 1 && (
            <SelectDropdown
              value={dateFilter}
              options={dateOptions}
              onChange={onDateFilterChange}
              ariaLabel={t('photoAlbum.dateFilterLabel')}
              triggerLeading={<Calendar className="h-3.5 w-3.5 text-text-muted shrink-0" />}
              triggerClassName="!h-8 !text-body !px-2.5"
              minMenuWidth={170}
              align="start"
            />
          )}

          <SortControl
            ariaLabel={t('photoAlbum.sortLabel')}
            value={sortOrder}
            onChange={onSortOrderChange}
            options={[{ value: 'newest', reverse: 'oldest', direction: 'desc', label: t('sorting.date') }]}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!isScreenshot && (
            <Segmented
              semantic="toggle"
              size="sm"
              ariaLabel={t('photoAlbum.qualityLabel')}
              value={quality}
              onChange={onQualityChange}
              options={[
                {
                  value: 'original',
                  label: t('photoAlbum.qualityOriginal'),
                  disabled: exporting,
                  title: t('photoAlbum.qualityOriginalHint'),
                },
                {
                  value: 'compressed',
                  label: t('photoAlbum.qualityCompressed'),
                  disabled: exporting,
                  title: t('photoAlbum.qualityCompressedHint'),
                },
              ]}
            />
          )}

          <ExportToggle
            disabled={exporting}
            checked={incremental}
            onToggle={onToggleIncremental}
            hint={t('photoAlbum.incrementalHint')}
            label={t('photoAlbum.incrementalLabel')}
          />
          {!isScreenshot && (
            <ExportToggle
              disabled={exporting}
              checked={createUidSubfolder}
              onToggle={onToggleUidSubfolder}
              label={t('photoAlbum.uidSubfolderLabel')}
            />
          )}

          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              className={clsx(
                'mp-btn mp-btn-sm max-w-[200px]',
                exportDirNeedsAuth && 'border-warning/50 text-warning',
              )}
              onClick={onPickExportDir}
              disabled={exporting}
              data-mp-tooltip={exportDir || t('photoAlbum.chooseExportDir')}
            >
              {exportDirNeedsAuth ? (
                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-warning" />
              ) : (
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-text-muted" />
              )}
              <span className="truncate text-body">
                {exportDir
                  ? exportDir.split(/[\\/]/).filter(Boolean).slice(-1)[0] || exportDir
                  : t('photoAlbum.chooseExportDir')}
              </span>
            </button>
            {exportDir && (
              <button
                type="button"
                className="mp-icon-btn"
                onClick={() => onOpenExportDir()}
                data-mp-tooltip={t('photoAlbum.openExportDir')}
                aria-label={t('photoAlbum.openExportDir')}
              >
                <FolderOpen className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      </PageToolbar>

      {!exporting && exportDir && exportDirNeedsAuth && (
        <div
          role="status"
          className="shrink-0 border-b border-warning/35 bg-warning/10 px-[var(--mp-page-gutter)] py-2 flex flex-wrap items-center justify-between gap-2 text-body text-text-primary"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="h-4 w-4 shrink-0 text-warning" />
            <span className="truncate" data-mp-tooltip={exportDir}>
              {t('photoAlbum.reauthorizeExportDirBanner')}
            </span>
          </div>
          <button
            type="button"
            className="mp-btn mp-btn-xs shrink-0"
            onClick={onPickExportDir}
          >
            <FolderOpen className="h-3.5 w-3.5" />
            <span>{t('photoAlbum.reauthorizeExportDirAction')}</span>
          </button>
        </div>
      )}

      {exporting && exportProgress && (
        <div className="shrink-0 max-md:border-b max-md:border-border bg-bg-elevated px-[var(--mp-page-gutter)] py-2.5 flex items-center gap-3">
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" />
          <div className="flex-1 min-w-0 space-y-1">
            <div className="flex items-center justify-between gap-2 text-body">
              <span className="font-medium text-text-primary truncate">
                {t('photoAlbum.exportingProgress', {
                  done: exportProgress.done,
                  total: exportProgress.total,
                  file: exportProgress.currentName || t('common.loading'),
                })}
              </span>
              <span className="tabular-nums text-text-muted shrink-0">
                {Math.round((exportProgress.done / Math.max(1, exportProgress.total)) * 100)}%
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-panel">
              <div
                className="h-full rounded-full bg-accent transition-all duration-150"
                style={{
                  width: `${Math.min(100, Math.round((exportProgress.done / Math.max(1, exportProgress.total)) * 100))}%`,
                }}
              />
            </div>
          </div>
          <button type="button" className="mp-btn mp-btn-sm" onClick={onCancelExport}>
            {t('common.cancel')}
          </button>
        </div>
      )}

      {!exporting && lastExportResult && (
        <div
          className={clsx(
            'shrink-0 border-b px-[var(--mp-page-gutter)] py-2 flex flex-wrap items-center justify-between gap-2 text-body',
            showExportWarning
              ? 'border-warning/35 bg-warning/10 text-text-primary'
              : 'border-success/30 bg-success/10 text-text-primary',
          )}
        >
          <div className="flex items-center gap-2 min-w-0">
            {showExportWarning ? (
              <AlertCircle className="h-4 w-4 shrink-0 text-warning" />
            ) : (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-success" />
            )}
            <span className="truncate">
              {t(
                lastExportResult.cancelled ? 'photoAlbum.exportCancelledToast' : 'photoAlbum.exportSummaryBanner',
                {
                  exported: lastExportResult.exported,
                  skipped: lastExportResult.skipped,
                  failed: lastExportResult.failed,
                  size: formatByteSize(lastExportResult.totalBytes),
                },
              )}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              className="mp-btn mp-btn-xs"
              onClick={() => onOpenExportDir(lastExportResult.targetDir)}
            >
              <FolderOpen className="h-3.5 w-3.5" />
              <span>{t('photoAlbum.openExportDir')}</span>
            </button>
            <button
              type="button"
              className="mp-icon-btn mp-icon-btn-xs"
              onClick={onDismissExportResult}
              aria-label={t('common.close')}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function ExportToggle({ disabled, checked, onToggle, hint, label }: {
  disabled: boolean;
  checked: boolean;
  onToggle: () => void;
  hint?: string;
  label: string;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      disabled={disabled}
      aria-checked={checked}
      onClick={onToggle}
      data-mp-tooltip={hint}
      className={clsx('mp-btn mp-btn-sm', checked && 'mp-btn-selected')}
    >
      <span className={clsx(
        'flex h-3.5 w-3.5 items-center justify-center rounded-xs border',
        checked ? 'mp-checkbox-checked' : 'border-border-strong bg-bg-canvas',
      )}>
        {checked && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
      </span>
      <span>{label}</span>
    </button>
  );
}
