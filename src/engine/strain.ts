import { addDays, dateRange, shiftHours, shiftInterval, weekday } from './calendar';
import type { ISODate, Profile, ShiftType } from './types';
import type { RotaSnapshot, SnapshotDay } from './swaps';
import { isBankHolidayOff } from './bankHolidayOff';

const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th"}`;
/** Central tuning point for the strain model. */
export const STRAIN_SETTINGS = {
  nightMultiplier: 1.5, weekendMultiplier: 1.25, workingCarry: 0.8, restCarry: 0.6,
  travelHoursEachWay: 1, windDownHours: 1, sleepNeedHours: 8, nightSleepCap: 9,
  postNightSleepCap: 7, postNightSleepFactor: 0.75, offRecoveryFraction: 0.45,
  offRecoveryMinimumHours: 2, tiredDebtHours: 4, veryTiredDebtHours: 8,
  warmupDays: 28,
} as const;

export type StrainBand = 'Fine' | 'Tired' | 'Very tired';
export type SwapStrainScore = 'Low' | 'Medium' | 'High';
export interface DayStrain { date: ISODate; band: StrainBand; reason?: string; workload: number; sleepDebt: number; }
export interface StrainLine { staffId: string; before: DayStrain; after: DayStrain; worsening: number; }
export interface AddedShift { date: ISODate; shift: ShiftType; }
const WORK = new Set(['night', 'longDay', 'partShift', 'dayJob']);
const bandScore = (band: StrainBand) => band === 'Very tired' ? 2 : band === 'Tired' ? 1 : 0;
export const strainSeverity = (day: DayStrain) => bandScore(day.band) * 100 + Math.min(99, day.workload) * 0.25 + Math.min(32, day.sleepDebt) * 0.5;

export interface SwapStrainSummary { score: SwapStrainScore; line: string; lines: string[]; worsening: number }
export interface SwapStrainChange { staffId: string; before: StrainBand; after: StrainBand; date: string; dateOrder?: ISODate; reason?: string; severity?: number }

/** "Fri 25 Dec would be your 4th working day in a row." for the requester; "Dr Ellis would be tired on Fri 4 Dec (5th working day in a row)." for others. */
function strainSentence(name: string | undefined, band: StrainBand, date: string, reason = ''): string {
  const words = reason ? `${reason[0]!.toLocaleLowerCase('en-GB')}${reason.slice(1)}` : '';
  if (name === undefined) {
    if (/^\d+(st|nd|rd|th) (working day|night) in a row$/.test(words)) return `${date} would be your ${words}`;
    return `You would be ${band.toLocaleLowerCase('en-GB')} on ${date}${words ? ` (${words})` : ''}`;
  }
  return `${name} would be ${band.toLocaleLowerCase('en-GB')} on ${date}${words ? ` (${words.replace(/\byour\b/g, 'their')})` : ''}`;
}

export function summariseSwapStrainChanges(profile: Profile, changes: SwapStrainChange[], lines: string[] = [], worsening = 0, requesterId?: string): SwapStrainSummary {
  const changed = changes.filter(item => bandScore(item.after) > bandScore(item.before));
  if (!changed.length) return { score: 'Low', line: 'Strain: 🟢 Low. No one ends up more tired.', lines, worsening };
  const worstRank = Math.max(...changed.map(item => bandScore(item.after)));
  const worst = changed.filter(item => bandScore(item.after) === worstRank).sort((a, b) => {
    const severity = (b.severity ?? -Infinity) - (a.severity ?? -Infinity);
    if (Number.isFinite(severity) && severity) return severity;
    if (requesterId && (a.staffId === requesterId) !== (b.staffId === requesterId)) return a.staffId === requesterId ? -1 : 1;
    const dateOrder = (a.dateOrder ?? a.date).localeCompare(b.dateOrder ?? b.date);
    if (dateOrder) return dateOrder;
    const indexA = profile.staff.findIndex(person => person.id === a.staffId), indexB = profile.staff.findIndex(person => person.id === b.staffId);
    return indexA - indexB;
  })[0]!;
  const score: SwapStrainScore = worst.after === 'Very tired' ? 'High' : 'Medium';
  const emoji = score === 'High' ? '🔴' : '🟡';
  const name = worst.staffId === requesterId ? undefined : profile.staff.find(person => person.id === worst.staffId)?.name ?? 'Doctor';
  const extras = new Set(changed.map(item => item.staffId)).size - 1;
  const others = extras ? `, and ${extras} other${extras === 1 ? '' : 's'} would be more tired` : '';
  return { score, line: `Strain: ${emoji} ${score}. ${strainSentence(name, worst.after, worst.date, worst.reason)}${others}.`, lines, worsening };
}

