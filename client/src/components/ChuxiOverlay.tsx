import { useEffect, useRef } from 'react';
import { computeChuxiParticleCount } from '@/utils/chuxiFestival';

interface EmberParticle {
  kind: 'ember' | 'plum';
  x: number;
  y: number;
  radius: number;
  speedY: number;
  drift: number;
  phase: number;
  rot: number;
  rotSpeed: number;
  colorIdx: number;
}

interface FireworkAnchor {
  rx: number;
  ry: number;
  radius: number;
  period: number;
  offset: number;
  warm: boolean;
}

const FIREWORKS: readonly FireworkAnchor[] = [
  { rx: 0.91, ry: 0.17, radius: 46, period: 6.4, offset: 0.4, warm: true },
  { rx: 0.22, ry: 0.88, radius: 40, period: 7.2, offset: 2.3, warm: false },
  { rx: 0.56, ry: 0.92, radius: 34, period: 6.8, offset: 4.1, warm: true },
  { rx: 0.93, ry: 0.85, radius: 38, period: 7.6, offset: 5.2, warm: false },
];

/**
 * Single-canvas Chinese New Year's Eve (02.05–02.08) atmosphere layer for Direction M-A:
 * soft outer-sky fireworks, drifting five-petal red plum blossoms, and rising warm gold embers.
 * Never receives pointer input and pauses automatically when motion is disabled.
 */
