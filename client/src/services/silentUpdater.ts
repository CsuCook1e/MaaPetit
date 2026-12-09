import { invoke } from '@tauri-apps/api/core';
import semver from 'semver';
import { toast } from 'sonner';
import i18n from '@/i18n';
import { useAppStore } from '@/stores/appStore';
import type { DownloadStatus, InstallStatus, UpdateInfo } from '@/stores/types';
import { normalizeAutoUpdateInterval } from '@/types/config';
import { isTauri } from '@/utils/paths';
import { dailyWindowReserved, explorationOwnsWindow } from './explorationService';
import { fishingBusy } from './fishingService';
import { proxySettingsForUpdateDownload } from './proxyService';
import {
  checkAndPrepareDownload,
  clearPendingUpdateInfo,
  downloadUpdate,
  FallbackUpdateError,
  getUpdateSavePath,
  installUpdate,
  isActionableGitHubError,
  isDebugVersion,
  isExecutableInstaller,
  restartApp,
  savePendingUpdateInfo,
  saveUpdateCompleteInfo,
} from './updateService';

let applying = false;
let lastBackgroundCheck = Number.NEGATIVE_INFINITY;
let downloadId = 0;

export function hasActionableUpdateAttention(updateInfo?: UpdateInfo | null): boolean {
  return Boolean(
    updateInfo?.errorCode
    || isActionableGitHubError(updateInfo?.githubError)
    || (updateInfo?.hasUpdate && !updateInfo.downloadUrl),
  );
}

export function updateStatusTranslationKey(
  installStatus: InstallStatus,
  downloadStatus: DownloadStatus,
  updateInfo: UpdateInfo | null,
): string {
  if (installStatus === 'installing') return 'silentUpdate.applying';
  if (installStatus === 'completed') return 'silentUpdate.installComplete';
  if (installStatus === 'failed') return 'silentUpdate.installFailed';
  if (downloadStatus === 'completed') return 'silentUpdate.ready';
  if (downloadStatus === 'downloading') return 'silentUpdate.downloading';
  if (downloadStatus === 'failed') return 'mirrorChyan.downloadFailed';
  if (hasActionableUpdateAttention(updateInfo)) {
    return 'silentUpdate.attention';
  }
  return updateInfo?.hasUpdate ? 'silentUpdate.available' : 'silentUpdate.listening';
}

/** One transport/controller shared by startup, the title bar and settings. */
export async function startUpdateDownload(info: UpdateInfo | null = useAppStore.getState().updateInfo): Promise<void> {
  const state = useAppStore.getState();
  if (
    !isTauri()
    || !info?.downloadUrl
    || state.downloadStatus === 'downloading'
    || state.downloadStatus === 'completed'
    || ['installing', 'completed'].includes(state.installStatus)
  ) {
    return;
  }
  state.setInstallFallbackDir(null);
  const id = ++downloadId;
  state.setInstallError(null);
  state.setInstallStatus('idle');
  state.setDownloadError(null);
  state.setDownloadStatus('downloading');
  state.setDownloadProgress({ downloadedSize: 0, totalSize: info.fileSize || 0, speed: 0, progress: 0 });
  try {
    const savePath = await getUpdateSavePath(info.filename);
    if (id !== downloadId || useAppStore.getState().downloadStatus !== 'downloading') {
      return;
    }
    state.setDownloadSavePath(savePath);
    const result = await downloadUpdate({ url: info.downloadUrl, savePath, totalSize: info.fileSize,
      sha256: info.sha256, proxySettings: proxySettingsForUpdateDownload(info.downloadSource, state.proxySettings),
      onProgress: progress => useAppStore.getState().setDownloadProgress(progress) });
    if (id !== downloadId || useAppStore.getState().downloadStatus !== 'downloading') {
      return;
    }
    if (!result.success) {
      state.setDownloadError(result.error || null);
      state.setDownloadStatus(useAppStore.getState().downloadStatus === 'idle' ? 'idle' : 'failed');
      return;
    }
    state.setDownloadSavePath(result.actualSavePath);
    savePendingUpdateInfo({ versionName: info.versionName, releaseNote: info.releaseNote, channel: info.channel,
      downloadSavePath: result.actualSavePath, fileSize: info.fileSize, updateType: info.updateType,
      downloadSource: info.downloadSource, fullPackage: info.fullPackage, timestamp: Date.now() });
    state.setDownloadStatus('completed');
  } catch (error) {
    if (id !== downloadId || useAppStore.getState().downloadStatus !== 'downloading') {
      return;
    }
    state.setDownloadError(error instanceof Error ? error.message : String(error));
    state.setDownloadStatus('failed');
  }
}

