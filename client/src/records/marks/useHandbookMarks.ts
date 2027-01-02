/** The marks of a handbook on a page. The player may tick and untick anything; an open page follows what is changed elsewhere. */
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { lastRead } from '@/records/account';
import { useRecordNotice } from '@/records/account/store';
import { changedMarkIds, differenceOf, marksOf, type Handbook, type Marked, type MarkId } from './handbookMarks';
import { loadMarks, rememberOverrides, tick, useMarksStore } from './handbookMarksStore';

function useMarksRecord(open: boolean) {
  useEffect(() => { if (open) void loadMarks(); }, [open]);
  return useMarksStore();
}

/** What is marked in a handbook, for a page that only looks. Null as long as it is not known, and as long as the handbook is not loaded */
export function useMarks<Id extends MarkId>(handbook: Handbook<Id> | undefined): Marked<Id> {
  const { record } = useMarksRecord(handbook !== undefined);
  return useMemo(() => (handbook && record ? marksOf(record, handbook).marked : null), [handbook, record]);
}

/**
 * What the page of a handbook works with. `marked` is null before anything was read; when it cannot be read any more, it is what was there before. A tick
 * shows at once, and no more when it could not be saved: whoever speaks of it waits until it is. `notice`: what the page says of the marks.
 */
export function useEditableMarks<Id extends MarkId>(handbook: Handbook<Id> | undefined, open: boolean, change: typeof tick<Id> = tick) {
  const record = lastRead(useMarksRecord(open && handbook !== undefined));
  const notice = useRecordNotice(useMarksStore);
  const marked = useMemo((): Marked<Id> => (handbook && record ? marksOf(record, handbook).marked : null), [handbook, record]);
  const setMarked = useCallback((next: ReadonlySet<Id> | ((previous: ReadonlySet<Id>) => ReadonlySet<Id>)): Promise<boolean> => {
    if (!handbook) return Promise.resolve(false);
    // Several ticks may come before the page is drawn again
    const now = lastRead(useMarksStore.getState());
    const before = now ? marksOf(now, handbook).marked : new Set<Id>();
    return tick(handbook, differenceOf(before, typeof next === 'function' ? next(before) : next));
  }, [handbook]);
  const accountKey = record?.accountKey;
  const mark = useCallback(async (ids: readonly Id[], on: boolean, expected = accountKey) => {
    if (!handbook) return null;
    const now = useMarksStore.getState().record;
    if (!now || now.accountKey !== accountKey || accountKey !== expected) return null;
    const changed = changedMarkIds(marksOf(now, handbook).marked, ids, on);
    if (!changed.length) return changed;
    const saved = await change(handbook, on ? { add: changed, remove: [] } : { add: [], remove: changed }, accountKey);
    return saved ? changed : null;
  }, [accountKey, handbook, change]);
  const unmarked = useMemo(() => (handbook?.unmarked && record ? marksOf(record, handbook.unmarked).marked : null), [handbook, record]);
  return { marked, unmarked, setMarked, mark, accountKey, notice };
}

/** `marked` with these ticked, or unticked */
export function ticked<Id extends MarkId>(marked: ReadonlySet<Id>, ids: Iterable<Id>, on: boolean): ReadonlySet<Id> {
  const next = new Set(marked);
  for (const id of ids) {
    if (on) next.add(id);
    else next.delete(id);
  }
  return next;
}

/** The ticks on the page of a handbook. A single one can be undone in the message about it, where `getLabel` names the thing. `marked` and `notice`: as above */
export function useHandbookMarks(
  handbook: Handbook | undefined, open: boolean, getLabel?: (id: string) => string | undefined,
  // An additional rule for this handbook must apply to single ticks, batches and undo alike.
  change: typeof tick<string> = tick,
) {
  const { t } = useTranslation();
  const { marked, unmarked, mark: markBatch, notice, accountKey: whose } = useEditableMarks(handbook, open, change);
  const openRef = useRef(false);
  const toastId = handbook ? `workbench-progress-${handbook.id}` : '';
  const toastActive = useRef(false);
  const dismissToast = () => {
    if (!toastActive.current || !toastId) return;
    toastActive.current = false;
    toast.dismiss?.(toastId);
  };

  useEffect(() => {
    openRef.current = open;
    return () => {
      openRef.current = false;
      dismissToast();
    };
  }, [open, toastId]);

  /** Whose marks are shown. Whoever undoes a tick does so for that account, though the page may show another one by then */
  const mark = useCallback((ids: readonly string[], on: boolean): Promise<boolean> =>
    (handbook ? change(handbook, { add: on ? ids : [], remove: on ? [] : ids }, whose) : Promise.resolve(false)), [change, handbook, whose]);

  const markWithUndo = useCallback(async (ids: readonly string[], on: boolean): Promise<false | (() => Promise<boolean>)> => {
    if (!handbook) return false;
    const undo = handbook.unmarked ? rememberOverrides(handbook, ids, whose) : () => mark(ids, !on);
    if (!undo || !(await mark(ids, on))) return false;
    return undo;
  }, [handbook, mark, whose]);

  /** Some handbooks also infer a mark from other records and have their own wording for a change. */
  const toggle = useCallback(async (id: string, item?: string | { inferred: boolean; message: string }): Promise<boolean> => {
    if (!handbook) return false;
    const now = lastRead(useMarksStore.getState());
    const was = (typeof item === 'object' && item.inferred) || (now !== null && marksOf(now, handbook).marked.has(id));
    const undo = await markWithUndo([id], !was);
    if (!undo) return false;
    if (!openRef.current) return true;
    const itemLabel = typeof item === 'string' ? item : getLabel?.(id);
    toastActive.current = true;
    toast(typeof item === 'object' ? item.message : itemLabel
      ? t('common.workbenchProgressChangedItem', { name: itemLabel, defaultValue: `已更新「${itemLabel}」的收集状态` })
      : t('common.workbenchProgressChanged', '已更新收集状态'), {
        id: toastId,
        duration: 5000,
        action: {
          label: t('common.undo', '撤销'),
          onClick: () => {
            if (openRef.current) void undo();
          },
        },
      });
    return true;
  }, [getLabel, handbook, markWithUndo, t, toastId]);

  return { marked, unmarked, notice, toggle, mark, markWithUndo, accountKey: whose, markBatch };
}
