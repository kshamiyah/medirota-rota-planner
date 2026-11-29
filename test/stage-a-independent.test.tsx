/**
 * Independent Stage A checks for the shared swap engine and Find swaps page.
 * Decisions 7 and 8 (and page rendering). Made-up names and places only.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { addDays } from '../src/engine/calendar';
import { findSwaps, type RotaSnapshot } from '../src/engine/swaps';
import { requesterMoves, moveLabel, SAME_DAY_EXPLANATION } from '../src/app/swapResultsView';
import { displayRuledOutReason } from '../src/app/swapsView';
import { Results } from '../src/app/pages/FindSwaps';
import { blankSnapshot, off, stage2Profile, stage2Request, stage2Settings, work } from './swaps-stage2-helpers';

function block(snapshot: RotaSnapshot, staffId: string, start: string) {
  work(snapshot, staffId, start, 'night', 'Willow nights');
  work(snapshot, staffId, addDays(start, 1), 'night', 'Willow nights');
}

/** Night block for the requester; cover has shifts on the two rest days after it. */
function restDayFixture(kind: 'dayJob' | 'longDay' | 'night') {
  const ids = ['rowan', 'ellis'];
  const snapshot = blankSnapshot(ids);
  const nightsStart = '2026-11-10'; // Mon–Tue nights; rest Wed–Thu
  const restA = '2026-11-12';
  const restB = '2026-11-13';
  const returnNights = '2026-11-24';
  block(snapshot, 'rowan', nightsStart);
  block(snapshot, 'ellis', returnNights);
  off(snapshot, 'ellis', nightsStart);
  off(snapshot, 'ellis', addDays(nightsStart, 1));
  off(snapshot, 'rowan', returnNights);
  off(snapshot, 'rowan', addDays(returnNights, 1));
  const activity = kind === 'dayJob' ? 'Float clinic' : kind === 'longDay' ? 'Harbour ward' : 'Willow nights';
  work(snapshot, 'ellis', restA, kind, activity);
  if (kind === 'night') work(snapshot, 'ellis', restB, 'night', activity);
  else work(snapshot, 'ellis', restB, kind, activity);
  // Requester free on those rest days so the only block is can't-work, not their own shift.
  off(snapshot, 'rowan', restA);
  off(snapshot, 'rowan', restB);
  const profile = stage2Profile(ids, ['Willow nights', 'Float clinic', 'Harbour ward']);
  profile.staff[0].name = 'Dr Rowan';
  profile.staff[1].name = 'Dr Ellis';
  const request = stage2Request('rowan', [nightsStart], {
    cantWorkDates: [restA, restB],
  });
  return { snapshot, profile, request, restA, restB, activity, kind };
}

describe('Stage A independent: day job on cannot-work rest day (decision 7)', () => {
  it('keeps a day job handed over on a cannot-work rest day as a leave request', () => {
    const fixture = restDayFixture('dayJob');
    const result = findSwaps(fixture.profile, fixture.snapshot, stage2Settings({ maxChain: 2 }), fixture.request);
    const plan = result.plans.find(item => item.movedShifts?.some(move => move.date === fixture.restA));
    expect(plan).toBeDefined();
    expect(plan!.leaveRequests).toEqual(expect.arrayContaining([
      { date: fixture.restA, activity: 'Float clinic' },
      { date: fixture.restB, activity: 'Float clinic' },
    ]));
    const take = requesterMoves(plan!, 'rowan', fixture.profile, fixture.snapshot).take;
    for (const date of [fixture.restA, fixture.restB]) {
      const move = take.find(item => item.dates[0] === date);
      expect(move?.asLeave).toBe(true);
      expect(moveLabel(move!)).toContain('(take as annual leave)');
    }
  });

  it('still rules out a long day on a cannot-work rest day', () => {
    const fixture = restDayFixture('longDay');
    const result = findSwaps(fixture.profile, fixture.snapshot, stage2Settings({ maxChain: 2 }), fixture.request);
    expect(result.plans.every(plan => !(plan.movedShifts ?? []).some(move =>
      move.toStaffId === 'rowan' && move.date === fixture.restA && move.kind === 'longDay'))).toBe(true);
    // No surviving plan that passes the mandatory rest-day long day to the requester as leave.
    expect(result.plans.every(plan => !(plan.leaveRequests ?? []).some(item => item.date === fixture.restA))).toBe(true);
  });

  it('still rules out a night on a cannot-work rest day', () => {
    const fixture = restDayFixture('night');
    const result = findSwaps(fixture.profile, fixture.snapshot, stage2Settings({ maxChain: 2 }), fixture.request);
    expect(result.plans.every(plan => !(plan.movedShifts ?? []).some(move =>
      move.toStaffId === 'rowan' && [fixture.restA, fixture.restB].includes(move.date)))).toBe(true);
  });
});

