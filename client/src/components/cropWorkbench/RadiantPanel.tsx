import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Check, Flower2, Minus, Plus } from 'lucide-react';
import clsx from 'clsx';
import { localizedItemName } from '@/utils/handbook';
import {
  CROP_CATALOG, MUTANT_COLOR_TAGS, RADIANT_PITY_TABLE, evaluateRadiantProbabilities,
  getColorTagDisplay, getColorTagInfo, localizeCropPlantName, type CropDef, type MutantColorTag,
} from '@/utils/cropPlanting';
import type { FlowerColorId, FlowerFamilyId } from '@/utils/flowerHybrid';
import { getFlowerDisplayName } from '@/utils/flowerLabels';
import { HandbookItemIcon } from '../handbook/HandbookItemIcon';
import { SelectDropdown } from '../ui/SelectDropdown';
import { handbookControl, handbookSelected } from '../handbook/HandbookUI';
import { useCropLabels } from './useCropLabels';
import { FormationGuide, type FormationId } from './FormationGuide';

const emptyTags: Record<MutantColorTag, number> = {
  变异红: 0, 变异黄: 0, 变异绿: 0, 变异青: 0, 变异蓝: 0, 变异紫: 0,
};

export function useRadiantInputs() {
  const [selection, setSelection] = useState({ crop: CROP_CATALOG[1] ?? CROP_CATALOG[0], index: 0 });
  const [surroundingTags, setSurroundingTags] = useState(emptyTags);
  const [formationId, setFormationId] = useState<FormationId>('radiant');
  return {
    selectedCrop: selection.crop,
    selectedMutantIdx: selection.index,
    onSelect: (crop: CropDef, index: number) => setSelection({ crop, index }),
    surroundingTags, setSurroundingTags, formationId, setFormationId,
  };
}

