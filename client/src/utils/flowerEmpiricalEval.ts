/**
 * 社区实测杂交模型（M3 / M1）的高速确定性解析评估与评分工具。
 *
 * 供单配方求解器、多配方求解器、模拟退火与精确分支定界搜索共用，
 * 零循环依赖地承载八方向配对、四向优先 / 斜角兜底出苗与单株日锁定容量近似。
 */

import { EMPIRICAL_NEW_COLOR_SHARE, type BreedingModel } from './flowerYield';
import type { SolveObjective } from './flowerHybrid';

export const SPAWN_DIRS = [[-1, 0], [0, -1], [0, 1], [1, 0]] as const;
export const DIAG_SPAWN_DIRS = [[-1, -1], [-1, 1], [1, -1], [1, 1]] as const;
/** 八方向配对偏移：低 4 位为正交方向，高 4 位为斜角方向。 */
export const PAIR_DIRS = [...SPAWN_DIRS, ...DIAG_SPAWN_DIRS] as const;
export const NEIGHBOR_DR8 = new Int8Array(PAIR_DIRS.map(([dr]) => dr));
export const NEIGHBOR_DC8 = new Int8Array(PAIR_DIRS.map(([, dc]) => dc));

export const EXPANDED_SEARCH_SIDE = 48;

export interface CandidateScore {
  targetJudgments: number;
  /** M1/M3 实测模型下的等效有效目标尝试数。 */
  effectiveAttempts?: number;
  checksByRank?: number[];
  byproductJudgments: number;
  expectedYield: number;
  planted: number;
  bboxArea: number;
  bboxPerim: number;
}

/** 原求解路径未完整结束。限时调用方应保留原阵，不能将中途的局部最优作为保护基线。 */
export class FlowerSearchInterrupted extends Error {}

/** 判断两个候选阵型谁更优（支持最高判定 / 最高期望，严格防串色，以及同分避串色/优先级/少废株/紧凑度排序） */
export function isBetterScore(
  a: CandidateScore,
  b: CandidateScore,
  strictNoByproduct: boolean,
  objective: SolveObjective,
): boolean {
  if (strictNoByproduct) {
    const aValid = a.byproductJudgments === 0;
    const bValid = b.byproductJudgments === 0;
    if (aValid !== bValid) return aValid;
    if (!aValid && a.byproductJudgments !== b.byproductJudgments) {
      return a.byproductJudgments < b.byproductJudgments;
    }
  }

  const differentYield = Math.abs(a.expectedYield - b.expectedYield) > 1e-6;
  if (objective === 'max_expected' && differentYield) return a.expectedYield > b.expectedYield;

  const aAttempts = a.effectiveAttempts ?? a.targetJudgments;
  const bAttempts = b.effectiveAttempts ?? b.targetJudgments;
  const diffAttempts = Math.abs(aAttempts - bAttempts) > 1e-6;
  if (objective === 'max_judgments' && diffAttempts) return aAttempts > bAttempts;
  if (a.byproductJudgments !== b.byproductJudgments) {
    return a.byproductJudgments < b.byproductJudgments;
  }
  // 链式混种不能任意互换亲本。同等主目标与串色下，按目标优先级逐档比较。
  if (a.checksByRank && b.checksByRank) {
    for (let i = a.checksByRank.length - 1; i > 0; i--) {
      if (a.checksByRank[i] !== b.checksByRank[i]) return a.checksByRank[i] > b.checksByRank[i];
    }
  }
  if (differentYield) return a.expectedYield > b.expectedYield;
  if (diffAttempts) return aAttempts > bAttempts;
  if (a.planted !== b.planted) return a.planted < b.planted;
  if (a.bboxArea !== b.bboxArea) return a.bboxArea < b.bboxArea;
  if (a.bboxPerim !== b.bboxPerim) return a.bboxPerim < b.bboxPerim;
  return false;
}

// PAIR_DIRS 的低四位为正交方向，高四位为斜角。快速评估在扫描配对时同时收集空位。
export function preferredSpawnMask(empty: number): number {
  return (empty & 15) || empty;
}

