/**
 * Independent tester checks for the strain score and locum checker (docs/strain-locum-brief.md).
 * All rota data is invented here; made-up names and places only.
 */
import './polyfill-storage';
import './polyfill-dom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addDays, dateRange, weekday } from '../src/engine/calendar';
import { STRAIN_SETTINGS, strainDays, summariseSwapStrainChanges, swapStrainLines, swapStrainScore, type DayStrain, type StrainBand } from '../src/engine/strain';
import { bestLocumDates, checkLocumDate } from '../src/engine/locum';
import { rankPayBackSets, type PayBackShift, type RotaSnapshot, type SnapshotDay, type SwapPlan, type SwapSettings } from '../src/engine/swaps';
import { optionRows } from '../src/app/swapResultsView';
import { makeShareContent, shareText } from '../src/app/swapShare';
import { completePlansFirst } from '../src/app/swapsView';
import { SwapOptionDetail, SwapOptionList } from '../src/app/pages/FindSwaps';
import { LocumCheckPage } from '../src/app/pages/LocumCheck';
import { locumMonth } from '../src/app/locumMonth';
import { emptyWorkspace, replaceWorkspace, type Workspace } from '../src/app/store';
import type { Profile, Rule, ShiftType } from '../src/engine/types';

const MONDAY = '2026-11-02';
const NAMES: Record<string, string> = { rowan: 'Dr Rowan', ellis: 'Dr Ellis', hart: 'Dr Hart', moss: 'Dr Moss', vale: 'Dr Vale', quinn: 'Dr Quinn', hayes: 'Dr Hayes' };
const NIGHT: ShiftType = { id: 'nt', name: 'Night', start: '20:00', end: '08:30' };
const LONG: ShiftType = { id: 'ld', name: 'Long day', start: '08:00', end: '20:30' };
const DAY: ShiftType = { id: 'dj', name: 'Day job', start: '08:00', end: '17:30' };
const PLACE = 'Larch ward';

function profileFor(ids: string[], rules: Rule[] = []): Profile {
  return {
    name: 'Invented department', shiftTypes: [NIGHT, LONG, DAY], roles: [{ id: 'larch', name: PLACE }], groups: [],
    staff: ids.map(id => ({ id, name: NAMES[id]!, groupIds: [], fte: 1 })), demands: [], rules, fairness: [],
  };
}
const status = { nt: 'night', ld: 'longDay', dj: 'dayJob' } as const;
/** Eight imported weeks from Mon 2 Nov. Everyone works weekday day jobs unless `blank` is set. */
function rotaFor(ids: string[], options: { blank?: boolean; weeks?: number } = {}): RotaSnapshot {
  const snapshot: RotaSnapshot = { days: {}, importedAt: {} };
  const weeks = options.weeks ?? 8;
  for (let w = 0; w < weeks; w++) snapshot.importedAt[addDays(MONDAY, w * 7)] = '2026-11-01T09:00:00.000Z';
  for (const id of ids) {
    snapshot.days[id] = {};
    for (const date of dateRange(MONDAY, addDays(MONDAY, weeks * 7 - 1))) {
      snapshot.days[id][date] = options.blank ? { status: 'zero', activity: 'Zero Day' }
        : weekday(date) < 5 ? { status: 'dayJob', activity: PLACE, sessions: ['am', 'pm'] } : { status: 'zero', activity: 'Zero Day' };
    }
  }
  return snapshot;
}
function put(snapshot: RotaSnapshot, id: string, date: string, what: 'nt' | 'ld' | 'dj' | 'zero' | 'leave' | 'training' | 'blank') {
  const day: SnapshotDay = what === 'zero' ? { status: 'zero', activity: 'Zero Day' }
    : what === 'leave' ? { status: 'leave', activity: 'Annual leave' }
    : what === 'training' ? { status: 'training', activity: 'Teaching' }
    : what === 'blank' ? { status: 'blank' }
    : { status: status[what], activity: PLACE, sessions: what === 'nt' ? ['night'] : ['am', 'pm'] };
  snapshot.days[id]![date] = day;
}
const run = (snapshot: RotaSnapshot, id: string, from: string, count: number, what: Parameters<typeof put>[3]) => { for (let i = 0; i < count; i++) put(snapshot, id, addDays(from, i), what); };
function settingsFor(patch: Partial<SwapSettings> = {}): SwapSettings {
  return { weekendDayActivities: [], hoursTolerance: 1, maxChain: 4, minDoctors: [0, 0, 0, 0, 0, 0, 0], minDoctorsBankHoliday: 0, bankHolidays: [], regularDaysOff: {}, excluded: [], ...patch };
}
const RULES: Rule[] = [
  { id: 'r-rest', name: '', type: 'minRest', hard: true, hours: 11 },
  { id: 'r-72', name: '', type: 'maxHours', hard: true, hours: 72, windowDays: 7 },
  { id: 'r-days', name: '', type: 'maxConsecutive', hard: true, work: {}, maxDays: 7 },
  { id: 'r-weekends', name: '', type: 'weekendFrequency', hard: true, maxWeekends: 1, inWeekends: 2 },
  { id: 'r-nights', name: '', type: 'maxConsecutive', hard: true, work: { shiftTypeIds: ['nt'] }, maxDays: 4 },
  { id: 'r-postnights', name: '', type: 'restAfterBlock', hard: true, work: { shiftTypeIds: ['nt'] }, hours: 46 },
];
const rank = (band: StrainBand) => band === 'Very tired' ? 2 : band === 'Tired' ? 1 : 0;
const byDate = (days: DayStrain[]) => new Map(days.map(day => [day.date, day]));

