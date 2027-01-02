import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { toast } from 'sonner';
import type { TFunction } from 'i18next';
import { mergeShopNames, normalizeShopCandidates, type MarketImportIdentity, type MarketImportVegRow } from '@/services/marketImport';
import { isValidStarCode, normalizeStarCode } from '@/catalog/starCode';
import { sourceForServer } from '@/catalog/aggregatorSource';
import { useAppStore } from '@/stores/appStore';
import { isTauri } from '@/utils/paths';
import type { AggregatorIdentity, VegetableRowInput } from '@/records/aggregator';
import { MarketImageImport } from './MarketImageImport';

let nextFormRowSeq = 0;
export const nextRowId = () => `row-${++nextFormRowSeq}`;
export const withRowId = <T extends object>(row: T): T & { rowId: string } => ({ ...row, rowId: nextRowId() });

export type KeyedVegetableRow = VegetableRowInput & { rowId: string };

/**
 * Shop merge + 50-entry capacity plan. A list already at (or past) the cap is
 * returned untouched — the user's own draft lines are never trimmed. Imports
 * only add up to the remaining slots; everything else is reported as dropped.
 */
export function planShopFill(existingRaw: string, incoming: readonly string[]): {
  next: string; added: number; duplicates: number; dropped: number; rejected: number; capacityFull: boolean;
} {
  // Publish order of operations: split on the publish separators ("A,B" is two
  // candidates) → dedupe → per-item 15-character rule (counted as rejected) →
  // remaining-capacity truncation. Reuses the same normalizer as upstream
  // shopNamesFromPayload so already-normalized input reports rejected = 0.
  const normalized = normalizeShopCandidates(incoming);
  const rejected = normalized.rejected.length;
  const res = mergeShopNames(existingRaw, normalized.names);
  const lines = res.next.split('\n');
  const beforeCount = lines.length - res.added;
  if (beforeCount >= 50) return { next: existingRaw, added: 0, duplicates: res.duplicates, dropped: 0, rejected, capacityFull: true };
  const added = Math.min(res.added, 50 - beforeCount);
  return {
    next: lines.slice(0, beforeCount + added).join('\n'),
    added,
    duplicates: res.duplicates,
    dropped: res.added - added,
    rejected,
    capacityFull: false,
  };
}

/**
 * Treat the recognized identity as one unit: with a valid star code take all
 * three payload fields as-is (missing ones stay empty); otherwise contribute
 * nothing. Never splice nickname/uid from a different player's fallbacks.
 */
export function buildVegetableOwner(identity: MarketImportIdentity): { starCode: string; authorName: string; gameUid: string } {
  const starCode = normalizeStarCode(identity.starCode);
  if (!isValidStarCode(starCode)) return { starCode: '', authorName: '', gameUid: '' };
  return {
    starCode,
    authorName: Array.from(identity.nickname.trim()).slice(0, 15).join(''),
    gameUid: identity.uid.trim(),
  };
}

/**
 * Capacity/unedited-starter plan shared by the fill callback and its unit
 * tests. "Untouched starter" mirrors the changed-row test in aggregatorDraft:
 * one row, default crop, empty price/note, and identity equal to the saved one.
 */
export function planVegetableFill(prev: readonly KeyedVegetableRow[], rows: readonly MarketImportVegRow[], starter: AggregatorIdentity): {
  base: KeyedVegetableRow[]; filled: MarketImportVegRow[]; added: number; dropped: number;
} {
  const untouched = prev.length === 1
    && !prev[0].price.trim() && !prev[0].note.trim() && prev[0].cropName === '小麦'
    && prev[0].starCode === starter.starCode && prev[0].authorName === starter.authorName && prev[0].gameUid === starter.authorUid;
  const base = untouched ? [] : [...prev];
  const added = Math.max(Math.min(rows.length, 50 - base.length), 0);
  return { base, filled: rows.slice(0, added), added, dropped: rows.length - added };
}

/**
 * Fill callbacks shared by both MarketImageImport dialogs: identity lands only
 * into empty fields, shop names merge through the same dedupe helper the
 * clipboard-era flow used, and vegetable rows prepend onto a blank starter row.
 */
/**
 * Identity card fill as one unit: an invalid payload star code changes
 * nothing. Empty fields are completed only when the form identity is entirely
 * empty, or when at least one non-empty field matches and no non-empty field
 * conflicts (confirmed same player); otherwise keep the original and ask the
 * user to verify.
 */
export function resolveIdentityFill(current: AggregatorIdentity, id: MarketImportIdentity): { next: AggregatorIdentity; changed: boolean; conflict: boolean } {
  const star = normalizeStarCode(id.starCode);
  if (!isValidStarCode(star)) return { next: current, changed: false, conflict: false };
  const nickname = Array.from(id.nickname.trim()).slice(0, 15).join('');
  const uid = id.uid.trim();
  const curStar = normalizeStarCode(current.starCode);
  const curName = current.authorName.trim();
  const curUid = current.authorUid.trim();
  const allEmpty = !curStar && !curName && !curUid;
  if (!allEmpty) {
    const pairs: ReadonlyArray<readonly [string, string]> = [
      [curStar, star],
      [curName, nickname],
      [curUid, uid],
    ];
    const hasMismatch = pairs.some(([cur, inc]) => cur !== '' && inc !== '' && cur !== inc);
    const hasMatch = pairs.some(([cur, inc]) => cur !== '' && inc !== '' && cur === inc);
    if (hasMismatch || !hasMatch) return { next: current, changed: false, conflict: true };
  }
  const next = {
    starCode: curStar ? current.starCode : star,
    authorName: curName ? current.authorName : nickname,
    authorUid: curUid ? current.authorUid : uid,
  };
  return { next, changed: next.starCode !== current.starCode || next.authorName !== current.authorName || next.authorUid !== current.authorUid, conflict: false };
}

