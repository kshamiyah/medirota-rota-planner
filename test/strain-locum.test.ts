import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { addDays } from '../src/engine/calendar';
import { bestLocumDates, checkLocumDate } from '../src/engine/locum';
import { STRAIN_SETTINGS, strainDays, swapStrainLines } from '../src/engine/strain';
import { optionRows } from '../src/app/swapResultsView';
import { DayStrip } from '../src/app/pages/LocumCheck';
import type { SwapPlan } from '../src/engine/swaps';
import { blankSnapshot, off, stage2Profile, stage2Settings, work } from './swaps-stage2-helpers';

describe('shared strain model', () => {
  it('keeps the tuning values together and weighs night and weekend work multiplicatively', () => {
    expect(STRAIN_SETTINGS.nightMultiplier).toBe(1.5);
    expect(STRAIN_SETTINGS.weekendMultiplier).toBe(1.25);
    const profile=stage2Profile(['a'],['Ward']), weekday=blankSnapshot(['a'],8), weekend=blankSnapshot(['a'],8);
    work(weekday,'a','2026-11-02','longDay','Long day');
    work(weekend,'a','2026-11-07','longDay','Long day');
    const wd=strainDays(profile,weekday,'a','2026-11-02','2026-11-02')[0];
    const we=strainDays(profile,weekend,'a','2026-11-07','2026-11-07')[0];
    expect(we.workload).toBeGreaterThan(wd.workload);
    const holiday=strainDays(profile,weekday,'a','2026-11-02','2026-11-02',[],['2026-11-02'])[0];
    expect(holiday.workload).toBeGreaterThan(wd.workload);
    const nights=blankSnapshot(['a'],8);work(nights,'a','2026-11-07','night','Night');
    const night=strainDays(profile,nights,'a','2026-11-07','2026-11-07')[0];
    expect(night.workload).toBeGreaterThan(we.workload);
  });

  it('carries before adding today’s weighted hours', () => {
    const profile=stage2Profile(['a'],['Ward']),snapshot=blankSnapshot(['a'],8);
    work(snapshot,'a','2026-11-02','dayJob','Day job');
    work(snapshot,'a','2026-11-03','dayJob','Day job');
    off(snapshot,'a','2026-11-04');
    const [first,second,rest]=strainDays(profile,snapshot,'a','2026-11-02','2026-11-04');
    expect(first.workload).toBeCloseTo(9.5);
    expect(second.workload).toBeCloseTo(17.1);
    expect(rest.workload).toBeCloseTo(10.26);
  });

  it('carries workload through working days, fades it on rest, and recovers from four nights over three days off', () => {
    const profile=stage2Profile(['a'],['Ward']), snapshot=blankSnapshot(['a'],8);
    for(let i=0;i<4;i++)work(snapshot,'a',addDays('2026-11-02',i),'night','Night');
    for(let i=4;i<9;i++)off(snapshot,'a',addDays('2026-11-02',i));
    const days=strainDays(profile,snapshot,'a','2026-11-02','2026-11-10');
    expect(days.slice(0,4).map(day=>day.sleepDebt)).toEqual([0,2.75,5.5,8.25]);
    expect(days.slice(4,7).map(day=>day.sleepDebt)).toEqual([11,7,expect.closeTo(3.85,1)]);
    expect(days.slice(4,7).map(day=>day.band)).toEqual(['Very tired','Tired','Fine']);
    expect(days[2].reason).toBe('3rd night in a row');
    expect(days[4].reason).toMatch(/Catching up on sleep after nights/);
    expect(days[6].workload).toBeLessThan(days[4].workload);
  });
});

