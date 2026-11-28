import { addDays, dateRange, shiftHours, shiftInterval, weekday } from './calendar';
import type { ISODate, Profile, ShiftType } from './types';
import type { RotaSnapshot, SnapshotDay } from './swaps';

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
export interface DayStrain { date: ISODate; band: StrainBand; reason?: string; workload: number; sleepDebt: number; }
export interface StrainLine { staffId: string; before: DayStrain; after: DayStrain; worsening: number; }
export interface AddedShift { date: ISODate; shift: ShiftType; }
const WORK = new Set(['night', 'longDay', 'partShift', 'dayJob']);
const bandScore = (band: StrainBand) => band === 'Very tired' ? 2 : band === 'Tired' ? 1 : 0;
export const strainSeverity = (day: DayStrain) => bandScore(day.band) * 100 + Math.min(99, day.workload) * 0.25 + Math.min(32, day.sleepDebt) * 0.5;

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
      (days[date]?.status ?? 'blank') !== 'blank' && (!person.startDate || date >= person.startDate) && (!person.endDate || date <= person.endDate)));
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
      else if (accumulated > baseline.very && work.hours >= 10) reason = 'Long days close together';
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

export function swapStrainLines(profile: Profile, snapshot: RotaSnapshot, plan: { chains: { links: { staffId: string; gives: { dates: ISODate[]; activity: string; kind: string } }[] }[]; payBackShifts?: { fromStaffId: string; toStaffId: string; date: ISODate; activity: string }[]; movedShifts?: { fromStaffId: string; toStaffId: string; date: ISODate; activity: string; kind: string }[] }, bankHolidays: ISODate[] = []): { lines: string[]; worsening: number } {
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
  const bestByPerson = new Map<string, { delta: number; line: string }>();
  const shape = (band: StrainBand) => band === 'Fine' ? '●' : band === 'Tired' ? '▲' : '■';
  for (const [key, dates] of changed) {
    const staffId = key.slice(0,key.indexOf('|'));
    const line = strainLine(profile,snapshot,staffId,dates,[],bankHolidays);
    const afterLine = strainLine(profile,after,staffId,dates,[],bankHolidays,snapshot);
    if (!line || !afterLine) continue;
    const delta = strainSeverity(afterLine.after) - strainSeverity(line.before);
    const readableDate = new Date(`${afterLine.after.date}T00:00:00Z`).toLocaleDateString('en-GB',{weekday:'short',day:'numeric',month:'short',timeZone:'UTC'});
    const text = `${profile.staff.find(s=>s.id===staffId)?.name??'Doctor'}: ${shape(line.before.band)} ${line.before.band} to ${shape(afterLine.after.band)} ${afterLine.after.band} (${readableDate}${afterLine.after.reason?`: ${afterLine.after.reason}`:''})`;
    const current = bestByPerson.get(staffId);
    if (!current || delta > current.delta) bestByPerson.set(staffId,{delta,line:text});
  }
  for (const item of bestByPerson.values()) { worsening = Math.max(worsening,item.delta); }
  return { lines: [...bestByPerson.values()].map(item => item.line), worsening: Number.isFinite(worsening) ? worsening : 0 };
}
