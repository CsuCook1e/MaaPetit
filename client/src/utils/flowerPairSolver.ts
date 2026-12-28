/**
 * 单配方（二色 / 同色自交）花朵杂交最优阵型求解器。
 *
 * 将构造种子、预算裁剪、局部搜索（单格/挪位/互换）与孤株清理拆分为独立职责函数，
 * 所有评分均基于实测 M3 / M1 模型（flowerEmpiricalEval）。
 */

import {
  EXPANDED_SEARCH_SIDE,
  NEIGHBOR_DC8,
  NEIGHBOR_DR8,
  PAIR_DIRS,
  createFastEvalContext,
  fastEvaluateGrid,
  hasSpawnSlot,
  isBetterScore,
  sampleLargeGarden,
  type CandidateScore,
  type FastMultiEvalContext,
} from './flowerEmpiricalEval';
import type { BreedingModel } from './flowerYield';
import type {
  FlowerPlantCell,
  QuantityMode,
  SolveLayoutParams,
  SolveLayoutResult,
  SolveObjective,
} from './flowerHybrid';

const PAIR_SEARCH_SIDE = 32;
const CUSTOM_GARDEN_MAX_SIZE = 32;
const customSide = (side: number) => Math.max(3, Math.min(CUSTOM_GARDEN_MAX_SIZE, side));

interface PairCanvasEnv {
  rows: number;
  cols: number;
  total: number;
  openGrass: boolean;
  selfCross: boolean;
  aByproduct: boolean;
  bByproduct: boolean;
  effMaxA: number;
  effMaxB: number;
  unlimitedQuantity: boolean;
  strictNoByproduct: boolean;
  objective: SolveObjective;
  breedingModel: BreedingModel;
  expanded: boolean;
  fastProbe: boolean;
  ctx: FastMultiEvalContext;
  baseGrid: Int8Array;
  playable: number[];
  centerR: number;
  centerC: number;
  playableSortedCenter: number[];
  orderFrom: (row: number, col: number, colMajor?: boolean) => number[];
}

function countPairColors(grid: Int8Array): [number, number] {
  let a = 0;
  let b = 0;
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] === 1) a++;
    else if (grid[i] === 2) b++;
  }
  return [a, b];
}

/** 将任意初始晶格修剪到 (effMaxA, effMaxB) 预算内。 */
function fitPairGridToBudget(
  env: PairCanvasEnv,
  raw: Int8Array,
  centerOrder = env.playableSortedCenter,
): Int8Array {
  const { rows, cols, selfCross, effMaxA, effMaxB, playable, ctx, strictNoByproduct, objective } =
    env;
  const g = new Int8Array(raw);
  let [ua, ub] = countPairColors(g);
  const excess = Math.max(0, ua - effMaxA) + Math.max(0, ub - effMaxB);
  if (excess === 0) return g;

  if (playable.length > 64 || excess > 16) {
    if (!selfCross && effMaxA !== effMaxB && effMaxA > 0 && effMaxB > 0) {
      const scarceCol = effMaxA < effMaxB ? 1 : 2;
      const abundCol = scarceCol === 1 ? 2 : 1;
      const maxScarce = Math.min(effMaxA, effMaxB);
      const maxAbund = Math.max(effMaxA, effMaxB);

      let keptScarce = 0;
      const abundCandidates: Array<{ idx: number; adj: number; rank: number }> = [];
      for (let rank = 0; rank < centerOrder.length; rank++) {
        const idx = centerOrder[rank];
        const v = g[idx];
        if (v === scarceCol) {
          if (keptScarce < maxScarce) keptScarce++;
          else g[idx] = 0;
        } else if (v === abundCol) {
          abundCandidates.push({ idx, adj: 0, rank });
        }
      }
      if (abundCandidates.length > maxAbund) {
        for (const item of abundCandidates) {
          const r = Math.floor(item.idx / cols);
          const c = item.idx % cols;
          let adj = 0;
          for (let di = 0; di < PAIR_DIRS.length; di++) {
            const nr = r + NEIGHBOR_DR8[di];
            const nc = c + NEIGHBOR_DC8[di];
            if (nr >= 0 && nr < rows && nc >= 0 && nc < cols && g[nr * cols + nc] === scarceCol) {
              adj++;
            }
          }
          item.adj = adj;
        }
        abundCandidates.sort((x, y) => (y.adj !== x.adj ? y.adj - x.adj : x.rank - y.rank));
        for (let i = maxAbund; i < abundCandidates.length; i++) {
          g[abundCandidates[i].idx] = 0;
        }
      }
      return g;
    }

    let keptA = 0;
    let keptB = 0;
    for (const idx of centerOrder) {
      const v = g[idx];
      if (v === 1) {
        if (keptA < effMaxA) keptA++;
        else g[idx] = 0;
      } else if (v === 2) {
        if (keptB < effMaxB) keptB++;
        else g[idx] = 0;
      }
    }
    return g;
  }

  while (ua > effMaxA || ub > effMaxB) {
    const targetColor = ua > effMaxA ? 1 : 2;
    let bestIdx = -1;
    let bestSc: CandidateScore | null = null;
    for (const idx of playable) {
      if (g[idx] !== targetColor) continue;
      g[idx] = 0;
      const sc = fastEvaluateGrid(g, ctx);
      g[idx] = targetColor;
      if (!bestSc || isBetterScore(sc, bestSc, strictNoByproduct, objective)) {
        bestSc = sc;
        bestIdx = idx;
      }
    }
    if (bestIdx === -1) break;
    g[bestIdx] = 0;
    if (targetColor === 1) ua--;
    else ub--;
  }
  return g;
}

