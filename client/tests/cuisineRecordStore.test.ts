import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CuisineRecord, CuisineRecordPatch, CuisineRecordView } from '@/services/cuisineRecordService';

const backend = vi.hoisted(() => ({
  records: new Map<string, CuisineRecord>(),
  active: 'CN:100001' as string,
  patches: [] as { key: string | null; patch: CuisineRecordPatch }[],
  onJournal: null as (() => void) | null,
}));

vi.mock('@/services/hostClient', () => ({
  watchJournal: (_event: string, listener: () => void) => {
    backend.onJournal = listener;
    return () => {
      if (backend.onJournal === listener) backend.onJournal = null;
    };
  },
}));
vi.mock('@/services/cuisineRecordService', async () => {
  const { applyPatch } = await import('@/stores/cuisineRecordStore');
  const empty = (): CuisineRecord => ({ schema_version: 1, cooking_level: null, recipes: {}, inventory: null, updated_at: null });
  const view = (key: string): CuisineRecordView => ({
    selected_key: key,
    active_key: backend.active,
    accounts: [],
    record: backend.records.get(key) ?? empty(),
  });
  return {
    fetchCuisineRecord: vi.fn(async (key: string | null) => view(key ?? backend.active)),
    updateCuisineRecord: vi.fn(async (key: string | null, patch: CuisineRecordPatch) => {
      const selected = key ?? backend.active;
      backend.patches.push({ key, patch });
      const next = applyPatch(view(selected), patch);
      backend.records.set(selected, next.record);
      return next;
    }),
  };
});

import { applyPatch, cuisineDishProgressStorage, useCuisineRecordStore } from '@/stores/cuisineRecordStore';
// 放在 store 后面：mock 工厂里要先拿到 store 的 applyPatch
import { fetchCuisineRecord, updateCuisineRecord } from '@/services/cuisineRecordService';
import { commitAlbumSync, planAlbumSync, setDishProgressStorage } from '@/utils/albumProgress';
import {
  LEGACY_OWNED_STORAGE_KEY,
  OWNED_MIGRATED_STORAGE_KEY,
  collectedRecipeChanges,
  ownedRecipeIds,
} from '@/utils/cuisineOwnedRecipes';
import { CUISINE_RECIPES } from '@/utils/cuisineRecipes';

class MemoryStorage {
  readonly store = new Map<string, string>();
  getItem(key: string) {
    return this.store.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.store.set(key, String(value));
  }
  removeItem(key: string) {
    this.store.delete(key);
  }
}

const [dishA, dishB, dishC] = CUISINE_RECIPES;
const record = (overrides: Partial<CuisineRecord> = {}): CuisineRecord => ({
  schema_version: 1,
  cooking_level: null,
  recipes: {},
  inventory: null,
  updated_at: null,
  ...overrides,
});
const view = (overrides: Partial<CuisineRecord> = {}): CuisineRecordView => ({
  selected_key: 'CN:100001',
  active_key: 'CN:100001',
  accounts: [],
  record: record(overrides),
});

let storage: MemoryStorage;

beforeEach(() => {
  storage = new MemoryStorage();
  vi.stubGlobal('localStorage', storage);
  backend.records.clear();
  backend.patches.length = 0;
  backend.active = 'CN:100001';
  useCuisineRecordStore.setState({ view: null, chosenKey: null, error: null, loading: false });
});

afterEach(() => {
  vi.unstubAllGlobals();
  setDishProgressStorage(null);
});

describe('hand edits in the optimistic view', () => {
  it('changes one material, keeps the others and the scan fields, and marks the inventory manual', () => {
    const scanned = view({
      inventory: { items: { 41001: [3, 0, 1], 30161: [12] }, source: 'scan', updated_at: 'x', complete: true } as never,
    });
    const next = applyPatch(scanned, { inventory_items: { 41001: [3, 2, 1], 30161: null, 41002: [0, 0, 4] } });
    expect(next.record.inventory).toMatchObject({
      items: { 41001: [3, 2, 1], 41002: [0, 0, 4] },
      source: 'manual',
      complete: true,
    });
    expect(next.record.inventory!.items).not.toHaveProperty('30161');
    expect(scanned.record.inventory!.items[30161]).toEqual([12]);
    expect(applyPatch(view(), { inventory_items: { 30161: [7] } }).record.inventory).toMatchObject({
      items: { 30161: [7] },
      source: 'manual',
    });
  });

  it('ticks and unticks collected dishes one at a time', () => {
    const next = applyPatch(view(), { collected_recipes: { [dishA.id]: true, [dishB.id]: true } });
    expect(ownedRecipeIds(next.record)).toEqual(new Set([dishA.id, dishB.id]));
    const unticked = applyPatch(next, { collected_recipes: { [dishA.id]: false } });
    expect(unticked.record.collected_recipes!.items).toEqual([dishB.id]);
    expect(ownedRecipeIds(null).size).toBe(0);
  });

  it('only unticks dishes it knows, and maps old recipe ids', () => {
    expect(collectedRecipeChanges(['未来的新菜', dishA.id], [dishB.id])).toEqual({ [dishB.id]: true, [dishA.id]: false });
    expect(ownedRecipeIds(record({ collected_recipes: { items: ['绵密麦奶', '未来的新菜'], updated_at: null } }))).toEqual(
      new Set(['绵绵麦奶']),
    );
  });
});

