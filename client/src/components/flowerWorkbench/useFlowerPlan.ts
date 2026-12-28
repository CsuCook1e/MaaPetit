import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSaveWorkbenchProgress } from '@/hooks/useSaveWorkbenchProgress';
import { getInventoryLayoutInputs, MAX_FLOWER_STOCK, type FlowerInventory } from '@/utils/flowerBoard';
import {
  canToggleMultiRecipe, getFamilyColorTiers, getFamilyRecipes, getMultiRecipeTopology,
  trialRecipe, type FlowerColorId, type FlowerPlantCell, type FlowerRecipe,
} from '@/utils/flowerHybrid';
import { padSnapshotForManualLayout, validSnapshot, type GardenSnapshot } from '@/utils/flowerJournal';
import {
  CUSTOM_GARDEN_MAX_SIZE, CUSTOM_GARDEN_MIN_SIZE, FLOWER_PLAN_KEY, MAX_MAX_FLOWER_COUNT,
  customFlowerPlan, defaultFlowerTrial, flowerPlanSettings, getTargetPriority,
  loadFlowerPlan, selectedFlowerRecipes, switchFlowerFamily, type FlowerPlan,
} from '@/utils/flowerPlan';
import { getLayoutInputs, getRecipeSelection } from './layoutInputs';

const MAX_COUNT_STORAGE_KEY = 'maapetit-flower-max-count-v1';
export const MIN_MAX_FLOWER_COUNT = 4;

function parseMaxFlowerCount(raw: string, fallback: number) {
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed)
    ? Math.max(MIN_MAX_FLOWER_COUNT, Math.min(MAX_MAX_FLOWER_COUNT, parsed))
    : fallback;
}

function loadMaxFlowerCount() {
  try {
    return parseMaxFlowerCount(localStorage.getItem(MAX_COUNT_STORAGE_KEY) ?? '', MAX_FLOWER_STOCK);
  } catch {
    return MAX_FLOWER_STOCK;
  }
}

export function loadInitialFlowerPlan() {
  return { ...loadFlowerPlan(), maxFlowerCount: loadMaxFlowerCount() };
}

