import clsx from 'clsx';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useFlowerSolver } from '@/hooks/useFlowerSolver';
import { useSaveWorkbenchProgress } from '@/hooks/useSaveWorkbenchProgress';
import type { SolveMultiRecipeParams } from '@/utils/flowerHybrid';
import { getColorName } from '@/utils/flowerLabels';
import type { FlowerMinimums } from '@/utils/flowerCandidates';
import { inspectFlowerLayout } from '@/utils/flowerSolver';
import {
  FLOWER_SECONDS_KEY, MAX_FLOWER_SECONDS, MIN_FLOWER_SECONDS, flowerSeconds, loadFlowerSeconds,
} from '@/utils/flowerTimeBudget';
import { ColorChip } from './FlowerColorChip';

export function useFlowerOptimization(params: SolveMultiRecipeParams, manual: boolean, open: boolean) {
  const [seconds, setSeconds] = useState(loadFlowerSeconds);
  const saveFailed = useSaveWorkbenchProgress(FLOWER_SECONDS_KEY, seconds, open, String, {
    load: loadFlowerSeconds, apply: setSeconds,
  });
  // 下限是本次试算的约束。按配方区分同名花色和备选路线，跳过缺亲本的配方。
  const [limits, setLimits] = useState<Record<string, number>>({});
  const minimums = useMemo(() => {
    const selected: FlowerMinimums = {};
    for (const { id, result } of params.recipes) {
      if (limits[id] > 0) selected[result] = limits[id];
    }
    return selected;
  }, [params.recipes, limits]);
  const solver = useFlowerSolver(params, manual, { seconds, minimums });
  const { layout, previous, computing, optimizing, outcome } = solver;
  const ready = !manual && params.recipes.length > 0 && (!computing || optimizing);
  // 使用和搜索相同的逐色解析期望，避免读到延迟渲染的产量分布或把显示精度带入下限。
  const current = useMemo(() => ready ? inspectFlowerLayout(params, layout) : null, [ready, params, layout]);
  const before = useMemo(() => previous && outcome === 'applied' ? inspectFlowerLayout(params, previous) : null,
    [params, previous, outcome]);
  const unmet = current && !solver.unavailable && params.recipes.some(({ result }, i) =>
    current.expected[i] + 1e-10 < (minimums[result] ?? 0));
  // 设置区跟随显示中的配方和期望值，不订阅搜索轮次、证明和续算状态。
  const settings = useMemo(() => ({
    seconds, setSeconds, current, params: solver.params, minimums, unavailable: solver.unavailable,
    setMinimum(id: string, value: number) {
      const next = Number.isFinite(value) && value > 0 ? value : 0;
      setLimits(prev => (prev[id] ?? 0) === next ? prev : { ...prev, [id]: next });
    },
  }), [seconds, current, solver.params, minimums, solver.unavailable]);
  return { ...solver, seconds, saveFailed, minimums, current, before, unmet, settings };
}

type Optimization = ReturnType<typeof useFlowerOptimization>;

const field = 'mp-field rounded-md border border-border bg-bg-secondary px-2 py-1 text-right text-xs font-semibold tabular-nums text-text-primary';

