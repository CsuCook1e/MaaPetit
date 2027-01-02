import i18n from '@/i18n';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { FlowerBreedingChart, buildFamilyTree } from '../src/features/flowers/FlowerBreedingChart';
import {
  FLOWER_FAMILIES,
  canToggleMultiRecipe,
  getFamilyRecipes,
  type FlowerRecipe,
} from '../src/catalog/flowerHybrid';

describe('buildFamilyTree', () => {
  it('covers every flower family, including petunia recipes', () => {
    for (const fam of FLOWER_FAMILIES) {
      const recipes = getFamilyRecipes(fam.id);
      const tree = buildFamilyTree(fam.id);
      if (recipes.length === 0) {
        expect(tree.nodes, fam.id).toEqual([]);
        expect(tree.edges, fam.id).toEqual([]);
        continue;
      }
      expect(tree.edges.length, fam.id).toBeGreaterThan(0);
      expect(tree.nodes.length, fam.id).toBeGreaterThan(0);
      const resultColors = new Set(tree.nodes.filter((n) => n.recipe).map((n) => n.color));
      for (const recipe of recipes) {
        expect(resultColors.has(recipe.result), fam.id + ':' + recipe.id).toBe(true);
      }
      const maxCol = Math.max(...tree.nodes.map((n) => n.col));
      const gens = tree.nodes.map((n) => n.col);
      expect(maxCol).toBeGreaterThanOrEqual(0);
      expect(new Set(gens).size).toBe(maxCol + 1);
    }
    expect(getFamilyRecipes('petunia').map((r) => [r.parentA, r.parentB, r.result])).toEqual([
      ['white', 'red', 'morning_glory'],
      ['white', 'purple', 'light_purple'],
      ['light_purple', 'light_purple', 'light_blue'],
    ]);
    const petuniaTree = buildFamilyTree('petunia');
    expect(petuniaTree.edges).toHaveLength(6);
    expect(new Set(petuniaTree.edges.map((e) => e.to.color))).toEqual(new Set(['morning_glory', 'light_purple', 'light_blue']));
  });

  it('attaches recipes to stub product nodes so they stay selectable', () => {
    const withStubs = FLOWER_FAMILIES.map((f) => buildFamilyTree(f.id)).find((tree) =>
      tree.nodes.some((n) => n.kind === 'stub'),
    );
    expect(withStubs).toBeDefined();
    const stubs = withStubs!.nodes.filter((n) => n.kind === 'stub');
    for (const stub of stubs) {
      expect(stub.recipe, stub.key).toBeDefined();
      expect(stub.recipe?.result).toBe(stub.color);
    }
  });
});

describe('FlowerBreedingChart multi-recipe UI', () => {
  it('renders petunia recipes instead of the pending formula placeholder', () => {
    const html = renderToStaticMarkup(
      createElement(FlowerBreedingChart, {
        family: 'petunia',
        activeRecipes: [],
        onSelectRecipe: () => undefined,
      }),
    );
    expect(html).not.toContain(i18n.t('handbook.pendingFormula'));
    expect(html).toContain('Morning Glory');
    expect(html).toContain('Light Purple');
    expect(html).toContain('Light Blue');
  });

  it('keeps single-select body click and exposes multi toggle affordance', () => {
    let primary: FlowerRecipe | undefined;
    let candidate: FlowerRecipe | undefined;
    let family = FLOWER_FAMILIES[0].id;
    for (const fam of FLOWER_FAMILIES) {
      const recipes = getFamilyRecipes(fam.id);
      for (const recipe of recipes) {
        const other = recipes.find((r) => r.id !== recipe.id && canToggleMultiRecipe([recipe], r));
        if (other) {
          family = fam.id;
          primary = recipe;
          candidate = other;
          break;
        }
      }
      if (primary && candidate) break;
    }
    expect(primary).toBeDefined();
    expect(candidate).toBeDefined();

    const html = renderToStaticMarkup(
      createElement(FlowerBreedingChart, {
        family,
        activeRecipes: [primary!],
        onSelectRecipe: (_recipe: FlowerRecipe) => undefined,
        onToggleMultiRecipe: (_recipe: FlowerRecipe) => undefined,
      }),
    );

    expect(html).toContain(i18n.t('flowerWorkbench.multiRecipeAddTitle'));
    expect(html).toContain(i18n.t('flowerWorkbench.breedingChartRarityLegend'));
    expect(html).toContain(i18n.t('handbook.labels.common'));
    expect(html).toContain(i18n.t('handbook.labels.gold'));
    expect(canToggleMultiRecipe([primary!], candidate!)).toBe(true);
    expect(canToggleMultiRecipe([primary!, candidate!], candidate!)).toBe(true);

    // 多色混种开关启用时，右侧留出额外画布宽度，避免最右列外挂按钮裁切
    const singleOnlyHtml = renderToStaticMarkup(
      createElement(FlowerBreedingChart, {
        family,
        activeRecipes: [primary!],
        onSelectRecipe: (_recipe: FlowerRecipe) => undefined,
      }),
    );
    const widthOf = (markup: string) => Number(markup.match(/width:(\d+(?:\.\d+)?)px/)?.[1] ?? 0);
    expect(widthOf(html)).toBeGreaterThan(widthOf(singleOnlyHtml));

    // 多色已选态移出按钮自带不透明 bg-bg-primary 底层，避免压在折线上透色
    const multiActiveHtml = renderToStaticMarkup(
      createElement(FlowerBreedingChart, {
        family,
        activeRecipes: [primary!, candidate!],
        onSelectRecipe: (_recipe: FlowerRecipe) => undefined,
        onToggleMultiRecipe: (_recipe: FlowerRecipe) => undefined,
      }),
    );
    const removeTitle = i18n.t('flowerWorkbench.multiRecipeRemoveTitle').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect(multiActiveHtml).toContain(i18n.t('flowerWorkbench.multiRecipeRemoveTitle'));
    expect(multiActiveHtml).toMatch(new RegExp(`aria-label="${removeTitle}"[^>]*bg-bg-primary`));
  });
});
