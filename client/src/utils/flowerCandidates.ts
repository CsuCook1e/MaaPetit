import type { ConsiderFlowerGrid } from './flowerAnneal';
import {
  createFastMultiEvalContext,
  CUSTOM_GARDEN_MAX_SIZE,
  EMPIRICAL_NEW_COLOR_SHARE,
  EXPANDED_SEARCH_SIDE,
  fastEvaluateMultiGrid,
  getMultiRecipeTopology,
  isBetterScore,
  MAX_PLACEMENT_SIDE,
  summarizeFlowerLayout,
  type CandidateScore,
  type FlowerColorId,
  type SolveMultiRecipeParams as Params,
  type SolveMultiRecipeResult as Layout,
} from './flowerHybrid';
import { inspectFlowerLayout, preservesLayout } from './flowerSolver';

export type FlowerMinimums = Partial<Record<FlowerColorId, number>>;
export type FlowerCandidate = ReturnType<typeof inspectFlowerLayout> & { layout: Layout };

const TIE = 1e-6;
const ROUNDING = 1e-10;

export function matchesFlowerTerrain(params: Params, field: Layout) {
  const { rows, cols, cells, obstacles, boundaryMode } = field;
  if (cells.length !== rows * cols || obstacles.length !== cells.length) return false;
  if (params.spaceMode === 'unbounded') {
    return Math.max(rows, cols) <= EXPANDED_SEARCH_SIDE && boundaryMode === 'open_grass' && !obstacles.some(Boolean);
  }
  const side = (n: number) => Math.max(3, Math.min(CUSTOM_GARDEN_MAX_SIZE, n));
  return rows === side(params.rows) && cols === side(params.cols) && boundaryMode === params.boundaryMode &&
    obstacles.every((v, i) => v === !!params.obstacles?.[i]);
}

// 旧 QUICK 的剩余库存也会参与退火。输入地形相同但库存或配方不同时不能沿用。
export function matchesFlowerInput(params: Params, field: Layout) {
  if (!matchesFlowerTerrain(params, field)) return false;
  const stock = summarizeFlowerLayout(params, field.cells);
  return stock.totalUnused >= 0 && stock.totalUnused === field.totalUnused && stock.totalUsed === field.totalUsed &&
    stock.parentColors.length === field.parentColors.length &&
    stock.parentColors.every((color, i) => field.parentColors[i] === color && stock.unusedByColor[color]! >= 0 &&
      field.unusedByColor[color] === stock.unusedByColor[color] && field.usedByColor[color] === stock.usedByColor[color]) &&
    field.cells.every((cell, i) => !cell || (!field.obstacles[i] && cell.family === params.family &&
      stock.parentColors.includes(cell.color)));
}

// 不依赖搜索窗口的必要条件。
// - M1/M3 实测模型：每株每日至多成功配对 1 次，且目标新色占比为 EMPIRICAL_NEW_COLOR_SHARE。
export function exceedsStockYield(params: Params, minimum: number) {
  if (!minimum || params.quantityMode === 'unlimited') return false;
  const { totalUnused: n, unusedByColor } = summarizeFlowerLayout(params, []);
  const rate = Math.max(0.005, Math.min(0.95, params.effectiveRate));
    let maxPairs = n / 2;
    if (params.quantityMode === 'fixed_pair' && params.recipes.length === 1) {
      const { parentA, parentB } = params.recipes[0];
      if (parentA !== parentB) {
        maxPairs = Math.min(maxPairs, unusedByColor[parentA]!, unusedByColor[parentB]!);
      }
    }
    const maxYield = params.breedingModel === 'm1'
      ? maxPairs * rate * EMPIRICAL_NEW_COLOR_SHARE
      : Math.min(maxPairs, n * rate) * EMPIRICAL_NEW_COLOR_SHARE;
    return minimum > maxYield + 1e-8;
}

const primaryAttempts = (score: CandidateScore) => score.effectiveAttempts ?? score.targetJudgments;

