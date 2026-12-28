import {
  EXPANDED_SEARCH_SIDE, getMultiRecipeByproductColors, summarizeFlowerLayout,
  type FlowerColorId, type FlowerRecipe, type SolveMultiRecipeParams as Params, type SolveMultiRecipeResult as Layout,
} from './flowerHybrid';

/**
 * 异色单配方的孤立 1+1 对阵型（已退役旧攻略 7+1 / 7包1 围心构造）。
 * 优先对间留 2 格空位（dx=4, dy=3），既避免同种非配方邻株抢占单株唯一配对权，
 * 也避免相邻花对争抢出苗空位；空间不足时退化为留 1 格隔离（dx=3, dy=2）。
 */
function isolatedPairs(params: Params, recipe: FlowerRecipe, side: number): Layout | undefined {
  if (recipe.parentA === recipe.parentB) return;
  const budget = summarizeFlowerLayout(params, []);
  const { parentA, parentB } = recipe;
  const pairs = params.quantityMode === 'auto_split'
    ? Math.floor(budget.totalUnused / 2)
    : Math.min(budget.unusedByColor[parentA]!, budget.unusedByColor[parentB]!);
  if (pairs < 1) return;

  // 优先两格完全无干扰间距；放不下时改用一格无干扰间距（仅偶有边缘共享空位）。
  let dx = 4;
  let dy = 3;
  let maxCols = Math.floor((side - 2) / dx) + 1;
  let maxRows = Math.floor((side - 1) / dy) + 1;
  if (maxCols * maxRows < pairs) {
    dx = 3;
    dy = 2;
    maxCols = Math.floor((side - 2) / dx) + 1;
    maxRows = Math.floor((side - 1) / dy) + 1;
  }
  const count = Math.min(pairs, maxCols * maxRows);
  if (count < 1) return;

  const gridCols = Math.min(maxCols, Math.ceil(Math.sqrt(count)));
  const gridRows = Math.ceil(count / gridCols);
  const rows = Math.max(2, (gridRows - 1) * dy + 1);
  const cols = Math.max(2, (gridCols - 1) * dx + 2);
  if (rows > side || cols > side) return;

  const cells: Layout['cells'] = Array(rows * cols).fill(null);
  for (let i = 0; i < count; i++) {
    const r = Math.floor(i / gridCols) * dy;
    const c = (i % gridCols) * dx;
    cells[r * cols + c] = { family: params.family, color: parentA };
    cells[r * cols + c + 1] = { family: params.family, color: parentB };
  }
  return {
    rows, cols, cells, obstacles: Array(cells.length).fill(false), boundaryMode: 'open_grass',
    ...summarizeFlowerLayout(params, cells),
  };
}

/**
 * 不限空间的构造起点。相隔两格的区块不会配对，也不会争用同一落点。
 * 单配方按 M1/M3 实测共识生成孤立 1+1 对、2×n 交错 ABAB/BABA 条带与 2×2 自交块（不再生成 7+1 围心阵）；
 * 混种只在原阵外补种。逐色门槛和优劣仍由调用方全盘复核。
 */
export function* flowerPatterns(params: Params, field: Layout, maxSide: number): Generator<Layout> {
  if (params.spaceMode !== 'unbounded' || field.boundaryMode !== 'open_grass' || field.obstacles.some(Boolean)) return;
  const side = Math.min(maxSide, EXPANDED_SEARCH_SIDE);
  if (side < Math.max(2, field.rows, field.cols)) return;
  const targets = new Set(params.recipes.map(r => r.result));
  const stock = summarizeFlowerLayout(params, field.cells);

  function build(recipe: FlowerRecipe, mode: 'blocks' | 'strips' | 'extend'): Layout | undefined {
    const extend = mode === 'extend';
    const budget = extend ? stock : summarizeFlowerLayout(params, []);
    const { parentA, parentB } = recipe;
    const self = parentA === parentB;
    const a = budget.unusedByColor[parentA]!;
    const b = budget.unusedByColor[parentB]!;
    // 异色条带只按可成对亲本排布，避免多挂一株同色余株引入无效邻株抢占。
    let left = params.quantityMode === 'auto_split' ? budget.totalUnused :
      self ? a : 2 * Math.min(a, b);
    if (left < 2) return;

    // 某亲本自交会串色时，亲本对之间空一列，避免同色相邻。
    const separate = !self && getMultiRecipeByproductColors([recipe], params.recipes[0].id)
      .some(c => !targets.has(c));
    const cells: Layout['cells'] = Array(side * side).fill(null);
    if (extend) field.cells.forEach((cell, i) => {
      if (cell) cells[Math.floor(i / field.cols) * side + i % field.cols] = { ...cell };
    });
    let rows = extend ? field.rows : 2;
    let cols = extend ? field.cols : 2;
    const plant = (row: number, col: number, color: FlowerColorId) => {
      cells[row * side + col] = { family: params.family, color };
      rows = Math.max(rows, row + 1);
      cols = Math.max(cols, col + 1);
      left--;
    };
    const blocks = mode === 'blocks';
    const span = blocks ? Math.min(side, Math.ceil(Math.sqrt(left / 4)) * 4 - 2) : side;
    const primary = a >= b ? parentA : parentB;
    const secondary = a >= b ? parentB : parentA;
    const strip = (offset: number, length: number, vertical: boolean) => {
      for (let i = 0; i < length && left; i += separate ? 2 : 1) {
        if (blocks && i % 4 >= 2) continue;
        // 奇数余量只能接在已有配对旁，不能单独起一块（单配方异色 fixed_pair 已在上方对齐为偶数对）。
        if (left === 1 && (separate || i === 0 || (blocks && i % 4 === 0))) break;
        const row = vertical ? i : offset;
        const col = vertical ? offset : i;
        // 异色紧密条带逐列交错为 2×n ABAB/BABA，提升紧致空间下的异色邻接比例。
        const flip = !self && !separate && (i & 1) === 1;
        plant(row, col, flip ? secondary : primary);
        if (left) plant(row + Number(!vertical), col + Number(vertical), flip ? primary : secondary);
      }
    };
    const before = left;
    for (let r = extend ? field.rows + 2 : 0; r + 1 < side && left >= 2; r += 4) strip(r, span, false);
    if (extend) {
      for (let c = field.cols + 2; c + 1 < side && left >= 2; c += 4) strip(c, field.rows, true);
    }
    if (left === before) return;
    const trimmed = Array.from({ length: rows * cols }, (_, i) => cells[Math.floor(i / cols) * side + i % cols]);
    return {
      rows, cols, cells: trimmed, obstacles: Array(trimmed.length).fill(false), boundaryMode: 'open_grass',
      ...summarizeFlowerLayout(params, trimmed),
    };
  }

  const [first] = params.recipes;
  if (params.recipes.length === 1) {
    if (first.parentA === first.parentB) {
      const blocks = build(first, 'blocks');
      if (blocks) yield blocks;
    } else {
      const pairs = isolatedPairs(params, first, side);
      if (pairs) yield pairs;
    }
    const strips = build(first, 'strips');
    if (strips) yield strips;
  }
  if (stock.totalUnused < 2) return;
  // 自交带通常能获得更多配对。同类候选先尝试用户优先的目标。
  const rank = (r: FlowerRecipe) => params.targetRanks?.[r.result] ?? 0;
  const recipes = [...params.recipes].sort((a, b) =>
    Number(b.parentA === b.parentB) - Number(a.parentA === a.parentB) || rank(b) - rank(a));
  for (const recipe of recipes) {
    const added = build(recipe, 'extend');
    if (added) yield added;
  }
}
