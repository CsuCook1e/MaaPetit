/**
 * 多配方 / 多色（共享亲本星形与 K 色链式/复合连通）花朵杂交阵型求解器。
 *
 * 将图二分、双方向种子构造、局部搜索、对称目标配方自同构对齐与星形优质格位分配
 * 拆分为独立辅助函数，确保实测 M3 / M1 模型下的优先级与对称性一致。
 */

import {
  PAIR_DIRS,
  computeSecondarySpotContributions,
  createFastEvalContext,
  fastEvaluateMultiGrid,
  hasSpawnSlot,
  isBetterScore,
  sampleLargeGarden,
  type CandidateScore,
  type FastMultiEvalContext,
} from './flowerEmpiricalEval';
import type {
  FlowerColorId,
  FlowerFamilyId,
  FlowerPlantCell,
  QuantityMode,
  SolveLayoutResult,
  SolveObjective,
} from './flowerHybrid';

export const MULTI_SEARCH_SIDE = 28;

interface MultiCanvasEnv {
  ctx: FastMultiEvalContext;
  rows: number;
  cols: number;
  total: number;
  K: number;
  isUnlimited: boolean;
  isAutoSplit: boolean;
  effMaxTotal: number;
  minPerColor: Int32Array;
  maxPerColor: Int32Array;
  seedTargetBudget: Int32Array;
  targetDeg: Int32Array;
  baseGrid: Int8Array;
  playable: number[];
  centerR: number;
  centerC: number;
  playableSortedCenter: number[];
  strictNoByproduct: boolean;
  objective: SolveObjective;
  expanded: boolean;
  improvedScore: (grid: Int8Array, best: CandidateScore | null, goal?: SolveObjective) => CandidateScore | null;
}

function countAllColors(grid: Int8Array, K: number): [Int32Array, number] {
  const cnt = new Int32Array(K + 1);
  let sum = 0;
  for (let i = 0; i < grid.length; i++) {
    const v = grid[i];
    if (v > 0 && v <= K) {
      cnt[v]++;
      sum++;
    }
  }
  return [cnt, sum];
}

function computeMultiColorBudgets(
  K: number,
  playableCount: number,
  quantityMode: QuantityMode,
  perColorBudget: Int32Array,
  totalBudget: number,
  targetDeg: Int32Array,
  pairRel: Int8Array,
  stride: number,
) {
  const isUnlimited = quantityMode === 'unlimited';
  const isAutoSplit = quantityMode === 'auto_split';
  const effMaxTotal = isUnlimited
    ? playableCount
    : isAutoSplit
      ? Math.min(playableCount, Math.max(K, totalBudget))
      : Math.min(playableCount, perColorBudget.reduce((s, v) => s + Math.max(0, v), 0));

  const minPerColor = new Int32Array(K + 1);
  const maxPerColor = new Int32Array(K + 1);
  if (isUnlimited) {
    const floorEach = playableCount >= K * 3 ? Math.max(1, Math.floor(playableCount / (K * 3))) : 0;
    for (let c = 1; c <= K; c++) {
      minPerColor[c] = floorEach;
      maxPerColor[c] = playableCount;
    }
  } else if (isAutoSplit) {
    const floorEach = effMaxTotal >= K ? Math.max(1, Math.floor(effMaxTotal / (K * 2))) : 0;
    const capEach = Math.max(1, effMaxTotal - floorEach * (K - 1));
    for (let c = 1; c <= K; c++) {
      minPerColor[c] = floorEach;
      maxPerColor[c] = capEach;
    }
  } else {
    for (let c = 1; c <= K; c++) {
      minPerColor[c] = 0;
      maxPerColor[c] = Math.min(playableCount, Math.max(0, perColorBudget[c - 1] ?? 0));
    }
  }

  const seedTargetBudget = new Int32Array(K + 1);
  if (isAutoSplit || isUnlimited) {
    let weightSum = 0;
    const weights = new Float64Array(K + 1);
    for (let c = 1; c <= K; c++) {
      weights[c] = Math.max(1, targetDeg[c] + (pairRel[c * stride + c] === 1 ? 1 : 0));
      weightSum += weights[c];
    }
    let assigned = 0;
    for (let c = 1; c <= K; c++) {
      const share = Math.max(minPerColor[c], Math.floor((effMaxTotal * weights[c]) / weightSum));
      seedTargetBudget[c] = share;
      assigned += share;
    }
    let idxC = 1;
    while (assigned < effMaxTotal) {
      seedTargetBudget[idxC]++;
      assigned++;
      idxC = (idxC % K) + 1;
    }
    while (assigned > effMaxTotal) {
      let bestC = -1;
      for (let c = 1; c <= K; c++) {
        if (seedTargetBudget[c] > minPerColor[c] && (bestC === -1 || seedTargetBudget[c] > seedTargetBudget[bestC])) {
          bestC = c;
        }
      }
      if (bestC === -1) break;
      seedTargetBudget[bestC]--;
      assigned--;
    }
  } else {
    for (let c = 1; c <= K; c++) seedTargetBudget[c] = maxPerColor[c];
  }

  return { isUnlimited, isAutoSplit, effMaxTotal, minPerColor, maxPerColor, seedTargetBudget };
}

