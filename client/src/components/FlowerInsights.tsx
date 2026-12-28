import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSaveWorkbenchProgress } from '@/hooks/useSaveWorkbenchProgress';
import { FLOWER_RECIPES, getFamilyDef, type BreedingModel, type FlowerPlantCell,
  type GardenEvaluationOptions, type YieldEstimate } from '@/utils/flowerHybrid';
import {
  COMMUNITY_DAILY_CAPS, cappedSharedYield, compactGarden, grades,
  JOURNAL_KEY, loadJournal, summarizeJournal, unlockStages,
  type GardenSnapshot, type Observation,
} from '@/utils/flowerJournal';
import type { FlowerInventory } from '@/utils/flowerBoard';
import { getFlowerDetails } from '@/utils/handbookFlowers';
import { getFlowerDisplayName } from '@/utils/flowerLabels';
import { useFlowerCopy } from './FlowerStock';
import { SelectDropdown } from '@/components/ui/SelectDropdown';

interface Props {
  input: GardenEvaluationOptions & {
    rows: number; cols: number; cells: readonly (FlowerPlantCell | null)[];
    baseRate: number; guestWaterCount: number; npcWaterCount: number;
  };
  estimate: YieldEstimate;
  available: FlowerInventory;
  restore: (garden: GardenSnapshot) => boolean;
}

const field = 'min-w-0 w-full rounded-lg border border-border bg-bg-primary px-2 py-1.5';
const panel = 'mp-surface space-y-3 p-4 text-xs leading-relaxed text-text-secondary';
const heading = 'cursor-pointer text-sm font-semibold text-text-primary';
const action = 'mp-btn mp-btn-sm';
const qty = (raw: string) => Math.max(0, Math.min(9999, Math.trunc(Number(raw) || 0)));

