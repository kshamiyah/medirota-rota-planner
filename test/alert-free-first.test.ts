import { expect, it } from 'vitest';
import type { SwapPlan } from '../src/engine/swaps';
import { completePlansFirst } from '../src/app/swapsView';
import { optionRows } from '../src/app/swapResultsView';

const plan = (id: string, alerts: boolean, partial = false) => ({
  chains: [{ links: [{ staffId: id, gives: { kind: 'longDay', staffId: id, activity: `Willow ${id}`, dates: ['2026-12-01'], dayType: 'weekday', hours: 12.5 } }] }],
  remaining: partial ? [{ kind: 'longDay', staffId: 'rowan', activity: 'Willow', dates: ['2026-12-02'], dayType: 'weekday', hours: 12.5 }] : [],
  warnings: [], people: 1,
  ...(alerts ? { alerts: [{ staffId: id, date: '2026-12-01', message: 'Would exceed 72 hours in 7 days' }] } : {}),
}) as unknown as SwapPlan;

it('puts complete options first, then options with no alerts, keeping the engine order otherwise (owner, 21 November)', () => {
  const plans = [plan('a', true), plan('b', false, true), plan('c', false), plan('d', true, true), plan('e', true), plan('f', false)];
  const ids = (list: SwapPlan[]) => list.map(item => item.chains[0].links[0].staffId);
  expect(ids(completePlansFirst(plans))).toEqual(['c', 'f', 'a', 'e', 'b', 'd']);
  expect(optionRows(plans).map(row => [row.number, row.plan.chains[0].links[0].staffId])).toEqual([[1, 'c'], [2, 'f'], [3, 'a'], [4, 'e'], [5, 'b'], [6, 'd']]);
});