/** BFS 二分染色目标配方图：将链式/树形 K 色拆成两组 (side0, side1)，保持拓扑顺序。 */
function bipartitionRecipeGraph(
  K: number,
  pairRel: Int8Array,
  stride: number,
  rootColor: number,
): { side0: number[]; side1: number[] } {
  const sideOf = new Int8Array(K + 1).fill(-1);
  const side0: number[] = [];
  const side1: number[] = [];
  for (let start = 0; start <= K; start++) {
    const root = start === 0 ? rootColor : start;
    if (root < 1 || root > K || sideOf[root] !== -1) continue;
    sideOf[root] = 0;
    side0.push(root);
    const q = [root];
    while (q.length > 0) {
      const u = q.shift()!;
      for (let v = 1; v <= K; v++) {
        if (v === u || pairRel[u * stride + v] !== 1 || sideOf[v] !== -1) continue;
        sideOf[v] = sideOf[u] === 0 ? 1 : 0;
        if (sideOf[v] === 0) side0.push(v);
        else side1.push(v);
        q.push(v);
      }
    }
  }
  if (side1.length === 0 && side0.length > 1) side1.push(side0.pop()!);
  return { side0, side1 };
}

function mapBinarySkeletonToMulti(
  env: MultiCanvasEnv,
  side0: readonly number[],
  side1: readonly number[],
  isEmptyFn: (r: number, c: number) => boolean,
  groupFn: (r: number, c: number) => 1 | 2,
  axisMode: 'col' | 'row' | 'diag' | 'interleave',
): Int8Array {
  const { rows, cols, isUnlimited, seedTargetBudget, baseGrid, playableSortedCenter } = env;
  const g = new Int8Array(baseGrid);
  const cells0: number[] = [];
  const cells1: number[] = [];
  for (const idx of playableSortedCenter) {
    const r = Math.floor(idx / cols);
    const c = idx % cols;
    if (isEmptyFn(r, c)) continue;
    if (groupFn(r, c) === 1) cells0.push(idx);
    else cells1.push(idx);
  }

  const side0Budget = side0.reduce((s, c) => s + seedTargetBudget[c], 0);
  const side1Budget = side1.reduce((s, c) => s + seedTargetBudget[c], 0);
  const kept0 = isUnlimited ? cells0 : cells0.slice(0, side0Budget);
  const kept1 = isUnlimited ? cells1 : cells1.slice(0, side1Budget);

  const assignGroup = (cells: number[], colors: readonly number[]) => {
    if (cells.length === 0 || colors.length === 0) return;
    if (colors.length === 1) {
      const col = colors[0];
      const limit = isUnlimited ? cells.length : Math.min(cells.length, seedTargetBudget[col]);
      for (let i = 0; i < limit; i++) g[cells[i]] = col;
      return;
    }

    const ordered = [...cells];
    if (axisMode !== 'interleave') {
      ordered.sort((ia, ib) => {
        const ra = Math.floor(ia / cols);
        const ca = ia % cols;
        const rb = Math.floor(ib / cols);
        const cb = ib % cols;
        const ka = axisMode === 'col' ? ca * rows + ra : axisMode === 'row' ? ia : (ra + ca) * cols + ca;
        const kb = axisMode === 'col' ? cb * rows + rb : axisMode === 'row' ? ib : (rb + cb) * cols + cb;
        return ka - kb;
      });
    }

    const totalDesired = colors.reduce((s, col) => s + seedTargetBudget[col], 0);
    if (axisMode === 'interleave') {
      const rem = new Map<number, number>();
      for (const col of colors) {
        rem.set(
          col,
          isUnlimited
            ? Math.max(1, Math.round((cells.length * seedTargetBudget[col]) / Math.max(1, totalDesired)))
            : seedTargetBudget[col],
        );
      }
      let cursor = 0;
      for (const idx of ordered) {
        let chosen = 0;
        for (let tries = 0; tries < colors.length; tries++) {
          const col = colors[(cursor + tries) % colors.length];
          if ((rem.get(col) ?? 0) > 0) {
            chosen = col;
            rem.set(col, (rem.get(col) ?? 0) - 1);
            cursor = (cursor + tries + 1) % colors.length;
            break;
          }
        }
        if (chosen === 0) chosen = colors[cursor++ % colors.length];
        g[idx] = chosen;
      }
      return;
    }

    let offset = 0;
    for (let ci = 0; ci < colors.length; ci++) {
      const col = colors[ci];
      const quota =
        ci === colors.length - 1
          ? ordered.length - offset
          : isUnlimited
            ? Math.round((ordered.length * seedTargetBudget[col]) / Math.max(1, totalDesired))
            : Math.min(seedTargetBudget[col], ordered.length - offset);
      const take = Math.max(0, Math.min(quota, ordered.length - offset));
      for (let k = 0; k < take; k++) g[ordered[offset + k]] = col;
      offset += take;
    }
  };

  assignGroup(kept0, side0);
  assignGroup(kept1, side1);
  return g;
}