export async function checkForSilentUpdate(manual = false): Promise<void> {
  const state = useAppStore.getState(), project = state.projectInterface;
  if (
    !isTauri()
    || import.meta.env.DEV
    || isDebugVersion(project?.version)
    || !project?.version
    || !(project.github || project.mirrorchyan_rid)
    || state.updateCheckLoading
    || ['downloading', 'completed'].includes(state.downloadStatus)
    || ['installing', 'completed'].includes(state.installStatus)
  ) {
    return;
  }
  if (!manual && Date.now() - lastBackgroundCheck < 60_000) {
    return;
  }
  const { channel } = state.mirrorChyanSettings;
  lastBackgroundCheck = Date.now();
  state.setUpdateCheckLoading(true);
  try {
    const result = await checkAndPrepareDownload({
      resourceId: project.mirrorchyan_rid || '',
      currentVersion: project.version,
      channel,
      userAgent: 'MaaPetit',
      githubUrl: project.github,
      proxyUrl: state.proxySettings?.url,
      projectName: project.name,
    });
    const current = useAppStore.getState();
    if (
      !result
      || current.mirrorChyanSettings.channel !== channel
      || ['downloading', 'completed'].includes(current.downloadStatus)
      || applying
    ) {
      return;
    }
    current.setUpdateInfo(result);
    if (
      !manual
      && channel === 'beta'
      && current.mirrorChyanSettings.autoUpdate === true
      && result.hasUpdate
      && result.downloadUrl
      && semver.prerelease(result.versionName)
      && !isDebugVersion(result.versionName)
    ) {
      await startUpdateDownload(result);
    }
  } catch { /* background failures are visible in settings, never as an unsolicited popup */ }
  finally {
    state.setUpdateCheckLoading(false);
  }
}

/** User-triggered retry intentionally bypasses the background reconnect cooldown. */
export function checkForUpdateNow(): Promise<void> {
  return checkForSilentUpdate(true);
}

export async function applyUpdateAndRestart(): Promise<void> {
  const state = useAppStore.getState();
  if (
    applying
    || !isTauri()
    || state.downloadStatus !== 'completed'
    || !['idle', 'failed'].includes(state.installStatus)
    || !state.updateInfo
    || !state.downloadSavePath
    || !state.basePath
  ) {
    return;
  }
  if (state.instances.some(instance => instance.isRunning)
    || dailyWindowReserved() || explorationOwnsWindow() || fishingBusy()) {
    toast.warning(i18n.t('silentUpdate.busy'));
    return;
  }
  applying = true;
  let reserved = false;
  try {
    reserved = await invoke<boolean>('begin_update_install');
    if (!reserved) {
      toast.warning(i18n.t('silentUpdate.busy'));
      return;
    }
    state.setInstallError(null);
    state.setInstallStatus('installing');
    state.setShowUpdateDialog(false);
    state.setInstallFallbackDir(null);
    const info = state.updateInfo;
    const success = await installUpdate({
      zipPath: state.downloadSavePath,
      targetDir: state.basePath,
      newVersion: info.versionName,
      projectName: state.projectInterface?.name,
      fullPackage: info.fullPackage,
      updateType: info.updateType,
    });
    if (!success) throw new Error(i18n.t('mirrorChyan.installFailed'));
    const external = isExecutableInstaller(state.downloadSavePath);
    saveUpdateCompleteInfo({
      previousVersion: state.projectInterface?.version || '',
      newVersion: info.versionName,
      releaseNote: info.releaseNote,
      channel: info.channel,
      timestamp: Date.now(),
      requireVersionCheck: external,
    });
    clearPendingUpdateInfo();
    state.setInstallStatus('completed');
    if (external) {
      toast.info(i18n.t('mirrorChyan.installerOpened'));
      state.resetDownloadState();
      state.setInstallStatus('idle');
    } else {
      await restartApp({ afterUpdate: true });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    state.setInstallError(message);
    state.setInstallStatus('failed');
    toast.error(message);
    state.setInstallFallbackDir(error instanceof FallbackUpdateError ? error.fallbackDir : null);
  } finally {
    if (reserved) await invoke('end_update_install').catch(() => {});
    applying = false;
  }
}

/** Focus/visibility respect the configured period; reconnect may retry after one minute. */
export function scheduleAutoUpdateChecks(check: () => Promise<void>, minutes: number,
  target: Window = window, visibility: Document = document, clock = () => Date.now()): () => void {
  let last = Number.NEGATIVE_INFINITY, pending = false, disposed = false;
  const intervalMs = normalizeAutoUpdateInterval(minutes) * 60_000;
  const run = async () => {
    if (disposed || pending || clock() - last < 60_000) {
      return;
    }
    pending = true;
    last = clock();
    try {
      await check();
    } catch { /* a later wake can retry */ }
    finally {
      pending = false;
    }
  };
  const timer = target.setInterval(() => {
    void run();
  }, intervalMs);
  const wake = () => {
    if (visibility.visibilityState !== 'hidden' && clock() - last >= intervalMs) {
      void run();
    }
  };
  const reconnect = () => {
    void run();
  };
  target.addEventListener('focus', wake);
  target.addEventListener('online', reconnect);
  visibility.addEventListener('visibilitychange', wake);
  void run();
  return () => {
    disposed = true;
    target.clearInterval(timer);
    target.removeEventListener('focus', wake);
    target.removeEventListener('online', reconnect);
    visibility.removeEventListener('visibilitychange', wake);
  };
}
