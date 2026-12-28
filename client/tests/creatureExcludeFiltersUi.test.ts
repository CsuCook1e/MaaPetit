import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n, { setLanguage } from '@/i18n';
import { CreatureWorkbenchModal } from '@/components/CreatureWorkbenchModal';
import { CreaturePlannerPanel } from '@/components/handbook/CreaturePlannerPanel';
import { buildPlanFromFilters } from '@/utils/creaturePlanner';
import {
  createDefaultCreatureFilters,
  creatures,
  isCreatureAvailableInSeason,
} from '@/utils/handbookCreatures';
import { makeWorkbenchDom, WorkbenchElement } from './stubs/workbenchDom';

vi.mock('@/components/handbook/HandbookItemIcon', () => ({ HandbookItemIcon: () => null }));

const SUMMER_DATE_MS = new Date(2026, 6, 15, 12, 0, 0).getTime();
const WINTER_DATE_MS = new Date(2026, 0, 15, 12, 0, 0).getTime();

let dom: ReturnType<typeof makeWorkbenchDom>;
let root: Root;
const noop = () => {};

function enableDropdowns() {
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '0px' }));
  Object.assign(dom.document.defaultView, { innerWidth: 1200, innerHeight: 900 });
  const origCreate = dom.document.createElement.bind(dom.document);
  dom.document.createElement = (tag: string) => {
    const node = origCreate(tag);
    const origMatches = node.matches.bind(node);
    return Object.assign(node, {
      matches: (selector: string) => selector.split(',').some((part) => {
        const attr = /^\[([\w-]+)(?:="([^"]+)")?\]$/.exec(part.trim());
        if (!attr) return origMatches(part);
        const value = node.getAttribute(attr[1]);
        return value !== null && (attr[2] === undefined || attr[2] === value);
      }),
      querySelector: (selector: string) => node.elements().find((entry) => entry.matches(selector)) ?? null,
    });
  };
}

