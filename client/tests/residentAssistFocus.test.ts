import { act, createElement, Fragment, useState, type MouseEvent, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ResidentAssistModal } from '@/features/assist/ResidentAssistModal';
import i18n from '@/i18n';
import { STAR_ORDERS_CHECKLIST_ITEM_ID, STAR_ORDERS_MAX_STEPS } from '@/records/dailyChecklist';
import { useDailyChecklistStore, useStarOrdersCompletedToday } from '@/records/dailyChecklist/store';
import { animateDialog } from '@/utils/dialogMotion';
import { makeWorkbenchDom, WorkbenchEvent, type WorkbenchElement } from './stubs/workbenchDom';

const appMock = vi.hoisted(() => ({
  language: 'en-US',
  gameServer: 'cn' as 'cn' | 'asia' | 'us' | 'eu' | 'cht',
  explorationSettings: { AssistStarOrder: true, starOrderMuted: false },
  globalOptionValues: {},
}));
const explorationMock = vi.hoisted(() => ({
  enabled: false,
  status: 'off' as 'off' | 'running' | 'paused' | 'error',
  error: '',
}));

vi.mock('@/utils/logger', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { createLogger: () => logger, loggers: new Proxy({}, { get: () => logger }) };
});
vi.mock('@/utils/paths', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/paths')>()),
  isTauri: () => true,
}));
vi.mock('@/utils/docsLinks', () => ({ openDocsPage: vi.fn() }));
vi.mock('@/utils/dialogMotion', () => ({ animateDialog: vi.fn() }));
vi.mock('@/components/ui/FloatingScroll', () => ({ FloatingScroll: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/types/exploration', async (original) => ({
  ...await original<typeof import('@/types/exploration')>(),
  canRemindStarOrder: true,
}));
vi.mock('@/stores/appStore', () => ({
  useAppStore: (selector: (snapshot: typeof appMock) => unknown) => selector(appMock),
}));
vi.mock('@/services/explorationService', () => ({
  getExplorationStatusLabel: (status: string) => status,
  useExplorationStore: () => explorationMock,
}));

let dom: ReturnType<typeof makeWorkbenchDom>;
let root: Root;
const initialLanguage = i18n.language;
const panel = () => dom.document.body.elements('div').find(el => el.getAttribute('role') === 'dialog');
const focus = () => dom.document.activeElement;

beforeEach(async () => {
  vi.mocked(animateDialog).mockClear();
  appMock.language = 'en-US';
  appMock.gameServer = 'cn';
  appMock.explorationSettings = { AssistStarOrder: true, starOrderMuted: false };
  explorationMock.enabled = false;
  explorationMock.status = 'off';
  explorationMock.error = '';
  const storageData = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storageData.get(key) ?? null,
    setItem: (key: string, value: string) => { storageData.set(key, value); },
    removeItem: (key: string) => { storageData.delete(key); },
    clear: () => { storageData.clear(); },
  });
  useDailyChecklistStore.setState({
    progressByBucket: {},
    autoSyncedByBucket: {},
    hiddenIds: [],
    customItems: [],
    autoSyncTasks: true,
  });
  dom = makeWorkbenchDom();
  const { document } = dom;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', document);
  vi.stubGlobal('window', document.defaultView);
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {}
    observe() { this.callback([{ contentRect: { width: 320 } } as ResizeObserverEntry], this as ResizeObserver); }
    unobserve() {}
    disconnect() {}
  });
  // Mirror the animation marker that the shared focus trap reads from the DOM.
  const create = document.createElement.bind(document);
  document.createElement = tag => {
    const element = create(tag);
    return Object.assign(element, { dataset: {
      get mpExpand() { return element.getAttribute('data-mp-expand') ?? undefined; },
    } });
  };
  const { createRoot } = await import('react-dom/client');
  root = createRoot(document.body.appendChild(create('div')) as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  await i18n.changeLanguage(initialLanguage);
  vi.unstubAllGlobals();
});

