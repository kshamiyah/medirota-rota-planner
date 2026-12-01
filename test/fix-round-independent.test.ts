/**
 * Independent tester checks for the fix round from real-rota chat testing and the
 * day-by-day strain score and short headlines before it. All data is invented here.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { addDays, dateRange, weekday } from '../src/engine/calendar';
import { findSwaps, type RotaSnapshot, type SnapshotDay, type SwapPlan, type SwapRequest, type SwapSettings, type SwapUnit } from '../src/engine/swaps';
import { summariseSwapStrainChanges, swapStrainScore } from '../src/engine/strain';
import { bestLocumDates, checkLocumDate } from '../src/engine/locum';
import { optionHeadline } from '../src/app/swapResultsView';
import { displayRuledOutReason } from '../src/app/swapsView';
import { analyseLeaveCheck } from '../src/app/leaveCheck';
import { defaultSessionsSettings } from '../src/app/sessions';
import { Results } from '../src/app/pages/FindSwaps';
import type { Profile } from '../src/engine/types';

const MONDAY = '2026-11-02';
const NAMES: Record<string, string> = { rowan: 'Dr Rowan', ellis: 'Dr Ellis', hart: 'Dr Hart', moss: 'Dr Moss', vale: 'Dr Vale' };
const IDS = Object.keys(NAMES);
const PLACE = 'Birch ward';
const nameFor = (id: string) => NAMES[id] ?? id;
const SETTINGS: SwapSettings = { weekendDayActivities: [], hoursTolerance: 1, maxChain: 3, minDoctors: [0, 0, 0, 0, 0, 0, 0], minDoctorsBankHoliday: 0, bankHolidays: [], regularDaysOff: {}, excluded: [] };
const LONG: SnapshotDay = { status: 'longDay', activity: PLACE, sessions: ['am', 'pm', 'eve'] };
const NIGHT: SnapshotDay = { status: 'night', activity: 'Night', sessions: ['night'] };
const ZERO: SnapshotDay = { status: 'zero', activity: 'Zero Day', sessions: ['am'] };

function profile(): Profile {
  return {
    name: 'Invented department',
    shiftTypes: [{ id: 'nt', name: 'Night', start: '20:00', end: '08:30' }, { id: 'ld', name: 'Long day', start: '08:00', end: '20:30' }, { id: 'dj', name: 'Day job', start: '08:00', end: '17:30' }],
    roles: [{ id: 'birch', name: PLACE }], groups: [], staff: IDS.map(id => ({ id, name: NAMES[id]!, groupIds: [], fte: 1 })), demands: [], rules: [], fairness: [],
  };
}
/** Six imported weeks from Mon 2 Nov, everyone on zero days unless set. */
function rota(): RotaSnapshot {
  const snapshot: RotaSnapshot = { days: {}, importedAt: {} };
  for (let w = 0; w < 6; w++) snapshot.importedAt[addDays(MONDAY, w * 7)] = '2026-11-01T09:00:00.000Z';
  for (const id of IDS) {
    snapshot.days[id] = {};
    for (const date of dateRange(MONDAY, addDays(MONDAY, 41))) snapshot.days[id]![date] = { ...ZERO };
  }
  return snapshot;
}
const set = (snapshot: RotaSnapshot, id: string, dates: string[], day: SnapshotDay) => { for (const date of dates) snapshot.days[id]![date] = { ...day }; };
const ask = (leaveDates: string[], patch: Partial<SwapRequest> = {}): SwapRequest => ({ staffId: 'rowan', leaveDates, leaveType: 'annual', today: '2026-10-30', ...patch });
const allPlans = (result: ReturnType<typeof findSwaps>) => [...result.plans, ...(result.twoStepPlans ?? [])];
/** Every person and date that a plan hands a shift to. */
function receipts(plan: SwapPlan) {
  const list: { staffId: string; date: string }[] = [];
  for (const chain of plan.chains) chain.links.forEach((link, index) => { for (const date of link.gives.dates) list.push({ staffId: chain.links[(index + 1) % chain.links.length]!.staffId, date }); });
  for (const move of [...(plan.movedShifts ?? []), ...(plan.payBackShifts ?? []), ...(plan.firstStep ?? [])]) list.push({ staffId: move.toStaffId, date: move.date });
  return list;
}
function planDates(plan: SwapPlan) {
  return [...plan.chains.flatMap(chain => chain.links.flatMap(link => link.gives.dates)), ...(plan.movedShifts ?? []).map(move => move.date), ...(plan.payBackShifts ?? []).map(move => move.date), ...(plan.firstStep ?? []).map(move => move.date)];
}
const unit = (staffId: string, dates: string[], kind: SwapUnit['kind'] = 'longDay'): SwapUnit => ({ kind, staffId, activity: PLACE, dates, dayType: 'weekday', hours: 12.5 });

