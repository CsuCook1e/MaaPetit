import { autoUpdate } from '@floating-ui/dom';
import { useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import clsx from 'clsx';
import { ModalPortal } from './Modal';

export const popoverSurface = 'mxu-overlay-surface fixed rounded-lg border border-border bg-bg-elevated shadow-[var(--mp-shadow-popover)]';

function positionDropdown(anchor: HTMLElement, panel: HTMLElement) {
  return autoUpdate(anchor, panel, () => {
    const rect = anchor.getBoundingClientRect();
    const margin = 8;
    const below = window.innerHeight - rect.bottom - 2 * margin;
    const above = rect.top - 2 * margin;
    const up = below < panel.scrollHeight && above > below;
    panel.style.left = Math.max(margin, Math.min(rect.left, window.innerWidth - panel.offsetWidth - margin)) + 'px';
    panel.style.maxHeight = Math.max(0, up ? above : below) + 'px';
    panel.style.top = up ? 'auto' : rect.bottom + margin + 'px';
    panel.style.bottom = up ? window.innerHeight - rect.top + margin + 'px' : 'auto';
  });
}

export interface AnchoredPopoverProps {
  anchorRef: RefObject<HTMLButtonElement | null>;
  position?: (anchor: HTMLElement, panel: HTMLElement) => () => void;
  id?: string;
  label: string;
  className: string;
  onClose: () => void;
  children: ReactNode;
}

export function AnchoredPopover({
  anchorRef, position = positionDropdown, id, label, className, onClose, children,
}: AnchoredPopoverProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (anchorRef.current && panelRef.current) {
      if (anchorRef.current.matches(':focus-visible')) panelRef.current.focus({ preventScroll: true });
      return position(anchorRef.current, panelRef.current);
    }
  }, [anchorRef, position]);

  useEffect(() => {
    const outside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!anchorRef.current?.contains(target) && !panelRef.current?.contains(target)) onClose();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        anchorRef.current?.focus();
        onClose();
      }
    };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', escape);
    // Click-through windows lose focus without receiving a mouse event.
    window.addEventListener('blur', onClose);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('blur', onClose);
    };
  }, [anchorRef, onClose]);

  return (
    <ModalPortal>
      <div id={id} ref={panelRef} role="dialog" tabIndex={-1} aria-label={label}
        className={clsx(popoverSurface, 'z-[300] max-w-[calc(100vw-16px)] max-h-[calc(100vh-16px)] overflow-y-auto', className)}>
        {children}
      </div>
    </ModalPortal>
  );
}
