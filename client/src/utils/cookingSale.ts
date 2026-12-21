import type { CuisineRecipe } from './cuisineRecipes';
import { getSlotCandidateMaterials, type SlotSelections } from './materialPrices';

// One rounding step for the complete dish. Keep tenths integral until display.
export function perfectSale(total: number) {
  const tenths = total * 12;
  const sale = Math.floor((tenths + 5) / 10);
  return { sale, tenths, adjustment: (sale * 10 - tenths) / 10 };
}

export function saleIngredients(recipe: CuisineRecipe, selections: SlotSelections = {}) {
  return recipe.ingredients.map((slot, index) => {
    const candidates = getSlotCandidateMaterials(slot, recipe.appliance);
    const id = selections[index];
    return id == null && candidates.length === 1
      ? candidates[0]
      : candidates.find(item => item.id === id);
  });
}