describe('No-rota days are never used for moves or pay-back', () => {
  it('gives an in-post blank bank holiday as cover and keeps normal blanks off the rota', () => {
    for (const bankHoliday of [false, true]) {
      const snapshot = rota();
      const clash = '2026-11-16';
      set(snapshot, 'rowan', [clash], LONG);
      set(snapshot, 'ellis', [clash], { status: 'blank' });
      set(snapshot, 'ellis', ['2026-11-20'], LONG);
      set(snapshot, 'hart', [clash], { status: 'blank' });
      set(snapshot, 'hart', ['2026-11-19'], LONG);
      const settings = { ...SETTINGS, bankHolidays: bankHoliday ? [clash] : [] };
      const result = findSwaps(profile(), snapshot, settings, ask([clash]));
      for (const plan of allPlans(result)) for (const item of receipts(plan)) {
        const day = snapshot.days[item.staffId]?.[item.date];
        expect(day && (day.status !== 'blank' || (bankHoliday && item.date === clash)), `${item.staffId} ${item.date}`).toBe(true);
      }
      if (!bankHoliday) expect(result.ruledOut.find(item => item.staffId === 'ellis')).toMatchObject({ group: 'notOnRota', reason: `Not on the rota then on ${clash}` });
    }
  });

  it('never pays back a long day onto a day the requester has no rota information for', () => {
    const snapshot = rota();
    const clash = '2026-11-16';
    set(snapshot, 'rowan', [clash], LONG);
    // Dr Ellis can cover, but their only long day falls on Dr Rowan's blank day.
    set(snapshot, 'ellis', ['2026-11-24'], LONG);
    set(snapshot, 'rowan', ['2026-11-24'], { status: 'blank' });
    const result = findSwaps(profile(), snapshot, { ...SETTINGS, maxChain: 2 }, ask([clash]));
    for (const plan of allPlans(result)) for (const item of receipts(plan)) expect(snapshot.days[item.staffId]?.[item.date]?.status, `${item.staffId} ${item.date}`).not.toBe('blank');
    expect(result.plans.some(plan => plan.chains.some(chain => chain.links[1]?.staffId === 'ellis'))).toBe(false);
  });
});