describe('moving the old local ticks into the account record', () => {
  it('migrates once into the current account and leaves other accounts empty', async () => {
    storage.setItem(LEGACY_OWNED_STORAGE_KEY, JSON.stringify([dishA.id, '绵密麦奶', 'unknown']));
    await useCuisineRecordStore.getState().load();
    expect(backend.patches).toEqual([
      { key: 'CN:100001', patch: { collected_recipes: { [dishA.id]: true, 绵绵麦奶: true } } },
    ]);
    expect(storage.getItem(OWNED_MIGRATED_STORAGE_KEY)).toBe('CN:100001');
    expect(ownedRecipeIds(useCuisineRecordStore.getState().view!.record)).toEqual(new Set([dishA.id, '绵绵麦奶']));

    await useCuisineRecordStore.getState().load();
    await useCuisineRecordStore.getState().selectAccount('CN:100002');
    expect(backend.patches).toHaveLength(1);
    expect(useCuisineRecordStore.getState().view!.record.collected_recipes ?? null).toBeNull();
  });

  it('does not touch a record that already has its own ticks', async () => {
    storage.setItem(LEGACY_OWNED_STORAGE_KEY, JSON.stringify([dishA.id]));
    backend.records.set('CN:100001', record({ collected_recipes: { items: [], updated_at: null } }));
    await useCuisineRecordStore.getState().load();
    expect(backend.patches).toEqual([]);
  });

  it('moves ticks again once a game account replaces the default record', async () => {
    storage.setItem(LEGACY_OWNED_STORAGE_KEY, JSON.stringify([dishA.id]));
    backend.active = 'default';
    await useCuisineRecordStore.getState().load();
    expect(storage.getItem(OWNED_MIGRATED_STORAGE_KEY)).toBe('default');
    backend.active = 'CN:100003';
    await useCuisineRecordStore.getState().load();
    expect(backend.patches.map((entry) => entry.key)).toEqual(['default', 'CN:100003']);
    expect(storage.getItem(OWNED_MIGRATED_STORAGE_KEY)).toBe('CN:100003');
  });
});

describe('hand edits over a partial scan', () => {
  it('drop the carried count and the unread stacks of the edited ingredient only', () => {
    const partial = view({
      inventory: {
        items: { 41001: [0, 4, 0] },
        source: 'scan',
        updated_at: 'x',
        coverage: 'partial',
        carried: { 41001: [3, 0, 1], 30161: [12] },
        unresolved: [
          { rank: 0, stars: 3, count: null, material: '41001' },
          { rank: 1, stars: 2, count: null },
        ],
      } as never,
    });
    const next = applyPatch(partial, { inventory_items: { 41001: [1, 4, 2] } }).record.inventory!;
    expect(next.carried).toEqual({ 30161: [12] });
    expect(next.unresolved).toEqual([{ rank: 1, stars: 2, count: null }]);
    expect(next.coverage).toBe('partial');
  });

  it('drop the carried counts with their time and the unread stacks once nothing is left, like the record on disk', () => {
    const partial = view({
      inventory: {
        items: { 41001: [0, 4, 0] },
        source: 'scan',
        updated_at: 'x',
        coverage: 'partial',
        carried: { 41001: [3, 0, 1] },
        carried_at: 'y',
        unresolved: [{ rank: 0, stars: 3, count: null, material: '41001' }],
      } as never,
    });
    const next = applyPatch(partial, { inventory_items: { 41001: [0, 4, 0] } }).record.inventory!;
    expect(next).not.toHaveProperty('carried');
    expect(next).not.toHaveProperty('carried_at');
    expect(next).not.toHaveProperty('unresolved');
    expect(next.coverage).toBe('partial');
  });
});

