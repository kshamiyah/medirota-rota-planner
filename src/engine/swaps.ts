import { addDays, dateRange, matchesDay, shiftHours, weekday } from './calendar';
import { activeRules } from './semantics';
import { validate, type Violation } from './validate';
import { combinedSwapStrainLines, combinedSwapStrainScore, swapStrainLines } from './strain';
import { effectiveDayStatus } from './bankHolidayOff';
import type { Assignment, ISODate, Profile, RotaProblem, Rule, ShiftType, Weekday } from './types';

export type DayStatus = 'night' | 'longDay' | 'partShift' | 'dayJob' | 'leave' | 'training' | 'zero' | 'available' | 'notAvailable' | 'blank';

export interface SnapshotDay {
  status: DayStatus;
  activity?: string;
  sessions?: ('am' | 'pm' | 'eve' | 'night')[];
  /** MediRota marks an additional shift with [Extra]. */
  extra?: true;
}

export interface RotaSnapshot {
  /** staffId -> date -> day. */
  days: Record<string, Record<ISODate, SnapshotDay>>;
  /** Week start -> ISO timestamp of the import. */
  importedAt: Record<ISODate, string>;
  /** True when imports from MediRota preserve its [Extra] marker. */
  extrasTagged?: true;
  /** Explicit shift-specific unavailability imported alongside calendar days. */
  unavailability?: RotaProblem['unavailability'];
}

export interface SwapSettings {
  weekendDayActivities: string[];
  hoursTolerance: number;
  maxChain: number;
  /** Preferred pattern for shifts given back by one doctor covering several clashes. */
  returnPattern?: 'consecutive' | 'separate' | 'noPreference';
  /** Preferred calendar type for shifts the requester works in return. */
  returnDayType?: 'noPreference' | 'weekdays' | 'weekends';
  /** Saved default for the requester's return-date limit. */
  returnWindow?: ReturnWindow;
  /** Saved default for excluding plans with working-time alerts. */
  noAlertsOnly?: boolean;
  /** Saved default for searching normal working days. */
  includeNormalDays?: boolean;
  /** Index 0 = Monday … 6 = Sunday. */
  minDoctors: number[];
  minDoctorsBankHoliday: number;
  bankHolidays: ISODate[];
  /** Confirmed regular days off (0 = Monday). */
  regularDaysOff: Record<string, Weekday[]>;
  excluded: { staffId: string; until?: ISODate }[];
  /** Total rest days checked before a received night block. Undefined uses 2. */
  nightRestDaysBefore?: number;
  /** Total rest days checked after a received night block. Undefined uses 2, or 3 after 4+ nights. */
  nightRestDaysAfter?: number;
}

export interface PatternFlag {
  staffId: string;
  kind: 'regularDaysOff' | 'oneWeekday';
  weekdays: Weekday[];
  /** Weeks in post, the denominator for the 90% test. */
  weeksInPost: number;
}

/** Detect owner-review suggestions; this never applies a setting to the rota. */
export function detectPatterns(snapshot: RotaSnapshot, profile?: Profile, settings?: SwapSettings): PatternFlag[] {
  const weeks = Object.keys(snapshot.importedAt).sort();
  const flags: PatternFlag[] = [];
  if (!weeks.length) return flags;

  const statusAt = (staffId: string, date: ISODate) => profile && settings
    ? effectiveDayStatus(profile, snapshot, settings, staffId, date) ?? 'blank'
    : snapshot.days[staffId]?.[date]?.status ?? 'blank';

  for (const staffId of Object.keys(snapshot.days)) {
    const inPostWeeks = weeks.filter(start => Array.from({ length: 7 }, (_, i) => statusAt(staffId, addDays(start, i))).some(status => status !== 'blank'));
    if (inPostWeeks.length < 8) continue;

    const offWeekdays = ([0, 1, 2, 3, 4] as Weekday[]).filter(wd => {
      const zeroWeeks = inPostWeeks.filter(start => statusAt(staffId, addDays(start, wd)) === 'zero').length;
      return zeroWeeks / inPostWeeks.length >= 0.9;
    });
    if (offWeekdays.length) flags.push({ staffId, kind: 'regularDaysOff', weekdays: offWeekdays, weeksInPost: inPostWeeks.length });

    const oneWeekday = ([0, 1, 2, 3, 4, 5, 6] as Weekday[]).filter(wd => {
      const matchingWeeks = inPostWeeks.filter(start => {
        const workedWeekdays = ([0, 1, 2, 3, 4, 5, 6] as Weekday[]).filter(day => {
          const status = statusAt(staffId, addDays(start, day));
          return status !== 'blank';
        });
        return workedWeekdays.length === 1 && workedWeekdays[0] === wd;
      }).length;
      return matchingWeeks / inPostWeeks.length >= 0.9;
    });
    for (const wd of oneWeekday) flags.push({ staffId, kind: 'oneWeekday', weekdays: [wd], weeksInPost: inPostWeeks.length });
  }
  return flags;
}

export interface SwapRequest {
  payBackOnOwnLeave?: boolean;
  staffId: string;
  leaveDates: ISODate[];
  leaveType: 'annual' | 'study';
  cantWorkDates?: ISODate[];
  excludeStaffIds?: string[];
  /** Also search normal working days. Off by default. */
  includeNormalDays?: boolean;
  /** Today, passed in so results are testable. */
  today: ISODate;
  /** Number of ranked plans requested for each longest chain size. */
  planLimits?: Partial<Record<2 | 3 | 4, number>>;
  returnPattern?: 'consecutive' | 'separate' | 'noPreference';
  returnDayType?: 'noPreference' | 'weekdays' | 'weekends';
  returnWindow?: ReturnWindow;
  noAlertsOnly?: boolean;
  askMode?: 'everyone' | 'only' | 'prefer';
  askStaffIds?: string[];
  /** Optional wall-clock search budget. Omitted means the historical unlimited search. */
  deadlineMs?: number;
  /** Internal guard for the bounded second-step search. */
  skipTwoStepSearch?: boolean;
  /** Enable the extra search pass for interactive Find swaps callers. */
  includeTwoStepPlans?: boolean;
}

export type ReturnWindow =
  | { kind: 'any' }
  | { kind: 'weeks'; weeks: number }
  | { kind: 'dates'; from: ISODate; to: ISODate };

export type UnitKind = 'nightBlock' | 'longDay' | 'dayShift';

/** One thing that moves: a night block, or a single long day or day shift. */
export interface SwapUnit {
  kind: UnitKind;
  staffId: string;
  activity: string;
  dates: ISODate[];
  dayType: 'weekday' | 'weekend' | 'bankHoliday';
  hours: number;
}

/** `gives` goes to the next person. In a same-day pair the returned day job becomes annual leave. */
export interface SwapChain {
  links: { staffId: string; gives: SwapUnit }[];
  payDifferent: boolean;
  /** Direct weekday exchange, with the returned day job taken as annual leave. */
  sameDay?: { doctors: number; minimum: number };
}

export interface MovedShift {
  fromStaffId: string;
  toStaffId: string;
  date: ISODate;
  activity: string;
  kind: 'dayJob' | 'longDay';
}

/** A long day transferred from its rota owner to the colleague working it as pay-back. */
export interface PayBackShift {
  fromStaffId: string;
  toStaffId: string;
  date: ISODate;
  activity: string;
}

export interface HoursAlertBreakdown {
  startDate: ISODate;
  endDate: ISODate;
  totalHours: number;
  limitHours: number;
  shifts: { date: ISODate; activity: string; hours: number; fromSwap: boolean }[];
  suggestionTotalHours?: number;
}

export interface SwapAlert {
  staffId: string;
  date: ISODate;
  message: string;
  suggestion?: { date: ISODate; activity: string };
  hours?: HoursAlertBreakdown;
}

export interface SwapPlan {
  usesOwnLeave?: ISODate[];
  chains: SwapChain[];
  people: number;
  shiftsMoved: number;
  cleared: SwapUnit[];
  remaining: SwapUnit[];
  warnings: { date: ISODate; doctors: number; minimum: number }[];
  /** Softer department guidance that a plan would pass. */
  notes?: string[];
  alerts?: SwapAlert[];
  /** Colleagues who take a long day instead of attending training. */
  missedTraining?: { staffId: string; date: ISODate }[];
  /** Day or long-day shifts passed back as part of a night-block package. */
  movedShifts?: MovedShift[];
  /** Long days added to settle any long-day imbalance in the swap. */
  payBackShifts?: PayBackShift[];
  /** Passed day jobs, including same-day exchanges, the requester can take as leave. */
  leaveRequests?: { date: ISODate; activity: string }[];
  /** Passed long days which still need their own swap. */
  toArrange?: { date: ISODate; activity: string }[];
  /** Both days of a leave weekend are exchanged for both days of another weekend. */
  wholeWeekend?: boolean;
  /** Consecutive long days exchanged as one run. */
  blockLength?: number;
  /** Every person in this plan was selected in "These people first". */
  chosenPeople?: boolean;
  /** The colleague's own shift is moved first to make this option possible. */
  twoStep?: boolean;
  /** Two-step plans: the colleague's own shifts and who covers them, done before the swap itself. Also listed in movedShifts. */
  firstStep?: MovedShift[];
}

export interface RuledOut {
  unit: SwapUnit;
  staffId: string;
  reason: string;
  group: 'notOnRota' | 'working' | 'leave' | 'training' | 'excluded' | 'other';
}

export interface SwapResult {
  clashes: SwapUnit[];
  /** Part shifts in the leave dates. */
  sortByHand: { date: ISODate; activity: string }[];
  /** NWDs in the leave dates that aren't being searched. */
  requestAsLeave: { date: ISODate; activity: string }[];
  extraShiftsToHandBack: { date: ISODate; activity: string }[];
  plans: SwapPlan[];
  /** Additional one-step plans discovered by the bounded second pass. */
  twoStepPlans?: SwapPlan[];
  ruledOut: RuledOut[];
  leaveWarnings: { date: ISODate; doctors: number; minimum: number }[];
  /** Dates already below X on the rota before the requester's leave. */
  existingShortages: { date: ISODate; doctors: number; minimum: number }[];
  noRulesWarning: boolean;
  /** Limits that may have hidden otherwise valid options. */
  limits?: ('chainSample' | 'planSample' | 'planCap')[];
  /** Chain sizes for which another page of plans may exist. */
  morePlanSizes?: (2 | 3 | 4)[];
  /** True if a search limit was hit, so options may be missing. */
  truncated: boolean;
  stoppedEarly?: 'time';
  notCheckedYet?: { unit: SwapUnit; staffId: string }[];
}

/** Human-readable reason when a chain cannot balance its long days or nights. */
export function payBackFailureReason(profile: Profile, staffId: string, longDays: number, nights: number): string {
  const name = profile.staff.find(person => person.id === staffId)?.name ?? 'This doctor';
  if (nights) return `${name}: nights must be exchanged like for like`;
  const count = Math.abs(longDays);
  return `${name}: no long days to pay back ${count} long ${count === 1 ? 'day' : 'days'}`;
}

export interface CheckTogetherInput {
  requesterId: string;
  leaveDates: ISODate[];
  leaveType: 'annual' | 'study';
  plans: SwapPlan[];
  /** How each plan is named in "Can't do both" lines, such as "S1-2". Defaults to "option 1", "option 2". */
  labels?: string[];
}

export interface CheckTogetherResult {
  verdict: 'Work together' | 'Work together, with alerts' | "Can't do all of these";
  conflicts: string[];
  strain: string[];
  strainScore?: 'Low' | 'Medium' | 'High';
  strainLine?: string;
  alerts: string[];
  staffing: string[];
}

export interface SwapDateClassification {
  clashes: { date: ISODate; kind: UnitKind; activity: string }[];
  sortByHand: { date: ISODate; activity: string }[];
  requestAsLeave: { date: ISODate; activity: string }[];
  extraShiftsToHandBack: { date: ISODate; activity: string }[];
}

export function extraNightRestDisposition(mandatory: boolean): { reject?: string; alert?: string } {
  return mandatory
    ? { reject: 'A mandatory rest-day extra shift cannot be passed on.' }
    : { alert: 'A recommended rest-day extra shift cannot be passed on' };
}

const LONG_CHAIN_BUDGETS = {
  3: { steps: 10_000, validations: 10 },
  4: { steps: 20_000, validations: 10 },
} as const;
const NIGHT_LONG_CHAIN_BUDGETS = {
  3: { steps: 50_000, validations: 50 },
  4: { steps: 100_000, validations: 50 },
} as const;
const MAX_PLAN_STEPS = 50_000;
const FIRST_PAGE_PLANS_PER_SIZE = { 2: 50, 3: 10, 4: 10 } as const;
const FULL_VALIDATION_HEADROOM = 25;
const MAX_FIRST_PAGE_FULL_VALIDATIONS = 96;
/** Extra first-page direct places for each lower-ranked kind (missed training; NWD swap). */
const RESERVED_DIRECT_PER_KIND = 10;
const MAX_NO_ALERT_VALIDATIONS_PER_SIZE = { 2: 500, 3: 200, 4: 200 } as const;
const WORK_STATUSES = new Set<DayStatus>(['night', 'longDay', 'partShift', 'dayJob']);
const WORK_TIME_RULES = new Set(['minRest', 'restAfterRun', 'restAfterBlock', 'maxHours', 'maxConsecutive', 'minBlock', 'weekendFrequency']);

/** Count key for swap validation: doctor rules ignore reporting date so a moved breach is not treated as new. */
function violationCompareKey(v: { ruleId: string; staffId?: string; date?: ISODate }, profile: Profile): string {
  if (v.staffId && profile.rules.some(rule => rule.id === v.ruleId)) return `${v.ruleId}|${v.staffId}`;
  return `${v.ruleId}|${v.staffId ?? ''}|${v.date ?? ''}`;
}

interface ViolationBaselineEntry {
  count: number;
  dates: Map<string, number>;
}

type ViolationBaseline = Map<string, ViolationBaselineEntry>;

function violationCounts(violations: Violation[], profile: Profile): ViolationBaseline {
  const counts: ViolationBaseline = new Map();
  for (const violation of violations) {
    const key = violationCompareKey(violation, profile);
    const entry = counts.get(key) ?? { count: 0, dates: new Map<string, number>() };
    entry.count++;
    const date = violation.date ?? '';
    entry.dates.set(date, (entry.dates.get(date) ?? 0) + 1);
    counts.set(key, entry);
  }
  return counts;
}

function addedViolations(violations: Violation[], before: ViolationBaseline, profile: Profile): Violation[] {
  const grouped = new Map<string, Violation[]>();
  for (const violation of violations) {
    const key = violationCompareKey(violation, profile);
    const list = grouped.get(key) ?? [];
    list.push(violation);
    grouped.set(key, list);
  }
  const added: Violation[] = [];
  for (const [key, current] of grouped) {
    const baseline = before.get(key);
    if (!baseline) { added.push(...current); continue; }
    const exactDates = new Map(baseline.dates);
    const unmatched: Violation[] = [];
    let exactMatches = 0;
    for (const violation of current) {
      const date = violation.date ?? '';
      const remaining = exactDates.get(date) ?? 0;
      if (remaining > 0) {
        exactDates.set(date, remaining - 1);
        exactMatches++;
      } else unmatched.push(violation);
    }
    added.push(...unmatched.slice(Math.max(0, baseline.count - exactMatches)));
  }
  return added;
}

function violationDisposition(violation: Violation, profile: Profile): 'ignore' | 'alert' | 'note' | 'reject' {
  const rule = profile.rules.find(entry => entry.id === violation.ruleId);
  if (rule?.type === 'weekendFrequency') return rule.hard ? 'alert' : 'note';
  if (rule?.hard && (rule.type === 'minRest' || rule.type === 'restAfterRun' || rule.type === 'restAfterBlock' ||
    rule.type === 'maxHours' || rule.type === 'maxConsecutive' || rule.type === 'minBlock' ||
    (rule.type === 'count' && !!rule.perWeekAverage))) return 'alert';
  return 'reject';
}

function consecutiveSubject(rule: Extract<Rule, { type: 'maxConsecutive' }>, profile: Profile): string {
  const shifts = (rule.work.shiftTypeIds ?? []).map(id => profile.shiftTypes.find(shift => shift.id === id)).filter((shift): shift is ShiftType => !!shift);
  if (shifts.length && shifts.every(shift => shift.end <= shift.start)) return 'nights';
  if (shifts.length && shifts.every(shift => shiftHours(shift) >= 10)) return 'long days';
  return 'working days';
}