describe('locum checker', () => {
  it('keeps rule breaks as warnings and still returns the strain calendar', () => {
    const profile=stage2Profile(['a'],['Ward']);
    profile.rules=[{id:'nights',name:'Night limit',type:'maxConsecutive',hard:true,work:{shiftTypeIds:['night']},maxDays:4}];
    const snapshot=blankSnapshot(['a'],8);
    for(let i=0;i<4;i++)work(snapshot,'a',addDays('2026-11-02',i),'night','Night');
    off(snapshot,'a','2026-11-06');
    const result=checkLocumDate(profile,snapshot,stage2Settings(), 'a','2026-11-06',profile.shiftTypes[0]);
    expect(result.warnings).toEqual(['5 nights in a row (limit 4)']);
    expect(result.days).toHaveLength(15);
    expect(result.days[7].after.band).not.toBe('Fine');
  });

  it('treats overlapping day jobs as not free without a simultaneous-shifts warning', () => {
    const profile = stage2Profile(['a'], ['Ward']);
    const snapshot = blankSnapshot(['a'], 8);
    const date = '2026-11-10';
    work(snapshot, 'a', date, 'dayJob', 'Clinic day job');
    const result = checkLocumDate(profile, snapshot, stage2Settings(), 'a', date, profile.shiftTypes[1]!);
    expect(result.free).toBe(false);
    expect(result.verdict).toBe("Not free: you're working Clinic day job on Tue 10 Nov");
    expect(result.warnings.some(warning => warning.startsWith('Two shifts at once'))).toBe(false);
  });

  it('treats the morning a night ends as working time', () => {
    const profile = stage2Profile(['a'], ['Ward']);
    const snapshot = blankSnapshot(['a'], 8);
    work(snapshot, 'a', '2026-11-09', 'night', 'Night');
    const result = checkLocumDate(profile, snapshot, stage2Settings(), 'a', '2026-11-10', profile.shiftTypes[1]!);
    expect(result.free).toBe(false);
    expect(result.verdict).toBe("Not free: you're working Night on Mon 9 Nov");
    expect(result.warnings.some(warning => warning.startsWith('Two shifts at once'))).toBe(false);
  });

  it('marks bank holidays in shared locum results and keeps worked dates out of ranges', () => {
    const profile = stage2Profile(['a'], ['Ward']);
    const snapshot = blankSnapshot(['a'], 8);
    const holiday = '2026-11-10';
    work(snapshot, 'a', holiday, 'longDay', 'Long day');
    const settings = stage2Settings({ bankHolidays: [holiday] });
    const one = checkLocumDate(profile, snapshot, settings, 'a', holiday, profile.shiftTypes[0]!);
    expect(one.bankHoliday).toBe(true);
    expect(bestLocumDates(profile, snapshot, settings, 'a', holiday, holiday, profile.shiftTypes[0]!)).toEqual([]);
  });

  it('fits the 15-day strip on a 390 px phone and marks the checked date in view', () => {
    const profile = stage2Profile(['a'], ['Ward']);
    const snapshot = blankSnapshot(['a'], 8);
    const result = checkLocumDate(profile, snapshot, stage2Settings(), 'a', '2026-11-10', profile.shiftTypes[0]);
    const html = renderToStaticMarkup(createElement(DayStrip, { result }));
    expect(html).toContain('aria-current="date"');
    expect(html).toContain('class="strain-day strain-fine strain-day-selected"');
    const css = readFileSync(new URL('../src/app/styles.css', import.meta.url), 'utf8');
    expect(css).toContain('grid-template-columns:repeat(8,minmax(0,1fr))');
    expect(css).toContain('width:100%');
  });

  it('lists only explicit free days and ranks clean dates before warned dates', () => {
    const profile=stage2Profile(['a'],['Ward']); const snapshot=blankSnapshot(['a'],8);
    off(snapshot,'a','2026-11-02'); off(snapshot,'a','2026-11-03'); off(snapshot,'a','2026-11-04');
    profile.rules=[{id:'days',name:'One day maximum',type:'maxConsecutive',hard:true,work:{},maxDays:1}];
    work(snapshot,'a','2026-11-02','dayJob','Day job');
    const results=bestLocumDates(profile,snapshot,stage2Settings(), 'a','2026-11-02','2026-11-04',profile.shiftTypes[2]);
    expect(results.map(item=>item.date)).toEqual(['2026-11-04','2026-11-03']);
  });

  it('judges the locum from its date forward and prefers a rested week after nights', () => {
    const profile=stage2Profile(['a'],['Ward']); const snapshot=blankSnapshot(['a'],8);
    for(let i=0;i<4;i++)work(snapshot,'a',addDays('2026-11-02',i),'night','Night');
    for(let i=4;i<14;i++)off(snapshot,'a',addDays('2026-11-02',i));
    const shift=profile.shiftTypes[1];
    const results=bestLocumDates(profile,snapshot,stage2Settings(),'a','2026-11-06','2026-11-15',shift);
    expect(results[0].date >= '2026-11-09' && results[0].date <= '2026-11-15').toBe(true);
    expect(results[0].verdict).toMatch(/^Fine:/);
    expect(results.findIndex(item=>item.date==='2026-11-07')).toBeGreaterThan(0);
    expect(checkLocumDate(profile,snapshot,stage2Settings(),'a','2026-11-06',shift).verdict).not.toMatch(/^Fine:/);
  });

  it('lists the easiest result first: Fine, then Tired, then Very tired, before the size of the change (owner, 27 November)', () => {
    const profile=stage2Profile(['a'],['Ward']); const snapshot=blankSnapshot(['a'],8);
    for(let i=0;i<28;i++)off(snapshot,'a',addDays('2026-11-02',i));
    for(let i=0;i<4;i++)work(snapshot,'a',addDays('2026-11-12',i),'night','Night');
    const shift=profile.shiftTypes[1];
    const results=bestLocumDates(profile,snapshot,stage2Settings(),'a','2026-11-02','2026-11-29',shift).filter(item=>!item.warnings.length);
    const rank=(band:string)=>band==='Very tired'?2:band==='Tired'?1:0;
    const ends=results.map(item=>Math.max(...item.days.filter(day=>day.date>=item.date).map(day=>rank(day.after.band))));
    expect(ends.length).toBeGreaterThan(2);
    expect(ends).toEqual([...ends].sort((x,y)=>x-y));
    expect(new Set(ends).size).toBeGreaterThan(1);
  });

  it('scores the changed rota against its original snapshot and exposes long-day strain after nights', () => {
    const profile=stage2Profile(['a','b'],['Ward']);
    profile.staff[0].name='Dr Rowan'; profile.staff[1].name='Dr Ellis';
    const snapshot=blankSnapshot(['a','b'],8), date='2026-11-05';
    for(let i=0;i<3;i++)work(snapshot,'b',addDays(date,-3+i),'night','Night');
    work(snapshot,'a',date,'longDay','Long day'); work(snapshot,'b',date,'night','Night');
    const plan={chains:[{links:[
      {staffId:'a',gives:{dates:[date],activity:'Long day',kind:'longDay'}},
      {staffId:'b',gives:{dates:[date],activity:'Night',kind:'nightBlock'}},
    ]}]};
    const restedDate='2026-11-16';
    work(snapshot,'a',restedDate,'longDay','Long day'); work(snapshot,'b',restedDate,'dayJob','Day job');
    const strained=swapStrainLines(profile,snapshot,plan);
    expect(strained.worsening).toBeGreaterThan(0);
    expect(strained.lines.some(line=>line.startsWith('Dr Ellis:'))).toBe(true);

    const gentlePlan={chains:[{links:[
      {staffId:'a',gives:{dates:[restedDate],activity:'Long day',kind:'longDay'}},
      {staffId:'b',gives:{dates:[restedDate],activity:'Day job',kind:'dayShift'}},
    ]}],people:1,shiftsMoved:2,cleared:[],remaining:[],warnings:[]} as unknown as SwapPlan;
    const strainedPlan={...gentlePlan,chains:plan.chains} as unknown as SwapPlan;
    const gentle=swapStrainLines(profile,snapshot,gentlePlan).worsening;
    expect(gentle).toBeLessThan(strained.worsening);
    const rows=optionRows([strainedPlan,gentlePlan],'all',{},false,undefined,{profile,snapshot});
    expect(rows[0].plan).toBe(gentlePlan);
  });
});
