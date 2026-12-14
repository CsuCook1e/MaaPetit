/**
 * Tauri desktop service for read-only scanning, in-memory thumbnail/preview decoding,
 * and atomic batch export of Petit Planet's local album (`PhData/<UID>`).
 *
 * Security & safety invariant:
 * - Game directory (`PhData`) is NEVER written to, renamed, or deleted.
 * - Export only writes to the user-selected destination directory via `.tmp` + atomic rename.
 */

import { isTauri, getDataPath, openDirectory } from '@/utils/paths';
import {
  buildExportFileName,
  cleanDirPath,
  decodePhotoBytes,
  groupPhDataEntries,
  parseLauncherGameInstallDir,
  pickExportSourceFile,
  resolvePhDataCandidates,
  type PhotoAlbumEntry,
  type PhotoExportQuality,
} from '@/utils/photoAlbum';

const STORAGE_GAME_DIR_KEY = 'maapetit.photoAlbum.gameDir';
const STORAGE_EXPORT_DIR_KEY = 'maapetit.photoAlbum.exportDir';
const STORAGE_QUALITY_KEY = 'maapetit.photoAlbum.quality';
const STORAGE_INCREMENTAL_KEY = 'maapetit.photoAlbum.incremental';
const STORAGE_UID_SUBFOLDER_KEY = 'maapetit.photoAlbum.uidSubfolder';

export interface PhotoAlbumAccount {
  uid: string;
  uidDir: string;
  entries: PhotoAlbumEntry[];
  photoCount: number;
  latestTimestampMs: number | null;
  earliestTimestampMs: number | null;
}

export interface PhotoAlbumScanResult {
  /** Resolved `PhData` directory path. */
  phDataDir: string;
  /** User-facing game root or selected directory path. */
  sourceDir: string;
  accounts: PhotoAlbumAccount[];
}

export interface PhotoAlbumExportOptions {
  uid: string;
  uidDir: string;
  entries: readonly PhotoAlbumEntry[];
  outputDir: string;
  quality: PhotoExportQuality;
  incremental: boolean;
  createUidSubfolder: boolean;
  onProgress?: (done: number, total: number, currentFileName: string) => void;
  signal?: AbortSignal;
}

export interface PhotoAlbumExportError {
  photoId: string;
  reason: string;
}

export interface PhotoAlbumExportResult {
  exported: number;
  skipped: number;
  failed: number;
  cancelled: boolean;
  totalBytes: number;
  targetDir: string;
  errors: PhotoAlbumExportError[];
}

export interface DecodedPreviewBlob {
  url: string;
  ext: '.png' | '.jpg' | '.webp';
  byteLength: number;
}

function joinNative(base: string, ...parts: string[]): string {
  const head = base.replace(/[\\/]+$/, '');
  const sep = head.includes('\\') && !head.includes('/') ? '\\' : '/';
  const cleaned = parts.map((p) => p.replace(/^[\\/]+|[\\/]+$/g, '')).filter(Boolean);
  return [head, ...cleaned].filter(Boolean).join(sep);
}

export function loadSavedPhotoAlbumPrefs(): {
  gameDir: string;
  exportDir: string;
  quality: PhotoExportQuality;
  incremental: boolean;
  createUidSubfolder: boolean;
} {
  try {
    const qualityRaw = localStorage.getItem(STORAGE_QUALITY_KEY);
    return {
      gameDir: localStorage.getItem(STORAGE_GAME_DIR_KEY) || '',
      exportDir: localStorage.getItem(STORAGE_EXPORT_DIR_KEY) || '',
      quality: qualityRaw === 'compressed' ? 'compressed' : 'original',
      incremental: localStorage.getItem(STORAGE_INCREMENTAL_KEY) !== 'false',
      createUidSubfolder: localStorage.getItem(STORAGE_UID_SUBFOLDER_KEY) === 'true',
    };
  } catch {
    return {
      gameDir: '',
      exportDir: '',
      quality: 'original',
      incremental: true,
      createUidSubfolder: false,
    };
  }
}

