/**
 * 料理工作台「自定义槽位材料」用户级持久化。
 *
 * 存储位置：应用数据目录 `config/cuisine-custom.json`（Tauri 环境，随 plugin-fs 读写；
 * 该目录在自动更新 / 发布打包时被排除，用户自定义不会被冲掉）。
 * 非 Tauri 环境降级 localStorage；均失败时退化为内存态并打日志。
 *
 * 语义：只保存被自定义过的菜品；某菜品全部槽位回到「不指定」后即整项删除。
 *
 * 生命周期（与 appStore 的 configPersistenceReady 同一思路）：
 * 1. 启动时由 cuisineCustomStore 调一次 loadCuisineCustom() 预热；
 * 2. 加载完成前 markCuisineCustomSaveReady() 未调用，scheduleSaveCuisineCustom() 一律忽略，
 *    避免空状态把磁盘上的自定义覆盖掉；
 * 3. 加载完成后所有写盘都走本文件的调度器：300ms 防抖 + 离场 flush，
 *    组件层不直接调用任何文件读写函数。
 */

import { loggers } from '@/utils/logger';
import { getConfigDir, isTauri, joinPath } from '@/utils/paths';
import { getSlotCandidateMaterials } from '@/utils/materialPrices';
import {
  CUISINE_RECIPES,
  type RecipeSlotSelections,
  type SlotSelections,
} from '@/utils/cuisineRecipes';

const log = loggers.app;

const CUSTOM_FILE = 'cuisine-custom.json';
const LOCAL_STORAGE_KEY = 'maapetit-cuisine-custom-v1';
const SAVE_DEBOUNCE_MS = 300;

export interface CuisineCustomData {
  version: 1;
  /** 菜谱 id -> 槽位下标（字符串键）-> 材料 id */
  dishes: RecipeSlotSelections;
}

/** 始终返回全新对象：空数据的 dishes 引用不在调用方之间共享 */
export function createEmptyCuisineCustom(): CuisineCustomData {
  return { version: 1, dishes: {} };
}

const RECIPE_BY_ID = new Map(CUISINE_RECIPES.map((r) => [r.id, r]));
const SLOT_CANDIDATE_IDS = new Map<string, Set<number>>();

function slotCandidateIds(recipeId: string, slotIndex: number): Set<number> | null {
  const key = `${recipeId}#${slotIndex}`;
  let cached = SLOT_CANDIDATE_IDS.get(key);
  if (cached === undefined) {
    const recipe = RECIPE_BY_ID.get(recipeId);
    const slot = recipe?.ingredients[slotIndex];
    if (!recipe || !slot) return null;
    cached = new Set(getSlotCandidateMaterials(slot, recipe.appliance).map((m) => m.id));
    SLOT_CANDIDATE_IDS.set(key, cached);
  }
  return cached;
}

/** 应用一次槽位选择：materialId 为 null 表示回到「不指定」；菜品全部槽位回到不指定后删除该项 */
export function applySlotSelection(
  data: CuisineCustomData,
  recipeId: string,
  slotIndex: number,
  materialId: number | null,
): CuisineCustomData {
  const prevSlots = data.dishes[recipeId] ?? {};
  let nextSlots: SlotSelections;
  if (materialId === null) {
    const { [String(slotIndex)]: _removed, ...rest } = prevSlots;
    nextSlots = rest;
  } else {
    nextSlots = { ...prevSlots, [String(slotIndex)]: materialId };
  }
  const hasSelection = Object.keys(nextSlots).length > 0;
  if (!hasSelection) {
    if (!(recipeId in data.dishes)) return data;
    const { [recipeId]: _removed, ...restDishes } = data.dishes;
    return { version: 1, dishes: restDishes };
  }
  return { version: 1, dishes: { ...data.dishes, [recipeId]: nextSlots } };
}

/**
 * 合并磁盘数据与加载期间产生的内存改动：
 * 未动过的菜品以磁盘为准；动过的菜品以内存为准（内存里没有该项表示用户改回了「不指定」）。
 */
export function mergeCuisineCustom(
  diskData: CuisineCustomData,
  localData: CuisineCustomData,
  editedRecipeIds: Iterable<string>,
): CuisineCustomData {
  const dishes: RecipeSlotSelections = { ...diskData.dishes };
  for (const recipeId of editedRecipeIds) {
    const localSlots = localData.dishes[recipeId];
    if (localSlots) {
      dishes[recipeId] = localSlots;
    } else {
      delete dishes[recipeId];
    }
  }
  return { version: 1, dishes };
}

/**
 * 加载后清理：剔除未知菜谱、无固定槽位菜谱、越界槽位下标、
 * 以及不在该槽候选集内的材料 id（数据版本更新后失效的自定义）。
 */
