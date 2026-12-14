import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { toast } from 'sonner';
import {
  AlertCircle,
  Calendar,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  FolderSearch,
  Image as ImageIcon,
  Images,
  Loader2,
  Maximize2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  UserRound,
  X,
} from 'lucide-react';
import { useAppStore } from '@/stores/appStore';
import { isTauri } from '@/utils/paths';
import {
  formatByteSize,
  formatPhotoDateOnly,
  formatPhotoDateTime,
  maskUid,
  pickPreviewSourceFile,
  pickThumbSourceFile,
  type PhotoAlbumEntry,
  type PhotoExportQuality,
} from '@/utils/photoAlbum';
import {
  autoDetectGameDir,
  exportLocalPhotos,
  getDefaultExportDir,
  loadPhotoPreviewUrl,
  loadSavedPhotoAlbumPrefs,
  openExportDirectory,
  pickAlbumDirectory,
  savePhotoAlbumPref,
  scanLocalPhotoAlbum,
  type DecodedPreviewBlob,
  type PhotoAlbumAccount,
  type PhotoAlbumExportResult,
} from '@/services/photoAlbumService';
import { MobileNavTrigger } from '@/components/shell/MobileNavTrigger';
import { Segmented } from '@/components/ui/Segmented';
import { SelectDropdown } from '@/components/ui/SelectDropdown';
import { ModalPortal, useModalFocusTrap } from '@/components/ui/Modal';

export interface PhotoAlbumPageProps {
  open: boolean;
}

interface ExportProgressState {
  done: number;
  total: number;
  currentName: string;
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

function formatShortCardTime(timestampMs: number | null, fallbackId: string): string {
  if (timestampMs === null) return fallbackId;
  const full = formatPhotoDateTime(timestampMs);
  // `YYYY-MM-DD HH:mm:ss` -> `MM-DD HH:mm`
  return full ? full.slice(5, 16) : fallbackId;
}

interface PhotoThumbCardProps {
  entry: PhotoAlbumEntry;
  uid: string;
  uidDir: string;
  selected: boolean;
  thumbUrl?: string;
  thumbFailed?: boolean;
  onEnsureThumb: (entry: PhotoAlbumEntry) => void;
  onToggleSelect: (entry: PhotoAlbumEntry, shiftKey: boolean) => void;
  onOpenPreview: (entry: PhotoAlbumEntry) => void;
}

function PhotoThumbCard({
  entry,
  selected,
  thumbUrl,
  thumbFailed,
  onEnsureThumb,
  onToggleSelect,
  onOpenPreview,
}: PhotoThumbCardProps) {
  const { t } = useTranslation();
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (thumbUrl || thumbFailed) return;
    const node = cardRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      onEnsureThumb(entry);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((item) => item.isIntersecting)) {
          onEnsureThumb(entry);
          observer.disconnect();
        }
      },
      { rootMargin: '220px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [entry, thumbUrl, thumbFailed, onEnsureThumb]);

  const fullTime = formatPhotoDateTime(entry.timestampMs);
  const shortTime = formatShortCardTime(entry.timestampMs, entry.id);

  const handleCardClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    onToggleSelect(entry, event.shiftKey);
  };

  return (
    <div
      ref={cardRef}
      role="option"
      aria-selected={selected}
      tabIndex={0}
      onClick={handleCardClick}
      onDoubleClick={() => onOpenPreview(entry)}
      onKeyDown={(event) => {
        if (event.key === ' ') {
          event.preventDefault();
          onToggleSelect(entry, event.shiftKey);
        } else if (event.key === 'Enter') {
          event.preventDefault();
          onOpenPreview(entry);
        }
      }}
      className={clsx(
        'group relative flex flex-col overflow-hidden rounded-[12px] border bg-bg-elevated transition-all cursor-pointer select-none focus-visible:outline-2 focus-visible:outline-accent',
        selected
          ? 'border-accent ring-2 ring-accent/30 shadow-[var(--mp-card-shadow)]'
          : 'border-border hover:border-border-strong shadow-[var(--mp-card-shadow)]',
      )}
    >
      {/* Thumbnail viewport */}
      <div className="relative aspect-[16/10] w-full overflow-hidden bg-bg-panel">
        {thumbUrl ? (
          <img
            src={thumbUrl}
            alt={fullTime || entry.id}
            loading="lazy"
            draggable={false}
            className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
          />
        ) : thumbFailed ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-1 text-text-muted">
            <AlertCircle className="h-5 w-5 opacity-70" />
            <span className="text-[11px]">{t('photoAlbum.decodeFailedShort')}</span>
          </div>
        ) : (
          <div className="flex h-full w-full items-center justify-center text-text-muted/60 animate-pulse">
            <ImageIcon className="h-6 w-6" />
          </div>
        )}

        {/* Top-left selection check */}
        <button
          type="button"
          tabIndex={-1}
          aria-label={selected ? t('photoAlbum.deselectPhoto') : t('photoAlbum.selectPhoto')}
          onClick={(event) => {
            event.stopPropagation();
            onToggleSelect(entry, event.shiftKey);
          }}
          className={clsx(
            'absolute left-2 top-2 flex h-6 w-6 items-center justify-center rounded-[7px] border transition-all',
            selected
              ? 'border-accent bg-accent text-on-accent opacity-100 shadow-sm'
              : 'border-white/70 bg-black/45 text-white opacity-0 group-hover:opacity-100',
          )}
        >
          {selected && <Check className="h-3.5 w-3.5" strokeWidth={2.5} />}
        </button>

        {/* Top-right lightbox zoom trigger */}
        <button
          type="button"
          tabIndex={-1}
          aria-label={t('photoAlbum.previewPhoto')}
          title={t('photoAlbum.previewPhoto')}
          onClick={(event) => {
            event.stopPropagation();
            onOpenPreview(entry);
          }}
          className="absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-[7px] border border-white/30 bg-black/45 text-white opacity-0 transition-opacity hover:bg-black/70 group-hover:opacity-100"
        >
          <Maximize2 className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Footer metadata bar */}
      <div className="flex items-center justify-between gap-1.5 px-2.5 py-2">
        <span
          className="truncate text-[12px] font-medium tabular-nums text-text-primary"
          title={fullTime || entry.id}
        >
          {shortTime}
        </span>
        <span
          className={clsx(
            'shrink-0 rounded-[5px] border px-1.5 py-0.5 text-[10px] font-semibold tracking-wide',
            entry.cacheFile
              ? 'border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent'
              : 'border-border bg-bg-panel text-text-muted',
          )}
          title={
            entry.cacheFile ? t('photoAlbum.badgeOriginalHint') : t('photoAlbum.badgeCompressedHint')
          }
        >
          {entry.cacheFile ? t('photoAlbum.badgeOriginal') : t('photoAlbum.badgeCompressed')}
        </span>
      </div>
    </div>
  );
}