function alertMessage(violation: Violation, profile: Profile): string {
  const rule = profile.rules.find(entry => entry.id === violation.ruleId);
  if (!rule) return violation.message.trim() || 'Would break a working-time limit';
  switch (rule.type) {
    case 'maxHours': return `Would exceed ${rule.hours} hours in ${rule.windowDays} days`;
    case 'minRest': return `Would have less than ${rule.hours} hours between shifts`;
    case 'restAfterBlock': return `Would have less than ${rule.hours} hours off after a block`;
    case 'restAfterRun': return `Would have less than ${rule.hours} hours off after ${rule.runDays} days in a row`;
    case 'maxConsecutive': return `Would work more than ${rule.maxDays} ${consecutiveSubject(rule, profile)} in a row`;
    case 'minBlock': return `Would create a work block shorter than ${rule.minDays} days`;
    case 'count': return `Would exceed an average of ${rule.max ?? 0} ${rule.unit} per week`;
    default: return violation.message.trim() || 'Would break a working-time limit';
  }
}

function rejectionMessage(violation: Violation): string {
  return violation.ruleName.trim() || violation.message.trim() || 'Adds a hard rule break.';
}

type DayType = SwapUnit['dayType'];
type DayShiftClass = 'weekendDay' | 'normalDay';
interface UnitRecord {
  unit: SwapUnit;
  assignments: Assignment[];
  dayShiftClass?: DayShiftClass;
  id: string;
}
interface ValidationContext {
  problem: RotaProblem;
  assignments: Assignment[];
  availability: RotaProblem['unavailability'];
  profile: Profile;
  unitRecords: Map<string, UnitRecord>;
  workingDates: Map<ISODate, Set<string>>;
}
interface SearchState {
  limits: Set<'chainSample' | 'planSample' | 'planCap'>;
}

function dayType(date: ISODate, bankHolidays: Set<ISODate>): DayType {
  if (bankHolidays.has(date)) return 'bankHoliday';
  return weekday(date) >= 5 ? 'weekend' : 'weekday';
}

export function isCountedWork(day: SnapshotDay | undefined): boolean {
  return day?.status === 'dayJob' || day?.status === 'longDay' ||
    (day?.status === 'partShift' && !!day.sessions?.some(session => session === 'am' || session === 'pm'));
}

function isoDistance(a: ISODate, b: ISODate): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
}

function unitId(unit: SwapUnit): string {
  return `${unit.kind}|${unit.staffId}|${unit.dates.join(',')}|${unit.activity}`;
}

function findRole(profile: Profile, activity: string) {
  return profile.roles.find(role => role.name.toLocaleLowerCase() === activity.toLocaleLowerCase());
}

function ensureActivityShift(profile: Profile, kind: 'night' | 'long' | 'day'): ShiftType {
  const matches = (shift: ShiftType) => kind === 'night'
    ? shift.end <= shift.start
    : shift.end > shift.start && (kind === 'long' ? shiftHours(shift) >= 11 : shiftHours(shift) < 11);
  const existing = profile.shiftTypes.find(matches);
  if (existing) return existing;
  const template: ShiftType = kind === 'night'
    ? { id: 'swap-synthetic-night', name: 'Night', start: '20:00', end: '08:30' }
    : kind === 'long'
      ? { id: 'swap-synthetic-long', name: 'Long day', start: '08:00', end: '20:30' }
      : { id: 'swap-synthetic-day', name: 'Day job', start: '08:00', end: '17:30' };
  while (profile.shiftTypes.some(shift => shift.id === template.id)) template.id += '-copy';
  profile.shiftTypes.push(template);
  return template;
}

function shiftForActivity(profile: Profile, activity: string, date: ISODate, kind: 'night' | 'long' | 'day' | 'part'): ShiftType {
  const role = findRole(profile, activity);
  const demands = role ? profile.demands.filter(demand => demand.roleId === role.id && matchesDay(demand.days, date)) : [];
  const demanded = demands.map(demand => profile.shiftTypes.find(shift => shift.id === demand.shiftTypeId)).filter((shift): shift is ShiftType => !!shift);
  const suitable = (shift: ShiftType) => {
    if (kind === 'part') return shift.end > shift.start;
    if (kind === 'night') return shift.end <= shift.start;
    return shift.end > shift.start && (kind === 'long' ? shiftHours(shift) >= 11 : shiftHours(shift) < 11);
  };
  return demanded.find(suitable) ?? profile.shiftTypes.find(suitable) ?? ensureActivityShift(profile, kind === 'part' ? 'day' : kind);
}

function makeValidationContext(profile: Profile, snapshot: RotaSnapshot, settings: SwapSettings, request: SwapRequest): ValidationContext | undefined {
  const workingProfile = structuredClone(profile);
  const importedWeeks = Object.keys(snapshot.importedAt);
  const importedDateSet = new Set(importedWeeks.flatMap(week => dateRange(week, addDays(week, 6))));
  const snapshotDates = [...importedDateSet].sort();
  if (!snapshotDates.length) return undefined;
  const start = snapshotDates[0];
  const end = snapshotDates[snapshotDates.length - 1];
  const bankHolidays = new Set(settings.bankHolidays);

  const records = new Map<string, UnitRecord>();
  const descriptors = new Map<string, Assignment>();
  const unavailable: RotaProblem['unavailability'] = [];
  const workingDates = new Map<ISODate, Set<string>>();
  for (const [staffId, days] of Object.entries(snapshot.days)) for (const [date, day] of Object.entries(days)) {
    if (!importedDateSet.has(date)) continue;
    if (day.status === 'zero') unavailable.push({ staffId, date, kind: 'nonWorking', reason: 'Zero Day' });
    else if (day.status === 'leave') unavailable.push({ staffId, date, kind: 'leave', reason: 'Leave' });
    else if (day.status === 'training') unavailable.push({ staffId, date, kind: 'other', reason: 'Training' });
    else if (day.status === 'notAvailable') unavailable.push({ staffId, date, kind: 'other', reason: 'Not available' });

    if (!WORK_STATUSES.has(day.status)) continue;
    const activity = day.activity ?? '';
    const shift = shiftForActivity(workingProfile, activity, date, day.status === 'night' ? 'night' : day.status === 'longDay' ? 'long' : day.status === 'partShift' ? 'part' : 'day');
    const roleId = findRole(workingProfile, activity)?.id;
    const assignment: Assignment = { staffId, date, shiftTypeId: shift.id, ...(roleId ? { roleId } : {}) };
    descriptors.set(`${staffId}|${date}`, assignment);
    if (isCountedWork(day)) {
      const set = workingDates.get(date) ?? new Set<string>();
      set.add(staffId);
      workingDates.set(date, set);
    }
  }
  if (snapshot.unavailability?.length) unavailable.push(...snapshot.unavailability);

  const mkRecord = (staffId: string, dates: ISODate[], kind: UnitKind, activity: string): UnitRecord | undefined => {
    const assignments = dates.map(date => descriptors.get(`${staffId}|${date}`)).filter((a): a is Assignment => !!a);
    if (!assignments.length) return undefined;
    const hours = assignments.reduce((sum, assignment) => sum + shiftHours(workingProfile.shiftTypes.find(shift => shift.id === assignment.shiftTypeId)!), 0);
    const kindDayType = kind === 'nightBlock'
      ? dates.some(date => bankHolidays.has(date)) ? 'bankHoliday' : dates.some(date => weekday(date) >= 5) ? 'weekend' : 'weekday'
      : dayType(dates[0], bankHolidays);
    const unit: SwapUnit = { kind, staffId, activity, dates, dayType: kindDayType, hours };
    const record: UnitRecord = { unit, assignments, id: unitId(unit) };
    if (kind === 'dayShift') {
      record.dayShiftClass = dayType(dates[0], bankHolidays) !== 'weekday' && settings.weekendDayActivities.includes(activity) ? 'weekendDay' : 'normalDay';
    }
    records.set(record.id, record);
    return record;
  };

  // Create full night blocks first so a clash on any night moves the entire block.
  for (const [staffId, days] of Object.entries(snapshot.days)) {
    const nightDates = Object.keys(days).filter(date => snapshot.importedAt[addDays(date, -weekday(date))] && days[date].status === 'night' && !days[date].extra).sort();
    let block: ISODate[] = [];
    const flush = () => {
      if (!block.length) return;
      const first = days[block[0]];
      mkRecord(staffId, block, 'nightBlock', first.activity ?? '');
      block = [];
    };
    for (const date of nightDates) {
      if (block.length && addDays(block[block.length - 1], 1) !== date) flush();
      block.push(date);
    }
    flush();
  }

  for (const [staffId, days] of Object.entries(snapshot.days)) for (const [date, day] of Object.entries(days)) {
    if (day.status === 'longDay' && !day.extra) mkRecord(staffId, [date], 'longDay', day.activity ?? '');
    if (day.status === 'dayJob' && !day.extra) mkRecord(staffId, [date], 'dayShift', day.activity ?? '');
  }

  const baseAssignments = [...descriptors.values()];
  const leaveDates = new Set(request.leaveDates);
  for (const date of leaveDates) unavailable.push({ staffId: request.staffId, date, kind: 'leave', reason: request.leaveType === 'annual' ? 'Requested annual leave' : 'Requested study leave' });
  const problem: RotaProblem = { profile: workingProfile, start, end, fixed: [], unavailability: unavailable };
  return { problem, assignments: baseAssignments, availability: unavailable, profile: workingProfile, unitRecords: records, workingDates };
}

/** Assignments used to validate a swap, excluding requester extras being handed back on requested leave dates. */
export function assignmentsForSwapValidation(assignments: Assignment[], snapshot: RotaSnapshot, request: SwapRequest): Assignment[] {
  const leaveDates = new Set(request.leaveDates);
  return assignments.filter(assignment => !(
    assignment.staffId === request.staffId && leaveDates.has(assignment.date) &&
    snapshot.days[assignment.staffId]?.[assignment.date]?.extra
  ));
}

/** Read imported snapshot days with the same activity, place and shift semantics used by swaps. */
export function snapshotAssignments(profile: Profile, snapshot: RotaSnapshot, dates: ISODate[]): { profile: Profile; assignments: Assignment[] } {
  const workingProfile = structuredClone(profile);
  const chosenDates = new Set(dates);
  const assignments: Assignment[] = [];
  for (const [staffId, days] of Object.entries(snapshot.days)) for (const [date, day] of Object.entries(days)) {
    if (!chosenDates.has(date) || !WORK_STATUSES.has(day.status)) continue;
    const activity = day.activity ?? '';
    const kind = day.status === 'night' ? 'night' : day.status === 'longDay' ? 'long' : day.status === 'partShift' ? 'part' : 'day';
    const shift = shiftForActivity(workingProfile, activity, date, kind);
    const roleId = findRole(workingProfile, activity)?.id;
    assignments.push({ staffId, date, shiftTypeId: shift.id, ...(roleId ? { roleId } : {}) });
  }
  return { profile: workingProfile, assignments };
}

function excludedOnDate(staffId: string, date: ISODate, settings: SwapSettings, request: SwapRequest, profile?: Profile): boolean {
  if (staffId !== request.staffId && profile?.staff.find(person => person.id === staffId)?.locum) return true;
  if (request.excludeStaffIds?.includes(staffId)) return true;
  if (staffId !== request.staffId && request.askMode === 'only' && !(request.askStaffIds ?? []).includes(staffId)) return true;
  return settings.excluded.some(item => item.staffId === staffId && (!item.until || date <= item.until));
}

function requesterReturnAllowed(unit: SwapUnit, request: SwapRequest): boolean {
  const preference = request.returnWindow ?? { kind: 'any' as const };
  if (preference.kind === 'any') return true;
  if (preference.kind === 'dates') return unit.dates.every(date => date >= preference.from && date <= preference.to);
  const leave = [...request.leaveDates].sort();
  if (!leave.length) return true;
  const days = Math.max(0, Math.floor(preference.weeks)) * 7;
  const first = addDays(leave[0], -days);
  const last = addDays(leave.at(-1)!, days);
  return unit.dates.every(date => date >= first && date <= last);
}

function offReason(staffId: string, unit: SwapUnit, snapshot: RotaSnapshot, settings: SwapSettings, request?: SwapRequest, allowTraining = false, profile?: Profile): string | undefined {
  if (request && staffId === request.staffId) {
    const unavailableDates = new Set([...(request.leaveDates ?? []), ...(request.cantWorkDates ?? [])]);
    if (unit.dates.some(date => unavailableDates.has(date))) return 'The return shift falls on a leave or can’t-work date.';
    const snapshotReason = unit.dates.map(date => {
      const status = snapshot.days[staffId]?.[date]?.status;
      if (status === 'leave') return `Leave on ${date}`;
      if (status === 'training') return `Training on ${date}`;
      if (status === 'notAvailable' || status === 'available') return `Unavailable on ${date}`;
      return undefined;
    }).find(Boolean);
    if (snapshotReason) return snapshotReason;
    if (unit.dates.some(date => snapshot.unavailability?.some(item => {
        if (item.staffId !== staffId || item.date !== date) return false;
        if (!item.shiftTypeIds?.length) return true;
        const shiftId = profile?.shiftTypes.find(shift => shift.name === unit.activity || shift.id === unit.activity)?.id;
        return !shiftId || item.shiftTypeIds.includes(shiftId);
      }))) return 'The return shift falls on a leave or unavailable date.';
  }
  for (const date of unit.dates) {
    if (request && excludedOnDate(staffId, date, settings, request, profile)) return 'This doctor is excluded.';
    if ((settings.regularDaysOff[staffId] ?? []).includes(weekday(date))) return 'This is a confirmed regular day off.';
    const day = snapshot.days[staffId]?.[date];
    const status = profile ? effectiveDayStatus(profile, snapshot, settings, staffId, date) : day?.status;
    if (status === 'training' && allowTraining && request && staffId !== request.staffId && unit.kind === 'longDay') continue;
    if (status === 'zero') {
      continue;
    }
    return status === 'blank' ? 'A blank day is not off.' : `The doctor is not off (${status ?? 'not imported'}).`;
  }
  return undefined;
}

function receiveReason(staffId: string, unit: SwapUnit, snapshot: RotaSnapshot, settings: SwapSettings, request: SwapRequest, profile?: Profile): string | undefined {
  // The requester's return shift must be tomorrow or later, never today.
  if (staffId === request.staffId && unit.dates.some(date => date <= request.today)) {
    return 'The return shift must be after today.';
  }
  // Night blocks can be passed alongside existing day work, but that must not
  // bypass the requester's explicit leave or cannot-work dates.
  if (staffId === request.staffId) {
    const unavailable = new Set([...(request.leaveDates ?? []), ...(request.cantWorkDates ?? [])]);
    if (unit.dates.some(date => unavailable.has(date))) return 'The return shift falls on a leave or can’t-work date.';
  }
  if (unit.kind !== 'nightBlock') return offReason(staffId, unit, snapshot, settings, request, true, profile);
  for (const date of unit.dates) {
    const status = snapshot.days[staffId]?.[date]?.status ?? 'blank';
    if (status === 'dayJob' || status === 'longDay') continue;
    const reason = offReason(staffId, { ...unit, dates: [date] }, snapshot, settings, request, false, profile);
    if (reason) return reason;
  }
  return undefined;
}

function plainRuledOutReason(staffId: string, unit: SwapUnit, snapshot: RotaSnapshot, settings: SwapSettings, request: SwapRequest, profile?: Profile): Pick<RuledOut, 'reason' | 'group'> | undefined {
  if (unit.dates.some(date => excludedOnDate(staffId, date, settings, request, profile))) return { reason: 'Excluded from swap suggestions', group: 'excluded' };
  for (const date of unit.dates) {
    if ((settings.regularDaysOff[staffId] ?? []).includes(weekday(date))) return { reason: `Confirmed regular day off on ${date}`, group: 'other' };
    const day = snapshot.days[staffId]?.[date];
    const status = profile ? effectiveDayStatus(profile, snapshot, settings, staffId, date) : day?.status;
    if (!day && status !== 'zero') return { reason: `Their week isn't imported on ${date}`, group: 'notOnRota' };
    if (status === 'zero' || (status === 'training' && staffId !== request.staffId && unit.kind === 'longDay')) continue;
    if (status === 'blank') return { reason: Object.hasOwn(snapshot.importedAt, addDays(date, -weekday(date))) ? `Not on the rota then on ${date}` : `Their week isn't imported on ${date}`, group: 'notOnRota' };
    if (unit.kind === 'nightBlock' && (status === 'dayJob' || status === 'longDay')) continue;
    if (status === 'dayJob' || status === 'longDay' || status === 'night' || status === 'partShift') {
      return { reason: `Working ${day?.activity || (status === 'longDay' ? 'a long day' : status === 'night' ? 'nights' : 'a day shift')} on ${date}`, group: 'working' };
    }
    if (status === 'leave') return { reason: `On leave on ${date}`, group: 'leave' };
    if (status === 'training') return { reason: `Training on ${date}`, group: 'training' };
    if (status === 'available') return { reason: `Marked available rather than off on ${date}`, group: 'other' };
    if (status === 'notAvailable') return { reason: `Not available on ${date}`, group: 'other' };
  }
  return undefined;
}

