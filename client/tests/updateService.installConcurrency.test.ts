import { beforeEach, describe, expect, it, vi } from 'vitest';

const { openPathMock, invokeMock, backupConfigMock, relaunchMock } = vi.hoisted(() => ({
  openPathMock: vi.fn(),
  invokeMock: vi.fn(),
  backupConfigMock: vi.fn(),
  relaunchMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openPath: openPathMock, openUrl: vi.fn() }));
vi.mock('@/services/configService', () => ({ backupConfigBeforeUpdate: backupConfigMock }));

vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: relaunchMock }));
vi.mock('@/stores/appStore.ts', () => ({ flushSaveConfigAsync: vi.fn() }));

import { installUpdate, restartApp } from '@/services/updateService';

describe('installUpdate concurrency', () => {
  beforeEach(() => {
    openPathMock.mockReset();
    invokeMock.mockReset();
    backupConfigMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
    backupConfigMock.mockResolvedValue(undefined);
  });

  it('returns the same in-flight install result to duplicate callers instead of false', async () => {
    let resolveOpen: (() => void) | undefined;
    openPathMock.mockImplementation(
      () => new Promise<void>((resolve) => { resolveOpen = resolve; }),
    );

    const options = {
      zipPath: 'C:\\tmp\\MaaPetit-Setup.exe',
      targetDir: 'C:\\MaaPetit',
      newVersion: '0.2.3',
    };
    const first = installUpdate(options);
    const second = installUpdate(options);

    // Let both callers reach the shared in-flight promise, then finish the installer.
    await vi.waitFor(() => expect(openPathMock).toHaveBeenCalledTimes(1));
    resolveOpen?.();
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
  });
});

it('does not bypass a rejected update restart with an unguarded relaunch', async () => {
  invokeMock.mockRejectedValueOnce(new Error('A task is still running'));

  await expect(restartApp({ afterUpdate: true })).rejects.toThrow('A task is still running');

  expect(invokeMock).toHaveBeenLastCalledWith('restart_app', { afterUpdate: true });
  expect(relaunchMock).not.toHaveBeenCalled();
});