/** Short, shared score for option cards, share text and chat. */
export function swapStrainScore(profile: Profile, snapshot: RotaSnapshot, plan: Parameters<typeof swapStrainLines>[2], bankHolidays: ISODate[] = [], requesterId?: string): SwapStrainSummary {
  const details = strainComparison(profile, snapshot, plan, bankHolidays);
  return summariseSwapStrainChanges(profile, details.changes, details.lines, details.worsening, requesterId);
}

export function combinedSwapStrainScore(profile: Profile, snapshot: RotaSnapshot, plans: Parameters<typeof swapStrainLines>[2][], bankHolidays: ISODate[] = [], requesterId?: string): SwapStrainSummary {
  const combined = swapStrainScore(profile, snapshot, {
    chains: plans.flatMap(plan => plan.chains),
    movedShifts: plans.flatMap(plan => plan.movedShifts ?? []),
    payBackShifts: plans.flatMap(plan => plan.payBackShifts ?? []),
  }, bankHolidays, requesterId);
  const rank = (score: SwapStrainScore) => score === 'High' ? 2 : score === 'Medium' ? 1 : 0;
  const strongestSingle = plans.map(plan => swapStrainScore(profile, snapshot, plan, bankHolidays, requesterId)).sort((a, b) => rank(b.score) - rank(a.score))[0];
  return strongestSingle && rank(strongestSingle.score) > rank(combined.score) ? { ...strongestSingle, lines: combined.lines, worsening: combined.worsening } : combined;
}

