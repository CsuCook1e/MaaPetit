import { win32 } from 'node:path';
import * as React from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import i18n from '@/i18n';
import { PhotoAlbumPage } from '@/features/photo-album/PhotoAlbumPage';
import { FileInput, normalizeDirectorySlot } from '@/components/ui/FormControls';
import { usePhotoAlbum } from '@/features/photo-album/usePhotoAlbum';
import {
  checkAlbumDestination,
  checkDirectoryAuthorization,
  exportLocalPhotos,
  openExportDirectory,
  pickAlbumDirectory,
  revokeAlbumDirectory,
  savePhotoAlbumPref,
  type PhotoAlbumExportResult,
} from '@/services/photoAlbumService';
import { makeWorkbenchDom, WorkbenchEvent } from './stubs/workbenchDom';

const LEGACY_EXPORT_DIR = 'D:/LegacyExports';
const LEGACY_CUSTOM_FISHING_DIR = 'D:/LegacyCustomFishing';

const flushSaveConfigAsyncMock = vi.hoisted(() => vi.fn(async () => {}));
const openScreenshotFolderMock = vi.hoisted(() => vi.fn(async () => {}));
const readDirMock = vi.hoisted(() => vi.fn());
const savedPrefsOverride = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock('@/utils/paths', () => ({ isTauri: () => true, getDataPath: async () => 'C:/Data' }));
vi.mock('@/utils/screenshotFolder', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/utils/screenshotFolder')>(),
  openScreenshotFolder: openScreenshotFolderMock,
}));
vi.mock('@tauri-apps/api/path', () => ({ resolve: win32.resolve, homeDir: async () => 'C:/Users/Test', isAbsolute: win32.isAbsolute }));
vi.mock('@tauri-apps/plugin-fs', () => ({ readDir: readDirMock, stat: async () => ({ mtime: null }) }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: () => true }));
vi.mock('@/stores/appStore', () => ({
  useAppStore: Object.assign(() => null, {
    getState: () => ({ instances: [], getActiveInstance: () => null }),
  }),
  flushSaveConfigAsync: flushSaveConfigAsyncMock,
}));
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), info: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock('@/services/photoAlbumService', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/services/photoAlbumService')>(),
  loadSavedPhotoAlbumPrefs: () => ({
    source: 'game',
    fishingFolder: '',
    feastFolder: '',
    customDir: '',
    feastCustomDir: '',
    gameDir: 'C:/Game/PetitPlanet Game',
    exportDir: LEGACY_EXPORT_DIR,
    quality: 'original',
    incremental: true,
    createUidSubfolder: false,
    ...(savedPrefsOverride.current ?? {}),
  }),
  scanLocalPhotoAlbum: async () => ({
    phDataDir: 'C:/Game/PetitPlanet Game/PetitPlanet_Data/Persistent/PhData',
    sourceDir: 'C:/Game/PetitPlanet Game',
    accounts: [{
      uid: '123',
      uidDir: 'C:/Game/PetitPlanet Game/PetitPlanet_Data/Persistent/PhData/123',
      photoCount: 1,
      latestTimestampMs: null,
      earliestTimestampMs: null,
      entries: [{ id: 'a', timestampMs: null, cacheFile: 'a.cache', upFile: null, tnFile: null }],
    }],
  }),
  loadPhotoPreviewUrl: async () => null,
  getDefaultExportDir: vi.fn(async () => 'C:/Users/Test/Pictures/MaaPetit_Photos'),
  checkAlbumDestination: vi.fn(),
  checkDirectoryAuthorization: vi.fn(),
  pickAlbumDirectory: vi.fn(),
  revokeAlbumDirectory: vi.fn(),
  openExportDirectory: vi.fn(),
  savePhotoAlbumPref: vi.fn(),
  exportLocalPhotos: vi.fn(),
}));

const { act, createElement } = React;
const exportResult: PhotoAlbumExportResult = {
  exported: 1,
  skipped: 0,
  failed: 0,
  cancelled: false,
  totalBytes: 128,
  targetDir: LEGACY_EXPORT_DIR,
  errors: [],
};

let root: Root;
let dom: ReturnType<typeof makeWorkbenchDom>;
let album: ReturnType<typeof usePhotoAlbum>;

function Harness({ open }: { open: boolean }) {
  album = usePhotoAlbum(open);
  return null;
}

