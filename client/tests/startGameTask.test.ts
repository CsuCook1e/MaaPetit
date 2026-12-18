import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { ProjectInterface } from '@/types/interface';
import { isTaskBackgroundAllowed } from '@/stores/helpers';
import { migrateSpotFlow } from '@/utils/spotFishingMigration';
import {
  buildStartGameLaunchCommand,
  getStartGameTimeoutSeconds,
  isStartGameTaskName,
  normalizeLegacyTaskName,
} from '@/utils/startGameTask';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => undefined),
}));

vi.mock('@/services/configService', () => ({
  saveConfig: vi.fn(async () => ({ ok: true, lockedSecrets: [] })),
  refreshConfiguration: vi.fn(async () => false),
  resetLockedConfigSecrets: vi.fn(async () => ({ config: {}, lockedSecrets: [], storeError: null })),
}));

const testInterface: ProjectInterface = {
  interface_version: 2,
  name: 'MaaPetit',
  controller: [
    { name: 'petit_windows', type: 'Win32' },
    { name: 'petit_macos', type: 'MacOS' },
  ],
  resource: [{ name: 'default', path: ['./resource'] }],
  agent: {
    child_exec: './python/python.exe',
    child_args: ['-u', '-m', 'maapetit.agent'],
  },
  task: [
    {
      name: 'start_game',
      label: '启动游戏',
      entry: 'MaaPetit_StartGame',
      group: ['game_control'],
      controller: ['petit_windows', 'petit_macos'],
      option: ['StartGameProgram', 'StartGameTimeout'],
      default_check: true,
    },
    {
      name: 'claim_mail',
      label: '领取飞件箱',
      entry: 'MaaPetit_ClaimMail',
      group: ['routine'],
      default_check: true,
    },
    {
      name: 'close_game',
      label: '关闭游戏',
      entry: 'MaaPetit_CloseGame',
      group: ['game_control'],
      default_check: false,
    },
  ],
  option: {
    StartGameProgram: {
      type: 'input',
      inputs: [{ name: 'path', default: '', input_type: 'file' }],
    },
    StartGameTimeout: {
      type: 'input',
      inputs: [{ name: 'seconds', default: '900', pipeline_type: 'int' }],
      pipeline_override: {
        MaaPetit_StartGame: { custom_action_param: { timeout: '{seconds}' } },
      },
    },
  },
};

