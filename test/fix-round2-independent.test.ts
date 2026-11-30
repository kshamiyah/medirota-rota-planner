/**
 * Independent tester checks for fix round 2 from hard chat testing (points B1 to B7 and C8 to C12
 * on the engine and page side). All data is invented here; made-up names and places only.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { addDays, dateRange } from '../src/engine/calendar';
import { findSwaps, type RotaSnapshot, type SnapshotDay, type SwapPlan, type SwapRequest, type SwapSettings, type SwapUnit } from '../src/engine/swaps';
import { summariseSwapStrainChanges } from '../src/engine/strain';
import { bestLocumDates, checkLocumDate } from '../src/engine/locum';
import { distinctOptionHeadlines, optionBadge, optionChainSentences, optionHeadline, optionStaffing, staffingLine } from '../src/app/swapResultsView';
import { Results, SwapOptionList } from '../src/app/pages/FindSwaps';
import { optionRows } from '../src/app/swapResultsView';
import type { Profile } from '../src/engine/types';

const MONDAY = '2026-11-02';
const NAMES: Record<string, string> = { rowan: 'Dr Rowan', ellis: 'Dr Ellis', hart: 'Dr Hart', moss: 'Dr Moss', vale: 'Dr Vale' };
const IDS = Object.keys(NAMES);
const PLACE = 'Larch ward';
const nameFor = (id: string) => NAMES[id] ?? id;
const SETTINGS: SwapSettings = { weekendDayActivities: [], hoursTolerance: 1, maxChain: 3, minDoctors: [0, 0, 0, 0, 0, 0, 0], minDoctorsBankHoliday: 0, bankHolidays: [], regularDaysOff: {}, excluded: [] };
const LONG: SnapshotDay = { status: 'longDay', activity: PLACE, sessions: ['am', 'pm', 'eve'] };
const NIGHT: SnapshotDay = { status: 'night', activity: 'Night', sessions: ['night'] };
const ZERO: SnapshotDay = { status: 'zero', activity: 'Zero Day', sessions: ['am'] };
const LEAVE: SnapshotDay = { status: 'leave', activity: 'Annual leave' };
const CLINIC: SnapshotDay = { status: 'dayJob', activity: 'Clinic', sessions: ['am', 'pm'] };

function profile(): Profile {
  return {
    name: 'Invented department',
    shiftTypes: [{ id: 'nt', name: 'Night', start: '20:00', end: '08:30' }, { id: 'ld', name: 'Long day', start: '08:00', end: '20:30' }, { id: 'dj', name: 'Day job', start: '08:00', end: '17:30' }],
    roles: [{ id: 'larch', name: PLACE }], groups: [], staff: IDS.map(id => ({ id, name: NAMES[id]!, groupIds: [], fte: 1 })), demands: [], rules: [], fairness: [],
  };
}
/** Ten imported weeks from Mon 2 Nov, everyone on zero days unless set. */
function rota(weeks = 10): RotaSnapshot {
  const snapshot: RotaSnapshot = { days: {}, importedAt: {} };
  for (let w = 0; w < weeks; w++) snapshot.importedAt[addDays(MONDAY, w * 7)] = '2026-11-01T09:00:00.000Z';
  for (const id of IDS) {
    snapshot.days[id] = {};
    for (const date of dateRange(MONDAY, addDays(MONDAY, weeks * 7 - 1))) snapshot.days[id]![date] = { ...ZERO };
  }
  return snapshot;
}
const set = (snapshot: RotaSnapshot, id: string, dates: string[], day: SnapshotDay) => { for (const date of dates) snapshot.days[id]![date] = { ...day }; };
const ask = (leaveDates: string[], patch: Partial<SwapRequest> = {}): SwapRequest => ({ staffId: 'rowan', leaveDates, leaveType: 'annual', today: '2026-10-30', ...patch });
const allPlans = (result: ReturnType<typeof findSwaps>) => [...result.plans, ...(result.twoStepPlans ?? [])];
/** Every person and date a plan hands work to. */
function receipts(plan: SwapPlan) {
  const list: { staffId: string; date: string }[] = [];
  for (const chain of plan.chains) chain.links.forEach((link, index) => {
    if (chain.sameDay && index === 1) return;
    for (const date of link.gives.dates) list.push({ staffId: chain.links[(index + 1) % chain.links.length]!.staffId, date });
  });
  for (const move of [...(plan.movedShifts ?? []), ...(plan.payBackShifts ?? [])]) list.push({ staffId: move.toStaffId, date: move.date });
  return list;
}
const unit = (staffId: string, dates: string[], kind: SwapUnit['kind'] = 'longDay'): SwapUnit => ({ kind, staffId, activity: kind === 'nightBlock' ? 'Night' : PLACE, dates, dayType: 'weekday', hours: 12.5 });
const html = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element).replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ');

