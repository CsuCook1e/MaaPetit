import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FlowerWorkbenchModal } from '@/components/FlowerWorkbenchModal';
import i18n from '@/i18n';
import { FLOWER_INVENTORY_KEY } from '@/utils/flowerBoard';
import { defaultFlowerPlan, FLOWER_PLAN_KEY } from '@/utils/flowerPlan';
import * as gardenView from '@/utils/flowerGardenView';
import * as hybrid from '@/utils/flowerHybrid';
import * as journal from '@/utils/flowerJournal';
import { getColorName } from '@/utils/flowerLabels';
import { inspectFlowerLayout } from '@/utils/flowerSolver';
import { FLOWER_SECONDS_KEY } from '@/utils/flowerTimeBudget';
import type { FlowerReply, FlowerRequest } from '@/workers/flowerSolver.worker';
import { makeWorkbenchDom, WorkbenchElement, WorkbenchEvent } from './stubs/workbenchDom';

// The DOM fixture has no geometry for the recipe graph.
vi.mock('@/components/FlowerBreedingChart', () => ({ FlowerBreedingChart: () => null }));

let root: Root;
let dom: ReturnType<typeof makeWorkbenchDom>;
let worker: TestWorker;
const previousLanguage = i18n.language;

class TestWorker {
  onmessage!: (message: { data: FlowerReply }) => void;
  onerror!: () => void;
  postMessage = vi.fn<(request: FlowerRequest) => void>();
  terminate = vi.fn();
  constructor() { worker = this; }
  get last() { return this.postMessage.mock.lastCall![0]; }
  send(data: FlowerReply) { act(() => this.onmessage({ data })); }
}

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  vi.useFakeTimers();
  const plan = { ...defaultFlowerPlan(), simFamily: 'winter_adonis', activeTargets: ['cream', 'blush'],
    spaceMode: 'custom', customRows: 4, customCols: 5, customObstacles: Array(20).fill(false) };
  const stock = { 'winter_adonis:orange': 3, 'winter_adonis:red': 2, 'winter_adonis:white': 5 };
  const values = new Map([[FLOWER_PLAN_KEY, JSON.stringify({ plan, showSimulator: true })],
    [FLOWER_INVENTORY_KEY, JSON.stringify(stock)]]);
  vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key) ?? null, setItem: values.set.bind(values) });
  vi.stubGlobal('Worker', TestWorker);
  dom = makeWorkbenchDom();
  Object.assign(dom.document.defaultView, { clearTimeout, setTimeout });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('window', dom.document.defaultView);
  vi.stubGlobal('HTMLElement', WorkbenchElement);
  vi.stubGlobal('requestAnimationFrame', dom.scheduleFrame);
  vi.stubGlobal('cancelAnimationFrame', dom.cancelFrame);
  const { createRoot } = await import('react-dom/client');
  root = createRoot(dom.document.body.appendChild(dom.document.createElement('div')) as unknown as HTMLElement);
  await act(async () => root.render(createElement(FlowerWorkbenchModal, { open: true, onClose: vi.fn(), variant: 'page' })));
  sendQuickLayout();
});

function sendQuickLayout() {
  act(() => vi.advanceTimersByTime(75));
  const { id, inputKey, params } = worker.last;
  expect(worker.last.mode).toBe('quick');
  // The two outer parents at indices 1 and 11 have equal check counts but different landing competition.
  const colors = { o: 'orange', w: 'white', r: 'red' } as const;
  const cells = [...'.ow..wowr..rwow.....'].map(c => c === '.' ? null
    : { family: params.family, color: colors[c as keyof typeof colors] });
  const layout = { rows: 4, cols: 5, cells, boundaryMode: params.boundaryMode,
    obstacles: Array(20).fill(false), ...hybrid.summarizeFlowerLayout(params, cells) };
  worker.send({ id, inputKey, sequence: 1, kind: 'quick', layout });
}

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await i18n.changeLanguage(previousLanguage);
});

const button = (key: string) => dom.document.body.elements('button')
  .find(el => el.textContent.trim() === i18n.t(`flowerWorkbench.${key}`));
const inputs = (key: string) => dom.document.body.elements('input')
  .filter(el => el.getAttribute('aria-label')?.endsWith(i18n.t(`flowerWorkbench.deep.${key}`)));

