import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import i18n from '@/i18n';
import { CookingHandbookDetail } from '@/components/handbook/CookingHandbookDetail';
import { sanitizeCuisineCustom } from '@/services/cuisineCustomService';
import { saleIngredients } from '@/utils/cookingSale';
import {
  CUISINE_RECIPES,
  QUICK_PANTRY_PRESETS,
  expandPantrySelection,
  findCraftableRecipes,
  getRecipeMaterialCost,
  isIngredientAllowedForAppliance,
  type CuisineRecipe,
  type IngredientId,
} from '@/utils/cuisineRecipes';
import { canCookFromInventory } from '@/utils/cuisineRecipeStatus';
import {
  cookingDetails,
  cookingItems,
  recipeUsesItem,
  relatedRecipes,
} from '@/utils/handbookCooking';
import { creatures } from '@/utils/handbookCreatures';
import {
  MATERIAL_PRICES,
  calculateRecipeMaterialCost,
  getMaterialByName,
  getSlotCandidateMaterials,
  getSlotMaterialPrice,
  getSlotPricingMaterials,
  isMaterialAllowedForAppliance,
} from '@/utils/materialPrices';

function findRecipe(name: string): CuisineRecipe {
  const found = CUISINE_RECIPES.find((r) => r.name === name);
  if (!found) throw new Error(`Recipe not found: ${name}`);
  return found;
}

const FISH_ID_STRINGS = new Set<string>([
  ...creatures.filter((c) => c.kind === 'fish').map((c) => c.id),
  ...MATERIAL_PRICES.filter((m) => m.category === 'aquatic').map((m) => String(m.id)),
]);
const FISH_ID_NUMBERS = new Set<number>([...FISH_ID_STRINGS].map(Number));

