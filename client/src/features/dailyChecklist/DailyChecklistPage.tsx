import { useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import {
  CheckCircle2,
  Clock,
  Compass,
  EyeOff,
  Globe2,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Users,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { uiLanguage } from '@/i18n';
import { PageFrame, PageHeader } from '@/components/ui/PageFrame';
import { useOptionalShell } from '@/components/shell/ShellContext';
import type { PageProps } from '@/components/shell/pages';
import { neighborHandbook } from '@/catalog/handbookNeighbors';
import { lastRead } from '@/records/account';
import { useMarks } from '@/records/marks/store';
import { metNeighbors } from '@/records/neighbors';
import { useNeighborRecord } from '@/records/neighbors/store';
import {
  DAILY_CHECKLIST_CATEGORIES,
  buildAllChecklistItems,
  isItemComplete,
  serverResetClockLabel,
  type ChecklistJumpTarget,
  type DailyChecklistCategoryId,
} from '@/records/dailyChecklist';
import { useDailyChecklistStore } from '@/records/dailyChecklist/store';
import { nextDailyResetCountdown } from '@/stores/accountStateStore';
import { useAppStore } from '@/stores/appStore';
import { DailyChecklistCard } from './DailyChecklistCard';
import { CustomizeDialog } from './CustomizeDialog';

type CategoryFilter = 'all' | DailyChecklistCategoryId;

const CATEGORY_ICONS = {
  quick: Sparkles,
  planet: Globe2,
  neighbors: Users,
  extra: Compass,
} as const;

export default function DailyChecklistPage({ open }: PageProps) {
  const { t, i18n } = useTranslation();
  const language = uiLanguage(i18n.resolvedLanguage ?? i18n.language);
  const server = useAppStore((s) => s.gameServer);
  const shell = useOptionalShell();

  const [now, setNow] = useState(() => Date.now());
  const [activeCategory, setActiveCategory] = useState<CategoryFilter>('all');
  const [hideCompleted, setHideCompleted] = useState(false);
  const [customizeOpen, setCustomizeOpen] = useState(false);

  const markedNeighbors = useMarks(open ? neighborHandbook : undefined);
  const unmarked = useMarks(open ? neighborHandbook.unmarked : undefined);
  const neighborRecord = useNeighborRecord(lastRead);
  const loadNeighborRecord = useNeighborRecord((state) => state.load);

  // Refresh clock, day rollover, and neighbor records whenever visible.
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    void loadNeighborRecord();
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [open, loadNeighborRecord]);

  const metNeighborIds = useMemo<ReadonlySet<string>>(() => {
    const known = metNeighbors(markedNeighbors, neighborRecord, unmarked);
    if (known.met) return known.met;
    return known.certain;
  }, [markedNeighbors, neighborRecord, unmarked]);

  const progressByBucket = useDailyChecklistStore((s) => s.progressByBucket);
  const autoSyncedByBucket = useDailyChecklistStore((s) => s.autoSyncedByBucket);
  const hiddenIdsList = useDailyChecklistStore((s) => s.hiddenIds);
  const customItems = useDailyChecklistStore((s) => s.customItems);
  const autoSyncTasks = useDailyChecklistStore((s) => s.autoSyncTasks);
  const getItemCount = useDailyChecklistStore((s) => s.getItemCount);
  const isAutoSynced = useDailyChecklistStore((s) => s.isAutoSynced);
  const toggleItem = useDailyChecklistStore((s) => s.toggleItem);
  const clickStep = useDailyChecklistStore((s) => s.clickStep);
  const resetToday = useDailyChecklistStore((s) => s.resetToday);
  const toggleHidden = useDailyChecklistStore((s) => s.toggleHidden);
  const setHiddenIds = useDailyChecklistStore((s) => s.setHiddenIds);
  const addCustomItem = useDailyChecklistStore((s) => s.addCustomItem);
  const removeCustomItem = useDailyChecklistStore((s) => s.removeCustomItem);
  const setAutoSyncTasks = useDailyChecklistStore((s) => s.setAutoSyncTasks);

  const hiddenSet = useMemo(() => new Set(hiddenIdsList), [hiddenIdsList]);

  const allItems = useMemo(
    () =>
      buildAllChecklistItems({
        t,
        language,
        server,
        customItems,
        metNeighborIds,
        now,
      }),
    [t, language, server, customItems, metNeighborIds, now],
  );

  const visibleItems = useMemo(
    () => allItems.filter((item) => !hiddenSet.has(item.id)),
    [allItems, hiddenSet],
  );

  const countsById = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of visibleItems) {
      map.set(item.id, getItemCount(item.id, item.resetKind, server, now));
    }
    return map;
  }, [visibleItems, getItemCount, server, now, progressByBucket]);

  const autoSyncSet = useMemo(() => {
    const set = new Set<string>();
    for (const item of visibleItems) {
      if (isAutoSynced(item.id, item.resetKind, server, now)) set.add(item.id);
    }
    return set;
  }, [visibleItems, isAutoSynced, server, now, autoSyncedByBucket]);

  const categoryStats = useMemo(() => {
    const stats: Record<DailyChecklistCategoryId, { done: number; total: number }> = {
      quick: { done: 0, total: 0 },
      planet: { done: 0, total: 0 },
      neighbors: { done: 0, total: 0 },
      extra: { done: 0, total: 0 },
    };
    for (const item of visibleItems) {
      stats[item.category].total += 1;
      if (isItemComplete(countsById.get(item.id) ?? 0, item.maxSteps)) {
        stats[item.category].done += 1;
      }
    }
    return stats;
  }, [visibleItems, countsById]);

  const totalCount = visibleItems.length;
  const completedCount = useMemo(
    () =>
      visibleItems.filter((item) =>
        isItemComplete(countsById.get(item.id) ?? 0, item.maxSteps),
      ).length,
    [visibleItems, countsById],
  );
  const progressPct = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;
  const allDone = totalCount > 0 && completedCount === totalCount;

  const resetClock = serverResetClockLabel(server);
  const resetCountdown = nextDailyResetCountdown(now, server);

  const shownCategories =
    activeCategory === 'all' ? DAILY_CHECKLIST_CATEGORIES : [activeCategory];

  const handleJump = (target: ChecklistJumpTarget) => {
    if (!shell) return;
    switch (target.kind) {
      case 'crop':
        shell.openPage('crop', target.tab ?? 'handbook');
        break;
      case 'flower':
        shell.openPage('flower');
        break;
      case 'cooking':
        shell.openPage('cooking');
        break;
      case 'neighbor':
        shell.openPage('neighbor', target.neighborId);
        break;
      case 'creature':
        shell.openPage('creature');
        break;
      case 'starsea':
        shell.openPage('starsea');
        break;
      case 'furniture':
        shell.openPage('furniture');
        break;
      case 'aggregator':
        shell.openPage('aggregator');
        break;
      case 'minigames':
        shell.openPage('minigames');
        break;
    }
  };

  if (!open) return null;

  return (
    <PageFrame>
      <PageHeader
        title={t('dailyChecklist.title')}
        context={
          <div className="flex flex-wrap items-center gap-2">
            <span
              data-checklist-progress=""
              className={clsx(
                'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-bold tabular-nums',
                allDone
                  ? 'bg-success/15 text-success border border-success/35'
                  : 'bg-[var(--mp-accent-soft)] text-accent border border-[var(--mp-selected-border)]',
              )}
            >
              {allDone && <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
              <span>
                {completedCount} / {totalCount}
              </span>
            </span>
            <span className="hidden md:inline-flex items-center gap-1 text-xs text-text-secondary tabular-nums">
              <Clock className="h-3.5 w-3.5 shrink-0 text-text-muted" aria-hidden="true" />
              <span>
                {t('dailyChecklist.resetCountdown', {
                  time: resetClock,
                  countdown: resetCountdown,
                })}
              </span>
            </span>
          </div>
        }
        actions={
          <div className="flex items-center gap-1.5 sm:gap-2">
            <button
              type="button"
              onClick={() => setCustomizeOpen(true)}
              data-checklist-customize-btn=""
              aria-label={t('dailyChecklist.customize')}
              data-mp-tooltip={t('dailyChecklist.customize')}
              className="mp-btn mp-btn-sm"
            >
              <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="hidden sm:inline">{t('dailyChecklist.customize')}</span>
            </button>
            <button
              type="button"
              disabled={completedCount === 0}
              onClick={() => resetToday(server, now)}
              data-checklist-reset-btn=""
              aria-label={t('dailyChecklist.resetToday')}
              data-mp-tooltip={t('dailyChecklist.resetToday')}
              className="mp-btn mp-btn-sm mp-btn-ghost disabled:opacity-40"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        }
      />

      <div className="grow shrink-0 px-3 py-3 md:px-6 md:py-5 space-y-5">
        <div className="md:hidden flex items-center gap-1.5 text-xs text-text-secondary tabular-nums">
          <Clock className="h-3.5 w-3.5 shrink-0 text-text-muted" aria-hidden="true" />
          <span>
            {t('dailyChecklist.resetCountdown', {
              time: resetClock,
              countdown: resetCountdown,
            })}
          </span>
        </div>
        {/* Progress bar & filter bar */}
        <div className="mp-checklist-filters space-y-3 rounded-xl border border-border p-3">
          <div
            role="progressbar"
            aria-label={t('dailyChecklist.title')}
            aria-valuenow={completedCount}
            aria-valuemin={0}
            aria-valuemax={totalCount}
            className="h-2 w-full overflow-hidden rounded-full bg-bg-active border border-border/60"
          >
            <div
              className={clsx(
                'h-full rounded-full motion-safe:transition-[width] duration-300',
                allDone ? 'bg-success' : 'bg-[var(--color-accent-text)]',
              )}
              style={{ width: `${progressPct}%` }}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              className="flex flex-wrap items-center gap-1.5"
              role="tablist"
              aria-label={t('dailyChecklist.categoriesLabel')}
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeCategory === 'all'}
                data-checklist-tab="all"
                onClick={() => setActiveCategory('all')}
                className={clsx('mp-dex-chip', activeCategory === 'all' && 'active')}
              >
                <span>{t('dailyChecklist.categoryAll')}</span>
                <span className="rounded-full bg-[var(--mp-accent-soft)] px-1.5 tabular-nums">
                  {completedCount}/{totalCount}
                </span>
              </button>

              {DAILY_CHECKLIST_CATEGORIES.map((cat) => {
                const stat = categoryStats[cat];
                if (stat.total === 0 && cat !== 'neighbors') return null;
                return (
                  <button
                    key={cat}
                    type="button"
                    role="tab"
                    aria-selected={activeCategory === cat}
                    data-checklist-tab={cat}
                    onClick={() => setActiveCategory(cat)}
                    className={clsx('mp-dex-chip', activeCategory === cat && 'active')}
                  >
                    <span>{t(`dailyChecklist.categories.${cat}`)}</span>
                    <span className="rounded-full bg-[var(--mp-accent-soft)] px-1.5 tabular-nums">
                      {stat.done}/{stat.total}
                    </span>
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              aria-pressed={hideCompleted}
              data-checklist-hide-completed=""
              onClick={() => setHideCompleted((v) => !v)}
              className={clsx('mp-dex-chip', hideCompleted && 'active')}
            >
              <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t('dailyChecklist.hideCompleted')}</span>
            </button>
          </div>
        </div>

        {/* Grouped checklist sections */}
        {allDone && hideCompleted ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-success/35 bg-success/10 p-10 text-center">
            <CheckCircle2 className="h-8 w-8 text-success" aria-hidden="true" />
            <p className="text-base font-semibold text-text-primary">
              {t('dailyChecklist.allDoneTitle')}
            </p>
            <p className="text-xs text-text-secondary">
              {t('dailyChecklist.allDoneHint', { time: resetClock, countdown: resetCountdown })}
            </p>
          </div>
        ) : (
          <div className="space-y-6">
            {shownCategories.map((cat) => {
              const Icon = CATEGORY_ICONS[cat];
              const stat = categoryStats[cat];
              const sectionItems = visibleItems.filter((item) => {
                if (item.category !== cat) return false;
                if (hideCompleted && isItemComplete(countsById.get(item.id) ?? 0, item.maxSteps)) {
                  return false;
                }
                return true;
              });
              const showNeighborEmpty =
                cat === 'neighbors' &&
                metNeighborIds.size === 0 &&
                sectionItems.length === 0 &&
                (!hideCompleted || activeCategory === 'neighbors');
              if (sectionItems.length === 0 && !showNeighborEmpty) return null;

              return (
                <section key={cat} className="space-y-2.5 rounded-xl" data-checklist-section={cat}>
                  <div className="mp-checklist-heading flex items-center gap-2 rounded-lg px-2 py-1.5">
                    <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-[var(--mp-accent-soft)] text-accent">
                      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                    </span>
                    <h2 className="text-sm font-bold text-text-primary">
                      {t(`dailyChecklist.categories.${cat}`)}
                    </h2>
                    <span className="rounded-full border border-border bg-bg-elevated px-2 py-0.5 text-xs font-semibold tabular-nums text-text-primary">
                      {stat.done}/{stat.total}
                    </span>
                  </div>

                  {showNeighborEmpty ? (
                    <div
                      data-checklist-neighbors-empty=""
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-border bg-bg-elevated px-4 py-3.5"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <p className="text-sm font-semibold text-text-primary">
                          {t('dailyChecklist.noOwnedNeighborsTitle')}
                        </p>
                        <p className="text-xs text-text-secondary">
                          {t('dailyChecklist.noOwnedNeighborsHint')}
                        </p>
                      </div>
                      {shell && (
                        <button
                          type="button"
                          onClick={() => handleJump({ kind: 'neighbor' })}
                          data-checklist-open-neighbors=""
                          className="mp-btn mp-btn-sm shrink-0"
                        >
                          {t('dailyChecklist.openNeighborHandbook')}
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
                      {sectionItems.map((item) => (
                        <DailyChecklistCard
                          key={item.id}
                          item={item}
                          count={countsById.get(item.id) ?? 0}
                          autoSynced={autoSyncSet.has(item.id)}
                          onToggle={() => toggleItem(item.id, item.maxSteps, item.resetKind, server, now)}
                          onClickStep={(step) =>
                            clickStep(item.id, step, item.maxSteps, item.resetKind, server, now)
                          }
                          onJump={shell ? handleJump : undefined}
                        />
                      ))}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>

      <CustomizeDialog
        open={customizeOpen}
        onClose={() => setCustomizeOpen(false)}
        items={allItems}
        hiddenIds={hiddenSet}
        autoSyncTasks={autoSyncTasks}
        onToggleAutoSync={setAutoSyncTasks}
        onToggleHidden={toggleHidden}
        onShowAll={() => setHiddenIds([])}
        onAddCustom={(input) => {
          addCustomItem(input);
        }}
        onRemoveCustom={removeCustomItem}
      />
    </PageFrame>
  );
}
