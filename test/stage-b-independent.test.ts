import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { checkSwapsTogether, findSwaps, type SwapPlan, type SwapRequest, type SwapResult, type SwapUnit } from '../src/engine/swaps';
import type { Profile } from '../src/engine/types';
import { SAME_DAY_EXPLANATION, optionKind, twoStepLines } from '../src/app/swapResultsView';
import { makeShareContent, shareText } from '../src/app/swapShare';
import { CheckTogetherList, Results, SwapOptionDetail } from '../src/app/pages/FindSwaps';
import { blankSnapshot, off, stage2Profile, stage2Settings, work } from './swaps-stage2-helpers';

// Invented doctors and places only.
const NAMES: Record<string, string> = { vale: 'Dr Vale', rowan: 'Dr Rowan', ellis: 'Dr Ellis', hart: 'Dr Hart', moss: 'Dr Moss' };
const IDS = Object.keys(NAMES);
const TODAY = '2026-10-01';
const NO_MINIMUM = stage2Settings({ minDoctors: [0, 0, 0, 0, 0, 0, 0], minDoctorsBankHoliday: 0 });
const name = (id: string) => NAMES[id] ?? 'Unknown doctor';

function fixture(rules: Profile['rules'] = []) {
  const profile = stage2Profile(IDS, ['Delivery Suite', 'Birch Ward', 'Fern Clinic'], rules);
  profile.staff.forEach(person => { person.name = NAMES[person.id]!; });
  const snapshot = blankSnapshot(IDS, 8);
  for (const id of IDS) for (const date of Object.keys(snapshot.days[id]!)) off(snapshot, id, date);
  return { profile, snapshot };
}
const ask = (staffId: string, leaveDates: string[], patch: Partial<SwapRequest> = {}): SwapRequest =>
  ({ staffId, leaveDates, leaveType: 'annual', today: TODAY, ...patch });
const long = (staffId: string, date: string, activity = 'Delivery Suite', dayType: SwapUnit['dayType'] = 'weekday'): SwapUnit =>
  ({ kind: 'longDay', staffId, activity, dates: [date], dayType, hours: 12.5 });
const chainPlan = (...links: [string, SwapUnit][]): SwapPlan => ({
  chains: [{ links: links.map(([staffId, gives]) => ({ staffId, gives })), payDifferent: false }],
  people: links.length - 1, shiftsMoved: links.length, cleared: [], remaining: [], warnings: [],
});
const firstLink = (plan: SwapPlan) => plan.chains[0]!.links[1]!;
const returnDate = (plan: SwapPlan) => firstLink(plan).gives.dates[0];

describe('1. options from different searches with different people and days', () => {
  it('work together, list strain for everyone involved and mark nothing "Only together"', () => {
    const { profile, snapshot } = fixture();
    work(snapshot, 'vale', '2026-11-30', 'longDay', 'Delivery Suite');
    work(snapshot, 'vale', '2026-12-03', 'longDay', 'Delivery Suite');
    work(snapshot, 'rowan', '2026-12-08', 'longDay', 'Delivery Suite');
    work(snapshot, 'ellis', '2026-12-10', 'longDay', 'Delivery Suite');
    const first = findSwaps(profile, snapshot, NO_MINIMUM, ask('vale', ['2026-11-30'], { askMode: 'only', askStaffIds: ['rowan'] }));
    const second = findSwaps(profile, snapshot, NO_MINIMUM, ask('vale', ['2026-12-03'], { askMode: 'only', askStaffIds: ['ellis'] }));
    expect(firstLink(first.plans[0]!).staffId).toBe('rowan');
    expect(firstLink(second.plans[0]!).staffId).toBe('ellis');
    const result = checkSwapsTogether(profile, snapshot, NO_MINIMUM, {
      requesterId: 'vale', leaveDates: ['2026-11-30', '2026-12-03'], leaveType: 'annual', plans: [first.plans[0]!, second.plans[0]!], labels: ['S1-1', 'S2-1'],
    });
    expect(result.verdict).toBe('Work together');
    expect(result.conflicts).toEqual([]);
    for (const person of ['Dr Vale', 'Dr Rowan', 'Dr Ellis']) expect(result.strain.some(line => line.includes(person)), person).toBe(true);
    expect(result.strain.some(line => line.includes('Dr Hart') || line.includes('Dr Moss'))).toBe(false);
    expect([...result.strain, ...result.alerts, ...result.staffing].some(line => line.includes('Only together'))).toBe(false);
  });
});

