/**
 * 家具、服饰的轻量卡：友邻手册里看到喜欢的家具或衣服时原地弹出，和 RecipePeekCard 一样不销毁友邻手册。
 * 只答最常问的三件事：怎么获得、哪里买、收集了没有；完整资料在家具、服饰页面。
 */
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { neighborVersionId } from '@/catalog/neighborVersion';
import { BackpackBadge, useBackpackEntry } from './BackpackControls';
import { loadBackpack } from '@/records/inventory/store';
import { countMarked, isMarked } from '@/records/marks';
import { useHandbookMarks } from '@/records/marks/store';
import { furnitureGiving } from '@/catalog/handbookGiftTags';
import { livingItemName, livingLabel } from '@/catalog/livingCatalog';
import type { LivingEntry } from '@/catalog/livingLookup';
import { HandbookItemIcon } from './HandbookItemIcon';
import { PeekDialog } from '@/components/ui/PeekDialog';
import { LivingThumb } from './LivingThumb';
import { LivingWays } from './LivingWays';
import { RecordLine } from './RecordLine';

interface Props {
  children?: import('react').ReactNode;
  /** 要看的物品；传 null 表示不显示 */
  entry: LivingEntry | null;
  onClose: () => void;
  onSearchAggregator?: (query: string) => void;
  /** 当作送友邻的礼物来看：无法赠送的家具予以注明；能送的服饰是友邻版，另外写明普通款收集了没有（有了它，友邻衣橱才会刷出友邻版） */
  gift?: boolean;
}

export function LivingPeekCard({ entry, ...props }: Props) {
  return entry && <PeekCard key={entry.item.id} entry={entry} {...props} />;
}

function PeekCard({ children, entry: { catalog, item }, onClose, onSearchAggregator, gift = false }: Props & { entry: LivingEntry }) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? i18n.language;
  const { marked, notice, toggle } = useHandbookMarks(catalog, true);
  const id = String(item.id);
  const isOwned = isMarked(marked, id);
  const name = livingItemName(item, language);
  const text = (value: string) => livingLabel(value, language);
  const members = item.set ? catalog.sets.get(item.set) ?? [] : [];
  const collected = countMarked(marked, members.map((member) => String(member.id)));
  const traits = [
    [text(catalog.kindName(item.kind)), ...(item.sub ? [text(item.sub)] : [])].join(' · '),
    ...(item.size ? [t('handbook.living.sizeValue', { width: item.size[0], depth: item.size[1] })] : []),
    ...(item.dye ? [t('handbook.living.dye')] : []),
  ];

  const neighborVersion = gift && catalog.id === 'clothing';
  const giving = gift && catalog.id === 'furniture' ? furnitureGiving(item) : 'can';
  const inBag = useBackpackEntry(neighborVersion ? neighborVersionId(id) : id);
  useEffect(() => { void loadBackpack(); }, []);

  return (
    <PeekDialog
      name={name}
      icon={neighborVersion
        ? <BackpackBadge entry={inBag}><HandbookItemIcon name={item.name} size={56} /></BackpackBadge>
        : <LivingThumb item={item} size={56} checked={isOwned} onToggle={() => toggle(id)} bag={inBag} />}
      note={[
        ...(neighborVersion ? [t('handbook.living.neighborOutfits')] : []),
        ...(isOwned === null ? [] : [t(neighborVersion
          ? (isOwned ? 'handbook.living.ownCollected' : 'handbook.living.ownMissing')
          : (isOwned ? 'handbook.labels.owned' : 'handbook.labels.missing'))]),
      ].join(' · ')}
      onClose={onClose}
      data-living-peek={id}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {traits.map((trait) => (
          <span key={trait} className="mp-badge mp-badge-neutral">{trait}</span>
        ))}
        {giving !== 'can' && <span className="mp-badge mp-chip-gold" data-living-giving={giving}>{t(`handbook.giving.${giving}`)}</span>}
      </div>

      <div className="space-y-1.5">
        <p className="text-xs font-semibold text-text-secondary">{t('handbook.living.howToGet')}</p>
        <LivingWays catalog={catalog} item={item} onSearchAggregator={onSearchAggregator} showNeighborCount={!neighborVersion} />
      </div>

      {!neighborVersion && item.set && members.length > 1 && collected !== null && (
        <p className="text-sm text-text-secondary">
          {t('handbook.living.set')} · {text(item.set)} · {t('handbook.collectedCount', { count: collected, total: members.length })}
        </p>
      )}
      <RecordLine notice={notice} />
      {children}
    </PeekDialog>
  );
}