export function resolveSpawnMask(
  r: number,
  c: number,
  isEmpty: (r: number, c: number) => boolean,
): number {
  let mask = 0;
  for (let di = 0; di < PAIR_DIRS.length; di++) {
    if (isEmpty(r + NEIGHBOR_DR8[di], c + NEIGHBOR_DC8[di])) mask |= 1 << di;
  }
  return preferredSpawnMask(mask);
}

export const SPAWN_COUNT = new Uint8Array(256);
for (let mask = 1; mask < 256; mask++) SPAWN_COUNT[mask] = SPAWN_COUNT[mask >> 1] + (mask & 1);

const INV_DEG = Float64Array.from({ length: 9 }, (_, d) => (d > 0 ? 1 / d : 0));
const INV_SPAWN = Float64Array.from({ length: 9 }, (_, d) => (d > 0 ? 1 / d : 0));
// 预计算 M3 双向未受阻邻边权重 1 / (degU + 1 + 0.12 * min(degU - 1, degV - 1))，消除热循环除法。
const M3_W_DIR = new Float64Array(81);
for (let du = 1; du <= 8; du++) {
  for (let dv = 1; dv <= 8; dv++) {
    M3_W_DIR[du * 9 + dv] = 1 / (du + 1 + 0.12 * Math.min(du - 1, dv - 1));
  }
}

export function createScoringContext(
  rows: number,
  cols: number,
  openGrass: boolean,
  effectiveRate: number,
  stride: number,
  pairRel: Int8Array,
  targetCount: number,
  pairTargets: Int8Array,
  rankCount: number,
  pairRanks: Uint8Array,
  breedingModel: BreedingModel = 'm3',
) {
  const padCols = cols + 2;
  const paddedSize = (rows + 2) * padCols;
  const paddedGrid = new Int8Array(paddedSize);
  if (!openGrass) paddedGrid.fill(-1);
  const neighborOffsets = Int32Array.from(PAIR_DIRS, ([r, c]) => r * padCols + c);
  // 每行左侧多留一项，邻位取值 -1（墙）、0（空）或正数（亲本）均可直接查表。
  // 八项之和的低 4 位为目标判定，次 4 位为副产物判定，高位为邻花数。
  const contributions = new Uint16Array((stride + 1) * stride);
  for (let a = 1; a < stride; a++) {
    for (let b = 1; b < stride; b++) {
      const rel = pairRel[a * stride + b];
      contributions[a * (stride + 1) + b] = 256 + (rel === 1 ? 1 : rel === 2 ? 16 : 0);
    }
  }
  const empirical = {
    planted: new Int32Array(rows * cols),
    mask: new Uint8Array(paddedSize),
    deg: new Uint8Array(paddedSize),
    lock: new Float64Array(paddedSize),
    scale: new Float64Array(paddedSize),
    slotMiss: new Float64Array(paddedSize).fill(1),
    slotTotalW: new Float64Array(paddedSize),
    slotTargetW: new Float64Array(paddedSize),
    slotByColorW: new Float64Array(0),
    touched: new Int32Array(paddedSize),
  };
  return {
    rows,
    cols,
    openGrass,
    breedingModel,
    newColorShare: EMPIRICAL_NEW_COLOR_SHARE,
    numColors: stride - 1,
    stride,
    pairRel,
    pairRanks,
    rankCount,
    targetCount,
    pairTargets,
    neighborRanks: new Uint8Array(8),
    neighborTargets: new Uint8Array(8),
    padCols,
    paddedGrid,
    neighborOffsets,
    contributions,
    slots: { rate: Math.max(0.005, Math.min(0.95, effectiveRate)) },
    empirical,
    source: { mask: 0, targets: 0, others: 0, neighbors: 0 },
    stop: undefined as (() => boolean) | undefined,
    evaluations: 0,
  };
}

export type FastMultiEvalContext = ReturnType<typeof createScoringContext>;

