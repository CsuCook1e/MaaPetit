import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { useAppStore } from '@/stores/appStore';
import { BackgroundOverlay } from '@/components/BackgroundOverlay';
import { ChuxiOverlay } from '@/components/ChuxiOverlay';
import { SnowfallOverlay } from '@/components/SnowfallOverlay';
import { useChuxiSeason } from '@/utils/chuxiFestival';
import { useWinterSnowSeason } from '@/utils/winterSnow';
import { ConnectionLostOverlay } from '@/components/app/ConnectionLostOverlay';
import { WebUIBetaBanner } from '@/components/app/WebUIBetaBanner';
import { TitleBar } from '@/components/TitleBar';
import { Toolbar } from '@/features/tasks/toolbar/Toolbar';
import { ConnectionPanel } from '@/components/connection/ConnectionPanel';
import { detectPlatform, isTauri } from '@/utils/paths';
import { playInterfaceEntry } from '@/utils/interfaceMotion';
import { DesktopSidebar } from './DesktopSidebar';
import { ConnectPopover } from './ConnectPopover';
import { PageArea } from './PageArea';
import { useShell } from './ShellContext';

export interface DesktopAppShellProps {
  backgroundImageDataUrl?: string;
  onBackgroundError?: (url: string) => void;
  topBanner?: ReactNode;
  globalModals: ReactNode;
  toaster: ReactNode;
}

export function DesktopAppShell({
  backgroundImageDataUrl,
  onBackgroundError,
  topBanner,
  globalModals,
  toaster,
}: DesktopAppShellProps) {
  const currentPage = useAppStore((s) => s.currentPage);
  const interfaceMotionEnabled = useAppStore((s) => s.interfaceMotionEnabled);
  const winterSnowEnabled = useAppStore((s) => s.winterSnowEnabled);
  const chuxiThemeEnabled = useAppStore((s) => s.chuxiThemeEnabled);
  const accentColor = useAppStore((s) => s.accentColor);
  const restoreNonSeasonalAccent = useAppStore((s) => s.restoreNonSeasonalAccent);
  const inSeason = useWinterSnowSeason();
  const inChuxiSeason = useChuxiSeason();
  const chuxi = inChuxiSeason && chuxiThemeEnabled;
  const snow = !chuxi && inSeason && winterSnowEnabled;

  useEffect(() => {
    if (!inChuxiSeason && accentColor === 'chuxi') {
      restoreNonSeasonalAccent();
    }
  }, [inChuxiSeason, accentColor, restoreNonSeasonalAccent]);

  const {
    showAddTaskPanel,
    toggleAddTaskPanel,
    toolbarSlotEl,
    connectionSlotEl,
    sidebarCollapsed,
  } = useShell();

  const mainRef = useRef<HTMLElement>(null);
  const previousPageRef = useRef(currentPage);

  useLayoutEffect(() => {
    if (previousPageRef.current === currentPage) return;
    previousPageRef.current = currentPage;
    const animation = playInterfaceEntry(mainRef.current, interfaceMotionEnabled);
    return () => animation?.cancel();
  }, [currentPage, interfaceMotionEnabled]);

  return (
    <div
      data-winter-sky={snow && !backgroundImageDataUrl ? true : undefined}
      data-chuxi-sky={chuxi && !backgroundImageDataUrl ? true : undefined}
      data-chuxi-season={chuxi ? true : undefined}
      data-window-platform={isTauri() ? detectPlatform() : undefined}
      className={`h-[100dvh] md:h-full w-full flex flex-col overflow-x-auto overflow-y-hidden md:overflow-hidden bg-bg-canvas relative ${backgroundImageDataUrl || snow || chuxi ? 'has-background-image' : ''}`}
    >
      <div className={`${currentPage === 'main' || currentPage === 'aggregator' ? 'min-w-0' : 'min-w-[375px] md:min-w-0'} w-full flex-1 min-h-0 flex flex-col relative`}>
        <BackgroundOverlay imageDataUrl={backgroundImageDataUrl} onError={onBackgroundError}>
          {snow && <SnowfallOverlay animate={interfaceMotionEnabled} wallpaper={!!backgroundImageDataUrl} />}
          {chuxi && <ChuxiOverlay animate={interfaceMotionEnabled} wallpaper={!!backgroundImageDataUrl} />}

        <ConnectionLostOverlay />

      <TitleBar />

      {/* Web UI notices sit below blocking modals (FirstRunSetup / DialogFrame z-[150+]) */}
      <div className="mp-shell-banners relative z-20 shrink-0">
        <WebUIBetaBanner />
      </div>

      {/*
        Single persistent desktop hosts:
        - Toolbar keeps taskStartService, global hotkeys and preflight/permission modals alive across ALL pages.
        - ConnectionPanel keeps active-instance auto-reconnect alive even while ConnectPopover is closed.
      */}
      <Toolbar
        headless
        hideCollapseAll
        desktopHeaderMode
        showAddPanel={showAddTaskPanel}
        onToggleAddPanel={toggleAddTaskPanel}
        portalTarget={currentPage === 'main' ? toolbarSlotEl : null}
      />
      <ConnectionPanel
        headless
        forceExpanded
        panelId={null}
        portalTarget={connectionSlotEl}
      />

      <div className="relative z-10 flex-1 min-h-0 w-full overflow-hidden">
        <div
          className="mp-nav-shell h-full min-w-0 flex min-h-0"
          data-nav-collapsed={sidebarCollapsed ? 'true' : 'false'}
        >
          <DesktopSidebar />
          <main ref={mainRef} className="flex-1 min-w-0 flex flex-col bg-bg-canvas md:bg-transparent overflow-hidden relative">
            <PageArea banner={topBanner} />
          </main>
        </div>
      </div>

      <ConnectPopover />

      {/* Global blocking modals sit above ConnectPopover and z-[145] portaled connection menus, below z-[150] DialogFrame. */}
      <div className="relative z-[148]">{globalModals}</div>

      {toaster}
        </BackgroundOverlay>
      </div>
    </div>
  );
}
