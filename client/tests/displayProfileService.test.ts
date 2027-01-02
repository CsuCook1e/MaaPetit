import { describe, expect, it, vi } from 'vitest';

const capture = vi.hoisted(() => vi.fn());
vi.mock('../src/services/maaService', () => ({ maaService: { captureFrameSize: capture } }));
import { displayProfileFromFrameSize, syncDisplayProfile } from '@/services/displayProfileService';

describe('displayProfileFromFrameSize', () => {
  it('uses the same bounded 16:10 window as game_view.py', () => {
    expect(displayProfileFromFrameSize(1920, 1200)).toBe('Fullscreen16x10');
    expect(displayProfileFromFrameSize(1152, 720)).toBe('Fullscreen16x10');
    expect(displayProfileFromFrameSize(1920, 1080)).toBe('Windowed16x9');
    expect(displayProfileFromFrameSize(3440, 1440)).toBe('Ultrawide');
  });

  it('rejects 4:3 and portrait windows instead of forcing 16:10', () => {
    expect(displayProfileFromFrameSize(1024, 768)).toBeNull();
    expect(displayProfileFromFrameSize(720, 1280)).toBeNull();
    expect(displayProfileFromFrameSize(3840, 1080)).toBeNull();
  });

  it('treats a remote-stream chrome bar as a 16:9 game picture only for a manual window', () => {
    // UU Remote / Moonlight capture their client window: a small chrome bar
    // above the game fits the 16:9 remainder, so the profile is Windowed16x9.
    expect(displayProfileFromFrameSize(1221, 720, true)).toBe('Windowed16x9');
    expect(displayProfileFromFrameSize(1202, 720, true)).toBe('Windowed16x9');
    // Automatic mode is the game's own window; a covered letterbox bar must not
    // be mistaken for chrome (mirrors game_view.py).
    expect(displayProfileFromFrameSize(1221, 720)).toBeNull();
    // A real 16:10 window keeps its profile (chrome would need 10% of height).
    expect(displayProfileFromFrameSize(1152, 720, true)).toBe('Fullscreen16x10');
  });
});

it('reuses the one startup capture and leaves a missing frame blank on retry', async () => {
  capture.mockResolvedValueOnce({ width: 1920, height: 1080 }).mockResolvedValueOnce(null);
  const record = vi.fn();
  await syncDisplayProfile('demo', record);
  expect(capture).toHaveBeenCalledTimes(1);
  expect(record).toHaveBeenCalledWith('1920×1080');
  await syncDisplayProfile('demo', record);
  expect(capture).toHaveBeenCalledTimes(2);
  expect(record).toHaveBeenCalledTimes(1);
});

it('only applies the stream-chrome profile when the caller marks a manual window', async () => {
  capture.mockResolvedValueOnce({ width: 1221, height: 720 });
  expect(await syncDisplayProfile('demo', undefined, true)).toBe('Windowed16x9');
  capture.mockResolvedValueOnce({ width: 1221, height: 720 });
  expect(await syncDisplayProfile('demo', undefined, false)).toBeNull();
});
