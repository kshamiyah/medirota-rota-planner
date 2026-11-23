/**
 * Independent tester coverage for equal-swap balance, pay-back, staffing and weekend alerts.
 * Deliberately separate from test/swaps-balance.test.ts (builder).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { addDays } from '../src/engine/calendar';
import { findSwaps, swapBalance, type SwapPlan } from '../src/engine/swaps';
import { optionBadge, optionNotes, optionStaffing, payBackSentences } from '../src/app/swapResultsView';
import { makeShareContent, shareText } from '../src/app/swapShare';
import { blankSnapshot, off, setDay, stage2Profile, stage2Request, stage2Settings, work } from './swaps-stage2-helpers';

const ZERO = { longDays: 0, nights: 0 };
const nameOf = (profile: { staff: { id: string; name: string }[] }) =>
  (id: string) => profile.staff.find(person => person.id === id)?.name ?? id;

function expectBalanced(plan: SwapPlan, requesterId: string, label?: string) {
  for (const [staffId, balance] of swapBalance(plan, requesterId)) {
    expect(balance, `${label ?? 'plan'} ${staffId}`).toEqual(ZERO);
  }
}

function zeroStaffing() {
  return stage2Settings({ minDoctors: [0, 0, 0, 0, 0, 0, 0], minDoctorsBankHoliday: 0, maxChain: 2 });
}

describe('independent: every Stage 3 plan stays balanced', () => {
  const workspaces = [
    'stage3-workspace',
    'stage3-alert-workspace',
    'stage3-night-4way-workspace',
    'stage3-no-rules-workspace',
    'stage3-past-leave-workspace',
    'stage3-slow-workspace',
  ];

  it('property: swapBalance is zero for every person on every returned plan', () => {
    for (const name of workspaces) {
      const workspace = JSON.parse(readFileSync(`test/fixtures/${name}.json`, 'utf8'));
      const staffId = workspace.profile.staff[0].id as string;
      const shifts = Object.entries(workspace.swapFinder.snapshot.days[staffId] as Record<string, { status: string }>)
        .filter(([date, day]) => date >= '2026-11-04' && (day.status === 'night' || day.status === 'longDay'))
        .sort(([a], [b]) => a.localeCompare(b));
      if (!shifts.length) continue;

      const variations: { leaveDates: string[]; patch?: Parameters<typeof stage2Request>[2]; maxChain?: number }[] = [
        { leaveDates: [shifts[0][0]] },
        { leaveDates: [shifts[0][0]], patch: { returnPattern: 'separate', returnDayType: 'weekdays' } },
        { leaveDates: [shifts[0][0]], patch: { returnWindow: { kind: 'weeks', weeks: 8 } }, maxChain: 3 },
      ];
      // A short night block when consecutive nights exist.
      const nightRun = shifts.filter(([, day]) => day.status === 'night').map(([date]) => date);
      if (nightRun.length >= 2 && addDays(nightRun[0], 1) === nightRun[1]) {
        variations.push({ leaveDates: nightRun.slice(0, 2), maxChain: 3 });
      }
      const longDays = shifts.filter(([, day]) => day.status === 'longDay').map(([date]) => date);
      if (longDays[1]) variations.push({ leaveDates: [longDays[0], longDays[1]].filter(Boolean) as string[], maxChain: 2 });

      for (const variation of variations) {
        if (!variation.leaveDates.length) continue;
        const settings = variation.maxChain
          ? { ...workspace.swapFinder.settings, maxChain: variation.maxChain }
          : workspace.swapFinder.settings;
        const result = findSwaps(
          workspace.profile,
          workspace.swapFinder.snapshot,
          settings,
          stage2Request(staffId, variation.leaveDates, { today: '2026-11-04', ...variation.patch }),
        );
        for (const plan of result.plans) expectBalanced(plan, staffId, `${name} ${variation.leaveDates.join(',')}`);
      }
    }
  }, 120_000);
});

describe('independent: night package pay-back when a colleague is up on long days', () => {
  function nightPackageFixture(payBackDates: string[]) {
    const profile = stage2Profile(['rowan', 'ellis'], ['Ward Alpha']);
    profile.staff[0].name = 'Dr Rowan';
    profile.staff[1].name = 'Dr Ellis';
    const snapshot = blankSnapshot(['rowan', 'ellis'], 10);
    const leaveStart = '2026-11-10';
    const returnStart = '2026-12-01';
    for (let offset = 0; offset < 3; offset++) {
      work(snapshot, 'rowan', addDays(leaveStart, offset), 'night', 'Ward Alpha');
      work(snapshot, 'ellis', addDays(returnStart, offset), 'night', 'Ward Alpha');
      off(snapshot, 'ellis', addDays(leaveStart, offset));
      off(snapshot, 'rowan', addDays(returnStart, offset));
    }
    // Rest days around Ellis's nights: Rowan's long days move to Ellis (colleague ends up).
    for (const date of ['2026-11-29', '2026-11-30', '2026-12-04']) {
      work(snapshot, 'rowan', date, 'longDay', 'Ward Alpha');
      off(snapshot, 'ellis', date);
    }
    // Ellis free elsewhere so the package can place other rest moves if needed.
    for (const date of ['2026-11-08', '2026-11-09', '2026-11-13', '2026-11-14']) off(snapshot, 'ellis', date);
    for (const date of ['2026-12-05', '2026-12-06']) off(snapshot, 'rowan', date);

    for (const date of payBackDates) {
      work(snapshot, 'ellis', date, 'longDay', 'Ward Alpha');
      off(snapshot, 'rowan', date);
    }
    const leaveDates = [leaveStart, addDays(leaveStart, 1), addDays(leaveStart, 2)];
    const request = stage2Request('rowan', leaveDates, {
      today: '2026-11-04',
      returnPattern: 'consecutive',
      returnDayType: 'noPreference',
    });
    return { profile, snapshot, request, leaveDates };
  }

  it('completes with the colleague\'s own long days, separate options, at most 5', () => {
    // Six free long days for Ellis → many combinations, engine must cap at 3 options.
    const payBackDates = ['2026-12-10', '2026-12-11', '2026-12-12', '2026-12-17', '2026-12-18', '2026-12-19'];
    const { profile, snapshot, request } = nightPackageFixture(payBackDates);
    const result = findSwaps(profile, snapshot, zeroStaffing(), request);
    const completed = result.plans.filter(plan =>
      plan.chains.some(chain => chain.links.some(link => link.gives.kind === 'nightBlock'))
      && (plan.payBackShifts?.length ?? 0) > 0,
    );
    expect(completed.length).toBeGreaterThan(0);
    expect(completed.length).toBeLessThanOrEqual(5);
    const signatures = new Set(completed.map(plan => (plan.payBackShifts ?? []).map(move => move.date).sort().join(',')));
    expect(signatures.size).toBe(completed.length);
    for (const plan of completed) {
      expect(plan.payBackShifts!.length).toBe(3);
      expect(plan.payBackShifts!.every(move => move.fromStaffId === 'ellis' && move.toStaffId === 'rowan')).toBe(true);
      expect(plan.payBackShifts!.every(move => payBackDates.includes(move.date))).toBe(true);
      expectBalanced(plan, 'rowan');
      const sentences = payBackSentences(plan, 'rowan', nameOf(profile));
      expect(sentences.some(line => line.startsWith('You work Dr Ellis\'s long days'))).toBe(true);
      expect(optionNotes(plan, 'rowan', nameOf(profile))).toEqual(expect.arrayContaining(sentences));
    }
  });

  it('offers no option and a plain ruled-out reason when no pay-back fits', () => {
    const { profile, snapshot, request } = nightPackageFixture([]);
    const result = findSwaps(profile, snapshot, zeroStaffing(), request);
    const nightPlans = result.plans.filter(plan =>
      plan.chains.some(chain => chain.links.some(link => link.gives.kind === 'nightBlock')),
    );
    expect(nightPlans).toEqual([]);
    expect(result.ruledOut.some(item => /no long days to pay back 3 long days/i.test(item.reason))).toBe(true);
  });
});

describe('independent: like for like and day jobs', () => {
  it('nights never repay long days and the reverse; day jobs including leave never count', () => {
    const plan: SwapPlan = {
      chains: [{
        links: [
          { staffId: 'rowan', gives: { kind: 'longDay', staffId: 'rowan', activity: 'Ward Alpha', dates: ['2026-11-16'], dayType: 'weekday', hours: 12.5 } },
          { staffId: 'ellis', gives: { kind: 'dayShift', staffId: 'ellis', activity: 'Clinic Beta', dates: ['2026-11-16'], dayType: 'weekday', hours: 9.5 } },
        ],
        payDifferent: false,
        sameDay: { doctors: 4, minimum: 3 },
      }],
      people: 1, shiftsMoved: 2, cleared: [], remaining: [], warnings: [],
      leaveRequests: [{ date: '2026-11-16', activity: 'Clinic Beta' }],
      movedShifts: [
        { fromStaffId: 'ellis', toStaffId: 'rowan', date: '2026-11-09', activity: 'Clinic Beta', kind: 'dayJob' },
        { fromStaffId: 'hart', toStaffId: 'rowan', date: '2026-12-02', activity: 'Ward Alpha', kind: 'longDay' },
      ],
      toArrange: [{ date: '2026-12-02', activity: 'Ward Alpha' }],
    };
    const balance = swapBalance(plan, 'rowan');
    // Same-day day job ignored; dayJob move ignored; toArrange long day has no recipient.
    expect(balance.get('rowan')).toEqual({ longDays: -1, nights: 0 });
    expect(balance.get('ellis')).toEqual({ longDays: 1, nights: 0 });
    expect(balance.get('hart')).toEqual({ longDays: -1, nights: 0 });

    const nightsOnly: SwapPlan = {
      chains: [{
        links: [
          { staffId: 'rowan', gives: { kind: 'nightBlock', staffId: 'rowan', activity: 'Ward Alpha', dates: ['2026-11-10', '2026-11-11'], dayType: 'weekday', hours: 25 } },
          { staffId: 'ellis', gives: { kind: 'nightBlock', staffId: 'ellis', activity: 'Ward Alpha', dates: ['2026-12-01'], dayType: 'weekday', hours: 12.5 } },
        ],
        payDifferent: false,
      }],
      people: 1, shiftsMoved: 3, cleared: [], remaining: [], warnings: [],
    };
    const nightBalance = swapBalance(nightsOnly, 'rowan');
    expect(nightBalance.get('rowan')?.nights).not.toBe(0);
    expect(nightBalance.get('rowan')?.longDays).toBe(0);
    expect(nightBalance.get('ellis')?.nights).not.toBe(0);
    expect(nightBalance.get('ellis')?.longDays).toBe(0);
  });

  it('findSwaps never offers a night block against a long day', () => {
    const profile = stage2Profile(['rowan', 'ellis'], ['Ward Alpha']);
    const snapshot = blankSnapshot(['rowan', 'ellis'], 6);
    work(snapshot, 'rowan', '2026-11-16', 'longDay', 'Ward Alpha');
    off(snapshot, 'ellis', '2026-11-16');
    work(snapshot, 'ellis', '2026-11-20', 'night', 'Ward Alpha');
    work(snapshot, 'ellis', '2026-11-21', 'night', 'Ward Alpha');
    off(snapshot, 'rowan', '2026-11-20');
    off(snapshot, 'rowan', '2026-11-21');
    const result = findSwaps(profile, snapshot, zeroStaffing(), stage2Request('rowan', ['2026-11-16'], { today: '2026-11-04' }));
    for (const plan of result.plans) {
      for (const chain of plan.chains) {
        const kinds = new Set(chain.links.map(link => link.gives.kind));
        expect(kinds.has('nightBlock') && kinds.has('longDay')).toBe(false);
      }
      expectBalanced(plan, 'rowan');
    }
  });
});

describe('independent: same-day swap owes one long day', () => {
  it('completes with pay-back or is not offered', () => {
    const ids = ['rowan', 'ellis', 'hart', 'moss'];
    const profile = stage2Profile(ids, ['Long cover', 'MAU CT']);
    profile.staff[0].name = 'Dr Rowan';
    profile.staff[1].name = 'Dr Ellis';
    profile.staff[2].name = 'Dr Hart';
    profile.staff[3].name = 'Dr Moss';
    const snapshot = blankSnapshot(ids, 8);
    const on = '2026-12-07';
    const payBack = '2026-12-14';
    work(snapshot, 'rowan', on, 'longDay', 'Long cover');
    for (const id of ['ellis', 'hart', 'moss']) setDay(snapshot, id, on, 'dayJob', 'MAU CT', ['am', 'pm']);
    work(snapshot, 'ellis', payBack, 'longDay', 'Long cover');
    off(snapshot, 'rowan', payBack);
    const settings = stage2Settings({ maxChain: 2, minDoctors: [3, 3, 3, 3, 3, 3, 3] });
    const result = findSwaps(profile, snapshot, settings, stage2Request('rowan', [on], { today: '2026-11-04' }));
    const sameDay = result.plans.filter(plan => plan.chains.some(chain => chain.sameDay && chain.links[1].staffId === 'ellis'));
    expect(sameDay.length).toBeGreaterThan(0);
    for (const plan of sameDay) {
      expect(plan.payBackShifts).toEqual([{ fromStaffId: 'ellis', toStaffId: 'rowan', date: payBack, activity: 'Long cover' }]);
      expectBalanced(plan, 'rowan');
    }

    // Block the only pay-back day → same-day with Ellis must disappear with a ruled-out reason.
    work(snapshot, 'rowan', payBack, 'longDay', 'Long cover');
    const blocked = findSwaps(profile, snapshot, settings, stage2Request('rowan', [on], { today: '2026-11-04' }));
    expect(blocked.plans.some(plan => plan.chains.some(chain => chain.sameDay && chain.links[1].staffId === 'ellis'))).toBe(false);
    expect(blocked.ruledOut.some(item => /no long days to pay back 1 long days/i.test(item.reason))).toBe(true);
  });
});

describe('independent: both ways and three-person chains', () => {
  it('adds pay-back when the colleague owes the requester', () => {
    // Ellis takes Rowan's nights; Ellis's rest-day long day moves to Rowan → Rowan up, Ellis pays back.
    const profile = stage2Profile(['rowan', 'ellis'], ['Ward Alpha']);
    profile.staff[0].name = 'Dr Rowan';
    profile.staff[1].name = 'Dr Ellis';
    const snapshot = blankSnapshot(['rowan', 'ellis'], 8);
    const first = '2026-11-10';
    const second = '2026-12-01';
    for (let offset = 0; offset < 2; offset++) {
      work(snapshot, 'rowan', addDays(first, offset), 'night', 'Ward Alpha');
      work(snapshot, 'ellis', addDays(second, offset), 'night', 'Ward Alpha');
      off(snapshot, 'ellis', addDays(first, offset));
      off(snapshot, 'rowan', addDays(second, offset));
    }
    work(snapshot, 'ellis', addDays(first, -1), 'longDay', 'Ward Alpha');
    off(snapshot, 'rowan', addDays(first, -1));
    off(snapshot, 'rowan', '2026-12-10');
    off(snapshot, 'ellis', '2026-12-10');
    work(snapshot, 'rowan', '2026-12-10', 'longDay', 'Ward Alpha');
    const result = findSwaps(profile, snapshot, zeroStaffing(),
      stage2Request('rowan', [first, addDays(first, 1)], { today: '2026-11-04' }));
    const completed = result.plans.find(plan => plan.payBackShifts?.some(move => move.fromStaffId === 'rowan' && move.toStaffId === 'ellis'));
    expect(completed).toBeDefined();
    expectBalanced(completed!, 'rowan');
    expect(payBackSentences(completed!, 'rowan', nameOf(profile))[0]).toMatch(/Dr Ellis works your long day/);
  });

  it('keeps every person balanced in a three-person long-day chain', () => {
    const profile = stage2Profile(['rowan', 'ellis', 'hart'], ['Ward Alpha']);
    profile.staff[0].name = 'Dr Rowan';
    profile.staff[1].name = 'Dr Ellis';
    profile.staff[2].name = 'Dr Hart';
    const snapshot = blankSnapshot(['rowan', 'ellis', 'hart'], 6);
    work(snapshot, 'rowan', '2026-11-16', 'longDay', 'Ward Alpha');
    work(snapshot, 'ellis', '2026-11-23', 'longDay', 'Ward Alpha');
    work(snapshot, 'hart', '2026-11-30', 'longDay', 'Ward Alpha');
    off(snapshot, 'ellis', '2026-11-16');
    off(snapshot, 'hart', '2026-11-23');
    off(snapshot, 'rowan', '2026-11-30');
    // No direct Ellis return so the engine needs the three-way.
    off(snapshot, 'rowan', '2026-11-23');
    const result = findSwaps(
      profile,
      snapshot,
      stage2Settings({ minDoctors: [0, 0, 0, 0, 0, 0, 0], minDoctorsBankHoliday: 0, maxChain: 3 }),
      stage2Request('rowan', ['2026-11-16'], { today: '2026-11-04' }),
    );
    const three = result.plans.filter(plan => plan.chains.some(chain => chain.links.length === 3));
    expect(three.length).toBeGreaterThan(0);
    for (const plan of three) expectBalanced(plan, 'rowan');
  });
});

describe('independent: pay-back day constraints and rule checks', () => {
  function basePayBackWorld() {
    const profile = stage2Profile(['rowan', 'ellis'], ['Ward Alpha']);
    profile.staff[0].name = 'Dr Rowan';
    profile.staff[1].name = 'Dr Ellis';
    const snapshot = blankSnapshot(['rowan', 'ellis'], 10);
    const on = '2026-12-07';
    work(snapshot, 'rowan', on, 'longDay', 'Ward Alpha');
    setDay(snapshot, 'ellis', on, 'dayJob', 'Clinic', ['am', 'pm']);
    setDay(snapshot, 'rowan', '2026-12-08', 'dayJob', 'Clinic', ['am', 'pm']); // filler so week is imported work
    return { profile, snapshot, on };
  }

  it('never offers pay-back before today, on can\'t-work, leave, training, or outside the return window', () => {
    const { profile, snapshot, on } = basePayBackWorld();
    // Candidate pay-back days for Ellis (same-day leaves Rowan owing 1).
    work(snapshot, 'ellis', '2026-11-20', 'longDay', 'Ward Alpha'); // before today
    work(snapshot, 'ellis', '2026-12-14', 'longDay', 'Ward Alpha'); // cant-work
    work(snapshot, 'ellis', '2026-12-15', 'longDay', 'Ward Alpha'); // rowan on leave that day in request? use leave on snapshot
    work(snapshot, 'ellis', '2026-12-16', 'longDay', 'Ward Alpha'); // training for rowan
    work(snapshot, 'ellis', '2026-12-21', 'longDay', 'Ward Alpha'); // outside return window
    work(snapshot, 'ellis', '2026-12-11', 'longDay', 'Ward Alpha'); // valid weekday inside window
    for (const date of ['2026-11-20', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-21', '2026-12-11']) {
      off(snapshot, 'rowan', date);
    }
    setDay(snapshot, 'rowan', '2026-12-15', 'leave', 'Annual leave');
    setDay(snapshot, 'rowan', '2026-12-16', 'training', 'Training');

    const settings = stage2Settings({ maxChain: 2, minDoctors: [1, 1, 1, 1, 1, 1, 1] });
    const result = findSwaps(profile, snapshot, settings, stage2Request('rowan', [on], {
      today: '2026-12-01',
      cantWorkDates: ['2026-12-14'],
      returnWindow: { kind: 'dates', from: '2026-12-08', to: '2026-12-18' },
      returnPattern: 'separate',
      returnDayType: 'weekdays',
    }));
    const sameDay = result.plans.filter(plan => plan.chains.some(chain => chain.sameDay && chain.links[1].staffId === 'ellis'));
    expect(sameDay.length).toBeGreaterThan(0);
    for (const plan of sameDay) {
      expect(plan.payBackShifts?.map(move => move.date)).toEqual(['2026-12-11']);
      expectBalanced(plan, 'rowan');
    }
  });

  it('alerts a pay-back that newly breaks a hard hours rule, like other moves', () => {
    const ids = ['rowan', 'ellis', 'hart', 'moss'];
    const profile = stage2Profile(ids, ['Ward Alpha', 'Clinic']);
    profile.staff[0].name = 'Dr Rowan';
    profile.staff[1].name = 'Dr Ellis';
    profile.rules = [{ id: 'hours45', name: '45 hours', type: 'maxHours', hard: true, hours: 45, windowDays: 7 }];
    const snapshot = blankSnapshot(ids, 10);
    const on = '2026-12-07';
    work(snapshot, 'rowan', on, 'longDay', 'Ward Alpha');
    for (const id of ['ellis', 'hart', 'moss']) setDay(snapshot, id, on, 'dayJob', 'Clinic', ['am', 'pm']);
    // Later cluster: fine alone, over the limit once pay-back lands in the same window.
    for (const date of ['2026-12-16', '2026-12-17', '2026-12-18']) work(snapshot, 'rowan', date, 'longDay', 'Ward Alpha');
    work(snapshot, 'ellis', '2026-12-15', 'longDay', 'Ward Alpha');
    off(snapshot, 'rowan', '2026-12-15');
    const settings = stage2Settings({ maxChain: 2, minDoctors: [3, 3, 3, 3, 3, 3, 3] });
    const result = findSwaps(profile, snapshot, settings, stage2Request('rowan', [on], { today: '2026-11-04' }));
    const withPayBack = result.plans.filter(plan => plan.payBackShifts?.some(move => move.date === '2026-12-15'));
    expect(withPayBack.length).toBeGreaterThan(0);
    expect(withPayBack.every(plan => plan.alerts?.some(alert => /hours/i.test(alert.message)))).toBe(true);
    for (const plan of withPayBack) expectBalanced(plan, 'rowan');
  });
});

describe('independent: staffing warning from leave-request day jobs', () => {
  it('marks the plan when a passed day job as leave drops the day below minimum', () => {
    const profile = stage2Profile(['rowan', 'ellis', 'hart', 'moss'], ['Ward Alpha', 'Clinic']);
    profile.staff[0].name = 'Dr Rowan';
    profile.staff[1].name = 'Dr Ellis';
    const snapshot = blankSnapshot(['rowan', 'ellis', 'hart', 'moss'], 8);
    const first = '2026-11-10';
    const second = '2026-12-01';
    const restDay = addDays(first, -1); // 2026-11-09
    for (let offset = 0; offset < 2; offset++) {
      work(snapshot, 'rowan', addDays(first, offset), 'night', 'Ward Alpha');
      work(snapshot, 'ellis', addDays(second, offset), 'night', 'Ward Alpha');
      off(snapshot, 'ellis', addDays(first, offset));
      off(snapshot, 'rowan', addDays(second, offset));
    }
    // Ellis's day job on the mandatory rest day moves to Rowan as leave via cantWork.
    setDay(snapshot, 'ellis', restDay, 'dayJob', 'Clinic', ['am', 'pm']);
    // Only one other daytime body on that date → after leave, count falls below minimum 2.
    work(snapshot, 'hart', restDay, 'longDay', 'Ward Alpha');
    off(snapshot, 'moss', restDay);
    off(snapshot, 'rowan', restDay);
    // Pay-back long day so the night package can complete.
    work(snapshot, 'rowan', '2026-12-10', 'longDay', 'Ward Alpha');
    off(snapshot, 'ellis', '2026-12-10');
    // Keep other rest days clear for Ellis.
    for (const date of ['2026-11-08', '2026-11-12', '2026-11-13', '2026-11-29', '2026-11-30', '2026-12-03', '2026-12-04']) {
      off(snapshot, 'ellis', date);
      off(snapshot, 'rowan', date);
    }

    const settings = stage2Settings({
      minDoctors: [2, 2, 2, 2, 2, 2, 2],
      minDoctorsBankHoliday: 2,
      maxChain: 2,
    });
    const result = findSwaps(profile, snapshot, settings, stage2Request('rowan', [first, addDays(first, 1)], {
      today: '2026-11-04',
      cantWorkDates: [restDay],
    }));
    const plans = result.plans.filter(plan => (plan.leaveRequests ?? []).some(item => item.date === restDay));
    expect(plans.length).toBeGreaterThan(0);
    for (const plan of plans) {
      expect(plan.warnings.some(warning => warning.date === restDay && warning.doctors < warning.minimum)).toBe(true);
      expect(optionBadge(plan)).not.toBe('No alerts');
      const pageLine = optionStaffing(plan, snapshot, settings, 'rowan', [first, addDays(first, 1)]).find(line => line.date === restDay);
      expect(pageLine).toMatchObject({ below: true, doctors: 1, minimum: 2 });
      expectBalanced(plan, 'rowan');
    }
  });
});

describe('independent: weekend-frequency hard rule', () => {
  it('alerts when the swap adds a breach, and stays quiet for a breach that already existed', () => {
    const profile = stage2Profile(['rowan', 'ellis'], ['Ward Alpha']);
    profile.rules = [{ id: 'weekends', name: 'Weekend limit', type: 'weekendFrequency', who: {}, hard: true, maxWeekends: 1, inWeekends: 2 }];

    // New breach: Rowan already has Sat 21 Nov; taking Ellis's Sat 28 Nov adds a second weekend in two.
    const snapshot = blankSnapshot(['rowan', 'ellis'], 8);
    work(snapshot, 'rowan', '2026-11-16', 'longDay', 'Ward Alpha');
    off(snapshot, 'ellis', '2026-11-16');
    work(snapshot, 'rowan', '2026-11-21', 'longDay', 'Ward Alpha');
    off(snapshot, 'rowan', '2026-11-28');
    off(snapshot, 'ellis', '2026-11-28');
    work(snapshot, 'ellis', '2026-11-28', 'longDay', 'Ward Alpha');
    const added = findSwaps(profile, snapshot, zeroStaffing(),
      stage2Request('rowan', ['2026-11-16'], { today: '2026-11-04' }));
    expect(added.plans.length).toBeGreaterThan(0);
    expect(added.plans.some(plan => plan.alerts?.some(alert => /weekend/i.test(alert.message)))).toBe(true);
    for (const plan of added.plans) expectBalanced(plan, 'rowan');

    // Pre-existing: Rowan already works Sat 14 and Sat 21; a weekday-for-weekday swap must not re-alert that.
    const prior = blankSnapshot(['rowan', 'ellis'], 8);
    work(prior, 'rowan', '2026-11-14', 'longDay', 'Ward Alpha');
    work(prior, 'rowan', '2026-11-21', 'longDay', 'Ward Alpha');
    work(prior, 'rowan', '2026-11-16', 'longDay', 'Ward Alpha');
    off(prior, 'ellis', '2026-11-16');
    work(prior, 'ellis', '2026-11-23', 'longDay', 'Ward Alpha');
    off(prior, 'rowan', '2026-11-23');
    const existing = findSwaps(profile, prior, zeroStaffing(),
      stage2Request('rowan', ['2026-11-16'], { today: '2026-11-04' }));
    expect(existing.plans.length).toBeGreaterThan(0);
    for (const plan of existing.plans) {
      expect(plan.alerts?.some(alert => /weekend/i.test(alert.message)) ?? false).toBe(false);
      expectBalanced(plan, 'rowan');
    }
  });
});

describe('independent: page and share show the same pay-back days and numbers', () => {
  it('matches payBackSentences across page notes and share text', () => {
    const profile = stage2Profile(['rowan', 'ellis', 'hart'], ['Ward Alpha', 'Clinic']);
    profile.staff[0].name = 'Dr Rowan';
    profile.staff[1].name = 'Dr Ellis';
    profile.staff[2].name = 'Dr Hart';
    const snapshot = blankSnapshot(['rowan', 'ellis', 'hart'], 8);
    const on = '2026-12-07';
    work(snapshot, 'rowan', on, 'longDay', 'Ward Alpha');
    setDay(snapshot, 'ellis', on, 'dayJob', 'Clinic', ['am', 'pm']);
    setDay(snapshot, 'hart', on, 'dayJob', 'Clinic', ['am', 'pm']);
    work(snapshot, 'ellis', '2026-12-14', 'longDay', 'Ward Alpha');
    off(snapshot, 'rowan', '2026-12-14');
    const settings = stage2Settings({ maxChain: 2, minDoctors: [2, 2, 2, 2, 2, 2, 2] });
    const result = findSwaps(profile, snapshot, settings, stage2Request('rowan', [on], {
      today: '2026-11-04',
      returnPattern: 'consecutive',
    }));
    const plan = result.plans.find(item => item.payBackShifts?.length);
    expect(plan).toBeDefined();
    const sentences = payBackSentences(plan!, 'rowan', nameOf(profile));
    expect(sentences.length).toBeGreaterThan(0);
    expect(optionNotes(plan!, 'rowan', nameOf(profile))).toEqual(expect.arrayContaining(sentences));
    const share = shareText(makeShareContent({
      plans: [plan!],
      filter: 'all',
      requesterId: 'rowan',
      requesterName: 'Dr Rowan',
      nameFor: nameOf(profile),
      covered: [{ dates: [on], activity: 'Ward Alpha', kind: 'longDay' }],
      existingShortages: [],
      limit: 'all',
    }));
    expect(share).toContain('make it equal');
    for (const move of plan!.payBackShifts!) {
      expect(share).toMatch(new RegExp(String(Number(move.date.slice(8)))));
    }
    for (const sentence of sentences) {
      expect(optionNotes(plan!, 'rowan', nameOf(profile))).toContain(sentence);
    }
  });
});
