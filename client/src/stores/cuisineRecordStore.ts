import { create } from 'zustand';
import i18n from '@/i18n';
import {
  fetchCuisineRecord,
  updateCuisineRecord,
  type CuisineInventory,
  type CuisineRecordPatch,
  type CuisineRecordView,
  type RecipeStateChange,
} from '@/services/cuisineRecordService';
import { watchJournal } from '@/services/hostClient';
import type { DishProgressStorage } from '@/utils/albumProgress';
import {
  OWNED_MIGRATED_STORAGE_KEY,
  collectedRecipeChanges,
  readLegacyOwnedRecipes,
} from '@/utils/cuisineOwnedRecipes';
import { loggers } from '@/utils/logger';

const log = loggers.app;

interface CuisineRecordState {
  view: CuisineRecordView | null;
  /** 用户手动选的账号；null 表示跟随当前游戏账号 */
  chosenKey: string | null;
  loading: boolean;
  error: string | null;
  load: () => Promise<void>;
  selectAccount: (key: string) => Promise<void>;
  setCookingLevel: (level: number | null) => Promise<void>;
  setRecipeState: (recipeId: string, change: RecipeStateChange | null) => Promise<void>;
  /** 手动改一种材料各星级的数量；null 表示从库存里删掉 */
  setInventoryItem: (materialId: string, counts: number[] | null) => Promise<void>;
  /** 勾选或取消图鉴收集：菜谱 id -> 是否已收集 */
  setRecipesCollected: (changes: Record<string, boolean>) => Promise<void>;
  /** 同 setRecipesCollected，但写盘失败时抛错（撤回同样会做），给要等写盘结果的「同步万象收藏」用 */
  saveRecipesCollected: (changes: Record<string, boolean>) => Promise<void>;
}

let unwatch: (() => void) | null = null;
let loadSeq = 0;
/** 正在迁移旧勾选的账号，避免几处同时加载时重复迁移 */
const migrating = new Set<string>();

/**
 * 读写记录的请求按发出的先后编号。同一个账号的视图只换成比它所依据的请求更晚发出的结果：
 * 保存已经返回后，更早发出的重新加载（可能读在保存之前）不会把它盖掉。
 */
let requestSeq = 0;
/** 每个账号当前已采用的最高请求序号，避免旧响应回写覆盖更新的保存结果 */
const viewSeqByKey = new Map<string, number>();
/** 当前视图是不是在跟随游戏账号（没有手动选账号）时加载的 */
let viewFollowsGame = false;
/** 还没被后端确认的修改：后端返回或重新加载的视图要再套上它们，较新的乐观修改不会被旧回复撤掉 */
const unconfirmed: { key: string; patch: CuisineRecordPatch }[] = [];
/** 按账号串行排队的写盘队列：同一账号的修改依次写盘，读取也会等待该账号在途写入落盘后再读；不同账号互不阻塞 */
const saveQueues = new Map<string, Promise<void>>();

/** 把修改先套到本地视图上，界面立即响应；保存失败再按磁盘重新加载 */
export function applyPatch(view: CuisineRecordView, patch: CuisineRecordPatch): CuisineRecordView {
  const record = { ...view.record, recipes: { ...view.record.recipes } };
  if ('cooking_level' in patch) record.cooking_level = patch.cooking_level ?? null;
  for (const [id, change] of Object.entries(patch.recipes ?? {})) {
    if (change === null) delete record.recipes[id];
    else record.recipes[id] = {
      state: change.state,
      proficiency: change.state === 'unlocked' ? change.proficiency ?? null : null,
      source: 'manual',
      updated_at: null,
    };
  }
  if (patch.inventory_items) {
    const items = { ...(record.inventory?.items ?? {}) };
    for (const [id, counts] of Object.entries(patch.inventory_items)) {
      if (counts === null) delete items[id];
      else items[id] = [...counts];
    }
    // 库存里扫描写的其它字段原样保留，只改材料数量和来源；手动填的数量取代部分扫描沿用的旧数量和没读清的格子
    // 过滤后为空就把字段删掉（沿用的旧数量连同时间一起），和后端写盘的结果一致
    const edited = new Set(Object.keys(patch.inventory_items));
    const inventory: CuisineInventory = { ...record.inventory, items, source: 'manual', updated_at: null };
    if (inventory.carried) {
      const carried = Object.fromEntries(Object.entries(inventory.carried).filter(([id]) => !edited.has(id)));
      if (Object.keys(carried).length) inventory.carried = carried;
      else {
        delete inventory.carried;
        delete inventory.carried_at;
      }
    }
    if (inventory.unresolved) {
      const unresolved = inventory.unresolved.filter((stack) => !stack.material || !edited.has(stack.material));
      if (unresolved.length) inventory.unresolved = unresolved;
      else delete inventory.unresolved;
    }
    record.inventory = inventory;
  }
  if (patch.collected_recipes) {
    const items = new Set(record.collected_recipes?.items ?? []);
    for (const [id, collected] of Object.entries(patch.collected_recipes)) {
      if (collected) items.add(id);
      else items.delete(id);
    }
    record.collected_recipes = { items: [...items], updated_at: null };
  }
  return { ...view, record };
}

