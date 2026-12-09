import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const fixture = vi.hoisted(() => ({
  state: {} as Record<string, any>,
  busy: false,
  fishing: false,
  desktop: true,
  install: vi.fn(),
  restart: vi.fn(),
  save: vi.fn(),
  clear: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
  download: vi.fn(),
  check: vi.fn(),
  invoke: vi.fn(),
  FallbackUpdateError: class extends Error {
    fallbackDir: string;

    constructor(message: string, fallbackDir: string) {
      super(message);
      this.fallbackDir = fallbackDir;
    }
  },
}));

vi.mock('@/stores/appStore', () => ({
  useAppStore: Object.assign(
    (select?: (state: any) => unknown) => select ? select(fixture.state) : fixture.state,
    { getState: () => fixture.state },
  ),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: fixture.invoke }));
vi.mock('@/utils/paths', () => ({ isTauri: () => fixture.desktop }));
vi.mock('@/services/explorationService', () => ({ explorationOwnsWindow: () => fixture.busy, dailyWindowReserved: () => false }));
vi.mock('@/services/fishingService', () => ({ fishingBusy: () => fixture.fishing }));
vi.mock('@/i18n', () => ({
  default: { t: (key: string) => key },
  getInterfaceLangKey: () => 'zh-CN',
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('sonner', () => ({ toast: { warning: fixture.warning, error: fixture.error, info: vi.fn() } }));
vi.mock('@/utils/logger', () => ({
  loggers: { app: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
}));
vi.mock('@/services/configService', () => ({ backupConfigBeforeUpdate: vi.fn() }));
vi.mock('@/services/proxyService', () => ({ proxySettingsForUpdateDownload: () => undefined }));
vi.mock('@/services/updateService', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/updateService')>();
  return {
    installUpdate: fixture.install,
    restartApp: fixture.restart,
    saveUpdateCompleteInfo: fixture.save,
    clearPendingUpdateInfo: fixture.clear,
    downloadUpdate: fixture.download,
    getUpdateSavePath: async () => 'cache/update.zip',
    savePendingUpdateInfo: vi.fn(),
    isExecutableInstaller: () => false,
    isDebugVersion: actual.isDebugVersion,
    isActionableGitHubError: actual.isActionableGitHubError,
    MIRRORCHYAN_ERROR_CODES: actual.MIRRORCHYAN_ERROR_CODES,
    FallbackUpdateError: fixture.FallbackUpdateError,
    checkAndPrepareDownload: fixture.check,
  };
});
vi.mock('../src/components/ui/Modal', () => ({
  ModalPortal: ({ children }: { children: ReactNode }) => children,
}));

import {
  applyUpdateAndRestart,
  checkForSilentUpdate,
  checkForUpdateNow,
  hasActionableUpdateAttention,
  scheduleAutoUpdateChecks,
  startUpdateDownload,
  updateStatusTranslationKey,
} from '../src/services/silentUpdater';
import {
  TopBarUpdateIndicator,
  updateIndicatorState,
} from '../src/components/TopBarUpdateIndicator';
import { UpdatePanel } from '../src/components/UpdatePanel';
import { InstallErrorAlert } from '../src/components/UpdateInfoCard';
import { UpdateSection } from '../src/components/settings/UpdateSection';
import type { UpdateInfo } from '../src/stores/types';
import { defaultMirrorChyanSettings } from '../src/types/config';
import zhCN from '../src/i18n/locales/zh-CN';
import zhTW from '../src/i18n/locales/zh-TW';
import enUS from '../src/i18n/locales/en-US';
import jaJP from '../src/i18n/locales/ja-JP';
import koKR from '../src/i18n/locales/ko-KR';

beforeEach(() => {
  vi.clearAllMocks();
  fixture.busy = false;
  fixture.fishing = false;
  fixture.desktop = true;
  fixture.state = {
    downloadStatus: 'completed',
    installStatus: 'idle',
    downloadSavePath: 'cache/update.zip',
    downloadProgress: null,
    downloadError: null,
    installError: null,
    installFallbackDir: null,
    updateCheckLoading: false,
    basePath: 'C:/MaaPetit',
    instances: [],
    projectInterface: { name: 'MaaPetit', version: '0.2.1' },
    mirrorChyanSettings: { autoUpdate: true, channel: 'stable' },
    proxySettings: {},
    updateInfo: {
      hasUpdate: true,
      versionName: '0.2.2',
      releaseNote: 'notes',
      downloadUrl: 'https://example.invalid/update.zip',
    },
    setInstallStatus: (value: string) => { fixture.state.installStatus = value; },
    setDownloadStatus: (value: string) => { fixture.state.downloadStatus = value; },
    setInstallError: (value: string | null) => { fixture.state.installError = value; },
    setInstallFallbackDir: (value: string | null) => { fixture.state.installFallbackDir = value; },
    setUpdateCheckLoading: (value: boolean) => { fixture.state.updateCheckLoading = value; },
    setUpdateInfo: (value: unknown) => { fixture.state.updateInfo = value; },
    setShowUpdateDialog: vi.fn(),
    setDownloadError: vi.fn(),
    setDownloadSavePath: vi.fn(),
    setDownloadProgress: vi.fn(),
    resetDownloadState: vi.fn(),
    setSettingsTargetSection: vi.fn(),
    setCurrentPage: vi.fn(),
  };
  vi.stubGlobal('navigator', { userAgent: 'Windows NT 10.0' });
  fixture.invoke.mockResolvedValue(true);
  fixture.install.mockResolvedValue(true);
  fixture.restart.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('FQ-89-01 consistent update attention across surfaces', () => {
  const scenarios: {
    name: string;
    info: UpdateInfo;
    attention: boolean;
    reason?: string;
  }[] = [
    {
      name: 'up-to-date MirrorChyan result with an unreachable GitHub fallback',
      info: {
        hasUpdate: false,
        versionName: '0.2.1',
        releaseNote: '',
        githubError: { code: 'network', message: 'fixture GitHub network failure' },
      },
      attention: false,
    },
    {
      name: 'GitHub rate limit',
      info: {
        hasUpdate: false,
        versionName: '0.2.1',
        releaseNote: '',
        githubError: { code: 'rate_limited', message: 'fixture raw rate limit' },
      },
      attention: true,
      reason: 'mirrorChyan.githubRateLimited',
    },
    {
      name: 'invalid GitHub credentials',
      info: {
        hasUpdate: false,
        versionName: '0.2.1',
        releaseNote: '',
        githubError: { code: 'unauthorized', message: 'fixture raw authentication failure' },
      },
      attention: true,
      reason: 'mirrorChyan.githubTokenInvalid',
    },
    {
      name: 'an available update without a download URL and unreachable GitHub fallback',
      info: {
        hasUpdate: true,
        versionName: '0.2.2',
        releaseNote: '',
        githubError: { code: 'network', message: 'fixture GitHub network failure' },
      },
      attention: true,
      reason: 'mirrorChyan.noDownloadUrl',
    },
  ];

  it.each(scenarios)('$name', ({ info, attention, reason }) => {
    vi.stubEnv('DEV', false);
    fixture.state.downloadStatus = 'idle';
    fixture.state.updateInfo = info;
    fixture.state.projectInterface = {
      name: 'MaaPetit',
      version: '0.2.1',
      mirrorchyan_rid: 'fixture-project',
      github: 'https://github.com/example/fixture',
    };
    fixture.state.language = 'zh-CN';
    fixture.state.interfaceTranslations = { 'zh-CN': {} };

    const indicator = renderToStaticMarkup(createElement(TopBarUpdateIndicator, { placement: 'titlebar' }));
    const panel = renderToStaticMarkup(createElement(UpdatePanel, {
      anchorRef: { current: null },
      onClose: vi.fn(),
    }));
    const settings = renderToStaticMarkup(createElement(UpdateSection));

    expect(hasActionableUpdateAttention(info)).toBe(attention);
    expect(updateIndicatorState('idle', 'idle', info)).toBe(attention ? 'attention' : 'hidden');
    expect(updateStatusTranslationKey('idle', 'idle', info)).toBe(
      attention ? 'silentUpdate.attention' : 'silentUpdate.listening',
    );
    if (attention) {
      expect(indicator).toContain('data-update-state="attention"');
      for (const html of [panel, settings]) {
        expect(html).toContain('silentUpdate.attention');
        expect(html).toContain(reason);
        expect(html).not.toContain('mirrorChyan.upToDate');
      }
    } else {
      expect(indicator).toBe('');
      expect(panel).toBe('');
      expect(settings).toContain('silentUpdate.listening');
      expect(settings).toContain('mirrorChyan.upToDate');
      expect(settings).not.toContain('silentUpdate.attention');
    }
    expect(panel).not.toContain(info.githubError!.message);
    expect(settings).not.toContain(info.githubError!.message);
    expect(fixture.check).not.toHaveBeenCalled();
    expect(fixture.download).not.toHaveBeenCalled();
  });
});

describe('explicit apply and silent download controller', () => {
  it.each(['task', 'exploration', 'fishing'])('refuses to interrupt %s', async kind => {
    fixture.state.instances = kind === 'task' ? [{ isRunning: true }] : [];
    fixture.busy = kind === 'exploration';
    fixture.fishing = kind === 'fishing';

    await applyUpdateAndRestart();

    expect(fixture.warning).toHaveBeenCalledOnce();
    expect(fixture.install).not.toHaveBeenCalled();
  });

  it('keeps a downloaded beta pending when the backend has a running or starting task', async () => {
    fixture.state.updateInfo.versionName = '0.2.2-beta.1';
    fixture.invoke.mockResolvedValueOnce(false);

    await applyUpdateAndRestart();

    expect(fixture.invoke).toHaveBeenCalledWith('begin_update_install');
    expect(fixture.warning).toHaveBeenCalledWith('silentUpdate.busy');
    expect(fixture.state.downloadStatus).toBe('completed');
    expect(fixture.state.installStatus).toBe('idle');
    expect(fixture.install).not.toHaveBeenCalled();
    expect(fixture.restart).not.toHaveBeenCalled();

    await applyUpdateAndRestart();

    expect(fixture.install).toHaveBeenCalledOnce();
    expect(fixture.restart).toHaveBeenCalledWith({ afterUpdate: true });
    expect(fixture.invoke).toHaveBeenLastCalledWith('end_update_install');
  });

  it('applies only on explicit call and serializes duplicate clicks', async () => {
    expect(fixture.install).not.toHaveBeenCalled();

    await Promise.all([applyUpdateAndRestart(), applyUpdateAndRestart()]);

    expect(fixture.install).toHaveBeenCalledOnce();
    expect(fixture.save).toHaveBeenCalledWith(expect.objectContaining({
      previousVersion: '0.2.1',
      newVersion: '0.2.2',
      releaseNote: 'notes',
    }));
    expect(fixture.clear).toHaveBeenCalledOnce();
    expect(fixture.restart).toHaveBeenCalledOnce();
    expect(fixture.state.setShowUpdateDialog).not.toHaveBeenCalledWith(true);
  });

  it('reports install failure without restarting and allows another click', async () => {
    fixture.install.mockRejectedValueOnce(new Error('fallback directory C:/new-version'));

    await applyUpdateAndRestart();

    expect(fixture.error).toHaveBeenCalledWith('fallback directory C:/new-version');
    expect(fixture.state.installStatus).toBe('failed');
    expect(fixture.restart).not.toHaveBeenCalled();
    expect(fixture.invoke).toHaveBeenLastCalledWith('end_update_install');

    await applyUpdateAndRestart();
    expect(fixture.restart).toHaveBeenCalledOnce();
  });

  it('finishes a background download without applying or opening a panel', async () => {
    fixture.state.downloadStatus = 'idle';
    fixture.download.mockResolvedValue({ success: true, actualSavePath: 'cache/update.zip' });

    await startUpdateDownload();

    expect(fixture.state.downloadStatus).toBe('completed');
    expect(fixture.install).not.toHaveBeenCalled();
    expect(fixture.state.setShowUpdateDialog).not.toHaveBeenCalled();
  });
});

describe('indicator states and exclusive placement', () => {
  it('renders a download ring and then the ready arrow without an automatic panel', () => {
    fixture.state.downloadStatus = 'downloading';
    fixture.state.downloadProgress = { totalSize: 100, progress: 42 };
    const ring = renderToStaticMarkup(createElement(TopBarUpdateIndicator, { placement: 'titlebar' }));

    expect(ring).toContain('stroke-dashoffset');
    expect(ring).toContain('data-update-state="downloading"');
    expect(ring).not.toContain('role="dialog"');

    fixture.state.downloadStatus = 'completed';
    const ready = renderToStaticMarkup(createElement(TopBarUpdateIndicator, { placement: 'titlebar' }));
    expect(ready).toContain('arrow-down-to-line');
    expect(ready).toContain('w-7 h-7 mx-0.5');
    expect(ready).toContain('focus-visible:outline-offset-[-2px]');
    expect(ready).toContain('style="outline-offset:-2px"');
    expect(ready).toContain('bg-accent/15 ring-1 ring-accent/30');
    expect(renderToStaticMarkup(createElement(TopBarUpdateIndicator, { placement: 'tabbar' }))).toBe('');

    fixture.desktop = false;
    const fallback = renderToStaticMarkup(createElement(TopBarUpdateIndicator, { placement: 'tabbar' }));
    expect(fallback).toContain('data-testid="topbar-update"');
    expect(fallback).toContain('w-8 h-8');
    expect(updateIndicatorState('idle', 'idle')).toBe('hidden');
    expect(updateIndicatorState('completed', 'installing')).toBe('applying');
  });

  it('shows a visible attention state for blocked checks and missing download links', () => {
    expect(updateIndicatorState('idle', 'idle', {
      hasUpdate: true,
      versionName: 'v2',
      releaseNote: '',
    })).toBe('attention');
    expect(updateIndicatorState('idle', 'idle', {
      hasUpdate: true,
      versionName: 'v2',
      releaseNote: '',
      errorCode: 1001,
    })).toBe('attention');
    expect(updateIndicatorState('idle', 'idle', {
      hasUpdate: false,
      versionName: '',
      releaseNote: '',
      githubError: { code: 'rate_limited', message: 'rate' },
    })).toBe('attention');
    expect(updateIndicatorState('failed', 'failed', {
      hasUpdate: true,
      versionName: 'v2',
      releaseNote: '',
    })).toBe('failed');
  });

  it('surfaces available releases with an explicit download button', () => {
    fixture.state.downloadStatus = 'idle';
    const indicator = renderToStaticMarkup(createElement(TopBarUpdateIndicator, { placement: 'titlebar' }));
    const panel = renderToStaticMarkup(createElement(UpdatePanel, {
      anchorRef: { current: null },
      onClose: vi.fn(),
    }));

    expect(indicator).toContain('data-update-state="available"');
    expect(panel).toContain('mirrorChyan.downloadNow');
    expect(fixture.download).not.toHaveBeenCalled();
    expect(fixture.install).not.toHaveBeenCalled();
  });

  it('offers installation in the panel for a downloaded package restored at startup', () => {
    delete fixture.state.updateInfo.downloadUrl;
    const panel = renderToStaticMarkup(createElement(UpdatePanel, {
      anchorRef: { current: null },
      onClose: vi.fn(),
    }));
    expect(panel).toContain('mirrorChyan.installNow');
    expect(panel).not.toContain('mirrorChyan.noDownloadUrl');
    expect(fixture.install).not.toHaveBeenCalled();
  });
});

describe('persistent installation recovery state', () => {
  it('stores a fallback directory and clears it when another download starts', async () => {
    const fallbackDir = 'C:/MaaPetit/v0.2.2';
    fixture.install.mockRejectedValueOnce(new fixture.FallbackUpdateError(
      `Fallback files are in ${fallbackDir}`,
      fallbackDir,
    ));

    await applyUpdateAndRestart();

    expect(fixture.state.installStatus).toBe('failed');
    expect(fixture.state.installError).toBe(`Fallback files are in ${fallbackDir}`);
    expect(fixture.state.installFallbackDir).toBe(fallbackDir);

    fixture.state.downloadStatus = 'idle';
    fixture.download.mockResolvedValueOnce({ success: true, actualSavePath: 'cache/new.zip' });
    await startUpdateDownload();
    expect(fixture.state.installFallbackDir).toBeNull();
  });

  it('prioritizes install failure in the settings status and exposes attention', () => {
    expect(updateStatusTranslationKey('failed', 'completed', {
      hasUpdate: true,
      versionName: 'v2',
      releaseNote: '',
    })).toBe('silentUpdate.installFailed');
    expect(updateStatusTranslationKey('idle', 'completed', {
      hasUpdate: true,
      versionName: 'v2',
      releaseNote: '',
    })).toBe('silentUpdate.ready');
    expect(updateStatusTranslationKey('idle', 'idle', {
      hasUpdate: true,
      versionName: 'v2',
      releaseNote: '',
    })).toBe('silentUpdate.attention');
  });

  it('renders fallback path and actions in the error alert and update panel', () => {
    const fallbackDir = 'C:/Users/player/AppData/Local/MaaPetit/cache/old/v0.2.2';
    const props = {
      error: 'The patch could not be applied.',
      fallbackDir,
      onRedownload: vi.fn(),
    };
    fixture.state.installStatus = 'failed';
    fixture.state.installError = props.error;
    fixture.state.installFallbackDir = fallbackDir;

    const alert = renderToStaticMarkup(createElement(InstallErrorAlert, props));
    const panel = renderToStaticMarkup(createElement(UpdatePanel, {
      anchorRef: { current: null },
      onClose: vi.fn(),
    }));

    for (const html of [alert, panel]) {
      expect(html).toContain(props.error);
      expect(html).toContain(fallbackDir);
      expect(html).toContain('silentUpdate.openDirectory');
      expect(html).toContain('silentUpdate.copyPath');
      expect(html).toContain('silentUpdate.redownload');
    }
  });

  it('hides the directory action on WebUI while keeping the path copy action', () => {
    fixture.desktop = false;
    const alert = renderToStaticMarkup(createElement(InstallErrorAlert, {
      error: 'The patch could not be applied.',
      fallbackDir: 'C:/MaaPetit/cache/old/v0.2.2',
      onRedownload: vi.fn(),
    }));

    expect(alert).not.toContain('silentUpdate.openDirectory');
    expect(alert).toContain('silentUpdate.copyPath');
  });

  it.each([
    [-7, 'mirrorChyan.errors.negative'],
    [9999, 'mirrorChyan.errors.unknown'],
  ])('maps update error code %s to a localized reason', (errorCode, expectedKey) => {
    fixture.state.updateInfo = {
      hasUpdate: false,
      versionName: '',
      releaseNote: '',
      errorCode,
      errorMessage: 'fixture detail',
    };
    fixture.state.downloadStatus = 'idle';

    const panel = renderToStaticMarkup(createElement(UpdatePanel, {
      anchorRef: { current: null },
      onClose: vi.fn(),
    }));

    expect(panel).toContain(expectedKey);
  });

  it('shows one download error and keeps the settings shortcut in a non-attention panel', () => {
    const downloadError = 'fixture download failed';
    fixture.state.downloadStatus = 'failed';
    fixture.state.downloadError = downloadError;

    const panel = renderToStaticMarkup(createElement(UpdatePanel, {
      anchorRef: { current: null },
      onClose: vi.fn(),
    }));

    expect(panel.split(downloadError)).toHaveLength(2);
    expect(panel).toContain('silentUpdate.settings');
  });

  it('shows the shared install alert from both recovery surfaces', async () => {
    const fs = await import('node:fs');
    const root = new URL('../src/', import.meta.url);
    const settings = fs.readFileSync(new URL('components/settings/UpdateSection.tsx', root), 'utf8');

    expect(settings).toMatch(/installStatus === 'failed' && installError && \([\s\S]*?<InstallErrorAlert\s+error=\{installError\}\s+fallbackDir=\{installFallbackDir\}/);
  });

  it('keeps recovery and attention copy in sync across all five locales', () => {
    const locales = [zhCN, zhTW, enUS, jaJP, koKR];
    const requiredKeys = [
      'attention',
      'installComplete',
      'installFailed',
      'openDirectory',
      'openPathFailed',
      'copyPath',
      'pathCopied',
      'copyPathFailed',
      'redownload',
      'retryInstall',
      'recheck',
      'settings',
    ];

    for (const locale of locales) {
      for (const key of requiredKeys) {
        expect(locale.silentUpdate).toHaveProperty(key);
      }
      expect(Object.keys(locale.silentUpdate).filter(key => requiredKeys.includes(key))).toEqual(requiredKeys);
    }
  });

  it('checks for a stable update without downloading it when the user clicks Check', async () => {
    vi.stubEnv('DEV', false);
    const result = {
      hasUpdate: true,
      versionName: '0.2.2',
      releaseNote: 'notes',
      downloadUrl: 'https://example.invalid/update.zip',
      filename: 'update.zip',
    };
    fixture.check.mockResolvedValue(result);
    fixture.state.mirrorChyanSettings = defaultMirrorChyanSettings;
    fixture.state.projectInterface.github = 'architect9331/MaaPetit';
    fixture.state.downloadStatus = 'idle';

    await checkForUpdateNow();

    expect(defaultMirrorChyanSettings.autoUpdate).toBe(false);
    expect(fixture.check).toHaveBeenCalledOnce();
    expect(fixture.state.updateInfo).toEqual(result);
    expect(fixture.download).not.toHaveBeenCalled();
    expect(fixture.install).not.toHaveBeenCalled();
  });
});

describe('background update policy', () => {
  let checkTime = Date.now();

  it.each([
    { versionName: '0.2.2', channel: 'stable', autoUpdate: false, download: false },
    { versionName: '0.2.2', channel: 'stable', autoUpdate: true, download: false },
    { versionName: '0.2.2', channel: 'beta', autoUpdate: true, download: false },
    { versionName: '0.2.2-beta.1', channel: 'beta', autoUpdate: false, download: false },
    { versionName: '0.2.2-beta.1', channel: 'beta', autoUpdate: undefined, download: false },
    { versionName: '0.2.2-beta.1', channel: 'beta', autoUpdate: true, download: true },
  ])('checks $versionName in $channel with download opt-in $autoUpdate', async policy => {
    vi.stubEnv('DEV', false);
    vi.useFakeTimers();
    checkTime += 61_000;
    vi.setSystemTime(checkTime);
    const result: UpdateInfo = {
      hasUpdate: true,
      versionName: policy.versionName,
      channel: policy.channel,
      releaseNote: 'notes',
      downloadUrl: 'https://example.invalid/update.zip',
    };
    fixture.check.mockResolvedValue(result);
    fixture.download.mockResolvedValue({ success: true, actualSavePath: 'cache/update.zip' });
    fixture.state.mirrorChyanSettings = { channel: policy.channel, autoUpdate: policy.autoUpdate };
    fixture.state.projectInterface.github = 'architect9331/MaaPetit';
    fixture.state.downloadStatus = 'idle';

    await checkForSilentUpdate();

    expect(fixture.check).toHaveBeenCalledOnce();
    expect(fixture.state.updateInfo).toEqual(result);
    expect(fixture.download).toHaveBeenCalledTimes(Number(policy.download));
    expect(fixture.install).not.toHaveBeenCalled();
    expect(fixture.restart).not.toHaveBeenCalled();
  });
});

describe('background scheduler', () => {
  it.each([15, 30, 60, 360])('waits for the configured %s-minute period on focus and visibility', async minutes => {
    vi.useFakeTimers();
    const start = 1_000_000;
    vi.setSystemTime(start);
    const target = Object.assign(new EventTarget(), { setInterval, clearInterval }) as unknown as Window;
    const visibility = Object.assign(new EventTarget(), { visibilityState: 'visible' }) as unknown as Document;
    const check = vi.fn(async () => {});
    const stop = scheduleAutoUpdateChecks(check, minutes, target, visibility);

    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(1);

    vi.setSystemTime(start + 60_000);
    target.dispatchEvent(new Event('focus'));
    visibility.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(1);

    vi.setSystemTime(start + minutes * 60_000 - 1);
    target.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(1);

    vi.setSystemTime(start + minutes * 60_000);
    visibility.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(2);

    target.dispatchEvent(new Event('online'));
    expect(check).toHaveBeenCalledTimes(2);
    vi.setSystemTime(start + minutes * 60_000 + 60_000);
    target.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(3);

    stop();
    vi.setSystemTime(start + minutes * 120_000);
    target.dispatchEvent(new Event('focus'));
    target.dispatchEvent(new Event('online'));
    visibility.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('keeps periodic checks active while the app is in the tray', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const target = Object.assign(new EventTarget(), { setInterval, clearInterval }) as unknown as Window;
    const visibility = Object.assign(new EventTarget(), { visibilityState: 'hidden' }) as unknown as Document;
    const check = vi.fn(async () => {});
    const stop = scheduleAutoUpdateChecks(check, 30, target, visibility);

    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(1);
    visibility.dispatchEvent(new Event('visibilitychange'));
    expect(check).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(check).toHaveBeenCalledTimes(2);
    stop();
  });

  it('uses a reconnect cooldown and removes every listener on cleanup', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const target = Object.assign(new EventTarget(), { setInterval, clearInterval }) as unknown as Window;
    const visibility = Object.assign(new EventTarget(), { visibilityState: 'visible' }) as unknown as Document;
    const check = vi.fn(async () => {});
    const stop = scheduleAutoUpdateChecks(check, 15, target, visibility);

    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(1);
    target.dispatchEvent(new Event('focus'));
    target.dispatchEvent(new Event('online'));
    expect(check).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    target.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(check).toHaveBeenCalledTimes(3);
    stop();
    target.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(check).toHaveBeenCalledTimes(3);
  });
});