/** 让后端的回复先不返回，由测试决定哪个先到：写入在收到请求时就生效，和真实后端一样 */
function holdReplies() {
  const held: { key: string | null; settle: () => void; fail: (error: Error) => void }[] = [];
  const update = vi.mocked(updateCuisineRecord);
  const real = update.getMockImplementation()!;
  update.mockImplementation((key, patch) => {
    const reply = real(key, patch);
    return new Promise((resolve, reject) => {
      held.push({ key, settle: () => resolve(reply), fail: reject });
    });
  });
  return {
    held,
    /** 按「最后发出的先回」的顺序把还压着的回复都放掉，直到没有新请求 */
    async drainNewestFirst() {
      for (let guard = 0; guard < 20; guard++) {
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
        const next = held.pop();
        if (!next) return;
        next.settle();
      }
    },
    restore: () => update.mockImplementation(real),
  };
}

describe('saving while other saves or account switches are in flight', () => {
  afterEach(() => {
    vi.mocked(updateCuisineRecord).mockClear();
    vi.mocked(fetchCuisineRecord).mockClear();
  });

  it('keeps the account the user switched to when a save for the old account answers late', async () => {
    await useCuisineRecordStore.getState().load();
    const replies = holdReplies();
    try {
      const saving = useCuisineRecordStore.getState().setInventoryItem('30161', [5]);
      await useCuisineRecordStore.getState().selectAccount('CN:100002');
      expect(useCuisineRecordStore.getState().view!.selected_key).toBe('CN:100002');
      await replies.drainNewestFirst();
      await saving;
      expect(useCuisineRecordStore.getState().view!.selected_key).toBe('CN:100002');
      expect(useCuisineRecordStore.getState().view!.record.inventory).toBeNull();
      expect(backend.records.get('CN:100001')!.inventory!.items).toEqual({ 30161: [5] });
    } finally {
      replies.restore();
    }
  });

  it('does not roll back a newer edit when an older reply arrives last', async () => {
    await useCuisineRecordStore.getState().load();
    const replies = holdReplies();
    try {
      const first = useCuisineRecordStore.getState().setInventoryItem('30161', [5]);
      const second = useCuisineRecordStore.getState().setInventoryItem('41001', [1, 0, 0]);
      await replies.drainNewestFirst();
      await Promise.all([first, second]);
      expect(useCuisineRecordStore.getState().view!.record.inventory!.items).toEqual({ 30161: [5], 41001: [1, 0, 0] });
      expect(backend.records.get('CN:100001')!.inventory!.items).toEqual({ 30161: [5], 41001: [1, 0, 0] });
    } finally {
      replies.restore();
    }
  });

  it('writes edits to the same ingredient in the order they were made', async () => {
    await useCuisineRecordStore.getState().load();
    const replies = holdReplies();
    try {
      const edits = [5, 6, 7].map((count) => useCuisineRecordStore.getState().setInventoryItem('30161', [count]));
      expect(useCuisineRecordStore.getState().view!.record.inventory!.items).toEqual({ 30161: [7] });
      await replies.drainNewestFirst();
      await Promise.all(edits);
      expect(backend.patches.map((entry) => entry.patch.inventory_items)).toEqual([{ 30161: [5] }, { 30161: [6] }, { 30161: [7] }]);
      expect(useCuisineRecordStore.getState().view!.record.inventory!.items).toEqual({ 30161: [7] });
    } finally {
      replies.restore();
    }
  });

  it('ignores a reload that was read before a save already answered', async () => {
    await useCuisineRecordStore.getState().load();
    const fetch = vi.mocked(fetchCuisineRecord);
    const real = fetch.getMockImplementation()!;
    let releaseLoad!: () => void;
    fetch.mockImplementationOnce(async (key) => {
      const stale = await real(key); // 读在保存之前
      await new Promise<void>((resolve) => (releaseLoad = resolve));
      return stale;
    });
    try {
      const loading = useCuisineRecordStore.getState().load();
      await useCuisineRecordStore.getState().setInventoryItem('30161', [5]);
      releaseLoad();
      await loading;
      expect(useCuisineRecordStore.getState().view!.record.inventory!.items).toEqual({ 30161: [5] });
    } finally {
      fetch.mockImplementation(real);
    }
  });

  it('takes back only the edit that failed and keeps the one still being saved', async () => {
    await useCuisineRecordStore.getState().load();
    const replies = holdReplies();
    try {
      const first = useCuisineRecordStore.getState().setInventoryItem('30161', [5]);
      const second = useCuisineRecordStore.getState().setInventoryItem('41001', [1, 0, 0]);
      await vi.waitFor(() => expect(replies.held.length).toBeGreaterThan(0));
      backend.records.delete('CN:100001'); // 后端没写进去
      replies.held.shift()!.fail(new Error('disk full'));
      await first; // 工作台里的修改失败时不抛错，只记下错误
      expect(useCuisineRecordStore.getState().view!.record.inventory!.items).toEqual({ 41001: [1, 0, 0] });
      expect(useCuisineRecordStore.getState().error).toContain('disk full');
      await replies.drainNewestFirst();
      await second;
      expect(useCuisineRecordStore.getState().view!.record.inventory!.items).toEqual({ 41001: [1, 0, 0] });
      expect(backend.records.get('CN:100001')!.inventory!.items).toEqual({ 41001: [1, 0, 0] });
    } finally {
      replies.restore();
    }
  });
});

