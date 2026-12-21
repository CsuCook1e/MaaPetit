import { describe, expect, it } from 'vitest';
import {
  MATERIAL_PRICES,
  getMaterialByName,
  getMaterialCookingCost,
  getMaterialSellPrice,
  getSlotCandidateMaterials,
  getSlotMaterialPrice,
  getSlotPricingMaterials,
} from '@/utils/materialPrices';
import {
  CUISINE_RECIPES,
  filterRecipes,
  formatMaterialCost,
  formatStaminaPerCoin,
  getRecipeMaterialCost,
  getStaminaPerCoin,
  type CuisineRecipe,
} from '@/utils/cuisineRecipes';

function findRecipe(name: string): CuisineRecipe {
  const found = CUISINE_RECIPES.find((r) => r.name === name);
  if (!found) {
    throw new Error(`Recipe not found: ${name}`);
  }
  return found;
}

describe('materialPrices dataset', () => {
  it('loads all 616 material entries with unique IDs and valid star prices', () => {
    expect(MATERIAL_PRICES.length).toBe(616);
    const ids = new Set(MATERIAL_PRICES.map((m) => m.id));
    expect(ids.size).toBe(MATERIAL_PRICES.length);

    for (const entry of MATERIAL_PRICES) {
      const isCreature =
        entry.category === 'aquatic' ||
        entry.category === 'coastal' ||
        entry.category === 'terrestrial';
      if (isCreature) {
        expect(entry.sellPrices).toHaveLength(3);
        const [s1, s2, s3] = entry.sellPrices as readonly [number, number, number];
        expect(s1).toBeGreaterThan(0);
        expect(s2).toBeGreaterThanOrEqual(s1);
        expect(s3).toBeGreaterThanOrEqual(s2);
      } else {
        expect(entry.sellPrices).toHaveLength(1);
        expect(entry.sellPrices[0]).toBeGreaterThan(0);
      }
    }
  });

  it('resolves 1/2/3 star sell prices for creatures and buyPrice=10 for meat/egg/milk', () => {
    const koi = getMaterialByName('三色锦鲤');
    expect(koi).toBeDefined();
    expect(getMaterialSellPrice(koi!, 1)).toBe(35);
    expect(getMaterialSellPrice(koi!, 2)).toBe(39);
    expect(getMaterialSellPrice(koi!, 3)).toBe(46);

    for (const name of ['肉', '蛋', '奶']) {
      const item = getMaterialByName(name);
      expect(item).toBeDefined();
      expect(getMaterialSellPrice(item!, 1)).toBe(2);
      expect(item!.buyPrice).toBe(10);
      expect(getMaterialCookingCost(item!, 1)).toBe(10);
    }
  });
});