export function savePhotoAlbumPref(
  key: 'gameDir' | 'exportDir' | 'quality' | 'incremental' | 'createUidSubfolder',
  value: string | boolean,
): void {
  try {
    const map = {
      gameDir: STORAGE_GAME_DIR_KEY,
      exportDir: STORAGE_EXPORT_DIR_KEY,
      quality: STORAGE_QUALITY_KEY,
      incremental: STORAGE_INCREMENTAL_KEY,
      createUidSubfolder: STORAGE_UID_SUBFOLDER_KEY,
    } as const;
    localStorage.setItem(map[key], String(value));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

/**
 * Default export directory (`<Pictures>/MaaPetit_Photos`, falling back to `<AppData>/exports/photos`).
 */
export async function getDefaultExportDir(): Promise<string> {
  if (!isTauri()) return '';
  try {
    const { pictureDir } = await import('@tauri-apps/api/path');
    const pic = await pictureDir();
    if (pic) {
      return joinNative(pic, 'MaaPetit_Photos');
    }
  } catch {
    // Fallback below.
  }
  const dataPath = await getDataPath();
  return joinNative(dataPath, 'exports', 'photos');
}

/**
 * Best-effort read-only auto-detection of `PetitPlanet Game` directory on Windows.
 */
export async function autoDetectGameDir(hintPaths: readonly string[] = []): Promise<string | null> {
  if (!isTauri()) return null;
  const { exists, readTextFile } = await import('@tauri-apps/plugin-fs');

  const probes: string[] = [];
  const pushProbe = (dir: string | null | undefined) => {
    const clean = cleanDirPath(dir || '');
    if (clean && !probes.some((p) => p.toLowerCase() === clean.toLowerCase())) {
      probes.push(clean);
    }
  };

  // 1. User-provided hints (saved dir, StartGame launcher/exe path)
  for (const hint of hintPaths) {
    const clean = cleanDirPath(hint);
    if (!clean) continue;
    if (/\.exe$/i.test(clean)) {
      const parent = clean.replace(/[\\/][^\\/]+$/, '');
      pushProbe(parent);
      pushProbe(joinNative(parent, 'games', 'PetitPlanet Game'));
    } else {
      pushProbe(clean);
    }
  }

  // 2. Launcher config.ini in %LOCALAPPDATA%
  try {
    const { localDataDir } = await import('@tauri-apps/api/path');
    const localData = await localDataDir();
    if (localData) {
      for (const rel of [
        ['PetitPlanet Launcher', 'config.ini'],
        ['miHoYo', 'HYP', 'config.ini'],
      ]) {
        const cfgPath = joinNative(localData, ...rel);
        if (await exists(cfgPath).catch(() => false)) {
          const content = await readTextFile(cfgPath).catch(() => '');
          const parsed = parseLauncherGameInstallDir(content);
          if (parsed) pushProbe(parsed);
        }
      }
    }
  } catch {
    // Non-fatal.
  }

  // 3. Common install roots across drive letters C..G
  for (const drive of ['C:', 'D:', 'E:', 'F:', 'G:']) {
    pushProbe(`${drive}\\miHoYo Launcher\\games\\PetitPlanet Game`);
    pushProbe(`${drive}\\HoYoPlay\\games\\PetitPlanet Game`);
    pushProbe(`${drive}\\Program Files\\HoYoPlay\\games\\PetitPlanet Game`);
    pushProbe(`${drive}\\Program Files\\miHoYo Launcher\\games\\PetitPlanet Game`);
    pushProbe(`${drive}\\PetitPlanet Game`);
  }

  for (const probe of probes) {
    const candidates = resolvePhDataCandidates(probe);
    for (const cand of candidates) {
      if (await exists(cand.phDataDir).catch(() => false)) {
        return probe;
      }
    }
  }

  return null;
}

/** Open a native folder picker dialog (Tauri desktop only). */
export async function pickAlbumDirectory(
  title: string,
  defaultPath?: string,
): Promise<string | null> {
  if (!isTauri()) return null;
  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({
    directory: true,
    multiple: false,
    title,
    defaultPath: cleanDirPath(defaultPath || '') || undefined,
  });
  if (typeof selected === 'string' && selected.trim()) {
    return cleanDirPath(selected);
  }
  return null;
}

/**
 * Scan `PetitPlanet_Data/Persistent/PhData` (strictly read-only) and return discovered accounts & photos.
 */
export async function scanLocalPhotoAlbum(
  inputDir: string,
  sortOrder: 'newest' | 'oldest' = 'newest',
): Promise<PhotoAlbumScanResult> {
  if (!isTauri()) {
    throw new Error('PHOTO_ALBUM_DESKTOP_ONLY');
  }
  const clean = cleanDirPath(inputDir);
  if (!clean) {
    throw new Error('PHOTO_ALBUM_DIR_EMPTY');
  }

  const { exists, readDir } = await import('@tauri-apps/plugin-fs');
  const candidates = resolvePhDataCandidates(clean);

  let matched: { phDataDir: string; fixedUid?: string } | null = null;
  for (const cand of candidates) {
    if (await exists(cand.phDataDir).catch(() => false)) {
      // Confirm directory is readable and contains numeric UID subdirectories (or matches fixedUid).
      if (cand.fixedUid) {
        matched = cand;
        break;
      }
      const children = await readDir(cand.phDataDir).catch(() => null);
      if (children && children.some((c) => c.isDirectory && /^\d+$/.test(c.name))) {
        matched = cand;
        break;
      }
      if (!matched && children !== null && /[\\/]phdata$/i.test(cand.phDataDir)) {
        matched = cand;
      }
    }
  }

  if (!matched) {
    throw new Error('PHOTO_ALBUM_PHDATA_NOT_FOUND');
  }

  const uidNames: string[] = [];
  if (matched.fixedUid) {
    uidNames.push(matched.fixedUid);
  } else {
    const dirEntries = await readDir(matched.phDataDir);
    for (const item of dirEntries) {
      if (item.isDirectory && /^\d+$/.test(item.name)) {
        uidNames.push(item.name);
      }
    }
    uidNames.sort();
  }

  const accounts: PhotoAlbumAccount[] = [];
  for (const uid of uidNames) {
    const uidDir = joinNative(matched.phDataDir, uid);
    const rawFiles = await readDir(uidDir).catch(() => []);
    const fileNames = rawFiles.filter((f) => f.isFile).map((f) => f.name);
    const entries = groupPhDataEntries(fileNames, sortOrder);
    let latestTimestampMs: number | null = null;
    let earliestTimestampMs: number | null = null;
    for (const entry of entries) {
      if (entry.timestampMs !== null) {
        if (latestTimestampMs === null || entry.timestampMs > latestTimestampMs) {
          latestTimestampMs = entry.timestampMs;
        }
        if (earliestTimestampMs === null || entry.timestampMs < earliestTimestampMs) {
          earliestTimestampMs = entry.timestampMs;
        }
      }
    }
    accounts.push({
      uid,
      uidDir,
      entries,
      photoCount: entries.length,
      latestTimestampMs,
      earliestTimestampMs,
    });
  }

  // Put accounts with the most photos (or latest photo) first.
  accounts.sort((a, b) => (b.latestTimestampMs ?? 0) - (a.latestTimestampMs ?? 0) || b.photoCount - a.photoCount);

  return {
    phDataDir: matched.phDataDir,
    sourceDir: clean,
    accounts,
  };
}

/**
 * Read and decrypt a single photo file in memory into an Object URL (caller must revoke when done).
 */
export async function loadPhotoPreviewUrl(
  uidDir: string,
  fileName: string,
  uid: string,
): Promise<DecodedPreviewBlob | null> {
  if (!isTauri()) return null;
  const { readFile } = await import('@tauri-apps/plugin-fs');
  const fullPath = joinNative(uidDir, fileName);
  const raw = await readFile(fullPath);
  const decoded = decodePhotoBytes(raw, uid);
  if (!decoded) return null;

  const blob = new Blob([new Uint8Array(decoded.bytes)], { type: decoded.mime });
  const url = URL.createObjectURL(blob);
  return {
    url,
    ext: decoded.ext,
    byteLength: decoded.bytes.byteLength,
  };
}

/**
 * Batch export selected local album photos into `outputDir` using atomic `.tmp` + rename writes.
 * Never writes or alters anything inside `uidDir`.
 */
export async function exportLocalPhotos(
  options: PhotoAlbumExportOptions,
): Promise<PhotoAlbumExportResult> {
  if (!isTauri()) {
    throw new Error('PHOTO_ALBUM_DESKTOP_ONLY');
  }
  const { mkdir, readDir, readFile, remove, rename, writeFile } = await import(
    '@tauri-apps/plugin-fs'
  );

  const baseOut = cleanDirPath(options.outputDir);
  if (!baseOut) {
    throw new Error('PHOTO_ALBUM_EXPORT_DIR_EMPTY');
  }

  const targetDir = options.createUidSubfolder ? joinNative(baseOut, options.uid) : baseOut;
  await mkdir(targetDir, { recursive: true });

  const existingNames = new Set<string>();
  if (options.incremental) {
    const existing = await readDir(targetDir).catch(() => []);
    for (const item of existing) {
      if (item.isFile) {
        existingNames.add(item.name.toLowerCase());
      }
    }
  }

  let exported = 0;
  let skipped = 0;
  let failed = 0;
  let totalBytes = 0;
  let cancelled = false;
  const errors: PhotoAlbumExportError[] = [];
  const total = options.entries.length;

  for (let index = 0; index < total; index += 1) {
    if (options.signal?.aborted) {
      cancelled = true;
      break;
    }

    const entry = options.entries[index];
    const sourceFile = pickExportSourceFile(entry, options.quality);
    if (!sourceFile) {
      failed += 1;
      errors.push({ photoId: entry.id, reason: 'missing_source' });
      options.onProgress?.(index + 1, total, entry.id);
      continue;
    }

    try {
      // Fast incremental skip check before reading large `.cache` files when possible:
      // check common extensions (.png / .jpg / .webp) matching the expected source file.
      if (options.incremental) {
        const expectedExt = sourceFile.toLowerCase().endsWith('.cache') ? '.png' : '.jpg';
        const predictedName = buildExportFileName(entry, expectedExt);
        if (existingNames.has(predictedName.toLowerCase())) {
          skipped += 1;
          options.onProgress?.(index + 1, total, predictedName);
          continue;
        }
      }

      const raw = await readFile(joinNative(options.uidDir, sourceFile));
      const decoded = decodePhotoBytes(raw, options.uid);
      if (!decoded) {
        failed += 1;
        errors.push({ photoId: entry.id, reason: 'invalid_image_header' });
        options.onProgress?.(index + 1, total, sourceFile);
        continue;
      }

      const fileName = buildExportFileName(entry, decoded.ext);
      if (options.incremental && existingNames.has(fileName.toLowerCase())) {
        skipped += 1;
        options.onProgress?.(index + 1, total, fileName);
        continue;
      }

      const finalPath = joinNative(targetDir, fileName);
      const tmpPath = joinNative(targetDir, `.${fileName}.maapetit.tmp`);
      try {
        await writeFile(tmpPath, decoded.bytes);
        await rename(tmpPath, finalPath);
      } catch (writeErr) {
        await remove(tmpPath).catch(() => {});
        throw writeErr;
      }

      existingNames.add(fileName.toLowerCase());
      exported += 1;
      totalBytes += decoded.bytes.byteLength;
      options.onProgress?.(index + 1, total, fileName);
    } catch (err) {
      failed += 1;
      errors.push({
        photoId: entry.id,
        reason: err instanceof Error ? err.message : String(err),
      });
      options.onProgress?.(index + 1, total, sourceFile);
    }
  }

  return {
    exported,
    skipped,
    failed,
    cancelled,
    totalBytes,
    targetDir,
    errors,
  };
}

/** Open an existing directory in the OS file explorer (creating it first if requested). */
export async function openExportDirectory(dirPath: string, ensureExists = false): Promise<void> {
  if (!isTauri()) return;
  const clean = cleanDirPath(dirPath);
  if (!clean) return;
  if (ensureExists) {
    const { mkdir } = await import('@tauri-apps/plugin-fs');
    await mkdir(clean, { recursive: true });
  }
  await openDirectory(clean);
}
