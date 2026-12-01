import { addDays, dateRange, matchesWork, shiftInterval, weekday, weekendOf } from './calendar';
import { strainDays, strainSeverity, type AddedShift, type DayStrain, type StrainBand } from './strain';
import { classifySwapDates, snapshotAssignments, type RotaSnapshot, type SwapSettings, type SwapRequest } from './swaps';
import { validate } from './validate';
import { isBankHolidayOff } from './bankHolidayOff';
import type { Assignment, ISODate, Profile, Rule, ShiftType } from './types';

export interface LocumDay { date: ISODate; before: DayStrain; after: DayStrain; }
export interface LocumCheck { staffId: string; shift: ShiftType; date: ISODate; verdict: string; warnings: string[]; days: LocumDay[]; worsening: number; free: boolean; workingActivity?: string; leaveFirst?: { date: ISODate; activity: string }; bankHoliday: boolean; }
function isInPost(profile: Profile, staffId: string, date: ISODate): boolean {
  const staff = profile.staff.find(person => person.id === staffId);
  return !!staff && (!staff.startDate || date >= staff.startDate) && (!staff.endDate || date <= staff.endDate);
}
function isImported(snapshot: RotaSnapshot, date: ISODate): boolean { return !!snapshot.importedAt[addDays(date, -weekday(date))]; }
function overlappingShift(profile: Profile, snapshot: RotaSnapshot, staffId: string, date: ISODate, shift: ShiftType): { activity: string; date: ISODate } | undefined {
  const proposed = shiftInterval(date, shift), padded = { start: proposed.start - 60, end: proposed.end + 60 };
  for (const shiftDate of [addDays(date,-1),date,addDays(date,1)]) {
    const day = snapshot.days[staffId]?.[shiftDate];
    if (!day || !['night','longDay','partShift','dayJob'].includes(day.status)) continue;
    const selected = profile.shiftTypes.find(item => item.name.toLocaleLowerCase('en-GB') === (day.activity ?? '').toLocaleLowerCase('en-GB') || item.id.toLocaleLowerCase('en-GB') === (day.activity ?? '').toLocaleLowerCase('en-GB'))
      ?? profile.shiftTypes.find(item => day.status === 'night' ? item.end <= item.start || /night/i.test(`${item.id} ${item.name}`)
        : day.status === 'longDay' ? /long/i.test(`${item.id} ${item.name}`)
        : /day|normal|clinic|part/i.test(`${item.id} ${item.name}`) && !/long/i.test(`${item.id} ${item.name}`) && item.end > item.start)
      ?? profile.shiftTypes.find(item => item.end > item.start) ?? profile.shiftTypes[0];
    if (!selected) continue;
    const raw = shiftInterval(shiftDate,selected), existing = {start:raw.start-60,end:raw.end+60};
    if (padded.start < existing.end && existing.start < padded.end) return { activity: day.activity || selected.name, date: shiftDate };
  }
  return undefined;
}
export function locumOverlappingActivity(profile: Profile, snapshot: RotaSnapshot, staffId: string, date: ISODate, shift: ShiftType): string | undefined {
  return overlappingShift(profile, snapshot, staffId, date, shift)?.activity;
}
export function locumOverlappingShift(profile: Profile, snapshot: RotaSnapshot, staffId: string, date: ISODate, shift: ShiftType): { activity: string; date: ISODate } | undefined {
  return overlappingShift(profile, snapshot, staffId, date, shift);
}
export function locumSnapshot(profile: Profile, snapshot: RotaSnapshot, settings: SwapSettings, staffId: string, date: ISODate, shift: ShiftType): { snapshot: RotaSnapshot; leaveFirst?: { date: ISODate; activity: string } } {
  const working = overlappingShift(profile, snapshot, staffId, date, shift);
  const day = snapshot.days[staffId]?.[date];
  if (!working || working.date !== date || day?.status !== 'dayJob') return { snapshot };
  const request: SwapRequest = { staffId, leaveDates: [date], leaveType: 'annual', includeNormalDays: false, today: date };
  const leaveFirst = classifySwapDates(snapshot, settings, request).requestAsLeave.find(item => item.date === date);
  if (!leaveFirst) return { snapshot };
  const copy = { ...snapshot, days: { ...snapshot.days, [staffId]: { ...snapshot.days[staffId], [date]: { status: 'leave' as const, activity: 'Annual leave' } } } };
  if (overlappingShift(profile, copy, staffId, date, shift)) return { snapshot };
  return {
    snapshot: copy,
    leaveFirst,
  };
}
function isFree(profile: Profile, snapshot: RotaSnapshot, settings: SwapSettings, staffId: string, date: ISODate, shift: ShiftType): boolean {
  const status = snapshot.days[staffId]?.[date]?.status;
  const available = isInPost(profile,staffId,date) && isImported(snapshot,date) && (status === 'zero' || isBankHolidayOff(profile, snapshot, settings, staffId, date));
  return available && !overlappingShift(profile,snapshot,staffId,date,shift);
}
function assignmentFor(profile: Profile, snapshot: RotaSnapshot, staffId: string, date: ISODate, shift: ShiftType): Assignment {
  const existing = snapshotAssignments(profile,snapshot,[date]).assignments.find(a => a.staffId === staffId);
  return {staffId,date,shiftTypeId:shift.id,...(existing?.roleId ? {roleId:existing.roleId} : {})};
}
const isNightType = (s: ShiftType) => s.end <= s.start || /night/i.test(`${s.id} ${s.name}`);
function onlyNights(profile: Profile, ids: string[] | undefined): boolean {
  const selected = profile.shiftTypes.filter(s => ids?.includes(s.id));
  return selected.length > 0 && selected.every(isNightType);
}
/** An edited locum gets its own shift type, so the rota's existing shifts of that type keep their usual times. */
function withLocumShiftType(profile: Profile, shift: ShiftType, id: string): Profile {
  const extend = (selector: { shiftTypeIds?: string[] } | undefined) => selector?.shiftTypeIds?.includes(shift.id) ? { ...selector, shiftTypeIds: [...selector.shiftTypeIds, id] } : selector;
  const rules = profile.rules.map(rule => {
    const copy = { ...rule } as Rule & { work?: { shiftTypeIds?: string[] }; a?: { shiftTypeIds?: string[] }; b?: { shiftTypeIds?: string[] } };
    for (const key of ['work', 'a', 'b'] as const) if (copy[key]) copy[key] = extend(copy[key]);
    return copy as Rule;
  });
  return { ...profile, shiftTypes: [...profile.shiftTypes, { ...shift, id }], rules };
}
interface WarningContext { profile: Profile; assignments: Assignment[]; added: Assignment; }
function runAround(dates: Set<ISODate>, date: ISODate, step: number): number {
  if (!dates.has(date)) return 0;
  let run = 1;
  for (let next = addDays(date, -step); dates.has(next); next = addDays(next, -step)) run++;
  for (let next = addDays(date, step); dates.has(next); next = addDays(next, step)) run++;
  return run;
}
function warningText(profile: Profile, rule: Rule, message: string, context: WarningContext): string {
  const roles = new Map(context.profile.roles.map(role => [role.id, role]));
  const types = new Map(context.profile.shiftTypes.map(type => [type.id, type]));
  const own = context.assignments.filter(a => a.staffId === context.added.staffId);
  if (rule.type === 'maxConsecutive') {
    const worked = new Set(own.filter(a => matchesWork(rule.work, a.roleId, a.shiftTypeId, roles)).map(a => a.date));
    const run = Math.max(rule.maxDays + 1, runAround(worked, context.added.date, 1));
    return `${run} ${onlyNights(profile, rule.work.shiftTypeIds)?'nights':'working days'} in a row (limit ${rule.maxDays})`;
  }
  if (rule.type === 'weekendFrequency') {
    const weekends = new Set(own.map(a => types.get(a.shiftTypeId) ? weekendOf(a.date, types.get(a.shiftTypeId)!) : null).filter((w): w is ISODate => !!w));
    const addedType = types.get(context.added.shiftTypeId), weekend = addedType ? weekendOf(context.added.date, addedType) : null;
    const limit = `(limit ${rule.maxWeekends} in ${rule.inWeekends})`;
    if (weekend && rule.inWeekends === rule.maxWeekends + 1) return `${Math.max(rule.inWeekends, runAround(weekends, weekend, 7))} weekends in a row ${limit}`;
    const most = weekend ? Math.max(...Array.from({ length: rule.inWeekends }, (_, shift) => Array.from({ length: rule.inWeekends }, (_, i) => addDays(weekend, (i - shift) * 7)).filter(w => weekends.has(w)).length)) : rule.maxWeekends + 1;
    return `${most} weekends in ${rule.inWeekends} ${limit}`;
  }
  if (rule.type === 'maxHours') return `Over ${rule.hours} hours in ${rule.windowDays} days`;
  if (rule.type === 'restAfterBlock' || rule.type === 'restAfterRun') return onlyNights(profile, rule.work.shiftTypeIds)?'Too soon after nights':'Too soon after a run of shifts';
  return rule.name ? `${rule.name}: ${message}` : message;
}
function worst(days: DayStrain[]): DayStrain { return days.reduce((a,b) => strainSeverity(a) < strainSeverity(b) ? b : a,days[0]!); }
function readableDate(date: ISODate): string { return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB',{weekday:'short',day:'numeric',month:'short',timeZone:'UTC'}); }

export function checkLocumDate(profile: Profile, snapshot: RotaSnapshot, settings: SwapSettings, staffId: string, date: ISODate, shift: ShiftType): LocumCheck {
  const prepared = locumSnapshot(profile, snapshot, settings, staffId, date, shift);
  const checkSnapshot = prepared.snapshot;
  const leaveFirst = prepared.leaveFirst && !overlappingShift(profile, checkSnapshot, staffId, date, shift) ? prepared.leaveFirst : undefined;
  const working = overlappingShift(profile, leaveFirst ? checkSnapshot : snapshot, staffId, date, shift);
  const workingActivity = working?.activity;
  const checkedSnapshot = leaveFirst ? checkSnapshot : snapshot;
  const from = addDays(date,-35), to = addDays(date,35);
  const usual = profile.shiftTypes.find(item => item.id === shift.id);
  const edited = !usual || usual.start !== shift.start || usual.end !== shift.end || usual.hours !== shift.hours;
  const validationDates = dateRange(from,to), baseline = snapshotAssignments(profile,checkedSnapshot,validationDates);
  let locumId = edited ? `${shift.id}-locum` : shift.id;
  while (edited && baseline.profile.shiftTypes.some(item => item.id === locumId)) locumId += '-copy';
  const ruleProfile = edited ? withLocumShiftType(baseline.profile,shift,locumId) : baseline.profile;
  const added = {...assignmentFor(profile,checkedSnapshot,staffId,date,shift),shiftTypeId:locumId};
  const problem = {profile:ruleProfile,start:from,end:to,fixed:[],unavailability:checkedSnapshot.unavailability ?? []};
  const afterAssignments = [...baseline.assignments,added];
  const before = validate(problem,baseline.assignments,{staffIds:[staffId],individualOnly:true,skipFairness:true}).violations;
  const after = validate(problem,afterAssignments,{staffIds:[staffId],individualOnly:true,skipFairness:true}).violations;
  const counts = new Map<string,number>(); for (const v of before) { const key=`${v.ruleId}|${v.staffId??''}`; counts.set(key,(counts.get(key)??0)+1); }
  const used = new Map<string,number>(), warnings:string[]=[];
  for (const v of after) {
    const key=`${v.ruleId}|${v.staffId??''}`, n=used.get(key)??0; used.set(key,n+1);
    if (n < (counts.get(key)??0) || v.staffId!==staffId) continue;
    const rule=profile.rules.find(item=>item.id===v.ruleId);
    const text=rule?warningText(profile,rule,v.message,{profile:ruleProfile,assignments:afterAssignments,added}):v.message;
    if (!warnings.includes(text)) warnings.push(text);
  }

  const shownDates = dateRange(addDays(date,-7),addDays(date,7));
  // An edited shift is a night only if its own times cross midnight, not because of its type's name.
  const extra:AddedShift[]=[{date,shift:edited?{...shift,id:locumId,name:'Locum shift'}:shift}];
  const beforeDays = strainDays(profile,checkedSnapshot,staffId,shownDates[0]!,shownDates.at(-1)!,[],settings.bankHolidays);
  const afterDays = strainDays(profile,checkedSnapshot,staffId,shownDates[0]!,shownDates.at(-1)!,extra,settings.bankHolidays);
  const days=shownDates.map(d=>({date:d,before:beforeDays.find(x=>x.date===d)!,after:afterDays.find(x=>x.date===d)!}));
  const beforeWorst=worst(beforeDays.filter(day=>day.date>=date)), afterWorst=worst(afterDays.filter(day=>day.date>=date));
  const worsening=strainSeverity(afterWorst)-strainSeverity(beforeWorst);
  const restStatuses=['zero','leave','training'];
  const day=days.find(item=>item.date===date)!;
  const rested=!['night','longDay','partShift','dayJob'].includes(checkedSnapshot.days[staffId]?.[addDays(date,-1)]?.status??'')&&day.before.band==='Fine';
  const restDays=rested&&[addDays(date,1),addDays(date,2)].every(next=>restStatuses.includes(checkedSnapshot.days[staffId]?.[next]?.status??''));
  // The verdict is about what the extra shift changes: days already tired without it don't count against it.
  const bandRank=(band:StrainBand)=>band==='Very tired'?2:band==='Tired'?1:0;
  const worsened=days.filter(day=>day.date>=date&&bandRank(day.after.band)>bandRank(day.before.band)).map(day=>day.after);
  const worstWorsened=worsened.length?worst(worsened):undefined;
  const verdict=working ? `Not free: you're working ${working.activity} on ${readableDate(working.date)} (use Find swaps to clear it first)` : !worstWorsened ? (restDays?'Fine: lands after a rest, days off after it':'Fine: no added strain') : `${worstWorsened.band} on ${readableDate(worstWorsened.date)}: ${worstWorsened.reason ?? 'Busy run of shifts'}`;
  const free = leaveFirst ? isInPost(profile, staffId, date) && isImported(checkedSnapshot, date) : isFree(profile,snapshot,settings,staffId,date,shift);
  return {staffId,shift,date,verdict,warnings:workingActivity ? warnings.filter(warning => !warning.startsWith('Two shifts at once')) : warnings,days,worsening,free,...(workingActivity ? {workingActivity} : {}),...(leaveFirst ? { leaveFirst } : {}),bankHoliday:settings.bankHolidays.includes(date)};
}

const endRank=(band:string)=>band==='Very tired'?2:band==='Tired'?1:0;
export function bestLocumDates(profile: Profile, snapshot: RotaSnapshot, settings: SwapSettings, staffId: string, from: ISODate, to: ISODate, shift: ShiftType): LocumCheck[] {
  return dateRange(from,to).filter(date=>isFree(profile,snapshot,settings,staffId,date,shift))
    .map(date=>checkLocumDate(profile,snapshot,settings,staffId,date,shift))
    // Owner, 27 November 2026: easiest result first. Clean dates, then how the person ends up (Fine, Tired, Very tired), then the smallest change.
    .map(check=>({check,end:worst(check.days.filter(day=>day.date>=check.date).map(day=>day.after))}))
    .sort((a,b)=>endRank(a.end.band)-endRank(b.end.band)||Number(a.check.warnings.length>0)-Number(b.check.warnings.length>0)||a.check.worsening-b.check.worsening||a.check.date.localeCompare(b.check.date))
    .map(item=>item.check);
}