describe('workload', () => {
  it('carries yesterday at 0.8 into a working day and 0.6 into a day off, then adds today', () => {
    const ids = ['rowan'], snapshot = rotaFor(ids, { blank: true }), profile = profileFor(ids);
    // Mon day job, Tue day job, Wed zero, Thu leave, Fri training, Sat long day, Sun blank.
    put(snapshot, 'rowan', '2026-11-09', 'dj'); put(snapshot, 'rowan', '2026-11-10', 'dj');
    put(snapshot, 'rowan', '2026-11-12', 'leave'); put(snapshot, 'rowan', '2026-11-13', 'training');
    put(snapshot, 'rowan', '2026-11-14', 'ld'); put(snapshot, 'rowan', '2026-11-15', 'blank');
    const days = strainDays(profile, snapshot, 'rowan', '2026-11-09', '2026-11-15');
    const expected: number[] = [];
    let value = 0;
    for (const [hours, working] of [[9.5, true], [9.5, true], [0, false], [0, false], [0, false], [12.5 * 1.25, true], [0, false]] as const) {
      value = value * (working ? 0.8 : 0.6) + hours;
      expected.push(value);
    }
    days.forEach((day, i) => expect(day.workload).toBeCloseTo(expected[i]!, 6));
  });

  it('weighs nights 1.5, weekend shifts 1.25 (Sat, Sun, bank holiday, night starting Friday), and both multiply', () => {
    const ids = ['rowan'], profile = profileFor(ids);
    const single = (date: string, what: 'nt' | 'ld' | 'dj', holidays: string[] = []) => {
      const snapshot = rotaFor(ids, { blank: true });
      put(snapshot, 'rowan', date, what);
      return strainDays(profile, snapshot, 'rowan', date, date, [], holidays)[0]!.workload;
    };
    expect(single('2026-11-11', 'ld')).toBeCloseTo(12.5, 6); // Wednesday
    expect(single('2026-11-14', 'ld')).toBeCloseTo(12.5 * 1.25, 6); // Saturday
    expect(single('2026-11-15', 'dj')).toBeCloseTo(9.5 * 1.25, 6); // Sunday
    expect(single('2026-11-11', 'ld', ['2026-11-11'])).toBeCloseTo(12.5 * 1.25, 6); // bank holiday
    expect(single('2026-11-12', 'nt')).toBeCloseTo(12.5 * 1.5, 6); // Thursday night
    expect(single('2026-11-13', 'nt')).toBeCloseTo(12.5 * 1.5 * 1.25, 6); // Friday night
    expect(single('2026-11-15', 'nt')).toBeCloseTo(12.5 * 1.5 * 1.25, 6); // Sunday night
    expect(STRAIN_SETTINGS).toMatchObject({ nightMultiplier: 1.5, weekendMultiplier: 1.25, workingCarry: 0.8, restCarry: 0.6, warmupDays: 28 });
  });

  it('leave, training and zero days add nothing and fade like days off', () => {
    const ids = ['rowan'], profile = profileFor(ids);
    const after = (what: 'zero' | 'leave' | 'training') => {
      const snapshot = rotaFor(ids, { blank: true });
      put(snapshot, 'rowan', '2026-11-10', 'ld'); put(snapshot, 'rowan', '2026-11-11', what);
      return strainDays(profile, snapshot, 'rowan', '2026-11-11', '2026-11-11')[0]!.workload;
    };
    for (const what of ['zero', 'leave', 'training'] as const) expect(after(what)).toBeCloseTo(12.5 * 0.6, 6);
  });

  it('bands come from the rota’s own days: Tired above the 67th percentile, Very tired above the 90th', () => {
    const ids = ['rowan', 'ellis', 'hart', 'moss'], snapshot = rotaFor(ids), profile = profileFor(ids);
    run(snapshot, 'ellis', '2026-11-09', 7, 'ld'); run(snapshot, 'hart', '2026-11-16', 4, 'nt'); run(snapshot, 'moss', '2026-11-23', 3, 'ld');
    const pooled = ids.flatMap(id => strainDays(profile, snapshot, id, MONDAY, addDays(MONDAY, 55)).map(day => day.workload)).sort((a, b) => a - b);
    const at = (p: number) => pooled[Math.ceil(p * pooled.length) - 1]!;
    const tired = at(2 / 3), very = at(0.9);
    for (const id of ids) for (const day of strainDays(profile, snapshot, id, MONDAY, addDays(MONDAY, 55))) {
      if (day.sleepDebt >= 4) continue;
      expect(day.band, `${id} ${day.date}`).toBe(day.workload > very ? 'Very tired' : day.workload > tired ? 'Tired' : 'Fine');
    }
  });
});