/** 挂在工作台实例上。切换页签保留试算，隐藏工作台才重置试算和手绘。 */
export function useFlowerPlan(
  initial: ReturnType<typeof loadInitialFlowerPlan>,
  open: boolean,
  showSimulator: boolean,
  available: FlowerInventory,
) {
  const [plan, setPlan] = useState<FlowerPlan>(initial.plan);
  const {
    simFamily, trialRoute, activeTargets, priorityMode, customOrder, colorCounts,
    spaceMode, customRows, customCols, customObstacles, boundaryMode,
    quantityMode, totalCount, strictNoByproduct, breedingModel, objective, baseRatePct, guestWaterCount, npcWaterCount,
  } = plan;
  const updatePlan = useCallback((changes: Partial<FlowerPlan>) => {
    setPlan(prev => ({ ...prev, ...changes }));
  }, []);
  const reSolve = useCallback((changes: Partial<FlowerPlan> = {}) => {
    updatePlan({ ...changes, manualCells: null });
  }, [updatePlan]);

  const [maxFlowerCount, setMaxFlowerCount] = useState(initial.maxFlowerCount);
  const [maxCountDraft, setMaxCountDraft] = useState(() => String(maxFlowerCount));
  const applyStoredMaxFlowerCount = useCallback((value: number) => {
    setMaxFlowerCount(value);
    setMaxCountDraft(String(value));
  }, []);
  // 只保存选择和地形等设置，跳过数量草稿和临时试算。
  const settings = useMemo(
    () => JSON.stringify({ plan: flowerPlanSettings(plan), showSimulator }),
    [plan, showSimulator],
  );
  const planSaveFailed = useSaveWorkbenchProgress(FLOWER_PLAN_KEY, settings, open, String);
  const maxCountSaveFailed = useSaveWorkbenchProgress(MAX_COUNT_STORAGE_KEY, maxFlowerCount, open, String, {
    load: loadMaxFlowerCount, apply: applyStoredMaxFlowerCount,
  });

  const simTiers = useMemo(() => getFamilyColorTiers(simFamily), [simFamily]);
  const selection = useMemo(
    () => getRecipeSelection(simFamily, trialRoute, activeTargets),
    [simFamily, trialRoute, activeTargets],
  );
  const { activeRecipe, activeRecipes, targetColors } = selection;
  useEffect(() => {
    if (!open) {
      setPlan(prev => ({ ...prev, ...defaultFlowerTrial(activeRecipe?.parentA ?? null) }));
    }
  }, [open, activeRecipe]);

  const priority = useMemo(
    () => getTargetPriority(simFamily, targetColors, priorityMode, customOrder),
    [simFamily, targetColors, priorityMode, customOrder],
  );
  const inputs = useMemo(
    () => getInventoryLayoutInputs(activeRecipes, available, colorCounts, maxFlowerCount),
    [activeRecipes, available, colorCounts, maxFlowerCount],
  );
  const showingSimulator = open && showSimulator;
  const layout = useMemo(() => getLayoutInputs({
    simFamily, spaceMode, customRows, customCols, customObstacles, boundaryMode,
    quantityMode, totalCount, strictNoByproduct, breedingModel, objective, baseRatePct, guestWaterCount, npcWaterCount,
  }, selection, inputs, priority.ranks, maxFlowerCount, showingSimulator), [
    simFamily, spaceMode, customRows, customCols, customObstacles, boundaryMode,
    quantityMode, totalCount, strictNoByproduct, breedingModel, objective, baseRatePct, guestWaterCount, npcWaterCount,
    selection, inputs, priority, maxFlowerCount, showingSimulator,
  ]);

  const chooseRecipe = useCallback((recipe: FlowerRecipe, resetQuantity = false) => {
    setPlan(prev => ({
      ...switchFlowerFamily(prev, recipe.family),
      activeTargets: [recipe.result],
      trialRoute: trialRecipe(recipe.id)?.id,
      brushColor: recipe.parentA,
      manualCells: null,
      ...(resetQuantity && { quantityMode: 'fixed_pair', colorCounts: {} }),
    }));
  }, []);

  // 右栏只依赖方案和库存投影。进度消息不会改变这些值或对应的编辑动作。
  const controls = useMemo(() => ({
    plan, simTiers, ...selection, priority, inputs, ...layout,
    maxFlowerCount, setMaxFlowerCount, maxCountDraft, setMaxCountDraft,
    updatePlan, reSolve, chooseRecipe,
    setParentColorCount(color: FlowerColorId, next: number) {
      reSolve({ colorCounts: { ...plan.colorCounts, [color]: next } });
    },
    commitMaxFlowerCount(raw: string) {
      const next = parseMaxFlowerCount(raw, maxFlowerCount);
      applyStoredMaxFlowerCount(next);
      updatePlan({ totalCount: Math.max(layout.minTotalForAutoSplit, Math.min(next, plan.totalCount)) });
    },
    moveTarget(index: number, offset: number) {
      const order = [...priority.ordered];
      const other = index + offset;
      [order[index], order[other]] = [order[other], order[index]];
      updatePlan({ customOrder: order });
    },
    selectFamily(family: FlowerPlan['simFamily']) {
      setPlan(prev => switchFlowerFamily(prev, family));
    },
    handleToggleMultiRecipe(recipe: FlowerRecipe) {
      if (recipe.family !== plan.simFamily || !canToggleMultiRecipe(selection.activeRecipes, recipe)) {
        chooseRecipe(recipe);
        return;
      }
      const targets = selection.targetColors;
      const nextTargets = targets.includes(recipe.result)
        ? targets.filter(color => color !== recipe.result)
        : [...targets, recipe.result];
      reSolve({ activeTargets: nextTargets });
    },
  }), [
    plan, simTiers, selection, priority, inputs, layout, maxFlowerCount, maxCountDraft,
    updatePlan, reSolve, chooseRecipe, applyStoredMaxFlowerCount,
  ]);

  const handleResizeCustomGarden = (nextRows: number, nextCols: number) => {
    const rows = Math.max(CUSTOM_GARDEN_MIN_SIZE, Math.min(CUSTOM_GARDEN_MAX_SIZE, nextRows));
    const cols = Math.max(CUSTOM_GARDEN_MIN_SIZE, Math.min(CUSTOM_GARDEN_MAX_SIZE, nextCols));
    const next = new Array<boolean>(rows * cols).fill(false);
    for (let y = 0; y < Math.min(rows, customRows); y++) {
      for (let x = 0; x < Math.min(cols, customCols); x++) {
        next[y * cols + x] = customObstacles[y * customCols + x];
      }
    }
    reSolve({ customRows: rows, customCols: cols, customObstacles: next });
  };
  const handleEnterCustomFromSolved = (rows: number, cols: number, cells: readonly (FlowerPlantCell | null)[]) => {
    const custom = customFlowerPlan(rows, cols, cells);
    if (custom) updatePlan(custom);
  };

  // 历史记录、布局导入和裁边都需先校验，再一次性切换花系、目标与手绘地形。
  const restoreGarden = useCallback((garden: GardenSnapshot) => {
    if (!validSnapshot(garden)) return false;
    const normalized = padSnapshotForManualLayout(garden);
    const { rows, cols, family, targets, obstacles, cells, boundaryMode, trialRoute } = normalized;
    if (Math.max(rows, cols) > CUSTOM_GARDEN_MAX_SIZE || Math.min(rows, cols) < CUSTOM_GARDEN_MIN_SIZE) return false;
    const candidate = trialRecipe(trialRoute);
    if (trialRoute && (!candidate || family !== candidate.family || targets.length !== 1 ||
      targets[0] !== candidate.result)) return false;
    const catalog = candidate ? [candidate] : getFamilyRecipes(family);
    const selected = selectedFlowerRecipes(catalog, targets);
    if (selected.length !== targets.length || getMultiRecipeTopology(selected).kind === 'disconnected') return false;
    setPlan(prev => ({
      ...switchFlowerFamily(prev, family), customRows: rows, customCols: cols,
      boundaryMode, spaceMode: 'custom', customObstacles: obstacles,
      trialRoute: candidate?.id, activeTargets: targets,
      brushColor: selected[0].parentA, customTool: 'plant', colorCounts: {},
      manualCells: cells.map((color, i) => color && !obstacles[i] ? { family, color } : null),
    }));
    return true;
  }, []);

  return {
    plan, setPlan, updatePlan, reSolve, chooseRecipe, controls,
    planSaveFailed, maxCountSaveFailed, inputs, activeRecipe, targetColors,
    parentColors: selection.parentColors, trial: selection.trial, requiredParents: selection.requiredParents,
    insufficient: layout.insufficient, solveParams: layout.solveParams,
    handleResizeCustomGarden, handleEnterCustomFromSolved, restoreGarden,
  };
}

export type FlowerPlanModel = ReturnType<typeof useFlowerPlan>;
