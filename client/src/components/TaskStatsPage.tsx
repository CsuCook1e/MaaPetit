import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import clsx from 'clsx';
import { toast } from 'sonner';
import {
  ArrowLeft,
  Award,
  BarChart3,
  CalendarHeart,
  Clock,
  Fish,
  RefreshCw,
  Search,
  Sparkles,
  User,
} from 'lucide-react';
import { useAppStore } from '@/stores/appStore';
import { useExplorationStore } from '@/services/explorationService';
import { apiGet, apiPost } from '@/utils/backendApi';
import { isTauri } from '@/utils/paths';
import {
  calcCatchesPerHour,
  FishingReportPanel,
  FishRarityBadge,
  formatDateTime,
  formatDuration,
  MODE_META,
  RadiantBadge,
  type FishingMode,
  type FishingStatsResponse,
} from './FishingReportPanel';
import {
  countFishMapByRarity,
  FISH_RARITY_META,
  getFishRarity,
  raritySortRank,
  type FishRarity,
} from '@/utils/fishRarity';
import {
  buildFishingStatsApiPath,
  formatFishingAccountOption,
  resolvePreferredAccountKey,
  sortFishingAccounts,
  type FishingClearTarget,
} from '@/utils/fishingAccounts';
import { Segmented } from './ui/FeaturePage';

const MODE_ORDER: readonly FishingMode[] = ['coastal', 'bazaar_bridge', 'spot', 'assist'];
type SpeciesRarityFilter = 'all' | 'rare' | 'gold' | 'purple' | 'radiant';

function companionDays(firstIso?: string | null, activeDaysCount = 0): number {
  if (!firstIso) return activeDaysCount;
  const start = new Date(firstIso);
  if (Number.isNaN(start.getTime())) return activeDaysCount;
  const diffDays = Math.floor((Date.now() - start.getTime()) / (24 * 3600 * 1000)) + 1;
  return Math.max(1, activeDaysCount, diffDays);
}