function visitRecipesAndReturn() {
  act(() => button('tabRecipes')!.click());
  act(() => button('tabSimulator')!.click());
}

async function reopenPage() {
  for (const open of [false, true]) {
    await act(async () => root.render(createElement(FlowerWorkbenchModal, { open, onClose: vi.fn(), variant: 'page' })));
  }
}

it('keeps the exact selected yield and ignores time edits and garden view changes while solving', () => {
  const time = inputs('limit')[0];
  expect(time.value).toBe('5');
  act(() => time.input('30'));
  expect(localStorage.getItem(FLOWER_SECONDS_KEY)).toBe('30');
  const keep = dom.document.body.elements('button').find(el => el.textContent.startsWith('保留 '));
  act(() => keep!.click());
  act(() => inputs('minimum')[1].input('0.25'));
  act(() => button('optimizeLayout')!.click());
  const job = worker.last;
  if (job.mode !== 'deep') throw new Error('Expected manual optimization');
  const { expected } = inspectFlowerLayout(job.params, job.baseline);
  expect(expected[0]).not.toEqual(Number(expected[0].toFixed(4)));
  expect(job.minimums).toEqual({ cream: expected[0], blush: 0.25 });
  expect(job.timeBudgetMs).toBe(30000);
  for (const view of ['gardenHeat', 'gardenText', 'gardenFlowers']) act(() => button(view)!.click());
  act(() => time.input('1'));
  act(() => vi.advanceTimersByTime(5100));
  expect(worker.postMessage).toHaveBeenCalledTimes(2);
  expect(worker.terminate).not.toHaveBeenCalled();
  expect(dom.document.body.textContent).toContain(i18n.t('flowerWorkbench.deep.elapsed', { elapsed: '5.0', limit: 30 }));
  expect(button('cancelOptimization')).toBeDefined();
  act(() => button('cancelOptimization')!.click());
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it('distinguishes a shortfall from proven infeasibility and removes stale proof when a minimum changes', () => {
  const minimum = inputs('minimum')[0];
  act(() => minimum.input('999'));
  expect(dom.document.body.textContent).toContain(i18n.t('flowerWorkbench.deep.reference'));
  act(() => button('optimizeLayout')!.click());
  const job = worker.last;
  if (job.mode !== 'deep') throw new Error('Expected manual optimization');
  const protection = { checks: [20, 14], blocked: 0, isolated: 0, byproducts: 0, keepOriginal: false };
  const progress = { phase: 'exact', rounds: 0, feasible: false, baselineReady: true, timedOut: false, protection } as const;
  worker.send({ id: job.id, inputKey: job.inputKey, sequence: 1, kind: 'progress', progress: { ...progress, proof: null } });
  expect(dom.document.body.textContent).toContain(i18n.t('flowerWorkbench.deep.exact'));
  expect(dom.document.body.textContent).not.toContain(i18n.t('flowerWorkbench.deep.infeasible'));
  expect(dom.document.body.textContent).not.toContain(i18n.t('flowerWorkbench.deep.protection'));
  worker.send({ id: job.id, inputKey: job.inputKey, sequence: 2, kind: 'complete',
    result: { layout: job.baseline, progress: { ...progress, proof: 'infeasible' } } });
  expect(dom.document.body.textContent).toContain(i18n.t('flowerWorkbench.deep.infeasible'));
  expect(dom.document.body.textContent).toContain(i18n.t('flowerWorkbench.deep.protection'));
  expect(button('optimizeLayout')).toBeUndefined();
  act(() => minimum.input(''));
  expect(dom.document.body.textContent).not.toContain(i18n.t('flowerWorkbench.deep.infeasible'));
  expect(dom.document.body.textContent).not.toContain(i18n.t('flowerWorkbench.deep.protection'));
  expect(button('optimizeLayout')).toBeDefined();
  act(() => button('optimizeLayout')!.click());
  act(() => button('cancelOptimization')!.click());
  act(() => minimum.input('999'));
  expect(dom.document.body.textContent).toContain(i18n.t('flowerWorkbench.deep.infeasible'));
  expect(dom.document.body.textContent).toContain(i18n.t('flowerWorkbench.deep.protection'));
  expect(button('optimizeLayout')).toBeUndefined();
});

it.each([null, 'infeasible'] as const)('keeps a layout meeting the yield floor when replacements fail extra safeguards (%s)', proof => {
  act(() => inputs('minimum')[0].input('0.33'));
  act(() => button('optimizeLayout')!.click());
  const job = worker.last;
  if (job.mode !== 'deep') throw new Error('Expected manual optimization');
  const protection = { checks: [22, 14], blocked: 1, isolated: 0, byproducts: 2, keepOriginal: true };
  const progress = { phase: 'exact', rounds: 0, feasible: false, baselineReady: true, timedOut: !proof, protection, proof } as const;
  worker.send({ id: job.id, inputKey: job.inputKey, sequence: 1, kind: 'complete', result: { layout: job.baseline, progress } });
  const text = dom.document.body.textContent;
  expect(text).toContain(i18n.t(proof ? 'flowerWorkbench.deep.noReplacement' : 'flowerWorkbench.deep.noReplacementYet'));
  for (const key of ['infeasible', 'unmet', 'reference', 'optimal']) {
    expect(text).not.toContain(i18n.t(`flowerWorkbench.deep.${key}`));
  }
  expect(text).toContain(`${getColorName('winter_adonis', 'cream')} ≥ 22`);
  expect(text).toContain(`${getColorName('winter_adonis', 'blush')} ≥ 14`);
  expect(text).toContain(i18n.t('flowerWorkbench.deep.caps', { blocked: 1, isolated: 0, byproducts: 2 }));
  expect(text).toContain(`${i18n.t('flowerWorkbench.deep.daily')} ≥ 0.5635`);
});

function improvedReply() {
  const job = worker.last;
  if (job.mode !== 'deep') throw new Error('Expected manual optimization');
  const { id, inputKey, baseline } = job;
  const cells = baseline.cells.slice();
  [cells[1], cells[11]] = [cells[11], cells[1]];
  const layout = { ...baseline, cells };
  const protection = { checks: [20, 14], blocked: 0, isolated: 0, byproducts: 0, keepOriginal: false };
  const progress = { phase: 'search', rounds: 8, feasible: true, baselineReady: true, timedOut: true, protection, proof: null } as const;
  const resume = {
    key: inputKey, baseline, layoutKey: 'mock', rounds: 8, nextSeed: 8,
    peak: inspectFlowerLayout(job.params, layout).score.expectedYield, seeds: [],
  };
  return { id, inputKey, sequence: 1, kind: 'complete', result: { layout, progress, resume } } satisfies FlowerReply;
}

function changeNumber(label: string, value: number) {
  const input = dom.document.body.elements('input').find(el => el.getAttribute('aria-label') === label)!;
  // The stock ledger reads valueAsNumber, which the DOM fixture does not implement.
  Object.defineProperty(input, 'valueAsNumber', { configurable: true, value });
  act(() => input.input(String(value)));
}

it('discards a continuation when strict mode changes and disables the journal during each search', () => {
  const journal = () => dom.document.body.elements('fieldset').find(el => el.elements('textarea').length)!;
  const quick = worker.last;
  expect(quick.params.strictNoByproduct).toBe(false);
  act(() => inputs('minimum')[0].input('1.39'));
  act(() => button('optimizeLayout')!.click());
  const reviewed = improvedReply();
  worker.send(reviewed);
  expect(journal().matches(':disabled')).toBe(false);
  act(() => button('deep.resume')!.click());
  const running = worker;
  const late = improvedReply();
  expect(running.last).toMatchObject({ params: { strictNoByproduct: false }, resume: reviewed.result.resume });
  expect(journal().matches(':disabled')).toBe(true);

  const strict = dom.document.body.elements('label')
    .find(el => el.textContent.includes(i18n.t('flowerWorkbench.strictNoByproductLabel')))!.elements('input')[0];
  // The DOM fixture does not toggle checkboxes before dispatching a click.
  act(() => { Object.assign(strict, { checked: true }); strict.click(); });
  expect(running.terminate).toHaveBeenCalledOnce();
  expect(journal().matches(':disabled')).toBe(true);
  sendQuickLayout();
  expect(worker.last.params.strictNoByproduct).toBe(true);
  expect(worker.last.inputKey).not.toBe(quick.inputKey);
  expect(journal().matches(':disabled')).toBe(false);
  expect(button('deep.resume')).toBeUndefined();

  act(() => button('optimizeLayout')!.click());
  expect(worker.last).toMatchObject({
    mode: 'deep', params: { strictNoByproduct: true }, minimums: { cream: 1.39 }, resume: undefined,
    baseline: reviewed.result.resume.baseline,
  });
  expect(worker.last.inputKey).not.toBe(late.inputKey);
  running.send(late);
  expect(button('cancelOptimization')).toBeDefined();
  expect(journal().matches(':disabled')).toBe(true);
});

it('updates search rounds without rebuilding grid labels, route details or the yield distribution', () => {
  const labels = vi.spyOn(gardenView, 'columnLabel');
  const needs = vi.spyOn(journal, 'parentNeeds');
  const distribution = vi.spyOn(hybrid, 'estimateYieldDistribution');
  try {
    act(() => button('optimizeLayout')!.click());
    const { id, inputKey, result } = improvedReply();
    labels.mockClear();
    needs.mockClear();
    distribution.mockClear();
    for (let sequence = 1; sequence <= 20; sequence++) {
      worker.send({ id, inputKey, sequence, kind: 'progress',
        progress: { ...result.progress, rounds: sequence, timedOut: false } });
    }
    expect(dom.document.body.textContent).toContain(i18n.t('flowerWorkbench.deep.rounds', { count: 20 }));
    expect(worker.postMessage).toHaveBeenCalledTimes(2);
    expect(labels).not.toHaveBeenCalled();
    expect(needs).not.toHaveBeenCalled();
    expect(distribution).not.toHaveBeenCalled();

    act(() => button('gardenHeat')!.click());
    expect(labels).toHaveBeenCalled();
    act(() => button('cancelOptimization')!.click());
    act(() => button('clearGarden')!.click());
    expect(distribution).toHaveBeenCalled();
    changeNumber('白冰凌花 预留', 1);
    expect(needs).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ 'winter_adonis:white': 4 }));
  } finally {
    labels.mockRestore();
    needs.mockRestore();
    distribution.mockRestore();
  }
});