describe('juicer recipes exclude fish across data, pricing, pantry, and handbook', () => {
  it('removes all fish from cookingDetails.slotItems for every juicer recipe while keeping non-fish items price-sorted', () => {
    const juicerRecipes = CUISINE_RECIPES.filter((r) => r.appliance === 'juicer');
    expect(juicerRecipes.length).toBeGreaterThan(0);

    for (const recipe of juicerRecipes) {
      const detail = cookingDetails[recipe.name];
      if (!detail) continue;
      for (const slot of detail.slotItems) {
        const fishInSlot = slot.filter((id) => FISH_ID_STRINGS.has(id));
        expect(fishInSlot, `${recipe.name} should have no fish in slotItems`).toEqual([]);
        const prices = slot.map((id) => cookingItems[id].price);
        expect(prices, `${recipe.name} slotItems must remain price-sorted`).toEqual(
          [...prices].sort((a, b) => a - b),
        );
      }
    }

    expect(cookingDetails['家常什锦饮'].slotItems.map((s) => s.length)).toEqual([270, 270]);
    expect(cookingDetails['珍稀什锦饮'].slotItems.map((s) => s.length)).toEqual([88, 270]);
    expect(cookingDetails['梦幻什锦饮'].slotItems.map((s) => s.length)).toEqual([40, 270]);
    // Coastal/shellfish & crops remain present in juicer mixed drinks
    expect(cookingDetails['家常什锦饮'].slotItems[0]).toContain('43029'); // 珠贝
    expect(cookingDetails['梦幻什锦饮'].slotItems[0][0]).not.toBe('41262'); // 非红鲑
    expect(cookingItems[cookingDetails['梦幻什锦饮'].slotItems[0][0]].price).toBe(150);
  });

  it('enforces single-source appliance predicates for materials and ingredient tags', () => {
    const redSalmon = getMaterialByName('红鲑')!;
    const grassCarp = getMaterialByName('草鱼')!;
    const pearlOyster = getMaterialByName('珠贝')!;
    const apple = getMaterialByName('苹果')!;

    expect(isMaterialAllowedForAppliance(redSalmon, 'juicer')).toBe(false);
    expect(isMaterialAllowedForAppliance(grassCarp, 'juicer')).toBe(false);
    expect(isMaterialAllowedForAppliance(redSalmon, 'pot')).toBe(true);
    expect(isMaterialAllowedForAppliance(redSalmon, 'oven')).toBe(true);
    expect(isMaterialAllowedForAppliance(redSalmon, 'any')).toBe(true);
    expect(isMaterialAllowedForAppliance(redSalmon)).toBe(true);

    expect(isMaterialAllowedForAppliance(pearlOyster, 'juicer')).toBe(true);
    expect(isMaterialAllowedForAppliance(apple, 'juicer')).toBe(true);

    for (const tag of ['any_fish', 'freshwater_fish', 'sea_fish'] as const) {
      expect(isIngredientAllowedForAppliance(tag, 'juicer')).toBe(false);
      expect(isIngredientAllowedForAppliance(tag, 'pot')).toBe(true);
      expect(isIngredientAllowedForAppliance(tag, 'oven')).toBe(true);
    }
    expect(isIngredientAllowedForAppliance('shellfish', 'juicer')).toBe(true);
    expect(isIngredientAllowedForAppliance('meat_dish', 'juicer')).toBe(true);
  });

  it('excludes fish from slot candidates, pricing, sale calculation, and custom sanitization for juicer mixed drinks', () => {
    const redSalmon = getMaterialByName('红鲑')!;
    const bluePearl = getMaterialByName('蓝翼蓝珍珠')!;
    const sole = getMaterialByName('费氏舌鳎')!;
    const apple = getMaterialByName('苹果')!;
    const wheatKing = getMaterialByName('梦幻果王小麦')!;

    for (const name of ['家常什锦饮', '珍稀什锦饮', '梦幻什锦饮'] as const) {
      const recipe = findRecipe(name);
      for (const slot of recipe.ingredients) {
        const candidates = getSlotCandidateMaterials(slot, recipe.appliance);
        const pricing = getSlotPricingMaterials(slot, recipe.appliance);
        expect(candidates.length).toBeGreaterThan(0);
        expect(pricing.length).toBeGreaterThan(0);
        expect(candidates.some((m) => FISH_ID_NUMBERS.has(m.id)), `${name} candidates`).toBe(false);
        expect(pricing.some((m) => FISH_ID_NUMBERS.has(m.id)), `${name} pricing`).toBe(false);
      }
    }

    const dreamyDrink = findRecipe('梦幻什锦饮');
    const slot0Candidates = getSlotCandidateMaterials(dreamyDrink.ingredients[0], 'juicer');
    for (const fish of [redSalmon, bluePearl, sole]) {
      expect(slot0Candidates.some((m) => m.id === fish.id)).toBe(false);
    }

    // Slot 0 min price rises from 红鲑 (130) to non-fish gold ingredient (150); total = 150 + 2 = 152
    const slot0Detail = getSlotMaterialPrice(dreamyDrink.ingredients[0], null, 'juicer');
    expect(slot0Detail.price).toBe(150);
    expect(getRecipeMaterialCost(dreamyDrink)).toBe(152);
    expect(calculateRecipeMaterialCost(dreamyDrink.ingredients, undefined, 'juicer').total).toBe(152);

    // Stale fish selectedId falls back to compliant non-fish minimum price
    const staleDetail = getSlotMaterialPrice(dreamyDrink.ingredients[0], redSalmon.id, 'juicer');
    expect(staleDetail.price).toBe(150);
    expect(staleDetail.candidates.some((m) => FISH_ID_NUMBERS.has(m.id))).toBe(false);
    expect(getRecipeMaterialCost(dreamyDrink, { '0': redSalmon.id })).toBe(152);

    // Cache isolation: querying same IngredientSlot with undefined/pot vs juicer must not alias
    const sharedSlot = dreamyDrink.ingredients[0];
    expect(getSlotCandidateMaterials(sharedSlot, 'pot').some((m) => m.id === redSalmon.id)).toBe(true);
    expect(getSlotCandidateMaterials(sharedSlot, 'juicer').some((m) => m.id === redSalmon.id)).toBe(false);
    expect(getSlotPricingMaterials(sharedSlot, 'pot').some((m) => m.id === redSalmon.id)).toBe(true);
    expect(getSlotPricingMaterials(sharedSlot, 'juicer').some((m) => m.id === redSalmon.id)).toBe(false);

    // Sale ingredients reject fish on juicer mixed drinks
    expect(saleIngredients(dreamyDrink, { '0': redSalmon.id, '1': apple.id })).toEqual([undefined, apple]);
    expect(saleIngredients(dreamyDrink, { '0': wheatKing.id, '1': apple.id })).toEqual([wheatKing, apple]);

    // Saved custom selections sanitize stale fish out of juicer dishes while keeping pot dishes and valid items
    const sanitized = sanitizeCuisineCustom({
      version: 1,
      dishes: {
        梦幻什锦饮: { '0': redSalmon.id, '1': apple.id },
        珍稀什锦饮: { '0': redSalmon.id },
        梦幻什锦砂锅: { '0': redSalmon.id, '1': apple.id },
      },
    });
    expect(sanitized.dishes).toEqual({
      梦幻什锦饮: { '1': apple.id },
      梦幻什锦砂锅: { '0': redSalmon.id, '1': apple.id },
    });
  });

  it('preserves fish for pot/oven mixed dishes and preserves shellfish for 潮汐优格', () => {
    const redSalmon = getMaterialByName('红鲑')!;
    const pearlOyster = getMaterialByName('珠贝')!;

    for (const name of ['梦幻什锦砂锅', '梦幻什锦烧烤'] as const) {
      const recipe = findRecipe(name);
      const slot0 = getSlotCandidateMaterials(recipe.ingredients[0], recipe.appliance);
      expect(slot0.some((m) => m.id === redSalmon.id)).toBe(true);
      expect(getRecipeMaterialCost(recipe)).toBe(132);
      expect(cookingDetails[name].slotItems[0]).toContain(String(redSalmon.id));
    }

    const tidalYogurt = findRecipe('潮汐优格');
    expect(tidalYogurt.appliance).toBe('juicer');
    const shellfishCandidates = getSlotCandidateMaterials(tidalYogurt.ingredients[1], tidalYogurt.appliance);
    const shellfishPricing = getSlotPricingMaterials(tidalYogurt.ingredients[1], tidalYogurt.appliance);
    expect(shellfishCandidates.some((m) => m.id === pearlOyster.id)).toBe(true);
    expect(shellfishPricing.some((m) => m.id === pearlOyster.id)).toBe(true);
    expect(recipeUsesItem(tidalYogurt, String(pearlOyster.id))).toBe(true);
    expect(recipeUsesItem(tidalYogurt, '41002')).toBe(false);
  });

  it('excludes fish from handbook reverse lookup, related recipes, inventory cookability, and detail HTML', async ({ onTestFinished }) => {
    const previousLanguage = i18n.language;
    onTestFinished(async () => {
      await i18n.changeLanguage(previousLanguage);
    });
    await i18n.changeLanguage('zh-CN');

    const redSalmon = getMaterialByName('红鲑')!;
    const grassCarp = getMaterialByName('草鱼')!;
    const pearlOyster = getMaterialByName('珠贝')!;
    const dreamyDrink = findRecipe('梦幻什锦饮');

    // Enriched juicer recipes reject every fish
    for (const recipe of CUISINE_RECIPES.filter((r) => r.appliance === 'juicer')) {
      for (const fishId of [String(redSalmon.id), String(grassCarp.id)]) {
        expect(recipeUsesItem(recipe, fishId), `${recipe.name} vs ${fishId}`).toBe(false);
      }
    }

    // Fallback branch (no cookingDetails entry) also rejects fish for juicer recipes
    const syntheticGoldOnlyJuicer: CuisineRecipe = {
      ...dreamyDrink,
      id: '测试顶级榨汁饮',
      name: '测试顶级榨汁饮',
      ingredients: [dreamyDrink.ingredients[0]],
    };
    expect(recipeUsesItem(syntheticGoldOnlyJuicer, String(redSalmon.id))).toBe(false);
    expect(recipeUsesItem(syntheticGoldOnlyJuicer, String(grassCarp.id))).toBe(false);
    expect(recipeUsesItem(syntheticGoldOnlyJuicer, String(pearlOyster.id))).toBe(false); // quality 0 < gold
    const syntheticNormalJuicer: CuisineRecipe = {
      ...findRecipe('家常什锦饮'),
      id: '测试家常榨汁饮',
      name: '测试家常榨汁饮',
    };
    expect(recipeUsesItem(syntheticNormalJuicer, String(grassCarp.id))).toBe(false);
    expect(recipeUsesItem(syntheticNormalJuicer, String(pearlOyster.id))).toBe(true);

    // Fish-only dish should not list juicer mixed drinks as related recipes
    const fishSoupRelated = relatedRecipes(findRecipe('时鱼汤')).map((r) => r.name);
    expect(fishSoupRelated).not.toContain('家常什锦饮');
    expect(fishSoupRelated).not.toContain('珍稀什锦饮');
    expect(fishSoupRelated).not.toContain('梦幻什锦饮');

    // Fish-only inventory cannot cook juicer mixed drinks, but can cook pot mixed dishes
    const fishOnlyInventory = {
      items: {
        [String(grassCarp.id)]: [5, 0, 0],
        [String(redSalmon.id)]: [5, 0, 0],
      },
      coverage: 'full' as const,
      updated_at: '2026-12-21T00:00:00Z',
    };
    expect(canCookFromInventory(findRecipe('家常什锦饮'), fishOnlyInventory)).toBe(false);
    expect(canCookFromInventory(findRecipe('珍稀什锦饮'), fishOnlyInventory)).toBe(false);
    expect(canCookFromInventory(dreamyDrink, fishOnlyInventory)).toBe(false);
    expect(canCookFromInventory(findRecipe('家常什锦砂锅'), fishOnlyInventory)).toBe(true);
    expect(canCookFromInventory(findRecipe('梦幻什锦砂锅'), fishOnlyInventory)).toBe(true);

    // Handbook detail page for 梦幻什锦饮 does not render fish candidates
    const html = renderToStaticMarkup(createElement(CookingHandbookDetail, {
      recipe: dreamyDrink,
      owned: new Set<string>(),
      buff: null,
      onToggleOwned: () => {},
      onRecipe: () => {},
      onIngredient: () => {},
    }));
    expect(html).not.toContain('红鲑');
    expect(html).not.toContain('蓝翼蓝珍珠');
    expect(html).not.toContain('费氏舌鳎');
    expect(html).toContain('梦幻果王小麦');
  });

  it('excludes juicer mixed drinks when pantry only has fish, while still matching with non-fish ingredients', () => {
    expect(expandPantrySelection(['any_fish', 'freshwater_fish', 'sea_fish'], 'juicer').size).toBe(0);
    expect(expandPantrySelection(['any_fish'], 'pot').has('meat_dish')).toBe(true);

    const fishingPreset = QUICK_PANTRY_PRESETS.find((p) => p.id === 'fishing_loop')!;
    for (const selection of [
      ['any_fish'] as IngredientId[],
      ['freshwater_fish'] as IngredientId[],
      ['sea_fish'] as IngredientId[],
      fishingPreset.ingredients,
    ]) {
      const result = findCraftableRecipes(selection, 'ignore', 'stamina_desc', 'all');
      const allMatched = [...result.craftable, ...result.almostReady.map((item) => item.recipe)];
      expect(allMatched.some((r) => r.appliance === 'juicer')).toBe(false);
      expect(result.craftable.some((r) => r.name === '家常什锦砂锅')).toBe(true);
      expect(result.craftable.some((r) => r.name === '家常什锦烧烤')).toBe(true);
    }

    // Single-pass generator iterable works identically
    function* oneShotFish(): Generator<IngredientId> {
      yield 'any_fish';
    }
    const fromGen = findCraftableRecipes(oneShotFish(), 'ignore');
    expect(fromGen.craftable.some((r) => r.appliance === 'juicer')).toBe(false);
    expect(fromGen.craftable.some((r) => r.name === '家常什锦砂锅')).toBe(true);

    // Adding shellfish or apple unlocks juicer mixed drinks
    const fishAndShellfish = findCraftableRecipes(['any_fish', 'shellfish'], 'normal_only');
    expect(fishAndShellfish.craftable.some((r) => r.name === '家常什锦饮')).toBe(true);

    const fishAndApple = findCraftableRecipes(['any_fish', 'apple'], 'ignore');
    expect(fishAndApple.craftable.some((r) => r.name === '梦幻什锦饮')).toBe(true);
  });
});