describe('Stage A independent: not on the rota then (decision 8)', () => {
  it('blank day inside an imported week is counted, not named, on the Results page', () => {
    const ids = ['rowan', 'ellis', 'hart', 'moss'];
    const snapshot = blankSnapshot(ids);
    work(snapshot, 'rowan', '2026-11-10', 'longDay', 'Harbour ward');
    off(snapshot, 'ellis', '2026-11-10');
    // hart and moss stay blank inside the imported week
    work(snapshot, 'ellis', '2026-11-17', 'longDay', 'Harbour ward');
    off(snapshot, 'rowan', '2026-11-17');
    const profile = stage2Profile(ids, ['Harbour ward']);
    profile.staff.forEach((person, index) => {
      person.name = ['Dr Rowan', 'Dr Ellis', 'Dr Hart', 'Dr Moss'][index];
    });
    const result = findSwaps(profile, snapshot, stage2Settings({ maxChain: 2 }), stage2Request('rowan', ['2026-11-10']));
    expect(result.ruledOut.filter(row => row.reason.startsWith('Not on the rota then on ')).map(row => row.staffId).sort())
      .toEqual(['hart', 'moss']);

    // Missing day object (not a blank cell) keeps "Their week isn't imported" with the name shown.
    const missing = structuredClone(snapshot);
    delete missing.days.hart['2026-11-10'];
    const missingResult = findSwaps(profile, missing, stage2Settings({ maxChain: 2 }), stage2Request('rowan', ['2026-11-10']));
    expect(missingResult.ruledOut.find(row => row.staffId === 'hart')).toMatchObject({
      reason: "Their week isn't imported on 2026-11-10",
    });
    expect(missingResult.ruledOut.find(row => row.staffId === 'moss')?.reason).toBe('Not on the rota then on 2026-11-10');
    expect(displayRuledOutReason("Their week isn't imported")).toBe("Their week isn't imported");

    const html = renderToStaticMarkup(
      <Results
        result={result}
        staff={profile.staff}
        requesterId="rowan"
        snapshot={snapshot}
        settings={stage2Settings({ maxChain: 2 })}
        profile={profile}
        leaveDates={['2026-11-10']}
        decline={() => undefined}
        findLongDay={() => undefined}
        loadMore={() => undefined}
        loading={false}
        go={() => undefined}
        hasChosenPeople={false}
        changeAnswers={() => undefined}
      />,
    );
    expect(html).toMatch(/Dr Hart[\s\S]*Not on the rota on Tue 10 Nov/);
    expect(html).toMatch(/Dr Moss[\s\S]*Not on the rota on Tue 10 Nov/);

    const missingHtml = renderToStaticMarkup(
      <Results
        result={missingResult}
        staff={profile.staff}
        requesterId="rowan"
        snapshot={missing}
        settings={stage2Settings({ maxChain: 2 })}
        profile={profile}
        leaveDates={['2026-11-10']}
        decline={() => undefined}
        findLongDay={() => undefined}
        loadMore={() => undefined}
        loading={false}
        go={() => undefined}
        hasChosenPeople={false}
        changeAnswers={() => undefined}
      />,
    );
    expect(missingHtml).not.toContain('person not on the rota then');
    expect(missingHtml).toMatch(/Their week isn(?:'|&#x27;)t imported on Tue 10 Nov/);
    expect(missingHtml).toContain('Dr Hart');
  });
});

describe('Stage A independent: same-day note still begins Same-day swap:', () => {
  it('keeps the required prefix', () => {
    expect(SAME_DAY_EXPLANATION.startsWith('Same-day swap:')).toBe(true);
  });
});

describe('Stage A independent: page marks cannot-work day-job take as leave', () => {
  it('moveLabel marks the leave-request rest day', () => {
    const fixture = restDayFixture('dayJob');
    const plan = findSwaps(fixture.profile, fixture.snapshot, stage2Settings({ maxChain: 2 }), fixture.request)
      .plans.find(item => (item.leaveRequests ?? []).some(row => row.date === fixture.restA));
    expect(plan).toBeDefined();
    const move = requesterMoves(plan!, 'rowan', fixture.profile, fixture.snapshot).take
      .find(item => item.dates[0] === fixture.restA)!;
    expect(move.asLeave).toBe(true);
    expect(moveLabel(move)).toMatch(/\(take as annual leave\)$/);
  });
});