function today() {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

export function FlowerInsights({ input, estimate, available, restore }: Props) {
  const l = useFlowerCopy();
  const { t } = useTranslation();
  const [mode, setMode] = useState('off');
  const [limits, setLimits] = useState<number[]>([...COMMUNITY_DAILY_CAPS]);
  const [used, setUsed] = useState([0, 0, 0, 0]);
  const [watered, setWatered] = useState(true);
  const [history, setHistory] = useState(loadJournal);
  const failed = useSaveWorkbenchProgress(JOURNAL_KEY, history, true, undefined, { load: loadJournal, apply: setHistory });
  const [status, setStatus] = useState('none');
  const [actual, setActual] = useState(['', '', '', '']);
  const [needed, setNeeded] = useState(10);
  const [days, setDays] = useState(7);
  const [area, setArea] = useState(100);
  const [share, setShare] = useState('');
  const [error, setError] = useState(false);
  const summary = useMemo(() => summarizeJournal(history), [history]);
  const stages = useMemo(() => unlockStages(FLOWER_RECIPES, available), [available]);
  const family = input.targetFamily;
  const targets = input.targetColors;
  const grouped = useMemo(() => {
    if (!family || !targets || mode === 'off') return [];
      return grades.flatMap((grade, index) => {
        const qualityEntry = estimate.byQuality![index];
        const hasTargetGrade = targets.some(c => getFlowerDetails(family, c)?.quality === grade);
        if (!hasTargetGrade && (!qualityEntry || qualityEntry.expectedTotal <= 1e-9)) return [];
        return [{ index, grade, qualityEntry }];
      });
  }, [input, estimate, family, targets, mode]);
  if (!family || !targets?.length) return null;
  const garden: GardenSnapshot = { family, rows: input.rows, cols: input.cols,
    cells: input.cells.map(c => c?.color ?? null), obstacles: Array.from(input.obstacles ?? input.cells.map(() => false)),
    boundaryMode: input.boundaryMode ?? 'walled', targets: [...targets], trialRoute: input.trialRoute };
  const bonus = input.guestWaterCount > 0 || input.npcWaterCount > 0;
  const size = input.rows * input.cols;
  const copies = days && estimate.expectedTargetYield ? Math.ceil(needed / days / estimate.expectedTargetYield) : 0;
  const peak = summary.days.reduce((max, [, n]) => Math.max(max, n), 1);
  const compact = compactGarden(garden);
  const requirement = new Map<string, number>();
  input.cells.forEach((c, i) => {
    if (!c || input.obstacles?.[i]) return;
    const name = getFlowerDisplayName(c.family, c.color);
    requirement.set(name, (requirement.get(name) ?? 0) + copies);
  });
  const restoreText = (raw: string) => {
    try { setError(!restore(JSON.parse(raw))); } catch { setError(true); }
  };
  const renderGrade = (i: number) => t('handbook.labels.' + grades[i]);
  const formatModelTag = (m?: BreedingModel) =>
    m === 'm3' ? 'M3' : m === 'm1' ? 'M1' : '—';
  const formatRatePct = (rate: number) => `${Number((rate * 100).toFixed(1))}%`;
  return <>
    <details className={panel}>
      <summary className={heading}>{l('daily_cap_simulation')}</summary>
      <p>{l('8_is_a_model_assumption_guest_and_npc_bonuses_add_before_multiplying_the_base_rate_above_values_remain_uncapped')}</p>
      <SelectDropdown
        ariaLabel={l('caps')}
        value={mode}
        onChange={setMode}
        align="start"
        className="w-full"
        triggerClassName="mp-control-sm"
        options={[
          { value: 'off', label: l('uncapped_default') },
          { value: 'community', label: l('taptap_assumption_blue_10_purple_8_gold_6') },
          { value: 'custom', label: l('custom_per_quality') },
        ]}
      />
      {mode !== 'off' && <>
        <p>{l('same_quality_targets_share_a_cap_without_color_priority_enter_usage_elsewhere_presets_are_disputed_see_1037')}</p>
        {grouped.map(({ index, grade, qualityEntry }) => {
          const cap = mode === 'community' ? COMMUNITY_DAILY_CAPS[index] : limits[index];
            const result = cappedSharedYield(qualityEntry.pmfTotal, qualityEntry.targetMassByTotal, cap, used[index]);
            return <div key={grade} className="space-y-2 rounded-xl bg-bg-tertiary p-3">
              <div className="grid grid-cols-2 gap-2">
                <label>{renderGrade(index)} · {l('cap')}<input className={field} type="number" min={0}
                  disabled={mode === 'community'} value={cap} onChange={e => setLimits(limits.map((n, i) => i === index ? qty(e.target.value) : n))} /></label>
                <label>{l('used_elsewhere')}<input className={field} type="number" min={0}
                  value={used[index]} onChange={e => setUsed(used.map((n, i) => i === index ? qty(e.target.value) : n))} /></label>
              </div>
              {qualityEntry.expectedTarget > 1e-9 && (
                <p className="text-text-primary tabular-nums">
                  {t('flowerWorkbench.sharedCapTargetSummary', {
                    uncapped: qualityEntry.expectedTarget.toFixed(2),
                    capped: result.cappedTarget.toFixed(2),
                  })}
                </p>
              )}
              <p className="tabular-nums">
                {t('flowerWorkbench.sharedCapTierSummary', {
                  clones: qualityEntry.expectedClone.toFixed(2),
                  uncapped: qualityEntry.expectedTotal.toFixed(2),
                  capped: result.cappedTotal.toFixed(2),
                  hit: (100 * result.hit).toFixed(1),
                })}
              </p>
            </div>;
        })}
        <p className="text-caption text-text-secondary">{t('flowerWorkbench.sharedCapEstNote')}</p>
      </>}
    </details>
    <details className={panel}>
      <summary className={heading}>{l('local_observations_and_forecast_error')} · {history.length}</summary>
      <p>{l('optional_local_log_enter_new_target_flowers_including_explicit_zeros_missing_failed_and_contaminated_observations_are_excluded')}</p>
      <form className="space-y-2" onSubmit={e => {
        e.preventDefault();
        const values = new FormData(e.currentTarget);
        const row: Observation = { day: String(values.get('day')), version: String(values.get('version')),
          stage: String(values.get('stage')), weather: String(values.get('weather')), watered: bonus || watered,
          guest: input.guestWaterCount, npc: input.npcWaterCount, rate: input.baseRate, model: input.breedingModel,
          id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`,
          garden, predicted: estimate.expectedTargetYield, actual: status === 'failed' ? null : actual.map(Number),
          byproducts: Number(values.get('other')), interference: values.has('interference') };
        if (status === 'none') return;
        setHistory([row, ...history]);
        setStatus('none');
        setActual(['', '', '', '']);
        e.currentTarget.reset();
      }}>
        <div className="grid grid-cols-2 gap-2">
          <label>{l('date')}<input required className={field} name="day" type="date" defaultValue={today()} /></label>
          <label>{l('game_version')}<input className={field} name="version" maxLength={40} /></label>
          <label>{l('growth_stage')}<input className={field} name="stage" maxLength={40} /></label>
          <label>{l('weather_rain_snow')}<input className={field} name="weather" maxLength={40} /></label>
        </div>
        <label className="mr-4"><input type="checkbox" checked={bonus || watered} disabled={bonus} onChange={e => setWatered(e.target.checked)} /> {l('watered')}</label>
        <label><input type="checkbox" name="interference" /> {l('other_plot_interference')}</label>
        <SelectDropdown
          ariaLabel={l('status')}
          value={status}
          onChange={setStatus}
          align="start"
          className="w-full"
          triggerClassName="mp-control-sm"
          options={[
            { value: 'none', label: l('not_recorded') },
            { value: 'actual', label: l('observed') },
            { value: 'failed', label: l('scan_failed') },
          ]}
        />
        {status === 'actual' && <div className="grid grid-cols-3 gap-2">
          {grades.map((key, i) => <label key={key}>{renderGrade(i)}<input type="number" min={0} max={9999} required className={field}
            value={actual[i]} onChange={e => setActual(actual.map((n, j) => i === j ? e.target.value : n))} /></label>)}
          <label>{l('byproducts')}<input type="number" name="other" required min={0} max={9999} defaultValue={0} className={field} /></label>
        </div>}
        <button type="submit" disabled={status === 'none'} className={action}>{l('save_observation')}</button>
      </form>
      {failed && <p role="alert">{l('local_save_failed_check_storage')}</p>}
      {summary.days.length > 0 && <>
        <p>{summary.totals.map((n, i) => renderGrade(i)+' '+n).join(' · ')}</p>
        {summary.days.slice(-14).map(([day, count]) => <div className="flex items-center gap-2" key={day}>
          {day}<progress className="min-w-0 flex-1 accent-accent" value={count} max={peak} />{count}</div>)}
        {summary.groups.map(({ garden: g, model, n, delta }, i) => <p key={i}>#{i+1} [{formatModelTag(model)}] {g.rows}×{g.cols} {g.targets.map(c => getFlowerDisplayName(g.family, c)).join('/')}
          {' · n='}{n} · {l('mean_actual_forecast')} {(delta/n).toFixed(2)}</p>)}
      </>}
      <div className="max-h-56 space-y-2 overflow-auto">
        {history.map((r, i) => <details key={r.id ?? `legacy-${i}`} className="rounded-lg bg-bg-tertiary p-2">
          <summary className="cursor-pointer">{r.day} · {formatModelTag(r.model)} · {r.garden.rows}×{r.garden.cols} · {r.actual ? r.actual.reduce((a,b)=>a+b,0) : l('scan_failed')}
            {r.interference && l('interference')}</summary>
          <p>{r.version} · {r.stage} · {r.weather} · {r.watered ? l('watered') : l('dry')} ({r.guest} + {r.npc}) · {formatModelTag(r.model)} · {formatRatePct(r.rate)}</p>
          <p>{l('forecast')} {r.predicted.toFixed(2)} · {r.actual?.map((n,j)=>renderGrade(j)+' '+n).join(' / ')} · {l('byproducts')} {r.actual ? r.byproducts : '—'}</p>
          <button className={action} type="button" onClick={() => restoreText(JSON.stringify(r.garden))}>{l('load_layout')}</button>
          <button className={action} type="button" onClick={() => { if (window.confirm(l('delete_observation'))) setHistory(history.filter((_,j) => i !== j)); }}>{l('delete')}</button>
        </details>)}
      </div>
    </details>
    <details className={panel}>
      <summary className={heading}>{l('goal_planning_catalog_and_sharing')}</summary>
      <div className="grid grid-cols-3 gap-2">{[needed, days, area].map((n, i) => <label key={i}>
        {[l('goal'),l('days'),l('area')][i]}
        <input className={field} type="number" min={1} value={n || ''} onChange={e => [setNeeded,setDays,setArea][i](qty(e.target.value))} /></label>)}</div>
      <p>{l('independent_uncapped_repeats_not_guaranteed_leave_extra_space_for_open_edges')}</p>
      {copies > 0 ? <p>{copies} × {size} = {copies*size} {l('cells')} · {copies*size > area ? l('insufficient_space') : l('fits')}
        {' · '}{[...requirement].map(([name,n])=>name+' ×'+n).join(' / ')}</p> : <p>{l('enter_a_positive_goal_days_and_yield')}</p>}
      <p>{l('from_available_stock_retain_parents_and_grow_two_of_each_result_per_stage_unlisted_targets_need_parents_or_recipes')}</p>
      {stages.map((stage, i) => <p key={i}>{i+1} · {stage.map(r => getFlowerDisplayName(r.family,r.result)).join(' / ')}</p>)}
      {(getFamilyDef(family).category === 'seasonal' || stages.flat().some(r => getFamilyDef(r.family).category === 'seasonal')) &&
        <p className="text-warning">{l('seasonal_winter_adonis_check_winter_seed_availability')}</p>}
      {compact.rows * compact.cols < size && <button type="button" className={action}
        onClick={() => setError(!restore(compact))}>{l('trim_empty_borders')} → {compact.rows}×{compact.cols}</button>}
      <button type="button" className={action} onClick={() => setShare(JSON.stringify(garden))}>{l('export_layout')}</button>
      <textarea className={field} aria-label={l('layout_json')} maxLength={100000} value={share} onChange={e => setShare(e.target.value)} onFocus={e => e.currentTarget.select()} />
      <button type="button" className={action} disabled={!share} onClick={() => restoreText(share)}>{l('load_manual_layout')}</button>
    </details>
    {error && <p role="alert">{l('invalid_plan_manual_layouts_require_3_32_rows_and_columns')}</p>}
  </>;
}