export function ChuxiOverlay({ wallpaper, animate }: { wallpaper: boolean; animate: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = canvas.getContext('2d', { alpha: true });
    if (!context) return;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const random = (() => {
      let seed = 0x20270205;
      return () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 0x100000000;
      };
    })();

    let width = 0;
    let height = 0;
    const particles: EmberParticle[] = [];
    let frame = 0;
    let lastPaint = 0;
    const interval = 1000 / 20;
    let nextPaint = 0;
    let pendingSize: DOMRectReadOnly | undefined;
    let resizeAfter = 0;

    const drawPlum = (x: number, y: number, r: number, rot: number, petalColor: string, centerColor: string, alpha: number) => {
      context.save();
      context.translate(x, y);
      context.rotate(rot);
      context.globalAlpha = alpha;
      context.fillStyle = petalColor;
      for (let i = 0; i < 5; i++) {
        const a = (i * Math.PI * 2) / 5 - Math.PI / 2;
        context.beginPath();
        context.arc(Math.cos(a) * r, Math.sin(a) * r, r * 0.72, 0, Math.PI * 2);
        context.fill();
      }
      context.fillStyle = centerColor;
      context.beginPath();
      context.arc(0, 0, r * 0.42, 0, Math.PI * 2);
      context.fill();
      context.restore();
    };

    const drawFireworks = (timeSec: number, dark: boolean, staticFrame: boolean) => {
      const rays = 12;
      const primary = dark ? '#fbbf24' : '#dc2626';
      const secondary = dark ? '#fb7185' : '#f59e0b';
      for (const fw of FIREWORKS) {
        const phase = staticFrame ? 0.48 : ((timeSec + fw.offset) % fw.period) / fw.period;
        const expand = Math.sin(Math.min(1, phase * 1.45) * Math.PI * 0.5);
        const fade = phase < 0.66 ? 1 : Math.max(0, 1 - (phase - 0.66) / 0.34);
        const alpha = (dark ? 0.42 : 0.25) * fade;
        if (alpha <= 0.01) continue;

        const cx = fw.rx * width;
        const cy = fw.ry * height;
        const r = fw.radius * (0.38 + 0.62 * expand);
        const c1 = fw.warm ? primary : secondary;
        const c2 = fw.warm ? secondary : primary;

        context.save();
        context.globalAlpha = alpha * 0.20;
        context.fillStyle = c1;
        context.beginPath();
        context.arc(cx, cy, r * 1.15, 0, Math.PI * 2);
        context.fill();

        context.lineCap = 'round';
        context.lineWidth = 1.25;
        for (let i = 0; i < rays; i++) {
          const a = (i / rays) * Math.PI * 2;
          const x1 = cx + Math.cos(a) * r * 0.25;
          const y1 = cy + Math.sin(a) * r * 0.25;
          const x2 = cx + Math.cos(a) * r;
          const y2 = cy + Math.sin(a) * r;
          const strokeCol = i % 2 === 0 ? c1 : c2;
          context.globalAlpha = alpha;
          context.strokeStyle = strokeCol;
          context.beginPath();
          context.moveTo(x1, y1);
          context.lineTo(x2, y2);
          context.stroke();

          context.fillStyle = strokeCol;
          context.beginPath();
          context.arc(x2, y2, 1.4, 0, Math.PI * 2);
          context.fill();
        }
        context.globalAlpha = alpha * 0.9;
        context.fillStyle = '#fffbeb';
        context.beginPath();
        context.arc(cx, cy, 1.9, 0, Math.PI * 2);
        context.fill();
        context.restore();
      }
    };

    const resize = (bounds: DOMRectReadOnly) => {
      const nextWidth = Math.max(1, bounds.width);
      const nextHeight = Math.max(1, bounds.height);
      if (width > 0 && height > 0) {
        for (const p of particles) {
          p.x *= nextWidth / width;
          p.y *= nextHeight / height;
        }
      }
      width = nextWidth;
      height = nextHeight;
      const scale = Math.min(window.devicePixelRatio || 1, 1, Math.sqrt(1_400_000 / (width * height)));
      const pixelsX = Math.max(1, Math.round(width * scale));
      const pixelsY = Math.max(1, Math.round(height * scale));
      if (canvas.width !== pixelsX) canvas.width = pixelsX;
      if (canvas.height !== pixelsY) canvas.height = pixelsY;
      context.setTransform(scale, 0, 0, scale, 0, 0);

      const count = computeChuxiParticleCount(width, height);
      if (particles.length > count) particles.length = count;
      while (particles.length < count) {
        const index = particles.length;
        const kind: 'ember' | 'plum' = index % 4 === 0 ? 'plum' : 'ember';
        particles.push({
          kind,
          x: random() * width,
          y: random() * height,
          radius: kind === 'plum' ? 2.6 + random() * 1.4 : 1.2 + random() * 1.5,
          speedY: kind === 'plum' ? 14 + random() * 11 : -(10 + random() * 14),
          drift: (random() - 0.5) * 18,
          phase: random() * Math.PI * 2,
          rot: random() * Math.PI * 2,
          rotSpeed: (random() - 0.5) * 0.5,
          colorIdx: index % 3,
        });
      }
    };

    const paintFrame = (timestamp: number, staticOnly: boolean) => {
      if (!width || !height) return;
      const delta = staticOnly ? 0 : Math.min(0.08, (timestamp - (lastPaint || timestamp)) / 1000);
      lastPaint = timestamp;
      context.clearRect(0, 0, width, height);
      const dark = document.documentElement.classList.contains('dark');
      const timeSec = timestamp / 1000;

      drawFireworks(timeSec, dark, staticOnly);

      const emberPalette = dark
        ? ['#fde68a', '#fbbf24', '#fb7185']
        : ['#dc2626', '#f59e0b', '#f43f5e'];
      const plumColor = dark ? '#fb7185' : '#e11d48';
      const plumCenter = '#fde68a';

      for (const p of particles) {
        if (!staticOnly) {
          p.y += p.speedY * delta;
          p.x += Math.sin(timestamp / 1900 + p.phase) * p.drift * delta;
          p.rot += p.rotSpeed * delta;
          if (p.speedY > 0 && p.y > height + 10) {
            p.y = -10;
            p.x = random() * width;
          } else if (p.speedY < 0 && p.y < -10) {
            p.y = height + 10;
            p.x = random() * width;
          }
          if (p.x < -10) p.x = width + 10;
          if (p.x > width + 10) p.x = -10;
        }

        if (p.kind === 'plum') {
          drawPlum(p.x, p.y, p.radius, p.rot, plumColor, plumCenter, dark ? 0.50 : 0.36);
          continue;
        }

        const pulse = staticOnly ? 0.78 : 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(timeSec * 1.8 + p.phase));
        const col = emberPalette[p.colorIdx];
        context.fillStyle = col;
        context.globalAlpha = (dark ? 0.18 : 0.12) * pulse;
        context.beginPath();
        context.arc(p.x, p.y, p.radius * 2.6, 0, Math.PI * 2);
        context.fill();

        context.globalAlpha = (dark ? 0.74 : 0.52) * pulse;
        context.beginPath();
        context.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
        context.fill();
      }
      context.globalAlpha = 1;
    };

    const tick = (timestamp: number) => {
      if (document.hidden || reducedMotion.matches || !animate) return;
      frame = requestAnimationFrame(tick);
      if (timestamp < nextPaint) return;
      if (pendingSize && width && timestamp < resizeAfter) return;
      if (pendingSize) {
        resize(pendingSize);
        pendingSize = undefined;
      }
      if (!width) return;
      nextPaint = Math.max(nextPaint + interval, timestamp + interval * 0.5);
      paintFrame(timestamp, false);
    };

    const observer = new ResizeObserver(([entry]) => {
      if (!animate || reducedMotion.matches) {
        resize(entry.contentRect);
        paintFrame(0, true);
        return;
      }
      pendingSize = entry.contentRect;
      resizeAfter = performance.now() + 120;
    });

    const sync = () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      if (document.hidden) {
        context.clearRect(0, 0, width, height);
        return;
      }
      observer.observe(canvas);
      const rect = canvas.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) resize(rect);
      if (!animate || reducedMotion.matches) {
        paintFrame(0, true);
        return;
      }
      lastPaint = nextPaint = 0;
      frame = requestAnimationFrame(tick);
    };

    const themeObserver = new MutationObserver(() => {
      if (!document.hidden && (!animate || reducedMotion.matches)) {
        paintFrame(0, true);
      }
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });

    document.addEventListener('visibilitychange', sync);
    reducedMotion.addEventListener('change', sync);
    sync();
    return () => {
      themeObserver.disconnect();
      document.removeEventListener('visibilitychange', sync);
      reducedMotion.removeEventListener('change', sync);
      cancelAnimationFrame(frame);
      observer.disconnect();
      context.clearRect(0, 0, width, height);
    };
  }, [animate]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={`absolute inset-0 w-full h-full pointer-events-none z-0 ${wallpaper ? 'opacity-60' : 'chuxi-sky'}`}
    />
  );
}
