import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({
  listen: vi.fn().mockResolvedValue(() => {}),
  invoke: vi.fn().mockResolvedValue(undefined),
  submit: vi.fn().mockResolvedValue({ outcome: 'accepted' }),
  cancel: vi.fn().mockResolvedValue(undefined),
  begin: vi.fn(),
  master: { enabled: true },
  app: {
    gameServer: 'cn' as 'cn' | 'asia' | 'us' | 'eu' | 'cht',
    explorationSettings: { AssistStarOrder: true, starOrderMuted: true, AssistDialogue: false } as {
      AssistStarOrder: boolean;
      starOrderMuted: boolean;
      AssistDialogue: boolean;
      starOrderOptions?: { fishing: boolean; minimum: number; quiet?: boolean; from?: number; until?: number };
    },
    backendOS: 'windows',
    fishingOverlay: { enabled: false, islandTheme: 'system' },
    theme: 'dark',
    debugOverlay: { enabled: true, showMode: 'whenRunning', opacity: 100 },
    instances: [] as { isRunning: boolean }[],
    externalNotification: { delivery: { enable: true, detailLevel: 'compact' } },
  },
  cleanups: [] as (() => void)[],
  rerenderCount: 0,
}));
vi.mock('react', () => ({
  useState: (initial: unknown) => [
    typeof initial === 'function' ? (initial as () => unknown)() : initial,
    () => { host.rerenderCount += 1; },
  ],
  useMemo: (run: () => unknown) => run(),
  useEffect: (run: () => void | (() => void)) => {
    const cleanup = run();
    if (typeof cleanup === 'function') host.cleanups.push(cleanup);
  },
  useRef: (current: unknown) => ({ current }),
}));
vi.mock('zustand', async (original) => {
  const actual = await original<typeof import('zustand')>();
  return {
    ...actual,
    create: (initializer: Parameters<typeof actual.createStore>[0]) => {
      const store = actual.createStore(initializer);
      return Object.assign(
        (select?: (s: unknown) => unknown) => (select ? select(store.getState()) : store.getState()),
        store,
      );
    },
  };
});
vi.mock('zustand/react/shallow', () => ({ useShallow: (select: unknown) => select }));
vi.mock('@/utils/paths', () => ({ isTauri: () => true, isWindowsOS: () => true }));
vi.mock('@tauri-apps/api/event', () => ({ listen: host.listen }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: host.invoke }));
vi.mock('@/types/exploration', async (original) => ({
  ...await original<typeof import('@/types/exploration')>(),
  canRemindStarOrder: true,
}));
vi.mock('@/services/explorationService', () => ({
  useExplorationStore: Object.assign((select: (s: typeof host.master) => unknown) => select(host.master), { getState: () => host.master }),
}));
vi.mock('@/stores/appStore', () => ({
  useAppStore: Object.assign((select: (s: typeof host.app) => unknown) => select(host.app), { getState: () => host.app }),
}));
vi.mock('@/i18n', () => ({ default: { language: 'zh-CN', t: (key: string) => key.endsWith('.hidden') ? '未知料理' : key.endsWith('.planet') ? '未知星球' : key } }));

vi.mock('@/services/subscriptionNotification', () => ({
  beginSubscriptionNotification: host.begin,
}));
vi.mock('@/utils/logger', () => ({ loggers: { app: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } } }));

import { DebugOverlaySyncBridge } from '@/components/DebugOverlaySyncBridge';
import { nextGameDay } from '@/catalog/gameClock';
import i18n from '@/i18n';
import { useStarOrderReminder, quoteText } from '@/hooks/app/useStarOrderReminder';
import { STAR_ORDERS_CHECKLIST_ITEM_ID, STAR_ORDERS_MAX_STEPS } from '@/records/dailyChecklist';
import { useDailyChecklistStore } from '@/records/dailyChecklist/store';

let storageData: Map<string, string>;

beforeEach(() => {
  while (host.cleanups.length > 0) host.cleanups.pop()?.();
  host.rerenderCount = 0;
  host.master.enabled = true;
  host.app.gameServer = 'cn';
  host.app.explorationSettings.AssistStarOrder = true;
  host.app.explorationSettings.starOrderMuted = true;
  storageData = new Map<string, string>();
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
  vi.clearAllMocks();
});