export function PhotoAlbumPage({ open }: PhotoAlbumPageProps) {
  const { t } = useTranslation();
  const tauriRuntime = isTauri();
  const initialPrefs = useMemo(() => loadSavedPhotoAlbumPrefs(), []);

  const [gameDir, setGameDir] = useState(initialPrefs.gameDir);
  const [exportDir, setExportDir] = useState(initialPrefs.exportDir);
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

  const [thumbMap, setThumbMap] = useState<Record<string, string>>({});
  const [thumbFailedMap, setThumbFailedMap] = useState<Record<string, boolean>>({});
  const thumbUrlsRef = useRef<Map<string, string>>(new Map());
  const thumbInFlightRef = useRef<Set<string>>(new Set());
  const scanSeqRef = useRef(0);

  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<ExportProgressState | null>(null);
  const [lastExportResult, setLastExportResult] = useState<PhotoAlbumExportResult | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);

  // Lightbox preview state
  const [previewEntryId, setPreviewEntryId] = useState<string | null>(null);
  const [previewQuality, setPreviewQuality] = useState<'preview' | 'original'>('preview');
  const [previewBlob, setPreviewBlob] = useState<DecodedPreviewBlob | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const previewUrlRef = useRef<string | null>(null);
  const lightboxRef = useRef<HTMLDivElement>(null);

  const revokeAllThumbs = useCallback(() => {
    for (const url of thumbUrlsRef.current.values()) {
      URL.revokeObjectURL(url);
    }
    thumbUrlsRef.current.clear();
    thumbInFlightRef.current.clear();
    setThumbMap({});
    setThumbFailedMap({});
  }, []);

  const revokePreviewUrl = useCallback(() => {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setPreviewBlob(null);
  }, []);

  useEffect(() => {
    return () => {
      revokeAllThumbs();
      revokePreviewUrl();
      exportAbortRef.current?.abort();
    };
  }, [revokeAllThumbs, revokePreviewUrl]);

  // Initialize default export dir once in desktop runtime.
  useEffect(() => {
    if (!tauriRuntime || exportDir) return;
    let cancelled = false;
    void getDefaultExportDir().then((dir) => {
      if (!cancelled && dir) {
        setExportDir(dir);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [tauriRuntime, exportDir]);

  const activeAccount = useMemo(
    () => accounts.find((a) => a.uid === activeUid) ?? accounts[0] ?? null,
    [accounts, activeUid],
  );

  const runScan = useCallback(
    async (targetDir: string, order: 'newest' | 'oldest' = sortOrder) => {
      if (!tauriRuntime || !targetDir.trim()) return;
      const seq = ++scanSeqRef.current;
      setScanning(true);
      setScanError(null);
      try {
        const result = await scanLocalPhotoAlbum(targetDir, order);
        if (seq !== scanSeqRef.current) return;
        revokeAllThumbs();
        revokePreviewUrl();
        setPreviewEntryId(null);
        setAccounts(result.accounts);
        setActiveUid((prev) =>
          result.accounts.some((a) => a.uid === prev) ? prev : (result.accounts[0]?.uid ?? ''),
        );
        setSelectedIds(new Set());
        setDateFilter('all');
        lastClickedIdRef.current = null;
        savePhotoAlbumPref('gameDir', targetDir);
      } catch (err) {
        if (seq !== scanSeqRef.current) return;
        const code = err instanceof Error ? err.message : String(err);
        if (code === 'PHOTO_ALBUM_PHDATA_NOT_FOUND') {
          setScanError(t('photoAlbum.errorPhDataNotFound'));
        } else if (code === 'PHOTO_ALBUM_DIR_EMPTY') {
          setScanError(t('photoAlbum.errorDirEmpty'));
        } else {
          setScanError(t('photoAlbum.errorScanFailed', { error: code }));
        }
        setAccounts([]);
        setActiveUid('');
      } finally {
        if (seq === scanSeqRef.current) {
          setScanning(false);
        }
      }
    },
    [tauriRuntime, sortOrder, revokeAllThumbs, revokePreviewUrl, t],
  );

  // Auto-detect game dir on first open if not configured yet; otherwise scan saved game dir.
  const initializedRef = useRef(false);
  useEffect(() => {
    if (!open || !tauriRuntime || initializedRef.current) return;
    initializedRef.current = true;
    if (gameDir.trim()) {
      void runScan(gameDir, sortOrder);
      return;
    }
    setDetecting(true);
    void autoDetectGameDir(collectConfiguredGameHints())
      .then((detected) => {
        if (detected) {
          setGameDir(detected);
          savePhotoAlbumPref('gameDir', detected);
          return runScan(detected, sortOrder);
        }
        return undefined;
      })
      .finally(() => setDetecting(false));
  }, [open, tauriRuntime, gameDir, sortOrder, runScan]);

  // Re-sort entries when sortOrder toggles without re-hitting disk.
  const sortedEntries = useMemo(() => {
    if (!activeAccount) return [] as PhotoAlbumEntry[];
    const list = [...activeAccount.entries];
    const dir = sortOrder === 'newest' ? -1 : 1;
    list.sort((a, b) => {
      if (a.timestampMs !== null && b.timestampMs !== null && a.timestampMs !== b.timestampMs) {
        return (a.timestampMs - b.timestampMs) * dir;
      }
      if (a.timestampMs !== null && b.timestampMs === null) return -1;
      if (a.timestampMs === null && b.timestampMs !== null) return 1;
      return a.id.localeCompare(b.id) * dir;
    });
    return list;
  }, [activeAccount, sortOrder]);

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

  const handleEnsureThumb = useCallback(
    (entry: PhotoAlbumEntry) => {
      if (!activeAccount) return;
      const cacheKey = `${activeAccount.uid}:${entry.id}`;
      if (thumbUrlsRef.current.has(cacheKey) || thumbInFlightRef.current.has(cacheKey)) return;
      const fileName = pickThumbSourceFile(entry);
      if (!fileName) {
        setThumbFailedMap((prev) => ({ ...prev, [cacheKey]: true }));
        return;
      }
      const seq = scanSeqRef.current;
      thumbInFlightRef.current.add(cacheKey);
      void loadPhotoPreviewUrl(activeAccount.uidDir, fileName, activeAccount.uid)
        .then((decoded) => {
          if (seq !== scanSeqRef.current) {
            if (decoded) URL.revokeObjectURL(decoded.url);
            return;
          }
          if (decoded) {
            thumbUrlsRef.current.set(cacheKey, decoded.url);
            setThumbMap((prev) => ({ ...prev, [cacheKey]: decoded.url }));
          } else {
            setThumbFailedMap((prev) => ({ ...prev, [cacheKey]: true }));
          }
        })
        .catch(() => {
          if (seq === scanSeqRef.current) {
            setThumbFailedMap((prev) => ({ ...prev, [cacheKey]: true }));
          }
        })
        .finally(() => {
          thumbInFlightRef.current.delete(cacheKey);
        });
    },
    [activeAccount],
  );

  // Lightbox loading effect
  const previewIndex = useMemo(
    () => (previewEntryId ? visibleEntries.findIndex((e) => e.id === previewEntryId) : -1),
    [visibleEntries, previewEntryId],
  );
  const previewEntry = previewIndex >= 0 ? visibleEntries[previewIndex] : null;

  useEffect(() => {
    if (!previewEntry || !activeAccount) {
      revokePreviewUrl();
      return;
    }
    const fileName =
      previewQuality === 'original'
        ? (previewEntry.cacheFile ?? pickPreviewSourceFile(previewEntry))
        : pickPreviewSourceFile(previewEntry);
    if (!fileName) {
      revokePreviewUrl();
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    void loadPhotoPreviewUrl(activeAccount.uidDir, fileName, activeAccount.uid)
      .then((decoded) => {
        if (cancelled) {
          if (decoded) URL.revokeObjectURL(decoded.url);
          return;
        }
        revokePreviewUrl();
        if (decoded) {
          previewUrlRef.current = decoded.url;
          setPreviewBlob(decoded);
        }
      })
      .catch(() => {
        if (!cancelled) revokePreviewUrl();
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [previewEntry, previewQuality, activeAccount, revokePreviewUrl]);

  const closePreview = useCallback(() => {
    setPreviewEntryId(null);
    setPreviewQuality('preview');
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

  useModalFocusTrap({
    active: open && previewEntry !== null,
    containerRef: lightboxRef,
    onEscape: closePreview,
  });

  useEffect(() => {
    if (!open || !previewEntry) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        stepPreview(-1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        stepPreview(1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, previewEntry, stepPreview]);

  const handleToggleSelect = useCallback(
    (entry: PhotoAlbumEntry, shiftKey: boolean) => {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (shiftKey && lastClickedIdRef.current) {
          const startIdx = visibleEntries.findIndex((e) => e.id === lastClickedIdRef.current);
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

  const handleSelectAllVisible = () => {
    setSelectedIds(new Set(visibleEntries.map((e) => e.id)));
  };

  const handleInvertSelection = () => {
    setSelectedIds((prev) => {
      const next = new Set<string>();
      for (const entry of visibleEntries) {
        if (!prev.has(entry.id)) next.add(entry.id);
      }
      return next;
    });
  };

  const handleClearSelection = () => {
    setSelectedIds(new Set());
  };

  const handlePickGameDir = async () => {
    const picked = await pickAlbumDirectory(t('photoAlbum.pickGameDirTitle'), gameDir);
    if (!picked) return;
    setGameDir(picked);
    savePhotoAlbumPref('gameDir', picked);
    await runScan(picked, sortOrder);
  };

  const handleAutoDetectGameDir = async () => {
    setDetecting(true);
    setScanError(null);
    try {
      const detected = await autoDetectGameDir([gameDir, ...collectConfiguredGameHints()]);
      if (detected) {
        setGameDir(detected);
        savePhotoAlbumPref('gameDir', detected);
        toast.success(t('photoAlbum.autoDetectedToast'));
        await runScan(detected, sortOrder);
      } else {
        setScanError(t('photoAlbum.autoDetectNotFound'));
        toast.info(t('photoAlbum.autoDetectNotFound'));
      }
    } finally {
      setDetecting(false);
    }
  };

  const handlePickExportDir = async () => {
    const picked = await pickAlbumDirectory(t('photoAlbum.pickExportDirTitle'), exportDir);
    if (!picked) return;
    setExportDir(picked);
    savePhotoAlbumPref('exportDir', picked);
  };

  const handleQualityChange = (next: PhotoExportQuality) => {
    setQuality(next);
    savePhotoAlbumPref('quality', next);
  };

  const handleToggleIncremental = () => {
    const next = !incremental;
    setIncremental(next);
    savePhotoAlbumPref('incremental', next);
  };

  const handleToggleUidSubfolder = () => {
    const next = !createUidSubfolder;
    setCreateUidSubfolder(next);
    savePhotoAlbumPref('createUidSubfolder', next);
  };

  const executeExport = async (entriesToExport: readonly PhotoAlbumEntry[]) => {
    if (!activeAccount || entriesToExport.length === 0 || exporting) return;
    let targetDir = exportDir.trim();
    if (!targetDir) {
      targetDir = await getDefaultExportDir();
      if (targetDir) {
        setExportDir(targetDir);
        savePhotoAlbumPref('exportDir', targetDir);
      }
    }
    if (!targetDir) {
      const picked = await pickAlbumDirectory(t('photoAlbum.pickExportDirTitle'));
      if (!picked) return;
      targetDir = picked;
      setExportDir(picked);
      savePhotoAlbumPref('exportDir', picked);
    }

    const controller = new AbortController();
    exportAbortRef.current = controller;
    setExporting(true);
    setLastExportResult(null);
    setExportProgress({ done: 0, total: entriesToExport.length, currentName: '' });

    try {
      const result = await exportLocalPhotos({
        uid: activeAccount.uid,
        uidDir: activeAccount.uidDir,
        entries: entriesToExport,
        outputDir: targetDir,
        quality,
        incremental,
        createUidSubfolder,
        signal: controller.signal,
        onProgress: (done, total, currentName) => {
          setExportProgress({ done, total, currentName });
        },
      });
      setLastExportResult(result);
      if (result.cancelled) {
        toast.info(
          t('photoAlbum.exportCancelledToast', {
            exported: result.exported,
            skipped: result.skipped,
          }),
        );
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
        toast.success(
          t('photoAlbum.exportSuccessToast', {
            exported: result.exported,
            skipped: result.skipped,
          }),
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(t('photoAlbum.exportFailedToast', { error: msg }));
    } finally {
      exportAbortRef.current = null;
      setExporting(false);
      setExportProgress(null);
    }
  };

  const selectedEntries = useMemo(
    () => visibleEntries.filter((entry) => selectedIds.has(entry.id)),
    [visibleEntries, selectedIds],
  );

  const exportTargets = selectedEntries.length > 0 ? selectedEntries : visibleEntries;

  const accountOptions = useMemo(
    () =>
      accounts.map((acc) => ({
        value: acc.uid,
        label: `${revealUid ? acc.uid : maskUid(acc.uid)} (${acc.photoCount})`,
      })),
    [accounts, revealUid],
  );

  const dateOptions = useMemo(
    () => [
      { value: 'all', label: t('photoAlbum.allDates', { count: sortedEntries.length }) },
      ...dateBuckets.map(([dateKey, count]) => ({
        value: dateKey,
        label: `${dateKey} (${count})`,
      })),
    ],
    [dateBuckets, sortedEntries.length, t],
  );

  if (!open) return null;

  if (!tauriRuntime) {
    return (
      <section className="flex-1 min-h-0 flex flex-col bg-bg-canvas text-text-primary overflow-hidden">
        <header className="mp-page-header">
          <div className="mp-page-header-left">
            <MobileNavTrigger />
            <h1 className="mp-page-title">{t('photoAlbum.title')}</h1>
          </div>
        </header>
        <div className="flex-1 flex items-center justify-center p-6">
          <div className="max-w-md rounded-xl border border-border bg-bg-elevated p-6 text-center shadow-[var(--mp-card-shadow)] space-y-2">
            <div className="mp-medallion mp-medallion-lg mx-auto text-accent">
              <Images className="h-5 w-5" />
            </div>
            <h2 className="text-[15px] font-semibold text-text-primary">
              {t('photoAlbum.desktopOnlyTitle')}
            </h2>
            <p className="text-[13px] text-text-secondary leading-relaxed">
              {t('photoAlbum.desktopOnlyDesc')}
            </p>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section
      className="flex-1 min-h-0 flex flex-col bg-bg-canvas text-text-primary overflow-hidden"
      aria-label={t('photoAlbum.title')}
      data-testid="photo-album-page"
    >
      {/* Unified Artideck 56px page header */}
      <header className="mp-page-header">
        <div className="mp-page-header-left overflow-hidden">
          <MobileNavTrigger />
          <h1 className="mp-page-title truncate">{t('photoAlbum.title')}</h1>
          <span
            className="hidden xl:inline-flex items-center gap-1 rounded-full border border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] px-2 h-5 text-[11px] font-medium text-accent shrink-0"
            title={t('photoAlbum.readOnlyTooltip')}
          >
            <ShieldCheck className="h-3 w-3 shrink-0" />
            <span>{t('photoAlbum.readOnlyBadge')}</span>
          </span>
          {activeAccount && (
            <span className="hidden lg:inline-flex items-center rounded-full border border-border bg-bg-panel px-2 h-5 text-[11px] font-medium tabular-nums text-text-secondary shrink-0">
              {t('photoAlbum.photoCountPill', { count: activeAccount.photoCount })}
            </span>
          )}
        </div>

        <div className="mp-page-header-right">
          {accounts.length > 0 && (
            <div className="flex items-center gap-1">
              {accounts.length > 1 ? (
                <SelectDropdown
                  value={activeAccount?.uid ?? ''}
                  options={accountOptions}
                  onChange={(uid) => {
                    setActiveUid(uid);
                    setSelectedIds(new Set());
                    setDateFilter('all');
                    setPreviewEntryId(null);
                  }}
                  ariaLabel={t('photoAlbum.accountSelectLabel')}
                  triggerLeading={<UserRound className="h-3.5 w-3.5 text-text-muted shrink-0" />}
                  triggerClassName="!h-8 !text-[12px] !px-2.5"
                  minMenuWidth={180}
                />
              ) : (
                <span className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-[8px] border border-border bg-bg-elevated text-[12px] font-mono text-text-secondary tabular-nums">
                  <UserRound className="h-3.5 w-3.5 text-text-muted shrink-0" />
                  <span>{revealUid ? activeAccount?.uid : maskUid(activeAccount?.uid ?? '')}</span>
                </span>
              )}
              <button
                type="button"
                className="mp-icon-btn"
                onClick={() => setRevealUid((prev) => !prev)}
                title={revealUid ? t('photoAlbum.hideUid') : t('photoAlbum.showUid')}
                aria-label={revealUid ? t('photoAlbum.hideUid') : t('photoAlbum.showUid')}
              >
                {revealUid ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </button>
            </div>
          )}

          <button
            type="button"
            className="mp-icon-btn"
            disabled={scanning || !gameDir}
            onClick={() => void runScan(gameDir, sortOrder)}
            title={t('photoAlbum.rescan')}
            aria-label={t('photoAlbum.rescan')}
          >
            <RefreshCw className={clsx('h-3.5 w-3.5', scanning && 'animate-spin')} />
          </button>

          <button
            type="button"
            className="mp-btn mp-btn-sm"
            onClick={() => void handlePickGameDir()}
            title={gameDir || t('photoAlbum.selectGameDir')}
          >
            <FolderSearch className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">{t('photoAlbum.selectGameDir')}</span>
          </button>

          <button
            type="button"
            className="mp-btn mp-btn-sm mp-btn-primary"
            disabled={exporting || !activeAccount || exportTargets.length === 0}
            onClick={() => void executeExport(exportTargets)}
          >
            {exporting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Download className="h-3.5 w-3.5" />
            )}
            <span>
              {selectedEntries.length > 0
                ? t('photoAlbum.exportSelected', { count: selectedEntries.length })
                : t('photoAlbum.exportAll', { count: visibleEntries.length })}
            </span>
          </button>
        </div>
      </header>

      {/* Toolbar strip (shown once game dir is loaded with photos) */}
      {activeAccount && (
        <div className="shrink-0 border-b border-border bg-bg-canvas px-4 md:px-6 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
          {/* Left: selection & date/sort controls */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-1">
              <button
                type="button"
                className="mp-btn mp-btn-sm mp-btn-ghost !px-2 !text-[12px]"
                onClick={handleSelectAllVisible}
                disabled={visibleEntries.length === 0}
              >
                {t('photoAlbum.selectAll')}
              </button>
              <button
                type="button"
                className="mp-btn mp-btn-sm mp-btn-ghost !px-2 !text-[12px]"
                onClick={handleInvertSelection}
                disabled={visibleEntries.length === 0}
              >
                {t('photoAlbum.invertSelection')}
              </button>
              {selectedEntries.length > 0 && (
                <button
                  type="button"
                  className="mp-btn mp-btn-sm mp-btn-ghost !px-2 !text-[12px]"
                  onClick={handleClearSelection}
                >
                  {t('photoAlbum.clearSelection')}
                </button>
              )}
            </div>

            {selectedEntries.length > 0 && (
              <span className="inline-flex items-center rounded-full bg-[var(--mp-accent-soft)] border border-[var(--mp-selected-border)] px-2 h-6 text-[12px] font-semibold text-accent tabular-nums">
                {t('photoAlbum.selectedCount', { count: selectedEntries.length })}
              </span>
            )}

            {dateBuckets.length > 1 && (
              <SelectDropdown
                value={dateFilter}
                options={dateOptions}
                onChange={(val) => {
                  setDateFilter(val);
                  setSelectedIds(new Set());
                }}
                ariaLabel={t('photoAlbum.dateFilterLabel')}
                triggerLeading={<Calendar className="h-3.5 w-3.5 text-text-muted shrink-0" />}
                triggerClassName="!h-8 !text-[12px] !px-2.5"
                minMenuWidth={170}
                align="start"
              />
            )}

            <Segmented
              size="sm"
              ariaLabel={t('photoAlbum.sortLabel')}
              value={sortOrder}
              onChange={(val) => setSortOrder(val)}
              options={[
                { value: 'newest', label: t('photoAlbum.sortNewest') },
                { value: 'oldest', label: t('photoAlbum.sortOldest') },
              ]}
            />
          </div>

          {/* Right: quality, incremental, subfolder & output folder */}
          <div className="flex flex-wrap items-center gap-2">
            <Segmented
              size="sm"
              ariaLabel={t('photoAlbum.qualityLabel')}
              value={quality}
              onChange={handleQualityChange}
              options={[
                {
                  value: 'original',
                  label: t('photoAlbum.qualityOriginal'),
                  title: t('photoAlbum.qualityOriginalHint'),
                },
                {
                  value: 'compressed',
                  label: t('photoAlbum.qualityCompressed'),
                  title: t('photoAlbum.qualityCompressedHint'),
                },
              ]}
            />

            <button
              type="button"
              role="checkbox"
              aria-checked={incremental}
              onClick={handleToggleIncremental}
              title={t('photoAlbum.incrementalHint')}
              className={clsx(
                'inline-flex items-center gap-1.5 h-8 px-2.5 rounded-[8px] border text-[12px] font-medium transition-colors',
                incremental
                  ? 'border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent'
                  : 'border-border bg-bg-elevated text-text-secondary hover:border-border-strong',
              )}
            >
              <span
                className={clsx(
                  'flex h-3.5 w-3.5 items-center justify-center rounded-[4px] border',
                  incremental
                    ? 'border-accent bg-accent text-on-accent'
                    : 'border-border-strong bg-bg-canvas',
                )}
              >
                {incremental && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
              </span>
              <span>{t('photoAlbum.incrementalLabel')}</span>
            </button>

            {accounts.length > 1 && (
              <button
                type="button"
                role="checkbox"
                aria-checked={createUidSubfolder}
                onClick={handleToggleUidSubfolder}
                className={clsx(
                  'inline-flex items-center gap-1.5 h-8 px-2.5 rounded-[8px] border text-[12px] font-medium transition-colors',
                  createUidSubfolder
                    ? 'border-[var(--mp-selected-border)] bg-[var(--mp-accent-soft)] text-accent'
                    : 'border-border bg-bg-elevated text-text-secondary hover:border-border-strong',
                )}
              >
                <span
                  className={clsx(
                    'flex h-3.5 w-3.5 items-center justify-center rounded-[4px] border',
                    createUidSubfolder
                      ? 'border-accent bg-accent text-on-accent'
                      : 'border-border-strong bg-bg-canvas',
                  )}
                >
                  {createUidSubfolder && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
                </span>
                <span>{t('photoAlbum.uidSubfolderLabel')}</span>
              </button>
            )}

            <div className="inline-flex items-center gap-1">
              <button
                type="button"
                className="mp-btn mp-btn-sm max-w-[200px]"
                onClick={() => void handlePickExportDir()}
                title={exportDir || t('photoAlbum.chooseExportDir')}
              >
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                <span className="truncate text-[12px]">
                  {exportDir
                    ? exportDir.split(/[\\/]/).filter(Boolean).slice(-1)[0] || exportDir
                    : t('photoAlbum.chooseExportDir')}
                </span>
              </button>
              {exportDir && (
                <button
                  type="button"
                  className="mp-icon-btn"
                  onClick={() => void openExportDirectory(exportDir, true)}
                  title={t('photoAlbum.openExportDir')}
                  aria-label={t('photoAlbum.openExportDir')}
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Export progress banner */}
      {exporting && exportProgress && (
        <div className="shrink-0 border-b border-border bg-bg-elevated px-4 md:px-6 py-2.5 flex items-center gap-3">
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" />
          <div className="flex-1 min-w-0 space-y-1">
            <div className="flex items-center justify-between gap-2 text-[12px]">
              <span className="font-medium text-text-primary truncate">
                {t('photoAlbum.exportingProgress', {
                  done: exportProgress.done,
                  total: exportProgress.total,
                  file: exportProgress.currentName || '...',
                })}
              </span>
              <span className="tabular-nums text-text-muted shrink-0">
                {Math.round((exportProgress.done / Math.max(1, exportProgress.total)) * 100)}%
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-panel">
              <div
                className="h-full rounded-full bg-accent transition-all duration-150"
                style={{
                  width: `${Math.min(100, Math.round((exportProgress.done / Math.max(1, exportProgress.total)) * 100))}%`,
                }}
              />
            </div>
          </div>
          <button
            type="button"
            className="mp-btn mp-btn-sm"
            onClick={() => exportAbortRef.current?.abort()}
          >
            {t('common.cancel')}
          </button>
        </div>
      )}

      {/* Export completion summary banner */}
      {!exporting && lastExportResult && (
        <div
          className={clsx(
            'shrink-0 border-b px-4 md:px-6 py-2 flex flex-wrap items-center justify-between gap-2 text-[12px]',
            lastExportResult.failed > 0
              ? 'border-warning/35 bg-warning/10 text-text-primary'
              : 'border-success/30 bg-success/10 text-text-primary',
          )}
        >
          <div className="flex items-center gap-2 min-w-0">
            {lastExportResult.failed > 0 ? (
              <AlertCircle className="h-4 w-4 shrink-0 text-warning" />
            ) : (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-success" />
            )}
            <span className="truncate">
              {t('photoAlbum.exportSummaryBanner', {
                exported: lastExportResult.exported,
                skipped: lastExportResult.skipped,
                failed: lastExportResult.failed,
                size: formatByteSize(lastExportResult.totalBytes),
              })}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              className="mp-btn mp-btn-sm !h-7 !text-[12px]"
              onClick={() => void openExportDirectory(lastExportResult.targetDir, false)}
            >
              <FolderOpen className="h-3.5 w-3.5" />
              <span>{t('photoAlbum.openExportDir')}</span>
            </button>
            <button
              type="button"
              className="mp-icon-btn !h-7 !w-7"
              onClick={() => setLastExportResult(null)}
              aria-label={t('common.close')}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Main scrollable gallery body */}
      <div className="flex-1 min-h-0 overflow-y-auto px-4 md:px-6 py-4 md:py-5">
        {scanning || detecting ? (
          <div className="flex h-64 flex-col items-center justify-center gap-2.5 text-text-secondary">
            <Loader2 className="h-6 w-6 animate-spin text-accent" />
            <span className="text-[13px]">
              {detecting ? t('photoAlbum.detectingGameDir') : t('photoAlbum.scanningAlbum')}
            </span>
          </div>
        ) : !activeAccount ? (
          <div className="mx-auto my-8 max-w-lg rounded-[14px] border border-border bg-bg-elevated p-6 md:p-8 shadow-[var(--mp-card-shadow)] space-y-5">
            <div className="flex items-start gap-3.5">
              <div className="mp-medallion mp-medallion-lg text-accent shrink-0">
                <Images className="h-5 w-5" />
              </div>
              <div className="space-y-1 min-w-0">
                <h2 className="text-[16px] font-semibold text-text-primary">
                  {t('photoAlbum.emptySetupTitle')}
                </h2>
                <p className="text-[13px] text-text-secondary leading-relaxed">
                  {t('photoAlbum.emptySetupDesc')}
                </p>
              </div>
            </div>

            {scanError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-[10px] border border-warning/35 bg-warning/10 px-3 py-2.5 text-[12px] text-text-primary"
              >
                <AlertCircle className="h-4 w-4 shrink-0 text-warning mt-0.5" />
                <span>{scanError}</span>
              </div>
            )}

            <div className="rounded-[10px] border border-border bg-bg-canvas px-3.5 py-3 space-y-1.5 text-[12px] text-text-secondary">
              <div className="flex items-center gap-1.5 font-medium text-text-primary">
                <ShieldCheck className="h-3.5 w-3.5 text-accent" />
                <span>{t('photoAlbum.safetyNoteTitle')}</span>
              </div>
              <p className="leading-relaxed">{t('photoAlbum.safetyNoteBody')}</p>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                className="mp-btn mp-btn-primary"
                onClick={() => void handlePickGameDir()}
              >
                <FolderSearch className="h-4 w-4" />
                <span>{t('photoAlbum.selectGameDir')}</span>
              </button>
              <button
                type="button"
                className="mp-btn"
                onClick={() => void handleAutoDetectGameDir()}
              >
                <Sparkles className="h-4 w-4 text-accent" />
                <span>{t('photoAlbum.autoDetectGameDir')}</span>
              </button>
            </div>
          </div>
        ) : visibleEntries.length === 0 ? (
          <div className="mx-auto my-12 max-w-md rounded-[14px] border border-border bg-bg-elevated p-6 text-center shadow-[var(--mp-card-shadow)] space-y-2">
            <div className="mp-medallion mp-medallion-lg mx-auto text-text-muted">
              <ImageIcon className="h-5 w-5" />
            </div>
            <h2 className="text-[15px] font-semibold text-text-primary">
              {t('photoAlbum.noPhotosTitle')}
            </h2>
            <p className="text-[13px] text-text-secondary">{t('photoAlbum.noPhotosDesc')}</p>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-text-muted">
              <span className="truncate" title={gameDir}>
                {t('photoAlbum.sourcePathHint', { path: gameDir })}
              </span>
              <span className="shrink-0">{t('photoAlbum.selectionGestureHint')}</span>
            </div>

            <div
              role="listbox"
              aria-multiselectable="true"
              aria-label={t('photoAlbum.galleryLabel')}
              className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5"
            >
              {visibleEntries.map((entry) => {
                const cacheKey = `${activeAccount.uid}:${entry.id}`;
                return (
                  <PhotoThumbCard
                    key={cacheKey}
                    entry={entry}
                    uid={activeAccount.uid}
                    uidDir={activeAccount.uidDir}
                    selected={selectedIds.has(entry.id)}
                    thumbUrl={thumbMap[cacheKey]}
                    thumbFailed={thumbFailedMap[cacheKey]}
                    onEnsureThumb={handleEnsureThumb}
                    onToggleSelect={handleToggleSelect}
                    onOpenPreview={(item) => {
                      setPreviewQuality('preview');
                      setPreviewEntryId(item.id);
                    }}
                  />
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Full-size Lightbox Modal */}
      {previewEntry && activeAccount && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-[155] flex flex-col bg-black/82 backdrop-blur-[2px] p-4 md:p-6 select-none"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) closePreview();
            }}
          >
            <div
              ref={lightboxRef}
              role="dialog"
              aria-modal="true"
              aria-label={t('photoAlbum.previewPhoto')}
              tabIndex={-1}
              className="mx-auto flex h-full w-full max-w-6xl flex-col overflow-hidden rounded-[14px] border border-white/15 bg-bg-elevated text-text-primary shadow-[var(--mp-shadow-dialog)]"
            >
              {/* Lightbox top bar */}
              <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-2.5 shrink-0">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="text-[13px] font-semibold tabular-nums text-text-primary truncate">
                    {formatPhotoDateTime(previewEntry.timestampMs) || previewEntry.id}
                  </span>
                  <span className="rounded-full border border-border bg-bg-panel px-2 py-0.5 text-[11px] font-medium tabular-nums text-text-secondary">
                    {previewIndex + 1} / {visibleEntries.length}
                  </span>
                  {previewBlob && (
                    <span className="hidden sm:inline-flex items-center rounded-full border border-border bg-bg-panel px-2 py-0.5 text-[11px] font-mono text-text-muted uppercase">
                      {previewBlob.ext.replace('.', '')} · {formatByteSize(previewBlob.byteLength)}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {previewEntry.cacheFile && previewEntry.upFile && (
                    <Segmented
                      size="sm"
                      ariaLabel={t('photoAlbum.previewQualityLabel')}
                      value={previewQuality}
                      onChange={setPreviewQuality}
                      options={[
                        { value: 'preview', label: t('photoAlbum.previewFast') },
                        { value: 'original', label: t('photoAlbum.previewOriginal') },
                      ]}
                    />
                  )}
                  <button
                    type="button"
                    className={clsx(
                      'mp-btn mp-btn-sm',
                      selectedIds.has(previewEntry.id) &&
                        'border-accent bg-[var(--mp-accent-soft)] text-accent',
                    )}
                    onClick={() => handleToggleSelect(previewEntry, false)}
                  >
                    <Check className="h-3.5 w-3.5" />
                    <span>
                      {selectedIds.has(previewEntry.id)
                        ? t('photoAlbum.selectedTag')
                        : t('photoAlbum.selectPhoto')}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="mp-btn mp-btn-sm mp-btn-primary"
                    disabled={exporting}
                    onClick={() => void executeExport([previewEntry])}
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>{t('photoAlbum.exportSingle')}</span>
                  </button>
                  <button
                    type="button"
                    className="mp-icon-btn"
                    onClick={closePreview}
                    aria-label={t('common.close')}
                    title={t('common.close')}
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>

              {/* Lightbox image stage */}
              <div className="relative flex flex-1 min-h-0 items-center justify-center bg-black/90 p-3 overflow-hidden">
                {visibleEntries.length > 1 && (
                  <button
                    type="button"
                    onClick={() => stepPreview(-1)}
                    aria-label={t('photoAlbum.prevPhoto')}
                    className="absolute left-3 z-10 flex h-10 w-10 items-center justify-center rounded-full border border-white/20 bg-black/55 text-white transition-colors hover:bg-black/80"
                  >
                    <ChevronLeft className="h-5 w-5" />
                  </button>
                )}

                {previewLoading ? (
                  <div className="flex flex-col items-center gap-2 text-white/75">
                    <Loader2 className="h-6 w-6 animate-spin" />
                    <span className="text-[12px]">{t('common.loading')}</span>
                  </div>
                ) : previewBlob ? (
                  <img
                    src={previewBlob.url}
                    alt={formatPhotoDateTime(previewEntry.timestampMs) || previewEntry.id}
                    className="max-h-full max-w-full rounded-[6px] object-contain"
                  />
                ) : (
                  <div className="flex flex-col items-center gap-2 text-white/70">
                    <AlertCircle className="h-6 w-6" />
                    <span className="text-[13px]">{t('photoAlbum.decodeFailedShort')}</span>
                  </div>
                )}

                {visibleEntries.length > 1 && (
                  <button
                    type="button"
                    onClick={() => stepPreview(1)}
                    aria-label={t('photoAlbum.nextPhoto')}
                    className="absolute right-3 z-10 flex h-10 w-10 items-center justify-center rounded-full border border-white/20 bg-black/55 text-white transition-colors hover:bg-black/80"
                  >
                    <ChevronRight className="h-5 w-5" />
                  </button>
                )}
              </div>
            </div>
          </div>
        </ModalPortal>
      )}
    </section>
  );
}
