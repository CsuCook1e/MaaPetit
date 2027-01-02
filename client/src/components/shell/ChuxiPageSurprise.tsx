import { useCallback, useId, useRef, useState } from 'react';
import { AnchoredPopover } from '@/components/ui/AnchoredPopover';
import { useTranslation } from 'react-i18next';
import { Sparkles, X } from 'lucide-react';
import clsx from 'clsx';
import { useAppStore } from '@/stores/appStore';
import type { PageView } from './pages';

const BLESSING_KEYS = ['blessing1', 'blessing2', 'blessing3'] as const;

/**
 * Crisp bespoke Chinese New Year's Eve vector emblem for each of MaaPetit's 18 pages.
 * Every icon stays strictly in crimson & warm gold so it harmonizes across Dark and Light modes.
 */
export function ChuxiPageMotif({ page, size = 16 }: { page: PageView; size?: number }) {
  const shared = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    'aria-hidden': true as const,
    className: 'shrink-0',
  };

  switch (page) {
    case 'main':
      // 守岁宫灯 — Red palace lantern
      return (
        <svg {...shared}>
          <path d="M12 2v3M9 5h6M9.5 18.5h5M12 19v3" stroke="#fbbf24" strokeWidth="1.7" strokeLinecap="round" />
          <ellipse cx="12" cy="11.8" rx="6.8" ry="6.2" fill="#dc2626" stroke="#fbbf24" strokeWidth="1.3" />
          <ellipse cx="12" cy="11.8" rx="3.2" ry="6" stroke="#fde68a" strokeOpacity="0.65" strokeWidth="1" />
        </svg>
      );
    case 'dailyChecklist':
      // 辞旧贴福 — Diamond Fu plaque (斗方福)
      return (
        <svg {...shared}>
          <polygon points="12,2.2 21.8,12 12,21.8 2.2,12" fill="#dc2626" stroke="#fbbf24" strokeWidth="1.4" />
          <polygon points="12,5 19,12 12,19 5,12" stroke="#fde68a" strokeOpacity="0.55" strokeWidth="0.9" />
          <path d="M9.5 10h5M12 8.2v7.6M9.5 13.5h5" stroke="#fef3c7" strokeWidth="1.3" strokeLinecap="round" />
        </svg>
      );
    case 'crop':
      // 五谷丰登 — Golden wheat ear with festive red knot
      return (
        <svg {...shared}>
          <path d="M12 20V5" stroke="#fbbf24" strokeWidth="1.6" strokeLinecap="round" />
          <path d="M12 13c-3.5 0-5.5-2-5.5-5 3 0 5.5 2 5.5 5z" fill="#fbbf24" />
          <path d="M12 10c3.5 0 5.5-2 5.5-5-3 0-5.5 2-5.5 5z" fill="#f59e0b" />
          <circle cx="12" cy="16.5" r="2.6" fill="#dc2626" stroke="#fde68a" strokeWidth="1" />
        </svg>
      );
    case 'flower':
      // 寒梅报春 — Five-petal crimson plum blossom
      return (
        <svg {...shared}>
          <circle cx="12" cy="6.6" r="3.2" fill="#ef4444" />
          <circle cx="17.1" cy="10.3" r="3.2" fill="#dc2626" />
          <circle cx="15.2" cy="16.3" r="3.2" fill="#ef4444" />
          <circle cx="8.8" cy="16.3" r="3.2" fill="#dc2626" />
          <circle cx="6.9" cy="10.3" r="3.2" fill="#ef4444" />
          <circle cx="12" cy="12" r="2.4" fill="#fde68a" />
        </svg>
      );
    case 'cooking':
      // 除夕年夜饭 — Steaming reunion pot
      return (
        <svg {...shared}>
          <path d="M8.5 6.8c0-1.2.9-1.8.9-2.8M12 6.4c0-1.2.9-1.8.9-2.8M15.5 6.8c0-1.2.9-1.8.9-2.8" stroke="#fbbf24" strokeWidth="1.5" strokeLinecap="round" />
          <path d="M4.5 10.5h15v2.2A6.5 6.5 0 0 1 13 19.2h-2a6.5 6.5 0 0 1-6.5-6.5v-2.2z" fill="#dc2626" stroke="#fbbf24" strokeWidth="1.3" />
          <path d="M3 10.5h18" stroke="#fde68a" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case 'footprints':
      // 瑞雪鸿爪 — Festive stepping footprints
      return (
        <svg {...shared}>
          <ellipse cx="8.8" cy="14.5" rx="2.6" ry="3.4" transform="rotate(-14 8.8 14.5)" fill="#dc2626" stroke="#fbbf24" strokeWidth="1.2" />
          <circle cx="6.2" cy="9.7" r="1.0" fill="#fbbf24" />
          <circle cx="8.5" cy="9.0" r="1.0" fill="#fbbf24" />
          <circle cx="10.7" cy="9.8" r="1.0" fill="#fbbf24" />
          <ellipse cx="15.8" cy="11.2" rx="2.6" ry="3.4" transform="rotate(14 15.8 11.2)" fill="#dc2626" stroke="#fbbf24" strokeWidth="1.2" />
          <circle cx="14.0" cy="6.4" r="1.0" fill="#fbbf24" />
          <circle cx="16.3" cy="5.8" r="1.0" fill="#fbbf24" />
          <circle cx="18.4" cy="6.7" r="1.0" fill="#fbbf24" />
        </svg>
      );
    case 'neighbor':
      // 红封拜年 — Gold-clasped red envelope (压岁红包)
      return (
        <svg {...shared}>
          <rect x="5" y="3.2" width="14" height="17.6" rx="2.4" fill="#dc2626" stroke="#fbbf24" strokeWidth="1.3" />
          <path d="M5.5 7.5Q12 13 18.5 7.5" stroke="#fbbf24" strokeWidth="1.3" />
          <circle cx="12" cy="11.2" r="2.5" fill="#fbbf24" />
          <rect x="11" y="10.2" width="2" height="2" fill="#dc2626" />
        </svg>
      );
    case 'creature':
      // 年年有余 — Auspicious red koi
      return (
        <svg {...shared}>
          <path d="M4 12c2.5-4 7.5-5.5 12-3.2 1.8.9 2.8 2 3.8 3.2-1 1.2-2 2.3-3.8 3.2-4.5 2.3-9.5.8-12-3.2z" fill="#dc2626" stroke="#fbbf24" strokeWidth="1.25" />
          <path d="M4.5 12L2 8.8v6.4L4.5 12z" fill="#f59e0b" />
          <circle cx="15.2" cy="11.2" r="1.1" fill="#fef3c7" />
        </svg>
      );
    case 'furniture':
      // 张灯结彩 — Paired spring couplets & top scroll
      return (
        <svg {...shared}>
          <rect x="5" y="3.2" width="14" height="3.2" rx="1" fill="#dc2626" stroke="#fbbf24" strokeWidth="1.1" />
          <rect x="4.5" y="8" width="4.4" height="12.5" rx="1.2" fill="#dc2626" stroke="#fbbf24" strokeWidth="1.1" />
          <rect x="15.1" y="8" width="4.4" height="12.5" rx="1.2" fill="#dc2626" stroke="#fbbf24" strokeWidth="1.1" />
          <path d="M6.7 11v6.5M17.3 11v6.5" stroke="#fde68a" strokeWidth="1.2" strokeLinecap="round" strokeDasharray="2 2" />
        </svg>
      );
    case 'clothing':
      // 新春吉服 — Auspicious cloud frog-button collar
      return (
        <svg {...shared}>
          <path d="M7.5 4L4 7.2l2.4 2.4L8 8.4V20h8V8.4l1.6 1.2L20 7.2 16.5 4a4.5 4.5 0 0 1-9 0z" fill="#dc2626" stroke="#fbbf24" strokeWidth="1.25" strokeLinejoin="round" />
          <path d="M9.5 11.5h5M9.5 14.5h5" stroke="#fde68a" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      );
    case 'starsea':
      // 烟花星海 — Firework burst over crescent moon
      return (
        <svg {...shared}>
          <path d="M12 4v3.2M12 16.8V20M4 12h3.2M16.8 12H20M6.4 6.4l2.2 2.2M15.4 15.4l2.2 2.2M17.6 6.4l-2.2 2.2M8.6 15.4l-2.2 2.2" stroke="#fbbf24" strokeWidth="1.5" strokeLinecap="round" />
          <circle cx="12" cy="12" r="3.2" fill="#ef4444" stroke="#fde68a" strokeWidth="1.2" />
        </svg>
      );
    case 'aggregator':
      // 新春庙会 — Festive bazaar lantern awning
      return (
        <svg {...shared}>
          <path d="M3.5 9.5L6 4.5h12l2.5 5H3.5z" fill="#dc2626" stroke="#fbbf24" strokeWidth="1.25" strokeLinejoin="round" />
          <path d="M5.5 9.5v9.5h13V9.5" stroke="#fbbf24" strokeWidth="1.35" strokeLinecap="round" />
          <circle cx="9.2" cy="13.5" r="2" fill="#ef4444" stroke="#fde68a" strokeWidth="0.9" />
          <circle cx="14.8" cy="13.5" r="2" fill="#ef4444" stroke="#fde68a" strokeWidth="0.9" />
        </svg>
      );
    case 'assist':
      // 祥瑞中国结 — Traditional Chinese knot (平安结)
      return (
        <svg {...shared}>
          <rect x="8" y="8" width="8" height="8" rx="1.5" transform="rotate(45 12 12)" fill="#dc2626" stroke="#fbbf24" strokeWidth="1.35" />
          <path d="M12 2.8v3.2M12 18v3.2M2.8 12H6M18 12h3.2" stroke="#ef4444" strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="12" cy="12" r="1.6" fill="#fde68a" />
        </svg>
      );
    case 'minigames':
      // 爆竹游园 — Festive firecracker cluster
      return (
        <svg {...shared}>
          <path d="M12 3v14" stroke="#fbbf24" strokeWidth="1.4" strokeLinecap="round" />
          <rect x="5.5" y="6.5" width="5.5" height="2.6" rx="1" transform="rotate(-22 8.2 7.8)" fill="#dc2626" stroke="#fde68a" strokeWidth="0.8" />
          <rect x="13" y="8.5" width="5.5" height="2.6" rx="1" transform="rotate(22 15.7 9.8)" fill="#ef4444" stroke="#fde68a" strokeWidth="0.8" />
          <rect x="5.5" y="12" width="5.5" height="2.6" rx="1" transform="rotate(-20 8.2 13.3)" fill="#dc2626" stroke="#fde68a" strokeWidth="0.8" />
          <path d="M12 17.5l1.2 2.2 2.3.5-1.8 1.5.3 2.3-2-1.2-2 1.2.3-2.3-1.8-1.5 2.3-.5z" fill="#fbbf24" />
        </svg>
      );
    case 'album':
      // 岁除留影 — Gold-framed New Year scroll
      return (
        <svg {...shared}>
          <rect x="4" y="5.5" width="16" height="13" rx="2" fill="#dc2626" stroke="#fbbf24" strokeWidth="1.35" />
          <path d="M4 15.2l4.2-3.8 3.2 2.8 3-2.6 5.6 4.6" stroke="#fde68a" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx="9.2" cy="9.5" r="1.4" fill="#fde68a" />
        </svg>
      );
    case 'tileArt':
      // 红笺窗花 — Paper-cut rosette
      return (
        <svg {...shared}>
          <circle cx="12" cy="12" r="8.2" stroke="#dc2626" strokeWidth="1.3" strokeDasharray="3 2" />
          <path d="M12 4.5L14.3 9.7 19.5 12 14.3 14.3 12 19.5 9.7 14.3 4.5 12 9.7 9.7Z" fill="#dc2626" stroke="#fbbf24" strokeWidth="1.1" />
          <rect x="10.7" y="10.7" width="2.6" height="2.6" fill="#fde68a" />
        </svg>
      );
    case 'statistics':
      // 岁末盘点 — Auspicious golden ingot (金元宝)
      return (
        <svg {...shared}>
          <path d="M4 12.2c0 3.8 3.2 6.5 8 6.5s8-2.7 8-6.5l-2.4-1.2c-1.5 1.8-3.4 2.5-5.6 2.5S7.9 12.8 6.4 11L4 12.2z" fill="#fbbf24" stroke="#b45309" strokeWidth="1.2" strokeLinejoin="round" />
          <ellipse cx="12" cy="10.5" rx="4.4" ry="2.6" fill="#fde68a" stroke="#dc2626" strokeWidth="1.1" />
        </svg>
      );
    case 'settings':
      // 迎春焕新 — Festive seal stamp
      return (
        <svg {...shared}>
          <rect x="4" y="4" width="16" height="16" rx="3" fill="#dc2626" stroke="#fbbf24" strokeWidth="1.35" />
          <rect x="6.5" y="6.5" width="11" height="11" rx="1.4" stroke="#fde68a" strokeOpacity="0.65" strokeWidth="1" />
          <path d="M12 8.5l1.1 2.4 2.4 1.1-2.4 1.1-1.1 2.4-1.1-2.4-2.4-1.1 2.4-1.1z" fill="#fef3c7" />
        </svg>
      );
  }
}