describe('sleep', () => {
  const nightsAfterRest = () => {
    const ids = ['rowan', 'ellis', 'hart'], snapshot = rotaFor(ids), profile = profileFor(ids);
    run(snapshot, 'rowan', '2026-11-07', 9, 'zero');
    run(snapshot, 'rowan', '2026-11-16', 4, 'nt');
    run(snapshot, 'rowan', '2026-11-20', 4, 'zero');
    return { profile, snapshot, days: strainDays(profile, snapshot, 'rowan', '2026-11-16', '2026-11-23') };
  };

  it('4 nights 20:00 to 08:30 after rest leave debts of about 0, 2.8, 5.5, 8.3, then 11.0, 7.0, 3.9 on the days off', () => {
    const { days } = nightsAfterRest();
    const expected = [0, 2.75, 5.5, 8.25, 11, 7, 3.85];
    days.slice(0, 7).forEach((day, i) => expect(day.sleepDebt).toBeCloseTo(expected[i]!, 1));
    expect(days.slice(4, 7).map(day => day.band)).toEqual(['Very tired', 'Tired', 'Fine']);
  });

  it('long days alone cost no sleep', () => {
    const ids = ['rowan', 'ellis'], snapshot = rotaFor(ids), profile = profileFor(ids);
    run(snapshot, 'rowan', '2026-11-09', 4, 'ld');
    run(snapshot, 'rowan', '2026-11-16', 2, 'ld');
    for (const day of strainDays(profile, snapshot, 'rowan', '2026-11-09', '2026-11-22')) expect(day.sleepDebt, day.date).toBe(0);
  });
});