export function createFastEvalContext(
  rows: number,
  cols: number,
  openGrass: boolean,
  selfCross: boolean,
  aByproduct: boolean,
  bByproduct: boolean,
  effectiveRate: number,
  breedingModel: BreedingModel = 'm3',
): FastMultiEvalContext {
  const pairRel = selfCross
    ? new Int8Array([0, 0, 0, 0, 1, 0, 0, 1, 0])
    : new Int8Array([0, 0, 0, 0, aByproduct ? 2 : 0, 1, 0, 1, bByproduct ? 2 : 0]);
  return createScoringContext(
    rows,
    cols,
    openGrass,
    effectiveRate,
    3,
    pairRel,
    1,
    pairRel.map((rel) => (rel === 1 ? 0 : -1)),
    1,
    new Uint8Array(9),
    breedingModel,
  );
}

/** 填满模式只尝试清理周围八格均无出苗位的花。是否保留还要比较移除前后的配对收益。 */
export function hasSpawnSlot(grid: Int8Array, idx: number, ctx: FastMultiEvalContext): boolean {
  const { rows, cols, openGrass } = ctx;
  const r = Math.floor(idx / cols);
  const c = idx % cols;
  return (
    resolveSpawnMask(r, c, (nr, nc) => {
      if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) return openGrass;
      return grid[nr * cols + nc] === 0;
    }) !== 0
  );
}

/** 在带外圈的画布上扫描一株。返回值及分色、分档暂存数组只在下次扫描前有效。 */
export function scanPaddedFlower(ctx: FastMultiEvalContext, i: number, details = true) {
  const { paddedGrid: g, padCols: w, contributions: pairs, source } = ctx;
  const up = g[i - w];
  const left = g[i - 1];
  const right = g[i + 1];
  const down = g[i + w];
  const ul = g[i - w - 1];
  const ur = g[i - w + 1];
  const dl = g[i + w - 1];
  const dr = g[i + w + 1];
  const orthogonal =
    Number(up === 0) | (Number(left === 0) << 1) | (Number(right === 0) << 2) | (Number(down === 0) << 3);
  source.mask =
    orthogonal ||
    (Number(ul === 0) << 4) | (Number(ur === 0) << 5) | (Number(dl === 0) << 6) | (Number(dr === 0) << 7);
  const base = g[i] * (ctx.stride + 1);
  const sum =
    pairs[base + up] +
    pairs[base + left] +
    pairs[base + right] +
    pairs[base + down] +
    pairs[base + ul] +
    pairs[base + ur] +
    pairs[base + dl] +
    pairs[base + dr];
  source.neighbors = sum >> 8;
  source.targets = source.mask ? sum & 15 : 0;
  source.others = source.mask ? (sum >> 4) & 15 : 0;
  if (details && source.targets) {
    const offset = g[i] * ctx.stride;
    let count = 0;
    for (let di = 0; di < 8; di++) {
      const neighbor = g[i + ctx.neighborOffsets[di]];
      if (neighbor <= 0) continue;
      const pair = offset + neighbor;
      if (ctx.pairRel[pair] !== 1) continue;
      ctx.neighborRanks[count] = ctx.pairRanks[pair];
      ctx.neighborTargets[count++] = ctx.pairTargets[pair];
    }
  }
  return source;
}