/** Shared classification for the pre-search summary and the full search. */
export function classifySwapDates(snapshot: RotaSnapshot, settings: SwapSettings, request: SwapRequest): SwapDateClassification {
  const result: SwapDateClassification = { clashes: [], sortByHand: [], requestAsLeave: [], extraShiftsToHandBack: [] };
  const importedWeeks = new Set(Object.keys(snapshot.importedAt));
  const leaveDates = [...new Set(request.leaveDates)].filter(date => date >= request.today).sort();
  const days = snapshot.days[request.staffId] ?? {};
  /** Shifts moved by a swap must be after today, so a night run that includes today can only be sorted out by hand. */
  const nightRunIncludesToday = (date: ISODate) => {
    for (let current = date; current >= request.today && days[current]?.status === 'night'; current = addDays(current, -1)) if (current === request.today) return true;
    return false;
  };
  for (const date of leaveDates) {
    if (!importedWeeks.has(addDays(date, -weekday(date)))) continue;
    const day = days[date];
    if (!day) continue;
    const activity = day.activity ?? '';
    if (day.extra) { result.extraShiftsToHandBack.push({ date, activity }); continue; }
    if ((day.status === 'longDay' && date === request.today) || (day.status === 'night' && nightRunIncludesToday(date))) result.sortByHand.push({ date, activity });
    else if (day.status === 'night') result.clashes.push({ date, kind: 'nightBlock', activity });
    else if (day.status === 'longDay') result.clashes.push({ date, kind: 'longDay', activity });
    else if (day.status === 'partShift') result.sortByHand.push({ date, activity });
    else if (day.status === 'dayJob' && !snapshot.unavailability?.some(item => item.staffId === request.staffId && item.date === date)) {
      const weekendDay = (weekday(date) >= 5 || settings.bankHolidays.includes(date)) && settings.weekendDayActivities.includes(activity);
      if ((weekendDay || request.includeNormalDays) && date === request.today) result.sortByHand.push({ date, activity });
      else if (weekendDay || request.includeNormalDays) result.clashes.push({ date, kind: 'dayShift', activity });
      else result.requestAsLeave.push({ date, activity });
    }
  }
  return result;
}

interface NightPackage {
  movedShifts: MovedShift[];
  alerts: NonNullable<SwapPlan['alerts']>;
  leaveRequests: { date: ISODate; activity: string }[];
  toArrange: { date: ISODate; activity: string }[];
  rejectReason?: string;
}

function nightPackageForChain(
  chain: SwapChain, snapshot: RotaSnapshot, settings: SwapSettings, request: SwapRequest,
  allGives: Map<string, Set<ISODate>>, allNightReceives: Map<string, Set<ISODate>>, profile: Profile,
): NightPackage {
  const outcome: NightPackage = { movedShifts: [], alerts: [], leaveRequests: [], toArrange: [] };
  if (!chain.links.length || chain.links.some(link => link.gives.kind !== 'nightBlock')) return outcome;
  for (let index = 0; index < chain.links.length; index++) {
    const blockOwner = chain.links[index];
    const receiver = chain.links[(index + 1) % chain.links.length];
    const receiverGives = new Set(receiver.gives.dates);
    const ownerGives = allGives.get(blockOwner.staffId) ?? new Set<ISODate>();
    const ownerReceives = allNightReceives.get(blockOwner.staffId) ?? new Set<ISODate>();
    const first = blockOwner.gives.dates[0];
    const last = blockOwner.gives.dates[blockOwner.gives.dates.length - 1];
    const before = Math.max(1, Math.floor(settings.nightRestDaysBefore ?? 2));
    const afterDefault = blockOwner.gives.dates.length >= 4 ? 3 : 2;
    const after = Math.max(1, Math.floor(settings.nightRestDaysAfter ?? afterDefault));
    const daysToCheck = [
      ...blockOwner.gives.dates.map(date => ({ date, mandatory: true, nightDate: true })),
      ...Array.from({ length: before }, (_, offset) => ({ date: addDays(first, -(offset + 1)), mandatory: offset === 0, nightDate: false })),
      ...Array.from({ length: after }, (_, offset) => ({ date: addDays(last, offset + 1), mandatory: offset === 0, nightDate: false })),
    ];
    for (const checked of daysToCheck) {
      if (receiverGives.has(checked.date)) continue;
      const day = snapshot.days[receiver.staffId]?.[checked.date];
      const status = day?.status ?? 'blank';
      if (!checked.nightDate && (status === 'zero' || status === 'blank' || status === 'leave')) continue;
      if (checked.nightDate && !day?.extra && status !== 'dayJob' && status !== 'longDay') {
        const singleNight: SwapUnit = { ...blockOwner.gives, dates: [checked.date] };
        const unavailable = offReason(receiver.staffId, singleNight, snapshot, settings, request, false, profile);
        if (!unavailable) continue;
        outcome.rejectReason ??= `Cannot take the night on ${checked.date}: ${unavailable}`;
        continue;
      }
      if (status === 'night' && (!day?.extra || !checked.nightDate)) {
        outcome.alerts.push({ staffId: receiver.staffId, date: checked.date, message: 'The night block runs into existing nights' });
        continue;
      }
      if (status === 'dayJob' || status === 'longDay') {
        if (day?.extra) {
          const disposition = extraNightRestDisposition(checked.mandatory);
          if (disposition.reject) outcome.rejectReason ??= disposition.reject.replace('rest-day extra shift', `rest-day extra shift on ${checked.date}`);
          else outcome.alerts.push({ staffId: receiver.staffId, date: checked.date, message: disposition.alert! });
          continue;
        }
        const kind = status;
        const restUnit: SwapUnit = {
          kind: kind === 'longDay' ? 'longDay' : 'dayShift', staffId: receiver.staffId,
          activity: day?.activity ?? '', dates: [checked.date], dayType: dayType(checked.date, new Set(settings.bankHolidays)), hours: 0,
        };
        const cantWork = blockOwner.staffId === request.staffId && request.cantWorkDates?.includes(checked.date);
        const existingAbsence = blockOwner.staffId === request.staffId && (
          ['leave', 'training', 'notAvailable', 'available'].includes(snapshot.days[blockOwner.staffId]?.[checked.date]?.status ?? '') ||
          snapshot.unavailability?.some(item => item.staffId === blockOwner.staffId && item.date === checked.date)
        );
        const ownerFree = !existingAbsence && (!cantWork || kind === 'dayJob') && !ownerReceives.has(checked.date) && (ownerGives.has(checked.date) || (cantWork && kind === 'dayJob') || !offReason(blockOwner.staffId, restUnit, snapshot, settings, request, false, profile));
        if (ownerFree) {
          outcome.movedShifts.push({ fromStaffId: receiver.staffId, toStaffId: blockOwner.staffId, date: checked.date, activity: day?.activity ?? '', kind });
          if (blockOwner.staffId === request.staffId && (request.leaveDates.includes(checked.date) || (cantWork && kind === 'dayJob' && !existingAbsence))) {
            const item = { date: checked.date, activity: day?.activity ?? '' };
            if (kind === 'dayJob') outcome.leaveRequests.push(item);
            else outcome.toArrange.push(item);
          }
        } else if (checked.nightDate || checked.mandatory) outcome.rejectReason ??= `${checked.nightDate ? 'A shift on a night date' : 'A mandatory rest-day shift'} on ${checked.date} cannot be passed on.`;
        else outcome.alerts.push({ staffId: receiver.staffId, date: checked.date, message: 'A recommended rest-day shift cannot be passed on' });
        continue;
      }
      if (checked.mandatory) outcome.rejectReason ??= `A mandatory rest day on ${checked.date} contains ${status}.`;
      else outcome.alerts.push({ staffId: receiver.staffId, date: checked.date, message: `The recommended rest day contains ${status}` });
    }
  }
  return outcome;
}

export function nightPackageForChains(chains: SwapChain[], snapshot: RotaSnapshot, settings: SwapSettings, request: SwapRequest, profile: Profile): NightPackage {
  const combined: NightPackage = { movedShifts: [], alerts: [], leaveRequests: [], toArrange: [] };
  const moved = new Set<string>();
  const alerts = new Set<string>();
  const leaveRequests = new Set<string>();
  const toArrange = new Set<string>();
  const allGives = new Map<string, Set<ISODate>>();
  const allNightReceives = new Map<string, Set<ISODate>>();
  for (const chain of chains) for (let index = 0; index < chain.links.length; index++) {
    const link = chain.links[index];
    const gives = allGives.get(link.staffId) ?? new Set<ISODate>();
    for (const date of link.gives.dates) gives.add(date);
    allGives.set(link.staffId, gives);
    if (link.gives.kind === 'nightBlock') {
      const receiver = chain.links[(index + 1) % chain.links.length].staffId;
      const receives = allNightReceives.get(receiver) ?? new Set<ISODate>();
      for (const date of link.gives.dates) receives.add(date);
      allNightReceives.set(receiver, receives);
    }
  }
  for (const chain of chains) {
    const packageResult = nightPackageForChain(chain, snapshot, settings, request, allGives, allNightReceives, profile);
    combined.rejectReason ??= packageResult.rejectReason;
    for (const shift of packageResult.movedShifts) {
      const key = `${shift.fromStaffId}|${shift.toStaffId}|${shift.date}|${shift.kind}`;
      if (!moved.has(key)) { moved.add(key); combined.movedShifts.push(shift); }
    }
    for (const alert of packageResult.alerts) {
      const key = `${alert.staffId}|${alert.date}|${alert.message}`;
      if (!alerts.has(key)) { alerts.add(key); combined.alerts.push(alert); }
    }
    for (const item of packageResult.leaveRequests) {
      const key = `${item.date}|${item.activity}`;
      if (!leaveRequests.has(key)) { leaveRequests.add(key); combined.leaveRequests.push(item); }
    }
    for (const item of packageResult.toArrange) {
      const key = `${item.date}|${item.activity}`;
      if (!toArrange.has(key)) { toArrange.add(key); combined.toArrange.push(item); }
    }
  }
  return combined;
}

function nightPackageConflict(chains: SwapChain[], movedShifts: MovedShift[]): boolean {
  const primary = new Set(chains.flatMap(chain => chain.links.flatMap(link => link.gives.dates.map(date => `${link.staffId}|${date}`))));
  const sources = new Set<string>();
  for (const move of movedShifts) {
    const source = `${move.fromStaffId}|${move.date}`;
    if (primary.has(source) || sources.has(source)) return true;
    sources.add(source);
  }
  return false;
}

function compatible(a: UnitRecord, b: UnitRecord, settings: SwapSettings, request: SwapRequest): { ok: boolean; payDifferent: boolean } {
  const payDifferent = (a.unit.dayType === 'weekday' && b.unit.dayType !== 'weekday') ||
    (b.unit.dayType === 'weekday' && a.unit.dayType !== 'weekday');
  if (Math.abs(a.unit.hours - b.unit.hours) > Math.max(0, settings.hoursTolerance)) return { ok: false, payDifferent: false };
  if (a.unit.kind !== b.unit.kind) {
    const isDayShiftPair = a.unit.kind === 'dayShift' && (b.unit.kind === 'dayShift');
    if (!isDayShiftPair) return { ok: false, payDifferent: false };
  }
  if (a.unit.kind === 'nightBlock' || b.unit.kind === 'nightBlock') {
    return { ok: a.unit.kind === 'nightBlock' && b.unit.kind === 'nightBlock' && a.unit.dates.length === b.unit.dates.length, payDifferent };
  }
  if (a.unit.kind === 'longDay' || b.unit.kind === 'longDay') {
    return { ok: a.unit.kind === 'longDay' && b.unit.kind === 'longDay', payDifferent };
  }
  if (a.dayShiftClass === 'weekendDay' && b.dayShiftClass === 'weekendDay') return { ok: true, payDifferent };
  if (!request.includeNormalDays) return { ok: false, payDifferent: false };
  if (a.dayShiftClass === 'normalDay' && b.dayShiftClass === 'normalDay') return { ok: true, payDifferent };
  return { ok: true, payDifferent };
}

function movedAssignments(context: ValidationContext, chains: SwapChain[], extraMoves: MovedShift[] = []): Assignment[] {
  const moved = new Map<string, { owner: string; receiver: string; record: UnitRecord; asLeave: boolean }>();
  for (const chain of chains) for (let i = 0; i < chain.links.length; i++) {
    const owner = chain.links[i];
    const receiver = chain.links[(i + 1) % chain.links.length];
    const record = context.unitRecords.get(unitId(owner.gives));
    if (!record) continue;
    moved.set(record.id, { owner: owner.staffId, receiver: receiver.staffId, record, asLeave: !!chain.sameDay && i === 1 });
  }
  const removed = new Set([...moved.values()].flatMap(move => move.record.assignments.map(assignment => `${move.owner}|${assignment.date}`)));
  const out = context.assignments.filter(assignment => !removed.has(`${assignment.staffId}|${assignment.date}`));
  for (const move of moved.values()) if (!move.asLeave) for (const assignment of move.record.assignments) out.push({ ...assignment, staffId: move.receiver, fixed: undefined });
  for (const move of extraMoves) {
    const index = out.findIndex(assignment => assignment.staffId === move.fromStaffId && assignment.date === move.date);
    if (index < 0) continue;
    const [assignment] = out.splice(index, 1);
    out.push({ ...assignment, staffId: move.toStaffId, fixed: undefined });
  }
  return out;
}

function assignmentKey(staffId: string, assignment: Pick<Assignment, 'date' | 'shiftTypeId' | 'roleId'>): string {
  return `${staffId}|${assignment.date}|${assignment.shiftTypeId}|${assignment.roleId ?? ''}`;
}

function swapAddedAssignmentLabels(context: ValidationContext, chains: SwapChain[], extraMoves: MovedShift[]): Map<string, string> {
  const labels = new Map<string, string>();
  for (const chain of chains) for (let index = 0; index < chain.links.length; index++) {
    const link = chain.links[index];
    const receiver = chain.links[(index + 1) % chain.links.length].staffId;
    const record = context.unitRecords.get(unitId(link.gives));
    if (!record) continue;
    for (const assignment of record.assignments) labels.set(assignmentKey(receiver, assignment), link.gives.activity);
  }
  for (const move of extraMoves) {
    const assignment = context.assignments.find(item => item.staffId === move.fromStaffId && item.date === move.date);
    if (assignment) labels.set(assignmentKey(move.toStaffId, assignment), move.activity);
  }
  return labels;
}

function hoursAlertBreakdown(
  violation: Violation,
  context: ValidationContext,
  snapshot: RotaSnapshot,
  addedLabels: Map<string, string>,
  suggestion?: { date: ISODate; activity: string },
): HoursAlertBreakdown | undefined {
  const details = violation.details;
  const staffId = violation.staffId;
  if (details?.kind !== 'maxHours' || !staffId) return undefined;
  const shifts = details.shifts.map(shift => {
    const key = assignmentKey(staffId, shift);
    const activity = addedLabels.get(key) ?? snapshot.days[staffId]?.[shift.date]?.activity ??
      (shift.roleId ? context.profile.roles.find(role => role.id === shift.roleId)?.name : undefined) ??
      context.profile.shiftTypes.find(type => type.id === shift.shiftTypeId)?.name ?? 'Working shift';
    return { date: shift.date, activity, hours: shift.hours, fromSwap: addedLabels.has(key) };
  });
  const suggestionHours = suggestion
    ? details.shifts.filter(shift => shift.date === suggestion.date).reduce((total, shift) => total + shift.hours, 0)
    : 0;
  return {
    startDate: details.startDate,
    endDate: details.endDate,
    totalHours: details.totalHours,
    limitHours: details.limitHours,
    shifts,
    ...(suggestion ? { suggestionTotalHours: Math.max(0, details.totalHours - suggestionHours) } : {}),
  };
}

function relevantAvailability(context: ValidationContext, assignments: Assignment[], chains: SwapChain[] = [], extraMoves: MovedShift[] = []): RotaProblem['unavailability'] {
  const assigned = new Set(assignments.map(assignment => `${assignment.staffId}|${assignment.date}`));
  const received = new Set<string>();
  const passed = new Set(extraMoves.map(move => `${move.toStaffId}|${move.date}`));
  for (const chain of chains) for (let index = 0; index < chain.links.length; index++) {
    const record = context.unitRecords.get(unitId(chain.links[index].gives));
    if (!record) continue;
    const recipient = chain.links[(index + 1) % chain.links.length].staffId;
    for (const date of record.unit.dates) received.add(`${recipient}|${date}`);
  }
  for (const key of passed) received.add(key);
  const trainingReplaced = new Set(chains.flatMap(chain => chain.links.flatMap((link, index) =>
    link.gives.kind === 'longDay' && index + 1 < chain.links.length
      ? link.gives.dates.map(date => `${chain.links[index + 1].staffId}|${date}`) : [])));
  return context.availability.filter(item => {
    const key = `${item.staffId}|${item.date}`;
    return assigned.has(key) && !passed.has(key) && !(item.reason === 'Training' && trainingReplaced.has(key)) && !(item.kind === 'nonWorking' && received.has(key));
  });
}

