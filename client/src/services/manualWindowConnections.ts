import { useAppStore } from '@/stores/appStore';
import { maaService } from '@/services/maaService';
import { queueWindowWork } from '@/services/explorationService';
import { supportsManualWindowSelection } from '@/services/controller';
import { loggers } from '@/utils/logger';

const log = loggers.task;

/**
 * Release idle Win32 connections after the global manual window selection
 * changes. The next task on each released instance reconnects against the
 * current selection instead of staying bound to the old window.
 */
export async function releaseIdleWin32Connections(): Promise<void> {
  const state = useAppStore.getState();
  const controllers = state.projectInterface?.controller ?? [];
  const targets = state.instances.filter((instance) => {
    if (instance.isRunning) return false;
    if (state.instanceConnectionStatus[instance.id] !== 'Connected') return false;
    const controllerName =
      state.selectedController[instance.id] || instance.controllerName || controllers[0]?.name;
    const controller =
      controllers.find((item) => item.name === controllerName) ?? controllers[0];
    return supportsManualWindowSelection(controller?.type);
  });
  for (const instance of targets) {
    try {
      const outcome = await queueWindowWork(() => maaService.releaseController(instance.id));
      if (outcome === 'released') {
        useAppStore
          .getState()
          .setInstanceConnectionStatus(instance.id, 'Disconnected', { keepRuntimeState: true });
      }
    } catch (error) {
      log.warn('释放旧窗口连接失败:', instance.id, error);
    }
  }
}