afterEach(() => {
  while (host.cleanups.length > 0) host.cleanups.pop()?.();
  vi.unstubAllGlobals();
});

function subscribe() {
  useStarOrderReminder();
  return host.listen.mock.calls.find(([event]) => event === 'star-order-hour')![1];
}

it('does not request recipients when automatic delivery is disabled or send without a plan', async () => {
  const receive = subscribe();
  const now = vi.spyOn(Date, 'now').mockReturnValue(3_600_000);
  try {
    host.app.externalNotification.delivery.enable = false;
    await receive({ payload: 1 });
    expect(host.begin).not.toHaveBeenCalled();
    host.app.externalNotification.delivery.enable = true;
    host.begin.mockResolvedValueOnce(null);
    await receive({ payload: 1 });
    expect(host.begin).toHaveBeenCalledExactlyOnceWith('starOrder');
    expect(host.submit).not.toHaveBeenCalled();
  } finally {
    host.app.externalNotification.delivery.enable = true;
    now.mockRestore();
  }
});

it.each([-5_000, -1, 0, 59_999])('allows clock skew but rejects stale events (offset %i ms)', async (offsetMs) => {
  host.begin.mockResolvedValue({ submit: host.submit, cancel: host.cancel });
  const receive = subscribe();
  const now = vi.spyOn(Date, 'now');
  const hourStart = Date.UTC(2026, 0, 1, 12);
  const event = { payload: hourStart / 3_600_000 };
  try {
    for (const offset of [-5_001, 60_000, 600_000, 3_600_000]) {
      now.mockReturnValue(hourStart + offset);
      await receive(event);
    }
    expect(host.begin).not.toHaveBeenCalled();
    now.mockReturnValue(hourStart + offsetMs);
    await receive(event);
    expect(host.begin).toHaveBeenCalledWith('starOrder');
    expect(host.submit).toHaveBeenCalledExactlyOnceWith(
      'residentAssist.features.AssistStarOrder.title', 'residentAssist.features.AssistStarOrder.message',
    );
    expect(host.cancel).toHaveBeenCalledTimes(1);
  } finally {
    now.mockRestore();
  }
});

it('rechecks F9 and expiry after the host captures recipients, releasing unused plans', async () => {
  const receive = subscribe();
  const now = vi.spyOn(Date, 'now').mockReturnValue(3_600_000);
  const submit = vi.fn();
  const cancel = vi.fn();
  try {
    for (const change of [() => { host.master.enabled = false; }, () => now.mockReturnValue(3_660_000)]) {
      host.master.enabled = true;
      host.begin.mockImplementationOnce(async () => { change(); return { submit, cancel }; });
      await receive({ payload: 1 });
    }
    expect(submit).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(2);
  } finally {
    host.master.enabled = true;
    now.mockRestore();
  }
});

it('keeps the task-only debug overlay hidden for the clock alone, without hiding real tasks', () => {
  const sync = () => {
    DebugOverlaySyncBridge({ ready: true });
    return host.invoke.mock.calls.at(-1)?.[1].options;
  };
  try {
    expect(sync()).toMatchObject({ taskRunning: false, visible: false });
    host.app.explorationSettings.AssistDialogue = true;
    expect(sync()).toMatchObject({ taskRunning: true, visible: true });
    host.app.explorationSettings.AssistDialogue = false;
    host.app.instances = [{ isRunning: true }];
    expect(sync()).toMatchObject({ taskRunning: true, visible: true });
    host.app.instances = [];
    host.app.debugOverlay.showMode = 'always';
    expect(sync()).toMatchObject({ taskRunning: false, visible: true });
  } finally {
    host.app.explorationSettings.AssistDialogue = false;
    host.app.instances = [];
    host.app.debugOverlay.showMode = 'whenRunning';
  }
});

