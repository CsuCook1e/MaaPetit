import { useTranslation } from 'react-i18next';
import { Play, StopCircle, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import type { AutoConnectPhase } from '@/services/taskStartService';

interface StartStopButtonProps {
  isStarting: boolean;
  isStopping: boolean;
  isStartStopRunning: boolean;
  isDisabled: boolean;
  otherInstanceBusy: boolean;
  autoConnectPhase: AutoConnectPhase;
  autoConnectError: string | null;
  desktopHeaderMode: boolean;
  handleStartStop: () => Promise<void>;
}

export function StartStopButton({
  isStarting,
  isStopping,
  isStartStopRunning,
  isDisabled,
  otherInstanceBusy,
  autoConnectPhase,
  autoConnectError,
  desktopHeaderMode,
  handleStartStop,
}: StartStopButtonProps) {
  const { t } = useTranslation();

  // 获取启动按钮的文本
  const getStartButtonText = () => {
    if (isStarting) {
      switch (autoConnectPhase) {
        case 'searching':
          return t('taskList.autoConnect.searching');
        case 'connecting':
          return t('taskList.autoConnect.connecting');
        case 'loading_resource':
          return t('taskList.autoConnect.loadingResource');
        default:
          return t('taskList.startingTasks');
      }
    }
    return t('taskList.startTasks');
  };

  // Only explain errors here. Collapsed labels are handled by the shared tooltip.
  const getButtonHint = () => {
    if (autoConnectError) {
      return autoConnectError;
    }
    if (otherInstanceBusy && !isStartStopRunning) {
      return t('taskList.autoConnect.alreadyRunning');
    }
    return undefined;
  };

  const startStopLabel = isStopping
    ? t('taskList.stoppingTasks')
    : isStartStopRunning
      ? t('taskList.stopTasks')
      : isStarting
        ? getStartButtonText()
        : t('taskList.startTasks');

  return (
    <Button
      variant={isStopping ? 'warning' : isStartStopRunning ? 'danger' : 'primary'}
      icon={
        isStopping || isStarting ? (
          <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />
        ) : isStartStopRunning ? (
          <StopCircle className="w-3.5 h-3.5 shrink-0" />
        ) : (
          <Play className="w-3.5 h-3.5 shrink-0" />
        )
      }
      collapseLabel={desktopHeaderMode}
      data-role="start-stop-button"
      data-task-start={(!isStopping && !isStartStopRunning) || undefined}
      onClick={() => void handleStartStop()}
      disabled={isDisabled || isStopping || (isStarting && !isStartStopRunning)}
      tooltip={getButtonHint() ?? startStopLabel}
    >
      {startStopLabel}
    </Button>
  );
}
