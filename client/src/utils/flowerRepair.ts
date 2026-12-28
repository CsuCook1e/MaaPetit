import type { flowerCandidates } from './flowerCandidates';
import {
  createFastMultiEvalContext,
  fastEvaluateMultiGrid,
  getMultiRecipeTopology,
  type CandidateScore,
  type FastMultiEvalContext,
  type SolveMultiRecipeParams,
  type SolveMultiRecipeResult,
} from './flowerHybrid';

function createEmpiricalRepairState(grid: Int8Array, context: FastMultiEvalContext, expected: number[]) {
  const counts = new Int32Array(context.stride);
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] > 0) counts[grid[i]]++;
  }
  const checksByTarget = new Array<number>(context.targetCount).fill(0);
  const prevCounts = counts.slice();
  const prevChecks = checksByTarget.slice();
  const prevExpected = new Array<number>(context.targetCount).fill(0);
  const state = {
    counts,
    checksByTarget,
    blocked: 0,
    isolated: 0,
    prevBlocked: 0,
    prevIsolated: 0,
    evaluate() {
      prevCounts.set(counts);
      for (let t = 0; t < checksByTarget.length; t++) {
        prevChecks[t] = checksByTarget[t];
        prevExpected[t] = expected[t] ?? 0;
      }
      state.prevBlocked = state.blocked;
      state.prevIsolated = state.isolated;
      counts.fill(0);
      for (let i = 0; i < grid.length; i++) {
        if (grid[i] > 0) counts[grid[i]]++;
      }
      const score = fastEvaluateMultiGrid(grid, context, undefined, expected, checksByTarget);
      const emp = context.empirical!;
      let blocked = 0;
      let isolated = 0;
      for (let pi = 0; pi < score.planted; pi++) {
        const u = emp.planted[pi];
        if (!emp.mask[u]) blocked++;
        if (!emp.deg[u]) isolated++;
      }
      state.blocked = blocked;
      state.isolated = isolated;
      return score;
    },
    rollback() {
      counts.set(prevCounts);
      for (let t = 0; t < checksByTarget.length; t++) {
        checksByTarget[t] = prevChecks[t];
        expected[t] = prevExpected[t];
      }
      state.blocked = state.prevBlocked;
      state.isolated = state.prevIsolated;
    },
  };
  return state;
}

interface RepairOptions {
  round: number;
  stop: () => boolean;
  pool: ReturnType<typeof flowerCandidates>;
}

/** 逐色期望与 DEEP 的保护条件冲突时，先搜索同时达标的阵型。首解仍由正式候选池复核。 */
export function repairFlowerBatch(
  params: SolveMultiRecipeParams,
  field: SolveMultiRecipeResult,
  { round, stop, pool }: RepairOptions,
): boolean {
  const limits = pool.protection;
  if (!limits || pool.best) return true;
  if (stop()) return false;
  const { rows, cols, parentColors, cells, obstacles, boundaryMode } = field;
  const grid = Int8Array.from(cells, (cell, i) => obstacles[i] ? -1 : cell ? parentColors.indexOf(cell.color) + 1 : 0);
  const free: number[] = [];
  let seed = Math.imul(round + 1, 0x9e3779b9);
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] >= 0) free.push(i);
    seed = Math.imul(seed ^ (grid[i] + 2), 16777619);
  }
  if (free.length < 2 || !parentColors.length) return true;
  const random = () => ((seed = Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const { targetColors } = getMultiRecipeTopology(params.recipes);
  const context = createFastMultiEvalContext(
    rows, cols, boundaryMode === 'open_grass', params.family, parentColors, new Set(targetColors),
    params.effectiveRate, params.targetRanks, params.recipes[0]?.id, params.breedingModel,
  );
  const expected: number[] = [];
  const state = createEmpiricalRepairState(grid, context, expected);
  const consider = pool.considerGrid(field);
  const caps = [Infinity, ...parentColors.map(color =>
    params.quantityMode === 'fixed_pair' ? (params.colorCounts[color] ?? 4) : Infinity)];
  const total = params.quantityMode === 'auto_split' ? params.totalCount : Infinity;
  const rate = Math.max(0.005, Math.min(0.95, params.effectiveRate));
  // 期望缺口按一次判定的成功概率换算，并与模拟退火温度区间保持同量级。
  const weight = Math.max(5, 1.5 / rate);

  // 先缩小逐色判定、期望及地形缺口。允许跨过暂时的受阻或串色，库存始终合法。
  const cost = (score: CandidateScore) => {
    let missing = 0;
    let low = 0;
    for (let i = 0; i < pool.floors.length; i++) {
      missing += Math.max(0, pool.minChecks[i] - state.checksByTarget[i]);
      low += Math.max(0, pool.floors[i] - expected[i]);
    }
    const blocked = Math.max(0, state.blocked - limits.blocked);
    const isolated = Math.max(0, state.isolated - limits.isolated);
    const extra = Math.max(0, score.byproductJudgments - pool.maxByproduct);
    const primaryVal = params.objective === 'max_expected'
      ? score.expectedYield
      : (score.effectiveAttempts ?? score.targetJudgments);
    const primaryGap = pool.minPrimary > 0 ? Math.max(0, pool.minPrimary - 1e-6 - primaryVal) : 0;
    const primaryPenalty = params.objective === 'max_expected' ? primaryGap * weight : primaryGap * 2;
    if (!blocked && !isolated && !extra && !missing && low <= 1e-10 * pool.floors.length && primaryGap <= 0) {
      consider(grid, score);
    }
    const primary = params.objective === 'max_expected'
      ? score.expectedYield / rate
      : (score.effectiveAttempts ?? score.targetJudgments);
    return missing + low * weight + primaryPenalty + (blocked + isolated + extra) * 3 - primary * 0.06;
  };

  let current = state.evaluate();
  let penalty = cost(current);
  // 先在两个起点附近修补，连续四批无解后再用两批较高温度跳出局部最优。
  const wide = round % 6 >= 4;
  const steps = wide ? 12_000 : 6_000;
  const cooling = Math.pow(0.05, 1 / steps);
  let temp = wide ? 2.5 : 1.25;
  for (let step = 0; step < steps && !pool.best; step++) {
    if ((step & 31) === 0 && stop()) return false;
    temp *= cooling;
    const i = free[Math.floor(random() * free.length)];
    const j = free[Math.floor(random() * free.length)];
    if (i === j) continue;
    const a = grid[i];
    const b = grid[j];
    const swap = random() < 0.45;
    const value = swap ? b : Math.floor(random() * caps.length);
    if (value === a) continue;
    if (!swap && value && (state.counts[value] >= caps[value] || (!a && current.planted >= total))) continue;
    grid[i] = value;
    if (swap) grid[j] = a;
    const next = state.evaluate();
    const nextPenalty = cost(next);
    if (nextPenalty <= penalty || random() < Math.exp((penalty - nextPenalty) / temp)) {
      current = next;
      penalty = nextPenalty;
    } else {
      grid[i] = a;
      grid[j] = b;
      state.rollback();
    }
  }
  return true;
}
