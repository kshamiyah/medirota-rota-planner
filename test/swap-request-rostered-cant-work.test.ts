import { describe, expect, it } from 'vitest';
import { withRosteredCantWorkDays } from '../src/app/swapRequest';
import type { RotaSnapshot } from '../src/engine/swaps';

describe('withRosteredCantWorkDays', () => {
  const snapshot: RotaSnapshot = {
    importedAt: { '2026-11-23': 'invented import' },
    days: { rowan: {
      '2026-11-24': { status: 'dayJob', activity: 'Invented clinic' },
      '2026-11-25': { status: 'zero', activity: 'Zero day' },
    } },
  };

  it('adds rostered cannot-work days, leaves days off out, and does not duplicate leave dates', () => {
    expect(withRosteredCantWorkDays(snapshot, 'rowan', ['2026-11-24'], ['2026-11-24', '2026-11-25']))
      .toEqual(['2026-11-24']);
    expect(withRosteredCantWorkDays(snapshot, 'rowan', ['2026-11-26'], ['2026-11-24', '2026-11-25']))
      .toEqual(['2026-11-24', '2026-11-26']);
  });
});
