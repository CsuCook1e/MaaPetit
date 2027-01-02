import { Heart } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { GiftBond } from '@/catalog/giftBond';
import { handbookName, neighborText } from '@/catalog/gameNames';
import { neighborById } from '@/catalog/handbookNeighbors';
import { giftResponse, type GiftUnlockHint } from '@/records/giftPlan';
import type { LivingEntries } from '@/catalog/livingLookup';

function useBondBasis(bond?: GiftBond) {
  const { t } = useTranslation();
  if (!bond) return '';
  return bond.breakdown
    ? t('handbook.bondParts', bond.breakdown)
    : t(`handbook.bondBasis.${bond.basis}`);
}

export function BondBadge({ bond }: { bond?: GiftBond }) {
  const { t } = useTranslation();
  const detail = useBondBasis(bond);
  if (!bond) return null;
  const { points, basis } = bond;
  const text = points == null
    ? t(basis === 'conflict' ? 'handbook.bondConflict' : 'handbook.bondUnknown')
    : t('handbook.bondEstimate', { points });
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-0.5 rounded-xs px-1 py-0.5 text-caption font-semibold tabular-nums ${points === 4 ? 'mp-chip-gold'
        : points === 3 ? 'bg-pink-500/10 text-pink-700 dark:text-pink-300'
          : points == null ? 'bg-bg-tertiary text-text-secondary' : 'bg-emerald-500/10 text-success'}`}
      aria-label={text}
      data-gift-bond={points ?? 'unknown'}
      data-mp-tooltip={`${text} · ${detail}`}
    >
      {points == null ? text : <><Heart className="h-3 w-3" fill="currentColor" aria-hidden="true" />+{points}</>}
    </span>
  );
}

/** A plain peek has no recipient. Never inherit one from the last item opened. */
export function GiftContext({ id, name, living, hint, label }: {
  id: string;
  name: string;
  living: LivingEntries;
  hint?: GiftUnlockHint;
  label: (name: string) => string;
}) {
  const { t, i18n } = useTranslation();
  const neighbor = neighborById.get(id);
  const bond = giftResponse(id, name, living);
  const detail = useBondBasis(bond === 'dislike' ? undefined : bond);
  if (!neighbor || !bond) return null;
  const language = i18n.resolvedLanguage ?? i18n.language;
  if (bond === 'dislike') {
    return <p className="text-sm text-error" data-gift-for={id}>{handbookName(neighbor.names, language)} · {t('handbook.dislike')}</p>;
  }
  return (
    <div className="space-y-1 rounded-md bg-bg-canvas p-2 text-xs text-text-secondary" data-gift-for={id}>
      <div className="flex flex-wrap items-center gap-2">
        <strong className="text-sm text-text-primary">{handbookName(neighbor.names, language)}</strong>
        <BondBadge bond={bond} />
        <span>{detail}</span>
      </div>
      {hint && hint.kind !== 'clear' && <UnlockHint hint={hint} label={label} tagLabel={value => neighborText(value, language)} />}
      {bond.points != null && <p>{t('handbook.giftWrapping')}</p>}
    </div>
  );
}

export function UnlockHint({ hint, label, tagLabel }: {
  hint: GiftUnlockHint;
  label: (name: string) => string;
  tagLabel: (zhText: string) => string;
}) {
  const { t } = useTranslation();
  const byName = (name: string) => {
    const translated = tagLabel(name);
    return translated !== name ? translated : label(name);
  };
  if (hint.kind === 'possible' && hint.observed) {
    const hit = hint.observed === 'hit';
    return (
      <span className={`mt-0.5 block break-words text-xs ${hit ? 'text-success' : 'text-error'}`}
        data-gift-unlock={hint.kind} data-gift-observed={hint.observed}>
        {hit ? t('handbook.giftObservedHere') : t('handbook.giftObservedOther', { name: byName(hint.by) })}*
        {hit && <span className="block text-text-secondary">{t('handbook.giftAlsoMatches', { name: byName(hint.by) })}</span>}
      </span>
    );
  }
  const color = hint.kind === 'blocked' ? 'text-error' : hint.kind === 'clear' ? 'text-success' : 'text-warning';
  const text = hint.kind === 'clear'
    ? t('handbook.giftCanUnlock')
    : hint.kind === 'inferred'
      ? t('handbook.giftMayUnlock')
      : hint.kind === 'possible'
        ? t('handbook.giftAlsoMatches', { name: byName(hint.by) })
        : t(hint.reaction === 'dislike' ? 'handbook.giftBlockedByDislike' : 'handbook.giftBlockedBy', { name: byName(hint.by) });
  return (
    <span
      className={`mt-0.5 block break-words text-xs ${color}`}
      data-gift-unlock={hint.kind}
      data-gift-block-reaction={hint.kind === 'blocked' ? hint.reaction : undefined}
    >
      {text}
      {hint.kind === 'possible' && '*'}
    </span>
  );
}
