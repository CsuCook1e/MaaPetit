/** 格连商店的「只看没收集的」与卡片标记：两本图鉴，和里面标着的 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { notSavedText } from '@/records/account/store';
import { useHandbookMarks, useMarks } from '@/records/marks/store';
import type { LivingCatalog } from '@/catalog/livingCatalog';
import { shopCollection, type ShopCollection, type ShopCollectionEntry } from '@/records/listingFilters';

type Catalog = Pick<LivingCatalog, 'id' | 'items' | 'ids'>;

export interface ShopCollectionHandle {
  collection: ShopCollection | null;
  toggle: (entry: ShopCollectionEntry, displayName?: string) => Promise<void>;
}

/** 处于商店频道时加载两份物品表；它们和收集记录都读到之前 collection 是 null。收集记录变了会跟着更新 */
export function useShopCollection(enabled: boolean): ShopCollectionHandle {
  const [catalogs, setCatalogs] = useState<readonly Catalog[]>([]);
  const [furniture, clothing] = enabled ? catalogs : [];
  const [furnished, dressed] = [useMarks(furniture), useMarks(clothing)];
  const { toggle: toggleFurniture } = useHandbookMarks(furniture, enabled);
  const { toggle: toggleClothing } = useHandbookMarks(clothing, enabled);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void Promise.all([import('@/catalog/furnitureCatalog'), import('@/catalog/clothingCatalog')])
      .then(([{ furnitureCatalog }, { clothingCatalog }]) => {
        if (active) setCatalogs([furnitureCatalog, clothingCatalog]);
      });
    return () => { active = false; };
  }, [enabled]);

  const collection = useMemo(
    () => (furnished && dressed ? shopCollection([[furniture, furnished], [clothing, dressed]]) : null),
    [furniture, clothing, furnished, dressed],
  );

  const toggle = useCallback(async (entry: ShopCollectionEntry, displayName?: string) => {
    const saved = entry.catalog === 'furniture'
      ? await toggleFurniture(entry.id, displayName)
      : await toggleClothing(entry.id, displayName);
    if (!saved) toast.error(notSavedText('marks'));
  }, [toggleFurniture, toggleClothing]);

  return { collection, toggle };
}
