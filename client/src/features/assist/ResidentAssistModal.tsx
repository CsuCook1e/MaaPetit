import { GameLanguageNotice } from '@/components/ui/GameLanguageNotice';
import { SegmentedButton } from '@/components/ui/Segmented';
import { SelectDropdown } from '@/components/ui/SelectDropdown';
import { PageFrame, PageHeader } from '@/components/ui/PageFrame';
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useModalFocusTrap } from '@/components/ui/Modal';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import {
  Bell,
  Settings,
  Volume2,
  VolumeX,
  BookOpen,
  Bug,
  CheckCircle2,
  ChevronsUp,
  ClipboardList,
  Tags,
  Flower2,
  Compass,
  CookingPot,
  Fish,
  Footprints,
  Gift,
  Hammer,
  Sprout,
  Hand,
  MessageSquareMore,
  Music,
  Minus,
  Plus,
  Rabbit,
  RotateCcw,
  Shell,
  Sparkles,
  Utensils,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useAppStore } from '@/stores/appStore';
import { STAR_ORDERS_MAX_STEPS } from '@/records/dailyChecklist';
import { useStarOrdersCompletedToday } from '@/records/dailyChecklist/store';
import {
  getExplorationStatusLabel,
  setExplorationEnabled,
  useExplorationStore,
} from '@/services/explorationService';
import {
  canObserveFertilizer,
  canLabelItems,
  canRemindStarOrder,
  defaultStarOrderOptions,
  starOrderPrices,
  maxStarOrderQuietPeriods,
  type QuietPeriod,
  type StarOrderOptions,
  explorationFeatures,
  type ExplorationCategory,
  type ExplorationFeature,
} from '@/types/exploration';
import { GroupSelection } from '@/components/ui/GroupSelection';
import { SwitchTrack } from '@/components/ui/SwitchTrack';
import { Button } from '@/components/ui/Button';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { openDocsPage } from '@/utils/docsLinks';

export interface AssistItemMeta {
  key: ExplorationFeature;
  category: ExplorationCategory;
  icon: LucideIcon;
}

export type PickupMode = 'tap' | 'hold' | 'step_forward';
const PICKUP_MODES: readonly PickupMode[] = ['tap', 'hold', 'step_forward'];

export const ASSIST_ITEMS: readonly AssistItemMeta[] = [
  { key: 'AssistDialogue', category: 'explore', icon: MessageSquareMore },
  { key: 'AssistPickup', category: 'explore', icon: Hand },
  { key: 'AssistPlanetGift', category: 'explore', icon: Gift },
  { key: 'AssistAutoJump', category: 'explore', icon: ChevronsUp },
  { key: 'AssistAutoSprint', category: 'explore', icon: Rabbit },
  { key: 'AssistAutoEat', category: 'explore', icon: Utensils },
  { key: 'AssistFishing', category: 'activity', icon: Fish },
  { key: 'AssistAutoCatch', category: 'activity', icon: Shell },
  { key: 'AssistAutoBug', category: 'activity', icon: Bug },
  ...(canLabelItems ? [
    { key: 'AssistItemLabels' as const, category: 'activity' as const, icon: Tags },
    { key: 'AssistFlowerPairs' as const, category: 'activity' as const, icon: Flower2 },
  ] : []),
  { key: 'AssistHarvestStats', category: 'activity', icon: ClipboardList },
  { key: 'AssistRhythm', category: 'activity', icon: Music },
  { key: 'AssistCooking', category: 'activity', icon: CookingPot },
  { key: 'AssistCrafting', category: 'activity', icon: Hammer },
  ...(canObserveFertilizer ? [{ key: 'AssistFertilizerReminder' as const, category: 'activity' as const, icon: Sprout }] : []),
  { key: 'AssistFootprints', category: 'claim', icon: Footprints },
  { key: 'AssistEncyclopedia', category: 'claim', icon: BookOpen },
  ...(canRemindStarOrder ? [{ key: 'AssistStarOrder' as const, category: 'claim' as const, icon: Bell }] : []),
];

interface CategoryMeta {
  id: ExplorationCategory;
  icon: LucideIcon;
}

const CATEGORIES: readonly CategoryMeta[] = [
  {
    id: 'explore',
    icon: Compass,
  },
  {
    id: 'activity',
    icon: Fish,
  },
  {
    id: 'claim',
    icon: Gift,
  },
];

