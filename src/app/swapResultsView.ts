import { addDays, dateRange, shiftHours, weekday } from '../engine/calendar';
import { isCountedWork, snapshotAssignments, type RotaSnapshot, type SwapPlan, type SwapResult, type SwapSettings, type SwapUnit } from '../engine/swaps';
import type { ISODate, Profile, Staff } from '../engine/types';
import { swapStrainScore } from '../engine/strain';
import { rotaShortCode } from './components/SwapDateCalendar';
import { appendSwapPlans, chainSentences, completePlansFirst, partialCoverageTitle, planChainSize, planIdentity, planMatchesFilter, planMatchesHides, type SwapPlanFilter, type SwapResultHides } from './swapsView';

export const SAME_DAY_EXPLANATION = 'Same-day swap: they work your long day, leaving one day job without a doctor; you request it as leave, or the coordinator releases it';
export const PAY_EXPLANATION = 'Weekday and weekend shifts exchanged: check any effect on pay';
export const shortDate = (date: ISODate): string => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(',', '');
export function naturalJoin(values: string[]): string { return values.length < 3 ? values.join(' and ') : `${values.slice(0, -1).join(', ')} and ${values.at(-1)}`; }
function compactDates(values: ISODate[], dateFor: (date: ISODate) => string): string {
  const dates = [...new Set(values)].sort();
  const labels = dates.map(dateFor);
  const compact = (label: string, withMonth = false) => {
    const match = /^(\w+) (\d+) (\w+)(?: (\d{4}))?$/.exec(label);
    return match ? `${match[1]} ${match[2]}${withMonth ? ` ${match[3]}${match[4] ? ` ${match[4]}` : ''}` : ''}` : label;
  };
  const period = (label: string) => /\b(\w+)(?: (\d{4}))?$/.exec(label)?.slice(1).join(' ');
  if (dates.length > 1 && dates.every((date, index) => index === 0 || addDays(dates[index - 1]!, 1) === date)) {
    const first = labels[0]!, last = labels.at(-1)!;
    const samePeriod = period(first) === period(last);
    return samePeriod ? `${compact(first)} to ${compact(last, true)}` : `${first} to ${last}`;
  }
  if (labels.length > 1 && labels.every(label => period(label) === period(labels[0]!))) {
    return `${labels.slice(0, -1).map(label => compact(label)).join(', ')} and ${labels.at(-1)}`;
  }
  return naturalJoin(labels);
}
function listedDates(values: ISODate[], dateFor: (date: ISODate) => string): string {
  const dates = [...new Set(values)].sort();
  const labels = dates.map(dateFor);
  if (labels.length < 2) return labels[0] ?? '';
  const period = (label: string) => /\b(\w+)(?: (\d{4}))?$/.exec(label)?.slice(1).join(' ');
  if (labels.every(label => period(label) === period(labels[0]!))) {
    return `${labels.slice(0, -1).map(label => label.replace(/ (\w+)(?: \d{4})?$/, '')).join(', ')} and ${labels.at(-1)}`;
  }
  return naturalJoin(labels);
}
export function resultDateLabel(dates: ISODate[]): string {
  const sorted = [...new Set(dates)].sort();
  return naturalJoin(sorted.map((date, index) => index < sorted.length - 1 && date.slice(0, 7) === sorted.at(-1)!.slice(0, 7) ? shortDate(date).replace(/ \w+$/, '') : shortDate(date)));
}
export function optionContacts(plan: SwapPlan, requesterId: string): string[] {
  return [...new Set([...plan.chains.flatMap(chain => chain.links.map(link => link.staffId)), ...(plan.movedShifts?.flatMap(move => [move.fromStaffId, move.toStaffId]) ?? []), ...(plan.payBackShifts?.flatMap(move => [move.fromStaffId, move.toStaffId]) ?? [])])].filter(id => id !== requesterId);
}
export function optionKind(plan: SwapPlan): string {
  if (plan.twoStep) return 'Two steps';
  return plan.chains.some(chain => chain.sameDay) ? 'Same-day swap' : planChainSize(plan) === 2 ? 'Straight swap' : planChainSize(plan) === 3 ? 'Three-way' : 'Four-way';
}
export function optionBadge(plan: SwapPlan, noRulesWarning = false): string {
  if (plan.remaining.length) {
    const remainingDates = [...new Set(plan.remaining.flatMap(unit => unit.dates))].sort();
    return remainingDates.length ? `${shortDate(remainingDates[0]!)} still needs cover` : 'Still needs cover';
  }
  const alertCount = new Set((plan.alerts ?? []).map(alert => JSON.stringify([alert.staffId, alert.date, alert.message, alert.suggestion]))).size;
  const staffingCount = new Set(plan.warnings.map(warning => `${warning.date}|${warning.doctors}|${warning.minimum}`)).size;
  const count = alertCount + staffingCount;
  return count ? `${count} ${count === 1 ? 'alert' : 'alerts'}` : noRulesWarning ? 'Not checked' : 'No alerts';
}
/** Everyone's moves, including the person working each same-day long day. */
export function optionChainSentences(plan: SwapPlan, staff: Staff[], requesterId: string, leaveType: 'annual' | 'study' = 'annual'): string[] {
  const name = (id: string) => staff.find(person => person.id === id)?.name ?? 'Unknown doctor';
  return plan.chains.flatMap(chain => chain.sameDay
    ? [`${name(chain.links[1].staffId)} works your long day on ${resultDateLabel(chain.links[0].gives.dates)}; you take their ${chain.links[1].gives.activity} as ${leaveType} leave.`]
    : chainSentences(chain, staff, requesterId));
}
export function ownLeaveText(plan: SwapPlan): string | undefined {
  return plan.usesOwnLeave?.length ? `Uses your leave on ${naturalJoin(plan.usesOwnLeave.map(shortDate))}: you'd need to cancel it in MediRota` : undefined;
}
export function sameDayStaffingNotes(plan: SwapPlan, dateFor: (date: ISODate) => string = shortDate): string[] {
  return plan.chains.filter(chain => chain.sameDay && chain.sameDay.minimum > 0).map(chain => {
    const { doctors, minimum } = chain.sameDay!;
    return `${dateFor(chain.links[0].gives.dates[0])}: ${doctors} doctors at work (minimum ${minimum})${doctors < minimum ? ', below minimum' : ''}`;
  });
}
export function differentShiftLengths(plan: SwapPlan, requesterId: string): string | undefined {
  const differences = plan.chains.flatMap(chain => {
    const index = chain.links.findIndex(link => link.staffId === requesterId);
    if (index < 0) return [];
    const give = chain.links[index].gives, take = chain.links[(index + chain.links.length - 1) % chain.links.length].gives;
    return Math.abs(give.hours - take.hours) > 0.001 ? [`${take.hours} h for your ${give.hours} h`] : [];
  });
  if (differences.length) return `Different shift lengths: ${[...new Set(differences)].join('; ')}`;
  const withinChain = plan.chains.flatMap(chain => {
    const hours = [...new Set(chain.links.map(link => link.gives.hours))].sort((a, b) => a - b);
    return hours.length > 1 && hours.at(-1)! - hours[0] > 0.001 ? [`${naturalJoin(hours.map(value => `${value} h`))} exchanged within a chain`] : [];
  });
  return withinChain.length ? `Different shift lengths: ${[...new Set(withinChain)].join('; ')}` : undefined;
}
export function optionSummary(plan: SwapPlan, requesterId: string): string {
  const dates = [...new Set((plan.cleared ?? []).flatMap(unit => unit.dates))];
  // Design B list rows use "Fri only", not the longer "Covers Fri only" title used elsewhere.
  const partial = partialCoverageTitle(plan, requesterId);
  const coverage = partial ? partial.replace(/^Covers /, '') : dates.length === 2 ? 'both days' : dates.length > 2 ? `all ${dates.length} days` : 'the day';
  return [optionKind(plan), coverage, ...(plan.chains.some(chain => chain.sameDay) ? ['day job as leave'] : []), ...(differentShiftLengths(plan, requesterId) ? ['different shift lengths'] : []), ...(plan.payBackShifts?.length ? ['includes long-day pay-back'] : []), ownLeaveText(plan)].filter(Boolean).join(' · ');
}

