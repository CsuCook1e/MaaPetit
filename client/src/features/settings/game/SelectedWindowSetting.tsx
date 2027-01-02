import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';
import { flushSaveConfigAsync, useAppStore } from '@/stores/appStore';
import { useShallow } from 'zustand/react/shallow';
import { maaService } from '@/services/maaService';
import { releaseIdleWin32Connections } from '@/services/manualWindowConnections';
import { SelectDropdown, type SelectDropdownOption } from '@/components/ui/SelectDropdown';
import { HelpTip } from '@/components/ui/HelpTip';
import { isWindowsOS } from '@/utils/paths';
import { findSelectedWindow, toSelectedWindowInfo } from '@/utils/selectedWindow';
import type { Win32Window } from '@/types/maa';
import type { SelectedWindowInfo } from '@/types/config';

const AUTO_VALUE = '__auto__';

/** 画面与窗口采集：手动选择要采集和控制的窗口（支持 Moonlight 等串流窗口）。 */
export function SelectedWindowSetting() {
  const { t } = useTranslation();
  const {
    selectedWindow,
    setSelectedWindow,
    backendOS,
    cachedWin32Windows,
    setCachedWin32Windows,
  } = useAppStore(
    useShallow((state) => ({
      selectedWindow: state.selectedWindow,
      setSelectedWindow: state.setSelectedWindow,
      backendOS: state.backendOS,
      cachedWin32Windows: state.cachedWin32Windows,
      setCachedWin32Windows: state.setCachedWin32Windows,
    })),
  );
  const [windows, setWindows] = useState<Win32Window[]>(() =>
    Array.isArray(cachedWin32Windows) ? cachedWin32Windows : [],
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      // 不加类名/标题过滤：Moonlight 等串流窗口的类和标题与游戏自身不同。
      const found = await maaService.findWin32Windows(undefined, undefined, true);
      setWindows(found);
      setCachedWin32Windows(found);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [setCachedWin32Windows]);

  useEffect(() => {
    if (isWindowsOS(backendOS)) void refresh();
  }, [backendOS, refresh]);

  // 设置页常驻时，别的入口（如连接面板）可能新选中了不在本地列表里的窗口。
  // 只在选中的身份变化时补一次刷新，避免列表过期后误报“未找到”。
  const checkedSelectionRef = useRef<string | null>(null);
  const selectedKey = selectedWindow
    ? JSON.stringify([
        selectedWindow.handle ?? null,
        selectedWindow.windowName ?? '',
        selectedWindow.className ?? '',
      ])
    : null;
  useEffect(() => {
    if (!selectedWindow) {
      checkedSelectionRef.current = null;
      return;
    }
    if (!isWindowsOS(backendOS) || loading || checkedSelectionRef.current === selectedKey) return;
    checkedSelectionRef.current = selectedKey;
    if (!findSelectedWindow(windows, selectedWindow)) void refresh();
  }, [backendOS, loading, refresh, selectedKey, selectedWindow, windows]);

  const matched = useMemo(
    () => findSelectedWindow(windows, selectedWindow),
    [windows, selectedWindow],
  );

  const options: SelectDropdownOption[] = useMemo(() => {
    const list: SelectDropdownOption[] = [
      {
        value: AUTO_VALUE,
        label: t('settings.selectedWindowAuto'),
        description: t('settings.selectedWindowHint'),
      },
    ];
    const seen = new Set<string>();
    for (const window of Array.isArray(windows) ? windows : []) {
      const key = `${window.handle}:${window.window_name}:${window.class_name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({
        value: key,
        label: window.window_name || window.class_name || `#${window.handle}`,
        description: `${window.class_name} · #${window.handle}`,
      });
    }
    return list;
  }, [windows, t]);

  const value = selectedWindow
    ? matched
      ? `${matched.handle}:${matched.window_name}:${matched.class_name}`
      : '__selected__'
    : AUTO_VALUE;

  const selectedLabel = selectedWindow
    ? selectedWindow.windowName || selectedWindow.className || `#${selectedWindow.handle}`
    : '';
  // When the saved window is temporarily gone, keep showing its identity
  // instead of an empty trigger so the user knows what is selected.
  const optionsWithSelection = useMemo(
    () =>
      selectedWindow && !matched
        ? [
            ...options,
            {
              value: '__selected__',
              label: selectedLabel,
              description: t('settings.selectedWindowNotFound'),
            },
          ]
        : options,
    [options, selectedWindow, matched, selectedLabel, t],
  );

  const choose = async (next: string) => {
    if (next === AUTO_VALUE) {
      const previous = selectedWindow;
      setSelectedWindow(undefined);
      // 自动模式下实例的 savedDevice.windowName 会成为后端自动发现的过滤
      // 条件；如果它还是刚才手动选过的串流窗口标题（例如 Moonlight），
      // 「未发现匹配的游戏窗口或设备」会持续失败。恢复自动识别时清掉这
      // 个残留提示，下一次自动连接会重新记录；别的窗口提示不受影响。
      const state = useAppStore.getState();
      const clearedName = previous?.windowName?.trim().toLowerCase();
      for (const instance of state.instances) {
        const saved = instance.savedDevice;
        if (!saved) continue;
        const staleWindow = Boolean(
          clearedName && saved.windowName?.trim().toLowerCase() === clearedName,
        );
        if (!staleWindow && !saved.connectedProgramPath) continue;
        const clearProgramPath =
          staleWindow || previous?.processPath === saved.connectedProgramPath;
        const nextSaved = { ...saved };
        if (staleWindow) delete nextSaved.windowName;
        if (clearProgramPath) {
          delete nextSaved.connectedProgramPath;
        }
        if (
          nextSaved.windowName === saved.windowName &&
          nextSaved.connectedProgramPath === saved.connectedProgramPath
        ) {
          continue;
        }
        state.setInstanceSavedDevice(instance.id, nextSaved);
      }
      await flushSaveConfigAsync();
      await releaseIdleWin32Connections();
      return;
    }
    if (next === '__selected__') return;
    const window = windows.find(
      (w) => `${w.handle}:${w.window_name}:${w.class_name}` === next,
    );
    if (!window) return;
    let processPath = selectedWindow?.processPath;
    if (selectedWindow?.handle !== window.handle) {
      try {
        processPath = await maaService.getProcessPathFromHwnd(window.handle);
      } catch {
        processPath = undefined;
      }
    }
    const info: SelectedWindowInfo = toSelectedWindowInfo(window, processPath);
    const selectionChanged =
      selectedWindow?.handle !== info.handle ||
      selectedWindow?.windowName !== info.windowName ||
      selectedWindow?.className !== info.className;
    setSelectedWindow(info);
    await flushSaveConfigAsync();
    if (selectionChanged) await releaseIdleWin32Connections();
  };

  return (
    <div className="mp-set-row @max-lg:flex-col @max-lg:items-stretch @max-lg:gap-2">
      <div className="mp-set-row-left">
        <div className="mp-set-row-label">
          <span>{t('settings.selectedWindow')}</span>
          <HelpTip
            alwaysVisible
            content={`${t('settings.selectedWindowHint')} ${t('settings.selectedWindowApplyHint')}`}
          />
        </div>
      </div>
      <div className="mp-set-row-right">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <SelectDropdown
            ariaLabel={t('settings.selectedWindow')}
            value={value}
            options={optionsWithSelection}
            onChange={choose}
            placeholder={t('settings.selectedWindowPlaceholder')}
            minMenuWidth={260}
            disabled={loading}
            className="w-[300px] @max-lg:w-full"
          />
          <button
            type="button"
            className="mp-btn mp-btn-sm mp-btn-ghost shrink-0"
            onClick={() => void refresh()}
            disabled={loading}
            title={t('settings.selectedWindowScan')}
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : undefined} />
            <span>{t('settings.selectedWindowScan')}</span>
          </button>
        </div>
        {selectedWindow && !matched && !loading ? (
          <p className="mt-1 text-xs text-warning">{t('settings.selectedWindowNotFound')}</p>
        ) : null}
        {error ? <p className="mt-1 text-xs text-error">{error}</p> : null}
        {selectedWindow ? (
          <button
            type="button"
            className="mt-1 self-start text-xs text-text-tertiary underline underline-offset-2 hover:text-text-primary"
            onClick={() => void choose(AUTO_VALUE)}
          >
            {t('settings.selectedWindowClear')}
          </button>
        ) : null}
      </div>
    </div>
  );
}