/** 延迟后端写盘本身：commit() 之前磁盘里仍是写前旧快照，模拟真实异步落盘窗口 */
function deferWrites() {
  const pending: { key: string | null; patch: CuisineRecordPatch; commit: () => void; fail: (error: Error) => void }[] = [];
  const update = vi.mocked(updateCuisineRecord);
  const real = update.getMockImplementation()!;
  update.mockImplementation(
    (key, patch) =>
      new Promise((resolve, reject) => {
        pending.push({
          key,
          patch,
          commit: () => {
            void real(key, patch).then(resolve, reject);
          },
          fail: reject,
        });
      }),
  );
  return {
    pending,
    restore: () => update.mockImplementation(real),
  };
}

describe('save and load serialization race conditions', () => {
  afterEach(() => {
    vi.mocked(updateCuisineRecord).mockClear();
    vi.mocked(fetchCuisineRecord).mockClear();
  });

  it('defers load() until an in-flight save() finishes writing so pre-save disk data cannot clobber it', async () => {
    await useCuisineRecordStore.getState().load();
    vi.mocked(fetchCuisineRecord).mockClear();
    const writes = deferWrites();
    try {
      const saving = useCuisineRecordStore.getState().setInventoryItem('30161', [5]);
      await vi.waitFor(() => expect(writes.pending).toHaveLength(1));

      // 写盘尚未落盘时触发 load()（如焦点回归、弹窗重开或外部事件）
      const loading = useCuisineRecordStore.getState().load();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fetchCuisineRecord).not.toHaveBeenCalled();

      // 写盘落盘后再放行，load() 读到的应当是落盘后的新快照
      writes.pending.shift()!.commit();
      await Promise.all([saving, loading]);

      expect(fetchCuisineRecord).toHaveBeenCalledTimes(1);
      expect(useCuisineRecordStore.getState().view!.record.inventory!.items).toEqual({ 30161: [5] });
      expect(backend.records.get('CN:100001')!.inventory!.items).toEqual({ 30161: [5] });
    } finally {
      writes.restore();
    }
  });

  it('defers cuisine-record-changed reload triggered while a queued second save is still in flight', async () => {
    await useCuisineRecordStore.getState().load();
    vi.mocked(fetchCuisineRecord).mockClear();
    const writes = deferWrites();
    try {
      const first = useCuisineRecordStore.getState().setInventoryItem('30161', [5]);
      const second = useCuisineRecordStore.getState().setInventoryItem('30161', [6]);
      await vi.waitFor(() => expect(writes.pending).toHaveLength(1));

      // 第一次保存刚写完就发出 cuisine-record-changed 事件，此时第二次保存还在排队
      writes.pending.shift()!.commit();
      backend.onJournal?.();
      await first;
      await vi.waitFor(() => expect(writes.pending).toHaveLength(1));
      expect(fetchCuisineRecord).not.toHaveBeenCalled();

      writes.pending.shift()!.commit();
      await second;
      await vi.waitFor(() => expect(fetchCuisineRecord).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(useCuisineRecordStore.getState().loading).toBe(false));

      expect(useCuisineRecordStore.getState().view!.record.inventory!.items).toEqual({ 30161: [6] });
      expect(backend.records.get('CN:100001')!.inventory!.items).toEqual({ 30161: [6] });
    } finally {
      writes.restore();
    }
  });

  it('keeps a newer save intact when an older in-flight load resolves either during or after the save', async () => {
    await useCuisineRecordStore.getState().load();
    const fetch = vi.mocked(fetchCuisineRecord);
    const realFetch = fetch.getMockImplementation()!;
    let releaseFirstLoad!: () => void;
    fetch.mockImplementationOnce(async (key) => {
      const stale = await realFetch(key);
      await new Promise<void>((resolve) => (releaseFirstLoad = resolve));
      return stale;
    });
    const writes = deferWrites();
    try {
      // 场景 1：旧 load 先返回，此时新 save 仍在写盘中，随后 save 落盘
      const loading = useCuisineRecordStore.getState().load();
      await vi.waitFor(() => expect(releaseFirstLoad).toBeDefined());

      const saving = useCuisineRecordStore.getState().setInventoryItem('30161', [5]);
      await vi.waitFor(() => expect(writes.pending).toHaveLength(1));

      releaseFirstLoad();
      await loading;
      // 旧快照返回时，尚未确认的乐观修改仍在视图上，不会被覆盖
      expect(useCuisineRecordStore.getState().view!.record.inventory!.items).toEqual({ 30161: [5] });

      writes.pending.shift()!.commit();
      await saving;
      expect(useCuisineRecordStore.getState().view!.record.inventory!.items).toEqual({ 30161: [5] });
      expect(backend.records.get('CN:100001')!.inventory!.items).toEqual({ 30161: [5] });

      // 场景 2：旧 load 在新 save 已经落盘后才返回，不得覆盖新保存，也不得发起多余读取
      let releaseSecondLoad!: () => void;
      fetch.mockClear();
      fetch.mockImplementationOnce(async (key) => {
        const stale = await realFetch(key);
        await new Promise<void>((resolve) => (releaseSecondLoad = resolve));
        return stale;
      });
      const slowLoad = useCuisineRecordStore.getState().load();
      await vi.waitFor(() => expect(releaseSecondLoad).toBeDefined());

      const newerSave = useCuisineRecordStore.getState().setInventoryItem('30161', [9]);
      await vi.waitFor(() => expect(writes.pending).toHaveLength(1));
      writes.pending.shift()!.commit();
      await newerSave;

      releaseSecondLoad();
      await slowLoad;
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(useCuisineRecordStore.getState().view!.record.inventory!.items).toEqual({ 30161: [9] });
    } finally {
      writes.restore();
      fetch.mockImplementation(realFetch);
    }
  });

  it('does not let a stale in-flight load clear an error recorded by a newer failed save', async () => {
    await useCuisineRecordStore.getState().load();
    const fetch = vi.mocked(fetchCuisineRecord);
    const realFetch = fetch.getMockImplementation()!;
    let releaseSlowLoad!: () => void;
    fetch.mockImplementationOnce(async (key) => {
      const stale = await realFetch(key);
      await new Promise<void>((resolve) => (releaseSlowLoad = resolve));
      return stale;
    });
    const writes = deferWrites();
    try {
      const slowLoad = useCuisineRecordStore.getState().load();
      await vi.waitFor(() => expect(releaseSlowLoad).toBeDefined());

      const failingSave = useCuisineRecordStore.getState().setInventoryItem('30161', [5]);
      await vi.waitFor(() => expect(writes.pending).toHaveLength(1));
      writes.pending.shift()!.fail(new Error('disk full'));
      await failingSave;
      expect(useCuisineRecordStore.getState().error).toContain('disk full');

      releaseSlowLoad();
      await slowLoad;
      expect(useCuisineRecordStore.getState().error).toContain('disk full');
      expect(useCuisineRecordStore.getState().view!.record.inventory).toBeNull();
    } finally {
      writes.restore();
      fetch.mockImplementation(realFetch);
    }
  });

  it('drains multiple sequential queued saves (including one queued while load waits) before load reads disk', async () => {
    await useCuisineRecordStore.getState().load();
    vi.mocked(fetchCuisineRecord).mockClear();
    const writes = deferWrites();
    try {
      const first = useCuisineRecordStore.getState().setInventoryItem('30161', [5]);
      const second = useCuisineRecordStore.getState().setInventoryItem('30161', [6]);
      await vi.waitFor(() => expect(writes.pending).toHaveLength(1));

      // load() 在前两次保存排队时触发；等待期间又追加第三次保存
      const loading = useCuisineRecordStore.getState().load();
      const third = useCuisineRecordStore.getState().setInventoryItem('41001', [1, 0, 0]);

      writes.pending.shift()!.commit();
      await first;
      await vi.waitFor(() => expect(writes.pending).toHaveLength(1));
      expect(fetchCuisineRecord).not.toHaveBeenCalled();

      writes.pending.shift()!.commit();
      await second;
      await vi.waitFor(() => expect(writes.pending).toHaveLength(1));
      expect(fetchCuisineRecord).not.toHaveBeenCalled();

      writes.pending.shift()!.commit();
      await Promise.all([third, loading]);

      expect(fetchCuisineRecord).toHaveBeenCalledTimes(1);
      expect(backend.patches.map((entry) => entry.patch.inventory_items)).toEqual([
        { 30161: [5] },
        { 30161: [6] },
        { 41001: [1, 0, 0] },
      ]);
      expect(useCuisineRecordStore.getState().view!.record.inventory!.items).toEqual({
        30161: [6],
        41001: [1, 0, 0],
      });
      expect(backend.records.get('CN:100001')!.inventory!.items).toEqual({
        30161: [6],
        41001: [1, 0, 0],
      });
    } finally {
      writes.restore();
    }
  });

  it('recovers cleanly when a save rejects so subsequent saves and loads are never poisoned', async () => {
    await useCuisineRecordStore.getState().load();
    const writes = deferWrites();
    try {
      const failing = useCuisineRecordStore.getState().saveRecipesCollected({ [dishA.id]: true });
      await vi.waitFor(() => expect(writes.pending).toHaveLength(1));

      // 失败的保存还在途时发起 load()，写盘失败后 load() 和后续 save() 都能正常恢复
      const pendingLoad = useCuisineRecordStore.getState().load();
      writes.pending.shift()!.fail(new Error('permission denied'));
      await expect(failing).rejects.toThrow('permission denied');
      await pendingLoad;

      expect(useCuisineRecordStore.getState().error).toBeNull();
      expect(ownedRecipeIds(useCuisineRecordStore.getState().view!.record).size).toBe(0);

      const followUpSave = useCuisineRecordStore.getState().setInventoryItem('41001', [2, 0, 0]);
      await vi.waitFor(() => expect(writes.pending).toHaveLength(1));
      writes.pending.shift()!.commit();
      await followUpSave;

      await useCuisineRecordStore.getState().load();
      expect(useCuisineRecordStore.getState().error).toBeNull();
      expect(useCuisineRecordStore.getState().view!.record.inventory!.items).toEqual({ 41001: [2, 0, 0] });
      expect(backend.records.get('CN:100001')!.inventory!.items).toEqual({ 41001: [2, 0, 0] });
    } finally {
      writes.restore();
    }
  });

  it('does not block switching to accountB when accountA has an in-flight save, and keeps accountB intact when accountA finishes', async () => {
    await useCuisineRecordStore.getState().load();
    const writes = deferWrites();
    try {
      const savingA = useCuisineRecordStore.getState().setInventoryItem('30161', [5]);
      await vi.waitFor(() => expect(writes.pending).toHaveLength(1));

      // 切到账号 B 不应被账号 A 的写盘卡住
      await useCuisineRecordStore.getState().selectAccount('CN:100002');
      expect(useCuisineRecordStore.getState().view!.selected_key).toBe('CN:100002');
      expect(useCuisineRecordStore.getState().view!.record.inventory).toBeNull();

      // 账号 A 在后台落盘完成时，当前展示的账号 B 保持不变，不被账号 A 的回复串号覆盖
      writes.pending.shift()!.commit();
      await savingA;

      expect(useCuisineRecordStore.getState().view!.selected_key).toBe('CN:100002');
      expect(useCuisineRecordStore.getState().view!.record.inventory).toBeNull();
      expect(backend.records.get('CN:100001')!.inventory!.items).toEqual({ 30161: [5] });
      expect(backend.records.get('CN:100002')).toBeUndefined();
    } finally {
      writes.restore();
    }
  });

  it('awaits accountA in-flight save when switching away to accountB and then switching back to accountA', async () => {
    await useCuisineRecordStore.getState().load();
    const writes = deferWrites();
    try {
      const savingA = useCuisineRecordStore.getState().setInventoryItem('30161', [5]);
      await vi.waitFor(() => expect(writes.pending).toHaveLength(1));

      await useCuisineRecordStore.getState().selectAccount('CN:100002');
      expect(useCuisineRecordStore.getState().view!.selected_key).toBe('CN:100002');

      // 账号 A 的保存仍在途时切回账号 A，应当等账号 A 落盘后再读
      vi.mocked(fetchCuisineRecord).mockClear();
      const switchBackToA = useCuisineRecordStore.getState().selectAccount('CN:100001');
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fetchCuisineRecord).not.toHaveBeenCalled();

      writes.pending.shift()!.commit();
      await Promise.all([savingA, switchBackToA]);

      expect(fetchCuisineRecord).toHaveBeenCalledTimes(1);
      expect(useCuisineRecordStore.getState().view!.selected_key).toBe('CN:100001');
      expect(useCuisineRecordStore.getState().view!.record.inventory!.items).toEqual({ 30161: [5] });
      expect(backend.records.get('CN:100002')).toBeUndefined();
    } finally {
      writes.restore();
    }
  });

  it('re-fetches if a follow-game load unexpectedly resolves to an account whose save was in flight', async () => {
    await useCuisineRecordStore.getState().load();
    const writes = deferWrites();
    try {
      // 账号 A 上有一笔慢写盘在途
      const savingA = useCuisineRecordStore.getState().setInventoryItem('30161', [5]);
      await vi.waitFor(() => expect(writes.pending).toHaveLength(1));

      // 用户先切到账号 B，此时客户端记录的 active_key 是 B（假设游戏切到了 B）
      backend.active = 'CN:100002';
      await useCuisineRecordStore.getState().selectAccount('CN:100002');
      expect(useCuisineRecordStore.getState().view!.active_key).toBe('CN:100002');

      // 后端游戏账号悄然切回 A，客户端尚未得知，prepare() 跟随游戏账号重新加载
      backend.active = 'CN:100001';
      vi.mocked(fetchCuisineRecord).mockClear();
      const preparing = cuisineDishProgressStorage.prepare!();
      await vi.waitFor(() => expect(fetchCuisineRecord).toHaveBeenCalledTimes(1));

      // 释放 A 的写盘后，load 应检测到 A 当时有写盘在途并重读落盘后的最新数据
      writes.pending.shift()!.commit();
      const aligned = await preparing;
      await savingA;

      expect(aligned).toBe('CN:100001');
      expect(fetchCuisineRecord).toHaveBeenCalledTimes(2);
      expect(useCuisineRecordStore.getState().view!.selected_key).toBe('CN:100001');
      expect(useCuisineRecordStore.getState().view!.record.inventory!.items).toEqual({ 30161: [5] });
    } finally {
      writes.restore();
    }
  });

  it('rolls back a failed edit on accountA and records the error after an earlier selectAccount(accountB) failed', async () => {
    await useCuisineRecordStore.getState().load();
    vi.mocked(fetchCuisineRecord).mockRejectedValueOnce(new Error('offline'));
    await useCuisineRecordStore.getState().selectAccount('CN:100002');
    // 切换账号 B 失败：chosenKey 已是 B，但当前视图仍停留在 A 且 loading 已结束
    expect(useCuisineRecordStore.getState().chosenKey).toBe('CN:100002');
    expect(useCuisineRecordStore.getState().view!.selected_key).toBe('CN:100001');
    expect(useCuisineRecordStore.getState().loading).toBe(false);

    vi.mocked(fetchCuisineRecord).mockClear();
    const writes = deferWrites();
    try {
      const failingEdit = useCuisineRecordStore.getState().setInventoryItem('30161', [5]);
      expect(useCuisineRecordStore.getState().view!.record.inventory!.items).toEqual({ 30161: [5] });
      await vi.waitFor(() => expect(writes.pending).toHaveLength(1));

      writes.pending.shift()!.fail(new Error('disk full'));
      await failingEdit;

      // 失败的乐观修改应当按账号 A 的磁盘状态回滚，并记录本次保存错误
      expect(fetchCuisineRecord).toHaveBeenCalledWith('CN:100001');
      expect(useCuisineRecordStore.getState().view!.selected_key).toBe('CN:100001');
      expect(useCuisineRecordStore.getState().view!.record.inventory).toBeNull();
      expect(useCuisineRecordStore.getState().error).toContain('disk full');
    } finally {
      writes.restore();
    }
  });

  it('suppresses accountA rollback fetch and error while switching to accountB is still in flight', async () => {
    await useCuisineRecordStore.getState().load();
    const fetch = vi.mocked(fetchCuisineRecord);
    const realFetch = fetch.getMockImplementation()!;
    let releaseSwitchB!: () => void;
    const writes = deferWrites();
    try {
      const failingSaveA = useCuisineRecordStore.getState().setInventoryItem('30161', [5]);
      await vi.waitFor(() => expect(writes.pending).toHaveLength(1));

      fetch.mockClear();
      fetch.mockImplementationOnce(async (key) => {
        await new Promise<void>((resolve) => (releaseSwitchB = resolve));
        return realFetch(key);
      });
      const switchingToB = useCuisineRecordStore.getState().selectAccount('CN:100002');
      await vi.waitFor(() => expect(releaseSwitchB).toBeDefined());
      expect(useCuisineRecordStore.getState().loading).toBe(true);

      // 切往账号 B 正在加载中，账号 A 保存失败不应触发账号 A 的回滚读取或闪现错误
      writes.pending.shift()!.fail(new Error('disk full'));
      await failingSaveA;
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith('CN:100002');
      expect(useCuisineRecordStore.getState().error).toBeNull();

      releaseSwitchB();
      await switchingToB;
      expect(useCuisineRecordStore.getState().view!.selected_key).toBe('CN:100002');
      expect(useCuisineRecordStore.getState().view!.record.inventory).toBeNull();
      expect(useCuisineRecordStore.getState().error).toBeNull();
    } finally {
      writes.restore();
      fetch.mockImplementation(realFetch);
    }
  });
});