async function press(key: string, props = {}) {
  const event = Object.assign(new WorkbenchEvent('keydown', key), props);
  await act(async () => {
    focus().dispatchEvent(event);
    // The workbench event path ends at document. Forward unhandled keys to window.
    if (!event.propagationStopped) {
      dom.document.defaultView.dispatchEvent(Object.assign(new Event('keydown'), { key, ...props }));
    }
  });
  return event;
}

/** A button that opens the settings as a dialog */
function Opener() {
  const [shown, setShown] = useState(false);
  return createElement(Fragment, null,
    createElement('button', {
      'aria-expanded': shown,
      // Pointer activation does not always focus the button that the modal should return to.
      onClick: (event: MouseEvent<HTMLButtonElement>) => { event.currentTarget.focus(); setShown(true); },
    }),
    createElement(ResidentAssistModal, { open: shown, onClose: () => setShown(false), hotkeyLabel: 'F9' }));
}

async function open(keyboard = true) {
  await act(async () => root.render(createElement(Opener)));
  const trigger = dom.document.body.elements('button').find(el => el.getAttribute('aria-expanded') === 'false')!;
  if (keyboard) {
    trigger.focus();
    expect((await press('Enter')).defaultPrevented).toBe(false);
  }
  // Native button activation emits click. A pointer click need not focus the button first.
  await act(async () => trigger.click());
  return trigger;
}

it('shows the game language requirement for an off rhythm switch and notes both auto-claims', async () => {
  await i18n.changeLanguage('en-US');
  await open();
  const dialog = panel()!;
  const badges = dialog.elements('span').filter(el => el.getAttribute('data-game-language'));
  const orderPreferences = dialog.elements('dialog')[0];
  const residentBadges = badges.filter(el => !orderPreferences.contains(el));
  expect(residentBadges.map(el => el.getAttribute('data-game-language')).sort())
    .toEqual(['chinese-text', 'chinese-text', 'required']);
  const orderBadge = badges.find(el => orderPreferences.contains(el))!;
  expect(orderBadge.getAttribute('data-game-language')).toBe('chinese-text');
  const fishing = orderPreferences.elements('label').find(el => el.contains(orderBadge));
  expect(fishing?.elements('input')[0]?.getAttribute('aria-describedby'))
    .toBe(orderBadge.getAttribute('id'));
  const hourly = dialog.elements('input').find(el =>
    el.getAttribute('aria-label') === i18n.t('residentAssist.features.AssistStarOrder.label'));
  expect(hourly).toBeDefined();
  expect(hourly!.getAttribute('aria-describedby')).toBeNull();
  const rhythm = dialog.elements('input').find(el =>
    el.getAttribute('aria-label') === i18n.t('residentAssist.features.AssistRhythm.label'));
  const rhythmNote = badges.find(el => el.getAttribute('data-game-language') === 'required')!;
  expect(rhythm?.getAttribute('aria-describedby')).toBe(rhythmNote.getAttribute('id'));
});

it('enters the modal, wraps Tab in both directions and restores the keyboard trigger', async () => {
  const trigger = await open();
  const dialog = panel()!;
  expect(focus() === dialog).toBe(true);
  expect(dialog.tabIndex).toBe(-1);
  const controls = dialog.querySelectorAll().filter(el => !el.matches(':disabled') && el.tabIndex >= 0);
  const first = controls[0];
  const last = controls.at(-1)!;
  expect((await press('Tab', { shiftKey: true })).defaultPrevented).toBe(true);
  expect(focus() === last).toBe(true);
  for (let i = 0; i < 2; i++) {
    expect((await press('Tab')).defaultPrevented).toBe(true);
    expect(focus() === first).toBe(true);
    expect((await press('Tab', { shiftKey: true })).defaultPrevented).toBe(true);
    expect(focus() === last).toBe(true);
  }
  await press('Escape', { isComposing: true });
  expect(panel()).toBe(dialog);
  expect((await press('Escape')).defaultPrevented).toBe(true);
  expect(panel()).toBeUndefined();
  expect(focus() === trigger).toBe(true);
  expect(animateDialog).toHaveBeenCalledTimes(1);
});

