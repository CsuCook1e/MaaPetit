import clsx from 'clsx';
import { useEffect, useId, useRef, type ComponentProps, type ReactNode, type RefObject } from 'react';
import { isMarked, type Marked } from '@/records/marks';
import { useTranslation } from 'react-i18next';
import { handbookName } from '@/catalog/gameNames';
import type { Creature } from '@/catalog/handbookCreatures';
import { creatureCardInfo } from '@/components/items/creatureCardInfo';
import { CreatureThumb, CreatureWhen } from '@/components/items/CreatureThumb';
import { CreatureEncyclopediaQuickLink } from './CreatureEncyclopediaButton';
import { observeRadiance } from './radiantLight';

function RadiantLight({ image }: { image: RefObject<HTMLImageElement | null> }) {
  const layer = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (layer.current && image.current) return observeRadiance(layer.current, image.current);
  }, [image]);
  return <canvas ref={layer} width={0} height={0} className="block size-full" data-radiant-light />;
}

export interface Radiance {
  effects: boolean;
  marked: Marked;
  onToggle: (id: string, label: string) => void;
}

/** A second, independent target at the lower left. The collection button and backpack badge retain their own hit areas. */
export function CatchIcon({ radiance, ...props }: ComponentProps<typeof CreatureThumb> & { radiance?: Radiance }) {
  const { t, i18n } = useTranslation();
  const gradient = useId();
  if (!radiance) return <CreatureThumb {...props} />;
  const { item } = props;
  const lit = isMarked(radiance.marked, item.id);
  const name = handbookName(item.names, i18n.resolvedLanguage ?? i18n.language);
  const label = t(lit ? 'filters.sparkClear' : 'filters.sparkMark', { name });
  return (
    <span className="relative inline-flex shrink-0">
      <CreatureThumb {...props} overlay={lit && radiance.effects ? RadiantLight : undefined} />
      <button
        type="button"
        className="absolute -bottom-1 -left-1 z-20 grid size-6 place-items-center rounded-full bg-transparent focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
        disabled={lit === null}
        aria-pressed={lit ?? undefined}
        aria-label={label}
        data-mp-tooltip={label}
        data-creature-radiant={item.id}
        onClick={() => radiance.onToggle(item.id, name)}
      >
        <svg aria-hidden="true" viewBox="0 0 28 28" width="24" height="24"
          className="overflow-visible motion-safe:transition-transform motion-safe:hover:scale-110 motion-safe:active:scale-95 drop-shadow-[0_0.7px_0.65px_#243e632e] text-[#768ba5] dark:text-[#b8c8dc]"
          stroke="var(--color-bg-elevated)" strokeWidth="2.6" strokeLinejoin="round" paintOrder="stroke fill">
          <defs>
            <linearGradient id={gradient} x1="0" y1="0" x2=".3" y2="1">
              <stop stopColor="#fff5a5" />
              <stop offset=".38" stopColor="#ffcd5d" />
              <stop offset=".63" stopColor="#bde775" />
              <stop offset="1" stopColor="#48dfca" />
            </linearGradient>
          </defs>
          <path fill={lit ? `url(#${gradient})` : 'currentColor'} d="M11 6Q12 6 13 9L14 12 18 13Q21 14.5 18 16L14 17.5 13 21Q11 25 9.5 21L8 17.5 4.5 16Q1 14.5 4.5 13L8 12 9.5 8Q10 6 11 6Z" />
          <path fill={lit ? '#ffbdd1' : 'currentColor'} d="M20.5 3Q21 2 22 4L23 6 25 7Q27 8 25 9L23 10 22 12Q21 13 20 11L19 10 17 9Q15 8 17 7L19 6Z" />
        </svg>
      </button>
    </span>
  );
}

interface Props {
  reactions?: ReactNode;
  radiance?: Radiance;
  item: Creature;
  /** null 是不知道 */
  checked: boolean | null;
  onOpen: (id: string) => void;
  onToggle: (id: string) => void;
  slot?: number;
  compact?: boolean;
}

/** Grid and game album share the same card. Only album slots carry a number and a missing marker. */
export function CreatureCard({ item, checked, onOpen, onToggle, slot, reactions, radiance, compact = false }: Props) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? i18n.language;
  const name = handbookName(item.names, language);
  const label = (key: string) => t(`handbook.labels.${key}`, { defaultValue: key });
  const album = slot !== undefined;
  const number = album && (
    <span className="absolute -top-2 left-2 rounded-xs border border-border bg-bg-elevated px-1.5 text-xs font-semibold tabular-nums text-text-secondary">
      {String(slot).padStart(2, '0')}
    </span>
  );
  const { locText } = creatureCardInfo(item, language, t);

  return (
    <article
      data-creature-card={item.id}
      className={clsx(
        'relative @container min-w-0 rounded-panel border border-border bg-bg-elevated shadow-[var(--mp-card-shadow)] hover:border-border-strong transition-colors flex flex-col',
        album ? 'pt-4 pb-2.5 px-2.5 @[1400px]:px-3.5' : 'px-3.5 py-3',
      )}
    >
      {/* 图鉴里没收集的标「缺失」；收集状态看图标亮不亮，点图标切换 */}
      {album && checked === false && (
        <span className="absolute -top-2 right-2 max-w-[calc(100cqi-38px)] truncate rounded-xs border border-border bg-bg-elevated px-1.5 text-caption font-semibold text-accent">
          {label('missing')}
        </span>
      )}
      {compact ? (
        <div className="flex flex-1 flex-col items-center gap-1">
          <CatchIcon radiance={radiance} plain item={item} checked={checked} onToggle={() => onToggle(item.id)} className="" />
          <button type="button" onClick={() => onOpen(item.id)} className="flex flex-col items-center gap-1 text-sm font-semibold text-text-primary [overflow-wrap:anywhere] after:absolute after:inset-0 after:rounded-panel">
            {number}{name}
            <span className="text-xs font-normal text-text-secondary">{label(item.habitat)}</span>
          </button>
          {reactions}
        </div>
      ) : (
        <div className="flex min-w-0 flex-1 flex-col items-center gap-1.5 @[145px]:flex-row @[145px]:gap-2 @[190px]:gap-3">
          <CatchIcon radiance={radiance} item={item} checked={checked} onToggle={() => onToggle(item.id)} className="size-[72px] p-1 @[145px]:@max-[190px]:size-[52px]" />
          <div className="flex min-w-0 max-w-full flex-1 flex-col items-center gap-1 @[145px]:items-start [overflow-wrap:anywhere]">
            <div className="flex min-w-0 max-w-full items-center justify-center gap-1 @[145px]:justify-start">
              <button
                type="button"
                onClick={() => onOpen(item.id)}
                className={clsx(
                  'text-body font-bold text-text-primary min-w-0 max-w-full @[145px]:text-left after:absolute after:inset-0 after:rounded-panel',
                  !album && 'truncate',
                )}
              >
                {number}{name}
              </button>
              <CreatureEncyclopediaQuickLink
                creatureId={item.id}
                displayName={name}
                zhName={item.names['zh-CN']}
                language={language}
              />
            </div>
            <span className="text-caption text-text-secondary text-center @[145px]:text-left">{locText}</span>
            {reactions}
            <span className="flex flex-wrap items-center justify-center gap-x-2 gap-y-0.5 text-caption tabular-nums text-text-secondary @[145px]:justify-start">
              <span>{item.price !== null ? t('handbook.coinsAmount', { price: item.price }) : '—'}</span>
              <CreatureWhen item={item} />
            </span>
          </div>
        </div>
      )}
    </article>
  );
}
