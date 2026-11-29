import { describe, expect, it } from 'vitest';
import { findSwaps } from '../src/engine/swaps';
import { optionNotes } from '../src/app/swapResultsView';
import { blankSnapshot, off, stage2Profile, stage2Request, stage2Settings, work } from './swaps-stage2-helpers';

describe('swap strain score round', () => {
  it('adds a soft weekend note without changing plans, order or ruled-out people', () => {
    const make = (soft: boolean) => {
      const profile = stage2Profile(['vale', 'rowan', 'ellis'], ['Made-up ward']);
      profile.staff.forEach((person, index) => { person.name = ['Dr Vale', 'Dr Rowan', 'Dr Ellis'][index]!; });
      if (soft) profile.rules = [{ id: 'weekends-aim', name: 'Weekend aim', type: 'weekendFrequency', hard: false, maxWeekends: 1, inWeekends: 3 }];
      const snapshot = blankSnapshot(['vale', 'rowan', 'ellis'], 8);
      for (const id of ['vale', 'rowan', 'ellis']) for (const date of Object.keys(snapshot.days[id]!)) off(snapshot, id, date);
      work(snapshot, 'vale', '2026-12-05', 'longDay', 'Made-up ward');
      work(snapshot, 'rowan', '2026-12-08', 'longDay', 'Made-up ward');
      work(snapshot, 'rowan', '2026-12-12', 'longDay', 'Made-up ward');
      return { profile, snapshot };
    };
    const plain = make(false), withAim = make(true);
    const settings = stage2Settings({ maxChain: 2, minDoctors: [0, 0, 0, 0, 0, 0, 0] });
    const request = stage2Request('vale', ['2026-12-05'], { askMode: 'only', askStaffIds: ['rowan'] });
    const before = findSwaps(plain.profile, plain.snapshot, settings, request);
    const after = findSwaps(withAim.profile, withAim.snapshot, settings, request);
    const withoutNotes = after.plans.map(({ notes: _notes, ...plan }) => plan);
    expect(withoutNotes).toEqual(before.plans);
    expect(after.ruledOut).toEqual(before.ruledOut);
    const noted = after.plans.find(plan => plan.chains[0]?.links[1]?.staffId === 'rowan' && plan.notes?.length);
    expect(noted?.alerts ?? []).toEqual([]);
    expect(noted?.notes?.join(' ')).toMatch(/Weekend aim: Dr Rowan would pass the soft weekend target/);
    expect(optionNotes(noted!, 'vale', id => withAim.profile.staff.find(person => person.id === id)!.name)).toContain(noted!.notes![0]);
  });
});
