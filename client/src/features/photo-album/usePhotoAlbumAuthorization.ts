import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import type { ForbiddenExportGuardPaths } from '@/utils/photoAlbum';
import {
  checkAlbumDestination,
  checkDirectoryAuthorization,
  getDefaultExportDir,
  openExportDirectory,
  pickAlbumDirectory,
  revokeAlbumDirectory,
  savePhotoAlbumPref,
} from '@/services/photoAlbumService';

export const SLOT_EXPORT_DIR = 'album:export';
export const SLOT_GAME_DIR = 'album:game';
export const SLOT_CUSTOM_FISHING = 'album:custom:fishing';
export const SLOT_CUSTOM_FEAST = 'album:custom:feast';

export interface AlbumExportGuardPaths extends ForbiddenExportGuardPaths {
  uidDir: string;
}

interface UsePhotoAlbumAuthorizationOptions {
  open: boolean;
  tauriRuntime: boolean;
  exportDir: string;
  setExportDir: (dir: string) => void;
  getGuardPaths: () => Promise<AlbumExportGuardPaths>;
  beginPick: () => boolean;
  isPickActive: () => boolean;
  finishPick: () => void;
  reportExportError: (err: unknown) => void;
}

/**
 * Manages read-only directory authorization checks, pre-positioned native re-authorization
 * prompts for legacy localStorage directories, and host slot revocation on rejection/reset.
 */
