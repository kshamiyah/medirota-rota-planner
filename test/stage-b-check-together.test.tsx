import { describe, expect, it } from 'vitest';
import { checkSwapsTogether, findSwaps, type SwapPlan, type SwapUnit } from '../src/engine/swaps';
import { swapStrainLines, swapStrainScore } from '../src/engine/strain';
import { blankSnapshot, off, stage2Profile, stage2Request, stage2Settings, work } from './swaps-stage2-helpers';
import { optionNotes, optionStaffing, SAME_DAY_EXPLANATION, staffingLine } from '../src/app/swapResultsView';
import { makeShareContent, shareText } from '../src/app/swapShare';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { Results, SwapOptionDetail } from '../src/app/pages/FindSwaps';

const unit = (staffId: string, date: string, activity = 'Long cover'): SwapUnit => ({ staffId, dates: [date], kind: 'longDay', activity, dayType: 'weekday', hours: 12.5 });
const direct = (from: string, date: string, to: string, returnDate: string): SwapPlan => ({
  chains: [{ links: [{ staffId: from, gives: unit(from, date) }, { staffId: to, gives: unit(to, returnDate) }], payDifferent: false }],
  people: 1, shiftsMoved: 2, cleared: [], remaining: [], warnings: [],
});

describe('Stage B combined swap checks', () => {
  it('checks independent options together and includes strain for both', () => {
    const ids = ['requester', 'rowan', 'ellis'];
    const profile = stage2Profile(ids, ['Long cover']);
    profile.staff[0].name = 'Dr Vale'; profile.staff[1].name = 'Dr Rowan'; profile.staff[2].name = 'Dr Ellis';
    const snapshot = blankSnapshot(ids);
    work(snapshot, 'requester', '2026-11-03', 'longDay', 'Long cover');
    work(snapshot, 'rowan', '2026-11-10', 'longDay', 'Long cover');
    work(snapshot, 'requester', '2026-11-05', 'longDay', 'Long cover');
    work(snapshot, 'rowan', '2026-11-17', 'longDay', 'Long cover');
    const result = checkSwapsTogether(profile, snapshot, stage2Settings({ minDoctors: [0, 0, 0, 0, 0, 0, 0] }), {
      requesterId: 'requester', leaveDates: ['2026-11-03', '2026-11-05'], leaveType: 'annual',
      plans: [direct('requester', '2026-11-03', 'rowan', '2026-11-10'), direct('requester', '2026-11-05', 'rowan', '2026-11-17')],
    });
    expect(result.verdict).toBe('Work together');
    expect(result.conflicts).toEqual([]);
    expect(result.strain.some(line => line.includes('Dr Rowan'))).toBe(true);
    expect(['Low', 'Medium', 'High']).toContain(result.strainScore);
    expect(result.strainLine).toMatch(/^Strain: /);
    const severity = { Low: 0, Medium: 1, High: 2 } as const;
    for (const plan of [direct('requester', '2026-11-03', 'rowan', '2026-11-10'), direct('requester', '2026-11-05', 'rowan', '2026-11-17')]) {
      expect(severity[result.strainScore!]).toBeGreaterThanOrEqual(severity[swapStrainScore(profile, snapshot, plan).score]);
    }
    expect(result.strain.filter(line => line.startsWith('Dr Rowan:'))).toHaveLength(1);
    expect(result.alerts).toEqual([]);
  });

  it('stops at a same-person same-day conflict', () => {
    const ids = ['requester', 'rowan', 'ellis', 'moss'];
    const profile = stage2Profile(ids, ['Long cover']);
    profile.staff[0].name = 'Dr Vale'; profile.staff[1].name = 'Dr Rowan'; profile.staff[2].name = 'Dr Ellis'; profile.staff[3].name = 'Dr Moss';
    const snapshot = blankSnapshot(ids);
    const rowanFirst = direct('requester', '2026-11-03', 'rowan', '2026-11-10');
    const ellisSecond = direct('requester', '2026-11-05', 'ellis', '2026-11-12');
    ellisSecond.chains[0].links[1].staffId = 'rowan';
    ellisSecond.chains[0].links[1].gives = unit('rowan', '2026-11-10', 'Different cover');
    const result = checkSwapsTogether(profile, snapshot, stage2Settings(), { requesterId: 'requester', leaveDates: [], leaveType: 'annual', plans: [rowanFirst, ellisSecond] });
    expect(result.verdict).toBe("Can't do all of these");
    expect(result.conflicts[0]).toContain('Dr Rowan');
    expect(result.strain).toEqual([]);
    expect(result.alerts).toEqual([]);
  });

  it('marks a rest alert that appears only when two individually safe plans are combined', () => {
    const ids = ['requester', 'rowan', 'ellis'];
    const profile = stage2Profile(ids, ['Long cover']);
    profile.staff[0].name = 'Dr Vale'; profile.staff[1].name = 'Dr Rowan'; profile.staff[2].name = 'Dr Ellis';
    profile.rules = [{ id: 'rest', name: 'Minimum rest', type: 'minRest', hard: true, hours: 12 }];
    const snapshot = blankSnapshot(ids);
    work(snapshot, 'requester', '2026-11-03', 'longDay', 'Long cover');
    work(snapshot, 'requester', '2026-11-05', 'longDay', 'Long cover');
    work(snapshot, 'rowan', '2026-11-17', 'longDay', 'Long cover');
    off(snapshot, 'rowan', '2026-11-24');
    work(snapshot, 'requester', '2026-11-24', 'longDay', 'Long cover');
    work(snapshot, 'ellis', '2026-11-18', 'longDay', 'Long cover');
    const first = direct('requester', '2026-11-03', 'rowan', '2026-11-17');
    const second = direct('requester', '2026-11-05', 'ellis', '2026-11-18');
    const result = checkSwapsTogether(profile, snapshot, stage2Settings({ minDoctors: [0, 0, 0, 0, 0, 0, 0] }), {
      requesterId: 'requester', leaveDates: ['2026-11-03', '2026-11-05'], leaveType: 'annual', plans: [first, second],
    });
    expect(result.verdict).toBe('Work together, with alerts');
    expect(result.alerts.some(line => line.startsWith('Only together:'))).toBe(true);
  });

  it('finds a two-step option when the colleague is ruled out only for their own long day', () => {
    const ids = ['requester', 'rowan', 'ellis'];
    const profile = stage2Profile(ids, ['Long cover']);
    profile.staff[0].name = 'Dr Vale';
    profile.staff[1].name = 'Dr Rowan';
    profile.staff[2].name = 'Dr Ellis';
    const snapshot = blankSnapshot(ids);
    work(snapshot, 'requester', '2026-11-10', 'longDay', 'Long cover');
    work(snapshot, 'rowan', '2026-11-10', 'longDay', 'Long cover');
    off(snapshot, 'requester', '2026-11-17');
    work(snapshot, 'rowan', '2026-11-17', 'longDay', 'Long cover');
    off(snapshot, 'rowan', '2026-11-24');
    work(snapshot, 'requester', '2026-11-24', 'longDay', 'Long cover');
    off(snapshot, 'ellis', '2026-11-10');
    work(snapshot, 'ellis', '2026-12-01', 'longDay', 'Long cover');
    off(snapshot, 'requester', '2026-12-01');
    const result = findSwaps(profile, snapshot, stage2Settings({ maxChain: 2, minDoctors: [0, 0, 0, 0, 0, 0, 0] }), stage2Request('requester', ['2026-11-10'], { includeTwoStepPlans: true, deadlineMs: 5000 }));
    expect(result.twoStepPlans?.length).toBeGreaterThan(0);
    expect(result.twoStepPlans?.[0].twoStep).toBe(true);
    // The requester is on leave that day, so a third colleague covers Rowan's long day and is paid back.
    expect(result.twoStepPlans?.[0].movedShifts).toContainEqual(expect.objectContaining({ fromStaffId: 'rowan', toStaffId: 'ellis', date: '2026-11-10' }));
    expect(result.twoStepPlans?.[0].movedShifts).not.toContainEqual(expect.objectContaining({ toStaffId: 'requester', date: '2026-11-10' }));
    expect(result.ruledOut.some(item => item.staffId === 'rowan' && item.unit.dates.includes('2026-11-10'))).toBe(false);
    const strain = swapStrainLines(profile, snapshot, result.twoStepPlans![0]!).lines;
    expect(strain.length).toBeGreaterThan(0);
    const twoStepResult = { ...result, clashes: [unit('requester', '2026-11-10')], sortByHand: [], requestAsLeave: [], extraShiftsToHandBack: [] };
    const page = renderToStaticMarkup(<Results result={twoStepResult} staff={profile.staff} requesterId="requester" snapshot={snapshot} settings={stage2Settings({ maxChain: 2, minDoctors: [0, 0, 0, 0, 0, 0, 0] })} profile={profile} leaveDates={['2026-11-10']} decline={() => undefined} findLongDay={() => undefined} loadMore={() => undefined} loading={false} go={() => undefined} hasChosenPeople={false} changeAnswers={() => undefined} />);
    expect(page.match(/class="strain-line"/g)?.length).toBeGreaterThan(0);
    const shared = shareText(makeShareContent({ plans: [], twoStepPlans: result.twoStepPlans, filter: 'all', requesterId: 'requester', requesterName: 'Dr Vale', nameFor: id => profile.staff.find(person => person.id === id)!.name, covered: [unit('requester', '2026-11-10')], existingShortages: [], limit: 'all', strain: { profile, snapshot, bankHolidays: [] } }));
    const scoreLine = swapStrainScore(profile, snapshot, result.twoStepPlans![0]!, [], 'requester').line;
    expect(shared).toContain(scoreLine);
  });

  it('uses a third colleague and a requester pay-back when the requester cannot cover the first shift', () => {
    const ids = ['requester', 'rowan', 'ellis'];
    const profile = stage2Profile(ids, ['Long cover', 'Requester cover', 'Alt cover']);
    profile.staff[0].name = 'Dr Vale'; profile.staff[1].name = 'Dr Rowan'; profile.staff[2].name = 'Dr Ellis';
    profile.rules = [{ id: 'no-long-cover', name: 'No long cover for requester', type: 'forbid', hard: true, who: { staffIds: ['requester'] }, work: { roleIds: ['role-Long cover'] }, days: { dates: ['2026-11-10'] } }];
    const snapshot = blankSnapshot(ids);
    work(snapshot, 'requester', '2026-11-10', 'longDay', 'Requester cover');
    work(snapshot, 'rowan', '2026-11-10', 'longDay', 'Long cover');
    off(snapshot, 'requester', '2026-11-17');
    work(snapshot, 'rowan', '2026-11-17', 'longDay', 'Requester cover');
    off(snapshot, 'ellis', '2026-11-10');
    off(snapshot, 'requester', '2026-11-24');
    work(snapshot, 'ellis', '2026-11-24', 'longDay', 'Alt cover');
    off(snapshot, 'rowan', '2026-12-01');
    work(snapshot, 'requester', '2026-12-01', 'longDay', 'Alt cover');
    const result = findSwaps(profile, snapshot, stage2Settings({ maxChain: 2, minDoctors: [0, 0, 0, 0, 0, 0, 0] }), stage2Request('requester', ['2026-11-10'], { includeTwoStepPlans: true, deadlineMs: 5000 }));
    expect(result.twoStepPlans?.[0].movedShifts).toContainEqual(expect.objectContaining({ fromStaffId: 'rowan', toStaffId: 'ellis', date: '2026-11-10' }));
    expect(result.twoStepPlans?.[0].payBackShifts).toContainEqual(expect.objectContaining({ fromStaffId: 'ellis', toStaffId: 'requester', date: '2026-11-24' }));
  });

  it('does not offer a two-step plan when the working colleague also has leave recorded', () => {
    const ids = ['requester', 'rowan'];
    const profile = stage2Profile(ids, ['Long cover']);
    const snapshot = blankSnapshot(ids);
    work(snapshot, 'requester', '2026-11-10', 'longDay', 'Long cover');
    work(snapshot, 'rowan', '2026-11-10', 'longDay', 'Long cover');
    off(snapshot, 'requester', '2026-11-17');
    work(snapshot, 'rowan', '2026-11-17', 'longDay', 'Long cover');
    snapshot.unavailability = [{ staffId: 'rowan', date: '2026-11-10', kind: 'leave', reason: 'Leave' }];
    const result = findSwaps(profile, snapshot, stage2Settings({ maxChain: 2, minDoctors: [0, 0, 0, 0, 0, 0, 0] }), stage2Request('requester', ['2026-11-10'], { includeTwoStepPlans: true, deadlineMs: 5000 }));
    expect(result.twoStepPlans ?? []).toEqual([]);
  });

  it('uses requester leave wording and a study leave heading on option details', () => {
    expect(SAME_DAY_EXPLANATION).toBe('Same-day swap: they work your long day, leaving one day job without a doctor; you request it as leave, or the coordinator releases it');
    const ids = ['requester', 'rowan'];
    const profile = stage2Profile(ids, ['Long cover']);
    profile.staff[0].name = 'Dr Vale'; profile.staff[1].name = 'Dr Moss';
    const snapshot = blankSnapshot(ids);
    snapshot.importedAt['2026-11-02'] = '2026-11-02T00:00:00Z';
    work(snapshot, 'requester', '2026-11-03', 'longDay', 'Long cover');
    work(snapshot, 'rowan', '2026-11-03', 'longDay', 'Long cover');
    const sameDay = direct('requester', '2026-11-03', 'rowan', '2026-11-03');
    sameDay.chains[0].sameDay = { doctors: 4, minimum: 3 };
    sameDay.leaveRequests = [{ date: '2026-11-03', activity: 'Long cover' }];
    expect(optionNotes(sameDay, 'requester', id => id)).toContain('Tue 3 Nov: 4 doctors at work (minimum 3)');
    expect(optionStaffing(sameDay, snapshot, stage2Settings({ minDoctors: [0, 3, 0, 0, 0, 0, 0] }), 'requester', ['2026-11-03']).map(staffingLine).some(line => line.startsWith('Tue 3 Nov:') && line.includes('(minimum 3)'))).toBe(true);
    const html = renderToStaticMarkup(<SwapOptionDetail plan={sameDay} index={0} staff={profile.staff} requesterId="requester" snapshot={snapshot} settings={stage2Settings()} profile={profile} leaveDates={['2026-11-03']} leaveType="study" decline={() => undefined} findLongDay={() => undefined} />);
    expect(html).toContain('Request as study leave');
    expect(html).toContain(SAME_DAY_EXPLANATION);
  });

  it('shows add, check and remove controls and retains a narrow-screen layout', () => {
    const ids = ['requester', 'rowan'];
    const profile = stage2Profile(ids, ['Long cover']);
    profile.staff[0].name = 'Dr Vale'; profile.staff[1].name = 'Dr Rowan';
    const snapshot = blankSnapshot(ids);
    work(snapshot, 'requester', '2026-11-03', 'longDay', 'Long cover');
    work(snapshot, 'rowan', '2026-11-10', 'longDay', 'Long cover');
    const plan = direct('requester', '2026-11-03', 'rowan', '2026-11-10');
    const result = {
      clashes: [unit('requester', '2026-11-03')], sortByHand: [], requestAsLeave: [], extraShiftsToHandBack: [],
      plans: [plan], ruledOut: [], leaveWarnings: [], existingShortages: [], noRulesWarning: false, truncated: false,
    };
    const html = renderToStaticMarkup(<Results result={result} staff={profile.staff} requesterId="requester" snapshot={snapshot} settings={stage2Settings({ minDoctors: [0, 0, 0, 0, 0, 0, 0] })} profile={profile} leaveDates={['2026-11-03']} decline={() => undefined} findLongDay={() => undefined} onAddToCheck={() => undefined} checkedIds={['Mon 3 Nov · option 1', 'Wed 5 Nov · option 2']} onRemoveFromCheck={() => undefined} runTogetherCheck={() => undefined} loadMore={() => undefined} loading={false} go={() => undefined} hasChosenPeople={false} changeAnswers={() => undefined} />);
    expect(html).toContain('Add to check');
    expect(html).toContain('Check together');
    expect(html).toContain('Remove');
    expect(readFileSync('src/app/styles.css', 'utf8')).toContain('@media (max-width: 760px)');
  });
});