/** 从空画布贪心生长构造（覆盖不规则地形与非对称库存场景）。 */
function buildPairGreedySeed(
  env: PairCanvasEnv,
  startIdx: number,
  preferOpposite: boolean,
  stepObjective: SolveObjective = env.objective,
): Int8Array {
  const {
    rows, cols, total, selfCross, effMaxA, effMaxB, baseGrid, playable, playableSortedCenter,
    centerR, centerC, ctx, strictNoByproduct, objective,
  } = env;
  const g = new Int8Array(baseGrid);
  let ua = 0;
  let ub = 0;

  const firstColor = selfCross ? 1 : effMaxA <= effMaxB && effMaxA > 0 ? 1 : effMaxB > 0 ? 2 : 1;
  g[startIdx] = firstColor;
  if (firstColor === 1) ua++;
  else ub++;

  let bestGrid = new Int8Array(g);
  let bestScore = fastEvaluateGrid(g, ctx);
  const nearMark = new Uint8Array(total);
  const markNear = (idx: number) => {
    const r = Math.floor(idx / cols);
    const c = idx % cols;
    for (let nr = Math.max(0, r - 2); nr <= Math.min(rows - 1, r + 2); nr++) {
      const rowOff = nr * cols;
      for (let nc = Math.max(0, c - 2); nc <= Math.min(cols - 1, c + 2); nc++) {
        nearMark[rowOff + nc] = 1;
      }
    }
  };
  markNear(startIdx);

  const maxSteps = Math.min(playable.length, effMaxA + effMaxB);
  for (let step = 1; step < maxSteps; step++) {
    const tryColors: number[] = [];
    if (ua < effMaxA) tryColors.push(1);
    if (!selfCross && ub < effMaxB) tryColors.push(2);
    if (tryColors.length === 0) break;

    const candidateCells: number[] = [];
    for (const idx of playableSortedCenter) {
      if (g[idx] === 0 && nearMark[idx] === 1) candidateCells.push(idx);
    }
    const pool = candidateCells.length > 0 ? candidateCells : playableSortedCenter;

    let chosenIdx = -1;
    let chosenColor = 0;
    let chosenScore: CandidateScore | null = null;
    let chosenDist = Infinity;

    for (const idx of pool) {
      if (g[idx] !== 0) continue;
      const dist = Math.hypot(Math.floor(idx / cols) - centerR, (idx % cols) - centerC);
      for (const col of tryColors) {
        g[idx] = col;
        const sc = fastEvaluateGrid(g, ctx);
        g[idx] = 0;

        let better = false;
        if (!chosenScore) {
          better = true;
        } else if (isBetterScore(sc, chosenScore, strictNoByproduct, stepObjective)) {
          better = true;
        } else if (
          !isBetterScore(chosenScore, sc, strictNoByproduct, stepObjective) &&
          (preferOpposite ? col !== firstColor && chosenColor === firstColor : dist < chosenDist)
        ) {
          better = true;
        }

        if (better) {
          chosenScore = sc;
          chosenIdx = idx;
          chosenColor = col;
          chosenDist = dist;
        }
      }
    }

    if (chosenIdx === -1 || !chosenScore) break;
    g[chosenIdx] = chosenColor;
    markNear(chosenIdx);
    if (chosenColor === 1) ua++;
    else ub++;

    if (isBetterScore(chosenScore, bestScore, strictNoByproduct, objective)) {
      bestScore = chosenScore;
      bestGrid = new Int8Array(g);
    }
  }
  return bestGrid;
}

/** 实测模型（M3 / M1）专用低干扰种子：2×2 自交块、独立 1+1 对与无同色干扰 1+4 对角块。 */
function buildEmpiricalPairSeeds(env: PairCanvasEnv, candidates: Int8Array[]): void {
  const { rows, cols, selfCross, effMaxA, effMaxB, baseGrid, breedingModel } = env;
  const scarceColor = selfCross ? 1 : effMaxA <= effMaxB ? 1 : 2;
  const abundColor = scarceColor === 1 ? 2 : 1;

  if (selfCross) {
    for (const [dr, dc] of [[4, 4], [3, 3]] as const) {
      const g = new Int8Array(baseGrid);
      let placed = 0;
      for (let br = 0; br + 1 < rows && placed + 4 <= effMaxA; br += dr) {
        for (let bc = 0; bc + 1 < cols && placed + 4 <= effMaxA; bc += dc) {
          const cells4 = [
            br * cols + bc,
            br * cols + bc + 1,
            (br + 1) * cols + bc,
            (br + 1) * cols + bc + 1,
          ];
          if (cells4.some((idx) => g[idx] !== 0)) continue;
          for (const idx of cells4) g[idx] = 1;
          placed += 4;
        }
      }
      if (placed > 0) candidates.push(g);
    }
    return;
  }

  const pairCount = Math.min(effMaxA, effMaxB);
  for (const [dy, dx] of [[3, 4], [2, 3]] as const) {
    const g = new Int8Array(baseGrid);
    let placed = 0;
    for (let r = 0; r < rows && placed < pairCount; r += dy) {
      for (let c = 0; c + 1 < cols && placed < pairCount; c += dx) {
        const i1 = r * cols + c;
        const i2 = i1 + 1;
        if (g[i1] !== 0 || g[i2] !== 0) continue;
        g[i1] = 1;
        g[i2] = 2;
        placed++;
      }
    }
    if (placed > 0) candidates.push(g);
  }

  const scarceMax = Math.min(effMaxA, effMaxB);
  const abundMax = Math.max(effMaxA, effMaxB);
  if (breedingModel === 'm3' && scarceMax > 0 && abundMax >= 2 * scarceMax && rows >= 3 && cols >= 3) {
    for (const balancedShare of [true, false]) {
      for (const [dy, dx] of [[5, 5], [4, 4]] as const) {
        const g = new Int8Array(baseGrid);
        let remS = scarceMax;
        let remA = abundMax;
        for (let br = 0; br + 2 < rows && remS > 0 && remA > 0; br += dy) {
          for (let bc = 0; bc + 2 < cols && remS > 0 && remA > 0; bc += dx) {
            const center = (br + 1) * cols + bc + 1;
            if (g[center] !== 0) continue;
            const corners = [
              br * cols + bc,
              br * cols + bc + 2,
              (br + 2) * cols + bc,
              (br + 2) * cols + bc + 2,
            ].filter((idx) => g[idx] === 0);
            if (corners.length === 0) continue;
            g[center] = scarceColor;
            const targetCorners = balancedShare ? Math.ceil(remA / remS) : corners.length;
            remS--;
            const take = Math.min(corners.length, targetCorners, remA);
            for (let k = 0; k < take; k++) {
              g[corners[k]] = abundColor;
              remA--;
            }
          }
        }
        candidates.push(g);
      }
    }
  }
}

