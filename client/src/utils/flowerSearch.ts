import { exploreFlowerBatch, type ConsiderFlowerGrid } from './flowerAnneal';
import {
  exceedsStockYield, flowerCandidates, matchesFlowerInput, type FlowerCandidate, type FlowerMinimums,
} from './flowerCandidates';
import { searchFlowerExact, type FlowerExactCursor } from './flowerExact';
import {
  FlowerSearchInterrupted, flowerBudget, summarizeFlowerLayout,
  type SolveMultiRecipeParams as Params, type SolveMultiRecipeResult as Layout,
} from './flowerHybrid';
import { flowerPatterns } from './flowerPatterns';
import { repairFlowerBatch } from './flowerRepair';
import { polishFlowerLayout, refinePairs, solveFlowerPlan } from './flowerSolver';
import { DEFAULT_FLOWER_SECONDS, flowerInputKey } from './flowerTimeBudget';

export { inspectFlowerLayout } from './flowerSolver';
export type { FlowerCandidate, FlowerMinimums } from './flowerCandidates';

export interface FlowerProgress {
  rounds: number;
  phase: 'baseline' | 'exact' | 'search';
  proof: 'optimal' | 'infeasible' | null;
  feasible: boolean;
  baselineReady: boolean;
  timedOut: boolean;
  protection?: ReturnType<typeof flowerCandidates>['protection'];
}

/** 只保留一次同输入的断点。不保存可变网格、回调或时钟。 */
export interface FlowerResume {
  key: string;
  layoutKey: string;
  baseline: Layout;
  fork?: Layout;
  cursor?: FlowerExactCursor;
  rounds: number;
  nextSeed: number;
  repairRound?: number;
  patternIndex?: number;
  peak: number;
  ties?: Layout[];
  seeds: Layout[];
  // 只有尚未找到达标阵型时才保留独立对照路径与修复起点。
  alternate?: { best: Layout; peak: number; ties?: Layout[]; nextSeed: number; seeds: Layout[] };
  near?: { layout: Layout; missing: number }[];
}

// 精确搜索曾用当时的可行解剪枝。只有配套布局才能接续该栈。地形、亲本、
// 库存由 matchesFlowerInput 另行校验，此处用不可变的逐格编码，避免对象被原地改写。
function layoutKey(field: Layout) {
  return JSON.stringify([field.rows, field.cols, field.cells.map(cell => cell?.color)]);
}

export interface FlowerCheckpoint {
  layout: Layout;
  progress: FlowerProgress;
  resume?: FlowerResume;
}

interface SearchOptions {
  /** 跨线程绝对截止时间，单位与 Date.now() 一致。调用方可给本轮更短的时间片。 */
  deadline: number;
  quick?: Layout;
  minimums?: FlowerMinimums;
  resume?: FlowerResume;
  onProgress?: (progress: FlowerProgress) => void;
  onCheckpoint?: (checkpoint: FlowerCheckpoint) => void;
  /** 只交付经过复核的完整候选，普通工作台仅订阅阶段最佳。 */
  onCandidate?: (candidate: FlowerCandidate) => void;
}

// 在开放外沿加一行或一列，原阵得分不变。允许在新的长方形窗口重新安排余量。
function extend(field: Layout, limit: number, vertical: boolean): Layout {
  const rows = Math.min(limit, field.rows + Number(vertical));
  const cols = Math.min(limit, field.cols + Number(!vertical));
  if (rows < field.rows || cols < field.cols || rows * cols === field.cells.length) return field;
  const cells = Array.from({ length: rows * cols }, (_, i) => {
    const r = Math.floor(i / cols);
    const c = i % cols;
    return r < field.rows && c < field.cols ? field.cells[r * field.cols + c] : null;
  });
  return { ...field, rows, cols, cells, obstacles: Array<boolean>(rows * cols).fill(false) };
}