describe('B1: no moves onto leave the requester already has', () => {
  const clash = '2026-11-16';
  it('never gives Dr Rowan a return shift on a day already on leave, and still offers the colleague who fits', () => {
    const snapshot = rota();
    set(snapshot, 'rowan', [clash], LONG);
    set(snapshot, 'rowan', ['2026-11-20'], LEAVE);
    set(snapshot, 'ellis', ['2026-11-20'], LONG);
    set(snapshot, 'hart', ['2026-11-19'], LONG);
    const result = findSwaps(profile(), snapshot, SETTINGS, ask([clash], { includeTwoStepPlans: true }));
    for (const plan of allPlans(result)) for (const item of receipts(plan)) {
      if (item.staffId === 'rowan') expect(snapshot.days.rowan![item.date]?.status, item.date).not.toBe('leave');
    }
    expect(result.plans.some(plan => plan.chains.some(chain => chain.links[1]?.staffId === 'hart'))).toBe(true);
    expect(result.plans.some(plan => receipts(plan).some(item => item.staffId === 'rowan' && item.date === '2026-11-20'))).toBe(false);
  });

  it('treats a separate leave entry the same as a Leave day, even when the day itself reads zero', () => {
    const snapshot = rota();
    set(snapshot, 'rowan', [clash], LONG);
    set(snapshot, 'ellis', ['2026-11-20'], LONG);
    snapshot.unavailability = [{ staffId: 'rowan', date: '2026-11-20', kind: 'leave', reason: 'Annual leave' }];
    const result = findSwaps(profile(), snapshot, SETTINGS, ask([clash], { includeTwoStepPlans: true }));
    for (const plan of allPlans(result)) expect(receipts(plan).some(item => item.staffId === 'rowan' && item.date === '2026-11-20')).toBe(false);
  });

  it('never asks Dr Rowan to request a day as leave when that day job already has a leave entry', () => {
    const snapshot = rota();
    set(snapshot, 'rowan', ['2026-11-17'], CLINIC);
    snapshot.unavailability = [{ staffId: 'rowan', date: '2026-11-17', kind: 'leave', reason: 'Annual leave' }];
    const result = findSwaps(profile(), snapshot, SETTINGS, ask(['2026-11-17']));
    expect(result.requestAsLeave).toEqual([]);
  });

  it('a night swap never passes Dr Rowan a rest-day day job on a day already on leave', () => {
    const snapshot = rota();
    const nights = dateRange('2026-11-19', '2026-11-21');
    set(snapshot, 'rowan', nights, NIGHT);
    set(snapshot, 'rowan', ['2026-11-22'], LEAVE);
    set(snapshot, 'ellis', ['2026-11-22'], CLINIC);
    set(snapshot, 'ellis', dateRange('2026-12-03', '2026-12-05'), NIGHT);
    const result = findSwaps(profile(), snapshot, { ...SETTINGS, maxChain: 2 }, ask(nights));
    for (const plan of allPlans(result)) {
      expect((plan.movedShifts ?? []).some(move => move.toStaffId === 'rowan' && move.date === '2026-11-22')).toBe(false);
      expect((plan.leaveRequests ?? []).some(item => item.date === '2026-11-22')).toBe(false);
    }
  });
});