beforeEach(async () => {
  setLanguage('zh-CN');
  vi.spyOn(Date, 'now').mockReturnValue(SUMMER_DATE_MS);
  dom = makeWorkbenchDom();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('window', dom.document.defaultView);
  vi.stubGlobal('HTMLElement', WorkbenchElement);
  vi.stubGlobal('requestAnimationFrame', dom.scheduleFrame);
  vi.stubGlobal('cancelAnimationFrame', dom.cancelFrame);
  enableDropdowns();
  const { createRoot } = await import('react-dom/client');
  root = createRoot(dom.document.body.appendChild(dom.document.createElement('div')) as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const buttons = () => dom.document.body.elements('button');
const findByAttr = (attr: string, value?: string) =>
  dom.document.body.elements().find((el) => {
    const raw = el.getAttribute(attr);
    return raw !== null && (value === undefined || raw === value);
  });
const findAllByAttrPrefix = (attr: string, prefix: string) =>
  dom.document.body.elements().filter((el) => el.getAttribute(attr)?.startsWith(prefix));

async function click(el: WorkbenchElement | undefined, label: string) {
  expect(el, label).toBeDefined();
  await act(async () => el!.click());
  dom.flushFrames();
}

function findCombobox(ariaPrefix: string) {
  return buttons().find(
    (el) => el.getAttribute('role') === 'combobox' && el.getAttribute('aria-label')?.startsWith(ariaPrefix),
  );
}

async function selectDropdownOption(ariaPrefix: string, optionLabel: string) {
  const trigger = findCombobox(ariaPrefix);
  expect(trigger, `combobox ${ariaPrefix}`).toBeDefined();
  Object.assign(trigger!, {
    getBoundingClientRect: () => ({ top: 100, bottom: 132, left: 20, right: 180, width: 160 }),
  });
  await click(trigger, `open ${ariaPrefix}`);
  const option = buttons().find(
    (el) => el.getAttribute('role') === 'option' && el.textContent.trim() === optionLabel,
  );
  await click(option, `option ${optionLabel}`);
}

describe('CreatureWorkbenchModal exclusion filter UI', () => {
  it('focuses Browse exclusions on time & weather (aligning with #1821) and stacks, removes, clears, and warns cleanly', async () => {
    await act(async () =>
      root.render(createElement(CreatureWorkbenchModal, { open: true, onClose: noop, variant: 'page' })),
    );
    dom.flushFrames();

    const summerCreatures = creatures.filter((item) => isCreatureAvailableInSeason(item, 'summer'));
    const summerRainCount = summerCreatures.filter((item) => item.weather === 'rain').length;
    const summerSnowCount = summerCreatures.filter((item) => item.weather === 'snow').length;
    expect(summerRainCount).toBeGreaterThan(0);
    expect(dom.document.body.textContent).toContain(`当前池子共 ${summerCreatures.length} 种`);

    // Open exclusion panel: Browse exposes time & weather only (no season options to contradict auto-season #1821)
    await click(findByAttr('data-creature-exclude-toggle'), 'exclude toggle');
    expect(findByAttr('data-creature-exclude-panel')).toBeDefined();
    expect(findAllByAttrPrefix('data-creature-exclude-option', 'season:')).toHaveLength(0);
    expect(findAllByAttrPrefix('data-creature-exclude-option', 'time:')).toHaveLength(2);
    expect(findAllByAttrPrefix('data-creature-exclude-option', 'weather:')).toHaveLength(3);

    // Exclude rain
    await click(findByAttr('data-creature-exclude-option', 'weather:rain'), 'exclude rain');
    expect(dom.document.body.textContent).toContain(`当前池子共 ${summerCreatures.length - summerRainCount} 种`);
    const rainChip = findByAttr('data-creature-exclude-chip', 'weather:rain');
    expect(rainChip).toBeDefined();
    expect(rainChip?.className).toContain('mp-pill-wrap');

    // Stack snow exclusion
    await click(findByAttr('data-creature-exclude-option', 'weather:snow'), 'exclude snow');
    expect(dom.document.body.textContent).toContain(
      `当前池子共 ${summerCreatures.length - summerRainCount - summerSnowCount} 种`,
    );
    expect(findByAttr('data-creature-exclude-chip', 'weather:snow')).toBeDefined();

    // Exclude clear as well -> all 3 weathers excluded -> 0 creatures + warning message
    await click(findByAttr('data-creature-exclude-option', 'weather:clear'), 'exclude clear');
    expect(dom.document.body.textContent).toContain('当前池子共 0 种');
    expect(findByAttr('data-creature-exclude-all-warning', 'weather')).toBeDefined();
    expect(dom.document.body.textContent).toContain(i18n.t('handbook.noResults'));

    // Click active chip to remove only clear exclusion -> recovers all-weather summer pool
    await click(findByAttr('data-creature-exclude-chip', 'weather:clear'), 'remove clear chip');
    expect(findByAttr('data-creature-exclude-all-warning', 'weather')).toBeUndefined();
    expect(dom.document.body.textContent).toContain(
      `当前池子共 ${summerCreatures.length - summerRainCount - summerSnowCount} 种`,
    );

    // One-click clear exclusions -> current-season catalog restored
    await click(findByAttr('data-creature-exclude-clear'), 'clear exclusions');
    expect(findByAttr('data-creature-active-excludes')).toBeUndefined();
    expect(dom.document.body.textContent).toContain(`当前池子共 ${summerCreatures.length} 种`);

    // Re-exclude rain and verify "重置筛选" clears active exclusions while retaining #1821 current season
    await click(findByAttr('data-creature-exclude-option', 'weather:rain'), 're-exclude rain');
    expect(findByAttr('data-creature-exclude-chip', 'weather:rain')).toBeDefined();
    const resetBtn = buttons().find((el) => el.textContent.trim() === i18n.t('handbook.resetFilters'));
    await click(resetBtn, 'reset filters');
    expect(findByAttr('data-creature-active-excludes')).toBeUndefined();
    expect(dom.document.body.textContent).toContain(`当前池子共 ${summerCreatures.length} 种`);
  });

  it('aligns with #1821 winter auto-season without season exclusions while supporting snow/time exclusions', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(WINTER_DATE_MS);
    await act(async () =>
      root.render(createElement(CreatureWorkbenchModal, { open: true, onClose: noop, variant: 'page' })),
    );
    dom.flushFrames();

    const winterCreatures = creatures.filter((item) => isCreatureAvailableInSeason(item, 'winter'));
    const winterSnowCount = winterCreatures.filter((item) => item.weather === 'snow').length;
    expect(winterSnowCount).toBeGreaterThan(0);
    expect(dom.document.body.textContent).toContain('当前季节：冬');
    expect(dom.document.body.textContent).toContain(`当前池子共 ${winterCreatures.length} 种`);

    await click(findByAttr('data-creature-exclude-toggle'), 'exclude toggle');
    expect(findAllByAttrPrefix('data-creature-exclude-option', 'season:')).toHaveLength(0);

    await click(findByAttr('data-creature-exclude-option', 'weather:snow'), 'exclude snow in winter');
    expect(dom.document.body.textContent).toContain(`当前池子共 ${winterCreatures.length - winterSnowCount} 种`);
  });

  it('keeps live current-time filter mutually exclusive with both live and non-live time exclusions', async () => {
    await act(async () =>
      root.render(createElement(CreatureWorkbenchModal, { open: true, onClose: noop, variant: 'page' })),
    );
    dom.flushFrames();

    const currentTimeBtn = () => buttons().find((el) => el.textContent.includes(i18n.t('handbook.currentTimeFilter')));
    const liveIsDay = currentTimeBtn()!.textContent.includes(i18n.t('handbook.labels.day'));
    const liveKey = liveIsDay ? 'day' : 'night';
    const otherKey = liveIsDay ? 'night' : 'day';

    // 1. Exclude the NON-live slot first, then turn on current-time -> clears all excludeTimes (no future flip contradiction)
    await click(findByAttr('data-creature-exclude-toggle'), 'exclude toggle');
    await click(findByAttr('data-creature-exclude-option', `time:${otherKey}`), `exclude non-live ${otherKey}`);
    expect(findByAttr('data-creature-exclude-chip', `time:${otherKey}`)).toBeDefined();

    await click(currentTimeBtn(), 'enable current time button');
    expect(currentTimeBtn()?.getAttribute('aria-pressed')).toBe('true');
    expect(findByAttr('data-creature-active-excludes')).toBeUndefined();

    // 2. While current-time is active, excluding the NON-live slot disables current-time immediately
    await click(findByAttr('data-creature-exclude-option', `time:${otherKey}`), `exclude non-live ${otherKey} while current active`);
    expect(currentTimeBtn()?.getAttribute('aria-pressed')).toBe('false');
    expect(findByAttr('data-creature-exclude-chip', `time:${otherKey}`)).toBeDefined();

    // 3. Re-enable current-time, then exclude the LIVE slot -> disables current-time and activates exclusion
    await click(currentTimeBtn(), 're-enable current time button');
    expect(currentTimeBtn()?.getAttribute('aria-pressed')).toBe('true');
    expect(findByAttr('data-creature-active-excludes')).toBeUndefined();

    await click(findByAttr('data-creature-exclude-option', `time:${liveKey}`), `exclude live ${liveKey}`);
    expect(currentTimeBtn()?.getAttribute('aria-pressed')).toBe('false');
    expect(findByAttr('data-creature-exclude-chip', `time:${liveKey}`)).toBeDefined();
  });

  it('resolves conflicts cleanly between positive time/weather dropdowns and exclusions in browse view', async () => {
    await act(async () =>
      root.render(createElement(CreatureWorkbenchModal, { open: true, onClose: noop, variant: 'page' })),
    );
    dom.flushFrames();

    await click(findByAttr('data-creature-exclude-toggle'), 'exclude toggle');

    const weatherLabel = i18n.t('handbook.labels.weather');
    const seasonLabel = i18n.t('handbook.labels.season');
    const timeLabel = i18n.t('handbook.labels.time');

    // No manual season dropdown or season exclusion in Browse view (#1821)
    expect(findCombobox(seasonLabel)).toBeUndefined();
    expect(findAllByAttrPrefix('data-creature-exclude-option', 'season:')).toHaveLength(0);

    // Exclude rain -> selecting positive rain clears rain exclusion
    await click(findByAttr('data-creature-exclude-option', 'weather:rain'), 'exclude rain');
    expect(findByAttr('data-creature-exclude-chip', 'weather:rain')).toBeDefined();
    await selectDropdownOption(weatherLabel, i18n.t('handbook.labels.rain'));
    expect(findByAttr('data-creature-exclude-chip', 'weather:rain')).toBeUndefined();
    expect(findCombobox(weatherLabel)?.textContent.trim()).toBe(i18n.t('handbook.labels.rain'));

    // With positive rain selected -> excluding rain resets positive weather to any
    await click(findByAttr('data-creature-exclude-option', 'weather:rain'), 're-exclude rain');
    expect(findByAttr('data-creature-exclude-chip', 'weather:rain')).toBeDefined();
    expect(findCombobox(weatherLabel)?.textContent).toContain(i18n.t('handbook.labels.any'));

    // Time positive <-> exclude conflict
    await selectDropdownOption(timeLabel, i18n.t('handbook.labels.night'));
    expect(findCombobox(timeLabel)?.textContent.trim()).toBe(i18n.t('handbook.labels.night'));
    await click(findByAttr('data-creature-exclude-option', 'time:night'), 'exclude night');
    expect(findByAttr('data-creature-exclude-chip', 'time:night')).toBeDefined();
    expect(findCombobox(timeLabel)?.textContent).toContain(i18n.t('handbook.labels.any'));
    await selectDropdownOption(timeLabel, i18n.t('handbook.labels.night'));
    expect(findByAttr('data-creature-exclude-chip', 'time:night')).toBeUndefined();
  });

  it('pins a browse scenario with excluded weather and shows accurate remaining weather in Planner compare', async () => {
    await act(async () =>
      root.render(createElement(CreatureWorkbenchModal, { open: true, onClose: noop, variant: 'page' })),
    );
    dom.flushFrames();

    const rainCount = creatures.filter((item) => item.weather === 'rain').length;
    const expectedPoolSize = creatures.length - rainCount;

    await click(findByAttr('data-creature-exclude-toggle'), 'exclude toggle');
    await click(findByAttr('data-creature-exclude-option', 'weather:rain'), 'exclude rain');

    const pinBtn = buttons().find((el) => el.textContent.includes(i18n.t('handbook.pinCurrentScenario')));
    await click(pinBtn, 'pin excluded scenario');
    expect(buttons().some((el) => el.textContent.includes(i18n.t('handbook.pinnedToCompare')))).toBe(true);

    // Switch to Planner tab and verify pinned card shows remaining weathers ("普通天气 / 雪天") and exact pool size
    const plannerTab = buttons().find((el) => el.textContent.includes(i18n.t('handbook.creaturePlannerTab')));
    await click(plannerTab, 'planner tab');

    const pinnedArticle = dom.document.body.elements('article')[0];
    expect(pinnedArticle).toBeDefined();
    const expectedWeatherSummary = `${i18n.t('handbook.labels.clear')} / ${i18n.t('handbook.labels.snow')}`;
    expect(pinnedArticle.textContent).toContain(expectedWeatherSummary);
    expect(pinnedArticle.textContent).not.toContain(i18n.t('handbook.labels.anyWeather'));
    expect(pinnedArticle.textContent).toContain(String(expectedPoolSize));
  });

  it('hides rain-only creatures in Game Album view while preserving original set totals', async () => {
    await act(async () =>
      root.render(createElement(CreatureWorkbenchModal, { open: true, onClose: noop, variant: 'page' })),
    );
    dom.flushFrames();

    const rainCreature = creatures.find(
      (item) => item.weather === 'rain' && item.set !== null && isCreatureAvailableInSeason(item, 'summer'),
    )!;
    const setMembers = creatures.filter((item) => item.set === rainCreature.set);
    const nonRainSibling = setMembers.find(
      (item) => item.weather !== 'rain' && isCreatureAvailableInSeason(item, 'summer'),
    )!;

    // Switch to Game Album layout
    const albumBtn = buttons().find((el) => el.getAttribute('aria-label') === i18n.t('handbook.creatureAlbum'));
    await click(albumBtn, 'album layout');
    expect(dom.document.body.textContent).toContain(rainCreature.names['zh-CN']);
    expect(dom.document.body.textContent).toContain(nonRainSibling.names['zh-CN']);
    expect(dom.document.body.textContent).toContain(`0 / ${setMembers.length}`);

    // Exclude rain -> rain-only creature disappears while non-rain sibling & full set total stay intact
    await click(findByAttr('data-creature-exclude-toggle'), 'exclude toggle');
    await click(findByAttr('data-creature-exclude-option', 'weather:rain'), 'exclude rain in album');
    expect(dom.document.body.textContent).not.toContain(rainCreature.names['zh-CN']);
    expect(dom.document.body.textContent).toContain(nonRainSibling.names['zh-CN']);
    expect(dom.document.body.textContent).toContain(`0 / ${setMembers.length}`);
  });
});

describe('CreaturePlannerPanel exclusion linkage UI', () => {
  it('retains full season/time/weather exclusions, filters targets, omits excluded plans, and syncs pinned comparisons', async () => {
    setLanguage('en-US');
    const rainTarget = creatures.find((item) => item.weather === 'rain' && item.where !== 'starsea')!;
    const clearTarget = creatures.find((item) => item.weather === 'all' && item.where === 'home' && item.kind === 'fish')!;
    const targets = [rainTarget.id, clearTarget.id];
    const pinnedRainyPlan = buildPlanFromFilters(
      { ...createDefaultCreatureFilters('all'), weather: 'rain' },
      new Set(),
      { targetIds: targets },
    );
    const onAddTargets = vi.fn();

    await act(async () =>
      root.render(createElement(CreaturePlannerPanel, {
        language: 'en-US',
        area: 'all',
        onAreaChange: noop,
        owned: new Set(),
        targetIds: targets,
        pinnedPlans: [pinnedRainyPlan],
        onToggleTarget: noop,
        onAddTargets,
        onRemoveTargets: noop,
        onClearTargets: noop,
        onToggleOwned: noop,
        onOpenCreature: noop,
        onTogglePinPlan: noop,
        onClearPinnedPlans: noop,
      })),
    );
    dom.flushFrames();

    expect(dom.document.body.textContent).toContain('Filtered targets 2/2');
    expect(dom.document.body.textContent).toContain('2/2');

    // Open exclude panel: Planner keeps full season + time + weather exclusion controls
    await click(findByAttr('data-creature-exclude-toggle'), 'planner exclude toggle');
    expect(findAllByAttrPrefix('data-creature-exclude-option', 'season:')).toHaveLength(4);
    expect(findAllByAttrPrefix('data-creature-exclude-option', 'time:')).toHaveLength(2);
    expect(findAllByAttrPrefix('data-creature-exclude-option', 'weather:')).toHaveLength(3);

    await click(findByAttr('data-creature-exclude-option', 'weather:rain'), 'planner exclude rain');

    // Target summary and pinned comparison stay aligned on the 1 remaining target
    expect(dom.document.body.textContent).toContain('Filtered targets 1/2');
    expect(dom.document.body.textContent).toContain('1/1');
    expect(dom.document.body.textContent).not.toContain('2/2');

    // Recommended plan condition pills must never contain Rain or Any weather
    const planArticles = dom.document.body.elements('article').slice(1); // skip pinned compare article
    expect(planArticles.length).toBeGreaterThan(0);
    for (const article of planArticles) {
      const condPills = article.elements('span')
        .filter((el) => el.className.includes('mp-pill neutral'))
        .map((el) => el.textContent.trim());
      expect(condPills.some((text) => text === 'Rain' || text === 'Any weather' || text.includes('Rain'))).toBe(false);
    }

    // One-click filtered import button appears for exclusions-only filter and excludes rain-only creatures
    const expectedNoRainCount = creatures.filter((item) => item.weather !== 'rain').length;
    const importLabel = i18n.t('handbook.plannerImportFiltered', { count: expectedNoRainCount });
    const importFilteredBtn = buttons().find((el) => el.textContent.trim() === importLabel);
    await click(importFilteredBtn, 'import filtered');
    expect(onAddTargets).toHaveBeenCalledTimes(1);
    const importedIds = onAddTargets.mock.calls[0][0] as string[];
    expect(importedIds).toHaveLength(expectedNoRainCount);
    expect(importedIds).not.toContain(rainTarget.id);
    expect(importedIds).toContain(clearTarget.id);

    // Excluding all 3 weathers shows empty state & warning without crashing
    await click(findByAttr('data-creature-exclude-option', 'weather:clear'), 'planner exclude clear');
    await click(findByAttr('data-creature-exclude-option', 'weather:snow'), 'planner exclude snow');
    expect(findByAttr('data-creature-exclude-all-warning', 'weather')).toBeDefined();
    expect(dom.document.body.textContent).toContain('Filtered targets 0/2');
  });

  it('resolves conflicts cleanly between positive season/time/weather dropdowns and exclusions in planner view', async () => {
    setLanguage('en-US');
    await act(async () =>
      root.render(createElement(CreaturePlannerPanel, {
        language: 'en-US',
        area: 'all',
        onAreaChange: noop,
        owned: new Set(),
        targetIds: [],
        pinnedPlans: [],
        onToggleTarget: noop,
        onAddTargets: noop,
        onRemoveTargets: noop,
        onClearTargets: noop,
        onToggleOwned: noop,
        onOpenCreature: noop,
        onTogglePinPlan: noop,
        onClearPinnedPlans: noop,
      })),
    );
    dom.flushFrames();

    await click(findByAttr('data-creature-exclude-toggle'), 'planner exclude toggle');

    const weatherLabel = i18n.t('handbook.labels.weather');
    const seasonLabel = i18n.t('handbook.labels.season');
    const timeLabel = i18n.t('handbook.labels.time');

    // Exclude Rain -> selecting positive Rain clears Rain exclusion
    await click(findByAttr('data-creature-exclude-option', 'weather:rain'), 'exclude rain');
    expect(findByAttr('data-creature-exclude-chip', 'weather:rain')).toBeDefined();
    await selectDropdownOption(weatherLabel, i18n.t('handbook.labels.rain'));
    expect(findByAttr('data-creature-exclude-chip', 'weather:rain')).toBeUndefined();
    expect(findCombobox(weatherLabel)?.textContent.trim()).toBe(i18n.t('handbook.labels.rain'));

    // With positive Rain selected -> excluding Rain resets positive dropdown to Any
    await click(findByAttr('data-creature-exclude-option', 'weather:rain'), 're-exclude rain');
    expect(findByAttr('data-creature-exclude-chip', 'weather:rain')).toBeDefined();
    expect(findCombobox(weatherLabel)?.textContent).toContain(i18n.t('handbook.labels.any'));

    // Season positive <-> exclude conflict
    await selectDropdownOption(seasonLabel, i18n.t('handbook.labels.winter'));
    expect(findCombobox(seasonLabel)?.textContent.trim()).toBe(i18n.t('handbook.labels.winter'));
    await click(findByAttr('data-creature-exclude-option', 'season:winter'), 'exclude winter');
    expect(findByAttr('data-creature-exclude-chip', 'season:winter')).toBeDefined();
    expect(findCombobox(seasonLabel)?.textContent).toContain(i18n.t('handbook.labels.any'));
    await selectDropdownOption(seasonLabel, i18n.t('handbook.labels.winter'));
    expect(findByAttr('data-creature-exclude-chip', 'season:winter')).toBeUndefined();

    // Time positive <-> exclude conflict
    await selectDropdownOption(timeLabel, i18n.t('handbook.labels.night'));
    expect(findCombobox(timeLabel)?.textContent.trim()).toBe(i18n.t('handbook.labels.night'));
    await click(findByAttr('data-creature-exclude-option', 'time:night'), 'exclude night');
    expect(findByAttr('data-creature-exclude-chip', 'time:night')).toBeDefined();
    expect(findCombobox(timeLabel)?.textContent).toContain(i18n.t('handbook.labels.any'));
    await selectDropdownOption(timeLabel, i18n.t('handbook.labels.night'));
    expect(findByAttr('data-creature-exclude-chip', 'time:night')).toBeUndefined();
  });
});
