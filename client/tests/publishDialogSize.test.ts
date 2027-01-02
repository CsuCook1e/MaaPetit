import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** The review convention caps PublishDialog at 500 lines; guard it against regressions. */
describe('publish dialog size guard', () => {
  it('PublishDialog stays within 500 lines', () => {
    const source = readFileSync(fileURLToPath(new URL('../src/features/aggregator/AggregatorForms.tsx', import.meta.url)), 'utf8').split('\n');
    const start = source.findIndex(l => l.startsWith('export function PublishDialog'));
    expect(start).toBeGreaterThan(-1);
    let end = -1;
    for (let i = start + 1; i < source.length; i++) {
      if (source[i] === '}' || source[i].startsWith('export ')) { end = i; break; }
    }
    expect(end).toBeGreaterThan(start);
    expect(end - start + 1).toBeLessThanOrEqual(500);
  });
});
