import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { useAppStore } from '@/stores/appStore';
import type { SearchAggregator } from '@/components/items/ShopSearchButton';
import { useMediaQuery } from '@/hooks/useIsMobile';
import { TabRailSpace } from '@/components/ui/tabRailSpace';
import { useTabSpace } from './useTabSpace';
import type { PageView, TargetOf } from './pages';

export interface ShellContextValue {
  /** Per-instance transient focused task id for the desktop right detail pane. */
  selectedTaskByInstance: Record<string, string | null>;
  getSelectedTaskId: (instanceId: string | undefined) => string | null;
  setSelectedTaskId: (instanceId: string, taskId: string | null) => void;

  /** Collapsible bottom logs drawer on the desktop main workspace. */
  logsOpen: boolean;
  setLogsOpen: (open: boolean) => void;
  toggleLogs: () => void;

  /** Whether the inline integrity warning banner may show inside the logs drawer header. */
  canShowIntegrityBanner: boolean;

  /** Desktop connection popover visibility (lifecycle stays mounted persistently). */
  connectPopoverOpen: boolean;
  setConnectPopoverOpen: (open: boolean) => void;
  toggleConnectPopover: (anchor?: HTMLElement | null) => void;
  connectAnchorRef: RefObject<HTMLButtonElement | null>;
  activeConnectAnchorEl: HTMLElement | null;

  /** Navigation rail collapsed state; manual toggles stay until the window crosses the breakpoint. */
  sidebarCollapsed: boolean;
  toggleSidebarCollapsed: () => void;

  /** Add-task panel open state shared between Toolbar host and main workspace. */
  showAddTaskPanel: boolean;
  setShowAddTaskPanel: (open: boolean) => void;
  toggleAddTaskPanel: () => void;

  /** Opens a page from the one on screen, which it then leads back to, at something in particular if it takes a target. */
  openPage: <P extends PageView>(page: P, target?: TargetOf<P>) => void;
  /** The last opening by another page, or at something in particular */
  jump: { page: PageView; target: unknown; seq: number } | null;
  /** The pages that led here, the one on screen last. Empty after the side bar was used */
  trail: readonly PageView[];
  goBack: () => void;

  /** Goes to a page as the side bar does: nothing leads back from there */
  navigateRootPage: <P extends PageView>(page: P, target?: TargetOf<P>) => void;
  openAggregatorSearch: SearchAggregator;

  /** Persistent portal slots for unique Toolbar & ConnectionPanel hosts. */
  toolbarSlotEl: HTMLDivElement | null;
  setToolbarSlotEl: (el: HTMLDivElement | null) => void;
  connectionSlotEl: HTMLDivElement | null;
  setConnectionSlotEl: (el: HTMLDivElement | null) => void;
}

const ShellContext = createContext<ShellContextValue | null>(null);

/**
 * Below 1080px the sidebar always starts collapsed. Longer tab bars can request
 * this earlier, after their secondary labels have been compacted.
 */
export const NAV_AUTO_COLLAPSE_QUERY = '(max-width: 1079px)';

function useSidebarToggle(autoCollapsed: boolean) {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(autoCollapsed);
  useEffect(() => {
    setSidebarCollapsed(autoCollapsed);
  }, [autoCollapsed]);
  const toggleSidebarCollapsed = useCallback(
    () => setSidebarCollapsed((prev) => !prev),
    [],
  );
  return { sidebarCollapsed, toggleSidebarCollapsed };
}

export interface ShellProviderProps {
  showAddTaskPanel: boolean;
  setShowAddTaskPanel: (open: boolean) => void;
  canShowIntegrityBanner?: boolean;
  children: ReactNode;
}