it.each(['save', 'reminder'])('keeps the reviewed layout and cursor after an equivalent stock update (%s)', action => {
  changeNumber('橙 数量', 4);
  sendQuickLayout();
  expect(worker.last.params.colorCounts.orange).toBe(4);
  act(() => inputs('minimum')[0].input('1.39'));
  act(() => button('optimizeLayout')!.click());
  const reply = improvedReply();
  worker.send(reply);
  expect(button('deep.resume')).toBeDefined();
  if (action === 'save') {
    act(() => button('saveInventory')!.click());
    expect(JSON.parse(localStorage.getItem(FLOWER_INVENTORY_KEY)!)['winter_adonis:orange']).toBe(4);
  } else changeNumber('白冰凌花 提醒', 1);
  act(() => vi.advanceTimersByTime(75));
  expect(worker.postMessage).toHaveBeenCalledTimes(3);
  expect(dom.document.body.textContent).toContain(i18n.t('flowerWorkbench.optimizationApplied'));
  act(() => button('deep.resume')!.click());
  expect(worker.last).toMatchObject({ baseline: reply.result.layout, resume: reply.result.resume,
    quick: reply.result.resume.baseline, minimums: { cream: 1.39 } });
});

it('keeps the stock preview after clearing an already empty obstacle mask', () => {
  const flower = () => dom.document.body.elements('button')
    .find(el => el.getAttribute('aria-label')?.startsWith('B1 '))?.getAttribute('aria-label');
  const before = flower();
  expect(before).toContain('橙冰凌花');
  act(() => button('clearObstacles')!.click());
  act(() => vi.advanceTimersByTime(75));
  expect(worker.postMessage).toHaveBeenCalledOnce();
  changeNumber('橙 数量', 5);
  act(() => vi.advanceTimersByTime(75));
  expect(worker.last).toMatchObject({ mode: 'quick', params: { colorCounts: { orange: 5 } } });
  expect(flower()).toBe(before);
});

