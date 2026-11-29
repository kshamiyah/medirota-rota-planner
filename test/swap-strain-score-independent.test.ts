/**
 * Independent tester checks for the swap strain score round (docs/swap-strain-score-brief.md).
 * All rota data is invented here; made-up names and places only.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { addDays, dateRange, weekday } from '../src/engine/calendar';
import { checkSwapsTogether, findSwaps, type RotaSnapshot, type SnapshotDay, type SwapPlan, type SwapRequest, type SwapSettings, type SwapUnit } from '../src/engine/swaps';
import { combinedSwapStrainScore, strainDays, summariseSwapStrainChanges, swapStrainScore } from '../src/engine/strain';
import { additionalMoveLines, optionBadge, optionHeadline, optionRows, twoStepLines } from '../src/app/swapResultsView';
import { makeShareContent, shareText } from '../src/app/swapShare';
import { Results, SwapOptionList } from '../src/app/pages/FindSwaps';
import type { Profile, Rule } from '../src/engine/types';
import { blankSnapshot, off, stage2Profile, stage2Settings, work } from './swaps-stage2-helpers';

const MONDAY = '2026-11-02';
const NAMES: Record<string, string> = { rowan: 'Dr Rowan', ellis: 'Dr Ellis', hart: 'Dr Hart', moss: 'Dr Moss', vale: 'Dr Vale', quinn: 'Dr Quinn', hayes: 'Dr Hayes' };
const IDS = Object.keys(NAMES);
const PLACE = 'Larch ward';
const name = (id: string) => NAMES[id] ?? id;
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/&quot;/g, '"');
const rank = (score: string) => ['Low', 'Medium', 'High'].indexOf(score);
const SETTINGS: SwapSettings = { weekendDayActivities: [], hoursTolerance: 1, maxChain: 3, minDoctors: [0, 0, 0, 0, 0, 0, 0], minDoctorsBankHoliday: 0, bankHolidays: [], regularDaysOff: {}, excluded: [] };

function profileFor(rules: Rule[] = []): Profile {
  return {
    name: 'Invented department',
    shiftTypes: [{ id: 'nt', name: 'Night', start: '20:00', end: '08:30' }, { id: 'ld', name: 'Long day', start: '08:00', end: '20:30' }, { id: 'dj', name: 'Day job', start: '08:00', end: '17:30' }],
    roles: [{ id: 'larch', name: PLACE }], groups: [], staff: IDS.map(id => ({ id, name: NAMES[id]!, groupIds: [], fte: 1 })), demands: [], rules, fairness: [],
  };
}
const LONG: SnapshotDay = { status: 'longDay', activity: PLACE, sessions: ['am', 'pm'] };
const ZERO: SnapshotDay = { status: 'zero', activity: 'Zero Day' };
/** Eight imported weeks from Mon 2 Nov: weekday day jobs, weekends off, then no day jobs from `restFrom` to Sun 20 Dec. */
function rota(restFrom: string): RotaSnapshot {
  const snapshot: RotaSnapshot = { days: {}, importedAt: {} };
  for (let w = 0; w < 8; w++) snapshot.importedAt[addDays(MONDAY, w * 7)] = '2026-11-01T09:00:00.000Z';
  for (const id of IDS) {
    snapshot.days[id] = {};
    for (const date of dateRange(MONDAY, addDays(MONDAY, 55))) {
      snapshot.days[id][date] = weekday(date) < 5 && !(date >= restFrom && date <= '2026-12-20') ? { status: 'dayJob', activity: PLACE, sessions: ['am', 'pm'] } : { ...ZERO };
    }
  }
  return snapshot;
}
const longDays = (snapshot: RotaSnapshot, id: string, dates: string[]) => { for (const date of dates) snapshot.days[id]![date] = { ...LONG }; };
const askFor = (leaveDates: string[], patch: Partial<SwapRequest> = {}): SwapRequest => ({ staffId: 'rowan', leaveDates, leaveType: 'annual', today: '2026-10-01', ...patch });