describe('No moves dated today or earlier', () => {
  it('a long day today is sorted out by hand, not searched, and the leave check agrees', () => {
    const snapshot = rota();
    const today = '2026-11-16';
    set(snapshot, 'rowan', [today], LONG);
    set(snapshot, 'ellis', ['2026-11-20'], LONG);
    const result = findSwaps(profile(), snapshot, SETTINGS, ask([today], { today }));
    expect(result.clashes).toEqual([]);
    expect(allPlans(result)).toEqual([]);
    expect(result.sortByHand).toEqual([{ date: today, activity: PLACE }]);
    const check = analyseLeaveCheck(profile(), snapshot, SETTINGS, profile().staff, defaultSessionsSettings(profile()), 'rowan', [today], false, today)!;
    expect(check.days.map(row => row.outcome)).toEqual(['Sort out by hand']);
    expect(check.cost).toContain('1 shift today to sort out by hand');
    expect(check.cost).not.toContain('part shift');
  });

  it('a night block that starts today is sorted out by hand on every night, not searched', () => {
    const snapshot = rota();
    const today = '2026-11-16';
    const nights = dateRange(today, '2026-11-18');
    set(snapshot, 'rowan', nights, NIGHT);
    set(snapshot, 'ellis', dateRange('2026-11-23', '2026-11-25'), NIGHT);
    const result = findSwaps(profile(), snapshot, SETTINGS, ask(nights, { today }));
    expect(result.clashes).toEqual([]);
    expect(result.sortByHand.map(item => item.date)).toEqual(nights);
  });

  it('a night block that starts tomorrow is still searched', () => {
    const snapshot = rota();
    const today = '2026-11-15';
    const nights = dateRange('2026-11-16', '2026-11-18');
    set(snapshot, 'rowan', nights, NIGHT);
    set(snapshot, 'ellis', dateRange('2026-11-23', '2026-11-25'), NIGHT);
    const result = findSwaps(profile(), snapshot, SETTINGS, ask(nights, { today }));
    expect(result.clashes.map(item => item.dates)).toEqual([nights]);
    expect(result.sortByHand).toEqual([]);
  });

  it('never uses a pay-back or a colleague shift dated today, and every plan date is after today', () => {
    const snapshot = rota();
    const today = '2026-11-16';
    const clash = '2026-11-18';
    set(snapshot, 'rowan', [clash], LONG);
    // Dr Ellis's only long days are today and the day after the clash.
    set(snapshot, 'ellis', [today], LONG);
    set(snapshot, 'hart', [today], LONG);
    set(snapshot, 'hart', ['2026-11-27'], LONG);
    const result = findSwaps(profile(), snapshot, SETTINGS, ask([clash], { today, includeTwoStepPlans: true }));
    expect(allPlans(result).length).toBeGreaterThan(0);
    for (const plan of allPlans(result)) expect(planDates(plan).every(date => date > today), JSON.stringify(planDates(plan))).toBe(true);
    for (const plan of allPlans(result)) expect((plan.payBackShifts ?? []).some(move => move.date === today)).toBe(false);
  });

  it('the page names today\'s shifts as "Sort these by hand", not part shifts', () => {
    const snapshot = rota();
    const today = '2026-11-16';
    set(snapshot, 'rowan', [today], LONG);
    const result = findSwaps(profile(), snapshot, SETTINGS, ask([today], { today }));
    const html = renderToStaticMarkup(createElement(Results, { result, staff: profile().staff, requesterId: 'rowan', snapshot, settings: SETTINGS, profile: profile(), leaveType: 'annual' } as unknown as Parameters<typeof Results>[0]));
    expect(html).toContain('Sort these by hand');
    expect(html).not.toContain('Sort these part shifts by hand');
  });
});

