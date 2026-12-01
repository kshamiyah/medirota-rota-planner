import { useEffect, useMemo, useState } from 'react';
import { addDays } from '../../engine/calendar';
import { bestLocumDates, checkLocumDate, type LocumCheck } from '../../engine/locum';
import type { ISODate } from '../../engine/types';
import { locumMonth, type LocumMonthDay } from '../locumMonth';
import { isBankHolidayOff } from '../../engine/bankHolidayOff';
import { datesOutsideImports } from '../swapsView';
import { useWorkspace } from '../store';

const today = () => {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
};
const dateLabel = (date: ISODate, options: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short' }) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { ...options, timeZone: 'UTC' });
const monthLabel = (date: ISODate) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const bandClass = (band?: string) => band === 'Fine' ? 'ok' : band === 'Tired' ? 'warn' : band === 'Very tired' ? 'bad' : 'none';

function Verdict({ result, missingBankHoliday, missingLabel }: { result: LocumCheck; missingBankHoliday: boolean; missingLabel: string }) {
  const tone = result.verdict.startsWith('Not free') || result.verdict.includes('Very tired') ? 'bad' : result.verdict.startsWith('Fine') ? 'ok' : 'warn';
  return <div className={`locum-verdict locum-verdict-${tone}`}>
    <h2><span className={`locum-dot locum-dot-${tone}`} aria-hidden="true" />{missingBankHoliday ? `No rota information for you on ${missingLabel} (bank holiday); treated as a bank holiday off. ` : ''}{result.verdict}{result.bankHoliday ? ' (bank holiday)' : ''}</h2>
    {result.leaveFirst && <p className="quiet-warning">Book {dateLabel(result.leaveFirst.date)} as leave first ({result.leaveFirst.activity}). Checked as if you had.</p>}
    <div className="locum-warnings">{result.warnings.length ? result.warnings.map(warning => <p key={warning}>{warning}</p>) : <p>No added rule warnings.</p>}</div>
  </div>;
}

function MonthCalendar({
  month, onMonthChange, days, focusedDate, onFocusDate, notFree,
}: {
  month: ISODate; onMonthChange: (month: ISODate) => void; days: (LocumMonthDay | null)[];
  focusedDate: ISODate; onFocusDate: (date: ISODate) => void; notFree: boolean;
}) {
  const focused = days.find(day => day?.date === focusedDate);
  const pickedDate = focused?.date;
  const before = focused?.before, after = focused?.after;
  const detail = notFree && before
    ? `${before.band}, without the locum (not free)`
    : before && after
    ? before.band === after.band ? `${after.band}, unchanged.` : `${before.band} → ${after.band}.${after.reason ? ` ${after.reason}.` : ''}`
    : 'No tiredness information for this day.';
  const monthStart = `${month.slice(0, 7)}-01` as ISODate;
  const previous = addDays(monthStart, -1);
  const nextDate = new Date(`${monthStart}T00:00:00Z`); nextDate.setUTCMonth(nextDate.getUTCMonth() + 1);
  const next = nextDate.toISOString().slice(0, 10) as ISODate;
  return <section className="locum-month" aria-label={`${monthLabel(month)} rota calendar`}>
    <header className="locum-month-head">
      <button type="button" aria-label="Previous month" onClick={() => onMonthChange(previous)}>‹</button>
      <h3>{monthLabel(month)}</h3>
      <button type="button" aria-label="Next month" onClick={() => onMonthChange(next)}>›</button>
    </header>
    <div className="locum-month-grid" role="grid" aria-label={`${monthLabel(month)} with the locum shift added`}>
      {['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map(day => <div className="locum-month-weekday" role="columnheader" key={day}>{day}</div>)}
      {days.map((day, index) => day ? <button
        type="button" role="gridcell" key={day.date}
        aria-label={`${dateLabel(day.date)}: ${day.label}${day.worsening ? ', more tired because of the locum' : ''}. Check a locum on this day`}
        aria-pressed={day.date === pickedDate}
        onClick={() => onFocusDate(day.date)}
        className={`locum-month-day ${day.noInfo ? 'locum-month-no-info' : `locum-month-${bandClass(day.after?.band)}`} ${day.selected ? 'locum-month-locum' : ''} ${day.date === focusedDate ? 'locum-month-focused' : ''}`}
      ><span className="locum-month-number">{day.dayNumber}{day.worsening && <span className="locum-month-up" aria-label="More tired because of the locum">↑</span>}</span><span className="locum-month-label">{day.label}</span></button>
        : <span className="locum-month-empty" aria-hidden="true" key={`empty-${index}`} />)}
    </div>
    {focused ? <div className="locum-day-detail"><b>{dateLabel(focused.date)} · {focused.label}</b><span>{detail}</span></div>
      : <div className="locum-day-detail"><span>Tap a day to check a locum on it.</span></div>}
    <div className="locum-legend" aria-label="Calendar legend">
      <span><i className="locum-swatch locum-swatch-ok" />Fine</span><span><i className="locum-swatch locum-swatch-warn" />Tired</span><span><i className="locum-swatch locum-swatch-bad" />Very tired</span><span><b className="locum-month-up">↑</b>More tired because of the locum</span><span><i className="locum-swatch locum-swatch-pick" />Locum</span>
    </div>
    <p className="small muted">Tap a day to check a locum on it. This shows the pattern of the rota, not how anyone actually feels.</p>
  </section>;
}

function rankedWhy(item: LocumCheck): string {
  return [item.verdict, ...item.warnings].join('. ');
}

function rankedPill(item: LocumCheck): { tone: string; label: string } {
  const band = item.verdict.startsWith('Fine') ? 'Fine' : item.verdict.includes('Very tired') ? 'Very tired' : 'Tired';
  const tone = bandClass(band);
  const warningCount = item.warnings.length;
  return { tone, label: `${band}${warningCount ? ` · ${warningCount} ${warningCount === 1 ? 'warning' : 'warnings'}` : ''}` };
}

export function RankedLocumList({ results, onChoose }: { results: LocumCheck[]; onChoose: (date: ISODate) => void }) {
  const [shown, setShown] = useState(5);
  useEffect(() => setShown(5), [results]);
  return <section className="card locum-ranked" aria-label="Best locum dates">
    <p className="small muted">{results.length} free dates checked.</p>
    {results.length ? <div className="locum-rank-list">{results.slice(0, shown).map((item, index) => {
      const pill = rankedPill(item);
      return <button type="button" className="locum-rank-row" key={`${item.date}-${index}`} onClick={() => onChoose(item.date)}>
        <span className="locum-rank-number">{index + 1}</span><span className="locum-rank-main"><b>{dateLabel(item.date)}</b><small>{rankedWhy(item)}</small></span><span className={`locum-pill locum-pill-${pill.tone}`}>{pill.label}</span>
      </button>;
    })}</div> : <p>No free dates in this range.</p>}
    {shown < results.length ? <button type="button" className="locum-next" onClick={() => setShown(value => value + 5)}>Next five</button> : results.length > 0 ? <p className="small muted">No more dates.</p> : null}
  </section>;
}

export function LocumCheckPage() {
  const workspace = useWorkspace();
  const snapshot = workspace.swapFinder?.snapshot;
  const [staffId,setStaffId] = useState(workspace.me ?? workspace.profile.staff[0]?.id ?? '');
  const [shiftId,setShiftId] = useState(workspace.profile.shiftTypes[0]?.id ?? '');
  const [date,setDate] = useState(today());
  const [from,setFrom] = useState(today());
  const [to,setTo] = useState(addDays(today(),42));
  const [mode,setMode] = useState<'one'|'range'>('one');
  const [month,setMonth] = useState<ISODate>(`${today().slice(0,7)}-01`);
  const [focusedDate,setFocusedDate] = useState<ISODate>(today());
  const selected = workspace.profile.shiftTypes.find(shift => shift.id === shiftId) ?? workspace.profile.shiftTypes[0];
  const [start,setStart] = useState(selected?.start ?? '09:00');
  const [end,setEnd] = useState(selected?.end ?? '17:00');
  const shift = useMemo(() => selected ? {...selected,start,end} : undefined,[selected,start,end]);
  const result = useMemo(() => snapshot && shift && staffId && mode === 'one' ? checkLocumDate(workspace.profile,snapshot,workspace.swapFinder!.settings,staffId,date,shift) : undefined,[snapshot,shift,staffId,mode,date,workspace.profile,workspace.swapFinder]);
  const results = useMemo(() => snapshot && shift && staffId && mode === 'range' ? bestLocumDates(workspace.profile,snapshot,workspace.swapFinder!.settings,staffId,from,to,shift) : [],[snapshot,shift,staffId,mode,from,to,workspace.profile,workspace.swapFinder]);
  const notFree = !!result && (!!result.workingActivity || result.verdict.startsWith('Not free'));
  const calendar = useMemo(() => snapshot && shift ? locumMonth(workspace.profile,snapshot,staffId,date,shift,workspace.swapFinder?.settings.bankHolidays ?? [],month,workspace.swapFinder?.settings,{ notFree }) : undefined,[snapshot,shift,staffId,date,workspace.profile,workspace.swapFinder,month,notFree]);
  useEffect(() => { setFocusedDate(date); setMonth(`${date.slice(0,7)}-01`); }, [date]);

  if (!snapshot || !workspace.swapFinder) return <section><h1>Locum checker</h1><p>Import rota weeks to check an extra shift.</p></section>;
  const person = workspace.profile.staff.find(staff => staff.id === staffId);
  const resultDay = result && snapshot.days[staffId]?.[result.date];
  const missingBankHoliday = !!result && result.bankHoliday && (!resultDay || resultDay.status === 'blank') && !isBankHolidayOff(workspace.profile, snapshot, workspace.swapFinder.settings, staffId, result.date) && !datesOutsideImports(snapshot, [result.date]).length &&
    (!person?.startDate || person.startDate <= result.date) && (!person?.endDate || person.endDate >= result.date);
  const missingLabel = result ? dateLabel(result.date) : '';
  const chooseDate = (chosen: ISODate) => { setDate(chosen); setFocusedDate(chosen); setMonth(`${chosen.slice(0,7)}-01`); setMode('one'); };

  return <div className="locum-page">
    <header><p className="eyebrow">{workspace.profile.name}</p><h1>Locum checker</h1><p>See how an extra shift fits around the rota.</p></header>
    <section className="card locum-controls">
      <label className="field">Doctor<select value={staffId} onChange={event => setStaffId(event.target.value)}>{workspace.profile.staff.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
      <label className="field">Shift<select value={shiftId} onChange={event => { const next=workspace.profile.shiftTypes.find(item=>item.id===event.target.value); setShiftId(event.target.value); if(next){setStart(next.start);setEnd(next.end);} }}>{workspace.profile.shiftTypes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label className="field">Starts<input type="time" value={start} onChange={event=>setStart(event.target.value)} /></label>
      <label className="field">Ends<input type="time" value={end} onChange={event=>setEnd(event.target.value)} /></label>
      <div className="seg"><button className={mode==='one'?'on':''} onClick={()=>setMode('one')}>Is this date OK?</button><button className={mode==='range'?'on':''} onClick={()=>setMode('range')}>When’s best?</button></div>
      {mode==='one' ? <label className="field">Date<input type="date" value={date} onChange={event=>setDate(event.target.value as ISODate)} /></label> : <><label className="field">From<input type="date" value={from} onChange={event=>setFrom(event.target.value as ISODate)} /></label><label className="field">To<input type="date" min={from} value={to} onChange={event=>setTo(event.target.value as ISODate)} /></label></>}
    </section>
    {result && calendar && <article className="card locum-result">
      <Verdict result={result} missingBankHoliday={missingBankHoliday} missingLabel={missingLabel} />
      <MonthCalendar month={month} onMonthChange={setMonth} days={calendar.days} focusedDate={focusedDate} onFocusDate={chooseDate} notFree={notFree} />
    </article>}
    {mode === 'range' && <RankedLocumList results={results} onChoose={chooseDate} />}
  </div>;
}