// 跨过断点时卸载旧控件及其菜单。键盘焦点随作物选择器切换，不打断其他输入。
function useCropPickerLayout() {
  const picker = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    const node = picker.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    if (restoreFocus.current) {
      node.querySelector<HTMLButtonElement>(compact ? '[role="combobox"]' : '[aria-pressed="true"]')
        ?.focus({ preventScroll: true });
      restoreFocus.current = false;
    }
    const measure = () => {
      const next = node.offsetWidth < 600;
      if (next === compact) return;
      restoreFocus.current = node.contains(document.activeElement)
        && !!document.activeElement?.matches('[role="combobox"], [aria-pressed]');
      setCompact(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [compact]);
  return { picker, compact };
}

export function RadiantPanel({
  inputs, ownedFruits, pityCount, onPityChange, onDetail, onJumpToFlower,
}: {
  inputs: ReturnType<typeof useRadiantInputs>;
  ownedFruits: ReadonlySet<number>;
  pityCount: number;
  onPityChange: (count: number) => void;
  onDetail: (seedId: number) => void;
  onJumpToFlower?: (family: FlowerFamilyId, color: FlowerColorId) => void;
}) {
  const { t, lang, cropName, cycleTextFor } = useCropLabels();
  const itemSeparator = t('residentAssist.itemSeparator');
  const { picker, compact } = useCropPickerLayout();
  const {
    selectedCrop, selectedMutantIdx, onSelect, surroundingTags, setSurroundingTags, formationId, setFormationId,
  } = inputs;
  const selectedMutant = selectedCrop.mutants[selectedMutantIdx] ?? selectedCrop.mutants[0];
  const crops = CROP_CATALOG.map(crop => ({
    crop,
    name: cropName(crop),
    cycle: crop.singleDay ? t('cropWorkbench.tag1Day') : t('cropWorkbench.tagMulti'),
    owned: crop.mutants.filter(mutant => ownedFruits.has(mutant.fruitId)).length,
  }));

  const radiantEval = useMemo(
    () => evaluateRadiantProbabilities(selectedCrop, pityCount, surroundingTags),
    [selectedCrop, pityCount, surroundingTags],
  );

  function applyOptimalSurroundingForMutant(idx: number) {
    const mutant = selectedCrop.mutants[idx];
    if (!mutant) return;
    onSelect(selectedCrop, idx);
    const tag = mutant.colorTags[0];
    setSurroundingTags(tag ? { ...emptyTags, [tag]: mutant.tagThreshold } : emptyTags);
  }

  return (
    <div className="@container space-y-4">
      {/* 17 种作物选择器 */}
      <div ref={picker} className="mp-surface p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {compact ? (
            <SelectDropdown
              className="flex-1 min-w-0"
              ariaLabel={t('cropWorkbench.selectCropTitle')}
              value={String(selectedCrop.seedId)}
              onReselect={() => onSelect(selectedCrop, 0)}
              options={crops.map(({ crop, name, cycle, owned }) => ({
                value: String(crop.seedId),
                label: name,
                description: owned ? `${cycle} · ${owned}/${crop.mutants.length}` : cycle,
              }))}
              onChange={value => {
                const crop = CROP_CATALOG.find(c => c.seedId === Number(value));
                if (crop) onSelect(crop, 0);
              }}
            />
          ) : (
            <span className="text-sm font-semibold text-text-primary">
              {t('cropWorkbench.selectCropTitle')}
            </span>
          )}
          <button type="button" className={handbookControl} onClick={() => onDetail(selectedCrop.seedId)}>
            <span className="inline-flex items-center gap-2"><HandbookItemIcon name={selectedCrop.name} size={24} />{t('handbook.viewDetails')}</span>
          </button>
          <span className={clsx('text-xs text-text-secondary', compact && 'basis-full')}>
            {t('cropWorkbench.cropSummaryMeta', {
              name: cropName(selectedCrop),
              cycle: cycleTextFor(selectedCrop),
              base: selectedCrop.basePrice,
              king: selectedCrop.kingPrice,
              material: selectedCrop.materialPrice,
            })}
          </span>
        </div>
        {!compact && <div className="flex flex-wrap gap-1.5">
          {crops.map(({ crop, name, cycle, owned }) => {
            const active = crop.seedId === selectedCrop.seedId;
            return (
              <button
                key={crop.seedId}
                type="button"
                aria-pressed={active}
                onClick={() => onSelect(crop, 0)}
                className={clsx(
                  'inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-all',
                  active
                    ? handbookSelected
                    : 'border-border bg-bg-secondary text-text-primary hover:border-accent/45 hover:bg-bg-hover',
                )}
              >
                <HandbookItemIcon name={crop.name} size={24} />
                <span>{name}</span>
                <span
                  className={clsx(
                    'rounded px-1 py-0.5 text-micro font-medium',
                    crop.singleDay ? 'mp-badge-accent' : 'mp-badge-neutral',
                  )}
                >
                  {cycle}
                </span>
                {owned > 0 && (
                  <span className="text-micro font-mono text-text-secondary">
                    {owned}/{crop.mutants.length}
                  </span>
                )}
              </button>
            );
          })}
        </div>}
      </div>

      <div className="grid grid-cols-1 gap-5 @[940px]:grid-cols-12">
        {/* 左侧：4 种焕彩果王诱变计算 + 保底计数 + 经典阵型图解 */}
        <div className="@[940px]:col-span-7 space-y-4">
          {/* 保底计数器 */}
          <div className="mp-surface p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-text-primary">
                  {t('cropWorkbench.pityTitle')}
                </h3>
                <p className="mt-0.5 text-xs text-text-secondary">
                  {t('cropWorkbench.pityDesc')}
                </p>
              </div>
              <span className="rounded-xl bg-accent/15 px-3 py-1 text-sm font-bold text-text-primary tabular-nums">
                {t('cropWorkbench.nextRadiantChance', {
                  pct: Math.round(radiantEval.radiantTriggerProb * 100),
                })}
              </span>
            </div>
            <div className="grid grid-cols-5 gap-1.5">
              {RADIANT_PITY_TABLE.map((row) => {
                const active = pityCount === row.commonCount;
                return (
                  <button
                    key={row.commonCount}
                    type="button"
                    aria-label={t('cropWorkbench.pityStreak', { count: row.commonCount }) + ' · ' + row.radiantPct + '%'}
                    aria-pressed={active}
                    onClick={() => onPityChange(row.commonCount)}
                    className={clsx(
                      'rounded-xl border px-0.5 @[600px]:px-2 py-2 text-center transition-all',
                      active
                        ? handbookSelected
                        : 'border-border bg-bg-secondary text-text-secondary hover:border-accent/45 hover:text-text-primary',
                    )}
                  >
                    <div className="hidden @[600px]:block text-caption font-medium">
                      {t('cropWorkbench.pityStreak', { count: row.commonCount })}
                    </div>
                    <div className="@[600px]:hidden text-caption font-medium">{row.commonCount}</div>
                    <div className="mt-0.5 text-sm font-bold tabular-nums">
                      {row.radiantPct}%
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 4 种焕彩果王诱变卡片 */}
          <div className="mp-surface p-4 space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-text-primary">
                {t('cropWorkbench.radiantVariantsTitle', { name: cropName(selectedCrop) })}
              </h3>
              <span className="text-xs text-text-secondary">
                {t('cropWorkbench.clickVariantHint')}
              </span>
            </div>

            <div className="grid grid-cols-1 gap-2.5 @[600px]:grid-cols-2">
              {radiantEval.entries.map((entry, idx) => {
                const isSelected = idx === selectedMutantIdx;
                const isOwned = ownedFruits.has(entry.mutant.fruitId);
                return (
                  <div
                    key={entry.mutant.fruitId}
                    className={clsx(
                      'relative cursor-pointer rounded-xl border p-3.5 space-y-2.5 transition-all',
                      isSelected
                        ? handbookSelected
                        : 'border-border bg-bg-secondary/75 hover:border-accent/45',
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button type="button" aria-pressed={isSelected}
                            onClick={() => onSelect(selectedCrop, idx)}
                            className="text-sm text-left font-bold text-text-primary after:absolute after:inset-0 after:rounded-xl">
                            {localizedItemName(entry.mutant.name, undefined, lang)}
                          </button>
                          {entry.mutant.isMaterial && (
                            <span className="rounded bg-warning/20 px-1.5 py-0.5 text-micro font-bold text-text-primary">
                              {t('cropWorkbench.rareMaterialTag')}
                            </span>
                          )}
                          {isOwned && <Check className="h-3.5 w-3.5 text-success" />}
                        </div>
                        <p className="mt-0.5 text-xs text-text-secondary tabular-nums">
                          {t('cropWorkbench.sellPriceLabel', { price: entry.mutant.price })}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => applyOptimalSurroundingForMutant(idx)}
                        className="relative mp-btn mp-btn-xs shrink-0"
                      >
                        {t('cropWorkbench.simulateInduce')}
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="text-text-secondary">
                        {t('cropWorkbench.needAround', {
                          count: entry.mutant.tagThreshold,
                        })}
                      </span>
                      {entry.mutant.colorTags.map((tag) => {
                        const info = getColorTagInfo(tag);
                        return (
                          <span
                            key={tag}
                            className="inline-flex items-center gap-1 rounded-full border border-border bg-bg-primary px-2 py-0.5 text-caption font-semibold text-text-primary"
                          >
                            <span aria-hidden="true" className="h-2 w-2 rounded-full" style={{ backgroundColor: info.bg }} />
                            {getColorTagDisplay(tag)}
                          </span>
                        );
                      })}
                      <span
                        className={clsx(
                          'ml-auto rounded px-1.5 py-0.5 text-caption font-semibold tabular-nums',
                          entry.boosted
                            ? 'bg-success/15 text-text-primary'
                            : 'bg-bg-tertiary text-text-secondary',
                        )}
                      >
                        {entry.matchedCount}/{entry.mutant.tagThreshold}{' '}
                        {entry.boosted
                          ? t('cropWorkbench.boostActive')
                          : t('cropWorkbench.boostInactive')}
                      </span>
                    </div>

                    <div className="space-y-1 text-caption tabular-nums">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-text-secondary">{t('cropWorkbench.radiantShareLabel')}</span>
                        <span className="font-mono font-bold text-text-primary">
                          {(entry.shareWhenRadiant * 100).toFixed(1)}%
                        </span>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-bg-tertiary">
                        <div
                          className={clsx(
                            'h-full rounded-full transition-all',
                            entry.boosted ? 'bg-success' : 'bg-accent',
                          )}
                          style={{ width: `${Math.min(100, entry.shareWhenRadiant * 100)}%` }}
                        />
                      </div>
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-text-secondary">{t('cropWorkbench.variantGivenKing')}</span>
                        <span className="font-mono font-bold text-text-primary">
                          {(entry.overallProb * 100).toFixed(1)}%
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* 九宫格周围 1 格颜色植株手动模拟器 */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-text-primary">
                  {t('cropWorkbench.surroundingSimTitle')}
                </span>
                <button
                  type="button"
                  onClick={() => setSurroundingTags(emptyTags)}
                  className="text-text-secondary hover:underline"
                >
                  {t('cropWorkbench.resetZero')}
                </button>
              </div>
              <div className="grid grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-2">
                {MUTANT_COLOR_TAGS.map((tagInfo) => {
                  const cnt = surroundingTags[tagInfo.tag] ?? 0;
                  return (
                    <div
                      key={tagInfo.tag}
                      className="flex items-center justify-between gap-1.5 rounded-lg border border-border bg-bg-primary px-2 py-1.5"
                    >
                      <span
                        className="inline-flex items-center gap-1 rounded-full border border-border bg-bg-primary px-2 py-0.5 text-caption font-semibold text-text-primary"
                      >
                        <span aria-hidden="true" className="h-2 w-2 rounded-full" style={{ backgroundColor: tagInfo.bg }} />
                        {getColorTagDisplay(tagInfo.tag)}
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={cnt === 0}
                          aria-label={t('cropWorkbench.decreaseCount', { name: getColorTagDisplay(tagInfo.tag) })}
                          onClick={() =>
                            setSurroundingTags((prev) => ({
                              ...prev,
                              [tagInfo.tag]: Math.max(0, (prev[tagInfo.tag] ?? 0) - 1),
                            }))
                          }
                          className="rounded border border-border bg-bg-secondary p-0.5 text-text-secondary hover:text-text-primary disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <Minus className="h-3 w-3" />
                        </button>
                        <span className="w-5 text-center font-mono text-xs font-bold tabular-nums">
                          {cnt}
                        </span>
                        <button
                          type="button"
                          disabled={cnt >= 8}
                          aria-label={t('cropWorkbench.increaseCount', { name: getColorTagDisplay(tagInfo.tag) })}
                          onClick={() =>
                            setSurroundingTags((prev) => ({
                              ...prev,
                              [tagInfo.tag]: Math.min(8, (prev[tagInfo.tag] ?? 0) + 1),
                            }))
                          }
                          className="rounded border border-border bg-bg-secondary p-0.5 text-text-secondary hover:text-text-primary disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <Plus className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        {/* 右侧：诱变植株速查（可跳转花朵杂交） + 4 种标准种植阵型图解 */}
        <div className="@[940px]:col-span-5 space-y-4">
          {/* 目标焕彩所需颜色标签的真实植株列表 + 一键跳转花朵杂交工作台 */}
          {selectedMutant && (
            <div className="mp-surface p-4 space-y-3.5">
              <div className="flex items-center gap-2">
                <Flower2 className="h-4.5 w-4.5 text-accent" />
                <h3 className="text-sm font-semibold text-text-primary">
                  {t('cropWorkbench.inducePlantsTitle', { name: localizedItemName(selectedMutant.name, undefined, lang) })}
                </h3>
              </div>
              {selectedMutant.colorTags.map((tag) => {
                const info = getColorTagInfo(tag);
                return (
                  <div
                    key={tag}
                    className="p-3 space-y-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className="inline-flex items-center gap-1 rounded-full border border-border bg-bg-primary px-2.5 py-0.5 text-xs font-semibold text-text-primary"
                      >
                        <span aria-hidden="true" className="h-2 w-2 rounded-full" style={{ backgroundColor: info.bg }} />
                        {getColorTagDisplay(tag)}
                      </span>
                      <span className="text-caption text-text-secondary">
                        {t('cropWorkbench.needCountAroundKing', {
                          count: selectedMutant.tagThreshold,
                        })}
                      </span>
                    </div>

                    {info.flowerLinks.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-caption font-semibold text-text-secondary">
                          {t('cropWorkbench.tagFlowersJumpHint')}
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          {info.flowerLinks.map((link) => (
                            <button
                              key={`${link.family}-${link.color}`}
                              type="button"
                              onClick={() => onJumpToFlower?.(link.family, link.color)}
                              className="mp-btn mp-btn-xs"
                            >
                              <span>{getFlowerDisplayName(link.family, link.color)}</span>
                              <ArrowUpRight className="h-3 w-3" />
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {info.treesAndBushes.length > 0 && (
                      <p className="text-xs text-text-secondary leading-relaxed">
                        <span className="font-semibold text-text-primary">
                          {t('cropWorkbench.tagTreesLabel')}：
                        </span>
                        {info.treesAndBushes.slice(0, 6).map((item) => localizeCropPlantName(item, lang)).join(itemSeparator)}
                      </p>
                    )}

                    {info.crops.length > 0 && (
                      <p className="text-xs text-text-secondary leading-relaxed">
                        <span className="font-semibold text-text-primary">
                          {t('cropWorkbench.tagCropsLabel')}：
                        </span>
                        {info.crops.map((item) => localizeCropPlantName(item, lang)).join(itemSeparator)}
                      </p>
                    )}

                    {info.treesAndBushes.length === 0 && info.crops.length === 0 && (
                      <p className="text-xs text-text-primary">
                        {t('cropWorkbench.flowersOnlyTagWarning')}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <FormationGuide selectedCrop={selectedCrop} selectedMutant={selectedMutant}
            formationId={formationId} onSelect={setFormationId} />
        </div>
      </div>
    </div>
  );
}
