import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeWorkbenchDom, WorkbenchElement } from './stubs/workbenchDom';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue('') }));
vi.mock('@tauri-apps/plugin-opener', () => ({ revealItemInDir: vi.fn().mockResolvedValue(undefined) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/utils/paths', () => ({ isTauri: () => false }));
vi.mock('@/stores/appStore', () => {
  const state = { activeInstanceId: null, instances: [] };
  const useAppStore = Object.assign((selector: (value: typeof state) => unknown) => selector(state), {
    getState: () => state,
  });
  return { useAppStore };
});
vi.mock('@/services/routeStudioService', () => ({
  deleteUserRoute: vi.fn().mockResolvedValue(undefined),
  discardRecording: vi.fn(),
  listRoutes: vi.fn().mockResolvedValue({ user: [], builtin: [] }),
  readLocalFile: vi.fn().mockResolvedValue('{"maps":[]}'),
  readRoute: vi.fn(),
  runRoute: vi.fn().mockResolvedValue(undefined),
  saveUserRoute: vi.fn().mockResolvedValue(''),
  startRecording: vi.fn().mockResolvedValue(undefined),
  stopRouteSession: vi.fn(),
  useRouteStudioStore: () => ({ status: 'idle', recording: null, finished: null }),
}));
vi.mock('@/components/routes/RouteMapCanvas', () => ({
  RouteMapCanvas: React.forwardRef(() => null),
}));
vi.mock('@/components/ui/Slider', () => ({ Slider: () => null }));
vi.mock('@/components/ui/SelectDropdown', () => ({ SelectDropdown: () => null }));
vi.mock('@/components/ConfirmDialog', () => ({ ConfirmDialog: () => null }));

import {
  hasOpenBlockingModal,
  resolveRouteEditorShortcut,
  RouteEditorPage,
} from '@/components/routes/RouteEditorPage';

class MockHTMLElement {
  tagName: string;
  isContentEditable: boolean;

  constructor(tagName: string, isContentEditable = false) {
    this.tagName = tagName;
    this.isContentEditable = isContentEditable;
  }
}

function makeEvent(overrides: Partial<{
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented: boolean;
  isComposing: boolean;
  target: EventTarget | null;
}> = {}) {
  return {
    key: 'a',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
    isComposing: false,
    target: null,
    ...overrides,
  };
}

function makeMockModal(containsTarget?: unknown) {
  return {
    contains: (node: unknown) => node === containsTarget,
  } as unknown as Element;
}

describe('RouteEditorPage shortcut guards', () => {
  beforeEach(() => {
    vi.stubGlobal('HTMLElement', MockHTMLElement);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('resolveRouteEditorShortcut', () => {
    const active = { hasBlockingModal: false, selected: 1, readOnly: false };

    it('resolves normal editor shortcuts', () => {
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'z', ctrlKey: true }), active)).toBe('undo');
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'Z', metaKey: true }), active)).toBe('undo');
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'z', ctrlKey: true, shiftKey: true }), active)).toBe('redo');
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'z', metaKey: true, shiftKey: true }), active)).toBe('redo');
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'y', ctrlKey: true }), active)).toBe('redo');
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'Y', metaKey: true }), active)).toBe('redo');
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'Delete' }), active)).toBe('delete');
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'Backspace' }), active)).toBe('delete');
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'Escape' }), active)).toBe('escape');
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'a' }), active)).toBe('toggleAdd');
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'A' }), active)).toBe('toggleAdd');
    });

    it('does not toggle Add tool for Ctrl+A, Cmd+A, or Alt+A', () => {
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'a', ctrlKey: true }), active)).toBeNull();
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'a', metaKey: true }), active)).toBeNull();
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'a', altKey: true }), active)).toBeNull();
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'A', metaKey: true }), active)).toBeNull();
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'A', altKey: true }), active)).toBeNull();
    });

    it('ignores modified Delete/Backspace and AltGr undo/redo combos', () => {
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'Delete', ctrlKey: true }), active)).toBeNull();
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'Backspace', metaKey: true }), active)).toBeNull();
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'Backspace', altKey: true }), active)).toBeNull();
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'z', ctrlKey: true, altKey: true }), active)).toBeNull();
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'y', ctrlKey: true, altKey: true }), active)).toBeNull();
    });

    it('suppresses Delete/Backspace when nothing is selected or route is read-only', () => {
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'Delete' }), { ...active, selected: null })).toBeNull();
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'Backspace' }), { ...active, readOnly: true })).toBeNull();
    });

    it('suppresses all shortcuts when a blocking modal is open', () => {
      const blocked = { ...active, hasBlockingModal: true };
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'Delete' }), blocked)).toBeNull();
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'Backspace' }), blocked)).toBeNull();
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'z', ctrlKey: true }), blocked)).toBeNull();
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'y', ctrlKey: true }), blocked)).toBeNull();
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'a' }), blocked)).toBeNull();
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'Escape' }), blocked)).toBeNull();
    });

    it('suppresses shortcuts when defaultPrevented or isComposing is true', () => {
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'a', defaultPrevented: true }), active)).toBeNull();
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'Delete', defaultPrevented: true }), active)).toBeNull();
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'Escape', isComposing: true }), active)).toBeNull();
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'z', ctrlKey: true, isComposing: true }), active)).toBeNull();
    });

    it('suppresses shortcuts inside input, select, textarea, and contentEditable targets', () => {
      for (const target of [
        new MockHTMLElement('INPUT'),
        new MockHTMLElement('SELECT'),
        new MockHTMLElement('TEXTAREA'),
        new MockHTMLElement('input'),
        new MockHTMLElement('DIV', true),
      ]) {
        expect(resolveRouteEditorShortcut(makeEvent({ key: 'a', target: target as unknown as EventTarget }), active)).toBeNull();
        expect(resolveRouteEditorShortcut(makeEvent({ key: 'Delete', target: target as unknown as EventTarget }), active)).toBeNull();
        expect(resolveRouteEditorShortcut(makeEvent({ key: 'z', ctrlKey: true, target: target as unknown as EventTarget }), active)).toBeNull();
        expect(resolveRouteEditorShortcut(makeEvent({ key: 'Escape', target: target as unknown as EventTarget }), active)).toBeNull();
      }
    });

    it('safely handles null and non-HTMLElement targets', () => {
      const nonHtmlTarget = { tagName: 'svg' } as unknown as EventTarget;
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'a', target: null }), active)).toBe('toggleAdd');
      expect(resolveRouteEditorShortcut(makeEvent({ key: 'a', target: nonHtmlTarget }), active)).toBe('toggleAdd');
    });
  });

  describe('hasOpenBlockingModal', () => {
    it('returns false when no modal matches', () => {
      const querySelectorAll = vi.fn().mockReturnValue([]);
      vi.stubGlobal('document', { querySelectorAll });
      expect(hasOpenBlockingModal(null)).toBe(false);
      expect(querySelectorAll).toHaveBeenCalledWith(
        '[role="dialog"], [aria-modal="true"], [data-mp-blocking-modal="true"], dialog[open]',
      );
    });

    it('returns true for external or nested modals and false for an enclosing container', () => {
      const editorRoot = {} as Element;
      const enclosing = makeMockModal(editorRoot);
      const external = makeMockModal(undefined);

      vi.stubGlobal('document', { querySelectorAll: vi.fn().mockReturnValue([enclosing]) });
      expect(hasOpenBlockingModal(editorRoot)).toBe(false);

      vi.stubGlobal('document', { querySelectorAll: vi.fn().mockReturnValue([enclosing, external]) });
      expect(hasOpenBlockingModal(editorRoot)).toBe(true);

      vi.stubGlobal('document', { querySelectorAll: vi.fn().mockReturnValue([external]) });
      expect(hasOpenBlockingModal(editorRoot)).toBe(true);
    });
  });

  describe('mounted RouteEditorPage keydown handler', () => {
    it('blocks tool toggling when an external dialog exists or Cmd+A/Alt+A is pressed', async () => {
      const dom = makeWorkbenchDom();
      let hasExternalDialog = false;
      Object.assign(dom.document, {
        querySelectorAll: (selector: string) => {
          if (hasExternalDialog && selector.includes('[role="dialog"]')) {
            return [makeMockModal(undefined)];
          }
          return [];
        },
      });

      vi.stubGlobal('React', React);
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      vi.stubGlobal('document', dom.document);
      vi.stubGlobal('window', dom.document.defaultView);
      vi.stubGlobal('HTMLElement', WorkbenchElement);
      vi.stubGlobal('requestAnimationFrame', dom.scheduleFrame);
      vi.stubGlobal('cancelAnimationFrame', dom.cancelFrame);
      Object.assign(dom.document.defaultView, { HTMLElement: WorkbenchElement });

      const container = dom.document.body.appendChild(dom.document.createElement('div'));
      const { createRoot } = await import('react-dom/client');
      const root = createRoot(container as unknown as HTMLElement);

      const getAddButton = () => dom.document.body.elements('button')
        .find((el) => el.getAttribute('aria-pressed') !== null && el.getAttribute('aria-label')?.toLowerCase().includes('add'));

      const dispatchKey = async (key: string, init: Record<string, unknown> = {}) => {
        const event = Object.assign(new Event('keydown', { cancelable: true }), {
          key,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          isComposing: false,
          ...init,
        });
        await React.act(async () => {
          dom.document.defaultView.dispatchEvent(event);
        });
        return event;
      };

      try {
        await React.act(async () => {
          root.render(React.createElement(RouteEditorPage, { onClose: vi.fn() }));
        });
        dom.flushFrames();

        const addButton = getAddButton();
        expect(addButton).toBeDefined();
        expect(addButton?.getAttribute('aria-pressed')).toBe('false');

        // Cmd+A and Alt+A must not toggle the Add tool
        await dispatchKey('a', { metaKey: true });
        expect(getAddButton()?.getAttribute('aria-pressed')).toBe('false');
        await dispatchKey('a', { altKey: true });
        expect(getAddButton()?.getAttribute('aria-pressed')).toBe('false');

        // External modal blocks 'a'
        hasExternalDialog = true;
        await dispatchKey('a');
        expect(getAddButton()?.getAttribute('aria-pressed')).toBe('false');

        // Once modal closes, plain 'a' toggles the Add tool on and Escape resets it
        hasExternalDialog = false;
        await dispatchKey('a');
        expect(getAddButton()?.getAttribute('aria-pressed')).toBe('true');

        await dispatchKey('Escape');
        expect(getAddButton()?.getAttribute('aria-pressed')).toBe('false');
      } finally {
        await React.act(async () => root.unmount());
      }
    });
  });
});
