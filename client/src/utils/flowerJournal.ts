import { flowerKey, type BreedingModel, type FlowerColorId, type FlowerFamilyId,
  type FlowerPlantCell, type FlowerRecipe, type BoundaryMode } from './flowerHybrid';
import { KNOWN_FLOWER_KEYS, type FlowerInventory } from './flowerBoard';

export const LEDGER_KEY = 'maapetit-flower-ledger-v1';
export const JOURNAL_KEY = 'maapetit-flower-journal-v1';
export interface StockNote {
  planted: number;
  reserve: number;
  picked: number;
  reminder: number;
  zero: boolean;
}
export type Ledger = Record<string, StockNote>;

export function loadLedger(): Ledger {
  const notes: Ledger = {};
  try {
    const raw = JSON.parse(localStorage.getItem(LEDGER_KEY) || '{}');
    for (const key of KNOWN_FLOWER_KEYS) {
      const row = raw?.[key];
      if (row && [row.planted, row.reserve, row.picked, row.reminder].every(n =>
        Number.isInteger(n) && n >= 0 && n <= 99) && typeof row.zero === 'boolean') notes[key] = row;
    }
  } catch { return {}; }
  return notes;
}

// External stock edits supersede an explicit zero only for the affected colors.
export function reconcileStockNotes(notes: Ledger, previous: FlowerInventory, next: FlowerInventory, clearAll: boolean): Ledger {
  let result = notes;
  for (const [key, note] of Object.entries(notes)) {
    if (!note.zero || (!clearAll && previous[key] === next[key])) continue;
    if (result === notes) result = { ...notes };
    result[key] = { ...note, zero: false };
  }
  return result;
}

export function availableStock(stock: FlowerInventory, notes: Ledger): FlowerInventory {
  const result = { ...stock };
  for (const [key, note] of Object.entries(notes)) {
    if (key in stock || note.zero) result[key] = Math.max(0, (stock[key] ?? 0) - note.reserve);
  }
  return result;
}

export function requirements(cells: readonly (FlowerPlantCell | null)[], obstacles: readonly boolean[] = []) {
  const result: FlowerInventory = {};
  cells.forEach((cell, i) => {
    if (!cell || obstacles[i]) return;
    const key = flowerKey(cell.family, cell.color);
    result[key] = (result[key] ?? 0) + 1;
  });
  return result;
}

export function parentNeeds(recipe: FlowerRecipe, stock: FlowerInventory) {
  const { family, parentA, parentB } = recipe;
  const needs = requirements([parentA, parentB].map(color => ({ family, color })));
  return [...new Set([parentA, parentB])].map(color => {
    const key = flowerKey(family, color);
    return { color, need: needs[key], missing: stock[key] === undefined ? null : Math.max(0, needs[key] - stock[key]) };
  });
}

/**
 * 社区实测暂定每日品质限额（2026-12-26/27 口径，待进一步核实）：
 * 普通（白）10 / 蓝 10 / 紫 8 / 金 6；新花色与亲本复制共享对应产出品质的当日限额。
 */
export const COMMUNITY_DAILY_CAPS = [10, 10, 8, 6] as const;

export function cappedYield(pmf: number[], limit: number, used: number) {
  const remaining = Math.max(0, Math.floor(limit - used));
  let expected = 0, hit = 0;
  pmf.forEach((prob, k) => {
    expected += prob * Math.min(k, remaining);
    if (k >= remaining) hit += prob;
  });
  return { remaining, expected, hit };
}

/**
 * 新花色与亲本复制共享同一品质当日限额时的截断期望估算。
 * 设该品质总产出分布为 pmfTotal[n]，且在总产出恰好为 n 时的目标新色概率质量之和为 targetMassByTotal[n]：
 * 随机结算次序下，触顶后剩余名额在 n 株同品质后代中均匀分配，因此
 *   E[目标_限额后] = Σ_{n>=1} targetMassByTotal[n] * min(1, remaining / n)
 *   E[总产_限额后] = Σ_{n>=0} pmfTotal[n] * min(n, remaining)
 */
export function cappedSharedYield(
  pmfTotal: readonly number[],
  targetMassByTotal: readonly number[],
  limit: number,
  used: number,
) {
  const remaining = Math.max(0, Math.floor(limit - used));
  let cappedTotal = 0;
  let cappedTarget = 0;
  let hit = 0;
  for (let n = 0; n < pmfTotal.length; n++) {
    const prob = pmfTotal[n] ?? 0;
    if (prob > 0) {
      cappedTotal += prob * Math.min(n, remaining);
      if (n >= remaining) hit += prob;
    }
    const tMass = targetMassByTotal[n] ?? 0;
    if (n > 0 && tMass > 0 && remaining > 0) {
      cappedTarget += tMass * Math.min(1, remaining / n);
    }
  }
  return { remaining, cappedTotal, cappedTarget, hit };
}

export interface GardenSnapshot {
  family: FlowerFamilyId;
  rows: number;
  cols: number;
  cells: (FlowerColorId | null)[];
  obstacles: boolean[];
  boundaryMode: BoundaryMode;
  targets: FlowerColorId[];
  trialRoute?: string;
}