function shiftFor(profile: Profile, day: SnapshotDay): ShiftType | undefined {
  const activity = (day.activity ?? '').toLocaleLowerCase('en-GB');
  const shifts = profile.shiftTypes;
  const matches = shifts.find(s => s.name.toLocaleLowerCase('en-GB') === activity || s.id.toLocaleLowerCase('en-GB') === activity);
  if (matches) return matches;
  if (day.status === 'night') return shifts.find(s => s.end <= s.start || /night/i.test(`${s.id} ${s.name}`)) ?? [...shifts].sort((a,b) => shiftHours(b)-shiftHours(a))[0];
  if (day.status === 'longDay') return shifts.find(s => /long/i.test(`${s.id} ${s.name}`)) ?? [...shifts].sort((a,b) => shiftHours(b)-shiftHours(a))[0];
  // "Long day" also contains "day": a day job is a daytime shift under 11 hours, as in the swap engine.
  const dayShifts = shifts.filter(s => s.end > s.start && shiftHours(s) < 11 && !/long|night/i.test(`${s.id} ${s.name}`));
  return dayShifts.find(s => /day|normal/i.test(`${s.id} ${s.name}`)) ?? dayShifts[0] ?? [...shifts].sort((a,b) => shiftHours(a)-shiftHours(b))[0];
}
function percentile(values: number[], p: number): number {
  if (!values.length) return Infinity;
  const sorted = [...values].sort((a,b) => a-b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}
interface BusyInterval { start: number; end: number; night: boolean; }
interface WorkloadDay { hours: number; interval?: BusyInterval; night: boolean; }
interface BaselinePool { tired: number; very: number; runningByStaff: Map<string, Map<ISODate, number>>; }
interface BaselineStrain { tired: number; very: number; running: Map<ISODate, number>; }
const baselineCache = new WeakMap<Profile, WeakMap<RotaSnapshot, Map<string, BaselinePool>>>();

function dayWorkload(profile: Profile, day: SnapshotDay | undefined, date: ISODate, added: AddedShift | undefined, bankHolidays: ReadonlySet<ISODate>): WorkloadDay {
  const shift = added?.shift ?? (day && WORK.has(day.status) ? shiftFor(profile, day) : undefined);
  if (!shift) return { hours: 0, night: false };
  const night = shift.end <= shift.start || /night/i.test(`${shift.id} ${shift.name}`);
  const weekend = weekday(date) >= 5 || bankHolidays.has(date) || (night && weekday(date) === 4);
  const hours = shiftHours(shift) * (night ? STRAIN_SETTINGS.nightMultiplier : 1) * (weekend ? STRAIN_SETTINGS.weekendMultiplier : 1);
  const raw = shiftInterval(date, shift);
  return { hours, interval: { start: raw.start - 60, end: raw.end + 60, night }, night };
}

function baselineStrain(profile: Profile, snapshot: RotaSnapshot, staffId: string, bankHolidays: ReadonlySet<ISODate>): BaselineStrain {
  let bySnapshot = baselineCache.get(profile);
  if (!bySnapshot) { bySnapshot = new WeakMap(); baselineCache.set(profile, bySnapshot); }
  let pools = bySnapshot.get(snapshot);
  if (!pools) { pools = new Map(); bySnapshot.set(snapshot, pools); }
  const cacheKey = [...bankHolidays].sort().join(',');
  let pool = pools.get(cacheKey) as BaselinePool | undefined;
  if (pool) return { tired: pool.tired, very: pool.very, running: pool.runningByStaff.get(staffId) ?? new Map<ISODate, number>() };

  const weeks = Object.keys(snapshot.importedAt).sort();
  const first = weeks[0] ?? '2000-01-01';
  const start = addDays(first, -STRAIN_SETTINGS.warmupDays);
  const end = weeks.length ? addDays(weeks.at(-1)!, 6) : start;
  const allRunning = new Map<string, Map<ISODate, number>>();
  const pooledLoads: number[] = [];
  for (const person of profile.staff) {
    const days = snapshot.days[person.id] ?? {};
    const run = new Map<ISODate, number>();
    const imported = new Set(weeks.flatMap(week => dateRange(week, addDays(week, 6))).filter(date =>
      ((days[date]?.status ?? 'blank') !== 'blank' || isBankHolidayOff(profile, snapshot, { bankHolidays: [...bankHolidays] }, person.id, date)) &&
      (!person.startDate || date >= person.startDate) && (!person.endDate || date <= person.endDate)));
    let value = 0;
    for (const date of dateRange(start, end)) {
      const work = dayWorkload(profile, days[date], date, undefined, bankHolidays);
      value = value * (work.interval ? STRAIN_SETTINGS.workingCarry : STRAIN_SETTINGS.restCarry) + work.hours;
      run.set(date, value);
      if (imported.has(date)) pooledLoads.push(value);
    }
    allRunning.set(person.id, run);
  }
  pool = { tired: percentile(pooledLoads, 2 / 3), very: percentile(pooledLoads, 0.9), runningByStaff: allRunning };
  pools.set(cacheKey, pool);
  return { tired: pool.tired, very: pool.very, running: pool.runningByStaff.get(staffId) ?? new Map<ISODate, number>() };
}

function sleepForDate(date: ISODate, days: Record<ISODate, SnapshotDay>, profile: Profile, added: Map<ISODate, AddedShift>, debt: number): number {
  const today = dayWorkload(profile, days[date], date, added.get(date), new Set());
  const dayStart = Date.parse(`${date}T00:00:00Z`) / 60000;
  const windowStart = dayStart - 3 * 60;
  const windowEnd = dayStart + 10 * 60;
  const intervals: BusyInterval[] = [];
  for (const shiftDate of [addDays(date, -1), date]) {
    const item = dayWorkload(profile, days[shiftDate], shiftDate, added.get(shiftDate), new Set());
    if (item.interval) intervals.push(item.interval);
  }
  const clipped = intervals.map(item => ({ start: Math.max(windowStart, item.start), end: Math.min(windowEnd, item.end) }))
    .filter(item => item.end > item.start).sort((a,b) => a.start - b.start);
  let cursor = windowStart, longest = 0;
  for (const item of clipped) { longest = Math.max(longest, item.start - cursor); cursor = Math.max(cursor, item.end); }
  longest = Math.max(longest, windowEnd - cursor);
  let sleep = Math.max(0, longest / 60 - STRAIN_SETTINGS.windDownHours);

  const endedNight = intervals.find(item => item.night && item.end >= dayStart && item.end < dayStart + 12 * 60);
  if (endedNight) {
    const nextBusy = intervals.filter(item => item.start >= endedNight.end).reduce((min, item) => Math.min(min, item.start), dayStart + 20 * 60);
    const free = Math.max(0, nextBusy - endedNight.end - STRAIN_SETTINGS.windDownHours * 60);
    sleep += Math.min(STRAIN_SETTINGS.postNightSleepCap, free / 60) * STRAIN_SETTINGS.postNightSleepFactor;
  }
  const cap = today.interval ? STRAIN_SETTINGS.nightSleepCap : 8 + Math.max(STRAIN_SETTINGS.offRecoveryMinimumHours, STRAIN_SETTINGS.offRecoveryFraction * debt);
  return Math.min(sleep, cap);
}

export function strainDays(profile: Profile, snapshot: RotaSnapshot, staffId: string, from: ISODate, to: ISODate, added: AddedShift[] = [], bankHolidays: ISODate[] = [], baselineSnapshot: RotaSnapshot = snapshot): DayStrain[] {
  const dates = dateRange(addDays(from, -STRAIN_SETTINGS.warmupDays), to);
  const days = snapshot.days[staffId] ?? {};
  const additions = new Map(added.map(item => [item.date, item]));
  const holidays = new Set(bankHolidays);
  const loads = dates.map(date => dayWorkload(profile, days[date], date, additions.get(date), holidays));
  const baseline = baselineStrain(profile, baselineSnapshot, staffId, holidays);
  let accumulated = baseline.running.get(addDays(dates[0], -1)) ?? 0;
  let debt = 0, nights = 0, workRun = 0;
  const result: DayStrain[] = [];
  dates.forEach((date, index) => {
    const work = loads[index], isWorking = !!work.interval;
    accumulated = accumulated * (isWorking ? STRAIN_SETTINGS.workingCarry : STRAIN_SETTINGS.restCarry) + work.hours;
    const justOffNights = !isWorking && nights > 0;
    const previousDebt = debt;
    const sleep = sleepForDate(date, days, profile, additions, debt);
    debt = Math.max(0, debt + STRAIN_SETTINGS.sleepNeedHours - sleep);
    const statusDebt = debt;
    if (isWorking) { nights = work.night ? nights + 1 : 0; workRun++; }
    else { nights = 0; workRun = 0; }
    if (date < from) return;
    const loadBand: StrainBand = accumulated > baseline.very ? 'Very tired' : accumulated > baseline.tired ? 'Tired' : 'Fine';
    const sleepBand: StrainBand = statusDebt >= STRAIN_SETTINGS.veryTiredDebtHours ? 'Very tired' : statusDebt >= STRAIN_SETTINGS.tiredDebtHours ? 'Tired' : 'Fine';
    const band: StrainBand = loadBand === 'Very tired' || sleepBand === 'Very tired' ? 'Very tired' : loadBand === 'Tired' || sleepBand === 'Tired' ? 'Tired' : 'Fine';
    let reason: string | undefined;
    if (band !== 'Fine') {
      if (sleepBand === band && !isWorking && nights === 0 && previousDebt > 0 && isLastWorkNight(profile, days, date, additions)) reason = statusDebt >= 8 ? "Catching up on sleep after nights, about a night's sleep short" : "Catching up on sleep after nights, about half a night's sleep short";
      else if (nights >= 2) reason = `${ordinal(nights)} night in a row`;
      else if (sleepBand === band && work.night) reason = 'Nights cutting your sleep';
      else if (justOffNights) reason = 'Just off nights';
      else if (!isWorking) reason = 'Still tired from the last few days';
      else if (workRun >= 4) reason = `${ordinal(workRun)} working day in a row`;
      else if (accumulated > baseline.very && work.hours >= 10) reason = 'Long shifts close together';
      else reason = 'Busy run of shifts';
    }
    result.push({ date, band, ...(reason ? { reason } : {}), workload: accumulated, sleepDebt: statusDebt });
  });
  return result;
}

function isLastWorkNight(profile: Profile, days: Record<ISODate, SnapshotDay>, date: ISODate, additions: Map<ISODate, AddedShift>): boolean {
  for (let offset = 1; offset <= 7; offset++) {
    const prior = addDays(date, -offset), work = dayWorkload(profile, days[prior], prior, additions.get(prior), new Set());
    if (work.interval) return work.night;
  }
  return false;
}

export function strainLine(profile: Profile, snapshot: RotaSnapshot, staffId: string, dates: ISODate[], added: AddedShift[] = [], bankHolidays: ISODate[] = [], baselineSnapshot: RotaSnapshot = snapshot): StrainLine | undefined {
  if (!dates.length) return;
  const from = [...dates].sort()[0], last = [...dates].sort().at(-1)!;
  const horizonEnd = addDays(last, 7);
  const before = strainDays(profile, snapshot, staffId, from, horizonEnd, [], bankHolidays, baselineSnapshot);
  const after = strainDays(profile, snapshot, staffId, from, horizonEnd, added, bankHolidays, baselineSnapshot);
  const worst = (list: DayStrain[]) => list.reduce((a,b) => strainSeverity(a) < strainSeverity(b) ? b : a, list[0]);
  const a = worst(before), b = worst(after);
  return { staffId, before: a, after: b, worsening: strainSeverity(b) - strainSeverity(a) };
}

type StrainPlan = { chains: { links: { staffId: string; gives: { dates: ISODate[]; activity: string; kind: string } }[] }[]; payBackShifts?: { fromStaffId: string; toStaffId: string; date: ISODate; activity: string }[]; movedShifts?: { fromStaffId: string; toStaffId: string; date: ISODate; activity: string; kind: string }[] };
function strainComparison(profile: Profile, snapshot: RotaSnapshot, plan: StrainPlan, bankHolidays: ISODate[]): { lines: string[]; worsening: number; changes: SwapStrainChange[] } {
  const moves: { from: string; to: string; date: ISODate; activity: string; kind: string }[] = [];
  const move = (from: string, to: string, date: ISODate, activity: string, kind: string) => moves.push({ from, to, date, activity, kind });
  for (const chain of plan.chains) chain.links.forEach((link,index) => link.gives.dates.forEach(date => move(link.staffId, chain.links[(index + 1) % chain.links.length].staffId, date, link.gives.activity, link.gives.kind)));
  for (const item of plan.movedShifts ?? []) move(item.fromStaffId, item.toStaffId, item.date, item.activity, item.kind);
  for (const item of plan.payBackShifts ?? []) move(item.fromStaffId, item.toStaffId, item.date, item.activity, 'longDay');
  const changed = new Map<string, ISODate[]>();
  const record = (staffId: string, date: ISODate) => { const key = `${staffId}|${date.slice(0,7)}`; changed.set(key, [...(changed.get(key) ?? []), date]); };
  for (const item of moves) { record(item.from,item.date); record(item.to,item.date); }
  const affected = new Set(moves.flatMap(item => [item.from,item.to]));
  const after: RotaSnapshot = { ...snapshot, days: { ...snapshot.days } };
  for (const id of affected) after.days[id] = { ...(snapshot.days[id] ?? {}) };
  for (const item of moves) if (after.days[item.from]) after.days[item.from][item.date] = { status: 'zero', activity: 'Zero Day', sessions: [] };
  for (const item of moves) {
    const original = snapshot.days[item.from]?.[item.date];
    const status = item.kind === 'nightBlock' || item.kind === 'night' ? 'night' : item.kind === 'longDay' ? 'longDay' : original?.status === 'longDay' ? 'longDay' : 'dayJob';
    after.days[item.to] ??= {};
    after.days[item.to][item.date] = { status, activity: item.activity, sessions: status === 'night' ? ['night'] : ['am','pm'] };
  }
  let worsening = -Infinity;
  const deltaByPerson = new Map<string, number>();
  const changes: SwapStrainChange[] = [];
  const shape = (band: StrainBand) => band === 'Fine' ? '●' : band === 'Tired' ? '▲' : '■';
  for (const [key, dates] of changed) {
    const staffId = key.slice(0,key.indexOf('|'));
    const window = [...new Set(dates.flatMap(date => Array.from({ length: 8 }, (_, offset) => addDays(date, offset))))].sort();
    const windowSet = new Set(window);
    const beforeDays = strainDays(profile, snapshot, staffId, window[0]!, window.at(-1)!, [], bankHolidays).filter(day => windowSet.has(day.date));
    const afterDays = strainDays(profile, after, staffId, window[0]!, window.at(-1)!, [], bankHolidays, snapshot).filter(day => windowSet.has(day.date));
    const afterByDate = new Map(afterDays.map(day => [day.date, day]));
    for (const beforeDay of beforeDays) {
      const afterDay = afterByDate.get(beforeDay.date);
      if (afterDay && bandScore(afterDay.band) > bandScore(beforeDay.band)) {
        const changedDate = new Date(`${afterDay.date}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
        const change = { staffId, before: beforeDay.band, after: afterDay.band, date: changedDate, dateOrder: afterDay.date, reason: afterDay.reason, severity: strainSeverity(afterDay) };
        // A day near a month end can fall in two months' windows; keep it once, at its worst.
        const seen = changes.findIndex(item => item.staffId === staffId && item.dateOrder === afterDay.date);
        if (seen < 0) changes.push(change);
        else if (change.severity > (changes[seen]!.severity ?? 0)) changes[seen] = change;
      }
    }
    const beforeLine = strainLine(profile, snapshot, staffId, dates, [], bankHolidays);
    const afterLine = strainLine(profile, after, staffId, dates, [], bankHolidays, snapshot);
    const delta = beforeLine && afterLine ? strainSeverity(afterLine.after) - strainSeverity(beforeLine.before) : 0;
    deltaByPerson.set(staffId, Math.max(deltaByPerson.get(staffId) ?? -Infinity, delta));
  }
  // Each person's line names their worst day across every month they change, the same day the score line uses.
  const lines = [...deltaByPerson.keys()].map(staffId => {
    const worstChange = changes.filter(change => change.staffId === staffId)
      .sort((a, b) => (b.severity ?? 0) - (a.severity ?? 0) || (a.dateOrder ?? a.date).localeCompare(b.dateOrder ?? b.date))[0];
    const personName = profile.staff.find(s => s.id === staffId)?.name ?? 'Doctor';
    return worstChange
      ? `${personName}: ${shape(worstChange.before)} ${worstChange.before} to ${shape(worstChange.after)} ${worstChange.after} on ${worstChange.date}`
      : `${personName}: no day more tired`;
  });
  for (const delta of deltaByPerson.values()) worsening = Math.max(worsening, delta);
  return { lines, worsening: Number.isFinite(worsening) ? worsening : 0, changes };
}


/** Combined checks use every changed day and its following week, then report each person's hardest resulting day. */
export function combinedSwapStrainLines(profile: Profile, snapshot: RotaSnapshot, plans: { chains: { links: { staffId: string; gives: { dates: ISODate[]; activity: string; kind: string } }[] }[]; payBackShifts?: { fromStaffId: string; toStaffId: string; date: ISODate; activity: string }[]; movedShifts?: { fromStaffId: string; toStaffId: string; date: ISODate; activity: string; kind: string }[] }[], bankHolidays: ISODate[] = []): { lines: string[]; worsening: number } {
  return swapStrainLines(profile, snapshot, {
    chains: plans.flatMap(plan => plan.chains),
    movedShifts: plans.flatMap(plan => plan.movedShifts ?? []),
    payBackShifts: plans.flatMap(plan => plan.payBackShifts ?? []),
  }, bankHolidays);
}

export function swapStrainLines(profile: Profile, snapshot: RotaSnapshot, plan: StrainPlan, bankHolidays: ISODate[] = []): { lines: string[]; worsening: number } {
  const { lines, worsening } = strainComparison(profile, snapshot, plan, bankHolidays);
  return { lines, worsening };
}
