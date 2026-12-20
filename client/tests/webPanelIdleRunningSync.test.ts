import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAllStates: vi.fn(),
  state: {
    instances: [] as Array<{ id: string; isRunning: boolean; activeRunId?: string }>,
    restoreBackendStates: vi.fn(),
    updateInstance: vi.fn(),
    setInstanceCurrentTaskId: vi.fn(),
    clearScheduleExecution: vi.fn(),
    setInstanceTaskStatus: vi.fn(),
    registerTaskIdName: vi.fn(),
  },
}));

vi.mock('@/stores/appStore', () => ({
  useAppStore: { getState: () => mocks.state },
}));

vi.mock('@/services/maaService', () => ({
  maaService: {
    getAllStates: mocks.getAllStates,
  },
}));

import {
  bindRuntimeStateResync,
  isPreActionActiveInSnapshot,
  onRuntimeSnapshotSynced,
  reconcileBusyBeforeStart,
  refreshBackendStates,
  type RuntimeStatesSnapshot,
} from '@/services/taskRuntimeSync';

function makeSnapshot(
  instances: Record<string, { isRunning: boolean; activeRunId?: string }>,
): RuntimeStatesSnapshot {
  const mapped: RuntimeStatesSnapshot['instances'] = {};
  for (const [id, item] of Object.entries(instances)) {
    mapped[id] = {
      connected: true,
      resourceLoaded: true,
      taskerInited: true,
      isRunning: item.isRunning,
      activeRun: item.activeRunId
        ? { id: item.activeRunId, trigger: 'manual', startedAt: 1000 }
        : undefined,
      taskRunState: {
        statuses: {},
        mappings: {},
        pendingTaskIds: [],
        currentTaskIndex: 0,
        overallStatus: null,
      },
    };
  }
  return {
    instances: mapped,
    cachedAdbDevices: [],
    cachedWin32Windows: [],
    cachedWlrootsSockets: [],
    cachedGamescopeInstances: [],
  };
}

class FakeEventTarget {
  private listeners = new Map<string, Set<(event: Event) => void>>();

  addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    const fn = typeof listener === 'function' ? listener : listener.handleEvent.bind(listener);
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    const fn = typeof listener === 'function' ? listener : listener.handleEvent.bind(listener);
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type: string, event: Partial<PageTransitionEvent> = {}) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(event as Event);
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.state.instances = [
    { id: 'auto-cook', isRunning: false },
    { id: 'daily', isRunning: false },
  ];
  mocks.state.restoreBackendStates.mockImplementation(
    (
      snapshot: RuntimeStatesSnapshot,
      options?: { skipRunningState?: boolean; skipRunningFor?: ReadonlySet<string> },
    ) => {
      if (options?.skipRunningState) return;
      for (const inst of mocks.state.instances) {
        if (options?.skipRunningFor?.has(inst.id)) continue;
        const backend = snapshot.instances[inst.id];
        inst.isRunning = Boolean(backend?.isRunning);
        inst.activeRunId = backend?.activeRun?.id;
      }
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Web panel idle/alreadyRunning reconciliation (Issue #875)', () => {
  it('reconciles stale local isRunning after missed run-finished and allows starting', async () => {
    // 手机浏览器切后台漏收 run-finished，本地缓存仍停留在运行中
    mocks.state.instances = [
      { id: 'auto-cook', isRunning: true, activeRunId: 'run-old' },
      { id: 'daily', isRunning: false },
    ];
    mocks.getAllStates.mockResolvedValueOnce(
      makeSnapshot({ 'auto-cook': { isRunning: false } }),
    );

    const decision = await reconcileBusyBeforeStart({
      targetInstanceId: 'auto-cook',
      preAction: null,
      starVisitBusy: false,
    });

    expect(decision).toEqual({
      blocked: false,
      reconciled: true,
      clearedStaleState: true,
    });
    expect(mocks.state.instances[0].isRunning).toBe(false);
    expect(mocks.state.restoreBackendStates).toHaveBeenCalledTimes(1);
  });

  it('reconciles stale isRunning on another tab or destroyed instance and allows starting', async () => {
    mocks.state.instances = [
      { id: 'auto-cook', isRunning: false },
      { id: 'daily', isRunning: true, activeRunId: 'run-stale-other' },
    ];
    // 后端快照里 daily 已销毁/不存在，自动做饭空闲
    mocks.getAllStates.mockResolvedValueOnce(
      makeSnapshot({ 'auto-cook': { isRunning: false } }),
    );

    const decision = await reconcileBusyBeforeStart({
      targetInstanceId: 'auto-cook',
      preAction: null,
      starVisitBusy: false,
    });

    expect(decision).toEqual({
      blocked: false,
      reconciled: true,
      clearedStaleState: true,
    });
    expect(mocks.state.instances[1].isRunning).toBe(false);
  });

  it('clears stale local preAction control when backend confirms idle and unblocks start', async () => {
    mocks.state.instances = [{ id: 'auto-cook', isRunning: false }];
    mocks.getAllStates.mockResolvedValueOnce(
      makeSnapshot({ 'auto-cook': { isRunning: false } }),
    );
    const clearStalePreAction = vi.fn();

    const decision = await reconcileBusyBeforeStart({
      targetInstanceId: 'auto-cook',
      preAction: { instanceId: 'auto-cook', runId: 'run-expired-prep' },
      starVisitBusy: false,
      onClearStalePreAction: clearStalePreAction,
    });

    expect(decision).toEqual({
      blocked: false,
      reconciled: true,
      clearedStaleState: true,
    });
    expect(clearStalePreAction).toHaveBeenCalledTimes(1);
  });

  it('syncs UI state and blocks start when backend confirms an instance is genuinely running', async () => {
    // 本地误以为是 auto-cook 残留，实际后端正在运行 daily
    mocks.state.instances = [
      { id: 'auto-cook', isRunning: true, activeRunId: 'stale-run' },
      { id: 'daily', isRunning: false },
    ];
    mocks.getAllStates.mockResolvedValueOnce(
      makeSnapshot({
        'auto-cook': { isRunning: false },
        daily: { isRunning: true, activeRunId: 'run-live-daily' },
      }),
    );
    const clearStalePreAction = vi.fn();

    const decision = await reconcileBusyBeforeStart({
      targetInstanceId: 'auto-cook',
      preAction: { instanceId: 'auto-cook', runId: 'stale-run' },
      starVisitBusy: false,
      onClearStalePreAction: clearStalePreAction,
    });

    expect(decision).toEqual({
      blocked: true,
      reconciled: true,
      reason: 'backend_running',
      runningInstanceIds: ['daily'],
    });
    // 本地状态已同步为后端真相：auto-cook 清为空闲，daily 显示运行中，且旧前置态已清理
    expect(mocks.state.instances[0].isRunning).toBe(false);
    expect(mocks.state.instances[1].isRunning).toBe(true);
    expect(clearStalePreAction).toHaveBeenCalledTimes(1);
  });

  it('keeps active preAction control untouched and blocks when backend confirms the same runId is active', async () => {
    mocks.state.instances = [{ id: 'auto-cook', isRunning: true, activeRunId: 'run-prep' }];
    mocks.getAllStates.mockResolvedValueOnce(
      makeSnapshot({ 'auto-cook': { isRunning: true, activeRunId: 'run-prep' } }),
    );
    const clearStalePreAction = vi.fn();

    const decision = await reconcileBusyBeforeStart({
      targetInstanceId: 'auto-cook',
      preAction: { instanceId: 'auto-cook', runId: 'run-prep' },
      starVisitBusy: false,
      onClearStalePreAction: clearStalePreAction,
    });

    expect(decision).toEqual({
      blocked: true,
      reconciled: true,
      reason: 'backend_running',
      runningInstanceIds: ['auto-cook'],
    });
    expect(clearStalePreAction).not.toHaveBeenCalled();
  });

  it('fails closed without clearing preAction when backend snapshot is unavailable', async () => {
    vi.useFakeTimers();
    mocks.state.instances = [{ id: 'auto-cook', isRunning: true }];
    mocks.getAllStates.mockResolvedValue(null);
    const clearStalePreAction = vi.fn();

    const promise = reconcileBusyBeforeStart({
      targetInstanceId: 'auto-cook',
      preAction: { instanceId: 'auto-cook', runId: 'run-1' },
      starVisitBusy: false,
      onClearStalePreAction: clearStalePreAction,
    });
    await vi.advanceTimersByTimeAsync(350);
    const decision = await promise;

    expect(decision).toEqual({
      blocked: true,
      reconciled: false,
      reason: 'snapshot_unavailable',
      runningInstanceIds: ['auto-cook'],
    });
    expect(clearStalePreAction).not.toHaveBeenCalled();
    // 清理本用例遗留的退避重试定时器，避免影响后续测试
    mocks.getAllStates.mockResolvedValueOnce(makeSnapshot({ 'auto-cook': { isRunning: false } }));
    await vi.advanceTimersByTimeAsync(1000);
  });

  it('fast-paths without backend call when local state is idle and starVisit is idle', async () => {
    const decision = await reconcileBusyBeforeStart({
      targetInstanceId: 'auto-cook',
      preAction: null,
      starVisitBusy: false,
    });

    expect(decision).toEqual({
      blocked: false,
      reconciled: false,
      clearedStaleState: false,
    });
    expect(mocks.getAllStates).not.toHaveBeenCalled();
  });

  it('blocks immediately when starVisitBusy is true', async () => {
    const decision = await reconcileBusyBeforeStart({
      targetInstanceId: 'auto-cook',
      preAction: null,
      starVisitBusy: true,
    });

    expect(decision).toEqual({
      blocked: true,
      reconciled: false,
      reason: 'star_visit',
      runningInstanceIds: [],
    });
    expect(mocks.getAllStates).not.toHaveBeenCalled();
  });

  it('evaluates isPreActionActiveInSnapshot accurately across idle, active, and replaced runs', () => {
    const idleSnap = makeSnapshot({ 'auto-cook': { isRunning: false } });
    const activeSnap = makeSnapshot({ 'auto-cook': { isRunning: true, activeRunId: 'run-2' } });

    expect(isPreActionActiveInSnapshot(null, activeSnap)).toBe(false);
    expect(isPreActionActiveInSnapshot({ instanceId: 'auto-cook', runId: 'run-1' }, idleSnap)).toBe(false);
    expect(isPreActionActiveInSnapshot({ instanceId: 'auto-cook', runId: 'run-1' }, activeSnap)).toBe(false);
    expect(isPreActionActiveInSnapshot({ instanceId: 'auto-cook', runId: 'run-2' }, activeSnap)).toBe(true);
    expect(isPreActionActiveInSnapshot({ instanceId: 'auto-cook' }, activeSnap)).toBe(true);
  });

  it('notifies onRuntimeSnapshotSynced on running-state sync and retries transient run-finished fetch failures', async () => {
    vi.useFakeTimers();
    const seen: RuntimeStatesSnapshot[] = [];
    const unsub = onRuntimeSnapshotSynced((snap) => seen.push(snap));
    try {
      // skipRunningState=true（如 connected）不触发权威运行快照清理回调
      mocks.getAllStates.mockResolvedValueOnce(makeSnapshot({ 'auto-cook': { isRunning: false } }));
      await refreshBackendStates(false);
      expect(seen).toHaveLength(0);

      // run-finished 刷新遇到短暂断网（前两次失败），1s 后自动退避重试并通知清理陈旧前置态
      mocks.state.instances = [{ id: 'auto-cook', isRunning: true }];
      mocks.getAllStates
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(makeSnapshot({ 'auto-cook': { isRunning: false } }));

      const firstAttempt = refreshBackendStates(true);
      await vi.advanceTimersByTimeAsync(350);
      await expect(firstAttempt).resolves.toBe(false);
      expect(mocks.state.instances[0].isRunning).toBe(true);
      expect(seen).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1000);
      expect(mocks.state.instances[0].isRunning).toBe(false);
      expect(seen).toHaveLength(1);
    } finally {
      unsub();
    }
  });
});