function scanPlantedAndLoad(
  grid: Int8Array,
  ctx: FastMultiEvalContext,
  checksByRank?: number[],
  checksByTarget?: number[],
) {
  const { rows, cols, padCols, paddedGrid, neighborOffsets, pairRel, stride, breedingModel, slots, empirical } = ctx;
  const pSpawn = slots.rate;
  const details = checksByRank !== undefined || checksByTarget !== undefined;
  let targetJudgments = 0;
  let byproductJudgments = 0;
  let planted = 0;
  let minR = rows;
  let maxR = -1;
  let minC = cols;
  let maxC = -1;

  for (let r = 0, k = 0; r < rows; r++) {
    const start = (r + 1) * padCols + 1;
    for (let c = 0; c < cols; c++) paddedGrid[start + c] = grid[k++];
  }

  for (let r = 0; r < rows; r++) {
    const start = (r + 1) * padCols + 1;
    for (let c = 0; c < cols; c++) {
      const i = start + c;
      if (paddedGrid[i] <= 0) continue;
      empirical.planted[planted++] = i;
      if (r < minR) minR = r;
      if (r > maxR) maxR = r;
      if (c < minC) minC = c;
      if (c > maxC) maxC = c;

      const { targets, others, mask, neighbors } = scanPaddedFlower(ctx, i, details);
      empirical.mask[i] = mask;
      empirical.deg[i] = neighbors;
      empirical.lock[i] = 0;
      empirical.scale[i] = 0;
      if (targets || others) {
        targetJudgments += targets;
        byproductJudgments += others;
        if (checksByRank) {
          for (let k = 0; k < targets; k++) checksByRank[ctx.neighborRanks[k]]++;
        }
        if (checksByTarget) {
          for (let k = 0; k < targets; k++) checksByTarget[ctx.neighborTargets[k]]++;
        }
      }
    }
  }

  const isM1 = breedingModel === 'm1';
  const empPlanted = empirical.planted;
  const empMask = empirical.mask;
  const empDeg = empirical.deg;
  const empLock = empirical.lock;
  const empScale = empirical.scale;

  // Pass 2：统计每个花株的锁定/尝试压力（M1 计入全部同花系邻边，M3 计入全部有效配方有向边）。
  for (let pi = 0; pi < planted; pi++) {
    const u = empPlanted[pi];
    const degU = empDeg[u];
    if (degU === 0) continue;
    const unbU = empMask[u] !== 0;
    if (!isM1 && !unbU) continue;
    const baseU = paddedGrid[u] * stride;
    const invDegU = INV_DEG[degU];
    const wRowU = degU * 9;
    for (let di = 0; di < 8; di++) {
      const v = u + neighborOffsets[di];
      const colorV = paddedGrid[v];
      if (colorV <= 0) continue;
      const degV = empDeg[v];
      if (degV === 0) continue;
      const unbV = empMask[v] !== 0;
      if (isM1) {
        if (u >= v || (!unbU && !unbV)) continue;
        const w = unbU && unbV ? 0.5 * (invDegU + INV_DEG[degV]) : unbU ? invDegU : INV_DEG[degV];
        empLock[u] += w;
        empLock[v] += w;
      } else {
        if (pairRel[baseU + colorV] === 0) continue;
        // 邻株未受阻时计入双向邻域锁抢占衰减（degU=1 或 degV=1 时退化为精确 1/(degU+1)）；
        // 邻株受阻时不抢先锁定，保持 1/degU。该衰减严格向下收紧，保证所有精确搜索上界成立。
        const w = unbV ? M3_W_DIR[wRowU + degV] : invDegU;
        empLock[u] += w;
        empLock[v] += w;
      }
    }
  }

  // Pass 3：按单株日锁定容量归一化各节点系数。
  const log1mP = Math.log(1 - pSpawn);
  const invPSpawn = pSpawn > 0 ? 1 / pSpawn : 0;
  for (let pi = 0; pi < planted; pi++) {
    const u = empPlanted[pi];
    const load = empLock[u];
    if (load <= 0) {
      empScale[u] = 0;
    } else if (isM1) {
      empScale[u] = load > 1 ? 1 / load : 1;
    } else if (load <= 1) {
      empScale[u] = 1;
    } else {
      const effLoad = 1 + 0.88 * (load - 1);
      const cap = 1 - Math.exp(log1mP * effLoad);
      empScale[u] = cap * invPSpawn / load;
    }
  }

  const bboxRows = maxR >= minR ? maxR - minR + 1 : 0;
  const bboxCols = maxC >= minC ? maxC - minC + 1 : 0;
  return { targetJudgments, byproductJudgments, planted, bboxRows, bboxCols };
}

