import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { uiLanguage } from '@/i18n';
import { CollectIconHint } from '@/components/items/CollectIcon';
import { HandbookBatchMarkButton } from '@/components/items/HandbookBatchMarkButton';
import { NeighborPreferenceProgress } from './NeighborPreferenceProgress';
import { useOldMarksNotice } from '@/components/items/oldMarksNotice';
import { NeighborScanControls } from './NeighborScanControls';
import { BackpackControls } from '@/components/items/BackpackControls';
import { neighbors } from '@/catalog/handbookNeighbors';
import { NeighborListView, NeighborGridView } from './NeighborCollection';
import { NeighborDetail } from './NeighborDetail';
import { NeighborGiftPlan } from './NeighborGiftPlan';
import { useNeighborBrowser } from './useNeighborBrowser';
import {
  HandbookChoice, HandbookLayoutToggle, HandbookModal, HandbookEmpty, HandbookSearch, HandbookTabLabel,
  type HandbookLayout,
} from '@/components/ui/HandbookUI';
import { PageHeaderTabs } from '@/components/ui/PageFrame';
import { together, useRecordNotice } from '@/records/account/store';
import { useCookingRecordStore } from '@/records/cooking/store';
import { useBackpack } from '@/records/inventory/store';
import { preferenceSummary } from '@/records/neighbors';
import { useNeighborRecord } from '@/records/neighbors/store';
import { countText } from '@/utils/uiText';
import { BACKPACK_SECTIONS } from '@/catalog/backpackTabs';
import type { SearchAggregator } from '@/components/items/ShopSearchButton';

const TABS = ['browse', 'gifts'] as const;

interface Props {
  open: boolean;
  onClose: () => void;
  navigationBack?: () => void;
  variant?: 'modal' | 'page';
  initialNeighborId?: string | null;
  jumpSeq?: number;
  onJumpToRecipe?: (recipeId: string) => void;
  onJumpToStarsea?: (isletId: string) => void;
  onSearchAggregator?: SearchAggregator;
}

export function NeighborWorkbenchModal({
  open,
  onClose,
  navigationBack,
  variant = 'modal',
  initialNeighborId,
  jumpSeq,
  onJumpToRecipe,
  onJumpToStarsea,
  onSearchAggregator,
}: Props) {
  const { t, i18n } = useTranslation();
  const language = uiLanguage(i18n.resolvedLanguage ?? i18n.language);
  const isPage = variant === 'page';
  const [tab, setTab] = useState<(typeof TABS)[number]>('browse');
  const choosing = isPage && tab === 'gifts';
  const [layout, setLayout] = useState<HandbookLayout>('grid');
  const { neighbor, select, query, setQuery, mode, setMode, visible, known, record, notice, mark, accountKey, toggleNeighbor } =
    useNeighborBrowser(open, isPage, language, initialNeighborId, jumpSeq);
  const { met: owned, count: metCount } = known;
  // 卡片可以保留上次读到的内容，进度和筛选统计只用与结识标记同账号的当前记录。
  const current = useNeighborRecord(({ record }) => record?.accountKey === accountKey ? record : null);
  const summary = owned && current && visible.length
    ? preferenceSummary(visible, owned, current) : null;
  const recordNotice = useRecordNotice(useNeighborRecord);
  // 礼物推荐照这两份挑
  const [backpackNotice, cookingNotice] = [useRecordNotice(useBackpack), useRecordNotice(useCookingRecordStore)];
  const oldMarks = useOldMarksNotice();
  const Collection = layout === 'list' ? NeighborListView : NeighborGridView;

  return (
    <HandbookModal
      open={open}
      onClose={onClose}
      variant={variant}
      navigationBack={navigationBack}
      onBack={!isPage && neighbor ? () => select(null) : undefined}
      title={isPage ? t('handbook.neighbors', '友邻手册') : t('handbook.neighborsTitle')}
      notices={[...together([notice, recordNotice, ...(choosing ? [backpackNotice, cookingNotice] : [])]), oldMarks]}
      tabKey={tab}
      navigation={isPage ? (
        <PageHeaderTabs
          overflowLabel={t('common.more')}
          ariaLabel={t('handbook.neighbors', '友邻手册')}
          activeId={tab}
          items={TABS.map((name) => ({ id: name, content: <HandbookTabLabel label={t(`giftPlan.tabs.${name}`)} /> }))}
          layoutKey={TABS.map((name) => t(`giftPlan.tabs.${name}`)).join('|')}
          onSelect={setTab}
        />
      ) : undefined}

      context={isPage && !choosing ? (
        <NeighborPreferenceProgress met={owned} accountKey={accountKey} record={current} language={language} />
      ) : undefined}
      actions={isPage ? <>{choosing && <BackpackControls section={BACKPACK_SECTIONS} />}<NeighborScanControls /></> : undefined}
    >

      {choosing ? (
        <NeighborGiftPlan
          key={accountKey}
          open={open}
          known={known}
          language={language}
          onJumpToRecipe={onJumpToRecipe}
          onSearchAggregator={onSearchAggregator}
        />
      ) : (isPage || !neighbor) && (
        <div className="space-y-3">
          <div className="mp-surface px-3.5 py-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[260px]">
              <HandbookSearch
                value={query}
                onChange={setQuery}
                placeholder={isPage ? t('handbook.neighborSearchPlaceholder') : undefined}
              />
              <HandbookChoice
                value={mode}
                label={t('handbook.progress')}
                onChange={setMode}
                options={[
                  { id: 'all', label: `${t('handbook.all')} ${neighbors.length}` },
                  { id: 'missing', label: `${t('handbook.unmet')} ${countText(metCount === null ? null : neighbors.length - metCount)}` },
                  { id: 'owned', label: `${t('handbook.met')} ${countText(metCount)}` },
                ]}
              />
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <HandbookBatchMarkButton
                ids={visible.map((item) => item.id)}
                owned={owned}
                onApply={mark}
                clearMessage={(count) => t('handbook.unmarkMetMessage', { count })}
              />
              <HandbookLayoutToggle value={layout} onChange={setLayout} />
            </div>
          </div>

          <CollectIconHint known={owned !== null} count={visible.length} kind="met" spacing="stack" hint={t('handbook.neighborIconHint')}>
            {summary && <span aria-live="polite">{summary.met
              ? t('handbook.preferenceSummary', summary)
              : t('handbook.noMetSummary', { count: visible.length })}</span>}
          </CollectIconHint>

          {visible.length ? (
            <Collection
              items={visible}
              known={known}
              language={language}
              found={record?.found}
              onSelect={select}
              onToggle={toggleNeighbor}
            />
          ) : (
            <HandbookEmpty />
          )}
        </div>
      )}

      {neighbor && (
        <NeighborDetail
          key={`${accountKey}:${neighbor.id}`}
          open={open}
          isPage={isPage}
          neighbor={neighbor}
          known={known}
          language={language}
          onSelect={select}
          onToggle={toggleNeighbor}
          onJumpToRecipe={onJumpToRecipe}
          onJumpToStarsea={onJumpToStarsea}
          onSearchAggregator={onSearchAggregator}
        />
      )}
    </HandbookModal>
  );
}