it('keeps a running search through picking edits but discards it when the available stock changes', () => {
  act(() => button('optimizeLayout')!.click());
  const running = worker;
  const reply = improvedReply();
  changeNumber('白冰凌花 已摘', 3);
  act(() => vi.advanceTimersByTime(75));
  expect(running.terminate).not.toHaveBeenCalled();
  expect(button('cancelOptimization')).toBeDefined();
  changeNumber('白冰凌花 预留', 1);
  expect(running.terminate).toHaveBeenCalledOnce();
  running.send(reply);
  act(() => vi.advanceTimersByTime(75));
  expect(worker.last).toMatchObject({ mode: 'quick', params: { colorCounts: { white: 4 } } });
  expect(button('deep.resume')).toBeUndefined();
});

it('returns from recipes with a fresh QUICK layout, the same floor and no continuation', () => {
  act(() => inputs('minimum')[0].input('1.39'));
  act(() => button('optimizeLayout')!.click());
  const reply = improvedReply();
  worker.send(reply);
  expect(button('deep.resume')).toBeDefined();

  visitRecipesAndReturn();
  sendQuickLayout();
  expect(inputs('minimum')[0].value).toBe('1.39');
  expect(button('deep.resume')).toBeUndefined();
  act(() => button('optimizeLayout')!.click());
  expect(worker.last).toMatchObject({
    mode: 'deep', inputKey: reply.inputKey, baseline: reply.result.resume.baseline, resume: undefined,
  });
});