describe('legacy localStorage export directory upgrade compatibility', () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    savedPrefsOverride.current = null;
    readDirMock.mockResolvedValue([{ name: 'fish.png', isFile: true, isSymlink: false }]);
    vi.mocked(checkDirectoryAuthorization).mockImplementation(async (dir, mode) => {
      if (mode === 'game_read') {
        return { authorized: true, exists: true, normalizedPath: dir, reason: null };
      }
      return {
        authorized: false,
        exists: true,
        normalizedPath: dir,
        reason: 'reauthorization_required',
      };
    });
    vi.mocked(checkAlbumDestination).mockResolvedValue(undefined);
    vi.mocked(pickAlbumDirectory).mockResolvedValue(null);
    vi.mocked(revokeAlbumDirectory).mockResolvedValue(true);
    vi.mocked(openExportDirectory).mockResolvedValue(undefined);
    vi.mocked(exportLocalPhotos).mockResolvedValue(exportResult);

    dom = makeWorkbenchDom();
    const { document } = dom;
    vi.stubGlobal('React', React);
    vi.stubGlobal('requestAnimationFrame', dom.scheduleFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.cancelFrame);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', document.defaultView);
    const { createRoot } = await import('react-dom/client');
    const container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container as unknown as HTMLElement);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it('detects an unauthorized legacy exportDir on restart without auto-granting and surfaces the reauth banner', async () => {
    await act(async () => root.render(createElement(PhotoAlbumPage, { open: true })));

    expect(checkDirectoryAuthorization).toHaveBeenCalledWith(LEGACY_EXPORT_DIR, 'read_write');
    expect(pickAlbumDirectory).not.toHaveBeenCalled();
    expect(dom.document.body.textContent).toContain(i18n.t('photoAlbum.reauthorizeExportDirBanner'));
    expect(dom.document.body.textContent).toContain(i18n.t('photoAlbum.reauthorizeExportDirAction'));
  });

  it('prompts pre-positioned re-authorization on export, aborts if cancelled, and succeeds once confirmed', async () => {
    await act(async () => root.render(createElement(Harness, { open: true })));
    expect(album.exportDirNeedsAuth).toBe(true);

    // 1. User cancels the native folder dialog -> export does not run, legacy dir stays ungranted.
    vi.mocked(pickAlbumDirectory).mockResolvedValueOnce(null);
    await act(async () => album.executeExport(album.exportTargets));
    expect(pickAlbumDirectory).toHaveBeenCalledWith(
      i18n.t('photoAlbum.reauthorizeExportDirTitle'),
      LEGACY_EXPORT_DIR,
      'album:export',
    );
    expect(exportLocalPhotos).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalledWith(i18n.t('photoAlbum.reauthorizeExportDirPrompt'));
    expect(album.exportDirNeedsAuth).toBe(true);

    // 2. User confirms the legacy directory in the native folder picker -> re-authorized & exported.
    vi.mocked(pickAlbumDirectory).mockResolvedValueOnce(LEGACY_EXPORT_DIR);
    await act(async () => album.executeExport(album.exportTargets));
    expect(exportLocalPhotos).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outputDir: LEGACY_EXPORT_DIR }),
    );
    expect(savePhotoAlbumPref).toHaveBeenCalledWith('exportDir', LEGACY_EXPORT_DIR);
    expect(album.exportDirNeedsAuth).toBe(false);
  });

  it('prompts pre-positioned re-authorization when opening an unauthorized legacy exportDir', async () => {
    await act(async () => root.render(createElement(Harness, { open: true })));

    vi.mocked(pickAlbumDirectory).mockResolvedValueOnce(null);
    await act(async () => album.handleOpenExportDir());
    expect(pickAlbumDirectory).toHaveBeenCalledWith(
      i18n.t('photoAlbum.reauthorizeExportDirTitle'),
      LEGACY_EXPORT_DIR,
      'album:export',
    );
    expect(openExportDirectory).not.toHaveBeenCalled();

    vi.mocked(pickAlbumDirectory).mockResolvedValueOnce(LEGACY_EXPORT_DIR);
    await act(async () => album.handleOpenExportDir());
    expect(openExportDirectory).toHaveBeenCalledWith(LEGACY_EXPORT_DIR, expect.anything());
    expect(album.exportDirNeedsAuth).toBe(false);
  });

  it('surfaces flushSaveConfigAsync errors in FileInput and browses directories via host-authorized slot picker', async () => {
    const onChange = vi.fn();
    flushSaveConfigAsyncMock.mockRejectedValueOnce(new Error('disk full'));
    await act(async () =>
      root.render(
        createElement(FileInput, {
          value: 'D:/CustomShots',
          onChange,
          directory: true,
          defaultDirectory: 'screenshots/fishing',
        }),
      ),
    );

    const openBtn = dom.document.body
      .elements('button')
      .find((el) => el.getAttribute('aria-label') === i18n.t('silentUpdate.openDirectory'));
    expect(openBtn).toBeDefined();
    await act(async () => openBtn!.click());
    expect(flushSaveConfigAsyncMock).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith('disk full');
    expect(openScreenshotFolderMock).not.toHaveBeenCalled();

    const browseBtn = dom.document.body
      .elements('button')
      .find((el) => el.getAttribute('aria-label') === i18n.t('action.browse'));
    expect(browseBtn).toBeDefined();

    // Real host error message (e.g., revoked-in-session restart guidance) is surfaced verbatim.
    const hostRestartError = '该目录在当前会话中已被撤销或受限，请重启应用后再重新授权';
    vi.mocked(toast.error).mockClear();
    vi.mocked(pickAlbumDirectory).mockRejectedValueOnce(new Error(hostRestartError));
    await act(async () => browseBtn!.click());
    expect(toast.error).toHaveBeenCalledWith(hostRestartError);

    // Empty error falls back to generic openPathFailed toast.
    vi.mocked(toast.error).mockClear();
    vi.mocked(pickAlbumDirectory).mockRejectedValueOnce(new Error('   '));
    await act(async () => browseBtn!.click());
    expect(toast.error).toHaveBeenCalledWith(i18n.t('silentUpdate.openPathFailed'));

    vi.mocked(pickAlbumDirectory).mockResolvedValueOnce('D:/AuthorizedShots');
    await act(async () => browseBtn!.click());
    expect(pickAlbumDirectory).toHaveBeenCalledWith(
      i18n.t('action.browse'),
      win32.resolve('D:/CustomShots'),
      'screenshot:screenshots:fishing',
    );
    expect(onChange).toHaveBeenCalledWith('D:/AuthorizedShots');
  });

  it('keeps distinct per-instance and per-option directory slots without collisions and within 96 chars', async () => {
    const slotCoastalInst1 = normalizeDirectorySlot('screenshot:inst-1:task-a:CoastalFishing_RadiantScreenshotDir');
    const slotInlandInst1 = normalizeDirectorySlot('screenshot:inst-1:task-b:InlandLakeFishing_RadiantScreenshotDir');
    const slotCoastalInst2 = normalizeDirectorySlot('screenshot:inst-2:task-a:CoastalFishing_RadiantScreenshotDir');
    expect(new Set([slotCoastalInst1, slotInlandInst1, slotCoastalInst2]).size).toBe(3);

    const longSlotA = normalizeDirectorySlot(`screenshot:${'a'.repeat(50)}:${'b'.repeat(50)}:CoastalFishing_RadiantScreenshotDir`);
    const longSlotB = normalizeDirectorySlot(`screenshot:${'a'.repeat(50)}:${'b'.repeat(50)}:InlandLakeFishing_RadiantScreenshotDir`);
    expect(longSlotA.length).toBeLessThanOrEqual(96);
    expect(longSlotB.length).toBeLessThanOrEqual(96);
    expect(longSlotA).not.toBe(longSlotB);

    const onChange = vi.fn();
    await act(async () =>
      root.render(
        createElement(FileInput, {
          value: 'D:/LakeShots',
          onChange,
          directory: true,
          defaultDirectory: 'screenshots/fishing',
          directorySlot: slotInlandInst1,
        }),
      ),
    );
    const browseBtn = dom.document.body
      .elements('button')
      .find((el) => el.getAttribute('aria-label') === i18n.t('action.browse'));
    vi.mocked(pickAlbumDirectory).mockResolvedValueOnce('D:/LakeShotsNew');
    await act(async () => browseBtn!.click());
    expect(pickAlbumDirectory).toHaveBeenCalledWith(
      i18n.t('action.browse'),
      win32.resolve('D:/LakeShots'),
      slotInlandInst1,
    );
  });

  it('retains unauthorized legacy custom screenshot folder and prompts re-auth even when default folder has images', async () => {
    const legacyResolved = win32.resolve(LEGACY_CUSTOM_FISHING_DIR);
    savedPrefsOverride.current = {
      source: 'fishing',
      fishingFolder: 'custom',
      customDir: LEGACY_CUSTOM_FISHING_DIR,
    };
    readDirMock.mockImplementation(async (dir: string) => {
      if (dir === legacyResolved) {
        throw new Error('forbidden path: PathForbidden');
      }
      return [{ name: 'default_fish.png', isFile: true, isSymlink: false }];
    });
    vi.mocked(checkDirectoryAuthorization).mockImplementation(async (dir) => {
      if (dir === legacyResolved) {
        return {
          authorized: false,
          exists: true,
          normalizedPath: dir,
          reason: 'reauthorization_required',
        };
      }
      return { authorized: true, exists: true, normalizedPath: dir, reason: null };
    });

    await act(async () => root.render(createElement(Harness, { open: true })));

    expect(album.currentFolder?.path).toBe(legacyResolved);
    expect(album.scanError).toBe(i18n.t('photoAlbum.folderNeedsReauth'));

    vi.mocked(pickAlbumDirectory).mockResolvedValueOnce(null);
    await act(async () => album.pickSourceDir());
    expect(pickAlbumDirectory).toHaveBeenCalledWith(
      i18n.t('photoAlbum.pickFolder'),
      legacyResolved,
      'album:custom:fishing',
    );

    // pickSourceDir surfaces real host error messages instead of replacing with a generic toast.
    const hostRestartError = '该目录在当前会话中已被撤销或受限，请重启应用后再重新授权';
    vi.mocked(toast.error).mockClear();
    vi.mocked(pickAlbumDirectory).mockRejectedValueOnce(new Error(hostRestartError));
    await act(async () => album.pickSourceDir());
    expect(toast.error).toHaveBeenCalledWith(hostRestartError);

    vi.mocked(toast.error).mockClear();
    vi.mocked(pickAlbumDirectory).mockRejectedValueOnce(new Error(''));
    await act(async () => album.pickSourceDir());
    expect(toast.error).toHaveBeenCalledWith(i18n.t('silentUpdate.openPathFailed'));
  });

  it('defers non-empty FileInput manual edit revocation to blur, revokes empty clear immediately, and avoids double-revoke on picker', async () => {
    const slot = 'screenshot:inst-1:task-1:CoastalFishing_RadiantScreenshotDir';

    function ControlledFileInput({ initial }: { initial: string }) {
      const [val, setVal] = React.useState(initial);
      return createElement(FileInput, {
        value: val,
        onChange: setVal,
        directory: true,
        defaultDirectory: 'screenshots/fishing',
        directorySlot: slot,
      });
    }

    await act(async () => root.render(createElement(ControlledFileInput, { initial: 'D:/OldShots' })));

    const input = dom.document.body.elements('input')[0];
    expect(input).toBeDefined();

    const setInputValue = async (next: string) => {
      await act(async () => {
        const protoSetter = Object.getOwnPropertyDescriptor(
          Object.getPrototypeOf(input),
          'value',
        )?.set;
        if (protoSetter) {
          protoSetter.call(input, next);
        } else {
          input.value = next;
        }
        input.dispatchEvent(new WorkbenchEvent('input'));
      });
    };
    const blurInput = async () => {
      await act(async () => {
        input.dispatchEvent(new WorkbenchEvent('focusout'));
      });
    };

    // 1. Non-empty keystrokes while typing do NOT prematurely revoke the old directory.
    await setInputValue('D:/OldShots/sub');
    await setInputValue('D:/OldShots/sub2');
    expect(revokeAlbumDirectory).not.toHaveBeenCalled();

    // 2. Blurring after a non-empty edit revokes ONCE (and subsequent blurs do not spam).
    await blurInput();
    await blurInput();
    expect(revokeAlbumDirectory).toHaveBeenCalledTimes(1);
    expect(revokeAlbumDirectory).toHaveBeenCalledWith({ slot });

    // 3. User re-selects via Browse -> picker replaces slot atomically, NO extra revoke call!
    vi.mocked(revokeAlbumDirectory).mockClear();
    const browseBtn = dom.document.body
      .elements('button')
      .find((el) => el.getAttribute('aria-label') === i18n.t('action.browse'));
    expect(browseBtn).toBeDefined();
    vi.mocked(pickAlbumDirectory).mockResolvedValueOnce('D:/PickedShots');
    await act(async () => browseBtn!.click());
    expect(pickAlbumDirectory).toHaveBeenCalledWith(
      i18n.t('action.browse'),
      expect.any(String),
      slot,
    );
    expect(revokeAlbumDirectory).not.toHaveBeenCalled();

    // 4. Clearing to empty revokes IMMEDIATELY without waiting for blur.
    await setInputValue('');
    expect(revokeAlbumDirectory).toHaveBeenCalledTimes(1);
    expect(revokeAlbumDirectory).toHaveBeenCalledWith({ slot });
  });

  it('does not prematurely revoke on blur when clicking Browse right after a manual edit', async () => {
    const slot = 'screenshot:inst-1:task-1:CoastalFishing_RadiantScreenshotDir';

    function ControlledFileInput({ initial }: { initial: string }) {
      const [val, setVal] = React.useState(initial);
      return createElement(FileInput, {
        value: val,
        onChange: setVal,
        directory: true,
        defaultDirectory: 'screenshots/fishing',
        directorySlot: slot,
      });
    }

    await act(async () => root.render(createElement(ControlledFileInput, { initial: 'D:/OldShots' })));

    const input = dom.document.body.elements('input')[0];
    const browseBtn = dom.document.body
      .elements('button')
      .find((el) => el.getAttribute('aria-label') === i18n.t('action.browse'));
    expect(input).toBeDefined();
    expect(browseBtn).toBeDefined();

    const setInputValue = async (next: string) => {
      await act(async () => {
        const protoSetter = Object.getOwnPropertyDescriptor(
          Object.getPrototypeOf(input),
          'value',
        )?.set;
        if (protoSetter) {
          protoSetter.call(input, next);
        } else {
          input.value = next;
        }
        input.dispatchEvent(new WorkbenchEvent('input'));
      });
    };

    // User makes a typo, then clicks Browse directly (mousedown -> input blur -> button click)
    // and picks the original directory back: no premature revoke should fire.
    await setInputValue('D:/OldShotsTypo');
    await act(async () => {
      browseBtn!.dispatchEvent(new WorkbenchEvent('mousedown'));
      input.dispatchEvent(new WorkbenchEvent('focusout'));
    });
    expect(revokeAlbumDirectory).not.toHaveBeenCalled();

    vi.mocked(pickAlbumDirectory).mockResolvedValueOnce('D:/OldShots');
    await act(async () => browseBtn!.click());
    expect(pickAlbumDirectory).toHaveBeenCalledWith(
      i18n.t('action.browse'),
      expect.any(String),
      slot,
    );
    expect(revokeAlbumDirectory).not.toHaveBeenCalled();

    // If the user edits again, clicks Browse, and CANCELS the picker, revoke then.
    await setInputValue('D:/UnpickedEdit');
    await act(async () => {
      browseBtn!.dispatchEvent(new WorkbenchEvent('mousedown'));
      input.dispatchEvent(new WorkbenchEvent('focusout'));
    });
    expect(revokeAlbumDirectory).not.toHaveBeenCalled();

    vi.mocked(pickAlbumDirectory).mockResolvedValueOnce(null);
    await act(async () => browseBtn!.click());
    expect(revokeAlbumDirectory).toHaveBeenCalledTimes(1);
    expect(revokeAlbumDirectory).toHaveBeenCalledWith({ slot });
  });

  it('revokes newly picked album:export slot and marks exportDirNeedsAuth when checkAlbumDestination rejects', async () => {
    vi.mocked(checkDirectoryAuthorization).mockResolvedValue({
      authorized: true,
      exists: true,
      normalizedPath: LEGACY_EXPORT_DIR,
      reason: null,
    });
    await act(async () => root.render(createElement(Harness, { open: true })));
    expect(album.exportDirNeedsAuth).toBe(false);

    vi.mocked(pickAlbumDirectory).mockResolvedValueOnce('C:/Game/PetitPlanet Game/Exports');
    vi.mocked(checkAlbumDestination).mockRejectedValueOnce(
      new Error('PHOTO_ALBUM_EXPORT_INSIDE_GAME_DIR'),
    );
    await act(async () => album.handlePickExportDir());

    expect(revokeAlbumDirectory).toHaveBeenCalledWith({ slot: 'album:export' });
    expect(album.exportDirNeedsAuth).toBe(true);
    expect(toast.error).toHaveBeenCalledWith(i18n.t('photoAlbum.errorExportInsideGameDir'));
  });
});