it('restores pointer focus on close button and backdrop dismissal', async () => {
  const trigger = await open(false);
  expect(panel()!.contains(focus())).toBe(true);
  const close = panel()!.elements('button').find(el => el.getAttribute('aria-label') === i18n.t('residentAssist.closeConfig'))!;
  close.focus();
  await act(async () => close.click());
  expect(panel()).toBeUndefined();
  expect(focus() === trigger).toBe(true);
  await act(async () => trigger.click());
  const done = panel()!.elements('button').at(-1)!;
  expect(done.textContent).toBe(i18n.t('residentAssist.done'));
  done.focus();
  await act(async () => done.click());
  expect(focus() === trigger).toBe(true);
  await act(async () => trigger.click());
  const backdrop = panel()!.parentNode!;
  const down = new WorkbenchEvent('mousedown');
  await act(async () => { backdrop.dispatchEvent(down); });
  expect(down.defaultPrevented).toBe(true);
  expect(panel()).toBeUndefined();
  expect(focus() === trigger).toBe(true);
  expect(animateDialog).toHaveBeenCalledTimes(3);
});

it.each([false, true])('closes only the order dialog on first Escape (focus lost=%s)', async lostFocus => {
  const trigger = await open();
  const outer = panel()!;
  const settings = outer.elements('button').find(el => el.getAttribute('aria-haspopup') === 'dialog')!;
  const inner = outer.elements('dialog')[0];
  // The test DOM has no native showModal, focus restoration or Escape default action.
  let previous: WorkbenchElement;
  const native = Object.assign(inner, {
    open: false,
    showModal() {
      previous = focus();
      this.open = true;
      inner.elements('button')[0].focus();
    },
    close() {
      this.open = false;
      previous.focus();
    },
  });
  await act(async () => settings.click());
  expect(native.open).toBe(true);
  expect(inner.contains(focus())).toBe(true);
  const first = focus();
  expect((await press('Tab', { shiftKey: true })).defaultPrevented).toBe(true);
  expect(focus() === inner.querySelectorAll().at(-1)).toBe(true);
  expect((await press('Tab')).defaultPrevented).toBe(true);
  expect(focus() === first).toBe(true);
  // Removing a focused quiet-period control can leave the next key targeted at body.
  if (lostFocus) dom.document.body.focus();
  const escape = await press('Escape');
  if (!escape.defaultPrevented && native.open) native.close();
  expect(native.open).toBe(false);
  expect(panel() === outer).toBe(true);
  expect(focus() === settings).toBe(true);
  await press('Escape');
  expect(panel()).toBeUndefined();
  expect(focus() === trigger).toBe(true);
  expect(animateDialog).toHaveBeenCalledTimes(1);
});

it('leaves focus, Tab, Escape and entry motion to the host in page mode', async () => {
  const onClose = vi.fn();
  const other = dom.document.body.appendChild(dom.document.createElement('button'));
  other.focus();
  await act(async () => root.render(createElement(ResidentAssistModal, {
    open: true, variant: 'page', onClose, hotkeyLabel: 'F9',
  })));
  expect(panel()).toBeUndefined();
  expect(focus()).toBe(other);
  expect((await press('Tab')).defaultPrevented).toBe(false);
  expect((await press('Escape')).defaultPrevented).toBe(false);
  expect(onClose).not.toHaveBeenCalled();
  expect(animateDialog).not.toHaveBeenCalled();
});