export function validSnapshot(value: GardenSnapshot): boolean {
  if (!value || typeof value.family !== 'string' || ![value.rows, value.cols].every(n => Number.isInteger(n) && n > 0 && n <= 128) ||
      !Array.isArray(value.cells) || !Array.isArray(value.obstacles) ||
      value.cells.length !== value.rows * value.cols || value.obstacles.length !== value.cells.length ||
      !['open_grass', 'walled'].includes(value.boundaryMode) ||
      !Array.isArray(value.targets) || !value.targets.length || value.targets.length > 32 ||
      !value.obstacles.every(x => typeof x === 'boolean')) return false;
  const valid = (c: FlowerColorId) => typeof c === 'string' && KNOWN_FLOWER_KEYS.has(flowerKey(value.family, c));
  return value.cells.every(c => c === null || valid(c)) && value.targets.every(valid);
}

/** Older unbounded layouts can be 2×2. Pad them without moving planted cells. */
export function padSnapshotForManualLayout(g: GardenSnapshot): GardenSnapshot {
  const rows = Math.max(3, g.rows);
  const cols = Math.max(3, g.cols);
  if (rows === g.rows && cols === g.cols) return g;
  const top = Math.floor((rows - g.rows) / 2);
  const left = Math.floor((cols - g.cols) / 2);
  const cells = Array<FlowerColorId | null>(rows * cols).fill(null);
  const obstacles = Array<boolean>(rows * cols).fill(false);
  for (let row = 0; row < g.rows; row++) for (let col = 0; col < g.cols; col++) {
    const from = row * g.cols + col;
    const to = (row + top) * cols + col + left;
    cells[to] = g.cells[from];
    obstacles[to] = g.obstacles[from];
  }
  return { ...g, rows, cols, cells, obstacles };
}

export const grades = ['common', 'blue', 'purple', 'gold'] as const;
export interface Observation {
  id?: string;
  day: string;
  version: string;
  weather: string;
  stage: string;
  watered: boolean;
  guest: number;
  npc: number;
  rate: number;
  model?: BreedingModel;
  garden: GardenSnapshot;
  predicted: number;
  actual: number[] | null;
  byproducts: number;
  interference: boolean;
}

export function loadJournal(): Observation[] {
  try {
    const data = JSON.parse(localStorage.getItem(JOURNAL_KEY) || '[]');
    return data.filter((r: Observation) => r && validSnapshot(r.garden) &&
      [r.day, r.version, r.weather, r.stage].every(v => typeof v === 'string') &&
      [r.predicted, r.rate, r.guest, r.npc, r.byproducts].every(Number.isFinite) &&
      (r.actual === null || (Array.isArray(r.actual) && r.actual.length === 4 &&
        r.actual.every(n => Number.isInteger(n) && n >= 0))))
      .map((r: Observation, index: number) => ({
        ...r,
        id: typeof r.id === 'string' && r.id ? r.id : `legacy-${index}-${r.day}`,
        model: r.model === 'm3' || r.model === 'm1' ? r.model : undefined,
      }));
  } catch { return []; }
}

export function summarizeJournal(rows: Observation[]) {
  const groups = new Map<string, { garden: GardenSnapshot; model: BreedingModel; n: number; delta: number }>();
  const totals = grades.map(() => 0);
  const days = new Map<string, number>();
  for (const { day, actual, garden, predicted, interference, model } of rows) {
    if (!actual || interference) continue;
    const count = actual.reduce((a, b) => a + b, 0);
    actual.forEach((n, i) => { totals[i] += n; });
    days.set(day, (days.get(day) ?? 0) + count);
    if (!model) continue;
    const key = JSON.stringify([model, garden]);
    const group = groups.get(key) ?? { garden, model, n: 0, delta: 0 };
    group.n++;
    group.delta += count - predicted;
    groups.set(key, group);
  }
  return { totals, days: [...days].sort(([a], [b]) => a.localeCompare(b)), groups: [...groups.values()] };
}

// Expand shared prerequisites once per generation. Quantities are lower bounds, not guaranteed harvests.
export function unlockStages(recipes: readonly FlowerRecipe[], stock: FlowerInventory) {
  const known = { ...stock };
  const stages: FlowerRecipe[][] = [];
  for (;;) {
    const needsSecondForSelfCross = (r: FlowerRecipe) => (known[flowerKey(r.family, r.result)] ?? 0) < 2 &&
      recipes.some(candidate => candidate.family === r.family && candidate.parentA === r.result && candidate.parentB === r.result);
    const next = recipes.filter(r => ((known[flowerKey(r.family, r.result)] ?? 0) === 0 || needsSecondForSelfCross(r)) &&
      parentNeeds(r, known).every(p => p.missing === 0));
    if (!next.length) return stages;
    stages.push(next);
    for (const r of next) {
      const key = flowerKey(r.family, r.result);
      known[key] = (known[key] ?? 0) + 2;
    }
  }
}


// Keep one cell of padding around plants, so clipping never removes a potential spawn slot.
export function compactGarden(g: GardenSnapshot): GardenSnapshot {
  const occupied = g.cells.flatMap((c, i) => c || g.obstacles[i] ? [i] : []);
  if (!occupied.length || Math.min(g.rows, g.cols) < 3) return g;
  const bounds = (coords: number[], size: number) => {
    const start = Math.max(0, Math.min(...coords) - 1);
    const end = Math.min(size, Math.max(3, Math.max(...coords) + 2));
    return [Math.min(start, end - 3), end];
  };
  const [top, bottom] = bounds(occupied.map(i => Math.floor(i / g.cols)), g.rows);
  const [left, right] = bounds(occupied.map(i => i % g.cols), g.cols);
  const rows = bottom - top, cols = right - left;
  const indices = Array.from({ length: rows * cols }, (_, i) => (top + Math.floor(i / cols)) * g.cols + left + i % cols);
  return { ...g, rows, cols, cells: indices.map(i => g.cells[i]), obstacles: indices.map(i => g.obstacles[i]) };
}
