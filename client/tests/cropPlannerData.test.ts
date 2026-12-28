import { describe, expect, it } from 'vitest';
import details from '@/data/handbook/cropDetails.json';
import { petitServerDayKey } from '@/stores/accountStateStore';
import { CROP_CATALOG } from '@/utils/cropPlantingData';
import { cropHarvestDay, cropKingRetryDay, getPlannerCrop, KING_SQUARE, MAX_CROP_PLOTS } from '@/utils/cropPlannerData';

const wheat = 30212;
const tomato = 30213;

describe('crop planning data', () => {
  it('links all 17 seeds to the five handbook fruit IDs and their matching catalog forms', () => {
    expect(CROP_CATALOG).toHaveLength(17);
    const handbook = new Map(Object.entries(details.crops).map(([id, entry]) => [Number(id), entry.fruits]));
    expect(new Set(CROP_CATALOG.map(crop => crop.seedId))).toEqual(new Set(handbook.keys()));
    for (const crop of CROP_CATALOG) {
      const profile = getPlannerCrop(crop.seedId);
      expect(profile.crop).toBe(crop);
      expect(profile.fruitIds, crop.name).toEqual(handbook.get(crop.seedId));
      const names = new Map(crop.fruits.map(fruit => [fruit.id, fruit.name]));
      const ids = profile.fruitIds;
      const allIds = [...Object.values(ids), ...crop.mutants.map(variant => variant.fruitId)];
      expect(new Set(allIds), crop.name).toEqual(new Set(names.keys()));
      expect(names.size, crop.name).toBe(9);
      expect(names.get(ids.stunted)).toBe('瘦小' + crop.name);
      expect(names.get(ids.normal)).toBe(crop.name);
      expect(names.get(ids.odd)).toBe('奇异' + crop.name);
      expect(names.get(ids.bountiful)).toBe('丰硕' + crop.name);
      expect(names.get(ids.dreamcrown)).toBe('梦幻果王' + crop.name);
    }
    expect(new Set(CROP_CATALOG.flatMap(crop => crop.fruits.map(fruit => fruit.id))).size).toBe(153);
  });

  it('uses one crop cycle for every harvest and king retry across all 17 crops', () => {
    const oneDay = new Set(['小麦', '水稻', '辣椒', '大蒜', '火龙果']);
    expect(new Set(CROP_CATALOG.filter(crop => crop.singleDay).map(crop => crop.name))).toEqual(oneDay);
    for (const { seedId, name } of CROP_CATALOG) {
      const profile = getPlannerCrop(seedId);
      const single = oneDay.has(name);
      expect(profile.firstHarvestDays, name).toBe(single ? 1 : 2);
      expect(profile.crop.rounds, name).toBe(single ? 1 : 3);
      expect(profile.regrowthDays, name).toBe(single ? null : 2);
      expect(profile.kingRetryDays, name).toBe(profile.firstHarvestDays);
      const expected = single ? '2027-01-01' : '2027-01-02';
      for (let round = 1; round <= profile.crop.rounds; round++) {
        expect(cropHarvestDay(seedId, '2026-12-31', round), name).toBe(expected);
      }
      expect(cropKingRetryDay(seedId, '2026-12-31'), name).toBe(expected);
      expect(() => cropHarvestDay(seedId, '2027-01-05', profile.crop.rounds + 1), name).toThrow(RangeError);
    }
  });

  it('counts three tilled plots in a 2×2 footprint per independent 2+1 unit and only consumes plants on success', () => {
    expect(MAX_CROP_PLOTS).toBe(90);
    expect(KING_SQUARE).toEqual({
      plots: 3, footprintTiles: 4, seeds: 1, giant: 1, alien: 1,
      consumedOnSuccess: 3, consumedOnFailure: 0,
    });
  });

  it('rejects unknown seeds, including a fruit ID for a known crop', () => {
    for (const id of [-1, 30215, Number.NaN]) {
      expect(() => getPlannerCrop(id)).toThrow(RangeError);
      expect(() => cropHarvestDay(id, '2026-01-01')).toThrow(RangeError);
      expect(() => cropKingRetryDay(id, '2026-01-01')).toThrow(RangeError);
    }
  });
});

describe('harvest game days', () => {
  it.each([
    ['cn', '2026-12-31T22:00:00Z'],
    ['asia', '2026-12-31T22:00:00Z'],
    ['cht', '2026-12-31T22:00:00Z'],
    ['eu', '2027-01-01T05:00:00Z'],
    ['us', '2027-01-01T11:00:00Z'],
  ] as const)('counts 06:00 resets on %s for planting, actual picking and king retries', (server, instant) => {
    const reset = Date.parse(instant);
    const before = petitServerDayKey(reset - 1, server);
    const after = petitServerDayKey(reset, server);
    expect(cropHarvestDay(wheat, before)).toBe('2027-01-01');
    expect(cropHarvestDay(wheat, after)).toBe('2027-01-02');
    expect(cropHarvestDay(tomato, before)).toBe('2027-01-02');
    expect(cropHarvestDay(tomato, after)).toBe('2027-01-03');
    expect(cropHarvestDay(tomato, before, 2)).toBe('2027-01-02');
    expect(cropHarvestDay(tomato, after, 2)).toBe('2027-01-03');
    expect(cropKingRetryDay(wheat, before)).toBe('2027-01-01');
    expect(cropKingRetryDay(wheat, after)).toBe('2027-01-02');
    expect(cropKingRetryDay(tomato, before)).toBe('2027-01-02');
    expect(cropKingRetryDay(tomato, after)).toBe('2027-01-03');
  });

  it.each([[120006, '甜瓜'], [120094, '玉米']] as const)(
    'uses two days for seed %i (%s), then counts from the actual picking day', (seedId, name) => {
      expect(getPlannerCrop(seedId).crop.name).toBe(name);
      expect(cropHarvestDay(seedId, '2028-02-27')).toBe('2028-02-29');
      expect(cropHarvestDay(seedId, '2028-03-02', 2)).toBe('2028-03-04');
      expect(cropHarvestDay(seedId, '2028-03-05', 3)).toBe('2028-03-07');
    },
  );

  it('allows repeated failed attempts even on the last harvest without advancing its round', () => {
    const lastHarvest = cropHarvestDay(tomato, '2028-02-25', 3);
    const retry = cropKingRetryDay(tomato, lastHarvest);
    expect(retry).toBe('2028-02-29');
    expect(cropKingRetryDay(tomato, retry)).toBe('2028-03-02');
    expect(() => cropHarvestDay(tomato, retry, 4)).toThrow(RangeError);
  });

  it('rejects invalid harvest numbers', () => {
    for (const n of [-1, 0, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => cropHarvestDay(tomato, '2026-01-01', n)).toThrow(RangeError);
    }
  });

  it('rejects malformed and nonexistent game days for harvests and king retries', () => {
    for (const day of ['', '2026-2-01', '2026-02-29', '2026-13-01', '2026-04-31', '2026-01-02T06:00:00Z']) {
      expect(() => cropHarvestDay(tomato, day, 2), day).toThrow(RangeError);
      expect(() => cropKingRetryDay(tomato, day), day).toThrow(RangeError);
    }
  });

  it('rejects intervals that overflow the supported calendar', () => {
    expect(() => cropHarvestDay(wheat, '9999-12-31')).toThrow(RangeError);
    expect(() => cropKingRetryDay(tomato, '9999-12-30')).toThrow(RangeError);
  });
});