describe('album sync writes dishes into the record', () => {
  it('merges and replaces with one-dish changes on the game account', async () => {
    backend.records.set('CN:100001', record({ collected_recipes: { items: [dishA.id], updated_at: null } }));
    setDishProgressStorage(cuisineDishProgressStorage);
    await useCuisineRecordStore.getState().load();

    const merge = planAlbumSync({ dishes: { count: 1, names: [dishB.name] } }, false);
    expect(merge.totalAdded).toBe(1);
    await commitAlbumSync(merge);
    expect(ownedRecipeIds(useCuisineRecordStore.getState().view!.record)).toEqual(new Set([dishA.id, dishB.id]));
    expect(backend.patches).toHaveLength(1);
    expect(backend.patches[0]).toEqual({ key: 'CN:100001', patch: { collected_recipes: { [dishB.id]: true } } });

    const replace = planAlbumSync({ dishes: { count: 1, names: [dishC.name] } }, true);
    expect(replace.totalRemoved).toBe(2);
    await commitAlbumSync(replace);
    expect(backend.patches).toHaveLength(2);
    expect(backend.patches[1].patch).toEqual({
      collected_recipes: { [dishC.id]: true, [dishA.id]: false, [dishB.id]: false },
    });
    expect(backend.records.get('CN:100001')!.collected_recipes!.items).toEqual([dishC.id]);
  });

  it('goes back to the game account before syncing, like the ingredient sync', async () => {
    backend.records.set('CN:100002', record({ collected_recipes: { items: [dishA.id], updated_at: null } }));
    await useCuisineRecordStore.getState().selectAccount('CN:100002');
    setDishProgressStorage(cuisineDishProgressStorage);
    expect(await cuisineDishProgressStorage.prepare!()).toBe('CN:100001');
    expect(useCuisineRecordStore.getState().chosenKey).toBeNull();
    expect(useCuisineRecordStore.getState().view!.selected_key).toBe('CN:100001');
    await commitAlbumSync(planAlbumSync({ dishes: { count: 1, names: [dishB.name] } }, false));
    expect(backend.patches).toHaveLength(1);
    expect(backend.patches[0].key).toBe('CN:100001');
    expect(backend.records.get('CN:100002')!.collected_recipes!.items).toEqual([dishA.id]);
  });

  it('refuses to save dishes before the record is loaded, rolling back the other groups', async () => {
    setDishProgressStorage(cuisineDishProgressStorage);
    const plan = planAlbumSync({ crop: { count: 1, names: ['小麦'] }, dishes: { count: 1, names: [dishA.name] } }, false);
    await expect(commitAlbumSync(plan)).rejects.toThrow();
    expect(storage.getItem('maapetit-crop-owned-v1')).toBeNull();
    expect(backend.patches).toEqual([]);
  });

  it('waits for the record write and rolls everything back when it fails', async () => {
    backend.records.set('CN:100001', record({ collected_recipes: { items: [dishA.id], updated_at: null } }));
    setDishProgressStorage(cuisineDishProgressStorage);
    await cuisineDishProgressStorage.prepare!();
    vi.mocked(updateCuisineRecord).mockRejectedValueOnce(new Error('connection lost'));
    const plan = planAlbumSync({ crop: { count: 1, names: ['小麦'] }, dishes: { count: 1, names: [dishB.name] } }, false);
    await expect(commitAlbumSync(plan)).rejects.toThrow('connection lost');
    expect(storage.getItem('maapetit-crop-owned-v1')).toBeNull();
    expect(ownedRecipeIds(useCuisineRecordStore.getState().view!.record)).toEqual(new Set([dishA.id]));
    expect(backend.records.get('CN:100001')!.collected_recipes!.items).toEqual([dishA.id]);
  });

  it('does not write dishes into an account picked by hand after aligning', async () => {
    setDishProgressStorage(cuisineDishProgressStorage);
    await cuisineDishProgressStorage.prepare!();
    const plan = planAlbumSync({ dishes: { count: 1, names: [dishB.name] } }, false);
    await useCuisineRecordStore.getState().selectAccount('CN:100002');
    await expect(commitAlbumSync(plan)).rejects.toThrow();
    expect(backend.patches).toEqual([]);
  });

  it('reports no account when the game account record cannot be loaded', async () => {
    await useCuisineRecordStore.getState().selectAccount('CN:100002');
    vi.mocked(fetchCuisineRecord).mockRejectedValueOnce(new Error('offline'));
    expect(await cuisineDishProgressStorage.prepare!()).toBeNull();
    expect(useCuisineRecordStore.getState().view!.selected_key).toBe('CN:100002');
    setDishProgressStorage(cuisineDishProgressStorage);
    await expect(commitAlbumSync(planAlbumSync({ dishes: { count: 1, names: [dishB.name] } }, false))).rejects.toThrow();
    expect(backend.patches).toEqual([]);
  });
});
