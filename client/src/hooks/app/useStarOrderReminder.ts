import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import i18n from '@/i18n';
import { useExplorationStore } from '@/services/explorationService';
import { useAppStore } from '@/stores/appStore';
import { isStarOrdersCompletedToday } from '@/records/dailyChecklist';
import { useDailyChecklistStore, useStarOrdersCompletedToday } from '@/records/dailyChecklist/store';
import { canRemindStarOrder, defaultStarOrderOptions } from '@/types/exploration';
import { beginSubscriptionNotification } from '@/services/subscriptionNotification';
import { nextGameDay } from '@/catalog/gameClock';
import { localizedPackName } from '@/catalog/gameNames';
import { loggers } from '@/utils/logger';

interface Quote {
  hour: number;
  remaining: number;
  partial: boolean;
  orders: { price: number; name: string; dish: string; fee?: number | null; minutes?: number | null; stock?: number | null }[];
}

export function quoteText(quote: Quote) {
  const label = (key: string) => i18n.t('residentAssist.features.AssistStarOrder.' + key);
  const displayName = (raw: string) => localizedPackName(raw, i18n.language) || raw || label('unknown');
  const lines = [...quote.orders].sort((a, b) => b.price - a.price).map((order, i) => {
    const name = order.name === '来自未知星球' ? label('planet') : displayName(order.name);
    const hidden = order.dish === '接单后揭晓';
    const dish = hidden ? label('hidden') : displayName(order.dish);
    const stock = hidden || !order.dish || order.stock == null ? '❓' : order.stock > 0 ? '✅' : '❌';
    const number = i < 20 ? String.fromCodePoint(0x2460 + i) : String(i + 1) + '.';
    const reward = ['🪙 ' + label('base') + ' ' + order.price];
    if (order.fee != null) reward.push(label('fee') + ' +' + order.fee);
    const details = [label('stock') + ' ' + stock];
    if (order.minutes != null) details.unshift('⏱ ' + order.minutes + ' ' + label('minutes'));
    return [number + ' ' + name + ' · ' + dish, reward.join('　'), details.join('　')].join('\n');
  });
  return [
    i18n.t('residentAssist.features.AssistStarOrder.summary', { left: quote.remaining, total: lines.length }),
    ...lines,
    ...(quote.partial ? [label('partial')] : []),
  ].join('\n\n');
}

function isDailyStarOrdersDone(at: number) {
  const server = useAppStore.getState().gameServer ?? 'cn';
  return isStarOrdersCompletedToday(
    useDailyChecklistStore.getState().progressByBucket,
    server,
    at,
  );
}

function canSend(hour: number) {
  const now = Date.now();
  const hourMs = hour * 3_600_000;
  const ageMs = now - hourMs;
  const state = useAppStore.getState();
  // The native timer already crossed the hour; WebView2's clock may lag slightly.
  return Number.isInteger(hour) && ageMs >= -5_000 && ageMs < 60_000 &&
    useExplorationStore.getState().enabled && state.explorationSettings.AssistStarOrder &&
    state.externalNotification.delivery.enable &&
    !isDailyStarOrdersDone(Math.max(now, hourMs));
}

// The F9 preference stays enabled while a task temporarily owns the game window.
export function useStarOrderReminder() {
  const master = useExplorationStore(s => s.enabled);
  const selected = useAppStore(s => s.explorationSettings.AssistStarOrder);
  const muted = useAppStore(s => !!s.explorationSettings.starOrderMuted);
  const server = useAppStore(s => s.gameServer) ?? 'cn';
  const settings = useAppStore(s => s.explorationSettings.starOrderOptions) ?? defaultStarOrderOptions;
  const enabled = master && !!selected;
  const completedToday = useStarOrdersCompletedToday(server, canRemindStarOrder && enabled);
  const pausedUntilHour = completedToday
    ? Math.floor(nextGameDay(Date.now(), server) / 3_600_000)
    : null;

  useEffect(() => {
    if (!canRemindStarOrder) return;
    async function deliver(hour: number, quote?: Quote) {
      const stillEnabled = () => {
        if (!canSend(hour)) return false;
        if (!quote) return true;
        const options = useAppStore.getState().explorationSettings.starOrderOptions;
        return options?.fishing && quote.remaining > 0 && quote.orders.length > 0 &&
          quote.orders.every(o => o.price >= options.minimum);
      };
      if (!stillEnabled()) return;
      try {
        const plan = await beginSubscriptionNotification('starOrder');
        if (!plan) return;
        try {
          // F9 may have changed or the first minute elapsed during the host call.
          if (!stillEnabled()) return;
          const title = i18n.t('residentAssist.features.AssistStarOrder.title');
          const time = new Date(hour * 3_600_000).toTimeString().slice(0, 5);
          await plan.submit(
            quote ? '⭐ ' + title + ' · ' + time : title,
            quote ? quoteText(quote) : i18n.t('residentAssist.features.AssistStarOrder.message'),
          );
        } finally {
          await plan.cancel();
        }
      } catch {
        loggers.app.warn('StarDash notification request failed');
      }
    }
    const base = listen<number>('star-order-hour', ({ payload }) => deliver(payload));
    const quotes = listen<Quote>('star-order-quote', ({ payload }) => deliver(payload.hour, payload));
    return () => {
      void base.then(detach => detach());
      void quotes.then(detach => detach());
    };
  }, []);

  useEffect(() => {
    if (!canRemindStarOrder) return;
    void invoke('sync_star_order_reminder', { enabled, muted, settings, pausedUntilHour })
      .catch(error => loggers.app.warn('StarDash timer', error));
  }, [enabled, muted, settings, pausedUntilHour]);
}
