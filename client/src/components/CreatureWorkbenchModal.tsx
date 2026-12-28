import { SortControl } from '@/components/ui/SortControl';
import { CollectIcon, CollectIconHint } from './handbook/CollectIcon';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAppStore } from '@/stores/appStore';
import { useTranslation } from 'react-i18next';
import { uiLanguage } from '@/i18n';
import { PageHeaderTabs } from '@/components/ui/PageFrame';
import clsx from 'clsx';
import { SelectDropdown } from './ui/SelectDropdown';
import { BookOpen, Pin, RotateCcw, Target } from 'lucide-react';
import { useHandbookProgress } from '@/hooks/useHandbookProgress';
import { creatureCardInfo, creatureThumbClass, creatureRankTagClass } from './handbook/creatureCardInfo';
import { CreatureCard } from './handbook/CreatureCard';
import { CreatureAlbum } from './handbook/CreatureAlbum';
import { albumKindLabel, albumKinds, compareAlbumSlots } from '@/utils/creatureAlbum';
import { AlbumControls } from './handbook/AlbumControls';
import { HandbookBatchMarkButton } from './handbook/HandbookBatchMarkButton';
import { handbookCreatureDescription, handbookName, isVietnameseLanguage } from '@/utils/handbook';
import {
  creatureAreaFilters,
  creatureAreas,
  creatureById,
  creatureInArea,
  creatureKinds,
  creatures,
  creatureSeasonAt,
  creatureSets,
  creatureStarseaScopes,
  creatureTimeOfDay,
  createDefaultCreatureFilters,
  filterCreatures,
  getHabitatsForKind,
  isCreatureAvailableInSeason,
  type CreatureAreaFilter,
  type CreatureFilters,
  type CreatureMatchMode,
  type CreatureSortMode,
} from '@/utils/handbookCreatures';
import { BROWSE_EXCLUDE_DIMENSIONS } from '@/utils/creatureConditionFilters';
import { useCreatureConditionControls } from '@/hooks/useCreatureConditionControls';
import { creatureGiftReactions, usesWikiCreatures } from '@/utils/handbookNeighborGifts';
import { neighbors } from '@/utils/handbookNeighbors';
import { countGifts, EMPTY_NEIGHBOR_GIFT_FILTER, matchesGiftFilter } from '@/utils/neighborGifts';
import { getIsletCreatureIds, isletById, islets, isletsForCreature } from '@/utils/handbookStarsea';
import {
  buildPlanFromFilters,
  summarizeCreaturePool,
  type FarmingPlan,
} from '@/utils/creaturePlanner';
import { DialogFrame } from './ui/DialogFrame';
import { CreatureExcludeSection, CreatureExcludeTrigger } from './handbook/CreatureExcludeFilter';
import { CreaturePlannerPanel } from './handbook/CreaturePlannerPanel';
import { HandbookItemIcon } from './handbook/HandbookItemIcon';
import { NeighborGiftSelect } from './handbook/NeighborGiftSelect';
import {
  HandbookChoice,
  HandbookHero,
  HandbookLayoutToggle,
  HandbookLink,
  HandbookModal,
  HandbookProgressPill,
  HandbookSearch,
  HandbookSection,
  HandbookViewButton,
  handbookControl,
  handbookSelected,
  type HandbookLayout,
} from './handbook/HandbookUI';

const IDS = new Set(creatureById.keys());
const PAGE_SIZE = 36;
const MAX_COMPARE_PLANS = 3;

/** Creature catalog sources are published in Chinese; unknown ones are shown as-is. */
const HIGHLIGHT_LABELS: Readonly<Record<'zh-TW' | 'en' | 'ja' | 'ko' | 'vi', Readonly<Record<string, string>>>> = {
  'zh-TW': {
    可能有毒: '可能有毒',
    有毒: '有毒',
    有毒刺: '有毒刺',
    毒刺: '毒刺',
    毒性: '毒性',
  },
  en: {
    可能有毒: 'Possibly venomous',
    有毒: 'Venomous',
    有毒刺: 'Venomous spines',
    毒刺: 'Venomous spine',
    毒性: 'Toxic',
  },
  ja: {
    可能有毒: '毒がある可能性',
    有毒: '有毒',
    有毒刺: '毒針あり',
    毒刺: '毒針',
    毒性: '毒性あり',
  },
  ko: {
    可能有毒: '독이 있을 수 있음',
    有毒: '유독',
    有毒刺: '독가시 있음',
    毒刺: '독가시',
    毒性: '독성',
  },
  vi: {
    可能有毒: 'Có thể có độc',
    有毒: 'Có độc',
    有毒刺: 'Có gai độc',
    毒刺: 'Gai độc',
    毒性: 'Có độc tính',
  },
};

function localizeHighlight(tag: string, language: string): string {
  const lower = language.toLowerCase();
  if (lower === 'zh-cn') return tag;
  if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-hant') return HIGHLIGHT_LABELS['zh-TW'][tag] ?? tag;
  if (lower.startsWith('zh')) return tag;
  if (isVietnameseLanguage(language)) return HIGHLIGHT_LABELS.vi[tag] ?? tag;
  if (lower.startsWith('ja')) return HIGHLIGHT_LABELS.ja[tag] ?? tag;
  if (lower.startsWith('ko')) return HIGHLIGHT_LABELS.ko[tag] ?? tag;
  return HIGHLIGHT_LABELS.en[tag] ?? tag;
}