function buildMultiGreedySeed(env: MultiCanvasEnv, stepObjective: SolveObjective): Int8Array {
  const {
    rows, cols, total, K, isAutoSplit, effMaxTotal, maxPerColor, seedTargetBudget, targetDeg,
    baseGrid, playable, playableSortedCenter, ctx, strictNoByproduct, objective, improvedScore,
  } = env;
  const g = new Int8Array(baseGrid);
  const cnt = new Int32Array(K + 1);
  let firstCol = 1;
  for (let c = 1; c <= K; c++) {
    if (seedTargetBudget[c] > 0 && (targetDeg[c] > targetDeg[firstCol] || seedTargetBudget[firstCol] === 0)) {
      firstCol = c;
    }
  }
  const startIdx = playableSortedCenter[0];
  g[startIdx] = firstCol;
  cnt[firstCol] = 1;
  let planted = 1;

  let bestGrid = new Int8Array(g);
  let bestScore = fastEvaluateMultiGrid(g, ctx);
  const nearMark = new Uint8Array(total);
  const markNear = (idx: number) => {
    const r = Math.floor(idx / cols);
    const c = idx % cols;
    for (let nr = Math.max(0, r - 2); nr <= Math.min(rows - 1, r + 2); nr++) {
      const ro = nr * cols;
      for (let nc = Math.max(0, c - 2); nc <= Math.min(cols - 1, c + 2); nc++) nearMark[ro + nc] = 1;
    }
  };
  markNear(startIdx);

  const maxSteps = Math.min(playable.length, effMaxTotal);
  for (let step = 1; step < maxSteps; step++) {
    const tryColors: number[] = [];
    for (let c = 1; c <= K; c++) {
      const lim = isAutoSplit ? seedTargetBudget[c] : maxPerColor[c];
      if (cnt[c] < lim) tryColors.push(c);
    }
    if (tryColors.length === 0 || planted >= effMaxTotal) break;

    const pool: number[] = [];
    for (const idx of playableSortedCenter) {
      if (g[idx] === 0 && nearMark[idx] === 1) pool.push(idx);
    }
    const cellsToTry = pool.length > 0 ? pool : playableSortedCenter;

    let chosenIdx = -1;
    let chosenCol = 0;
    let chosenSc: CandidateScore | null = null;
    for (const idx of cellsToTry) {
      if (g[idx] !== 0) continue;
      for (const col of tryColors) {
        g[idx] = col;
        const sc = improvedScore(g, chosenSc, stepObjective);
        g[idx] = 0;
        if (sc) {
          chosenSc = sc;
          chosenIdx = idx;
          chosenCol = col;
        }
      }
    }
    if (chosenIdx === -1 || !chosenSc) break;
    g[chosenIdx] = chosenCol;
    cnt[chosenCol]++;
    planted++;
    markNear(chosenIdx);
    if (isBetterScore(chosenSc, bestScore, strictNoByproduct, objective)) {
      bestScore = chosenSc;
      bestGrid = new Int8Array(g);
    }
  }
  return bestGrid;
}