/** The plain card headline shared by the page, share text and chat, for example
 * "Dr Ellis covers you. You give back Dr Ellis's long day on Mon 25 Jan. Request Mon 30 Nov as leave." */
export function optionHeadline(plan: SwapPlan, requesterId: string, nameFor: (id: string) => string, dateFor: (date: ISODate) => string = shortDate): string {
  const whose = (id: string) => id === requesterId ? 'your' : `${nameFor(id)}'s`;
  const dates = (values: ISODate[]) => compactDates(values, dateFor);
  const shift = (kind: SwapUnit['kind'] | 'dayJob', on: ISODate[]) => `${kind === 'nightBlock' ? (on.length > 1 ? 'nights' : 'night') : kind === 'longDay' ? (on.length > 1 ? 'long days' : 'long day') : (on.length > 1 ? 'day jobs' : 'day job')} ${on.length === 1 ? 'on ' : ''}${dates(on)}`;
  const coverers: string[] = [];
  const handOns: string[] = [];
  const coverDetails = new Map<string, { kind: SwapUnit['kind']; dates: ISODate[] }[]>();
  const takes: { owner: string; kind: SwapUnit['kind'] | 'dayJob'; dates: ISODate[] }[] = [];
  const handed: { to: string; kind: SwapUnit['kind'] | 'dayJob'; dates: ISODate[] }[] = [];
  for (const chain of plan.chains) {
    const index = chain.links.findIndex(link => link.staffId === requesterId);
    if (index < 0) continue;
    const size = chain.links.length;
    const coverer = chain.links[(index + 1) % size].staffId;
    if (!coverers.includes(coverer)) coverers.push(coverer);
    const coveredKinds = coverDetails.get(coverer) ?? [];
    const kind = chain.links[index].gives.kind;
    const covered = coveredKinds.find(item => item.kind === kind) ?? coveredKinds[coveredKinds.push({ kind, dates: [] }) - 1]!;
    covered.dates.push(...chain.links[index].gives.dates);
    coverDetails.set(coverer, coveredKinds);
    for (let step = 1; step < size - 1; step++) {
      const from = chain.links[(index + step) % size].staffId, to = chain.links[(index + step + 1) % size].staffId;
      const unit = chain.links[(index + step) % size].gives;
      const sortedDates = [...new Set(unit.dates)].sort();
      const isRange = sortedDates.length > 1 && sortedDates.every((date, index) => index === 0 || addDays(sortedDates[index - 1]!, 1) === date);
      const line = `${nameFor(to)} covers ${nameFor(from)} on ${isRange ? `${dateFor(sortedDates[0]!)} to ${dateFor(sortedDates.at(-1)!)}` : compactDates(unit.dates, dateFor)}`;
      if (!handOns.includes(line)) handOns.push(line);
    }
    if (!chain.sameDay) {
      const back = chain.links[(index + size - 1) % size];
      takes.push({ owner: back.staffId, kind: back.gives.kind, dates: back.gives.dates });
    }
  }
  const leaveDates = new Set((plan.leaveRequests ?? []).map(item => item.date));
  const moved = [...(plan.movedShifts ?? [])];
  for (const step of plan.firstStep ?? []) if (!moved.some(move => move.fromStaffId === step.fromStaffId && move.toStaffId === step.toStaffId && move.date === step.date && move.kind === step.kind)) moved.push(step);
  for (const move of moved) {
    if (move.toStaffId === requesterId && !leaveDates.has(move.date)) takes.push({ owner: move.fromStaffId, kind: move.kind, dates: [move.date] });
    if (move.fromStaffId === requesterId) handed.push({ to: move.toStaffId, kind: move.kind, dates: [move.date] });
  }
  for (const move of plan.payBackShifts ?? []) {
    if (move.toStaffId === requesterId) takes.push({ owner: move.fromStaffId, kind: 'longDay', dates: [move.date] });
    if (move.fromStaffId === requesterId) handed.push({ to: move.toStaffId, kind: 'longDay', dates: [move.date] });
  }
  const groupMoves = <T extends { kind: SwapUnit['kind'] | 'dayJob'; dates: ISODate[] }>(items: T[], owner: (item: T) => string) => {
    const grouped = new Map<string, { item: T; dates: ISODate[] }>();
    for (const item of items) {
      const key = `${owner(item)}|${item.kind}`;
      const group = grouped.get(key) ?? { item, dates: [] };
      group.dates.push(...item.dates);
      grouped.set(key, group);
    }
    return [...grouped.values()].map(({ item, dates }) => ({ ...item, dates: [...new Set(dates)].sort() }));
  };
  const groupedTakes = groupMoves(takes, item => item.owner);
  const groupedHanded = groupMoves(handed, item => item.to);
  const requestedTakes = groupMoves(moved.filter(move => move.toStaffId === requesterId && leaveDates.has(move.date)).map(move => ({
    from: move.fromStaffId, to: move.toStaffId, kind: move.kind, dates: [move.date],
  })), item => item.from);
  const sentences: string[] = [];
  const partial = partialCoverageTitle(plan, requesterId);
  const coveredDates = (id: string) => [...new Set(coverDetails.get(id)!.flatMap(detail => detail.dates))].sort();
  const coverageClauses = coverers.map(id => {
    const details = coverDetails.get(id)!;
    return coveredDates(id).length > 1 || coverers.length > 1
      ? `${nameFor(id)} covers your ${naturalJoin(details.map(detail => shift(detail.kind, [...new Set(detail.dates)].sort())))}` : `${nameFor(id)} covers you`;
  });
  const partialLabel = coverers.length === 1 && coveredDates(coverers[0]!).length === 1 ? partial : undefined;
  const coverageLines = [...coverageClauses, ...handOns];
  if (coverers.length) sentences.push(`${coverageLines.join(', ')}${partialLabel ? ` (${partialLabel.replace(/^Covers /, '')})` : ''}.`);
  if (groupedTakes.length) sentences.push(`You give back ${naturalJoin(groupedTakes.map(item => `${whose(item.owner)} ${shift(item.kind, item.dates)}`))}.`);
  for (const item of groupedHanded) sentences.push(`${nameFor(item.to)} also takes your ${shift(item.kind, item.dates)}.`);
  for (const item of requestedTakes) sentences.push(`You take ${whose(item.from)} ${shift(item.kind, item.dates)} and request ${item.dates.length > 1 ? 'them' : 'it'} as leave.`);
  const unpairedLeaveDates = [...leaveDates].filter(date => !requestedTakes.some(item => item.dates.includes(date))).sort();
  if (unpairedLeaveDates.length) sentences.push(`Request ${naturalJoin(unpairedLeaveDates.map(dateFor))} as leave.`);
  const ownLeave = ownLeaveText(plan);
  if (ownLeave) sentences.push(`${ownLeave}.`);
  const full = sentences.join(' ');
  if (full.trim().split(/\s+/).length > 25 && coverers.length) {
    const stepHandOns = [...handOns];
    for (const move of plan.firstStep ?? []) {
      if (move.toStaffId === requesterId) continue;
      const fromName = move.fromStaffId === requesterId ? 'you' : nameFor(move.fromStaffId);
      const line = `${nameFor(move.toStaffId)} covers ${fromName} on ${dateFor(move.date)}`;
      if (!stepHandOns.includes(line)) stepHandOns.push(line);
    }
    const mainItem = groupedTakes[0] ?? groupedHanded[0];
    // A returned night block is named whole, so its later nights are not "more shifts".
    const mainDates = mainItem?.dates ?? [];
    const datedCoverageClauses = coverageClauses.map((clause, index) => {
      if (handOns.length === 0 && stepHandOns.length === 0 && !plan.chains.some(chain => chain.links.length > 2)) return clause;
      const firstDate = coveredDates(coverers[index]!)[0];
      const compactDate = dateFor(firstDate!).replace(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) /, '');
      return clause.includes(dateFor(firstDate!)) ? clause : `${clause} ${compactDate}`;
    });
    const conciseSteps = stepHandOns;
    const coverage = `${[...datedCoverageClauses, ...conciseSteps.filter(line => !coverageClauses.some(clause => line.startsWith(clause)))].join('; ')}${partialLabel ? ` (${partialLabel.replace(/^Covers /, '')})` : ''}`;
    let returnText = '';
    if (groupedTakes[0]) {
      const item = groupedTakes[0];
      returnText = `You give back ${whose(item.owner)} ${shift(item.kind, mainDates).replace(' on ', ' ')}`;
    } else if (groupedHanded[0]) {
      const item = groupedHanded[0];
      returnText = `${nameFor(item.to)} also takes your ${shift(item.kind, mainDates).replace(' on ', ' ')}`;
    }
    returnText = returnText.replace(/^You give back /, 'Return ');
    let details = returnText ? `${coverage}. ${returnText}` : coverage;
    if (details.trim().split(/\s+/).length > 25 && stepHandOns.length) {
      const conciseCoverage = [...coverageClauses, ...stepHandOns].join('; ');
      details = returnText ? `${conciseCoverage}. ${returnText}` : conciseCoverage;
    }
    const mainDateSet = new Set(mainItem?.dates ?? []);
    const extraDates = new Map<string, { owner: string; kind: SwapUnit['kind'] | 'dayJob'; dates: ISODate[] }>();
    for (const item of groupedTakes) for (const date of item.dates) if (!mainDateSet.has(date)) {
      const key = `${item.owner}|${item.kind}`;
      const group = extraDates.get(key) ?? { owner: item.owner, kind: item.kind, dates: [] };
      group.dates.push(date);
      extraDates.set(key, group);
    }
    const otherRequesterWork = [...extraDates.values()].map(({ owner, kind, dates: values }) => {
      const dates = [...new Set(values)].sort();
      const explicit = listedDates(dates, shortDate);
      const noun = kind === 'nightBlock' ? (dates.length > 1 ? 'nights' : 'night') : kind === 'longDay' ? (dates.length > 1 ? 'long days' : 'long day') : (dates.length > 1 ? 'day jobs' : 'day job');
      return `${whose(owner)} ${noun} ${explicit}`;
    });
    const handedCounts = new Map<string, string[]>();
    for (const item of groupedHanded) {
      handedCounts.set(item.to, [...(handedCounts.get(item.to) ?? []), `${item.dates.length} of your ${item.kind === 'nightBlock' ? 'nights' : item.kind === 'longDay' ? 'long days' : 'day jobs'}`]);
    }
    const summaries = [...handedCounts].map(([to, counts]) => `${nameFor(to)} also takes ${naturalJoin(counts)}`);
    const short: string[] = [];
    short.push(`${details}${otherRequesterWork.length ? `; plus ${naturalJoin(otherRequesterWork)}` : ''}${summaries.length ? `; ${naturalJoin(summaries)}` : ''}.`);
    for (const item of requestedTakes) short.push(`You take ${whose(item.from)} ${shift(item.kind, item.dates)} and request ${item.dates.length > 1 ? 'them' : 'it'} as leave.`);
    if (unpairedLeaveDates.length) short.push(`Request ${naturalJoin(unpairedLeaveDates.map(dateFor))} as leave.`);
    if (ownLeave) short.push(`${ownLeave}.`);
    return short.join(' ');
  }
  return full;
}