/** Everyone rested. Dr Rowan's long day on Mon 30 Nov; Dr Ellis has a long day on Wed 9 Dec. */
function rested() {
  const snapshot = rota('2026-11-23');
  longDays(snapshot, 'rowan', ['2026-11-30']);
  longDays(snapshot, 'ellis', ['2026-12-09']);
  return { profile: profileFor(), snapshot, leave: ['2026-11-30'] };
}
/** Dr Rowan's long day on Mon 30 Nov. Dr Ellis's long day on Fri 11 Dec ends Dr Rowan's run of long days from Mon 7 Dec. */
function requesterTired() {
  const snapshot = rota('2026-11-23');
  longDays(snapshot, 'rowan', ['2026-11-30', ...dateRange('2026-12-07', '2026-12-10')]);
  longDays(snapshot, 'ellis', ['2026-12-11']);
  return { profile: profileFor(), snapshot, leave: ['2026-11-30'] };
}
/** Dr Rowan's long day on Fri 27 Nov ends Dr Ellis's run of long days from Mon 23 Nov. */
function colleagueTired(rowanRun: boolean) {
  const snapshot = rota('2026-11-16');
  longDays(snapshot, 'rowan', ['2026-11-27']);
  longDays(snapshot, 'ellis', dateRange('2026-11-23', '2026-11-26'));
  longDays(snapshot, 'ellis', [rowanRun ? '2026-12-11' : '2026-12-09']);
  if (rowanRun) longDays(snapshot, 'rowan', dateRange('2026-12-07', '2026-12-10'));
  return { profile: profileFor(), snapshot, leave: ['2026-11-27'] };
}
const rowsFor = (fixture: ReturnType<typeof rested>) => {
  const result = findSwaps(fixture.profile, fixture.snapshot, SETTINGS, askFor(fixture.leave));
  return { result, rows: optionRows(result.plans, 'all', {}, false, undefined, { profile: fixture.profile, snapshot: fixture.snapshot, bankHolidays: [], requesterId: 'rowan' }) };
};
const rowGivingBack = (rows: ReturnType<typeof rowsFor>['rows'], date: string) => rows.find(row => row.plan.chains[0]!.links[1]!.gives.dates[0] === date)!;

describe('1. score Low, Medium and High, with one line naming the worst-off person, date and reason', () => {
  it('catches extra nights early in the window even when the requester is already Very tired at the end', () => {
    const fixture = rested();
    for (const date of dateRange('2026-12-07', '2026-12-10')) fixture.snapshot.days.rowan![date] = { status: 'night', activity: 'Night', sessions: ['night'] };
    for (const date of dateRange('2026-11-23', '2026-11-25')) fixture.snapshot.days.ellis![date] = { status: 'night', activity: 'Night', sessions: ['night'] };
    const plan: SwapPlan = {
      chains: [{ links: [
        { staffId: 'rowan', gives: { kind: 'longDay', staffId: 'rowan', activity: PLACE, dates: ['2026-11-30'], dayType: 'weekday', hours: 12.5 } },
        { staffId: 'ellis', gives: { kind: 'nightBlock', staffId: 'ellis', activity: 'Night', dates: dateRange('2026-11-23', '2026-11-25'), dayType: 'weekday', hours: 12.5 } },
      ], payDifferent: false }], people: 1, shiftsMoved: 4, cleared: [], remaining: [], warnings: [],
    };
    expect(strainDays(fixture.profile, fixture.snapshot, 'rowan', '2026-12-10', '2026-12-10').at(-1)?.band).toBe('Very tired');
    const score = swapStrainScore(fixture.profile, fixture.snapshot, plan, [], 'rowan');
    expect(score.score).toBe('High');
    expect(score.line).toBe('Strain: 🔴 High. Wed 25 Nov would be your 3rd night in a row.');
  });

  it('Low: no one ends up more tired', () => {
    const { rows } = rowsFor(rested());
    expect(rows[0]!.strainScore).toBe('Low');
    expect(rows[0]!.strainLine).toBe('Strain: 🟢 Low. No one ends up more tired.');
  });

  it('a later high day takes precedence over a tired day in the window', () => {
    const { rows } = rowsFor(colleagueTired(true));
    const row = rowGivingBack(rows, '2026-11-25');
    expect(row.strainScore).toBe('High');
    expect(row.strainLine).toMatch(/^Strain: 🔴 High\. /);
  });

  it('High: names the worst-off colleague, the date and the reason, and counts the others', () => {
    const { rows } = rowsFor(colleagueTired(false));
    const row = rowGivingBack(rows, '2026-12-09');
    expect(row.strainScore).toBe('High');
    expect(row.strainLine).toBe('Strain: 🔴 High. Dr Ellis would be very tired on Fri 27 Nov (5th working day in a row), and 1 other would be more tired.');
  });

  it('High for the requester reads "Fri 11 Dec would be your 5th working day in a row"', () => {
    const { rows } = rowsFor(requesterTired());
    expect(rows[0]!.strainScore).toBe('High');
    expect(rows[0]!.strainLine).toBe('Strain: 🔴 High. Fri 11 Dec would be your 5th working day in a row.');
    const both = rowGivingBack(rowsFor(colleagueTired(true)).rows, '2026-12-11');
    expect(both.strainLine).toBe('Strain: 🔴 High. Dr Ellis would be very tired on Fri 27 Nov (5th working day in a row), and 1 other would be more tired.');
  });

  it('Medium says "tired", High says "very tired", and "and N others" is plural', () => {
    const profile = profileFor();
    const medium = summariseSwapStrainChanges(profile, [{ staffId: 'hart', before: 'Fine', after: 'Tired', date: 'Thu 3 Dec', reason: 'Long days close together' }], [], 0, 'rowan');
    expect(medium.line).toBe('Strain: 🟡 Medium. Dr Hart would be tired on Thu 3 Dec (long days close together).');
    const high = summariseSwapStrainChanges(profile, [
      { staffId: 'hart', before: 'Fine', after: 'Tired', date: 'Thu 3 Dec', reason: 'Busy run of shifts' },
      { staffId: 'moss', before: 'Tired', after: 'Very tired', date: 'Fri 4 Dec', reason: '2nd night in a row' },
      { staffId: 'rowan', before: 'Fine', after: 'Tired', date: 'Sat 5 Dec', reason: 'Busy run of shifts' },
    ], [], 0, 'rowan');
    expect(high.line).toBe('Strain: 🔴 High. Dr Moss would be very tired on Fri 4 Dec (2nd night in a row), and 2 others would be more tired.');
    expect(`${medium.line} ${high.line}`).not.toMatch(/\b(he|she|his|her)\b|—/i);
  });
});

