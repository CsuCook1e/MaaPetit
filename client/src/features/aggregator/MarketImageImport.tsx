import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ImagePlus } from 'lucide-react';
import { marketImageOcr } from '@/services/marketImageOcr';
import {
  parseMarketImage, computeSlotRois, isFatalMarketImageIssue, isMarketDropTarget,
  shouldRunRefinement, isStaleRequest,
} from '@/services/marketImageParse';
import { shopNamesFromPayload, vegetableRowsFromPayload, type MarketImportIdentity, type MarketImportVegRow } from '@/services/marketImport';
import { openExternalUrl } from '@/utils/externalUrl';
import { buttonClass } from './AggregatorDialog';
import { isTauri } from '@/utils/paths';

// Elevated WebView2 cannot use HTML file inputs (tileArtDesktop.ts) and Tauri
// swallows DOM drops, so the button only opens the market page and the picture
// arrives via native onDragDropEvent / paste onto the input area.
const MARKET_CN_URL = 'https://act.mihoyo.com/planet/event/e20261204market-r3pqf8/index.html?game_biz=hyg_cn';
const FATAL_MESSAGE_KEYS = new Set(['not_market_image', 'no_data', 'expired']);

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export function MarketImageImport({ channel, disabled, generation, onBusyChange, onNames, onRows }: {
  channel: 'shop' | 'vegetable_price';
  disabled?: boolean;
  generation: number;
  onBusyChange?: (busy: boolean) => void;
  onNames?: (names: string[], identity: MarketImportIdentity) => void;
  onRows?: (rows: MarketImportVegRow[], identity: MarketImportIdentity) => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const lockRef = useRef(false);
  const disposedRef = useRef(false);
  const generationRef = useRef(generation);
  useEffect(() => { generationRef.current = generation; }, [generation]);
  // StrictMode remounts must not leave the component permanently disposed.
  useEffect(() => {
    disposedRef.current = false;
    return () => { disposedRef.current = true; };
  }, []);
  useEffect(() => { onBusyChange?.(busy); }, [busy, onBusyChange]);
  // Desktop only: the LAN web client has no route for this import, and native
  // drop events require the Tauri webview.
  const desktop = isTauri();

  // Register the request at the event point (before any await), so a reset /
  // close / publish during readDrop or OCR invalidates it end-to-end.
  const claim = useCallback((): number => {
    if (lockRef.current) return -1;
    lockRef.current = true;
    setBusy(true);
    return generationRef.current;
  }, []);
  const release = useCallback(() => { lockRef.current = false; setBusy(false); }, []);

  const handleFile = useCallback(async (file: File, startGen: number) => {
    const stale = () => disposedRef.current || isStaleRequest(startGen, generationRef.current);
    try {
      if (!/image\/(png|jpeg)/.test(file.type)) { if (!stale()) toast.error(t('aggregator.marketImage.unsupportedType')); return; }
      if (file.size > 16 * 1024 * 1024) { if (!stale()) toast.error(t('aggregator.marketImage.tooLarge')); return; }
      const b64 = toBase64(await file.arrayBuffer());
      if (stale()) return;
      const full = await marketImageOcr(b64, null);
      if (stale()) return;
      let result = parseMarketImage(full.boxes, [], channel, full.width);
      const rois = computeSlotRois(full.boxes, channel, full.width);
      if (rois.length && shouldRunRefinement(result.issues)) {
        const refined = await marketImageOcr(b64, rois);
        if (stale()) return;
        result = parseMarketImage(full.boxes, refined.slots, channel, full.width);
      }
      const fatal = result.issues.find(i => isFatalMarketImageIssue(i.code));
      if (!result.payload || fatal) {
        if (stale()) return;
        if (fatal?.code === 'type_mismatch') {
          toast.error(t('aggregator.marketImage.type_mismatch', { expected: t(`aggregator.channels.${channel}`) }));
        } else {
          const key = fatal && FATAL_MESSAGE_KEYS.has(fatal.code) ? fatal.code : 'no_data';
          toast.error(t(`aggregator.marketImage.${key}`));
        }
        return;
      }
      if (result.issues.some(i => i.code === 'uid_invalid')) toast.warning(t('aggregator.marketImage.uid_invalid'));
      if (result.issues.some(i => i.code === 'truncated')) toast.warning(t('aggregator.marketImage.truncated'));
      if (stale()) return;
      const id = result.payload.identity;
      // Single validation source: names/rows pass the same kernel helpers the
      // publish flow uses; rejected entries never reach the form.
      if (channel === 'shop') {
        const { names, rejected } = shopNamesFromPayload(result.payload);
        if (rejected.length) toast.warning(t('aggregator.marketImage.rejected', { count: rejected.length }));
        if (!names.length) { toast.error(t('aggregator.marketImage.no_data')); return; }
        onNames?.(names, id);
      } else {
        const { rows, rejected } = vegetableRowsFromPayload(result.payload);
        if (rejected.length) toast.warning(t('aggregator.marketImage.rejected', { count: rejected.length }));
        if (!rows.length) { toast.error(t('aggregator.marketImage.no_data')); return; }
        onRows?.(rows, id);
      }
    } catch (err) {
      if (stale()) return;
      const message = String(err);
      toast.error(t(/too large|dimensions too large/i.test(message)
        ? 'aggregator.marketImage.tooLarge'
        : 'aggregator.marketImage.ocrFailed'));
    } finally { release(); }
  }, [channel, t, onNames, onRows, release]);

  const liveRef = useRef({ disabled, t, claim, release, handleFile });
  liveRef.current = { disabled, t, claim, release, handleFile };

  useEffect(() => {
    if (!desktop) return;
    let disposed = false;
    let unlistenDragDrop: (() => void) | undefined;
    // Handlers read the latest callbacks/props through a ref so unrelated parent
    // re-renders (typing, generation bumps) never resubscribe and silently
    // cancel an in-flight recognition; the listener only dies with the mount.
    const live = liveRef;
    const paste = (e: ClipboardEvent) => {
      if (disposed || e.defaultPrevented || live.current.disabled) return;
      const file = Array.from(e.clipboardData?.files ?? []).find(f => /image\/(png|jpeg)/.test(f.type));
      if (!file) return;
      e.preventDefault();
      const gen = live.current.claim();
      if (gen >= 0) void live.current.handleFile(file, gen);
    };
    document.addEventListener('paste', paste);
    // Native drops report physical pixels; never accept paths from the DOM (mirrors useDesignFiles).
    void import('@tauri-apps/api/webview').then(({ getCurrentWebview }) =>
      getCurrentWebview().onDragDropEvent(({ payload }) => {
        if (disposed || live.current.disabled || payload.type !== 'drop' || !payload.paths[0]) return;
        const el = document.elementFromPoint(payload.position.x / window.devicePixelRatio, payload.position.y / window.devicePixelRatio);
        if (!isMarketDropTarget(el, channel)) return;
        const gen = live.current.claim();
        if (gen < 0) return;
        const path = payload.paths[0];
        void import('@/utils/tileArtDesktop').then(({ readDrop }) => readDrop(path, 'image'))
          .then(file => { if (disposed) return; void live.current.handleFile(file, gen); })
          .catch(err => {
            if (disposed) return;
            live.current.release();
            if (isStaleRequest(gen, generationRef.current)) return;
            toast.error(live.current.t(err instanceof Error && err.message === 'size'
              ? 'aggregator.marketImage.tooLarge'
              : 'aggregator.marketImage.unsupportedType'));
          });
      })
    ).then(stop => { if (disposed) stop(); else unlistenDragDrop = stop; }).catch(() => {});
    return () => {
      disposed = true;
      document.removeEventListener('paste', paste);
      unlistenDragDrop?.();
    };
  }, [desktop, channel]);

  if (!desktop) return null;
  return (
    <div className="space-y-1">
      <button type="button" disabled={disabled || busy} className={`${buttonClass} mp-btn-sm`} onClick={() => void openExternalUrl(MARKET_CN_URL)}>
        <ImagePlus size={15} />{t(busy ? 'common.loading' : 'aggregator.marketImage.read')}
      </button>
      <p className="text-xs text-text-muted">{t('aggregator.marketImage.dropHint')}</p>
    </div>
  );
}