/** 构造所有晶格与条带候选起点（贪心核 + 实测低干扰块 + 开放条带 + 周期晶格）。 */
function buildPairSeedCandidates(env: PairCanvasEnv): Int8Array[] {
  const {
    rows, cols, total, openGrass, selfCross, effMaxA, effMaxB, unlimitedQuantity,
    objective, fastProbe, baseGrid, playable, centerR, centerC, playableSortedCenter, orderFrom,
  } = env;
  const candidates: Int8Array[] = [];
  const makeLatticeSeed = (
    isEmptyFn: (r: number, c: number) => boolean,
    colorFn: (r: number, c: number) => number,
    centerOrder?: number[],
  ) => {
    const g = new Int8Array(baseGrid);
    for (const idx of playable) {
      const r = Math.floor(idx / cols);
      const c = idx % cols;
      g[idx] = isEmptyFn(r, c) ? 0 : selfCross ? 1 : colorFn(r, c);
    }
    candidates.push(unlimitedQuantity ? g : fitPairGridToBudget(env, g, centerOrder));
  };

  const budgetTotal = selfCross ? effMaxA : effMaxA + effMaxB;
  const hasObstacles = playable.length < total;
  const skewedSmall = !selfCross && Math.min(effMaxA, effMaxB) <= 6 && budgetTotal <= 60;
  const scarceColor = selfCross ? 1 : effMaxA <= effMaxB ? 1 : 2;
  const abundColor = scarceColor === 1 ? 2 : 1;

  if (!fastProbe && (budgetTotal <= 36 || skewedSmall || (hasObstacles && playable.length <= 121))) {
    candidates.push(buildPairGreedySeed(env, playableSortedCenter[0], true, objective));
    if (objective === 'max_expected' && budgetTotal <= 36) {
      candidates.push(buildPairGreedySeed(env, playableSortedCenter[0], true, 'max_judgments'));
    }
    if (playableSortedCenter.length > 2 && budgetTotal <= 28) {
      candidates.push(buildPairGreedySeed(env, playableSortedCenter[0], false, objective));
    }
  } else if (fastProbe && (budgetTotal <= 24 || skewedSmall)) {
    candidates.push(buildPairGreedySeed(env, playableSortedCenter[0], true, objective));
  }

  buildEmpiricalPairSeeds(env, candidates);

  if (openGrass && rows >= 2 && cols >= 2) {
    if (budgetTotal <= cols * 2) {
      const startR = Math.max(0, Math.floor((rows - 2) / 2));
      const stripCols = Math.min(cols, Math.max(2, Math.ceil(budgetTotal / 2)));
      const startC = Math.max(0, Math.floor((cols - stripCols) / 2));
      const inRowStrip = (r: number, c: number) =>
        r >= startR && r < startR + 2 && c >= startC && c < startC + stripCols;
      makeLatticeSeed((r, c) => !inRowStrip(r, c), (r) => ((r - startR) % 2 === 0 ? 1 : 2));
      makeLatticeSeed((r, c) => !inRowStrip(r, c), (r, c) => ((r + c) % 2 === 0 ? 1 : 2));
    }
    if (budgetTotal <= rows * 2 && (rows !== cols || hasObstacles)) {
      const startC = Math.max(0, Math.floor((cols - 2) / 2));
      const stripRows = Math.min(rows, Math.max(2, Math.ceil(budgetTotal / 2)));
      const startR = Math.max(0, Math.floor((rows - stripRows) / 2));
      const inColStrip = (r: number, c: number) =>
        r >= startR && r < startR + stripRows && c >= startC && c < startC + 2;
      makeLatticeSeed((r, c) => !inColStrip(r, c), (_, c) => ((c - startC) % 2 === 0 ? 1 : 2));
      makeLatticeSeed((r, c) => !inColStrip(r, c), (r, c) => ((r + c) % 2 === 0 ? 1 : 2));
    }
  }

  if (rows >= 3 && cols >= 3) {
    for (const sign of [-1, 1]) {
      const offset = Math.floor(centerC + sign * centerR - 0.5);
      makeLatticeSeed(
        (r, c) => {
          const d = c + sign * r - offset;
          return d < 0 || d > 1;
        },
        (r) => (r % 2 === 0 ? 1 : 2),
      );
      makeLatticeSeed((r, c) => (c + sign * r - offset + 1) % 3 === 0, (r) => (r % 2 === 0 ? 1 : 2));
    }

    if (!selfCross && !openGrass) {
      for (const phase of [0, 1]) {
        const gap = (r: number, c: number) => r % 2 === phase && (Math.floor(r / 2) % 2 + c) % 3 === 1;
        makeLatticeSeed(gap, (r) => (r % 2 === phase ? scarceColor : abundColor));
        makeLatticeSeed((r, c) => gap(c, r), (_, c) => (c % 2 === phase ? scarceColor : abundColor));
      }
    }

    if (!selfCross && effMaxA !== effMaxB) {
      const rowOrder = orderFrom(Math.floor(centerR), centerC, false);
      const colOrder = orderFrom(centerR, Math.floor(centerC), true);
      for (const phase of [0, 1]) {
        const gap = (r: number, c: number) => r % 2 === phase && (r + c) % 4 >= 2;
        makeLatticeSeed(gap, (r) => (r % 2 === phase ? scarceColor : abundColor), rowOrder);
        makeLatticeSeed((r, c) => gap(c, r), (_, c) => (c % 2 === phase ? scarceColor : abundColor), colOrder);
      }
    }
  }

  for (let shift = 0; shift < 5; shift += 2) {
    const isEmptyRow = (r: number, c: number) => (r + 2 * c) % 5 === shift;
    const isEmptyCol = (r: number, c: number) => (2 * r + c) % 5 === shift;
    makeLatticeSeed(isEmptyRow, (r, c) => ((r + c) % 2 === 0 ? 1 : 2));
    makeLatticeSeed(isEmptyCol, (r, c) => ((r + c) % 2 === 0 ? 1 : 2));
    if (!selfCross) {
      makeLatticeSeed(isEmptyRow, (r) => (r % 2 === 0 ? 1 : 2));
      makeLatticeSeed(isEmptyRow, (_, c) => (c % 2 === 0 ? 1 : 2));
      makeLatticeSeed(isEmptyCol, (r) => (r % 2 === 0 ? 1 : 2));
      makeLatticeSeed(isEmptyCol, (_, c) => (c % 2 === 0 ? 1 : 2));
    }
  }

  for (let shift = 0; shift < 3; shift++) {
    makeLatticeSeed((r) => r % 3 === shift, (r, c) => ((r + c) % 2 === 0 ? 1 : 2));
    makeLatticeSeed((_, c) => c % 3 === shift, (r, c) => ((r + c) % 2 === 0 ? 1 : 2));
  }
  const balancedCounts = selfCross || effMaxA === effMaxB;
  const rowCheckerOrder = balancedCounts ? undefined : orderFrom(Math.floor(centerR), centerC, false);
  const colCheckerOrder = balancedCounts ? undefined : orderFrom(centerR, Math.floor(centerC), true);
  // 中小株数大画布（<=48 株）用曼哈顿距离裁剪棋盘格，避免奇偶画布边界偏差；较大株数保持欧氏紧凑外框（<=15×15 可自动摆阵）。
  const manhattanOrder =
    balancedCounts && budgetTotal <= 48
      ? [...playable].sort((a, b) => {
          const cr = Math.floor(centerR);
          const cc = Math.floor(centerC);
          const da = Math.abs(Math.floor(a / cols) - cr) + Math.abs((a % cols) - cc);
          const db = Math.abs(Math.floor(b / cols) - cr) + Math.abs((b % cols) - cc);
          return da !== db ? da - db : a - b;
        })
      : undefined;
  for (const emptyParity of [0, 1] as const) {
    makeLatticeSeed((r, c) => (r + c) % 2 === emptyParity, (r) => (r % 2 === 0 ? 1 : 2), manhattanOrder ?? rowCheckerOrder);
    if (!selfCross) {
      makeLatticeSeed((r, c) => (r + c) % 2 === emptyParity, (r) => (r % 2 === 1 ? 1 : 2), manhattanOrder ?? rowCheckerOrder);
      makeLatticeSeed((r, c) => (r + c) % 2 === emptyParity, (_, c) => (c % 2 === 0 ? 1 : 2), manhattanOrder ?? colCheckerOrder);
      makeLatticeSeed((r, c) => (r + c) % 2 === emptyParity, (_, c) => (c % 2 === 1 ? 1 : 2), manhattanOrder ?? colCheckerOrder);
    }
  }

  return candidates;
}