describe('2. page, share text and chat show the same score and line', () => {
  it('the option list, share text and engine score agree for every option', () => {
    const fixture = colleagueTired(true);
    const { result, rows } = rowsFor(fixture);
    expect(new Set(rows.map(row => row.strainScore))).toEqual(new Set(['Low', 'High']));
    const html = decode(renderToStaticMarkup(createElement(SwapOptionList, { rows, staff: fixture.profile.staff, requesterId: 'rowan', onSelect: () => {} })));
    expect([...html.matchAll(/<small class="strain-line">([^<]*)<\/small>/g)].map(match => match[1])).toEqual(rows.map(row => row.strainLine));
    const content = makeShareContent({
      plans: result.plans, filter: 'all', requesterId: 'rowan', requesterName: 'Dr Rowan', nameFor: name,
      covered: [{ dates: fixture.leave, activity: PLACE, kind: 'longDay' }], existingShortages: [], limit: 'all',
      strain: { profile: fixture.profile, snapshot: fixture.snapshot, bankHolidays: [] },
    });
    const text = shareText(content);
    const shared = text.split('\n').filter(line => /^Option \d+: Strain: /.test(line)).map(line => line.replace(/^Option \d+: /, ''));
    expect(shared).toHaveLength(rows.length);
    expect(new Set(shared)).toEqual(new Set(rows.map(row => row.strainLine)));
    for (const row of rows) expect(swapStrainScore(fixture.profile, fixture.snapshot, row.plan, [], 'rowan')).toMatchObject({ score: row.strainScore, line: row.strainLine });
    const shareRows = content.sections.flatMap(section => section.rows);
    expect(shareRows.length).toBeGreaterThan(0);
    for (const row of shareRows) {
      expect(rows.map(item => optionHeadline(item.plan, 'rowan', name))).toContain(row.headline);
      expect(text).toContain(`\n${row.headline}\n`);
    }
  });
});

