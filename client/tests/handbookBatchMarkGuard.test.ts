import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CreatureWorkbenchModal } from '@/components/CreatureWorkbenchModal';
import { FlowerWorkbenchModal } from '@/components/FlowerWorkbenchModal';
import { NeighborWorkbenchModal } from '@/components/NeighborWorkbenchModal';
import { creatures } from '@/utils/handbookCreatures';
import { flowerKey, getFamilyColorTiers } from '@/utils/flowerHybrid';
import { neighbors } from '@/utils/handbookNeighbors';
import i18n, { setLanguage } from '@/i18n';
import { makeWorkbenchDom, WorkbenchEvent, type WorkbenchElement } from './stubs/workbenchDom';

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  info: vi.fn(),
  dismiss: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: toastMocks,
}));

vi.mock('@/components/handbook/HandbookItemIcon', () => ({ HandbookItemIcon: () => null }));

interface ToastActionOption {
  duration?: number;
  action?: {
    label: string;
    onClick: () => void;
  };
}

let dom: ReturnType<typeof makeWorkbenchDom>;
let root: Root;
let onClose: ReturnType<typeof vi.fn>;
let storage: Map<string, string>;

function createMemoryStorage(backing: Map<string, string>): Storage {
  return {
    get length() {
      return backing.size;
    },
    clear() {
      backing.clear();
    },
    getItem(key: string) {
      return backing.has(key) ? backing.get(key)! : null;
    },
    key(index: number) {
      return Array.from(backing.keys())[index] ?? null;
    },
    removeItem(key: string) {
      backing.delete(key);
    },
    setItem(key: string, value: string) {
      backing.set(key, String(value));
    },
  };
}