function MinimumInput({ label, value, expected, onChange }: {
  label: string; value?: number; expected: number; onChange: (next: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input type="number" min={0} step="any" placeholder="—" aria-label={label}
      className={clsx(field, 'w-24', value && expected + 1e-10 < value && 'border-warning')}
      value={draft ?? (value ? Number(value.toPrecision(7)) : '')}
      onChange={e => { setDraft(e.target.value); onChange(Number(e.target.value)); }}
      onBlur={() => setDraft(null)}
      onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
  );
}

export function FlowerOptimizationSettings({
  seconds, setSeconds, current, params, minimums, setMinimum, unavailable,
}: Optimization['settings']) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <>
      <div className="space-y-1">
        <label className="flex items-center justify-between gap-2 text-xs font-medium text-text-secondary">
          {t('flowerWorkbench.deep.limit')}
          <input type="number" min={MIN_FLOWER_SECONDS} max={MAX_FLOWER_SECONDS} step={1}
            className={clsx(field, 'w-16')} value={draft ?? seconds}
            aria-label={t('flowerWorkbench.deep.limit')}
            onChange={e => {
              setDraft(e.target.value);
              const next = Number(e.target.value);
              if (next === flowerSeconds(next)) setSeconds(next);
            }}
            onBlur={e => {
              const raw = e.target.value.trim();
              if (raw !== '') {
                const parsed = Number(raw);
                if (Number.isFinite(parsed)) {
                  setSeconds(Math.min(MAX_FLOWER_SECONDS, Math.max(MIN_FLOWER_SECONDS, Math.round(parsed))));
                }
              }
              setDraft(null);
            }}
            onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
        </label>
        <p className="text-caption text-text-secondary">
          {t('flowerWorkbench.deep.limitHint', { min: MIN_FLOWER_SECONDS, max: MAX_FLOWER_SECONDS })}
        </p>
      </div>
      {current && !unavailable && (
        <fieldset className="min-w-0 space-y-1.5 text-xs">
          <legend className="font-semibold text-text-primary">{t('flowerWorkbench.deep.minimum')}</legend>
          <p className="text-caption leading-relaxed text-text-secondary">{t('flowerWorkbench.deep.minimumHint')}</p>
          {params.recipes.map(({ id, family, result }, i) => {
            const minimum = minimums[result];
            const expected = current.expected[i];
            const name = getColorName(family, result);
            const useCurrent = t('flowerWorkbench.deep.useCurrent', { value: expected.toFixed(4) });
            return (
              <div key={id} className="flex flex-wrap items-center justify-end gap-1.5">
                <ColorChip family={family} color={result} size="sm" className="me-auto" />
                <MinimumInput label={`${name} ${t('flowerWorkbench.deep.minimum')}`}
                  value={minimum} expected={expected} onChange={next => setMinimum(id, next)} />
                <button type="button" disabled={expected <= 0}
                  aria-label={`${name} ${useCurrent}`}
                  className="mp-btn mp-btn-sm tabular-nums" onClick={() => setMinimum(id, expected)}>
                  {useCurrent}
                </button>
              </div>
            );
          })}
        </fieldset>
      )}
    </>
  );
}

// 仅计时组件重绘。时间上限在这次启动时固定，进度不表示已搜索空间的百分比。
function Elapsed({ seconds }: { seconds: number }) {
  const { t } = useTranslation();
  const [limit] = useState(seconds);
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const start = performance.now();
    const timer = setInterval(() => setElapsed((performance.now() - start) / 1000), 200);
    return () => clearInterval(timer);
  }, []);
  return (
    <span className="ms-2 tabular-nums" role="timer" aria-live="off">
      {t('flowerWorkbench.deep.elapsed', { elapsed: elapsed.toFixed(1), limit })}
    </span>
  );
}

function Change({
  from, to, expected = false, digits: fixedDigits, warnDrop = true,
}: { from: number; to: number; expected?: boolean; digits?: number; warnDrop?: boolean }) {
  const digits = fixedDigits ?? (expected ? (Math.abs(from - to) < 0.0001 && Math.abs(from - to) > 1e-10 ? 7 : 4) : 0);
  return (
    <td className="whitespace-nowrap py-1 ps-2 text-end tabular-nums">
      <span className="text-text-secondary">{from.toFixed(digits)} → </span>
      <strong className={clsx(warnDrop && to < from - 1e-10 && 'text-warning', to > from + 1e-10 && 'text-accent')}>
        {to.toFixed(digits)}
      </strong>
    </td>
  );
}