function countWithChains(context: ValidationContext, request: SwapRequest, chains: SwapChain[]): Map<ISODate, Set<string>> {
  const counts = new Map<ISODate, Set<string>>([...context.workingDates].map(([date, ids]) => [date, new Set(ids)]));
  for (const date of request.leaveDates) counts.get(date)?.delete(request.staffId);
  const moves = chains.flatMap(chain => chain.links.flatMap((owner, index) => {
    if (owner.gives.kind === 'nightBlock') return [];
    return owner.gives.dates.map(date => ({ owner: owner.staffId, receiver: chain.links[(index + 1) % chain.links.length].staffId, date, asLeave: !!chain.sameDay && index === 1 }));
  }));
  // Remove every outgoing shift before adding incoming work, including same-date exchanges.
  for (const move of moves) counts.get(move.date)?.delete(move.owner);
  for (const move of moves) if (!move.asLeave) {
    const set = counts.get(move.date) ?? new Set<string>();
    set.add(move.receiver);
    counts.set(move.date, set);
  }
  return counts;
}

/** Most pay-back sets offered for one swap (owner, 23 November 2026). */
export const PAY_BACK_CHOICES = 5;

/** Net picked-up minus handed-over shifts for each participant. Day jobs are deliberately ignored. */
export function swapBalance(plan: Pick<SwapPlan, 'chains' | 'movedShifts' | 'leaveRequests' | 'toArrange' | 'payBackShifts'>, requesterId?: string): Map<string, { longDays: number; nights: number }> {
  const result = new Map<string, { longDays: number; nights: number }>();
  const add = (staffId: string, kind: 'longDays' | 'nights', amount: number) => {
    const current = result.get(staffId) ?? { longDays: 0, nights: 0 };
    current[kind] += amount;
    result.set(staffId, current);
  };
  for (const chain of plan.chains) for (let index = 0; index < chain.links.length; index++) {
    const link = chain.links[index];
    const receiver = chain.links[(index + 1) % chain.links.length].staffId;
    const kind = link.gives.kind === 'nightBlock' ? 'nights' : link.gives.kind === 'longDay' ? 'longDays' : undefined;
    if (!kind || (chain.sameDay && index === 1)) continue;
    const count = link.gives.dates.length;
    add(link.staffId, kind, -count);
    add(receiver, kind, count);
  }
  const requesterLeaveLongDays = new Set((plan.toArrange ?? []).map(item => item.date));
  for (const move of plan.movedShifts ?? []) {
    if (move.kind !== 'longDay') continue;
    // A long day passed to the requester for their own leave has no recipient in the balance.
    add(move.fromStaffId, 'longDays', -1);
    if (move.toStaffId !== requesterId || !requesterLeaveLongDays.has(move.date)) add(move.toStaffId, 'longDays', 1);
  }
  for (const move of plan.payBackShifts ?? []) {
    add(move.fromStaffId, 'longDays', -1);
    add(move.toStaffId, 'longDays', 1);
  }
  return result;
}

function minimumFor(date: ISODate, settings: SwapSettings): number {
  return settings.bankHolidays.includes(date) ? settings.minDoctorsBankHoliday : settings.minDoctors[weekday(date)] ?? 0;
}

function warningsFor(counts: Map<ISODate, Set<string>>, dates: ISODate[], settings: SwapSettings, baseline?: Map<ISODate, Set<string>>): SwapPlan['warnings'] {
  return [...new Set(dates)].sort().flatMap(date => {
    const doctors = counts.get(date)?.size;
    if (doctors === undefined) return [];
    const minimum = minimumFor(date, settings);
    const baselineDoctors = baseline ? baseline.get(date)?.size ?? 0 : undefined;
    return doctors < minimum && (baselineDoctors === undefined || doctors < baselineDoctors) ? [{ date, doctors, minimum }] : [];
  });
}

/** The requester's leave and pre-existing minimum warnings, shared by the live leave check and search. */
export function leaveMinimumWarningsForSnapshot(profile: Profile, snapshot: RotaSnapshot, settings: SwapSettings, request: Pick<SwapRequest, 'staffId' | 'leaveDates' | 'leaveType'> & { today?: ISODate }): Pick<SwapResult, 'leaveWarnings' | 'existingShortages'> {
  const context = makeValidationContext(profile, snapshot, settings, { ...request, today: '0000-01-01' });
  if (!context) return { leaveWarnings: [], existingShortages: [] };
  const knownDates = new Set(Object.keys(snapshot.importedAt).flatMap(week => dateRange(week, addDays(week, 6))));
  const dates = [...new Set(request.leaveDates)].filter(date => knownDates.has(date) && date >= (request.today ?? '0000-01-01'));
  const after = new Map<ISODate, Set<string>>([...context.workingDates].map(([date, staff]) => [date, new Set(staff)]));
  for (const date of dates) after.get(date)?.delete(request.staffId);
  return {
    leaveWarnings: warningsFor(after, dates, settings),
    existingShortages: warningsFor(context.workingDates, dates, settings),
  };
}

/** Minimum warnings caused by a proposed swap, compared with the current rota. */
export function minimumWarningsForSwap(before: Map<ISODate, Set<string>>, after: Map<ISODate, Set<string>>, dates: ISODate[], settings: SwapSettings): SwapPlan['warnings'] {
  return warningsFor(after, dates, settings, before);
}

function chainDistance(chain: SwapChain): number {
  return chain.links.reduce((total, link, index) => {
    const next = chain.links[(index + 1) % chain.links.length];
    const closest = Math.min(...link.gives.dates.flatMap(a => next.gives.dates.map(b => isoDistance(a, b))));
    return total + closest;
  }, 0);
}

function planDistance(plan: SwapPlan): number {
  return plan.chains.reduce((sum, chain) => sum + chainDistance(chain), 0);
}

function consecutive(dates: ISODate[]): boolean {
  const sorted = [...new Set(dates)].sort();
  return sorted.length >= 2 && sorted.every((date, index) => index === 0 || addDays(sorted[index - 1], 1) === date);
}

function blockLengthForPlan(plan: SwapPlan, request: SwapRequest): number | undefined {
  const longLeave = [...new Set(request.leaveDates.filter(date => plan.chains.some(chain => chain.links[0]?.gives.kind === 'longDay' && chain.links[0].gives.dates.includes(date))))].sort();
  const runs: ISODate[][] = [];
  for (const date of longLeave) {
    const current = runs.at(-1);
    if (current && addDays(current.at(-1)!, 1) === date) current.push(date);
    else runs.push([date]);
  }
  for (const run of runs.filter(item => item.length >= 2).sort((a, b) => b.length - a.length)) {
    const chains = run.map(date => plan.chains.find(chain => chain.links[0]?.gives.kind === 'longDay' && chain.links[0].gives.dates.includes(date)));
    if (chains.some(chain => !chain || chain.links.length !== 2 || chain.links[1].gives.kind !== 'longDay')) continue;
    const direct = chains as SwapChain[];
    const cover = direct[0].links[1].staffId;
    if (direct.some(chain => chain.links[1].staffId !== cover)) continue;
    const returns = direct.flatMap(chain => chain.links[1].gives.dates);
    if (returns.length === run.length && consecutive(returns)) return run.length;
  }
  return undefined;
}

function isLegacyWholeWeekendPlan(plan: SwapPlan, request: SwapRequest): boolean {
  const leave = new Set(request.leaveDates);
  for (const saturday of request.leaveDates.filter(date => weekday(date) === 5)) {
    const sunday = addDays(saturday, 1);
    if (!leave.has(sunday)) continue;
    const first = plan.chains.find(chain => chain.links[0]?.gives.dates.includes(saturday));
    const second = plan.chains.find(chain => chain.links[0]?.gives.dates.includes(sunday));
    if (!first || !second || first.links.length !== 2 || second.links.length !== 2 || first.links[0].gives.kind === 'nightBlock' || second.links[0].gives.kind === 'nightBlock') continue;
    if (first.links[1].staffId !== second.links[1].staffId) continue;
    const returns = [...first.links[1].gives.dates, ...second.links[1].gives.dates];
    const returnSaturday = returns.find(date => weekday(date) === 5);
    if (returnSaturday && returns.includes(addDays(returnSaturday, 1))) return true;
  }
  return false;
}

function returnPatternRank(plan: SwapPlan, pattern: NonNullable<SwapRequest['returnPattern']>): number {
  if (pattern === 'noPreference') return 0;
  const returnsByCover = new Map<string, ISODate[]>();
  for (const chain of plan.chains) {
    const requester = chain.links[0];
    const cover = chain.links[1];
    if (!requester || !cover) continue;
    const dates = returnsByCover.get(cover.staffId) ?? [];
    dates.push(...cover.gives.dates);
    returnsByCover.set(cover.staffId, dates);
  }
  const patterns = [...returnsByCover.values()].filter(dates => dates.length >= 2).map(dates => {
    const sorted = [...new Set(dates)].sort();
    return sorted.length >= 2 && sorted.every((date, index) => index === 0 || addDays(sorted[index - 1], 1) === date);
  });
  if (!patterns.length) return 1;
  const matches = pattern === 'consecutive' ? patterns.some(Boolean) : patterns.some(value => !value);
  return matches ? 0 : 1;
}

function returnDayTypeRank(plan: SwapPlan, preference: NonNullable<SwapRequest['returnDayType']>, bankHolidays: ReadonlySet<ISODate>): number {
  if (preference === 'noPreference') return 0;
  const dates = plan.chains.flatMap(chain => chain.links.at(-1)?.gives.dates ?? []);
  if (!dates.length) return 1;
  const isWeekendRate = (date: ISODate) => bankHolidays.has(date) || weekday(date) >= 5;
  const matches = preference === 'weekdays' ? dates.every(date => !isWeekendRate(date)) : dates.every(isWeekendRate);
  return matches ? 0 : 1;
}

function comparePlans(a: SwapPlan, b: SwapPlan, returnPattern: NonNullable<SwapRequest['returnPattern']>, returnDayType: NonNullable<SwapRequest['returnDayType']>, bankHolidays: ReadonlySet<ISODate>): number {
  return b.cleared.length - a.cleared.length || a.people - b.people ||
    (a.toArrange?.length ?? 0) - (b.toArrange?.length ?? 0) ||
    Number(a.chains.some(chain => chain.sameDay) || !!a.missedTraining?.length) - Number(b.chains.some(chain => chain.sameDay) || !!b.missedTraining?.length) ||
    a.shiftsMoved - b.shiftsMoved ||
    (a.leaveRequests?.length ?? 0) - (b.leaveRequests?.length ?? 0) ||
    returnPatternRank(a, returnPattern) - returnPatternRank(b, returnPattern) ||
    returnDayTypeRank(a, returnDayType, bankHolidays) - returnDayTypeRank(b, returnDayType, bankHolidays) ||
    a.warnings.length - b.warnings.length ||
    (a.alerts?.length ?? 0) - (b.alerts?.length ?? 0) ||
    Number(a.chains.some(chain => chain.payDifferent)) - Number(b.chains.some(chain => chain.payDifferent)) ||
    planDistance(a) - planDistance(b);
}

/** Order equivalent pay-back choices by saved preferences, then their strain increase. */
export function rankPayBackSets(profile: Profile, snapshot: RotaSnapshot, candidates: PayBackShift[][],
  pattern: NonNullable<SwapRequest['returnPattern']>, dayTypePreference: NonNullable<SwapRequest['returnDayType']>, bankHolidays: ReadonlySet<ISODate>, strainRank = new Map<string,number>()): PayBackShift[][] {
  const rank = (moves: PayBackShift[]) => {
    const dates = [...new Set(moves.map(move => move.date))].sort();
    const consecutive = dates.length < 2 || dates.every((date,index) => index === 0 || addDays(dates[index-1]!,1) === date);
    const patternPenalty = pattern === 'noPreference' ? 0 : (pattern === 'consecutive') === consecutive ? 0 : 1;
    const dayPenalty = dayTypePreference === 'noPreference' || dates.every(date => (dayTypePreference === 'weekdays' ? weekday(date) < 5 && !bankHolidays.has(date) : weekday(date) >= 5 || bankHolidays.has(date))) ? 0 : 1;
    const strainKey=moves.map(move=>`${move.fromStaffId}>${move.toStaffId}:${move.date}:${move.activity}`).sort().join('|');
    let strain = strainRank.get(strainKey);
    if (strain === undefined) { strain = swapStrainLines(profile,snapshot,{chains:[],payBackShifts:moves},[...bankHolidays]).worsening; strainRank.set(strainKey,strain); }
    return [patternPenalty,dayPenalty,strain,...dates.map(date=>Number(date.replaceAll('-','')))];
  };
  return candidates.sort((a,b) => {
    const left=rank(a),right=rank(b);
    for(let index=0;index<Math.max(left.length,right.length);index++) if((left[index]??0)!==(right[index]??0)) return (left[index]??0)-(right[index]??0);
    return 0;
  });
}

function planHasMissedTraining(plan: SwapPlan): boolean {
  return !!plan.missedTraining?.length;
}
function planHasNwdSwap(plan: SwapPlan): boolean {
  return plan.chains.some(chain => !!chain.sameDay);
}
function planIsDirect(plan: SwapPlan): boolean {
  return Math.max(2, ...plan.chains.map(chain => chain.links.length)) === 2;
}
/** Lower-ranked direct kinds that get reserved first-page places. */
function directLowerKind(plan: SwapPlan): 'missedTraining' | 'nwd' | undefined {
  if (!planIsDirect(plan)) return undefined;
  if (planHasMissedTraining(plan)) return 'missedTraining';
  if (planHasNwdSwap(plan)) return 'nwd';
  return undefined;
}

function compareChains(a: SwapChain, b: SwapChain): number {
  const peopleA = a.links.length - 1, peopleB = b.links.length - 1;
  const movedA = a.links.reduce((sum, link) => sum + link.gives.dates.length, 0);
  const movedB = b.links.reduce((sum, link) => sum + link.gives.dates.length, 0);
  return peopleA - peopleB || Number(a.payDifferent) - Number(b.payDifferent) || movedA - movedB || chainDistance(a) - chainDistance(b);
}

/** Find possible cycles of shift exchanges without mutating profile, snapshot or settings. */
export interface SwapSearchProgress { stage: string; optionsFound: number; partialResult?: SwapResult }

