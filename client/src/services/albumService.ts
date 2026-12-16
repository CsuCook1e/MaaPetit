import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '@/stores/appStore';
import { normalizeAgentConfigs } from '@/types/interface';
import { generateTaskPipelineOverride } from '@/utils/pipelineOverride';
import {
  connectPreferredController,
  requiresUnlockedWorkstation,
  resolvePreferredController,
} from '@/utils/controller';
import { computeResourcePaths } from '@/utils/resourcePath';
import { randomUUID } from '@/utils/randomUUID';
import {
  commitAlbumSync,
  planAlbumSync,
  type AlbumResults,
  type AlbumSectionKey,
  type AlbumSyncPlan,
} from '@/utils/albumProgress';
import { buildPiEnvVars } from '@/utils/piEnv';
import { apiGet } from '@/utils/backendApi';
import i18n, { getInterfaceLangKey } from '@/i18n';
import { isTauri } from '@/utils/paths';
import { focusWindow } from '@/utils/windowUtils';
import {
  startGlobalCallbackListener,
  waitForCtrlResult,
  waitForResResult,
  waitForTaskResult,
} from '@/components/connection/callbackCache';
import { maaService } from './maaService';
import { dailyWindowReserved, reserveDailyWindow } from './explorationService';
import { stopInstanceTasks } from './taskStopService';

const INSTANCE_ID = 'maapetit-album-sync';
const LAST_SESSION_KEY = 'maapetit-album-session-v1';

export type AlbumSyncReport = {
  session?: string;
  status?: 'running' | 'succeeded' | 'failed' | 'stopped';
  sections?: AlbumSectionKey[];
  lines: string[];
  results: AlbumResults | null;
};

type AlbumState = {
  busy: boolean;
  stopping: boolean;
  speed: number;
  overwrite: boolean;
  sections: AlbumSectionKey[];
  lines: string[];
  lastPlan: AlbumSyncPlan | null;
  pendingPlan: AlbumSyncPlan | null;
};

export const useAlbum = create<AlbumState>(() => ({
  busy: false,
  stopping: false,
  speed: 1,
  overwrite: false,
  sections: ['creature', 'plant', 'dishes'],
  lines: [],
  lastPlan: null,
  pendingPlan: null,
}));

let cancellation: AbortController | null = null;

function notifyToast(kind: 'success' | 'error', message: string): void {
  void import('sonner').then(({ toast }) => {
    toast[kind](message);
  });
}

async function readAlbumReport(session: string): Promise<AlbumSyncReport | null> {
  if (isTauri()) {
    return invoke<AlbumSyncReport | null>('read_album_sync', { session });
  }
  return apiGet<AlbumSyncReport | null>(`/album-sync?session=${encodeURIComponent(session)}`);
}

export function toggleAlbumSection(section: AlbumSectionKey): void {
  const { sections, busy } = useAlbum.getState();
  if (busy) return;
  const exists = sections.includes(section);
  if (exists && sections.length <= 1) return;
  const next = exists ? sections.filter((item) => item !== section) : [...sections, section];
  useAlbum.setState({ sections: next });
}

export function applyAlbumPlan(plan: AlbumSyncPlan, reportLines?: string[]): void {
  if (plan.totalRemoved > 0) {
    useAlbum.setState((state) => ({
      lines: reportLines ?? state.lines,
      pendingPlan: plan,
    }));
    return;
  }
  const message = commitAlbumSync(plan);
  useAlbum.setState((state) => ({
    lines: [...(reportLines ?? state.lines), message],
    lastPlan: plan,
    pendingPlan: null,
  }));
  notifyToast('success', message);
}

export function confirmPendingAlbumOverwrite(): void {
  const { pendingPlan } = useAlbum.getState();
  if (!pendingPlan) return;
  try {
    const message = commitAlbumSync(pendingPlan);
    useAlbum.setState((state) => ({
      lines: [...state.lines, message],
      lastPlan: pendingPlan,
      pendingPlan: null,
    }));
    notifyToast('success', message);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    useAlbum.setState((state) => ({ lines: [...state.lines, message], pendingPlan: null }));
    notifyToast('error', message);
  }
}

export function cancelPendingAlbumOverwrite(): void {
  useAlbum.setState((state) => ({
    lines: [...state.lines, i18n.t('album.cancelled')],
    pendingPlan: null,
  }));
}

export async function retryAlbum(): Promise<void> {
  if (useAlbum.getState().busy) return;
  useAlbum.setState({ busy: true, pendingPlan: null });
  try {
    const session = localStorage.getItem(LAST_SESSION_KEY);
    const report = session ? await readAlbumReport(session) : null;
    if (!report?.results) throw new Error(i18n.t('album.noCache'));
    const plan = planAlbumSync(report.results, useAlbum.getState().overwrite);
    applyAlbumPlan(plan, report.lines);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    useAlbum.setState((state) => ({ lines: [...state.lines, message] }));
    notifyToast('error', message);
  } finally {
    useAlbum.setState({ busy: false });
  }
}

export function stopAlbum(): void {
  if (!cancellation) return;
  useAlbum.setState({ stopping: true });
  cancellation.abort();
}