describe('B2: preferred pay-back days rank first but do not filter', () => {
  it('weekend pay-back ranks before an otherwise equal weekday one, and the weekday option is still offered', () => {
    const snapshot = rota();
    const clash = '2026-11-17';
    set(snapshot, 'rowan', [clash], LONG);
    set(snapshot, 'ellis', ['2026-11-19'], LONG);
    set(snapshot, 'hart', ['2026-11-21'], LONG);
    const weekends = findSwaps(profile(), snapshot, { ...SETTINGS, maxChain: 2 }, ask([clash], { returnDayType: 'weekends' }));
    expect(weekends.plans.map(plan => plan.chains[0]!.links[1]!.staffId)).toEqual(['hart', 'ellis']);
    const weekdays = findSwaps(profile(), snapshot, { ...SETTINGS, maxChain: 2 }, ask([clash], { returnDayType: 'weekdays' }));
    expect(weekdays.plans.map(plan => plan.chains[0]!.links[1]!.staffId)).toEqual(['ellis', 'hart']);
  });

  it('the results page says the pay-back days are preferred, not required', () => {
    const snapshot = rota();
    set(snapshot, 'rowan', ['2026-11-17'], LONG);
    set(snapshot, 'ellis', ['2026-11-19'], LONG);
    const settings = { ...SETTINGS, returnDayType: 'weekends' as const };
    const result = findSwaps(profile(), snapshot, settings, ask(['2026-11-17'], { returnDayType: 'weekends' }));
    const text = html(createElement(Results, { result, staff: profile().staff, requesterId: 'rowan', snapshot, settings, profile: profile(), leaveDates: ['2026-11-17'], leaveType: 'annual', decline: () => undefined, findLongDay: () => undefined, loadMore: () => undefined, loading: false, go: () => undefined, hasChosenPeople: false, changeAnswers: () => undefined } as unknown as Parameters<typeof Results>[0]));
    expect(text).toContain('Options with no alerts come first; within each group, weekend pay-backs come first.');
  });

  it('the strain order on the page does not push preferred pay-back days back down (stage3 fixture)', async () => {
    const { readFileSync } = await import('node:fs');
    const ws = JSON.parse(readFileSync(new URL('./fixtures/stage3-workspace.json', import.meta.url), 'utf8'));
    const bankHolidays: string[] = ws.swapFinder.settings.bankHolidays;
    const returnDates = (plan: SwapPlan) => plan.chains.flatMap(chain => chain.links.at(-1)!.gives.dates);
    const weekendRate = (date: string) => bankHolidays.includes(date) || [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());
    const firstRow = (returnDayType: SwapRequest['returnDayType']) => {
      const result = findSwaps(ws.profile, ws.swapFinder.snapshot, ws.swapFinder.settings, { staffId: 'anise', leaveDates: ['2026-11-30'], leaveType: 'annual', today: '2026-11-20', returnDayType });
      const rows = optionRows(result.plans, 'all', {}, false, 'everyone', { profile: ws.profile, snapshot: ws.swapFinder.snapshot, bankHolidays, requesterId: 'anise', returnDayType });
      return rows[0]!.plan;
    };
    // Without a preference the lowest strain option pays back on a weekday.
    expect(returnDates(firstRow('noPreference')).every(weekendRate)).toBe(false);
    expect(returnDates(firstRow('weekends')).every(weekendRate)).toBe(true);
    expect(returnDates(firstRow('weekdays')).some(weekendRate)).toBe(false);
  });
});

describe('B3: badges and staffing warnings', () => {
  it('the badge counts each alert and staffing day once', () => {
    const alert = { staffId: 'ellis', date: '2026-11-19', message: 'Over 72 hours in 7 days' };
    const plan: SwapPlan = { chains: [], people: 1, shiftsMoved: 2, cleared: [], remaining: [], warnings: [{ date: '2026-11-17', doctors: 1, minimum: 2 }, { date: '2026-11-17', doctors: 1, minimum: 2 }], alerts: [alert, { ...alert }] };
    expect(optionBadge(plan)).toBe('2 alerts');
  });

  it('the card shows a below-minimum day caused by the swap as a warning, and marks one already short before the swap', () => {
    const snapshot = rota();
    const clash = '2026-11-17';
    set(snapshot, 'rowan', [clash], LONG);
    set(snapshot, 'ellis', ['2026-11-19'], CLINIC);
    set(snapshot, 'hart', ['2026-11-19'], LONG);
    // Thu 19 Nov has 2 at work and a minimum of 2; Dr Ellis's day job there is passed to Dr Rowan as leave in a same-day style move.
    const settings = { ...SETTINGS, minDoctors: [0, 0, 0, 2, 0, 0, 0] as number[] };
    const plan: SwapPlan = {
      chains: [{ links: [{ staffId: 'rowan', gives: unit('rowan', [clash]) }, { staffId: 'hart', gives: unit('hart', ['2026-11-19']) }], payDifferent: false }],
      people: 1, shiftsMoved: 2, cleared: [unit('rowan', [clash])], remaining: [], warnings: [],
      movedShifts: [{ fromStaffId: 'ellis', toStaffId: 'rowan', date: '2026-11-19', activity: 'Clinic', kind: 'dayJob' }], leaveRequests: [{ date: '2026-11-19', activity: 'Clinic' }],
    };
    const lines = optionStaffing(plan, snapshot, settings, 'rowan', [clash]);
    const thursday = lines.find(line => line.date === '2026-11-19')!;
    expect(thursday.below).toBe(true);
    expect(thursday.alreadyShort).toBe(false);
    expect(staffingLine(thursday)).not.toContain('already short');
    const rows = optionRows([plan], 'all', {}, false, 'everyone', { profile: profile(), snapshot, bankHolidays: [], requesterId: 'rowan' });
    const card = html(createElement(SwapOptionList, { rows, staff: profile().staff, requesterId: 'rowan', snapshot, settings, leaveDates: [clash], onSelect: () => undefined }));
    expect(card).toContain('⚠️ Thu 19 Nov');
    expect(card).toContain('below minimum');
    expect(card).toContain('No alerts');

    // Already short: minimum 3 with only 2 at work before any swap.
    const short = optionStaffing(plan, snapshot, { ...settings, minDoctors: [0, 0, 0, 3, 0, 0, 0] }, 'rowan', [clash]).find(line => line.date === '2026-11-19')!;
    expect(short.alreadyShort).toBe(true);
    expect(staffingLine(short)).toContain('below minimum, already short');
  });
});