describe('3. page: one headline and one score line per card, per-person lines under "Show everyone\'s changes"', () => {
  it('list rows and the open card', () => {
    const fixture = colleagueTired(true);
    const { result, rows } = rowsFor(fixture);
    const html = decode(renderToStaticMarkup(createElement(Results, {
      result, staff: fixture.profile.staff, requesterId: 'rowan', snapshot: fixture.snapshot, settings: SETTINGS, profile: fixture.profile,
      leaveDates: fixture.leave, decline: () => {}, findLongDay: () => {}, loadMore: () => {}, loading: false, go: () => {}, hasChosenPeople: false, changeAnswers: () => {},
    })));
    const buttons = html.split('<button type="button" class="swap-option-row"').slice(1).map(part => part.split('</button>')[0]!);
    expect(buttons).toHaveLength(rows.length);
    buttons.forEach((button, index) => {
      expect(button.match(/class="swap-headline"/g)).toHaveLength(1);
      expect(button).toContain(optionHeadline(rows[index]!.plan, 'rowan', name));
      expect(button.match(/class="strain-line"/g)).toHaveLength(1);
      expect(button).not.toMatch(/●|▲|■/);
    });
    const detail = html.slice(html.indexOf('class="swap-option-detail"'));
    expect(detail.match(/class="strain-score"/g)).toHaveLength(1);
    expect(detail).toContain(`<p class="strain-score">${rows[0]!.strainLine}</p>`);
    const everyone = detail.indexOf("<summary>Show everyone's changes</summary>");
    expect(everyone).toBeGreaterThan(-1);
    expect(rows[0]!.strainLines?.length).toBeGreaterThan(0);
    for (const line of rows[0]!.strainLines!) {
      expect(detail.indexOf(line)).toBeGreaterThan(everyone);
      expect(detail.slice(0, everyone)).not.toContain(line);
    }
  });
});

describe('4. plain headline for normal, chain, leave and two-step options', () => {
  const unit = (staffId: string, date: string, kind: SwapUnit['kind'] = 'longDay', dates = [date]): SwapUnit => ({ kind, staffId, activity: PLACE, dates, dayType: 'weekday', hours: 12.5 });
  const plan = (links: [string, SwapUnit][], patch: Partial<SwapPlan> = {}): SwapPlan => ({
    chains: [{ links: links.map(([staffId, gives]) => ({ staffId, gives })), payDifferent: false }], people: links.length - 1, shiftsMoved: links.length, cleared: [], remaining: [], warnings: [], ...patch,
  });

  it('normal: who covers you and what you give back', () => {
    const { rows } = rowsFor(rested());
    expect(optionHeadline(rows[0]!.plan, 'rowan', name)).toBe("Dr Ellis covers you. You give back Dr Ellis's long day on Wed 9 Dec.");
  });

  it('chain: who covers whom, then what you give back', () => {
    const chain = plan([['rowan', unit('rowan', '2026-11-30')], ['hart', unit('hart', '2026-12-08')], ['ellis', unit('ellis', '2026-12-09')]]);
    expect(optionHeadline(chain, 'rowan', name)).toBe("Dr Hart covers you, Dr Ellis covers Dr Hart on Tue 8 Dec. You give back Dr Ellis's long day on Wed 9 Dec.");
  });

  it('nights: consecutive dates read "to"; day jobs to request as leave get their own sentence', () => {
    const nights = plan([['rowan', unit('rowan', '2026-11-30', 'nightBlock', dateRange('2026-11-30', '2026-12-03'))], ['ellis', unit('ellis', '2026-12-14', 'nightBlock', dateRange('2026-12-14', '2026-12-17'))]], {
      leaveRequests: [{ date: '2026-12-01', activity: 'Fern Clinic' }],
      movedShifts: [{ fromStaffId: 'ellis', toStaffId: 'rowan', date: '2026-12-01', activity: 'Fern Clinic', kind: 'dayJob' }],
    });
    expect(optionHeadline(nights, 'rowan', name)).toBe("Dr Ellis covers your nights Mon 30 Nov to Thu 3 Dec. Return Dr Ellis's nights Mon 14 to Thu 17 Dec. You take Dr Ellis's day job on Tue 1 Dec and request it as leave.");
  });

  it('groups extra shifts for the same person and kind into consecutive ranges or a date list', () => {
    const moves = ['2027-03-22', '2027-03-23', '2027-03-24', '2027-03-25', '2027-03-26'].map(date => ({ fromStaffId: 'rowan', toStaffId: 'hart', date, activity: PLACE, kind: 'dayJob' as const }));
    const grouped = plan([['rowan', unit('rowan', '2027-03-22')], ['ellis', unit('ellis', '2027-03-23')]], { movedShifts: moves });
    expect(additionalMoveLines(grouped, 'rowan', name)).toEqual(['Dr Hart also takes your day jobs Mon 22 to Fri 26 Mar.']);
    expect(optionHeadline(grouped, 'rowan', name)).toContain('Dr Hart also takes 5 of your day jobs.');
    grouped.movedShifts = [moves[0]!, moves[2]!, moves[4]!];
    expect(additionalMoveLines(grouped, 'rowan', name)).toEqual(['Dr Hart also takes your day jobs Mon 22, Wed 24 and Fri 26 Mar.']);
  });

  it('two steps: concise headlines retain all requester work dates and the First/Then lines keep the order', () => {
    const { profile, snapshot } = longDayCrowd(8);
    const result = findSwaps(profile, snapshot, { ...stage2Settings({ minDoctors: [0, 0, 0, 0, 0, 0, 0], minDoctorsBankHoliday: 0 }), maxChain: 2 }, crowdAsk());
    const two = result.twoStepPlans!.find(item => item.chains[0]!.links[1]!.staffId === 'ellis')!;
    const crowdName = (id: string) => profile.staff.find(person => person.id === id)!.name;
    expect(optionHeadline(two, 'rowan', crowdName)).toContain("plus Dr Moss's long day Wed 9 Dec");
    expect(optionHeadline(two, 'rowan', crowdName)).not.toContain('more shift');
    expect(twoStepLines(two, 'rowan', crowdName).slice(0, 2)).toEqual(["First: Dr Moss covers Dr Ellis's Birch Ward long day on Mon 30 Nov", "Then: Dr Ellis takes your Delivery Suite long day on Mon 30 Nov; you take Dr Ellis's Delivery Suite long day on Tue 8 Dec"]);
  });
});

