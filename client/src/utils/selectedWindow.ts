import type { SelectedWindowInfo } from '@/types/config';
import type { Win32Window } from '@/types/maa';

/**
 * 手动选择的窗口是否仍然有效。保存的 HWND 可能被系统复用，所以标题和类名都
 * 必须仍然匹配才算有效；不一致时按保存的标题/类名重新匹配。
 *
 * 有标题时以标题为准：串流客户端的父级/菜单窗口往往和所选窗口同类名、同进程，
 * 只按类名或进程匹配会在所选窗口关闭后悄悄连到别的窗口。
 */
function identityScore(window: Win32Window, selected: SelectedWindowInfo): number {
  // processPath 不在此处比对（需要额外的 IPC 查询）；持久化后由 Rust 侧作为
  // 同身份窗口的加分项，不能单独决定选择。
  const title = selected.windowName?.trim();
  const class_name = selected.className?.trim();
  const titleMatch = !!title && title.toLowerCase() === window.window_name.trim().toLowerCase();
  const classMatch = !!class_name && class_name.toLowerCase() === window.class_name.trim().toLowerCase();
  // 保存了标题或类名时都必须匹配；只有别的字段缺失时，该字段才可忽略。
  if (title && !titleMatch) return 0;
  if (class_name && !classMatch) return 0;
  return (titleMatch ? 4 : 0) + (classMatch ? 2 : 0);
}

/** 既有标题又有句柄的选择才可能按标题重新匹配；只保存了句柄时只能命中该句柄。 */
function hasIdentity(selected: SelectedWindowInfo): boolean {
  return !!(selected.windowName?.trim() || selected.className?.trim());
}

/** 只接受与宿主配置一致的已保存身份；畸形值按自动识别处理。 */
export function normalizeSelectedWindow(raw: unknown): SelectedWindowInfo | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const info: SelectedWindowInfo = {};

  if (value.handle !== undefined && value.handle !== null) {
    if (typeof value.handle !== 'number' || !Number.isSafeInteger(value.handle) || value.handle < 0) {
      return undefined;
    }
    if (value.handle > 0) info.handle = value.handle;
  }
  for (const key of ['windowName', 'className', 'processPath'] as const) {
    const field = value[key];
    if (field === undefined || field === null) continue;
    if (typeof field !== 'string') return undefined;
    info[key] = field;
  }
  if (value.processId !== undefined && value.processId !== null) {
    if (
      typeof value.processId !== 'number' ||
      !Number.isInteger(value.processId) ||
      value.processId < 0 ||
      value.processId > 0xffffffff
    ) {
      return undefined;
    }
    info.processId = value.processId;
  }
  return info.handle || hasIdentity(info) ? info : undefined;
}

/** 从窗口列表中选出与保存的选择最匹配的窗口（优先保存的 HWND）。 */
export function findSelectedWindow(
  windows: readonly Win32Window[],
  selected: SelectedWindowInfo | undefined,
): Win32Window | undefined {
  if (!selected || (!selected.handle && !hasIdentity(selected))) return undefined;
  if (selected.handle) {
    const byHandle = windows.find((window) => window.handle === selected.handle);
    if (byHandle && (!hasIdentity(selected) || identityScore(byHandle, selected) > 0)) {
      return byHandle;
    }
  }
  if (!hasIdentity(selected)) return undefined;
  const scored = windows
    .map((window) => ({ window, score: identityScore(window, selected) }))
    .filter((item) => item.score > 0);
  if (scored.length === 0) return undefined;
  const best = Math.max(...scored.map((item) => item.score));
  const winners = scored.filter((item) => item.score === best);
  // Two different windows with the same identity cannot be told apart anymore;
  // matching the Rust/Python sides, do not guess.
  return winners.length === 1 ? winners[0].window : undefined;
}

/** 把窗口对象转成持久化的选择信息。processPath 需要单独查询，由调用方补充。 */
export function toSelectedWindowInfo(
  window: Win32Window,
  processPath?: string,
): SelectedWindowInfo {
  return {
    handle: window.handle,
    windowName: window.window_name,
    className: window.class_name,
    ...(window.process_id ? { processId: window.process_id } : {}),
    ...(processPath ? { processPath } : {}),
  };
}
