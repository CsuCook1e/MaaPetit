import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import clsx from 'clsx';
import { ConfirmDialog } from '../ConfirmDialog';

export interface HandbookBatchMarkButtonProps {
  ids: readonly string[];
  owned: ReadonlySet<string>;
  onApply: (ids: readonly string[], checked: boolean) => void;
  className?: string;
  showWhenEmpty?: boolean;
}

export function HandbookBatchMarkButton({
  ids,
  owned,
  onApply,
  className,
  showWhenEmpty = false,
}: HandbookBatchMarkButtonProps) {
  const { t } = useTranslation();
  const [pendingClearIds, setPendingClearIds] = useState<string[] | null>(null);
  const onApplyRef = useRef(onApply);
  const ownedRef = useRef(owned);
  const mountedRef = useRef(true);
  const activeToastIdRef = useRef<string | number | undefined>(undefined);
  const toastSeqRef = useRef(0);

  onApplyRef.current = onApply;
  ownedRef.current = owned;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      toastSeqRef.current += 1;
      const toastId = activeToastIdRef.current;
      activeToastIdRef.current = undefined;
      if (toastId !== undefined) {
        void import('sonner')
          .then(({ toast }) => toast.dismiss?.(toastId))
          .catch(() => undefined);
      }
    };
  }, []);

  const uniqueIds = useMemo(() => Array.from(new Set(ids)), [ids]);
  const allOwned = uniqueIds.length > 0 && uniqueIds.every((id) => owned.has(id));

  const showUndoToast = (
    message: string,
    changedIds: readonly string[],
    undoChecked: boolean,
  ) => {
    const seq = ++toastSeqRef.current;
    const prevToastId = activeToastIdRef.current;
    activeToastIdRef.current = undefined;
    const undoLabel = t('handbook.batchUndo');
    const undoneMessage = t('handbook.batchUndoneToast', { count: changedIds.length });

    void import('sonner')
      .then(({ toast }) => {
        if (prevToastId !== undefined) {
          toast.dismiss?.(prevToastId);
        }
        if (!mountedRef.current || toastSeqRef.current !== seq) return;
        let undone = false;
        activeToastIdRef.current = toast.success(message, {
          duration: 8000,
          action: {
            label: undoLabel,
            onClick: () => {
              if (undone || !mountedRef.current) return;
              undone = true;
              onApplyRef.current(changedIds, undoChecked);
              toast.info(undoneMessage);
            },
          },
        });
      })
      .catch(() => undefined);
  };

  const handleClick = () => {
    if (uniqueIds.length === 0) return;

    if (!allOwned) {
      const addedIds = uniqueIds.filter((id) => !owned.has(id));
      if (addedIds.length === 0) return;
      onApply(addedIds, true);
      showUndoToast(
        t('handbook.batchMarkedToast', { count: addedIds.length }),
        addedIds,
        false,
      );
      return;
    }

    const clearIds = uniqueIds.filter((id) => owned.has(id));
    if (clearIds.length === 0) return;
    setPendingClearIds(clearIds);
  };

  const handleConfirmClear = () => {
    const targetIds = (pendingClearIds ?? []).filter((id) => ownedRef.current.has(id));
    setPendingClearIds(null);
    if (targetIds.length === 0) return;
    onApplyRef.current(targetIds, false);
    showUndoToast(
      t('handbook.batchClearedToast', { count: targetIds.length }),
      targetIds,
      true,
    );
  };

  const shouldRenderButton = showWhenEmpty || uniqueIds.length > 0;

  return (
    <>
      {shouldRenderButton && (
        <button
          type="button"
          data-testid="handbook-batch-mark-btn"
          data-batch-action={allOwned ? 'clear' : 'mark'}
          disabled={uniqueIds.length === 0}
          data-mp-tooltip={
            uniqueIds.length > 0
              ? t(allOwned ? 'handbook.unmarkAllTip' : 'handbook.markAllTip', {
                  count: uniqueIds.length,
                })
              : undefined
          }
          className={clsx(
            'mp-btn mp-btn-sm',
            allOwned && 'border-error/40 text-error hover:bg-error/10',
            className,
          )}
          onClick={handleClick}
        >
          {t(allOwned ? 'handbook.unmarkAll' : 'handbook.markAll')}
        </button>
      )}
      <ConfirmDialog
        open={pendingClearIds !== null}
        title={t('handbook.batchClearConfirmTitle')}
        message={t('handbook.batchClearConfirmMessage', {
          count: pendingClearIds?.length ?? 0,
        })}
        confirmText={t('handbook.batchClearConfirmAction', {
          count: pendingClearIds?.length ?? 0,
        })}
        cancelText={t('common.cancel')}
        destructive
        confirmOnEnter={false}
        onConfirm={handleConfirmClear}
        onCancel={() => setPendingClearIds(null)}
      />
    </>
  );
}
