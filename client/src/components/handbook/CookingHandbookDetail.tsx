import { cookingMaterialName } from '@/utils/cookingMaterialName';
import { DisclosureChevron } from '@/components/ui/Disclosure';
import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { uiLanguage } from '@/i18n';
import { RotateCcw } from 'lucide-react';
import {
  getApplianceLabel,
  getCategoryLabel,
  getQualityLabel,
  getRecipeDetailNote,
  getRecipeName,
  getRecipeNote,
  getSlotLabel,
  type CuisineRecipe,
} from '@/utils/cuisineRecipes';
import { getSlotCandidateMaterials, type SlotSelections } from '@/utils/materialPrices';
import { handbookName, handbookRecipeDescription } from '@/utils/handbook';
import { cookingDetails, cookingItems, relatedRecipes } from '@/utils/handbookCooking';
import { neighborById, neighbors } from '@/utils/handbookNeighbors';
import { CookingSale } from './CookingSale';
import { saleIngredients } from '@/utils/cookingSale';
import { CookingSlotPicker } from '../CookingSlotPicker';
import { HandbookHero, HandbookLink, HandbookSection, handbookControl } from './HandbookUI';

interface Props {
  recipe: CuisineRecipe;
  owned: ReadonlySet<string>;
  buff: ReactNode;
  onToggleOwned: () => void;
  onRecipe: (id: string) => void;
  onIngredient: (id: string) => void;
  onNeighbor?: (id: string) => void;
  /** 当前账号下的菜谱状态，可点击修改 */
  statusSlot?: ReactNode;
}

