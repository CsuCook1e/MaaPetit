import { useAccountStateStore } from '@/stores/accountStateStore';
import { useFishingOverlaySync } from '@/hooks/useFishingOverlaySync';
import {
  initializeExploration,
  monitorExploration,
  setExplorationEnabled,
  useExplorationStore,
} from '@/services/explorationService';
import { explorationFeatures } from '@/types/exploration';
import { useState, useEffect, useRef, useCallback, lazy, Suspense } from 'react';
import {
  useAppStore,
  flushPendingConfig,
  flushSaveConfig,
  hasPendingConfigSave,
} from '@/stores/appStore';
import {
  TitleBar,
  TabBar,
  TaskList,
  AddTaskPanel,
  Toolbar,
  LogsPanel,
  ConnectionPanel,
} from '@/components';
import { BackgroundOverlay } from '@/components/BackgroundOverlay';
import type { BadPathType } from '@/components';
import {
  autoLoadInterface,
  loadConfig,
  loadConfigFromStorage,
  consumeSelfSave,
  consumeConfigRecoveryNotice,
  markSelfSave,
  resolveI18nText,
  maaService,
  stopInstanceTasksAndExitApp,
} from '@/services';
import type { ConfigRecoveryNotice } from '@/services';
import { clearIconDataUrlCache, loadIconAsDataUrl } from '@/services/contentResolver';
import * as wsService from '@/services/wsService';
import {
  peekUpdateCompleteInfo,
  getLastSeenAppVersion,
  setLastSeenAppVersion,
  resolveUpdateCompletion,
  getPendingUpdateInfo,
  clearPendingUpdateInfo,
  isDebugVersion,
} from '@/services/updateService';
import {
  checkForSilentUpdate,
  MANDATORY_AUTO_UPDATE_INTERVAL_MINUTES,
  scheduleAutoUpdateChecks,
  setAutoTaskLaunchPending,
  tryAutoInstallUpdate,
} from '@/services/silentUpdater';
import { initTelemetry, isTelemetryBlockedByBuild } from '@/services/telemetryService';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { useShallow } from 'zustand/react/shallow';
// register/unregisterAll 在 useEffect 内动态导入，此处仅声明类型引用
// （动态导入可避免浏览器环境加载失败）
let _globalShortcutModule: typeof import('@tauri-apps/plugin-global-shortcut') | null = null;
async function getGlobalShortcut() {
  if (!_globalShortcutModule) {
    _globalShortcutModule = await import('@tauri-apps/plugin-global-shortcut');
  }
  return _globalShortcutModule;
}
import { loggers } from '@/utils/logger';
import { setBackendPort, getApiBase, apiGet } from '@/utils/backendApi';
import { getAllLogsFromBackend, type LogEntryDto } from '@/utils/logStdout';
import { cleanupExpiredLogs, cleanupOrphanCache, trimLogBudgets } from '@/utils/logRetention';
import { useMaaCallbackLogger, useMaaAgentLogger } from '@/utils/useMaaCallbackLogger';
import { subscribeBackendEvent } from '@/utils/backendEvent';
import i18n, { getInterfaceLangKey } from '@/i18n';
import { applyTheme, resolveThemeMode, registerCustomAccent, clearCustomAccents } from '@/themes';
import { Toaster, toast } from 'sonner';
import { loadWebUIAppearance, loadWebUILayout } from '@/services/appearanceStorage';
import {
  clearPersistedRuntimeLogs,
  flushPersistedRuntimeLogs,
  loadPersistedRuntimeLogs,
  mergeRuntimeLogs,
  persistRuntimeLogs,
} from '@/utils/runtimeLogPersistence';
import {
  isTauri,
  isValidWindowSize,
  setWindowTitle,
  setWindowSize,
  setWindowPosition,
  getWindowSize,
  getWindowPosition,
  focusWindow,
  showWindow,
  MIN_LEFT_PANEL_WIDTH,
} from '@/utils/windowUtils';
import { LoadingScreen } from './components/app';
import { ConnectionLostOverlay } from './components/app/ConnectionLostOverlay';
import { WebUIBetaBanner } from './components/app/WebUIBetaBanner';
import { AccountStatusActions } from './components/AccountStatusActions';
import { useRunResultNotifier } from '@/utils/useRunResultNotifier';

/** Keep in step with SETUP_VERSION in FirstRunSetup, which stays lazily loaded. */
const SETUP_VERSION = 1;
const STARTUP_FREE_NOTICE_LOG_ID = 'maapetit-startup-free-notice';
import { startGlobalCallbackListener } from './components/connection/callbackCache';
import { useIsMobile } from '@/hooks/useIsMobile';
import { ScrollText } from 'lucide-react';
import { defaultConfig, defaultWindowSize, isValidMxuConfig } from '@/types/config';

const log = loggers.app;

type LoadingState = 'loading' | 'success' | 'error';

// 页面过渡动画时长（ms）
const PAGE_TRANSITION_DURATION = 120;

const LazySettingsPage = lazy(async () => {
  const module = await import('@/components/SettingsPage');
  return { default: module.SettingsPage };
});

const LazyTaskStatsPage = lazy(async () => {
  const module = await import('@/components/TaskStatsPage');
  return { default: module.TaskStatsPage };
});
const LazyAggregatorPage = lazy(() => import('@/components/AggregatorPage'));

const LazyAutoWelcomeDialog = lazy(async () => {
  const module = await import('@/components/WelcomeDialog');
  return { default: module.AutoWelcomeDialog };
});

const LazyInstallConfirmModal = lazy(async () => {
  const module = await import('@/components/InstallConfirmModal');
  return { default: module.InstallConfirmModal };
});

const LazyVCRedistModal = lazy(async () => {
  const module = await import('@/components/VCRedistModal');
  return { default: module.VCRedistModal };
});

const LazyFirstRunSetup = lazy(async () => {
  const module = await import('@/components/FirstRunSetup');
  return { default: module.FirstRunSetup };
});

const LazyOnboardingOverlay = lazy(async () => {
  const module = await import('@/components/OnboardingOverlay');
  return { default: module.OnboardingOverlay };
});

const LazyBadPathModal = lazy(async () => {
  const module = await import('@/components/BadPathModal');
  return { default: module.BadPathModal };
});

const LazyVersionWarningModal = lazy(async () => {
  const module = await import('./components/app/VersionWarningModal');
  return { default: module.VersionWarningModal };
});