export function findSwaps(profile: Profile, snapshot: RotaSnapshot, settings: SwapSettings, request: SwapRequest, onProgress?: (progress: SwapSearchProgress) => void): SwapResult {
  const searchStarted = Date.now();
  const timeExpired = () => request.deadlineMs != null && Date.now() - searchStarted >= request.deadlineMs;
  const progress = (stage: string, optionsFound = 0, partialResult?: SwapResult) => onProgress?.({ stage, optionsFound, ...(partialResult ? { partialResult } : {}) });
  const state: SearchState = { limits: new Set() };
  const context = makeValidationContext(profile, snapshot, settings, request);
  const result: SwapResult = { clashes: [], sortByHand: [], requestAsLeave: [], extraShiftsToHandBack: [], plans: [], ruledOut: [], leaveWarnings: [], existingShortages: [], noRulesWarning: !activeRules(profile).some(rule => WORK_TIME_RULES.has(rule.type) || (rule.type === 'count' && !!rule.perWeekAverage)), truncated: false };
  if (!context) return result;
  // A zero-hour min-rest rule cannot add a violation beyond overlap, which is
  // checked separately. Skip redundant rules in the repeated movement checks.
  const validationProfile = { ...context.profile, rules: context.profile.rules.filter(rule => rule.type !== 'minRest' || rule.hours > 0) };
  const validationProblem = { ...context.problem, profile: validationProfile };
  const returnPattern = request.returnPattern ?? settings.returnPattern ?? 'consecutive';
  const returnDayType = request.returnDayType ?? settings.returnDayType ?? 'noPreference';
  const bankHolidays = new Set(settings.bankHolidays);
  const payBackStrainCache = new Map<string,number>();
  const rankPlans = (a: SwapPlan, b: SwapPlan) => comparePlans(a, b, returnPattern, returnDayType, bankHolidays);
  const chosenStaff = new Set(request.askStaffIds ?? []);
  const preferChosen = request.askMode === 'prefer' && chosenStaff.size > 0;
  const chainUsesChosen = (chain: SwapChain) => chain.links.slice(1).every(link => chosenStaff.has(link.staffId));
  const planUsesChosen = (plan: Pick<SwapPlan, 'chains'>) => plan.chains.every(chainUsesChosen);

  const recordsById = context.unitRecords;
  const today = request.today;
  const importedWeeks = new Set(Object.keys(snapshot.importedAt));
  const isImportedDate = (date: ISODate) => importedWeeks.has(addDays(date, -weekday(date)));
  const knownDates = new Set(Object.keys(snapshot.importedAt).flatMap(week => dateRange(week, addDays(week, 6))));
  const clashIds = new Set<string>();
  const byDate = new Map<string, SwapUnit>();
  for (const record of recordsById.values()) for (const date of record.unit.dates) byDate.set(`${record.unit.staffId}|${date}|${record.unit.kind}`, record.unit);

  const classification = classifySwapDates(snapshot, settings, request);
  result.sortByHand = classification.sortByHand;
  result.requestAsLeave = classification.requestAsLeave;
  result.extraShiftsToHandBack = classification.extraShiftsToHandBack;
  for (const item of classification.clashes) {
    const unit = byDate.get(`${request.staffId}|${item.date}|${item.kind}`);
    if (unit && unit.dates.every(date => date > today) && !clashIds.has(unitId(unit))) { result.clashes.push(unit); clashIds.add(unitId(unit)); }
  }
  result.clashes.sort((a, b) => a.dates[0].localeCompare(b.dates[0]) || a.staffId.localeCompare(b.staffId));
  result.sortByHand.sort((a, b) => a.date.localeCompare(b.date));
  result.requestAsLeave.sort((a, b) => a.date.localeCompare(b.date));

  const minimumWarnings = leaveMinimumWarningsForSnapshot(profile, snapshot, settings, request);
  result.leaveWarnings = minimumWarnings.leaveWarnings;
  result.existingShortages = minimumWarnings.existingShortages;
  if (!result.clashes.length) return { ...result, truncated: false };

  const startUnit = (unit: SwapUnit) => recordsById.get(unitId(unit))!;
  const profileStaff = new Set(profile.staff.map(staff => staff.id));
  // Every shift that moves, including a colleague-to-colleague step, must be
  // dated after today and have an imported rota day.
  const futureRecords = [...recordsById.values()].filter(record => profileStaff.has(record.unit.staffId) && record.unit.dates.every(date => date > today && isImportedDate(date)));
  const validationContext: ValidationContext = {
    ...context,
    // Handed-back extras are still physical work for cover, but don't count
    // against the requester on dates they have asked to take as leave.
    assignments: assignmentsForSwapValidation(context.assignments, snapshot, request),
  };
  const baselineAssignments = validationContext.assignments;
  const baselineProblem = { ...validationProblem, unavailability: relevantAvailability(context, baselineAssignments) };
  const baselineFull = validate(baselineProblem, baselineAssignments, { skipFairness: true });
  const baselineFullCounts = violationCounts(baselineFull.violations, context.profile);
  const baselineSoftCounts = new Map<string, number>();
  for (const item of baselineFull.soft) {
    const key = `${item.ruleId}|${item.staffId}|${item.period ?? ''}|${item.detail}|${item.shortfall}`;
    baselineSoftCounts.set(key, (baselineSoftCounts.get(key) ?? 0) + 1);
  }
  progress('Preparing swaps');

  const validationReason = new Map<string, string>();
  const validChainsByClash = new Map<string, SwapChain[]>();
  const checkedStaffByClash = new Map<string, Set<string>>();
  const completedClashes = new Set<string>();
  const cappedClashes = new Set<string>();
  const planLimitedChainKeys = new Set<string>();
  const globallyUsedChainKeys = new Set<string>();
  const assignmentsByStaff = new Map<string, Assignment[]>();
  for (const assignment of baselineAssignments) {
    const list = assignmentsByStaff.get(assignment.staffId) ?? [];
    list.push(assignment);
    assignmentsByStaff.set(assignment.staffId, list);
  }
  const staffBaselineCache = new Map<string, ViolationBaseline>();
  const staffBaseline = (staffId: string) => {
    const cached = staffBaselineCache.get(staffId);
    if (cached) return cached;
    const report = validate(validationProblem, assignmentsByStaff.get(staffId) ?? [], { staffIds: [staffId], individualOnly: true });
    const counts = violationCounts(report.violations.filter(violation => violation.staffId === staffId), context.profile);
    staffBaselineCache.set(staffId, counts);
    return counts;
  };
  const staffValidationCache = new Map<string, { ok: boolean; reason?: string }>();
  const validateStaffMovements = (chains: SwapChain[]): { ok: boolean; reason?: string } => {
    const packageResult = nightPackageForChains(chains, snapshot, settings, request, profile);
    if (packageResult.movedShifts.some(move => move.date <= today)) return { ok: false, reason: 'A moved shift is on or before today.' };
    if (packageResult.rejectReason) return { ok: false, reason: packageResult.rejectReason };
    if (nightPackageConflict(chains, packageResult.movedShifts)) return { ok: false, reason: 'A rest-day shift is already moving in this plan.' };
    const movements = new Map<string, { gives: UnitRecord[]; receives: UnitRecord[] }>();
    for (const chain of chains) for (let index = 0; index < chain.links.length; index++) {
      const owner = chain.links[index];
      const receiver = chain.links[(index + 1) % chain.links.length];
      const record = recordsById.get(unitId(owner.gives));
      if (!record) continue;
      const ownerMovement = movements.get(owner.staffId) ?? { gives: [], receives: [] };
      ownerMovement.gives.push(record);
      movements.set(owner.staffId, ownerMovement);
      const receiverMovement = movements.get(receiver.staffId) ?? { gives: [], receives: [] };
      if (!chain.sameDay || index !== 1) receiverMovement.receives.push(record);
      movements.set(receiver.staffId, receiverMovement);
    }
    for (const move of packageResult.movedShifts) {
      if (!movements.has(move.fromStaffId)) movements.set(move.fromStaffId, { gives: [], receives: [] });
      if (!movements.has(move.toStaffId)) movements.set(move.toStaffId, { gives: [], receives: [] });
    }
    for (const [staffId, movement] of movements) {
      const gives = [...movement.gives].sort((a, b) => a.id.localeCompare(b.id));
      const receives = [...movement.receives].sort((a, b) => a.id.localeCompare(b.id));
      const movedOut = packageResult.movedShifts.filter(move => move.fromStaffId === staffId).sort((a, b) => a.date.localeCompare(b.date));
      const movedIn = packageResult.movedShifts.filter(move => move.toStaffId === staffId).sort((a, b) => a.date.localeCompare(b.date));
      const cacheKey = `${staffId}|g:${gives.map(record => record.id).join(';')}|r:${receives.map(record => record.id).join(';')}|go:${movedOut.map(move => `${move.date}:${move.kind}`).join(';')}|ri:${movedIn.map(move => `${move.fromStaffId}:${move.date}:${move.kind}`).join(';')}`;
      const cached = staffValidationCache.get(cacheKey);
      if (cached) {
        if (!cached.ok) return cached;
        continue;
      }
      const removedDates = new Set(gives.flatMap(record => record.assignments.map(assignment => assignment.date)));
      for (const move of movedOut) removedDates.add(move.date);
      const assignments = (assignmentsByStaff.get(staffId) ?? []).filter(assignment => !removedDates.has(assignment.date));
      for (const record of receives) for (const assignment of record.assignments) assignments.push({ ...assignment, staffId, fixed: undefined });
      for (const move of movedIn) {
        const assignment = (assignmentsByStaff.get(move.fromStaffId) ?? []).find(item => item.date === move.date);
        if (assignment) assignments.push({ ...assignment, staffId, fixed: undefined });
      }
      const receivedDates = new Set([...receives.flatMap(record => record.unit.dates), ...movedIn.map(move => move.date)]);
      const assignedDates = new Set(assignments.map(assignment => assignment.date));
      const availability = context.availability.filter(item => item.staffId === staffId && assignedDates.has(item.date) &&
        !movedIn.some(move => move.date === item.date) &&
        !(item.reason === 'Training' && staffId !== request.staffId && receives.some(record => record.unit.kind === 'longDay' && record.unit.dates.includes(item.date))) &&
        (item.kind !== 'nonWorking' || !receivedDates.has(item.date)));
      const report = validate({ ...validationProblem, unavailability: availability }, assignments, { staffIds: [staffId], individualOnly: true });
      const newViolations = addedViolations(
        report.violations.filter(violation => violation.staffId === staffId),
        staffBaseline(staffId),
        context.profile,
      );
      const rejected = newViolations.find(violation => violationDisposition(violation, context.profile) === 'reject');
      const checked = rejected ? { ok: false, reason: rejectionMessage(rejected) } : { ok: true };
      staffValidationCache.set(cacheKey, checked);
      if (!checked.ok) return checked;
    }
    return { ok: true };
  };

  const payBackVariants = (plan: SwapPlan): PayBackShift[][] => {
    const balance = swapBalance(plan, request.staffId);
    if ([...balance.values()].some(item => item.nights !== 0)) return [];
    const positive = [...balance].filter(([, item]) => item.longDays > 0).map(([staffId, item]) => ({ staffId, count: item.longDays }));
    const negative = [...balance].filter(([, item]) => item.longDays < 0).map(([staffId, item]) => ({ staffId, count: -item.longDays }));
    if (!positive.length && !negative.length) return [[]];
    if (positive.reduce((sum, item) => sum + item.count, 0) !== negative.reduce((sum, item) => sum + item.count, 0)) return [];
    const pairs: { fromStaffId: string; toStaffId: string; count: number }[] = [];
    const owes = negative.map(item => ({ ...item }));
    for (const owner of positive) {
      let remaining = owner.count;
      for (const worker of owes) {
        if (!remaining || !worker.count) continue;
        const count = Math.min(remaining, worker.count);
        pairs.push({ fromStaffId: owner.staffId, toStaffId: worker.staffId, count });
        remaining -= count; worker.count -= count;
      }
    }
    const occupied = new Set([
      ...plan.chains.flatMap(chain => chain.links.flatMap(link => link.gives.dates.map(date => `${link.staffId}|${date}`))),
      ...(plan.movedShifts ?? []).map(move => `${move.fromStaffId}|${move.date}`),
    ]);
    let candidates: PayBackShift[][] = [[]];
    for (const pair of pairs) {
      const available = Object.entries(snapshot.days[pair.fromStaffId] ?? {}).filter(([date, day]) => {
        if (day.status !== 'longDay' || (today && date <= today) || occupied.has(`${pair.fromStaffId}|${date}`)) return false;
        const unit: SwapUnit = { kind: 'longDay', staffId: pair.fromStaffId, activity: day.activity ?? '', dates: [date], dayType: dayType(date, bankHolidays), hours: 0 };
        if (!isImportedDate(date) || (pair.toStaffId === request.staffId && !requesterReturnAllowed(unit, request))) return false;
        return !offReason(pair.toStaffId, unit, snapshot, settings, request, false, profile);
      }).sort(([a], [b]) => a.localeCompare(b));
      if (available.length < pair.count) return [];
      const sets: PayBackShift[][] = [];
      const choose = (start: number, picked: PayBackShift[]) => {
        if (sets.length >= 30) return;
        if (picked.length === pair.count) { sets.push(picked); return; }
        for (let index = start; index <= available.length - (pair.count - picked.length); index++) {
          const [date, day] = available[index];
          choose(index + 1, [...picked, { fromStaffId: pair.fromStaffId, toStaffId: pair.toStaffId, date, activity: day.activity ?? '' }]);
        }
      };
      choose(0, []);
      const combined: PayBackShift[][] = [];
      for (const prefix of candidates) for (const suffix of sets) {
        combined.push([...prefix, ...suffix]);
        if (combined.length >= 90) break;
      }
      candidates = combined;
    }
    const pattern = request.returnPattern ?? settings.returnPattern ?? 'consecutive';
    const dayTypePreference = request.returnDayType ?? settings.returnDayType ?? 'noPreference';
    const orderedCandidates = rankPayBackSets(profile,snapshot,candidates,pattern,dayTypePreference,bankHolidays,payBackStrainCache);
    // Owner, 23 November 2026: up to 5 pay-back choices per swap.
    return orderedCandidates.slice(0, PAY_BACK_CHOICES);
  };

  let timedOut = false;
  for (const clash of result.clashes) {
    if (timeExpired()) { timedOut = true; break; }
    progress('Building swap chains', [...validChainsByClash.values()].reduce((sum, chains) => sum + chains.length, 0));
    const root = startUnit(clash);
    const candidatesByDistance = [...futureRecords].sort((a, b) => {
      const distanceA = Math.min(...a.unit.dates.flatMap(date => clash.dates.map(clashDate => isoDistance(date, clashDate))));
      const distanceB = Math.min(...b.unit.dates.flatMap(date => clash.dates.map(clashDate => isoDistance(date, clashDate))));
      return distanceA - distanceB || a.unit.staffId.localeCompare(b.unit.staffId) || a.id.localeCompare(b.id);
    });
    const found: SwapChain[] = [];
    const keys = new Set<string>();
    const checkedStaff = new Set<string>();
    // Same-day pairs are direct only and bypass return-date availability and hours matching.
    if (clash.kind === 'longDay' && clash.dayType === 'weekday' && clash.dates.length === 1) {
      const date = clash.dates[0];
      for (const candidate of futureRecords) {
        const staffId = candidate.unit.staffId;
        if (candidate.unit.dates[0] === date) checkedStaff.add(staffId);
        if (staffId === request.staffId || profile.staff.find(person => person.id === staffId)?.locum || candidate.unit.kind !== 'dayShift' || candidate.unit.dates[0] !== date) continue;
        const sessions = snapshot.days[staffId]?.[date]?.sessions;
        if (!sessions?.includes('am') || !sessions.includes('pm')) continue;
        if (excludedOnDate(staffId, date, settings, request, profile) || (settings.regularDaysOff[staffId] ?? []).includes(weekday(date))) continue;
        const doctors = (context.workingDates.get(date)?.size ?? 0) - 1;
        const minimum = minimumFor(date, settings);
        if (doctors < minimum) {
          validationReason.set(`${unitId(clash)}|${staffId}`, `Leave on their ${candidate.unit.activity || 'normal working'} day would leave ${doctors} of ${minimum} working, so it's likely to be refused`);
          continue;
        }
        const chain: SwapChain = { links: [{ staffId: request.staffId, gives: clash }, { staffId, gives: candidate.unit }], payDifferent: false, sameDay: { doctors, minimum } };
        const checked = validateStaffMovements([chain]);
        if (checked.ok) found.push(chain);
        else validationReason.set(`${unitId(clash)}|${staffId}`, checked.reason ?? 'Adds a rule break.');
      }
    }
    const maxPeople = Math.min(4, Math.max(2, settings.maxChain));
    for (let people = 2; people <= maxPeople; people++) {
      progress(`Building ${people}-person swap chains`, found.length);
      const budget = people > 2 ? (clash.kind === 'nightBlock' ? NIGHT_LONG_CHAIN_BUDGETS : LONG_CHAIN_BUDGETS)[people as 3 | 4] : undefined;
      const phases = budget && preferChosen
        ? [{ candidates: candidatesByDistance.filter(candidate => chosenStaff.has(candidate.unit.staffId)), chosenOnly: true, skipChosen: false }, { candidates: candidatesByDistance, chosenOnly: false, skipChosen: true }]
        : [{ candidates: candidatesByDistance, chosenOnly: request.askMode === 'only', skipChosen: false }];
      for (const phase of phases) {
        let phaseSteps = 0;
        let phaseValidations = 0;
        let phaseCapped = false;
        const walk = (links: SwapChain['links']) => {
          if (phaseCapped || timeExpired()) { if (timeExpired()) timedOut = true; return; }
          const last = links[links.length - 1];
          const current = recordsById.get(unitId(last.gives))!;
          if (links.length === people) {
            const close = compatible(current, root, settings, request);
            const requesterReason = close.ok
              ? !requesterReturnAllowed(current.unit, request) ? 'The return shift is outside the chosen return window.' : receiveReason(request.staffId, current.unit, snapshot, settings, request, profile)
              : undefined;
            if (requesterReason) for (const link of links.slice(1)) validationReason.set(`${unitId(clash)}|${link.staffId}`, requesterReason);
            if (close.ok && !requesterReason) {
              const hasWeekday = links.some(link => link.gives.dayType === 'weekday');
              const hasWeekend = links.some(link => link.gives.dayType !== 'weekday');
              const chain: SwapChain = { links: [...links], payDifferent: hasWeekday && hasWeekend };
              if (phase.skipChosen && chainUsesChosen(chain)) return;
              const key = chain.links.map(link => `${link.staffId}:${unitId(link.gives)}`).join('>');
              if (!keys.has(key)) {
                if (budget && ++phaseValidations > budget.validations) {
                  phaseCapped = true;
                  cappedClashes.add(unitId(clash));
                  state.limits.add('chainSample');
                  return;
                }
                keys.add(key);
                const checked = validateStaffMovements([chain]);
                if (checked.ok) found.push(chain);
                else for (const link of links.slice(1)) validationReason.set(`${unitId(clash)}|${link.staffId}`, checked.reason ?? 'Adds a working-time rule break.');
              }
            }
            return;
          }
          for (const candidate of phase.candidates) {
            if (timeExpired()) { timedOut = true; return; }
            if (budget && ++phaseSteps > budget.steps) {
              phaseCapped = true;
              cappedClashes.add(unitId(clash));
              state.limits.add('chainSample');
              return;
            }
            if (candidate.unit.staffId === request.staffId || profile.staff.find(person => person.id === candidate.unit.staffId)?.locum || links.some(link => link.staffId === candidate.unit.staffId)) continue;
            checkedStaff.add(candidate.unit.staffId);
            if (receiveReason(candidate.unit.staffId, current.unit, snapshot, settings, request, profile)) continue;
            const match = compatible(current, candidate, settings, request);
            if (!match.ok) continue;
            walk([...links, { staffId: candidate.unit.staffId, gives: candidate.unit }]);
            if (phaseCapped) return;
          }
        };
        walk([{ staffId: request.staffId, gives: clash }]);
      }
    }
    found.sort((a, b) => preferChosen ? Number(chainUsesChosen(b)) - Number(chainUsesChosen(a)) || compareChains(a, b) : compareChains(a, b));
    validChainsByClash.set(unitId(clash), found);
    checkedStaffByClash.set(unitId(clash), checkedStaff);
    if (!timedOut) completedClashes.add(unitId(clash));
    if (timedOut) break;
  }

  const orderedClashes = [...result.clashes];
  const markPlanLimited = (plan: Pick<SwapPlan, 'chains'>) => {
    for (const chain of plan.chains) for (const link of chain.links.slice(1)) {
      planLimitedChainKeys.add(`${unitId(chain.links[0].gives)}|${link.staffId}`);
    }
  };
  const choices = orderedClashes.map(unit => validChainsByClash.get(unitId(unit)) ?? []);
  const candidatePlans: SwapPlan[] = [];
  const candidatePlanKeys = new Set<string>();
  const picked: SwapChain[] = [];
  const usedUnits = new Set<string>();
  let planSteps = 0;
  let combinationCapped = false;
  const buildPlan = (cleared: SwapUnit[]) => {
    if (!picked.length) return;
    const signature = picked.map(chain => chain.links.map(link => `${link.staffId}:${unitId(link.gives)}`).join('>')).sort().join('|');
    if (candidatePlanKeys.has(signature)) return;
    candidatePlanKeys.add(signature);
    const packageResult = nightPackageForChains(picked, snapshot, settings, request, profile);
    if (packageResult.rejectReason || packageResult.movedShifts.some(move => move.date <= today) || nightPackageConflict(picked, packageResult.movedShifts)) return;
    const people = new Set(picked.flatMap(chain => chain.links.slice(1).map(link => link.staffId)));
    const sameDayLeave = picked.filter(chain => chain.sameDay).map(chain => ({ date: chain.links[1].gives.dates[0], activity: chain.links[1].gives.activity }));
    const missedTraining = picked.flatMap(chain => chain.links.flatMap((link, index) => {
      const receiver = chain.links[(index + 1) % chain.links.length].staffId;
      return link.gives.kind === 'longDay' && receiver !== request.staffId
        ? link.gives.dates.filter(date => snapshot.days[receiver]?.[date]?.status === 'training').map(date => ({ staffId: receiver, date })) : [];
    }));
    const plan: SwapPlan = {
      ...(missedTraining.length ? { missedTraining } : {}),
      chains: [...picked], people: people.size,
      shiftsMoved: picked.reduce((sum, chain) => sum + chain.links.reduce((sub, link) => sub + link.gives.dates.length, 0), 0) + packageResult.movedShifts.length,
      cleared: [...cleared], remaining: result.clashes.filter(unit => !cleared.some(done => unitId(done) === unitId(unit))),
      warnings: [],
      ...(packageResult.movedShifts.length ? { movedShifts: packageResult.movedShifts } : {}),
      ...(packageResult.alerts.length ? { alerts: packageResult.alerts } : {}),
      ...((packageResult.leaveRequests.length || sameDayLeave.length) ? { leaveRequests: [...packageResult.leaveRequests, ...sameDayLeave] } : {}),
      ...(packageResult.toArrange.length ? { toArrange: packageResult.toArrange } : {}),
      ...(preferChosen && planUsesChosen({ chains: picked }) ? { chosenPeople: true } : {}),
    };
    const blockLength = blockLengthForPlan(plan, request);
    if (blockLength) {
      plan.blockLength = blockLength;
      if (blockLength === 2 && request.leaveDates.some(date => weekday(date) === 5 && request.leaveDates.includes(addDays(date, 1)))) plan.wholeWeekend = true;
    } else if (isLegacyWholeWeekendPlan(plan, request)) plan.wholeWeekend = true;
    const variants = payBackVariants(plan);
    const balance = swapBalance(plan, request.staffId);
    if (!variants.length) {
      const short = [...balance].find(([, value]) => value.longDays !== 0 || value.nights !== 0);
      const staffId = short?.[0] ?? request.staffId;
      const longDays = short?.[1].longDays ?? 0;
      const nights = short?.[1].nights ?? 0;
      const reason = payBackFailureReason(profile, staffId, longDays, nights);
      result.ruledOut.push({ unit: picked[0].links[0].gives, staffId, reason, group: 'other' });
      return;
    }
    for (const payBackShifts of variants) candidatePlans.push({ ...plan, shiftsMoved: plan.shiftsMoved + payBackShifts.length, ...(payBackShifts.length ? { payBackShifts } : {}) });
  };
  const combine = (index: number, cleared: SwapUnit[]) => {
    if (combinationCapped || timeExpired()) { if (timeExpired()) timedOut = true; return; }
    if (++planSteps > MAX_PLAN_STEPS) {
      combinationCapped = true;
      state.limits.add('planSample');
      return;
    }
    if (index === orderedClashes.length) { buildPlan(cleared); return; }
    const unit = orderedClashes[index];
    for (const chain of choices[index]) {
      if (chain.links.some(link => usedUnits.has(unitId(link.gives)))) continue;
      for (const link of chain.links) usedUnits.add(unitId(link.gives));
      picked.push(chain);
      combine(index + 1, [...cleared, unit]);
      picked.pop();
      for (const link of chain.links) usedUnits.delete(unitId(link.gives));
    }
    combine(index + 1, cleared);
  };
  if (!timedOut) combine(0, []);
  const longRuns: SwapUnit[][] = [];
  for (const clash of orderedClashes.filter(unit => unit.kind === 'longDay').sort((a, b) => a.dates[0].localeCompare(b.dates[0]))) {
    const current = longRuns.at(-1);
    if (current && addDays(current.at(-1)!.dates[0], 1) === clash.dates[0]) current.push(clash);
    else longRuns.push([clash]);
  }
  for (const run of longRuns.filter(items => items.length >= 2)) {
    const directByClash = run.map(clash => (validChainsByClash.get(unitId(clash)) ?? []).filter(chain => chain.links.length === 2));
    const coverIds = [...new Set(directByClash[0].map(chain => chain.links[1].staffId))];
    for (const coverId of coverIds) {
      const choicesForCover = directByClash.map(chains => chains.filter(chain => chain.links[1].staffId === coverId));
      if (choicesForCover.some(chains => !chains.length)) continue;
      const chosenChains: SwapChain[] = [];
      const used = new Set<string>();
      const buildBlocks = (index: number) => {
        if (index === choicesForCover.length) {
          const draft: SwapPlan = { chains: [...chosenChains], people: 1, shiftsMoved: 0, cleared: run, remaining: [], warnings: [] };
          if (blockLengthForPlan(draft, request) !== run.length) return;
          picked.push(...chosenChains); buildPlan(run); picked.splice(picked.length - chosenChains.length, chosenChains.length);
          return;
        }
        for (const chain of choicesForCover[index]) {
          const units = chain.links.map(link => unitId(link.gives));
          if (units.some(unit => used.has(unit))) continue;
          units.forEach(unit => used.add(unit)); chosenChains.push(chain); buildBlocks(index + 1); chosenChains.pop(); units.forEach(unit => used.delete(unit));
        }
      };
      buildBlocks(0);
    }
  }
  const exchangeSignature = (plan: SwapPlan) => {
    const people = [...new Set(plan.chains.flatMap(chain => chain.links.map(link => link.staffId)))].sort().join(',');
    const shifts = [...new Set(plan.chains.flatMap(chain => chain.links.map(link => unitId(link.gives))))].sort().join(',');
    const payBack = (plan.payBackShifts ?? []).map(move => `${move.fromStaffId}>${move.toStaffId}:${move.date}`).sort().join(',');
    return `${people}:${shifts}:${payBack}`;
  };
  const candidateByExchange = new Map<string, SwapPlan>();
  for (const plan of candidatePlans) {
    const key = exchangeSignature(plan);
    const existing = candidateByExchange.get(key);
    if (!existing || rankPlans(plan, existing) < 0) candidateByExchange.set(key, plan);
  }
  const rankedCandidates = [...candidateByExchange.values()].sort((a, b) => preferChosen ? Number(!!b.chosenPeople) - Number(!!a.chosenPeople) || rankPlans(a, b) : rankPlans(a, b));
  const validPlans: SwapPlan[] = [];
  const sizes = [2, 3, 4] as const;
  const planSize = (plan: SwapPlan): 2 | 3 | 4 => Math.max(2, ...plan.chains.map(chain => chain.links.length)) as 2 | 3 | 4;
  const requestedBySize = new Map<2 | 3 | 4, number>(sizes.map(size => [size, Math.max(0, Math.floor(request.planLimits?.[size] ?? FIRST_PAGE_PLANS_PER_SIZE[size]))]));
  /** First-page default for directs: keep validating lower-ranked kinds after the main 50. */
  const reserveDirectKinds = request.planLimits?.[2] == null;
  const validationsBySize = new Map<2 | 3 | 4, number>(sizes.map(size => [size, 0]));
  const directFirstPageBudget = FIRST_PAGE_PLANS_PER_SIZE[2] + FULL_VALIDATION_HEADROOM;
  const activeLongSizeCount = Math.max(0, Math.min(2, settings.maxChain - 2));
  const longFirstPageShare = activeLongSizeCount
    ? Math.max(1, Math.floor((MAX_FIRST_PAGE_FULL_VALIDATIONS - directFirstPageBudget) / activeLongSizeCount))
    : 0;
  const reservedDirectBudget = reserveDirectKinds ? RESERVED_DIRECT_PER_KIND * 2 + FULL_VALIDATION_HEADROOM : 0;
  const validationBudget = (size: 2 | 3 | 4) => {
    const target = requestedBySize.get(size)!;
    if (request.noAlertsOnly) return Math.max(target, MAX_NO_ALERT_VALIDATIONS_PER_SIZE[size]);
    if (size === 2) return target + FULL_VALIDATION_HEADROOM + reservedDirectBudget;
    if (target > FIRST_PAGE_PLANS_PER_SIZE[size]) return target + FULL_VALIDATION_HEADROOM;
    return Math.min(target + FULL_VALIDATION_HEADROOM, longFirstPageShare);
  };
  const validCountsBySize = new Map<2 | 3 | 4, number>(sizes.map(size => [size, 0]));
  const reservedValid = { missedTraining: 0, nwd: 0 };
  const cappedSizes = new Set<2 | 3 | 4>();
  const directMainFull = () => validCountsBySize.get(2)! >= requestedBySize.get(2)!;
  const reservedDirectFull = () => reservedValid.missedTraining >= RESERVED_DIRECT_PER_KIND && reservedValid.nwd >= RESERVED_DIRECT_PER_KIND;
  progress('Checking complete swaps', 0);
  for (let candidateIndex = 0; candidateIndex < rankedCandidates.length; candidateIndex++) {
    if (timeExpired()) { timedOut = true; break; }
    const plan = rankedCandidates[candidateIndex];
    const size = planSize(plan);
    const target = requestedBySize.get(size)!;
    if (!plan.blockLength && size === 2 && reserveDirectKinds && directMainFull()) {
      const kind = directLowerKind(plan);
      if (!kind || reservedValid[kind] >= RESERVED_DIRECT_PER_KIND || reservedDirectFull()) {
        cappedSizes.add(2);
        markPlanLimited(plan);
        continue;
      }
    } else if (!plan.blockLength && validCountsBySize.get(size)! >= target) {
      cappedSizes.add(size);
      markPlanLimited(plan);
      continue;
    }
    const validations = validationsBySize.get(size)!;
    if (!plan.blockLength && validations >= validationBudget(size)) {
      cappedSizes.add(size);
      markPlanLimited(plan);
      continue;
    }
    if (!plan.blockLength) validationsBySize.set(size, validations + 1);
    const movementCheck = validateStaffMovements(plan.chains);
    if (!movementCheck.ok) continue;
    const packageResult = nightPackageForChains(plan.chains, snapshot, settings, request, profile);
    const allExtraMoves: MovedShift[] = [...packageResult.movedShifts, ...(plan.payBackShifts ?? []).map(move => ({ ...move, kind: 'longDay' as const }))];
    const assignments = movedAssignments(validationContext, plan.chains, allExtraMoves);
    const addedAssignmentLabels = swapAddedAssignmentLabels(validationContext, plan.chains, allExtraMoves);
    const affectedStaffIds = [...new Set([
      request.staffId,
      ...plan.chains.flatMap(chain => chain.links.map(link => link.staffId)),
      ...allExtraMoves.flatMap(move => [move.fromStaffId, move.toStaffId]),
    ])];
    const full = validate({ ...validationProblem, unavailability: relevantAvailability(validationContext, assignments, plan.chains, allExtraMoves) }, assignments, { scopeStaffIds: affectedStaffIds, skipFairness: true });
    const newViolations = addedViolations(full.violations, baselineFullCounts, context.profile);
    const rejected = newViolations.find(violation => violationDisposition(violation, context.profile) === 'reject');
    if (rejected) {
      const reason = rejectionMessage(rejected);
      for (const chain of plan.chains) for (const link of chain.links.slice(1)) validationReason.set(`${unitId(chain.links[0].gives)}|${link.staffId}`, reason);
      continue;
    }
    const alertDate = plan.chains[0]?.links[0]?.gives.dates[0] ?? request.today;
    const alertViolations = newViolations.filter(violation => violationDisposition(violation, context.profile) === 'alert');
    const isRequester72 = (violation: Violation) => {
      const rule = context.profile.rules.find(item => item.id === violation.ruleId);
      return violation.staffId === request.staffId && rule?.type === 'maxHours' && rule.hours === 72 && rule.windowDays === 7;
    };
    let hoursSuggestion: { date: ISODate; activity: string } | undefined;
    const requester72 = alertViolations.filter(isRequester72);
    if (requester72.length) {
      const movedDates = new Set([...plan.chains.flatMap(chain => chain.links.flatMap(link => link.gives.dates)), ...allExtraMoves.map(move => move.date)]);
      const leaveDates = new Set(request.leaveDates);
      const candidateDates = [...new Set(requester72.flatMap(violation => violation.date ? dateRange(violation.date, addDays(violation.date, 6)) : []))]
        .filter(date => snapshot.days[request.staffId]?.[date]?.status === 'dayJob' && !leaveDates.has(date) && !movedDates.has(date));
      for (const date of candidateDates) {
        const withoutDay = assignments.filter(assignment => !(assignment.staffId === request.staffId && assignment.date === date));
        const suggestionReport = validate({ ...validationProblem, unavailability: relevantAvailability(validationContext, withoutDay, plan.chains, allExtraMoves) }, withoutDay, { scopeStaffIds: affectedStaffIds, skipFairness: true });
        const suggestionAdded = addedViolations(suggestionReport.violations, baselineFullCounts, context.profile);
        if (!suggestionAdded.some(isRequester72)) {
          const activity = snapshot.days[request.staffId]?.[date]?.activity ?? 'normal working day';
          hoursSuggestion = { date, activity };
          break;
        }
      }
    }
    const alerts = alertViolations.map(violation => {
      const suggestion = hoursSuggestion && isRequester72(violation) ? hoursSuggestion : undefined;
      const hours = hoursAlertBreakdown(violation, context, snapshot, addedAssignmentLabels, suggestion);
      return {
        staffId: violation.staffId ?? request.staffId,
        date: violation.date ?? alertDate,
        message: alertMessage(violation, context.profile),
        ...(suggestion ? { suggestion } : {}),
        ...(hours ? { hours } : {}),
      };
    });
    const allAlerts = [...packageResult.alerts, ...alerts];
    const seenSoftCounts = new Map<string, number>();
    const softNotes = full.soft.filter(item => {
      const rule = profile.rules.find(entry => entry.id === item.ruleId);
      if (rule?.type !== 'weekendFrequency') return false;
      const key = `${item.ruleId}|${item.staffId}|${item.period ?? ''}|${item.detail}|${item.shortfall}`;
      const count = seenSoftCounts.get(key) ?? 0;
      seenSoftCounts.set(key, count + 1);
      return count >= (baselineSoftCounts.get(key) ?? 0);
    }).map(item => {
      const person = profile.staff.find(staff => staff.id === item.staffId)?.name;
      const iso = item.detail.match(/\d{4}-\d{2}-\d{2}/)?.[0];
      const date = iso ? togetherDate(iso) : 'this period';
      return `Weekend aim: ${person ? `${person} ` : ''}would pass the soft weekend target on ${date}.`;
    });
    if (softNotes.length) plan.notes = softNotes;
    if (allAlerts.length) plan.alerts = allAlerts;
    else delete plan.alerts;
    if (request.noAlertsOnly && allAlerts.length) continue;
    const movedDates = new Set([...plan.chains.flatMap(chain => chain.links.flatMap(link => link.gives.dates)), ...allExtraMoves.map(move => move.date)]);
    const counts = countWithChains(context, request, plan.chains);
    // A shift passed to the requester as leave has no one working it, so it lowers the day's count.
    const requesterLeaveDates = new Set([...packageResult.leaveRequests, ...(plan.leaveRequests ?? [])].map(item => item.date));
    for (const move of allExtraMoves) {
      counts.get(move.date)?.delete(move.fromStaffId);
      if (move.toStaffId === request.staffId && requesterLeaveDates.has(move.date)) continue;
      if (!counts.has(move.date)) counts.set(move.date, new Set());
      counts.get(move.date)!.add(move.toStaffId);
    }
    const underMinimum = plan.chains.find(chain => chain.sameDay && (counts.get(chain.links[0].gives.dates[0])?.size ?? 0) < chain.sameDay.minimum);
    if (underMinimum) {
      const date = underMinimum.links[0].gives.dates[0];
      validationReason.set(`${unitId(underMinimum.links[0].gives)}|${underMinimum.links[1].staffId}`, `Leave on their ${underMinimum.links[1].gives.activity || 'normal working'} day would leave ${counts.get(date)?.size ?? 0} of ${underMinimum.sameDay!.minimum} working, so it's likely to be refused`);
      continue;
    }
    plan.chains = plan.chains.map(chain => chain.sameDay ? { ...chain, sameDay: { ...chain.sameDay, doctors: counts.get(chain.links[0].gives.dates[0])?.size ?? 0 } } : chain);
    const warningDates = [...new Set([...request.leaveDates, ...movedDates])].filter(date => knownDates.has(date));
    plan.warnings = minimumWarningsForSwap(context.workingDates, counts, warningDates, settings);
    validPlans.push(plan);
    const partialNotChecked = result.clashes.flatMap(unit => profile.staff
      .filter(person => person.id !== request.staffId && !person.locum && (request.askMode !== 'only' || (request.askStaffIds ?? []).includes(person.id)))
      .filter(person => !completedClashes.has(unitId(unit)) && !checkedStaffByClash.get(unitId(unit))?.has(person.id))
      .map(person => ({ unit, staffId: person.id })));
    progress('Checking complete swaps', validPlans.length, { ...result, plans: [...validPlans].sort((a, b) => preferChosen ? Number(!!b.chosenPeople) - Number(!!a.chosenPeople) || rankPlans(a, b) : rankPlans(a, b)), ...(partialNotChecked.length ? { notCheckedYet: partialNotChecked } : {}) });
    if (!plan.blockLength) {
      validCountsBySize.set(size, validCountsBySize.get(size)! + 1);
      if (size === 2 && reserveDirectKinds) {
        const kind = directLowerKind(plan);
        if (kind && validCountsBySize.get(2)! > requestedBySize.get(2)!) reservedValid[kind]++;
      }
    }
  }
  validPlans.sort((a, b) => preferChosen ? Number(!!b.chosenPeople) - Number(!!a.chosenPeople) || rankPlans(a, b) : rankPlans(a, b));
  const returnedBySize = new Map<2 | 3 | 4, number>(sizes.map(size => [size, 0]));
  const selectedDirects = new Set<SwapPlan>();
  if (reserveDirectKinds) {
    const directs = validPlans.filter(plan => !plan.blockLength && planIsDirect(plan));
    const main = directs.slice(0, requestedBySize.get(2)!);
    for (const plan of main) selectedDirects.add(plan);
    for (const kind of ['missedTraining', 'nwd'] as const) {
      let added = 0;
      for (const plan of directs) {
        if (selectedDirects.has(plan) || directLowerKind(plan) !== kind) continue;
        selectedDirects.add(plan);
        if (++added >= RESERVED_DIRECT_PER_KIND) break;
      }
    }
  }
  const diversePlans = validPlans.filter(plan => {
    const size = planSize(plan);
    if (plan.blockLength) return true;
    if (size === 2 && reserveDirectKinds) {
      if (selectedDirects.has(plan)) {
        returnedBySize.set(2, (returnedBySize.get(2) ?? 0) + 1);
        return true;
      }
      cappedSizes.add(2);
      markPlanLimited(plan);
      return false;
    }
    const target = requestedBySize.get(size)!;
    if ((returnedBySize.get(size) ?? 0) >= target) { cappedSizes.add(size); markPlanLimited(plan); return false; }
    returnedBySize.set(size, (returnedBySize.get(size) ?? 0) + 1);
    return true;
  });
  if (cappedSizes.size) state.limits.add('planCap');
  result.morePlanSizes = cappedSizes.size ? [...cappedSizes].sort() : undefined;
  result.plans = diversePlans;
  if (timedOut || timeExpired()) result.stoppedEarly = 'time';
  for (const plan of result.plans) for (const chain of plan.chains) for (const link of chain.links.slice(1)) globallyUsedChainKeys.add(`${unitId(chain.links[0].gives)}|${link.staffId}`);
  const allStaff = profile.staff.filter(staff => staff.id !== request.staffId && !staff.locum && (request.askMode !== 'only' || (request.askStaffIds ?? []).includes(staff.id)));
  const staffingOnClashDay = (reason: string) => /would leave \d+ of \d+ working|skill mix|qualified cover/i.test(reason);
  const notCheckedYet: { unit: SwapUnit; staffId: string }[] = [];
  for (const clash of result.clashes) for (const staff of allStaff) {
    const id = `${unitId(clash)}|${staff.id}`;
    if (!completedClashes.has(unitId(clash)) && !checkedStaffByClash.get(unitId(clash))?.has(staff.id)) { notCheckedYet.push({ unit: clash, staffId: staff.id }); continue; }
    if (globallyUsedChainKeys.has(id)) continue;
    const plain = plainRuledOutReason(staff.id, clash, snapshot, settings, request, profile);
    const sameDayCandidate = clash.kind === 'longDay' && clash.dayType === 'weekday' && clash.dates.length === 1 && snapshot.days[staff.id]?.[clash.dates[0]]?.status === 'dayJob' &&
      snapshot.days[staff.id]?.[clash.dates[0]]?.sessions?.includes('am') && snapshot.days[staff.id]?.[clash.dates[0]]?.sessions?.includes('pm');
    const validationFailure = validationReason.get(id);
    const validationDay = clash.dates.find(date => snapshot.days[staff.id]?.[date]?.status === 'training');
    const validationIsTraining = /^The doctor is not off \(training\)\.?$/i.test(validationFailure ?? '');
    const cleanedValidation = validationIsTraining && validationDay ? `Training on ${validationDay}` : validationFailure;
    const reason = planLimitedChainKeys.has(id)
      ? { group: 'other' as const, reason: "A valid swap exists but wasn't shown because of the plan limit." }
      // The colleague's own day on the requester's dates comes first; a chain failure can be about another person or date.
      : plain && !(sameDayCandidate && plain.group === 'working' && cleanedValidation)
        ? plain
        : cleanedValidation
          ? {
            group: validationIsTraining && validationDay ? 'training' as const : staffingOnClashDay(cleanedValidation) ? 'working' as const : 'other' as const,
            // Staffing reasons are about the requested day itself; others may be about another person or date in the chain.
            reason: /\b\d{4}-\d{2}-\d{2}\b/.test(cleanedValidation) ? cleanedValidation
              : staffingOnClashDay(cleanedValidation) ? `${cleanedValidation} on ${clash.dates.join(', ')}`
                : `${cleanedValidation.replace(/\.$/, '')} (your shift on ${clash.dates.join(', ')})`,
          }
          : { group: 'other' as const, reason: cappedClashes.has(unitId(clash)) ? 'No valid chain found before the search limit.' : 'No compatible return shifts complete a valid chain.' };
    result.ruledOut.push({ unit: clash, staffId: staff.id, ...reason });
  }
  if (request.includeTwoStepPlans && !request.skipTwoStepSearch && result.clashes.length) {
    const twoStepStarted = Date.now();
    const remainingSearchBudget = request.deadlineMs == null ? 1_500 : Math.max(0, request.deadlineMs - (twoStepStarted - searchStarted));
    const twoStepBudget = request.deadlineMs == null ? 1_500 : Math.min(Math.floor(request.deadlineMs * 0.25), remainingSearchBudget);
    const twoStepPlans: SwapPlan[] = [];
    const planTarget = ([2, 3, 4] as const).reduce((total, size) => total + Math.max(0, Math.floor(request.planLimits?.[size] ?? FIRST_PAGE_PLANS_PER_SIZE[size])), 0);
    const tried = new Set<string>();
    const returnDayPreference = request.returnDayType ?? settings.returnDayType ?? 'noPreference';
    const askAllowed = (staffId: string) => request.askMode !== 'only' || (request.askStaffIds ?? []).includes(staffId);
    const ownLongDay = (staffId: string, date: ISODate) => {
      const day = snapshot.days[staffId]?.[date];
      return day?.status === 'longDay' && !day.extra ? day : undefined;
    };
    const firstStepAllowed = (staffId: string, date: ISODate) => date > today && isImportedDate(date) && !excludedOnDate(staffId, date, settings, request, profile) &&
      !(settings.regularDaysOff[staffId] ?? []).includes(weekday(date)) &&
      !snapshot.unavailability?.some(item => item.staffId === staffId && item.date === date && (item.kind === 'leave' || item.kind === 'other'));
    /** The colleague's own long days on the dates of the requester's shift. */
    const firstStepDates = (clash: SwapUnit, staffId: string): ISODate[] => {
      if (clash.kind !== 'nightBlock' && !(clash.kind === 'longDay' && clash.dates.length === 1)) return [];
      const dates = clash.dates.filter(date => ownLongDay(staffId, date));
      return dates.every(date => firstStepAllowed(staffId, date)) ? dates : [];
    };
    /** Night blocks only: the colleague's day jobs on the mandatory rest days either side of the block that the night package cannot pass to the requester. */
    const dayJobFirstStepDates = (clash: SwapUnit, staffId: string): ISODate[] => {
      if (clash.kind !== 'nightBlock') return [];
      const sorted = [...clash.dates].sort();
      const dates = [addDays(sorted[0], -1), addDays(sorted.at(-1)!, 1)].filter(date => {
        const day = snapshot.days[staffId]?.[date];
        if (day?.status !== 'dayJob' || day.extra || clash.dates.includes(date)) return false;
        const restUnit: SwapUnit = { kind: 'dayShift', staffId: request.staffId, activity: day.activity ?? '', dates: [date], dayType: dayType(date, bankHolidays), hours: 0 };
        return !request.cantWorkDates?.includes(date) && !!offReason(request.staffId, restUnit, snapshot, settings, request, false, profile);
      });
      return dates.every(date => firstStepAllowed(staffId, date)) ? dates : [];
    };
    const longDayUnit = (staffId: string, date: ISODate, activity = ''): SwapUnit => ({ kind: 'longDay', staffId, activity, dates: [date], dayType: dayType(date, bankHolidays), hours: 0 });
    /** Same rules as any pay-back the requester works: after today, imported, off that day, not leave or can't-work, inside the return window and day-type preference. */
    const requesterCanWork = (date: ISODate) => date > today && isImportedDate(date) &&
      !offReason(request.staffId, longDayUnit(request.staffId, date), snapshot, settings, request, false, profile) &&
      requesterReturnAllowed(longDayUnit(request.staffId, date), request) &&
      (returnDayPreference === 'noPreference' || (returnDayPreference === 'weekdays' ? weekday(date) < 5 && !bankHolidays.has(date) : weekday(date) >= 5 || bankHolidays.has(date)));
    const finishBalanced = (stepPlan: SwapPlan) => payBackVariants(stepPlan).map(shifts => ({
      ...stepPlan,
      shiftsMoved: stepPlan.shiftsMoved + shifts.length,
      ...(shifts.length ? { payBackShifts: [...(stepPlan.payBackShifts ?? []), ...shifts] } : {}),
    })).filter(plan => [...plan.chains.flatMap(chain => chain.links.flatMap(link => link.gives.dates)), ...(plan.movedShifts ?? []).map(move => move.date), ...(plan.payBackShifts ?? []).map(move => move.date)].every(date => date > today) &&
      ![...swapBalance(plan, request.staffId).values()].some(balance => balance.longDays !== 0 || balance.nights !== 0));
    const blocked = result.clashes.flatMap(clash => allStaff
      .filter(staff => !globallyUsedChainKeys.has(`${unitId(clash)}|${staff.id}`) && result.ruledOut.some(item => item.staffId === staff.id && unitId(item.unit) === unitId(clash)))
      .map(staff => ({ clash, staffId: staff.id, longDays: firstStepDates(clash, staff.id), dayJobs: dayJobFirstStepDates(clash, staff.id) })));
    // Long-day first steps keep their order and time budget; day-job first steps come after them.
    const candidates = [...blocked.filter(item => item.longDays.length), ...blocked.filter(item => !item.longDays.length && item.dayJobs.length)]
      .map(item => ({ clash: item.clash, staffId: item.staffId, dates: [...item.longDays, ...item.dayJobs].sort() }));
    for (const { clash, staffId: colleagueId, dates } of candidates) {
      if (Date.now() - twoStepStarted >= twoStepBudget || twoStepPlans.length >= planTarget) break;
      const key = `${unitId(clash)}|${colleagueId}`;
      if (tried.has(key)) continue;
      tried.add(key);
      const shadowDays = { ...snapshot.days[colleagueId] };
      for (const date of dates) shadowDays[date] = { status: 'zero', activity: 'Zero Day', sessions: [] };
      const shadow: RotaSnapshot = { ...snapshot, days: { ...snapshot.days, [colleagueId]: shadowDays } };
      const remaining = Math.max(1, Math.min(twoStepBudget - (Date.now() - twoStepStarted), request.deadlineMs == null ? twoStepBudget : request.deadlineMs - (Date.now() - searchStarted)));
      // Only this colleague can take the requester's shift in the second step; everyone else is ruled out by the same settings.
      const secondPass = findSwaps(profile, shadow, settings, { ...request, askMode: 'only', askStaffIds: [colleagueId], skipTwoStepSearch: true, includeTwoStepPlans: false, deadlineMs: remaining });
      const basePlan = secondPass.plans.find(plan => !plan.remaining.length && plan.chains.some(chain => unitId(chain.links[0].gives) === unitId(clash) && chain.links[1]?.staffId === colleagueId));
      if (!basePlan) continue;
      const packageAlerts = nightPackageForChains(basePlan.chains, shadow, settings, request, profile).alerts;
      /** Third colleagues already tried for a day job, so a rejected plan can try the next one free that day. */
      const skippedThirds = new Set<string>();
      for (let attempt = 0; attempt < 3; attempt++) {
        const busy = new Set([
          ...basePlan.chains.flatMap(chain => chain.links.flatMap((link, index) => [...link.gives.dates.map(date => `${link.staffId}|${date}`), ...link.gives.dates.map(date => `${chain.links[(index + 1) % chain.links.length].staffId}|${date}`)])),
          ...[...(basePlan.movedShifts ?? []), ...(basePlan.payBackShifts ?? [])].flatMap(move => [`${move.fromStaffId}|${move.date}`, `${move.toStaffId}|${move.date}`]),
        ]);
        const firstStep: MovedShift[] = [];
        const repays: PayBackShift[] = [];
        const leaveRequests: { date: ISODate; activity: string }[] = [];
        for (const date of dates) {
          const dayJob = snapshot.days[colleagueId]?.[date]?.status === 'dayJob';
          const activity = snapshot.days[colleagueId]?.[date]?.activity ?? (dayJob ? 'Day job' : 'Long day');
          const kind = dayJob ? 'dayJob' as const : 'longDay' as const;
          if (!busy.has(`${request.staffId}|${date}`) && requesterCanWork(date)) {
            firstStep.push({ fromStaffId: colleagueId, toStaffId: request.staffId, date, activity, kind });
            busy.add(`${request.staffId}|${date}`);
            continue;
          }
          const thirds = profile.staff.filter(person => person.id !== request.staffId && person.id !== colleagueId && !person.locum && askAllowed(person.id) &&
            !busy.has(`${person.id}|${date}`) && !skippedThirds.has(`${person.id}|${date}`) && !offReason(person.id, longDayUnit(person.id, date), snapshot, settings, request, false, profile));
          if (request.askMode === 'prefer') thirds.sort((a, b) => Number(!(request.askStaffIds ?? []).includes(a.id)) - Number(!(request.askStaffIds ?? []).includes(b.id)));
          let covered = false;
          for (const third of thirds) {
            // Day jobs are not counted in the balance, so a third colleague covers one without a pay-back, as in normal plans.
            if (dayJob) {
              firstStep.push({ fromStaffId: colleagueId, toStaffId: third.id, date, activity, kind });
              busy.add(`${third.id}|${date}`);
              covered = true;
              break;
            }
            const repayDate = Object.keys(snapshot.days[third.id] ?? {})
              .filter(candidate => ownLongDay(third.id, candidate) && !busy.has(`${third.id}|${candidate}`) && !busy.has(`${request.staffId}|${candidate}`) &&
                !excludedOnDate(third.id, candidate, settings, request, profile) && requesterCanWork(candidate))
              .sort((a, b) => isoDistance(a, date) - isoDistance(b, date) || a.localeCompare(b))[0];
            if (!repayDate) continue;
            firstStep.push({ fromStaffId: colleagueId, toStaffId: third.id, date, activity, kind });
            repays.push({ fromStaffId: third.id, toStaffId: request.staffId, date: repayDate, activity: snapshot.days[third.id]?.[repayDate]?.activity ?? 'Long day' });
            for (const busyKey of [`${third.id}|${date}`, `${third.id}|${repayDate}`, `${request.staffId}|${repayDate}`]) busy.add(busyKey);
            covered = true;
            break;
          }
          const requesterStatus = snapshot.days[request.staffId]?.[date]?.status;
          const existingAbsence = ['leave', 'training', 'notAvailable', 'available'].includes(requesterStatus ?? '') || snapshot.unavailability?.some(item => item.staffId === request.staffId && item.date === date);
          if (!covered && dayJob && request.leaveDates.includes(date) && !existingAbsence && !busy.has(`${request.staffId}|${date}`)) {
            // As in a normal night plan, a day job passed to the requester on their own leave date is requested as leave.
            firstStep.push({ fromStaffId: colleagueId, toStaffId: request.staffId, date, activity, kind });
            leaveRequests.push({ date, activity });
            busy.add(`${request.staffId}|${date}`);
            covered = true;
          }
          if (!covered) break;
        }
        if (firstStep.length !== dates.length) break;
        const stepPlan: SwapPlan = {
          ...structuredClone(basePlan), twoStep: true, firstStep,
          people: new Set([...basePlan.chains.flatMap(chain => chain.links.slice(1).map(link => link.staffId)), ...firstStep.map(move => move.toStaffId).filter(id => id !== request.staffId)]).size,
          shiftsMoved: basePlan.shiftsMoved + firstStep.length + repays.length,
          movedShifts: [...(basePlan.movedShifts ?? []), ...firstStep],
          ...(repays.length || basePlan.payBackShifts?.length ? { payBackShifts: [...(basePlan.payBackShifts ?? []), ...repays] } : {}),
          ...(leaveRequests.length ? { leaveRequests: [...(basePlan.leaveRequests ?? []), ...leaveRequests] } : {}),
        };
        let accepted = false;
        for (const plan of finishBalanced(stepPlan)) {
          const assessed = assessPlansTogether(profile, snapshot, settings, { requesterId: request.staffId, leaveDates: request.leaveDates, leaveType: request.leaveType, plans: [plan] });
          if (assessed.conflicts.length || assessed.rejected.length) continue;
          const alerts = [...packageAlerts, ...assessed.added.filter(alert => !packageAlerts.some(item => item.staffId === alert.staffId && item.date === alert.date && item.message === alert.message))];
          if (request.noAlertsOnly && alerts.length) continue;
          const checkedPlan: SwapPlan = { ...plan, warnings: assessed.warnings };
          if (alerts.length) checkedPlan.alerts = alerts; else delete checkedPlan.alerts;
          twoStepPlans.push(checkedPlan);
          accepted = true;
        }
        const dayJobThirds = firstStep.filter(move => move.kind === 'dayJob' && move.toStaffId !== request.staffId);
        if (accepted || !dayJobThirds.length) break;
        for (const move of dayJobThirds) skippedThirds.add(`${move.toStaffId}|${move.date}`);
      }
    }
    if (twoStepPlans.length) {
      const unique = new Map<string, SwapPlan>();
      for (const plan of twoStepPlans) unique.set(`${plan.chains.map(chain => chain.links.map(link => unitId(link.gives)).join('>')).join('|')}|${(plan.movedShifts ?? []).map(move => `${move.toStaffId}:${move.date}`).join('|')}`, plan);
      result.twoStepPlans = [...unique.values()].sort((a, b) => rankPlans(a, b)).slice(0, planTarget);
      const accepted = new Set(result.twoStepPlans.flatMap(plan => plan.chains.flatMap(chain => chain.links.slice(1).flatMap(link => chain.links[0].gives.dates.map(date => `${link.staffId}|${date}`)))));
      result.ruledOut = result.ruledOut.filter(item => !item.unit.dates.some(date => accepted.has(`${item.staffId}|${date}`)));
    }
  }
  if (notCheckedYet.length) result.notCheckedYet = notCheckedYet;
  result.limits = state.limits.size ? [...state.limits] : undefined;
  result.truncated = state.limits.size > 0;
  progress('Search complete', result.plans.length, result);
  return result;
}