it('shows the paused-today star-order status badge only when star_orders is 3/3 today and enabled', async () => {
  await i18n.changeLanguage('zh-CN');
  explorationMock.enabled = true;
  explorationMock.status = 'running';
  const now = Date.now();
  const renderPage = async () => {
    await act(async () => root.render(createElement(ResidentAssistModal, {
      open: true, variant: 'page', onClose: vi.fn(), hotkeyLabel: 'F9',
    })));
  };
  const pausedBadge = () =>
    dom.document.body.elements().find((el) => el.getAttribute('data-star-order-paused-today') === 'true');
  const starOrderActiveDot = () => {
    const label = dom.document.body.elements('span').find(
      (el) => el.textContent === i18n.t('residentAssist.features.AssistStarOrder.label'),
    );
    return label?.parentNode?.elements('span').find((el) => el.getAttribute('class')?.includes('bg-accent'));
  };
  const expectedText = i18n.t('residentAssist.features.AssistStarOrder.pausedByChecklist', {
    done: STAR_ORDERS_MAX_STEPS,
    max: STAR_ORDERS_MAX_STEPS,
  });

  // 0/3 -> hidden, live running dot shown
  await renderPage();
  expect(pausedBadge()).toBeUndefined();
  expect(starOrderActiveDot()).toBeDefined();

  // 2/3 -> still hidden, live running dot still shown
  await act(async () => {
    useDailyChecklistStore.getState().setItemCount(
      STAR_ORDERS_CHECKLIST_ITEM_ID, 2, STAR_ORDERS_MAX_STEPS, 'server_daily', 'cn', now,
    );
  });
  expect(pausedBadge()).toBeUndefined();
  expect(starOrderActiveDot()).toBeDefined();

  // 3/3 -> live-updates to show subtle status hint, hides live accent dot, and keeps mute untouched
  await act(async () => {
    useDailyChecklistStore.getState().setItemCount(
      STAR_ORDERS_CHECKLIST_ITEM_ID, 3, STAR_ORDERS_MAX_STEPS, 'server_daily', 'cn', now,
    );
  });
  expect(pausedBadge()).toBeDefined();
  expect(pausedBadge()!.textContent).toContain(expectedText);
  expect(starOrderActiveDot()).toBeUndefined();
  expect(appMock.explorationSettings.starOrderMuted).toBe(false);

  // Uncheck back to 2/3 -> hides badge and restores live accent dot immediately
  await act(async () => {
    useDailyChecklistStore.getState().clickStep(
      STAR_ORDERS_CHECKLIST_ITEM_ID, 3, STAR_ORDERS_MAX_STEPS, 'server_daily', 'cn', now,
    );
  });
  expect(pausedBadge()).toBeUndefined();
  expect(starOrderActiveDot()).toBeDefined();

  // Mark 3/3 again, then verify server isolation (asia != cn) and toggle-off behavior
  await act(async () => {
    useDailyChecklistStore.getState().setItemCount(
      STAR_ORDERS_CHECKLIST_ITEM_ID, 3, STAR_ORDERS_MAX_STEPS, 'server_daily', 'cn', now,
    );
  });
  expect(pausedBadge()).toBeDefined();

  appMock.gameServer = 'asia';
  await renderPage();
  expect(pausedBadge()).toBeUndefined();
  expect(starOrderActiveDot()).toBeDefined();

  appMock.gameServer = 'cn';
  appMock.explorationSettings = { AssistStarOrder: false, starOrderMuted: false };
  await renderPage();
  expect(pausedBadge()).toBeUndefined();
});

it('does not re-render useStarOrdersCompletedToday subscribers on unrelated checklist updates', async () => {
  let renders = 0;
  const now = Date.now();
  function Probe() {
    renders += 1;
    useStarOrdersCompletedToday('cn', false);
    return null;
  }
  await act(async () => root.render(createElement(Probe)));
  expect(renders).toBe(1);

  await act(async () => {
    useDailyChecklistStore.getState().toggleItem('buy_star_anchors', 1, 'server_daily', 'cn', now);
    useDailyChecklistStore.getState().setItemCount(
      STAR_ORDERS_CHECKLIST_ITEM_ID, 2, STAR_ORDERS_MAX_STEPS, 'server_daily', 'cn', now,
    );
  });
  expect(renders).toBe(1);

  await act(async () => {
    useDailyChecklistStore.getState().setItemCount(
      STAR_ORDERS_CHECKLIST_ITEM_ID, 3, STAR_ORDERS_MAX_STEPS, 'server_daily', 'cn', now,
    );
  });
  expect(renders).toBe(2);
});
