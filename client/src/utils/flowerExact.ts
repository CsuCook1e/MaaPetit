import {
  createFastMultiEvalContext,
  fastEvaluateMultiGrid,
  getMultiRecipeTopology,
  isBetterScore,
  type CandidateScore,
  type FastMultiEvalContext,
  type SolveMultiRecipeParams,
  type SolveMultiRecipeResult,
} from './flowerHybrid';

// ways[t] 是已处理的颜色共占 t 格的排法数。每增加一种颜色，
// 从剩余空格中选 k 格，倒序更新以免重复使用同一种颜色。
function countStates(free: number, caps: number[], total: number, limit: number): number {
  const ways = new Float64Array(total + 1);
  ways[0] = 1;
  let states = 1;
  for (const cap of caps) {
    for (let t = total - 1; t >= 0; t--) {
      if (!ways[t]) continue;
      let choices = 1;
      for (let k = 1; k <= Math.min(cap, total - t); k++) {
        choices = (choices * (free - t - k + 1)) / k;
        const added = ways[t] * choices;
        states += added;
        if (states > limit) return Infinity;
        ways[t + k] += added;
      }
    }
  }
  return states;
}

const quickLimit = (area: number) => Math.min(15_000, Math.floor(180_000 / area));

function exactSpace(params: SolveMultiRecipeParams, limit: number) {
  const { rows, cols, family, recipes, quantityMode } = params;
  if (params.spaceMode !== 'custom' || recipes.length === 0) return null;

  const grid = new Int8Array(rows * cols);
  const free: number[] = [];
  for (let i = 0; i < grid.length; i++) {
    if (params.obstacles?.[i]) grid[i] = -1;
    else free.push(i);
  }
  const { parentColors, targetColors } = getMultiRecipeTopology(recipes);
  const total = quantityMode === 'auto_split'
    ? Math.max(0, Math.min(free.length, Math.floor(params.totalCount))) : free.length;
  const caps = parentColors.map(c => quantityMode === 'fixed_pair' ? Math.floor(params.colorCounts[c] ?? 4) : total);
  const states = countStates(free.length, caps, total, limit);
  if (states > limit) return null;

  const ctx = createFastMultiEvalContext(
    rows, cols, params.boundaryMode === 'open_grass', family, parentColors,
    new Set(targetColors), params.effectiveRate, params.targetRanks, params.recipes[0]?.id,
    params.breedingModel,
  );
  return { grid, free, parentColors, caps, total, ctx, states };
}

/** 保持 QUICK 和原 DEEP 的枚举顺序。完整遍历后另报未经过滤的主目标上界，即使没有改善。 */
export function exactFlowerCandidate(
  params: SolveMultiRecipeParams,
  mode: 'quick' | 'deep',
  accept?: (grid: Int8Array, score: CandidateScore) => boolean,
  onComplete?: (upper: number) => void,
  stop?: () => boolean,
): SolveMultiRecipeResult['cells'] | null {
  const { rows, cols, family, strictNoByproduct, objective } = params;
  const limit = quickLimit(rows * cols) * (mode === 'deep' ? 10 : 1);
  const space = exactSpace(params, limit);
  if (!space || space.total < 2) return null;
  const { grid, free, parentColors, caps, total, ctx } = space;
  const best = grid.slice();
  let bestScore = fastEvaluateMultiGrid(grid, ctx);
  const trialChecks = ctx.rankCount > 1 ? new Array<number>(ctx.rankCount) : undefined;
  let upper = 0;
  let visited = 0;

  // 只向后选种植位置，跳过的格子留空。每种布局恰好走到一次。
  function visit(start: number, planted: number): boolean {
    if (stop && (visited++ & 63) === 0 && stop()) return false;
    if (planted >= 2) {
      const score = fastEvaluateMultiGrid(grid, ctx, trialChecks);
      upper = Math.max(upper, objective === 'max_expected'
        ? score.expectedYield : (score.effectiveAttempts ?? score.targetJudgments));
      // 同分阵型可能覆盖不同目标。先按原阵约束筛选，不能只在枚举结束后拒绝第一名。
      if (isBetterScore(score, bestScore, strictNoByproduct, objective) && (!accept || accept(grid, score))) {
        if (trialChecks) score.checksByRank = trialChecks.slice();
        bestScore = score;
        best.set(grid);
      }
    }
    if (planted >= total) return true;
    for (let i = start; i < free.length; i++) {
      const idx = free[i];
      for (let c = 0; c < caps.length; c++) {
        if (caps[c] <= 0) continue;
        grid[idx] = c + 1;
        caps[c]--;
        if (!visit(i + 1, planted + 1)) return false;
        caps[c]++;
      }
      grid[idx] = 0;
    }
    return true;
  }
  if (!visit(0, 0)) return null;
  onComplete?.(upper);
  if (!bestScore.targetJudgments) return null;
  return Array.from(best, v => v > 0 ? { family, color: parentColors[v - 1] } : null);
}

