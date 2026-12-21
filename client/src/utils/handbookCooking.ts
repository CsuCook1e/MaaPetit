import details from '@/data/handbook/cookingDetails.json';
import cropData from '@/data/handbook/cropDetails.json';
import {
  CUISINE_RECIPES, PANTRY_OPTIONS, expandPantrySelection,
  type CookingApplianceId, type CuisineRecipe, type IngredientId,
} from './cuisineRecipes';
import { creatureById } from './handbookCreatures';
import type { HandbookNames } from './handbook';

interface RecipeDetails {
  enName: string;
  twName: string;
  description: HandbookNames | null;
  level: number | null;
  unlockKind: string;
  unlockSource: string | null;
  learnXp: number | null;
  cookXp: number | null;
  favor: number | null;
  notes: string[];
  slotItems: string[][];
  giftReactions: { neighborId: string; rules: { response: string; matchType: string; names: HandbookNames }[] }[];
}

export const cookingDetails: Readonly<Record<string, RecipeDetails>> = details.recipes;
export const cookingItems: Readonly<Record<string, { name: string; enName: string; price: number; quality: number }>> = details.items;
export const cuisineById = new Map(CUISINE_RECIPES.map((recipe) => [recipe.id, recipe]));
export const cuisineByName = new Map(CUISINE_RECIPES.map((recipe) => [recipe.name, recipe]));

const ingredientByName = new Map(PANTRY_OPTIONS.filter((option) => !option.isCategory)
  .map(({ label, id }) => [label, id]));
const ingredientByCropItem = new Map(Object.values(cropData.crops).flatMap(({ ingredientId, fruits }) =>
  Object.values(fruits).map((id) => [String(id), ingredientId.replaceAll('-', '_') as IngredientId] as const)));

// 拾贝粥 lists the cooking catalog's full shellfish group, alongside its grain group.
const shellfishIds = new Set(cookingDetails['拾贝粥'].slotItems.flat()
  .filter((id) => creatureById.get(id)?.kind === 'shore'));
const minimumQuality = { normal: 0, purple: 2, gold: 3 };

function pantryForItem(itemId: string, name: string, appliance?: CookingApplianceId) {
  const ingredient = ingredientByCropItem.get(itemId) ?? ingredientByName.get(name);
  if (ingredient === 'corn') return expandPantrySelection(['corn', 'any_grain'], appliance);
  if (ingredient) return expandPantrySelection([ingredient], appliance);
  if (creatureById.get(itemId)?.kind === 'fish') return expandPantrySelection(['any_fish'], appliance);
  if (shellfishIds.has(itemId)) return expandPantrySelection(['shellfish'], appliance);
  if (creatureById.get(itemId)?.kind === 'shore') return expandPantrySelection(['any_seafood'], appliance);
  return expandPantrySelection([], appliance);
}

export function recipeUsesItem(recipe: CuisineRecipe, itemId: string) {
  if (!Object.prototype.hasOwnProperty.call(cookingItems, itemId)) return false;
  if (recipe.appliance === 'juicer' && creatureById.get(itemId)?.kind === 'fish') return false;

  const detail = cookingDetails[recipe.name];
  if (detail) return detail.slotItems.some((slot) => slot.includes(itemId));
  if (!recipe.ingredients.length) return false;

  const item = cookingItems[itemId];
  const pantry = pantryForItem(itemId, item.name, recipe.appliance);
  return recipe.ingredients.some((slot) =>
    item.quality >= minimumQuality[slot.quality] && slot.accepts.some((accepted) => pantry.has(accepted)));
}

export function relatedRecipes(recipe: CuisineRecipe) {
  const itemIds = new Set(cookingDetails[recipe.name]?.slotItems.flat() ?? []);
  const accepts = new Set(recipe.ingredients.flatMap((slot) => slot.accepts));
  return CUISINE_RECIPES.filter((candidate) => candidate.id !== recipe.id).map((candidate) => {
    const items = new Set(cookingDetails[candidate.name]?.slotItems.flat() ?? []);
    const common = [...itemIds].filter((id) => items.has(id)).length;
    const sharedSlots = candidate.ingredients.filter((slot) => slot.accepts.some((id) => accepts.has(id))).length;
    return { candidate, common, sharedSlots };
  }).filter(({ common, sharedSlots }) => common || sharedSlots)
    .sort((a, b) => b.common - a.common || b.sharedSlots - a.sharedSlots)
    .slice(0, 12)
    .map(({ candidate }) => candidate);
}
