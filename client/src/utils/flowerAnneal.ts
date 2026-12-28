import {
  createFastMultiEvalContext,
  fastEvaluateMultiGrid,
  getMultiRecipeTopology,
  isBetterScore,
  type CandidateScore,
  type FlowerColorId,
  type SolveMultiRecipeParams,
  type SolveMultiRecipeResult,
} from './flowerHybrid';
import { rearrangeFlowerNeighborhood } from './flowerNeighborhood';

const INCREMENTAL_THRESHOLD = 260;

/** 同步筛选、复核并复制入选的网格。网格和逐色缓冲在下一次试探时会被改写。 */
export type ConsiderFlowerGrid = (
  grid: Int8Array, score: CandidateScore, checks?: readonly number[], expected?: readonly number[],
) => boolean;

interface BatchOptions {
  round: number;
  stop: () => boolean;
  consider: ConsiderFlowerGrid;
  /** 对照路径只为外部验收跟踪期望，不把这些下限计入缺口或温度。 */
  observeFloors?: readonly number[];
  /** 逐色下限尚未满足的起点，只供后续搜索使用。每批最多返回一个。 */
  onNear?: (grid: Int8Array, missing: number, score: CandidateScore) => void;
  maxByproduct?: number;
  minChecks?: readonly number[];
  minimums?: Partial<Record<FlowerColorId, number>>;
}

interface NearSeed {
  grid: Int8Array;
  missing: number;
  score: CandidateScore;
}