it('keeps hand placement across tabs and clears it on page exit while retaining the floor', async () => {
  const first = () => dom.document.body.elements('button')
    .find(el => el.getAttribute('aria-label')?.startsWith('A1 '))!;
  act(() => inputs('minimum')[0].input('1.39'));
  act(() => button('clearGarden')!.click());
  act(() => {
    // Keyboard activation dispatches a click with no preceding mouse press.
    first().dispatchEvent(Object.assign(new WorkbenchEvent('click'), { detail: 0 }));
  });
  expect(first().getAttribute('aria-label')).toContain('橙冰凌花');

  visitRecipesAndReturn();
  act(() => vi.advanceTimersByTime(75));
  expect(worker.postMessage).toHaveBeenCalledOnce();
  expect(button('reSolveBtn')).toBeDefined();
  expect(first().getAttribute('aria-label')).toContain('橙冰凌花');

  await reopenPage();
  sendQuickLayout();
  expect(button('reSolveBtn')).toBeUndefined();
  expect(first().getAttribute('aria-label')).toContain(i18n.t('flowerWorkbench.emptyBadge'));
  expect(inputs('minimum')[0].value).toBe('1.39');
});

it('discards a search on leaving the workbench even when it reopens with the same stock', async () => {
  act(() => button('optimizeLayout')!.click());
  const running = worker;
  const reply = improvedReply();
  await reopenPage();
  expect(running.terminate).toHaveBeenCalledOnce();
  running.send(reply);
  sendQuickLayout();
  expect(worker.last.inputKey).toBe(reply.inputKey);
  expect(button('deep.resume')).toBeUndefined();
});

it('shows a drop in one color even when both check counts are unchanged and another color meets its floor', () => {
  act(() => inputs('minimum')[0].input('0.33'));
  act(() => button('optimizeLayout')!.click());
  const reply = improvedReply();
  const after = inspectFlowerLayout(worker.last.params, reply.result.layout);
  worker.send(reply);
  const table = dom.document.body.elements('table').find(el => el.textContent.includes(i18n.t('flowerWorkbench.deep.comparison')))!;
  const rows = table.elements('tr');
  expect(rows[2].elements('td').map(el => el.textContent)).toEqual(['20 → 20', '0.3340 → 0.3298']);
  expect(rows[3].elements('td').map(el => el.textContent)).toEqual(['14 → 14', `0.2295 → ${after.expected[1].toFixed(4)}`]);
  expect(after.expected[1]).toBeGreaterThan(0.2295);
  expect(rows[2].elements('strong')[1].className).toContain('text-warning');
  expect(button('deep.resume')).toBeDefined();
  expect(dom.document.body.textContent).not.toContain(i18n.t('flowerWorkbench.deep.optimal'));
});

