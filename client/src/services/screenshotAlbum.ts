import type { Instance, SelectedTask } from '@/types/interface';
import { readDir } from '@tauri-apps/plugin-fs';
import { normalizePathForCompare } from '@/utils/photoAlbum';
import { defaultScreenshotFolders, panoramaDirectory, resolveScreenshotFolder, screenshotTasks, type ScreenshotSource } from '@/utils/screenshotFolder';

export interface ScreenshotFolder {
  key: string;
  path: string;
  labels: string[];
}

type FolderLabels = Record<'coastal' | 'pond' | 'sixPonds' | 'cook' | 'default' | 'custom' | 'legacy', string>;

// Old captures stay in config when the task defaults move to screenshots (#1588).
const capturePaths = {
  fishing: ['screenshots/fishing', 'config/fishing_screenshots'],
  feast: ['screenshots/cooking/miracle_feast', 'config/cooking_screenshots/miracle_feast'],
};

export async function readAlbumDirectory(directory: string) {
  return readDir(directory).catch((error) => {
    // plugin-fs forwards the native I/O error code, including localized Windows messages.
    if (/\(os error [23]\)|ENOENT\b/.test(String(error))) throw new Error('PHOTO_ALBUM_FOLDER_MISSING');
    throw error;
  });
}

export async function listScreenshotFiles(directory: string) {
  const files = await readAlbumDirectory(directory);
  const images = files.filter((file) => file.isFile && !file.isSymlink && /\.(png|jpe?g|webp)$/i.test(file.name));
  if (files.length && !images.length) throw new Error('PHOTO_ALBUM_NO_IMAGES');
  return images.map((file) => file.name);
}

function configuredDirectory(task: SelectedTask, key: string) {
  const folder = task.optionValues?.[key];
  const raw = folder?.type === 'input' ? folder.values?.directory : undefined;
  return typeof raw === 'string' ? raw.trim() : '';
}

/** Re-read all task destinations at export time, including other automation tabs. */
export async function protectedScreenshotDirs(
  instances: readonly Pick<Instance, 'selectedTasks'>[],
  customDirs: readonly string[],
): Promise<string[]> {
  const paths = new Set([
    panoramaDirectory, ...Object.values(defaultScreenshotFolders), ...Object.values(capturePaths).flat(), ...customDirs.filter(Boolean),
  ]);
  for (const instance of instances) {
    for (const task of instance.selectedTasks) {
      const definition = screenshotTasks.get(task.taskName);
      if (!definition) continue;
      const path = configuredDirectory(task, definition.directory);
      if (path) paths.add(path);
    }
  }
  return Promise.all(Array.from(paths, (path) => resolveScreenshotFolder(path, '')));
}

/** Keep the task id across path changes, even when two tasks temporarily share a folder. */
export async function getScreenshotFolders(
  source: ScreenshotSource,
  instance: Pick<Instance, 'selectedTasks'> | null,
  preferred: string,
  customDir: string,
  labels: FolderLabels,
  signal?: AbortSignal,
) {
  const defaultPath = defaultScreenshotFolders[source];
  const candidates: { key: string; path: string; label: string; enabled?: boolean }[] = [];
  for (const task of instance?.selectedTasks ?? []) {
    const definition = screenshotTasks.get(task.taskName);
    if (!definition || definition.source !== source) continue;
    const enabled = task.optionValues?.[definition.toggle];
    const path = configuredDirectory(task, definition.directory);
    candidates.push({
      key: 'task:' + task.id,
      path,
      label: task.customName || labels[definition.label],
      enabled: enabled?.type === 'switch' && enabled.value,
    });
  }
  const priority = [
    ...candidates.filter((item) => item.enabled),
    ...candidates.filter((item) => !item.enabled && item.path),
  ];
  candidates.push({ key: 'default', path: defaultPath, label: labels.default });
  for (const path of capturePaths[source]) {
    if (path === defaultPath) continue;
    candidates.push({ key: path, path, label: path.startsWith('config/') ? labels.legacy : path });
  }
  if (customDir) candidates.push({ key: 'custom', path: customDir, label: labels.custom });
  const paths = await Promise.allSettled(candidates.map((item) => resolveScreenshotFolder(item.path, defaultPath)));
  signal?.throwIfAborted();
  const folders = new Map<string, ScreenshotFolder>();
  const byKey = new Map<string, ScreenshotFolder>();
  for (const [index, item] of candidates.entries()) {
    const resolved = paths[index];
    if (resolved.status === 'rejected') continue;
    const path = resolved.value;
    const normalized = normalizePathForCompare(path);
    const folder: ScreenshotFolder = folders.get(normalized) ?? { key: item.key, path, labels: [] };
    if (!folder.labels.includes(item.label)) folder.labels.push(item.label);
    folders.set(normalized, folder);
    byKey.set(item.key, folder);
  }
  if (!folders.size) throw new Error('PHOTO_ALBUM_FOLDER_UNAVAILABLE');

  // Probe each unique directory once. Only the active one needs timestamps and thumbnails.
  const all = Array.from(folders.values());
  const listings = await Promise.allSettled(all.map((folder) => listScreenshotFiles(folder.path)));
  signal?.throwIfAborted();
  const options = all.filter((_, index) => {
    const listing = listings[index];
    return listing.status === 'fulfilled' && listing.value.length > 0;
  });
  const available = new Set(options.length ? options : all);
  const keys = [preferred, ...priority.map((item) => item.key), 'default'];
  const selected = keys.find((key) => {
    const folder = byKey.get(key);
    return folder && available.has(folder);
  });
  const active = selected ? byKey.get(selected)! : options[0] ?? all[0];
  if (selected) active.key = selected;
  const listing = listings[all.indexOf(active)];
  const hasPreference = candidates.some((item) => item.key === preferred);
  const preferredFolder = byKey.get(preferred);
  const preferredListing = preferredFolder && listings[all.indexOf(preferredFolder)];
  return { options, active, listing, hasPreference, preferredFolder, preferredListing };
}

/** Screenshots include microseconds. Stitch folders use whole seconds and a UUID. */
export function parseScreenshotTime(name: string): number | null {
  const stamp = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(?:(\d{3})\d{3}-[a-f\d]{8}\.png|[a-f\d]{32})$/i.exec(name);
  if (!stamp) return null;
  const [year, month, day, hour, minute, second] = stamp.slice(1, 7).map(Number);
  const ms = Number(stamp[7] ?? 0);
  const date = new Date(year, month - 1, day, hour, minute, second, ms);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day ||
      date.getHours() !== hour || date.getMinutes() !== minute || date.getSeconds() !== second) return null;
  return date.getTime();
}