/** 确定性 xorshift32 伪随机数生成器，保证同一输入始终产生完全一致的布局。 */
function createRng(seed: number): () => number {
  let state = (seed | 0) || 0x6d2b79f5;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

function hashGrid(
  grid: Int8Array,
  rows: number,
  cols: number,
  choices: number,
  objective: SolveMultiRecipeParams['objective'],
  strictNoByproduct: boolean,
): number {
  let h = 2166136261;
  h = Math.imul(h ^ rows, 16777619);
  h = Math.imul(h ^ cols, 16777619);
  h = Math.imul(h ^ choices, 16777619);
  h = Math.imul(h ^ (objective === 'max_expected' ? 1 : 2), 16777619);
  h = Math.imul(h ^ (strictNoByproduct ? 3 : 4), 16777619);
  for (let i = 0; i < grid.length; i++) {
    h = Math.imul(h ^ (grid[i] + 2), 16777619);
  }
  return h | 0;
}

function scalarEnergy(
  score: CandidateScore,
  strictNoByproduct: boolean,
  objective: SolveMultiRecipeParams['objective'],
  maxByproduct: number,
): number {
  const excessByproduct = Math.max(0, score.byproductJudgments - maxByproduct);
  const byproductPenalty = strictNoByproduct ? 25 : 0.5;
  const excessPenalty = excessByproduct * 25;
  const attempts = score.effectiveAttempts ?? score.targetJudgments;
  if (objective === 'max_expected') {
    return (
      score.expectedYield * 10
      + attempts * 0.01
      - score.byproductJudgments * byproductPenalty
      - excessPenalty
    );
  }
  return (
    attempts
    + score.expectedYield * 0.05
    - score.byproductJudgments * byproductPenalty
    - excessPenalty
  );
}

/**
 * 基于 fastEvaluateMultiGrid 目标函数的确定性模拟退火（Simulated Annealing）深度优化。
 *
 * 在给定地形、障碍、花色库存与防串色约束下，通过两格互换、单格增删改色与三格轮换操作，
 * 跳出贪心/局部相邻互换的局部最优，寻找更高的目标判定数或期望产出。
 */
export function annealFlowerCandidate(
  params: SolveMultiRecipeParams,
  field: SolveMultiRecipeResult,
  onImprove: (grid: Int8Array, score: CandidateScore) => boolean,
  stop?: () => boolean,
): boolean {
  // 主线保底保留原来的规模限制、随机序列、温度和接受条件。
  return runAnneal(params, field, onImprove, stop);
}

/** 每批由调用者指定起点和全局轮次。返回 false 表示预算耗尽，已复核的结果仍可用。 */
export function exploreFlowerBatch(
  params: SolveMultiRecipeParams,
  start: SolveMultiRecipeResult,
  options: BatchOptions,
): boolean {
  return runAnneal(params, start, options.consider, options.stop, options);
}

function runAnneal(
  params: SolveMultiRecipeParams,
  field: SolveMultiRecipeResult,
  onImprove: BatchOptions['consider'],
  stop?: () => boolean,
  batch?: BatchOptions,
): boolean {
  const { rows, cols, parentColors } = field;
  const cellCount = rows * cols;
  const large = cellCount > INCREMENTAL_THRESHOLD;
  if (stop?.()) return false;
  if ((!batch && large) || !parentColors.length) return true;

  const { targetColors } = getMultiRecipeTopology(params.recipes);
  const context = createFastMultiEvalContext(
    rows,
    cols,
    field.boundaryMode === 'open_grass',
    params.family,
    parentColors,
    new Set(targetColors),
    params.effectiveRate,
    params.targetRanks, params.recipes[0]?.id,
    params.breedingModel,
  );

  const grid = Int8Array.from(field.cells, (cell, i) =>
    field.obstacles[i] ? -1 : cell ? parentColors.indexOf(cell.color) + 1 : 0,
  );

  const free: number[] = [];
  for (let i = 0; i < cellCount; i++) {
    if (grid[i] >= 0) free.push(i);
  }
  if (free.length < 4) return true;

  const choices = parentColors.length + 1;
  const remaining = [
    Infinity,
    ...parentColors.map(c =>
      params.quantityMode === 'fixed_pair' ? (field.unusedByColor[c] ?? 0) : Infinity,
    ),
  ];
  let spare = params.quantityMode === 'auto_split' ? field.totalUnused : Infinity;

  const trialChecks = !batch && context.rankCount > 1 ? new Array<number>(context.rankCount) : undefined;
  const minChecks = batch?.minChecks;
  const floors = targetColors.map(c => batch?.minimums?.[c] ?? 0);
  const observe = large && targetColors.length > 1 && batch?.observeFloors?.every((n, i) =>
    n <= (minChecks?.[i] ?? 0) * context.slots.rate + 1e-8);
  const expected: number[] | undefined = observe || floors.some(v => v > 0) ? [] : undefined;
  const checks: number[] | undefined = minChecks && targetColors.length > 1 ? [] : undefined;
  const fullScore = () => fastEvaluateMultiGrid(grid, context, trialChecks, expected, checks);
  let bestScore = fullScore();
  if (trialChecks) bestScore.checksByRank = trialChecks.slice();
  let maxByproduct = batch && params.strictNoByproduct ? 0 : batch?.maxByproduct ?? bestScore.byproductJudgments;

  // 允许搜索链暂时损失某一色，用短缺调整转移概率。正式接纳由调用者按固定基线复核。
  const shortage = (score: CandidateScore, byTarget = checks) => {
    let missing = 0;
    if (minChecks) {
      for (let t = 0; t < minChecks.length; t++) {
        missing += Math.max(0, minChecks[t] - (byTarget?.[t] ?? score.targetJudgments));
      }
    }
    if (expected && batch?.minimums) {
      for (let t = 0; t < floors.length; t++) {
        const deficit = floors[t] - expected[t];
        if (deficit > 1e-10) missing += deficit / Math.max(0.01, params.effectiveRate);
      }
    }
    return missing;
  };
  let near: NearSeed | undefined;
  const trackShortage = (score: CandidateScore) => {
    const missing = shortage(score);
    if (batch?.onNear && missing > 0 && score.byproductJudgments <= maxByproduct &&
        (!near || missing < near.missing || (missing === near.missing &&
          isBetterScore(score, near.score, params.strictNoByproduct, params.objective)))) {
      near = { grid: grid.slice(), missing, score };
    }
    return missing;
  };
  const finish = (complete: boolean) => {
    if (batch?.onNear && near) {
      // 即便中断也只交还独立的起点，重新全盘核算以消除增量期望的舍入误差。
      const counts: number[] = [];
      const score = fastEvaluateMultiGrid(near.grid, context, undefined, expected, counts);
      const missing = shortage(score, counts);
      if (missing > 0 && score.byproductJudgments <= maxByproduct) batch.onNear(near.grid, missing, score);
    }
    return complete;
  };
  const energy = (score: CandidateScore, missing: number) =>
    scalarEnergy(score, params.strictNoByproduct, params.objective, maxByproduct) - 1.5 * missing;
  let bestEnergy = energy(bestScore, trackShortage(bestScore));
  let curEnergy = bestEnergy;

  const bestGrid = grid.slice();
  const bestRemaining = remaining.slice();
  let bestSpare = spare;

  const salt = batch ? Math.imul(batch.round + 1, 0x9e3779b9) : 0;
  const rand = createRng(hashGrid(grid, rows, cols, choices, params.objective, params.strictNoByproduct) ^ salt);

  // 小田单步成本随画布增长，大田用增量评分，均按固定步数分批检查截止时间。
  const totalSteps = Math.min(18_000, Math.max(3_000, Math.floor(720_000 / cellCount)));
  const cycles = 2;
  const stepsPerCycle = Math.floor(totalSteps / cycles);
  const heat = batch ? [1, 0.45, 0.8, 0.25][batch.round % 4] : 1;
  const baseTemp = (params.objective === 'max_expected' ? 1.8 : 2.2) * heat;
  const endTemp = 0.02;

  let temp = baseTemp;
  let deltaSum = 0;
  let deltaCount = 0;

  const transition = (nextScore: CandidateScore): boolean => {
    if (nextScore.byproductJudgments > maxByproduct) return false;
    const missing = trackShortage(nextScore);
    const nextEnergy = energy(nextScore, missing);
    const delta = nextEnergy - curEnergy;
    const take = delta >= 0 || rand() < Math.exp(delta / temp);
    if (batch && Math.abs(delta) > 1e-6) {
      deltaSum += Math.min(8, Math.abs(delta));
      deltaCount++;
    }

    // 扩展搜索中独立判断「是否入选」和「是否向此处移动」。即使退火决定回滚，
    // 仍保存符合约束的改进。临时的副产物减少也不改变下一步的保护门槛。
    let save = false;
    if (batch) {
      save = !missing && onImprove(grid, nextScore, checks, expected);
    } else if (take && isBetterScore(nextScore, bestScore, params.strictNoByproduct, params.objective)) {
      if (trialChecks) nextScore.checksByRank = trialChecks.slice();
      if (!onImprove(grid, nextScore)) return false;
      maxByproduct = nextScore.byproductJudgments;
      save = true;
    }
    if (save) {
      bestScore = nextScore;
      bestEnergy = nextEnergy;
      bestGrid.set(grid);
      for (let c = 0; c < choices; c++) bestRemaining[c] = remaining[c];
      bestSpare = spare;
    }
    if (take) curEnergy = nextEnergy;
    return take;
  };

  const tryAccept = (_changed: number[], revert: () => void): void => {
    if (transition(fullScore())) return;
    revert();
  };
  const restart = (seed?: NearSeed) => {
    grid.set(seed?.grid ?? bestGrid);
    for (let c = 0; c < choices; c++) remaining[c] = bestRemaining[c];
    spare = bestSpare;
    curEnergy = bestEnergy;
    if (seed) {
      // 近可行阵可能来自被回滚的试探，重建它的可用库存，保留正式最佳的独立快照。
      for (let i = 0; i < grid.length; i++) {
        if (grid[i] === bestGrid[i]) continue;
        remaining[bestGrid[i]]++;
        remaining[grid[i]]--;
        spare += Number(bestGrid[i] > 0) - Number(grid[i] > 0);
      }
      curEnergy = energy(seed.score, seed.missing);
    }
  };

  for (let cycle = 0; cycle <= cycles; cycle++) {
    // 第二段从已保存的候选回火。按第一段的典型分差调整，限制极端跳变的影响。
    // 有逐色缺口时，额外从缺口最小的阵型短程回火一次，仍受同一截止时间约束。
    const repair = cycle === cycles;
    if (repair && !near) break;
    if (cycle > 0) restart(repair ? near : undefined);
    const scale = deltaCount ? Math.min(1.6, Math.max(0.4, deltaSum / deltaCount / 3)) : 1;
    const steps = repair ? Math.floor(stepsPerCycle / 4) : stepsPerCycle;
    const startTemp = cycle === 0 ? baseTemp : baseTemp * (repair ? 0.25 : 0.45) * scale;
    const cooling = Math.pow(endTemp / startTemp, 1 / steps);
    temp = startTemp;

    for (let step = 0; step < steps; step++) {
      if ((step & 63) === 0 && stop?.()) return finish(false);
      temp *= cooling;
      const moveType = rand();

      if (moveType < 0.60) {
        // 1. 两格互换：保持各类花朵总数不变
        const i = free[Math.floor(rand() * free.length)];
        const j = free[Math.floor(rand() * free.length)];
        if (i === j || grid[i] === grid[j]) continue;

        const a = grid[i];
        const b = grid[j];
        grid[i] = b;
        grid[j] = a;
        tryAccept([i, j], () => {
          grid[i] = a;
          grid[j] = b;
        });
      } else if (moveType < 0.85) {
        // 2. 单格增删/改色：允许利用未用完的库存或腾出空位解除受阻
        const i = free[Math.floor(rand() * free.length)];
        const oldV = grid[i];
        const newV = Math.floor(rand() * choices);
        if (newV === oldV) continue;

        const spareDelta = (oldV > 0 ? 1 : 0) - (newV > 0 ? 1 : 0);
        if (remaining[newV] <= 0 || spare + spareDelta < 0) continue;

        grid[i] = newV;
        remaining[oldV]++;
        remaining[newV]--;
        spare += spareDelta;
        tryAccept([i], () => {
          grid[i] = oldV;
          remaining[newV]++;
          remaining[oldV]--;
          spare -= spareDelta;
        });
      } else {
        // 3. 三格轮换：跳出两格互换难以跨越的局部最优
        const i = free[Math.floor(rand() * free.length)];
        const j = free[Math.floor(rand() * free.length)];
        const k = free[Math.floor(rand() * free.length)];
        if (i === j || j === k || i === k) continue;
        const a = grid[i];
        const b = grid[j];
        const c = grid[k];
        if (a === b && b === c) continue;

        grid[i] = c;
        grid[j] = a;
        grid[k] = b;
        tryAccept([i, j, k], () => {
          grid[i] = a;
          grid[j] = b;
          grid[k] = c;
        });
      }
    }
  }

  // 分支多时降低重排频率；大田的全局试探较少，每轮都做一次局部重排。
  if (!batch || (!large && batch.round % (choices > 5 ? 4 : 2))) return finish(true);
  if (batch.stop()) return finish(false);
  restart();
  const critical = [false, ...parentColors.map(c => params.recipes.some(r =>
    (batch.minimums?.[r.result] ?? 0) > 0 && (r.parentA === c || r.parentB === c)))];
  const complete = rearrangeFlowerNeighborhood(params, field, grid, free, remaining, spare, critical, rand, batch.stop,
    () => {
      const score = fullScore();
      if (score.byproductJudgments <= maxByproduct && !trackShortage(score)) {
        onImprove(grid, score, checks, expected);
      }
    });
  return finish(complete);
}