it.each(['cancel', 'minimum'])('ignores a queued completion when %s changes before React commits', action => {
  act(() => inputs('minimum')[0].input('0.33'));
  act(() => button('optimizeLayout')!.click());
  const reply = improvedReply();
  act(() => {
    // The worker finished, but the user can still act on the previous frame.
    worker.onmessage({ data: reply });
    if (action === 'cancel') button('cancelOptimization')!.click();
    else inputs('minimum')[1].input('0.229');
  });
  expect(button('optimizeLayout')).toBeDefined();
  expect(dom.document.body.textContent).not.toContain(i18n.t('flowerWorkbench.optimizationApplied'));
  expect(dom.document.body.textContent).toContain(i18n.t('flowerWorkbench.deep.useCurrent', { value: '0.2295' }));
  act(() => button('optimizeLayout')!.click());
  expect(worker.last).toMatchObject({
    baseline: reply.result.resume.baseline,
    minimums: action === 'cancel' ? { cream: 0.33 } : { cream: 0.33, blush: 0.229 },
    resume: undefined,
  });
});

it('switches between empirical M3/M1 models and renders shared daily caps', () => {
  expect(worker.last.params.breedingModel).toBe('m3');
  expect(dom.document.body.textContent).toContain(i18n.t('flowerWorkbench.empiricalModelNoticeM3'));
  expect(dom.document.body.textContent).toContain('40.6%');
  expect(dom.document.body.textContent).toContain('28%');

  act(() => button('modelM1')!.click());
  act(() => vi.advanceTimersByTime(75));
  expect(worker.last.params.breedingModel).toBe('m1');
  expect(dom.document.body.textContent).toContain(i18n.t('flowerWorkbench.empiricalModelNoticeM1'));
  expect(dom.document.body.textContent).toContain('60.5%');
  expect(dom.document.body.textContent).toContain('41.7%');

  act(() => button('modelM3')!.click());
  sendQuickLayout();
  expect(worker.last.params.breedingModel).toBe('m3');

  // Enable tentative shared daily caps in FlowerInsights and verify both Blue targets AND White clone-only tier render.
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
  Object.assign(dom.document.defaultView, { innerWidth: 1280, innerHeight: 800 });
  const proto = WorkbenchElement.prototype as unknown as { querySelector?: () => null };
  const hadQuerySelector = 'querySelector' in proto;
  proto.querySelector = () => null;
  try {
    const capTrigger = dom.document.body.elements('button')
      .find(el => el.textContent.includes(i18n.t('flowerWorkbench.copy.uncapped_default')));
    expect(capTrigger).toBeDefined();
    Object.assign(capTrigger!, {
      getBoundingClientRect: () => ({ top: 100, bottom: 130, left: 20, right: 200, width: 180, height: 30 }),
    });
    act(() => capTrigger!.click());
    const communityOption = dom.document.body.elements('button')
      .find(el => el.textContent.includes(i18n.t('flowerWorkbench.copy.taptap_assumption_blue_10_purple_8_gold_6')));
    expect(communityOption).toBeDefined();
    act(() => communityOption!.click());
    const capText = dom.document.body.textContent;
    expect(capText).toContain(i18n.t('handbook.labels.common'));
    expect(capText).toContain(i18n.t('handbook.labels.blue'));
    expect(capText).toContain(i18n.t('flowerWorkbench.sharedCapEstNote'));
    // White (common) clones on a Blue-target garden render with cap=10 and tier summary.
    expect(capText).toContain(i18n.t('flowerWorkbench.sharedCapTierSummary', {
      clones: '', uncapped: '', capped: '', hit: '',
    }).slice(0, 6));
  } finally {
    if (!hadQuerySelector) delete proto.querySelector;
  }
});

