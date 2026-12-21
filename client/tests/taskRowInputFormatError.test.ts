import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import i18n, { getSupportedLanguages, setLanguage } from '@/i18n';
import enUS from '@/i18n/locales/en-US';
import jaJP from '@/i18n/locales/ja-JP';
import koKR from '@/i18n/locales/ko-KR';
import viVN from '@/i18n/locales/vi-VN';
import zhCN from '@/i18n/locales/zh-CN';
import zhTW from '@/i18n/locales/zh-TW';
import { TaskItem } from '@/components/TaskItem';
import { useAppStore } from '@/stores/appStore';
import type { ProjectInterface, SelectedTask } from '@/types/interface';

// Render the current fixture instead of Zustand's empty server snapshot.
vi.mock('@/stores/appStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/appStore')>();
  const store = actual.useAppStore;
  return {
    ...actual,
    useAppStore: Object.assign(
      (select: (state: ReturnType<typeof store.getState>) => unknown) => select(store.getState()),
      store,
    ),
  };
});

const LOCALES = {
  'zh-CN': zhCN,
  'zh-TW': zhTW,
  'en-US': enUS,
  'ja-JP': jaJP,
  'ko-KR': koKR,
  'vi-VN': viVN,
} as const;

function makeProjectInterface(): ProjectInterface {
  return {
    interface_version: 2,
    name: 'Test',
    controller: [],
    resource: [],
    task: [{ name: 'CustomMove', entry: 'CustomMove', option: ['MoveSteps'] }],
    option: {
      MoveSteps: {
        type: 'input',
        label: 'Steps',
        inputs: [
          {
            name: 'steps',
            label: 'Steps',
            input_type: 'movement_steps',
            default: '',
          },
        ],
      },
    },
  };
}

function makeTask(stepsValue: string): SelectedTask {
  return {
    id: 'move-1',
    taskName: 'CustomMove',
    enabled: true,
    expanded: false,
    optionValues: {
      MoveSteps: {
        type: 'input',
        values: { steps: stepsValue },
      },
    },
  };
}

afterEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
});

describe('task row movement_steps inputFormatError preview', () => {
  it.each(getSupportedLanguages())(
    'renders localized taskRuntime.inputFormatError for malformed movement_steps in %s',
    (language) => {
      const expected = LOCALES[language].taskRuntime.inputFormatError;
      expect(expected?.trim()).toBeTruthy();
      expect(expected).not.toBe('taskRuntime.inputFormatError');
      expect(expected).not.toBe('optionEditor.inputFormatError');

      setLanguage(language);
      expect(i18n.t('taskRuntime.inputFormatError')).toBe(expected);

      const task = makeTask('not-valid-json');
      useAppStore.setState({
        projectInterface: makeProjectInterface(),
        instances: [{ id: 'flow', name: 'Flow', selectedTasks: [task], isRunning: false }],
        showOptionPreview: true,
      });

      const html = renderToStaticMarkup(
        createElement(TaskItem, { task, instanceId: 'flow', desktopMode: true }),
      );
      expect(html).toContain(expected);
      expect(html).not.toContain('optionEditor.inputFormatError');
      expect(html).not.toContain('taskRuntime.inputFormatError');
    },
  );

  it('renders movementSteps.summary for valid movement_steps', () => {
    setLanguage('en-US');
    const task = makeTask('[["forward","1.5"]]');
    useAppStore.setState({
      projectInterface: makeProjectInterface(),
      instances: [{ id: 'flow', name: 'Flow', selectedTasks: [task], isRunning: false }],
      showOptionPreview: true,
    });

    const html = renderToStaticMarkup(
      createElement(TaskItem, { task, instanceId: 'flow', desktopMode: true }),
    );
    expect(html).toContain(i18n.t('movementSteps.summary', { count: 1, time: 1.5 }));
    expect(html).not.toContain('optionEditor.inputFormatError');
    expect(html).not.toContain(i18n.t('taskRuntime.inputFormatError'));
  });
});