describe('2 and lead finding 1. "Can\'t do both" lines', () => {
  it('names a colleague given two shifts on the same day once, and runs no other checks', () => {
    const { profile, snapshot } = fixture();
    work(snapshot, 'vale', '2026-11-30', 'longDay', 'Delivery Suite');
    work(snapshot, 'vale', '2026-12-03', 'longDay', 'Delivery Suite');
    work(snapshot, 'hart', '2026-11-30', 'longDay', 'Birch Ward');
    work(snapshot, 'rowan', '2026-12-08', 'longDay', 'Delivery Suite');
    work(snapshot, 'rowan', '2026-12-09', 'longDay', 'Delivery Suite');
    const direct = chainPlan(['vale', long('vale', '2026-11-30')], ['rowan', long('rowan', '2026-12-08')]);
    const threeWay = chainPlan(['vale', long('vale', '2026-12-03')], ['hart', long('hart', '2026-11-30', 'Birch Ward')], ['rowan', long('rowan', '2026-12-09')]);
    const result = checkSwapsTogether(profile, snapshot, NO_MINIMUM, {
      requesterId: 'vale', leaveDates: ['2026-11-30', '2026-12-03'], leaveType: 'annual', plans: [direct, threeWay], labels: ['S1-1', 'S2-3'],
    });
    expect(result.verdict).toBe("Can't do all of these");
    expect(result.conflicts).toHaveLength(1);
    const line = result.conflicts[0]!;
    expect(line.startsWith("Can't do both: ")).toBe(true);
    expect(line.match(/Dr Rowan/g)).toHaveLength(1);
    expect(line).toContain('Mon 30 Nov');
    expect(line).toContain('S1-1');
    expect(line).toContain('S2-3');
    expect(result.strain).toEqual([]);
    expect(result.alerts).toEqual([]);
    expect(result.staffing).toEqual([]);
  });

  it('two options from one search moving your long day give one plain line with their references', () => {
    const { profile, snapshot } = fixture();
    work(snapshot, 'vale', '2026-11-30', 'longDay', 'Delivery Suite');
    work(snapshot, 'ellis', '2026-12-09', 'longDay', 'Delivery Suite');
    const found = findSwaps(profile, snapshot, NO_MINIMUM, ask('vale', ['2026-11-30']));
    const first = found.plans.find(plan => firstLink(plan).staffId === 'ellis')!;
    const second = structuredClone(first);
    second.chains[0]!.links[1]!.gives.dates = ['2026-12-08'];
    const result = checkSwapsTogether(profile, snapshot, NO_MINIMUM, {
      requesterId: 'vale', leaveDates: ['2026-11-30'], leaveType: 'annual', plans: [first, second], labels: ['S2-1', 'S2-2'],
    });
    expect(result.conflicts).toEqual(["Can't do both: S2-1 and S2-2 both move your Delivery Suite long day on Mon 30 Nov"]);
    expect(result.conflicts.join(' ')).not.toMatch(/Dr Ellis and Dr Ellis|option \d/);
  });

  it('gives each real conflict once across three options, with no repeated lines', () => {
    const { profile, snapshot } = fixture();
    work(snapshot, 'vale', '2026-11-30', 'longDay', 'Delivery Suite');
    for (const date of ['2026-12-08', '2026-12-09', '2026-12-10']) work(snapshot, 'ellis', date, 'longDay', 'Delivery Suite');
    const plans = ['2026-12-08', '2026-12-09', '2026-12-10'].map(date => chainPlan(['vale', long('vale', '2026-11-30')], ['ellis', long('ellis', date)]));
    const result = checkSwapsTogether(profile, snapshot, NO_MINIMUM, { requesterId: 'vale', leaveDates: ['2026-11-30'], leaveType: 'annual', plans, labels: ['S1-1', 'S1-2', 'S1-3'] });
    expect(result.conflicts).toEqual([
      "Can't do both: S1-1 and S1-2 both move your Delivery Suite long day on Mon 30 Nov",
      "Can't do both: S1-1 and S1-3 both move your Delivery Suite long day on Mon 30 Nov",
      "Can't do both: S1-2 and S1-3 both move your Delivery Suite long day on Mon 30 Nov",
    ]);
  });
});