/** Headlines for a list of options. When two read the same, each gets the first move that tells it apart. */
export function distinctOptionHeadlines(plans: SwapPlan[], requesterId: string, nameFor: (id: string) => string): string[] {
  const headlines = plans.map(plan => optionHeadline(plan, requesterId, nameFor));
  const moves = (plan: SwapPlan) => [
    ...plan.chains.flatMap(chain => chain.links.flatMap((link, index) => {
      if (chain.sameDay && index === 1) return [];
      const to = chain.links[(index + 1) % chain.links.length]!.staffId;
      const many = link.gives.dates.length > 1;
      const kind = link.gives.kind === 'nightBlock' ? (many ? 'nights' : 'night') : link.gives.kind === 'longDay' ? (many ? 'long days' : 'long day') : (many ? 'day jobs' : 'day job');
      const owner = link.staffId === requesterId ? 'your' : `${nameFor(link.staffId)}'s`;
      return [`${to === requesterId ? 'You take' : `${nameFor(to)} takes`} ${owner} ${kind} ${many ? '' : 'on '}${compactDates(link.gives.dates, shortDate)}.`];
    })),
    ...additionalMoveLines(plan, requesterId, nameFor),
    ...payBackSentences(plan, requesterId, nameFor).map(line => `${line}.`),
  ];
  return headlines.map((headline, index) => {
    const twins = headlines.flatMap((other, twin) => twin !== index && other === headline ? [moves(plans[twin]!)] : []);
    if (!twins.length) return headline;
    const apart = moves(plans[index]!).find(line => twins.every(lines => !lines.includes(line)));
    return apart ? `${headline} ${apart}` : headline;
  });
}

