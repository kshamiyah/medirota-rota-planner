/** Independent tester checks for fix round 5 on generated 40-doctor rotas. Every name and place is invented. */
import { beforeAll, describe, expect, it } from 'vitest';
import { addDays, dateRange, weekday } from '../src/engine/calendar';
import { combinedSwapStrainLines, swapStrainScore } from '../src/engine/strain';
import { checkSwapsTogether, findSwaps, type SwapPlan, type SwapRequest, type SwapUnit } from '../src/engine/swaps';
import { optionHeadline } from '../src/app/swapResultsView';
import { applyDefaultLimitRules, blankSnapshot, mulberry32, off, setDay, stage2Profile, stage2Settings, work } from './swaps-stage2-helpers';

const BASE = ['Ellis', 'Hart', 'Moss', 'Vale', 'Quinn', 'Hayes'];
const ids = Array.from({ length: 40 }, (_, index) => index === 0 ? 'rowan' : `doc${String(index).padStart(2, '0')}`);
const names: Record<string, string> = Object.fromEntries(ids.map((id, index) => [id, index === 0 ? 'Dr Rowan'
  : `Dr ${BASE[(index - 1) % 6]}${index > 6 ? ` ${Math.ceil(index / 6)}` : ''}`]));
const nameFor = (id: string) => names[id]!;
const WARD = 'Invented ward', NIGHTS = 'Invented nights';

/** Twelve weeks from Mon 2 Nov 2026 with a real-shaped trip for Dr Rowan: a weekday long day, a weekend night block and another long day. */
function tripRota(seed: number) {
  const rand = mulberry32(seed);
  const profile = stage2Profile(ids, [WARD, NIGHTS]);
  profile.staff.forEach(person => { person.name = names[person.id]!; });
  if (seed % 2 === 0) applyDefaultLimitRules(profile);
  const snapshot = blankSnapshot(ids, 12);
  const dates = Object.keys(snapshot.days.rowan!).sort();
  for (const id of ids) for (const date of dates) {
    const roll = rand();
    if (weekday(date) >= 5) { if (roll < 0.2) work(snapshot, id, date, 'longDay', WARD); else off(snapshot, id, date); continue; }
    if (roll < 0.45) work(snapshot, id, date, 'dayJob', WARD);
    else if (roll < 0.62) work(snapshot, id, date, 'longDay', WARD);
    else if (roll < 0.65) setDay(snapshot, id, date, 'leave', 'Annual leave');
    else off(snapshot, id, date);
  }
  const block = (id: string, start: string, length: number) => { for (let offset = 0; offset < length; offset++) work(snapshot, id, addDays(start, offset), 'night', NIGHTS); };
  for (const id of ids.slice(1)) block(id, addDays('2026-11-02', Math.floor(rand() * 11) * 7 + (rand() < 0.5 ? 4 : 0)), rand() < 0.5 ? 3 : 4);
  const tripStart = addDays('2026-11-02', 7 * (2 + Math.floor(rand() * 3)) + 1);
  const trip = dateRange(tripStart, addDays(tripStart, 7));
  work(snapshot, 'rowan', tripStart, 'longDay', WARD);
  block('rowan', addDays(tripStart, 3), 3);
  work(snapshot, 'rowan', addDays(tripStart, 7), 'longDay', WARD);
  for (const id of ids.slice(1, 16)) {
    for (const date of trip) if (rand() < 0.6) off(snapshot, id, date);
    block(id, addDays(tripStart, 7 * (2 + Math.floor(rand() * 4)) + 3), 3);
  }
  const leaveDates = trip.filter(date => ['longDay', 'night', 'dayJob'].includes(snapshot.days.rowan![date]!.status));
  const settings = stage2Settings({ maxChain: seed % 3 === 1 ? 3 : 2, minDoctors: [0, 0, 0, 0, 0, 0, 0], minDoctorsBankHoliday: 0 });
  const request: SwapRequest = { staffId: 'rowan', leaveDates, leaveType: 'annual', today: '2026-11-01', cantWorkDates: trip, includeTwoStepPlans: true,
    returnPattern: seed % 3 === 0 ? 'separate' : 'consecutive' };
  return { profile, snapshot, settings, request, result: findSwaps(profile, snapshot, settings, request) };
}