// 最高判定模式只有在主判定（实测模型为等效有效尝试数）、副产物和优先级各档全部相同时才比较期望。
function sameTier(a: CandidateScore, b: CandidateScore) {
  const samePrimary = a.effectiveAttempts !== undefined && b.effectiveAttempts !== undefined
    ? Math.abs(a.effectiveAttempts - b.effectiveAttempts) <= TIE
    : a.targetJudgments === b.targetJudgments;
  return samePrimary && a.byproductJudgments === b.byproductJudgments &&
    (!a.checksByRank || a.checksByRank.every((n, i) => n === b.checksByRank?.[i]));
}

/** 只信任整阵复核。移动评分可以来自增量器，不能作为库存、受阻或逐色下限的证明。 */
export function flowerCandidates(
  params: Params, baseline: Layout, initial: Layout, minimums: FlowerMinimums,
  onCandidate?: (candidate: FlowerCandidate) => void, previousPeak?: number, previousTies?: Layout[],
) {
  const { parentColors, targetColors } = getMultiRecipeTopology(params.recipes);
  const reference = inspectFlowerLayout(params, baseline);
  const maxByproduct = params.strictNoByproduct ? 0 : reference.score.byproductJudgments;
  const baselineLegal = reference.score.byproductJudgments <= maxByproduct;
  const minChecks = baselineLegal
    ? reference.checks.map(n => Math.min(1, n))
    : reference.checks.map(() => 0);
  const floors = targetColors.map(c => minimums[c] ?? 0);
  const minTotal = floors.reduce((a, b) => a + b, 0);
  const byYield = params.objective === 'max_expected';
  const original = initial === baseline ? reference : inspectFlowerLayout(params, initial);
  // 续算仍在原搜索窗口内进行。可裁边的当前阵型也要保护，但不能用 15 截断其搜索窗口。
  const protectPlacement = reference.fitsPlacement || original.fitsPlacement;
  const maxSide = Math.min(reference.side, original.side) <= MAX_PLACEMENT_SIDE
    ? MAX_PLACEMENT_SIDE : EXPANDED_SEARCH_SIDE;
  const yieldsEnough = (expected: number[]) => floors.every((n, i) => expected[i] + ROUNDING >= n);
  // DEEP 可能提高了某色的最低判定，却没有达到用户指定的期望。这时原阵即使
  // 不能入池，也仍是自动采用时的主目标下界。只有原阵本身未达标才允许降分换达标。
  const keepOriginal = minTotal > 0 && yieldsEnough(original.expected) &&
    ((baselineLegal && !preservesLayout(original, reference)) || original.score.byproductJudgments > maxByproduct);
  const minPrimary = keepOriginal
    ? (byYield ? original.score.expectedYield : primaryAttempts(original.score))
    : 0;
  const protection = minTotal > 0 && baselineLegal ? {
    checks: minChecks, blocked: reference.blocked, isolated: reference.isolated.length,
    byproducts: maxByproduct, keepOriginal,
  } : undefined;
  const legalScore = (score: CandidateScore) => score.byproductJudgments <= maxByproduct &&
    (!keepOriginal || (byYield ? score.expectedYield + TIE >= original.score.expectedYield
      : primaryAttempts(score) + TIE >= primaryAttempts(original.score))) &&
    score.expectedYield + ROUNDING * floors.length >= minTotal;
  let best: FlowerCandidate | undefined;
  let ties: FlowerCandidate[] = [];
  // 容差始终相对同档实际峰值。即使次级排序保留另一阵，也不能丢失该值。
  let peak = -Infinity;
  const competitive = (score: CandidateScore) => !best ||
    isBetterScore(score, best.score, params.strictNoByproduct, params.objective) ||
    ((byYield || sameTier(score, best.score)) && score.expectedYield > best.score.expectedYield);

  function verify(field: Layout): FlowerCandidate | undefined {
    const { rows, cols, cells, obstacles } = field;
    if (Math.max(rows, cols) > maxSide || !matchesFlowerTerrain(params, field)) return;
    if (cells.some((cell, i) => cell && (obstacles[i] || cell.family !== params.family ||
        !parentColors.includes(cell.color)))) return;
    const summary = summarizeFlowerLayout(params, cells);
    if (summary.totalUnused < 0 || parentColors.some(c => summary.unusedByColor[c]! < 0)) return;
    const checked = field === baseline ? reference : field === initial ? original : inspectFlowerLayout(params, field);
    if (protectPlacement && !checked.fitsPlacement) return;
    if (!legalScore(checked.score) || (baselineLegal && !preservesLayout(checked, reference)) || !yieldsEnough(checked.expected)) return;
    return { layout: { ...field, ...summary }, ...checked };
  }

  function save(candidate: FlowerCandidate) {
    const { score } = candidate;
    onCandidate?.(candidate);
    if (!competitive(score)) return false;
    if (!best || (!byYield && !sameTier(score, best.score))) {
      peak = score.expectedYield;
      best = candidate;
      ties = [];
      return true;
    }
    if (score.expectedYield < peak - TIE) return false;
    peak = Math.max(peak, score.expectedYield);
    if (best.score.expectedYield < peak - TIE && !ties.length) {
      best = candidate;
      return true;
    }
    // 峰值上升时，次级排序第一的布局可能先掉出容差。保留能在此后接替它的
    // 同档解，按期望从高到低扫描，删除期望和次级排序都不占优的候选。
    const eligible = [best, ...ties, candidate].filter(c => c.score.expectedYield >= peak - TIE);
    const better = (a: FlowerCandidate, b: FlowerCandidate) =>
      isBetterScore(a.score, b.score, params.strictNoByproduct, params.objective);
    const winner = eligible.reduce((a, b) => better(b, a) ? b : a);
    ties = [];
    for (const c of eligible.sort((a, b) => b.score.expectedYield - a.score.expectedYield)) {
      if (c.score.expectedYield <= winner.score.expectedYield) break;
      const last = ties[ties.length - 1];
      if (!last || better(c, last)) {
        if (last && last.score.expectedYield === c.score.expectedYield) ties.pop();
        ties.push(c);
      }
    }
    best = winner;
    return best === candidate;
  }

  const prior = verify(initial);
  if (prior) {
    save(prior);
    // 先恢复同档峰值再比较基线，防止续算时重复使用相邻容差，向较低期望漂移。
    if (previousPeak !== undefined && previousPeak <= peak + TIE) peak = Math.max(peak, previousPeak);
  }
  const base = initial === baseline ? prior : verify(baseline);
  if (base && base !== prior) save(base);
  for (const layout of previousTies ?? []) {
    const checked = verify(layout);
    if (checked) save(checked);
  }

  // 复用一份逐色缓冲，在指定下限但尚无可行解时，避免为所有落选试探构造对象和 perCell。
  function considerGrid(field: Layout): ConsiderFlowerGrid {
    const { rows, cols, boundaryMode } = field;
    const ctx = minTotal > 0 ? createFastMultiEvalContext(
      rows, cols, boundaryMode === 'open_grass', params.family, parentColors, new Set(targetColors),
      params.effectiveRate, params.targetRanks, params.recipes[0]?.id, params.breedingModel,
    ) : undefined;
    const expected: number[] = [];
    return (grid, score, checks, estimate) => {
      if (!legalScore(score) || !competitive(score)) return false;
      if (ctx) {
        if (checks && floors.some((floor, i) =>
          checks[i] < minChecks[i] || (
            floor > 0 && checks[i] === 0))) return false;
        if (estimate && floors.some((floor, i) => estimate[i] + 1e-8 < floor)) return false;
        fastEvaluateMultiGrid(grid, ctx, undefined, expected);
        if (!yieldsEnough(expected)) return false;
      }
      const cells = Array.from(grid, v => v > 0 ? { family: params.family, color: parentColors[v - 1] } : null);
      const candidate = verify({ ...field, cells });
      return !!candidate && save(candidate);
    };
  }

  return {
    maxSide, minChecks, floors, minTotal, maxByproduct, minPrimary, protection, considerGrid, verify, save,
    get best() { return best; },
    get ties() { return ties.length ? ties.map(c => c.layout) : undefined; },
    get peak() { return peak; },
    lowerBound: () => !best ? -Infinity : byYield ? peak : primaryAttempts(best.score),
  };
}