function buildMultiColorSeeds(env: MultiCanvasEnv, balancedGrid?: Int8Array): Int8Array[] {
  const { K, isUnlimited, effMaxTotal, targetDeg, centerR, centerC, ctx, objective } = env;
  const { pairRel, stride } = ctx;
  const candidates: Int8Array[] = balancedGrid ? [balancedGrid] : [];

  if (!isUnlimited && effMaxTotal <= 36) {
    candidates.push(buildMultiGreedySeed(env, objective));
    if (objective === 'max_expected') {
      candidates.push(buildMultiGreedySeed(env, 'max_judgments'));
    }
  }

  const leaves: number[] = [];
  for (let c = 1; c <= K; c++) {
    if (targetDeg[c] === 1) leaves.push(c);
  }
  const bfsRoot = leaves[0] ?? 1;
  const orientations = [bipartitionRecipeGraph(K, pairRel, stride, bfsRoot)];
  if (ctx.rankCount > 1 && leaves.length > 1 && env.total <= 400) {
    orientations.push(bipartitionRecipeGraph(K, pairRel, stride, leaves[leaves.length - 1]));
  }

  const mainOff = Math.floor(centerC - centerR - 0.5);
  const skeletons: Array<{
    isEmpty: (r: number, c: number) => boolean;
    group: (r: number, c: number) => 1 | 2;
    axes: ReadonlyArray<'col' | 'row' | 'diag' | 'interleave'>;
  }> = [
    {
      isEmpty: (r, c) => {
        const d = c - r - mainOff;
        return d < 0 || d > 1;
      },
      group: (r) => (r % 2 === 0 ? 1 : 2),
      axes: ['diag', 'interleave'],
    },
    {
      isEmpty: (r, c) => (c - r - mainOff + 1) % 3 === 0,
      group: (r) => (r % 2 === 0 ? 1 : 2),
      axes: ['col', 'diag', 'interleave'],
    },
    {
      isEmpty: (r, c) => (2 * r + c) % 5 === 0,
      group: (_, c) => (c % 2 === 0 ? 1 : 2),
      axes: ['col', 'row', 'interleave'],
    },
    {
      isEmpty: (r, c) => (r + 2 * c) % 5 === 0,
      group: (r) => (r % 2 === 0 ? 1 : 2),
      axes: ['col', 'row', 'interleave'],
    },
    {
      isEmpty: (r, c) => (r + c) % 2 === 0,
      group: (r) => (r % 2 === 0 ? 1 : 2),
      axes: ['col', 'row', 'interleave'],
    },
    {
      isEmpty: (r, c) => (r + c) % 2 === 1,
      group: (r) => (r % 2 === 0 ? 1 : 2),
      axes: ['col', 'interleave'],
    },
  ];

  for (const { side0, side1 } of orientations) {
    for (const sk of skeletons) {
      for (const ax of sk.axes) {
        candidates.push(mapBinarySkeletonToMulti(env, side0, side1, sk.isEmpty, sk.group, ax));
      }
    }
  }
  return candidates;
}

function applyMultiSingleCellEdits(
  env: MultiCanvasEnv,
  cur: Int8Array,
  cnt: Int32Array,
  state: { score: CandidateScore; curTotal: number },
  pass: number,
): boolean {
  const { total, K, effMaxTotal, minPerColor, maxPerColor, playableSortedCenter, improvedScore } = env;
  let improved = false;
  const edits =
    total >= MULTI_SEARCH_SIDE ** 2
      ? sampleLargeGarden(playableSortedCenter, total, K, pass)
      : playableSortedCenter;

  for (const idx of edits) {
    const orig = cur[idx];
    let bestVal = orig;
    let localBest = state.score;

    for (let v = 0; v <= K; v++) {
      if (v === orig) continue;
      if (orig > 0 && cnt[orig] - 1 < minPerColor[orig]) continue;
      if (v > 0 && cnt[v] + 1 > maxPerColor[v]) continue;
      const nextTotal = state.curTotal - (orig > 0 ? 1 : 0) + (v > 0 ? 1 : 0);
      if (nextTotal > effMaxTotal) continue;

      cur[idx] = v;
      const sc = improvedScore(cur, localBest);
      if (sc) {
        localBest = sc;
        bestVal = v;
      }
    }
    cur[idx] = bestVal;
    if (bestVal !== orig) {
      if (orig > 0) {
        cnt[orig]--;
        state.curTotal--;
      }
      if (bestVal > 0) {
        cnt[bestVal]++;
        state.curTotal++;
      }
      state.score = localBest;
      improved = true;
    }
  }
  return improved;
}