beforeEach(async () => {
  setLanguage('zh-CN');
  toastMocks.success.mockReset();
  toastMocks.info.mockReset();
  toastMocks.dismiss.mockReset();
  let nextToastId = 1;
  toastMocks.success.mockImplementation(() => nextToastId++);

  storage = new Map<string, string>();
  dom = makeWorkbenchDom();
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('document', dom.document);
  vi.stubGlobal('window', dom.document.defaultView);
  vi.stubGlobal('localStorage', createMemoryStorage(storage));
  vi.stubGlobal('requestAnimationFrame', dom.scheduleFrame);
  vi.stubGlobal('cancelAnimationFrame', dom.cancelFrame);
  onClose = vi.fn();

  const container = dom.document.body.appendChild(dom.document.createElement('div'));
  const { createRoot } = await import('react-dom/client');
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(async () => {
  await React.act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function render(element: React.ReactElement) {
  await React.act(async () => root.render(element));
  dom.flushFrames();
}

const buttons = () => dom.document.body.elements('button');
const text = (element: WorkbenchElement) => element.textContent.trim();

function batchButton() {
  const target = buttons().find(
    (entry) => entry.getAttribute('data-testid') === 'handbook-batch-mark-btn',
  );
  expect(target, 'handbook-batch-mark-btn').toBeDefined();
  return target!;
}

function button(match: string | RegExp) {
  const target = buttons().find((entry) =>
    typeof match === 'string' ? text(entry) === match : match.test(text(entry)),
  );
  expect(target, `button ${match}`).toBeDefined();
  return target!;
}

function confirmDialogs() {
  return dom.document.body
    .elements('div')
    .filter(
      (entry) =>
        entry.getAttribute('role') === 'dialog' &&
        entry.getAttribute('aria-label') === i18n.t('handbook.batchClearConfirmTitle'),
    );
}

async function click(target: WorkbenchElement) {
  await React.act(async () => target.click());
  dom.flushFrames();
}

async function escape() {
  await React.act(async () => dom.document.escape());
  dom.flushFrames();
}

async function pressEnter() {
  await React.act(async () => {
    dom.document.dispatchEvent(new WorkbenchEvent('keydown', 'Enter'));
  });
  dom.flushFrames();
}

function readStoredList(key: string): string[] {
  const raw = storage.get(key);
  return raw ? (JSON.parse(raw) as string[]) : [];
}

function lastToastUndo(): () => void {
  const calls = toastMocks.success.mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  const options = calls[calls.length - 1][1] as ToastActionOption | undefined;
  expect(options?.action?.label).toBe(i18n.t('handbook.batchUndo'));
  return options!.action!.onClick;
}

describe('handbook batch mark/clear guard (#996)', () => {
  it('protects scanned creature progress from accidental batch clear, supports undo on mark and clear, and ignores Enter on confirm dialog', async () => {
    const storageKey = 'maapetit-creature-owned-v1';
    const scannedIds = creatures.slice(0, 5).map((item) => item.id);
    storage.set(storageKey, JSON.stringify(scannedIds));

    await render(React.createElement(CreatureWorkbenchModal, { open: true, onClose, variant: 'page' }));

    // 1. Button starts in batch-mark mode with clear non-filter wording.
    expect(text(batchButton())).toBe(i18n.t('handbook.markAll'));
    expect(text(batchButton())).not.toContain('取消筛选');
    expect(batchButton().getAttribute('data-batch-action')).toBe('mark');

    // 2. Normal batch mark marks all remaining visible creatures and offers delta undo.
    await click(batchButton());
    expect(readStoredList(storageKey)).toHaveLength(creatures.length);
    expect(text(batchButton())).toBe(i18n.t('handbook.unmarkAll'));
    expect(text(batchButton())).not.toContain('取消筛选');
    expect(batchButton().getAttribute('data-batch-action')).toBe('clear');
    expect(batchButton().className).toContain('text-error');

    const addedCount = creatures.length - scannedIds.length;
    expect(toastMocks.success).toHaveBeenLastCalledWith(
      i18n.t('handbook.batchMarkedToast', { count: addedCount }),
      expect.objectContaining({ duration: 8000 }),
    );

    // Undo after batch mark removes ONLY the newly added items and preserves the 5 scanned ones.
    const undoMark = lastToastUndo();
    await React.act(async () => undoMark());
    dom.flushFrames();
    expect(new Set(readStoredList(storageKey))).toEqual(new Set(scannedIds));
    expect(text(batchButton())).toBe(i18n.t('handbook.markAll'));

    // Re-apply batch mark so all are marked and we can test the clear guard.
    await click(batchButton());
    expect(readStoredList(storageKey)).toHaveLength(creatures.length);

    // 3. Clicking clear does NOT immediately wipe progress; it opens ConfirmDialog.
    await click(batchButton());
    expect(readStoredList(storageKey)).toHaveLength(creatures.length);
    expect(confirmDialogs()).toHaveLength(1);
    expect(text(confirmDialogs()[0])).toContain(
      i18n.t('handbook.batchClearConfirmMessage', { count: creatures.length }),
    );
    // Initial focus rests safely on Cancel, and pressing Enter must NOT trigger destructive confirm.
    const cancelBtn = button(i18n.t('common.cancel'));
    expect(dom.document.activeElement).toBe(cancelBtn);
    await pressEnter();
    expect(confirmDialogs()).toHaveLength(1);
    expect(readStoredList(storageKey)).toHaveLength(creatures.length);

    // 4. Pressing Escape cancels only the confirm dialog without closing the parent modal or clearing data.
    await escape();
    expect(confirmDialogs()).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();
    expect(readStoredList(storageKey)).toHaveLength(creatures.length);

    // 5. Clicking Cancel also keeps all progress intact.
    await click(batchButton());
    expect(confirmDialogs()).toHaveLength(1);
    await click(button(i18n.t('common.cancel')));
    expect(confirmDialogs()).toHaveLength(0);
    expect(readStoredList(storageKey)).toHaveLength(creatures.length);

    // 6. Explicitly confirming clears progress and provides one-click Undo to restore all entries.
    await click(batchButton());
    const confirmBtn = button(
      i18n.t('handbook.batchClearConfirmAction', { count: creatures.length }),
    );
    expect(confirmBtn.className).toContain('mp-btn-danger');
    await click(confirmBtn);

    expect(confirmDialogs()).toHaveLength(0);
    expect(readStoredList(storageKey)).toHaveLength(0);
    expect(text(batchButton())).toBe(i18n.t('handbook.markAll'));
    expect(toastMocks.success).toHaveBeenLastCalledWith(
      i18n.t('handbook.batchClearedToast', { count: creatures.length }),
      expect.objectContaining({ duration: 8000 }),
    );

    const undoClear = lastToastUndo();
    await React.act(async () => undoClear());
    dom.flushFrames();
    expect(readStoredList(storageKey)).toHaveLength(creatures.length);
    expect(text(batchButton())).toBe(i18n.t('handbook.unmarkAll'));

    // Second undo click is a no-op (idempotent).
    const infoCallsBefore = toastMocks.info.mock.calls.length;
    await React.act(async () => undoClear());
    expect(toastMocks.info.mock.calls.length).toBe(infoCallsBefore);
  });

  it('keeps undo working when clearing empties the filtered "owned" view', async () => {
    const storageKey = 'maapetit-neighbor-met-v1';
    const initialMet = neighbors.slice(0, 3).map((item) => item.id);
    storage.set(storageKey, JSON.stringify(initialMet));

    await render(React.createElement(NeighborWorkbenchModal, { open: true, onClose, variant: 'page' }));

    // Filter to "met" (已认识): all 3 visible items are owned, so button enters clear mode.
    await click(button(`${i18n.t('handbook.met')} 3`));
    expect(text(batchButton())).toBe(i18n.t('handbook.unmarkAll'));

    // Single click must NOT wipe the 3 met neighbors.
    await click(batchButton());
    expect(confirmDialogs()).toHaveLength(1);
    expect(readStoredList(storageKey)).toHaveLength(3);

    // Confirm clears all 3; visible list becomes empty, button hides, yet component stays mounted for Undo!
    await click(button(i18n.t('handbook.batchClearConfirmAction', { count: 3 })));
    expect(readStoredList(storageKey)).toHaveLength(0);
    expect(
      buttons().some((entry) => entry.getAttribute('data-testid') === 'handbook-batch-mark-btn'),
    ).toBe(false);

    // Clicking Undo in the toast still restores all 3 met neighbors.
    const undoClear = lastToastUndo();
    await React.act(async () => undoClear());
    dom.flushFrames();
    expect(new Set(readStoredList(storageKey))).toEqual(new Set(initialMet));
    expect(text(batchButton())).toBe(i18n.t('handbook.unmarkAll'));
  });

  it('enforces the same confirmation guard and undo flow in FlowerWorkbenchModal and fixes empty-list label', async () => {
    const storageKey = 'maapetit-flower-owned-v1';
    const moonRoseTiers = getFamilyColorTiers('moon_rose');
    const moonRoseKeys = moonRoseTiers.map(({ color }) => flowerKey('moon_rose', color));
    // Start with only the first color owned.
    storage.set(storageKey, JSON.stringify([moonRoseKeys[0]]));

    await render(React.createElement(FlowerWorkbenchModal, { open: true, onClose, variant: 'page' }));

    expect(text(batchButton())).toBe(i18n.t('handbook.markAll'));

    // Batch mark fills all colors of the selected family.
    await click(batchButton());
    expect(new Set(readStoredList(storageKey))).toEqual(new Set(moonRoseKeys));
    expect(text(batchButton())).toBe(i18n.t('handbook.unmarkAll'));

    // Clicking clear opens confirmation dialog and does NOT delete owned flowers immediately.
    await click(batchButton());
    expect(confirmDialogs()).toHaveLength(1);
    expect(new Set(readStoredList(storageKey))).toEqual(new Set(moonRoseKeys));

    // Confirming clears all visible moon_rose colors; undo brings them back.
    await click(button(i18n.t('handbook.batchClearConfirmAction', { count: moonRoseKeys.length })));
    expect(readStoredList(storageKey)).toHaveLength(0);

    const undoClear = lastToastUndo();
    await React.act(async () => undoClear());
    dom.flushFrames();
    expect(new Set(readStoredList(storageKey))).toEqual(new Set(moonRoseKeys));

    // Searching for a nonexistent flower empties visibleColors; button stays disabled with markAll label (not unmarkAll).
    const search = dom.document.body
      .elements('input')
      .find((entry) => entry.getAttribute('placeholder') === i18n.t('flowerWorkbench.searchPlaceholder'))!;
    expect(search).toBeDefined();
    await React.act(async () => search.input('zzz-nonexistent-flower'));
    dom.flushFrames();
    expect(batchButton().getAttribute('disabled')).not.toBeNull();
    expect(text(batchButton())).toBe(i18n.t('handbook.markAll'));
  });

  it('works identically across locales using the real i18n instance', async () => {
    setLanguage('en-US');
    const storageKey = 'maapetit-neighbor-met-v1';
    const allIds = neighbors.map((item) => item.id);
    storage.set(storageKey, JSON.stringify(allIds));

    await render(React.createElement(NeighborWorkbenchModal, { open: true, onClose }));

    expect(text(batchButton())).toBe(i18n.t('handbook.unmarkAll'));
    await click(batchButton());
    expect(confirmDialogs()).toHaveLength(1);
    expect(text(confirmDialogs()[0])).toContain(
      i18n.t('handbook.batchClearConfirmMessage', { count: allIds.length }),
    );
    await click(button(i18n.t('common.cancel')));
    expect(confirmDialogs()).toHaveLength(0);
    expect(readStoredList(storageKey)).toHaveLength(allIds.length);
  });
});