describe('bindRuntimeStateResync foreground & WebSocket recovery', () => {
  it('resyncs runtime state and nudges WebSocket on visibilitychange, focus, pageshow, online, and WS open', () => {
    const win = new FakeEventTarget();
    const docTarget = new FakeEventTarget();
    let visibilityState: DocumentVisibilityState = 'hidden';
    Object.defineProperty(docTarget, 'visibilityState', {
      configurable: true,
      get: () => visibilityState,
    });
    const doc = docTarget as FakeEventTarget & { readonly visibilityState: DocumentVisibilityState };
    let currentTime = 10_000;
    let wsStatusHandler: ((connected: boolean) => void) | null = null;
    const unsubWs = vi.fn();
    const ensureWsConnected = vi.fn();
    const refresh = vi.fn(async () => true);

    const dispose = bindRuntimeStateResync({
      isDesktop: false,
      refresh,
      ensureWsConnected,
      subscribeWsStatus: (handler) => {
        wsStatusHandler = handler;
        return unsubWs;
      },
      minIntervalMs: 400,
      now: () => currentTime,
      win: win as unknown as Window,
      doc: doc as unknown as Document,
    });

    // 切后台不触发刷新
    docTarget.dispatch('visibilitychange');
    expect(refresh).not.toHaveBeenCalled();

    // 切回前台触发一次刷新并唤醒 WS
    visibilityState = 'visible';
    docTarget.dispatch('visibilitychange');
    expect(ensureWsConnected).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);

    // 50ms 内紧跟的 focus 被节流合并，不重复打爆接口，但仍检查 WS
    currentTime += 50;
    win.dispatch('focus');
    expect(ensureWsConnected).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledTimes(1);

    // 超过节流窗口后 focus 再次触发刷新
    currentTime += 500;
    win.dispatch('focus');
    expect(refresh).toHaveBeenCalledTimes(2);

    // BFCache pageshow(persisted=true) 与 online 强制刷新；persisted=false 忽略
    win.dispatch('pageshow', { persisted: false });
    expect(refresh).toHaveBeenCalledTimes(2);
    win.dispatch('pageshow', { persisted: true });
    expect(refresh).toHaveBeenCalledTimes(3);
    win.dispatch('online');
    expect(refresh).toHaveBeenCalledTimes(4);

    // WebSocket 建连成功强制拉取快照补齐建连窗口；断开不触发
    wsStatusHandler?.(false);
    expect(refresh).toHaveBeenCalledTimes(4);
    wsStatusHandler?.(true);
    expect(refresh).toHaveBeenCalledTimes(5);

    dispose();
    expect(unsubWs).toHaveBeenCalledTimes(1);
    expect(win.listenerCount('focus')).toBe(0);
    expect(win.listenerCount('pageshow')).toBe(0);
    expect(win.listenerCount('online')).toBe(0);
    expect(docTarget.listenerCount('visibilitychange')).toBe(0);
  });

  it('skips WebSocket hooks in desktop mode while keeping foreground focus/visibility sync', () => {
    const win = new FakeEventTarget();
    const docTarget = new FakeEventTarget();
    const doc = Object.assign(docTarget, { visibilityState: 'visible' as DocumentVisibilityState });
    const ensureWsConnected = vi.fn();
    const subscribeWsStatus = vi.fn(() => () => {});
    const refresh = vi.fn(async () => true);

    const dispose = bindRuntimeStateResync({
      isDesktop: true,
      refresh,
      ensureWsConnected,
      subscribeWsStatus,
      win: win as unknown as Window,
      doc: doc as unknown as Document,
    });

    win.dispatch('focus');
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(ensureWsConnected).not.toHaveBeenCalled();
    expect(subscribeWsStatus).not.toHaveBeenCalled();
    dispose();
  });
});