describe('3. options that are fine alone but not together', () => {
  it('marks a working-time alert that only appears together', () => {
    const { profile, snapshot } = fixture([{ id: 'hours', name: 'Weekly hours', type: 'maxHours', hard: true, hours: 30, windowDays: 7 }]);
    work(snapshot, 'vale', '2026-11-30', 'longDay', 'Delivery Suite');
    work(snapshot, 'vale', '2026-12-01', 'longDay', 'Delivery Suite');
    work(snapshot, 'rowan', '2026-12-02', 'longDay', 'Birch Ward');
    work(snapshot, 'rowan', '2026-12-14', 'longDay', 'Delivery Suite');
    work(snapshot, 'rowan', '2026-12-17', 'longDay', 'Delivery Suite');
    const only = { askMode: 'only' as const, askStaffIds: ['rowan'] };
    const first = findSwaps(profile, snapshot, NO_MINIMUM, ask('vale', ['2026-11-30'], only)).plans.find(plan => returnDate(plan) === '2026-12-14')!;
    const second = findSwaps(profile, snapshot, NO_MINIMUM, ask('vale', ['2026-12-01'], only)).plans.find(plan => returnDate(plan) === '2026-12-17')!;
    expect(first.alerts ?? []).toEqual([]);
    expect(second.alerts ?? []).toEqual([]);
    const result = checkSwapsTogether(profile, snapshot, NO_MINIMUM, {
      requesterId: 'vale', leaveDates: ['2026-11-30', '2026-12-01'], leaveType: 'annual', plans: [first, second], labels: ['S1-1', 'S2-1'],
    });
    expect(result.verdict).toBe('Work together, with alerts');
    expect(result.conflicts).toEqual([]);
    expect(result.alerts.length).toBeGreaterThan(0);
    expect(result.alerts.every(line => line.startsWith('Only together: Dr Rowan'))).toBe(true);
  });

  it('a staffing line already in one option stays unmarked when checked together', () => {
    const settings = stage2Settings({ minDoctors: [1, 1, 1, 1, 1, 0, 0], minDoctorsBankHoliday: 0 });
    const { profile, snapshot } = fixture();
    work(snapshot, 'vale', '2026-11-30', 'longDay', 'Delivery Suite');
    work(snapshot, 'vale', '2026-12-03', 'longDay', 'Delivery Suite');
    work(snapshot, 'rowan', '2026-12-08', 'longDay', 'Delivery Suite');
    work(snapshot, 'ellis', '2026-12-10', 'longDay', 'Delivery Suite');
    const first = chainPlan(['vale', long('vale', '2026-11-30')], ['rowan', long('rowan', '2026-12-08')]);
    const second = chainPlan(['vale', long('vale', '2026-12-03')], ['ellis', long('ellis', '2026-12-10')]);
    const result = checkSwapsTogether(profile, snapshot, settings, {
      requesterId: 'vale', leaveDates: ['2026-11-30', '2026-12-03'], leaveType: 'annual', plans: [first, second], labels: ['S1-1', 'S2-1'],
    });
    expect(result.staffing.some(line => line.startsWith('Only together'))).toBe(false);
  });
});

describe('2b. you cannot be given two shifts on one day', () => {
  it('one line naming you once', () => {
    const { profile, snapshot } = fixture();
    work(snapshot, 'vale', '2026-11-30', 'longDay', 'Delivery Suite');
    work(snapshot, 'vale', '2026-12-03', 'longDay', 'Delivery Suite');
    work(snapshot, 'rowan', '2026-12-08', 'longDay', 'Delivery Suite');
    work(snapshot, 'ellis', '2026-12-08', 'longDay', 'Birch Ward');
    const first = chainPlan(['vale', long('vale', '2026-11-30')], ['rowan', long('rowan', '2026-12-08')]);
    const second = chainPlan(['vale', long('vale', '2026-12-03')], ['ellis', long('ellis', '2026-12-08', 'Birch Ward')]);
    const result = checkSwapsTogether(profile, snapshot, NO_MINIMUM, {
      requesterId: 'vale', leaveDates: ['2026-11-30', '2026-12-03'], leaveType: 'annual', plans: [first, second], labels: ['S1-1', 'S2-1'],
    });
    expect(result.verdict).toBe("Can't do all of these");
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]).toMatch(/^Can't do both: you are given .*Tue 8 Dec in S1-1 and .*Tue 8 Dec in S2-1$/);
  });
});