function App() {
  const logRetentionDays = useAppStore((state) => state.logRetentionDays);
  const anyInstanceRunning = useAppStore((state) => state.instances.some((instance) => instance.isRunning));
  const explorationEnabled = useExplorationStore((state) => state.enabled);
  const anyAutomationActive = anyInstanceRunning || explorationEnabled;
  const wasAutomationActiveRef = useRef(false);
  useEffect(() => {
    const refresh = () => void useAccountStateStore.getState().refresh().catch(() => {});
    refresh();
    const timer = window.setInterval(refresh, 10000);
    window.addEventListener("focus", refresh);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, []);
  useEffect(() => monitorExploration(), []);
  const [loadingState, setLoadingState] = useState<LoadingState>('loading');
  useFishingOverlaySync(loadingState === 'success');
  useEffect(() => {
    if (loadingState !== 'success' || !isTauri()) return;
    const runLogMaintenance = async () => {
      await cleanupExpiredLogs();
      await trimLogBudgets();
    };
    void runLogMaintenance();
    const timer = window.setInterval(() => { void runLogMaintenance(); }, 60 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [loadingState, logRetentionDays]);
  useEffect(() => {
    const wasActive = wasAutomationActiveRef.current;
    wasAutomationActiveRef.current = anyAutomationActive;
    if (wasActive && !anyAutomationActive && loadingState === 'success' && isTauri()) {
      void trimLogBudgets();
    }
  }, [anyAutomationActive, loadingState]);
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [versionWarning, setVersionWarning] = useState<{ current: string; minimum: string } | null>(
    null,
  );
  const [showVCRedistModal, setShowVCRedistModal] = useState(false);
  const [showBadPathModal, setShowBadPathModal] = useState(false);
  const [badPathType, setBadPathType] = useState<BadPathType>('root');
  const [backgroundImageDataUrl, setBackgroundImageDataUrl] = useState<string | undefined>(
    undefined,
  );
  const blobUrlRef = useRef<string | undefined>(undefined);

  // 页面过渡状态
  const [isSettingsExiting, setIsSettingsExiting] = useState(false);

  const { t } = useTranslation();
  const isMobile = useIsMobile();

  // 启用 MAA 回调日志监听
  useMaaCallbackLogger();
  useRunResultNotifier();
  useMaaAgentLogger();

  useEffect(() => {
    void startGlobalCallbackListener().catch(() => {});
  }, []);

  const {
    setProjectInterface,
    setInterfaceTranslations,
    setBasePath,
    setDataPath,
    setBackendOS,
    setConfigPersistenceReady,
    basePath,
    importConfig,
    createInstance,
    theme,
    currentPage,
    setCurrentPage,
    projectInterface,
    interfaceTranslations,
    language,
    sidePanelExpanded,
    setWindowSize: setWindowSizeStore,
    setWindowPosition: setWindowPositionStore,
    setUpdateInfo,
    restoreBackendStates,
    setDownloadStatus,
    setDownloadSavePath,
    setJustUpdatedInfo,
    setShowInstallConfirmModal,
    showInstallConfirmModal,
    showAddTaskPanel,
    setShowAddTaskPanel,
    rightPanelWidth,
    rightPanelCollapsed,
    setRightPanelWidth: _setRightPanelWidth,
    setRightPanelCollapsed: _setRightPanelCollapsed,
    onboardingCompleted,
    setupVersion,
    backgroundImage,
    backgroundOpacity,
  } = useAppStore(
    useShallow((state) => ({
      setProjectInterface: state.setProjectInterface,
      setInterfaceTranslations: state.setInterfaceTranslations,
      setBasePath: state.setBasePath,
      setDataPath: state.setDataPath,
      setBackendOS: state.setBackendOS,
      setConfigPersistenceReady: state.setConfigPersistenceReady,
      basePath: state.basePath,
      importConfig: state.importConfig,
      createInstance: state.createInstance,
      theme: state.theme,
      currentPage: state.currentPage,
      setCurrentPage: state.setCurrentPage,
      projectInterface: state.projectInterface,
      interfaceTranslations: state.interfaceTranslations,
      language: state.language,
      sidePanelExpanded: state.sidePanelExpanded,
      setWindowSize: state.setWindowSize,
      setWindowPosition: state.setWindowPosition,
      setUpdateInfo: state.setUpdateInfo,
      restoreBackendStates: state.restoreBackendStates,
      setDownloadStatus: state.setDownloadStatus,
      setDownloadSavePath: state.setDownloadSavePath,
      setJustUpdatedInfo: state.setJustUpdatedInfo,
      setShowInstallConfirmModal: state.setShowInstallConfirmModal,
      showInstallConfirmModal: state.showInstallConfirmModal,
      showAddTaskPanel: state.showAddTaskPanel,
      setShowAddTaskPanel: state.setShowAddTaskPanel,
      rightPanelWidth: state.rightPanelWidth,
      rightPanelCollapsed: state.rightPanelCollapsed,
      setRightPanelWidth: state.setRightPanelWidth,
      setRightPanelCollapsed: state.setRightPanelCollapsed,
      onboardingCompleted: state.onboardingCompleted,
      setupVersion: state.setupVersion,
      backgroundImage: state.backgroundImage,
      backgroundOpacity: state.backgroundOpacity,
    })),
  );

  // 转换背景图片为 Blob URL
  useEffect(() => {
    if (!backgroundImage) {
      // 无背景图：清理旧 blob URL
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = undefined;
      }
      setBackgroundImageDataUrl(undefined);
      return;
    }

    let cancelled = false;

    const loadBackgroundImage = async () => {
      try {
        let fileData: Uint8Array;
        let ext: string;

        if (isTauri()) {
          const { readFile } = await import('@tauri-apps/plugin-fs');
          fileData = await readFile(backgroundImage);
          ext = backgroundImage.split('.').pop()?.toLowerCase() || 'png';
        } else {
          const resp = await fetch(`${getApiBase()}/background-image`);
          if (!resp.ok) {
            setBackgroundImageDataUrl(undefined);
            return;
          }
          const buffer = await resp.arrayBuffer();
          fileData = new Uint8Array(buffer);
          const ct = resp.headers.get('content-type') || 'image/png';
          ext = ct.split('/').pop()?.split(';')[0] || 'png';
        }

        if (cancelled) return;

        const mimeMap: Record<string, string> = {
          png: 'image/png',
          jpg: 'image/jpeg',
          jpeg: 'image/jpeg',
          webp: 'image/webp',
          gif: 'image/gif',
        };
        const mimeType = mimeMap[ext] || 'image/png';

        const arrayBuffer = new ArrayBuffer(fileData.byteLength);
        new Uint8Array(arrayBuffer).set(fileData);
        const blob = new Blob([arrayBuffer], { type: mimeType });
        const blobUrl = URL.createObjectURL(blob);

        if (blobUrlRef.current) {
          URL.revokeObjectURL(blobUrlRef.current);
        }
        blobUrlRef.current = blobUrl;
        setBackgroundImageDataUrl(blobUrl);
      } catch (err) {
        if (!cancelled) {
          log.warn('Failed to load background image:', err);
          setBackgroundImageDataUrl(undefined);
        }
      }
    };

    loadBackgroundImage();

    return () => {
      cancelled = true;
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = undefined;
      }
    };
  }, [backgroundImage]);

  // 带退出动画的设置页面关闭
  const closeSettingsWithAnimation = useCallback(() => {
    setIsSettingsExiting(true);
    setTimeout(() => {
      setCurrentPage('main');
      setIsSettingsExiting(false);
    }, PAGE_TRANSITION_DURATION);
  }, [setCurrentPage]);

  const isResizingRef = useRef(false);

  // 调整右侧面板宽度
  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!isResizingRef.current) return;

      const newWidth = document.body.clientWidth - e.clientX;
      const store = useAppStore.getState();

      if (newWidth < 160) {
        // 如果宽度小于最小宽度的一半 (160px)，折叠
        store.setRightPanelCollapsed(true);
      } else {
        // 否则展开，并更新宽度（限制在 320-最大可用宽度 之间）
        // 最大宽度 = 窗口宽度 - 左侧最小宽度 - 分隔条宽度(约4px)
        const maxWidth = Math.min(800, document.body.clientWidth - MIN_LEFT_PANEL_WIDTH - 4);
        store.setRightPanelCollapsed(false);
        const clampedWidth = Math.max(320, Math.min(maxWidth, newWidth));
        store.setRightPanelWidth(clampedWidth);
      }
    };

    const handleMouseUp = () => {
      if (isResizingRef.current) {
        isResizingRef.current = false;
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
      }
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);

    return () => {
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, []);

  const handleResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault(); // 防止选中文本
    isResizingRef.current = true;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }, []);

  // 允许其他组件触发同一套分隔条拖拽逻辑（例如 AddTaskPanel 顶部也可拖拽）
  useEffect(() => {
    const onExternalResizeStart = () => {
      isResizingRef.current = true;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    };
    document.addEventListener('mxu-resize-start', onExternalResizeStart as EventListener);
    return () =>
      document.removeEventListener('mxu-resize-start', onExternalResizeStart as EventListener);
  }, []);

  const initialized = useRef(false);
  const [updateStartupReady, setUpdateStartupReady] = useState(false);
  useEffect(() => {
    if (
      !updateStartupReady
      || loadingState !== 'success'
      || !isTauri()
      || import.meta.env.DEV
      || isDebugVersion(projectInterface?.version)
    ) {
      return;
    }

    return scheduleAutoUpdateChecks(
      () => checkForSilentUpdate(),
      MANDATORY_AUTO_UPDATE_INTERVAL_MINUTES,
    );
  }, [
    updateStartupReady,
    loadingState,
    projectInterface?.version,
  ]);

  // 监听任务 / 常驻辅助空闲与更新下载完成，空闲后自动安装并重启
  useEffect(() => {
    if (!isTauri() || import.meta.env.DEV || isDebugVersion(projectInterface?.version)) {
      return;
    }
    const unsubApp = useAppStore.subscribe((state, prev) => {
      const wasRunning = prev.instances.some((i) => i.isRunning);
      const nowRunning = state.instances.some((i) => i.isRunning);
      const downloadJustCompleted =
        prev.downloadStatus !== 'completed' && state.downloadStatus === 'completed';
      if ((wasRunning && !nowRunning) || downloadJustCompleted) {
        void tryAutoInstallUpdate();
      }
    });
    const unsubExploration = useExplorationStore.subscribe((state, prev) => {
      const wasBusy = prev.status === 'running' || prev.status === 'starting' || prev.status === 'stopping';
      const nowBusy = state.status === 'running' || state.status === 'starting' || state.status === 'stopping';
      if (wasBusy && !nowBusy) {
        void tryAutoInstallUpdate();
      }
    });
    // 兜底覆盖钓鱼/窗口保留等非 Store 繁忙态释放后的自动安装
    const idlePoll = window.setInterval(() => {
      const state = useAppStore.getState();
      if (state.downloadStatus === 'completed' && state.installStatus === 'idle') {
        void tryAutoInstallUpdate();
      }
    }, 3000);
    return () => {
      unsubApp();
      unsubExploration();
      window.clearInterval(idlePoll);
    };
  }, [projectInterface?.version]);

  // 设置窗口标题（根据 ProjectInterface V2 协议）
  useEffect(() => {
    if (!projectInterface) return;

    const langKey = getInterfaceLangKey(language);
    const translations = interfaceTranslations[langKey];

    // 优先使用 title 字段（支持国际化），否则使用 name + version
    // 注意：协议规定 title 默认为 name + version，不是 label + version
    let title: string;
    if (projectInterface.title) {
      title = resolveI18nText(projectInterface.title, translations);
    } else {
      const version = projectInterface.version;
      title = version ? `${projectInterface.name} ${version}` : projectInterface.name;
    }

    setWindowTitle(title);

    // 同时更新托盘 tooltip（只显示项目名称）
    if (isTauri()) {
      invoke('update_tray_tooltip', { tooltip: projectInterface.name }).catch((err) => {
        log.warn('设置托盘 tooltip 失败:', err);
      });
    }
  }, [projectInterface, language, interfaceTranslations]);

  // 同步托盘右键菜单文案到当前语言
  useEffect(() => {
    if (!isTauri()) return;
    invoke('update_tray_menu', {
      show: t('tray.showWindow'),
      start: t('tray.startTasks'),
      stop: t('tray.stopTasks'),
      quit: t('tray.quit'),
    }).catch((err) => {
      log.warn('更新托盘菜单语言失败:', err);
    });
  }, [language, t]);

  // 设置窗口图标（根据 ProjectInterface V2 协议）
  useEffect(() => {
    if (!projectInterface?.icon) return;

    const langKey = getInterfaceLangKey(language);
    const translations = interfaceTranslations[langKey];

    // icon 字段支持国际化
    const iconPath = resolveI18nText(projectInterface.icon, translations);
    if (!iconPath) return;

    if (isTauri()) {
      // Tauri 环境：设置窗口图标和托盘图标
      const fullIconPath = `${basePath}/${iconPath}`;

      const setIcon = async () => {
        try {
          const { getCurrentWindow } = await import('@tauri-apps/api/window');
          const currentWindow = getCurrentWindow();
          await currentWindow.setIcon(fullIconPath);
          log.info('窗口图标已设置:', fullIconPath);
        } catch (err) {
          log.warn('设置窗口图标失败:', err);
        }

        try {
          await invoke('update_tray_icon', { iconPath: fullIconPath });
        } catch (err) {
          log.warn('设置托盘图标失败:', err);
        }
      };

      setIcon();
    } else {
      // 浏览器环境：更新 <link rel="icon"> favicon
      loadIconAsDataUrl(projectInterface.icon, basePath, translations).then((url) => {
        if (!url) return;
        let link = document.querySelector<HTMLLinkElement>("link[rel~='icon']");
        if (!link) {
          link = document.createElement('link');
          link.rel = 'icon';
          document.head.appendChild(link);
        }
        link.href = url;
      });
    }
  }, [projectInterface, language, interfaceTranslations, basePath]);

  // 加载 interface.json 和配置文件
  const loadInterface = async () => {
    // 加载期间先禁止自动持久化，避免空状态误写回配置文件
    setConfigPersistenceReady(false);
    setLoadingState('loading');
    setErrorMessage('');

    try {
      log.info('加载 interface.json...');
      const result = await autoLoadInterface();
      setProjectInterface(result.interface);
      // 资源目录可能被换掉：先失效图标 data URL 缓存，避免复用旧资源包的图标
      clearIconDataUrlCache();
      setBasePath(result.basePath);
      setDataPath(result.dataPath);
      // 缓存后端真实 OS/架构，供控制器过滤、更新资产匹配、useCmd 开关等消费
      if (result.backendOS) setBackendOS(result.backendOS, result.backendArch ?? '');

      // 设置翻译
      for (const [lang, trans] of Object.entries(result.translations)) {
        setInterfaceTranslations(lang, trans);
      }

      // 加载用户配置（mxu-{项目名}.json）- 从数据目录加载
      const projectName = result.interface.name;
      let config = await loadConfig(result.dataPath, projectName);

      // loadConfig 已保证返回结构有效，这里再兜一层，避免任何路径把非法值传到下游
      if (!isValidMxuConfig(config)) {
        log.error('配置结构异常，回退到默认配置');
        config = defaultConfig;
      }

      // 配置损坏自愈提示。Rust 侧在启动早期就会先尝试修复磁盘上的文件，
      // 前端读盘时也可能自行触发，两侧的通知都取走后只提示一次。
      const tsRecovery = consumeConfigRecoveryNotice();
      let backendRecovery: ConfigRecoveryNotice | null = null;
      if (isTauri()) {
        try {
          backendRecovery = await invoke<ConfigRecoveryNotice | null>(
            'take_config_recovery_notice',
          );
        } catch (err) {
          log.debug('获取后端配置自愈通知失败:', err);
        }
      }
      const recovery = tsRecovery ?? backendRecovery;
      if (recovery?.kind === 'restored') {
        toast.warning(t('config.recoveredFromBackup', { time: recovery.backupTime ?? '' }));
      } else if (recovery?.kind === 'reset') {
        toast.error(t('config.recoveryFailed'));
      }

      // 浏览器环境下，如果没有从 public 目录加载到配置，尝试从 localStorage 加载
      if (config.instances.length === 0) {
        const storageConfig = loadConfigFromStorage(projectName);
        if (storageConfig && storageConfig.instances.length > 0) {
          config = storageConfig;
        }
      }

      // 应用配置
      if (config.instances.length > 0) {
        importConfig(config);
      }

      // 初始化匿名遥测（仅当 interface 声明了 telemetry.sentry.dsn 且非调试 / 开发版本）
      // 即便用户当前关闭，也传入配置以便后端缓存，用户在设置中开启时无需重启
      const sentryCfg = result.interface.telemetry?.sentry;
      if (sentryCfg?.dsn && !isTelemetryBlockedByBuild(result.interface)) {
        const mxuVersion = typeof __MXU_VERSION__ !== 'undefined' ? __MXU_VERSION__ : '0.0.0';
        const appName = result.interface.name;
        const appVersion = result.interface.version ?? '0.0.0';
        const channel = config.settings.mirrorChyan?.channel ?? 'production';
        void initTelemetry({
          dsn: sentryCfg.dsn,
          enabled: config.settings.helpImproveSoftware ?? true,
          routeTelemetryEnabled: config.settings.helpImproveRouteTelemetry ?? true,
          release: `MXU@${mxuVersion}+${appName}@${appVersion}`,
          environment: sentryCfg.environment ?? channel,
          tracing: sentryCfg.tracing ?? true,
          tracesSampleRate: sentryCfg.traces_sample_rate ?? 1.0,
          nodeTraceSampleRate: sentryCfg.node_trace_sample_rate ?? 1.0,
          failureAttachmentsSampleRate: sentryCfg.failure_attachments_sample_rate ?? 1.0,
          failureUploadEndpoint: sentryCfg.failure_upload_endpoint ?? '',
          appName,
          appVersion,
          mxuVersion,
        });
      }

      // 应用保存的窗口大小和位置
      if (config.settings.windowSize) {
        const { width, height } = config.settings.windowSize;
        if (isValidWindowSize(width, height)) {
          await setWindowSize(width, height);
        } else {
          log.warn('保存的窗口大小无效，已回退默认值:', { width, height });
          setWindowSizeStore(defaultWindowSize);
          await setWindowSize(defaultWindowSize.width, defaultWindowSize.height);
        }
      }
      if (config.settings.windowPosition && isTauri()) {
        const { x, y } = config.settings.windowPosition;
        // 先检查位置是否在可见显示器范围内
        try {
          const { getCurrentWindow, availableMonitors } = await import('@tauri-apps/api/window');
          const monitors = await availableMonitors();
          // monitor.position/size 与保存的坐标均为物理像素，直接比较
          // 允许窗口左上角稍微超出屏幕边缘（标题栏仍可见）
          const isOnScreen = monitors.some((m) => {
            const mx = m.position.x;
            const my = m.position.y;
            const mw = m.size.width;
            const mh = m.size.height;
            return x >= mx - 100 && x < mx + mw && y >= my - 50 && y < my + mh;
          });
          if (isOnScreen) {
            await setWindowPosition(x, y);
          } else {
            await getCurrentWindow().center();
            setWindowPositionStore(undefined);
          }
        } catch (err) {
          log.warn('检查窗口位置失败，居中显示:', err);
          try {
            const { getCurrentWindow } = await import('@tauri-apps/api/window');
            await getCurrentWindow().center();
          } catch {
            // 浏览器环境忽略
          }
        }
      }

      // 主题已应用、窗口已定位，检查是否为自启动；自启动时默认保持隐藏
      let isAutoStart = false;
      if (isTauri()) {
        try {
          isAutoStart = await invoke<boolean>('is_autostart');
          if (isAutoStart) {
            useAppStore.getState().setIsAutoStartMode(true);
          }
        } catch (err) {
          log.warn('检查开机自启动状态失败:', err);
        }
      }

      if (!isAutoStart) {
        showWindow();
      } else if (isTauri()) {
        try {
          const { getCurrentWindow } = await import('@tauri-apps/api/window');
          await getCurrentWindow().hide();
          log.info('自启动模式：启动时保持主窗口隐藏');
        } catch (err) {
          log.warn('自启动时隐藏主窗口失败:', err);
        }
      }

      // 从后端恢复 MAA 运行时状态（连接状态、资源加载状态、设备缓存等）
      try {
        const backendStates = await maaService.getAllStates();
        if (backendStates) {
          restoreBackendStates(backendStates);
          log.info('已恢复后端状态:', Object.keys(backendStates.instances).length, '个实例');
        }
      } catch (err) {
        log.warn('恢复后端状态失败:', err);
      }

      // 从后端恢复运行日志（跨页面刷新持久化）
      try {
        const backendLogs: Record<string, LogEntryDto[]> = await getAllLogsFromBackend().catch((error) => {
          log.warn('读取运行日志缓冲区失败:', error);
          return {};
        });
        const store = useAppStore.getState();
        const restoredBackendLogs: Record<string, import('@/stores/types').LogEntry[]> = {};
        for (const [instanceId, entries] of Object.entries(backendLogs || {})) {
          restoredBackendLogs[instanceId] = entries.map((e) => ({
            id: e.id,
            timestamp: new Date(e.timestamp),
            type: e.type as import('@/stores/types').LogType,
            message: e.message,
            html: e.html,
          }));
        }

        if (store.autoClearLogsOnLaunch) {
          for (const instanceId of new Set([
            ...Object.keys(backendLogs || {}), ...Object.keys(store.instanceLogs),
          ])) {
            store.clearLogs(instanceId);
          }
          clearPersistedRuntimeLogs();
          log.info('已清空前端日志展示');
        } else {
          const restoredPersistentLogs = loadPersistedRuntimeLogs(store.maxLogsPerInstance);
          const mergedLogs = mergeRuntimeLogs(
            store.maxLogsPerInstance,
            store.instanceLogs,
            restoredBackendLogs,
            restoredPersistentLogs,
          );
          if (Object.keys(mergedLogs).length > 0) {
            useAppStore.setState({
              instanceLogs: mergedLogs,
            });
            persistRuntimeLogs(mergedLogs, store.maxLogsPerInstance);
            log.info('Restored runtime logs', Object.keys(mergedLogs).length, 'instances');
          }
        }
      } catch (err) {
        log.warn('恢复运行日志失败:', err);
      }

      // 每次启动在运行日志首行展示免费开源防骗声明（按固定 ID 去重，避免跨会话堆积）
      {
        const latestStore = useAppStore.getState();
        const instanceIds = latestStore.instances.map((item) => item.id);
        if (instanceIds.length > 0) {
          const noticeMessage = i18n.t('logs.freeOpenSourceNotice');
          const noticeTimestamp = new Date();
          const rawLimit = Number.isFinite(latestStore.maxLogsPerInstance)
            ? latestStore.maxLogsPerInstance
            : 500;
          const limit = Math.min(10000, Math.max(100, Math.floor(rawLimit)));
          const nextLogs = { ...latestStore.instanceLogs };
          for (const instanceId of instanceIds) {
            const existing = (nextLogs[instanceId] || []).filter(
              (entry) => entry.id !== STARTUP_FREE_NOTICE_LOG_ID,
            );
            nextLogs[instanceId] = [
              ...existing,
              {
                id: STARTUP_FREE_NOTICE_LOG_ID,
                timestamp: noticeTimestamp,
                type: 'warning' as const,
                message: noticeMessage,
              },
            ].slice(-limit);
          }
          useAppStore.setState({ instanceLogs: nextLogs });
        }
      }

      // 检查 MaaFramework 版本兼容性
      try {
        await maaService.init();
        const versionCheck = await maaService.checkVersion();
        if (!versionCheck.is_compatible) {
          log.warn(
            'MaaFramework 版本过低:',
            versionCheck.current,
            '< 最低要求:',
            versionCheck.minimum,
          );
          setVersionWarning({
            current: versionCheck.current,
            minimum: versionCheck.minimum,
          });
        }
      } catch (err) {
        log.warn('版本检查失败:', err);
        if (isTauri()) {
          try {
            const failure = await invoke<{ message: string; recovery: string } | null>(
              'get_maa_library_failure',
            );
            // The VC++ installer has its own existing dialog. Other causes get
            // a concise notice and a recovery action appropriate to that cause.
            if (failure && failure.recovery !== 'install_vcredist') {
              toast.error(failure.message, {
                id: 'maafw-load-failure',
                duration: Infinity,
                action: failure.recovery === 'download_full_package'
                  ? {
                    label: t('framework.downloadFullPackage', '下载完整包'),
                    onClick: () => {
                      void import('@tauri-apps/plugin-opener')
                        .then(({ openUrl }) => openUrl('https://github.com/architect9331/MaaPetit/releases'))
                        .catch((error) => log.warn('打开下载页面失败:', error));
                    },
                  }
                  : {
                    label: t('common.retry', '重试'),
                    onClick: () => {
                      void maaService.init()
                        .then(() => toast.success(t('framework.loaded', '框架加载成功')))
                        .catch((error) => toast.error(String(error)));
                    },
                  },
              });
            }
          } catch (error) {
            log.warn('读取框架加载诊断失败:', error);
          }
        }
      }

      log.info('加载完成, 项目:', result.interface.name);
      setLoadingState('success');
      // 完成配置加载后，允许后续状态变更自动保存
      setConfigPersistenceReady(true);
      if (isTauri()) {
        initializeExploration(useAppStore.getState().explorationEnabled);
      }

      // 浏览器环境：设置后端直连端口并建立 WebSocket 连接
      if (!isTauri() && result.webServerPort) {
        setBackendPort(result.webServerPort);
        wsService.setServerPort(result.webServerPort);
        wsService.connect();
      } else if (!isTauri()) {
        wsService.connect();
      }

      // 检查是否缺少 VC++ 运行库
      checkVCRedistMissing();

      // 预设初始化：首次启动（或老用户升级）时，自动为每个预设创建一个 tab
      setTimeout(() => {
        const storeState = useAppStore.getState();
        const currentInstances = storeState.instances;
        const pi = storeState.projectInterface;
        const presets = pi?.preset;

        if (presets && presets.length > 0 && !storeState.presetInitialized) {
          // 有预设且尚未完成预设初始化 → 为每个预设创建一个 tab 并应用
          const langKey = getInterfaceLangKey(storeState.language);
          let firstInstanceId: string | null = null;
          for (const preset of presets) {
            const label = storeState.resolveI18nText(preset.label, langKey) || preset.name;
            const instanceId = storeState.createInstance(label, true);
            storeState.applyPreset(instanceId, preset.name);
            if (!firstInstanceId) firstInstanceId = instanceId;
          }
          // 创建完成后选中第一个预设 tab
          if (firstInstanceId) storeState.setActiveInstance(firstInstanceId);
          storeState.setPresetInitialized(true);
        } else if (currentInstances.length === 0) {
          // 无预设或已初始化且无实例 → 创建默认实例
          createInstance(t('instance.defaultName'));
        }
      }, 0);

      // 检查是否为开机自启动，若配置了自动执行的实例则激活并启动任务
      // 或者手动启动时，如果勾选了"手动启动时也自动执行"，也自动执行
      // 更新检查与下载不会阻塞本次自动任务启动。
      let autoStartTasksPending = false;
      if (isTauri()) {
        try {
          // 复用启动早期已检测的自启动结果，避免重复调用 is_autostart
          if (isAutoStart) {
            useAppStore.getState().setIsAutoStartMode(true);
          }

          // 检查 -i/--instance 命令行参数指定的实例（仅 autostart 模式生效）
          let cliInstanceId: string | undefined;
          if (isAutoStart) {
            const startInstance = await invoke<string | null>('get_start_instance');
            if (startInstance) {
              const matched = useAppStore
                .getState()
                .instances.find((i) => i.name === startInstance);
              if (matched) {
                log.info('命令行 --instance 参数：匹配实例:', startInstance);
                cliInstanceId = matched.id;
              } else {
                log.warn('命令行 --instance 参数：未找到名为', startInstance, '的实例');
              }
            }
          }

          const { autoStartInstanceId, autoRunOnLaunch } = useAppStore.getState();
          // 命令行指定的实例优先，否则使用配置中的自动执行实例
          const targetInstanceId = cliInstanceId || autoStartInstanceId;
          // 开机自启动 或 手动启动且勾选了"手动启动时也自动执行"
          const shouldAutoRun = isAutoStart || autoRunOnLaunch;
          if (shouldAutoRun && targetInstanceId) {
            const targetInstance = useAppStore
              .getState()
              .instances.find((i) => i.id === targetInstanceId);
            if (targetInstance) {
              const source = isAutoStart ? '开机自启动' : '手动启动';
              log.info(`${source}：激活配置并启动任务:`, targetInstance.name);
              useAppStore.getState().setActiveInstance(targetInstanceId);

              // 检查 -q/--quit-after-run 参数：任务完成后关闭自身
              const shouldQuit = await invoke<boolean>('has_quit_after_run_flag');
              if (shouldQuit) {
                log.info('命令行 --quit-after-run 参数：任务完成后将关闭自身');
                const unsub = useAppStore.subscribe(
                  (state) => state.instances.find((i) => i.id === targetInstanceId)?.isRunning,
                  (isRunning, prevIsRunning) => {
                    if (prevIsRunning && !isRunning) {
                      log.info('自动执行任务完成，关闭自身');
                      unsub();
                      import('@tauri-apps/plugin-process').then(({ exit }) => exit(0));
                    }
                  },
                );
              }

              autoStartTasksPending = true;
            } else {
              log.warn('自动执行：目标实例不存在，跳过自动执行');
            }
          }
        } catch (err) {
          log.warn('检查开机自启动状态失败:', err);
        }
      }

      const dispatchPendingAutoStartTasks = () => {
        if (!autoStartTasksPending) return;
        autoStartTasksPending = false;
        setAutoTaskLaunchPending(true);
        setTimeout(() => {
          document.dispatchEvent(
            new CustomEvent('mxu-start-tasks', {
              detail: {
                source: 'autostart',
                onSettled: () => {
                  setAutoTaskLaunchPending(false);
                },
              },
            }),
          );
        }, 500);
      };

      // Interactive startup alone consumes update notes. Unattended startup preserves them.
      const autoStart = useAppStore.getState().isAutoStartMode;
      const currentVersionNow = result.interface.version || '';
      if (!autoStart && currentVersionNow && !isDebugVersion(currentVersionNow)) {
        const pending = peekUpdateCompleteInfo();
        const lastSeen = getLastSeenAppVersion();
        let changelog = '';
        if (isTauri() && (!pending?.releaseNote || lastSeen !== currentVersionNow)) {
          try {
            changelog = await invoke<string>('read_local_file', { filename: 'CHANGELOG.md' });
          } catch {
            /* notes are optional */
          }
        }
        const complete = resolveUpdateCompletion(currentVersionNow, lastSeen, pending, changelog, false);
        if (complete) {
          setJustUpdatedInfo(complete);
          setShowInstallConfirmModal(true);
          clearPendingUpdateInfo();
        } else if (currentVersionNow && !isDebugVersion(currentVersionNow)) {
          setLastSeenAppVersion(currentVersionNow);
        }
      }

      // 检查是否有待安装的更新（上次下载完成但未安装）
      // 调试版本跳过待安装更新检测
      let pendingUpdatePath: string | null = null;
      let hasPendingUpdate = false;
      if (!isDebugVersion(result.interface.version)) {
        const pendingUpdate = await getPendingUpdateInfo(result.interface.version);
        if (pendingUpdate) {
          pendingUpdatePath = pendingUpdate.downloadSavePath ?? null;
          hasPendingUpdate = true;
          if (isTauri()) {
            void cleanupOrphanCache(pendingUpdatePath);
          }
          log.info('检测到待安装更新:', pendingUpdate.versionName);
          // 恢复更新状态
          setUpdateInfo({
            hasUpdate: true,
            versionName: pendingUpdate.versionName,
            releaseNote: pendingUpdate.releaseNote,
            channel: pendingUpdate.channel,
            fileSize: pendingUpdate.fileSize,
            updateType: pendingUpdate.updateType,
            downloadSource: pendingUpdate.downloadSource,
            fullPackage: pendingUpdate.fullPackage,
          });
          setDownloadSavePath(pendingUpdate.downloadSavePath);
          useAppStore.getState().resetInstallState();
          setDownloadStatus('completed');
        }
      }

      if (isTauri()) {
        void cleanupOrphanCache(pendingUpdatePath);
      }

      // 启动时若已有下载好的待安装包，先自动安装并重启到新版本再执行任务；失败或外部安装程序时再继续启动任务。
      if (hasPendingUpdate && isTauri() && !import.meta.env.DEV) {
        const installed = await tryAutoInstallUpdate();
        if (installed && useAppStore.getState().installStatus === 'completed') {
          return;
        }
      }

      dispatchPendingAutoStartTasks();
      setUpdateStartupReady(true);
    } catch (err) {
      log.error('加载 interface.json 失败:', err);
      setErrorMessage(err instanceof Error ? err.message : t('taskRuntime.loadFailed'));
      setLoadingState('error');
      // 加载失败时保持禁用自动持久化，防止错误状态覆盖用户配置
      setConfigPersistenceReady(false);
      // 加载失败也要显示窗口（展示错误界面）
      showWindow();
    }
  };

  // 初始化
  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;

    // WebUI 模式从 localStorage 加载独立的外观 & 布局偏好
    if (!isTauri()) {
      const localAppearance = loadWebUIAppearance();
      if (localAppearance) {
        clearCustomAccents();
        localAppearance.customAccents?.forEach((a) => registerCustomAccent(a));
        useAppStore.setState({
          theme: localAppearance.theme,
          accentColor: localAppearance.accentColor,
          language: localAppearance.language,
          backgroundImage: localAppearance.backgroundImage,
          backgroundOpacity: localAppearance.backgroundOpacity,
          customAccents: localAppearance.customAccents || [],
        });
      }
      const localLayout = loadWebUILayout();
      if (localLayout) {
        useAppStore.setState({
          sidePanelExpanded: localLayout.sidePanelExpanded,
          rightPanelWidth: localLayout.rightPanelWidth,
          rightPanelCollapsed: localLayout.rightPanelCollapsed,
          addTaskPanelHeight: localLayout.addTaskPanelHeight,
          connectionPanelExpanded: localLayout.connectionPanelExpanded,
          showOptionPreview: localLayout.showOptionPreview,
          ...(localLayout.windowSize && { windowSize: localLayout.windowSize }),
          ...(localLayout.windowPosition && { windowPosition: localLayout.windowPosition }),
        });
      }
    }
    const { theme: initialTheme, accentColor: initialAccent } = useAppStore.getState();
    const mode = resolveThemeMode(initialTheme);
    applyTheme(mode, initialAccent);

    // 先检查程序路径，有问题就弹窗不继续加载
    const initApp = async () => {
      if (isTauri()) {
        try {
          const pathIssue = await invoke<string | null>('check_exe_path');
          if (pathIssue === 'patch_overlay') {
            log.warn('检测到目录残留增量更新包标记 changes.json（疑似手动覆盖解压增量包）');
            toast.warning(
              t(
                'badPath.patchOverlayToast',
                '检测到目录残留增量包文件（changes.json），请使用软件内自动更新或下载完整包覆盖，避免文件错乱。',
              ),
              { id: 'patch-overlay-warning', duration: 12000 },
            );
          } else if (pathIssue) {
            log.warn('检测到程序路径或运行目录问题:', pathIssue);
            setBadPathType(pathIssue as BadPathType);
            setShowBadPathModal(true);
            // 路径或运行目录有问题就不继续加载了，但仍需显示窗口以呈现错误界面
            showWindow();
            return;
          }
        } catch (err) {
          log.warn('检查程序路径失败:', err);
        }
      }

      // 路径没问题，继续加载 interface
      loadInterface();
    };

    initApp();
  }, []);

  // beforeunload：刷新或关闭前刷盘，仅保存防抖窗口内尚未落盘的日志与脏配置
  useEffect(() => {
    const handleBeforeUnload = () => {
      flushPersistedRuntimeLogs();
      if (isTauri()) {
        // Tauri 环境：仅在存在防抖窗口内尚未落盘的修改时取消防抖并立即保存
        if (hasPendingConfigSave()) {
          flushSaveConfig();
        }
      } else {
        // 浏览器环境：仅在存在未落盘防抖修改时才用 sendBeacon / keepalive 刷盘，
        // 避免单纯刷新或关闭网页用旧内存快照覆盖桌面端配置并触发全局广播
        const config = flushPendingConfig();
        if (!config) return;
        const payload = JSON.stringify(config);
        const url = `${getApiBase()}/config`;
        const blob = new Blob([payload], { type: 'application/json' });
        markSelfSave();
        const sent = navigator.sendBeacon?.(url, blob) ?? false;
        if (!sent) {
          void fetch(url, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
            keepalive: true,
          }).catch(() => {
            // 页面即将关闭，此处无法可靠恢复，静默忽略即可
          });
        }
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, []);

  // 从后端拉取运行时状态快照并恢复到 store。
  // 多个刷新请求可能重叠（state-changed 防抖、config-changed），用递增序号丢弃
  // 先发后至的旧快照，避免旧响应覆盖新状态；被丢弃的请求若需要同步 isRunning，
  // 该需求会保留并由最新一次应用的快照一并同步。
  const backendStatesSeqRef = useRef(0);
  const pendingRunningSyncRef = useRef(false);
  const refreshBackendStates = useCallback(async (syncRunning: boolean): Promise<boolean> => {
    if (syncRunning) pendingRunningSyncRef.current = true;
    const seq = ++backendStatesSeqRef.current;
    const backendStates = await maaService.getAllStates();
    if (seq !== backendStatesSeqRef.current || !backendStates) return false;
    useAppStore.getState().restoreBackendStates(backendStates, {
      skipRunningState: !pendingRunningSyncRef.current,
    });
    pendingRunningSyncRef.current = false;
    return true;
  }, []);

  // 监听 config-changed 事件（其他客户端修改配置后重新拉取）
  // Tauri 桌面端通过 Tauri 事件接收，浏览器 WebUI 通过 WebSocket 接收
  useEffect(() => {
    const handleConfigChanged = async () => {
      if (consumeSelfSave()) {
        log.debug('跳过本客户端自身触发的 config-changed');
        return;
      }
      if (hasPendingConfigSave()) {
        log.debug('本端存在防抖窗口内尚未落盘的修改，跳过在途旧配置快照');
        return;
      }
      log.info('收到 config-changed（来自其他客户端），重新拉取配置...');
      try {
        const config = isTauri()
          ? await loadConfig(
              useAppStore.getState().dataPath,
              useAppStore.getState().projectInterface?.name,
            )
          : await apiGet<import('@/types/config').MxuConfig>('/config');
        if (hasPendingConfigSave()) {
          log.debug('拉取配置期间本端产生新的未落盘修改，跳过旧快照导入');
          return;
        }
        if (config) {
          useAppStore.getState().importConfig(config, { preserveLocalState: true });
          log.info(isTauri() ? '配置已从磁盘重新同步' : '配置已从后端重新同步');
        }
        // importConfig 后立即从后端刷新真实运行时状态
        await refreshBackendStates(true);
      } catch (err) {
        log.warn('重新拉取配置失败:', err);
      }
    };

    return subscribeBackendEvent(
      'config-changed-external',
      () => void handleConfigChanged(),
      () => wsService.onConfigChanged(handleConfigChanged),
      (err) => log.warn('注册 config-changed 监听失败:', err),
    );
  }, [refreshBackendStates]);

  // 监听 state-changed 事件（后端状态变更后通知刷新，包含任务进度更新）
  // Tauri 桌面端通过 Tauri 事件接收，浏览器 WebUI 通过 WebSocket 接收
  // 后端是单一真相来源，所有 kind 统一触发 getAllStates + restoreBackendStates
  useEffect(() => {
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    // 追踪防抖窗口内是否收到过任务相关事件（需要同步 isRunning 的事件）
    let pendingTaskKind = false;

    const isTaskKind = (kind: string) =>
      kind === 'task-started' ||
      kind === 'task-stopped' ||
      kind === 'task-progress' ||
      kind === 'tasks-completed';

    const handleStateChanged = (instanceId: string, kind: string) => {
      if (isTaskKind(kind)) pendingTaskKind = true;
      if (kind === 'tasks-completed') {
        useAppStore.getState().clearAllTaskRunOnce(instanceId);
        if (useAppStore.getState().instances.some((item) => item.id === instanceId)) {
          void focusWindow();
        }
      }
      if (debounceTimer) clearTimeout(debounceTimer);
      const shouldSyncRunning = pendingTaskKind;
      debounceTimer = setTimeout(async () => {
        pendingTaskKind = false;
        try {
          // 任务相关事件需要同步 isRunning（跨端同步 + 任务自然完成）
          // 其他事件（connected/resource-loading）跳过，避免竞态覆盖
          // 前端已设置的 isRunning（start 流程中前端先于后端设置状态）
          const applied = await refreshBackendStates(shouldSyncRunning);
          if (applied) {
            log.debug('收到 state-changed，已刷新运行时状态, kind:', kind);
          }
        } catch (err) {
          log.warn('state-changed 后刷新状态失败:', err);
        }
      }, 300);
    };

    const unsubscribe = subscribeBackendEvent<{ instance_id: string; kind: string }>(
      'state-changed',
      (payload) => handleStateChanged(payload.instance_id, payload.kind),
      () => wsService.onStateChanged(handleStateChanged),
      (err) => log.warn('注册 state-changed 监听失败:', err),
    );

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubscribe();
    };
  }, [refreshBackendStates]);

  // 检查 VC++ 运行库缺失（在加载完成后检查）
  const checkVCRedistMissing = useCallback(async () => {
    if (!isTauri()) return;

    try {
      const missing = await invoke<boolean>('check_vcredist_missing');
      if (missing) {
        log.warn('检测到 VC++ 运行库缺失');
        setShowVCRedistModal(true);
      }
    } catch (err) {
      log.warn('检查 VC++ 运行库缺失失败:', err);
    }
  }, []);

  // 主题变化时更新 DOM
  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handleSystemThemeChange = (e: MediaQueryListEvent) => {
      if (theme === 'system') {
        const mode = e.matches ? 'dark' : 'light';
        const { accentColor } = useAppStore.getState();
        applyTheme(mode, accentColor);
      }
    };
    mediaQuery.addEventListener('change', handleSystemThemeChange);
    return () => {
      mediaQuery.removeEventListener('change', handleSystemThemeChange);
    };
  }, [theme]);

  // 监听窗口大小和位置变化
  useEffect(() => {
    if (!isTauri()) return;

    let unlistenResize: (() => void) | null = null;
    let unlistenMove: (() => void) | null = null;
    let resizeTimeout: ReturnType<typeof setTimeout> | null = null;
    let moveTimeout: ReturnType<typeof setTimeout> | null = null;

    const setupListener = async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const currentWindow = getCurrentWindow();

        unlistenResize = await currentWindow.onResized(async () => {
          if (resizeTimeout) {
            clearTimeout(resizeTimeout);
          }
          resizeTimeout = setTimeout(async () => {
            // 最大化时不保存大小
            const isMaximized = await currentWindow.isMaximized();
            if (isMaximized) return;

            const size = await getWindowSize();
            if (size && isValidWindowSize(size.width, size.height)) {
              setWindowSizeStore(size);
            }
          }, 500);
        });

        unlistenMove = await currentWindow.onMoved(async () => {
          if (moveTimeout) {
            clearTimeout(moveTimeout);
          }
          moveTimeout = setTimeout(async () => {
            // 最大化时不保存位置
            const isMaximized = await currentWindow.isMaximized();
            if (isMaximized) return;

            const position = await getWindowPosition();
            if (position) {
              setWindowPositionStore(position);
            }
          }, 500);
        });
      } catch (err) {
        log.warn('监听窗口大小/位置变化失败:', err);
      }
    };

    setupListener();

    return () => {
      if (unlistenResize) {
        unlistenResize();
      }
      if (unlistenMove) {
        unlistenMove();
      }
      if (resizeTimeout) {
        clearTimeout(resizeTimeout);
      }
      if (moveTimeout) {
        clearTimeout(moveTimeout);
      }
    };
  }, [setWindowSizeStore, setWindowPositionStore]);

  // 禁用浏览器默认右键菜单（让自定义菜单生效）
  useEffect(() => {
    const handleContextMenu = (e: MouseEvent) => {
      // 允许输入框和文本区域的默认右键菜单
      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) {
        return;
      }
      e.preventDefault();
    };

    document.addEventListener('contextmenu', handleContextMenu);
    return () => document.removeEventListener('contextmenu', handleContextMenu);
  }, []);

  // 屏蔽浏览器默认快捷键 & 应用内快捷键
  const devMode = useAppStore((state) => state.devMode);

  // 生成统一的快捷键组合字符串，例如：Ctrl+Shift+F10、Alt+Enter、F10
  function getKeyCombo(e: KeyboardEvent): string {
    const parts: string[] = [];
    if (e.ctrlKey || e.metaKey) parts.push('Ctrl');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');

    let key = e.key;
    // 过滤纯修饰键
    if (key === 'Control' || key === 'Shift' || key === 'Alt' || key === 'Meta') {
      return parts.join('+');
    }

    // 统一大小写：Function 键保持原样，其他转大写单字母
    if (/^f\d+$/i.test(key)) {
      key = key.toUpperCase();
    } else if (key.length === 1) {
      key = key.toUpperCase();
    }

    parts.push(key);
    return parts.join('+');
  }

  useEffect(() => {
    const shouldIgnoreHotkey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (!el) return false;
      // 输入场景不触发（避免在输入框/文本编辑时误触）
      const tag = el.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
      if (el.isContentEditable) return true;
      const role = el.getAttribute?.('role');
      if (role === 'textbox') return true;
      return false;
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      const isCtrlOrMeta = e.ctrlKey || e.metaKey;

      // F5 - 刷新（生产环境下，开发模式关闭时屏蔽）
      if (e.key === 'F5' && import.meta.env.PROD && !devMode) {
        e.preventDefault();
        return;
      }

      // Ctrl/Cmd 组合键
      if (isCtrlOrMeta) {
        // Ctrl+R 刷新（生产环境下，开发模式关闭时屏蔽）
        if (e.key.toLowerCase() === 'r' && import.meta.env.PROD && !devMode) {
          e.preventDefault();
          return;
        }

        const blockedKeys = [
          'f', // 搜索
          's', // 保存
          'u', // 查看源代码
          'p', // 打印
          'g', // 查找下一个
          'j', // 下载
          'h', // 历史记录
          'd', // 书签
          'n', // 新窗口
          't', // 新标签页
          'w', // 关闭标签页
        ];

        if (blockedKeys.includes(e.key.toLowerCase())) {
          e.preventDefault();
          return;
        }

        // Ctrl+Shift 组合键
        if (e.shiftKey) {
          const blockedShiftKeys = [
            'i', // 开发者工具
            't', // 恢复标签页
            'n', // 新隐私窗口
          ];
          if (blockedShiftKeys.includes(e.key.toLowerCase())) {
            e.preventDefault();
            return;
          }
        }
      }

      // 应用内快捷键：开始/结束任务（默认 F10/F11，可在设置中自定义，支持组合键）
      // 使用自定义事件通知 Toolbar 组件，以复用现有启动/停止逻辑
      if (e.repeat) return;
      if (shouldIgnoreHotkey(e)) return;
      const combo = getKeyCombo(e);
      if (!combo) {
        return;
      }

      const { hotkeys } = useAppStore.getState();
      // 全局快捷键开启时跳过本地监听，避免重复触发
      if (hotkeys?.globalEnabled) return;

      const startKey = hotkeys?.startTasks || 'F10';
      const stopKey = hotkeys?.stopTasks || 'F11';
      const toggleDialogueKey = hotkeys?.toggleDialogue || 'F9';

      if (combo === startKey) {
        e.preventDefault();
        document.dispatchEvent(
          new CustomEvent('mxu-start-tasks', { detail: { source: 'hotkey', combo } }),
        );
        return;
      }

      if (combo === stopKey) {
        e.preventDefault();
        document.dispatchEvent(
          new CustomEvent('mxu-stop-tasks', { detail: { source: 'hotkey', combo } }),
        );
        return;
      }

      if (combo === toggleDialogueKey && isTauri()) {
        e.preventDefault();
        const store = useAppStore.getState();
        const assistOn = useExplorationStore.getState().enabled;
        const next = !assistOn;
        if (next) {
          const hasAny = explorationFeatures.some(({ key }) => !!store.explorationSettings[key]);
          if (!hasAny) {
            toast.warning(t('residentAssist.toastNoneSelected'), {
              id: 'dialogue-hotkey-toggle',
            });
            return;
          }
          setExplorationEnabled(true);
        } else {
          setExplorationEnabled(false);
        }
        toast.info(
          next
            ? t('residentAssist.toastEnabled', { hotkey: toggleDialogueKey })
            : t('residentAssist.toastPaused', { hotkey: toggleDialogueKey }),
          {
            id: 'dialogue-hotkey-toggle',
          },
        );
        return;
      }

      // F12 - 开发者工具（生产环境屏蔽）
      if (e.key === 'F12' && import.meta.env.PROD) {
        e.preventDefault();
        return;
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [devMode]);

  // 全局快捷键（窗口失焦时也生效；支持键盘及鼠标中键/侧键）
  const hotkeys = useAppStore((state) => state.hotkeys);
  useEffect(() => {
    const { setGlobalHotkeyError } = useAppStore.getState();
    if (!hotkeys?.globalEnabled) {
      setGlobalHotkeyError(null);
      if (isTauri()) {
        void invoke('set_mouse_hotkeys', { bindings: [] }).catch(() => {});
      }
      return;
    }
    if (!isTauri()) return; // 浏览器环境不支持全局快捷键

    const startKey = hotkeys.startTasks || 'F10';
    const stopKey = hotkeys.stopTasks || 'F11';
    const toggleDialogueKey = hotkeys.toggleDialogue || 'F9';
    const mouseVkMap: Record<string, number> = {
      MouseMiddle: 0x04,
      MouseX1: 0x05,
      MouseX2: 0x06,
    };
    const formatHotkeyLabel = (k: string) =>
      k === 'MouseX1'
        ? t('mouseKey.x1')
        : k === 'MouseX2'
          ? t('mouseKey.x2')
          : k === 'MouseMiddle'
            ? t('mouseKey.middle')
            : k;

    // Ctrl -> CommandOrControl
    const toTauriKey = (k: string) => k.replace(/^Ctrl\+/i, 'CommandOrControl+');

    const GLOBAL_HOTKEY_THROTTLE_MS = 1000;
    const DIALOGUE_TOGGLE_THROTTLE_MS = 400;
    let lastStartTime = 0;
    let lastDialogueToggleTime = 0;

    const triggerAction = (action: 'start' | 'stop' | 'toggleDialogue') => {
      const capture = document.documentElement.dataset.maapetitKeyCapture;
      if (capture === 'active' || Number(capture) > Date.now()) return;
      const now = Date.now();
      if (action === 'start') {
        if (now - lastStartTime < GLOBAL_HOTKEY_THROTTLE_MS) return;
        lastStartTime = now;
        document.dispatchEvent(
          new CustomEvent('mxu-start-tasks', {
            detail: { source: 'global-hotkey', combo: startKey },
          }),
        );
      } else if (action === 'stop') {
        document.dispatchEvent(
          new CustomEvent('mxu-stop-tasks', {
            detail: { source: 'global-hotkey', combo: stopKey },
          }),
        );
      } else if (action === 'toggleDialogue') {
        if (now - lastDialogueToggleTime < DIALOGUE_TOGGLE_THROTTLE_MS) return;
        lastDialogueToggleTime = now;
        const store = useAppStore.getState();
        const assistOn = useExplorationStore.getState().enabled;
        const next = !assistOn;
        const label = formatHotkeyLabel(toggleDialogueKey);
        if (next) {
          const hasAny = explorationFeatures.some(({ key }) => !!store.explorationSettings[key]);
          if (!hasAny) {
            toast.warning(t('residentAssist.toastNoneSelected'), {
              id: 'dialogue-hotkey-toggle',
            });
            return;
          }
          setExplorationEnabled(true);
        } else {
          setExplorationEnabled(false);
        }
        toast.info(
          next
            ? t('residentAssist.toastEnabled', { hotkey: label })
            : t('residentAssist.toastPaused', { hotkey: label }),
          {
            id: 'dialogue-hotkey-toggle',
          },
        );
      }
    };

    let unlistenMouse: (() => void) | null = null;
    const registerKeys = async () => {
      let registeringKey = startKey;
      try {
        const entries: { action: 'start' | 'stop' | 'toggleDialogue'; key: string }[] = [
          { action: 'start', key: startKey },
        ];
        if (stopKey !== startKey) entries.push({ action: 'stop', key: stopKey });
        if (toggleDialogueKey !== startKey && toggleDialogueKey !== stopKey) {
          entries.push({ action: 'toggleDialogue', key: toggleDialogueKey });
        }

        const mouseBindings: { action: string; vk: number }[] = [];
        const keyboardEntries: typeof entries = [];
        for (const item of entries) {
          const vk = mouseVkMap[item.key];
          if (vk) mouseBindings.push({ action: item.action, vk });
          else keyboardEntries.push(item);
        }

        if (keyboardEntries.length > 0) {
          const { register } = await getGlobalShortcut();
          for (const item of keyboardEntries) {
            registeringKey = item.key;
            await register(toTauriKey(item.key), () => triggerAction(item.action));
          }
        }

        await invoke('set_mouse_hotkeys', { bindings: mouseBindings });
        if (mouseBindings.length > 0) {
          const { listen } = await import('@tauri-apps/api/event');
          unlistenMouse = await listen<string>('mxu-mouse-hotkey', (event) => {
            const act = event.payload;
            if (act === 'start' || act === 'stop' || act === 'toggleDialogue') {
              triggerAction(act);
            }
          });
        }

        log.info('全局快捷键已注册:', startKey, stopKey, toggleDialogueKey);
        setGlobalHotkeyError(null);
      } catch (err) {
        log.error('注册全局快捷键失败:', err);

        const message = err instanceof Error ? err.message : String(err);
        let conflict = /already registered/i.test(message);
        if (!conflict) {
          conflict = await getGlobalShortcut()
            .then(({ isRegistered }) => isRegistered(toTauriKey(registeringKey)))
            .catch(() => false);
        }

        setGlobalHotkeyError({ combo: registeringKey, conflict, message });
      }
    };

    registerKeys();
    return () => {
      if (unlistenMouse) unlistenMouse();
      void invoke('set_mouse_hotkeys', { bindings: [] }).catch(() => {});
      getGlobalShortcut()
        .then(({ unregisterAll }) => unregisterAll())
        .catch(() => {});
    };
  }, [hotkeys?.globalEnabled, hotkeys?.startTasks, hotkeys?.stopTasks, hotkeys?.toggleDialogue]);

  // 监听托盘菜单事件（开始/停止任务）
  useEffect(() => {
    if (!isTauri()) return;

    let unlistenStart: (() => void) | null = null;
    let unlistenStop: (() => void) | null = null;

    const setupTrayListeners = async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event');

        unlistenStart = await listen('tray-start-tasks', () => {
          log.info('收到托盘开始任务事件');
          document.dispatchEvent(
            new CustomEvent('mxu-start-tasks', { detail: { source: 'tray' } }),
          );
        });

        unlistenStop = await listen('tray-stop-tasks', () => {
          log.info('收到托盘停止任务事件');
          document.dispatchEvent(new CustomEvent('mxu-stop-tasks', { detail: { source: 'tray' } }));
        });

        log.info('托盘事件监听已注册');
      } catch (err) {
        log.warn('注册托盘事件监听失败:', err);
      }
    };

    setupTrayListeners();

    return () => {
      if (unlistenStart) unlistenStart();
      if (unlistenStop) unlistenStop();
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;

    let unlisten: (() => void) | null = null;

    const setupSelfStopListener = async () => {
      try {
        unlisten = await maaService.onSelfStopRequested(async ({ instanceId }) => {
          log.info(`[self-stop#${instanceId}] 收到停止自身请求`);
          try {
            const stopped = await stopInstanceTasksAndExitApp(instanceId);
            if (!stopped) {
              log.warn(`[self-stop#${instanceId}] 停止超时，取消退出应用`);
            }
          } catch (error) {
            log.error(`[self-stop#${instanceId}] 停止自身流程失败:`, error);
          }
        });
      } catch (error) {
        log.warn('注册停止自身事件监听失败:', error);
      }
    };

    void setupSelfStopListener();

    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  const toaster = (
    <Toaster
      theme={resolveThemeMode(theme)}
      position="bottom-center"
      toastOptions={{
        className: '!bg-bg-secondary !text-text-primary !border-border',
      }}
    />
  );

  // 运行统计与渔获日报页面
  if (currentPage === 'statistics') {
    return (
      <div
        className={`h-full flex flex-col bg-bg-primary relative ${backgroundImageDataUrl ? 'has-background-image' : ''}`}
      >
        <BackgroundOverlay imageDataUrl={backgroundImageDataUrl} opacity={backgroundOpacity} />
        <div className="relative z-10 h-full flex flex-col">
          <ConnectionLostOverlay />
          <TitleBar />
          <WebUIBetaBanner />
          {showInstallConfirmModal && (
            <Suspense fallback={null}>
              <LazyInstallConfirmModal />
            </Suspense>
          )}
          <div key="statistics-page" className="flex-1 min-h-0 flex flex-col page-slide-right-enter">
            <Suspense fallback={null}>
              <LazyTaskStatsPage onClose={() => setCurrentPage('main')} />
            </Suspense>
          </div>
          <div className="hidden">
            <Toolbar
              showAddPanel={showAddTaskPanel}
              onToggleAddPanel={() => setShowAddTaskPanel(!showAddTaskPanel)}
            />
          </div>
        </div>
        {toaster}
      </div>
    );
  }

  // 设置页面
  if (currentPage === 'settings') {
    return (
      <div
        className={`h-full flex flex-col bg-bg-primary relative ${backgroundImageDataUrl ? 'has-background-image' : ''}`}
      >
        <BackgroundOverlay imageDataUrl={backgroundImageDataUrl} opacity={backgroundOpacity} />
        <div className="relative z-10 h-full flex flex-col">
          <ConnectionLostOverlay />
          <TitleBar />
          <WebUIBetaBanner />
          {/* 安装确认模态框 - 在设置页面也需要能弹出 */}
          {showInstallConfirmModal && (
            <Suspense fallback={null}>
              <LazyInstallConfirmModal />
            </Suspense>
          )}
          <div
            key="settings-page"
            className={`flex-1 min-h-0 flex flex-col ${isSettingsExiting ? 'page-slide-right-exit' : 'page-slide-right-enter'}`}
          >
            <Suspense fallback={null}>
              <LazySettingsPage onClose={closeSettingsWithAnimation} />
            </Suspense>
          </div>
          {/*
          让全局快捷键（开始/结束任务）在设置页也能触发：
          Toolbar 内部监听 mxu-start-tasks / mxu-stop-tasks 并复用既有启动/停止逻辑。
          这里不显示 Toolbar，仅用于挂载快捷键处理逻辑。
        */}
          <div className="hidden">
            <Toolbar
              showAddPanel={showAddTaskPanel}
              onToggleAddPanel={() => setShowAddTaskPanel(!showAddTaskPanel)}
            />
          </div>
        </div>
        {toaster}
      </div>
    );
  }

  // 计算显示标题（根据 ProjectInterface V2 协议）
  const getDisplayTitle = () => {
    if (!projectInterface) return { title: 'MXU', subtitle: 'MaaFramework 下一代通用 GUI' };

    const langKey = getInterfaceLangKey(language);
    const translations = interfaceTranslations[langKey];

    // 优先使用 title 字段（支持国际化），否则使用 name + version
    // 注意：协议规定 title 默认为 name + version，不是 label + version
    let title: string;
    if (projectInterface.title) {
      title = resolveI18nText(projectInterface.title, translations);
    } else {
      const version = projectInterface.version;
      title = version ? `${projectInterface.name} ${version}` : projectInterface.name;
    }

    // 副标题：使用 description（支持国际化）或默认
    const subtitle = projectInterface.description
      ? resolveI18nText(projectInterface.description, translations)
      : 'MaaFramework 下一代通用 GUI';

    return { title, subtitle };
  };

  // 加载中或错误状态
  if (loadingState !== 'success' || !projectInterface) {
    const { title: displayTitle, subtitle: displaySubtitle } = getDisplayTitle();

    return (
      <LoadingScreen
        loadingState={loadingState}
        errorMessage={errorMessage}
        showBadPathModal={showBadPathModal}
        badPathType={badPathType}
        displayTitle={displayTitle}
        displaySubtitle={displaySubtitle}
        onRetry={loadInterface}
      />
    );
  }

  // 主页面
  return (
    <div
      className={`h-full flex flex-col bg-bg-primary relative ${backgroundImageDataUrl ? 'has-background-image' : ''}`}
    >
      <BackgroundOverlay imageDataUrl={backgroundImageDataUrl} opacity={backgroundOpacity} />
      <div className="relative z-10 h-full flex flex-col">
        {/* WebUI 模式下的连接断开覆盖层 */}
        <ConnectionLostOverlay />

        {/* 自定义标题栏 */}
        <TitleBar />

        {/* WebUI 测试版提示横幅 */}
        <WebUIBetaBanner />

        {/* 欢迎弹窗 */}
        {projectInterface.welcome && (
          <Suspense
            fallback={<div className="fixed inset-0 z-50 pointer-events-none" aria-hidden />}
          >
            <LazyAutoWelcomeDialog />
          </Suspense>
        )}

        {/* 首次设置与使用须知 */}
        {setupVersion < SETUP_VERSION && (
          <Suspense fallback={<div className="fixed inset-0 z-50 pointer-events-none" aria-hidden />}>
            <LazyFirstRunSetup />
          </Suspense>
        )}

        {/* 新用户引导覆盖层 - 仅在右侧面板可见时显示 */}
        {setupVersion >= SETUP_VERSION && !onboardingCompleted && !rightPanelCollapsed && (
          <Suspense fallback={null}>
            <LazyOnboardingOverlay />
          </Suspense>
        )}

        {/* 安装确认模态框 */}
        {showInstallConfirmModal && (
          <Suspense fallback={null}>
            <LazyInstallConfirmModal />
          </Suspense>
        )}

        {/* VC++ 运行库缺失提示模态框 */}
        {showVCRedistModal && (
          <Suspense fallback={null}>
            <LazyVCRedistModal
              show={showVCRedistModal}
              onClose={() => setShowVCRedistModal(false)}
            />
          </Suspense>
        )}

        {/* 程序路径问题提示模态框 */}
        {showBadPathModal && (
          <Suspense fallback={null}>
            <LazyBadPathModal show={showBadPathModal} type={badPathType} />
          </Suspense>
        )}

        {/* MaaFramework 版本警告弹窗 */}
        {versionWarning && (
          <Suspense fallback={null}>
            <LazyVersionWarningModal
              current={versionWarning.current}
              minimum={versionWarning.minimum}
              onClose={() => setVersionWarning(null)}
            />
          </Suspense>
        )}

        {/* 顶部标签栏 */}
        <TabBar />

        {currentPage === 'aggregator' ? (
          <>
            <Suspense fallback={<div className="flex-1 min-h-0 flex items-center justify-center bg-bg-primary text-text-secondary" role="status">{t('common.loading')}</div>}>
              <LazyAggregatorPage />
            </Suspense>
            <div className="hidden"><Toolbar showAddPanel={showAddTaskPanel} onToggleAddPanel={() => setShowAddTaskPanel(!showAddTaskPanel)} /></div>
          </>
        ) : isMobile ? (
          /* 移动端竖屏布局：单列纵向堆叠 */
          <div key="main-view-mobile" className="flex-1 flex flex-col min-h-0 overflow-hidden">
            {/* 可滚动主内容区 */}
            <div className="flex-1 overflow-y-auto">
              {/* 功能入口与连接设置 */}
              <div className="p-2 space-y-2">
                <AccountStatusActions />
                <ConnectionPanel />
              </div>

              {/* 任务列表 */}
              <TaskList />

              {/* 添加任务面板 */}
              <div
                className="grid transition-[grid-template-rows] duration-150 ease-out"
                style={{ gridTemplateRows: showAddTaskPanel ? '1fr' : '0fr' }}
              >
                <div className="overflow-hidden min-h-0">
                  <AddTaskPanel />
                </div>
              </div>

              {/* 工具栏（任务列表下方） */}
              <Toolbar
                showAddPanel={showAddTaskPanel}
                onToggleAddPanel={() => setShowAddTaskPanel(!showAddTaskPanel)}
              />

              {/* 运行日志 */}
              <div className="p-2">
                <LogsPanel />
              </div>
            </div>

            {/* 浮动按钮：定位到运行日志 */}
            <button
              type="button"
              onClick={() =>
                document.getElementById('logs-panel')?.scrollIntoView({ behavior: 'smooth' })
              }
              className="fixed bottom-4 right-4 z-50 p-3 rounded-full bg-accent text-on-accent shadow-lg active:bg-accent-hover transition-colors"
              aria-label={t('logs.scrollToLogs')}
              title={t('logs.scrollToLogs')}
            >
              <ScrollText className="w-5 h-5" />
            </button>
          </div>
        ) : (
          /* 桌面端横向分栏布局 */
          <div key="main-view" className="flex-1 flex overflow-hidden">
            {/* 左侧任务列表区 */}
            <div
              className="flex-1 flex flex-col border-r border-border"
              style={{ minWidth: MIN_LEFT_PANEL_WIDTH }}
            >
              {/* 任务列表 */}
              <TaskList />

              {/* 添加任务面板 - 使用 grid 动画实现平滑展开/折叠 */}
              <div
                className="grid transition-[grid-template-rows] duration-150 ease-out"
                style={{ gridTemplateRows: showAddTaskPanel ? '1fr' : '0fr' }}
              >
                <div className="overflow-hidden min-h-0">
                  <AddTaskPanel />
                </div>
              </div>

              {/* 底部工具栏 */}
              <Toolbar
                showAddPanel={showAddTaskPanel}
                onToggleAddPanel={() => setShowAddTaskPanel(!showAddTaskPanel)}
              />
            </div>

            {/* 分隔条 Resizer */}
            <div
              className={`${rightPanelCollapsed ? 'w-4' : 'w-1'} hover:bg-accent/50 cursor-col-resize flex items-center justify-center group shrink-0 transition-all select-none bg-transparent`}
              onMouseDown={handleResizeStart}
              title={t('common.resizeOrCollapse', '拖动调整宽度，向右拖动到底可折叠')}
            >
              {/* 可视化把手 */}
              <div className="w-[2px] h-8 rounded-full transition-colors bg-border group-hover:bg-accent" />
            </div>

            {/* 右侧信息面板 */}
            {!rightPanelCollapsed && (
              <div
                className={`flex flex-col p-3 bg-bg-primary overflow-x-hidden border-l border-transparent ${sidePanelExpanded ? 'gap-3 overflow-y-auto' : 'overflow-hidden'}`}
                style={{
                  width: rightPanelWidth,
                  minWidth: 240,
                  // 允许收缩但保持最小宽度，确保窗口缩小时不被裁切
                  flexShrink: 1,
                }}
              >
                {/* 功能入口 */}
                <div className={sidePanelExpanded ? '' : 'mb-3'}>
                  <AccountStatusActions />
                </div>

                {/* 连接设置（可折叠）- 使用 grid 动画 */}
                <div
                  className="grid transition-[grid-template-rows] duration-150 ease-out"
                  style={{ gridTemplateRows: sidePanelExpanded ? '1fr' : '0fr' }}
                >
                  <div className="overflow-hidden min-h-0 flex flex-col gap-3">
                    {/* 连接设置（设备/资源选择） */}
                    <ConnectionPanel />

                  </div>
                </div>

                {/* 运行日志 */}
                <LogsPanel />
              </div>
            )}
          </div>
        )}
      </div>
      {toaster}
    </div>
  );
}

export default App;