function accumulateEmpiricalYield(
  ctx: FastMultiEvalContext,
  planted: number,
  expectedByTarget?: number[],
) {
  const {
    paddedGrid, neighborOffsets, pairRel, pairTargets, stride, targetCount,
    breedingModel, newColorShare: qNew, slots, empirical,
  } = ctx;
  const pSpawn = slots.rate;
  const isM1 = breedingModel === 'm1';
  const byColor = expectedByTarget !== undefined && targetCount > 1;
  if (byColor && empirical.slotByColorW.length < paddedGrid.length * targetCount) {
    empirical.slotByColorW = new Float64Array(paddedGrid.length * targetCount);
  }

  let touchedCount = 0;
  let effectiveAttempts = 0;
  const empPlanted = empirical.planted;
  const empMask = empirical.mask;
  const empDeg = empirical.deg;
  const empScale = empirical.scale;
  const slotMiss = empirical.slotMiss;
  const slotTotalW = empirical.slotTotalW;
  const slotTargetW = empirical.slotTargetW;
  const slotByColorW = empirical.slotByColorW;
  const touched = empirical.touched;

  for (let pi = 0; pi < planted; pi++) {
    const u = empPlanted[pi];
    const maskU = empMask[u];
    const degU = empDeg[u];
    if (!maskU || degU === 0) continue;
    const invD = INV_SPAWN[SPAWN_COUNT[maskU]];
    const baseU = paddedGrid[u] * stride;
    const scaleU = empScale[u];
    const invDegU = INV_DEG[degU];
    const wRowU = degU * 9;

    for (let di = 0; di < 8; di++) {
      const v = u + neighborOffsets[di];
      const colorV = paddedGrid[v];
      if (colorV <= 0) continue;
      const pairIdx = baseU + colorV;
      const rel = pairRel[pairIdx];
      if (rel === 0) continue;
      const degV = empDeg[v];
      if (degV === 0) continue;
      const unbV = empMask[v] !== 0;
      const scaleV = empScale[v];
      const sMin = scaleU < scaleV ? scaleU : scaleV;
      if (sMin <= 0) continue;

      let effAtt: number;
      if (isM1) {
        const wEdge = unbV ? 0.5 * (invDegU + INV_DEG[degV]) : invDegU;
        effAtt = unbV ? wEdge * sMin * 0.5 : wEdge * sMin;
      } else {
        effAtt = (unbV ? M3_W_DIR[wRowU + degV] : invDegU) * sMin;
      }
      if (effAtt <= 0) continue;

      if (rel === 1) effectiveAttempts += effAtt;

      const slotHit = effAtt * pSpawn * invD;
      const targetHit = rel === 1 ? slotHit * qNew : 0;
      const targetIdx = rel === 1 ? pairTargets[pairIdx] : -1;
      const missFactor = 1 - (slotHit > 1 ? 1 : slotHit);

      for (let bits = maskU; bits; bits &= bits - 1) {
        const s = u + neighborOffsets[31 - Math.clz32(bits & -bits)];
        if (slotTotalW[s] === 0) touched[touchedCount++] = s;
        slotMiss[s] *= missFactor;
        slotTotalW[s] += slotHit;
        if (targetHit > 0) {
          slotTargetW[s] += targetHit;
          if (byColor && targetIdx >= 0) {
            slotByColorW[s * targetCount + targetIdx] += targetHit;
          }
        }
      }
    }
  }

  let expectedYield = 0;
  for (let k = 0; k < touchedCount; k++) {
    const s = empirical.touched[k];
    const totalW = empirical.slotTotalW[s];
    if (totalW > 0) {
      const spawnProb = 1 - empirical.slotMiss[s];
      expectedYield += spawnProb * (empirical.slotTargetW[s] / totalW);
      if (byColor && expectedByTarget) {
        const base = s * targetCount;
        for (let t = 0; t < targetCount; t++) {
          const w = empirical.slotByColorW[base + t];
          if (w > 0) {
            expectedByTarget[t] += spawnProb * (w / totalW);
            empirical.slotByColorW[base + t] = 0;
          }
        }
      }
    }
    empirical.slotMiss[s] = 1;
    empirical.slotTotalW[s] = 0;
    empirical.slotTargetW[s] = 0;
  }
  if (expectedByTarget && targetCount === 1) expectedByTarget[0] = expectedYield;
  return { effectiveAttempts, expectedYield };
}