/** order 前 depth 格已确定（含留空），后面的 0 尚可改种。remaining 是还可种下的株数上限。 */
export function createFlowerBound(ctx: FastMultiEvalContext, free: number[]) {
  const { rows, cols, openGrass, pairRel, stride } = ctx;
  const position = new Int32Array(rows * cols).fill(-1);
  for (const i of free) position[i] = 0;
  const neighbors: number[][] = [];
  const edge = new Uint8Array(rows * cols);
  for (const i of free) {
    const row = Math.floor(i / cols);
    const col = i % cols;
    neighbors[i] = [];
    for (let r = row - 1; r <= row + 1; r++) {
      for (let c = col - 1; c <= col + 1; c++) {
        if (r < 0 || r >= rows || c < 0 || c >= cols) {
          if (openGrass) edge[i] = 1;
        } else {
          const j = r * cols + c;
          if (i !== j && position[j] >= 0) neighbors[i].push(j);
        }
      }
    }
  }
  const order = free.slice().sort((a, b) => neighbors[b].length - neighbors[a].length);
  order.forEach((i, k) => { position[i] = k; });
  const rate = ctx.slots.rate;
  const outer = openGrass ? 2 * (rows + cols) + 4 : 0;

  function upperBound(grid: Int8Array, depth: number, remaining: number) {
    let forcedByproducts = 0;
    let planted = 0;
    let activePlanted = 0;
    let slots = outer + order.length;
    let plantedRawCap = 0;
    const avail = Math.min(remaining, order.length - depth);
    for (const i of order) {
      const v = grid[i];
      if (!v && (position[i] < depth || !avail)) continue;
      if (v) {
        planted++;
        slots--;
      }
      // 未确定的邻株均按可配对估计，受阻邻株仍可作为配偶。发起者必须能留出
      // 至少一个邻位，不预先排除斜角（后续可能填满正交格）。
      let vacancy = edge[i] !== 0;
      let possible = 0;
      let byproducts = 0;
      for (const j of neighbors[i]) {
        const w = grid[j];
        if (w) {
          const relation = pairRel[v * stride + w];
          if (v && relation === 2) byproducts++;
        } else if (position[j] < depth) vacancy = true;
        else possible++;
      }
      // 两株均已种下，且无论如何也堵不住发起者时，已有副产物判定无法消除。
      if (vacancy || possible > avail) forcedByproducts += byproducts;
      if (v && (vacancy || possible > 0)) {
        activePlanted++;
        plantedRawCap += neighbors[i].length;
      }
    }
    const maxPlanted = planted + avail;
    const maxInitiators = activePlanted + avail;
    if (maxPlanted < 2 || maxInitiators === 0 || slots === 0) {
      return { judgments: 0, expectedYield: 0, forcedByproducts, maxRawChecks: 0 };
    }
    const degLimit = maxPlanted - 1;
    let futureRawCap = 0;
    for (let k = 0; k < avail; k++) {
      futureRawCap += Math.min(neighbors[order[depth + k]].length, degLimit);
    }
    const maxRawChecks = Math.min(maxPlanted * degLimit, plantedRawCap + futureRawCap);
    const maxPairs = maxPlanted / 2;
    const qNew = ctx.newColorShare;
    if (ctx.breedingModel === 'm1') {
      return {
        judgments: Math.min(maxPairs, maxInitiators),
        expectedYield: Math.min(slots, maxPairs * rate, maxInitiators * rate) * qNew,
        forcedByproducts,
        maxRawChecks,
      };
    }
    return {
      judgments: Math.min(maxInitiators, rate > 0 ? maxPairs / rate : maxInitiators),
      expectedYield: Math.min(slots, maxPairs, maxInitiators * rate) * qNew,
      forcedByproducts,
      maxRawChecks,
    };
  }
  return { order, upperBound };
}

/** 同一规范化输入的深度优先搜索栈。1..K 为亲本色，K+1 为留空，0 表示尚未尝试。 */
export interface FlowerExactCursor {
  depth: number;
  choices: Uint8Array;
}