describe('startGameTask helpers & legacy migration', () => {
  beforeEach(async () => {
    const { useAppStore } = await import('@/stores/appStore');
    useAppStore.setState({
      projectInterface: testInterface,
      instances: [],
      recentlyClosed: [],
      newTaskNames: [],
      showAddTaskPanel: false,
    });
  });

  it('recognizes canonical and legacy pretask names for start_game', () => {
    expect(isStartGameTaskName('start_game')).toBe(true);
    expect(isStartGameTaskName('__MXU_PRETASK__start_game')).toBe(true);
    expect(isStartGameTaskName('__MXU_PRETASK__start_game_macos')).toBe(true);
    expect(isStartGameTaskName('close_game')).toBe(false);
    expect(isStartGameTaskName(undefined)).toBe(false);

    expect(normalizeLegacyTaskName('__MXU_PRETASK__start_game')).toBe('start_game');
    expect(normalizeLegacyTaskName('__MXU_PRETASK__start_game_macos')).toBe('start_game');
    expect(normalizeLegacyTaskName('start_game')).toBe('start_game');
    expect(normalizeLegacyTaskName('claim_mail')).toBe('claim_mail');
  });

  it('allows start_game in background mode just like legacy pretask', () => {
    expect(isTaskBackgroundAllowed('start_game', true)).toBe(true);
    expect(isTaskBackgroundAllowed('close_game', true)).toBe(true);
    expect(isTaskBackgroundAllowed('fishing_coastal', true)).toBe(false);
  });

  it('builds start_game launch command with serialized program and timeout options', () => {
    const cmd = buildStartGameLaunchCommand(
      {
        id: 'sg-1',
        taskName: 'start_game',
        enabled: true,
        optionValues: {
          StartGameProgram: { type: 'input', values: { path: 'D:/Game/launcher.exe' } },
          StartGameTimeout: { type: 'input', values: { seconds: '240' } },
        },
      },
      testInterface,
    );
    expect(cmd.program).toBe('./python/python.exe');
    expect(cmd.timeout).toBe(240);
    expect(cmd.args.slice(0, 2)).toEqual(['-m', 'maapetit.agent.start_game']);
    expect(JSON.parse(cmd.args[2])).toEqual({
      StartGameProgram: { path: 'D:/Game/launcher.exe' },
      StartGameTimeout: { seconds: '240' },
    });
    expect(
      getStartGameTimeoutSeconds({
        id: 'sg-default',
        taskName: 'start_game',
        enabled: true,
        optionValues: {},
      }),
    ).toBe(900);
  });

  it('migrates legacy pretask start_game in importConfig and preserves order, options, and no spurious new badge', async () => {
    const { useAppStore } = await import('@/stores/appStore');
    useAppStore.getState().importConfig({
      version: '1.0',
      knownTaskNames: ['claim_mail', 'close_game'],
      settings: {
        theme: 'light',
        accentColor: 'quece',
        language: 'zh-CN',
        backgroundOpacity: 50,
      },
      instances: [
        {
          id: 'inst-1',
          name: '重启流',
          controllerName: 'petit_windows',
          resourceName: 'default',
          tasks: [
            { id: 't1', taskName: 'claim_mail', enabled: true, optionValues: {} },
            { id: 't2', taskName: 'close_game', enabled: true, optionValues: {} },
            {
              id: 't3',
              taskName: '__MXU_PRETASK__start_game',
              enabled: true,
              optionValues: {
                StartGameProgram: { type: 'input', values: { path: 'C:/HYP/launcher.exe' } },
                StartGameTimeout: { type: 'input', values: { seconds: '300' } },
              },
            },
          ],
        },
      ],
      recentlyClosed: [
        {
          id: 'closed-1',
          name: 'macOS旧页',
          closedAt: 1,
          tasks: [
            {
              id: 't-mac',
              taskName: '__MXU_PRETASK__start_game_macos',
              enabled: true,
              optionValues: {
                StartGameTimeout: { type: 'input', values: { seconds: '180' } },
              },
            },
          ],
        },
      ],
    });

    const state = useAppStore.getState();
    const tasks = state.instances[0].selectedTasks;
    expect(tasks.map((t) => t.taskName)).toEqual(['claim_mail', 'close_game', 'start_game']);
    expect(tasks[2].id).toBe('t3');
    expect(tasks[2].optionValues.StartGameProgram).toEqual({
      type: 'input',
      values: { path: 'C:/HYP/launcher.exe' },
    });
    expect(tasks[2].optionValues.StartGameTimeout).toEqual({
      type: 'input',
      values: { seconds: '300' },
    });
    expect(state.recentlyClosed[0].tasks[0].taskName).toBe('start_game');
    expect(state.newTaskNames).not.toContain('start_game');
  });

  it('treats start_game as a helper during spot fishing migration', () => {
    const migrated = migrateSpotFlow(
      {
        controllerName: 'petit_windows',
        resourceName: 'default',
        tasks: [
          { id: 'sg', taskName: 'start_game', enabled: true, optionValues: {} },
          { id: 'spot', taskName: 'fishing_spot', enabled: true, optionValues: {} },
          { id: 'cg', taskName: 'close_game', enabled: true, optionValues: {} },
        ],
      },
      { projectInterface: testInterface, devMode: false },
    );
    expect(migrated.tasks.map((t) => ({ name: t.taskName, enabled: t.enabled }))).toEqual([
      { name: 'start_game', enabled: false },
      { name: 'close_game', enabled: false },
    ]);
  });
});
