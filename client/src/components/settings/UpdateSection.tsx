import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Download,
  Key,
  ExternalLink,
  Eye,
  EyeOff,
  AlertCircle,
  AlertTriangle,
  Loader2,
  RefreshCw,
  PackageCheck,
  Bug,
  Network,
  Globe,
  Github,
} from 'lucide-react';
import clsx from 'clsx';

import { useAppStore } from '@/stores/appStore';
import { useShallow } from 'zustand/react/shallow';
import {
  checkAndPrepareDownload,
  openMirrorChyanWebsite,
  cancelDownload,
  MIRRORCHYAN_ERROR_CODES,
  isDebugVersion,
} from '@/services/updateService';
import { createProxySettings } from '@/services/proxyService';
import { resolveI18nText } from '@/services/contentResolver';
import { getInterfaceLangKey } from '@/i18n';
import { isTauri } from '@/utils/paths';
import { InstallErrorAlert, ReleaseNotes, DownloadProgressBar } from '../UpdateInfoCard';
import { startUpdateDownload, applyUpdateAndRestart, updateStatusTranslationKey } from '@/services/silentUpdater';
import { AUTO_UPDATE_INTERVALS, normalizeAutoUpdateInterval } from '@/types/config';
import { SwitchTrack } from '../ui/SwitchTrack';