const SOURCE_LABEL_KEYS: Record<string, string> = {
  钓鱼: 'sourceFishing', 捕虫: 'sourceBugCatching', 赶海: 'sourceClamming',
  海岸区域捕获: 'sourceCoastalCatch', 河域钓取: 'sourceRiverFishing', 海域钓取: 'sourceSeaFishing',
};

const FILTER_OPTIONS = {
  progress: ['all', 'missing', 'owned'],
  time: ['any', 'day', 'night'],
  weather: ['any', 'clear', 'rain', 'snow'],
  rank: ['any', '1', '2', '3'],
} as const;

const MATCH_MODE_OPTIONS: readonly CreatureMatchMode[] = ['pool', 'exclusive'];
const SORT_OPTIONS: readonly CreatureSortMode[] = ['default', 'missingFirst', 'rankDesc', 'priceDesc'];

const SELECT_CLASS =
  'h-8 rounded-md border border-border bg-bg-elevated px-2.5 text-xs text-text-primary hover:border-border-strong transition-colors';

type WorkbenchMode = 'browse' | 'planner';

interface Props {
  open: boolean;
  onClose: () => void;
  navigationBack?: () => void;
  variant?: 'modal' | 'page';
  backBanner?: ReactNode;
  initialCreatureId?: string | null;
  jumpSeq?: number;
  onJumpToStarsea?: (isletId: string, highlightCreatureId?: string) => void;
}

