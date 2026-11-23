import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { addDays } from '../src/engine/calendar';
import { findSwaps, swapBalance } from '../src/engine/swaps';
import { optionNotes, payBackSentences } from '../src/app/swapResultsView';
import { blankSnapshot, off, stage2Profile, stage2Request, stage2Settings, work } from './swaps-stage2-helpers';

describe('swap balance and pay-back', () => {
  it('keeps every option in the Stage 3 synthetic workspaces balanced', () => {
    for (const name of ['stage3-alert-workspace', 'stage3-night-4way-workspace', 'stage3-no-rules-workspace', 'stage3-past-leave-workspace', 'stage3-slow-workspace']) {
      const workspace = JSON.parse(readFileSync(`test/fixtures/${name}.json`, 'utf8'));
      const shift = Object.entries(workspace.swapFinder.snapshot.days.anise).find(([date, day]: [string, any]) => date >= '2026-11-04' && ['night', 'longDay'].includes(day.status)) as [string, any] | undefined;
      if (!shift) continue;
      const result = findSwaps(workspace.profile, workspace.swapFinder.snapshot, workspace.swapFinder.settings,
        stage2Request('anise', [shift[0]], { today: '2026-11-04' }));
      for (const plan of result.plans) for (const balance of swapBalance(plan, 'anise').values()) {
        expect(balance, name).toEqual({ longDays: 0, nights: 0 });
      }
    }
  });
  it('completes an uneven night package with a free long day in the same option', () => {
    const profile = stage2Profile(['rowan', 'ellis'], ['Ward Alpha']);
    profile.staff[0].name = 'Dr Rowan'; profile.staff[1].name = 'Dr Ellis';
    const snapshot = blankSnapshot(['rowan', 'ellis'], 8);
    const first = '2026-11-10', second = '2026-12-01';
    for (const [staff, start] of [['rowan', first], ['ellis', second]] as const) {
      for (let offset = 0; offset < 2; offset++) work(snapshot, staff, addDays(start, offset), 'night', 'Ward Alpha');
    }
    for (let offset = 0; offset < 2; offset++) {
      off(snapshot, 'ellis', addDays(first, offset));
      off(snapshot, 'rowan', addDays(second, offset));
    }
    work(snapshot, 'ellis', addDays(first, -1), 'longDay', 'Ward Alpha');
    off(snapshot, 'rowan', addDays(first, -1));
    off(snapshot, 'rowan', '2026-12-10');
    off(snapshot, 'ellis', '2026-12-10');
    work(snapshot, 'rowan', '2026-12-10', 'longDay', 'Ward Alpha');
    const result = findSwaps(profile, snapshot, stage2Settings({ minDoctors: [0, 0, 0, 0, 0, 0, 0], minDoctorsBankHoliday: 0, maxChain: 2 }),
      stage2Request('rowan', [first, addDays(first, 1)], { today: '2026-11-04' }));
    const completed = result.plans.find(plan => plan.payBackShifts?.length);
    expect(completed).toBeDefined();
    expect(completed!.payBackShifts).toEqual([{ fromStaffId: 'rowan', toStaffId: 'ellis', date: '2026-12-10', activity: 'Ward Alpha' }]);
    expect([...swapBalance(completed!, 'rowan').values()]).toEqual([{ longDays: 0, nights: 0 }, { longDays: 0, nights: 0 }]);
    expect(payBackSentences(completed!, 'rowan', id => profile.staff.find(person => person.id === id)!.name)).toEqual([
      "Dr Ellis works your long day Thu 10 Dec to make it equal",
    ]);
    expect(optionNotes(completed!, 'rowan', id => profile.staff.find(person => person.id === id)!.name)).toContain(
      "Dr Ellis works your long day Thu 10 Dec to make it equal",
    );
  });

  it('turns a new hard weekend-frequency breach into an alert', () => {
    const profile = stage2Profile(['rowan', 'ellis'], ['Ward Alpha']);
    profile.rules = [{ id: 'weekends', name: 'Weekend limit', type: 'weekendFrequency', who: {}, hard: true, maxWeekends: 1, inWeekends: 2 }];
    const snapshot = blankSnapshot(['rowan', 'ellis'], 8);
    work(snapshot, 'rowan', '2026-11-16', 'longDay', 'Ward Alpha');
    off(snapshot, 'ellis', '2026-11-16');
    work(snapshot, 'rowan', '2026-11-21', 'longDay', 'Ward Alpha');
    off(snapshot, 'rowan', '2026-11-28');
    off(snapshot, 'ellis', '2026-11-28');
    work(snapshot, 'ellis', '2026-11-28', 'longDay', 'Ward Alpha');
    const result = findSwaps(profile, snapshot, stage2Settings({ minDoctors: [0, 0, 0, 0, 0, 0, 0], minDoctorsBankHoliday: 0, maxChain: 2 }),
      stage2Request('rowan', ['2026-11-16'], { today: '2026-11-04' }));
    expect(result.plans).toHaveLength(1);
    expect(result.plans[0].alerts?.some(alert => /weekend/i.test(alert.message))).toBe(true);
  });
});
