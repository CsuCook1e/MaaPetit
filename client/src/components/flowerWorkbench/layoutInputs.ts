import type { getInventoryLayoutInputs } from '@/utils/flowerBoard';
import {
  canToggleMultiRecipe, computeEffectiveBreedingRate, flowerRoutes, getFamilyRecipes,
  getMultiRecipeByproductColors, getMultiRecipeTopology, minimumFlowerParents, trialRecipe,
  type FlowerColorId, type FlowerFamilyId, type QuantityMode, type SolveMultiRecipeParams,
} from '@/utils/flowerHybrid';
import { selectedFlowerRecipes, type FlowerPlan } from '@/utils/flowerPlan';

/** 选中的配方决定亲本、目标和画布评估，不能随库存不足而消失。 */
export function getRecipeSelection(
  simFamily: FlowerFamilyId, trialRoute: string | undefined, activeTargets: readonly FlowerColorId[],
) {
  const trial = trialRecipe(trialRoute)?.family === simFamily;
  const simRecipes = trial ? flowerRoutes(simFamily, trialRoute) : getFamilyRecipes(simFamily);
  const selected = selectedFlowerRecipes(simRecipes, activeTargets);
  const activeRecipes = selected.length ? selected : simRecipes.slice(0, 1);
  const activeRecipe = activeRecipes[0];
  const multiTopology = getMultiRecipeTopology(activeRecipes);
  const isMultiRecipe = activeRecipes.length > 1;
  const isSelfCross = activeRecipes.length === 1 && activeRecipe.parentA === activeRecipe.parentB;
  const familySupportsMultiRecipe = isMultiRecipe || simRecipes.some(
    r => !activeRecipes.some(s => s.id === r.id) && canToggleMultiRecipe(activeRecipes, r),
  );
  return {
    trial, simRecipes, activeRecipes, activeRecipe, multiTopology,
    parentColors: multiTopology.parentColors, targetColors: multiTopology.targetColors,
    isMultiRecipe, isSelfCross, familySupportsMultiRecipe,
    byproductRiskColors: getMultiRecipeByproductColors(activeRecipes, trialRoute),
    requiredParents: minimumFlowerParents(activeRecipes),
  };
}

type LayoutSettings = Pick<FlowerPlan,
  'simFamily' | 'spaceMode' | 'customRows' | 'customCols' | 'customObstacles' | 'boundaryMode' |
  'quantityMode' | 'totalCount' | 'strictNoByproduct' | 'breedingModel' | 'objective' |
  'baseRatePct' | 'guestWaterCount' | 'npcWaterCount'
>;

/** 只在固定数量模式过滤缺亲本的配方。离开排阵页时传空配方，沿用求解器的取消语义。 */
export function getLayoutInputs(
  settings: LayoutSettings,
  { activeRecipes, requiredParents, isSelfCross }: ReturnType<typeof getRecipeSelection>,
  inputs: ReturnType<typeof getInventoryLayoutInputs>,
  targetRanks: SolveMultiRecipeParams['targetRanks'],
  maxFlowerCount: number,
  showingSimulator: boolean,
) {
  const {
    simFamily, spaceMode, customRows, customCols, customObstacles, boundaryMode,
    quantityMode, totalCount, strictNoByproduct, breedingModel, objective, baseRatePct, guestWaterCount, npcWaterCount,
  } = settings;
  const effectiveQuantityMode: QuantityMode =
    (spaceMode === 'unbounded' && quantityMode === 'unlimited') ||
    (isSelfCross && quantityMode === 'auto_split')
      ? 'fixed_pair'
      : quantityMode;
  const fixed = effectiveQuantityMode === 'fixed_pair';
  const missingRecipes = fixed ? inputs.missing : [];
  const minTotalForAutoSplit = Math.min(maxFlowerCount, Math.max(2, requiredParents));
  const effTotalCount = Math.max(minTotalForAutoSplit, Math.min(maxFlowerCount, totalCount));
  const insufficient = effectiveQuantityMode === 'auto_split' && effTotalCount < requiredParents;
  const effectiveRate = computeEffectiveBreedingRate(baseRatePct / 100, guestWaterCount, npcWaterCount);
  const solveRecipes = fixed ? inputs.recipes : activeRecipes;
  // flowerInputKey 按 JSON 序列化，字段和配方顺序均参与结果校验和续算。
  const solveParams: SolveMultiRecipeParams = {
    family: simFamily,
    recipes: showingSimulator ? solveRecipes : [],
    targetRanks,
    spaceMode,
    rows: customRows,
    cols: customCols,
    obstacles: spaceMode === 'custom' ? customObstacles : undefined,
    boundaryMode,
    quantityMode: effectiveQuantityMode,
    colorCounts: fixed ? inputs.colorCounts : {},
    totalCount: effTotalCount,
    strictNoByproduct,
    breedingModel,
    objective,
    effectiveRate,
  };
  return {
    effectiveQuantityMode, missingRecipes, minTotalForAutoSplit, effTotalCount,
    insufficient, effectiveRate, solveParams,
  };
}