function applyPairSingleCellEdits(
  env: PairCanvasEnv,
  cur: Int8Array,
  state: { score: CandidateScore; ua: number; ub: number },
  singleValues: readonly number[],
  largeProbe: boolean,
  pass: number,
): boolean {
  const { total, playableSortedCenter, effMaxA, effMaxB, ctx, strictNoByproduct, objective } = env;
  let improved = false;
  const edits =
    total > PAIR_SEARCH_SIDE ** 2 || largeProbe
      ? sampleLargeGarden(playableSortedCenter, total, singleValues.length - 1, pass)
      : playableSortedCenter;

  for (const idx of edits) {
    const orig = cur[idx];
    let bestVal = orig;
    let localBest = state.score;

    for (const v of singleValues) {
      if (v === orig) continue;
      const nextUa = state.ua - (orig === 1 ? 1 : 0) + (v === 1 ? 1 : 0);
      const nextUb = state.ub - (orig === 2 ? 1 : 0) + (v === 2 ? 1 : 0);
      if (nextUa > effMaxA || nextUb > effMaxB) continue;

      cur[idx] = v;
      const sc = fastEvaluateGrid(cur, ctx);
      if (isBetterScore(sc, localBest, strictNoByproduct, objective)) {
        localBest = sc;
        bestVal = v;
      }
    }
    cur[idx] = bestVal;
    if (bestVal !== orig) {
      state.ua = state.ua - (orig === 1 ? 1 : 0) + (bestVal === 1 ? 1 : 0);
      state.ub = state.ub - (orig === 2 ? 1 : 0) + (bestVal === 2 ? 1 : 0);
      state.score = localBest;
      improved = true;
    }
  }
  return improved;
}

