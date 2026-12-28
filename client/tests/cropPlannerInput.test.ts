import { describe, expect, it } from 'vitest';
import { kingSetsFromStock } from '@/utils/cropPlannerData';
import { createCropPlanSnapshot, type CropPlanInput, type CropStock } from '@/utils/cropPlannerInput';
import {
  cropAttemptChance, KING_BASE_RATE_PCT, KING_SUPERIOR_RATE_PCT, poolCropObservations,
  PROVISIONAL_CROP_RATES, PURPLE_RATE_PCT, rateProbability, UNKNOWN_CROP_RATES,
  type CropRate, type CropTarget,
} from '@/utils/cropPlannerRates';

const wheat = 30212;
const tomato = 30213;
const goal = { seedId: wheat, kind: 'king', count: 1, owned: 0 } as const;
const variant = { ...goal, kind: 'variant', fruitId: 121058 } as const;
const stock: CropStock = { seeds: 100, giant: 30, alien: 30, keepGiant: 0, keepAlien: 0 };
const reset = Date.parse('2026-12-31T22:00:00Z');
function snapshot(patch: Partial<CropPlanInput> = {}) {
  return createCropPlanSnapshot({
    plots: 90, goals: [goal], stock: { [wheat]: stock }, pity: null, ...patch,
  }, 'cn', reset);
}

describe('a single crop planning request', () => {
  it('captures only the current game day, quantities and explicit assumptions', () => {
    const seeds = { ...stock };
    const targets = [{ ...goal, count: 4, owned: 1 }];
    const rate = { source: 'assumption', percent: 25 } as const;
    const input = { ...UNKNOWN_CROP_RATES, king: { ...rate, percent: 25 } };
    const result = snapshot({ stock: { [wheat]: seeds }, goals: targets, rates: { [wheat]: input } });
    seeds.seeds = 0;
    targets[0].owned = 4;
    input.king.percent = 100;
    expect(result.gameDay).toBe('2027-01-01');
    expect(result.available[wheat]?.seeds).toBe(100);
    expect(result.goals[0].missing).toBe(3);
    expect(result.rates[wheat]?.king).toEqual(rate);
    expect(structuredClone(result)).toEqual(result);
    const sameInstant = createCropPlanSnapshot({
      plots: 4, goals: [goal], stock: {}, pity: 0,
    }, 'us', reset);
    expect(sameInstant.gameDay).toBe('2026-12-31');
    expect(sameInstant.maxKingSquares).toBe(0);
    expect(sameInstant.rates).toEqual({ [wheat]: PROVISIONAL_CROP_RATES });
  });

  it('copies only transferable goal and rate fields from workbench rows', () => {
    const ui = { onEdit: () => {}, selected: { value: true } };
    const goals = [{ ...goal, fruitId: variant.fruitId, ...ui }, { ...variant, ...ui }];
    const giant = { source: 'observation', successes: 2, attempts: 10 } as const;
    const king = { source: 'assumption', percent: 15 } as const;
    const row = { giant: { ...giant, ...ui }, king: { ...king, ...ui } };
    const result = structuredClone(snapshot({ goals, rates: { [wheat]: row } }));
    expect(result.goals).toStrictEqual([{ ...goal, missing: 1 }, { ...variant, missing: 1 }]);
    expect(result.rates[wheat]).toStrictEqual({ giant, alien: PROVISIONAL_CROP_RATES.alien, king });
  });

  it('rejects sparse or malformed goals even when one entry is valid', () => {
    const sparse = [goal];
    sparse.length = 2;
    for (const goals of [sparse, [goal, null], [undefined], {}, null]) {
      expect(() => snapshot({ goals: goals as CropPlanInput['goals'] })).toThrow(RangeError);
    }
  });

  it('shares space across groups and never borrows an unavailable parent from another crop', () => {
    const single = snapshot({ plots: 3, stock: { [wheat]: { ...stock, seeds: 11, keepGiant: 25 } } });
    expect(single.maxKingSquares).toBe(1);
    expect(kingSetsFromStock(single.available[wheat])).toBe(5);
    expect(kingSetsFromStock(single.available[tomato])).toBe(0);
    for (let plots = 1; plots <= 90; plots++) {
      expect(snapshot({ plots }).maxKingSquares).toBe(Math.floor(plots / 3));
    }
    const goals = [goal, variant, { ...goal, seedId: tomato }];
    const bag = {
      [wheat]: { ...stock, giant: 5, keepGiant: 3 },
      [tomato]: { ...stock, alien: 2, keepAlien: 1 },
    };
    const result = snapshot({ goals, stock: bag });
    expect(result.maxKingSquares).toBe(3);
    expect(result.available[wheat]).toEqual({ seeds: 100, giant: 2, alien: 30 });
    expect(result.available[tomato]).toEqual({ seeds: 100, giant: 30, alien: 1 });
    expect(snapshot({ stock: { [wheat]: { ...stock, seeds: 5 } } }).maxKingSquares).toBe(5);
    expect(snapshot({ plots: 6, goals, stock: bag }).maxKingSquares).toBe(2);
  });

  it('isolates samples reused across crops and events in a snapshot', () => {
    const sample = { source: 'observation', successes: 1, attempts: 5 } as const;
    const input = { giant: sample, king: sample };
    const { rates } = snapshot({
      goals: [goal, { ...goal, seedId: tomato }], rates: { [wheat]: input, [tomato]: input },
    });
    const king = rates[wheat]?.king;
    if (king?.source !== 'observation') throw new Error('Missing observation');
    king.successes = 3;
    expect(rates[tomato]?.king).toEqual({ source: 'observation', successes: 1, attempts: 5 });
    expect(rates[wheat]?.giant).toEqual(sample);
    expect(sample.successes).toBe(1);
  });

  it('leaves unlock levels to the UI and never filters a target by level', () => {
    const workbench = { plantingLevel: 1, goals: [variant], pity: 4 };
    const higher = { ...workbench, plantingLevel: 12 };
    const result = snapshot(workbench);
    expect(result).toEqual(snapshot(higher));
    expect(result).toEqual(snapshot({ goals: [variant], pity: 4 }));
    expect(result).not.toHaveProperty('plantingLevel');
    expect(result.maxKingSquares).toBe(30);
    expect(result.goals[0].missing).toBe(1);
  });

  it('ignores completed goals when computing the capacity for King attempts', () => {
    const result = snapshot({ goals: [{ ...goal, owned: 3 }, { ...goal, kind: 'alien' }] });
    expect(result.goals.map(g => g.missing)).toEqual([0, 1]);
    expect(result.maxKingSquares).toBe(0);
  });

  it('rejects mismatched IDs, invalid counts and impossible reservations', () => {
    const malformed = { ...goal, kind: 'unknown' } as unknown as typeof goal;
    expect(() => snapshot({ goals: [malformed] })).toThrow(RangeError);
    expect(() => cropAttemptChance(malformed, {}, 0)).toThrow(RangeError);
    for (const patch of [
      { plots: 0 }, { plots: 91 }, { plots: 3.5 }, { pity: 5 }, { pity: -1 },
      { goals: [] }, { goals: [{ ...variant, seedId: tomato }] }, { goals: [{ ...goal, owned: -1 }] },
      { goals: [{ ...goal, count: 1.5 }] }, { stock: { 123: stock } },
      { stock: { [wheat]: { ...stock, keepAlien: 31 } } }, { stock: { [wheat]: { ...stock, seeds: -1 } } },
      { rates: { [wheat]: { ...UNKNOWN_CROP_RATES, giant: { source: 'assumption', percent: NaN } } } },
    ] satisfies Partial<CropPlanInput>[]) expect(() => snapshot(patch)).toThrow(RangeError);
  });
});