export function ShellProvider({
  showAddTaskPanel,
  setShowAddTaskPanel,
  canShowIntegrityBanner = false,
  children,
}: ShellProviderProps) {
  const setCurrentPage = useAppStore((s) => s.setCurrentPage);

  const [selectedTaskByInstance, setSelectedTaskByInstance] = useState<
    Record<string, string | null>
  >({});
  const [logsOpen, setLogsOpen] = useState(false);
  const [connectPopoverOpen, setConnectPopoverOpen] = useState(false);
  const [activeConnectAnchorEl, setActiveConnectAnchorEl] = useState<HTMLElement | null>(null);
  const autoCollapsed = useMediaQuery(NAV_AUTO_COLLAPSE_QUERY);
  const { fit, needsSpace, manual } = useTabSpace();
  const automatic = autoCollapsed || needsSpace;
  const { sidebarCollapsed, toggleSidebarCollapsed: toggle } = useSidebarToggle(automatic);
  useEffect(() => { manual.current = false; }, [automatic, manual]);
  const toggleSidebarCollapsed = useCallback(() => {
    manual.current = automatic && sidebarCollapsed;
    toggle();
  }, [automatic, sidebarCollapsed, manual, toggle]);

  const [jump, setJump] = useState<ShellContextValue['jump']>(null);
  const jumpCount = useRef(0);
  const [trail, setTrail] = useState<readonly PageView[]>([]);
  const connectPopoverOpenRef = useRef(connectPopoverOpen);
  connectPopoverOpenRef.current = connectPopoverOpen;

  const [toolbarSlotEl, setToolbarSlotEl] = useState<HTMLDivElement | null>(null);
  const [connectionSlotEl, setConnectionSlotEl] = useState<HTMLDivElement | null>(null);
  const connectAnchorRef = useRef<HTMLButtonElement | null>(null);

  const getSelectedTaskId = useCallback(
    (instanceId: string | undefined) => {
      if (!instanceId) return null;
      return selectedTaskByInstance[instanceId] ?? null;
    },
    [selectedTaskByInstance],
  );

  const setSelectedTaskId = useCallback((instanceId: string, taskId: string | null) => {
    setSelectedTaskByInstance((prev) =>
      prev[instanceId] === taskId ? prev : { ...prev, [instanceId]: taskId },
    );
  }, []);

  const toggleLogs = useCallback(() => setLogsOpen((prev) => !prev), []);
  const toggleConnectPopover = useCallback((anchor?: HTMLElement | null) => {
    const next = !connectPopoverOpenRef.current;
    connectPopoverOpenRef.current = next;
    setConnectPopoverOpen(next);
    if (next && anchor) {
      setActiveConnectAnchorEl(anchor);
    } else if (next) {
      setActiveConnectAnchorEl(null);
    }
  }, []);
  const toggleAddTaskPanel = useCallback(
    () => setShowAddTaskPanel(!showAddTaskPanel),
    [showAddTaskPanel, setShowAddTaskPanel],
  );

  const openPage = useCallback<ShellContextValue['openPage']>((page, target) => {
    const here = useAppStore.getState().currentPage;
    if (here !== page) {
      setTrail((pages) => [...(pages[pages.length - 1] === here ? pages.slice(-12) : [here]), page]);
    }
    setJump({ page, target: target ?? null, seq: ++jumpCount.current });
    setCurrentPage(page);
  }, [setCurrentPage]);

  const goBack = useCallback(() => {
    const to = trail[trail.length - 2];
    if (!to) return;
    setTrail(trail.slice(0, -1));
    setCurrentPage(to);
  }, [trail, setCurrentPage]);

  const navigateRootPage = useCallback<ShellContextValue['navigateRootPage']>((page, target) => {
    setTrail([]);
    setJump(target ? { page, target, seq: ++jumpCount.current } : null);
    setCurrentPage(page);
  }, [setCurrentPage]);

  const openAggregatorSearch = useCallback<SearchAggregator>(
    (search, channel = 'shop') => openPage('aggregator', { search, channel }),
    [openPage],
  );

  const value = useMemo<ShellContextValue>(
    () => ({
      selectedTaskByInstance,
      getSelectedTaskId,
      setSelectedTaskId,
      logsOpen,
      setLogsOpen,
      toggleLogs,
      canShowIntegrityBanner,
      connectPopoverOpen,
      setConnectPopoverOpen,
      toggleConnectPopover,
      connectAnchorRef,
      activeConnectAnchorEl,
      sidebarCollapsed,
      toggleSidebarCollapsed,
      showAddTaskPanel,
      setShowAddTaskPanel,
      toggleAddTaskPanel,
      openPage,
      jump,
      trail,
      goBack,
      navigateRootPage,
      openAggregatorSearch,
      toolbarSlotEl,
      setToolbarSlotEl,
      connectionSlotEl,
      setConnectionSlotEl,
    }),
    [
      selectedTaskByInstance,
      getSelectedTaskId,
      setSelectedTaskId,
      logsOpen,
      toggleLogs,
      canShowIntegrityBanner,
      connectPopoverOpen,
      toggleConnectPopover,
      activeConnectAnchorEl,
      sidebarCollapsed,
      toggleSidebarCollapsed,
      showAddTaskPanel,
      setShowAddTaskPanel,
      toggleAddTaskPanel,
      openPage,
      jump,
      trail,
      goBack,
      navigateRootPage,
      openAggregatorSearch,
      toolbarSlotEl,
      connectionSlotEl,
    ],
  );

  return (
    <ShellContext.Provider value={value}>
      <TabRailSpace.Provider value={fit}>{children}</TabRailSpace.Provider>
    </ShellContext.Provider>
  );
}

export function useShell(): ShellContextValue {
  const ctx = useContext(ShellContext);
  if (!ctx) {
    throw new Error('useShell must be used inside ShellProvider');
  }
  return ctx;
}

export function useOptionalShell(): ShellContextValue | null {
  return useContext(ShellContext);
}