describe('5. check together: the combined score is never lower than any single option', () => {
  it('for every pair of options, and in checkSwapsTogether', () => {
    const fixture = colleagueTired(true);
    const { rows } = rowsFor(fixture);
    for (const a of rows) for (const b of rows) {
      const combined = combinedSwapStrainScore(fixture.profile, fixture.snapshot, [a.plan, b.plan], [], 'rowan');
      expect(rank(combined.score)).toBeGreaterThanOrEqual(Math.max(rank(a.strainScore!), rank(b.strainScore!)));
    }
    longDays(fixture.snapshot, 'rowan', ['2026-12-02']);
    longDays(fixture.snapshot, 'hart', ['2026-12-16']);
    const first = rowGivingBack(rows, '2026-12-11').plan;
    const second = findSwaps(fixture.profile, fixture.snapshot, SETTINGS, askFor(['2026-12-02'], { askMode: 'only', askStaffIds: ['hart'] })).plans[0]!;
    const together = checkSwapsTogether(fixture.profile, fixture.snapshot, SETTINGS, { requesterId: 'rowan', leaveDates: ['2026-11-27', '2026-12-02'], leaveType: 'annual', plans: [first, second], labels: ['S1-1', 'S2-1'] });
    expect(together.verdict).not.toBe("Can't do all of these");
    const singles = [first, second].map(item => swapStrainScore(fixture.profile, fixture.snapshot, item, [], 'rowan').score);
    expect(rank(together.strainScore!)).toBeGreaterThanOrEqual(Math.max(...singles.map(rank)));
    expect(together.strainLine).toMatch(/^Strain: (🟢 Low|🟡 Medium|🔴 High)\. /);
    expect(together.strainLine).not.toContain('Dr Rowan');
  });
});