/** Additional moved shifts as grouped sentences for page cards, share text and show_option. */
export function additionalMoveLines(plan: SwapPlan, requesterId: string, nameFor: (id: string) => string, dateFor: (date: ISODate) => string = shortDate): string[] {
  const groups = new Map<string, { from: string; to: string; kind: 'dayJob' | 'longDay'; dates: ISODate[] }>();
  for (const move of plan.movedShifts ?? []) {
    const key = `${move.fromStaffId}|${move.toStaffId}|${move.kind}`;
    const group = groups.get(key) ?? { from: move.fromStaffId, to: move.toStaffId, kind: move.kind, dates: [] };
    group.dates.push(move.date);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => [...a.dates].sort()[0]!.localeCompare([...b.dates].sort()[0]!)).map(group => {
    const kind = group.kind === 'dayJob' ? (group.dates.length > 1 ? 'day jobs' : 'day job') : (group.dates.length > 1 ? 'long days' : 'long day');
    const dates = compactDates(group.dates, dateFor);
    if (group.to === requesterId) return `You also take ${nameFor(group.from)}'s ${kind} ${group.dates.length === 1 ? 'on ' : ''}${dates}.`;
    if (group.from === requesterId) return `${nameFor(group.to)} also takes your ${kind} ${group.dates.length === 1 ? 'on ' : ''}${dates}.`;
    return `${nameFor(group.to)} takes ${nameFor(group.from)}'s ${kind} ${group.dates.length === 1 ? 'on ' : ''}${dates}.`;
  });
}

