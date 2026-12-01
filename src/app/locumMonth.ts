import { addDays, weekday } from '../engine/calendar';
import { strainDays, type DayStrain } from '../engine/strain';
import { locumSnapshot } from '../engine/locum';
import type { RotaSnapshot } from '../engine/swaps';
import type { SwapSettings } from '../engine/swaps';
import { effectiveDayStatus } from '../engine/bankHolidayOff';
import type { ISODate, Profile, ShiftType } from '../engine/types';

export type LocumMonthLabel = 'Night' | 'Long' | 'Day' | 'Train' | 'Leave' | 'Off' | 'No info' | 'Locum' |
  'Night + Locum' | 'Long + Locum' | 'Day + Locum' | 'Train + Locum' | 'Leave + Locum';
export interface LocumMonthDay {
  date: ISODate;
  dayNumber: number;
  label: LocumMonthLabel;
  before?: DayStrain;
  after?: DayStrain;
  worsening: boolean;
  noInfo: boolean;
  selected: boolean;
}

const bandRank = (band: DayStrain['band']) => band === 'Very tired' ? 2 : band === 'Tired' ? 1 : 0;

function locumShift(profile: Profile, shift: ShiftType): ShiftType {
  const usual = profile.shiftTypes.find(item => item.id === shift.id);
  const edited = !usual || usual.start !== shift.start || usual.end !== shift.end || usual.hours !== shift.hours;
  if (!edited) return shift;
  let id = `${shift.id}-locum`;
  while (profile.shiftTypes.some(item => item.id === id)) id += '-copy';
  return { ...shift, id, name: 'Locum shift' };
}

function rotaLabel(profile: Profile, snapshot: RotaSnapshot, bankHolidays: ISODate[], staffId: string, date: ISODate): { label: LocumMonthLabel; noInfo: boolean } {
  const imported = !!snapshot.importedAt[addDays(date, -weekday(date))];
  if (!imported) return { label: 'No info', noInfo: true };
  const status = effectiveDayStatus(profile, snapshot, { bankHolidays }, staffId, date);
  if (!status || status === 'blank') return { label: 'No info', noInfo: true };
  if (status === 'zero') return { label: 'Off', noInfo: false };
  switch (status) {
    case 'night': return { label: 'Night', noInfo: false };
    case 'longDay': return { label: 'Long', noInfo: false };
    case 'partShift':
    case 'dayJob': return { label: 'Day', noInfo: false };
    case 'training': return { label: 'Train', noInfo: false };
    case 'leave': return { label: 'Leave', noInfo: false };
    default: return { label: 'No info', noInfo: true };
  }
}

/** Build the chosen date's Monday-first month grid and its before/after strain bands. */
export function locumMonth(
  profile: Profile,
  snapshot: RotaSnapshot,
  staffId: string,
  selectedDate: ISODate,
  shift: ShiftType,
  bankHolidays: ISODate[] = [],
  viewMonth: ISODate = selectedDate,
  settings?: SwapSettings,
  options: { notFree?: boolean } = {},
): { monthStart: ISODate; monthEnd: ISODate; days: (LocumMonthDay | null)[] } {
  const checkedSnapshot = !options.notFree && settings ? locumSnapshot(profile, snapshot, settings, staffId, selectedDate, shift).snapshot : snapshot;
  const monthStart = `${viewMonth.slice(0, 7)}-01` as ISODate;
  const nextMonth = new Date(`${monthStart}T00:00:00Z`);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const monthEnd = addDays(nextMonth.toISOString().slice(0, 10) as ISODate, -1);
  const before = strainDays(profile, checkedSnapshot, staffId, monthStart, monthEnd, [], bankHolidays);
  const added = [{ date: selectedDate, shift: locumShift(profile, shift) }];
  const after = options.notFree ? before : strainDays(profile, checkedSnapshot, staffId, monthStart, monthEnd, added, bankHolidays);
  const offset = weekday(monthStart);
  const cells: (LocumMonthDay | null)[] = Array.from({ length: offset }, () => null);
  for (let date = monthStart; date <= monthEnd; date = addDays(date, 1)) {
    const base = rotaLabel(profile, checkedSnapshot, bankHolidays, staffId, date);
    const beforeDay = before.find(item => item.date === date);
    const afterDay = after.find(item => item.date === date);
    const selected = date === selectedDate;
    cells.push({
      date,
      dayNumber: Number(date.slice(-2)),
      label: selected
        ? base.label === 'Off' || base.label === 'No info' ? 'Locum' : `${base.label} + Locum` as LocumMonthLabel
        : base.label,
      before: beforeDay,
      after: afterDay,
      worsening: !!beforeDay && !!afterDay && bandRank(afterDay.band) > bandRank(beforeDay.band),
      noInfo: base.noInfo,
      selected,
    });
  }
  while (cells.length % 7) cells.push(null);
  return { monthStart, monthEnd, days: cells };
}

export const locumBandRank = bandRank;