export interface ResidentAssistModalProps {
  open: boolean;
  onClose: () => void;
  hotkeyLabel: string;
  /** Desktop sidebar mounts this as a full-bleed page; mobile keeps modal overlay. */
  variant?: 'modal' | 'page';
}

export function ResidentAssistModal({
  open,
  onClose,
  hotkeyLabel,
  variant = 'modal',
}: ResidentAssistModalProps) {
  const { t, i18n } = useTranslation();
  const language = useAppStore((state) => state.language);
  const gameServer = useAppStore((state) => state.gameServer) ?? 'cn';
  const explorationSettings = useAppStore((state) => state.explorationSettings);
  const pickupModeOption = useAppStore((state) => state.globalOptionValues.AssistPickupMode);
  const pickupMode: PickupMode =
    pickupModeOption?.type === 'select' &&
    (pickupModeOption.caseName === 'hold' || pickupModeOption.caseName === 'step_forward')
      ? pickupModeOption.caseName
      : 'tap';
  const gameLanguageId = useId();
  const rhythmAudioOption = useAppStore((state) => state.globalOptionValues.AssistRhythmAudio);
  // AssistRhythmAudio defaults to on (default_case "Yes").
  const rhythmAudio = rhythmAudioOption?.type === 'switch' ? rhythmAudioOption.value : true;
  const rhythmFreePressOption = useAppStore((state) => state.globalOptionValues.AssistRhythmFreePress);
  // AssistRhythmFreePress defaults to off (default_case "No").
  const rhythmFreePress = rhythmFreePressOption?.type === 'switch' ? rhythmFreePressOption.value : false;
  const { enabled: assistEnabled, status: assistStatus, error: assistError } =
    useExplorationStore();
  const isPage = variant === 'page';
  const panelRef = useRef<HTMLDivElement>(null);
  const orderCard = useRef<HTMLDivElement>(null);
  const orderDialog = useRef<HTMLDialogElement>(null);
  const [compactOrders, setCompactOrders] = useState(false);
  const orderEnabled = explorationSettings.AssistStarOrder;
  const starOrdersDoneToday = useStarOrdersCompletedToday(gameServer, open && !!orderEnabled);
  useLayoutEffect(() => {
    const card = orderCard.current;
    if (!open || !orderEnabled || !card) return;
    const observer = new ResizeObserver(([entry]) => {
      // Leave room for both time selectors, independent of which switches are on.
      setCompactOrders(entry.contentRect.width < (language.startsWith('zh') ? 588 : 768));
    });
    observer.observe(card);
    return () => observer.disconnect();
  }, [open, orderEnabled, language, isPage]);
  useModalFocusTrap({
    active: open && !isPage,
    containerRef: panelRef,
    initialFocusRef: panelRef,
    nativeDialogRef: orderDialog,
    onEscape: onClose,
  });

  const selectedCount = useMemo(
    () => ASSIST_ITEMS.filter((item) => !!explorationSettings[item.key]).length,
    [explorationSettings],
  );
  const totalCount = ASSIST_ITEMS.length;
  const starMuted = explorationSettings.starOrderMuted === true;
  const soundAction = t(starMuted ? 'residentAssist.features.AssistStarOrder.unmute' : 'residentAssist.features.AssistStarOrder.mute');

  const preferencesLabel = t('residentAssist.features.AssistStarOrder.preferences');
  const orderOptions = explorationSettings.starOrderOptions ?? defaultStarOrderOptions;
  const toggleMute = () => useAppStore.getState().setExplorationFeature('starOrderMuted', !starMuted);

  if (!open) return null;

  const handleSelectPickupMode = (mode: PickupMode) => {
    useAppStore.getState().setGlobalOptionValue('AssistPickupMode', {
      type: 'select',
      caseName: mode,
    });
  };

  const handleToggleRhythmAudio = (next: boolean) => {
    useAppStore.getState().setGlobalOptionValue('AssistRhythmAudio', {
      type: 'switch',
      value: next,
    });
  };

  const handleToggleRhythmFreePress = (next: boolean) => {
    useAppStore.getState().setGlobalOptionValue('AssistRhythmFreePress', {
      type: 'switch',
      value: next,
    });
  };

  const handleToggleFeature = (feature: ExplorationFeature, next: boolean) => {
    const store = useAppStore.getState();
    store.setExplorationFeature(feature, next);
    if (!next && useExplorationStore.getState().enabled) {
      const stillAny = explorationFeatures.some(
        ({ key }) => key !== feature && !!store.explorationSettings[key],
      );
      if (!stillAny) {
        setExplorationEnabled(false);
      }
    }
  };

  const handleToggleMaster = (next: boolean) => {
    if (!next) {
      setExplorationEnabled(false);
      return;
    }
    const store = useAppStore.getState();
    const hasAny = explorationFeatures.some(({ key }) => !!store.explorationSettings[key]);
    if (!hasAny) {
      handleResetDefaults();
    }
    setExplorationEnabled(true);
  };

  const handleToggleCategory = (category: ExplorationCategory, enableAll: boolean) => {
    const store = useAppStore.getState();
    const items = ASSIST_ITEMS.filter((item) => item.category === category);
    for (const item of items) {
      store.setExplorationFeature(item.key, enableAll);
    }
    if (!enableAll && useExplorationStore.getState().enabled) {
      const updated = useAppStore.getState().explorationSettings;
      const stillAny = explorationFeatures.some(({ key }) => !!updated[key]);
      if (!stillAny) {
        setExplorationEnabled(false);
      }
    }
  };

  const handleDisableAll = () => {
    const store = useAppStore.getState();
    for (const item of ASSIST_ITEMS) {
      store.setExplorationFeature(item.key, false);
    }
    if (useExplorationStore.getState().enabled) {
      setExplorationEnabled(false);
    }
  };

  const handleResetDefaults = () => {
    const store = useAppStore.getState();
    for (const feature of explorationFeatures) {
      store.setExplorationFeature(feature.key, feature.defaultValue);
    }
    if (canRemindStarOrder) {
      store.setExplorationFeature('starOrderMuted', false);
      store.setStarOrderOptions(defaultStarOrderOptions);
    }
  };

  const headerContent = isPage ? (
    <PageHeader
      title={t('redesign.nav.assist')}
      context={
        <StatusBadge
          tone={assistStatus === 'error' ? 'warning' : assistStatus === 'running' ? 'accent' : 'neutral'}
          tooltip={getExplorationStatusLabel(assistStatus)}
        >
          {selectedCount}/{totalCount}
        </StatusBadge>
      }
      actions={
        <>
          <Button
            variant="quiet"
            icon={<BookOpen className="h-3.5 w-3.5" />}
            collapseLabel
            tooltip={t('docs.openTutorialHint', '在文档中心查看对应教程')}
            ariaLabel={t('docs.tutorial', '教程')}
            data-testid="resident-assist-docs-link"
            onClick={() => void openDocsPage('manual/features/resident-assist/', language)}
          >
            {t('docs.tutorial', '教程')}
          </Button>
          <span className="hidden md:inline-flex h-8 items-center gap-1.5 text-xs text-text-secondary">
            <kbd className="mp-kbd">{hotkeyLabel}</kbd>
          </span>
          <label
            className="relative flex cursor-pointer items-center gap-2 text-reading font-medium text-text-primary whitespace-nowrap"
            data-mp-tooltip={t('residentAssist.masterTooltip')}
          >
            <input
              type="checkbox"
              role="switch"
              aria-label={t('residentAssist.masterSwitchLabel')}
              data-testid="resident-assist-master-input"
              className="peer sr-only"
              checked={assistEnabled}
              onChange={(event) => handleToggleMaster(event.target.checked)}
            />
            <SwitchTrack checked={assistEnabled} />
          </label>
        </>
      }
    />
  ) : (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-bg-primary/60 px-5 py-3.5">
      <div className="flex min-w-0 items-center gap-3">
        <div
          className={clsx(
            'flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition-colors',
            assistEnabled
              ? assistStatus === 'error'
                ? 'bg-warning/15 text-warning'
                : 'bg-accent/15 text-accent'
              : 'bg-bg-tertiary text-text-secondary',
          )}
        >
          <Sparkles className="h-5 w-5" />
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <h2 className="text-heading font-semibold tracking-tight text-text-primary">
              {t('residentAssist.modalTitle')}
            </h2>
            <span className="mp-kbd">{hotkeyLabel}</span>
            <span
              className={clsx(
                'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs font-semibold leading-none',
                assistEnabled
                  ? assistStatus === 'running'
                    ? 'bg-accent/18 text-accent'
                    : assistStatus === 'error'
                      ? 'bg-warning/18 text-warning'
                      : 'bg-bg-tertiary text-text-secondary'
                  : 'bg-bg-tertiary text-text-secondary',
              )}
            >
              <span
                className={clsx(
                  'h-1.5 w-1.5 rounded-full',
                  assistEnabled
                    ? assistStatus === 'running'
                      ? 'bg-accent animate-pulse'
                      : assistStatus === 'error'
                        ? 'bg-warning'
                        : 'bg-text-secondary'
                    : 'bg-text-secondary/70',
                )}
              />
              {getExplorationStatusLabel(assistStatus)}
            </span>
          </div>
          <p className="mt-1 text-xs text-text-secondary">
            {t('residentAssist.modalSubtitle', {
              selected: selectedCount,
              total: totalCount,
            })}
          </p>
        </div>
      </div>

      <div className="flex items-center gap-2.5">
        <label
          className={clsx(
            'relative flex cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors',
            assistEnabled
              ? assistStatus === 'error'
                ? 'border-warning/45 bg-warning/12 text-warning'
                : 'border-accent/40 bg-accent/12 text-accent'
              : 'border-border/80 bg-bg-secondary text-text-primary hover:border-accent/35 hover:bg-bg-hover',
            selectedCount === 0 && !assistEnabled && 'opacity-50 cursor-not-allowed',
          )}
          data-mp-tooltip={t('residentAssist.masterTooltip')}
        >
          <span>{t('residentAssist.masterSwitchLabel')}</span>
          <input
            type="checkbox"
            role="switch"
            className="peer sr-only"
            disabled={selectedCount === 0 && !assistEnabled}
            checked={assistEnabled}
            onChange={(event) => handleToggleMaster(event.target.checked)}
          />
          <SwitchTrack checked={assistEnabled} />
        </label>
        <button
          type="button"
          onClick={onClose}
          className="rounded-xl p-1.5 text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
          aria-label={t('residentAssist.closeConfig')}
        >
          <X className="h-5 w-5" />
        </button>
      </div>
    </div>
  );

  const bodyContent = (
    <>
      {headerContent}

      {/* 错误提示栏 */}
      {assistError && (
        <div className="shrink-0 border-b border-warning/30 bg-warning/10 px-5 sm:px-7 py-2 text-xs text-warning">
          {assistError}
        </div>
      )}

      {/* 主体：桌面端 Chapter 8 三张白卡 + 2 列 1px 分割线网格 / 移动端分组卡片 */}
      <div
        className={clsx(
          isPage ? 'grow shrink-0 px-[var(--mp-page-gutter)] py-4' : 'flex-1 min-h-0 overflow-y-auto p-4 sm:p-5',
        )}
      >
        <div className={clsx(isPage ? 'w-full space-y-3' : 'space-y-3.5')}>
          {CATEGORIES.map((category) => {
            const GroupIcon = category.icon;
            const group = category.id === 'claim' && canRemindStarOrder ? 'claimAndRemind' : category.id;
            const items = ASSIST_ITEMS.filter((item) => item.category === category.id);
            const groupSelected = items.filter((item) => !!explorationSettings[item.key]).length;
            const groupTitle = t(`residentAssist.groups.${group}.title`);
            return (
              <section
                key={category.id}
                className={clsx(
                  isPage
                    ? 'mp-card'
                    : 'rounded-xl border border-border/70 bg-bg-primary/45 p-3.5 space-y-2.5',
                )}
              >
                <div
                  className={clsx(
                    isPage
                      ? 'mp-card-head !py-2.5'
                      : 'flex items-center justify-between gap-2 px-0.5',
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    {!isPage && (
                      <span
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg self-center mp-accent-tint"
                      >
                        <GroupIcon className="h-3.5 w-3.5" />
                      </span>
                    )}
                    <h2 className="mp-card-title">
                      {groupTitle}
                    </h2>
                    <span className="hidden truncate text-xs text-text-muted sm:inline">
                      {t(`residentAssist.groups.${group}.desc`)}
                    </span>
                  </div>
                  <GroupSelection
                    label={groupTitle}
                    selected={groupSelected}
                    total={items.length}
                    selectLabel={t('residentAssist.enableGroup')}
                    clearLabel={t('residentAssist.disableGroup')}
                    onChange={(enabled) => handleToggleCategory(category.id, enabled)}
                  />
                </div>

                <div
                  className={clsx(
                    isPage
                      ? 'grid grid-cols-1 md:grid-cols-2'
                      : 'grid grid-cols-1 sm:grid-cols-2 gap-2.5',
                  )}
                >
                  {items.map((item, idx) => {
                    const Icon = item.icon;
                    const checked = !!explorationSettings[item.key];
                    const evidence = item.key === 'AssistRhythm' ? 'required'
                      : item.key === 'AssistFootprints' || item.key === 'AssistEncyclopedia' ? 'chinese-text'
                        : undefined;
                    const languageId = evidence && i18n.language !== 'zh-CN' ? gameLanguageId + '-' + item.key : undefined;
                    const isLive = assistEnabled && checked;
                    const itemLabel = t(`residentAssist.features.${item.key}.label`);
                    const itemHint = t(`residentAssist.features.${item.key}.hint`);
                    const totalRows = Math.ceil(items.length / 2);
                    const rowIndex = Math.floor(idx / 2);
                    const isLastRow = rowIndex === totalRows - 1;
                    const isLeftCol = idx % 2 === 0;
                    return (
                      <div
                        key={item.key}
                        ref={item.key === 'AssistStarOrder' ? orderCard : undefined}
                        onClick={() => handleToggleFeature(item.key, !checked)}
                        className={clsx(
                          'relative flex cursor-pointer items-center justify-between gap-3 transition-colors',
                          item.key === 'AssistStarOrder' && checked && !compactOrders && 'flex-wrap !gap-y-0',
                          isPage
                            ? clsx(
                                'px-4 py-2.5',
                                idx < items.length - 1 && 'border-b border-border',
                                isLastRow && 'md:border-b-0',
                                isLeftCol && 'md:border-r md:border-border',
                                checked
                                  ? isLive && assistStatus === 'error'
                                    ? 'bg-warning/10'
                                    : 'bg-[var(--mp-selected-bg)]/60 hover:bg-[var(--mp-selected-bg)]'
                                  : 'hover:bg-bg-hover',
                              )
                            : clsx(
                                'items-start rounded-xl border p-3',
                                checked
                                  ? isLive && assistStatus === 'error'
                                    ? 'border-warning/45 bg-warning/10'
                                    : 'border-transparent bg-[var(--mp-selected-bg)]'
                                  : 'border-border/70 bg-bg-secondary/80 hover:border-border-strong hover:bg-bg-hover/65',
                              ),
                        )}
                      >
                        <div className="flex min-w-0 flex-1 items-start gap-2.5">
                          {!isPage && (
                            <div
                              className={clsx(
                                'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors',
                                checked
                                  ? isLive && assistStatus === 'error'
                                    ? 'bg-warning/18 text-warning'
                                    : 'mp-accent-tint'
                                  : 'bg-bg-tertiary text-text-secondary',
                              )}
                            >
                              <Icon className="h-4 w-4" />
                            </div>
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span
                                className={clsx(
                                  'leading-5 text-text-primary',
                                  isPage
                                    ? checked
                                      ? 'text-reading font-semibold'
                                      : 'text-reading font-medium'
                                    : 'text-reading font-semibold',
                                )}
                              >
                                {itemLabel}
                              </span>
                              {isLive && assistStatus === 'running' && !(item.key === 'AssistStarOrder' && starOrdersDoneToday) && (
                                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
                              )}
                            </div>
                            <p
                              className={clsx(
                                'mt-0.5 text-xs leading-[18px] text-text-muted',
                                isPage && 'line-clamp-2',
                              )}
                            >
                              {itemHint}
                            </p>
                            {item.key === 'AssistStarOrder' && checked && starOrdersDoneToday && (
                              <div className="mt-1.5" data-star-order-paused-today="true">
                                <StatusBadge
                                  tone="success"
                                  icon={<CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />}
                                  className="!h-auto max-w-full !whitespace-normal !leading-tight !rounded-lg py-1"
                                >
                                  {t('residentAssist.features.AssistStarOrder.pausedByChecklist', {
                                    done: STAR_ORDERS_MAX_STEPS,
                                    max: STAR_ORDERS_MAX_STEPS,
                                  })}
                                </StatusBadge>
                              </div>
                            )}
                            {evidence && <GameLanguageNotice evidence={evidence} id={languageId} />}
                            {item.key === 'AssistPickup' && (
                              <div
                                role="group"
                                aria-label={itemLabel}
                                className="mp-segmented mt-2 max-w-full !items-stretch"
                                onClick={(event) => event.stopPropagation()}
                              >
                                {PICKUP_MODES.map((mode) => {
                                  const active = pickupMode === mode;
                                  return (
                                    <SegmentedButton
                                      key={mode}
                                      onClick={(event) => {
                                        event.stopPropagation();
                                        handleSelectPickupMode(mode);
                                      }}
                                      className="min-w-0 !h-auto min-h-6 !whitespace-normal !px-1.5 py-1 !text-xs leading-tight [overflow-wrap:anywhere]"
                                      active={active}
                                    >
                                      {t(`residentAssist.features.AssistPickupModes.${mode}`)}
                                    </SegmentedButton>
                                  );
                                })}
                              </div>
                            )}
                            {item.key === 'AssistRhythm' && (
                              <div className="mt-2">
                                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
                                  <label
                                    className="relative flex max-w-full cursor-pointer items-center gap-1.5"
                                    title={t('residentAssist.features.AssistRhythmAudio.hint')}
                                    onClick={(event) => event.stopPropagation()}
                                  >
                                    <input
                                      type="checkbox"
                                      role="switch"
                                      aria-label={t('residentAssist.features.AssistRhythmAudio.label')}
                                      className="peer sr-only"
                                      checked={rhythmAudio}
                                      onChange={(event) => handleToggleRhythmAudio(event.target.checked)}
                                    />
                                    <SwitchTrack checked={rhythmAudio} compact />
                                    <span className="min-w-0 text-xs font-medium leading-4 text-text-primary">
                                      {t('residentAssist.features.AssistRhythmAudio.label')}
                                    </span>
                                  </label>
                                  <label
                                    className="relative flex max-w-full cursor-pointer items-center gap-1.5"
                                    title={t('residentAssist.features.AssistRhythmFreePress.hint')}
                                    onClick={(event) => event.stopPropagation()}
                                  >
                                    <input
                                      type="checkbox"
                                      role="switch"
                                      aria-label={t('residentAssist.features.AssistRhythmFreePress.label')}
                                      className="peer sr-only"
                                      checked={rhythmFreePress}
                                      onChange={(event) => handleToggleRhythmFreePress(event.target.checked)}
                                    />
                                    <SwitchTrack checked={rhythmFreePress} compact />
                                    <span className="min-w-0 text-xs font-medium leading-4 text-text-primary">
                                      {t('residentAssist.features.AssistRhythmFreePress.label')}
                                    </span>
                                  </label>
                                </div>
                                <p className="mt-1 text-xs leading-4 text-text-muted">
                                  {t('residentAssist.features.AssistRhythmAudio.hint')}
                                </p>
                              </div>
                            )}
                          </div>
                        </div>
                        {item.key === 'AssistStarOrder' && checked && (
                          <button
                            type="button"
                            aria-pressed={compactOrders ? undefined : starMuted}
                            aria-haspopup={compactOrders ? 'dialog' : undefined}
                            aria-label={compactOrders ? preferencesLabel : soundAction}
                            data-mp-tooltip={compactOrders ? preferencesLabel : soundAction}
                            className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-bg-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent"
                            onClick={(event) => {
                              event.stopPropagation();
                              if (compactOrders) {
                                event.currentTarget.focus({ preventScroll: true });
                                orderDialog.current?.showModal();
                              } else toggleMute();
                            }}
                          >
                            {compactOrders ? <Settings className="size-4" /> : starMuted ? <VolumeX className="size-4" /> : <Volume2 className="size-4" />}
                          </button>
                        )}
                        <div className="shrink-0">
                          <input
                            type="checkbox"
                            role="switch"
                            aria-label={itemLabel}
                            aria-describedby={languageId}
                            className="peer sr-only"
                            checked={checked}
                            onClick={(event) => event.stopPropagation()}
                            onChange={(event) =>
                              handleToggleFeature(item.key, event.target.checked)
                            }
                          />
                          <SwitchTrack checked={checked} />
                        </div>
                        {item.key === 'AssistStarOrder' && checked && (
                          compactOrders ? (
                            <dialog ref={orderDialog} aria-label={itemLabel}
                              className="m-auto w-96 max-w-[94vw] cursor-default rounded-xl border border-border bg-[var(--color-bg-elevated)] p-4 text-text-primary shadow-xl backdrop:bg-black/30"
                              onKeyDown={event => {
                                if (isPage || event.key !== 'Tab') event.stopPropagation();
                              }}
                              onClick={event => {
                                event.stopPropagation();
                                if (event.target === event.currentTarget) event.currentTarget.close();
                              }}>
                              <div className="flex items-center justify-between border-b border-border pb-2 text-sm font-semibold">
                                {itemLabel}
                                <button type="button" className="mp-btn mp-btn-sm" onClick={() => orderDialog.current?.close()}>
                                  {t('residentAssist.done')}
                                </button>
                              </div>
                              <label className="mt-3 flex cursor-pointer items-center gap-2 text-xs text-text-secondary">
                                <input type="checkbox" role="switch" className="peer sr-only" checked={starMuted} onChange={toggleMute} />
                                <SwitchTrack checked={starMuted} compact />
                                {t('residentAssist.features.AssistStarOrder.mute')}
                              </label>
                              <OrderPreferences value={orderOptions} compact />
                            </dialog>
                          ) : <OrderPreferences value={orderOptions} />
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      </div>

      {/* 弹窗底栏 */}
      {!isPage && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-bg-primary/60 px-5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleResetDefaults}
              className="inline-flex items-center gap-1.5 rounded-xl border border-border/80 bg-bg-secondary px-3 py-1.5 text-xs font-medium text-text-primary/90 transition-colors hover:border-accent/45 hover:text-accent"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {t('residentAssist.resetDefaults')}
            </button>
            <button
              type="button"
              onClick={handleDisableAll}
              disabled={selectedCount === 0}
              className="rounded-xl border border-border/80 bg-bg-secondary px-3 py-1.5 text-xs font-medium text-text-primary/90 transition-colors hover:border-warning/45 hover:text-warning disabled:opacity-45"
            >
              {t('residentAssist.disableAll')}
            </button>
          </div>
          <div className="flex items-center gap-3">
            <span className="hidden text-xs text-text-secondary md:inline">
              {t('residentAssist.expandedSaveHint')}
            </span>
            <button
              type="button"
              onClick={onClose}
              className="mp-btn mp-btn-sm mp-btn-primary"
            >
              {t('residentAssist.done')}
            </button>
          </div>
        </div>
      )}
    </>
  );

  if (isPage) {
    return (
      <PageFrame>
        {bodyContent}
      </PageFrame>
    );
  }

  return createPortal(
    <div
      className="fixed inset-x-0 bottom-0 top-[var(--mp-titlebar-height,0px)] z-[130] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        // Keep the browser's default mousedown from blurring the restored trigger.
        event.preventDefault();
        onClose();
      }}
    >
      <div
        role="dialog"
        ref={panelRef}
        tabIndex={-1}
        data-mp-expand=""
        aria-modal="true"
        aria-label={t('residentAssist.modalTitle')}
        className="flex max-h-[86vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-border bg-bg-secondary shadow-2xl"
      >
        {bodyContent}
      </div>
    </div>,
    document.body,
  );
}

function OrderPreferences({ value, compact }: { value: StarOrderOptions; compact?: boolean }) {
  const fishingLanguageId = useId();
  const { t, i18n } = useTranslation();
  const label = (key: string) => t(`residentAssist.features.AssistStarOrder.${key}`);
  const change = (patch: Partial<StarOrderOptions>) =>
    useAppStore.getState().setStarOrderOptions({ ...value, ...patch });
  const periods: QuietPeriod[] = [{ from: value.from, until: value.until }, ...(value.extraQuiet ?? [])];
  const setPeriods = ([first, ...rest]: QuietPeriod[]) =>
    change({ ...first, extraQuiet: rest.length ? rest.slice(0, maxStarOrderQuietPeriods - 1) : undefined });
  const timeButton = 'inline-flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-bg-hover focus-visible:outline-2 focus-visible:outline-accent';
  const priceOptions = useMemo(
    () => starOrderPrices.map((price) => ({ value: String(price), label: String(price) })),
    [],
  );
  const hourOptions = useMemo(
    () => Array.from({ length: 24 }, (_, i) => ({ value: String(i), label: `${String(i).padStart(2, '0')}:00` })),
    [],
  );
  return (
    <div role="group" aria-label={label('label')} onClick={event => event.stopPropagation()}
      className={clsx('flex w-full cursor-default gap-x-3 gap-y-3 text-xs text-text-secondary',
        compact ? 'mt-3 flex-col' : 'mt-2 flex-wrap items-start')}>
      <div className="flex min-h-7 flex-wrap items-center gap-1.5">
        <label className="flex cursor-pointer flex-wrap items-center gap-1.5">
          <input type="checkbox" role="switch" className="peer sr-only" checked={value.fishing}
            aria-describedby={i18n.language === 'zh-CN' ? undefined : fishingLanguageId}
            onChange={e => change({ fishing: e.target.checked })} />
          <SwitchTrack checked={value.fishing} compact />
          {label('fishing')}
          <GameLanguageNotice evidence="chinese-text" id={fishingLanguageId} />
        </label>
        {value.fishing && (
          <div className="flex items-center gap-1.5">
            <span>{label('minimum')}</span>
            <SelectDropdown
              ariaLabel={label('minimum')}
              value={String(value.minimum)}
              onChange={(val) => change({ minimum: Number(val) })}
              align="start"
              minMenuWidth={92}
              triggerClassName="mp-control-xs"
              options={priceOptions}
            />
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-start gap-1.5">
        <label className="flex h-7 cursor-pointer items-center gap-1.5">
          <input type="checkbox" role="switch" className="peer sr-only" checked={value.quiet}
            onChange={e => change({ quiet: e.target.checked })} />
          <SwitchTrack checked={value.quiet} compact />
          {label('quiet')}
        </label>
        {value.quiet && <div className="flex flex-col gap-1.5">
          {periods.map((period, index) => {
            const update = (patch: Partial<QuietPeriod>) =>
              setPeriods(periods.map((p, i) => i === index ? { ...p, ...patch } : p));
            return (
              <div key={index}>
                <div className="flex items-center gap-1">
                  <SelectDropdown
                    ariaLabel={label('from') + ' ' + (index + 1)}
                    value={String(period.from)}
                    onChange={(val) => update({ from: Number(val) })}
                    align="start"
                    minMenuWidth={96}
                    triggerClassName="mp-control-xs tabular-nums"
                    options={hourOptions}
                  />
                  <span>–</span>
                  <SelectDropdown
                    ariaLabel={label('until') + ' ' + (index + 1)}
                    value={String(period.until)}
                    onChange={(val) => update({ until: Number(val) })}
                    align="start"
                    minMenuWidth={96}
                    triggerClassName="mp-control-xs tabular-nums"
                    options={hourOptions}
                  />
                  {periods.length > 1 && (
                    <button type="button" className={timeButton}
                      aria-label={label('removePeriod') + ' ' + (index + 1)} data-mp-tooltip={label('removePeriod')}
                      onClick={() => setPeriods(periods.filter((_, i) => i !== index))}>
                      <Minus className="size-4" />
                    </button>
                  )}
                  {index === periods.length - 1 && periods.length < maxStarOrderQuietPeriods && (
                    <button type="button" className={clsx(timeButton, 'border border-border bg-bg-primary text-accent')}
                      aria-label={label('addPeriod')} data-mp-tooltip={label('addPeriod')}
                      onClick={() => setPeriods([...periods, { from: period.until, until: period.until }])}>
                      <Plus className="size-4" />
                    </button>
                  )}
                </div>
                {period.from === period.until && <div className="mt-1 text-warning">{label('equal')}</div>}
              </div>
            );
          })}
        </div>}
      </div>
    </div>
  );
}