/** Shared pay-back wording for the page, share text and private chat add-on. */
export function payBackSentences(plan: SwapPlan, requesterId: string, nameFor: (id: string) => string, dateFor: (date: ISODate) => string = shortDate): string[] {
  const groups = new Map<string, { from: string; to: string; dates: ISODate[] }>();
  for (const move of plan.payBackShifts ?? []) {
    const key = `${move.fromStaffId}|${move.toStaffId}`;
    const group = groups.get(key) ?? { from: move.fromStaffId, to: move.toStaffId, dates: [] };
    group.dates.push(move.date);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => [...a.dates].sort()[0]!.localeCompare([...b.dates].sort()[0]!)).map(group => {
    const worker = group.to === requesterId ? 'You' : nameFor(group.to);
    const owner = group.from === requesterId ? 'your' : `${nameFor(group.from)}'s`;
    const dates = compactDates(group.dates, dateFor);
    return `${worker} work${worker === 'You' ? '' : 's'} ${owner} long ${group.dates.length === 1 ? 'day' : 'days'} ${dates} to make it equal`;
  });
}
/** A two-step option in the order it happens, shared by the page, share text and chat:
 * first who covers the colleague's own shift, then who takes yours, then any pay-back. */
export function twoStepLines(plan: SwapPlan, requesterId: string, nameFor: (id: string) => string, dateFor: (date: ISODate) => string = shortDate, leaveType: 'annual' | 'study' = 'annual'): string[] {
  const who = (id: string, start = false) => id === requesterId ? (start ? 'You' : 'you') : nameFor(id);
  const whose = (id: string) => id === requesterId ? 'your' : `${nameFor(id)}'s`;
  const verb = (id: string, word: string) => id === requesterId ? word : `${word}s`;
  const dates = (values: ISODate[]) => {
    const sorted = [...new Set(values)].sort();
    return sorted.length > 1 && sorted.every((date, index) => index === 0 || addDays(sorted[index - 1], 1) === date)
      ? `${dateFor(sorted[0])} to ${dateFor(sorted.at(-1)!)}` : naturalJoin(sorted.map(dateFor));
  };
  const shift = (unit: Pick<SwapUnit, 'kind' | 'activity' | 'dates'>) => {
    const kind = unit.kind === 'nightBlock' ? (unit.dates.length > 1 ? 'nights' : 'night') : unit.kind === 'longDay' ? 'long day' : 'day job';
    const named = !unit.activity ? kind : new RegExp(kind === 'day job' ? 'day|clinic|theatre|list' : kind.split(' ')[0], 'i').test(unit.activity) ? unit.activity : `${unit.activity} ${kind}`;
    return `${named} on ${dates(unit.dates)}`;
  };
  const first = new Set([...(plan.firstStep ?? [])].sort((a, b) => a.date.localeCompare(b.date)));
  return [
    ...[...first].map(move => move.toStaffId === requesterId && move.kind === 'dayJob' && (plan.leaveRequests ?? []).some(item => item.date === move.date)
      ? `First: You take ${whose(move.fromStaffId)} ${shift({ kind: 'dayShift', activity: move.activity, dates: [move.date] })} as ${leaveType} leave`
      : `First: ${who(move.toStaffId, true)} ${verb(move.toStaffId, 'cover')} ${whose(move.fromStaffId)} ${shift({ kind: move.kind === 'dayJob' ? 'dayShift' : 'longDay', activity: move.activity, dates: [move.date] })}`),
    ...plan.chains.map(chain => `Then: ${chain.sameDay
      ? `${nameFor(chain.links[1].staffId)} works your ${shift(chain.links[0].gives)}; you take their ${chain.links[1].gives.activity} as ${leaveType} leave`
      : chain.links.map((link, index) => {
        const receiver = chain.links[(index + 1) % chain.links.length].staffId;
        return `${who(receiver, index === 0)} ${verb(receiver, 'take')} ${whose(link.staffId)} ${shift(link.gives)}`;
      }).join('; ')}`),
    ...additionalMoveLines({ ...plan, movedShifts: (plan.movedShifts ?? []).filter(move => !first.has(move) && !(plan.firstStep ?? []).some(item => item.fromStaffId === move.fromStaffId && item.toStaffId === move.toStaffId && item.date === move.date)) }, requesterId, nameFor, dateFor).map(line => `Also: ${line}`),
    ...payBackSentences(plan, requesterId, nameFor, dateFor).map(line => `Pay-back: ${line}`),
  ];
}
export interface OptionRow { plan: SwapPlan; number: number; identity: string; strainLines?:string[]; strainScore?:'Low'|'Medium'|'High'; strainLine?:string; section?: 'Your chosen people' | 'Everyone else' }
/** Mirrors the engine's returnDayTypeRank: 0 when every return shift falls on the preferred kind of day. */
function returnDayRank(plan: SwapPlan, preference: SwapSettings['returnDayType'], bankHolidays: ISODate[] = []): number {
  if (!preference || preference === 'noPreference') return 0;
  const dates = plan.chains.flatMap(chain => chain.links.at(-1)?.gives.dates ?? []);
  if (!dates.length) return 1;
  const weekendRate = (date: ISODate) => bankHolidays.includes(date) || weekday(date) >= 5;
  return (preference === 'weekdays' ? dates.every(date => !weekendRate(date)) : dates.every(weekendRate)) ? 0 : 1;
}
export function optionRows(plans: SwapPlan[], filter: SwapPlanFilter = 'all', hides: SwapResultHides = {}, hasChosenPeople = false, askMode?: 'everyone' | 'only' | 'prefer', strain?:{profile:Profile;snapshot:RotaSnapshot;bankHolidays?:ISODate[];requesterId?:string;returnDayType?:SwapSettings['returnDayType']}): OptionRow[] {
  const shown = plans.filter(plan => planMatchesFilter(plan, filter) && planMatchesHides(plan, hides));
  const isChosen = (plan: SwapPlan) => askMode === 'only' || !!plan.chosenPeople;
  const strainCache=new Map<SwapPlan,ReturnType<typeof swapStrainScore>>();
  const metric=(plan:SwapPlan)=>{let value=strainCache.get(plan);if(!value&&strain){value=swapStrainScore(strain.profile,strain.snapshot,plan,strain.bankHolidays,strain.requesterId);strainCache.set(plan,value);}return value;};
  // The person's preferred pay-back days come before the strain order, as the results promise.
  const ranked=(items:SwapPlan[])=>{const complete=completePlansFirst(items);if(!strain)return complete;return complete.map((plan,index)=>({plan,index,primary:Number(plan.remaining.length>0)*2+Number(!planMatchesFilter(plan,'noAlerts')),preferred:returnDayRank(plan,strain.returnDayType,strain.bankHolidays),score:metric(plan)!.worsening})).sort((a,b)=>a.primary-b.primary||a.preferred-b.preferred||a.score-b.score||a.index-b.index).map(row=>row.plan);};
  const ordered = hasChosenPeople ? [...ranked(shown.filter(isChosen)), ...ranked(shown.filter(plan => !isChosen(plan)))] : ranked(shown);
  return ordered.map((plan, index) => ({ plan, number: index + 1, identity: planIdentity(plan), ...(strain?{strainLines:metric(plan)!.lines,strainScore:metric(plan)!.score,strainLine:metric(plan)!.line}:{}), ...(hasChosenPeople ? { section: isChosen(plan) ? 'Your chosen people' as const : 'Everyone else' as const } : {}) }));
}
/** Keep old options visible during both progress and completion of Find 50 more. */
export function resultWithAppendedPlans(incoming: SwapResult, previous?: SwapResult, size?: 2 | 3 | 4): SwapResult {
  return previous ? { ...incoming, plans: appendSwapPlans(previous.plans, incoming.plans, size) } : incoming;
}
export function selectedOption(rows: OptionRow[], identity?: string): OptionRow | undefined { return rows.find(row => row.identity === identity) ?? rows[0]; }
export function resultLimitsLine(result: Partial<Pick<SwapResult, 'limits' | 'morePlanSizes' | 'truncated'>>): string | undefined {
  if (!result.limits?.length && !result.morePlanSizes?.length && !result.truncated) return undefined;
  const sampled = result.limits?.some(limit => limit === 'chainSample' || limit === 'planSample');
  return `Showing the first page.${sampled ? " Some 3- and 4-person swaps aren't shown yet." : ' More options may be available.'}`;
}
export function moreOptionSizes(result: Partial<Pick<SwapResult, 'limits' | 'morePlanSizes' | 'truncated'>>, maxChain: number): (2 | 3 | 4)[] {
  if (result.morePlanSizes?.length) return result.morePlanSizes.filter(size => size <= maxChain);
  if (!resultLimitsLine(result)) return [];
  return ([2, 3, 4] as const).filter(size => size <= maxChain && (size >= 3 || !result.limits?.includes('chainSample') || result.limits.includes('planSample')));
}
export interface RequesterMove { dates: ISODate[]; activity: string; hours: number; kind: SwapUnit['kind']; asLeave?: boolean }
export function requesterMoves(plan: SwapPlan, requesterId: string, profile?: Profile, snapshot?: RotaSnapshot): { give: RequesterMove[]; take: RequesterMove[] } {
  const give: RequesterMove[] = [], take: RequesterMove[] = [];
  for (const chain of plan.chains) chain.links.forEach((link, index) => {
    if (link.staffId === requesterId) give.push({ ...link.gives });
    if (chain.links[(index + 1) % chain.links.length].staffId === requesterId) take.push({ ...link.gives, ...(chain.sameDay && index === 1 ? { asLeave: true } : {}) });
  });
  for (const move of plan.movedShifts ?? []) {
    if (move.fromStaffId !== requesterId && move.toStaffId !== requesterId) continue;
    let hours = 0;
    if (profile && snapshot) {
      const actual = snapshotAssignments(profile, snapshot, [move.date]);
      const assignment = actual.assignments.find(item => item.staffId === move.fromStaffId && item.date === move.date);
      const shift = actual.profile.shiftTypes.find(item => item.id === assignment?.shiftTypeId);
      if (shift) hours = shiftHours(shift);
    }
    const asLeave = move.toStaffId === requesterId && (plan.leaveRequests ?? []).some(item => item.date === move.date);
    (move.fromStaffId === requesterId ? give : take).push({ dates: [move.date], activity: move.activity, kind: move.kind === 'dayJob' ? 'dayShift' : 'longDay', hours, ...(asLeave ? { asLeave: true } : {}) });
  }
  for (const move of plan.payBackShifts ?? []) if (move.fromStaffId === requesterId || move.toStaffId === requesterId) {
    let hours = 0;
    if (profile && snapshot) {
      const actual = snapshotAssignments(profile, snapshot, [move.date]);
      const assignment = actual.assignments.find(item => item.staffId === move.fromStaffId && item.date === move.date);
      const shift = actual.profile.shiftTypes.find(item => item.id === assignment?.shiftTypeId);
      if (shift) hours = shiftHours(shift);
    }
    (move.fromStaffId === requesterId ? give : take).push({ dates: [move.date], activity: move.activity, kind: 'longDay', hours });
  }
  return { give, take };
}
export function moveLabel(move: RequesterMove, leaveType: 'annual' | 'study' = 'annual'): string { return `${resultDateLabel(move.dates)} · ${move.activity || (move.kind === 'nightBlock' ? 'Nights' : move.kind === 'longDay' ? 'Long day' : 'Day job')} · ${move.hours} h${move.asLeave ? ` (take as ${leaveType} leave)` : ''}`; }
export function copySwapMessage(plan: SwapPlan, staff: Staff[], requesterId: string, profile?: Profile, snapshot?: RotaSnapshot, leaveType: 'annual' | 'study' = 'annual'): string {
  const name = (id: string) => staff.find(person => person.id === id)?.name ?? 'Unknown doctor';
  const names = optionContacts(plan, requesterId).map(name).join(', ');
  const describe = (move: RequesterMove) => `${resultDateLabel(move.dates)} ${move.activity || (move.kind === 'nightBlock' ? 'nights' : move.kind === 'longDay' ? 'long day' : 'day job')} (${move.hours} h)`;
  const moves = requesterMoves(plan, requesterId, profile, snapshot);
  const direct = planChainSize(plan) === 2 && !plan.chains.some(chain => chain.sameDay) && optionContacts(plan, requesterId).length === 1;
  let body: string;
  if (plan.chains.every(chain => chain.sameDay) && optionContacts(plan, requesterId).length === 1) body = `You would work my long ${moves.give.flatMap(move => move.dates).length > 1 ? 'days' : 'day'} on ${resultDateLabel(moves.give.flatMap(move => move.dates))}, and I'd take your day job as ${leaveType} leave.`;
  else if (direct) body = `I'd give you ${naturalJoin(moves.give.map(describe))}, and take your ${naturalJoin(moves.take.map(describe))}.`;
  else body = plan.chains.flatMap(chain => chain.sameDay ? [`${name(chain.links[1].staffId)} would work my long day on ${resultDateLabel(chain.links[0].gives.dates)}, and I'd take their day job as ${leaveType} leave.`] : chain.links.map((link, index) => {
    const receiver = chain.links[(index + 1) % chain.links.length].staffId;
    return `${link.staffId === requesterId ? 'I' : name(link.staffId)} would give ${describe(link.gives)} to ${receiver === requesterId ? 'me' : name(receiver)}.`;
  })).join(' ');
  // Package moves are already included in the requester description for direct options.
  if (!direct) body += (plan.movedShifts ?? []).map(move => ` ${move.fromStaffId === requesterId ? 'I' : name(move.fromStaffId)} would also give ${move.activity} on ${shortDate(move.date)} to ${move.toStaffId === requesterId ? 'me' : name(move.toStaffId)}.`).join('');
  body += payBackSentences(plan, requesterId, name).map(sentence => ` ${sentence}.`).join('');
  if (plan.usesOwnLeave?.length) body += ` I'd cancel my leave on ${naturalJoin(plan.usesOwnLeave.map(shortDate))} in MediRota.`;
  return `Hi ${names}, would you swap with me? ${body} (Found with Rota Planner; I'll check and book it in MediRota.)`;
}
export interface StaffingLine { date: ISODate; doctors: number; minimum: number; below: boolean; alreadyShort?: boolean }
/** Mirrors countWithChains, night-package / pay-back moves and minimumFor. A day job passed to the requester as leave lowers that day's count. */
export function optionStaffing(plan: SwapPlan, snapshot: RotaSnapshot, settings: SwapSettings, requesterId: string, leaveDates: ISODate[]): StaffingLine[] {
  const counts = new Map<ISODate, Set<string>>();
  for (const [id, days] of Object.entries(snapshot.days)) for (const [date, day] of Object.entries(days)) {
    if (!snapshot.importedAt[addDays(date, -weekday(date))] || !isCountedWork(day)) continue;
    const people = counts.get(date) ?? new Set<string>(); people.add(id); counts.set(date, people);
  }
  for (const date of leaveDates) counts.get(date)?.delete(requesterId);
  const moves = plan.chains.flatMap(chain => chain.links.flatMap((link, index) => link.gives.kind === 'nightBlock' ? [] : link.gives.dates.map(date => ({ date, from: link.staffId, to: chain.links[(index + 1) % chain.links.length].staffId, asLeave: !!chain.sameDay && index === 1 }))));
  for (const move of moves) counts.get(move.date)?.delete(move.from);
  for (const move of moves) if (!move.asLeave) { const people = counts.get(move.date) ?? new Set<string>(); people.add(move.to); counts.set(move.date, people); }
  const leaveRequestDates = new Set((plan.leaveRequests ?? []).map(item => item.date));
  for (const move of [...(plan.movedShifts ?? []), ...(plan.payBackShifts ?? []).map(item => ({ ...item, kind: 'longDay' as const }))]) {
    // Night-package long days and day jobs change the daytime headcount; a leave request has no replacement.
    counts.get(move.date)?.delete(move.fromStaffId);
    if (move.toStaffId === requesterId && leaveRequestDates.has(move.date)) continue;
    const people = counts.get(move.date) ?? new Set<string>();
    people.add(move.toStaffId);
    counts.set(move.date, people);
  }
  const dates = [...new Set([
    ...leaveDates,
    ...plan.chains.flatMap(chain => chain.links.flatMap(link => link.gives.dates)),
    ...(plan.movedShifts?.map(move => move.date) ?? []),
    ...(plan.payBackShifts?.map(move => move.date) ?? []),
  ])].sort();
  return dates.flatMap(date => {
    if (!snapshot.importedAt[addDays(date, -weekday(date))]) return [];
    const minimum = settings.bankHolidays.includes(date) ? settings.minDoctorsBankHoliday : settings.minDoctors[weekday(date)] ?? 0;
    const doctors = counts.get(date)?.size ?? 0;
    const before = new Set<string>();
    for (const [id, days] of Object.entries(snapshot.days)) if (snapshot.importedAt[addDays(date, -weekday(date))] && isCountedWork(days[date])) before.add(id);
    const alreadyShort = minimum > 0 && before.size < minimum;
    return minimum > 0 ? [{ date, doctors, minimum, below: doctors < minimum, alreadyShort }] : [];
  });
}
export function staffingLine(item: Pick<StaffingLine, 'date' | 'doctors' | 'minimum'>): string {
  return `${shortDate(item.date)}: ${item.doctors} ${item.doctors === 1 ? 'doctor' : 'doctors'} at work (minimum ${item.minimum})${item.doctors < item.minimum ? `, below minimum${'alreadyShort' in item && item.alreadyShort ? ', already short' : ''}` : ''}`;
}
export function requesterCalendar(plan: SwapPlan, snapshot: RotaSnapshot, requesterId: string, leaveDates: ISODate[]) {
  const moves = requesterMoves(plan, requesterId);
  const changed = [...leaveDates, ...[...moves.give, ...moves.take].flatMap(move => move.dates)];
  const weeks = [...new Set(changed.map(date => addDays(date, -weekday(date))))].sort();
  return weeks.map(start => ({ start, days: dateRange(start, addDays(start, 6)).map(date => {
    const given = moves.give.filter(move => move.dates.includes(date)), taken = moves.take.filter(move => move.dates.includes(date));
    const code = (move: RequesterMove) => rotaShortCode(move.kind === 'nightBlock' ? 'night' : move.kind === 'longDay' ? 'longDay' : 'dayJob');
    const leave = leaveDates.includes(date) || taken.some(move => move.asLeave) || !!plan.leaveRequests?.some(item => item.date === date);
    return { date, given: given.map(code), taken: taken.filter(move => !move.asLeave).map(code), leave, code: given.length || taken.length ? '' : rotaShortCode(snapshot.days[requesterId]?.[date]?.status ?? 'blank') };
  }) }));
}

/** Page and share wording, deliberately separate from the chat add-on's historical helpers. */
export function optionNotes(plan: SwapPlan, requesterId: string, nameFor: (id: string) => string, dateFor: (date: ISODate) => string = shortDate): string[] {
  return [
    ...(plan.chains.some(chain => chain.sameDay) ? [SAME_DAY_EXPLANATION] : []),
    ...sameDayStaffingNotes(plan, dateFor),
    ...(differentShiftLengths(plan, requesterId) ? [differentShiftLengths(plan, requesterId)!] : []),
    ...(plan.chains.some(chain => chain.payDifferent) ? [PAY_EXPLANATION] : []),
    ...payBackSentences(plan, requesterId, nameFor, dateFor),
    ...(plan.missedTraining ?? []).map(item => `⚠️ ${nameFor(item.staffId)} misses training on ${dateFor(item.date)}`),
    ...(plan.notes ?? []),
    ...(ownLeaveText(plan) ? [ownLeaveText(plan)!] : []),
  ];
}
