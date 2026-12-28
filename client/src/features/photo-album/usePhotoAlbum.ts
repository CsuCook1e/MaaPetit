import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useAppStore } from '@/stores/appStore';
import { isTauri } from '@/utils/paths';
import { panoramaDirectory } from '@/utils/screenshotFolder';
import {
  formatPhotoDateOnly,
  maskUidInPath,
  sortPhotoEntries,
  type PhotoAlbumEntry,
  type PhotoExportQuality,
} from '@/utils/photoAlbum';
import {
  autoDetectGameDir,
  checkAlbumDestination,
  checkDirectoryAuthorization,
  exportLocalPhotos,
  getDefaultExportDir,
  loadSavedPhotoAlbumPrefs,
  openExportDirectory,
  pickAlbumDirectory,
  scanPanoramaAlbum,
  scanScreenshotAlbum,
  type PhotoAlbumFolder,
  type PhotoAlbumSource,
  savePhotoAlbumPref,
  scanLocalPhotoAlbum,
  type PhotoAlbumAccount,
  type PhotoAlbumExportResult,
} from '@/services/photoAlbumService';

const SLOT_EXPORT_DIR = 'album:export';
const SLOT_GAME_DIR = 'album:game';
const SLOT_CUSTOM_FISHING = 'album:custom:fishing';
const SLOT_CUSTOM_FEAST = 'album:custom:feast';
import { getScreenshotFolders, protectedScreenshotDirs, type ScreenshotFolder } from '@/services/screenshotAlbum';
import { usePhotoThumbCache } from './usePhotoThumbCache';

export interface ExportProgressState {
  done: number;
  total: number;
  currentName: string;
}

interface AlbumExport {
  controller: AbortController;
  running: boolean;
}

function collectConfiguredGameHints(): string[] {
  const hints: string[] = [];
  const state = useAppStore.getState();
  const seen = new Set<string>();
  const push = (value: unknown) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed && !seen.has(trimmed.toLowerCase())) {
      seen.add(trimmed.toLowerCase());
      hints.push(trimmed);
    }
  };

  for (const inst of state.instances ?? []) {
    if (inst.savedDevice?.connectedProgramPath) {
      push(inst.savedDevice.connectedProgramPath);
    }
    for (const task of inst.selectedTasks ?? []) {
      for (const opt of Object.values(task.optionValues ?? {})) {
        if (opt && opt.type === 'input' && opt.values) {
          for (const val of Object.values(opt.values)) {
            if (typeof val === 'string' && /petitplanet|launcher\.exe/i.test(val)) {
              push(val);
            }
          }
        }
      }
    }
  }
  for (const opt of Object.values(state.globalOptionValues ?? {})) {
    if (opt && opt.type === 'input' && opt.values) {
      for (const val of Object.values(opt.values)) {
        if (typeof val === 'string' && /petitplanet|launcher\.exe/i.test(val)) {
          push(val);
        }
      }
    }
  }
  return hints;
}

