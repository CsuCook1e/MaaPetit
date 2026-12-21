import i18n, { getInterfaceLangKey } from '@/i18n';
import { toast } from 'sonner';
import {
  isInstanceLocked,
  isRecentlyClosedLocked,
  stripLockedSecretsFromInstance,
  stripLockedSecretsFromPreAction,
  stripLockedSecretsFromTask,
} from '@/utils/lockedSecrets';
import { isTaskAvailable } from '@/utils/developerTasks';
import type { RecentlyClosedInstance } from '@/types/config';
import type {
  ActionConfig,
  Instance,
  OptionDefinition,
  OptionValue,
  SelectedTask,
} from '@/types/interface';
import { getMxuSpecialTask } from '@/types/specialTasks';
import {
  getPretaskItems,
  buildPretaskDef,
  pretaskName,
  isPretaskName,
  resolveCompatTaskDef,
} from '@/types/pretasks';
import { normalizeLegacyTaskName } from '@/utils/startGameTask';
import { loggers } from '@/utils/logger';
import { patchWebUILayout } from '@/services/appearanceStorage';
import { isTauri } from '@/utils/paths';
import {
  convertPresetOptionValue,
  generateId,
  getCurrentControllerAndResource,
  initializeAllOptionValues,
  initializeNestedOptionsForChange,
  isBackgroundModeEnabled,
  isControllerAllowed,
  isTaskBackgroundAllowed,
  isTaskCompatible,
  mapInstance,
  mapInstanceTasks,
  mapTask,
  moveItem,
} from '../helpers';
import { cacheTaskEnabledForController } from '@/utils/taskControllerCache';
import type { AppState } from '../types';
import type { AppStore } from './storeTypes';
import {
  migratePreActions,
  restoreOptionValuesFromConfig,
  normalizeSchedulePolicies,
} from './instanceConfig';

function updateSelectedName(
  selectedNames: Record<string, string>,
  instanceId: string,
  name: string | undefined,
): Record<string, string> {
  const updatedNames = { ...selectedNames };
  if (name === undefined) {
    delete updatedNames[instanceId];
  } else {
    updatedNames[instanceId] = name;
  }
  return updatedNames;
}

// 最近关闭列表最大条目数
const MAX_RECENTLY_CLOSED = 30;

function canRemoveInstance(instances: Instance[], id: string): boolean {
  return instances.length > 1 && instances.some((item) => item.id === id && !item.isRunning);
}