describe('B4: strain line names the requester first when their change is as bad', () => {
  it('a requester ending very tired leads, even when a colleague ends very tired on an earlier date', () => {
    const summary = summariseSwapStrainChanges(profile(), [
      { staffId: 'ellis', before: 'Tired', after: 'Very tired', date: 'Mon 16 Nov', dateOrder: '2026-11-16', reason: '2nd night in a row' },
      { staffId: 'rowan', before: 'Tired', after: 'Very tired', date: 'Sun 22 Nov', dateOrder: '2026-11-22', reason: '7th night in a row' },
    ], [], 2, 'rowan');
    expect(summary.line).toMatch(/^Strain: 🔴 High\. Sun 22 Nov would be your 7th night in a row/);
  });

  it('a colleague who ends up worse than the requester still leads', () => {
    const summary = summariseSwapStrainChanges(profile(), [
      { staffId: 'rowan', before: 'Fine', after: 'Tired', date: 'Sun 22 Nov', dateOrder: '2026-11-22', reason: '4th working day in a row' },
      { staffId: 'ellis', before: 'Tired', after: 'Very tired', date: 'Mon 16 Nov', dateOrder: '2026-11-16', reason: '2nd night in a row' },
    ], [], 2, 'rowan');
    expect(summary.line).toContain('Dr Ellis would be very tired on Mon 16 Nov');
  });
});