const togetherDate = (date: ISODate) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(',', '');
const listWords = (values: string[]) => values.length < 3 ? values.join(' and ') : `${values.slice(0, -1).join(', ')} and ${values.at(-1)}`;
function togetherDates(dates: ISODate[]): string {
  const sorted = [...new Set(dates)].sort();
  if (sorted.length > 1 && sorted.every((date, index) => index === 0 || addDays(sorted[index - 1], 1) === date)) return `${togetherDate(sorted[0])} to ${togetherDate(sorted.at(-1)!)}`;
  return listWords(sorted.map(togetherDate));
}

/** Every shift a plan hands from one doctor to another; works is false when the receiver takes it as leave rather than working it. */
interface PlanMove { owner: string; receiver: string; dates: ISODate[]; activity: string; kind: UnitKind; works: boolean }
function planMoves(plan: SwapPlan, requesterId: string): PlanMove[] {
  const takenAsLeave = new Set([...(plan.leaveRequests ?? []), ...(plan.toArrange ?? [])].map(item => item.date));
  return [
    ...plan.chains.flatMap(chain => chain.links.map((link, index) => ({ owner: link.staffId, receiver: chain.links[(index + 1) % chain.links.length].staffId, dates: link.gives.dates, activity: link.gives.activity, kind: link.gives.kind, works: !(chain.sameDay && index === 1) }))),
    ...(plan.movedShifts ?? []).map(move => ({ owner: move.fromStaffId, receiver: move.toStaffId, dates: [move.date], activity: move.activity, kind: move.kind === 'dayJob' ? 'dayShift' as const : 'longDay' as const, works: !(move.toStaffId === requesterId && takenAsLeave.has(move.date)) })),
    ...(plan.payBackShifts ?? []).map(move => ({ owner: move.fromStaffId, receiver: move.toStaffId, dates: [move.date], activity: move.activity, kind: 'longDay' as const, works: true })),
  ];
}
function shiftWords(move: PlanMove): string {
  const kind = move.kind === 'nightBlock' ? (move.dates.length > 1 ? 'nights' : 'night') : move.kind === 'longDay' ? 'long day' : 'day job';
  const activity = move.activity.trim();
  const named = !activity ? kind : move.kind === 'dayShift' || (move.kind === 'nightBlock' && /night/i.test(activity)) || (move.kind === 'longDay' && /long/i.test(activity)) ? activity : `${activity} ${kind}`;
  return `${named} on ${togetherDates(move.dates)}`;
}
function givenWords(move: PlanMove): string {
  if (move.kind === 'nightBlock') return move.dates.length > 1 ? `nights on ${togetherDates(move.dates)}` : `a night on ${togetherDate(move.dates[0])}`;
  return `${move.kind === 'longDay' ? 'a long day' : 'a day job'} on ${togetherDates(move.dates)}`;
}