/**
 * M1/M3 实测模型的 O(N) 确定性顶点容量解析评估（零堆分配，供排阵求解器高速搜索）。
 * - 体现同花系无效邻株对抽选概率的稀释（1 / deg）与单株日锁定容量上限（每株每日至多成功配对 1 次）；
 * - 保留八方向配对与四向优先 / 斜角兜底出苗空位竞争；
 * - 对孤立 1+1 配对与实测模拟精确吻合，在 1+7 / 1+4 / 1+1 / 2×n / 2×2 等阵型上严格拒绝 7+1 虚高。
 */
export function evaluatePaddedGrid(
  grid: Int8Array,
  ctx: FastMultiEvalContext,
  checksByRank?: number[],
  expectedByTarget?: number[],
  checksByTarget?: number[],
): CandidateScore {
  if (ctx.stop && (ctx.evaluations++ & 63) === 0 && ctx.stop()) throw new FlowerSearchInterrupted();
  const { targetJudgments, byproductJudgments, planted, bboxRows, bboxCols } = scanPlantedAndLoad(
    grid,
    ctx,
    checksByRank,
    checksByTarget,
  );
  const { effectiveAttempts, expectedYield } = accumulateEmpiricalYield(ctx, planted, expectedByTarget);
  return {
    targetJudgments,
    effectiveAttempts,
    byproductJudgments,
    expectedYield,
    planted,
    bboxArea: bboxRows * bboxCols,
    bboxPerim: bboxRows + bboxCols,
  };
}

/** 高速评估（grid: -1=障碍, 0=空位, 1=A, 2=B）。 */
export function fastEvaluateGrid(grid: Int8Array, ctx: FastMultiEvalContext): CandidateScore {
  return evaluatePaddedGrid(grid, ctx);
}

/** 通用 K 色高速评估。可选输出数组按建上下文时目标集合的迭代顺序回填逐色解析期望。 */
export function fastEvaluateMultiGrid(
  grid: Int8Array,
  ctx: FastMultiEvalContext,
  checksByRank = ctx.rankCount > 1 ? new Array<number>(ctx.rankCount) : undefined,
  expectedByTarget?: number[],
  checksByTarget?: number[],
): CandidateScore {
  checksByRank?.fill(0);
  if (expectedByTarget) {
    expectedByTarget.length = ctx.targetCount;
    expectedByTarget.fill(0);
  }
  if (checksByTarget) {
    checksByTarget.length = ctx.targetCount;
    checksByTarget.fill(0);
  }
  const score = evaluatePaddedGrid(grid, ctx, checksByRank, expectedByTarget, checksByTarget);
  score.checksByRank = checksByRank;
  return score;
}

/**
 * 计算星形二色骨架（1=共享公共亲本, 2=副亲本占位）上每个副亲本格位的实测模型等效尝试与槽位期望贡献。
 * 归属于某副亲本格位 u 的贡献包含 u 主动发起给相邻公共亲本的边以及相邻公共亲本主动发起给 u 的边；
 * 这样在星形多目标分配优先级时，连细微的出苗槽位撞格差异也能精确倾斜给高优先级目标。
 */