describe('cuisine slot & recipe material pricing', () => {
  it('uses only low-quality normal fish for 時鱼汤 (excludes purple/gold fish)', () => {
    const soup = findRecipe('时鱼汤');
    const slot = soup.ingredients[0];
    const cands = getSlotPricingMaterials(slot);

    expect(cands.length).toBe(30);
    expect(cands.every((c) => c.quality === 0)).toBe(true);

    // 下拉候选 = 该槽所有可放材料（含紫/金），与计价候选分离
    const allCands = getSlotCandidateMaterials(slot);
    expect(allCands.length).toBeGreaterThan(cands.length);
    expect(allCands.some((c) => c.quality === 2)).toBe(true);
    expect(allCands.some((c) => c.quality === 3)).toBe(true);

    const detail = getSlotMaterialPrice(slot);
    expect(detail.price).toBe(14);
    expect(getRecipeMaterialCost(soup)).toBeCloseTo(28, 5);
    expect(formatMaterialCost(getRecipeMaterialCost(soup)!)).toBe('28');
    expect(getStaminaPerCoin(soup)).toBeCloseTo(40 / 28, 5);
    expect(formatStaminaPerCoin(getStaminaPerCoin(soup)!)).toBe('1.43');
  });

  it('prices 和煦花果茶 with forage fruits and basic flowers only (total 4)', () => {
    const tea = findRecipe('和煦花果茶');
    const fruitOrFlower = getSlotPricingMaterials(tea.ingredients[0]);
    // 计价表：采摘野果(5) + 基础花(42)，不含培育作物
    expect(fruitOrFlower.length).toBe(47);
    expect(fruitOrFlower.every((c) => c.category === 'forage' || c.category === 'flower')).toBe(
      true,
    );
    expect(fruitOrFlower.every((c) => getMaterialCookingCost(c) === 2)).toBe(true);

    const basicFlowerCands = getSlotPricingMaterials(tea.ingredients[1]);
    expect(basicFlowerCands.length).toBe(42);
    expect(basicFlowerCands.every((c) => c.quality === 0 && c.sellPrices[0] === 2)).toBe(true);

    expect(getRecipeMaterialCost(tea)).toBeCloseTo(4, 5);
    expect(formatMaterialCost(getRecipeMaterialCost(tea)!)).toBe('4');
    expect(getStaminaPerCoin(tea)).toBeCloseTo(30 / 4, 5);
    expect(formatStaminaPerCoin(getStaminaPerCoin(tea)!)).toBe('7.50');
  });

  it('excludes stunted (瘦小) crops from pricing but keeps specific normal crops & purple flowers', () => {
    // 甜瓜珍色花茶: 甜瓜(普通 24) + 鲜花(紫 48) + 甜瓜(普通 24) = 96
    const melonTea = findRecipe('甜瓜珍色花茶');
    const melonCands = getSlotPricingMaterials(melonTea.ingredients[0]);
    expect(melonCands.map((c) => c.name)).toEqual(['甜瓜']);
    expect(melonCands.some((c) => c.name.startsWith('瘦小'))).toBe(false);
    expect(getSlotPricingMaterials(melonTea.ingredients[2]).map((c) => c.name)).toEqual(['甜瓜']);

    // 但下拉候选包含瘦小/紫/金甜瓜
    const melonAll = getSlotCandidateMaterials(melonTea.ingredients[0]);
    expect(melonAll.some((c) => c.name === '瘦小甜瓜')).toBe(true);
    expect(melonAll.some((c) => c.quality === 3)).toBe(true);

    const purpleFlowerCands = getSlotCandidateMaterials(melonTea.ingredients[1]);
    // 紫槽 = 最低品质特优，接受 16 种紫花 + 7 种金花
    expect(purpleFlowerCands.length).toBe(23);
    expect(purpleFlowerCands.every((c) => c.quality === 2 || c.quality === 3)).toBe(true);
    const purpleOnly = getSlotPricingMaterials(melonTea.ingredients[1]);
    expect(purpleOnly.filter((c) => c.quality === 2).every((c) => c.sellPrices[0] === 48)).toBe(
      true,
    );
    expect(Math.min(...purpleOnly.map((c) => getMaterialCookingCost(c)))).toBe(48);

    expect(getRecipeMaterialCost(melonTea)).toBeCloseTo(96, 5);
    expect(formatMaterialCost(getRecipeMaterialCost(melonTea)!)).toBe('96');
    expect(getStaminaPerCoin(melonTea)).toBeCloseTo(70 / 96, 5);

    // 露营方便烤鱼: 紫鱼(最低 30) + 普通鱼(最低 14) = 44
    const campfish = findRecipe('露营方便烤鱼');
    expect(getRecipeMaterialCost(campfish)).toBeCloseTo(44, 5);
  });

  it('prices 肉饼蒸蛋 using buyPrice=10 for meat and egg (total 20, eff 1.75)', () => {
    const dish = findRecipe('肉饼蒸蛋');
    expect(getRecipeMaterialCost(dish)).toBeCloseTo(20, 5);
    expect(getStaminaPerCoin(dish)).toBeCloseTo(35 / 20, 5);
    expect(formatStaminaPerCoin(getStaminaPerCoin(dish)!)).toBe('1.75');
  });

  it('computes positive cost & efficiency for all 153 fixed-slot recipes and null for miracle/mysterious', () => {
    let pricedCount = 0;
    let nullCount = 0;

    for (const recipe of CUISINE_RECIPES) {
      const cost = getRecipeMaterialCost(recipe);
      const eff = getStaminaPerCoin(recipe);

      if (recipe.category === 'miracle' || recipe.category === 'mysterious') {
        expect(cost).toBeNull();
        expect(eff).toBeNull();
        nullCount++;
      } else {
        expect(cost, `missing cost for ${recipe.name}`).not.toBeNull();
        expect(cost!).toBeGreaterThan(0);
        expect(eff, `missing efficiency for ${recipe.name}`).not.toBeNull();
        expect(eff!).toBeGreaterThan(0);
        pricedCount++;
      }
    }

    expect(pricedCount).toBe(153);
    expect(nullCount).toBe(12);
  });

  it('places mysterious and miracle dishes at the very bottom when sorting by efficiency or price', () => {
    const byEff = filterRecipes({ sortBy: 'efficiency_desc' });
    const tailEff = byEff.slice(-12);
    expect(tailEff.every((r) => r.category === 'miracle' || r.category === 'mysterious')).toBe(
      true,
    );

    // Check monotonic non-increasing efficiency across the first 153 recipes
    for (let i = 1; i < 153; i++) {
      expect(getStaminaPerCoin(byEff[i - 1])!).toBeGreaterThanOrEqual(
        getStaminaPerCoin(byEff[i])! - 1e-9,
      );
    }

    const byPrice = filterRecipes({ sortBy: 'price_desc' });
    const tailPrice = byPrice.slice(-12);
    expect(tailPrice.every((r) => r.category === 'miracle' || r.category === 'mysterious')).toBe(
      true,
    );
    for (let i = 1; i < 153; i++) {
      expect(getRecipeMaterialCost(byPrice[i - 1])!).toBeGreaterThanOrEqual(
        getRecipeMaterialCost(byPrice[i])! - 1e-9,
      );
    }
  });
});
