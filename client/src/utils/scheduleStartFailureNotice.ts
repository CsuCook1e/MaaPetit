import i18n from '@/i18n';
import { useAppStore } from '@/stores/appStore';
import type { Instance } from '@/types/interface';
import { sanitizeNotificationText } from '@/utils/notificationText';
import { dispatchExternalNotification } from '@/utils/sendExternalNotification';

type Translate = (key: string, options?: Record<string, string | number>) => string;

export interface ScheduleStartFailureDetails {
  name: string;
  policy: string;
  time: string;
}

export interface ScheduleStartFailureNotice {
  title: string;
  content: string;
}

/**
 * 定时启动失败的保守文案。
 *
 * 触发流程里既有「提交前失败」（直接返回 failed，没有任何任务提交），也有
 * 「异步启动/部分提交后失败」，前端无法从返回结果区分两者，也无法证明任务一定
 * 没有执行。因此文案只说明启动未完成、请用户本地确认，不推断零提交或执行原因。
 * 只有将来调用方能证明「零提交且零执行」时，才允许另外提供更精确的文案。
 */
export function buildScheduleStartFailureNotice(
  t: Translate,
  details: ScheduleStartFailureDetails,
): ScheduleStartFailureNotice {
  return {
    title: t('taskRuntime.notifyScheduleStartFailedTitle'),
    content: t('taskRuntime.notifyScheduleStartFailedContent', {
      name: sanitizeNotificationText(details.name),
      policy: sanitizeNotificationText(details.policy),
      time: sanitizeNotificationText(details.time),
    }),
  };
}

/**
 * 定时启动失败时单独发一条通知（按「有任务失败时发送」门控）。
 * 真启动失败意味着这一轮不会有运行结果通知，属于每日汇报的盲区。
 */
export async function notifyScheduleStartFailure(
  instance: Instance,
  policyName: string,
  slotLabel: string,
): Promise<void> {
  const { externalNotification } = useAppStore.getState();
  const { delivery, configs } = externalNotification;
  if (!delivery.enable || !delivery.sendWhenError || configs.length === 0) return;
  const notice = buildScheduleStartFailureNotice(
    (key, options) => i18n.t(key, options),
    {
      name: instance.name || instance.id,
      policy: policyName,
      time: slotLabel,
    },
  );
  await dispatchExternalNotification(configs, notice.title, notice.content);
}