export function TaskStatsPage({ onClose }: { onClose: () => void }) {
  const anyTaskRunning = useAppStore((state) => state.instances.some((inst) => inst.isRunning));
  const assistRunning = useExplorationStore((state) => state.enabled && state.status === 'running');
  const liveActive = anyTaskRunning || assistRunning;

  const [activeTab, setActiveTab] = useState<'daily' | 'overview'>('daily');
  const [data, setData] = useState<FishingStatsResponse | null>(null);
  const [selectedAccountKey, setSelectedAccountKey] = useState<string | null>(null);
  const selectedAccountKeyRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const [loading, setLoading] = useState(true);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState('');
  const [speciesQuery, setSpeciesQuery] = useState('');
  const [speciesSort, setSpeciesSort] = useState<'count' | 'rarity' | 'recent'>('count');
  const [speciesRarityFilter, setSpeciesRarityFilter] = useState<SpeciesRarityFilter>('all');

  const fetchStatsByKey = useCallback(async (accountKey: string | null) => {
    return isTauri()
      ? await invoke<FishingStatsResponse>('get_fishing_stats', { accountKey })
      : await apiGet<FishingStatsResponse>(buildFishingStatsApiPath('/fishing-stats', accountKey));
  }, []);

  const loadStats = useCallback(
    async (silent = false, targetAccountKey?: string | null) => {
      const seq = ++loadSeqRef.current;
      if (!silent) setLoading(true);
      try {
        const requestedKey =
          targetAccountKey !== undefined ? targetAccountKey : selectedAccountKeyRef.current;
        let res = await fetchStatsByKey(requestedKey);
        if (seq !== loadSeqRef.current) return;
        const preferredKey = resolvePreferredAccountKey(
          res.accounts ?? [],
          requestedKey,
          res.selected_key,
        );
        if (preferredKey !== res.selected_key) {
          res = await fetchStatsByKey(preferredKey);
          if (seq !== loadSeqRef.current) return;
        }
        selectedAccountKeyRef.current = res.selected_key;
        setSelectedAccountKey(res.selected_key);
        setData(res);
        setError('');
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setError(String(err));
      } finally {
        if (!silent && seq === loadSeqRef.current) setLoading(false);
      }
    },
    [fetchStatsByKey],
  );

  const handleAccountChange = useCallback(
    (nextKey: string) => {
      selectedAccountKeyRef.current = nextKey;
      setSelectedAccountKey(nextKey);
      void loadStats(false, nextKey);
    },
    [loadStats],
  );

  const handleClear = useCallback(async (target: FishingClearTarget) => {
    const seq = ++loadSeqRef.current;
    setClearing(true);
    try {
      const res = isTauri()
        ? await invoke<FishingStatsResponse>('clear_fishing_stats', { accountKey: target.key })
        : await apiPost<FishingStatsResponse>(
            buildFishingStatsApiPath('/fishing-stats/clear', target.key),
            {},
          );
      if (seq === loadSeqRef.current) {
        selectedAccountKeyRef.current = res.selected_key;
        setSelectedAccountKey(res.selected_key);
        setData(res);
        setError('');
      }
      toast.success(
        target.label && target.isScoped
          ? `已清空「${target.label}」的本地钓鱼统计`
          : '已清空本地钓鱼统计',
      );
    } catch (err) {
      toast.error(`清空失败：${String(err)}`);
    } finally {
      setClearing(false);
    }
  }, []);

  useEffect(() => {
    void loadStats();
    if (!isTauri()) return;
    let dispose: (() => void) | undefined;
    void listen('fishing-stats-changed', () => {
      void loadStats(true);
    }).then((fn) => {
      dispose = fn;
    });
    return () => dispose?.();
  }, [loadStats]);

  // 钓鱼任务或常驻辅助运行中时每 5 秒轻量刷新一次，实时展示最新渔获
  useEffect(() => {
    if (!liveActive) return;
    const timer = window.setInterval(() => {
      void loadStats(true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [liveActive, loadStats]);

  const totals = data?.stats?.totals;
  const totalCatches = totals?.total_catches ?? 0;
  const totalCasts = totals?.total_casts ?? 0;
  const totalGold = totals?.total_gold_catches ?? 0;
  const totalRadiant = totals?.total_radiant_catches ?? 0;
  const totalNew = totals?.total_new_catches ?? 0;
  const totalDuration = totals?.total_duration_secs ?? 0;
  const totalSessions = totals?.total_sessions ?? 0;
  const activeDays = totals?.active_days ?? 0;
  const bestCph = totals?.best_catches_per_hour ?? 0;
  const avgCph = calcCatchesPerHour(totalCatches, totalDuration);
  const catchRate = totalCasts > 0 ? Math.round((totalCatches / totalCasts) * 100) : 0;
  const goldRate = totalCatches > 0 ? Math.round((totalGold / totalCatches) * 100) : 0;
  const daysWithUser = companionDays(totals?.first_recorded_at, activeDays);

  const allSpeciesRows = useMemo(() => {
    return Object.entries(totals?.fish ?? {}).map(([name, info]) => ({
      name,
      count: info.count ?? 0,
      radiantCount: info.radiant_count ?? 0,
      lastCaughtAt: info.last_caught_at ?? null,
      rarity: getFishRarity(name, info.rarity) as FishRarity,
    }));
  }, [totals?.fish]);

  const raritySummary = useMemo(() => {
    let goldCount = 0;
    let purpleCount = 0;
    let goldSpecies = 0;
    let purpleSpecies = 0;
    for (const item of allSpeciesRows) {
      if (item.rarity === 'gold') {
        goldCount += item.count;
        goldSpecies += 1;
      } else if (item.rarity === 'purple') {
        purpleCount += item.count;
        purpleSpecies += 1;
      }
    }
    return {
      goldCount: Math.max(goldCount, totals?.total_gold_rarity_catches ?? 0),
      purpleCount: Math.max(purpleCount, totals?.total_purple_catches ?? 0),
      goldSpecies,
      purpleSpecies,
    };
  }, [allSpeciesRows, totals?.total_gold_rarity_catches, totals?.total_purple_catches]);

  const speciesRows = useMemo(() => {
    const query = speciesQuery.trim().toLowerCase();
    const filtered = allSpeciesRows.filter((item) => {
      if (speciesRarityFilter === 'rare' && item.rarity === 'normal') return false;
      if (speciesRarityFilter === 'gold' && item.rarity !== 'gold') return false;
      if (speciesRarityFilter === 'purple' && item.rarity !== 'purple') return false;
      if (speciesRarityFilter === 'radiant' && item.radiantCount <= 0) return false;
      if (query && !item.name.toLowerCase().includes(query)) return false;
      return true;
    });
    return filtered.sort((a, b) => {
      if (speciesSort === 'rarity') {
        const ra = raritySortRank(a.rarity);
        const rb = raritySortRank(b.rarity);
        if (ra !== rb) return ra - rb;
      } else if (speciesSort === 'recent') {
        const ta = a.lastCaughtAt ?? '';
        const tb = b.lastCaughtAt ?? '';
        if (tb !== ta) return tb.localeCompare(ta);
      }
      return b.count - a.count || a.name.localeCompare(b.name, 'zh-CN');
    });
  }, [allSpeciesRows, speciesQuery, speciesRarityFilter, speciesSort]);

  const maxSpeciesCount = useMemo(
    () => speciesRows.reduce((maxVal, item) => Math.max(maxVal, item.count), 1),
    [speciesRows],
  );

  const namedTotal = useMemo(
    () => Object.values(totals?.fish ?? {}).reduce((sum, item) => sum + (item.count ?? 0), 0),
    [totals?.fish],
  );

  const modeRarityTotals = useMemo(() => {
    const acc: Record<string, { gold: number; purple: number }> = {};
    for (const dayDoc of Object.values(data?.stats?.days ?? {})) {
      for (const session of dayDoc.sessions ?? []) {
        const mode = String(session.mode || 'spot');
        const bucket = acc[mode] ?? { gold: 0, purple: 0 };
        const rc = countFishMapByRarity(session.fish, session.fish_rarity ?? dayDoc.fish_rarity);
        bucket.gold += Math.max(rc.gold, session.gold_rarity_catches ?? 0);
        bucket.purple += Math.max(rc.purple, session.purple_catches ?? 0);
        acc[mode] = bucket;
      }
    }
    return acc;
  }, [data?.stats?.days]);

  const modeRows = useMemo(() => {
    const map = totals?.by_mode ?? {};
    return MODE_ORDER.map((mode) => {
      const rec = map[mode] ?? {
        sessions: 0,
        completed: 0,
        casts: 0,
        catches: 0,
        gold_catches: 0,
        purple_catches: 0,
        gold_rarity_catches: 0,
        new_catches: 0,
        unidentified_catches: 0,
        eats: 0,
        escaped: 0,
        timeouts: 0,
        duration_secs: 0,
        last_run_at: null,
      };
      const rareCounts = modeRarityTotals[mode] ?? { gold: 0, purple: 0 };
      return {
        mode,
        meta: MODE_META[mode],
        record: rec,
        goldQuality: Math.max(rareCounts.gold, rec.gold_rarity_catches ?? 0),
        purpleQuality: Math.max(rareCounts.purple, rec.purple_catches ?? 0),
        cph: calcCatchesPerHour(rec.catches, rec.duration_secs),
        goldRate: rec.catches > 0 ? Math.round((rec.gold_catches / rec.catches) * 100) : 0,
      };
    });
  }, [modeRarityTotals, totals?.by_mode]);

  const sortedAccounts = useMemo(
    () => sortFishingAccounts(data?.accounts ?? []),
    [data?.accounts],
  );
  const activeAccountKey = selectedAccountKey ?? data?.selected_key ?? 'default';
  const activeAccount = useMemo(
    () => sortedAccounts.find((acc) => acc.key === activeAccountKey) ?? null,
    [activeAccountKey, sortedAccounts],
  );

  return (
    <div className="flex flex-1 min-h-0 flex-col overflow-hidden bg-bg-primary text-text-primary">
      {/* 页面顶栏 */}
      <div className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-bg-secondary px-4 py-1.5">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onClose}
            aria-label="返回主界面"
            className="rounded-lg p-1.5 hover:bg-bg-hover"
          >
            <ArrowLeft className="h-5 w-5 text-text-secondary" />
          </button>
          <BarChart3 className="h-5 w-5 text-accent" />
          <h1 className="text-base font-semibold text-text-primary">运行统计与渔获日报</h1>
          {liveActive && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-accent/15 px-2 py-0.5 text-[11px] font-medium text-accent">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
              实时同步中
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {sortedAccounts.length > 1 ? (
            <label className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg-primary px-2 py-1 text-xs text-text-secondary">
              <User className="h-3.5 w-3.5 shrink-0 text-accent" />
              <select
                aria-label="切换统计账号"
                value={activeAccountKey}
                onChange={(e) => handleAccountChange(e.target.value)}
                className="bg-transparent text-xs font-medium text-text-primary outline-none"
              >
                {sortedAccounts.map((acc) => (
                  <option key={acc.key} value={acc.key} className="bg-bg-secondary text-text-primary">
                    {formatFishingAccountOption(acc)}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            activeAccount?.uid && (
              <span className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs font-medium text-text-secondary">
                <User className="h-3.5 w-3.5 text-accent" />
                <span>{activeAccount.label}</span>
              </span>
            )
          )}
          <Segmented
            label="统计视图"
            value={activeTab}
            onChange={setActiveTab}
            options={
              [
                ['daily', '渔获日报'],
                ['overview', '累计总览'],
              ] as const
            }
          />
          {activeTab === 'overview' && (
            <button
              type="button"
              onClick={() => void loadStats()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-bg-primary px-2.5 py-1 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-hover"
            >
              <RefreshCw className={clsx('h-3.5 w-3.5', loading && 'animate-spin')} />
              <span>刷新</span>
            </button>
          )}
        </div>
      </div>

      {/* 主滚动区域 */}
      <div className="flex-1 overflow-y-auto p-6">
        {activeTab === 'daily' ? (
          <div className="mx-auto max-w-5xl">
            <FishingReportPanel
              key={activeAccountKey}
              data={data}
              selectedAccountKey={selectedAccountKey}
              loading={loading}
              error={error}
              onRefresh={() => void loadStats()}
              onClear={handleClear}
              clearing={clearing}
            />
          </div>
        ) : (
          <div className="mx-auto max-w-5xl space-y-5">
            {/* 累计里程碑卡片 */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-xl border border-border bg-bg-secondary p-4">
                <div className="flex items-center gap-2 text-xs text-text-muted">
                  <Fish className="h-4 w-4 text-accent" />
                  <span>累计钓获总数</span>
                </div>
                <div className="mt-2 text-2xl font-bold tabular-nums text-text-primary">
                  {totalCatches.toLocaleString('zh-CN')}{' '}
                  <span className="text-sm font-normal text-text-secondary">条</span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-text-muted">
                  <span className={clsx('font-medium', FISH_RARITY_META.gold.textClass)}>
                    金色 {raritySummary.goldCount.toLocaleString('zh-CN')}
                  </span>
                  <span>·</span>
                  <span className={clsx('font-medium', FISH_RARITY_META.purple.textClass)}>
                    紫色 {raritySummary.purpleCount.toLocaleString('zh-CN')}
                  </span>
                  <span>·</span>
                  <span className="font-medium text-fuchsia-700 dark:text-fuchsia-300">
                    焕彩 {totalRadiant.toLocaleString('zh-CN')}
                  </span>
                  {totalGold > 0 && (
                    <>
                      <span>·</span>
                      <span>
                        金边 {totalGold.toLocaleString('zh-CN')}（{goldRate}%）
                      </span>
                    </>
                  )}
                  {totalNew > 0 && (
                    <>
                      <span>·</span>
                      <span>新图鉴 {totalNew}</span>
                    </>
                  )}
                </div>
              </div>

              <div className="rounded-xl border border-border bg-bg-secondary p-4">
                <div className="flex items-center gap-2 text-xs text-text-muted">
                  <Clock className="h-4 w-4 text-accent" />
                  <span>累计垂钓时长与效率</span>
                </div>
                <div className="mt-2 text-2xl font-bold tabular-nums text-text-primary">
                  {formatDuration(totalDuration)}
                </div>
                <div className="mt-1 text-xs text-text-muted">
                  {avgCph > 0
                    ? `平均 ${avgCph} 条/时 · 单轮最佳 ${bestCph > 0 ? `${bestCph} 条/时` : '—'}`
                    : '累计时长随垂钓自动汇总'}
                </div>
              </div>

              <div className="rounded-xl border border-border bg-bg-secondary p-4">
                <div className="flex items-center gap-2 text-xs text-text-muted">
                  <CalendarHeart className="h-4 w-4 text-accent" />
                  <span>相伴与垂钓场次</span>
                </div>
                <div className="mt-2 text-2xl font-bold tabular-nums text-text-primary">
                  {totalSessions.toLocaleString('zh-CN')}{' '}
                  <span className="text-sm font-normal text-text-secondary">次垂钓</span>
                </div>
                <div className="mt-1 text-xs text-text-muted">
                  {activeDays > 0
                    ? `已记录 ${daysWithUser} 天（活跃 ${activeDays} 天）· 综合收竿率 ${catchRate}%`
                    : '开始钓鱼后自动记录里程碑'}
                </div>
              </div>

              <div className="rounded-xl border border-border bg-bg-secondary p-4">
                <div className="flex items-center gap-2 text-xs text-text-muted">
                  <Award className="h-4 w-4 text-accent" />
                  <span>已识别鱼种收藏</span>
                </div>
                <div className="mt-2 text-2xl font-bold tabular-nums text-text-primary">
                  {Object.keys(totals?.fish ?? {}).length}{' '}
                  <span className="text-sm font-normal text-text-secondary">种</span>
                </div>
                <div className="mt-1 text-xs text-text-muted">
                  {namedTotal > 0 ? (
                    <span className="inline-flex flex-wrap items-center gap-x-1.5">
                      <span className={clsx('font-medium', FISH_RARITY_META.gold.textClass)}>
                        金色 {raritySummary.goldSpecies} 种
                      </span>
                      <span>·</span>
                      <span className={clsx('font-medium', FISH_RARITY_META.purple.textClass)}>
                        紫色 {raritySummary.purpleSpecies} 种
                      </span>
                      <span>·</span>
                      <span>已识 {namedTotal.toLocaleString('zh-CN')} 条</span>
                    </span>
                  ) : (
                    '开启鱼名识别后自动汇总全鱼种排行'
                  )}
                </div>
              </div>
            </div>

            {/* 鱼种累计排行榜 */}
            <div className="rounded-xl border border-border bg-bg-secondary p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-text-primary">全周期鱼种排行榜</h2>
                  <p className="mt-0.5 text-xs text-text-muted">
                    统计全部钓鱼模式（含常驻辅助自动提竿）累计识别到的鱼类数量与占比，并高亮紫色与金色品质鱼种。
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
                    <input
                      type="text"
                      value={speciesQuery}
                      onChange={(e) => setSpeciesQuery(e.target.value)}
                      placeholder="搜索鱼名…"
                      className="w-36 rounded-lg border border-border bg-bg-primary py-1 pl-8 pr-2.5 text-xs text-text-primary outline-none focus:border-accent"
                    />
                  </div>
                  <Segmented
                    label="品质筛选"
                    value={speciesRarityFilter}
                    onChange={setSpeciesRarityFilter}
                    options={
                      [
                        ['all', '全部'],
                        ['rare', '紫·金'],
                        ['gold', '金色'],
                        ['purple', '紫色'],
                        ['radiant', '焕彩'],
                      ] as const
                    }
                  />
                  <Segmented
                    label="鱼种排序"
                    value={speciesSort}
                    onChange={setSpeciesSort}
                    options={
                      [
                        ['count', '按数量'],
                        ['rarity', '按品质'],
                        ['recent', '按最近'],
                      ] as const
                    }
                  />
                </div>
              </div>

              {loading && !data ? (
                <div className="py-10 text-center text-sm text-text-muted">正在读取统计数据…</div>
              ) : speciesRows.length === 0 ? (
                <div className="mt-4 rounded-lg border border-dashed border-border bg-bg-primary/40 p-6 text-center text-xs text-text-muted">
                  <Sparkles className="mx-auto mb-2 h-6 w-6 text-text-muted/60" />
                  <p>
                    {speciesQuery || speciesRarityFilter !== 'all'
                      ? '当前搜索或品质筛选条件下暂无匹配的鱼种记录。'
                      : '暂无鱼种统计记录。开始钓鱼后，这里会自动累计每种鱼的钓获数量与最近钓获时间。'}
                  </p>
                </div>
              ) : (
                <div className="mt-4 divide-y divide-border">
                  {speciesRows.map((row, idx) => {
                    const sharePct =
                      namedTotal > 0 ? Math.round((row.count / namedTotal) * 1000) / 10 : 0;
                    const barPct =
                      namedTotal > 0
                        ? Math.min(100, Math.max(3, Math.round((row.count / maxSpeciesCount) * 100)))
                        : 0;
                    const rareMeta = row.rarity !== 'normal' ? FISH_RARITY_META[row.rarity] : null;
                    return (
                      <div key={row.name} className="py-3 first:pt-0 last:pb-0">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                          <div className="flex items-center gap-2">
                            <span className="w-6 text-xs font-semibold tabular-nums text-text-muted">
                              #{idx + 1}
                            </span>
                            <FishRarityBadge rarity={row.rarity} verbose />
                            <span
                              className={clsx(
                                'font-medium',
                                rareMeta ? rareMeta.textClass : 'text-text-primary',
                              )}
                            >
                              {row.name}
                            </span>
                            <RadiantBadge count={row.radiantCount} />
                          </div>
                          <div className="flex items-center gap-4 text-xs tabular-nums text-text-secondary">
                            <span>
                              <strong
                                className={
                                  rareMeta ? rareMeta.countClass : 'font-semibold text-accent'
                                }
                              >
                                {row.count.toLocaleString('zh-CN')}
                              </strong>{' '}
                              条（{sharePct}%）
                            </span>
                            <span className="text-text-muted">
                              最近：{formatDateTime(row.lastCaughtAt)}
                            </span>
                          </div>
                        </div>
                        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-bg-tertiary">
                          <div
                            className={clsx(
                              'h-full rounded-full transition-all',
                              rareMeta ? rareMeta.barClass : 'bg-accent',
                            )}
                            style={{ width: `${barPct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* 分模式效率对比 */}
            <div className="rounded-xl border border-border bg-bg-secondary p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-text-primary">各钓鱼模式统计对比</h2>
                  <p className="mt-0.5 text-xs text-text-muted">
                    对比定点、海岸巡逻、星空街市绕桥与常驻自动提竿的累计渔获、紫金品质产出与单位时间效率。
                  </p>
                </div>
                {totals?.first_recorded_at && (
                  <span className="text-xs text-text-muted">
                    首次记录：{formatDateTime(totals.first_recorded_at)}
                  </span>
                )}
              </div>

              <div className="mt-4 divide-y divide-border rounded-lg border border-border bg-bg-primary px-4">
                {modeRows.map(
                  ({ mode, meta, record, goldQuality, purpleQuality, cph, goldRate: modeGoldRate }) => (
                    <div
                      key={mode}
                      className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className={clsx('rounded px-1.5 py-0.5 text-[11px] font-medium', meta.tone)}>
                            {meta.shortLabel}
                          </span>
                          <span className="font-medium text-text-primary">{meta.label}</span>
                          <span className="rounded-md bg-bg-tertiary px-2 py-0.5 text-xs tabular-nums text-text-secondary">
                            {record.sessions} 次
                          </span>
                        </div>
                        <p className="mt-0.5 text-xs text-text-muted">{meta.desc}</p>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs tabular-nums text-text-secondary">
                        <span>
                          钓获{' '}
                          <strong className="font-semibold text-accent">
                            {record.catches.toLocaleString('zh-CN')}
                          </strong>{' '}
                          条
                        </span>
                        {goldQuality > 0 && (
                          <span className={clsx('font-medium', FISH_RARITY_META.gold.textClass)}>
                            金色 {goldQuality.toLocaleString('zh-CN')}
                          </span>
                        )}
                        {purpleQuality > 0 && (
                          <span className={clsx('font-medium', FISH_RARITY_META.purple.textClass)}>
                            紫色 {purpleQuality.toLocaleString('zh-CN')}
                          </span>
                        )}
                        {(record.radiant_catches ?? 0) > 0 && (
                          <span className="font-medium text-fuchsia-700 dark:text-fuchsia-300">
                            焕彩 {record.radiant_catches!.toLocaleString('zh-CN')}
                          </span>
                        )}
                        {record.gold_catches > 0 && (
                          <span className="font-medium text-amber-700 dark:text-amber-300">
                            金边 {record.gold_catches}（{modeGoldRate}%）
                          </span>
                        )}
                        {cph > 0 && <span>{cph} 条/小时</span>}
                        <span>耗时 {formatDuration(record.duration_secs)}</span>
                        <span className="text-text-muted">
                          最近：{formatDateTime(record.last_run_at)}
                        </span>
                      </div>
                    </div>
                  ),
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