it('sends only textual details for a filtered hidden order using the existing subscription', async () => {
  host.begin.mockResolvedValue({ submit: host.submit, cancel: host.cancel });
  const now = vi.spyOn(Date, 'now').mockReturnValue(3_612_000);
  Object.assign(host.app.explorationSettings, {starOrderOptions: {fishing: true, minimum: 600}});
  try {
    subscribe();
    const receive = host.listen.mock.calls.find(([key]) => key === 'star-order-quote')![1];
    const event = {payload: {hour: 1, remaining: 1, partial: false,
      orders: [{price: 600, name: '鹤玉', dish: '接单后揭晓'}]}};
    await receive(event);
    expect(host.begin).toHaveBeenCalledWith('starOrder');
    expect(host.submit).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.stringContaining('① 鹤玉 · 未知料理'));
    expect(host.submit.mock.calls[0][1]).toContain('❓');
    await receive({payload: {...event.payload, orders: [{price: 400, name: '云果', dish: '海鲜粥'}]}});
    expect(host.begin).toHaveBeenCalledTimes(1);
    const mixed = {payload: {...event.payload, orders: [
      {price: 600, name: '来自未知星球', dish: '番茄烤薯饼', stock: 0, fee: 15, minutes: 50},
      {price: 800, name: '云果', dish: '海鲜粥', stock: 3},
    ]}};
    await receive(mixed);
    const body = host.submit.mock.calls[1][1];
    expect(body).toContain('① 云果 · 海鲜粥');
    expect(body).toContain('② 未知星球 · 番茄烤薯饼');
    expect(body).toContain('✅');
    expect(body).toContain('❌');
    host.app.externalNotification.delivery.detailLevel = 'detailed';
    await receive(mixed);
    expect(host.submit.mock.calls[2][1]).toBe(body);
    expect(host.submit.mock.calls[1][1]).toContain('50');
    expect(host.submit.mock.calls[1][1]).toContain('+15');
    now.mockReturnValue(3_660_000);
    await receive(event);
    expect(host.submit).toHaveBeenCalledTimes(3);
  } finally {
    host.app.externalNotification.delivery.detailLevel = 'compact';
    Reflect.deleteProperty(host.app.explorationSettings, 'starOrderOptions');
    now.mockRestore();
  }
});


it('localizes known names without replacing an unknown player or inventing stock', () => {
  const quote = {hour:1,remaining:1,partial:false,orders:[
    {price:300,name:'哈佩诺',dish:'肉饼蒸蛋',stock:0},
    {price:600,name:'小岛玩家',dish:'接单后揭晓',stock:null},
  ]};
  try {
    i18n.language = 'zh-TW';
    expect(quoteText(quote)).toContain('哈佩諾 · 肉餅蒸蛋');
    i18n.language = 'en-US';
    expect(quoteText(quote)).toContain('Harpeno · Steamed Eggs with Meat Patty');
    expect(quoteText(quote)).toContain('小岛玩家');
    expect(quoteText(quote)).toContain('❓');
  } finally {
    i18n.language = 'zh-CN';
  }
});

it('keeps both hour and quote reminders active while daily star_orders count is 0, 1, or 2', async () => {
  host.begin.mockResolvedValue({ submit: host.submit, cancel: host.cancel });
  const day1NoonUtc = Date.UTC(2026, 4, 10, 4, 0, 0); // 12:00 UTC+8 (CN server)
  const hour = day1NoonUtc / 3_600_000;
  const now = vi.spyOn(Date, 'now').mockReturnValue(day1NoonUtc + 5_000);
  host.app.explorationSettings.starOrderOptions = { fishing: true, minimum: 600 };
  const quote = {
    payload: {
      hour,
      remaining: 2,
      partial: false,
      orders: [{ price: 800, name: '云果', dish: '海鲜粥', stock: 1 }],
    },
  };
  try {
    for (const count of [0, 1, 2]) {
      vi.clearAllMocks();
      useDailyChecklistStore.getState().setItemCount(
        STAR_ORDERS_CHECKLIST_ITEM_ID,
        count,
        STAR_ORDERS_MAX_STEPS,
        'server_daily',
        'cn',
        day1NoonUtc,
      );
      useStarOrderReminder();
      expect(host.invoke).toHaveBeenCalledWith(
        'sync_star_order_reminder',
        expect.objectContaining({ enabled: true, muted: true, pausedUntilHour: null }),
      );
      const onHour = host.listen.mock.calls.find(([event]) => event === 'star-order-hour')![1];
      const onQuote = host.listen.mock.calls.find(([event]) => event === 'star-order-quote')![1];
      await onHour({ payload: hour });
      await onQuote(quote);
      expect(host.begin).toHaveBeenCalledTimes(2);
      expect(host.submit).toHaveBeenCalledTimes(2);
    }
  } finally {
    delete host.app.explorationSettings.starOrderOptions;
    now.mockRestore();
  }
});