/** One plain line per real clash between chosen options: a shift moved by two options, or one person given two shifts on a day. */
function togetherConflicts(profile: Profile, input: CheckTogetherInput): string[] {
  const name = (id: string) => profile.staff.find(staff => staff.id === id)?.name ?? 'Doctor';
  const label = (index: number) => input.labels?.[index] ?? `option ${index + 1}`;
  const moves = input.plans.map(plan => planMoves(plan, input.requesterId));
  const overlap = (a: ISODate[], b: ISODate[]) => a.some(date => b.includes(date));
  const sameShift = (a: PlanMove, b: PlanMove) => a.owner === b.owner && overlap(a.dates, b.dates);
  const lines: string[] = [];
  for (let i = 0; i < moves.length; i++) for (let j = i + 1; j < moves.length; j++) {
    const sharedHere = moves[i].filter(a => moves[j].some(b => sameShift(a, b)));
    const sharedThere = moves[j].filter(b => moves[i].some(a => sameShift(a, b)));
    // A shared swap moves the requester's shift and everything after it; name only the requester's shift then.
    const yours = sharedHere.filter(move => move.owner === input.requesterId);
    const named = [...new Map((yours.length ? yours : sharedHere).map(move => [`${move.owner}|${move.dates.join()}`, move])).values()];
    if (named.length) lines.push(`Can't do both: ${label(i)} and ${label(j)} both move ${listWords(named.map(move => `${move.owner === input.requesterId ? 'your' : `${name(move.owner)}'s`} ${shiftWords(move)}`))}`);
    const given = new Set<string>();
    for (const a of moves[i]) for (const b of moves[j]) {
      if (!a.works || !b.works || a.receiver !== b.receiver || !overlap(a.dates, b.dates) || sharedHere.includes(a) || sharedThere.includes(b)) continue;
      const line = `Can't do both: ${a.receiver === input.requesterId ? 'you are' : `${name(a.receiver)} is`} given ${givenWords(a)} in ${label(i)} and ${givenWords(b)} in ${label(j)}`;
      if (!given.has(line)) { given.add(line); lines.push(line); }
    }
  }
  return lines;
}