/**
 * Compact, interactive page-specific Chinese New Year's Eve surprise pill rendered inside
 * PageHeader during the 02.05–02.08 seasonal window.
 */
export function ChuxiPageSurprise({ page }: { page: PageView }) {
  const { t } = useTranslation();
  const interfaceMotionEnabled = useAppStore((s) => s.interfaceMotionEnabled);
  const [open, setOpen] = useState(false);
  const [blessingIdx, setBlessingIdx] = useState(0);
  const [sparkSeq, setSparkSeq] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverId = useId();
  const close = useCallback(() => {
    setOpen(false);
  }, []);
  const closeFromButton = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  }, []);

  const badge = t(`chuxi.pages.${page}.badge`);
  const title = t(`chuxi.pages.${page}.title`);
  const blessing = t(`chuxi.pages.${page}.${BLESSING_KEYS[blessingIdx]}`);

  const drawNextFortune = () => {
    setBlessingIdx((prev) => (prev + 1) % BLESSING_KEYS.length);
    if (interfaceMotionEnabled) setSparkSeq((prev) => prev + 1);
  };

  const popoverNode = open ? (
    <AnchoredPopover
      anchorRef={triggerRef}
      id={popoverId}
      label={title}
      onClose={close}
      className="mp-chuxi-popover"
    >
      <div className="flex items-start gap-2.5">
        <div className="mp-chuxi-popover-emblem" key={sparkSeq}>
          <ChuxiPageMotif page={page} size={22} />
          {sparkSeq > 0 && interfaceMotionEnabled && (
            <span aria-hidden="true" className="mp-chuxi-spark-ring" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-reading font-bold text-text-primary leading-tight">{title}</span>
            <span className="mp-chuxi-window-chip">{t('chuxi.windowLabel')}</span>
          </div>
          <p aria-live="polite" aria-atomic="true" className="mt-1.5 text-caption text-text-secondary leading-relaxed">
            {blessing}
          </p>
        </div>
        <button
          type="button"
          onClick={closeFromButton}
          aria-label={t('common.close')}
          className="mp-chuxi-popover-close"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </div>

      <div className="mt-3 pt-2.5 border-t border-border/70 flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-text-muted tabular-nums">
          {blessingIdx + 1} / {BLESSING_KEYS.length}
        </span>
        <button
          type="button"
          onClick={drawNextFortune}
          className="mp-chuxi-fortune-btn"
        >
          <Sparkles className="size-3.5" aria-hidden="true" />
          <span>{t('chuxi.drawFortune')}</span>
        </button>
      </div>
    </AnchoredPopover>
  ) : null;

  return (
    <div className="relative inline-flex items-center shrink-0">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? popoverId : undefined}
        aria-label={`${badge} · ${title} · ${t('chuxi.windowLabel')}`}
        title={title}
        data-chuxi-page={page}
        className={clsx('mp-chuxi-page-pill', open && 'is-open')}
      >
        <ChuxiPageMotif page={page} size={15} />
        <span className="hidden lg:inline whitespace-nowrap">{badge}</span>
      </button>

      {popoverNode}
    </div>
  );
}