type Receipt = { date: string; owner: string; source: 'chain' | 'firstStep' | 'moved' | 'payBack' };
/** Every shift Dr Rowan works in return, in either step. Day jobs taken as leave and long days still to arrange are not worked. */
function requesterWork(plan: SwapPlan): Receipt[] {
  const out: Receipt[] = [];
  const asLeave = new Set([...(plan.leaveRequests ?? []), ...(plan.toArrange ?? [])].map(item => item.date));
  for (const chain of plan.chains) chain.links.forEach((link, index) => {
    if (chain.sameDay || link.staffId === 'rowan' || chain.links[(index + 1) % chain.links.length]!.staffId !== 'rowan') return;
    for (const date of link.gives.dates) out.push({ date, owner: link.staffId, source: 'chain' });
  });
  for (const move of plan.firstStep ?? []) if (move.toStaffId === 'rowan' && !asLeave.has(move.date)) out.push({ date: move.date, owner: move.fromStaffId, source: 'firstStep' });
  for (const move of plan.movedShifts ?? []) {
    if (move.toStaffId !== 'rowan' || asLeave.has(move.date) || out.some(item => item.date === move.date && item.owner === move.fromStaffId)) continue;
    out.push({ date: move.date, owner: move.fromStaffId, source: 'moved' });
  }
  for (const move of plan.payBackShifts ?? []) if (move.toStaffId === 'rowan') out.push({ date: move.date, owner: move.fromStaffId, source: 'payBack' });
  return out;
}
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const dayLabel = (date: string) => `${WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()]} ${Number(date.slice(8))}`;
/** Named outright ("Sat 16") or inside a named range ("Fri 18 to Sun 20 Dec"). */
function names_(headline: string, date: string) {
  if (new RegExp(`\\b${dayLabel(date)}\\b`).test(headline)) return true;
  for (const match of headline.matchAll(/(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (\d{1,2})[^.;]*? to (Mon|Tue|Wed|Thu|Fri|Sat|Sun) (\d{1,2})/g)) {
    for (let before = 1; before < 10; before++) for (let after = 1; after < 10; after++) {
      if (dayLabel(addDays(date, -before)) === `${match[1]} ${match[2]}` && dayLabel(addDays(date, after)) === `${match[3]} ${match[4]}`) return true;
    }
  }
  return false;
}
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('round 5 tester: headlines on generated 40-doctor trips', () => {
  let runs: ReturnType<typeof tripRota>[] = [];
  beforeAll(() => { runs = Array.from({ length: 6 }, (_, index) => tripRota(index + 1)); }, 300_000);

  it('names every date Dr Rowan works, including several pay-backs to the same colleague, and whose shift each "plus" item is', () => {
    const problems: string[] = [];
    let plans = 0, short = 0, repeatedColleague = 0, payBacks = 0, plusItems = 0;
    runs.forEach(({ result }, run) => {
      for (const plan of [...result.plans, ...(result.twoStepPlans ?? [])]) {
        plans++;
        const headline = optionHeadline(plan, 'rowan', nameFor);
        if (headline.includes('; ')) short++;
        const worked = requesterWork(plan);
        if (worked.some(item => item.source === 'payBack')) payBacks++;
        const perOwner = new Map<string, number>();
        for (const item of worked) perOwner.set(item.owner, (perOwner.get(item.owner) ?? 0) + 1);
        if ([...perOwner.values()].some(count => count > 1)) repeatedColleague++;
        for (const item of worked) if (!names_(headline, item.date)) problems.push(`rota ${run + 1}: ${item.source} on ${item.date} missing from "${headline}"`);
        const plus = /; plus (.*?)(?:;|\.(?: |$))/.exec(headline)?.[1];
        if (plus) for (const match of plus.matchAll(/(\S+) (long days?|nights?|day jobs?)\b/g)) {
          plusItems++;
          const owner = Object.values(names).find(name => plus.includes(`${name}'s ${match[2]}`));
          if (!match[1]!.endsWith("'s") || !owner) problems.push(`rota ${run + 1}: "plus" item without an owner in "${headline}"`);
        }
      }
    });
    expect(problems.slice(0, 5)).toEqual([]);
    expect(plans).toBeGreaterThan(150);
    expect(short).toBeGreaterThan(100);
    expect(repeatedColleague).toBeGreaterThan(50);
    expect(payBacks).toBeGreaterThan(50);
    expect(plusItems).toBeGreaterThan(50);
  });

  it('calls each covered shift by its own kind when one colleague covers a long day and a night block', () => {
    const problems: string[] = [];
    let mixed = 0;
    runs.forEach(({ result }, run) => {
      for (const plan of [...result.plans, ...(result.twoStepPlans ?? [])]) {
        const headline = optionHeadline(plan, 'rowan', nameFor);
        const given = new Map<string, Set<SwapUnit['kind']>>();
        for (const chain of plan.chains) chain.links.forEach((link, index) => {
          if (link.staffId !== 'rowan') return;
          const coverer = chain.links[(index + 1) % chain.links.length]!.staffId;
          given.set(coverer, (given.get(coverer) ?? new Set()).add(link.gives.kind));
        });
        for (const [coverer, kinds] of given) {
          const clause = new RegExp(`${escape(nameFor(coverer))} covers your ([^;.]*)`).exec(headline)?.[1];
          if (!clause) continue;
          if (kinds.size > 1) mixed++;
          if (kinds.has('nightBlock') && !/\bnights?\b/.test(clause)) problems.push(`rota ${run + 1}: nights not named in "${headline}"`);
          if (kinds.has('longDay') && !/\blong days?\b/.test(clause)) problems.push(`rota ${run + 1}: long day not named in "${headline}"`);
          if (!kinds.has('nightBlock') && /\bnights?\b/.test(clause)) problems.push(`rota ${run + 1}: nights named but not covered in "${headline}"`);
        }
      }
    });
    expect(problems.slice(0, 5)).toEqual([]);
    expect(mixed).toBeGreaterThan(20);
  });
});

describe('round 5 tester: headline wording for long real-shaped trips', () => {
  const unit = (staffId: string, kind: SwapUnit['kind'], dates: string[]): SwapUnit => ({ staffId, kind, activity: WARD, dates, dayType: 'weekday', hours: kind === 'nightBlock' ? 36 : 12.5 });
  it('keeps four returns to Dr Ellis and extra shifts from two others, each named with its owner', () => {
    const plan: SwapPlan = {
      chains: [
        { links: [{ staffId: 'rowan', gives: unit('rowan', 'longDay', ['2026-12-15']) }, { staffId: 'ellis', gives: unit('ellis', 'longDay', ['2027-01-12']) }], payDifferent: false },
        { links: [{ staffId: 'rowan', gives: unit('rowan', 'nightBlock', ['2026-12-18', '2026-12-19', '2026-12-20']) }, { staffId: 'ellis', gives: unit('ellis', 'nightBlock', ['2027-02-05', '2027-02-06', '2027-02-07']) }], payDifferent: false },
      ],
      people: 3, shiftsMoved: 12, cleared: [], remaining: [], warnings: [],
      movedShifts: [{ fromStaffId: 'hart', toStaffId: 'rowan', date: '2026-12-02', activity: WARD, kind: 'dayJob' }],
      payBackShifts: [
        { fromStaffId: 'ellis', toStaffId: 'rowan', date: '2027-01-23', activity: WARD },
        { fromStaffId: 'ellis', toStaffId: 'rowan', date: '2027-03-13', activity: WARD },
        { fromStaffId: 'moss', toStaffId: 'rowan', date: '2027-03-20', activity: WARD },
      ],
    };
    const headline = optionHeadline(plan, 'rowan', id => ({ rowan: 'Dr Rowan', ellis: 'Dr Ellis', hart: 'Dr Hart', moss: 'Dr Moss' })[id]!);
    expect(headline).toContain('Dr Ellis covers your long day on Tue 15 Dec and nights Fri 18 to Sun 20 Dec');
    for (const label of ['Wed 2 Dec', 'Tue 12 Jan', 'Sat 23 Jan', 'Fri 5', 'Sat 13 Mar', 'Sat 20 Mar']) expect(headline).toContain(label);
    expect(headline).toContain("Dr Hart's day job");
    expect(headline).toContain("Dr Moss's long day");
    expect(headline).not.toMatch(/long days Tue 15, Fri 18/);
  });
});

describe('round 5 tester: check together never contradicts a single option for people in only one of them', () => {
  /** Two long days of Dr Rowan's a week apart, searched separately so the options can be checked together. */
  function twoSearches(seed: number) {
    const rand = mulberry32(seed);
    const profile = stage2Profile(ids, [WARD, NIGHTS]);
    profile.staff.forEach(person => { person.name = names[person.id]!; });
    const snapshot = blankSnapshot(ids, 10);
    const dates = Object.keys(snapshot.days.rowan!).sort();
    for (const id of ids) for (const date of dates) {
      const roll = rand();
      if (roll < 0.14) work(snapshot, id, date, 'night', NIGHTS);
      else if (roll < 0.36) work(snapshot, id, date, 'longDay', WARD);
      else if (roll < 0.62) work(snapshot, id, date, 'dayJob', WARD);
      else off(snapshot, id, date);
    }
    const first = addDays('2026-11-02', 14 + Math.floor(rand() * 21)), second = addDays(first, 6 + Math.floor(rand() * 4));
    for (const date of [first, second]) work(snapshot, 'rowan', date, 'longDay', WARD);
    const settings = stage2Settings({ maxChain: 2, minDoctors: [0, 0, 0, 0, 0, 0, 0], minDoctorsBankHoliday: 0 });
    const search = (date: string) => findSwaps(profile, snapshot, settings, { staffId: 'rowan', leaveDates: [date], leaveType: 'annual', today: '2026-11-01' }).plans.slice(0, 6);
    return { profile, snapshot, settings, first, second, a: search(first), b: search(second) };
  }
  const people = (plan: SwapPlan) => new Set([...plan.chains.flatMap(chain => chain.links.map(link => link.staffId)),
    ...(plan.movedShifts ?? []).flatMap(move => [move.fromStaffId, move.toStaffId]), ...(plan.payBackShifts ?? []).flatMap(move => [move.fromStaffId, move.toStaffId])]);
  const rank = (band: string) => band === 'Very tired' ? 2 : band === 'Tired' ? 1 : 0;

  it('gives the same per-person line as the single option, and every named change is a day that got more tired', () => {
    const problems: string[] = [];
    let together = 0, compared = 0, raised = 0;
    for (let seed = 1; seed <= 10; seed++) {
      const { profile, snapshot, settings, first, second, a, b } = twoSearches(seed);
      for (const planA of a) for (const planB of b) {
        const checked = checkSwapsTogether(profile, snapshot, settings, { requesterId: 'rowan', leaveDates: [first, second], leaveType: 'annual', plans: [planA, planB] });
        if (checked.verdict === "Can't do all of these") continue;
        together++;
        expect(checked.strain).toEqual(combinedSwapStrainLines(profile, snapshot, [planA, planB], settings.bankHolidays).lines);
        const inA = people(planA), inB = people(planB);
        for (const [plan, own, other] of [[planA, inA, inB], [planB, inB, inA]] as const) {
          const single = swapStrainScore(profile, snapshot, plan, settings.bankHolidays, 'rowan').lines;
          for (const id of own) {
            if (other.has(id)) continue;
            compared++;
            const line = (lines: string[]) => lines.find(item => item.startsWith(`${names[id]}:`));
            if (line(single) !== line(checked.strain)) problems.push(`seed ${seed}: ${line(single)} versus ${line(checked.strain)}`);
          }
        }
        for (const line of checked.strain) {
          if (line.endsWith(': no day more tired')) continue;
          const parts = /: \S (Fine|Tired|Very tired) to \S (Fine|Tired|Very tired) on (Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} [A-Z][a-z]{2}$/.exec(line);
          if (!parts || rank(parts[2]!) <= rank(parts[1]!)) problems.push(`seed ${seed}: not a day-by-day increase: ${line}`);
          else raised++;
        }
      }
    }
    expect(problems.slice(0, 5)).toEqual([]);
    expect(together).toBeGreaterThan(100);
    expect(compared).toBeGreaterThan(200);
    expect(raised).toBeGreaterThan(20);
  }, 240_000);
});