/** 要不要迁移本机旧勾选：记录里还没有图鉴收集，且没迁移过，或上次只迁进了 default 而现在是游戏账号 */
function shouldMigrateOwned(view: CuisineRecordView): boolean {
  if (view.record.collected_recipes != null) return false;
  let migratedTo: string | null;
  try {
    migratedTo = localStorage.getItem(OWNED_MIGRATED_STORAGE_KEY);
  } catch {
    return false;
  }
  return migratedTo === null || (migratedTo === 'default' && view.selected_key !== 'default');
}

export const useCuisineRecordStore = create<CuisineRecordState>((set, get) => {
  const removeUnconfirmed = (entry: { key: string; patch: CuisineRecordPatch }) => {
    const index = unconfirmed.indexOf(entry);
    if (index !== -1) unconfirmed.splice(index, 1);
  };

  /** 把一个账号的写盘操作（及失败后的回滚读取）排到该账号队列末尾；单个任务失败不会卡死后续任务 */
  const enqueueAccountTask = <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const prev = saveQueues.get(key) ?? Promise.resolve();
    let tail!: Promise<void>;
    const run = prev.then(task);
    tail = run.then(
      () => {
        if (saveQueues.get(key) === tail) saveQueues.delete(key);
      },
      () => {
        if (saveQueues.get(key) === tail) saveQueues.delete(key);
      },
    );
    saveQueues.set(key, tail);
    return run;
  };

  /** 推算本次 load(chosenKey) 预期读取的账号，用来决定要等哪个账号的在途写盘 */
  const expectedLoadKey = (chosenKey: string | null): string | null => {
    if (chosenKey !== null) return chosenKey;
    const current = get().view;
    if (!current) return null;
    return current.active_key ?? (viewFollowsGame ? current.selected_key : 'default');
  };

  /** 当前视图仍停留在 key，且没有正在进行中的切往其它账号的加载 */
  const stillViewingKey = (key: string): boolean => {
    const { view, chosenKey, loading } = get();
    return view?.selected_key === key && (!loading || chosenKey === null || chosenKey === key);
  };

  /** 后端给的视图套上还没确认的修改再显示；同一个账号里比当前视图更早发出的请求的结果不用 */
  const accept = (next: CuisineRecordView, request: number): boolean => {
    const prevSeq = viewSeqByKey.get(next.selected_key) ?? 0;
    if (request < prevSeq) return false;
    viewSeqByKey.set(next.selected_key, request);
    const view = unconfirmed.reduce(
      (current, entry) => (entry.key === next.selected_key ? applyPatch(current, entry.patch) : current),
      next,
    );
    set({ view });
    return true;
  };

  /** 在当前写盘队列槽位内直接按磁盘重读该账号，撤回失败修改的同时不阻塞在后面排队的修改 */
  const reloadAfterSaveFailure = async (key: string): Promise<void> => {
    const request = ++requestSeq;
    try {
      const reloaded = await fetchCuisineRecord(key);
      if (stillViewingKey(key)) accept(reloaded, request);
    } catch (reloadError) {
      log.warn('保存失败后重新加载料理记录失败:', reloadError);
    }
  };

  /**
   * 保存一次修改：先改本地视图，再按账号排队写盘。写盘失败时撤掉这次修改（按磁盘重新加载，
   * 还在排队的修改保留）并把错误抛给调用方；切了账号后返回的结果不动当前视图。
   */
  const save = async (patch: CuisineRecordPatch): Promise<void> => {
    const { view } = get();
    if (!view) return;
    const key = view.selected_key;
    const entry = { key, patch };
    unconfirmed.push(entry);
    set({ view: applyPatch(view, patch), error: null });
    await enqueueAccountTask(key, async () => {
      const request = ++requestSeq;
      try {
        const next = await updateCuisineRecord(key, patch);
        removeUnconfirmed(entry);
        if (get().view?.selected_key === key) accept(next, request);
      } catch (error) {
        removeUnconfirmed(entry);
        log.warn('保存料理记录失败:', error);
        if (stillViewingKey(key)) {
          await reloadAfterSaveFailure(key);
          // 回滚读取完成后再记下这次保存失败的错误
          if (stillViewingKey(key)) set({ error: String(error) });
        }
        throw error;
      }
    });
  };
  /** 工作台里的修改：失败已经记在 error 里并撤回，不再抛给界面 */
  const saveQuietly = (patch: CuisineRecordPatch) => save(patch).catch(() => undefined);

  /** 本机旧版本的图鉴勾选迁进当前账号的记录，只迁一次；失败时下次加载再试 */
  const migrateLegacyOwned = async (view: CuisineRecordView) => {
    const key = view.selected_key;
    if (migrating.has(key) || !shouldMigrateOwned(view)) return;
    const legacy = readLegacyOwnedRecipes();
    if (!legacy.length) return;
    migrating.add(key);
    try {
      await enqueueAccountTask(key, async () => {
        const current = get().view;
        if (current?.selected_key === key && !shouldMigrateOwned(current)) return;
        const request = ++requestSeq;
        const next = await updateCuisineRecord(key, {
          collected_recipes: Object.fromEntries(legacy.map((id) => [id, true])),
        });
        try {
          localStorage.setItem(OWNED_MIGRATED_STORAGE_KEY, key);
        } catch {
          // 记不下标记也没关系：这个账号的记录里已经有图鉴收集，不会再迁移
        }
        if (get().view?.selected_key === key) accept(next, request);
      });
    } catch (error) {
      log.warn('迁移本机图鉴收集失败:', error);
    } finally {
      migrating.delete(key);
    }
  };

  return {
    view: null,
    chosenKey: null,
    loading: false,
    error: null,
    load: async () => {
      unwatch ??= watchJournal('cuisine-record-changed', () => void get().load());
      const seq = ++loadSeq;
      const chosenKey = get().chosenKey;
      set({ loading: true });
      try {
        let targetKey = expectedLoadKey(chosenKey);
        let view: CuisineRecordView;
        let request: number;
        while (true) {
          while (targetKey && seq === loadSeq) {
            const pending = saveQueues.get(targetKey);
            if (!pending) break;
            await pending;
          }
          if (seq !== loadSeq) return;
          const pendingBeforeFetch = new Set(saveQueues.keys());
          request = ++requestSeq;
          view = await fetchCuisineRecord(chosenKey);
          if (seq !== loadSeq) return;
          // 跟随游戏账号时，服务端当前账号可能与客户端原先看到的账号不同；
          // 若实际返回账号在本次读取开始时仍有写盘在途，等它落盘后再重读，避免旧快照覆盖新保存。
          if (!pendingBeforeFetch.has(view.selected_key)) break;
          targetKey = view.selected_key;
        }
        const accepted = accept(view, request);
        if (get().view?.selected_key === view.selected_key) viewFollowsGame = chosenKey === null;
        if (accepted) {
          set({ error: null });
          await migrateLegacyOwned(get().view ?? view);
        }
      } catch (error) {
        if (seq === loadSeq) set({ error: String(error) });
      } finally {
        if (seq === loadSeq) set({ loading: false });
      }
    },
    selectAccount: async (key) => {
      set({ chosenKey: key });
      await get().load();
    },
    setCookingLevel: (level) => saveQuietly({ cooking_level: level }),
    setRecipeState: (recipeId, change) => saveQuietly({ recipes: { [recipeId]: change } }),
    setInventoryItem: (materialId, counts) => saveQuietly({ inventory_items: { [materialId]: counts } }),
    setRecipesCollected: async (changes) => {
      if (Object.keys(changes).length) await saveQuietly({ collected_recipes: changes });
    },
    saveRecipesCollected: async (changes) => {
      if (Object.keys(changes).length) await save({ collected_recipes: changes });
    },
  };
});

