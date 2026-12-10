import i18n from '@/i18n';

export interface TaskFailureHintInput {
  entryName: string;
  taskLabel: string;
}

/**
 * 可信的失败原因白名单：只对已知入口复用界面上的固定提示文案。
 * 未命中返回 null，由调用方决定兜底（通知里必须使用固定兜底，不能回退到原始 error）。
 */
export function buildTaskFailureHint({ entryName }: TaskFailureHintInput): string | null {
  switch (entryName) {
    case '__MXU_PRETASK__start_game':
      return i18n.t('taskRuntime.failureHints.start_game');
    case 'daily_routine':
      return i18n.t('taskRuntime.failureHints.daily_routine');
    case 'crop_market_check':
      return i18n.t('taskRuntime.failureHints.crop_market_check');
    case 'galactic_bazaar_daily':
      return i18n.t('taskRuntime.failureHints.galactic_bazaar_daily');
    case 'fishing_spot':
      return i18n.t('taskRuntime.failureHints.fishing_spot');
    default:
      return null;
  }
}

/**
 * 通知正文使用的失败原因：可信白名单 → 固定兜底。
 * 绝不回退到回调的原始 error，避免把路径、账号等敏感信息外发。
 */
export function resolveTaskFailureReason(input: TaskFailureHintInput): string {
  return buildTaskFailureHint(input) ?? i18n.t('taskRuntime.notifyFailureGenericReason');
}