/** Dr Vale needs a Mon 30 Nov long day covered. Dr Ellis could swap, but works a long day that day too. */
function longDayTwoStep(date = '2026-11-30', dayType: SwapUnit['dayType'] = 'weekday', returns = ['2026-12-08'], mossLong = '2026-12-09') {
  const { profile, snapshot } = fixture();
  work(snapshot, 'vale', date, 'longDay', 'Delivery Suite');
  work(snapshot, 'ellis', date, 'longDay', 'Birch Ward');
  for (const day of returns) work(snapshot, 'ellis', day, 'longDay', 'Delivery Suite');
  work(snapshot, 'moss', mossLong, 'longDay', 'Birch Ward');
  work(snapshot, 'ellis', mossLong, 'dayJob', 'Fern Clinic');
  work(snapshot, 'vale', '2026-12-21', 'longDay', 'Delivery Suite');
  for (const id of ['rowan', 'hart']) work(snapshot, id, date, 'dayJob', 'Fern Clinic');
  void dayType;
  return { profile, snapshot };
}

/** Dr Vale has four nights from Mon 30 Nov. Dr Ellis has four nights from Mon 14 Dec but works a long day on Tue 1 Dec. */
function nightTwoStep() {
  const { profile, snapshot } = fixture();
  for (const date of ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03']) work(snapshot, 'vale', date, 'night', 'Delivery Suite');
  for (const date of ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17']) work(snapshot, 'ellis', date, 'night', 'Delivery Suite');
  work(snapshot, 'ellis', '2026-12-01', 'longDay', 'Birch Ward');
  work(snapshot, 'moss', '2026-12-09', 'longDay', 'Birch Ward');
  work(snapshot, 'vale', '2026-12-21', 'longDay', 'Delivery Suite');
  return { profile, snapshot };
}
const nightLeave = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03'];

describe('4 and lead finding 5. two-step plans', () => {
  it('long day: comes after the normal options, a third colleague covers and the requester pays them back', () => {
    const { profile, snapshot } = longDayTwoStep();
    const result = findSwaps(profile, snapshot, NO_MINIMUM, ask('vale', ['2026-11-30'], { includeTwoStepPlans: true }));
    expect(result.plans.every(plan => !plan.twoStep)).toBe(true);
    const plan = result.twoStepPlans?.find(item => firstLink(item).staffId === 'ellis');
    expect(plan).toBeDefined();
    expect(plan!.twoStep).toBe(true);
    expect(plan!.firstStep).toEqual([expect.objectContaining({ fromStaffId: 'ellis', toStaffId: 'moss', date: '2026-11-30' })]);
    expect(plan!.payBackShifts).toEqual(expect.arrayContaining([expect.objectContaining({ fromStaffId: 'moss', toStaffId: 'vale', date: '2026-12-09' })]));
    expect(result.ruledOut.some(item => item.staffId === 'ellis')).toBe(false);
  });

  it('weekend long day: also gets a two-step plan', () => {
    const { profile, snapshot } = longDayTwoStep('2026-12-05', 'weekend', ['2026-12-12'], '2026-12-19');
    const result = findSwaps(profile, snapshot, NO_MINIMUM, ask('vale', ['2026-12-05'], { includeTwoStepPlans: true }));
    const plan = result.twoStepPlans?.find(item => firstLink(item).staffId === 'ellis');
    expect(plan?.firstStep).toEqual([expect.objectContaining({ fromStaffId: 'ellis', toStaffId: 'moss', date: '2026-12-05' })]);
  });

  it('night block: a third colleague covers the colleague\'s long day on a night date', () => {
    const { profile, snapshot } = nightTwoStep();
    const result = findSwaps(profile, snapshot, NO_MINIMUM, ask('vale', nightLeave, { includeTwoStepPlans: true }));
    console.log(JSON.stringify({ruled: result.ruledOut.filter(item => item.staffId === 'ellis'), two: result.twoStepPlans?.length, plans: result.plans.length}));
    const plan = result.twoStepPlans?.find(item => firstLink(item).staffId === 'ellis');
    expect(plan).toBeDefined();
    expect(plan!.chains[0]!.links[0]!.gives.kind).toBe('nightBlock');
    expect(plan!.firstStep).toEqual([expect.objectContaining({ fromStaffId: 'ellis', toStaffId: 'moss', date: '2026-12-01' })]);
    expect(plan!.payBackShifts).toEqual(expect.arrayContaining([expect.objectContaining({ fromStaffId: 'moss', toStaffId: 'vale', date: '2026-12-09' })]));
  });

  it('night block: a day job on a night date stays in the normal plan, with no extra two-step copy', () => {
    const { profile, snapshot } = nightTwoStep();
    work(snapshot, 'ellis', '2026-12-01', 'dayJob', 'Fern Clinic');
    const result = findSwaps(profile, snapshot, NO_MINIMUM, ask('vale', nightLeave, { includeTwoStepPlans: true }));
    expect(result.plans.find(item => firstLink(item).staffId === 'ellis')?.leaveRequests).toEqual([{ date: '2026-12-01', activity: 'Fern Clinic' }]);
    expect((result.twoStepPlans ?? []).filter(item => firstLink(item).staffId === 'ellis')).toEqual([]);
  });

  it('night block: a two-step plan moves the colleague\'s day job on the rest day after the block, with no pay-back for it', () => {
    const { profile, snapshot } = nightTwoStep();
    off(snapshot, 'ellis', '2026-12-01');
    work(snapshot, 'ellis', '2026-12-04', 'dayJob', 'Fern Clinic');
    const result = findSwaps(profile, snapshot, NO_MINIMUM, ask('vale', [...nightLeave, '2026-12-04'], { includeTwoStepPlans: true }));
    expect(result.plans.some(item => firstLink(item).staffId === 'ellis')).toBe(false);
    const plan = result.twoStepPlans?.find(item => firstLink(item).staffId === 'ellis');
    expect(plan?.chains[0]?.links[0]?.gives.kind).toBe('nightBlock');
    expect(plan?.firstStep).toEqual([expect.objectContaining({ fromStaffId: 'ellis', toStaffId: 'rowan', date: '2026-12-04', activity: 'Fern Clinic', kind: 'dayJob' })]);
    expect((plan?.payBackShifts ?? []).filter(move => move.fromStaffId === 'rowan' || move.toStaffId === 'rowan')).toEqual([]);
    expect(twoStepLines(plan!, 'vale', name)).toContain('First: Dr Rowan covers Dr Ellis\'s Fern Clinic on Fri 4 Dec');
  });

  it('never has the requester cover on their own leave or cannot-work dates', () => {
    for (const { profile, snapshot, request } of [
      { ...longDayTwoStep(), request: ask('vale', ['2026-11-30'], { includeTwoStepPlans: true, cantWorkDates: ['2026-12-09'] }) },
      { ...nightTwoStep(), request: ask('vale', nightLeave, { includeTwoStepPlans: true }) },
    ]) {
      const result = findSwaps(profile, snapshot, NO_MINIMUM, request);
      const blocked = new Set([...request.leaveDates, ...(request.cantWorkDates ?? [])]);
      for (const plan of result.twoStepPlans ?? []) {
        for (const move of [...(plan.firstStep ?? []), ...(plan.payBackShifts ?? []), ...(plan.movedShifts ?? [])]) {
          if (move.toStaffId === 'vale') expect(blocked.has(move.date), move.date).toBe(false);
        }
      }
    }
  });

  it('no two-step plan when the colleague is also on leave, or not on the rota, on a night date', () => {
    for (const status of ['leave', 'blank'] as const) {
      const { profile, snapshot } = nightTwoStep();
      snapshot.days.ellis!['2026-12-02'] = { status, ...(status === 'leave' ? { activity: 'Annual leave' } : {}) };
      const result = findSwaps(profile, snapshot, NO_MINIMUM, ask('vale', nightLeave, { includeTwoStepPlans: true }));
      expect((result.twoStepPlans ?? []).filter(plan => firstLink(plan).staffId === 'ellis'), status).toEqual([]);
    }
  });

  it('no two-step plan when nobody can cover the colleague\'s long day', () => {
    const { profile, snapshot } = longDayTwoStep();
    work(snapshot, 'moss', '2026-11-30', 'dayJob', 'Fern Clinic');
    const result = findSwaps(profile, snapshot, NO_MINIMUM, ask('vale', ['2026-11-30'], { includeTwoStepPlans: true }));
    expect(result.twoStepPlans ?? []).toEqual([]);
  });
});

describe('6. normal one-step plans are unchanged by the two-step pass', () => {
  it.each([
    ['long day', () => ({ ...longDayTwoStep(), request: ask('vale', ['2026-11-30']) })],
    ['weekend long day', () => ({ ...longDayTwoStep('2026-12-05', 'weekend', ['2026-12-12'], '2026-12-19'), request: ask('vale', ['2026-12-05']) })],
    ['night block', () => ({ ...nightTwoStep(), request: ask('vale', nightLeave) })],
  ])('%s', (_label, make) => {
    const { profile, snapshot, request } = make();
    const without = findSwaps(profile, snapshot, NO_MINIMUM, request);
    const withTwo = findSwaps(profile, snapshot, NO_MINIMUM, { ...request, includeTwoStepPlans: true });
    expect(withTwo.plans).toEqual(without.plans);
    expect(withTwo.clashes).toEqual(without.clashes);
    expect(withTwo.leaveWarnings).toEqual(without.leaveWarnings);
    expect(without.twoStepPlans ?? []).toEqual([]);
  });
});

describe('7. same-day swaps', () => {
  function sameDay() {
    const { profile, snapshot } = fixture();
    work(snapshot, 'vale', '2026-11-30', 'longDay', 'Delivery Suite');
    work(snapshot, 'rowan', '2026-11-30', 'dayJob', 'Fern Clinic');
    snapshot.days.rowan!['2026-11-30']!.sessions = ['am', 'pm'];
    work(snapshot, 'rowan', '2026-12-08', 'longDay', 'Delivery Suite');
    return { profile, snapshot };
  }
  it('lists the day job as the requester\'s leave request with the new explanation', () => {
    const { profile, snapshot } = sameDay();
    const result = findSwaps(profile, snapshot, NO_MINIMUM, ask('vale', ['2026-11-30']));
    const plan = result.plans.find(item => item.chains.some(chain => chain.sameDay))!;
    expect(plan).toBeDefined();
    expect(plan.leaveRequests).toEqual([{ date: '2026-11-30', activity: 'Fern Clinic' }]);
    expect(SAME_DAY_EXPLANATION).toBe('Same-day swap: they work your long day, leaving one day job without a doctor; you request it as leave, or the coordinator releases it');
    const html = (leaveType: 'annual' | 'study') => renderToStaticMarkup(createElement(SwapOptionDetail, {
      plan, index: 0, staff: profile.staff, requesterId: 'vale', snapshot, settings: NO_MINIMUM, profile, leaveDates: ['2026-11-30'], leaveType, decline: () => {}, findLongDay: () => {},
    }));
    expect(html('study')).toContain('Request as study leave');
    expect(html('study')).not.toContain('Request as annual leave');
    expect(html('annual')).toContain('Request as annual leave');
    expect(html('annual')).toContain(SAME_DAY_EXPLANATION);
    expect(html('annual')).not.toMatch(/Dr Rowan[^<.]*request[^<.]*leave/i);
  });
});

function pageResult(): { result: SwapResult; profile: Profile; snapshot: ReturnType<typeof fixture>['snapshot'] } {
  const { profile, snapshot } = longDayTwoStep();
  work(snapshot, 'hart', '2026-12-10', 'longDay', 'Delivery Suite');
  work(snapshot, 'ellis', '2026-12-10', 'dayJob', 'Fern Clinic');
  snapshot.days.hart!['2026-11-30'] = { status: 'zero', activity: 'Zero Day', sessions: ['am'] };
  return { result: findSwaps(profile, snapshot, NO_MINIMUM, ask('vale', ['2026-11-30'], { includeTwoStepPlans: true })), profile, snapshot };
}

describe('8 and lead finding 4. two steps are shown in order everywhere', () => {
  it('lines start with who covers the colleague\'s shift, then who takes yours', () => {
    const { result } = pageResult();
    const plan = result.twoStepPlans!.find(item => firstLink(item).staffId === 'ellis')!;
    const lines = twoStepLines(plan, 'vale', name);
    expect(lines[0]).toMatch(/^First: Dr (Hart|Moss) covers Dr Ellis's Birch Ward long day on Mon 30 Nov$/);
    expect(lines[1]).toMatch(/^Then: /);
    expect(lines[1]).toContain('Dr Ellis');
    expect(lines.findIndex(line => line.startsWith('First:'))).toBeLessThan(lines.findIndex(line => line.startsWith('Then:')));
    expect(optionKind(plan)).toBe('Two steps');
    expect(lines.join(' ')).not.toMatch(/\b(he|she|his|her)\b/i);
  });

  it('page: the Two steps section follows the normal options, in order, and never says "Straight swap"', () => {
    const { result, profile, snapshot } = pageResult();
    expect(result.plans.length).toBeGreaterThan(0);
    const html = renderToStaticMarkup(createElement(Results, {
      result, staff: profile.staff, requesterId: 'vale', snapshot, settings: NO_MINIMUM, profile, leaveDates: ['2026-11-30'],
      decline: () => {}, findLongDay: () => {}, onAddToCheck: () => {}, loadMore: () => {}, loading: false, go: () => {}, hasChosenPeople: false, changeAnswers: () => {},
    }));
    const section = html.slice(html.indexOf('aria-label="Two steps"'));
    expect(html.indexOf('aria-label="Two steps"')).toBeGreaterThan(html.indexOf('Option 1'));
    expect(section).toContain('Option T1 · Two steps');
    expect(section.indexOf('First: ')).toBeGreaterThan(-1);
    expect(section.indexOf('First: ')).toBeLessThan(section.indexOf('Then: '));
    const card = section.slice(0, section.indexOf('</article>'));
    expect(card).not.toMatch(/Straight swap|Direct swap/);
    expect(card).toContain('Add to check');
  });

  it('page: two-step options still show when there are no one-step options', () => {
    const { profile, snapshot } = nightTwoStep();
    const result = findSwaps(profile, snapshot, NO_MINIMUM, ask('vale', nightLeave, { includeTwoStepPlans: true }));
    expect(result.plans).toEqual([]);
    expect(result.twoStepPlans?.length).toBeGreaterThan(0);
    const html = renderToStaticMarkup(createElement(Results, {
      result, staff: profile.staff, requesterId: 'vale', snapshot, settings: NO_MINIMUM, profile, leaveDates: nightLeave,
      decline: () => {}, findLongDay: () => {}, onAddToCheck: () => {}, loadMore: () => {}, loading: false, go: () => {}, hasChosenPeople: false, changeAnswers: () => {},
    }));
    expect(html).not.toContain('No swap options found');
    expect(html).toContain('No one-step options found');
    expect(html).toContain('Option T1 · Two steps');
    expect(html).toContain('First: Dr Moss covers Dr Ellis&#x27;s Birch Ward long day on Tue 1 Dec');
    expect(html).toContain('Then: Dr Ellis takes your Delivery Suite nights on Mon 30 Nov to Thu 3 Dec');
  });

  it('share text: a Two steps section with First before Then', () => {
    const { result } = pageResult();
    const text = shareText(makeShareContent({
      plans: result.plans, twoStepPlans: result.twoStepPlans, filter: 'all', requesterId: 'vale', requesterName: 'Dr Vale', nameFor: name,
      covered: [{ dates: ['2026-11-30'], activity: 'Delivery Suite', kind: 'longDay' }], existingShortages: [], limit: 'all',
    }));
    const at = text.indexOf('*Two steps*');
    expect(at).toBeGreaterThan(-1);
    const part = text.slice(at);
    expect(part).toContain('*T1.');
    expect(part.indexOf('First: ')).toBeLessThan(part.indexOf('Then: '));
    expect(part).not.toContain('Straight swap');
  });

  it('check-together list: one row per option with Remove, and Check together needs two', () => {
    const one = renderToStaticMarkup(createElement(CheckTogetherList, { items: [{ id: 'S1-1', label: 'S1-1 · Mon 30 Nov · option 1' }], onRemove: () => {}, onCheck: () => {} }));
    expect(one).toContain('Remove');
    expect(one).toMatch(/<button[^>]*disabled[^>]*>Check together/);
    const two = renderToStaticMarkup(createElement(CheckTogetherList, {
      items: [{ id: 'S1-1', label: 'S1-1 · Mon 30 Nov · option 1' }, { id: 'S2-T1', label: 'S2-T1 · Thu 3 Dec · option 1' }], onRemove: () => {}, onCheck: () => {},
      result: { verdict: "Can't do all of these", conflicts: ["Can't do both: S1-1 and S2-T1 both move your Delivery Suite long day on Mon 30 Nov"], strain: [], alerts: [], staffing: [] },
    }));
    expect(two.match(/swap-check-item/g)).toHaveLength(2);
    expect(two).not.toMatch(/<button[^>]*disabled[^>]*>Check together/);
    expect(two).toContain('role="status"');
    expect(two).toContain('S1-1 and S2-T1 both move your Delivery Suite long day on Mon 30 Nov');
  });
});
