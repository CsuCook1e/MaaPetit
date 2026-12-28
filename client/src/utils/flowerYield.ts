/**
 * 花卉杂交次日目标产量概率分布引擎。
 *
 * 支持三套判定模型：
 * 1. M3（实测默认 · 发起花锁定，来源：kazari-qwp/petit-planet-flower-breeding 2026-12-26/27，171 块田 / 890 株子代）：
 *    - 全部成熟花株按均匀随机顺序依次行动，每株至多主动发起 1 次；
 *    - 周围无有效出苗空位（正交 4 格优先，全堵时兜底斜角 4 格）则跳过发起且不锁定（仍可被邻株选中）；
 *    - 发起花在周围 8 格未锁定的同花系邻株中均匀随机选 1 株（含无配方的同花系邻株）；
 *    - 配方无效或判定未成功时仅锁定发起花，被选对象仍可继续参与；成功后锁定双方并在发起花空位落苗；
 *    - 成功落苗后以 q_new ≈ 28.09% 产出配方新色、以 1 - q_new ≈ 71.91% 等概率复制双亲之一。
 * 2. M1（候选对照 · 双亲锁定）：
 *    - 同 M3 的随机顺位与同花系随机选邻，但配方无效或判定未成功时同时锁定双方（与 M3 仍待 #12 对照实验区分）。
 */

export type BreedingModel = 'm3' | 'm1';

export const DEFAULT_BREEDING_MODEL: BreedingModel = 'm3';

/**
 * 2026-12-26/27 社区 171 块田 / 890 株子代实测拟合中，单次成功出苗产出新色的占比（其余 71.91% 为双亲各半复制）。
 */
export const EMPIRICAL_NEW_COLOR_SHARE = 0.280876;

/**
 * 2026-12-25 历史逐邻拟合口径（满 4 访客浇水单邻参考：约 2.13% 新色 / 5.28% 复制 / 92.59% 未成功）。
 */
export const EMPIRICAL_HISTORICAL_PER_NEIGHBOR = {
  newColorRate: 0.0213,
  cloneRate: 0.0528,
  missRate: 0.9259,
} as const;

/**
 * 各模型在 0 额外浇水下的默认基础参考率（百分比）：
 * - M3：28% × 1.45（4 访客满浇 +45%）= 40.6%（精确对应 12-26 拟合均值 40.6%，95% CI 37.9%–43.3%）
 * - M1：41.7% × 1.45 ≈ 60.5%（对应 12-26 拟合均值 60.4%，95% CI 57.3%–63.5%）
 */
export const MODEL_DEFAULT_BASE_RATE_PCT: Record<BreedingModel, number> = {
  m3: 28,
  m1: 41.7,
};

export type QualityGradeName = 'common' | 'blue' | 'purple' | 'gold';
export const QUALITY_GRADE_NAMES: readonly QualityGradeName[] = ['common', 'blue', 'purple', 'gold'];

export interface QualityYieldBreakdown {
  grade: QualityGradeName;
  expectedTarget: number;
  expectedByproduct: number;
  expectedClone: number;
  expectedTotal: number;
  /** 本花田该品质全部子代（新色 + 副产物 + 亲本复制）的株数分布 PMF。 */
  pmfTotal: number[];
  /** 每个总株数 n 对应的目标新色质量 E[T_g · 1_{N_g = n}]，用于共享日限额精确折算。 */
  targetMassByTotal: number[];
}

export type YieldEstimationMethod = 'exact' | 'monte_carlo';

export interface YieldDistributionResult {
  expectedTargetYield: number;
  atLeastOneProb: number;
  maxPossibleYield: number;
  activeTargetSpawnSlots: number;
  estimationMethod: YieldEstimationMethod;
  sampleCount?: number;
  pmf: number[];
  perTargetExpected: number[];
}

export interface YieldDistributionOptions {
  /** 确定性蒙特卡洛抽样种子（仅在大阵型回退抽样时使用）。 */
  seed?: number;
  /** 确定性蒙特卡洛抽样次数（默认 4096）。 */
  sampleCount?: number;
}

export const DEFAULT_YIELD_SEED = 0x517cc1b7;
export const DEFAULT_YIELD_SAMPLE_COUNT = 4096;