it('displays effectiveAttempts instead of raw targetJudgments in FlowerOptimization under M3/M1', () => {
  // Switch to max_judgments under M3 so keepOriginal safeguard & comparison table both display effectiveAttemptsLabel.
  act(() => button('objectiveJudgments')!.click());
  sendQuickLayout();
  act(() => inputs('minimum')[0].input('0.30'));
  act(() => button('optimizeLayout')!.click());
  const job = worker.last;
  if (job.mode !== 'deep') throw new Error('Expected manual optimization');
  const protection = { checks: [1, 1], blocked: 0, isolated: 0, byproducts: 0, keepOriginal: true };
  const progress = { phase: 'exact', rounds: 0, feasible: false, baselineReady: true, timedOut: false, protection, proof: 'infeasible' } as const;
  worker.send({ id: job.id, inputKey: job.inputKey, sequence: 1, kind: 'complete', result: { layout: job.baseline, progress } });
  const eff = inspectFlowerLayout(job.params, job.baseline).score.effectiveAttempts!;
  expect(dom.document.body.textContent).toContain(`${i18n.t('flowerWorkbench.effectiveAttemptsLabel')} ≥ ${eff.toFixed(2)}`);

  // Comparison table under M3 also displays effectiveAttemptsLabel in header and decimal total row.
  act(() => inputs('minimum')[0].input(''));
  act(() => button('optimizeLayout')!.click());
  const reply = improvedReply();
  const beforeEff = inspectFlowerLayout(worker.last.params, reply.result.resume.baseline).score.effectiveAttempts!;
  const afterEff = inspectFlowerLayout(worker.last.params, reply.result.layout).score.effectiveAttempts!;
  worker.send(reply);
  const table = dom.document.body.elements('table')
    .find(el => el.textContent.includes(i18n.t('flowerWorkbench.deep.comparison')))!;
  expect(table.textContent).toContain(i18n.t('flowerWorkbench.effectiveAttemptsLabel'));
  expect(table.elements('tr')[1].elements('td')[0].textContent).toBe(`${beforeEff.toFixed(2)} → ${afterEff.toFixed(2)}`);
});

it.each(['clearGarden', 'qtyModeAutoSplit'])('discards a queued completion when the user selects %s', action => {
  act(() => button('optimizeLayout')!.click());
  const reply = improvedReply();
  act(() => {
    worker.onmessage({ data: reply });
    button(action)!.click();
  });
  expect(dom.document.body.textContent).not.toContain(i18n.t('flowerWorkbench.optimizationApplied'));
  expect(button('deep.resume')).toBeUndefined();
  act(() => vi.advanceTimersByTime(75));
  if (action === 'clearGarden') {
    expect(button('reSolveBtn')).toBeDefined();
    expect(worker.postMessage).toHaveBeenCalledTimes(2);
  } else {
    expect(worker.last).toMatchObject({ mode: 'quick', params: { quantityMode: 'auto_split' } });
  }
});

it('keeps the last reviewed layout and cursor without replaying the previous outcome after cancelling a continuation', () => {
  act(() => inputs('minimum')[0].input('1.39'));
  act(() => button('optimizeLayout')!.click());
  const reply = improvedReply();
  worker.send(reply);
  expect(dom.document.body.textContent).toContain(i18n.t('flowerWorkbench.deep.timeUp'));
  act(() => button('deep.resume')!.click());
  const cancelled = worker;
  const late = improvedReply();
  act(() => button('cancelOptimization')!.click());
  for (const key of ['deep.timeUp', 'optimizationApplied', 'deep.comparison']) {
    expect(dom.document.body.textContent).not.toContain(i18n.t(`flowerWorkbench.${key}`));
  }
  act(() => button('deep.resume')!.click());
  expect(worker.last).toMatchObject({ inputKey: late.inputKey, baseline: reply.result.layout, resume: reply.result.resume });
  const progress = { ...late.result.progress, timedOut: false, rounds: 9 };
  worker.send({ id: worker.last.id, inputKey: late.inputKey, sequence: 1, kind: 'progress', progress });
  cancelled.send({ id: late.id, inputKey: late.inputKey, sequence: 2, kind: 'progress',
    progress: { ...progress, rounds: 42 } });
  expect(dom.document.body.textContent).toContain(i18n.t('flowerWorkbench.deep.rounds', { count: 9 }));
  cancelled.send({ ...late, sequence: 3 });
  expect(button('cancelOptimization')).toBeDefined();
  worker.send({ ...improvedReply(), sequence: 2 });
  expect(button('deep.resume')).toBeDefined();
});

it('hides inactive floor warnings with their controls when the worker fails', () => {
  act(() => inputs('minimum')[0].input('999'));
  expect(dom.document.body.textContent).toContain(i18n.t('flowerWorkbench.deep.reference'));
  act(() => button('optimizeLayout')!.click());
  act(() => worker.onerror());
  expect(dom.document.body.textContent).toContain(i18n.t('flowerWorkbench.optimizationUnavailable'));
  expect(inputs('minimum')).toHaveLength(0);
  expect(dom.document.body.textContent).not.toContain(i18n.t('flowerWorkbench.deep.reference'));
});