it('pauses both hour and quote reminders at 3/3 without mutating user settings, and resumes on uncheck', async () => {
  host.begin.mockResolvedValue({ submit: host.submit, cancel: host.cancel });
  const day1NoonUtc = Date.UTC(2026, 4, 10, 4, 0, 0); // 12:00 UTC+8 (CN server)
  const expectedPauseUntilHour = Math.floor(nextGameDay(day1NoonUtc, 'cn') / 3_600_000);
  const hour = day1NoonUtc / 3_600_000;
  const now = vi.spyOn(Date, 'now').mockReturnValue(day1NoonUtc + 5_000);
  const initialOptions = { fishing: true, minimum: 600, quiet: true, from: 23, until: 8 };
  host.app.explorationSettings.starOrderMuted = false;
  host.app.explorationSettings.starOrderOptions = { ...initialOptions };
  const quote = {
    payload: {
      hour,
      remaining: 1,
      partial: false,
      orders: [{ price: 800, name: '云果', dish: '海鲜粥', stock: 1 }],
    },
  };
  try {
    // Mark star_orders 3/3 for today
    useDailyChecklistStore.getState().setItemCount(
      STAR_ORDERS_CHECKLIST_ITEM_ID,
      3,
      STAR_ORDERS_MAX_STEPS,
      'server_daily',
      'cn',
      day1NoonUtc,
    );
    useStarOrderReminder();
    expect(host.invoke).toHaveBeenCalledWith(
      'sync_star_order_reminder',
      expect.objectContaining({ enabled: true, muted: false, pausedUntilHour: expectedPauseUntilHour }),
    );
    // User settings & F9 master remain untouched
    expect(host.master.enabled).toBe(true);
    expect(host.app.explorationSettings.AssistStarOrder).toBe(true);
    expect(host.app.explorationSettings.starOrderMuted).toBe(false);
    expect(host.app.explorationSettings.starOrderOptions).toEqual(initialOptions);

    const onHour = host.listen.mock.calls.find(([event]) => event === 'star-order-hour')![1];
    const onQuote = host.listen.mock.calls.find(([event]) => event === 'star-order-quote')![1];
    await onHour({ payload: hour });
    await onQuote(quote);
    expect(host.begin).not.toHaveBeenCalled();
    expect(host.submit).not.toHaveBeenCalled();

    // Uncheck back to 2/3 on the same day -> resumes immediately
    vi.clearAllMocks();
    useDailyChecklistStore.getState().clickStep(
      STAR_ORDERS_CHECKLIST_ITEM_ID,
      3,
      STAR_ORDERS_MAX_STEPS,
      'server_daily',
      'cn',
      day1NoonUtc,
    );
    expect(
      useDailyChecklistStore.getState().getItemCount(STAR_ORDERS_CHECKLIST_ITEM_ID, 'server_daily', 'cn', day1NoonUtc),
    ).toBe(2);

    useStarOrderReminder();
    expect(host.invoke).toHaveBeenCalledWith(
      'sync_star_order_reminder',
      expect.objectContaining({ enabled: true, muted: false, pausedUntilHour: null }),
    );
    const resumedHour = host.listen.mock.calls.find(([event]) => event === 'star-order-hour')![1];
    const resumedQuote = host.listen.mock.calls.find(([event]) => event === 'star-order-quote')![1];
    await resumedHour({ payload: hour });
    await resumedQuote(quote);
    expect(host.begin).toHaveBeenCalledTimes(2);
    expect(host.submit).toHaveBeenCalledTimes(2);
  } finally {
    host.app.explorationSettings.starOrderMuted = true;
    delete host.app.explorationSettings.starOrderOptions;
    now.mockRestore();
  }
});