describe('status and reasons', () => {
  it('takes the worse of the two checks', () => {
    const ids = ['rowan', 'ellis', 'hart'], snapshot = rotaFor(ids), profile = profileFor(ids);
    run(snapshot, 'rowan', '2026-11-16', 4, 'nt'); run(snapshot, 'rowan', '2026-11-20', 4, 'zero');
    run(snapshot, 'ellis', '2026-11-09', 7, 'ld'); run(snapshot, 'ellis', '2026-11-16', 3, 'zero');
    const pooled = ids.flatMap(id => strainDays(profile, snapshot, id, MONDAY, addDays(MONDAY, 55)).map(day => day.workload)).sort((a, b) => a - b);
    const tired = pooled[Math.ceil((2 / 3) * pooled.length) - 1]!, very = pooled[Math.ceil(0.9 * pooled.length) - 1]!;
    const loadBand = (w: number): StrainBand => w > very ? 'Very tired' : w > tired ? 'Tired' : 'Fine';
    const sleepBand = (d: number): StrainBand => d >= 8 ? 'Very tired' : d >= 4 ? 'Tired' : 'Fine';
    let sleepLed = 0, loadLed = 0;
    for (const id of ids) for (const day of strainDays(profile, snapshot, id, MONDAY, addDays(MONDAY, 55))) {
      const a = loadBand(day.workload), b = sleepBand(day.sleepDebt);
      expect(day.band, `${id} ${day.date}`).toBe(rank(a) >= rank(b) ? a : b);
      if (rank(b) > rank(a)) sleepLed++;
      if (rank(a) > rank(b)) loadLed++;
    }
    expect(sleepLed).toBeGreaterThan(0);
    expect(loadLed).toBeGreaterThan(0);
  });

  it('uses the brief’s wording for nights, sleep after nights and tiredness on a day off after other work', () => {
    const ids = ['rowan', 'ellis', 'hart'], snapshot = rotaFor(ids), profile = profileFor(ids);
    run(snapshot, 'rowan', '2026-11-16', 4, 'nt'); run(snapshot, 'rowan', '2026-11-20', 4, 'zero');
    run(snapshot, 'ellis', '2026-11-09', 7, 'ld'); run(snapshot, 'ellis', '2026-11-16', 3, 'zero');
    const rowan = byDate(strainDays(profile, snapshot, 'rowan', '2026-11-16', '2026-11-23'));
    expect(rowan.get('2026-11-17')!.reason).toBe('2nd night in a row');
    expect(rowan.get('2026-11-20')!.reason).toBe("Catching up on sleep after nights, about a night's sleep short");
    expect(rowan.get('2026-11-21')!.reason).toBe("Catching up on sleep after nights, about half a night's sleep short");
    expect(rowan.get('2026-11-22')!.band).toBe('Fine');
    expect(rowan.get('2026-11-22')!.reason).toBeUndefined();
    const ellis = byDate(strainDays(profile, snapshot, 'ellis', '2026-11-09', '2026-11-18'));
    const firstOff = ellis.get('2026-11-16')!;
    expect(firstOff.band).not.toBe('Fine');
    expect(firstOff.reason).toBe('Still tired from the last few days');
    const allowed = /^(\d+(st|nd|rd|th) (night|working day) in a row|Nights cutting your sleep|Catching up on sleep after nights, about (half )?a night's sleep short|Long shifts close together|Busy run of shifts|Just off nights|Still tired from the last few days)$/;
    for (const id of ids) for (const day of strainDays(profile, snapshot, id, MONDAY, addDays(MONDAY, 55))) {
      if (day.band === 'Fine') expect(day.reason).toBeUndefined();
      else expect(day.reason ?? '', `${id} ${day.date}`).toMatch(allowed);
    }
  });
});

describe('Find swaps strain lines and ranking', () => {
  const ids = ['rowan', 'ellis', 'hart', 'moss', 'vale', 'quinn'];
  const setup = () => {
    const snapshot = rotaFor(ids), profile = profileFor(ids);
    // Dr Ellis: nights Mon 9 to Thu 12 Nov, the night ending Fri 13 morning.
    run(snapshot, 'ellis', '2026-11-09', 4, 'nt'); put(snapshot, 'ellis', '2026-11-13', 'zero');
    put(snapshot, 'rowan', '2026-11-14', 'ld'); // straight after Dr Ellis's block
    put(snapshot, 'rowan', '2026-11-28', 'ld'); // a rested weekend
    put(snapshot, 'ellis', '2026-12-05', 'ld');
    return { snapshot, profile };
  };
  const give = (staffId: string, date: string) => ({ staffId, gives: { dates: [date], activity: PLACE, kind: 'longDay' as const } });
  const plan = (date: string, patch: Partial<SwapPlan> = {}): SwapPlan => ({
    chains: [{ links: [give('rowan', date), give('ellis', '2026-12-05')] }], people: 1, shiftsMoved: 2, cleared: [], remaining: [], warnings: [], ...patch,
  } as SwapPlan);
  const shapeOf = { Fine: '●', Tired: '▲', 'Very tired': '■' } as const;
  const LINE = /^(Dr \w+): ([●▲■]) (Fine|Tired|Very tired) to ([●▲■]) (Fine|Tired|Very tired) on (\w{3} \d{1,2} \w{3})$/;

  it('a long day dropped straight after a night block shows that person going worse, once per person, with shapes', () => {
    const { snapshot, profile } = setup();
    const { lines, worsening } = swapStrainLines(profile, snapshot, plan('2026-11-14'));
    expect(worsening).toBeGreaterThan(0);
    const parsed = lines.map(line => LINE.exec(line));
    expect(parsed.every(Boolean), lines.join('\n')).toBe(true);
    expect(parsed.map(m => m![1]).sort()).toEqual(['Dr Ellis', 'Dr Rowan']);
    for (const m of parsed) {
      expect(m![2]).toBe(shapeOf[m![3] as StrainBand]);
      expect(m![4]).toBe(shapeOf[m![5] as StrainBand]);
    }
    const ellis = parsed.find(m => m![1] === 'Dr Ellis')!;
    expect(rank(ellis[5] as StrainBand)).toBeGreaterThan(rank(ellis[3] as StrainBand));
    expect(ellis[6]).toBe('Sat 14 Nov');
    expect(lines.join(' ')).not.toMatch(/\d+\.\d|workload|debt|severity/i);
  });

  it('ranks the strained swap below an otherwise equal gentle swap', () => {
    const { snapshot, profile } = setup();
    const strained = plan('2026-11-14'), gentle = plan('2026-11-28');
    expect(swapStrainLines(profile, snapshot, gentle).worsening).toBeLessThan(swapStrainLines(profile, snapshot, strained).worsening);
    const rows = optionRows([strained, gentle], 'all', {}, false, undefined, { profile, snapshot, requesterId: 'rowan' });
    expect(rows.map(row => row.plan)).toEqual([gentle, strained]);
    expect(rows.map(row => row.number)).toEqual([1, 2]);
    expect(optionRows([strained, gentle]).map(row => row.plan)).toEqual([strained, gentle]);
  });

  it('never lifts a strained option above a complete or no-alert option it used to follow', () => {
    const { snapshot, profile } = setup();
    const alert = [{ date: '2026-11-28', doctors: 1, minimum: 2 }];
    const missing = [{ staffId: 'rowan', kind: 'longDay' as const, activity: PLACE, dates: ['2026-11-30'], dayType: 'weekday' as const, hours: 12.5 }];
    const strained = plan('2026-11-14');
    const gentleAlert = plan('2026-11-28', { warnings: alert });
    const gentleIncomplete = plan('2026-11-28', { remaining: missing });
    const gentleBoth = plan('2026-11-28', { remaining: missing, warnings: alert });
    const strainedAlert = plan('2026-11-14', { warnings: alert });
    const gentle = plan('2026-11-28');
    const all = [gentleBoth, strainedAlert, gentleIncomplete, gentleAlert, strained, gentle];
    const before = completePlansFirst(all);
    const after = optionRows(all, 'all', {}, false, undefined, { profile, snapshot }).map(row => row.plan);
    const bucket = (p: SwapPlan) => Number(p.remaining.length > 0) * 2 + Number(p.warnings.length > 0);
    for (let i = 0; i < before.length; i++) for (let j = i + 1; j < before.length; j++) {
      if (bucket(before[i]!) < bucket(before[j]!)) expect(after.indexOf(before[i]!)).toBeLessThan(after.indexOf(before[j]!));
    }
    expect(after.slice(0, 2)).toEqual([gentle, strained]);
    expect(after.slice(2, 4)).toEqual([gentleAlert, strainedAlert]);
  });

  it('page, share text and the option rows show the same strain lines', () => {
    const { snapshot, profile } = setup();
    put(snapshot, 'ellis', '2026-12-12', 'ld');
    const strained = plan('2026-11-14');
    const gentle = { ...plan('2026-11-28'), chains: [{ links: [give('rowan', '2026-11-28'), give('ellis', '2026-12-12')] }] } as SwapPlan;
    const rows = optionRows([strained, gentle], 'all', {}, false, undefined, { profile, snapshot, requesterId: 'rowan' });
    expect(rows).toHaveLength(2);
    const html = renderToStaticMarkup(createElement(SwapOptionList, { rows, staff: profile.staff, requesterId: 'rowan', onSelect: () => {} }));
    const decode = (s: string) => s.replace(/&#x27;/g, "'").replace(/&amp;/g, '&');
    const pageLines = [...html.matchAll(/<small class="strain-line">([^<]*)<\/small>/g)].map(m => decode(m[1]!));
    expect(pageLines).toEqual(rows.map(row => row.strainLine));
    const nameFor = (id: string) => NAMES[id] ?? id;
    const text = shareText(makeShareContent({
      plans: rows.map(row => row.plan), filter: 'all', requesterId: 'rowan', requesterName: 'Dr Rowan', nameFor,
      covered: [{ dates: ['2026-11-14'], activity: PLACE, kind: 'longDay' }], existingShortages: [], limit: 'all',
      strain: { profile, snapshot, bankHolidays: [] },
    }));
    const scoreLines = rows.map(row => row.strainLine!);
    for (const line of scoreLines) expect(text).toContain(line);
    const shownLines = text.split('\n').filter(line => line.startsWith('Option ') && line.includes('Strain:'));
    expect(shownLines).toHaveLength(rows.length);
    expect(shownLines).toEqual(scoreLines.map((line, index) => `Option ${index + 1}: ${line}`));
    expect(rows.map(row => row.strainScore)).toEqual(rows.map(row => swapStrainScore(profile, snapshot, row.plan, [], 'rowan').score));
  });

  it('keeps the one-line score on the option and per-person lines inside Show everyone\'s changes', () => {
    const { snapshot, profile } = setup();
    const selected = optionRows([plan('2026-11-14')], 'all', {}, false, undefined, { profile, snapshot })[0]!;
    const html = renderToStaticMarkup(createElement(SwapOptionDetail, {
      plan: selected.plan, index: 0, staff: profile.staff, requesterId: 'rowan', snapshot, settings: settingsFor(), profile,
      leaveDates: [], decline: () => {}, findLongDay: () => {}, strainLines: selected.strainLines, strainLine: selected.strainLine,
    }));
    const decoded = html.replace(/&#x27;/g, "'").replace(/&amp;/g, '&');
    const everyone = decoded.indexOf('<summary>Show everyone\'s changes</summary>');
    expect(decoded).toContain(`<p class="strain-score">${selected.strainLine}</p>`);
    expect(everyone).toBeGreaterThan(-1);
    for (const line of selected.strainLines ?? []) expect(decoded.indexOf(line)).toBeGreaterThan(everyone);
  });

  it('scores options as Low, Medium or High from band changes and provides one explanatory line', () => {
    const { snapshot, profile } = setup();
    const low = swapStrainScore(profile, snapshot, { chains: [] });
    expect(low.score).toBe('Low');
    expect(low.line).toBe('Strain: 🟢 Low. No one ends up more tired.');
    const medium = summariseSwapStrainChanges(profile, [{ staffId: 'rowan', before: 'Fine', after: 'Tired', date: 'Fri 4 Dec', reason: 'Busy run of shifts' }]);
    expect(medium.score).toBe('Medium');
    expect(medium.line).toBe('Strain: 🟡 Medium. Dr Rowan would be tired on Fri 4 Dec (busy run of shifts).');
    const worst = summariseSwapStrainChanges(profile, [
      { staffId: 'rowan', before: 'Fine', after: 'Tired', date: 'Thu 3 Dec', reason: 'Busy run of shifts' },
      { staffId: 'ellis', before: 'Tired', after: 'Very tired', date: 'Fri 4 Dec', reason: '4th working day in a row' },
      { staffId: 'hart', before: 'Fine', after: 'Tired', date: 'Sat 5 Dec', reason: 'Long days close together' },
    ]);
    expect(worst.score).toBe('High');
    expect(worst.line).toBe('Strain: 🔴 High. Dr Ellis would be very tired on Fri 4 Dec (4th working day in a row), and 2 others would be more tired.');
    const example = swapStrainScore(profile, snapshot, plan('2026-11-14'));
    expect(example.score).toBe('High');
    expect(example.line).toMatch(/^Strain: 🔴 High\. Dr Ellis would be very tired on /);
  });
});

describe('pay-back sets', () => {
  const ids = ['rowan', 'ellis', 'hart', 'moss'];
  const setup = () => {
    const snapshot = rotaFor(ids), profile = profileFor(ids);
    run(snapshot, 'ellis', '2026-11-09', 4, 'nt'); run(snapshot, 'ellis', '2026-11-13', 3, 'zero');
    run(snapshot, 'ellis', '2026-11-21', 2, 'zero');
    return { snapshot, profile };
  };
  const back = (date: string): PayBackShift => ({ fromStaffId: 'rowan', toStaffId: 'ellis', date, activity: PLACE });

  it('orders least strain first when the settings do not decide', () => {
    const { snapshot, profile } = setup();
    const afterNights = [back('2026-11-14')], rested = [back('2026-11-21')];
    const ordered = rankPayBackSets(profile, snapshot, [afterNights, rested], 'noPreference', 'noPreference', new Set());
    expect(ordered).toEqual([rested, afterNights]);
    expect(swapStrainLines(profile, snapshot, { chains: [], payBackShifts: rested }).worsening)
      .toBeLessThan(swapStrainLines(profile, snapshot, { chains: [], payBackShifts: afterNights }).worsening);
  });

  it('keeps the pay-back settings ahead of strain', () => {
    const { snapshot, profile } = setup();
    put(snapshot, 'ellis', '2026-11-18', 'zero');
    const weekdayAfterNights = [back('2026-11-16')], weekendRested = [back('2026-11-21')];
    expect(rankPayBackSets(profile, snapshot, [weekendRested, weekdayAfterNights], 'noPreference', 'weekdays', new Set())).toEqual([weekdayAfterNights, weekendRested]);
    const consecutiveStrained = [back('2026-11-14'), back('2026-11-15')], splitRested = [back('2026-11-18'), back('2026-11-21')];
    expect(rankPayBackSets(profile, snapshot, [splitRested, consecutiveStrained], 'consecutive', 'noPreference', new Set())).toEqual([consecutiveStrained, splitRested]);
    expect(rankPayBackSets(profile, snapshot, [consecutiveStrained, splitRested], 'noPreference', 'noPreference', new Set())[0]).toBe(splitRested);
  });
});

describe('locum checker: Is this date OK?', () => {
  const ids = ['rowan', 'ellis', 'hart', 'moss'];
  it('an extra night making 5 in a row on a weekend warns twice and still shows strain', () => {
    const snapshot = rotaFor(ids), profile = profileFor(ids, RULES);
    put(snapshot, 'rowan', '2026-11-07', 'ld'); // the weekend before
    run(snapshot, 'rowan', '2026-11-09', 4, 'nt'); run(snapshot, 'rowan', '2026-11-13', 4, 'zero');
    const result = checkLocumDate(profile, snapshot, settingsFor(), 'rowan', '2026-11-13', NIGHT);
    expect(result.warnings).toEqual(expect.arrayContaining(['5 nights in a row (limit 4)', '2 weekends in a row (limit 1 in 2)']));
    expect(new Set(result.warnings).size).toBe(result.warnings.length);
    expect(result.days.map(day => day.date)).toEqual(dateRange('2026-11-06', '2026-11-20'));
    const theDay = result.days.find(day => day.date === '2026-11-13')!;
    expect(theDay.after.band).toBe('Very tired');
    expect(theDay.after.reason).toBe('5th night in a row');
    expect(result.verdict).toMatch(/^Very tired on /);
  });

  it('a rested date says Fine, lands after a rest, days off after it, with no warnings', () => {
    const snapshot = rotaFor(ids), profile = profileFor(ids, RULES);
    run(snapshot, 'rowan', '2026-11-14', 9, 'zero');
    const result = checkLocumDate(profile, snapshot, settingsFor(), 'rowan', '2026-11-18', LONG);
    expect(result.warnings).toEqual([]);
    expect(result.verdict).toBe('Fine: lands after a rest, days off after it');
    expect(result.free).toBe(true);
  });

  it('counts the real run when an extra night joins two blocks, and does not repeat a weekend warning', () => {
    const snapshot = rotaFor(ids), profile = profileFor(ids, RULES);
    run(snapshot, 'rowan', '2026-11-09', 3, 'nt'); put(snapshot, 'rowan', '2026-11-12', 'zero'); run(snapshot, 'rowan', '2026-11-13', 2, 'nt');
    expect(checkLocumDate(profile, snapshot, settingsFor(), 'rowan', '2026-11-12', NIGHT).warnings).toContain('6 nights in a row (limit 4)');
    const weekends = rotaFor(ids);
    put(weekends, 'rowan', '2026-11-07', 'ld'); put(weekends, 'rowan', '2026-11-21', 'ld');
    expect(checkLocumDate(profile, weekends, settingsFor(), 'rowan', '2026-11-14', LONG).warnings).toEqual(['3 weekends in a row (limit 1 in 2)']);
  });

  it('only blames days the extra shift makes worse', () => {
    const snapshot = rotaFor(ids), profile = profileFor(ids, RULES);
    run(snapshot, 'rowan', '2026-11-07', 4, 'zero');
    run(snapshot, 'rowan', '2026-11-16', 4, 'nt'); run(snapshot, 'rowan', '2026-11-20', 3, 'zero');
    // A long day on Wed 11 Nov: the later night block is already tired without it.
    const result = checkLocumDate(profile, snapshot, settingsFor(), 'rowan', '2026-11-11', LONG);
    const readable = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
    const worsened = result.days.filter(day => rank(day.after.band) > rank(day.before.band)).map(day => readable(day.date));
    const alreadyTired = result.days.filter(day => day.date > '2026-11-11' && day.before.band !== 'Fine' && rank(day.after.band) === rank(day.before.band));
    expect(alreadyTired.length).toBeGreaterThan(0);
    if (!worsened.length) expect(result.verdict).toMatch(/^(?:Fine: |Not free: )/);
    else expect(worsened).toContain(result.verdict.match(/ on (\w{3} \d{1,2} \w{3}):/)?.[1]);
    for (const day of alreadyTired) expect(result.verdict).not.toContain(readable(day.date));
  });

  it('does not call the morning a night block ends a rest', () => {
    const snapshot = rotaFor(ids), profile = profileFor(ids, RULES);
    run(snapshot, 'rowan', '2026-11-09', 4, 'nt'); run(snapshot, 'rowan', '2026-11-13', 4, 'zero');
    for (const shift of [DAY, LONG, { ...DAY, start: '17:00', end: '23:00' }, { ...DAY, start: '12:00', end: '16:00' }]) {
      const result = checkLocumDate(profile, snapshot, settingsFor(), 'rowan', '2026-11-13', shift);
      expect(result.days.find(day => day.date === '2026-11-13')!.before.band).toBe('Very tired');
      expect(result.verdict, `${shift.start} to ${shift.end}`).not.toMatch(/lands after a rest/);
    }
  });

  it('checks an edited shift without re-timing the rota’s own shifts of that type', () => {
    const snapshot = rotaFor(ids), profile = profileFor(ids, RULES);
    run(snapshot, 'rowan', '2026-11-09', 5, 'ld'); run(snapshot, 'rowan', '2026-11-14', 2, 'zero');
    // 62.5 hours of long days plus an 11-hour edited long day is over 72.
    const shortLong = { ...LONG, start: '08:00', end: '19:00' };
    expect(checkLocumDate(profile, snapshot, settingsFor(), 'rowan', '2026-11-14', shortLong).warnings).toContain('Over 72 hours in 7 days');
    expect(checkLocumDate(profile, snapshot, settingsFor(), 'rowan', '2026-11-14', { ...DAY, start: '08:00', end: '19:00' }).warnings).toContain('Over 72 hours in 7 days');
  });
});

describe('locum checker: When’s best?', () => {
  const ids = ['rowan', 'ellis', 'hart', 'moss'];
  it('lists only free dates: zero days, or bank holidays in post', () => {
    const snapshot = rotaFor(ids), profile = profileFor(ids, RULES);
    put(snapshot, 'rowan', '2026-11-18', 'leave'); put(snapshot, 'rowan', '2026-11-19', 'blank'); put(snapshot, 'rowan', '2026-11-20', 'blank');
    put(snapshot, 'rowan', '2026-11-23', 'blank');
    const settings = settingsFor({ bankHolidays: ['2026-11-20', '2026-11-23'] });
    profile.staff[0]!.endDate = '2026-11-22';
    const dates = bestLocumDates(profile, snapshot, settings, 'rowan', '2026-11-16', '2026-11-29', DAY).map(item => item.date).sort();
    expect(dates).toEqual(['2026-11-20', '2026-11-21', '2026-11-22']);
    for (const date of dates) expect(snapshot.days.rowan![date]!.status === 'zero' || settings.bankHolidays.includes(date)).toBe(true);
  });

  it('never offers a date overlapping an existing shift, including the morning a night ends', () => {
    const snapshot = rotaFor(ids), profile = profileFor(ids, RULES);
    run(snapshot, 'rowan', '2026-11-09', 4, 'nt'); run(snapshot, 'rowan', '2026-11-13', 3, 'zero');
    put(snapshot, 'rowan', '2026-11-16', 'ld');
    const longDates = bestLocumDates(profile, snapshot, settingsFor(), 'rowan', '2026-11-09', '2026-11-16', LONG).map(item => item.date);
    expect(longDates).not.toContain('2026-11-13');
    const nightDates = bestLocumDates(profile, snapshot, settingsFor(), 'rowan', '2026-11-09', '2026-11-16', NIGHT).map(item => item.date);
    expect(nightDates).not.toContain('2026-11-15');
    const twilightDates = bestLocumDates(profile, snapshot, settingsFor(), 'rowan', '2026-11-09', '2026-11-16', { ...DAY, start: '17:00', end: '23:00' }).map(item => item.date);
    expect(twilightDates).toContain('2026-11-13');
  });

  it('ranks by strain band, then warnings, worsening and date', () => {
    const snapshot = rotaFor(ids), profile = profileFor(ids, RULES);
    put(snapshot, 'rowan', '2026-11-07', 'ld');
    run(snapshot, 'rowan', '2026-11-09', 4, 'nt'); run(snapshot, 'rowan', '2026-11-13', 4, 'zero');
    run(snapshot, 'rowan', '2026-11-17', 1, 'zero'); run(snapshot, 'rowan', '2026-11-24', 2, 'zero');
    const results = bestLocumDates(profile, snapshot, settingsFor(), 'rowan', '2026-11-09', '2026-11-29', LONG);
    expect(results.length).toBeGreaterThan(3);
    // Owner, 29 November 2026: easiest end result first, then warnings, worsening and date.
    const endRank = (item: typeof results[number]) => Math.max(...item.days.filter(day => day.date >= item.date).map(day => day.after.band === 'Very tired' ? 2 : day.after.band === 'Tired' ? 1 : 0));
    for (let i = 1; i < results.length; i++) {
      const previous = results[i - 1]!, current = results[i]!;
      expect(endRank(current)).toBeGreaterThanOrEqual(endRank(previous));
      if (endRank(current) === endRank(previous)) expect(Number(current.warnings.length > 0)).toBeGreaterThanOrEqual(Number(previous.warnings.length > 0));
      if (endRank(current) === endRank(previous) && Number(current.warnings.length > 0) === Number(previous.warnings.length > 0)) expect(current.worsening).toBeGreaterThanOrEqual(previous.worsening);
      if (endRank(current) === endRank(previous) && Number(current.warnings.length > 0) === Number(previous.warnings.length > 0) && current.worsening === previous.worsening) expect(current.date.localeCompare(previous.date)).toBeGreaterThanOrEqual(0);
    }
    expect(results.find(item => item.date === '2026-11-14')!.warnings).toEqual(['2 weekends in a row (limit 1 in 2)', 'Too soon after nights']);
    const nights = bestLocumDates(profile, snapshot, settingsFor(), 'rowan', '2026-11-09', '2026-11-29', NIGHT);
    expect(nights.find(item => item.date === '2026-11-13')!.warnings).toEqual(expect.arrayContaining(['5 nights in a row (limit 4)']));
  });

  it('scores a custom twilight 17:00 to 23:00 by its own hours, even when edited from the night', () => {
    const snapshot = rotaFor(ids), profile = profileFor(ids, RULES);
    run(snapshot, 'rowan', '2026-11-14', 9, 'zero');
    for (const base of [DAY, NIGHT]) {
      const result = checkLocumDate(profile, snapshot, settingsFor(), 'rowan', '2026-11-18', { ...base, start: '17:00', end: '23:00' });
      const day = result.days.find(item => item.date === '2026-11-18')!;
      const carried = result.days.find(item => item.date === '2026-11-17')!.after.workload;
      expect(day.after.workload - carried * 0.8, base.name).toBeCloseTo(6, 6);
      expect(day.after.sleepDebt, base.name).toBe(0);
    }
    const saturday = checkLocumDate(profile, snapshot, settingsFor(), 'rowan', '2026-11-21', { ...DAY, start: '17:00', end: '23:00' });
    const sat = saturday.days.find(item => item.date === '2026-11-21')!, fri = saturday.days.find(item => item.date === '2026-11-20')!;
    expect(sat.after.workload - fri.after.workload * 0.8).toBeCloseTo(7.5, 6);
  });
});

describe('Locum checker page', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); replaceWorkspace(emptyWorkspace()); });
  async function renderPage(today: string, shape: (snapshot: RotaSnapshot) => void, bankHolidays: string[] = []): Promise<string> {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${today}T12:00:00Z`));
    const ids = ['rowan', 'ellis', 'hart', 'moss'];
    const snapshot = rotaFor(ids), profile = profileFor(ids, RULES);
    shape(snapshot);
    const ws: Workspace = { ...emptyWorkspace(), profile, me: 'rowan', swapFinder: { settings: settingsFor({ bankHolidays }), snapshot } } as Workspace;
    replaceWorkspace(ws);
    // The minimal DOM has no <select> options list; React only reads it to mark the chosen option.
    const create = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = create(tag);
      if (tag.toLowerCase() === 'select') Object.defineProperty(node, 'options', { value: [] });
      return node;
    }) as typeof document.createElement);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host as unknown as Element);
    await act(async () => { root.render(createElement(LocumCheckPage)); });
    const text = host.textContent ?? '';
    await act(async () => { root.unmount(); });
    return text;
  }

  it('shows the verdict, month calendar and decision-aid line without scores', async () => {
    const text = await renderPage('2026-11-13', snapshot => { run(snapshot, 'rowan', '2026-11-09', 4, 'nt'); run(snapshot, 'rowan', '2026-11-13', 4, 'zero'); });
    expect(text).toContain('Locum checker');
    expect(text).toContain('Is this date OK?');
    expect(text).toContain('When’s best?');
    expect(text).toContain('This shows the pattern of the rota, not how anyone actually feels.');
    expect(text).toContain('November 2026');
    expect(text).toContain('More tired because of the locum');
    expect(text).not.toMatch(/\d+\.\d|workload|debt/i);
  });

  it('keeps the strain reason in the verdict', async () => {
    // Default shift is the night and the default date is today: a 3rd night after two.
    const text = await renderPage('2026-11-11', snapshot => { run(snapshot, 'rowan', '2026-11-09', 2, 'nt'); run(snapshot, 'rowan', '2026-11-11', 4, 'zero'); });
    expect(text).toContain('Very tired on Wed 11 Nov: 3rd night in a row');
    expect(text).not.toContain('Third night in a row');
  });

  it('labels a bank holiday beside the date on the page', async () => {
    const text = await renderPage('2026-11-11', snapshot => { run(snapshot, 'rowan', '2026-11-09', 2, 'zero'); run(snapshot, 'rowan', '2026-11-12', 3, 'zero'); }, ['2026-11-11']);
    expect(text).toContain('Fine: lands after a rest, days off after it (bank holiday)');
  });

  it('does not describe an in-post blank bank holiday as missing rota information', async () => {
    const date = '2026-11-11';
    const text = await renderPage('2026-11-11', snapshot => { snapshot.days.rowan![date] = { status: 'blank' }; }, [date]);
    expect(text).not.toContain('No rota information for you on Wed 11 Nov');
  });

  it('labels an imported blank bank holiday as Off in the locum month', () => {
    const date = '2026-11-11';
    const profile = profileFor(['rowan']);
    const snapshot = rotaFor(['rowan']);
    snapshot.days.rowan![date] = { status: 'blank' };
    const month = locumMonth(profile, snapshot, 'rowan', '2026-11-12', DAY, [date], date, { bankHolidays: [date] } as SwapSettings);
    expect(month.days.find(item => item?.date === date)).toMatchObject({ label: 'Off', noInfo: false });
  });
});
