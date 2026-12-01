import { addDays, weekday } from './calendar';
import type { ISODate, Profile } from './types';
import type { RotaSnapshot, SnapshotDay, SwapSettings } from './swaps';

/** MediRota leaves non-rostered doctors blank on bank holidays. Treat that as a zero day only for imported weeks, while the doctor is in post and on the rota that week. */
type BankHolidaySettings = Pick<SwapSettings, 'bankHolidays'>;

export function isBankHolidayOff(profile: Profile, snapshot: RotaSnapshot, settings: BankHolidaySettings, staffId: string, date: ISODate): boolean {
  const staff = profile.staff.find(person => person.id === staffId);
  return settings.bankHolidays.includes(date) &&
    !!snapshot.importedAt[addDays(date, -weekday(date))] &&
    !!staff && (!staff.startDate || date >= staff.startDate) && (!staff.endDate || date <= staff.endDate) &&
    (!snapshot.days[staffId]?.[date] || snapshot.days[staffId]![date]!.status === 'blank') &&
    onRotaThatWeek(snapshot, staffId, date);
}

/** Someone blank for the whole week has likely rotated out, so a blank bank holiday only counts as off when they have something else on the rota that week. */
function onRotaThatWeek(snapshot: RotaSnapshot, staffId: string, date: ISODate): boolean {
  const monday = addDays(date, -weekday(date));
  for (let i = 0; i < 7; i++) {
    const day = addDays(monday, i);
    if (day === date) continue;
    const status = snapshot.days[staffId]?.[day]?.status;
    if (status && status !== 'blank') return true;
  }
  return false;
}

export function effectiveDayStatus(profile: Profile, snapshot: RotaSnapshot, settings: BankHolidaySettings, staffId: string, date: ISODate): SnapshotDay['status'] | undefined {
  const status = snapshot.days[staffId]?.[date]?.status;
  return isBankHolidayOff(profile, snapshot, settings, staffId, date) ? 'zero' : status;
}