function applyMultiRelocateMoves(
  env: MultiCanvasEnv,
  cur: Int8Array,
  state: { score: CandidateScore },
  activeMark: Uint8Array,
  pass: number,
): boolean {
  const { rows, cols, total, playableSortedCenter, expanded, improvedScore } = env;
  let improved = false;
  const plantedList: number[] = [];
  activeMark.fill(0);

  for (const idx of playableSortedCenter) {
    if (cur[idx] <= 0) continue;
    plantedList.push(idx);
    const pr = Math.floor(idx / cols);
    const pc = idx % cols;
    for (let nr = Math.max(0, pr - 2); nr <= Math.min(rows - 1, pr + 2); nr++) {
      const ro = nr * cols;
      for (let nc = Math.max(0, pc - 2); nc <= Math.min(cols - 1, pc + 2); nc++) activeMark[ro + nc] = 1;
    }
  }
  const activeEmpties: number[] = [];
  for (const idx of playableSortedCenter) {
    if (cur[idx] === 0 && activeMark[idx] === 1) activeEmpties.push(idx);
  }

  if (plantedList.length * activeEmpties.length <= 2000) {
    for (const fromIdx of plantedList) {
      const col = cur[fromIdx];
      if (col <= 0) continue;
      let bestTo = -1;
      let localBest = state.score;
      cur[fromIdx] = 0;
      for (const toIdx of activeEmpties) {
        if (cur[toIdx] !== 0) continue;
        cur[toIdx] = col;
        const sc = improvedScore(cur, localBest);
        cur[toIdx] = 0;
        if (sc) {
          localBest = sc;
          bestTo = toIdx;
        }
      }
      if (bestTo !== -1) {
        cur[bestTo] = col;
        state.score = localBest;
        improved = true;
      } else {
        cur[fromIdx] = col;
      }
    }
    return improved;
  }

  if (plantedList.length <= 160 || expanded) {
    const origins =
      plantedList.length <= 160 ? plantedList : sampleLargeGarden(plantedList, total, 24, pass);
    for (const fromIdx of origins) {
      const col = cur[fromIdx];
      if (col <= 0) continue;
      const fr = Math.floor(fromIdx / cols);
      const fc = fromIdx % cols;
      let bestTo = -1;
      let localBest = state.score;
      cur[fromIdx] = 0;
      for (let nr = Math.max(0, fr - 2); nr <= Math.min(rows - 1, fr + 2); nr++) {
        const ro = nr * cols;
        for (let nc = Math.max(0, fc - 2); nc <= Math.min(cols - 1, fc + 2); nc++) {
          const toIdx = ro + nc;
          if (toIdx === fromIdx || cur[toIdx] !== 0) continue;
          cur[toIdx] = col;
          const sc = improvedScore(cur, localBest);
          cur[toIdx] = 0;
          if (sc) {
            localBest = sc;
            bestTo = toIdx;
          }
        }
      }
      if (bestTo !== -1) {
        cur[bestTo] = col;
        state.score = localBest;
        improved = true;
      } else {
        cur[fromIdx] = col;
      }
    }
  }
  return improved;
}

function applyMultiSwapMoves(
  env: MultiCanvasEnv,
  cur: Int8Array,
  state: { score: CandidateScore },
  pass: number,
): boolean {
  const { rows, cols, total, playableSortedCenter, expanded, improvedScore } = env;
  const plantedAll: number[] = [];
  for (const idx of playableSortedCenter) {
    if (cur[idx] > 0) plantedAll.push(idx);
  }
  let improved = false;

  if (plantedAll.length * plantedAll.length <= 1200) {
    for (let i = 0; i < plantedAll.length; i++) {
      const i1 = plantedAll[i];
      const c1 = cur[i1];
      if (c1 <= 0) continue;
      let bestJ = -1;
      let localBest = state.score;
      for (let j = i + 1; j < plantedAll.length; j++) {
        const i2 = plantedAll[j];
        const c2 = cur[i2];
        if (c2 <= 0 || c2 === c1) continue;
        cur[i1] = c2;
        cur[i2] = c1;
        const sc = improvedScore(cur, localBest);
        cur[i1] = c1;
        cur[i2] = c2;
        if (sc) {
          localBest = sc;
          bestJ = i2;
        }
      }
      if (bestJ !== -1) {
        const c2 = cur[bestJ];
        cur[i1] = c2;
        cur[bestJ] = c1;
        state.score = localBest;
        improved = true;
      }
    }
    return improved;
  }

  if (plantedAll.length <= 160 || expanded) {
    const origins =
      plantedAll.length <= 160 ? plantedAll : sampleLargeGarden(plantedAll, total, 48, pass);
    for (const i1 of origins) {
      const c1 = cur[i1];
      if (c1 <= 0) continue;
      const r1c = Math.floor(i1 / cols);
      const c1c = i1 % cols;
      let bestJ = -1;
      let localBest = state.score;
      for (let nr = Math.max(0, r1c - 3); nr <= Math.min(rows - 1, r1c + 3); nr++) {
        const ro = nr * cols;
        for (let nc = Math.max(0, c1c - 3); nc <= Math.min(cols - 1, c1c + 3); nc++) {
          const i2 = ro + nc;
          const c2 = cur[i2];
          if (i2 <= i1 || c2 <= 0 || c2 === c1) continue;
          cur[i1] = c2;
          cur[i2] = c1;
          const sc = improvedScore(cur, localBest);
          cur[i1] = c1;
          cur[i2] = c2;
          if (sc) {
            localBest = sc;
            bestJ = i2;
          }
        }
      }
      if (bestJ !== -1) {
        const c2 = cur[bestJ];
        cur[i1] = c2;
        cur[bestJ] = c1;
        state.score = localBest;
        improved = true;
      }
    }
  }
  return improved;
}

/**
 * 枚举保持 pairRel 关系图不变的色标自同构置换（仅在 K <= 6 且存在目标优先级区分时运行）。
 * 对链式（如 4 色链两对称端）或星形对称分支，不改变总等效尝试与总期望即可精确按目标优先级对齐高优位置。
 */