export function computeSecondarySpotContributions(
  grid: Int8Array,
  ctx: FastMultiEvalContext,
): { eff: Float64Array; yieldContrib: Float64Array } {
  const { rows, cols, padCols, paddedGrid, neighborOffsets, breedingModel, newColorShare: qNew, slots, empirical } = ctx;
  const { planted } = scanPlantedAndLoad(grid, ctx);
  const eff = new Float64Array(rows * cols);
  const yieldContrib = new Float64Array(rows * cols);
  const pSpawn = slots.rate;
  const isM1 = breedingModel === 'm1';

  // 先按与 evaluatePaddedGrid 完全一致的方式累计每个出苗槽位的 miss 与总权重
  let touchedCount = 0;
  const edges: Array<{ secIdx: number; maskU: number; u: number; slotHit: number; effAtt: number }> = [];

  for (let pi = 0; pi < planted; pi++) {
    const u = empirical.planted[pi];
    const colorU = paddedGrid[u];
    const maskU = empirical.mask[u];
    const degU = empirical.deg[u];
    if (!maskU || degU === 0) continue;
    const invD = 1 / SPAWN_COUNT[maskU];
    const scaleU = empirical.scale[u];
    const ur = Math.floor(u / padCols) - 1;
    const uc = (u % padCols) - 1;
    const uIdx = ur * cols + uc;

    for (let di = 0; di < 8; di++) {
      const v = u + neighborOffsets[di];
      const colorV = paddedGrid[v];
      if (colorV <= 0) continue;
      const rel = ctx.pairRel[colorU * ctx.stride + colorV];
      if (rel === 0) continue;
      const degV = empirical.deg[v];
      if (degV === 0) continue;
      const unbV = empirical.mask[v] !== 0;
      const sMin = scaleU < empirical.scale[v] ? scaleU : empirical.scale[v];
      if (sMin <= 0) continue;

      let effAtt: number;
      if (isM1) {
        const wEdge = unbV ? 0.5 * (1 / degU + 1 / degV) : 1 / degU;
        const share = unbV ? 0.5 : 1;
        effAtt = wEdge * sMin * share;
      } else {
        const extra = unbV ? Math.min(degU - 1, degV - 1) : 0;
        const wDir = unbV ? 1 / (degU + 1 + 0.12 * extra) : 1 / degU;
        effAtt = wDir * sMin;
      }
      if (effAtt <= 0) continue;

      const slotHit = effAtt * pSpawn * invD;
      for (let bits = maskU; bits; bits &= bits - 1) {
        const s = u + neighborOffsets[31 - Math.clz32(bits & -bits)];
        if (empirical.slotTotalW[s] === 0) empirical.touched[touchedCount++] = s;
        empirical.slotMiss[s] *= 1 - (slotHit > 1 ? 1 : slotHit);
        empirical.slotTotalW[s] += slotHit;
      }

      if (colorU !== colorV) {
        const secIdx =
          colorU === 2 ? uIdx : (Math.floor(v / padCols) - 1) * cols + ((v % padCols) - 1);
        eff[secIdx] += effAtt;
        edges.push({ secIdx, maskU, u, slotHit, effAtt });
      }
    }
  }

  for (const edge of edges) {
    const targetHit = edge.slotHit * qNew;
    for (let bits = edge.maskU; bits; bits &= bits - 1) {
      const s = edge.u + neighborOffsets[31 - Math.clz32(bits & -bits)];
      const totalW = empirical.slotTotalW[s];
      if (totalW > 0) {
        yieldContrib[edge.secIdx] += (1 - empirical.slotMiss[s]) * (targetHit / totalW);
      }
    }
  }

  for (let k = 0; k < touchedCount; k++) {
    const s = empirical.touched[k];
    empirical.slotMiss[s] = 1;
    empirical.slotTotalW[s] = 0;
  }
  return { eff, yieldContrib };
}

// 每次候选评分扫描整张画布。大田按每个起点的候选数估算开销，
// 在由中心到边缘的序列上分层取样，两轮使用不同偏移，避免只调整中心。
export function sampleLargeGarden(
  indices: number[],
  area: number,
  trialsPerCell: number,
  pass: number,
): number[] {
  const limit = Math.max(1, Math.floor(800_000 / (area * trialsPerCell)));
  if (indices.length <= limit) return indices;
  const step = indices.length / limit;
  const offset = pass % 2 === 0 ? 0.25 : 0.75;
  return Array.from({ length: limit }, (_, i) => indices[Math.floor((i + offset) * step)]);
}