function applyPairRelocateMoves(
  env: PairCanvasEnv,
  cur: Int8Array,
  state: { score: CandidateScore },
  activeMark: Uint8Array,
  pass: number,
): boolean {
  const {
    rows, cols, total, selfCross, aByproduct, bByproduct, effMaxA, effMaxB,
    strictNoByproduct, objective, expanded, fastProbe, playableSortedCenter, ctx,
  } = env;
  const scarceColor = selfCross ? 1 : effMaxA <= effMaxB ? 1 : 2;
  let improved = false;

  const plantedList: number[] = [];
  activeMark.fill(0);
  for (const idx of playableSortedCenter) {
    if (cur[idx] <= 0) continue;
    plantedList.push(idx);
    const pr = Math.floor(idx / cols);
    const pc = idx % cols;
    for (let nr = Math.max(0, pr - 2); nr <= Math.min(rows - 1, pr + 2); nr++) {
      const rowOff = nr * cols;
      for (let nc = Math.max(0, pc - 2); nc <= Math.min(cols - 1, pc + 2); nc++) {
        activeMark[rowOff + nc] = 1;
      }
    }
  }

  const activeEmpties: number[] = [];
  for (const idx of playableSortedCenter) {
    if (cur[idx] === 0 && activeMark[idx] === 1) activeEmpties.push(idx);
  }

  if (plantedList.length * activeEmpties.length <= 2200) {
    for (const fromIdx of plantedList) {
      const col = cur[fromIdx];
      if (col <= 0) continue;
      let bestTo = -1;
      let localBest = state.score;
      cur[fromIdx] = 0;
      for (const toIdx of activeEmpties) {
        if (cur[toIdx] !== 0) continue;
        cur[toIdx] = col;
        const sc = fastEvaluateGrid(cur, ctx);
        cur[toIdx] = 0;
        if (isBetterScore(sc, localBest, strictNoByproduct, objective)) {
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

  if (plantedList.length <= 160 || (expanded && !fastProbe)) {
    const allowFringeGlobal = plantedList.length <= 160 && activeEmpties.length <= 160;
    const strictSparseHollow =
      objective === 'max_expected' && strictNoByproduct && (aByproduct || bByproduct) && allowFringeGlobal;
    const origins =
      plantedList.length <= 160 ? plantedList : sampleLargeGarden(plantedList, total, 24, pass);

    for (const fromIdx of origins) {
      const col = cur[fromIdx];
      if (col <= 0) continue;
      const fr = Math.floor(fromIdx / cols);
      const fc = fromIdx % cols;
      let wantTargetNeighbors = 0;
      if (allowFringeGlobal) {
        const wantCol = selfCross ? 1 : col === 1 ? 2 : 1;
        for (let di = 0; di < PAIR_DIRS.length; di++) {
          const nr = fr + NEIGHBOR_DR8[di];
          const nc = fc + NEIGHBOR_DC8[di];
          if (nr >= 0 && nr < rows && nc >= 0 && nc < cols && cur[nr * cols + nc] === wantCol) {
            wantTargetNeighbors++;
          }
        }
      }

      let bestTo = -1;
      let localBest = state.score;
      cur[fromIdx] = 0;
      if ((allowFringeGlobal && wantTargetNeighbors <= 1) || (strictSparseHollow && col === scarceColor)) {
        for (const toIdx of activeEmpties) {
          if (toIdx === fromIdx || cur[toIdx] !== 0) continue;
          cur[toIdx] = col;
          const sc = fastEvaluateGrid(cur, ctx);
          cur[toIdx] = 0;
          if (isBetterScore(sc, localBest, strictNoByproduct, objective)) {
            localBest = sc;
            bestTo = toIdx;
          }
        }
      } else {
        for (let nr = Math.max(0, fr - 2); nr <= Math.min(rows - 1, fr + 2); nr++) {
          const rowOff = nr * cols;
          for (let nc = Math.max(0, fc - 2); nc <= Math.min(cols - 1, fc + 2); nc++) {
            const toIdx = rowOff + nc;
            if (toIdx === fromIdx || cur[toIdx] !== 0) continue;
            cur[toIdx] = col;
            const sc = fastEvaluateGrid(cur, ctx);
            cur[toIdx] = 0;
            if (isBetterScore(sc, localBest, strictNoByproduct, objective)) {
              localBest = sc;
              bestTo = toIdx;
            }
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

function applyPairSwapMoves(
  env: PairCanvasEnv,
  cur: Int8Array,
  state: { score: CandidateScore },
  pass: number,
): boolean {
  const { rows, cols, total, playableSortedCenter, expanded, fastProbe, ctx, strictNoByproduct, objective } = env;
  const aList: number[] = [];
  const bList: number[] = [];
  for (const idx of playableSortedCenter) {
    if (cur[idx] === 1) aList.push(idx);
    else if (cur[idx] === 2) bList.push(idx);
  }
  const pairCount = aList.length * bList.length;
  const largeSwap = aList.length > 120 || bList.length > 120;
  let improved = false;

  if (pairCount > 0 && pairCount <= 500) {
    for (const ai of aList) {
      if (cur[ai] !== 1) continue;
      let bestBi = -1;
      let localBest = state.score;
      for (const bi of bList) {
        if (cur[bi] !== 2) continue;
        cur[ai] = 2;
        cur[bi] = 1;
        const sc = fastEvaluateGrid(cur, ctx);
        cur[ai] = 1;
        cur[bi] = 2;
        if (isBetterScore(sc, localBest, strictNoByproduct, objective)) {
          localBest = sc;
          bestBi = bi;
        }
      }
      if (bestBi !== -1) {
        cur[ai] = 2;
        cur[bestBi] = 1;
        state.score = localBest;
        improved = true;
      }
    }
    return improved;
  }

  if (pairCount > 500 && (!largeSwap || (expanded && !fastProbe))) {
    const origins = largeSwap ? sampleLargeGarden(aList, total, 48, pass) : aList;
    for (const ai of origins) {
      if (cur[ai] !== 1) continue;
      const ar = Math.floor(ai / cols);
      const ac = ai % cols;
      let bestBi = -1;
      let localBest = state.score;
      for (let nr = Math.max(0, ar - 3); nr <= Math.min(rows - 1, ar + 3); nr++) {
        const rowOff = nr * cols;
        for (let nc = Math.max(0, ac - 3); nc <= Math.min(cols - 1, ac + 3); nc++) {
          const bi = rowOff + nc;
          if (cur[bi] !== 2) continue;
          cur[ai] = 2;
          cur[bi] = 1;
          const sc = fastEvaluateGrid(cur, ctx);
          cur[ai] = 1;
          cur[bi] = 2;
          if (isBetterScore(sc, localBest, strictNoByproduct, objective)) {
            localBest = sc;
            bestBi = bi;
          }
        }
      }
      if (bestBi !== -1) {
        cur[ai] = 2;
        cur[bestBi] = 1;
        state.score = localBest;
        improved = true;
      }
    }
  }
  return improved;
}

function cleanupIsolatedPlants(
  env: PairCanvasEnv,
  grid: Int8Array,
  initialScore: CandidateScore,
): CandidateScore {
  const { rows, cols, selfCross, playableSortedCenter, ctx, strictNoByproduct, objective } = env;
  let score = initialScore;
  const hasNeighbor = (idx: number, color?: number) => {
    const r = Math.floor(idx / cols);
    const c = idx % cols;
    return PAIR_DIRS.some(([dr, dc]) => {
      const nr = r + dr;
      const nc = c + dc;
      if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) return false;
      const neighbor = grid[nr * cols + nc];
      return color === undefined ? neighbor > 0 : neighbor === color;
    });
  };

  for (const from of playableSortedCenter) {
    const color = grid[from];
    if (color <= 0 || hasNeighbor(from)) continue;
    grid[from] = 0;
    score = fastEvaluateGrid(grid, ctx);
    const partner = selfCross ? 1 : color === 1 ? 2 : 1;
    let bestTo = -1;
    for (const to of playableSortedCenter) {
      if (grid[to] !== 0 || !hasNeighbor(to, partner)) continue;
      grid[to] = color;
      const trial = fastEvaluateGrid(grid, ctx);
      grid[to] = 0;
      if (isBetterScore(trial, score, strictNoByproduct, objective)) {
        score = trial;
        bestTo = to;
      }
    }
    if (bestTo !== -1) grid[bestTo] = color;
  }
  return score;
}

/** 在指定画布与数量预算 (maxA, maxB) 内求解二色 / 自交最优阵型。 */
export function solveOnCanvas(
  rows: number,
  cols: number,
  obstacles: ReadonlyArray<boolean>,
  openGrass: boolean,
  selfCross: boolean,
  aByproduct: boolean,
  bByproduct: boolean,
  maxA: number,
  maxB: number,
  unlimitedQuantity: boolean,
  strictNoByproduct: boolean,
  objective: SolveObjective,
  effectiveRate: number,
  expanded: boolean,
  fastProbe = false,
  stop?: () => boolean,
  breedingModel: BreedingModel = 'm3',
): { grid: Int8Array; score: CandidateScore; usedA: number; usedB: number } {
  const total = rows * cols;
  const ctx = createFastEvalContext(
    rows, cols, openGrass, selfCross, aByproduct, bByproduct, effectiveRate, breedingModel,
  );
  ctx.stop = stop;

  const playable: number[] = [];
  const baseGrid = new Int8Array(total);
  for (let i = 0; i < total; i++) {
    if (obstacles[i]) baseGrid[i] = -1;
    else playable.push(i);
  }

  const effMaxA = unlimitedQuantity ? playable.length : Math.min(playable.length, Math.max(0, maxA));
  const effMaxB = selfCross ? 0 : unlimitedQuantity ? playable.length : Math.min(playable.length, Math.max(0, maxB));
  if (playable.length === 0 || (effMaxA === 0 && effMaxB === 0)) {
    return { grid: baseGrid, score: fastEvaluateGrid(baseGrid, ctx), usedA: 0, usedB: 0 };
  }

  let centerR = 0;
  let centerC = 0;
  for (const idx of playable) {
    centerR += Math.floor(idx / cols);
    centerC += idx % cols;
  }
  centerR /= playable.length;
  centerC /= playable.length;
  const orderFrom = (row: number, col: number, colMajor = false) => {
    const distance = (idx: number) => Math.hypot(Math.floor(idx / cols) - row, (idx % cols) - col);
    return [...playable].sort((a, b) => {
      const diff = distance(a) - distance(b);
      if (Math.abs(diff) > 1e-12) return diff;
      if (colMajor) {
        const ac = a % cols;
        const bc = b % cols;
        return ac !== bc ? ac - bc : a - b;
      }
      return a - b;
    });
  };
  const playableSortedCenter = orderFrom(centerR, centerC);

  const env: PairCanvasEnv = {
    rows, cols, total, openGrass, selfCross, aByproduct, bByproduct, effMaxA, effMaxB,
    unlimitedQuantity, strictNoByproduct, objective, breedingModel, expanded, fastProbe,
    ctx, baseGrid, playable, centerR, centerC, playableSortedCenter, orderFrom,
  };

  const candidates = buildPairSeedCandidates(env);
  const budgetTotal = selfCross ? effMaxA : effMaxA + effMaxB;
  const effBudget = Math.min(playable.length, budgetTotal);
  const largeProbe = fastProbe && budgetTotal > 300;
  const probeDepth = largeProbe ? 1 : 2;
  const maxSeeds = fastProbe ? probeDepth : effBudget <= 48 ? 5 : effBudget <= 120 ? 4 : 2;
  const maxPasses = fastProbe ? probeDepth : effBudget <= 48 ? 5 : effBudget <= 120 ? 3 : 2;

  const scoredSeeds = candidates
    .map((g) => ({ g, sc: fastEvaluateGrid(g, ctx) }))
    .sort((x, y) => (isBetterScore(x.sc, y.sc, strictNoByproduct, objective) ? -1 : 1));
  const seenKeys = new Set<string>();
  const seenSigs = new Set<string>();
  const topSeeds: Array<{ g: Int8Array; sc: CandidateScore }> = [];
  for (const item of scoredSeeds) {
    const key = item.g.join(',');
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    // 跳过与已入选种子得分特征完全相同的对称副本，让不同构型族（条带/棋盘/间隔块）都能进入局部搜索。
    const sig = `${item.sc.expectedYield.toFixed(7)}|${(item.sc.effectiveAttempts ?? 0).toFixed(7)}|${item.sc.targetJudgments}|${item.sc.planted}`;
    if (seenSigs.has(sig)) continue;
    seenSigs.add(sig);
    topSeeds.push(item);
    if (topSeeds.length >= maxSeeds) break;
  }

  let globalBestGrid = topSeeds[0].g;
  let globalBestScore = topSeeds[0].sc;
  const singleValues: number[] = selfCross ? [0, 1] : [0, 1, 2];
  const activeMark = new Uint8Array(total);

  for (const seed of topSeeds) {
    const cur = new Int8Array(seed.g);
    let curScore = seed.sc;
    if (largeProbe || total > PAIR_SEARCH_SIDE ** 2) {
      for (const idx of playableSortedCenter) {
        if (cur[idx] === 0) continue;
        const row = Math.floor(idx / cols);
        const col = idx % cols;
        const connected = PAIR_DIRS.some(([dr, dc]) => {
          const r = row + dr;
          const c = col + dc;
          return r >= 0 && r < rows && c >= 0 && c < cols && cur[r * cols + c] > 0;
        });
        if (!connected) cur[idx] = 0;
      }
      curScore = fastEvaluateGrid(cur, ctx);
    }

    const [ua, ub] = countPairColors(cur);
    const state = { score: curScore, ua, ub };
    for (let pass = 0; pass < maxPasses; pass++) {
      let improved = applyPairSingleCellEdits(env, cur, state, singleValues, largeProbe, pass);
      if (!unlimitedQuantity && applyPairRelocateMoves(env, cur, state, activeMark, pass)) improved = true;
      if (!selfCross && applyPairSwapMoves(env, cur, state, pass)) improved = true;
      if (!improved) break;
    }

    if (unlimitedQuantity) {
      for (const idx of playableSortedCenter) {
        const orig = cur[idx];
        if (orig <= 0 || hasSpawnSlot(cur, idx, ctx)) continue;
        cur[idx] = 0;
        const sc = fastEvaluateGrid(cur, ctx);
        if (isBetterScore(sc, state.score, strictNoByproduct, objective)) state.score = sc;
        else cur[idx] = orig;
      }
    }

    if (isBetterScore(state.score, globalBestScore, strictNoByproduct, objective)) {
      globalBestScore = state.score;
      globalBestGrid = new Int8Array(cur);
    }
  }

  globalBestScore = cleanupIsolatedPlants(env, globalBestGrid, globalBestScore);
  const [usedA, usedB] = countPairColors(globalBestGrid);
  return { grid: globalBestGrid, score: globalBestScore, usedA, usedB };
}

function cropUnboundedPairGrid(
  params: SolveLayoutParams,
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
  const outCells = new Array<FlowerPlantCell | null>(outRows * outCols).fill(null);

  if (maxR >= minR) {
    for (let r = minR; r <= maxR; r++) {
      for (let c = minC; c <= maxC; c++) {
        const v = grid[r * workCols + c];
        if (v > 0) {
          outCells[(r - minR + padTop) * outCols + (c - minC + padLeft)] = {
            family: params.family,
            color: v === 1 ? params.parentA : params.parentB,
          };
        }
      }
    }
  }
  return {
    rows: outRows,
    cols: outCols,
    cells: outCells,
    obstacles: new Array<boolean>(outRows * outCols).fill(false),
  };
}

function transposeArray<T>(values: ReadonlyArray<T>, rows: number, cols: number): T[] {
  return Array.from({ length: rows * cols }, (_, i) => values[(i % rows) * cols + Math.floor(i / rows)]);
}

function transposeGrid(grid: Int8Array, rows: number, cols: number): Int8Array {
  const out = new Int8Array(rows * cols);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      out[c * rows + r] = grid[r * cols + c];
    }
  }
  return out;
}

/** 空间 + 数量双约束二色/自交最优杂交阵型调度入口。 */
export function solveOptimalPairLayout(
  params: SolveLayoutParams,
  aByproduct: boolean,
  bByproduct: boolean,
  expanded = false,
  stop?: () => boolean,
): SolveLayoutResult {
  const selfCross = params.parentA === params.parentB;
  const unbounded = params.spaceMode === 'unbounded';
  const effectiveQuantityMode: QuantityMode =
    unbounded && params.quantityMode === 'unlimited' ? 'fixed_pair' : params.quantityMode;
  const openGrass = unbounded ? true : params.boundaryMode === 'open_grass';
  const breedingModel: BreedingModel = params.breedingModel ?? 'm3';

  const rawTotal =
    effectiveQuantityMode === 'auto_split'
      ? Math.max(2, params.totalCount)
      : selfCross
        ? Math.max(1, params.countA)
        : Math.max(1, params.countA) + Math.max(1, params.countB);
  const targetTotal =
    !selfCross && effectiveQuantityMode === 'fixed_pair'
      ? Math.min(rawTotal, (breedingModel === 'm1' ? 2 : 5) * Math.max(1, Math.min(params.countA, params.countB)))
      : rawTotal;
  const needsSparse = params.strictNoByproduct && (aByproduct || bByproduct);
  // M3 / M1 下最高等效尝试与最高期望同样需要无干扰留空，不压低 max_judgments 的画布面积系数。
  const areaFactor = targetTotal <= 60 ? 3.2 : needsSparse ? 2.6 : 2.2;
  const maxSide = expanded ? EXPANDED_SEARCH_SIDE : PAIR_SEARCH_SIDE;
  const baseSide = Math.min(maxSide, Math.ceil(Math.sqrt(targetTotal * areaFactor)) + 3);
  const origRows = unbounded ? Math.max(6, baseSide) : customSide(params.rows);
  const origCols = unbounded
    ? targetTotal <= 22
      ? Math.max(7, Math.min(14, Math.max(origRows, Math.ceil(targetTotal / 2) + 2)))
      : Math.max(7, baseSide)
    : customSide(params.cols);
  const origObstacles = unbounded
    ? new Array<boolean>(origRows * origCols).fill(false)
    : Array.from({ length: origRows * origCols }, (_, i) => Boolean(params.obstacles?.[i]));

  // 固定画布竖长时按转置归一化到横长求解再映回，确保 M×N 与 N×M 严格转置对称且零额外开销。
  const transposed = !unbounded && origRows > origCols;
  const workRows = transposed ? origCols : origRows;
  const workCols = transposed ? origRows : origCols;
  const workObstacles = transposed ? transposeArray(origObstacles, origRows, origCols) : origObstacles;

  let bestSolution: {
    grid: Int8Array;
    score: CandidateScore;
    usedA: number;
    usedB: number;
    reqA: number;
    reqB: number;
  } | null = null;

  if (!selfCross && effectiveQuantityMode === 'auto_split') {
    const N = Math.max(2, params.totalCount);
    const minA = Math.max(1, Math.floor(N / 3));
    const maxA = aByproduct === bByproduct ? Math.floor(N / 2) : N - minA;
    const tested = new Set<number>();

    const trySplit = (ca: number, fastProbe = false) => {
      const cb = N - ca;
      if (ca < minA || ca > maxA || cb < 1) return;
      if (fastProbe && tested.has(ca)) return;
      tested.add(ca);
      const sol = solveOnCanvas(
        workRows, workCols, workObstacles, openGrass, false, aByproduct, bByproduct,
        ca, cb, false, params.strictNoByproduct, params.objective, params.effectiveRate,
        expanded, fastProbe, stop, breedingModel,
      );
      if (!bestSolution || isBetterScore(sol.score, bestSolution.score, params.strictNoByproduct, params.objective)) {
        bestSolution = { ...sol, reqA: ca, reqB: cb };
      }
    };

    if (maxA - minA <= 6) {
      for (let ca = minA; ca <= maxA; ca++) trySplit(ca, maxA - minA > 3);
      if (maxA - minA > 3 && bestSolution) trySplit((bestSolution as { reqA: number }).reqA, false);
    } else {
      const coarse = new Set<number>([minA, maxA, Math.floor(N / 2)]);
      const midCeil = Math.ceil(N / 2);
      if (midCeil >= minA && midCeil <= maxA) coarse.add(midCeil);
      for (let k = 1; k < 5; k++) coarse.add(Math.round(minA + ((maxA - minA) * k) / 5));
      for (const ca of coarse) trySplit(ca, true);
      const peakA = (bestSolution as { reqA: number } | null)?.reqA ?? Math.floor(N / 2);
      for (let delta = -2; delta <= 2; delta++) trySplit(peakA + delta, delta !== 0);
      const finalPeakA = (bestSolution as { reqA: number } | null)?.reqA ?? peakA;
      trySplit(finalPeakA, false);
    }
  } else {
    const reqA = Math.max(0, params.countA);
    const reqB = selfCross ? 0 : Math.max(0, params.countB);
    const sol = solveOnCanvas(
      workRows, workCols, workObstacles, openGrass, selfCross, aByproduct, bByproduct,
      reqA, reqB, effectiveQuantityMode === 'unlimited', params.strictNoByproduct,
      params.objective, params.effectiveRate, expanded, false, stop, breedingModel,
    );
    bestSolution = { ...sol, reqA, reqB };
  }

  if (!bestSolution) {
    return {
      rows: origRows,
      cols: origCols,
      cells: new Array(origRows * origCols).fill(null),
      obstacles: origObstacles,
      boundaryMode: openGrass ? 'open_grass' : 'walled',
      usedA: 0,
      usedB: 0,
      unusedA: 0,
      unusedB: 0,
    };
  }

  const finalGrid = transposed ? transposeGrid(bestSolution.grid, workRows, workCols) : bestSolution.grid;
  const bestSplit =
    !selfCross && effectiveQuantityMode === 'auto_split'
      ? { countA: bestSolution.reqA, countB: bestSolution.reqB }
      : undefined;

  if (unbounded) {
    const cropped = cropUnboundedPairGrid(params, origRows, origCols, finalGrid);
    return {
      ...cropped,
      boundaryMode: 'open_grass',
      usedA: bestSolution.usedA,
      usedB: bestSolution.usedB,
      unusedA: Math.max(0, bestSolution.reqA - bestSolution.usedA),
      unusedB: Math.max(0, bestSolution.reqB - bestSolution.usedB),
      bestSplit,
    };
  }

  return {
    rows: origRows,
    cols: origCols,
    cells: Array.from(finalGrid, (v) =>
      v <= 0 ? null : { family: params.family, color: v === 1 ? params.parentA : params.parentB },
    ),
    obstacles: origObstacles,
    boundaryMode: openGrass ? 'open_grass' : 'walled',
    usedA: bestSolution.usedA,
    usedB: bestSolution.usedB,
    unusedA: effectiveQuantityMode === 'unlimited' ? 0 : Math.max(0, bestSolution.reqA - bestSolution.usedA),
    unusedB: effectiveQuantityMode === 'unlimited' ? 0 : Math.max(0, bestSolution.reqB - bestSolution.usedB),
    bestSplit,
  };
}