describe('6. a soft weekend target adds a note, never an alert, and leaves plans unchanged', () => {
  it('same plans, order and ruled-out list; only notes differ', () => {
    const make = (soft: boolean) => {
      const fixture = { ...rested(), profile: profileFor(soft ? [{ id: 'weekend-aim', name: 'Weekend aim', type: 'weekendFrequency', hard: false, maxWeekends: 1, inWeekends: 3 } as Rule] : []) };
      fixture.snapshot.days.rowan!['2026-11-30'] = { ...ZERO };
      longDays(fixture.snapshot, 'rowan', ['2026-12-05']);
      longDays(fixture.snapshot, 'ellis', ['2026-11-28', '2026-12-26']);
      fixture.snapshot.days.ellis!['2026-12-09'] = { ...ZERO };
      return fixture;
    };
    const plain = make(false), soft = make(true);
    const before = findSwaps(plain.profile, plain.snapshot, SETTINGS, askFor(['2026-12-05']));
    const after = findSwaps(soft.profile, soft.snapshot, SETTINGS, askFor(['2026-12-05']));
    expect(before.plans.length).toBeGreaterThan(0);
    expect(after.plans.map(({ notes: _notes, ...rest }) => rest)).toEqual(before.plans);
    expect(after.ruledOut).toEqual(before.ruledOut);
    expect(after.clashes).toEqual(before.clashes);
    const noted = after.plans.filter(item => item.notes?.length);
    expect(noted.length).toBeGreaterThan(0);
    for (const item of noted) {
      expect(item.alerts ?? []).toEqual([]);
      expect(optionBadge(item)).toBe('No alerts');
      expect(item.notes!.join(' ')).toMatch(/Weekend aim/);
      expect(item.notes!.join(' ')).not.toMatch(/\b(he|she|his|her)\b|—/i);
    }
  });
});

/** 31 invented doctors. Dr Rowan's Mon 30 Nov long day; Dr Ellis (last in staff order) is blocked only by their own long day that day.
 * The other 28 colleagues are on day jobs on Mon 30 Nov, and Dr Moss is free to cover Dr Ellis. */
function longDayCrowd(crowd = 28) {
  const ids = ['rowan', 'moss', ...Array.from({ length: crowd }, (_, i) => `c${i + 1}`), 'ellis'];
  const profile = stage2Profile(ids, ['Delivery Suite', 'Birch Ward', 'Fern Clinic']);
  const surnames = ['Hart', 'Vale', 'Quinn', 'Hayes'];
  profile.staff.forEach((person, index) => { person.name = NAMES[person.id] ?? `Dr ${surnames[index % 4]} ${index}`; });
  const snapshot = blankSnapshot(ids, 8);
  for (const id of ids) for (const date of Object.keys(snapshot.days[id]!)) off(snapshot, id, date);
  work(snapshot, 'rowan', '2026-11-30', 'longDay', 'Delivery Suite');
  work(snapshot, 'ellis', '2026-11-30', 'longDay', 'Birch Ward');
  work(snapshot, 'ellis', '2026-12-08', 'longDay', 'Delivery Suite');
  work(snapshot, 'moss', '2026-12-09', 'longDay', 'Birch Ward');
  work(snapshot, 'ellis', '2026-12-09', 'dayJob', 'Fern Clinic');
  work(snapshot, 'rowan', '2026-12-21', 'longDay', 'Delivery Suite');
  ids.slice(2, 2 + crowd).forEach((id, i) => {
    work(snapshot, id, '2026-11-30', 'dayJob', 'Fern Clinic');
    work(snapshot, id, i % 2 ? '2026-12-10' : '2026-12-11', 'longDay', 'Delivery Suite');
  });
  return { profile, snapshot };
}
const crowdAsk = (patch: Partial<SwapRequest> = {}) => askFor(['2026-11-30'], { includeTwoStepPlans: true, deadlineMs: 40_000, ...patch });
const NO_MINIMUM = stage2Settings({ maxChain: 2, minDoctors: [0, 0, 0, 0, 0, 0, 0], minDoctorsBankHoliday: 0 });