describe('B5 and B6: headlines', () => {
  const night = (staffId: string, dates: string[]) => unit(staffId, dates, 'nightBlock');
  it('a three-way chain step names the date of the shift that colleague picks up', () => {
    const plan: SwapPlan = {
      chains: [{ links: [{ staffId: 'rowan', gives: unit('rowan', ['2026-11-30']) }, { staffId: 'moss', gives: unit('moss', ['2026-12-11']) }, { staffId: 'hart', gives: unit('hart', ['2026-12-08']) }], payDifferent: false }],
      people: 2, shiftsMoved: 3, cleared: [unit('rowan', ['2026-11-30'])], remaining: [], warnings: [],
    };
    const headline = optionHeadline(plan, 'rowan', nameFor);
    const sentences = optionChainSentences(plan, profile().staff, 'rowan');
    expect(sentences.join(' ')).toMatch(/Dr Hart takes Dr Moss's? long day \(Larch ward\) on Fri 11 Dec\./);
    expect(headline).toContain('Dr Hart covers Dr Moss on Fri 11 Dec');
    expect(headline).not.toContain('Dr Hart covers Dr Moss on Tue 8 Dec');
  });

  it('the stage3 fixture three-way options name the step date that matches the chain sentences', async () => {
    const { readFileSync } = await import('node:fs');
    const ws = JSON.parse(readFileSync(new URL('./fixtures/stage3-workspace.json', import.meta.url), 'utf8'));
    const meta = JSON.parse(readFileSync(new URL('./fixtures/stage3-meta.json', import.meta.url), 'utf8'));
    const result = findSwaps(ws.profile, ws.swapFinder.snapshot, ws.swapFinder.settings, { staffId: 'anise', leaveDates: [meta.clashMonday], leaveType: 'annual', today: meta.today });
    const name = (id: string) => ws.profile.staff.find((person: { id: string }) => person.id === id)?.name ?? id;
    const threeWay = result.plans.filter(plan => plan.chains.some(chain => chain.links.length === 3));
    expect(threeWay.length).toBeGreaterThan(0);
    for (const plan of threeWay) {
      const chain = plan.chains[0]!;
      const step = chain.links[1]!;
      const takerId = chain.links[2]!.staffId;
      const label = new Date(`${step.gives.dates[0]}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(',', '');
      expect(optionHeadline(plan, 'anise', name)).toContain(`${name(takerId)} covers ${name(step.staffId)} on ${label}`);
    }
  });

  it('a long headline keeps every requester work date and names the colleague taking given-away shifts', () => {
    const plan: SwapPlan = {
      chains: [{ links: [{ staffId: 'rowan', gives: night('rowan', dateRange('2026-12-03', '2026-12-05')) }, { staffId: 'hart', gives: night('hart', dateRange('2027-04-23', '2027-04-25')) }], payDifferent: false }],
      people: 1, shiftsMoved: 8, cleared: [night('rowan', dateRange('2026-12-03', '2026-12-05'))], remaining: [], warnings: [],
      movedShifts: [{ fromStaffId: 'moss', toStaffId: 'rowan', date: '2026-12-07', activity: 'Clinic', kind: 'dayJob' }, { fromStaffId: 'vale', toStaffId: 'rowan', date: '2027-04-27', activity: 'Clinic', kind: 'dayJob' }],
      payBackShifts: [{ fromStaffId: 'hart', toStaffId: 'rowan', date: '2027-01-11', activity: PLACE }, { fromStaffId: 'ellis', toStaffId: 'rowan', date: '2027-02-15', activity: PLACE }, { fromStaffId: 'moss', toStaffId: 'rowan', date: '2027-03-15', activity: PLACE }],
    };
    const headline = optionHeadline(plan, 'rowan', nameFor);
    expect(headline).toContain('Mon 11 Jan');
    expect(headline).toContain('Mon 15 Feb');
    expect(headline).toContain('Mon 15 Mar');
    expect(headline).toContain('Mon 7 Dec');
    expect(headline).toContain('Tue 27 Apr');
    expect(headline).not.toMatch(/and \d+ more shifts/);
  });

  it('a long headline whose main return is itself a pay-back long day does not list it twice', () => {
    const sameDay = (date: string, colleague: string) => ({ links: [{ staffId: 'rowan', gives: unit('rowan', [date]) }, { staffId: colleague, gives: { ...unit(colleague, [date], 'dayShift'), activity: 'Clinic' } }], payDifferent: false, sameDay: { doctors: 3, minimum: 2 } });
    const plan: SwapPlan = {
      chains: [sameDay('2026-11-17', 'ellis'), sameDay('2026-11-18', 'hart'), sameDay('2026-11-19', 'moss')],
      people: 3, shiftsMoved: 6, cleared: [], remaining: [], warnings: [],
      leaveRequests: [{ date: '2026-11-17', activity: 'Clinic' }, { date: '2026-11-18', activity: 'Clinic' }, { date: '2026-11-19', activity: 'Clinic' }],
      payBackShifts: [{ fromStaffId: 'ellis', toStaffId: 'rowan', date: '2027-01-11', activity: PLACE }, { fromStaffId: 'hart', toStaffId: 'rowan', date: '2027-02-15', activity: PLACE }, { fromStaffId: 'moss', toStaffId: 'rowan', date: '2027-03-15', activity: PLACE }],
    };
    const headline = optionHeadline(plan, 'rowan', nameFor);
    expect(headline).toContain("Return Dr Ellis's long day Mon 11 Jan");
    expect(headline).toContain('Mon 15 Feb');
    expect(headline).toContain('Mon 15 Mar');
    expect(headline).not.toContain('3 long days');
  });

  it('a same-day swap with a pay-back long day does not count that pay-back twice', () => {
    const plan: SwapPlan = {
      chains: [
        { links: [{ staffId: 'rowan', gives: unit('rowan', ['2026-11-17']) }, { staffId: 'ellis', gives: { ...unit('ellis', ['2026-11-17'], 'dayShift'), activity: 'Clinic' } }], payDifferent: false, sameDay: { doctors: 3, minimum: 2 } },
        { links: [{ staffId: 'rowan', gives: unit('rowan', ['2026-11-18']) }, { staffId: 'hart', gives: unit('hart', ['2026-11-26']) }, { staffId: 'moss', gives: unit('moss', ['2026-11-24']) }], payDifferent: false },
      ],
      people: 3, shiftsMoved: 6, cleared: [unit('rowan', ['2026-11-17']), unit('rowan', ['2026-11-18'])], remaining: [], warnings: [],
      leaveRequests: [{ date: '2026-11-17', activity: 'Clinic' }],
      payBackShifts: [{ fromStaffId: 'ellis', toStaffId: 'rowan', date: '2027-01-11', activity: PLACE }],
    };
    const headline = optionHeadline(plan, 'rowan', nameFor);
    expect(headline).not.toMatch(/11 Jan.*1 long day/);
  });

  it('two options that would read the same each name the move that tells them apart, on the page list too', () => {
    const twin = (hartBack: string): SwapPlan => ({
      chains: [
        { links: [{ staffId: 'rowan', gives: unit('rowan', ['2026-11-10']) }, { staffId: 'ellis', gives: unit('ellis', ['2026-11-12']) }], payDifferent: false },
        { links: [{ staffId: 'rowan', gives: unit('rowan', ['2026-11-11']) }, { staffId: 'hart', gives: unit('hart', [hartBack]) }], payDifferent: false },
      ],
      people: 2, shiftsMoved: 4, cleared: [unit('rowan', ['2026-11-10']), unit('rowan', ['2026-11-11'])], remaining: [], warnings: [],
    });
    const plans = [twin('2026-11-18'), twin('2026-11-19'), { ...twin('2026-11-20'), chains: [twin('2026-11-20').chains[0]!] }];
    expect(optionHeadline(plans[0]!, 'rowan', nameFor)).not.toBe(optionHeadline(plans[1]!, 'rowan', nameFor));
    const headlines = distinctOptionHeadlines(plans, 'rowan', nameFor);
    expect(headlines[0]).toBe(optionHeadline(plans[0]!, 'rowan', nameFor));
    expect(headlines[1]).toBe(optionHeadline(plans[1]!, 'rowan', nameFor));
    expect(headlines[2]).toBe(optionHeadline(plans[2]!, 'rowan', nameFor));
    const rows = optionRows(plans, 'all', {}, false, 'everyone', { profile: profile(), snapshot: rota(), bankHolidays: [], requesterId: 'rowan' });
    const list = html(createElement(SwapOptionList, { rows, staff: profile().staff, requesterId: 'rowan', onSelect: () => undefined }));
    expect(list).toContain('Wed 18 Nov');
    expect(list).toContain('Thu 19 Nov');
  });

  it('a partly covered option says which day still needs cover instead of "Part"', () => {
    const plan: SwapPlan = { chains: [], people: 0, shiftsMoved: 0, cleared: [], remaining: [unit('rowan', ['2026-12-28'])], warnings: [] };
    expect(optionBadge(plan)).toBe('Mon 28 Dec still needs cover');
  });
});

describe('C8 to C10: locum checker engine', () => {
  const shift = { id: 'nt', name: 'Night', start: '20:00', end: '08:30' };
  it('a night clashing with a day job the next morning names the day job date', () => {
    const snapshot = rota();
    set(snapshot, 'rowan', ['2026-12-09'], { status: 'dayJob', activity: 'Elective C-Sections', sessions: ['am', 'pm'] });
    const check = checkLocumDate(profile(), snapshot, SETTINGS, 'rowan', '2026-12-08', shift);
    expect(check.verdict).toBe("Not free: you're working Elective C-Sections on Wed 9 Dec (use Find swaps to clear it first)");
  });

  it('a free blank bank holiday is a range result and is checked when asked about alone', () => {
    const snapshot = rota();
    const holiday = '2026-12-25';
    set(snapshot, 'rowan', [holiday], { status: 'blank' });
    const settings = { ...SETTINGS, bankHolidays: [holiday] };
    expect(bestLocumDates(profile(), snapshot, settings, 'rowan', '2026-12-24', '2026-12-26', shift).map(item => item.date)).toContain(holiday);
    expect(checkLocumDate(profile(), snapshot, settings, 'rowan', holiday, shift).free).toBe(true);
  });
});
