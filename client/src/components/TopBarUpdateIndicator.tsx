import { useRef, useState, lazy, Suspense } from 'react';
import { AlertTriangle, ArrowDownToLine, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '@/stores/appStore';
import { isTauri } from '@/utils/paths';
import { applyUpdateAndRestart, hasActionableUpdateAttention } from '@/services/silentUpdater';
import type { DownloadStatus, InstallStatus, UpdateInfo } from '@/stores/types';

const Panel = lazy(async () => ({ default: (await import('./UpdatePanel')).UpdatePanel }));

/**
 * 是否由前端自绘窗口按钮（最小化 / 最大化 / 关闭）。
 * 只有 Windows 在建窗时关掉了系统标题栏，因此走这一套三大金刚；
 * macOS 保留系统标题栏与红绿灯，由 AppKit 绘制，不渲染自绘按钮。
 */
export function hasCustomTitleBar(): boolean {
  return isTauri() && /windows|win32|win64/i.test(navigator.userAgent);
}

export function updateIndicatorState(
  download: DownloadStatus,
  install: InstallStatus,
  updateInfo?: UpdateInfo | null,
) {
  if (install === 'installing' || install === 'completed') return 'applying';
  if (install === 'failed' || download === 'failed') return 'failed';
  if (download === 'completed') return 'ready';
  if (
    download === 'idle'
    && install === 'idle'
    && hasActionableUpdateAttention(updateInfo)
  ) {
    return 'attention';
  }
  return download === 'downloading' ? 'downloading' : 'hidden';
}

export function handleUpdateIndicatorAction(
  state: ReturnType<typeof updateIndicatorState>,
  openPanel: () => void,
  applyUpdate: () => void,
): void {
  if (state === 'ready') {
    applyUpdate();
    return;
  }

  openPanel();
}

export function TopBarUpdateIndicator({ placement }: { placement: 'titlebar' | 'tabbar' | 'sidebar' }) {
  const { t } = useTranslation();
  const download = useAppStore(state => state.downloadStatus);
  const install = useAppStore(state => state.installStatus);
  const info = useAppStore(state => state.updateInfo);
  const progress = useAppStore(state => state.downloadProgress);
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const state = updateIndicatorState(download, install, info);

  if (state === 'hidden' || (placement !== 'sidebar' && (placement === 'titlebar') !== hasCustomTitleBar())) return null;

  const percent = Math.max(0, Math.min(100, Math.round(progress?.progress ?? 0)));
  const determinate = Boolean(progress?.totalSize && percent > 0);
  const label = t(`silentUpdate.${state}`, {
    version: info?.versionName ?? '',
    percent,
  });
  const togglePanel = () => setOpen(value => !value);
  const applyUpdate = () => {
    setOpen(false);
    void applyUpdateAndRestart();
  };

  return (
    <>
      <button
        ref={anchor}
        type="button"
        data-testid="topbar-update"
        data-update-state={state}
        className={`${placement === 'titlebar' ? 'w-7 h-7 mx-0.5' : 'w-8 h-8'} shrink-0 flex items-center justify-center rounded-full text-accent hover:bg-accent/10 transition-colors focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-[-2px] disabled:opacity-60 ${state === 'ready' ? 'bg-accent/15 ring-1 ring-accent/30' : ''}`}
        style={{ outlineOffset: -2 }}
        disabled={state === 'applying'}
        data-mp-tooltip={label}
        aria-label={label}
        aria-expanded={open}
        onClick={() => handleUpdateIndicatorAction(state, togglePanel, applyUpdate)}
      >
        {state === 'attention' || state === 'failed' ? (
          <AlertTriangle
            className={`w-4 h-4 ${state === 'attention' ? 'text-warning' : 'text-error'}`}
            aria-hidden="true"
          />
        ) : state === 'downloading' ? (
          <svg
            viewBox="0 0 24 24"
            className={`w-5 h-5 ${determinate ? '' : 'animate-spin motion-reduce:animate-none'}`}
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" opacity=".18" strokeWidth="2" />
            <circle
              cx="12"
              cy="12"
              r="9"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeDasharray={2 * Math.PI * 9}
              strokeDashoffset={2 * Math.PI * 9 * (1 - (determinate ? percent / 100 : 0.25))}
              transform="rotate(-90 12 12)"
              className="transition-[stroke-dashoffset] duration-300"
            />
            <path d="M12 7v9m-3-3 3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.5" />
          </svg>
        ) : state === 'applying' ? (
          <Loader2 className="w-4 h-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        ) : (
          <ArrowDownToLine className="w-4 h-4 animate-in fade-in duration-200" aria-hidden="true" />
        )}
      </button>
      {open && (
        <Suspense fallback={null}>
          <Panel anchorRef={anchor} onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </>
  );
}