interface TogetherAssessment {
  conflicts: string[];
  /** Hard rule breaks added by the plans together. */
  rejected: string[];
  /** Working-time alerts added compared with today's rota. */
  added: { staffId: string; date: ISODate; message: string }[];
  warnings: SwapPlan['warnings'];
  combined: SwapPlan;
}

/** Apply every chosen plan to the rota at once and run the same checks a single plan gets. */
function assessPlansTogether(profile: Profile, snapshot: RotaSnapshot, settings: SwapSettings, input: CheckTogetherInput): TogetherAssessment {
  const chains = input.plans.flatMap(plan => plan.chains);
  const extraMoves: MovedShift[] = input.plans.flatMap(plan => [
    ...(plan.movedShifts ?? []),
    ...(plan.payBackShifts ?? []).map(move => ({ ...move, kind: 'longDay' as const })),
  ]);
  const combined: SwapPlan = {
    chains, people: 0, shiftsMoved: 0, cleared: [], remaining: [], warnings: [],
    movedShifts: extraMoves,
    leaveRequests: input.plans.flatMap(plan => plan.leaveRequests ?? []),
    toArrange: input.plans.flatMap(plan => plan.toArrange ?? []),
  };
  const name = (id: string) => profile.staff.find(staff => staff.id === id)?.name ?? 'Doctor';
  const empty = { rejected: [], added: [], warnings: [], combined };
  const conflicts = togetherConflicts(profile, input);
  if (!conflicts.length) for (const [staffId, balance] of swapBalance(combined, input.requesterId)) {
    if (balance.longDays !== 0 || balance.nights !== 0) conflicts.push(`Can't do both: ${staffId === input.requesterId ? 'you' : name(staffId)} would not end up with the same number of long days and nights`);
  }
  if (conflicts.length) return { conflicts, ...empty };
  const request: SwapRequest = { staffId: input.requesterId, leaveDates: input.leaveDates, leaveType: input.leaveType, today: '0000-01-01' };
  const context = makeValidationContext(profile, snapshot, settings, request);
  if (!context) return { conflicts, ...empty };
  const validationProfile = { ...context.profile, rules: context.profile.rules.filter(rule => rule.type !== 'minRest' || rule.hours > 0) };
  const baselineAssignments = assignmentsForSwapValidation(context.assignments, snapshot, request);
  const baseline = validate({ ...context.problem, profile: validationProfile, unavailability: relevantAvailability(context, baselineAssignments) }, baselineAssignments, { skipFairness: true });
  const baselineCounts = violationCounts(baseline.violations, context.profile);
  const assignments = movedAssignments({ ...context, assignments: baselineAssignments }, chains, extraMoves);
  const affectedStaffIds = [...new Set([input.requesterId, ...chains.flatMap(chain => chain.links.map(link => link.staffId)), ...extraMoves.flatMap(move => [move.fromStaffId, move.toStaffId])])];
  const full = validate({ ...context.problem, profile: validationProfile, unavailability: relevantAvailability(context, assignments, chains, extraMoves) }, assignments, { scopeStaffIds: affectedStaffIds, skipFairness: true });
  const addedViolationsTogether = addedViolations(full.violations, baselineCounts, context.profile);
  const rejected = addedViolationsTogether.filter(item => violationDisposition(item, context.profile) === 'reject')
    .map(item => `Can't do both: ${[item.staffId ? name(item.staffId) : '', item.date ? togetherDate(item.date) : ''].filter(Boolean).join(', ')}${item.staffId || item.date ? ': ' : ''}${rejectionMessage(item)}`);
  const firstDate = chains[0]?.links[0]?.gives.dates[0] ?? input.leaveDates[0] ?? '';
  const added = addedViolationsTogether.filter(item => violationDisposition(item, context.profile) === 'alert')
    .map(item => ({ staffId: item.staffId ?? input.requesterId, date: item.date ?? firstDate, message: alertMessage(item, context.profile) }));
  const takenAsLeave = new Set([...(combined.leaveRequests ?? []), ...(combined.toArrange ?? [])].map(item => item.date));
  const afterCounts = countWithChains(context, request, chains);
  for (const move of extraMoves) {
    afterCounts.get(move.date)?.delete(move.fromStaffId);
    if (move.toStaffId === input.requesterId && takenAsLeave.has(move.date)) continue;
    (afterCounts.get(move.date) ?? afterCounts.set(move.date, new Set()).get(move.date)!).add(move.toStaffId);
  }
  const knownDates = new Set(Object.keys(snapshot.importedAt).flatMap(week => dateRange(week, addDays(week, 6))));
  const dates = [...new Set([...input.leaveDates, ...chains.flatMap(chain => chain.links.flatMap(link => link.gives.dates)), ...extraMoves.map(move => move.date)])].filter(date => knownDates.has(date));
  return { conflicts, rejected, added, warnings: minimumWarningsForSwap(context.workingDates, afterCounts, dates, settings), combined };
}

/** Check separately found options as one rota change, using the same movement and validation helpers as search. */
export function checkSwapsTogether(profile: Profile, snapshot: RotaSnapshot, settings: SwapSettings, input: CheckTogetherInput): CheckTogetherResult {
  const assessed = assessPlansTogether(profile, snapshot, settings, input);
  if (assessed.conflicts.length || assessed.rejected.length) return { verdict: "Can't do all of these", conflicts: [...assessed.conflicts, ...assessed.rejected], strain: [], alerts: [], staffing: [] };
  const name = (id: string) => profile.staff.find(staff => staff.id === id)?.name ?? 'Doctor';
  const alertLine = (item: { staffId: string; date: ISODate; message: string }) => `${name(item.staffId)}, ${togetherDate(item.date)}: ${item.message}`;
  const individualAlerts = input.plans.flatMap(plan => plan.alerts ?? []);
  const individualKeys = new Set(individualAlerts.map(item => `${item.staffId}|${item.date}|${item.message}`));
  const alerts = [...new Set([
    ...individualAlerts.map(alertLine),
    ...assessed.added.filter(item => !individualKeys.has(`${item.staffId}|${item.date}|${item.message}`)).map(item => `Only together: ${alertLine(item)}`),
  ])];
  const staffingLine = (item: SwapPlan['warnings'][number]) => `${togetherDate(item.date)}: ${item.doctors} of ${item.minimum} doctors at work`;
  const individualStaffing = new Set(input.plans.flatMap(plan => plan.warnings.map(staffingLine)));
  const staffing = [...new Set(assessed.warnings.map(item => individualStaffing.has(staffingLine(item)) ? staffingLine(item) : `Only together: ${staffingLine(item)}`))];
  const strain = combinedSwapStrainLines(profile, snapshot, input.plans, settings.bankHolidays).lines;
  const strainScore = combinedSwapStrainScore(profile, snapshot, input.plans, settings.bankHolidays, input.requesterId);
  return { verdict: alerts.length || staffing.length ? 'Work together, with alerts' : 'Work together', conflicts: [], strain, strainScore: strainScore.score, strainLine: strainScore.line, alerts, staffing };
}