export function createTabsAndTasksSlice(set: AppStore['setState'], get: AppStore['getState']) {
  return {
    // 多开实例
    instances: [],
    activeInstanceId: null,
    nextInstanceNumber: 1,

    createInstance: (name, exactName, options) => {
      const id = generateId();
      const instanceNumber = get().nextInstanceNumber;
      const pi = get().projectInterface;

      // 新建空白实例时保持 0 任务；否则按 default_check 预填默认任务
      const defaultTasks: SelectedTask[] = [];
      if (pi && !options?.blank) {
        // 获取默认控制器名称，用于检查任务兼容性
        const defaultControllerName = pi.controller[0]?.name;

        const definitions = [...getPretaskItems(pi).filter((item) => item.default_check).map(buildPretaskDef), ...pi.task];
        definitions.forEach((task) => {
          if (!isPretaskName(task.name) && !task.default_check) return;

          // 检查任务是否支持默认控制器（无默认控制器时视为不支持）
          const isControllerCompatible = isControllerAllowed(task, defaultControllerName, 'deny');

          const optionValues =
            task.option && pi.option ? initializeAllOptionValues(task.option, pi.option) : {};
          defaultTasks.push({
            id: generateId(),
            taskName: task.name,
            enabled: isControllerCompatible, // 不兼容默认控制器的任务不勾选
            optionValues,
            expanded: true, // 新建配置时自动展开所有任务
          });
        });
      }

      // 默认控制器和资源名称
      const defaultControllerNameValue = pi?.controller[0]?.name;
      const defaultResourceNameValue = pi?.resource[0]?.name;

      const newInstance: Instance = {
        id,
        name:
          exactName && name
            ? name
            : name
              ? `${name} ${instanceNumber}`
              : `Config ${instanceNumber}`,
        controllerName: defaultControllerNameValue,
        resourceName: defaultResourceNameValue,
        selectedTasks: defaultTasks,
        isRunning: false,
      };

      // 收集所有新建任务的 ID 用于入场动画
      const newTaskIds = defaultTasks.map((t) => t.id);

      set((state) => {
        // 持久化默认控制器和资源选择，避免其他组件 fallback 到 controller[0] 导致判断错误
        const newSelectedController = { ...state.selectedController };
        const newSelectedResource = { ...state.selectedResource };
        if (defaultControllerNameValue) {
          newSelectedController[id] = defaultControllerNameValue;
        }
        if (defaultResourceNameValue) {
          newSelectedResource[id] = defaultResourceNameValue;
        }

        const hasPresets = (get().projectInterface?.preset?.length ?? 0) > 0;
        return {
          instances: [...state.instances, newInstance],
          activeInstanceId: id,
          nextInstanceNumber: state.nextInstanceNumber + 1,
          // 有预设时不自动展开添加任务面板，由预设选择器引导用户
          showAddTaskPanel: !hasPresets,
          animatingTaskIds: [...state.animatingTaskIds, ...newTaskIds],
          animatingTabIds: [...state.animatingTabIds, id], // 添加到标签页进入动画列表
          selectedController: newSelectedController,
          selectedResource: newSelectedResource,
        };
      });
      if (!isTauri()) patchWebUILayout({ lastActiveInstanceId: id });

      return id;
    },

    removeInstance: (id) => {
      // 关闭动画期间可能收到定时启动或其他客户端的配置变更。
      if (!canRemoveInstance(get().instances, id)) return;
      get().clearControllerRuntimeState(id);

      set((state) => {
        const instanceToClose = state.instances.find((i) => i.id === id);
        const newInstances = state.instances.filter((i) => i.id !== id);
        let newActiveId = state.activeInstanceId;

        if (state.activeInstanceId === id) {
          newActiveId = newInstances.length > 0 ? newInstances[0].id : null;
        }

        // 将关闭的实例添加到最近关闭列表
        let newRecentlyClosed = state.recentlyClosed;
        if (instanceToClose) {
          const closedRecord: RecentlyClosedInstance = {
            id: instanceToClose.id,
            name: instanceToClose.name,
            closedAt: Date.now(),
            controllerId: instanceToClose.controllerId,
            resourceId: instanceToClose.resourceId,
            controllerName: instanceToClose.controllerName,
            resourceName: instanceToClose.resourceName,
            savedDevice: instanceToClose.savedDevice,
            tasks: instanceToClose.selectedTasks.map((t) => ({
              id: t.id,
              taskName: t.taskName,
              customName: t.customName,
              enabled: t.enabled,
              enabledByController: cacheTaskEnabledForController(
                t.enabledByController,
                instanceToClose.controllerName,
                t.enabled,
              ),
              optionValues: t.optionValues,
              expanded: t.expanded,
              collapsedOptions: t.collapsedOptions,
            })),
            schedulePolicies: instanceToClose.schedulePolicies,
            preActions: instanceToClose.preActions,
          };
          // 添加到列表头部，并限制最大条目数
          newRecentlyClosed = [closedRecord, ...state.recentlyClosed].slice(0, MAX_RECENTLY_CLOSED);
        }

        // 如果删除的实例是"启动后自动执行"的目标实例，重置自动执行设置并记录被删名称
        const autoStartUpdate: Partial<AppState> = {};
        if (state.autoStartInstanceId === id) {
          autoStartUpdate.autoStartInstanceId = undefined;
          autoStartUpdate.autoRunOnLaunch = false;
          autoStartUpdate.autoStartRemovedInstanceName = instanceToClose?.name;
        }

        const remappedLockedSecrets = state.lockedSecrets.map((entry) => {
          const scope = entry.scope;
          if (
            (scope.kind === 'specialTask' ||
              scope.kind === 'preAction' ||
              scope.kind === 'passwordOption') &&
            scope.container === 'instances' &&
            scope.instanceId === id
          ) {
            return {
              ...entry,
              scope: { ...scope, container: 'recentlyClosed' as const },
            };
          }
          return entry;
        });

        return {
          instances: newInstances,
          activeInstanceId: newActiveId,
          recentlyClosed: newRecentlyClosed,
          lockedSecrets: remappedLockedSecrets,
          ...autoStartUpdate,
        };
      });
      if (!isTauri()) {
        patchWebUILayout({ lastActiveInstanceId: get().activeInstanceId ?? undefined });
      }
    },

    setActiveInstance: (id) => {
      set({ activeInstanceId: id });
      if (!isTauri()) patchWebUILayout({ lastActiveInstanceId: id ?? undefined });
    },

    updateInstance: (id, updates) =>
      set((state) => ({
        instances: mapInstance(state.instances, id, (i) => ({ ...i, ...updates })),
        ...(Object.prototype.hasOwnProperty.call(updates, 'controllerName') && {
          selectedController: updateSelectedName(
            state.selectedController,
            id,
            updates.controllerName,
          ),
        }),
        ...(Object.prototype.hasOwnProperty.call(updates, 'resourceName') && {
          selectedResource: updateSelectedName(state.selectedResource, id, updates.resourceName),
        }),
      })),

    renameInstance: (id, newName) =>
      set((state) => ({
        instances: mapInstance(state.instances, id, (i) => ({ ...i, name: newName })),
      })),

    reorderInstances: (oldIndex, newIndex) =>
      set((state) => ({ instances: moveItem(state.instances, oldIndex, newIndex) })),

    getActiveInstance: () => {
      const state = get();
      return state.instances.find((i) => i.id === state.activeInstanceId) || null;
    },

    // 任务操作
    addTaskToInstance: (instanceId, task, options) => {
      const pi = get().projectInterface;
      if (!pi) return;

      // 递归初始化所有选项（包括嵌套选项）
      const optionValues =
        task.option && pi.option ? initializeAllOptionValues(task.option, pi.option) : {};

      // 判断新任务是否有选项或描述（用于决定是否展开）
      const hasOptions = !!(task.option && task.option.length > 0);
      const hasDescription = !!task.description;
      const shouldExpand = hasOptions || hasDescription;

      const newTask: SelectedTask = {
        id: generateId(),
        taskName: task.name,
        enabled: true,
        optionValues,
        expanded: shouldExpand, // 有选项或描述的任务自动展开
      };

      set((state) => ({
        // prepend: pretask 等前置任务固定置于列表顶部
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) =>
          options?.prepend ? [newTask, ...tasks] : [...tasks, newTask],
        ),
        lastAddedTaskId: newTask.id, // 记录最近添加的任务 ID
        animatingTaskIds: [...state.animatingTaskIds, newTask.id], // 加入动画列表
      }));
    },

    // v2.3.0: 应用预设配置到实例
    applyPreset: (instanceId, presetName) => {
      const pi = get().projectInterface;
      if (!pi?.preset) return;

      const preset = pi.preset.find((p) => p.name === presetName);
      if (!preset) return;

      const newTasks: SelectedTask[] = [];

      for (const presetTask of preset.task) {
        const normalizedName = normalizeLegacyTaskName(presetTask.name);
        const prerequisite = getPretaskItems(pi).find(
          (item) => item.name === presetTask.name || pretaskName(item) === presetTask.name,
        );
        const taskDef =
          pi.task.find((t) => t.name === normalizedName) ||
          (prerequisite ? buildPretaskDef(prerequisite) : undefined);
        if (!taskDef) {
          loggers.task.warn(
            `[applyPreset] Task "${presetTask.name}" referenced in preset "${presetName}" not found in project interface and will be skipped.`,
          );
          continue;
        }

        // 初始化默认选项值
        const optionValues =
          taskDef.option && pi.option ? initializeAllOptionValues(taskDef.option, pi.option) : {};

        // 用预设值覆盖
        if (presetTask.option && pi.option) {
          for (const [optionKey, presetValue] of Object.entries(presetTask.option)) {
            const converted = convertPresetOptionValue(optionKey, presetValue, pi.option);
            if (converted) {
              optionValues[optionKey] = converted;
            }
          }
        }

        newTasks.push({
          id: generateId(),
          taskName: taskDef.name,
          enabled: presetTask.enabled !== false,
          optionValues,
          expanded: true,
        });
      }

      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, () => newTasks),
      }));
    },

    // 通用 MXU 特殊任务添加函数
    addMxuSpecialTask: (
      instanceId: string,
      taskName: string,
      initialValues?: Record<string, string>,
      taskOptions?: {
        enabled?: boolean;
        expanded?: boolean;
        customName?: string;
        switchOverrides?: Record<string, boolean>;
      },
    ) => {
      // 从注册表获取特殊任务定义
      const specialTask = getMxuSpecialTask(taskName);

      if (!specialTask) {
        loggers.task.warn(`未找到特殊任务定义: ${taskName}`);
        return '';
      }

      // 根据任务定义初始化选项值
      const optionValues: Record<string, OptionValue> = {};

      for (const [optionKey, optionDef] of Object.entries(specialTask.optionDefs) as [
        string,
        OptionDefinition,
      ][]) {
        if (optionDef.type === 'input') {
          const values: Record<string, string> = {};
          for (const input of optionDef.inputs || []) {
            values[input.name] = initialValues?.[input.name] ?? input.default ?? '';
          }
          optionValues[optionKey] = { type: 'input', values };
        } else if (optionDef.type === 'switch') {
          const overridden = taskOptions?.switchOverrides?.[optionKey];
          if (overridden !== undefined) {
            optionValues[optionKey] = { type: 'switch', value: overridden };
          } else {
            const defaultCase = optionDef.default_case;
            const isOn = defaultCase === 'Yes' || defaultCase === optionDef.cases[0]?.name;
            optionValues[optionKey] = { type: 'switch', value: isOn };
          }
        } else if (optionDef.type === 'checkbox') {
          const defaultCases = optionDef.default_case || [];
          optionValues[optionKey] = { type: 'checkbox', caseNames: [...defaultCases] };
        } else if (optionDef.type === 'select') {
          const caseName =
            (optionDef.default_case as string | undefined) || optionDef.cases?.[0]?.name || '';
          optionValues[optionKey] = { type: 'select', caseName };
        } else if (optionDef.type === 'hotkey') {
          const values: Record<string, string> = {};
          for (const input of optionDef.hotkeys || []) {
            values[input.name] = initialValues?.[input.name] ?? input.default ?? '';
          }
          optionValues[optionKey] = { type: 'hotkey', values };
        }
      }

      const newTask: SelectedTask = {
        id: generateId(),
        taskName,
        customName: taskOptions?.customName,
        enabled: taskOptions?.enabled ?? true,
        optionValues,
        expanded: taskOptions?.expanded ?? true,
      };

      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) => [...tasks, newTask]),
        lastAddedTaskId: newTask.id,
        animatingTaskIds: [...state.animatingTaskIds, newTask.id],
      }));

      return newTask.id;
    },

    removeTaskFromInstance: (instanceId, taskId) =>
      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) =>
          tasks.filter((t) => t.id !== taskId),
        ),
      })),

    reorderTasks: (instanceId, oldIndex, newIndex) =>
      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) =>
          moveItem(tasks, oldIndex, newIndex),
        ),
      })),

    toggleTaskEnabled: (instanceId, taskId) =>
      set((state) => ({
        instances: mapTask(state.instances, instanceId, taskId, (t) => {
          if (t.runOnce) {
            return { ...t, enabled: false, runOnce: false };
          }
          return { ...t, enabled: !t.enabled, runOnce: false };
        }),
      })),

    setTaskRunOnce: (instanceId, taskId, runOnce) =>
      set((state) => ({
        instances: mapTask(state.instances, instanceId, taskId, (t) =>
          runOnce ? { ...t, enabled: false, runOnce: true } : { ...t, runOnce: false },
        ),
      })),

    clearAllTaskRunOnce: (instanceId) =>
      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) =>
          tasks.map((t) => (t.runOnce ? { ...t, runOnce: false } : t)),
        ),
      })),

    toggleTaskExpanded: (instanceId, taskId) =>
      set((state) => ({
        instances: mapTask(state.instances, instanceId, taskId, (t) => ({
          ...t,
          expanded: !t.expanded,
        })),
      })),

    toggleOptionCollapsed: (instanceId, taskId, optionKey) =>
      set((state) => ({
        instances: mapTask(state.instances, instanceId, taskId, (t) => ({
          ...t,
          collapsedOptions: {
            ...(t.collapsedOptions ?? {}),
            [optionKey]: !t.collapsedOptions?.[optionKey],
          },
        })),
      })),

    setTaskOptionValue: (instanceId, taskId, optionKey, value) => {
      const pi = get().projectInterface;

      set((state) => ({
        instances: mapTask(state.instances, instanceId, taskId, (t) => {
          const newOptionValues = { ...t.optionValues, [optionKey]: value };
          initializeNestedOptionsForChange(optionKey, value, pi?.option, newOptionValues);

          return { ...t, optionValues: newOptionValues };
        }),
      }));
    },

    globalOptionValues: {},

    setGlobalOptionValue: (optionKey, value) => {
      const pi = get().projectInterface;

      set((state) => {
        const newValues = { ...state.globalOptionValues, [optionKey]: value };
        initializeNestedOptionsForChange(optionKey, value, pi?.option, newValues);

        return { globalOptionValues: newValues };
      });
    },

    selectAllTasks: (instanceId, enabled) =>
      set((state) => {
        const { controllerName, resourceName } = getCurrentControllerAndResource(state, instanceId);
        const backgroundMode = isBackgroundModeEnabled(
          state.globalOptionValues,
          state.projectInterface,
        );

        return {
          instances: mapInstanceTasks(state.instances, instanceId, (tasks) =>
            tasks.map((t) => {
              if (!enabled) return { ...t, enabled: false, runOnce: false };
              // 全选时不兼容（含后台模式下不支持）的任务显式禁用
              const taskDef = resolveCompatTaskDef(state.projectInterface, t.taskName);
              if (
                !isTaskAvailable(taskDef, state.devMode) ||
                !isTaskCompatible(taskDef, controllerName, resourceName) ||
                !isTaskBackgroundAllowed(t.taskName, backgroundMode)
              ) {
                return { ...t, enabled: false, runOnce: false };
              }
              return { ...t, enabled: true, runOnce: false };
            }),
          ),
        };
      }),

    collapseAllTasks: (instanceId, expanded) =>
      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) =>
          tasks.map((t) => ({ ...t, expanded })),
        ),
      })),

    renameTask: (instanceId, taskId, newName) =>
      set((state) => ({
        instances: mapTask(state.instances, instanceId, taskId, (t) => ({
          ...t,
          customName: newName || undefined,
        })),
      })),

    // 复制任务
    duplicateTask: (instanceId, taskId) => {
      const state = get();
      const instance = state.instances.find((i) => i.id === instanceId);
      if (!instance) return;

      const taskIndex = instance.selectedTasks.findIndex((t) => t.id === taskId);
      if (taskIndex === -1) return;

      const originalTask = instance.selectedTasks[taskIndex];

      // 计算新任务的显示名称
      const copySuffix = i18n.t('common.copySuffix');
      let newCustomName: string;
      if (originalTask.customName) {
        newCustomName = `${originalTask.customName}${copySuffix}`;
      } else {
        // 获取任务的原始 label
        const taskDef = state.projectInterface?.task.find((t) => t.name === originalTask.taskName);
        const langKey = getInterfaceLangKey(state.language);
        const originalLabel =
          state.resolveI18nText(taskDef?.label, langKey) || taskDef?.name || originalTask.taskName;
        newCustomName = `${originalLabel}${copySuffix}`;
      }

      const sanitizedOriginal = stripLockedSecretsFromTask(
        originalTask,
        instanceId,
        state.lockedSecrets,
      );
      const newTask: SelectedTask = {
        ...sanitizedOriginal,
        id: generateId(),
        customName: newCustomName,
        runOnce: false,
        enabledByController: sanitizedOriginal.enabledByController
          ? { ...sanitizedOriginal.enabledByController }
          : undefined,
        optionValues: { ...sanitizedOriginal.optionValues },
      };

      const tasks = [...instance.selectedTasks];
      tasks.splice(taskIndex + 1, 0, newTask);

      set({
        instances: mapInstanceTasks(state.instances, instanceId, () => tasks),
      });
    },

    // 上移任务
    moveTaskUp: (instanceId, taskId) =>
      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) => {
          const taskIndex = tasks.findIndex((t) => t.id === taskId);
          return moveItem(tasks, taskIndex, taskIndex - 1);
        }),
      })),

    // 下移任务
    moveTaskDown: (instanceId, taskId) =>
      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) => {
          const taskIndex = tasks.findIndex((t) => t.id === taskId);
          return moveItem(tasks, taskIndex, taskIndex + 1);
        }),
      })),

    // 置顶任务
    moveTaskToTop: (instanceId, taskId) =>
      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) =>
          moveItem(
            tasks,
            tasks.findIndex((t) => t.id === taskId),
            0,
          ),
        ),
      })),

    // 置底任务
    moveTaskToBottom: (instanceId, taskId) =>
      set((state) => ({
        instances: mapInstanceTasks(state.instances, instanceId, (tasks) =>
          moveItem(
            tasks,
            tasks.findIndex((t) => t.id === taskId),
            tasks.length - 1,
          ),
        ),
      })),

    // 复制实例
    duplicateInstance: (instanceId) => {
      const state = get();
      const sourceInstance = state.instances.find((i) => i.id === instanceId);
      if (!sourceInstance) return '';

      const newId = generateId();
      const instanceNumber = state.nextInstanceNumber;

      const sanitizedSource = stripLockedSecretsFromInstance(
        sourceInstance,
        state.lockedSecrets,
      );
      const newInstance: Instance = {
        ...sanitizedSource,
        id: newId,
        name: `${sanitizedSource.name}${i18n.t('common.copySuffix')}`,
        selectedTasks: sanitizedSource.selectedTasks.map((t) => ({
          ...t,
          id: generateId(),
          runOnce: false,
          enabledByController: t.enabledByController ? { ...t.enabledByController } : undefined,
          optionValues: { ...t.optionValues },
        })),
        isRunning: false,
        activeRunId: undefined,
        activeRunStartedAt: undefined,
        runFrameSize: undefined,
        schedulePolicies: sanitizedSource.schedulePolicies?.map((policy) => ({
          ...policy,
          id: generateId(),
          enabled: false,
          weekdays: [...policy.weekdays],
          times: [...policy.times],
        })),
        preActions: sanitizedSource.preActions?.map((a) => ({ ...a, id: generateId() })),
      };

      // 复制源实例的控制器和资源选择
      const newSelectedController = { ...state.selectedController };
      const newSelectedResource = { ...state.selectedResource };
      const sourceControllerName =
        state.selectedController[instanceId] || sourceInstance.controllerName;
      const sourceResourceName = state.selectedResource[instanceId] || sourceInstance.resourceName;
      if (sourceControllerName) {
        newSelectedController[newId] = sourceControllerName;
      }
      if (sourceResourceName) {
        newSelectedResource[newId] = sourceResourceName;
      }

      set({
        instances: [...state.instances, newInstance],
        activeInstanceId: newId,
        nextInstanceNumber: instanceNumber + 1,
        selectedController: newSelectedController,
        selectedResource: newSelectedResource,
      });
      if (!isTauri()) patchWebUILayout({ lastActiveInstanceId: newId });

      return newId;
    },

    // v2.3.0: 跳过预设选择的实例（不持久化，每次启动重置）
    skippedPresetInstanceIds: new Set<string>(),
    skipPreset: (instanceId) =>
      set((state) => ({
        skippedPresetInstanceIds: new Set([...state.skippedPresetInstanceIds, instanceId]),
        showAddTaskPanel: true,
      })),

    // v2.3.0: 预设初始化标记（持久化）
    presetInitialized: false,
    nikkiPresetVersion: 0,
    setPresetInitialized: (value) => set({ presetInitialized: value }),

    // 全局 UI 状态
    showAddTaskPanel: false,
    setShowAddTaskPanel: (show) =>
      set((state) => ({
        showAddTaskPanel: show,
        // 手动收起面板时清除所有 "new" 标记
        newTaskNames: show ? state.newTaskNames : [],
      })),

    // 最近添加的任务 ID
    lastAddedTaskId: null,
    clearLastAddedTaskId: () => set({ lastAddedTaskId: null }),

    // 正在播放入场动画的任务 ID 列表
    animatingTaskIds: [],
    removeAnimatingTaskId: (taskId) =>
      set((state) => ({
        animatingTaskIds: state.animatingTaskIds.filter((id) => id !== taskId),
      })),

    // 标签页动画状态
    animatingTabIds: [],
    closingTabIds: [],
    removeAnimatingTabId: (tabId) =>
      set((state) => ({
        animatingTabIds: state.animatingTabIds.filter((id) => id !== tabId),
      })),
    startTabCloseAnimation: (tabId) => {
      // 确认框里的目标可能已经过期，批量关闭时只计入未在关闭的标签。
      const { instances, closingTabIds } = get();
      const closing = new Set(closingTabIds);
      const open = instances.filter((item) => !closing.has(item.id));
      if (!canRemoveInstance(open, tabId)) return;

      // 添加到关闭动画列表
      set((s) => ({
        closingTabIds: [...s.closingTabIds, tabId],
      }));

      // 动画结束后真正删除
      setTimeout(() => {
        const currentState = get();
        // 从关闭动画列表移除
        set((s) => ({
          closingTabIds: s.closingTabIds.filter((id) => id !== tabId),
        }));
        // 调用原始的 removeInstance
        currentState.removeInstance(tabId);
      }, 120); // 与 CSS 动画时长一致
    },

    // 新增任务名称列表（会持久化到配置文件）
    newTaskNames: [],
    removeNewTaskName: (name) =>
      set((state) => ({
        newTaskNames: state.newTaskNames.filter((n) => n !== name),
      })),

    addPreAction: (
      instanceId: string,
      action: ActionConfig,
      dedup?: { field: 'program'; value: string },
    ) => {
      let added = true;
      set((state) => {
        if (dedup) {
          const inst = state.instances.find((i) => i.id === instanceId);
          if (
            inst?.preActions?.some(
              (a) => a[dedup.field].toLowerCase() === dedup.value.toLowerCase(),
            )
          ) {
            added = false;
            return state;
          }
        }
        return {
          instances: mapInstance(state.instances, instanceId, (i) => ({
            ...i,
            preActions: [...(i.preActions || []), action],
          })),
        };
      });
      return added;
    },

    updatePreAction: (instanceId: string, actionId: string, updates: Partial<ActionConfig>) =>
      set((state) => ({
        instances: mapInstance(state.instances, instanceId, (i) => ({
          ...i,
          preActions: i.preActions?.map((a) => (a.id === actionId ? { ...a, ...updates } : a)),
        })),
      })),

    removePreAction: (instanceId: string, actionId: string) =>
      set((state) => ({
        instances: mapInstance(state.instances, instanceId, (i) => {
          const filtered = i.preActions?.filter((a) => a.id !== actionId);
          return { ...i, preActions: filtered?.length ? filtered : undefined };
        }),
      })),

    reorderPreActions: (instanceId: string, oldIndex: number, newIndex: number) =>
      set((state) => ({
        instances: mapInstance(state.instances, instanceId, (i) => {
          if (!i.preActions) return i;
          const items = moveItem(i.preActions, oldIndex, newIndex);
          return items === i.preActions ? i : { ...i, preActions: items };
        }),
      })),

    renamePreAction: (instanceId: string, actionId: string, name: string) =>
      set((state) => ({
        instances: mapInstance(state.instances, instanceId, (i) => ({
          ...i,
          preActions: i.preActions?.map((a) =>
            a.id === actionId ? { ...a, customName: name || undefined } : a,
          ),
        })),
      })),

    duplicatePreAction: (instanceId: string, actionId: string) =>
      set((state) => ({
        instances: mapInstance(state.instances, instanceId, (i) => {
          if (!i.preActions) return i;
          const idx = i.preActions.findIndex((a) => a.id === actionId);
          if (idx === -1) return i;
          const source = stripLockedSecretsFromPreAction(
            i.preActions[idx],
            instanceId,
            state.lockedSecrets,
          );
          const copy: ActionConfig = { ...source, id: generateId() };
          const items = [...i.preActions];
          items.splice(idx + 1, 0, copy);
          return { ...i, preActions: items };
        }),
      })),

    // 前置动作连接延迟（默认 5 秒）
    preActionConnectDelaySec: 5,

    // 最近关闭的实例
    recentlyClosed: [],

    reopenRecentlyClosed: (id) => {
      const state = get();
      const closedInstance = state.recentlyClosed.find((i) => i.id === id);
      if (!closedInstance) return null;
      if (
        isRecentlyClosedLocked(state.lockedSecrets, id) ||
        isInstanceLocked(state.lockedSecrets, id)
      ) {
        toast.warning(i18n.t('config.lockedRecentlyClosedBlocked'));
        return null;
      }

      const pi = state.projectInterface;

      const newId = generateId();
      const newInstance: Instance = {
        id: newId,
        name: closedInstance.name,
        controllerId: closedInstance.controllerId,
        resourceId: closedInstance.resourceId,
        controllerName: closedInstance.controllerName,
        resourceName: closedInstance.resourceName,
        savedDevice: closedInstance.savedDevice,
        selectedTasks: closedInstance.tasks.map((t) => ({
          id: generateId(),
          taskName: t.taskName,
          customName: t.customName,
          enabled: t.enabled,
          enabledByController: t.enabledByController ? { ...t.enabledByController } : undefined,
          // 内置任务的选项由 MXU 单独定义，按项目选项清理会把它们全部丢弃。
          optionValues: getMxuSpecialTask(t.taskName)
            ? { ...t.optionValues }
            : restoreOptionValuesFromConfig(t.optionValues, pi, pi?.name),
          expanded: t.expanded ?? false,
          collapsedOptions: t.collapsedOptions ? { ...t.collapsedOptions } : undefined,
        })),
        isRunning: false,
        schedulePolicies: normalizeSchedulePolicies(closedInstance),
        preActions: migratePreActions(closedInstance, 'recentlyClosed', state.lockedSecrets),
      };

      // 恢复选中的控制器和资源状态
      const newSelectedController = { ...state.selectedController };
      const newSelectedResource = { ...state.selectedResource };
      if (closedInstance.controllerName) {
        newSelectedController[newId] = closedInstance.controllerName;
      }
      if (closedInstance.resourceName) {
        newSelectedResource[newId] = closedInstance.resourceName;
      }

      set({
        instances: [...state.instances, newInstance],
        activeInstanceId: newId,
        recentlyClosed: state.recentlyClosed.filter((i) => i.id !== id),
        selectedController: newSelectedController,
        selectedResource: newSelectedResource,
      });
      if (!isTauri()) patchWebUILayout({ lastActiveInstanceId: newId });

      return newId;
    },

    removeFromRecentlyClosed: (id) =>
      set((state) => ({
        recentlyClosed: state.recentlyClosed.filter((i) => i.id !== id),
      })),

    clearRecentlyClosed: () => set({ recentlyClosed: [] }),
  } satisfies Partial<AppState>;
}