export function CookingHandbookDetail({
  recipe,
  owned,
  buff,
  onToggleOwned,
  onRecipe,
  onIngredient,
  onNeighbor,
  statusSlot,
}: Props) {
  const { t, i18n } = useTranslation();
  const language = uiLanguage(i18n.resolvedLanguage ?? i18n.language);
  const [expanded, setExpanded] = useState<number[]>([]);
  const detail = cookingDetails[recipe.name];
  const similar = useMemo(() => relatedRecipes(recipe), [recipe]);
  const slotCandidates = useMemo(
    () => recipe.ingredients.map((slot) => getSlotCandidateMaterials(slot, recipe.appliance)),
    [recipe.ingredients, recipe.appliance],
  );
  const [slotSelections, setSlotSelections] = useState<SlotSelections>({});
  const selectMaterial = (index: number, id: number | null) => {
    setSlotSelections(previous => {
      const next = { ...previous };
      if (id === null) delete next[index];
      else next[index] = id;
      return next;
    });
  };
  const saleItems = saleIngredients(recipe, slotSelections);
  const hasCustomSlots = Object.keys(slotSelections).length > 0;
  const learned = owned.has(recipe.id);
  const category = getCategoryLabel(recipe.category);
  const quality = getQualityLabel(recipe.quality);
  const name = getRecipeName(recipe);
  const level = detail?.level ? t('handbook.cookingLevel', { level: detail.level }) : null;
  // unlockSource is a neighbor's Chinese name; show it in the UI language.
  const unlockNeighbor = detail?.unlockSource
    ? neighbors.find((neighbor) => neighbor.names['zh-CN'] === detail.unlockSource)
    : undefined;
  const unlockSource = unlockNeighbor ? handbookName(unlockNeighbor.names, language) : detail?.unlockSource;
  const unlock =
    unlockSource ||
    level ||
    (detail?.unlockKind === 'freeCooking' ? t('handbook.freeCooking') : getRecipeNote(recipe)) ||
    t('handbook.recipeSource');

  return (
    <div className="space-y-4">
      <HandbookHero
        name={name}
        icon={recipe.name}
        caption={
          detail && language.toLowerCase().startsWith('zh')
            ? [detail.enName, detail.twName].filter(Boolean).join(' · ')
            : undefined
        }
      >
        <p className="text-sm font-semibold text-text-primary">
          {category} · {quality}
        </p>
        {detail?.description && (
          <p className="text-sm text-text-secondary">
            {handbookRecipeDescription(recipe.name, detail.description, language)}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2 text-sm tabular-nums">
          {recipe.stamina !== null && <span>{t('handbook.stamina', { value: recipe.stamina })}</span>}
          {buff}
        </div>
        <div className="flex flex-wrap gap-2 text-sm">
          <span className="rounded-md bg-bg-panel border border-border px-2.5 py-1 text-xs">
            {getApplianceLabel(recipe.appliance)}
          </span>
          <span className="rounded-md bg-bg-panel border border-border px-2.5 py-1 text-xs">
            {level || unlock}
          </span>
          {statusSlot}
          <button
            type="button"
            aria-pressed={learned}
            onClick={onToggleOwned}
            className={handbookControl}
          >
            {t(learned ? 'handbook.unlocked' : 'handbook.markUnlocked')}
          </button>
        </div>
      </HandbookHero>

      <HandbookSection title={t('handbook.ingredients')}>
        <p className="text-sm font-medium">
          {recipe.ingredients.length
            ? `${recipe.ingredients.map(getSlotLabel).join(' + ')} → ${name}`
            : t('cookingWorkbench.noFixedIngredients')}
        </p>

        {recipe.ingredients.length > 0 && (
          <details className="rounded-md border border-border bg-bg-canvas p-3 space-y-2 text-xs text-text-secondary">
            <summary className="cursor-pointer font-semibold text-accent">{t('cookingWorkbench.salePreview')}</summary>
            <div className="flex flex-wrap items-center gap-2">
              {recipe.ingredients.map((slot, idx) => (
                <div key={`${recipe.id}-detail-slot-${idx}`} className="inline-flex items-center gap-1.5">
                  {idx > 0 && <span className="text-xs font-bold text-text-muted">+</span>}
                  <CookingSlotPicker
                    slot={slot}
                    candidates={slotCandidates[idx]}
                    selectedId={slotSelections[idx] ?? null}
                    onSelect={(materialId) => selectMaterial(idx, materialId)}
                  />
                </div>
              ))}
            </div>
            {hasCustomSlots && (
              <button type="button" onClick={() => setSlotSelections({})}
                className="inline-flex items-center gap-1 text-xs text-accent hover:underline">
                <RotateCcw className="h-3 w-3" />
                {t('cookingWorkbench.resetDishCustom')}
              </button>
            )}
            <CookingSale key={hasCustomSlots ? 'selected' : 'default'} items={saleItems} />
          </details>
        )}

        {(detail?.notes ?? []).map((note) => (
          <p className="text-xs text-text-secondary" key={note}>
            {getRecipeDetailNote(note)}
          </p>
        ))}

        {detail?.slotItems.map((ids, index) => {
          if (!ids.length) return null;
          const open = expanded.includes(index);
          return (
            <div key={index} className="space-y-2 rounded-md border border-border p-3">
              <h4 className="text-xs font-semibold text-text-secondary">
                {t('handbook.ingredientSlot', { index: index + 1, count: ids.length })}
              </h4>
              <div className="flex flex-wrap gap-2">
                {(open ? ids : ids.slice(0, 8)).map((id) => {
                  const item = cookingItems[id];
                  return (
                    item && (
                      <HandbookLink key={id} icon={item.name} onClick={() => onIngredient(id)}>
                        {cookingMaterialName(id, item.name, language)}{' '}
                        · {item.price}
                      </HandbookLink>
                    )
                  );
                })}
              </div>
              {ids.length > 8 && (
                <button
                  type="button"
                  className={handbookControl}
                  aria-expanded={open}
                  onClick={() =>
                    setExpanded((previous) =>
                      open ? previous.filter((value) => value !== index) : [...previous, index],
                    )
                  }
                >
                  <DisclosureChevron expanded={open} />
                  {t(open ? 'handbook.collapse' : 'handbook.expand', { count: ids.length })}
                </button>
              )}
            </div>
          );
        })}
      </HandbookSection>

      <HandbookSection title={t('handbook.recipeProgress')}>
        <p className="text-sm">{unlock}</p>
        {detail?.learnXp != null && (
          <p className="text-sm">{t('handbook.learnXp', { value: detail.learnXp })}</p>
        )}
        {detail?.cookXp != null && (
          <p className="text-sm">{t('handbook.cookXp', { value: detail.cookXp })}</p>
        )}
      </HandbookSection>

      {detail && (
        <HandbookSection title={t('handbook.gifts')}>
          {detail.favor != null && (
            <p className="text-sm">{t('handbook.favor', { value: detail.favor })}</p>
          )}
          {(
            [
              ['喜爱', 'love'],
              ['好感', 'like'],
              ['反感', 'dislike'],
            ] as const
          ).map(([response, key]) => {
            const matches = detail.giftReactions.flatMap(({ neighborId, rules }) => {
              const neighbor = neighborById.get(neighborId);
              const applicable = rules.filter((rule) => rule.response === response);
              return neighbor && applicable.length ? [{ neighbor, applicable }] : [];
            });
            if (!matches.length) return null;
            return (
              <div key={key} className="space-y-2">
                <h4 className="text-xs font-semibold text-text-secondary">
                  {t(`handbook.${key}`)}
                </h4>
                <div className="flex flex-wrap gap-2">
                  {matches.map(({ neighbor, applicable }) => (
                    <HandbookLink
                      key={neighbor.id}
                      icon={neighbor.names['zh-CN']}
                      onClick={onNeighbor && (() => onNeighbor(neighbor.id))}
                    >
                      {handbookName(neighbor.names, language)} ·{' '}
                      {applicable.map((rule) => handbookName(rule.names, language)).join(' · ')}
                    </HandbookLink>
                  ))}
                </div>
              </div>
            );
          })}
          <p className="text-xs text-text-secondary">{t('handbook.giftTags')}</p>
        </HandbookSection>
      )}

      {similar.length > 0 && (
        <HandbookSection title={t('handbook.relatedRecipes')}>
          <div className="flex flex-wrap gap-2">
            {similar.map((item) => (
              <HandbookLink key={item.id} icon={item.name} onClick={() => onRecipe(item.id)}>
                {getRecipeName(item)} {owned.has(item.id) && '✓'}
              </HandbookLink>
            ))}
          </div>
        </HandbookSection>
      )}
    </div>
  );
}