it('rechecks daily star_orders completion after host recipient capture for both hour and quote events', async () => {
  const day1NoonUtc = Date.UTC(2026, 4, 10, 4, 0, 0);
  const hour = day1NoonUtc / 3_600_000;
  const now = vi.spyOn(Date, 'now').mockReturnValue(day1NoonUtc + 1_000);
  host.app.explorationSettings.starOrderOptions = { fishing: true, minimum: 600 };
  const submit = vi.fn();
  const cancel = vi.fn();
  try {
    useStarOrderReminder();
    const onHour = host.listen.mock.calls.find(([event]) => event === 'star-order-hour')![1];
    const onQuote = host.listen.mock.calls.find(([event]) => event === 'star-order-quote')![1];

    host.begin.mockImplementationOnce(async () => {
      useDailyChecklistStore.getState().setItemCount(
        STAR_ORDERS_CHECKLIST_ITEM_ID,
        3,
        STAR_ORDERS_MAX_STEPS,
        'server_daily',
        'cn',
        day1NoonUtc,
      );
      return { submit, cancel };
    });
    await onHour({ payload: hour });
    expect(submit).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);

    // Reset back to 2/3, then complete 3/3 mid-flight during star-order-quote delivery
    useDailyChecklistStore.getState().setItemCount(
      STAR_ORDERS_CHECKLIST_ITEM_ID,
      2,
      STAR_ORDERS_MAX_STEPS,
      'server_daily',
      'cn',
      day1NoonUtc,
    );
    host.begin.mockImplementationOnce(async () => {
      useDailyChecklistStore.getState().setItemCount(
        STAR_ORDERS_CHECKLIST_ITEM_ID,
        3,
        STAR_ORDERS_MAX_STEPS,
        'server_daily',
        'cn',
        day1NoonUtc,
      );
      return { submit, cancel };
    });
    await onQuote({
      payload: {
        hour,
        remaining: 1,
        partial: false,
        orders: [{ price: 800, name: '云果', dish: '海鲜粥', stock: 1 }],
      },
    });
    expect(submit).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(2);
  } finally {
    delete host.app.explorationSettings.starOrderOptions;
    now.mockRestore();
  }
});

