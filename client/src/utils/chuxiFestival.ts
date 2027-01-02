import { useEffect, useState } from 'react';

/**
 * Seasonal window for the Chinese New Year's Eve (除夕) theme:
 * Feb 5 00:00 through Feb 8 23:59:59.999 in Asia/Shanghai (UTC+8).
 * Expressed in UTC instants: Feb 4 16:00 UTC to Feb 8 16:00 UTC.
 */
export function chuxiWindowForYear(year: number): { start: number; end: number } {
  return {
    start: Date.UTC(year, 1, 4, 16, 0, 0),
    end: Date.UTC(year, 1, 8, 16, 0, 0),
  };
}

export const CHUXI_FESTIVAL_START = chuxiWindowForYear(2027).start;
export const CHUXI_FESTIVAL_END = chuxiWindowForYear(2027).end;

export function isChuxiFestivalSeason(now = Date.now()): boolean {
  const year = new Date(now).getUTCFullYear();
  const { start, end } = chuxiWindowForYear(year);
  return now >= start && now < end;
}

export function nextChuxiBoundary(now = Date.now()): number {
  const year = new Date(now).getUTCFullYear();
  const { start, end } = chuxiWindowForYear(year);
  if (now < start) return start;
  if (now < end) return end;
  return chuxiWindowForYear(year + 1).start;
}

/** Keeps the single-canvas festive layer lightweight across standard and 4K displays. */
export function computeChuxiParticleCount(width: number, height: number): number {
  if (width <= 0 || height <= 0) return 0;
  return Math.max(22, Math.min(48, Math.round((width * height) / 22_000)));
}

export function useChuxiSeason(): boolean {
  const [active, setActive] = useState(isChuxiFestivalSeason);
  useEffect(() => {
    let timer: number;
    const refresh = () => {
      window.clearTimeout(timer);
      const now = Date.now();
      setActive(isChuxiFestivalSeason(now));
      const boundary = nextChuxiBoundary(now);
      if (boundary > now) {
        timer = window.setTimeout(refresh, Math.min(boundary - now, 86_400_000));
      }
    };
    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);
  return active;
}