describe('per-attempt crop rates', () => {
  it('uses verified king baseline and provisional purple rates for omitted inputs while keeping sources visible', () => {
    expect(KING_BASE_RATE_PCT).toBe(4);
    expect(KING_SUPERIOR_RATE_PCT).toBe(8);
    expect(PURPLE_RATE_PCT.selfWatered).toBeCloseTo(4 / 96 * 100, 10);
    expect(PURPLE_RATE_PCT.friendWatered).toBeCloseTo(12.5, 10);
    expect(PURPLE_RATE_PCT.superiorFertilized).toBeCloseTo(15 / 92 * 100, 10);

    const { rates } = snapshot({ goals: [variant, { ...goal, seedId: tomato }] });
    expect(rates[wheat]).toEqual(PROVISIONAL_CROP_RATES);
    expect(rates[tomato]).toEqual(PROVISIONAL_CROP_RATES);
    expect(rates[wheat]).not.toBe(PROVISIONAL_CROP_RATES);
    expect(rates[wheat]?.king).not.toBe(rates[tomato]?.king);
    for (const [kind, expected] of [['giant', 0.1], ['alien', 0.1], ['king', 0.04]] as const) {
      for (const data of [{}, rates]) {
        const result = cropAttemptChance({ seedId: wheat, kind }, data, 0);
        expect(result).toMatchObject({ probability: expected, source: 'assumption' });
      }
    }
    expect(cropAttemptChance(variant, rates, 0).probability).toBeCloseTo(0.0012, 10);
    expect(cropAttemptChance(variant, rates, 4).probability).toBeCloseTo(0.012, 10);
    const superior = { [wheat]: { king: { source: 'assumption', percent: KING_SUPERIOR_RATE_PCT } } } as const;
    expect(cropAttemptChance(variant, superior, 0).probability).toBeCloseTo(0.0024, 10);
    expect(cropAttemptChance(variant, superior, 4).probability).toBeCloseTo(0.024, 10);
  });

  it('preserves explicit unknowns and zeros instead of replacing them with the provisional rates', () => {
    const { rates } = snapshot({ rates: { [wheat]: UNKNOWN_CROP_RATES } });
    for (const kind of ['giant', 'alien', 'king', 'radiant'] as const) {
      const result = cropAttemptChance({ seedId: wheat, kind }, rates, 4);
      expect(result.probability).toBeNull();
      expect(result.source).toBe('unknown');
    }
    const unknown = cropAttemptChance(variant, rates, 4);
    expect(unknown.conditionalOnKing).toBeCloseTo(0.3, 10);
    expect(unknown.probability).toBeNull();
    const zero = { ...UNKNOWN_CROP_RATES, king: { source: 'assumption', percent: 0 } } as const;
    expect(cropAttemptChance(variant, { [wheat]: zero }, null).probability).toBe(0);
  });

  it('pools raw counts instead of averaging percentages and only calibrates the chosen event and crop', () => {
    const giant = poolCropObservations([
      { source: 'observation', successes: 1, attempts: 5 },
      { source: 'observation', successes: 1, attempts: 20 },
    ]);
    expect(giant).toEqual({ source: 'observation', successes: 2, attempts: 25 });
    const { rates } = snapshot({
      goals: [goal, { ...goal, seedId: tomato }],
      rates: { [wheat]: {
        giant, alien: { source: 'observation', successes: 0, attempts: 12 }, king: poolCropObservations([]),
      } },
    });
    expect(cropAttemptChance({ ...goal, kind: 'giant' }, rates, 0))
      .toMatchObject({ probability: 0.08, source: 'observation' });
    expect(cropAttemptChance({ ...goal, kind: 'alien' }, rates, 0))
      .toMatchObject({ probability: 0, source: 'observation' });
    expect(cropAttemptChance(goal, rates, 0)).toMatchObject({ probability: 0.04, source: 'assumption' });
    expect(rates[tomato]).toEqual(PROVISIONAL_CROP_RATES);
    expect(poolCropObservations([])).toBeUndefined();
    expect(() => poolCropObservations([{ source: 'observation', successes: 1, attempts: 0 }]))
      .toThrow(RangeError);
  });

  it('composes the square, pity and variant terms once and keeps their source', () => {
    const rates = { [wheat]: {
      giant: { source: 'observation', successes: 3, attempts: 20 },
      alien: { source: 'assumption', percent: 0.5 },
      king: { source: 'assumption', percent: 20 },
    } } as const;
    const chance = (target: CropTarget, pity: number | null = 0) => cropAttemptChance(target, rates, pity);
    expect(chance({ seedId: tomato, kind: 'giant' })).toMatchObject({ probability: 0.1, source: 'assumption' });
    expect(chance({ ...goal, kind: 'giant' })).toMatchObject({ probability: 0.15, source: 'observation' });
    expect(chance({ ...goal, kind: 'alien' }).probability).toBe(0.005);
    expect(chance(goal, null).probability).toBe(0.2);
    expect(chance(variant, null).probability).toBeNull();
    expect(chance({ ...goal, kind: 'radiant' }).probability).toBeCloseTo(0.02, 10);
    expect(chance(variant).probability).toBeCloseTo(0.006, 10);
    expect(chance(variant, 4).probability).toBeCloseTo(0.06, 10);
    expect(cropAttemptChance(variant, rates, 4, { 变异红: 2 }).probability).toBeCloseTo(0.1, 10);
    expect(() => chance({ ...variant, seedId: tomato })).toThrow(RangeError);
    for (const count of [-1, 0.5, 9, Infinity, NaN]) {
      expect(() => cropAttemptChance(variant, rates, 4, { 变异红: count })).toThrow(RangeError);
    }
  });

  it('rejects invalid trial percentages and observations', () => {
    for (const rate of [
      { source: 'assumption', percent: -1 }, { source: 'assumption', percent: 100.01 },
      { source: 'observation', successes: 0, attempts: 0 },
      { source: 'observation', successes: 3, attempts: 2 },
      { source: 'observation', successes: 0.5, attempts: 1 },
    ] satisfies CropRate[]) expect(() => rateProbability(rate)).toThrow(RangeError);
  });
});
