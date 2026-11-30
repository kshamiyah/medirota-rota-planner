import './polyfill-storage';
import './polyfill-dom';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { bestLocumDates, type LocumCheck } from '../src/engine/locum';
import { addDays } from '../src/engine/calendar';
import type { ISODate } from '../src/engine/types';
import { locumBandRank, locumMonth } from '../src/app/locumMonth';
import { RankedLocumList } from '../src/app/pages/LocumCheck';
import { blankSnapshot, off, setDay, stage2Profile, stage2Settings, work } from './swaps-stage2-helpers';

describe('locum month calendar', () => {
  it('starts each week on Monday and labels rota activities', () => {
    const profile = stage2Profile(['rowan'], ['Ward']);
    const snapshot = blankSnapshot(['rowan'], 8);
    work(snapshot, 'rowan', '2026-12-01', 'night', 'Night cover');
    work(snapshot, 'rowan', '2026-12-02', 'longDay', 'Long day');
    work(snapshot, 'rowan', '2026-12-03', 'dayJob', 'Day job');
    setDay(snapshot, 'rowan', '2026-12-04', 'training', 'Training');
    setDay(snapshot, 'rowan', '2026-12-05', 'leave', 'Annual leave');
    off(snapshot, 'rowan', '2026-12-06');
    const month = locumMonth(profile, snapshot, 'rowan', '2026-12-12', profile.shiftTypes[0]!);
    expect(month.days).toHaveLength(35);
    expect(month.days[0]).toBeNull();
    expect(month.days[1]?.date).toBe('2026-12-01');
    expect(month.days[7]?.date).toBe('2026-12-07');
    expect(month.days.slice(1, 7).map(day => day?.label)).toEqual(['Night', 'Long', 'Day', 'Train', 'Leave', 'Off']);
    expect(month.days.find(day => day?.selected)?.label).toBe('Locum');
  });

  it('compares before and after bands and marks only days that get worse', () => {
    const profile = stage2Profile(['rowan'], ['Ward']);
    const snapshot = blankSnapshot(['rowan'], 8);
    off(snapshot, 'rowan', '2026-12-12');
    const month = locumMonth(profile, snapshot, 'rowan', '2026-12-12', profile.shiftTypes[0]!);
    for (const day of month.days) if (day) {
      expect(day.before).toBeDefined();
      expect(day.after).toBeDefined();
      expect(day.worsening).toBe(locumBandRank(day.after!.band) > locumBandRank(day.before!.band));
    }
    expect(month.days.find(day => day?.date === '2026-12-12')?.worsening).toBe(true);
    expect(month.days.find(day => day?.date === '2026-12-10')?.worsening).toBe(false);
  });

  it('keeps the original rota and bands in not-free mode', () => {
    const profile = stage2Profile(['rowan'], ['Ward']);
    const snapshot = blankSnapshot(['rowan'], 8);
    work(snapshot, 'rowan', '2026-12-12', 'longDay', 'Long day');
    const month = locumMonth(profile, snapshot, 'rowan', '2026-12-12', profile.shiftTypes[0]!, [], '2026-12-01', undefined, { notFree: true });
    const selected = month.days.find(day => day?.date === '2026-12-12')!;
    expect(selected.label).toBe('Long + Locum');
    expect(selected.after).toEqual(selected.before);
    expect(month.days.filter(Boolean).every(day => !day!.worsening)).toBe(true);
  });

  it('labels the locum day with its rota activity', () => {
    const profile = stage2Profile(['rowan'], ['Ward']);
    const snapshot = blankSnapshot(['rowan'], 8);
    work(snapshot, 'rowan', '2026-12-01', 'night', 'Night cover');
    work(snapshot, 'rowan', '2026-12-02', 'longDay', 'Long day');
    work(snapshot, 'rowan', '2026-12-03', 'dayJob', 'Day job');
    setDay(snapshot, 'rowan', '2026-12-04', 'leave', 'Annual leave');
    off(snapshot, 'rowan', '2026-12-05');
    const labelFor = (date: string) => locumMonth(profile, snapshot, 'rowan', date as ISODate, profile.shiftTypes[0]!).days.find(day => day?.selected)?.label;
    expect(labelFor('2026-12-01')).toBe('Night + Locum');
    expect(labelFor('2026-12-02')).toBe('Long + Locum');
    expect(labelFor('2026-12-03')).toBe('Day + Locum');
    expect(labelFor('2026-12-04')).toBe('Leave + Locum');
    expect(labelFor('2026-12-05')).toBe('Locum');
  });

  it('marks blank and out-of-import days as No info', () => {
    const profile = stage2Profile(['rowan'], ['Ward']);
    const snapshot = blankSnapshot(['rowan'], 2);
    const blankMonth = locumMonth(profile, snapshot, 'rowan', '2026-11-03', profile.shiftTypes[0]!);
    expect(blankMonth.days.find(day => day?.date === '2026-11-03')).toMatchObject({ label: 'Locum', noInfo: true });
    const outside = locumMonth(profile, snapshot, 'rowan', '2027-01-06', profile.shiftTypes[0]!);
    expect(outside.days.find(day => day?.date === '2027-01-06')).toMatchObject({ label: 'Locum', noInfo: true });
  });
});

describe('ranked locum list page', () => {
  it('uses the returned verdict for the band and reason, then appends warnings', () => {
    const results = [
      { date: '2026-12-02', verdict: 'Fine on Wed 2 Dec: follows a rest day', warnings: [] },
      { date: '2026-12-03', verdict: 'Tired on Thu 3 Dec', warnings: ['First warning'] },
      { date: '2026-12-04', verdict: 'Very tired on Fri 4 Dec: 2nd night in a row', warnings: ['First warning', 'Second warning'] },
    ] as LocumCheck[];
    const html = renderToStaticMarkup(createElement(RankedLocumList, { results, onChoose: () => {} }));
    expect(html).toContain('locum-pill-ok">Fine</span>');
    expect(html).toContain('locum-pill-warn">Tired · 1 warning</span>');
    expect(html).toContain('locum-pill-bad">Very tired · 2 warnings</span>');
    expect(html).toContain('Fine on Wed 2 Dec: follows a rest day');
    expect(html).toContain('Tired on Thu 3 Dec. First warning');
    expect(html).toContain('Very tired on Fri 4 Dec: 2nd night in a row. First warning. Second warning');
    expect(html).not.toContain('Tired on Wed 2 Dec');
  });

  it('renders the first five returned dates, reasons, pills and Next five', () => {
    const profile = stage2Profile(['rowan'], ['Ward']);
    const snapshot = blankSnapshot(['rowan'], 8);
    for (let date = '2026-11-02'; date <= '2026-11-12'; date = addDays(date, 1)) off(snapshot, 'rowan', date);
    const results = bestLocumDates(profile, snapshot, stage2Settings(), 'rowan', '2026-11-02', '2026-11-12', profile.shiftTypes[0]!);
    expect(results.length).toBeGreaterThan(5);
    const html = renderToStaticMarkup(createElement(RankedLocumList, { results, onChoose: () => {} }));
    expect(html).toContain('11 free dates checked.');
    expect(html.match(/class="locum-rank-row"/g) ?? []).toHaveLength(5);
    expect(html).toContain('Next five');
    expect(html).toContain('Very tired on Mon 2 Nov: Long shifts close together');
    expect(html).not.toContain('2026-11-07');
  });
});
