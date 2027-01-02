import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import clsx from 'clsx';
import { Backpack } from 'lucide-react';
import { lastRead } from '@/records/account';
import { useRecordNotice } from '@/records/account/store';
import { useBackpack } from '@/records/inventory/store';
import { presetBackpackSection, resumeBackpackScan, startBackpackScan, stopBackpackScan, toggleBackpackSection, useBackpackScan } from '@/flows/backpackScan';
import { BACKPACK_SECTIONS, INGREDIENT_SECTIONS, type BackpackSectionId } from '@/catalog/backpackTabs';
import { entryOf, everScanned, type Entry, type LastScan as Scan } from '@/records/inventory';
import { timeText } from '@/utils/uiText';
import { ScanControls } from './ScanControls';
import { LivingIconDownloads } from './LivingIconDownloads';
import { RecordLine } from './RecordLine';

/** 按游戏背包的页签叫：那里是「服装」，图鉴和万象收藏里是「服饰」 */
export const SECTION_LABELS: Readonly<Record<BackpackSectionId | 'ingredients', string>> = {
  ingredients: 'bag.ingredients',
  consumables: 'bag.tabConsumables',
  planting: 'bag.tabPlanting',
  creatures: 'bag.tabCreatures',
  clothing: 'bag.tabClothing',
  furniture: 'bag.tabFurniture',
  others: 'bag.tabOthers',
};

/** 背包里有就在图鉴标为已收集的页签 */
const COLLECTED_SECTIONS: readonly BackpackSectionId[] = ['creatures', 'clothing', 'furniture'];

/** 一个页签上次扫描的结果，写成一行 */
function LastScan({ section, scan: { at, whole, unknown, found, unread, old } }: { section: keyof typeof SECTION_LABELS; scan: Scan }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-baseline gap-x-2" data-bag-summary={section}>
      <span className="font-medium text-text-primary">{t('bag.found', { section: t(SECTION_LABELS[section]), count: found })}</span>
      {whole === false && <span className="text-warning" data-mp-tooltip={t('bag.partialNote')}>{t('bag.partial')}</span>}
      {unknown > 0 && <span className="text-warning">{t('bag.unknown', { count: unknown })}</span>}
      {unread > 0 && <span className="text-text-secondary">{t('bag.unread', { count: unread })}</span>}
      {old > 0 && <span className="text-text-secondary" data-mp-tooltip={t('bag.carriedNote')}>{t('bag.carried', { count: old })}</span>}
      <span className="ml-auto tabular-nums text-text-muted">{timeText(at)}</span>
    </div>
  );
}

/** 「扫描背包」按钮和窗口；`section` 是所在的页面要看的页签，默认只扫这些 */
export function BackpackControls({ section }: { section: BackpackSectionId | readonly BackpackSectionId[] }) {
  const { t } = useTranslation();
  const progress = useBackpackScan();
  const { busy, sections } = progress;
  const inventory = useBackpack(lastRead)?.inventory;
  const notice = useRecordNotice(useBackpack);

  /** 选了会读到食材的页签，食材记在料理「库存」 */
  const readsIngredients = sections.some((key) => INGREDIENT_SECTIONS.includes(key));
  const rows: (keyof typeof SECTION_LABELS)[] = [...(readsIngredients ? ['ingredients'] as const : []), ...sections];
  const last = inventory && everScanned(inventory) ? rows.flatMap((key) => {
    const scan = inventory.looks[key];
    return scan ? [<LastScan key={key} section={key} scan={scan} />] : [];
  }) : [];

  return (
    <ScanControls
      name="bag-scan"
      texts="bag"
      icon={Backpack}
      progress={progress}
      onOpen={() => presetBackpackSection(section)}
      onStart={startBackpackScan}
      onResume={resumeBackpackScan}
      onStop={stopBackpackScan}
    >
      <div className="space-y-1.5">
        <div className="font-medium text-text-secondary">{t('bag.scopeLabel')}</div>
        <div className="flex flex-wrap gap-2">
          {BACKPACK_SECTIONS.map((key) => {
            const selected = sections.includes(key);
            return (
              <button
                key={key}
                type="button"
                aria-pressed={selected}
                disabled={busy}
                onClick={() => toggleBackpackSection(key)}
                className={clsx('mp-btn mp-btn-sm transition-colors', selected ? 'mp-btn-selected' : 'text-text-secondary')}
              >
                {t(SECTION_LABELS[key])}
              </button>
            );
          })}
        </div>
      </div>
      <ul className="list-disc space-y-1 pl-4 leading-relaxed text-text-secondary">
        <li>{t('bag.iconNote')}</li>
        {sections.some((key) => COLLECTED_SECTIONS.includes(key)) && <li>{t('bag.collectNote')}</li>}
        {readsIngredients && <li>{t('bag.ingredientNote')}</li>}
      </ul>
      <LivingIconDownloads />
      <RecordLine notice={notice} />
      {last.length > 0 && (
        <div className="space-y-1.5">
          <div className="font-medium text-text-secondary">{t('bag.lastScan')}</div>
          <div className="space-y-1.5 rounded-md border border-border bg-bg-canvas px-3 py-2.5">{last}</div>
        </div>
      )}
    </ScanControls>
  );
}