it('schedules zero rollover timers when < 3/3 or inactive, and clears timers on unmount', () => {
  vi.useFakeTimers();
  const day1NoonUtc = Date.UTC(2026, 4, 10, 4, 0, 0);
  try {
    vi.setSystemTime(day1NoonUtc);
    // Count < 3/3 -> zero timers
    useDailyChecklistStore.getState().setItemCount(
      STAR_ORDERS_CHECKLIST_ITEM_ID,
      2,
      STAR_ORDERS_MAX_STEPS,
      'server_daily',
      'cn',
      day1NoonUtc,
    );
    useStarOrderReminder();
    expect(vi.getTimerCount()).toBe(0);

    // Count 3/3 but master disabled -> zero timers
    useDailyChecklistStore.getState().setItemCount(
      STAR_ORDERS_CHECKLIST_ITEM_ID,
      3,
      STAR_ORDERS_MAX_STEPS,
      'server_daily',
      'cn',
      day1NoonUtc,
    );
    host.master.enabled = false;
    useStarOrderReminder();
    expect(vi.getTimerCount()).toBe(0);

    // Master enabled + 3/3 -> exactly 1 timer, cleared on unmount cleanup
    host.master.enabled = true;
    useStarOrderReminder();
    expect(vi.getTimerCount()).toBe(1);
    while (host.cleanups.length > 0) host.cleanups.pop()?.();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('resumes automatically after server-daily reset rollover (including server timezone & rollover clock skew)', async () => {
  vi.useFakeTimers();
  host.begin.mockResolvedValue({ submit: host.submit, cancel: host.cancel });
  host.app.explorationSettings.starOrderOptions = { fishing: true, minimum: 600 };
  // CN server (UTC+8): 2026-05-10 05:00 UTC+8 = 2026-05-09 21:00 UTC (still game day 2026-05-09)
  // Next game day begins at 2026-05-10 06:00 UTC+8 = 2026-05-09 22:00 UTC
  const beforeReset = Date.UTC(2026, 4, 9, 21, 59, 0);
  const resetAt = Date.UTC(2026, 4, 9, 22, 0, 0);
  const resetHour = resetAt / 3_600_000;
  try {
    vi.setSystemTime(beforeReset);
    useDailyChecklistStore.getState().setItemCount(
      STAR_ORDERS_CHECKLIST_ITEM_ID,
      3,
      STAR_ORDERS_MAX_STEPS,
      'server_daily',
      'cn',
      beforeReset,
    );

    useStarOrderReminder();
    expect(host.invoke).toHaveBeenLastCalledWith(
      'sync_star_order_reminder',
      expect.objectContaining({ enabled: true, pausedUntilHour: resetHour }),
    );
    const onHour = host.listen.mock.calls.find(([event]) => event === 'star-order-hour')![1];
    const onQuote = host.listen.mock.calls.find(([event]) => event === 'star-order-quote')![1];

    // Before reset at 05:00 UTC+8 -> skipped
    const hour5 = Date.UTC(2026, 4, 9, 21, 0, 0) / 3_600_000;
    vi.setSystemTime(hour5 * 3_600_000 + 2_000);
    await onHour({ payload: hour5 });
    await onQuote({
      payload: {
        hour: hour5,
        remaining: 1,
        partial: false,
        orders: [{ price: 800, name: '云果', dish: '海鲜粥', stock: 1 }],
      },
    });
    expect(host.begin).not.toHaveBeenCalled();

    // Advance timers across 06:00 UTC+8 rollover -> scheduled wakeup triggers rerender
    vi.setSystemTime(beforeReset);
    while (host.cleanups.length > 0) host.cleanups.pop()?.();
    host.rerenderCount = 0;
    useStarOrderReminder();
    vi.advanceTimersByTime(60_100);
    expect(host.rerenderCount).toBeGreaterThanOrEqual(1);

    // At 06:00 UTC+8 (new game day) -> enabled: true, pausedUntilHour: null, and both events send
    vi.setSystemTime(resetAt + 1_000);
    vi.clearAllMocks();
    useStarOrderReminder();
    expect(host.invoke).toHaveBeenLastCalledWith(
      'sync_star_order_reminder',
      expect.objectContaining({ enabled: true, pausedUntilHour: null }),
    );
    const onHourAfter = host.listen.mock.calls.find(([event]) => event === 'star-order-hour')![1];
    const onQuoteAfter = host.listen.mock.calls.find(([event]) => event === 'star-order-quote')![1];
    await onHourAfter({ payload: resetHour });
    await onQuoteAfter({
      payload: {
        hour: resetHour,
        remaining: 3,
        partial: false,
        orders: [{ price: 800, name: '云果', dish: '海鲜粥', stock: 1 }],
      },
    });
    expect(host.begin).toHaveBeenCalledTimes(2);
    expect(host.submit).toHaveBeenCalledTimes(2);

    // Clock skew edge case: WebView clock lags 500ms behind 06:00:00 rollover
    vi.clearAllMocks();
    vi.setSystemTime(resetAt - 500);
    await onHourAfter({ payload: resetHour });
    expect(host.submit).toHaveBeenCalledTimes(1);

    // Server isolation: US server (UTC-5) uses its own server_daily bucket
    vi.clearAllMocks();
    host.app.gameServer = 'us';
    vi.setSystemTime(beforeReset);
    useStarOrderReminder();
    expect(host.invoke).toHaveBeenLastCalledWith(
      'sync_star_order_reminder',
      expect.objectContaining({ enabled: true, pausedUntilHour: null }),
    );
  } finally {
    delete host.app.explorationSettings.starOrderOptions;
    vi.useRealTimers();
  }
});