describe('7. two-step regressions', () => {
  it('long day: the colleague blocked by their own long day is found, even with one plan allowed, and no day-job first steps', () => {
    const { profile, snapshot } = longDayCrowd();
    for (const cap of [50, 1]) {
      const result = findSwaps(profile, snapshot, NO_MINIMUM, crowdAsk({ planLimits: { 2: cap, 3: 0, 4: 0 } }));
      const two = result.twoStepPlans ?? [];
      expect(two.map(item => item.chains[0]!.links[1]!.staffId), `cap ${cap}`).toEqual(['ellis']);
      expect(two[0]!.firstStep).toEqual([expect.objectContaining({ fromStaffId: 'ellis', toStaffId: 'moss', date: '2026-11-30', kind: 'longDay' })]);
      expect(two.flatMap(item => item.firstStep ?? []).some(move => move.kind === 'dayJob')).toBe(false);
    }
  });

  it('night block: a colleague blocked by a day job on the rest day after the block gets a third colleague, with no pay-back for the day job', () => {
    const { profile, snapshot } = nightRest();
    const result = findSwaps(profile, snapshot, NO_MINIMUM, askFor([...NIGHTS, '2026-12-03'], { includeTwoStepPlans: true }));
    const two = (result.twoStepPlans ?? []).find(item => item.chains[0]!.links[1]!.staffId === 'ellis');
    expect(two).toBeDefined();
    expect(two!.firstStep).toEqual([expect.objectContaining({ fromStaffId: 'ellis', toStaffId: 'moss', date: '2026-12-03', activity: 'Fern Clinic', kind: 'dayJob' })]);
    expect((two!.payBackShifts ?? []).some(move => move.fromStaffId === 'moss' || move.toStaffId === 'moss')).toBe(false);
    expect(twoStepLines(two!, 'rowan', name)[0]).toBe("First: Dr Moss covers Dr Ellis's Fern Clinic on Thu 3 Dec");
  });

  it('two-step night blocks never put a first-step day job onto the requester on a cannot-work date', () => {
    const { profile, snapshot } = nightRest();
    const blocked = '2026-12-03';
    const baseline = findSwaps(profile, snapshot, NO_MINIMUM, askFor([...NIGHTS, blocked], { includeTwoStepPlans: true }));
    expect((baseline.twoStepPlans ?? []).some(item => item.chains[0]!.links[1]!.staffId === 'ellis')).toBe(true);
    const result = findSwaps(profile, snapshot, NO_MINIMUM, askFor([...NIGHTS, blocked], { includeTwoStepPlans: true, cantWorkDates: [blocked] }));
    const two = (result.twoStepPlans ?? []).find(item => item.chains[0]!.links[1]!.staffId === 'ellis');
    expect(two).toBeUndefined();
  });

  it('night block: when nobody else is free, the requester takes the rest-day day job as leave', () => {
    const { profile, snapshot } = nightRest();
    work(snapshot, 'moss', '2026-12-03', 'dayJob', 'Fern Clinic');
    const result = findSwaps(profile, snapshot, NO_MINIMUM, askFor([...NIGHTS, '2026-12-03'], { includeTwoStepPlans: true }));
    const two = (result.twoStepPlans ?? []).find(item => item.chains[0]!.links[1]!.staffId === 'ellis');
    expect(two).toBeDefined();
    expect(two!.leaveRequests).toEqual(expect.arrayContaining([{ date: '2026-12-03', activity: 'Fern Clinic' }]));
    expect(twoStepLines(two!, 'rowan', name)[0]).toBe("First: You take Dr Ellis's Fern Clinic on Thu 3 Dec as annual leave");
    expect(optionHeadline(two!, 'rowan', name)).toContain("You take Dr Ellis's day job on Thu 3 Dec and request it as leave.");
  });

  it('long day: pay-back to the third colleague on the day before leave, with 2 alerts and a 6-month balancing pay-back', () => {
    const ids = ['vale', 'ellis', 'hart', ...Array.from({ length: 28 }, (_, i) => `c${i + 1}`)];
    const profile = stage2Profile(ids, ['Delivery Suite', 'Birch Ward', 'Fern Clinic']);
    const surnames = ['Rowan', 'Moss', 'Quinn', 'Hayes'];
    profile.staff.forEach((person, index) => { person.name = NAMES[person.id] ?? `Dr ${surnames[index % 4]} ${index}`; });
    profile.rules = [
      { id: 'max-ld', name: 'Max 4 long days', type: 'maxConsecutive', hard: true, maxDays: 4, work: { shiftTypeIds: ['long'] } },
      { id: 'max-72', name: 'Max 72h', type: 'maxHours', hard: true, hours: 72, windowDays: 7 },
    ];
    const snapshot = blankSnapshot(ids, 30);
    for (const id of ids) for (const date of Object.keys(snapshot.days[id]!)) off(snapshot, id, date);
    // Dr Vale works Mon-Tue day jobs and Wed-Sat long days before Sun 6 Dec so paying Dr Hart back on Sun 6 Dec triggers 2 alerts.
    for (const date of ['2026-11-30', '2026-12-01']) work(snapshot, 'vale', date, 'dayJob', 'Fern Clinic');
    for (const date of ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-07', '2027-05-24']) work(snapshot, 'vale', date, 'longDay', 'Delivery Suite');
    for (const date of ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05']) work(snapshot, 'ellis', date, 'dayJob', 'Fern Clinic');
    work(snapshot, 'ellis', '2026-12-07', 'longDay', 'Birch Ward');
    work(snapshot, 'ellis', '2027-02-15', 'longDay', 'Birch Ward');
    work(snapshot, 'hart', '2026-12-06', 'longDay', 'Birch Ward');
    for (const id of ids.slice(3)) work(snapshot, id, '2026-12-07', 'dayJob', 'Fern Clinic');
    const request: SwapRequest = { staffId: 'vale', leaveDates: ['2026-12-07'], leaveType: 'annual', today: '2026-11-28', includeTwoStepPlans: true };
    const without = findSwaps(profile, snapshot, NO_MINIMUM, { ...request, includeTwoStepPlans: false });
    const result = findSwaps(profile, snapshot, NO_MINIMUM, request);
    expect(result.plans).toEqual(without.plans);
    const two = result.twoStepPlans ?? [];
    expect(two).toHaveLength(1);
    expect(two[0]!.firstStep).toEqual([expect.objectContaining({ fromStaffId: 'ellis', toStaffId: 'hart', date: '2026-12-07', kind: 'longDay' })]);
    expect(two[0]!.payBackShifts).toEqual([
      expect.objectContaining({ fromStaffId: 'hart', toStaffId: 'vale', date: '2026-12-06' }),
      expect.objectContaining({ fromStaffId: 'vale', toStaffId: 'ellis', date: '2027-05-24' }),
    ]);
    expect(two[0]!.alerts).toHaveLength(2);
    const nameFor = (id: string) => profile.staff.find(person => person.id === id)!.name;
    expect(optionHeadline(two[0]!, 'vale', nameFor)).toContain("plus Dr Hart's long day Sun 6 Dec");
    expect(optionHeadline(two[0]!, 'vale', nameFor)).not.toContain('more shift');
  });

  it('normal one-step plans are identical with and without the two-step pass', () => {
    for (const [label, make, request] of [
      ['long day', () => longDayCrowd(), crowdAsk()],
      ['night block', () => nightRest(), askFor([...NIGHTS, '2026-12-03'], { includeTwoStepPlans: true })],
    ] as const) {
      const { profile, snapshot } = make();
      const without = findSwaps(profile, snapshot, NO_MINIMUM, { ...request, includeTwoStepPlans: false });
      const withTwo = findSwaps(profile, snapshot, NO_MINIMUM, request);
      expect(withTwo.plans, label).toEqual(without.plans);
      expect(withTwo.clashes, label).toEqual(without.clashes);
    }
  });
});

const NIGHTS = ['2026-11-30', '2026-12-01', '2026-12-02'];
/** Dr Rowan's three nights from Mon 30 Nov. Dr Ellis has three nights from Mon 14 Dec and a Fern Clinic day job on Thu 3 Dec,
 * the rest day after Dr Rowan's block. The other colleagues work day jobs on the night dates. */
function nightRest() {
  const ids = ['rowan', 'ellis', 'moss', 'hart', 'vale', 'quinn', 'hayes'];
  const profile = stage2Profile(ids, ['Delivery Suite', 'Birch Ward', 'Fern Clinic']);
  profile.staff.forEach(person => { person.name = NAMES[person.id]!; });
  const snapshot = blankSnapshot(ids, 8);
  for (const id of ids) for (const date of Object.keys(snapshot.days[id]!)) off(snapshot, id, date);
  for (const date of NIGHTS) work(snapshot, 'rowan', date, 'night', 'Delivery Suite');
  for (const date of ['2026-12-14', '2026-12-15', '2026-12-16']) work(snapshot, 'ellis', date, 'night', 'Delivery Suite');
  work(snapshot, 'ellis', '2026-12-03', 'dayJob', 'Fern Clinic');
  for (const id of ids.slice(2)) for (const date of NIGHTS) work(snapshot, id, date, 'dayJob', 'Fern Clinic');
  for (const id of ids.slice(3)) work(snapshot, id, '2026-12-03', 'dayJob', 'Fern Clinic');
  return { profile, snapshot };
}