export function useMarketImportFill({ t, identity, setIdentity, setNames, namesRef, setVegetables, vegetables, starterIdentity }: {
  t: TFunction;
  identity: AggregatorIdentity;
  setIdentity: Dispatch<SetStateAction<AggregatorIdentity>>;
  setNames: Dispatch<SetStateAction<string>>;
  namesRef: { current: string };
  setVegetables: Dispatch<SetStateAction<KeyedVegetableRow[]>>;
  vegetables: readonly KeyedVegetableRow[];
  starterIdentity: AggregatorIdentity;
}) {
  const applyIdentity = useCallback((id: MarketImportIdentity) => {
    const fill = resolveIdentityFill(identity, id);
    if (fill.conflict) toast.warning(t('aggregator.marketImage.identity_conflict'));
    else if (fill.changed) setIdentity(fill.next);
  }, [identity, setIdentity, t]);

  const onNames = useCallback((names: string[], id: MarketImportIdentity) => {
    const plan = planShopFill(namesRef.current, names);
    if (plan.added > 0) {
      namesRef.current = plan.next;
      setNames(plan.next);
      applyIdentity(id);
    }
    if (plan.capacityFull) toast.warning(t('aggregator.marketImage.capacityFullShop'));
    if (plan.added) toast.success(t('aggregator.marketImage.copiedShop', { count: plan.added }));
    if (plan.duplicates) toast.info(t('aggregator.marketImage.duplicates', { count: plan.duplicates }));
    if (plan.dropped) toast.warning(t('aggregator.marketImage.capacityTruncated', { count: plan.dropped }));
    if (plan.rejected) toast.warning(t('aggregator.marketImage.rejected', { count: plan.rejected }));
  }, [namesRef, setNames, applyIdentity, t]);

  const vegetablesRef = useRef(vegetables);
  vegetablesRef.current = vegetables;
  const commitVegetables = useCallback((next: KeyedVegetableRow[]) => {
    vegetablesRef.current = next;
    setVegetables(next);
  }, [setVegetables]);

  const onRows = useCallback((rows: MarketImportVegRow[], id: MarketImportIdentity) => {
    // Plan from the freshest known rows; no updater side effects, toasts fire
    // synchronously so a capacityFull is shown even when state does not change.
    const plan = planVegetableFill(vegetablesRef.current, rows, starterIdentity);
    if (plan.added === 0) { toast.warning(t('aggregator.marketImage.capacityFullVeg')); return; }
    const owner = buildVegetableOwner(id);
    const filled = plan.filled.map(r => withRowId({
      starCode: owner.starCode,
      authorName: owner.authorName,
      gameUid: owner.gameUid,
      cropName: r.cropName,
      price: r.price,
      note: '',
    }));
    commitVegetables([...plan.base, ...filled]);
    if (plan.dropped) toast.warning(t('aggregator.marketImage.capacityTruncated', { count: plan.dropped }));
    toast.success(t('aggregator.marketImage.copiedVegetable', { count: plan.added }));
  }, [starterIdentity, commitVegetables, t]);

  return { onNames, onRows };
}

/**
 * Import lifecycle for PublishDialog: desktop/cn gating, form generation bumps
 * (reset, close, publish) that invalidate in-flight recognitions, and the
 * importing busy flag used to disable submission while a picture is parsed.
 */
export function useMarketImportLifecycle({ t, identity, setIdentity, setNames, namesRef, setVegetables, vegetables, starterIdentity, busy }: {
  t: TFunction;
  identity: AggregatorIdentity;
  setIdentity: Dispatch<SetStateAction<AggregatorIdentity>>;
  setNames: Dispatch<SetStateAction<string>>;
  namesRef: { current: string };
  setVegetables: Dispatch<SetStateAction<KeyedVegetableRow[]>>;
  vegetables: readonly KeyedVegetableRow[];
  starterIdentity: AggregatorIdentity;
  busy: boolean;
}) {
  const cnServerMarket = useAppStore((state) => sourceForServer(state.gameServer) === 'cn');
  // Desktop-only feature: the LAN web client has no import route (keeps the
  // store hook unconditional while gating on isTauri).
  const enabled = isTauri() && cnServerMarket;
  const [importGen, setImportGen] = useState(0);
  const [importing, setImporting] = useState(false);
  const bump = useCallback(() => setImportGen(gen => gen + 1), []);
  const fill = useMarketImportFill({ t, identity, setIdentity, setNames, namesRef, setVegetables, vegetables, starterIdentity });
  const node = (channel: 'shop' | 'vegetable_price') => enabled
    ? <MarketImageImport
      channel={channel}
      disabled={busy}
      generation={importGen}
      onBusyChange={setImporting}
      onNames={fill.onNames}
      onRows={fill.onRows}
    />
    : null;
  return { importing, bump, shop: node('shop'), vegetable_price: node('vegetable_price') };
}
