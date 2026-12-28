import { afterEach, describe, expect, it, vi } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));

import { isTauri, openDirectory } from '@/utils/paths';
import {
  checkDirectoryAuthorization,
  pickAlbumDirectory,
  revokeAlbumDirectory,
} from '@/services/photoAlbumService';

describe('Tauri runtime detection and guarded directory open', () => {
  afterEach(() => {
    invokeMock.mockReset();
    vi.unstubAllGlobals();
  });

  it('detects Tauri v2 when withGlobalTauri is disabled via window.isTauri', () => {
    vi.stubGlobal('window', { isTauri: true });
    expect(isTauri()).toBe(true);
  });

  it('detects Tauri v2 via __TAURI_INTERNALS__ without window.__TAURI__', () => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    expect(isTauri()).toBe(true);
  });

  it('continues to recognize legacy __TAURI__ test stubs', () => {
    vi.stubGlobal('window', { __TAURI__: {} });
    expect(isTauri()).toBe(true);
  });

  it('returns false in plain browser / WebUI mode', () => {
    vi.stubGlobal('window', {});
    expect(isTauri()).toBe(false);
  });

  it('opens directories through the guarded open_directory IPC command', async () => {
    vi.stubGlobal('window', { isTauri: true });
    invokeMock.mockResolvedValueOnce(undefined);
    await openDirectory('C:\\MaaPetit\\debug');
    expect(invokeMock).toHaveBeenCalledWith('open_directory', { path: 'C:\\MaaPetit\\debug' });
  });

  it('does not invoke open_directory when outside Tauri', async () => {
    vi.stubGlobal('window', {});
    await openDirectory('C:\\MaaPetit\\debug');
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('picks and persists album directories through pick_authorized_directory with optional slot', async () => {
    vi.stubGlobal('window', { isTauri: true });
    invokeMock.mockResolvedValueOnce('D:\\Photos\\Export\\');
    await expect(pickAlbumDirectory('Choose Export Dir', 'D:\\Photos\\', 'album:export')).resolves.toBe('D:\\Photos\\Export');
    expect(invokeMock).toHaveBeenCalledWith('pick_authorized_directory', {
      title: 'Choose Export Dir',
      defaultPath: 'D:\\Photos',
      slot: 'album:export',
    });
  });

  it('checks directory authorization read-only and supports explicit revocation', async () => {
    vi.stubGlobal('window', { isTauri: true });
    invokeMock.mockResolvedValueOnce({
      authorized: false,
      exists: true,
      normalizedPath: 'D:\\LegacyExports',
      reason: 'reauthorization_required',
    });
    await expect(checkDirectoryAuthorization('D:\\LegacyExports\\')).resolves.toEqual({
      authorized: false,
      exists: true,
      normalizedPath: 'D:\\LegacyExports',
      reason: 'reauthorization_required',
    });
    expect(invokeMock).toHaveBeenCalledWith('check_directory_authorization', {
      path: 'D:\\LegacyExports',
      mode: 'read_write',
    });

    invokeMock.mockResolvedValueOnce(true);
    await expect(revokeAlbumDirectory({ slot: 'album:export' })).resolves.toBe(true);
    expect(invokeMock).toHaveBeenCalledWith('revoke_authorized_directory', {
      slot: 'album:export',
      path: undefined,
    });
  });
});