export function usePhotoAlbumAuthorization({
  open,
  tauriRuntime,
  exportDir,
  setExportDir,
  getGuardPaths,
  beginPick,
  isPickActive,
  finishPick,
  reportExportError,
}: UsePhotoAlbumAuthorizationOptions) {
  const { t } = useTranslation();
  const [exportDirNeedsAuth, setExportDirNeedsAuth] = useState(false);

  // Verify persisted custom export directory authorization without ever auto-granting localStorage paths.
  useEffect(() => {
    const trimmed = exportDir.trim();
    if (!open || !tauriRuntime || !trimmed) {
      setExportDirNeedsAuth(false);
      return;
    }
    let cancelled = false;
    void checkDirectoryAuthorization(trimmed, 'read_write')
      .then((status) => {
        if (!cancelled) {
          setExportDirNeedsAuth(!status.authorized);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setExportDirNeedsAuth(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, tauriRuntime, exportDir]);

  const checkFolderNeedsReauth = useCallback(
    async (dirPath: string, mode: 'read_write' | 'game_read'): Promise<boolean> => {
      const auth = await checkDirectoryAuthorization(dirPath, mode).catch(() => null);
      return Boolean(auth && !auth.authorized);
    },
    [],
  );

  const revokeSlot = useCallback((slot: string) => {
    void revokeAlbumDirectory({ slot }).catch(() => {});
  }, []);

  const validatePickedExportDestination = useCallback(
    async (picked: string, guards: ForbiddenExportGuardPaths) => {
      try {
        await checkAlbumDestination(picked, guards);
      } catch (err) {
        // The native folder picker already persisted `SLOT_EXPORT_DIR`; immediately
        // revoke it if destination safety validation rejects the chosen path.
        revokeSlot(SLOT_EXPORT_DIR);
        if (exportDir.trim()) {
          setExportDirNeedsAuth(true);
        }
        throw err;
      }
    },
    [exportDir, revokeSlot],
  );

  const handleOpenExportDir = useCallback(
    async (existingDir?: string) => {
      try {
        if (existingDir) {
          await openExportDirectory(existingDir);
          return;
        }
        const trimmed = exportDir.trim();
        if (!trimmed) return;
        const auth = await checkDirectoryAuthorization(trimmed, 'read_write');
        if (!auth.authorized) {
          setExportDirNeedsAuth(true);
          if (!beginPick()) return;
          let reauthorized: string | null = null;
          try {
            toast.info(t('photoAlbum.reauthorizeExportDirPrompt'));
            const picked = await pickAlbumDirectory(
              t('photoAlbum.reauthorizeExportDirTitle'),
              trimmed,
              SLOT_EXPORT_DIR,
            );
            if (!picked || !isPickActive()) return;
            const guards = await getGuardPaths();
            if (!isPickActive()) return;
            await validatePickedExportDestination(picked, guards);
            if (!isPickActive()) return;
            setExportDir(picked);
            setExportDirNeedsAuth(false);
            savePhotoAlbumPref('exportDir', picked);
            reauthorized = picked;
          } finally {
            finishPick();
          }
          if (reauthorized) {
            await openExportDirectory(reauthorized, await getGuardPaths());
          }
          return;
        }
        await openExportDirectory(trimmed, await getGuardPaths());
      } catch (err) {
        reportExportError(err);
      }
    },
    [
      exportDir,
      beginPick,
      isPickActive,
      finishPick,
      getGuardPaths,
      validatePickedExportDestination,
      setExportDir,
      reportExportError,
      t,
    ],
  );

  const handlePickExportDir = useCallback(async () => {
    if (!beginPick()) return;
    try {
      const picked = await pickAlbumDirectory(
        exportDirNeedsAuth ? t('photoAlbum.reauthorizeExportDirTitle') : t('photoAlbum.pickExportDirTitle'),
        exportDir,
        SLOT_EXPORT_DIR,
      );
      if (!picked || !isPickActive()) return;
      await validatePickedExportDestination(picked, await getGuardPaths());
      if (!isPickActive()) return;
      setExportDir(picked);
      setExportDirNeedsAuth(false);
      savePhotoAlbumPref('exportDir', picked);
    } catch (err) {
      if (isPickActive()) reportExportError(err);
    } finally {
      finishPick();
    }
  }, [
    beginPick,
    isPickActive,
    finishPick,
    exportDir,
    exportDirNeedsAuth,
    validatePickedExportDestination,
    getGuardPaths,
    setExportDir,
    reportExportError,
    t,
  ]);

  const resolveAuthorizedExportTarget = useCallback(
    async (isTaskActive: () => boolean): Promise<{
      targetDir: string;
      guards: AlbumExportGuardPaths;
    } | null> => {
      const configuredDir = exportDir.trim();
      let targetDir = configuredDir;
      let shouldPersistExportDir = !configuredDir;
      let pickedNewExportSlot = false;

      if (targetDir) {
        const auth = await checkDirectoryAuthorization(targetDir, 'read_write');
        if (!isTaskActive()) return null;
        if (!auth.authorized) {
          setExportDirNeedsAuth(true);
          toast.info(t('photoAlbum.reauthorizeExportDirPrompt'));
          const picked = await pickAlbumDirectory(
            t('photoAlbum.reauthorizeExportDirTitle'),
            targetDir,
            SLOT_EXPORT_DIR,
          );
          if (!isTaskActive() || !picked) return null;
          targetDir = picked;
          shouldPersistExportDir = true;
          pickedNewExportSlot = true;
        }
      }
      if (!targetDir) {
        targetDir = await getDefaultExportDir();
        if (!isTaskActive()) return null;
      }
      if (!targetDir) {
        const picked = await pickAlbumDirectory(
          t('photoAlbum.pickExportDirTitle'),
          undefined,
          SLOT_EXPORT_DIR,
        );
        if (!isTaskActive() || !picked) return null;
        targetDir = picked;
        shouldPersistExportDir = true;
        pickedNewExportSlot = true;
      }

      const guards = await getGuardPaths();
      if (!isTaskActive()) return null;
      if (shouldPersistExportDir) {
        if (pickedNewExportSlot) {
          await validatePickedExportDestination(targetDir, guards);
        } else {
          await checkAlbumDestination(targetDir, guards);
        }
        if (!isTaskActive()) return null;
        setExportDir(targetDir);
        setExportDirNeedsAuth(false);
        savePhotoAlbumPref('exportDir', targetDir);
      }

      return { targetDir, guards };
    },
    [exportDir, getGuardPaths, validatePickedExportDestination, setExportDir, t],
  );

  return {
    exportDirNeedsAuth,
    checkFolderNeedsReauth,
    revokeSlot,
    handleOpenExportDir,
    handlePickExportDir,
    resolveAuthorizedExportTarget,
  };
}