/** 「背包 ×2」；没看清数量时只说在背包里，沿用的旧数后面标明 */
const compactCount = ({ count, minimum }: Entry) => minimum ? `≥${minimum}` : `×${count ?? '?'}`;

function bagCountText({ count, minimum, old }: Entry, t: TFunction): string {
  if (minimum) return t('bag.minimum', { count: minimum });
  if (count === null) return t(old ? 'bag.inBagOld' : 'bag.inBag');
  return t(old ? 'bag.countOld' : 'bag.count', { count });
}

function readAt({ at, typed }: Entry, t: TFunction): string {
  return t(typed ? 'bag.editedAt' : 'bag.scannedAt', { time: timeText(at) });
}

/** 卡片上的件数；不在背包里什么都不显示。`compact` 用在窄的清单里，只写「×2」，整句放在提示里 */
export function BackpackCount({ entry, compact = false }: { entry: Entry | null; compact?: boolean }) {
  const { t } = useTranslation();
  if (!entry) return null;
  const text = bagCountText(entry, t);
  return (
    <span
      data-bag-count={entry.count ?? ''}
      className={compact
        ? clsx('mp-inline-count shrink-0', entry.old && 'border-dashed text-text-muted')
        : clsx('mp-pill mp-pill-sm shrink-0 tabular-nums', entry.old ? 'mp-pill-neutral' : 'mp-pill-accent')}
      {...(compact ? { 'data-mp-tooltip': text, 'aria-label': text } : {})}
    >
      {compact ? compactCount(entry) : text}
    </span>
  );
}

/** 图标右下角标上背包里的件数；没看清数量写「×?」，沿用的旧数用虚线框。不在背包里只显示图标 */
export function BackpackBadge({ entry, children }: { entry: Entry | null; children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <span className="relative inline-flex shrink-0">
      {children}
      {entry && (
        <span
          data-bag-count={entry.count ?? ''}
          data-mp-tooltip={`${bagCountText(entry, t)} · ${readAt(entry, t)}`}
          className={clsx('mp-icon-count z-20', entry.old && 'border-dashed text-text-muted')}
        >
          {compactCount(entry)}
        </span>
      )}
    </span>
  );
}

/** 详情里的一行：角标上的件数是什么时候读到的，沿用旧数时说明原因 */
export function BackpackLine({ entry }: { entry: Entry | null }) {
  const { t } = useTranslation();
  if (!entry) return null;
  return (
    <p className="text-xs text-text-secondary" data-living-bag>
      {`${t(entry.count === null && !entry.minimum ? 'bag.unreadLine' : 'bag.countLine')} · ${readAt(entry, t)}`}
      {entry.old && <span className="block">{t('bag.oldNote')}</span>}
    </p>
  );
}

/** 按物品 id 在整个背包里找，写在卡片上。页面打开时要先 `loadBackpack`；读不出来时是以前的，和上面的窗口一样 */
export function useBackpackEntry(id: string | null): Entry | null {
  const inventory = useBackpack((state) => lastRead(state)?.inventory ?? null);
  return id === null ? null : entryOf(inventory, id);
}