describe('Ruled-out reasons name the right day', () => {
  /** Dr Ellis is on leave on the clash; Dr Hart is off and tried in a longer chain through Dr Ellis that fails on Dr Rowan's day job. */
  function leaveAndChain() {
    const snapshot = rota();
    const clash = '2026-11-17';
    set(snapshot, 'rowan', [clash], LONG);
    set(snapshot, 'ellis', [clash], { status: 'leave', activity: 'Annual leave' });
    set(snapshot, 'hart', ['2026-11-19'], LONG);
    set(snapshot, 'ellis', ['2026-11-21'], LONG);
    set(snapshot, 'rowan', ['2026-11-19', '2026-11-21'], { status: 'dayJob', activity: 'Clinic', sessions: ['am'] });
    return { snapshot, clash, result: findSwaps(profile(), snapshot, SETTINGS, ask([clash])) };
  }

  it('a colleague on leave on the requested date is listed as on leave, never as a chain failure', () => {
    const { result, clash } = leaveAndChain();
    expect(result.ruledOut.find(item => item.staffId === 'ellis')).toMatchObject({ group: 'leave', reason: `On leave on ${clash}` });
  });

  it('a chain failure does not claim the colleague is busy on the requested date, and the shown text has no stray full stop', () => {
    const { result, clash } = leaveAndChain();
    const hart = result.ruledOut.find(item => item.staffId === 'hart')!;
    expect(hart.reason).not.toMatch(new RegExp(`\\. on ${clash}`));
    expect(hart.reason).toContain(`(your shift on ${clash})`);
    const shown = displayRuledOutReason(hart.reason);
    expect(shown).not.toMatch(/\.\s*(on|\()/);
    expect(shown).toContain('(your shift on Tue 17 Nov)');
  });

  it('every ruled-out reason shown on the page has no staff id or ". on"', () => {
    const { result } = leaveAndChain();
    expect(result.ruledOut.length).toBeGreaterThan(0);
    for (const item of result.ruledOut) {
      const shown = displayRuledOutReason(item.reason);
      expect(shown).not.toMatch(/\. on /);
      for (const id of IDS) expect(shown).not.toMatch(new RegExp(`\\b${id}\\b`));
    }
  });
});

describe('Headlines', () => {
  const plan = (chains: SwapPlan['chains'], extra: Partial<SwapPlan> = {}): SwapPlan => ({ chains, people: 2, shiftsMoved: chains.length * 2, cleared: [], remaining: [], warnings: [], ...extra });
  const direct = (date: string, colleague: string, back: string) => ({ links: [{ staffId: 'rowan', gives: unit('rowan', [date]) }, { staffId: colleague, gives: unit(colleague, [back]) }], payDifferent: false });

  it('one colleague, one day: "covers you"', () => {
    expect(optionHeadline(plan([direct('2026-12-01', 'ellis', '2026-12-10')]), 'rowan', nameFor)).toBe("Dr Ellis covers you. You give back Dr Ellis's long day on Thu 10 Dec.");
  });

  it('two colleagues each covering one day say which day each covers', () => {
    const headline = optionHeadline(plan([direct('2026-12-01', 'ellis', '2026-12-10'), direct('2026-12-02', 'hart', '2026-12-11')]), 'rowan', nameFor);
    expect(headline).toContain('Dr Ellis covers your long day on Tue 1 Dec');
    expect(headline).toContain('Dr Hart covers your long day on Wed 2 Dec');
    expect(headline).not.toMatch(/covers you[,.]/);
  });

  it('the short form counts one more shift in the singular', () => {
    const headline = optionHeadline(plan([direct('2026-12-01', 'ellis', '2026-12-10'), direct('2026-12-02', 'hart', '2026-12-11')]), 'rowan', nameFor);
    expect(headline).not.toMatch(/\b1 more shifts\b/);
    if (/more shift/.test(headline)) expect(headline).toMatch(/and 1 more shift\./);
  });

  it('one colleague covering several days names the days once', () => {
    const chain = { links: [{ staffId: 'rowan', gives: unit('rowan', ['2026-12-05', '2026-12-06', '2026-12-07'], 'nightBlock') }, { staffId: 'ellis', gives: unit('ellis', ['2026-12-12', '2026-12-13', '2026-12-14'], 'nightBlock') }], payDifferent: false };
    const headline = optionHeadline(plan([chain]), 'rowan', nameFor);
    expect(headline.match(/Dr Ellis covers/g)).toHaveLength(1);
    expect(headline).toContain('Dr Ellis covers your nights Sat 5 to Mon 7 Dec');
  });
});

describe('Strain score day by day', () => {
  const change = (staffId: string, before: 'Fine' | 'Tired' | 'Very tired', after: 'Fine' | 'Tired' | 'Very tired', iso: string, reason: string) =>
    ({ staffId, before, after, date: new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }), dateOrder: iso, reason });

  it('one colleague more tired on several days counts as one person, with no "and 1 other"', () => {
    const score = summariseSwapStrainChanges(profile(), [change('ellis', 'Fine', 'Tired', '2026-11-26', 'busy run of shifts'), change('ellis', 'Tired', 'Very tired', '2026-11-27', '5th working day in a row'), change('ellis', 'Fine', 'Very tired', '2026-11-28', 'still tired from the last few days')], [], 0, 'rowan');
    expect(score.score).toBe('High');
    expect(score.line).toContain('Dr Ellis');
    expect(score.line).not.toMatch(/and \d+ others?/);
  });

  it('two people more tired give "and 1 other", naming the earliest worst day', () => {
    const score = summariseSwapStrainChanges(profile(), [change('hart', 'Fine', 'Very tired', '2026-12-03', '5th working day in a row'), change('ellis', 'Fine', 'Very tired', '2026-11-27', '5th working day in a row'), change('ellis', 'Fine', 'Tired', '2026-11-28', 'busy run of shifts')], [], 0, 'rowan');
    expect(score.line).toMatch(/^Strain: 🔴 High\. Dr Ellis would be very tired on Fri 27 Nov/);
    expect(score.line).toMatch(/, and 1 other would be more tired\.$/);
  });

  it('a day going from Fine to Tired gives Medium even when nobody reaches Very tired', () => {
    expect(summariseSwapStrainChanges(profile(), [change('ellis', 'Fine', 'Tired', '2026-11-26', 'busy run of shifts')], [], 0, 'rowan').score).toBe('Medium');
  });

  it('a day-by-day check catches a later day getting worse even when the moved day itself does not', () => {
    const snapshot = rota();
    const swap = { chains: [{ links: [{ staffId: 'rowan', gives: unit('rowan', ['2026-11-20']) }, { staffId: 'ellis', gives: unit('ellis', ['2026-12-04']) }], payDifferent: false }] };
    set(snapshot, 'rowan', ['2026-11-20'], LONG);
    set(snapshot, 'ellis', ['2026-12-04'], LONG);
    set(snapshot, 'ellis', dateRange('2026-11-21', '2026-11-24'), LONG);
    const score = swapStrainScore(profile(), snapshot, swap, [], 'rowan');
    expect(score.score).not.toBe('Low');
    expect(score.line).toContain('You would be');
  });
});