export async function startAlbum(): Promise<void> {
  if (cancellation || useAlbum.getState().busy) return;
  const { speed, overwrite, sections } = useAlbum.getState();
  if (!sections.length) return;

  const session = randomUUID().replace(/-/g, '');
  cancellation = new AbortController();
  const signal = cancellation.signal;
  useAlbum.setState({
    busy: true,
    stopping: false,
    pendingPlan: null,
    lines: [i18n.t('album.connecting')],
  });

  let timer: number | undefined;
  let reading = false;
  const pollStatus = async () => {
    if (reading || signal.aborted) return;
    reading = true;
    try {
      const report = await readAlbumReport(session);
      if (report && timer !== undefined && !signal.aborted) {
        useAlbum.setState({ lines: report.lines });
      }
    } catch {
      /* Next poll or final read will retry. */
    } finally {
      reading = false;
    }
  };

  let release: (() => void) | undefined;
  let created = false;
  let submitted = false;
  const check = () => {
    if (signal.aborted) throw new Error(i18n.t('album.aborted'));
  };

  try {
    const state = useAppStore.getState();
    const busyMessage = i18n.t('album.busy');
    if (
      document.documentElement.dataset.maapetitStarting === 'yes' ||
      dailyWindowReserved() ||
      state.instances.some((instance) => instance.isRunning)
    ) {
      throw new Error(busyMessage);
    }

    const pi = state.projectInterface;
    const activeInstance = state.instances.find((item) => item.id === state.activeInstanceId);
    const preferredName = state.activeInstanceId
      ? state.selectedController[state.activeInstanceId]
      : undefined;
    const controller = resolvePreferredController(
      pi?.controller ?? [],
      preferredName || activeInstance?.controllerName,
    );
    const resource = pi?.resource[0];
    if (!pi || !controller || !resource) throw new Error(i18n.t('album.load'));
    if (requiresUnlockedWorkstation(controller.type) && (await maaService.isWorkstationLocked())) {
      throw new Error(i18n.t('album.unlock'));
    }
    check();
    release = await reserveDailyWindow();
    check();
    const backend = await maaService.getAllStates();
    if (!backend) throw new Error(i18n.t('album.status'));
    if (Object.values(backend.instances).some((item) => item.isRunning)) {
      throw new Error(busyMessage);
    }
    if (!state.maaInitialized) await maaService.init();
    await startGlobalCallbackListener();
    check();
    await maaService.createInstance(INSTANCE_ID);
    created = true;
    const connection = await connectPreferredController(controller, activeInstance?.savedDevice, {
      mode: state.hdrCaptureMode,
      brightness: state.hdrBrightness,
    });
    if (!connection) throw new Error(i18n.t('album.game'));
    const ctrlId = await maaService.connectController(INSTANCE_ID, connection.config);
    state.registerCtrlIdName(INSTANCE_ID, ctrlId, connection.deviceName, connection.targetType);
    if ((await waitForCtrlResult(ctrlId)) !== 'succeeded') {
      throw new Error(i18n.t('album.connection'));
    }
    check();
    const resources = await maaService.loadResource(
      INSTANCE_ID,
      computeResourcePaths(resource, controller, state.basePath),
    );
    const loaded = await Promise.all(resources.map((value) => waitForResResult(value, 60000)));
    if (!resources.length || loaded.some((result) => result !== 'succeeded')) {
      throw new Error(i18n.t('album.resource'));
    }
    check();
    const envs = buildPiEnvVars({
      projectInterface: pi,
      controllerName: controller.name,
      resourceName: resource.name,
      language: state.language,
      maaVersion: state.maaVersion,
      translations: state.interfaceTranslations[getInterfaceLangKey(state.language)],
    });

    state.registerEntryTaskName('MaaPetit_AlbumSync', i18n.t('album.task'));
    const definition = {
      name: 'album_sync',
      label: i18n.t('album.task'),
      entry: 'MaaPetit_AlbumSync',
      pipeline_override: {
        MaaPetit_AlbumSync: { custom_action_param: { session, speed, sections } },
      },
    };
    const pipeline = generateTaskPipelineOverride(
      {
        id: INSTANCE_ID,
        taskName: definition.name,
        enabled: true,
        expanded: false,
        optionValues: {},
      },
      { ...pi, task: [...pi.task, definition] },
      controller.name,
      resource.name,
      state.globalOptionValues,
    );

    localStorage.setItem(LAST_SESSION_KEY, session);
    submitted = true;
    const ids = await maaService.startTasks(
      INSTANCE_ID,
      [
        {
          entry: 'MaaPetit_AlbumSync',
          task_name: 'album_sync',
          selected_task_id: INSTANCE_ID,
          pipeline_override: pipeline,
        },
      ],
      normalizeAgentConfigs(pi.agent),
      state.basePath,
      state.tcpCompatMode,
      envs,
      { name: controller.name, type: controller.type },
    );
    if (ids.length !== 1) throw new Error(i18n.t('album.submit'));
    check();
    timer = window.setInterval(() => void pollStatus(), 750);
    const outcome = await waitForTaskResult(ids[0], { signal });
    window.clearInterval(timer);
    timer = undefined;
    check();
    const report = await readAlbumReport(session);
    check();
    if (report) useAlbum.setState({ lines: report.lines });
    if (outcome !== 'succeeded' || !report?.results) {
      throw new Error(i18n.t('album.failed'));
    }
    const plan = planAlbumSync(report.results, overwrite);
    applyAlbumPlan(plan, report.lines);
  } catch (error) {
    const message = signal.aborted
      ? i18n.t('album.stopped')
      : error instanceof Error
        ? error.message
        : String(error);
    useAlbum.setState((state) => ({ lines: [...state.lines, message] }));
    if (!signal.aborted) notifyToast('error', message);
  } finally {
    window.clearInterval(timer);
    timer = undefined;
    try {
      if (submitted && !(await stopInstanceTasks(INSTANCE_ID))) {
        notifyToast('error', i18n.t('album.waiting'));
      }
      if (created) await maaService.destroyInstance(INSTANCE_ID);
    } catch (error) {
      notifyToast('error', String(error));
    }
    release?.();
    cancellation = null;
    useAlbum.setState({ busy: false, stopping: false });
    if (submitted && isTauri()) await focusWindow().catch(() => {});
  }
}