export function FlowerOptimizationStatus({ solver, needed }: { solver: Optimization; needed: number }) {
  const { t } = useTranslation();
  const { progress, computing, optimizing, unavailable, outcome, current, before, params, unmet, minimums } = solver;
  const protection = !computing && Object.keys(minimums).length ? progress?.protection : undefined;
  // 原阵可以达到期望下限，但不符合从深度求解基线提取的额外保护条件。
  // 此时不可行证明只涉及可自动替换的新阵，不能把原阵标为未达标。
  const keptOriginal = protection?.keepOriginal && !progress?.feasible;
  const originalScore = (before ?? current)?.score;
  const warning = needed > 0 || outcome === 'timeout' ||
    (!keptOriginal && (unmet || (!optimizing && progress?.feasible === false)));
  const status = () => {
    if (needed) return t('flowerWorkbench.autoBudgetTooSmall', { count: needed });
    if (optimizing) return progress?.phase === 'exact' ? t('flowerWorkbench.deep.exact') : t('flowerWorkbench.optimizingLayout');
    if (computing) return t('flowerWorkbench.computingLayout');
    if (unavailable) return t('flowerWorkbench.optimizationUnavailable');
    if (keptOriginal) return t(progress?.proof === 'infeasible'
      ? 'flowerWorkbench.deep.noReplacement' : 'flowerWorkbench.deep.noReplacementYet');
    if (progress?.proof === 'infeasible') return t('flowerWorkbench.deep.infeasible');
    if (outcome === 'timeout' || (progress && !progress.baselineReady && !progress.proof)) {
      return t('flowerWorkbench.optimizationTimeout');
    }
    if (progress && !progress.feasible) return t('flowerWorkbench.deep.unmet');
    if (outcome === 'applied') return t('flowerWorkbench.optimizationApplied');
    if (outcome === 'kept') return t('flowerWorkbench.optimizationKept');
  };
  return (
    <>
      <p role="status" className={clsx('text-xs empty:hidden', warning ? 'text-warning' : 'text-text-secondary')}>
        {[
          !optimizing && progress?.timedOut && progress.baselineReady && outcome !== 'timeout' && t('flowerWorkbench.deep.timeUp'),
          status(),
          unmet && !keptOriginal && !needed && (!progress || optimizing || !progress.baselineReady) && t('flowerWorkbench.deep.reference'),
          !optimizing && progress?.proof === 'optimal' && t('flowerWorkbench.deep.optimal'),
          progress && progress.rounds > 0 && t('flowerWorkbench.deep.rounds', { count: progress.rounds }),
        ].filter(Boolean).join(' · ')}
        {optimizing && <Elapsed seconds={solver.seconds} />}
      </p>
      {protection && (
        <div className="space-y-0.5 rounded-lg bg-bg-secondary px-3 py-2 text-caption leading-relaxed text-text-secondary tabular-nums">
          <p className="flex flex-wrap items-baseline gap-x-2">
            <strong className="text-text-primary">{t('flowerWorkbench.deep.protection')}</strong>
            <span>{t('flowerWorkbench.deep.checks')}</span>
            {params.recipes.map(({ id, family, result }, i) => (
              <span key={id} className="whitespace-nowrap">{getColorName(family, result)} ≥ {protection.checks[i]}</span>
            ))}
          </p>
          <p className="flex flex-wrap gap-x-2">
            <span>{t('flowerWorkbench.deep.caps', {
              blocked: protection.blocked, isolated: protection.isolated, byproducts: protection.byproducts,
            })}</span>
            {protection.keepOriginal && originalScore && (
              <span className="whitespace-nowrap">
                {params.objective === 'max_judgments'
                  ? originalScore.effectiveAttempts !== undefined
                    ? `${t('flowerWorkbench.effectiveAttemptsLabel')} ≥ ${originalScore.effectiveAttempts.toFixed(2)}`
                    : `${t('flowerWorkbench.targetJudgments')} ≥ ${originalScore.targetJudgments}`
                  : `${t('flowerWorkbench.deep.daily')} ≥ ${originalScore.expectedYield.toFixed(4)}`}
              </span>
            )}
          </p>
        </div>
      )}
      {current && before && (
        <div className="overflow-x-auto rounded-lg border border-border bg-bg-secondary px-3 py-2">
          <table className="w-full text-xs text-text-primary">
            <thead className="text-end text-text-secondary">
              <tr>
                <th className="text-start">{t('flowerWorkbench.deep.comparison')}</th>
                <th className={clsx('text-end', params.objective === 'max_judgments' && 'text-accent')}>
                  {t('flowerWorkbench.effectiveAttemptsLabel')}
                </th>
                <th className={clsx('text-end', params.objective === 'max_expected' && 'text-accent')}>
                  {t('flowerWorkbench.deep.daily')}
                </th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th className="text-start">{t('flowerWorkbench.deep.total')}</th>
                {before.score.effectiveAttempts !== undefined && current.score.effectiveAttempts !== undefined ? (
                  <Change from={before.score.effectiveAttempts} to={current.score.effectiveAttempts} digits={2} />
                ) : (
                  <Change from={before.score.targetJudgments} to={current.score.targetJudgments} />
                )}
                <Change from={before.score.expectedYield} to={current.score.expectedYield} expected />
              </tr>
              {params.recipes.length > 1 && params.recipes.map(({ id, family, result }, i) => (
                <tr key={id} className="border-t border-border/60">
                  <th className="py-1 text-start"><ColorChip family={family} color={result} size="sm" /></th>
                  <Change from={before.checks[i]} to={current.checks[i]} warnDrop={false} />
                  <Change from={before.expected[i]} to={current.expected[i]} expected />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