// 将时间上限换算成允许连续无改善的轮数。中等画布的单轮步数较少，给它更多重启机会。
// 不限空间和大田曾在上千轮后再次改善，用户主动延长时间时对这些输入放宽早停。
function stagnantRounds(area: number, unbounded: boolean, budgetMs: number) {
  const scale = Math.max(1, budgetMs / (DEFAULT_FLOWER_SECONDS * 1000));
  const rounds = area >= 100 && area <= 260 ? 192 : 96;
  return Math.ceil(rounds * (area >= 100 || unbounded ? scale ** 2 : scale));
}

/** QUICK 仅用于重建完整 DEEP 保护条件，initial 是本次点击前必须能恢复的方案。 */
export function searchFlowerPlan(input: Params, initial: Layout, options: SearchOptions): FlowerCheckpoint {
  const params = flowerBudget(input);
  const key = flowerInputKey(input, options.minimums);
  const saved = options.resume?.key === key && options.resume.layoutKey === layoutKey(initial)
    ? options.resume : undefined;
  const start = Date.now();
  const reserve = Math.min(50, Math.max(1, (options.deadline - start) * 0.04));
  const end = options.deadline - reserve;
  const progress: FlowerProgress = {
    rounds: saved?.rounds ?? 0, phase: 'baseline', proof: null,
    feasible: false, baselineReady: false, timedOut: false,
  };
  let lastReport = start;
  let report = () => options.onProgress?.({ ...progress });
  const stop = () => {
    const now = Date.now();
    if (now >= end) return true;
    if (now - lastReport >= 175) {
      lastReport = now;
      report();
    }
    return false;
  };
  report();
  const timeout = () => ({ layout: initial, progress: { ...progress, timedOut: true }, resume: saved });
  // 接口调用者可能同时提交缺亲本配方和对应下限。过滤配方不能静默放宽请求。
  let missingParent = false;
  for (const [color, floor] of Object.entries(options.minimums ?? {})) {
    if (floor === undefined || floor === 0) continue;
    if (!Number.isFinite(floor) || floor < 0 || !input.recipes.some(r => r.result === color)) {
      throw new RangeError('Invalid flower yield minimum or target');
    }
    if (!params.recipes.some(r => r.result === color)) missingParent = true;
  }
  if (missingParent) return { layout: initial, progress: { ...progress, proof: 'infeasible' } };
  if (params.insufficient || !params.recipes.length) return { layout: initial, progress };
  if (stop()) return timeout();
  // 复用接口也必须绑定原始地形和库存，不能在旧画布上给新问题出具证明。
  if (!matchesFlowerInput(params, initial) ||
      (options.quick && options.quick !== initial && !matchesFlowerInput(params, options.quick)) ||
      (saved && !matchesFlowerInput(params, saved.baseline))) {
    throw new RangeError('Flower layout does not match the requested terrain or inventory');
  }

  let fork = saved?.fork;
  let upper = Infinity;
  let baseline: Layout;
  try {
    baseline = saved?.baseline ?? solveFlowerPlan(params, 'deep', options.quick ?? initial, {
      stop, onFork: layout => { fork = layout; }, onEnumerated: value => { upper = value; },
    });
  } catch (error) {
    if (error instanceof FlowerSearchInterrupted) return timeout();
    throw error;
  }
  if (stop()) return timeout();

  const pool = flowerCandidates(
    params, baseline, initial, options.minimums ?? {}, options.onCandidate, saved?.peak, saved?.ties,
  );
  const seeds = saved?.seeds.slice() ?? [];
  const remember = (seeds: Layout[], layout: Layout) => {
    seeds.push(layout);
    if (seeds.length > 5) seeds.shift();
  };
  let cursor = saved?.cursor;
  let nextSeed = saved?.nextSeed ?? 0;
  let repairRound = saved?.repairRound ?? 0;
  let patternIndex = saved?.patternIndex ?? 0;
  const near = saved?.near?.slice() ?? [];
  const otherSeeds = saved?.alternate?.seeds.slice() ?? [];
  let otherSeed = saved?.alternate?.nextSeed ?? 0;
  // 对照路径只去掉用户期望下限，保留 DEEP 的全部保护条件。不能让其未达标
  // 的改进直接发布，也不能让正式池拒收的试探改变这条路径的回火与续算起点。
  const alternate = pool.minTotal && !pool.best ? flowerCandidates(
    params, baseline, saved?.alternate?.best ?? initial, {}, undefined,
    saved?.alternate?.peak, saved?.alternate?.ties,
  ) : undefined;
  progress.baselineReady = true;
  progress.protection = pool.protection;
  progress.phase = params.spaceMode === 'custom' && !nextSeed ? 'exact' : 'search';
  const snapshot = (): FlowerCheckpoint => ({
    layout: pool.best?.layout ?? initial,
    progress: { ...progress, feasible: !!pool.best },
    resume: progress.proof ? undefined : {
      key, layoutKey: layoutKey(pool.best?.layout ?? initial), baseline, fork,
      rounds: progress.rounds, nextSeed, repairRound, patternIndex, peak: pool.peak, ties: pool.ties, seeds: seeds.slice(),
      cursor: cursor && { depth: cursor.depth, choices: cursor.choices.slice() },
      near: !pool.best && near.length ? near.slice() : undefined,
      alternate: !pool.best && alternate?.best ? {
        best: alternate.best.layout, peak: alternate.peak, ties: alternate.ties,
        nextSeed: otherSeed, seeds: otherSeeds.slice(),
      } : undefined,
    },
  });
  let published: FlowerCandidate | undefined | null = null;
  let lastCheckpoint = start;
  report = () => {
    // 即使最佳布局不变，完成消息也可能迟到。定期保存同一时点的布局和游标。
    if (pool.best !== published || lastReport - lastCheckpoint >= 500) {
      published = pool.best;
      lastCheckpoint = lastReport;
      options.onCheckpoint?.(snapshot());
    } else options.onProgress?.({ ...progress, feasible: !!pool.best });
  };
  report();

  if (!pool.best && exceedsStockYield(params, pool.minTotal)) {
    progress.proof = 'infeasible';
    return snapshot();
  }

  if (progress.phase === 'exact') {
    const terrain = { ...params, rows: baseline.rows, cols: baseline.cols, obstacles: baseline.obstacles };
    // 旧枚举的无约束上界仅在已达到时足以证明，否则按现在的保护条件重新定界。
    const exact = pool.lowerBound() >= upper - 1e-10 ? { status: 'complete' as const } :
      searchFlowerExact(terrain, {
        resume: cursor, stop, consider: pool.considerGrid(baseline), lowerBound: pool.lowerBound,
        minimumYield: pool.minTotal, maxByproduct: pool.maxByproduct,
        minChecks: pool.minChecks, minimums: pool.floors,
        onCursor: value => { cursor = value; },
        warmStart: () => {
          for (let round = 0; round < 3 && !pool.best && !stop(); round++) {
            exploreFlowerBatch(params, baseline, {
              round, stop, consider: pool.considerGrid(baseline), maxByproduct: pool.maxByproduct,
              minChecks: pool.minChecks, minimums: options.minimums,
            });
          }
          if (pool.best) report();
        },
      });
    if (exact.status === 'complete') {
      progress.proof = pool.best ? 'optimal' : 'infeasible';
      return snapshot();
    }
    if (exact.status === 'interrupted') {
      cursor = exact.cursor;
      progress.timedOut = true;
      return snapshot();
    }
    progress.phase = 'search';
    report();
  }

  const considerStart = (layout: Layout, rememberSeed: boolean) => {
    const checked = pool.verify(layout);
    if (checked) {
      pool.save(checked);
      if (rememberSeed) remember(seeds, checked.layout);
    } else if (alternate) {
      const candidate = alternate.verify(layout);
      if (candidate) {
        alternate.save(candidate);
        if (rememberSeed) remember(otherSeeds, candidate.layout);
      }
    }
  };
  if (fork && !stop()) {
    const start = fork;
    fork = undefined;
    considerStart(polishFlowerLayout(params, start, stop), true);
  }

  if (params.spaceMode === 'unbounded' && !nextSeed && !stop()) {
    // 固定构造起点，短时间片内已复核的条带在续算时不再重复评分。
    let index = 0;
    for (const pattern of flowerPatterns(params, baseline, pool.maxSide)) {
      if (index++ < patternIndex) continue;
      if (stop()) break;
      considerStart(pattern, false);
      patternIndex = index;
    }
    report();
  }

  // 固定输入下按轮次决定起点。时间上限只影响搜索深度，不改变前面批次的顺序。
  const patience = stagnantRounds(baseline.cells.length, params.spaceMode === 'unbounded', options.deadline - start);
  let lastImprovement = progress.rounds;
  while (!stop()) {
    const before = pool.best;
    // 混种尚无达标阵时，交替从 DEEP 和预览修复缺口。前期与原搜索交错，
    // 后续降低频率，确保仍能沿无下限的独立路径寻找候选。
    if (!before && alternate && pool.minChecks.length > 1 &&
        repairRound < (nextSeed < 6 ? 2 * (nextSeed + 1) : 12 + Math.floor((nextSeed - 6) / 4))) {
      const round = repairRound++;
      if (!repairFlowerBatch(params, round % 2 ? options.quick ?? initial : baseline, { round, stop, pool })) break;
      progress.rounds++;
      if (pool.best) {
        lastImprovement = progress.rounds;
        report();
      }
      continue;
    }
    const compare = !before && alternate && otherSeed < nextSeed;
    const path = compare ? alternate : pool;
    // 对照阵总分更高也可能未达到逐色下限。两池独立筛选每次试探，
    // 只将正在搜索的路径的决定交还给退火和双格精修。
    const considerGrid = (layout: Layout): ConsiderFlowerGrid => {
      const constrained = pool.considerGrid(layout);
      if (!compare) return constrained;
      const unconstrained = path.considerGrid(layout);
      return (grid, score, checks, expected) => {
        constrained(grid, score, checks, expected);
        return unconstrained(grid, score);
      };
    };
    const starts = compare ? otherSeeds : seeds;
    // 时间片可能短于一轮。已试探的种子不再重播，界面只累计完整轮数。
    const round = compare ? otherSeed++ : nextSeed++;
    const previous = path.best;
    let field = previous?.layout ?? baseline;
    if (round % 3 === 2) field = baseline;
    if (starts.length && round % 5 === 3) field = starts[Math.floor(round / 5) % starts.length];
    if (!compare && !before && near.length && round % 3 === 1) {
      field = near[Math.floor(round / 3) % near.length].layout;
    }
    if (params.spaceMode === 'unbounded' && round % 8 === 1) {
      field = extend(field, pool.maxSide, round % 16 === 1);
    }
    const complete = exploreFlowerBatch(params, field, {
      round, stop, consider: considerGrid(field), maxByproduct: path.maxByproduct,
      minChecks: path.minChecks, minimums: compare ? undefined : options.minimums,
      observeFloors: compare ? pool.floors : undefined,
      onNear: compare || before ? undefined : (grid, missing) => {
        if (pool.best || near.some(seed => Math.abs(seed.missing - missing) < 1e-10)) return;
        const cells = Array.from(grid, v => v > 0 ? { family: params.family, color: field.parentColors[v - 1] } : null);
        near.push({ layout: { ...field, cells, ...summarizeFlowerLayout(params, cells) }, missing });
        near.sort((a, b) => a.missing - b.missing);
        if (near.length > 3) near.pop();
      },
    });
    if (!complete) break;
    progress.rounds++;
    if (path.best && path.best !== previous) {
      const improved = path.best.layout;
      if (!stop()) refinePairs(params, improved, considerGrid(improved), stop, pool.minTotal > 0);
      remember(starts, path.best.layout);
    }
    if (pool.best !== before) lastImprovement = progress.rounds;
    // 尚无可行解时保留整个时间片。已达标时只在连续多轮无改善后提前结束。
    if (pool.best && progress.rounds - lastImprovement >= patience) break;
  }
  progress.timedOut = stop();
  return snapshot();
}