/** 确定性 xorshift32 伪随机数生成器。 */
function createSeededRng(seed: number): () => number {
  let state = (seed | 0) || 0x6d2b79f5;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

function convolvePmf(a: Float64Array, b: Float64Array): Float64Array {
  const out = new Float64Array(a.length + b.length - 1);
  for (let i = 0; i < a.length; i++) {
    const ai = a[i];
    if (ai === 0) continue;
    for (let j = 0; j < b.length; j++) {
      const bj = b[j];
      if (bj === 0) continue;
      out[i + j] += ai * bj;
    }
  }
  return out;
}

function normalizePmf(pmf: Float64Array): Float64Array {
  let sum = 0;
  for (let i = 0; i < pmf.length; i++) {
    if (pmf[i] < 0) pmf[i] = 0;
    sum += pmf[i];
  }
  if (sum > 0 && Math.abs(sum - 1) > 1e-15) {
    for (let i = 0; i < pmf.length; i++) pmf[i] /= sum;
  } else if (sum === 0 && pmf.length > 0) {
    pmf[0] = 1;
  }
  return pmf;
}

export interface EmpiricalNeighborEdge {
  /** 同花系八邻域中该邻株在 plants 数组中的下标。 */
  neighborIdx: number;
  /** 0 = 无配方同花系邻株（仍会被随机抽中），1 = 目标配方，2 = 副产物配方。 */
  recipeKind: 0 | 1 | 2;
  /** 当 recipeKind === 1 时对应目标花色下标，否则为 -1。 */
  targetIdx: number;
  /** 当 recipeKind !== 0 时对应杂交新色子代的品质档位（0=白 1=蓝 2=紫 3=金）。 */
  resultQuality: 0 | 1 | 2 | 3;
}

export interface EmpiricalPlantInput {
  /** 本亲本自身品质档位（用于亲本复制子代计入对应品质每日上限）。 */
  quality: 0 | 1 | 2 | 3;
  /** 初始空闲的正交四向出苗空位编号（长度 0..4）。 */
  orthoSlots: number[];
  /** 初始空闲的斜角四向出苗空位编号（仅四向全满时兜底使用，长度 0..4）。 */
  diagSlots: number[];
  /** 周围八格中全部同花系已种植邻株（含无配方邻株）。 */
  neighbors: EmpiricalNeighborEdge[];
}

export interface EmpiricalYieldDistributionResult extends YieldDistributionResult {
  effectiveTargetAttempts: number;
  expectedByproductYield: number;
  expectedCloneYield: number;
  expectedTotalOffspring: number;
  byQuality: QualityYieldBreakdown[];
}

function emptyQualityBreakdowns(): QualityYieldBreakdown[] {
  return QUALITY_GRADE_NAMES.map((grade) => ({
    grade,
    expectedTarget: 0,
    expectedByproduct: 0,
    expectedClone: 0,
    expectedTotal: 0,
    pmfTotal: [1],
    targetMassByTotal: [0],
  }));
}

function trimTrailingZeros(arr: number[]): number[] {
  let end = arr.length;
  while (end > 1 && arr[end - 1] === 0) end--;
  return arr.slice(0, end);
}

function convolveQualityJoint(
  probA: number[],
  massA: number[],
  p1: number,
  t1: number,
): { prob: number[]; mass: number[] } {
  if (p1 <= 0) return { prob: probA, mass: massA };
  const p0 = 1 - p1;
  const nextProb = new Array<number>(probA.length + 1).fill(0);
  const nextMass = new Array<number>(massA.length + 1).fill(0);
  for (let i = 0; i < probA.length; i++) {
    nextProb[i] += probA[i] * p0;
    nextProb[i + 1] += probA[i] * p1;
    nextMass[i] += massA[i] * p0;
    nextMass[i + 1] += massA[i] * p1 + probA[i] * t1;
  }
  return { prob: nextProb, mass: nextMass };
}

/**
 * 独立 1+1 配对（所有同花系连通分量大小 <= 2 且活跃对之间不共享潜在出苗空位）时的精确解析求解。
 * 在 M1 与 M3 下，孤立 1+1 配对当天均严格至多触发 1 次有效尝试（先手失败锁定自身后，后手无未锁邻株），
 * 因而精确解析分布完全一致且零抽样误差。
 */
function trySolveExactIsolatedPairs(
  plants: ReadonlyArray<EmpiricalPlantInput>,
  targetCount: number,
  pSpawn: number,
  qNew: number,
): EmpiricalYieldDistributionResult | null {
  const m = plants.length;
  for (let i = 0; i < m; i++) {
    if (plants[i].neighbors.length > 1) return null;
  }

  const usedSlots = new Set<number>();
  const activePairs: Array<{ u: number; v: number; edge: EmpiricalNeighborEdge }> = [];
  for (let u = 0; u < m; u++) {
    const pl = plants[u];
    if (pl.neighbors.length !== 1) continue;
    const edge = pl.neighbors[0];
    const v = edge.neighborIdx;
    if (u >= v) continue;
    if (edge.recipeKind === 0) continue;
    const plV = plants[v];
    const uSlots = pl.orthoSlots.length > 0 ? pl.orthoSlots : pl.diagSlots;
    const vSlots = plV.orthoSlots.length > 0 ? plV.orthoSlots : plV.diagSlots;
    if (uSlots.length === 0 && vSlots.length === 0) continue;

    // 检查本对的潜在出苗空位是否与其他活跃对重叠；若重叠则走完整顺序模拟处理动态占格。
    const pairSlots = new Set<number>();
    for (const s of uSlots) pairSlots.add(s);
    for (const s of vSlots) pairSlots.add(s);
    for (const s of pairSlots) {
      if (usedSlots.has(s)) return null;
    }
    for (const s of pairSlots) usedSlots.add(s);
    activePairs.push({ u, v, edge });
  }

  const perTargetExpected = new Array<number>(targetCount).fill(0);
  let targetPmf = Float64Array.from([1]);
  let expectedTargetYield = 0;
  let expectedByproductYield = 0;
  let expectedCloneYield = 0;
  let effectiveTargetAttempts = 0;

  const qProb: number[][] = [[1], [1], [1], [1]];
  const qMass: number[][] = [[0], [0], [0], [0]];
  const qExpTarget = [0, 0, 0, 0];
  const qExpByproduct = [0, 0, 0, 0];
  const qExpClone = [0, 0, 0, 0];

  const pNew = pSpawn * qNew;
  const pCloneHalf = pSpawn * (1 - qNew) * 0.5;

  for (const { u, v, edge } of activePairs) {
    const qU = plants[u].quality;
    const qV = plants[v].quality;
    const rq = edge.resultQuality;

    expectedCloneYield += pSpawn * (1 - qNew);
    qExpClone[qU] += pCloneHalf;
    qExpClone[qV] += pCloneHalf;

    if (edge.recipeKind === 1) {
      effectiveTargetAttempts += 1;
      expectedTargetYield += pNew;
      if (edge.targetIdx >= 0 && edge.targetIdx < targetCount) {
        perTargetExpected[edge.targetIdx] += pNew;
      }
      qExpTarget[rq] += pNew;
      targetPmf = convolvePmf(targetPmf, Float64Array.from([1 - pNew, pNew]));
    } else {
      expectedByproductYield += pNew;
      qExpByproduct[rq] += pNew;
    }

    for (let g = 0; g < 4; g++) {
      const pTotalG =
        (rq === g ? pNew : 0) + (qU === g ? pCloneHalf : 0) + (qV === g ? pCloneHalf : 0);
      const pTargetG = edge.recipeKind === 1 && rq === g ? pNew : 0;
      if (pTotalG > 0) {
        const next = convolveQualityJoint(qProb[g], qMass[g], pTotalG, pTargetG);
        qProb[g] = next.prob;
        qMass[g] = next.mass;
      }
    }
  }

  targetPmf = normalizePmf(targetPmf);
  const trimmedPmf = trimTrailingZeros(Array.from(targetPmf));
  const atLeastOneProb = trimmedPmf.length > 1 ? Math.max(0, Math.min(1, 1 - trimmedPmf[0])) : 0;

  const byQuality: QualityYieldBreakdown[] = QUALITY_GRADE_NAMES.map((grade, g) => {
    const pmfTotal = trimTrailingZeros(qProb[g]);
    const targetMassByTotal = qMass[g].slice(0, pmfTotal.length);
    return {
      grade,
      expectedTarget: qExpTarget[g],
      expectedByproduct: qExpByproduct[g],
      expectedClone: qExpClone[g],
      expectedTotal: qExpTarget[g] + qExpByproduct[g] + qExpClone[g],
      pmfTotal,
      targetMassByTotal,
    };
  });

  return {
    expectedTargetYield,
    atLeastOneProb,
    maxPossibleYield: Math.max(0, trimmedPmf.length - 1),
    activeTargetSpawnSlots: usedSlots.size,
    estimationMethod: 'exact',
    pmf: trimmedPmf,
    perTargetExpected,
    effectiveTargetAttempts,
    expectedByproductYield,
    expectedCloneYield,
    expectedTotalOffspring: expectedTargetYield + expectedByproductYield + expectedCloneYield,
    byQuality,
  };
}

/**
 * 基于社区实测逐株选邻锁定模型（M3 发起花锁定 / M1 双亲锁定）计算次日目标产量、亲本复制与分品质分布。
 * 保留八方向同花系配对（含无效配方同种邻株抢占机会）与四向优先 / 斜角兜底出苗及动态占格规则。
 */
export function computeEmpiricalYieldDistribution(
  plants: ReadonlyArray<EmpiricalPlantInput>,
  totalSlots: number,
  targetCount: number,
  model: 'm3' | 'm1',
  effectiveSpawnRate: number,
  options: YieldDistributionOptions & { newColorShare?: number } = {},
): EmpiricalYieldDistributionResult {
  const pSpawn = Math.max(0, Math.min(1, effectiveSpawnRate));
  const qNew = Math.max(0, Math.min(1, options.newColorShare ?? EMPIRICAL_NEW_COLOR_SHARE));
  const perTargetExpected = new Array<number>(targetCount).fill(0);
  const m = plants.length;

  if (m < 2 || totalSlots <= 0 || pSpawn <= 0) {
    return {
      expectedTargetYield: 0,
      atLeastOneProb: 0,
      maxPossibleYield: 0,
      activeTargetSpawnSlots: 0,
      estimationMethod: 'exact',
      pmf: [1],
      perTargetExpected,
      effectiveTargetAttempts: 0,
      expectedByproductYield: 0,
      expectedCloneYield: 0,
      expectedTotalOffspring: 0,
      byQuality: emptyQualityBreakdowns(),
    };
  }

  const exact = trySolveExactIsolatedPairs(plants, targetCount, pSpawn, qNew);
  if (exact) return exact;

  // 压平结构为连续类型化数组，消除每轮模拟中的对象分配。
  const plantQuality = new Uint8Array(m);
  const orthoStart = new Int32Array(m + 1);
  const diagStart = new Int32Array(m + 1);
  const nbrStart = new Int32Array(m + 1);
  let orthoTotal = 0;
  let diagTotal = 0;
  let nbrTotal = 0;
  for (let i = 0; i < m; i++) {
    plantQuality[i] = plants[i].quality;
    orthoStart[i] = orthoTotal;
    orthoTotal += plants[i].orthoSlots.length;
    diagStart[i] = diagTotal;
    diagTotal += plants[i].diagSlots.length;
    nbrStart[i] = nbrTotal;
    nbrTotal += plants[i].neighbors.length;
  }
  orthoStart[m] = orthoTotal;
  diagStart[m] = diagTotal;
  nbrStart[m] = nbrTotal;

  const orthoData = new Int32Array(orthoTotal);
  const diagData = new Int32Array(diagTotal);
  const nbrPlant = new Int32Array(nbrTotal);
  const nbrKind = new Uint8Array(nbrTotal);
  const nbrTarget = new Int32Array(nbrTotal);
  const nbrResQuality = new Uint8Array(nbrTotal);

  let oPos = 0;
  let dPos = 0;
  let nPos = 0;
  const targetReachableSlots = new Uint8Array(totalSlots);
  for (let i = 0; i < m; i++) {
    const pl = plants[i];
    for (const s of pl.orthoSlots) orthoData[oPos++] = s;
    for (const s of pl.diagSlots) diagData[dPos++] = s;
    let hasTargetNbr = false;
    for (const e of pl.neighbors) {
      nbrPlant[nPos] = e.neighborIdx;
      nbrKind[nPos] = e.recipeKind;
      nbrTarget[nPos] = e.targetIdx;
      nbrResQuality[nPos] = e.resultQuality;
      if (e.recipeKind === 1) hasTargetNbr = true;
      nPos++;
    }
    if (hasTargetNbr) {
      for (const s of pl.orthoSlots) targetReachableSlots[s] = 1;
      for (const s of pl.diagSlots) targetReachableSlots[s] = 1;
    }
  }

  let activeTargetSpawnSlots = 0;
  for (let s = 0; s < totalSlots; s++) {
    if (targetReachableSlots[s]) activeTargetSpawnSlots++;
  }

  const maxSpawns = Math.min(Math.floor(m / 2), totalSlots);
  const sampleCount = Math.max(
    256,
    Math.min(65536, Math.trunc(options.sampleCount ?? DEFAULT_YIELD_SAMPLE_COUNT)),
  );
  const seed = options.seed ?? DEFAULT_YIELD_SEED;
  const rand = createSeededRng(seed);
  const lockPartnerOnFail = model === 'm1';

  const order = new Int32Array(m);
  for (let i = 0; i < m; i++) order[i] = i;
  const locked = new Uint8Array(m);
  const slotOccupied = new Uint8Array(totalSlots);
  const touchedSlots = new Int32Array(maxSpawns + 1);
  const availSlots = new Int32Array(4);
  const availEdges = new Int32Array(8);

  const pmfCounts = new Float64Array(maxSpawns + 1);
  const perTargetSum = new Float64Array(targetCount);
  const qPmfCounts = Array.from({ length: 4 }, () => new Float64Array(maxSpawns + 1));
  const qTargetMassCounts = Array.from({ length: 4 }, () => new Float64Array(maxSpawns + 1));
  const qTargetSum = new Float64Array(4);
  const qByproductSum = new Float64Array(4);
  const qCloneSum = new Float64Array(4);
  const trialQTot = new Int32Array(4);
  const trialQTgt = new Int32Array(4);

  let sumTarget = 0;
  let sumByproduct = 0;
  let sumClone = 0;
  let sumTargetAttempts = 0;

  for (let trial = 0; trial < sampleCount; trial++) {
    // Fisher-Yates 均匀随机排列亲本行动顺序
    for (let i = m - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = order[i];
      order[i] = order[j];
      order[j] = tmp;
    }

    locked.fill(0);
    let touchedLen = 0;
    let trialTarget = 0;
    trialQTot[0] = trialQTot[1] = trialQTot[2] = trialQTot[3] = 0;
    trialQTgt[0] = trialQTgt[1] = trialQTgt[2] = trialQTgt[3] = 0;

    for (let k = 0; k < m; k++) {
      const u = order[k];
      if (locked[u]) continue;

      // 四向正交空位优先；正交全被占用/遮挡时兜底检查斜角空位
      let slotCount = 0;
      const os = orthoStart[u];
      const oe = orthoStart[u + 1];
      for (let p = os; p < oe; p++) {
        const s = orthoData[p];
        if (!slotOccupied[s]) availSlots[slotCount++] = s;
      }
      if (slotCount === 0) {
        const ds = diagStart[u];
        const de = diagStart[u + 1];
        for (let p = ds; p < de; p++) {
          const s = diagData[p];
          if (!slotOccupied[s]) availSlots[slotCount++] = s;
        }
      }
      // 无有效空位则跳过发起，不锁定本株（仍可作为邻株的配对对象）
      if (slotCount === 0) continue;

      // 收集周围 8 格全部未锁定的同花系邻株（含无效配方邻株）
      let edgeCount = 0;
      const ns = nbrStart[u];
      const ne = nbrStart[u + 1];
      for (let e = ns; e < ne; e++) {
        if (!locked[nbrPlant[e]]) availEdges[edgeCount++] = e;
      }
      if (edgeCount === 0) continue;

      const chosenEdge = availEdges[Math.floor(rand() * edgeCount)];
      const v = nbrPlant[chosenEdge];
      const kind = nbrKind[chosenEdge];

      if (kind === 0) {
        locked[u] = 1;
        if (lockPartnerOnFail) locked[v] = 1;
        continue;
      }

      if (kind === 1) sumTargetAttempts++;

      if (rand() < pSpawn) {
        locked[u] = 1;
        locked[v] = 1;
        const chosenSlot = availSlots[Math.floor(rand() * slotCount)];
        slotOccupied[chosenSlot] = 1;
        touchedSlots[touchedLen++] = chosenSlot;

        if (rand() < qNew) {
          const rq = nbrResQuality[chosenEdge];
          trialQTot[rq]++;
          if (kind === 1) {
            trialTarget++;
            sumTarget++;
            const tIdx = nbrTarget[chosenEdge];
            if (tIdx >= 0 && tIdx < targetCount) perTargetSum[tIdx]++;
            trialQTgt[rq]++;
            qTargetSum[rq]++;
          } else {
            sumByproduct++;
            qByproductSum[rq]++;
          }
        } else {
          const cq = rand() < 0.5 ? plantQuality[u] : plantQuality[v];
          trialQTot[cq]++;
          sumClone++;
          qCloneSum[cq]++;
        }
      } else {
        locked[u] = 1;
        if (lockPartnerOnFail) locked[v] = 1;
      }
    }

    pmfCounts[trialTarget]++;
    for (let g = 0; g < 4; g++) {
      const nG = trialQTot[g];
      qPmfCounts[g][nG]++;
      qTargetMassCounts[g][nG] += trialQTgt[g];
    }

    for (let t = 0; t < touchedLen; t++) {
      slotOccupied[touchedSlots[t]] = 0;
    }
  }

  const invSamples = 1 / sampleCount;
  const rawPmf = new Array<number>(maxSpawns + 1);
  for (let k = 0; k <= maxSpawns; k++) rawPmf[k] = pmfCounts[k] * invSamples;
  const pmf = trimTrailingZeros(rawPmf);

  for (let t = 0; t < targetCount; t++) {
    perTargetExpected[t] = perTargetSum[t] * invSamples;
  }

  const expectedTargetYield = sumTarget * invSamples;
  const expectedByproductYield = sumByproduct * invSamples;
  const expectedCloneYield = sumClone * invSamples;
  const expectedTotalOffspring = expectedTargetYield + expectedByproductYield + expectedCloneYield;
  const effectiveTargetAttempts = sumTargetAttempts * invSamples;
  const atLeastOneProb = pmf.length > 1 ? Math.max(0, Math.min(1, 1 - pmf[0])) : 0;

  const byQuality: QualityYieldBreakdown[] = QUALITY_GRADE_NAMES.map((grade, g) => {
    const qPmfRaw = new Array<number>(maxSpawns + 1);
    const qMassRaw = new Array<number>(maxSpawns + 1);
    for (let k = 0; k <= maxSpawns; k++) {
      qPmfRaw[k] = qPmfCounts[g][k] * invSamples;
      qMassRaw[k] = qTargetMassCounts[g][k] * invSamples;
    }
    const pmfTotal = trimTrailingZeros(qPmfRaw);
    const targetMassByTotal = qMassRaw.slice(0, pmfTotal.length);
    const expT = qTargetSum[g] * invSamples;
    const expB = qByproductSum[g] * invSamples;
    const expC = qCloneSum[g] * invSamples;
    return {
      grade,
      expectedTarget: expT,
      expectedByproduct: expB,
      expectedClone: expC,
      expectedTotal: expT + expB + expC,
      pmfTotal,
      targetMassByTotal,
    };
  });

  return {
    expectedTargetYield,
    atLeastOneProb,
    maxPossibleYield: Math.max(0, pmf.length - 1),
    activeTargetSpawnSlots,
    estimationMethod: 'monte_carlo',
    sampleCount,
    pmf,
    perTargetExpected,
    effectiveTargetAttempts,
    expectedByproductYield,
    expectedCloneYield,
    expectedTotalOffspring,
    byQuality,
  };
}