export function UpdateSection() {
  const { t } = useTranslation();
  const {
    projectInterface,
    interfaceTranslations,
    language,
    mirrorChyanSettings,
    credentialStatus,
    refreshCredentialStatus,
    saveMirrorChyanCdk,
    clearMirrorChyanCdk,
    saveMirrorChyanGithubPat,
    clearMirrorChyanGithubPat,
    setMirrorChyanChannel,
    setMirrorChyanAutoUpdate,
    setMirrorChyanAutoCheckInterval,
    setMirrorChyanCustomMirrors,
    setMirrorChyanCustomMirrorsOnly,
    proxySettings,
    setProxySettings,
    updateInfo,
    updateCheckLoading,
    setUpdateInfo,
    setUpdateCheckLoading,
    downloadStatus,
    downloadProgress,
    downloadError,
    resetDownloadState,
    installStatus,
    installError,
    installFallbackDir,
  } = useAppStore(
    useShallow((state) => ({
      projectInterface: state.projectInterface,
      interfaceTranslations: state.interfaceTranslations,
      language: state.language,
      mirrorChyanSettings: state.mirrorChyanSettings,
      credentialStatus: state.credentialStatus,
      refreshCredentialStatus: state.refreshCredentialStatus,
      saveMirrorChyanCdk: state.saveMirrorChyanCdk,
      clearMirrorChyanCdk: state.clearMirrorChyanCdk,
      saveMirrorChyanGithubPat: state.saveMirrorChyanGithubPat,
      clearMirrorChyanGithubPat: state.clearMirrorChyanGithubPat,
      setMirrorChyanChannel: state.setMirrorChyanChannel,
      setMirrorChyanAutoUpdate: state.setMirrorChyanAutoUpdate,
      setMirrorChyanAutoCheckInterval: state.setMirrorChyanAutoCheckInterval,
      setMirrorChyanCustomMirrors: state.setMirrorChyanCustomMirrors,
      setMirrorChyanCustomMirrorsOnly: state.setMirrorChyanCustomMirrorsOnly,
      proxySettings: state.proxySettings,
      setProxySettings: state.setProxySettings,
      updateInfo: state.updateInfo,
      updateCheckLoading: state.updateCheckLoading,
      setUpdateInfo: state.setUpdateInfo,
      setUpdateCheckLoading: state.setUpdateCheckLoading,
      downloadStatus: state.downloadStatus,
      downloadProgress: state.downloadProgress,
      downloadError: state.downloadError,
      resetDownloadState: state.resetDownloadState,
      installStatus: state.installStatus,
      installError: state.installError,
      installFallbackDir: state.installFallbackDir,
    })),
  );

  const [showCdk, setShowCdk] = useState(false);
  const [showGithubPat, setShowGithubPat] = useState(false);
  const cdkInputRef = useRef<HTMLInputElement>(null);
  const [cdkInput, setCdkInput] = useState('');
  const [githubPatInput, setGithubPatInput] = useState('');
  const [savingCdk, setSavingCdk] = useState(false);
  const [savingGithubPat, setSavingGithubPat] = useState(false);
  const [credentialError, setCredentialError] = useState<string | null>(null);
  const [proxyInput, setProxyInput] = useState(proxySettings?.url || '');
  const [proxyError, setProxyError] = useState(false);
  const [mirrorsInput, setMirrorsInput] = useState(
    (mirrorChyanSettings.customMirrors || []).join('\n'),
  );
  const [mirrorsError, setMirrorsError] = useState<string | null>(null);
  const [checkFailed, setCheckFailed] = useState(false);
  const [, setDebugLog] = useState<string[]>([]);

  const addDebugLog = useCallback((msg: string) => {
    setDebugLog((prev) => [...prev, `[${new Date().toLocaleTimeString()}] ${msg}`]);
  }, []);

  const langKey = getInterfaceLangKey(language);
  const translations = interfaceTranslations[langKey];

  const projectName =
    resolveI18nText(projectInterface?.label, translations) || projectInterface?.name || 'MXU';
  const hasMirrorChyan = !!projectInterface?.mirrorchyan_rid;
  const isDesktop = isTauri();
  const cdkConfigured = credentialStatus?.cdkConfigured ?? mirrorChyanSettings.cdkConfigured ?? false;
  const cdkLast4 = credentialStatus?.cdkLast4 ?? mirrorChyanSettings.cdkLast4;
  const githubPatConfigured =
    credentialStatus?.githubPatConfigured ?? mirrorChyanSettings.githubPatConfigured ?? false;
  const githubPatLast4 = credentialStatus?.githubPatLast4 ?? mirrorChyanSettings.githubPatLast4;
  const credentialStoreUnavailable = credentialStatus ? !credentialStatus.available : false;

  // 从操作系统凭据库读取“是否已配置 / 末四位”；不会读取完整凭据。
  useEffect(() => {
    if (!isDesktop) return;
    void refreshCredentialStatus();
  }, [isDesktop, refreshCredentialStatus, projectInterface?.name]);

  // Mirror酱下载直连；回退 GitHub 后仍可配置代理。
  const isProxyDisabled = useMemo(() => {
    return downloadStatus === 'downloading' && updateInfo?.downloadSource === 'mirrorchyan';
  }, [downloadStatus, updateInfo?.downloadSource]);

  // 判断是否为调试版本（interface 调试版本，或 MXU 自身开发模式）
  const isDebugMode = useMemo(() => {
    return import.meta.env.DEV || isDebugVersion(projectInterface?.version);
  }, [projectInterface?.version]);

  // 处理代理输入框失焦事件
  const handleProxyBlur = useCallback(() => {
    const trimmed = proxyInput.trim();

    if (trimmed === '') {
      setProxySettings(undefined);
      setProxyError(false);
      return;
    }

    const settings = createProxySettings(trimmed);

    if (settings) {
      setProxySettings(settings);
      setProxyInput(settings.url);
      setProxyError(false);
    } else {
      setProxyError(true);
    }
  }, [proxyInput, setProxySettings]);

  // 同步 proxySettings 到 proxyInput
  useEffect(() => {
    if (proxySettings?.url && proxySettings.url !== proxyInput) {
      setProxyInput(proxySettings.url);
    }
  }, [proxySettings]);

  // 同步已保存的自定义镜像站到输入框
  useEffect(() => {
    const joined = (mirrorChyanSettings.customMirrors || []).join('\n');
    setMirrorsInput((prev) => (prev.trim() === joined.trim() ? prev : joined));
  }, [mirrorChyanSettings.customMirrors]);

  // 处理自定义镜像站失焦校验与保存
  const handleMirrorsBlur = useCallback(() => {
    const rawTokens = mirrorsInput
      .split(/[\r\n,;\s]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (rawTokens.length === 0) {
      setMirrorChyanCustomMirrors([]);
      setMirrorsInput('');
      setMirrorsError(null);
      return;
    }
    const valid: string[] = [];
    const invalid: string[] = [];
    for (const token of rawTokens) {
      const normalized = token.replace(/\/+$/, '');
      try {
        const parsed = new URL(normalized);
        if (
          (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
          parsed.hostname &&
          !parsed.search &&
          !parsed.hash
        ) {
          if (!valid.includes(normalized)) valid.push(normalized);
        } else {
          invalid.push(token);
        }
      } catch {
        invalid.push(token);
      }
    }
    if (invalid.length > 0) {
      setMirrorsError(t('extraSettings.customMirrorsInvalid', { url: invalid[0] }));
      return;
    }
    setMirrorChyanCustomMirrors(valid);
    setMirrorsInput(valid.join('\n'));
    setMirrorsError(null);
  }, [mirrorsInput, setMirrorChyanCustomMirrors]);

  // 开始下载
  const startDownload = useCallback((info = useAppStore.getState().updateInfo) => startUpdateDownload(info), []);

  // CDK 首次写入系统凭据库后，沿用原有逻辑尝试切换到 Mirror酱下载。
  const tryMirrorChyanAfterCdkSaved = useCallback(async () => {
    const isDownloadingFromGitHub =
      downloadStatus === 'downloading' && updateInfo?.downloadSource === 'github';
    const isDownloadFailed = downloadStatus === 'failed';
    const hasUpdateButNoUrl = updateInfo?.hasUpdate && !updateInfo?.downloadUrl;
    const isPendingGitHubDownload =
      downloadStatus === 'idle' &&
      updateInfo?.hasUpdate &&
      updateInfo?.downloadUrl &&
      updateInfo?.downloadSource === 'github';
    const noUpdateInfoYet = !updateInfo && downloadStatus === 'idle';

    const shouldTryMirrorChyan =
      projectInterface?.mirrorchyan_rid &&
      (isDownloadingFromGitHub ||
        isDownloadFailed ||
        hasUpdateButNoUrl ||
        isPendingGitHubDownload ||
        noUpdateInfoYet);

    if (!shouldTryMirrorChyan) return;

    if (isDownloadingFromGitHub) {
      addDebugLog('检测到新 CDK，正在停止 GitHub 下载并切换到 Mirror酱...');
      await cancelDownload();
    } else if (isDownloadFailed) {
      addDebugLog('检测到新 CDK，下载之前失败，尝试使用 Mirror酱 重新下载...');
    } else if (isPendingGitHubDownload) {
      addDebugLog('检测到新 CDK，GitHub 下载等待中，切换到 Mirror酱...');
    } else if (noUpdateInfoYet) {
      addDebugLog('检测到新 CDK，尚未获取到更新信息，使用 Mirror酱 检查更新...');
    } else {
      addDebugLog('检测到新 CDK，尝试获取 Mirror酱 下载链接...');
    }

    resetDownloadState();

    setUpdateCheckLoading(true);
    try {
      const result = await checkAndPrepareDownload({
        resourceId: projectInterface!.mirrorchyan_rid!,
        currentVersion: projectInterface!.version || '',
        channel: mirrorChyanSettings.channel,
        userAgent: 'MaaPetit',
        githubUrl: projectInterface!.github,
        proxyUrl: proxySettings?.url,
        projectName: projectInterface!.name,
      });

      if (result) {
        setUpdateInfo(result);
        if (result.hasUpdate && result.downloadUrl && isDownloadingFromGitHub
          && result.versionName === updateInfo?.versionName) {
          await startDownload(result);
        }
      }
    } catch (err) {
      addDebugLog(`切换下载源失败: ${err}`);
    } finally {
      setUpdateCheckLoading(false);
    }
  }, [
    downloadStatus,
    updateInfo,
    projectInterface,
    proxySettings,
    mirrorChyanSettings.channel,
    resetDownloadState,
    setUpdateCheckLoading,
    setUpdateInfo,
    startDownload,
    addDebugLog,
  ]);

  const credentialErrorMessage = useCallback((error: unknown) => {
    return error instanceof Error ? error.message : String(error);
  }, []);

  // 保存新 CDK：完整值只发送给 Rust，由操作系统凭据库接管。
  const handleSaveCdk = useCallback(async () => {
    const value = cdkInput.trim();
    if (!value) return;

    const wasConfigured =
      credentialStatus?.cdkConfigured ?? mirrorChyanSettings.cdkConfigured ?? false;

    setSavingCdk(true);
    setCredentialError(null);
    try {
      await saveMirrorChyanCdk(value);
      setCdkInput('');
      if (!wasConfigured) {
        await tryMirrorChyanAfterCdkSaved();
      }
    } catch (error) {
      setCredentialError(t('mirrorChyan.credentialSaveFailed', { error: credentialErrorMessage(error) }));
    } finally {
      setSavingCdk(false);
    }
  }, [
    cdkInput,
    credentialStatus?.cdkConfigured,
    mirrorChyanSettings.cdkConfigured,
    saveMirrorChyanCdk,
    tryMirrorChyanAfterCdkSaved,
    t,
    credentialErrorMessage,
  ]);

  const handleClearCdk = useCallback(async () => {
    setSavingCdk(true);
    setCredentialError(null);
    try {
      await clearMirrorChyanCdk();
      setCdkInput('');
    } catch (error) {
      setCredentialError(t('mirrorChyan.credentialSaveFailed', { error: credentialErrorMessage(error) }));
    } finally {
      setSavingCdk(false);
    }
  }, [clearMirrorChyanCdk, t, credentialErrorMessage]);

  const handleSaveGithubPat = useCallback(async () => {
    const value = githubPatInput.trim();
    if (!value) return;

    setSavingGithubPat(true);
    setCredentialError(null);
    try {
      await saveMirrorChyanGithubPat(value);
      setGithubPatInput('');
    } catch (error) {
      setCredentialError(t('mirrorChyan.credentialSaveFailed', { error: credentialErrorMessage(error) }));
    } finally {
      setSavingGithubPat(false);
    }
  }, [githubPatInput, saveMirrorChyanGithubPat, t, credentialErrorMessage]);

  const handleClearGithubPat = useCallback(async () => {
    setSavingGithubPat(true);
    setCredentialError(null);
    try {
      await clearMirrorChyanGithubPat();
      setGithubPatInput('');
    } catch (error) {
      setCredentialError(t('mirrorChyan.credentialSaveFailed', { error: credentialErrorMessage(error) }));
    } finally {
      setSavingGithubPat(false);
    }
  }, [clearMirrorChyanGithubPat, t, credentialErrorMessage]);

  const handleInstallNow = () => { void applyUpdateAndRestart(); };

  // 慢速下载引导：本身已在更新分区内，把 CDK 输入框滚进视野即可，不抢焦点
  const handleScrollToCdkInput = useCallback(() => {
    cdkInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, []);

  // 获取错误码对应的翻译文本
  const errorText = useMemo(() => {
    if (!updateInfo?.errorCode) return null;
    const code = updateInfo.errorCode;

    if (code < 0) {
      return t('mirrorChyan.errors.negative');
    }

    const knownCodes = [1001, 7001, 7002, 7003, 7004, 7005, 8001, 8002, 8003, 8004, 1];
    if (knownCodes.includes(code)) {
      return t(`mirrorChyan.errors.${code}`);
    }

    return t('mirrorChyan.errors.unknown', {
      code,
      message: updateInfo.errorMessage || '',
    });
  }, [updateInfo?.errorCode, updateInfo?.errorMessage, t]);

  // 判断是否为 CDK 相关错误
  const isCdkError = useMemo(() => {
    if (!updateInfo?.errorCode) return false;
    const cdkErrorCodes: number[] = [
      MIRRORCHYAN_ERROR_CODES.KEY_EXPIRED,
      MIRRORCHYAN_ERROR_CODES.KEY_INVALID,
      MIRRORCHYAN_ERROR_CODES.RESOURCE_QUOTA_EXHAUSTED,
      MIRRORCHYAN_ERROR_CODES.KEY_MISMATCHED,
      MIRRORCHYAN_ERROR_CODES.KEY_BLOCKED,
    ];
    return cdkErrorCodes.includes(updateInfo.errorCode);
  }, [updateInfo?.errorCode]);

  const githubErrorText = useMemo(() => {
    const code = updateInfo?.githubError?.code;
    if (code === 'rate_limited') return t('mirrorChyan.githubRateLimited');
    if (code === 'unauthorized') return t('mirrorChyan.githubTokenInvalid');
    return null;
  }, [updateInfo?.githubError?.code, t]);

  // 检查更新
  const handleCheckUpdate = async () => {
    if (!(projectInterface?.mirrorchyan_rid || projectInterface?.github) || !projectInterface?.version) {
      addDebugLog('未配置更新来源或 version，无法检查更新');
      return;
    }

    if (import.meta.env.DEV) {
      addDebugLog('MXU 开发模式，跳过检查更新');
      return;
    }

    setCheckFailed(false);
    setUpdateCheckLoading(true);
    addDebugLog(`开始检查更新... (频道: ${mirrorChyanSettings.channel})`);

    try {
      const result = await checkAndPrepareDownload({
        resourceId: projectInterface.mirrorchyan_rid || '',
        currentVersion: projectInterface.version,
        channel: mirrorChyanSettings.channel,
        userAgent: 'MaaPetit',
        githubUrl: projectInterface.github,
        proxyUrl: proxySettings?.url,
        projectName: projectInterface.name,
      });

      if (result) {
        setUpdateInfo(result);
        if (result.hasUpdate) {
          addDebugLog(`发现新版本: ${result.versionName}`);
          if (result.downloadUrl) {
            addDebugLog(
              `下载来源: ${result.downloadSource === 'github' ? 'GitHub' : 'Mirror酱 CDN'}`,
            );
          } else {
            addDebugLog('无可用下载链接');
          }
        } else if (
          result.githubError?.code === 'rate_limited' ||
          result.githubError?.code === 'unauthorized'
        ) {
          addDebugLog(`GitHub 更新检查失败: ${result.githubError.code}`);
        } else {
          addDebugLog(`当前已是最新版本: ${result.versionName}`);
        }
      } else {
        addDebugLog('检查更新失败');
        setCheckFailed(true);
      }
    } catch (err) {
      addDebugLog(`检查更新出错: ${err}`);
      setCheckFailed(true);
    } finally {
      setUpdateCheckLoading(false);
    }
  };

  if (!(projectInterface?.mirrorchyan_rid || projectInterface?.github)) {
    return null;
  }

  return (
    <section id="section-update" className="space-y-4 scroll-mt-4">
      <h2 className="text-sm font-semibold text-text-primary uppercase tracking-wider flex items-center gap-2">
        <Download className="w-4 h-4" />
        {t('mirrorChyan.title')}
      </h2>

      <div className="bg-bg-secondary rounded-xl p-4 border border-border space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-border">
          {/* 将隐藏复选框定位在标签内，避免聚焦时滚动设置页外层。 */}
          <label className="relative flex items-center gap-3 cursor-pointer">
            <input type="checkbox" role="switch" className="peer sr-only" checked={mirrorChyanSettings.autoUpdate === true}
              onChange={event => setMirrorChyanAutoUpdate(event.target.checked)} aria-label={t('silentUpdate.autoUpdate')} />
            <SwitchTrack checked={mirrorChyanSettings.autoUpdate === true} />
            <span><span className="block text-sm font-medium text-text-primary">{t('silentUpdate.autoUpdate')}</span>
              <span className="block text-xs text-text-muted mt-1">{t('silentUpdate.autoUpdateHint')}</span></span>
          </label>
          <label className="flex items-center gap-2 text-xs text-text-secondary">{t('silentUpdate.interval')}
            <select value={normalizeAutoUpdateInterval(mirrorChyanSettings.autoCheckIntervalMinutes)}
              onChange={event => setMirrorChyanAutoCheckInterval(Number(event.target.value))}
              className="bg-bg-tertiary border border-border rounded-lg px-2 py-2 text-text-primary disabled:opacity-50">
              {AUTO_UPDATE_INTERVALS.map(minutes => <option key={minutes} value={minutes}>{t('silentUpdate.minutes', { count: minutes })}</option>)}
            </select>
          </label>
        </div>
        <p className="text-xs text-text-secondary" role="status">
          {t(updateStatusTranslationKey(installStatus, downloadStatus, updateInfo), {
            version: updateInfo?.versionName ?? '',
            percent: Math.round(downloadProgress?.progress ?? 0),
          })}
        </p>
        {installStatus === 'failed' && installError && (
          <InstallErrorAlert
            error={installError}
            fallbackDir={installFallbackDir}
            onRedownload={() => {
              resetDownloadState();
              void startDownload();
            }}
          />
        )}
        {/* 凭据存储错误：不可用时明确报错，绝不回退到配置文件明文/弱加密 */}
        {credentialError && (
          <div className="flex items-start gap-2 text-xs text-error">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{credentialError}</span>
          </div>
        )}
        {credentialStoreUnavailable && (
          <div className="flex items-start gap-2 text-xs text-error">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>
              {t('mirrorChyan.credentialStoreUnavailable', {
                error: credentialStatus?.error || t('common.error'),
              })}
            </span>
          </div>
        )}
        {credentialStatus?.legacyPending && (
          <div className="flex items-start gap-2 text-xs text-warning">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{t('mirrorChyan.credentialLegacyPending')}</span>
          </div>
        )}

        {/* 调试模式提示 */}
        {isDebugMode ? (
          <div className="flex items-center gap-3 py-2 text-text-muted">
            <Bug className="w-5 h-5 text-warning" />
            <span className="text-sm">{t('mirrorChyan.debugModeNotice')}</span>
          </div>
        ) : (
          <>
            {/* 更新频道 */}
            {hasMirrorChyan && (
              <>
                <div>
                  <div className="flex items-center gap-3 mb-3">
                    <Download className="w-5 h-5 text-accent" />
                    <span className="font-medium text-text-primary">{t('mirrorChyan.channel')}</span>
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={() => setMirrorChyanChannel('stable')}
                      className={clsx(
                        'flex-1 px-4 py-2.5 rounded-lg text-sm font-medium transition-colors',
                        mirrorChyanSettings.channel === 'stable'
                          ? 'bg-accent text-on-accent'
                          : 'bg-bg-tertiary text-text-secondary hover:bg-bg-hover',
                      )}
                    >
                      {t('mirrorChyan.channelStable')}
                    </button>
                    <button
                      onClick={() => setMirrorChyanChannel('beta')}
                      className={clsx(
                        'flex-1 px-4 py-2.5 rounded-lg text-sm font-medium transition-colors',
                        mirrorChyanSettings.channel === 'beta'
                          ? 'bg-accent text-on-accent'
                          : 'bg-bg-tertiary text-text-secondary hover:bg-bg-hover',
                      )}
                    >
                      {t('mirrorChyan.channelBeta')}
                    </button>
                  </div>
                </div>

                {/* CDK 输入 */}
                <div className="pt-4 border-t border-border">
                  <div className="flex items-center gap-3 mb-3">
                    <Key className="w-5 h-5 text-accent" />
                    <span className="font-medium text-text-primary">{t('mirrorChyan.cdk')}</span>
                    <button
                      onClick={() => openMirrorChyanWebsite('maapetit_settings')}
                      className="ml-auto text-xs text-accent hover:underline flex items-center gap-1"
                    >
                      {t('mirrorChyan.getCdk')}
                      <ExternalLink className="w-3 h-3" />
                    </button>
                  </div>
                  {isDesktop ? (
                    <>
                      <div className="relative">
                        <input
                          ref={cdkInputRef}
                          type={showCdk ? 'text' : 'password'}
                          value={cdkInput}
                          onChange={(e) => setCdkInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void handleSaveCdk();
                          }}
                          placeholder={t('mirrorChyan.cdkPlaceholder')}
                          autoComplete="off"
                          spellCheck={false}
                          className="w-full px-3 py-2.5 pr-10 rounded-lg bg-bg-tertiary border border-border text-sm text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-accent/50"
                        />
                        <button
                          onClick={() => setShowCdk(!showCdk)}
                          className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 text-text-muted hover:text-text-secondary transition-colors"
                        >
                          {showCdk ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                        </button>
                      </div>
                      <div className="mt-2 flex items-center gap-2">
                        <button
                          onClick={() => void handleSaveCdk()}
                          disabled={!cdkInput.trim() || savingCdk}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-accent text-on-accent disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          {savingCdk && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                          {t('common.save')}
                        </button>
                        {cdkConfigured && (
                          <button
                            onClick={() => void handleClearCdk()}
                            disabled={savingCdk}
                            className="px-3 py-1.5 rounded-lg text-xs font-medium bg-bg-tertiary text-text-secondary hover:bg-bg-hover disabled:opacity-50"
                          >
                            {t('common.delete')}
                          </button>
                        )}
                        <span className="ml-auto text-xs text-text-muted">
                          {cdkConfigured
                            ? cdkLast4
                              ? t('mirrorChyan.cdkSaved', { last4: cdkLast4 })
                              : t('mirrorChyan.credentialConfigured')
                            : t('mirrorChyan.credentialNotConfigured')}
                        </span>
                      </div>
                    </>
                  ) : (
                    <p className="text-xs text-text-muted">
                      {t('mirrorChyan.credentialDesktopOnly')}
                    </p>
                  )}
                  <div className="mt-3 text-xs text-text-muted leading-relaxed">
                    <p>
                      <button
                        onClick={() => openMirrorChyanWebsite('maapetit_settings_hint')}
                        className="text-accent hover:underline"
                      >
                        {t('mirrorChyan.serviceName')}
                      </button>
                      {t('mirrorChyan.cdkHintAfterLink', { projectName })}
                    </p>
                  </div>
                </div>

              </>
            )}

            {/* GitHub Token 输入（GitHub 免费线路限流时可提升配额） */}
            <div className="pt-4 border-t border-border">
              <div className="flex items-center gap-3 mb-3">
                <Github className="w-5 h-5 text-accent" />
                <span className="font-medium text-text-primary">{t('mirrorChyan.githubToken')}</span>
              </div>
              {isDesktop ? (
                <>
                  <div className="relative">
                    <input
                      type={showGithubPat ? 'text' : 'password'}
                      value={githubPatInput}
                      onChange={(e) => setGithubPatInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleSaveGithubPat();
                      }}
                      placeholder={t('mirrorChyan.githubTokenPlaceholder')}
                      autoComplete="off"
                      spellCheck={false}
                      className="w-full px-3 py-2.5 pr-10 rounded-lg bg-bg-tertiary border border-border text-sm text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-accent/50"
                    />
                    <button
                      onClick={() => setShowGithubPat(!showGithubPat)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 text-text-muted hover:text-text-secondary transition-colors"
                    >
                      {showGithubPat ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                  <div className="mt-2 flex items-center gap-2">
                    <button
                      onClick={() => void handleSaveGithubPat()}
                      disabled={!githubPatInput.trim() || savingGithubPat}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-accent text-on-accent disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {savingGithubPat && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      {t('common.save')}
                    </button>
                    {githubPatConfigured && (
                      <button
                        onClick={() => void handleClearGithubPat()}
                        disabled={savingGithubPat}
                        className="px-3 py-1.5 rounded-lg text-xs font-medium bg-bg-tertiary text-text-secondary hover:bg-bg-hover disabled:opacity-50"
                      >
                        {t('common.delete')}
                      </button>
                    )}
                    <span className="ml-auto text-xs text-text-muted">
                      {githubPatConfigured
                        ? githubPatLast4
                          ? t('mirrorChyan.githubTokenSaved', { last4: githubPatLast4 })
                          : t('mirrorChyan.credentialConfigured')
                        : t('mirrorChyan.credentialNotConfigured')}
                    </span>
                  </div>
                </>
              ) : (
                <p className="text-xs text-text-muted">{t('mirrorChyan.credentialDesktopOnly')}</p>
              )}
              <div className="mt-3 text-xs text-text-muted leading-relaxed space-y-1">
                <p>{t('mirrorChyan.githubTokenHint')}</p>
              </div>
            </div>

            {/* 代理设置 */}
            {!isProxyDisabled && (
              <div className="pt-4 border-t border-border">
                <div className="flex items-center gap-3 mb-3">
                  <Network className="w-5 h-5 text-accent" />
                  <span className="font-medium text-text-primary">{t('proxy.title')}</span>
                </div>
                <div className="relative">
                  <input
                    type="text"
                    value={proxyInput}
                    onChange={(e) => {
                      setProxyInput(e.target.value);
                      setProxyError(false);
                    }}
                    onBlur={handleProxyBlur}
                    placeholder={t('proxy.urlPlaceholder')}
                    className={clsx(
                      'w-full px-3 py-2.5 rounded-lg bg-bg-tertiary border text-sm text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-accent/50',
                      proxyError ? 'border-error' : 'border-border',
                    )}
                  />
                </div>
                {proxyError && (
                  <p className="mt-2 text-xs text-error flex items-center gap-1">
                    <AlertCircle className="w-3 h-3" />
                    {t('proxy.invalid')}
                  </p>
                )}
                <div className="mt-3 text-xs text-text-muted leading-relaxed space-y-1">
                  <p>{t('proxy.urlHint')}</p>
                </div>
              </div>
            )}

            {/* 自定义 GitHub 镜像加速（持久化在用户配置，更新不被覆盖） */}
            {!isProxyDisabled && (
              <div className="pt-4 border-t border-border">
                <div className="flex items-center gap-3 mb-3">
                  <Globe className="w-5 h-5 text-accent" />
                  <span className="font-medium text-text-primary">
                    {t('extraSettings.customMirrorsTitle')}
                  </span>
                  {(mirrorChyanSettings.customMirrors?.length ?? 0) > 0 && (
                    <span className="ml-auto text-xs text-accent">
                      {t('extraSettings.customMirrorsCount', {
                        count: mirrorChyanSettings.customMirrors!.length,
                      })}
                    </span>
                  )}
                </div>
                <textarea
                  rows={2}
                  value={mirrorsInput}
                  onChange={(e) => {
                    setMirrorsInput(e.target.value);
                    setMirrorsError(null);
                  }}
                  onBlur={handleMirrorsBlur}
                  placeholder={t('extraSettings.customMirrorsPlaceholder')}
                  className={clsx(
                    'w-full px-3 py-2 rounded-lg bg-bg-tertiary border text-sm font-mono text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-accent/50 resize-y',
                    mirrorsError ? 'border-error' : 'border-border',
                  )}
                />
                {mirrorsError && (
                  <p className="mt-2 text-xs text-error flex items-center gap-1">
                    <AlertCircle className="w-3 h-3 shrink-0" />
                    <span>{mirrorsError}</span>
                  </p>
                )}
                <label className="relative mt-3 flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-border bg-bg-tertiary/60 px-3 py-2">
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-text-primary">
                      {t('extraSettings.customMirrorsOnly')}
                    </div>
                    <p className="mt-0.5 text-[11px] text-text-muted leading-relaxed">
                      {t('extraSettings.customMirrorsOnlyHint')}
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    role="switch"
                    className="peer sr-only"
                    checked={!!mirrorChyanSettings.customMirrorsOnly}
                    onChange={(e) => setMirrorChyanCustomMirrorsOnly(e.target.checked)}
                  />
                  <SwitchTrack checked={!!mirrorChyanSettings.customMirrorsOnly} />
                </label>
                {mirrorChyanSettings.customMirrorsOnly &&
                  (mirrorChyanSettings.customMirrors?.length ?? 0) === 0 && (
                    <p className="mt-1.5 text-xs text-warning flex items-center gap-1">
                      <AlertTriangle className="w-3 h-3 shrink-0" />
                      <span>{t('extraSettings.customMirrorsEmptyWarn')}</span>
                    </p>
                  )}
                <div className="mt-2.5 text-xs text-text-muted leading-relaxed">
                  <p>{t('extraSettings.customMirrorsHint')}</p>
                </div>
              </div>
            )}

            {/* 检查更新按钮 */}
            <div className="pt-4 border-t border-border space-y-4">
              {downloadStatus === 'downloading' ? (
                <div className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg text-sm font-medium bg-bg-tertiary text-text-muted">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  {t('mirrorChyan.downloading')}
                </div>
              ) : downloadStatus === 'completed' && installStatus === 'idle' ? (
                <button
                  onClick={handleInstallNow}
                  className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg text-sm font-medium bg-accent text-on-accent hover:bg-accent-hover transition-colors"
                >
                  <PackageCheck className="w-4 h-4" />
                  {t('mirrorChyan.installNow')}
                </button>
              ) : (
                <button
                  onClick={handleCheckUpdate}
                  disabled={updateCheckLoading}
                  className={clsx(
                    'w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg text-sm font-medium transition-colors',
                    updateCheckLoading
                      ? 'bg-bg-tertiary text-text-muted cursor-not-allowed'
                      : 'bg-accent text-on-accent hover:bg-accent-hover',
                  )}
                >
                  {updateCheckLoading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      {t('mirrorChyan.checking')}
                    </>
                  ) : (
                    <>
                      <RefreshCw className="w-4 h-4" />
                      {t('mirrorChyan.checkUpdate')}
                    </>
                  )}
                </button>
              )}

              {/* 更新状态显示 */}
              {!updateCheckLoading && updateInfo && !updateInfo.hasUpdate && !updateInfo.errorCode && !githubErrorText && (
                <p className="text-xs text-center text-text-muted">
                  {t('mirrorChyan.upToDate', { version: updateInfo.versionName })}
                </p>
              )}

              {/* 网络异常导致检查失败 */}
              {checkFailed && !updateCheckLoading && (
                <div className="flex items-start gap-2 p-3 rounded-lg text-sm bg-error/10 text-error border border-error/30">
                  <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                  <div className="space-y-1">
                    <p>{t('mirrorChyan.checkFailed')}</p>
                    <p className="text-xs opacity-80">{t('mirrorChyan.checkFailedHint')}</p>
                  </div>
                </div>
              )}

              {/* 有更新时显示更新内容和下载进度 */}
              {updateInfo?.hasUpdate && (
                <div className="space-y-4 p-4 bg-bg-tertiary rounded-lg border border-border">
                  {/* 新版本标题 */}
                  <div className="flex items-center gap-2">
                    <Download className="w-4 h-4 text-accent" />
                    <span className="text-sm font-medium text-text-primary">
                      {t('mirrorChyan.newVersion')}
                    </span>
                    <span className="font-mono text-sm text-accent font-semibold">
                      {updateInfo.versionName}
                    </span>
                    {updateInfo.channel && updateInfo.channel !== 'stable' && (
                      <span className="px-1.5 py-0.5 bg-warning/20 text-warning text-xs rounded-lg font-medium">
                        {updateInfo.channel}
                      </span>
                    )}
                  </div>

                  {/* 更新日志 */}
                  {updateInfo.releaseNote && (
                    <ReleaseNotes
                      releaseNote={updateInfo.releaseNote}
                      collapsibleTitle
                      maxHeightClass="max-h-32"
                      bgClass="bg-bg-secondary"
                      textSizeClass="text-xs"
                    />
                  )}

                  {/* API 错误提示 */}
                  {updateInfo.errorCode && errorText && (
                    <div
                      className={clsx(
                        'flex items-start gap-2 p-2 rounded-lg text-xs',
                        isCdkError ? 'bg-warning/10 text-warning' : 'bg-error/10 text-error',
                      )}
                    >
                      <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                      <span>{errorText}</span>
                    </div>
                  )}

                  {/* 没有下载链接的提示 */}
                  {!updateInfo.downloadUrl && !updateInfo.errorCode && downloadStatus !== 'completed' && (
                    <div
                      className={clsx(
                        'flex items-start gap-2 text-xs',
                        updateInfo.githubError?.code === 'rate_limited' ||
                          updateInfo.githubError?.code === 'unauthorized'
                          ? 'text-warning'
                          : 'text-text-muted',
                      )}
                    >
                      <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                      <span>
                        {updateInfo.githubError?.code === 'rate_limited'
                          ? t('mirrorChyan.githubRateLimited')
                          : updateInfo.githubError?.code === 'unauthorized'
                            ? t('mirrorChyan.githubTokenInvalid')
                            : t('mirrorChyan.noDownloadUrl')}
                      </span>
                    </div>
                  )}

                  {/* 更新包操作与进度 */}
                  {(updateInfo.downloadUrl || downloadStatus === 'completed') && (
                    <DownloadProgressBar
                      downloadStatus={downloadStatus}
                      downloadProgress={downloadProgress}
                      downloadError={downloadError}
                      fileSize={updateInfo.fileSize}
                      downloadSource={updateInfo.downloadSource}
                      onDownloadClick={updateCheckLoading ? undefined : () => void startDownload()}
                      onInstallClick={handleInstallNow}
                      showActions={installStatus !== 'failed'}
                      onRetryClick={() => {
                        resetDownloadState();
                        startDownload();
                      }}
                      progressBgClass="bg-bg-secondary"
                      onSlowDownloadHintClick={handleScrollToCdkInput}
                    />
                  )}
                </div>
              )}

              {/* 只有错误没有更新时显示错误 */}
              {updateInfo && !updateInfo.hasUpdate && updateInfo.errorCode && errorText && (
                <div
                  className={clsx(
                    'flex items-start gap-2 p-3 rounded-lg text-sm',
                    isCdkError
                      ? 'bg-warning/10 text-warning border border-warning/30'
                      : 'bg-error/10 text-error border border-error/30',
                  )}
                >
                  <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
                  <div className="space-y-1">
                    <p>{errorText}</p>
                    {isCdkError && <p className="text-xs opacity-80">{t('mirrorChyan.cdkHint')}</p>}
                  </div>
                </div>
              )}

              {/* 没有更新、但 GitHub 检查本身失败（限流/Token 无效） */}
              {updateInfo && !updateInfo.hasUpdate && githubErrorText && (
                <div className="flex items-start gap-2 p-3 rounded-lg text-sm bg-warning/10 text-warning border border-warning/30">
                  <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
                  <div className="space-y-1">
                    <p>{githubErrorText}</p>
                    <p className="text-xs opacity-80">{t('mirrorChyan.checkFailedHint')}</p>
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
