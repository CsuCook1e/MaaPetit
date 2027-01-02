import { describe, expect, it } from 'vitest';
import { neighborById } from '@/catalog/handbookNeighbors';
import { foundState, giftDay, giftKey, metNeighbors, preferenceByKey } from '@/records/neighbors/neighborProgress';
import type { NeighborRecord } from '@/records/neighbors/neighborRecordStore';

const TODAY = '2026-12-26';
const account = (uid: string) => ({ key: `CN:${uid}`, uid, is_active: false });
const recordOf = (more: Partial<NeighborRecord> = {}, accounts = [account('500000001')]) => ({ found: {}, settled: {}, sent: {}, accounts, ...more });
const ids = (all: ReadonlySet<string>) => [...all].sort();

describe('who the player has met', () => {
  it('is whoever was ticked, and whoever the record of the account is certain about', () => {
    const record = recordOf({ found: { tika: { love: { '#黄色': true } } }, settled: { isaki: true, heyu: false } });
    const { met, certain } = metNeighbors(new Set(['yunguo']), record);
    expect([ids(met!), ids(certain)]).toEqual([['isaki', 'tika', 'yunguo'], ['isaki', 'tika']]); // 还没入住 alone does not say so
  });

  it('respects a manual removal even when preferences and settlement are read again', () => {
    const record = recordOf({ found: { tika: { love: { '#黄色': true } }, heyu: {} }, settled: { isaki: true, heyu: false } });
    const removed = new Set(['tika', 'heyu', 'isaki']);
    expect(metNeighbors(new Set(['yunguo']), record, removed)).toEqual({ met: new Set(['yunguo']), certain: new Set(), count: 1 });
    expect(metNeighbors(new Set(['tika']), record, new Set(['heyu', 'isaki'])).count).toBe(1);
  });

  it('is nobody the handbook does not have, and there is no number as long as one of the two was not read', () => {
    const settled = recordOf({ settled: { isaki: true } });
    expect(metNeighbors(new Set(['yunguo']), settled)).toMatchObject({ met: new Set(['yunguo', 'isaki']), count: 2 });
    expect(metNeighbors(new Set(['yunguo']), null)).toEqual({ met: new Set(['yunguo']), certain: new Set(), count: null });
    expect(metNeighbors(null, settled)).toEqual({ met: null, certain: new Set(['isaki']), count: null });
    expect(metNeighbors(new Set(), recordOf({ settled: { 'of a later version': true } })).count).toBe(0);
  });
});

describe('whose turn it is today', () => {
  const met = ['isaki', 'tika', 'heyu', 'yunguo'].map((id) => ({ id }));
  const of = (record: Parameters<typeof giftDay>[1], day = TODAY) =>
    Object.fromEntries(Object.entries(giftDay(met, record, day)).map(([part, neighbors]) => [part, neighbors.map(({ id }: { id: string }) => id)]));

  it('is everybody who has moved in, for all that is known, and got nothing yet', () => {
    const record = recordOf({ settled: { isaki: true, heyu: false }, sent: { isaki: { day: TODAY, gift: null }, tika: { day: '2026-12-25', gift: '1101' } } });
    expect(of(record)).toEqual({ housed: ['isaki', 'tika', 'yunguo'], waiting: ['tika', 'yunguo'], given: ['isaki'], away: ['heyu'] });
    expect(of(record, '2026-12-27')).toMatchObject({ waiting: ['isaki', 'tika', 'yunguo'], given: [] });
  });

  it('is nobody whom another account of this device has met', () => {
    const record = recordOf({ found: { isaki: { love: { '#黄色': true } } }, settled: { isaki: true } }, [account('500000001'), account('500000002')]);
    expect(of(record)).toMatchObject({ housed: ['isaki'], waiting: ['isaki'] });
  });
});

it('uses the in-game fertilizer tag in progress and preference lookup', () => {
  const neighbor = neighborById.get('yunguo')!;
  const gift = neighbor.gifts.like.find(g => g.name === '肥料')!;
  expect(giftKey(gift)).toBe('#肥料');
  expect(preferenceByKey(neighbor, 'like', '#肥料')?.name).toBe('肥料');
  expect(foundState({ like: { '#肥料': true } }, 'like', gift)).toBe('found');
  expect(foundState({ like: { '#肥料': false } }, 'like', gift)).toBe('locked');
  expect(foundState({}, 'like', gift)).toBe('unknown');
});