/** 跟随游戏账号时加载的记录所在的账号；手动选了账号或还没加载好时为 null */
function followedAccount(): string | null {
  const { view, chosenKey } = useCuisineRecordStore.getState();
  return view && chosenKey === null && viewFollowsGame ? view.selected_key : null;
}

/**
 * 「同步万象收藏」读写菜品收集的接口。万象收藏读的是游戏里当前账号的图鉴，所以同步前让
 * 料理记录 store 回到跟随游戏账号（食材收集也写进这个账号），两个工作台看到的是同一份。
 * 值是菜谱 id 数组的 JSON，写入时换成增量修改，等写盘完成；写盘失败时抛错。
 */
export const cuisineDishProgressStorage: DishProgressStorage = {
  prepare: async () => {
    if (useCuisineRecordStore.getState().chosenKey !== null) useCuisineRecordStore.setState({ chosenKey: null });
    await useCuisineRecordStore.getState().load();
    return followedAccount();
  },
  getItem: () => {
    // 排好序，服务端重排顺序不会被当成别处改过
    const items = useCuisineRecordStore.getState().view?.record.collected_recipes?.items;
    return items ? JSON.stringify([...items].sort()) : null;
  },
  setItem: async (_key, value) => {
    const { view, saveRecipesCollected } = useCuisineRecordStore.getState();
    // 只写进跟随游戏账号加载的记录：没加载好、或对齐后又手动切了账号时不写，免得和食材收集写进两个账号
    if (!view || followedAccount() === null) throw new Error(i18n.t('album.dishRecordUnavailable'));
    const parsed: unknown = JSON.parse(value);
    const next = Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
    await saveRecipesCollected(collectedRecipeChanges(view.record.collected_recipes?.items ?? [], next));
  },
};