function applyRecipeAutomorphisms(
  env: MultiCanvasEnv,
  grid: Int8Array,
  bestScore: CandidateScore,
): { grid: Int8Array; score: CandidateScore } {
  const { K, ctx, minPerColor, maxPerColor, improvedScore } = env;
  if (ctx.rankCount <= 1 || K < 2 || K > 6) return { grid, score: bestScore };
  const { pairRel, stride } = ctx;
  const [counts] = countAllColors(grid, K);
  const perm = new Int32Array(K + 1);
  const used = new Uint8Array(K + 1);
  let bestGrid = grid;
  let best = bestScore;
  const trial = new Int8Array(grid.length);

  function dfs(c: number): void {
    if (c > K) {
      let identity = true;
      for (let i = 1; i <= K; i++) {
        if (perm[i] !== i) {
          identity = false;
          break;
        }
      }
      if (identity) return;
      for (let i = 0; i < grid.length; i++) {
        const v = grid[i];
        trial[i] = v > 0 ? perm[v] : v;
      }
      const sc = improvedScore(trial, best);
      if (sc) {
        best = sc;
        bestGrid = new Int8Array(trial);
      }
      return;
    }

    for (let dst = 1; dst <= K; dst++) {
      if (used[dst]) continue;
      if (counts[c] < minPerColor[dst] || counts[c] > maxPerColor[dst]) continue;
      if (pairRel[c * stride + c] !== pairRel[dst * stride + dst]) continue;
      let ok = true;
      for (let prev = 1; prev < c; prev++) {
        if (pairRel[prev * stride + c] !== pairRel[perm[prev] * stride + dst]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      perm[c] = dst;
      used[dst] = 1;
      dfs(c + 1);
      used[dst] = 0;
    }
  }

  dfs(1);
  return { grid: bestGrid, score: best };
}

/** 通用 K 色（链式 / 含串色风险星形 / 复合多配方）花田阵型求解器。 */
export function solveMultiColorOnCanvas(
  ctx: FastMultiEvalContext,
  obstacles: ReadonlyArray<boolean>,
  quantityMode: QuantityMode,
  perColorBudget: Int32Array,
  totalBudget: number,
  strictNoByproduct: boolean,
  objective: SolveObjective,
  expanded: boolean,
  balancedGrid?: Int8Array,
): { grid: Int8Array; score: CandidateScore; counts: Int32Array } {
  const { rows, cols, numColors: K, pairRel, stride } = ctx;
  const total = rows * cols;
  const trialChecks = ctx.rankCount > 1 ? new Array<number>(ctx.rankCount) : undefined;
  const improvedScore = (grid: Int8Array, best: CandidateScore | null, goal = objective) => {
    const score = fastEvaluateMultiGrid(grid, ctx, trialChecks);
    if (best && !isBetterScore(score, best, strictNoByproduct, goal)) return null;
    if (trialChecks) score.checksByRank = trialChecks.slice();
    return score;
  };

  const playable: number[] = [];
  const baseGrid = new Int8Array(total);
  for (let i = 0; i < total; i++) {
    if (obstacles[i]) baseGrid[i] = -1;
    else playable.push(i);
  }

  const targetDeg = new Int32Array(K + 1);
  for (let c1 = 1; c1 <= K; c1++) {
    for (let c2 = 1; c2 <= K; c2++) {
      if (c1 !== c2 && pairRel[c1 * stride + c2] === 1) targetDeg[c1]++;
    }
  }

  const budgets = computeMultiColorBudgets(
    K, playable.length, quantityMode, perColorBudget, totalBudget, targetDeg, pairRel, stride,
  );
  if (playable.length === 0 || budgets.effMaxTotal === 0) {
    return {
      grid: baseGrid,
      score: fastEvaluateMultiGrid(baseGrid, ctx),
      counts: new Int32Array(K + 1),
    };
  }

  let centerR = 0;
  let centerC = 0;
  for (const idx of playable) {
    centerR += Math.floor(idx / cols);
    centerC += idx % cols;
  }
  centerR /= playable.length;
  centerC /= playable.length;
  const playableSortedCenter = [...playable].sort((ia, ib) => {
    const da = Math.hypot(Math.floor(ia / cols) - centerR, (ia % cols) - centerC);
    const db = Math.hypot(Math.floor(ib / cols) - centerR, (ib % cols) - centerC);
    return da - db;
  });

  const env: MultiCanvasEnv = {
    ctx, rows, cols, total, K, ...budgets, targetDeg, baseGrid, playable,
    centerR, centerC, playableSortedCenter, strictNoByproduct, objective, expanded, improvedScore,
  };

  const candidates = buildMultiColorSeeds(env, balancedGrid);
  const maxSeeds = budgets.effMaxTotal <= 36 ? 8 : budgets.effMaxTotal <= 48 ? 4 : budgets.effMaxTotal <= 120 ? 3 : 2;
  const maxPasses = budgets.effMaxTotal <= 48 ? 5 : budgets.effMaxTotal <= 120 ? 3 : 2;
  const scoredSeeds = candidates
    .map((g) => ({ g, sc: fastEvaluateMultiGrid(g, ctx) }))
    .sort((x, y) => (isBetterScore(x.sc, y.sc, strictNoByproduct, objective) ? -1 : 1));
  const seenKeys = new Set<string>();
  const topSeeds: Array<{ g: Int8Array; sc: CandidateScore }> = [];
  for (const item of scoredSeeds) {
    const key = item.g.join(',');
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    topSeeds.push(item);
    if (topSeeds.length >= maxSeeds) break;
  }

  let globalBestGrid = topSeeds[0].g;
  let globalBestScore = topSeeds[0].sc;
  const activeMark = new Uint8Array(total);

  for (const seed of topSeeds) {
    const cur = new Int8Array(seed.g);
    const [cnt, initSum] = countAllColors(cur, K);
    const state = { score: seed.sc, curTotal: initSum };

    for (let pass = 0; pass < maxPasses; pass++) {
      let improved = applyMultiSingleCellEdits(env, cur, cnt, state, pass);
      if (!budgets.isUnlimited && applyMultiRelocateMoves(env, cur, state, activeMark, pass)) improved = true;
      if (applyMultiSwapMoves(env, cur, state, pass)) improved = true;
      if (!improved) break;
    }

    if (budgets.isUnlimited) {
      for (const idx of playableSortedCenter) {
        const orig = cur[idx];
        if (orig <= 0 || cnt[orig] - 1 < budgets.minPerColor[orig] || hasSpawnSlot(cur, idx, ctx)) continue;
        cur[idx] = 0;
        const sc = improvedScore(cur, state.score);
        if (sc) {
          state.score = sc;
          cnt[orig]--;
          state.curTotal--;
        } else {
          cur[idx] = orig;
        }
      }
    }

    if (isBetterScore(state.score, globalBestScore, strictNoByproduct, objective)) {
      globalBestScore = state.score;
      globalBestGrid = new Int8Array(cur);
    }
  }

  const aligned = applyRecipeAutomorphisms(env, globalBestGrid, globalBestScore);
  const [finalCounts] = countAllColors(aligned.grid, K);
  return { grid: aligned.grid, score: aligned.score, counts: finalCounts };
}

/**
 * 为纯星形（共享中心亲本）二色骨架分配具体副亲本花色：
 * 按实测模型等效尝试贡献（同分再按邻接判定数）给副亲本格位排序，保留稀缺保底后按优先级分配。
 */
export function assignStarSecondaryColors(options: {
  family: FlowerFamilyId;
  hub: FlowerColorId;
  secondaries: readonly FlowerColorId[];
  ranks: readonly number[];
  reqSecs: readonly number[];
  effectiveQuantityMode: QuantityMode;
  baseRes: SolveLayoutResult;
  effectiveRate: number;
  hubHasSelfByproduct: boolean;
  breedingModel: 'm3' | 'm1';
  perCell: ReadonlyArray<{ targetJudgments: number; blocked: boolean }>;
}): Array<FlowerPlantCell | null> {
  const {
    family, hub, secondaries, ranks, reqSecs, effectiveQuantityMode,
    baseRes, effectiveRate, hubHasSelfByproduct, breedingModel, perCell,
  } = options;
  const prioritized = ranks[0] !== ranks[ranks.length - 1];
  const sumReqSecs = reqSecs.reduce((s, v) => s + v, 0);

  // 计算二色骨架上每个副亲本格位的实测模型等效贡献（综合邻接中心花拥挤度与锁竞争）
  const binaryGrid = Int8Array.from(baseRes.cells, (cell, i) =>
    baseRes.obstacles[i] ? -1 : !cell ? 0 : cell.color === hub ? 1 : 2,
  );
  const binaryCtx = createFastEvalContext(
    baseRes.rows,
    baseRes.cols,
    baseRes.boundaryMode === 'open_grass',
    false,
    hubHasSelfByproduct,
    false,
    effectiveRate,
    breedingModel,
  );
  const { eff: spotEff, yieldContrib: spotYield } = computeSecondarySpotContributions(binaryGrid, binaryCtx);

  const secCells: Array<{ idx: number; eff: number; yieldVal: number; checks: number }> = [];
  for (let i = 0; i < baseRes.cells.length; i++) {
    const cell = baseRes.cells[i];
    if (!cell || cell.color === hub) continue;
    const r = Math.floor(i / baseRes.cols);
    const c = i % baseRes.cols;
    let checks = perCell[i].targetJudgments;
    for (const [dr, dc] of PAIR_DIRS) {
      const nr = r + dr;
      const nc = c + dc;
      if (nr < 0 || nr >= baseRes.rows || nc < 0 || nc >= baseRes.cols) continue;
      const neighbor = nr * baseRes.cols + nc;
      if (baseRes.cells[neighbor]?.color === hub && !perCell[neighbor].blocked) checks++;
    }
    secCells.push({ idx: i, eff: spotEff[i], yieldVal: spotYield[i], checks });
  }
  secCells.sort((a, b) => {
    if (Math.abs(b.eff - a.eff) > 1e-9) return b.eff - a.eff;
    if (Math.abs(b.yieldVal - a.yieldVal) > 1e-9) return b.yieldVal - a.yieldVal;
    return b.checks - a.checks;
  });

  const totalSecPlaced = secCells.length;
  const secQuota = new Int32Array(secondaries.length);
  if (effectiveQuantityMode === 'fixed_pair') {
    if (totalSecPlaced >= sumReqSecs) {
      secQuota.set(reqSecs);
    } else if (prioritized) {
      secQuota.fill(1, 0, totalSecPlaced);
      for (let n = secondaries.length; n < totalSecPlaced; n++) {
        let next = -1;
        for (let k = 0; k < secondaries.length; k++) {
          if (next !== -1 && ranks[k] < ranks[next]) break;
          if (secQuota[k] >= reqSecs[k]) continue;
          if (next === -1 || secQuota[k] < secQuota[next]) next = k;
        }
        if (next === -1) break;
        secQuota[next]++;
      }
    } else {
      let sumAlloc = 0;
      for (let k = 0; k < secondaries.length; k++) {
        secQuota[k] = Math.min(reqSecs[k], Math.floor((totalSecPlaced * reqSecs[k]) / Math.max(1, sumReqSecs)));
        sumAlloc += secQuota[k];
      }
      let cursor = 0;
      while (sumAlloc < totalSecPlaced) {
        if (secQuota[cursor] < reqSecs[cursor]) {
          secQuota[cursor]++;
          sumAlloc++;
        }
        cursor = (cursor + 1) % secondaries.length;
      }
    }
  } else {
    const baseEach = Math.floor(totalSecPlaced / secondaries.length);
    let rem = totalSecPlaced - baseEach * secondaries.length;
    for (let k = 0; k < secondaries.length; k++) {
      secQuota[k] = baseEach + (rem > 0 ? 1 : 0);
      if (rem > 0) rem--;
    }
  }

  const assignedCnt = new Int32Array(secondaries.length);
  const assignedEff = new Float64Array(secondaries.length);
  const outCells = baseRes.cells.map((cell) => (cell ? { ...cell } : null));

  for (const sc of secCells) {
    let bestK = -1;
    let bestRatio = Infinity;
    for (let k = 0; k < secondaries.length; k++) {
      if (assignedCnt[k] >= secQuota[k]) continue;
      if (bestK !== -1 && ranks[k] < ranks[bestK]) break;
      const ratio = assignedEff[k] / Math.max(1, secQuota[k]);
      if (ratio < bestRatio - 1e-9 || (Math.abs(ratio - bestRatio) <= 1e-9 && assignedCnt[k] < assignedCnt[bestK])) {
        bestRatio = ratio;
        bestK = k;
      }
    }
    if (bestK === -1) bestK = 0;
    outCells[sc.idx] = { family, color: secondaries[bestK] };
    assignedCnt[bestK]++;
    assignedEff[bestK] += sc.eff;
  }

  return outCells;
}

export function cropUnboundedMultiGrid(
  family: FlowerFamilyId,
  parentColors: readonly FlowerColorId[],
  workRows: number,
  workCols: number,
  grid: Int8Array,
): { rows: number; cols: number; cells: Array<FlowerPlantCell | null>; obstacles: boolean[] } {
  let minR = workRows;
  let maxR = -1;
  let minC = workCols;
  let maxC = -1;
  for (let r = 0; r < workRows; r++) {
    for (let c = 0; c < workCols; c++) {
      if (grid[r * workCols + c] > 0) {
        if (r < minR) minR = r;
        if (r > maxR) maxR = r;
        if (c < minC) minC = c;
        if (c > maxC) maxC = c;
      }
    }
  }
  const rawR = maxR >= minR ? maxR - minR + 1 : 3;
  const rawC = maxC >= minC ? maxC - minC + 1 : 3;
  const outRows = Math.max(2, rawR);
  const outCols = Math.max(2, rawC);
  const padTop = Math.floor((outRows - rawR) / 2);
  const padLeft = Math.floor((outCols - rawC) / 2);
  const cells = new Array<FlowerPlantCell | null>(outRows * outCols).fill(null);
  const obstacles = new Array<boolean>(outRows * outCols).fill(false);

  if (maxR >= minR) {
    for (let r = minR; r <= maxR; r++) {
      for (let c = minC; c <= maxC; c++) {
        const v = grid[r * workCols + c];
        if (v > 0 && v <= parentColors.length) {
          cells[(r - minR + padTop) * outCols + (c - minC + padLeft)] = {
            family,
            color: parentColors[v - 1],
          };
        }
      }
    }
  }
  return { rows: outRows, cols: outCols, cells, obstacles };
}
