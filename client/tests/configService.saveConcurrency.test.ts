import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fsState = vi.hoisted(() => ({
  files: new Map<string, string>(),
  dirs: new Set<string>(),
  tempPaths: [] as string[],
  activeWrites: 0,
  maxActiveWrites: 0,
  onWriteStart: null as ((path: string, content: string) => Promise<void> | void) | null,
  notifyCalls: [] as unknown[],
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: vi.fn(async (path: string) => fsState.files.has(path) || fsState.dirs.has(path)),
  mkdir: vi.fn(async (path: string) => {
    fsState.dirs.add(path);
  }),
  readDir: vi.fn(async () => []),
  readTextFile: vi.fn(async (path: string) => {
    const content = fsState.files.get(path);
    if (content === undefined) {
      throw new Error(`ENOENT: ${path}`);
    }
    return content;
  }),
  writeTextFile: vi.fn(async (path: string, content: string) => {
    if (path.endsWith('.tmp')) {
      fsState.tempPaths.push(path);
      fsState.activeWrites++;
      fsState.maxActiveWrites = Math.max(fsState.maxActiveWrites, fsState.activeWrites);
    }
    try {
      if (fsState.onWriteStart) {
        await fsState.onWriteStart(path, content);
      }
      fsState.files.set(path, content);
    } finally {
      if (path.endsWith('.tmp')) {
        fsState.activeWrites--;
      }
    }
  }),
  rename: vi.fn(async (from: string, to: string) => {
    const content = fsState.files.get(from);
    if (content === undefined) {
      throw new Error(`ENOENT rename: ${from}`);
    }
    fsState.files.delete(from);
    fsState.files.set(to, content);
  }),
  remove: vi.fn(async (path: string) => {
    fsState.files.delete(path);
  }),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, payload?: { config?: unknown }) => {
    if (cmd === 'notify_config_changed') {
      fsState.notifyCalls.push(payload?.config);
    }
    return undefined;
  }),
}));

vi.mock('@/utils/paths', async () => {
  const actual = await vi.importActual<typeof import('@/utils/paths')>('@/utils/paths');
  return {
    ...actual,
    isTauri: () => true,
    getCacheDir: async () => '/mock/cache',
  };
});

import { saveConfig } from '@/services/configService';
import type { MxuConfig } from '@/types/config';

function makeConfig(theme: 'light' | 'dark', language: string): MxuConfig {
  return {
    version: '1.0',
    instances: [
      {
        id: 'tab-1',
        name: '默认',
        controllerName: 'win32_ctrl',
        resourceName: 'default_res',
        tasks: [],
      },
    ],
    settings: { theme, language },
    globalOptionValues: {},
    recentlyClosed: [],
    interfaceTaskSnapshot: [],
    newTaskNames: [],
    lastActiveInstanceId: 'tab-1',
    presetInitialized: true,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('configService.saveConfig concurrency safety', () => {
  beforeEach(() => {
    fsState.files.clear();
    fsState.dirs.clear();
    fsState.tempPaths.length = 0;
    fsState.activeWrites = 0;
    fsState.maxActiveWrites = 0;
    fsState.onWriteStart = null;
    fsState.notifyCalls.length = 0;
  });

  afterEach(() => {
    fsState.onWriteStart = null;
  });

  it('serializes overlapping saves with unique temp paths so an older slow write cannot overwrite a newer save', async () => {
    const firstWriteGate = deferred();
    const firstWriteStarted = deferred();
    let writeCall = 0;

    fsState.onWriteStart = async (path: string) => {
      if (!path.endsWith('.tmp')) return;
      writeCall++;
      if (writeCall === 1) {
        firstWriteStarted.resolve();
        await firstWriteGate.promise;
      }
    };

    const olderSave = saveConfig('/mock/app', makeConfig('light', 'zh-CN'), 'MaaPetit');
    await firstWriteStarted.promise;

    const newerSave = saveConfig('/mock/app', makeConfig('dark', 'en-US'), 'MaaPetit');

    // Allow microtasks to run; while serialized, the second write must not start yet.
    await Promise.resolve();
    await Promise.resolve();
    expect(fsState.maxActiveWrites).toBe(1);

    firstWriteGate.resolve();
    const [ok1, ok2] = await Promise.all([olderSave, newerSave]);

    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(fsState.maxActiveWrites).toBe(1);
    expect(fsState.tempPaths).toHaveLength(2);
    expect(new Set(fsState.tempPaths).size).toBe(2);

    const finalRaw = fsState.files.get('/mock/app/config/mxu-MaaPetit.json');
    expect(finalRaw).toBeDefined();
    const finalConfig = JSON.parse(finalRaw!) as MxuConfig;
    expect(finalConfig.settings.theme).toBe('dark');
    expect(finalConfig.settings.language).toBe('en-US');
  });

  it('continues processing subsequent queued saves after an earlier write fails', async () => {
    let writeCall = 0;
    fsState.onWriteStart = async (path: string) => {
      if (!path.endsWith('.tmp')) return;
      writeCall++;
      if (writeCall === 1) {
        throw new Error('disk busy');
      }
    };

    const [firstOk, secondOk] = await Promise.all([
      saveConfig('/mock/app', makeConfig('light', 'zh-CN'), 'MaaPetit'),
      saveConfig('/mock/app', makeConfig('dark', 'en-US'), 'MaaPetit'),
    ]);

    expect(firstOk).toBe(false);
    expect(secondOk).toBe(true);

    const finalRaw = fsState.files.get('/mock/app/config/mxu-MaaPetit.json');
    expect(finalRaw).toBeDefined();
    const finalConfig = JSON.parse(finalRaw!) as MxuConfig;
    expect(finalConfig.settings.theme).toBe('dark');
    expect(finalConfig.settings.language).toBe('en-US');
  });
});
