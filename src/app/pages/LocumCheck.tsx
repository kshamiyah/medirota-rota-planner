import { useMemo, useState } from 'react';
import { addDays } from '../../engine/calendar';
import { bestLocumDates, checkLocumDate, type LocumCheck } from '../../engine/locum';
import { datesOutsideImports } from '../swapsView';
import { useWorkspace } from '../store';

const today = () => {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
};
const shape = (band: string) => band === 'Fine' ? '●' : band === 'Tired' ? '▲' : '■';
const height = (band: string) => band === 'Fine' ? 18 : band === 'Tired' ? 34 : 52;

export function DayStrip({ result }: { result: LocumCheck }) {
  return (
    <div className="strain-strip" aria-label="Strain before and after the locum shift">
      {result.days.map(day => (
        <div className={`strain-day strain-${day.after.band.toLowerCase().replace(' ','-')} ${day.date === result.date ? 'strain-day-selected' : ''}`} key={day.date} aria-current={day.date === result.date ? 'date' : undefined} title={`${day.date}: ${day.before.band}${day.before.reason ? `, ${day.before.reason}` : ''} to ${day.after.band}${day.after.reason ? `, ${day.after.reason}` : ''}`}>
          <b>{new Date(`${day.date}T12:00:00Z`).toLocaleDateString('en-GB',{weekday:'short',day:'numeric'})}</b>
          <i aria-hidden="true" style={{height:height(day.after.band)}}>{shape(day.after.band)}</i>
          <span>{shape(day.before.band)} {day.before.band} to {shape(day.after.band)} {day.after.band}</span>
          {(day.before.reason || day.after.reason) && <small>{day.before.reason && `Before: ${day.before.reason}`}{day.before.reason && day.after.reason ? '; ' : ''}{day.after.reason && `After: ${day.after.reason}`}</small>}
        </div>
      ))}
    </div>
  );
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
  const selected = workspace.profile.shiftTypes.find(shift => shift.id === shiftId) ?? workspace.profile.shiftTypes[0];
  const [start,setStart] = useState(selected?.start ?? '09:00');
  const [end,setEnd] = useState(selected?.end ?? '17:00');
  const shift = useMemo(() => selected ? {...selected,start,end} : undefined,[selected,start,end]);
  const result = useMemo(() => snapshot && shift && staffId && mode === 'one' ? checkLocumDate(workspace.profile,snapshot,workspace.swapFinder!.settings,staffId,date,shift) : undefined,[snapshot,shift,staffId,mode,date,workspace.profile,workspace.swapFinder]);
  const results = useMemo(() => snapshot && shift && staffId && mode === 'range' ? bestLocumDates(workspace.profile,snapshot,workspace.swapFinder!.settings,staffId,from,to,shift) : [],[snapshot,shift,staffId,mode,from,to,workspace.profile,workspace.swapFinder]);

  if (!snapshot || !workspace.swapFinder) return <section><h1>Locum checker</h1><p>Import rota weeks to check an extra shift.</p></section>;
  const renderResult = (item: LocumCheck) => {
    const person = workspace.profile.staff.find(staff => staff.id === staffId);
    const day = snapshot.days[staffId]?.[item.date];
    const missingBankHoliday = item.bankHoliday && (!day || day.status === 'blank') && !datesOutsideImports(snapshot, [item.date]).length &&
      (!person?.startDate || person.startDate <= item.date) && (!person?.endDate || person.endDate >= item.date);
    const missingLabel = new Date(`${item.date}T12:00:00Z`).toLocaleDateString('en-GB',{weekday:'short',day:'numeric',month:'short'});
    return (
    <article className="card locum-result" key={item.date}>
      <h3>{missingLabel}{item.bankHoliday ? ' (bank holiday)' : ''}: {missingBankHoliday ? `No rota information for you on ${missingLabel} (bank holiday); treated as a bank holiday off. ` : ''}{item.verdict}</h3>
      {item.warnings.length ? item.warnings.map(warning => <p className="notice warn" key={warning}>{warning}</p>) : <p className="small">No added rule warnings.</p>}
      <DayStrip result={item} />
      <p className="small muted">This shows the pattern of the rota, not how anyone actually feels.</p>
    </article>
  );
  };

  return (
    <div className="locum-page">
      <header><p className="eyebrow">{workspace.profile.name}</p><h1>Locum checker</h1><p>See how an extra shift fits around the rota.</p></header>
      <section className="card locum-controls">
        <label className="field">Doctor<select value={staffId} onChange={event => setStaffId(event.target.value)}>{workspace.profile.staff.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
        <label className="field">Shift<select value={shiftId} onChange={event => { const next=workspace.profile.shiftTypes.find(item=>item.id===event.target.value); setShiftId(event.target.value); if(next){setStart(next.start);setEnd(next.end);} }}>{workspace.profile.shiftTypes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <label className="field">Starts<input type="time" value={start} onChange={event=>setStart(event.target.value)} /></label>
        <label className="field">Ends<input type="time" value={end} onChange={event=>setEnd(event.target.value)} /></label>
        <div className="seg"><button className={mode==='one'?'on':''} onClick={()=>setMode('one')}>Is this date OK?</button><button className={mode==='range'?'on':''} onClick={()=>setMode('range')}>When’s best?</button></div>
        {mode==='one' ? <label className="field">Date<input type="date" value={date} onChange={event=>setDate(event.target.value)} /></label> : <><label className="field">From<input type="date" value={from} onChange={event=>setFrom(event.target.value)} /></label><label className="field">To<input type="date" min={from} value={to} onChange={event=>setTo(event.target.value)} /></label></>}
      </section>
      {result && renderResult(result)}
      {results.length ? results.map(renderResult) : mode==='range' ? <p>No free dates in this range.</p> : null}
    </div>
  );
}