export function CreatureWorkbenchModal({
  open,
  onClose,
  navigationBack,
  variant = 'modal',
  backBanner,
  initialCreatureId,
  jumpSeq,
  onJumpToStarsea,
}: Props) {
  const { t, i18n } = useTranslation();
  const language = uiLanguage(i18n.resolvedLanguage ?? i18n.language);
  const isPage = variant === 'page';
  const gameServer = useAppStore((state) => state.gameServer);
  const sunHours = useAppStore((state) => {
    const tasks = state.instances.find((instance) => instance.id === state.activeInstanceId)?.selectedTasks;
    for (const task of tasks ?? []) {
      const option = task.optionValues.InlandLakeFishing_SunHours ?? task.optionValues.TreeChopping_SunHours;
      if (option?.type === 'input') return option.values;
    }
  });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!open) return;
    // Align updates with local midnight even when the handbook opened mid-minute.
    let timer: number;
    function refresh() {
      window.clearTimeout(timer);
      const ms = Date.now();
      setNow(ms);
      timer = window.setTimeout(refresh, 60_000 - ms % 60_000);
    }
    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [open]);
  const [mode, setMode] = useState<WorkbenchMode>('browse');
  const [id, setId] = useState(initialCreatureId);
  const [layout, setLayout] = useState<HandbookLayout | 'album'>('grid');
  const [albumMode, setAlbumMode] = useState<'detailed' | 'compact'>('detailed');
  const inAlbum = layout === 'album';
  const [page, setPage] = useState(0);
  const currentSeason = creatureSeasonAt(now);
  useEffect(() => setPage(0), [currentSeason]);
  const [selectedIsletId, setSelectedIsletId] = useState<string>('any');
  const [neighborGift, setNeighborGift] = useState(EMPTY_NEIGHBOR_GIFT_FILTER);
  const [plannerArea, setPlannerArea] = useState<CreatureAreaFilter>('all');
  const [targetIds, setTargetIds] = useState<string[]>([]);
  const [pinnedPlans, setPinnedPlans] = useState<FarmingPlan[]>([]);
  const { owned, toggle, mark, saveFailed } = useHandbookProgress(
    'maapetit-creature-owned-v1',
    IDS,
    open,
    (creatureId) => {
      const creature = creatureById.get(creatureId);
      return creature ? handbookName(creature.names, language) : undefined;
    },
  );

  const [selectedFilters, setFilters] = useState<CreatureFilters>(() => {
    const target = initialCreatureId ? creatureById.get(initialCreatureId) : undefined;
    const area = target ? creatureAreas.find((a) => creatureInArea(target, a)) : undefined;
    return createDefaultCreatureFilters(area ?? 'all');
  });
  const liveTime = creatureTimeOfDay(now, gameServer, sunHours);
  const followTime = selectedFilters.time === 'current';
  // Counts, the catalog and the planner all need a concrete time, including after a day/night change.
  const filters = useMemo(
    () => followTime ? { ...selectedFilters, time: liveTime } : selectedFilters,
    [selectedFilters, followTime, liveTime],
  );

  const lastAppliedJumpSeqRef = useRef<number>(0);
  const initializedModalRef = useRef(false);

  // Sync deep-link target when reopening or jumping across modules
  useEffect(() => {
    if (!open) return;
    if (isPage && jumpSeq !== undefined) {
      if (jumpSeq === 0 || jumpSeq === lastAppliedJumpSeqRef.current) return;
      lastAppliedJumpSeqRef.current = jumpSeq;
    } else if (!isPage) {
      if (initializedModalRef.current) return;
      initializedModalRef.current = true;
    }
    if (initialCreatureId === undefined) return;
    setId(initialCreatureId);
    if (initialCreatureId) {
      const target = creatureById.get(initialCreatureId);
      const area = target ? creatureAreas.find((a) => creatureInArea(target, a)) : undefined;
      if (area) {
        setFilters((prev) => ({
          ...prev,
          area: prev.area === 'all' ? 'all' : area,
        }));
      }
    }
  }, [open, isPage, jumpSeq, initialCreatureId]);

  const creature = id ? creatureById.get(id) : undefined;
  const label = (value: string) => t(`handbook.labels.${value}`, { defaultValue: value });

  const kinds = inAlbum ? albumKinds : creatureKinds;
  const kindOptions = (['all', ...kinds] as const).map((kind) => ({
    id: kind,
    label: inAlbum && kind !== 'all' ? t(albumKindLabel[kind]) : label(kind),
  }));
  const habitatOptions = useMemo(() => getHabitatsForKind(filters.kind), [filters.kind]);
  const isletAllowedIds = useMemo(() => {
    if (filters.area !== 'starsea' || selectedIsletId === 'any') return undefined;
    const islet = isletById.get(selectedIsletId);
    return islet ? new Set(getIsletCreatureIds(islet)) : undefined;
  }, [filters.area, selectedIsletId]);

  const giftCounts = useMemo(
    () => countGifts(creatures, neighbors.map((neighbor) => neighbor.id), creatureGiftReactions),
    [],
  );
  // 当季可遇和友邻喜好只筛图鉴。刷取规划仍按原有情景条件计算。
  const browseIds = useMemo(
    () => new Set(
      creatures
        .filter((item) =>
          isCreatureAvailableInSeason(item, currentSeason) &&
          matchesGiftFilter(neighborGift, (neighborId) => creatureGiftReactions(item, neighborId)),
        )
        .map((item) => item.id),
    ),
    [currentSeason, neighborGift],
  );
  const allowedIds = useMemo(
    () => isletAllowedIds
      ? new Set([...isletAllowedIds].filter((entry) => browseIds.has(entry)))
      : browseIds,
    [isletAllowedIds, browseIds],
  );

  const sortedIslets = useMemo(
    () =>
      [...islets].sort((a, b) =>
        handbookName(a.names, language).localeCompare(handbookName(b.names, language), language),
      ),
    [language],
  );

  const visible = useMemo(
    () => filterCreatures(filters, owned, allowedIds),
    [filters, owned, allowedIds],
  );
  const poolSummary = useMemo(() => summarizeCreaturePool(visible, owned), [visible, owned]);

  const counts = useMemo(
    () =>
      creatureAreaFilters.map((area) => ({
        area,
        count: filterCreatures(
          {
            ...filters,
            area,
            starseaScope: area === 'starsea' ? filters.starseaScope : 'any',
          },
          owned,
          area === 'starsea' ? allowedIds : browseIds,
        ).length,
      })),
    [filters, owned, allowedIds, browseIds],
  );

  const currentScenarioPlan = useMemo(
    () =>
      buildPlanFromFilters(filters, owned, {
        isletId: filters.area === 'starsea' && selectedIsletId !== 'any' ? selectedIsletId : undefined,
        targetIds,
      }),
    [filters, owned, selectedIsletId, targetIds],
  );
  const currentScenarioPinned = useMemo(
    () => pinnedPlans.some((plan) => plan.id === currentScenarioPlan.id),
    [pinnedPlans, currentScenarioPlan.id],
  );

  const excludeControls = useCreatureConditionControls({
    state: selectedFilters,
    setState: setFilters,
    dimensions: BROWSE_EXCLUDE_DIMENSIONS,
    onMutate: () => setPage(0),
  });

  const hasNonDefaultFilters =
    filters.area !== 'all' ||
    filters.kind !== 'all' ||
    filters.query.trim().length > 0 ||
    filters.progress !== 'all' ||
    filters.time !== 'any' ||
    filters.weather !== 'any' ||
    excludeControls.exclusionCount > 0 ||
    filters.rank !== 'any' ||
    (filters.habitat ?? 'any') !== 'any' ||
    (filters.starseaScope ?? 'any') !== 'any' ||
    selectedIsletId !== 'any' ||
    neighborGift.neighbor !== null ||
    (filters.matchMode ?? 'pool') !== 'pool' ||
    (!inAlbum && (filters.sortBy ?? 'default') !== 'default');

  const maxPage = Math.max(0, Math.ceil(visible.length / PAGE_SIZE) - 1);
  const shownPage = Math.min(page, maxPage);
  const set = creature?.set ? creatureSets.get(creature.set) : undefined;
  const members = set ? creatures.filter((item) => item.set === set.id) : [];
  if (inAlbum) members.sort(compareAlbumSlots);
  const collected = members.filter((item) => owned.has(item.id)).length;
  const linkedMembers = mode === 'planner'
    ? members
    : members.filter((item) => isCreatureAvailableInSeason(item, currentSeason));
  const encounterIslets = creature ? isletsForCreature(creature.id) : [];
  const isCreatureTargeted = creature ? targetIds.includes(creature.id) : false;

  function change<K extends keyof CreatureFilters>(key: K, value: CreatureFilters[K]) {
    if (key === 'time' || key === 'weather') {
      excludeControls.selectCondition(key, value as string);
      return;
    }
    setFilters((previous) => {
      const next: CreatureFilters = { ...previous, [key]: value };
      if (key === 'kind') {
        const allowedHabitats = getHabitatsForKind(value as CreatureFilters['kind']);
        if (next.habitat && next.habitat !== 'any' && !allowedHabitats.includes(next.habitat)) {
          next.habitat = 'any';
        }
      }
      if (key === 'area' && value !== 'starsea') {
        next.starseaScope = 'any';
        setSelectedIsletId('any');
      }
      if (key === 'starseaScope' && value !== 'any') {
        setSelectedIsletId('any');
      }
      return next;
    });
    setPage(0);
  }

  function resetAllFilters() {
    setFilters(createDefaultCreatureFilters('all'));
    setSelectedIsletId('any');
    setNeighborGift(EMPTY_NEIGHBOR_GIFT_FILTER);
    setPage(0);
  }

  function toggleTarget(creatureId: string) {
    setTargetIds((previous) =>
      previous.includes(creatureId)
        ? previous.filter((entry) => entry !== creatureId)
        : [...previous, creatureId],
    );
  }

  function addTargets(ids: readonly string[]) {
    if (ids.length === 0) return;
    setTargetIds((previous) => {
      const existing = new Set(previous);
      const next = [...previous];
      for (const id of ids) {
        if (existing.has(id) || !creatureById.has(id)) continue;
        existing.add(id);
        next.push(id);
      }
      return next.length === previous.length ? previous : next;
    });
  }

  function removeTargets(ids: readonly string[]) {
    if (ids.length === 0) return;
    setTargetIds((previous) => {
      const removing = new Set(ids);
      const next = previous.filter((entry) => !removing.has(entry));
      return next.length === previous.length ? previous : next;
    });
  }

  function openPlannerForCreature(creatureId: string) {
    setTargetIds((previous) => (previous.includes(creatureId) ? previous : [...previous, creatureId]));
    setId(null);
    setMode('planner');
  }

  function togglePinPlan(plan: FarmingPlan) {
    setPinnedPlans((previous) => {
      if (previous.some((entry) => entry.id === plan.id)) {
        return previous.filter((entry) => entry.id !== plan.id);
      }
      if (previous.length >= MAX_COMPARE_PLANS) return previous;
      return [...previous, plan];
    });
  }

  const plannerBadgeCount = targetIds.length + pinnedPlans.length;
  const areaLabel = (area: CreatureAreaFilter) => (area === 'all' ? label('allAreas') : label(area));

  const detailContent = creature && (
    <div key={creature.id} className="space-y-4">
      <HandbookHero
        name={handbookName(creature.names, language)}
        icon={creature.names['zh-CN']}
        tone={creature.kind === 'fish' ? 'accent' : creature.kind === 'shore' ? 'warning' : 'success'}
        caption={language.toLowerCase().startsWith('zh') ? `${creature.names.en} · ${creature.names['zh-TW']}` : undefined}
      >
        <p className="text-sm">
          {label(creature.kind)} · {'★'.repeat(creature.rank)}
          {creature.size?.length ? ` · ${creature.size.map((size) => size.toFixed(2)).join('–')} cm` : ''}
          {creature.price != null ? ` · ${t('handbook.price', { price: creature.price })}` : ''}
        </p>
        <p className="text-sm text-text-secondary">
          {creature.description && handbookCreatureDescription(creature.id, creature.description, language)}
        </p>
        {creature.highlights.length > 0 && (
          <p className="rounded-md border border-accent/35 bg-[var(--mp-accent-soft)] p-2 text-sm text-text-primary">
            {creature.highlights.map((h) => localizeHighlight(h, language)).join(' · ')}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => toggle(creature.id, handbookName(creature.names, language))}
            aria-pressed={owned.has(creature.id)}
            className="mp-btn mp-btn-sm"
          >
            {t(owned.has(creature.id) ? 'handbook.labels.owned' : 'handbook.markOwned')}
          </button>
          <button
            type="button"
            onClick={() => toggleTarget(creature.id)}
            aria-pressed={isCreatureTargeted}
            className={clsx(
              'mp-btn mp-btn-sm',
              isCreatureTargeted && handbookSelected,
            )}
          >
            <Target size={14} />
            <span>{t(isCreatureTargeted ? 'handbook.removeTarget' : 'handbook.addTarget')}</span>
          </button>
          <button
            type="button"
            onClick={() => openPlannerForCreature(creature.id)}
            className="mp-btn mp-btn-sm mp-btn-primary"
          >
            <span>{t('handbook.planForCreature')} →</span>
          </button>
        </div>
      </HandbookHero>

      <HandbookSection title={t('handbook.conditions')}>
        <dl className="grid grid-cols-2 gap-2 md:grid-cols-5">
          {(
            [
              ['area', label(creature.where), false],
              ['habitat', label(creature.habitat), false],
              [
                'season',
                creature.seasons.map(label).join(' · ') || label('yearRound'),
                creature.seasons.length > 0,
              ],
              [
                'time',
                label(creature.time === 'all' ? 'allDay' : creature.time),
                creature.time !== 'all',
              ],
              [
                'weather',
                label(creature.weather === 'all' ? 'anyWeather' : creature.weather),
                creature.weather !== 'all',
              ],
            ] as const
          ).map(([field, value, limited]) => (
            <div
              key={field}
              className={clsx(
                'rounded-md border p-2.5',
                limited
                  ? 'border-accent/45 bg-[var(--mp-accent-soft)]'
                  : 'border-border bg-bg-canvas',
              )}
            >
              <dt className="text-xs text-text-secondary">{label(field)}</dt>
              <dd className="mt-0.5 text-sm font-semibold text-text-primary">{value}</dd>
            </div>
          ))}
        </dl>
        <p className="text-sm">{creature.sources.map((source) => label(SOURCE_LABEL_KEYS[source] ?? source)).join(' · ')}</p>
        <p className="text-xs text-text-secondary">{t('handbook.conditionsHint')}</p>
      </HandbookSection>

      {set && (
        <HandbookSection title={`${t('handbook.collection')} · ${handbookName(set.names, language)}`}>
          <p className="text-sm">
            {t('handbook.collectedCount', { count: collected, total: members.length })}
          </p>
          <progress
            className="h-2 w-full accent-accent"
            aria-label={t('handbook.collection')}
            value={collected}
            max={members.length}
          />
          <div className="flex flex-wrap gap-2">
            {linkedMembers.map((item) => (
              <HandbookLink
                key={item.id}
                icon={item.names['zh-CN']}
                active={item.id === id}
                onClick={() => setId(item.id)}
              >
                {handbookName(item.names, language)} {owned.has(item.id) && '✓'}
              </HandbookLink>
            ))}
          </div>
        </HandbookSection>
      )}

      {encounterIslets.length > 0 && (
        <HandbookSection title={t('handbook.starsea')}>
          <div className="flex flex-wrap gap-2">
            {encounterIslets.map((islet) => (
              <HandbookLink
                key={islet.id}
                onClick={onJumpToStarsea && (() => onJumpToStarsea(islet.id, creature.id))}
              >
                {handbookName(islet.names, language)} ›
              </HandbookLink>
            ))}
          </div>
        </HandbookSection>
      )}
    </div>
  );

  const modeOptions: ReadonlyArray<{ id: WorkbenchMode; label: string }> = [
    { id: 'browse', label: t('handbook.creatureBrowseTab') },
    {
      id: 'planner',
      label:
        plannerBadgeCount > 0
          ? `${t('handbook.creaturePlannerTab')} (${plannerBadgeCount})`
          : t('handbook.creaturePlannerTab'),
    },
  ];

  const modeChoice = (
    <HandbookChoice
      value={mode}
      onChange={setMode}
      label={t('handbook.creatures')}
      options={modeOptions}
    />
  );
  const modeNavigation = (
    <PageHeaderTabs
      overflowLabel={t('common.more')}
      ariaLabel={t('handbook.creatures')}
      activeId={mode}
      items={modeOptions.map((option) => ({ id: option.id, content: option.label }))}
      layoutKey={modeOptions.map((option) => option.label).join('|')}
      onSelect={setMode}
    />
  );

  return (
    <HandbookModal
      open={open}
      onClose={onClose}
      variant={variant}
      backBanner={backBanner}
      navigationBack={navigationBack}
      onBack={!isPage && creature ? () => setId(null) : undefined}
      title={t('handbook.creatures')}
      saveFailed={saveFailed}
      tabKey={mode}
      navigation={isPage ? modeNavigation : undefined}
      context={
        isPage ? (
          <HandbookProgressPill
            label={t('handbook.creatureCollectionPill', '生物收集')}
            current={owned.size}
            total={creatures.length}
          />
        ) : undefined
      }
      actions={isPage ? <AlbumControls /> : undefined}
    >
      {!isPage && detailContent ? (
        detailContent
      ) : (
        <div className="flex-1 flex flex-col gap-4">
          {!isPage && modeChoice}

          {mode === 'planner' ? (
            <CreaturePlannerPanel
              language={language}
              area={plannerArea}
              onAreaChange={setPlannerArea}
              owned={owned}
              targetIds={targetIds}
              pinnedPlans={pinnedPlans}
              onToggleTarget={toggleTarget}
              onAddTargets={addTargets}
              onRemoveTargets={removeTargets}
              onClearTargets={() => setTargetIds([])}
              onToggleOwned={(creatureId) => {
                const target = creatureById.get(creatureId);
                toggle(creatureId, target ? handbookName(target.names, language) : undefined);
              }}
              onOpenCreature={(creatureId) => setId(creatureId)}
              onTogglePinPlan={togglePinPlan}
              onClearPinnedPlans={() => setPinnedPlans([])}
              onJumpToStarsea={onJumpToStarsea}
            />
          ) : (
            <>
              <div className="mp-surface px-3.5 py-3 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {!isPage ? (
                    <HandbookChoice
                      value={filters.area}
                      onChange={(value) => change('area', value)}
                      label={label('area')}
                      options={counts.map(({ area, count }) => ({
                        id: area,
                        label: `${areaLabel(area)} (${count})`,
                      }))}
                    />
                  ) : (
                    <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[260px]">
                      <HandbookSearch
                        value={filters.query}
                        onChange={(value) => change('query', value)}
                        placeholder={t('handbook.creatureSearchPlaceholder')}
                      />
                      <HandbookChoice
                        value={filters.kind}
                        onChange={(value) => change('kind', value)}
                        label={t('handbook.category')}
                        options={kindOptions}
                      />
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2 justify-end">
                    {!isPage && (
                      <HandbookSearch
                        value={filters.query}
                        onChange={(value) => change('query', value)}
                      />
                    )}
                    {visible.length > 0 && (
                      <button
                        type="button"
                        disabled={!currentScenarioPinned && pinnedPlans.length >= MAX_COMPARE_PLANS}
                        data-mp-tooltip={
                          !currentScenarioPinned && pinnedPlans.length >= MAX_COMPARE_PLANS
                            ? t('handbook.compareLimitHint')
                            : undefined
                        }
                        onClick={() => togglePinPlan(currentScenarioPlan)}
                        className={clsx(
                          'mp-btn mp-btn-sm',
                          currentScenarioPinned &&
                            handbookSelected,
                        )}
                      >
                        <Pin size={13} />
                        <span>
                          {t(
                            currentScenarioPinned
                              ? 'handbook.pinnedToCompare'
                              : 'handbook.pinCurrentScenario',
                          )}
                        </span>
                      </button>
                    )}
                    <HandbookBatchMarkButton
                      ids={visible.map((item) => item.id)}
                      owned={owned}
                      onApply={mark}
                    />
                    <HandbookLayoutToggle value={layout === 'album' ? null : layout} onChange={setLayout}>
                      <HandbookViewButton
                        label={t('handbook.creatureAlbum')}
                        active={layout === 'album'}
                        onClick={() => setLayout('album')}
                      >
                        <BookOpen size={14} />
                      </HandbookViewButton>
                    </HandbookLayoutToggle>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 pt-2">
                  {!isPage && (
                    <HandbookChoice
                      value={filters.kind}
                      onChange={(value) => change('kind', value)}
                      label={t('handbook.category')}
                      options={kindOptions}
                    />
                  )}

                  {isPage && (
                    <SelectDropdown
                      ariaLabel={label('area')}
                      value={filters.area}
                      onChange={(value) => change('area', value as CreatureAreaFilter)}
                      align="start"
                      minMenuWidth={150}
                      triggerClassName={SELECT_CLASS}
                      options={counts.map(({ area, count }) => ({
                        value: area,
                        label: `${areaLabel(area)} (${count})`,
                      }))}
                    />
                  )}
                  <SelectDropdown
                    ariaLabel={label('habitat')}
                    value={filters.habitat ?? 'any'}
                    onChange={(val) => change('habitat', val)}
                    align="start"
                    minMenuWidth={150}
                    triggerClassName={SELECT_CLASS}
                    options={[
                      { value: 'any', label: `${label('habitat')}：${label('any')}` },
                      ...habitatOptions.map((habitat) => ({ value: habitat, label: label(habitat) })),
                    ]}
                  />

                  {filters.area === 'starsea' && (
                    <>
                      <SelectDropdown
                        ariaLabel={t('handbook.starseaRegionFilter')}
                        value={filters.starseaScope ?? 'any'}
                        onChange={(val) => change('starseaScope', val)}
                        align="start"
                        minMenuWidth={150}
                        triggerClassName={SELECT_CLASS}
                        options={creatureStarseaScopes.map((scope) => ({
                          value: scope,
                          label: scope === 'any'
                            ? `${t('handbook.starseaRegionFilter')}：${label(scope)}`
                            : label(scope),
                        }))}
                      />
                      <SelectDropdown
                        ariaLabel={t('handbook.starseaIsletFilter')}
                        value={selectedIsletId}
                        onChange={(val) => {
                          setSelectedIsletId(val);
                          if (val !== 'any') {
                            setFilters((previous) => ({ ...previous, starseaScope: 'any' }));
                          }
                          setPage(0);
                        }}
                        align="start"
                        minMenuWidth={160}
                        triggerClassName={SELECT_CLASS}
                        options={[
                          { value: 'any', label: t('handbook.allIslets') },
                          ...sortedIslets.map((islet) => ({
                            value: islet.id,
                            label: handbookName(islet.names, language),
                          })),
                        ]}
                      />
                    </>
                  )}

                  {(Object.keys(FILTER_OPTIONS) as (keyof typeof FILTER_OPTIONS)[]).map((key) => (
                    <SelectDropdown
                      key={key}
                      ariaLabel={key === 'progress' ? t('handbook.progress') : label(key)}
                      value={filters[key]}
                      onChange={(val) => change(key, val as CreatureFilters[typeof key])}
                      onReselect={key === 'time' && followTime ? (val) => change('time', val) : undefined}
                      align="start"
                      minMenuWidth={132}
                      triggerClassName={SELECT_CLASS}
                      options={FILTER_OPTIONS[key].map((value) => ({
                        value,
                        label:
                          key === 'progress' && value === 'all'
                            ? `${t('handbook.progress')}：${label(value)}`
                            : value === 'any'
                              ? `${label(key)}：${label(value)}`
                              : label(value),
                      }))}
                    />
                  ))}

                  <NeighborGiftSelect
                    value={neighborGift}
                    counts={giftCounts}
                    triggerClassName={SELECT_CLASS}
                    onChange={(next) => {
                      setNeighborGift(next);
                      setPage(0);
                    }}
                  />

                  <SelectDropdown
                    ariaLabel={t('handbook.matchMode')}
                    className="max-w-full"
                    value={filters.matchMode ?? 'pool'}
                    onChange={(val) => change('matchMode', val as CreatureMatchMode)}
                    align="start"
                    minMenuWidth={140}
                    triggerClassName={SELECT_CLASS}
                    options={MATCH_MODE_OPTIONS.map((value) => ({
                      value,
                      label: t(value === 'pool' ? 'handbook.matchPool' : 'handbook.matchExclusive'),
                    }))}
                  />

                  {!inAlbum && (
                    <SortControl
                      ariaLabel={t('handbook.sortBy')}
                      value={filters.sortBy ?? 'default'}
                      onChange={(val) => change('sortBy', val)}
                      options={SORT_OPTIONS.map((value) => ({
                        value,
                        label: t(
                          value === 'default'
                            ? 'handbook.sortDefault'
                            : value === 'missingFirst'
                              ? 'handbook.sortMissingFirst'
                              : value === 'rankDesc'
                                ? 'handbook.sortRankDesc'
                                : 'handbook.sortPriceDesc',
                        ),
                      }))}
                    />
                  )}

                  <button
                    type="button"
                    className={clsx('mp-btn mp-btn-sm', followTime && 'mp-btn-selected')}
                    aria-pressed={followTime}
                    onClick={() => change('time', followTime ? 'any' : 'current')}
                  >
                    <span>{t('handbook.currentTimeFilter')}</span>
                    <span className="text-caption opacity-75">{label(liveTime)}</span>
                  </button>

                  <CreatureExcludeTrigger
                    open={excludeControls.excludeOpen}
                    count={excludeControls.exclusionCount}
                    onToggleOpen={excludeControls.toggleExcludeOpen}
                  />

                  {hasNonDefaultFilters && (
                    <button
                      type="button"
                      onClick={resetAllFilters}
                      className="mp-btn mp-btn-sm"
                    >
                      <RotateCcw size={13} />
                      <span>{t('handbook.resetFilters')}</span>
                    </button>
                  )}
                </div>

                <CreatureExcludeSection
                  open={excludeControls.excludeOpen}
                  exclusions={excludeControls.activeExclusions}
                  dimensions={excludeControls.dimensions}
                  onToggle={excludeControls.toggleExclude}
                  onClear={excludeControls.clearExclusions}
                  variant="browse"
                />

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-text-secondary tabular-nums">
                    <span aria-live="polite" className="font-medium text-text-primary">
                      {t('handbook.currentSeason', { season: label(currentSeason) })}
                    </span>
                    {t('handbook.poolSummary', {
                      total: poolSummary.totalCount,
                      missing: poolSummary.missingCount,
                      rare: poolSummary.rareCount,
                      avgPrice: poolSummary.avgPrice,
                    })}
                  </p>
                  {inAlbum && (
                    <HandbookChoice
                      label={t('handbook.creatureAlbum')}
                      value={albumMode}
                      onChange={setAlbumMode}
                      options={[
                        { id: 'detailed', label: t('handbook.albumDetailed') },
                        { id: 'compact', label: t('handbook.albumCompact') },
                      ]}
                    />
                  )}
                  <p className="text-text-muted">{t(inAlbum ? 'handbook.creatureAlbumHint' : 'handbook.sharedPlanets')}</p>
                </div>
              </div>

              <CollectIconHint>{t('handbook.collectIconHint', { state: label('owned') })}</CollectIconHint>
              {neighborGift.neighbor && usesWikiCreatures(neighborGift.neighbor) && (
                <p className="text-caption text-text-muted" data-neighbor-beetles>{t('handbook.neighborBeetles')}</p>
              )}

              {visible.length ? (
                inAlbum ? (
                  <CreatureAlbum
                    detailed={albumMode === 'detailed'}
                    visible={visible}
                    owned={owned}
                    onOpen={setId}
                    onToggle={(creatureId) => {
                      const target = creatureById.get(creatureId);
                      toggle(creatureId, target ? handbookName(target.names, language) : undefined);
                    }}
                  />
                ) : layout === 'list' ? (
                  <div className="@container w-full" data-creature-list-stage="true">
                    <div className="hidden @[940px]:grid @[940px]:grid-cols-[262px_150px_minmax(0,1fr)_96px] @[1120px]:grid-cols-[292px_172px_minmax(0,1fr)_110px] @[1400px]:grid-cols-[332px_196px_minmax(0,1fr)_124px] items-center gap-3 @[1120px]:gap-3.5 @[1400px]:gap-5 px-3.5 @[1120px]:px-4 @[1400px]:px-5 pt-0.5 pb-1.5 text-caption font-semibold text-text-muted">
                      <span>{t('handbook.creatures')}</span>
                      <span>{label('habitat')}</span>
                      <span>{t('handbook.conditions')}</span>
                      <span className="text-right">{t('handbook.creatureColPrice')}</span>
                    </div>
                    <div className="flex flex-col gap-3.5 @[940px]:gap-2 pt-2 pr-2 @[940px]:pt-0 @[940px]:pr-0">
                      {visible.slice(shownPage * PAGE_SIZE, (shownPage + 1) * PAGE_SIZE).map((item) => {
                        const displayName = handbookName(item.names, language);
                        const { rankText, locText, seasonPart, timePart, isSeasonRestricted, isTimeRestricted } =
                          creatureCardInfo(item, language, t);
                        const isRestricted = isSeasonRestricted || isTimeRestricted;
                        const isOwned = owned.has(item.id);

                        return (
                          <article
                            key={item.id}
                            data-creature-list-row={item.id}
                            className="relative min-w-0 mp-surface hover:border-border-strong transition-colors py-3.5 px-4 @[940px]:py-2.5 @[940px]:px-3.5 @[1120px]:px-4 @[1400px]:px-5 flex flex-col gap-3 @[940px]:grid @[940px]:grid-cols-[262px_150px_minmax(0,1fr)_96px] @[1120px]:grid-cols-[292px_172px_minmax(0,1fr)_110px] @[1400px]:grid-cols-[332px_196px_minmax(0,1fr)_124px] @[940px]:items-center @[940px]:gap-3 @[1120px]:gap-3.5 @[1400px]:gap-5"
                          >
                            <div className="flex items-start gap-4 @[940px]:gap-3 min-w-0">
                              <CollectIcon
                                checked={isOwned}
                                label={`${t('handbook.markOwned')} · ${displayName}`}
                                onToggle={() => toggle(item.id, displayName)}
                                className={clsx(
                                  'w-[72px] h-[72px] rounded-panel p-1 @[940px]:w-[50px] @[940px]:h-[50px] @[1120px]:w-[54px] @[1120px]:h-[54px] @[1400px]:w-[58px] @[1400px]:h-[58px] @[940px]:rounded-md @[940px]:p-[3px] shrink-0 border inline-flex items-center justify-center overflow-hidden',
                                  creatureThumbClass(item.rank),
                                )}
                              >
                                <HandbookItemIcon name={item.names['zh-CN']} size={64} className="!w-full !h-full" />
                              </CollectIcon>
                              <div className="flex-1 min-w-0 pt-[1px] flex flex-col gap-[5px]">
                                <button
                                  type="button"
                                  onClick={() => setId(item.id)}
                                  className="text-heading @[940px]:text-heading font-bold @[940px]:leading-5 text-text-primary pr-3.5 @[940px]:pr-0 truncate text-left after:absolute after:inset-0 after:rounded-panel"
                                >
                                  {displayName}
                                </button>
                                <div className="flex flex-wrap items-center gap-1">
                                  <span className={clsx('mp-badge', creatureRankTagClass(item.rank))}>
                                    {rankText}
                                  </span>
                                  <span className="mp-badge mp-badge-neutral font-medium text-text-secondary">
                                    {label(item.kind)}
                                  </span>
                                </div>
                                <div
                                  data-creature-l2-loc={item.id}
                                  className="flex @[940px]:hidden items-center min-h-[18px] text-caption text-text-secondary"
                                >
                                  <span className="truncate">{locText}</span>
                                </div>
                              </div>
                            </div>

                            <div className="hidden @[940px]:block text-body text-text-secondary truncate">
                              {locText}
                            </div>

                            <div className="hidden @[940px]:flex items-center flex-wrap gap-1.5 min-w-0">
                              <span
                                data-creature-l1-season={item.id}
                                className={clsx(
                                  'inline-flex items-center h-6 px-2 rounded-xs text-caption whitespace-nowrap',
                                  isSeasonRestricted
                                    ? 'mp-chip-gold font-semibold'
                                    : 'border border-border bg-bg-canvas font-medium text-text-primary',
                                )}
                              >
                                {seasonPart}
                              </span>
                              <span
                                data-creature-l1-time={item.id}
                                className={clsx(
                                  'inline-flex items-center min-h-6 px-2 rounded-xs text-caption [overflow-wrap:anywhere]',
                                  isTimeRestricted
                                    ? 'mp-chip-gold font-semibold'
                                    : 'bg-bg-panel text-text-secondary font-medium',
                                )}
                              >
                                {timePart}
                              </span>
                            </div>

                            <div className="hidden @[940px]:block text-right text-body font-semibold text-text-primary tabular-nums whitespace-nowrap">
                              {item.price !== null ? t('handbook.coinsAmount', { price: item.price }) : '—'}
                            </div>

                            <div className="mt-auto pt-1.5 flex @[940px]:hidden items-center justify-between gap-2 text-caption leading-4 text-text-muted tabular-nums">
                              <span className="text-body font-semibold text-text-primary">
                                {item.price !== null ? t('handbook.coinsAmount', { price: item.price }) : '—'}
                              </span>
                              <span className={clsx(
                                'inline-flex items-center min-h-6 px-2 rounded-xs text-caption shrink-0',
                                isRestricted
                                  ? 'mp-chip-gold font-semibold'
                                  : 'bg-bg-panel text-text-secondary font-medium',
                              )}>
                                {seasonPart} · {timePart}
                              </span>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(285px,1fr))] gap-4 pt-2 pr-2 items-stretch" data-creature-grid="true">
                    {visible.slice(shownPage * PAGE_SIZE, (shownPage + 1) * PAGE_SIZE).map((item) => (
                      <CreatureCard
                        key={item.id}
                        item={item}
                        checked={owned.has(item.id)}
                        onOpen={setId}
                        onToggle={(creatureId) => toggle(creatureId, handbookName(item.names, language))}
                      />
                    ))}
                  </div>
                )
              ) : (
                <div className="flex-1 min-h-[200px] flex items-center justify-center rounded-md border border-dashed border-border bg-bg-elevated text-sm text-text-secondary">
                  {t('handbook.noResults')}
                </div>
              )}

              {!inAlbum && maxPage > 0 && (
                <nav
                  aria-label={t('handbook.pagination')}
                  className="mt-auto pt-3 border-t border-border flex flex-wrap items-center justify-center gap-3 text-sm"
                >
                  <button
                    className={clsx(handbookControl, 'disabled:opacity-40')}
                    type="button"
                    disabled={shownPage === 0}
                    onClick={() => setPage(shownPage - 1)}
                  >
                    {t('handbook.previous')}
                  </button>
                  <span aria-live="polite" className="tabular-nums text-xs text-text-secondary">
                    {shownPage + 1} / {maxPage + 1}
                  </span>
                  <button
                    className={clsx(handbookControl, 'disabled:opacity-40')}
                    type="button"
                    disabled={shownPage >= maxPage}
                    onClick={() => setPage(shownPage + 1)}
                  >
                    {t('handbook.next')}
                  </button>
                </nav>
              )}
            </>
          )}
        </div>
      )}

      {isPage && detailContent && creature && (
        <DialogFrame
          open
          onClose={() => setId(null)}
          title={handbookName(creature.names, language)}
          width={760}
          closeLabel={t('common.close')}
        >
          {detailContent}
        </DialogFrame>
      )}
    </HandbookModal>
  );
}