interface FlowerExactOptions {
  /** grid 只在回调期间有效。库存以外的约束和最终排序由调用方统一复核。 */
  consider: (grid: Int8Array, score: CandidateScore) => void;
  /** 只可使用满足全部硬约束的主目标值，尚无可行解时传 -Infinity。 */
  lowerBound: () => number;
  minimumYield?: number;
  /** 下限与 getMultiRecipeTopology(...).targetColors 同序。 */
  minimums?: readonly number[];
  minChecks?: readonly number[];
  maxByproduct?: number;
  /** 仅首次进入较大的精确搜索且尚无可行解时尝试，时间仍计入同一次请求。 */
  warmStart?: () => void;
  /** 在 stop 检查前暴露当前位置。游标会复用，保留断点时须立即复制 depth 和 choices。 */
  onCursor?: (cursor: FlowerExactCursor) => void;
  stop: () => boolean;
  resume?: FlowerExactCursor;
}

/** 只证明固定地形的主目标。首轮枚举之外按可行状态数和整盘复核成本决定是否启动。 */
export function searchFlowerExact(
  params: SolveMultiRecipeParams,
  {
    consider, lowerBound, minimumYield = 0, minimums = [], minChecks = [], maxByproduct = Infinity,
    warmStart, onCursor, stop, resume,
  }: FlowerExactOptions,
): { status: 'skipped' | 'complete' | 'interrupted'; cursor?: FlowerExactCursor } {
  // 包含普通 4×4 双亲和 5×5 自交田。未剪枝的状态数只决定能否进入，运行时间仍受 stop 限制。
  const limit = Math.min(50_000_000, Math.floor(1_000_000_000 / (params.rows * params.cols)));
  const space = exactSpace(params, limit);
  if (!space) return { status: 'skipped' };
  const { grid, free, caps, total, ctx } = space;
  const { order, upperBound } = createFlowerBound(ctx, free);
  const choices = resume?.choices.slice() ?? new Uint8Array(order.length + 1);
  let depth = resume?.depth ?? 0;
  let remaining = Math.min(total, caps.reduce((sum, n) => sum + Math.max(0, n), 0));
  for (let i = 0; i < depth; i++) {
    const v = choices[i];
    if (v <= caps.length) {
      grid[order[i]] = v;
      caps[v - 1]--;
      remaining--;
    }
  }
  const allowed = params.strictNoByproduct ? 0 : maxByproduct;
  const checkProducts = Number.isFinite(allowed) && ctx.pairRel.includes(2);
  const neededYield = Math.max(minimumYield, minimums.reduce((sum, n) => sum + Math.max(0, n), 0));
  let neededRawChecks = 0;
  const targetLen = Math.max(minChecks.length, minimums.length);
  for (let t = 0; t < targetLen; t++) {
    const floorChecks = minChecks[t] ?? 0;
    const minFromYield = (minimums[t] ?? 0) > 0 ? 1 : 0;
    neededRawChecks += Math.max(floorChecks, minFromYield);
  }
  const cannotTie = () => {
    const bound = lowerBound();
    if (!(bound > 0) && !neededYield && !neededRawChecks && !checkProducts) return false;
    const { judgments, expectedYield, forcedByproducts, maxRawChecks } = upperBound(grid, depth, remaining);
    // 保留同档候选，另留浮点上界舍入余量。
    if (forcedByproducts > allowed || expectedYield + 1e-8 < neededYield || maxRawChecks < neededRawChecks) {
      return true;
    }
    const tol = 1e-6 + 1e-8;
    return params.objective === 'max_expected' ? expectedYield + 1e-6 + 1e-8 < bound : judgments + tol < bound;
  };
  const cursor = { depth, choices };
  const paused = () => {
    cursor.depth = depth;
    onCursor?.(cursor);
    return stop();
  };
  if (!resume && warmStart && space.states > quickLimit(grid.length) * 10 &&
      (minimumYield > 0 || minimums.some(n => n > 0)) && lowerBound() === -Infinity && !cannotTie()) {
    if (paused()) return { status: 'interrupted', cursor };
    warmStart();
  }
  let visited = 0;
  for (;;) {
    if ((visited++ & 63) === 0 && paused()) return { status: 'interrupted', cursor };
    if (depth === order.length || !remaining) {
      consider(grid, fastEvaluateMultiGrid(grid, ctx));
    } else if (choices[depth] || !cannotTie()) {
      let v = choices[depth] + 1;
      while (v <= caps.length && caps[v - 1] <= 0) v++;
      if (v <= caps.length + 1) {
        choices[depth] = v;
        if (v <= caps.length) {
          grid[order[depth]] = v;
          caps[v - 1]--;
          remaining--;
        }
        depth++;
        continue;
      }
    }
    if (depth === 0) return { status: 'complete' };
    choices[depth] = 0;
    const i = order[--depth];
    if (grid[i]) {
      caps[grid[i] - 1]++;
      remaining++;
      grid[i] = 0;
    }
  }
}