export function sanitizeCuisineCustom(data: CuisineCustomData | null | undefined): CuisineCustomData {
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    data.version !== 1 ||
    !data.dishes ||
    typeof data.dishes !== 'object' ||
    Array.isArray(data.dishes)
  ) {
    return createEmptyCuisineCustom();
  }
  const dishes: RecipeSlotSelections = {};
  for (const [recipeId, slots] of Object.entries(data.dishes)) {
    const recipe = RECIPE_BY_ID.get(recipeId);
    if (!recipe || recipe.ingredients.length === 0 || !slots ||
        typeof slots !== 'object' || Array.isArray(slots)) continue;
    const kept: SlotSelections = {};
    for (const [slotKey, materialId] of Object.entries(slots)) {
      if (!/^(0|[1-9]\d*)$/.test(slotKey)) continue;
      const slotIndex = Number(slotKey);
      if (slotIndex >= recipe.ingredients.length) continue;
      if (typeof materialId !== 'number' || !Number.isInteger(materialId)) continue;
      const candidates = slotCandidateIds(recipeId, slotIndex);
      if (!candidates || !candidates.has(materialId)) continue;
      kept[slotKey] = materialId;
    }
    if (Object.keys(kept).length > 0) dishes[recipeId] = kept;
  }
  return { version: 1, dishes };
}

/** 读取用户自定义（文件缺失 / 损坏时回退空数据） */
export async function loadCuisineCustom(): Promise<CuisineCustomData> {
  let raw: string | null = null;
  try {
    if (isTauri()) {
      const { readTextFile, exists } = await import('@tauri-apps/plugin-fs');
      const path = joinPath(await getConfigDir(), CUSTOM_FILE);
      if (await exists(path)) {
        raw = await readTextFile(path);
      }
    } else if (typeof localStorage !== 'undefined') {
      raw = localStorage.getItem(LOCAL_STORAGE_KEY);
    }
  } catch (err) {
    log.warn('读取料理自定义配置失败:', err);
    return createEmptyCuisineCustom();
  }
  if (!raw) return createEmptyCuisineCustom();
  try {
    return sanitizeCuisineCustom(JSON.parse(raw) as CuisineCustomData);
  } catch (err) {
    log.warn('解析料理自定义配置失败:', err);
    return createEmptyCuisineCustom();
  }
}

/** 唯一的文件写入口：调用方只能经由 schedule/flush 间接触发 */
async function writeCuisineCustom(data: CuisineCustomData): Promise<void> {
  if (isTauri()) {
    const { writeTextFile, mkdir } = await import('@tauri-apps/plugin-fs');
    const dir = await getConfigDir();
    await mkdir(dir, { recursive: true });
    await writeTextFile(joinPath(dir, CUSTOM_FILE), JSON.stringify(data, null, 2));
  } else if (typeof localStorage !== 'undefined') {
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(data));
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSave: CuisineCustomData | null = null;
let activeSave: Promise<void> | null = null;
// 初始读盘完成前禁止写盘：避免空状态把用户已有配置覆盖掉
let saveReady = false;
let saveHooksRegistered = false;

/**
 * 初始加载完成后调用：打开写盘门控并注册离场 flush。
 * 与 appStore 的 configPersistenceReady 同一思路，只允许调用一次。
 */
export function markCuisineCustomSaveReady(): void {
  saveReady = true;
  registerCuisineCustomSaveHooks();
}

/** 防抖落盘（300ms）；写盘门控未打开时忽略；写失败仅打日志，不中断界面 */
export function scheduleSaveCuisineCustom(data: CuisineCustomData): void {
  if (!saveReady) return;
  pendingSave = data;
  // 写入完成后会直接接着保存最新改动。
  if (activeSave) return;
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    void flushCuisineCustomSave();
  }, SAVE_DEBOUNCE_MS);
}

async function writePendingCuisineCustom(): Promise<void> {
  while (pendingSave) {
    const snapshot = pendingSave;
    pendingSave = null;
    try {
      await writeCuisineCustom(snapshot);
    } catch (err) {
      log.warn('保存料理自定义配置失败:', err);
    }
  }
  activeSave = null;
}

/** 立即开始保存，并等待队列中的改动写完。 */
export function flushCuisineCustomSave(): Promise<void> {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!activeSave && pendingSave) {
    activeSave = writePendingCuisineCustom();
  }
  return activeSave ?? Promise.resolve();
}

/**
 * 注册离场 flush（只注册一次）：
 * 正常关窗、切后台与页面卸载时尽早开始写盘。
 * Tauri 进程被强杀时异步写盘仍可能来不及完成，这是 plugin-fs 的固有限制。
 */
function registerCuisineCustomSaveHooks(): void {
  if (saveHooksRegistered || typeof window === 'undefined') return;
  saveHooksRegistered = true;
  const flush = () => {
    void flushCuisineCustomSave();
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });
  window.addEventListener('pagehide', flush);
  window.addEventListener('beforeunload', flush);
}