export function usePhotoAlbum(open: boolean) {
  const { t } = useTranslation();
  const tauriRuntime = isTauri();
  const instanceId = useAppStore((state) => state.activeInstanceId);
  const [initialPrefs] = useState(() => loadSavedPhotoAlbumPrefs(instanceId));
  const [source, setSource] = useState(initialPrefs.source);
  const isScreenshot = source !== 'game';
  const folderPrefs = useRef({
    instanceId,
    fishing: { key: initialPrefs.fishingFolder, custom: initialPrefs.customDir },
    feast: { key: initialPrefs.feastFolder, custom: initialPrefs.feastCustomDir },
  });
  const [folders, setFolders] = useState<ScreenshotFolder[]>([]);
  const [currentFolder, setCurrentFolder] = useState<ScreenshotFolder | null>(null);
  const [screenshots, setScreenshots] = useState<PhotoAlbumFolder | null>(null);
  const [gameDir, setGameDir] = useState(initialPrefs.gameDir);
  const [phDataDir, setPhDataDir] = useState('');
  const [exportDir, setExportDir] = useState(initialPrefs.exportDir);
  const [exportDirNeedsAuth, setExportDirNeedsAuth] = useState(false);
  const [quality, setQuality] = useState<PhotoExportQuality>(initialPrefs.quality);
  const [incremental, setIncremental] = useState<boolean>(initialPrefs.incremental);
  const [createUidSubfolder, setCreateUidSubfolder] = useState<boolean>(
    initialPrefs.createUidSubfolder,
  );
  const [sortOrder, setSortOrder] = useState<'newest' | 'oldest'>('newest');
  const [dateFilter, setDateFilter] = useState<string>('all');
  const [revealUid, setRevealUid] = useState(false);

  const [scanning, setScanning] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<PhotoAlbumAccount[]>([]);
  const [activeUid, setActiveUid] = useState<string>('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const lastClickedIdRef = useRef<string | null>(null);
  const scanRef = useRef<AbortController | null>(null);

  // Both folder pickers share the export lock without showing file progress.
  const [exportState, setExportState] = useState<ExportProgressState | 'picking' | null>(null);
  const exporting = exportState !== null;
  const [lastExportResult, setLastExportResult] = useState<PhotoAlbumExportResult | null>(null);
  const activeExportRef = useRef<AlbumExport | null>(null);

  const [previewEntryId, setPreviewEntryId] = useState<string | null>(null);
  const [previewQuality, setPreviewQuality] = useState<'preview' | 'original'>('preview');

  const beginExport = useCallback((state: ExportProgressState | 'picking') => {
    if (!open || activeExportRef.current) return null;
    const task: AlbumExport = { controller: new AbortController(), running: false };
    activeExportRef.current = task;
    setExportState(state);
    return task;
  }, [open]);

  const finishExport = useCallback((task: AlbumExport) => {
    if (activeExportRef.current !== task) return;
    activeExportRef.current = null;
    setExportState(null);
  }, []);

  const cancelExport = useCallback(() => {
    const task = activeExportRef.current;
    if (!task) return;
    task.controller.abort();
    // Native directory requests cannot be aborted. Only a running writer must settle first.
    if (!task.running) finishExport(task);
  }, [finishExport]);

  useLayoutEffect(() => {
    return () => {
      const task = activeExportRef.current;
      activeExportRef.current = null;
      task?.controller.abort();
    };
  }, []);

  // The desktop shell keeps the album mounted while another page is visible.
  useLayoutEffect(() => {
    if (!open && !activeExportRef.current?.running) cancelExport();
  }, [open, cancelExport]);

  // Close lightbox when user switches away from the album page.
  useEffect(() => {
    if (!open) {
      setPreviewEntryId(null);
      setPreviewQuality('preview');
    }
  }, [open]);

  // Initialize default export dir once in desktop runtime.
  useEffect(() => {
    if (!tauriRuntime || exportDir) return;
    let cancelled = false;
    // A failed initial lookup can be retried when the user starts an export.
    void getDefaultExportDir()
      .catch(() => '')
      .then((dir) => {
        if (!cancelled && !activeExportRef.current && dir) setExportDir(dir);
      });
    return () => {
      cancelled = true;
    };
  }, [tauriRuntime, exportDir]);

  // Verify persisted custom export directory authorization without ever auto-granting localStorage paths.
  useEffect(() => {
    const trimmed = exportDir.trim();
    if (!open || !tauriRuntime || !trimmed) {
      setExportDirNeedsAuth(false);
      return;
    }
    let cancelled = false;
    void checkDirectoryAuthorization(trimmed, 'read_write')
      .then((status) => {
        if (!cancelled) {
          setExportDirNeedsAuth(!status.authorized);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setExportDirNeedsAuth(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, tauriRuntime, exportDir]);

  const activeAccount = useMemo(
    () => accounts.find((a) => a.uid === activeUid) ?? accounts[0] ?? null,
    [accounts, activeUid],
  );

  const activeFolder = useMemo(() => {
    if (isScreenshot) return screenshots;
    if (!activeAccount) return null;
    return { uid: activeAccount.uid, directory: activeAccount.uidDir, entries: activeAccount.entries };
  }, [isScreenshot, screenshots, activeAccount]);
  const displayDir = source === 'panorama' ? panoramaDirectory
    : isScreenshot ? maskUidInPath(currentFolder?.path ?? '')
      : revealUid ? gameDir : maskUidInPath(gameDir, accounts.map((account) => account.uid));
  const sortedEntries = useMemo(
    () => sortPhotoEntries([...(activeFolder?.entries ?? [])], sortOrder),
    [activeFolder, sortOrder],
  );

  const dateBuckets = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of sortedEntries) {
      const key = formatPhotoDateOnly(entry.timestampMs);
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => b[0].localeCompare(a[0]));
  }, [sortedEntries]);

  const visibleEntries = useMemo(() => {
    if (dateFilter === 'all') return sortedEntries;
    return sortedEntries.filter((entry) => formatPhotoDateOnly(entry.timestampMs) === dateFilter);
  }, [sortedEntries, dateFilter]);

  const previewIndex = useMemo(
    () => (previewEntryId ? visibleEntries.findIndex((e) => e.id === previewEntryId) : -1),
    [visibleEntries, previewEntryId],
  );
  const previewEntry = previewIndex >= 0 ? visibleEntries[previewIndex] : null;

  const {
    thumbMap,
    thumbFailedMap,
    previewBlob,
    previewLoading,
    ensureThumb: handleEnsureThumb,
    revokeAllThumbs,
    revokePreviewUrl,
  } = usePhotoThumbCache({ open, activeFolder, previewEntry, previewQuality });

  const clearGallery = useCallback(() => {
    revokeAllThumbs();
    revokePreviewUrl();
    setPreviewEntryId(null);
    setSelectedIds(new Set());
    setDateFilter('all');
    setLastExportResult(null);
    lastClickedIdRef.current = null;
  }, [revokeAllThumbs, revokePreviewUrl]);

  function rememberFolder(key: string) {
    if (source === 'game' || source === 'panorama') return;
    folderPrefs.current[source].key = key;
    savePhotoAlbumPref(source === 'feast' ? 'feastFolder' : 'fishingFolder', key, instanceId);
  }

  function screenshotError(err: unknown) {
    const code = err instanceof Error ? err.message : String(err);
    if (code === 'PHOTO_ALBUM_FOLDER_MISSING') {
      return source === 'panorama' ? t('photoAlbum.panoramaEmpty') : t('photoAlbum.folderMissing');
    }
    if (code === 'PHOTO_ALBUM_NO_IMAGES') return t('photoAlbum.noImages');
    return t('photoAlbum.folderUnreadable');
  }

  async function runScan({ directory = gameDir, detect = false, pickedFolder = false } = {}) {
    if (!tauriRuntime || activeExportRef.current) return;
    scanRef.current?.abort();
    const controller = new AbortController();
    scanRef.current = controller;
    const { signal } = controller;
    clearGallery();
    setScanning(true);
    setDetecting(false);
    setScanError(null);
    setScreenshots(null);
    setAccounts([]);
    try {
      if (isScreenshot) {
        setFolders([]);
        setCurrentFolder(null);
        if (source === 'panorama') {
          const result = await scanPanoramaAlbum(signal);
          if (!signal.aborted) setScreenshots(result);
          return;
        }
        const prefs = folderPrefs.current;
        if (prefs.instanceId !== instanceId) {
          const saved = loadSavedPhotoAlbumPrefs(instanceId);
          prefs.instanceId = instanceId;
          prefs.fishing.key = saved.fishingFolder;
          prefs.feast.key = saved.feastFolder;
        }
        const instance = useAppStore.getState().getActiveInstance();
        const { key: preferred, custom } = prefs[source];
        const discovery = await getScreenshotFolders(source, instance, preferred, custom, {
          coastal: t('photoAlbum.coastal'), pond: t('photoAlbum.pond'),
          sixPonds: t('stats.fishing.panel.sessions.six_ponds'),
          cook: t('photoAlbum.cook'),
          default: t('photoAlbum.defaultFolder'), custom: t('photoAlbum.customFolder'),
          legacy: t('photoAlbum.legacyFolder'),
        }, signal);
        if (signal.aborted) return;
        const { options, active, listing, hasPreference, preferredFolder, preferredListing } = discovery;
        setFolders(options);
        if (preferred && preferredFolder && preferredListing?.status === 'rejected') {
          const prefAuth = await checkDirectoryAuthorization(preferredFolder.path, 'read_write').catch(() => null);
          if (signal.aborted) return;
          if (prefAuth && !prefAuth.authorized) {
            setCurrentFolder(preferredFolder);
            setScanError(t('photoAlbum.folderNeedsReauth'));
            return;
          }
        }
        setCurrentFolder(active);
        if (preferred && !hasPreference) rememberFolder('');
        if (pickedFolder && active.key !== preferred) {
          if (preferredListing?.status === 'fulfilled') toast.info(t('photoAlbum.folderEmpty'));
          else toast.info(screenshotError(preferredListing?.reason));
        }
        if (listing.status === 'rejected') {
          const auth = await checkDirectoryAuthorization(active.path, 'read_write').catch(() => null);
          if (signal.aborted) return;
          if (auth && !auth.authorized) {
            setScanError(t('photoAlbum.folderNeedsReauth'));
            return;
          }
          throw listing.reason;
        }
        const result = await scanScreenshotAlbum(active.path, signal, listing.value);
        if (!signal.aborted) setScreenshots(result);
        return;
      }
      if (!directory || detect) {
        setDetecting(true);
        const detected = await autoDetectGameDir([directory, ...collectConfiguredGameHints()]);
        if (signal.aborted) return;
        setDetecting(false);
        if (!detected) {
          if (detect) setScanError(t('photoAlbum.autoDetectNotFound'));
          return;
        }
        directory = detected;
        if (detect) toast.success(t('photoAlbum.autoDetectedToast'));
      }
      const gameAuth = await checkDirectoryAuthorization(directory, 'game_read').catch(() => null);
      if (signal.aborted) return;
      if (gameAuth && !gameAuth.authorized) {
        setGameDir(directory);
        setScanError(t('photoAlbum.folderNeedsReauth'));
        return;
      }
      setGameDir(directory);
      savePhotoAlbumPref('gameDir', directory);
      const result = await scanLocalPhotoAlbum(directory);
      if (signal.aborted) return;
      setPhDataDir(result.phDataDir);
      setAccounts(result.accounts);
      setActiveUid((prev) =>
        result.accounts.some((a) => a.uid === prev) ? prev : (result.accounts[0]?.uid ?? ''),
      );
    } catch (err) {
      if (signal.aborted) return;
      const code = err instanceof Error ? err.message : String(err);
      if (isScreenshot) setScanError(screenshotError(err));
      else if (code === 'PHOTO_ALBUM_PHDATA_NOT_FOUND') setScanError(t('photoAlbum.errorPhDataNotFound'));
      else if (code === 'PHOTO_ALBUM_DIR_EMPTY') setScanError(t('photoAlbum.errorDirEmpty'));
      else setScanError(t('photoAlbum.errorScanFailed', { error: code }));
    } finally {
      if (!signal.aborted) {
        setScanning(false);
        setDetecting(false);
      }
    }
  }

  const pendingRefresh = useRef(false);
  const refreshOnOpen = useEffectEvent(() => {
    pendingRefresh.current = exporting && isScreenshot;
    if (!exporting && (isScreenshot || !activeAccount)) void runScan();
  });
  useEffect(() => {
    if (!open || !tauriRuntime) return;
    refreshOnOpen();
    return () => {
      scanRef.current?.abort();
      scanRef.current = null;
    };
  }, [open, source, instanceId, tauriRuntime]);

  useEffect(() => {
    if (open && !exporting && pendingRefresh.current) refreshOnOpen();
  }, [open, exporting]);

  function changeSource(next: PhotoAlbumSource) {
    if (next === source || activeExportRef.current) return;
    scanRef.current?.abort();
    clearGallery();
    setAccounts([]);
    setScreenshots(null);
    setScanError(null);
    setScanning(true);
    setDetecting(false);
    setFolders([]);
    setCurrentFolder(null);
    setSource(next);
    savePhotoAlbumPref('source', next);
  }

  function selectFolder(key: string) {
    if (activeExportRef.current) return;
    rememberFolder(key);
    void runScan({ pickedFolder: true });
  }

  const closePreview = useCallback(() => {
    setPreviewEntryId(null);
    setPreviewQuality('preview');
  }, []);

  const openPreview = useCallback((entry: PhotoAlbumEntry) => {
    setPreviewQuality('preview');
    setPreviewEntryId(entry.id);
  }, []);

  const stepPreview = useCallback(
    (delta: number) => {
      if (previewIndex < 0 || visibleEntries.length === 0) return;
      const nextIdx = (previewIndex + delta + visibleEntries.length) % visibleEntries.length;
      setPreviewQuality('preview');
      setPreviewEntryId(visibleEntries[nextIdx].id);
    },
    [previewIndex, visibleEntries],
  );

  const handleSelectAccount = useCallback(
    (uid: string) => {
      if (uid === activeUid) return;
      clearGallery();
      setActiveUid(uid);
    },
    [activeUid, clearGallery],
  );

  const handleToggleSelect = useCallback(
    (entry: PhotoAlbumEntry, shiftKey: boolean) => {
      const anchor = lastClickedIdRef.current;
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (shiftKey && anchor) {
          const startIdx = visibleEntries.findIndex((e) => e.id === anchor);
          const endIdx = visibleEntries.findIndex((e) => e.id === entry.id);
          if (startIdx >= 0 && endIdx >= 0) {
            const [lo, hi] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
            const shouldSelect = !prev.has(entry.id);
            for (let i = lo; i <= hi; i += 1) {
              if (shouldSelect) next.add(visibleEntries[i].id);
              else next.delete(visibleEntries[i].id);
            }
            return next;
          }
        }
        if (next.has(entry.id)) next.delete(entry.id);
        else next.add(entry.id);
        return next;
      });
      lastClickedIdRef.current = entry.id;
    },
    [visibleEntries],
  );

  const handleSelectAllVisible = useCallback(() => {
    setSelectedIds(new Set(visibleEntries.map((e) => e.id)));
  }, [visibleEntries]);

  const handleInvertSelection = useCallback(() => {
    setSelectedIds((prev) => {
      const next = new Set<string>();
      for (const entry of visibleEntries) {
        if (!prev.has(entry.id)) next.add(entry.id);
      }
      return next;
    });
  }, [visibleEntries]);

  const handleClearSelection = useCallback(() => {
    lastClickedIdRef.current = null;
    setSelectedIds(new Set());
  }, []);

  async function pickSourceDir() {
    if (source === 'panorama') return;
    const task = beginExport('picking');
    if (!task) return;
    const scan = scanRef.current;
    const slot = isScreenshot
      ? (source === 'feast' ? SLOT_CUSTOM_FEAST : SLOT_CUSTOM_FISHING)
      : SLOT_GAME_DIR;
    let picked: string | null;
    try {
      picked = await pickAlbumDirectory(
        isScreenshot ? t('photoAlbum.pickFolder') : t('photoAlbum.pickGameDirTitle'),
        isScreenshot ? currentFolder?.path : gameDir,
        slot,
      );
      if (!picked || activeExportRef.current !== task || scan !== scanRef.current) return;
    } catch {
      if (activeExportRef.current === task) toast.error(t('silentUpdate.openPathFailed'));
      return;
    } finally {
      finishExport(task);
    }
    if (isScreenshot) {
      folderPrefs.current[source].custom = picked;
      savePhotoAlbumPref(source === 'feast' ? 'feastCustomDir' : 'customDir', picked);
      selectFolder('custom');
    } else {
      void runScan({ directory: picked });
    }
  }

  // The game gallery can stay mounted while tasks in any instance are edited.
  const getGuardPaths = useCallback(async () => {
    const { fishing, feast } = folderPrefs.current;
    const { instances } = useAppStore.getState();
    return {
      phDataDir: phDataDir || gameDir.match(/^(.+[\\/]phdata)(?:[\\/]\d+)?$/i)?.[1],
      uidDir: activeFolder?.directory ?? '',
      sourceDir: gameDir,
      screenshotDirs: await protectedScreenshotDirs(instances, [fishing.custom, feast.custom]),
    };
  }, [phDataDir, activeFolder, gameDir]);

  const reportExportError = useCallback((err: unknown) => {
    const code = err instanceof Error ? err.message : String(err);
    if (code === 'PHOTO_ALBUM_FOLDER_UNAVAILABLE') {
      toast.error(t('photoAlbum.folderUnreadable'));
      return;
    }
    toast.error(code === 'PHOTO_ALBUM_EXPORT_INSIDE_GAME_DIR'
      ? t('photoAlbum.errorExportInsideGameDir')
      : t('photoAlbum.exportFailedToast', { error: code }));
  }, [t]);

  async function handleOpenExportDir(existingDir?: string) {
    try {
      if (existingDir) {
        await openExportDirectory(existingDir);
        return;
      }
      const trimmed = exportDir.trim();
      if (!trimmed) return;
      const auth = await checkDirectoryAuthorization(trimmed, 'read_write');
      if (!auth.authorized) {
        setExportDirNeedsAuth(true);
        const task = beginExport('picking');
        if (!task) return;
        let reauthorized: string | null = null;
        try {
          toast.info(t('photoAlbum.reauthorizeExportDirPrompt'));
          const picked = await pickAlbumDirectory(
            t('photoAlbum.reauthorizeExportDirTitle'),
            trimmed,
            SLOT_EXPORT_DIR,
          );
          if (!picked || activeExportRef.current !== task) return;
          const guards = await getGuardPaths();
          if (activeExportRef.current !== task) return;
          await checkAlbumDestination(picked, guards);
          if (activeExportRef.current !== task) return;
          setExportDir(picked);
          setExportDirNeedsAuth(false);
          savePhotoAlbumPref('exportDir', picked);
          reauthorized = picked;
        } finally {
          finishExport(task);
        }
        if (reauthorized) {
          await openExportDirectory(reauthorized, await getGuardPaths());
        }
        return;
      }
      await openExportDirectory(trimmed, await getGuardPaths());
    } catch (err) {
      reportExportError(err);
    }
  }

  const handlePickExportDir = useCallback(async () => {
    const task = beginExport('picking');
    if (!task) return;
    try {
      const picked = await pickAlbumDirectory(
        exportDirNeedsAuth ? t('photoAlbum.reauthorizeExportDirTitle') : t('photoAlbum.pickExportDirTitle'),
        exportDir,
        SLOT_EXPORT_DIR,
      );
      if (!picked || activeExportRef.current !== task) return;
      await checkAlbumDestination(picked, await getGuardPaths());
      if (activeExportRef.current !== task) return;
      setExportDir(picked);
      setExportDirNeedsAuth(false);
      savePhotoAlbumPref('exportDir', picked);
    } catch (err) {
      if (activeExportRef.current === task) reportExportError(err);
    } finally {
      finishExport(task);
    }
  }, [beginExport, finishExport, exportDir, exportDirNeedsAuth, getGuardPaths, reportExportError, t]);

  const handleQualityChange = useCallback((next: PhotoExportQuality) => {
    setQuality(next);
    savePhotoAlbumPref('quality', next);
  }, []);

  const handleToggleIncremental = useCallback(() => {
    setIncremental((prev) => {
      const next = !prev;
      savePhotoAlbumPref('incremental', next);
      return next;
    });
  }, []);

  const handleToggleUidSubfolder = useCallback(() => {
    setCreateUidSubfolder((prev) => {
      const next = !prev;
      savePhotoAlbumPref('createUidSubfolder', next);
      return next;
    });
  }, []);

  const executeExport = useCallback(
    async (entriesToExport: readonly PhotoAlbumEntry[]) => {
      if (!activeFolder || entriesToExport.length === 0) return;
      const task = beginExport({ done: 0, total: entriesToExport.length, currentName: '' });
      if (!task) return;
      setLastExportResult(null);

      try {
        const configuredDir = exportDir.trim();
        let targetDir = configuredDir;
        let shouldPersistExportDir = !configuredDir;
        if (targetDir) {
          const auth = await checkDirectoryAuthorization(targetDir, 'read_write');
          if (activeExportRef.current !== task) return;
          if (!auth.authorized) {
            setExportDirNeedsAuth(true);
            toast.info(t('photoAlbum.reauthorizeExportDirPrompt'));
            const picked = await pickAlbumDirectory(
              t('photoAlbum.reauthorizeExportDirTitle'),
              targetDir,
              SLOT_EXPORT_DIR,
            );
            if (activeExportRef.current !== task || !picked) return;
            targetDir = picked;
            shouldPersistExportDir = true;
          }
        }
        if (!targetDir) {
          targetDir = await getDefaultExportDir();
          if (activeExportRef.current !== task) return;
        }
        if (!targetDir) {
          const picked = await pickAlbumDirectory(
            t('photoAlbum.pickExportDirTitle'),
            undefined,
            SLOT_EXPORT_DIR,
          );
          if (activeExportRef.current !== task || !picked) return;
          targetDir = picked;
          shouldPersistExportDir = true;
        }

        const guards = await getGuardPaths();
        if (activeExportRef.current !== task) return;
        if (shouldPersistExportDir) {
          await checkAlbumDestination(targetDir, guards);
          if (activeExportRef.current !== task) return;
          setExportDir(targetDir);
          setExportDirNeedsAuth(false);
          savePhotoAlbumPref('exportDir', targetDir);
        }

        task.running = true;
        const result = await exportLocalPhotos({
          ...guards,
          uid: activeFolder.uid,
          entries: entriesToExport,
          outputDir: targetDir,
          quality,
          incremental,
          createUidSubfolder,
          signal: task.controller.signal,
          onProgress: (done, total, currentName) => {
            if (activeExportRef.current === task) setExportState({ done, total, currentName });
          },
        });
        if (activeExportRef.current !== task) return;
        setLastExportResult(result);
        if (result.cancelled) {
          toast.info(t('photoAlbum.exportCancelledToast', { exported: result.exported, skipped: result.skipped }));
        } else if (result.failed > 0) {
          toast.warning(
            t('photoAlbum.exportPartialToast', {
              exported: result.exported,
              skipped: result.skipped,
              failed: result.failed,
            }),
          );
        } else if (result.exported === 0 && result.skipped > 0) {
          toast.info(t('photoAlbum.exportAllSkippedToast', { skipped: result.skipped }));
        } else {
          toast.success(t('photoAlbum.exportSuccessToast', { exported: result.exported, skipped: result.skipped }));
        }
      } catch (err) {
        if (activeExportRef.current === task) reportExportError(err);
      } finally {
        finishExport(task);
      }
    },
    [
      beginExport,
      activeFolder,
      finishExport,
      exportDir,
      getGuardPaths,
      reportExportError,
      quality,
      incremental,
      createUidSubfolder,
      t,
    ],
  );

  const selectedEntries = useMemo(
    () => visibleEntries.filter((entry) => selectedIds.has(entry.id)),
    [visibleEntries, selectedIds],
  );
  const exportTargets = selectedEntries.length > 0 ? selectedEntries : visibleEntries;

  return {
    tauriRuntime,
    source,
    changeSource,
    isScreenshot,
    folders,
    currentFolder,
    selectFolder,
    activeFolder,
    displayDir,
    exportDir,
    exportDirNeedsAuth,
    quality,
    incremental,
    createUidSubfolder,
    sortOrder,
    setSortOrder,
    dateFilter,
    setDateFilter,
    revealUid,
    setRevealUid,
    scanning,
    detecting,
    scanError,
    accounts,
    activeAccount,
    sortedEntries,
    dateBuckets,
    visibleEntries,
    selectedIds,
    selectedEntries,
    exportTargets,
    thumbMap,
    thumbFailedMap,
    exporting,
    exportProgress: exportState === 'picking' ? null : exportState,
    lastExportResult,
    setLastExportResult,
    previewEntry,
    previewIndex,
    previewQuality,
    setPreviewQuality,
    previewBlob,
    previewLoading,
    runScan,
    handleEnsureThumb,
    handleSelectAccount,
    handleToggleSelect,
    handleSelectAllVisible,
    handleInvertSelection,
    handleClearSelection,
    pickSourceDir,
    handleOpenExportDir,
    handlePickExportDir,
    handleQualityChange,
    handleToggleIncremental,
    handleToggleUidSubfolder,
    executeExport,
    cancelExport,
    openPreview,
    closePreview,
    stepPreview,
  };
}
