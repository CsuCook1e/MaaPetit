import { useTranslation } from 'react-i18next';
import {
  CRAFT_WAY,
  GLENN_WAY,
  TV_BOX,
  TV_BOX_PRICE,
  isGiftBoxWay,
  livingLabel,
  livingMaterialName,
  livingWays,
  type LivingCatalog,
  type LivingItem,
} from '@/catalog/livingCatalog';
import { limitedSizes } from '@/catalog/handbookGiftTags';
import { neighborVersionId } from '@/catalog/neighborVersion';
import { ShopSearchButton } from './ShopSearchButton';
import { HandbookLink } from './HandbookItem';
import { BackpackCount, useBackpackEntry } from './BackpackControls';
import { livingWayLabel, neighborWay } from './livingCardInfo';

/**
 * 一件家具或服饰的全部来源：自己做的列出材料，格连商店和创想礼盒的可以去聚合站找谁在卖。
 * 有友邻版的，最后写友邻版在哪买；要先有普通款，友邻衣橱才会刷出来，而普通款不能直接送，这两点写在下面。
 */
export function LivingWays({ catalog, item, onSearchAggregator, showNeighborCount = true }: {
  /** 赠礼小卡的图标已经显示友邻版件数。 */
  showNeighborCount?: boolean;
  catalog: LivingCatalog;
  item: LivingItem;
  onSearchAggregator?: (query: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? i18n.language;
  const ways = livingWays(item);
  const sizes = limitedSizes(item);
  const neighborVersion = useBackpackEntry(showNeighborCount && item.neighbor ? neighborVersionId(item.id) : null);
  return (
    <>
      <ul className="space-y-2">
        {ways.map((way) => (
          <li key={way} className="flex flex-wrap items-center gap-2 text-sm" data-living-way={way}>
            <span className="font-semibold text-text-primary">{livingWayLabel(way, language, t)}</span>
            {way === CRAFT_WAY && Object.entries(item.craft ?? {}).map(([material, count]) => {
              const name = catalog.materialName(material);
              return (
                <HandbookLink key={material} icon={name}>
                  {livingMaterialName(name, language)} ×{count}
                </HandbookLink>
              );
            })}
            {way === GLENN_WAY && (
              <>
                <span className="tabular-nums text-text-secondary">{t('handbook.coinsAmount', { price: item.glenn })}</span>
                {onSearchAggregator && <ShopSearchButton name={item.name} onSearch={onSearchAggregator} />}
              </>
            )}
            {isGiftBoxWay(way) && onSearchAggregator && <ShopSearchButton name={way} onSearch={onSearchAggregator} />}
            {way === TV_BOX && <span className="text-text-secondary">{t('handbook.living.tvBox', { price: TV_BOX_PRICE })}</span>}
            {way !== TV_BOX && way !== GLENN_WAY && way !== CRAFT_WAY && item.price !== undefined && item.currency && (
              <span className="tabular-nums text-text-secondary">{item.price} {livingLabel(item.currency, language)}</span>
            )}
          </li>
        ))}
        {item.neighbor && (
          <li className="flex flex-wrap items-center gap-2 text-sm" data-living-way="neighbor">
            <span className="font-semibold text-text-primary">{t('handbook.living.neighborOutfits')}</span>
            <span className="tabular-nums text-text-secondary">{neighborWay(item, t)}</span>
            {sizes && <span className="text-text-secondary">{t('handbook.living.neighborSizes', { sizes })}</span>}
            <BackpackCount entry={neighborVersion} compact />
            <p className="basis-full text-caption text-text-secondary" data-neighbor-note>
              {t(onSearchAggregator && item.glenn !== undefined ? 'handbook.living.neighborMarket' : 'handbook.living.neighborFirst')}
            </p>
          </li>
        )}
      </ul>
      {ways.some(isGiftBoxWay) && (
        <p className="mt-2 text-xs text-text-secondary">{t('handbook.living.giftBoxNote')}</p>
      )}
    </>
  );
}
