import { RecordAccountMenu } from './RecordAccountMenu';
import { FloatingScroll } from '@/components/ui/FloatingScroll';
import { useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import {
  Gamepad2,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { GAME_ICONS } from '@/assets/gameIcons';
import { useAppStore } from '@/stores/appStore';
import { useDialogueHotkey } from '@/hooks/useDialogueHotkey';
import { isTauri } from '@/utils/paths';
import { isWin32Instance } from '@/utils/idleRelease';
import { useExplorationStore } from '@/services/explorationService';
import { SelectionIndicator } from '@/components/ui/SelectionIndicator';
import { Tooltip } from '@/components/ui/Tooltip';
import { MinimapToolbarButtons } from '../MinimapToolbarButtons';
import { IslandToolbarButton } from '../IslandToolbarButton';
import { TopBarUpdateIndicator } from '../TopBarUpdateIndicator';
import { IntegrityBadge } from './IntegrityNotice';
import { WindowPinControl } from './WindowPinControl';
import { menuOf, type MenuPage, type PageView } from './pages';
import { useShell } from './ShellContext';

/**
 * Icon-rail geometry shared by every rail row: the 56px rail minus `nav.p-3` padding leaves
 * 32px of usable width. Rows keep one horizontal layout in both states — `.mp-nav-row` owns the
 * padding/gap interpolation and the row height — so the glyph stays put while the rail's right
 * edge slides past it and the collapse transition never makes the icons jump.
 */
const RAIL_ROW = 'mp-nav-row';
const RAIL_ICON = 'w-[18px] h-[18px] shrink-0';
const RAIL_GLYPH = 'w-[17px] h-[17px] shrink-0';
const RAIL_LABEL = 'mp-nav-fade flex-1 min-w-0 truncate';
const TOOL_BUTTON = 'relative z-[1] inline-flex size-8 shrink-0 items-center justify-center rounded-md text-text-secondary hover:bg-bg-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent';

/**
 * 导航分组标题：展开时显示文字，收起为图标栏时退化为一条居中细横线。两层标记同时常驻，
 * 由 `.mp-nav-fade` / `.mp-nav-fade-collapsed` 交错淡入淡出，切换时不会闪烁或跳高。
 */
function NavGroupHeading({ label }: { label: string }) {
  return (
    <div className="relative h-5">
      <div className="mp-nav-fade absolute inset-y-0 left-2 right-0 flex items-center text-body font-semibold text-text-muted tracking-[0.01em]">
        {label}
      </div>
      <div
        className="mp-nav-fade-collapsed absolute inset-0 flex items-center justify-center"
        aria-hidden="true"
      >
        <span className="mp-nav-group-rule" />
      </div>
    </div>
  );
}

export function DesktopSidebar() {
  const { t } = useTranslation();
  const dialogueHotkey = useDialogueHotkey();
  const {
    navigateRootPage,
    sidebarCollapsed,
    toggleSidebarCollapsed,
    connectAnchorRef,
    connectPopoverOpen,
    toggleConnectPopover,
  } = useShell();
  const navRef = useRef<HTMLElement>(null);
  const tauriRuntime = isTauri();

  const {
    currentPage,
    instances,
    activeInstanceId,
    instanceConnectionStatus,
    releaseWindowWhenIdle,
    manualWindow,
    projectInterface,
    selectedController,
  } = useAppStore(
    useShallow((state) => ({
      currentPage: state.currentPage,
      instances: state.instances,
      activeInstanceId: state.activeInstanceId,
      instanceConnectionStatus: state.instanceConnectionStatus,
      releaseWindowWhenIdle: state.releaseWindowWhenIdle,
      manualWindow: state.selectedWindow,
      projectInterface: state.projectInterface,
      selectedController: state.selectedController,
    })),
  );

  const collapsed = sidebarCollapsed;
  const toggleLabel = collapsed
    ? t('redesign.nav.expandSidebar', '展开侧边栏')
    : t('redesign.nav.collapseSidebar', '收起侧边栏');
  const ToggleIcon = collapsed ? PanelLeftOpen : PanelLeftClose;
  const assistEnabled = useExplorationStore(state => state.enabled);
  const assistStatus = useExplorationStore((state) => state.status);

  const runningCount = useMemo(
    () => instances.filter((inst) => inst.isRunning).length,
    [instances],
  );

  const connectionStatus = activeInstanceId ? instanceConnectionStatus[activeInstanceId] : undefined;
  // 优先级：已连接 > 连接中 > 空闲 > 未连接。
  // 常驻辅助用自己的连接，它在运行时游戏窗口其实是连着的，启动时也算连接中；
  // 开着「空闲时断开游戏窗口」时没连接是正常的，开始任务时会自动连接，显示为空闲。
  const connectionState: 'connected' | 'connecting' | 'idle' | 'disconnected' =
    connectionStatus === 'Connected' || assistStatus === 'running'
      ? 'connected'
      : connectionStatus === 'Connecting' || assistStatus === 'starting'
        ? 'connecting'
        : releaseWindowWhenIdle &&
            !manualWindow &&
            isWin32Instance(
              projectInterface,
              activeInstanceId ? selectedController[activeInstanceId] : undefined,
            )
          ? 'idle'
          : 'disconnected';
  const connectionPill = {
    connected: {
      className: 'mp-conn-pill-ok',
      dotClassName: 'mp-conn-dot-ok',
      label: t('controller.connected'),
    },
    connecting: {
      className: 'mp-conn-pill-connecting',
      dotClassName: 'bg-accent animate-pulse',
      label: t('controller.connecting'),
    },
    idle: {
      className: 'mp-conn-pill-idle',
      dotClassName: 'bg-text-muted',
      label: t('controller.idleStandby'),
    },
    disconnected: {
      className: 'mp-conn-pill-warn',
      dotClassName: 'bg-warning',
      label: t('controller.disconnected'),
    },
  }[connectionState];
  // 在设置里选了窗口但尚未连接时，侧栏直接显示所选窗口，避免看起来像
  // 什么都没选（「未连接」）。点开仍是连接面板，可正常连接。
  const manualWindowLabel =
    manualWindow && isWin32Instance(
      projectInterface,
      activeInstanceId ? selectedController[activeInstanceId] : undefined,
    )
      ? manualWindow.windowName || manualWindow.className || undefined
      : undefined;
  if (connectionState === 'disconnected' && manualWindowLabel) {
    connectionPill.label = manualWindowLabel;
    // 已选窗口尚未连接是正常状态，不用「未连接」的告警样式。
    connectionPill.className = 'mp-conn-pill-idle';
    connectionPill.dotClassName = 'bg-text-muted';
  }
  const connectionLabel = t('connection.title') + ' · ' + connectionPill.label;
  const settingsLabel = t('settings.title', '设置');

  const renderNavItem = ({ page, title, shortTitle = title, icon }: MenuPage & { page: PageView }) => {
    const active = currentPage === page;
    const label = t(shortTitle);
    const assist = page === 'assist';
    const description = assist
      ? [label, t(assistEnabled ? 'redesign.status.on' : 'redesign.status.off'), dialogueHotkey].join(' · ')
      : label;
    return (
      <Tooltip key={page} side="right" content={collapsed ? label : undefined}>
        <button
          type="button"
          onClick={() => navigateRootPage(page)}
          aria-current={active ? 'page' : undefined}
          data-selection-key={page}
          aria-label={assist ? description : undefined}
          className={clsx(
            'w-full rounded-md flex items-center text-reading select-none text-left focus-visible:outline-2 focus-visible:outline-accent',
            RAIL_ROW,
            assist && 'relative',
            active
              ? 'text-accent font-semibold'
              : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary font-medium',
          )}
        >
          <img
            src={icon}
            alt=""
            aria-hidden="true"
            className={clsx(RAIL_ICON, 'object-contain select-none')}
          />
          <span className={RAIL_LABEL}>{label}</span>
          {assist && assistEnabled && collapsed && (
            <span aria-hidden="true" className="absolute top-1 right-1 size-1.5 rounded-full bg-success" />
          )}
          {assist && (
            <span className="mp-nav-fade flex shrink-0 items-center gap-1.5 text-xs">
              {assistEnabled && <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />}
              <kbd className="mp-kbd mp-status-key max-w-12 truncate">{dialogueHotkey}</kbd>
            </span>
          )}
        </button>
      </Tooltip>
    );
  };

  const sidebarBody = () => (
    <>
      <FloatingScroll as="nav" ref={navRef} className="relative z-[1] pl-3 flex flex-col gap-4">
        {/* Keep the animated layer out of FloatingScroll's measured row sizes. */}
        <div aria-hidden="true" className="mp-nav-indicator">
          <SelectionIndicator
            containerRef={navRef}
            activeKey={currentPage}
            variant="nav"
            traverseOrdered
          />
        </div>
        <div className="mp-nav-primary">
          <button
            id="sidebar-autoflow-entry"
            type="button"
            onClick={() => navigateRootPage('main')}
            aria-current={currentPage === 'main' ? 'page' : undefined}
            data-selection-key="main"
            data-mp-tooltip={collapsed ? t('redesign.nav.instances', '自动流') : undefined}
            className={clsx(
              'mp-nav-row mp-nav-row-primary relative w-full rounded-md flex items-center text-reading text-left focus-visible:outline-2 focus-visible:outline-accent',
              currentPage === 'main'
                ? 'text-accent font-semibold'
                : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary font-medium',
            )}
          >
            <img
              src={GAME_ICONS.footprint}
              alt=""
              aria-hidden="true"
              className={clsx(RAIL_ICON, 'object-contain select-none')}
            />
            <span className={RAIL_LABEL}>{t('redesign.nav.instances', '自动流')}</span>
            {runningCount > 0 && (
              <>
                {/* 折叠态圆点与展开态徽标同时常驻，交错淡入淡出，收起过程中不会闪空。 */}
                <span
                  className="mp-nav-fade-collapsed absolute right-1 top-1 w-1.5 h-1.5 rounded-full bg-accent task-running-indicator"
                  aria-hidden="true"
                />
                <span
                  className="mp-nav-fade mp-nav-fade-badge shrink-0"
                  data-mp-tooltip={t('redesign.nav.running')}
                  aria-hidden="true"
                >
                  <span className="inline-flex items-center gap-1 px-1.5 h-5 rounded-full bg-[var(--mp-accent-soft)] border border-[var(--mp-selected-border)] text-accent text-body font-semibold tabular-nums">
                    <span className="w-1.5 h-1.5 rounded-full bg-accent task-running-indicator shrink-0" />
                    <span className="truncate">
                      {runningCount > 1 ? runningCount : t('redesign.nav.running', '运行中')}
                    </span>
                  </span>
                </span>
                <span className="sr-only">
                  {runningCount > 1
                    ? `${t('redesign.nav.running', '运行中')} ${runningCount}`
                    : t('redesign.nav.running', '运行中')}
                </span>
              </>
            )}
          </button>
        </div>

        {/* Group 1: 规划 */}
        <div className="space-y-1">
          <NavGroupHeading label={t('redesign.nav.planning', '规划')} />
          <div className="space-y-1">{menuOf('planning').map(renderNavItem)}</div>
        </div>

        {/* Group 2: 图鉴 */}
        <div className="space-y-1">
          <NavGroupHeading label={t('redesign.nav.handbooks', '星布谷图鉴')} />
          <div className="space-y-1">{menuOf('handbooks').map(renderNavItem)}</div>
        </div>
        {/* Group 3: 社区与工具 */}
        <div className="space-y-1">
          <NavGroupHeading label={t('redesign.nav.communityAndTools', '社区与工具')} />
          <div className="space-y-1">{menuOf('communityAndTools').map(renderNavItem)}</div>
        </div>

        <span aria-hidden="true" className="winter-drift">
          <span className="winter-friends">
            <span className="winter-snowman"><span /></span>
            <span className="winter-snowman"><span /></span>
          </span>
        </span>
        <span aria-hidden="true" className="chuxi-drift">
          <span className="chuxi-lanterns">
            <span className="chuxi-lantern"><span className="chuxi-lantern-char">福</span></span>
            <span className="chuxi-lantern chuxi-lantern-alt"><span className="chuxi-lantern-char">春</span></span>
          </span>
        </span>
      </FloatingScroll>

      {/* 展开时两行，收起时同一组按钮依次排列。 */}
      <div className="shrink-0 px-3 pt-1 pb-3 flex flex-col gap-1.5">
        <div className="relative z-[1] flex flex-wrap items-center gap-1 empty:hidden">
          {tauriRuntime && <TopBarUpdateIndicator placement="sidebar" />}
          <IntegrityBadge />
        </div>
        <div className="mp-conn-card relative z-[1]">
          <div className="mp-conn-context">
            <Tooltip content={connectionLabel} className={connectPopoverOpen ? 'hidden' : undefined}>
              <button
                id="connection-panel"
                ref={connectAnchorRef}
                type="button"
                data-connect-trigger="true"
                onClick={(event) => toggleConnectPopover(event.currentTarget)}
                aria-haspopup="dialog"
                aria-expanded={connectPopoverOpen}
                aria-label={connectionLabel}
                className={clsx(
                  'mp-nav-conn',
                  'inline-flex min-w-0 items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-accent',
                  collapsed ? 'size-8' : 'h-8 w-[66px] gap-[5px]',
                  connectionPill.className,
                )}
              >
                <span className="relative inline-flex shrink-0 items-center justify-center">
                  <Gamepad2 className="size-[17px]" aria-hidden="true" />
                  <span
                    aria-hidden="true"
                    className={clsx(
                      'absolute -top-0.5 -right-0.5 size-[7px] rounded-full ring-2 ring-bg-panel',
                      connectionPill.dotClassName,
                    )}
                  />
                </span>
                <span className="mp-nav-fade min-w-0 truncate text-caption font-semibold">
                  {connectionPill.label}
                </span>
              </button>
            </Tooltip>
            <span className="mp-conn-divider" aria-hidden="true" />
            <RecordAccountMenu collapsed={collapsed} />
          </div>
          <div className={clsx('mp-conn-tools', tauriRuntime ? 'justify-between' : 'justify-evenly')}>
            {tauriRuntime && <>
              <IslandToolbarButton />
              <MinimapToolbarButtons placement="sidebar" collapsed={collapsed} />
              <WindowPinControl collapsed={collapsed} />
              <span className="mp-conn-divider" aria-hidden="true" />
            </>}
            <button
              type="button"
              onClick={() => navigateRootPage('settings')}
              aria-current={currentPage === 'settings' ? 'page' : undefined}
              aria-label={settingsLabel}
              data-selection-key="settings"
              data-mp-tooltip={settingsLabel}
              className={clsx(TOOL_BUTTON, currentPage === 'settings' && 'mp-row-selected')}
            >
              <Settings className={clsx(RAIL_GLYPH, currentPage === 'settings' && 'text-accent')} strokeWidth={1.75} aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={toggleSidebarCollapsed}
              aria-label={toggleLabel}
              aria-expanded={!collapsed}
              aria-controls="desktop-sidebar"
              data-mp-tooltip={toggleLabel}
              data-testid="sidebar-collapse-toggle"
              data-mp-no-press
              className={TOOL_BUTTON}
            >
              <ToggleIcon className={RAIL_GLYPH} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </>
  );

  return (
    <aside
      id="desktop-sidebar"
      data-collapsed={collapsed ? 'true' : 'false'}
      aria-label={t('redesign.nav.sidebarLabel', 'Navigation')}
      className={clsx(
        'mp-nav-rail relative shrink-0 bg-bg-chrome flex flex-col min-h-0 select-none',
        sidebarCollapsed
          ? 'w-[var(--mp-sidebar-collapsed-width)]'
          : 'w-[var(--mp-sidebar-width)]',
      )}
    >
      <div className="mp-sidebar-content relative flex flex-col min-h-0 flex-1 w-full">
        <div className="mp-sidebar-caption" data-tauri-drag-region />
        {sidebarBody()}
      </div>
    </aside>
  );
}