describe('Locum checker', () => {
  it('a normal day job is checked as leave first and remains left out of ranges', () => {
    const snapshot = rota();
    const date = '2026-11-18';
    set(snapshot, 'rowan', [date], { status: 'dayJob', activity: 'Elm clinic', sessions: ['am', 'pm'] });
    const p = profile();
    const result = checkLocumDate(p, snapshot, SETTINGS, 'rowan', date, p.shiftTypes[1]!);
    expect(result.free).toBe(true);
    expect(result.leaveFirst).toEqual({ date, activity: 'Elm clinic' });
    expect(result.verdict).not.toMatch(/^Not free/);
    expect(result.warnings.some(warning => warning.startsWith('Two shifts at once'))).toBe(false);
    expect(bestLocumDates(p, snapshot, SETTINGS, 'rowan', date, date, p.shiftTypes[1]!)).toEqual([]);
  });

  it('a night that runs into the morning makes a day locum that morning not free', () => {
    const snapshot = rota();
    set(snapshot, 'rowan', ['2026-11-17'], NIGHT);
    const p = profile();
    expect(checkLocumDate(p, snapshot, SETTINGS, 'rowan', '2026-11-18', p.shiftTypes[2]!).verdict).toMatch(/^Not free: you're working Night on Tue 17 Nov \(use Find swaps to clear it first\)$/);
  });

  it('a free bank holiday is flagged and a zero day is free', () => {
    const snapshot = rota();
    const holiday = '2026-11-23';
    const p = profile();
    const result = checkLocumDate(p, snapshot, { ...SETTINGS, bankHolidays: [holiday] }, 'rowan', holiday, p.shiftTypes[1]!);
    expect(result).toMatchObject({ free: true, bankHoliday: true });
    expect(result.verdict.startsWith('Not free')).toBe(false);
  });
});

describe('Weekday helper sanity', () => {
  it('the fixture dates fall on the weekdays the tests assume', () => {
    expect(weekday('2026-11-16')).toBe(0);
    expect(weekday('2026-11-23')).toBe(0);
  });
});
