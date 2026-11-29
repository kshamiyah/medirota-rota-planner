"""Fix round 2 from hard chat testing in a real browser (independent tester).

Run `npm run build && npx vite preview --port 5204 --strictPort` first.
Uses the made-up stage3 fixture workspace, renamed to made-up doctors. Screenshots go to /tmp/fix-round2-browser.
Checks Find swaps and the Locum checker at 1280 and 390 px. Prints one pass/fail line per check and exits
non-zero on any failure.
"""
import copy
import json
import re
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[2]
base_workspace = json.loads((root / 'test/fixtures/stage3-workspace.json').read_text())
names = {'anise': 'Dr Rowan', 'bramble': 'Dr Ellis', 'cedar': 'Dr Hart', 'dale': 'Dr Moss', 'elder': 'Dr Vale'}
for person in base_workspace['profile']['staff']:
    person['name'] = names[person['id']]

out = Path('/tmp/fix-round2-browser')
out.mkdir(parents=True, exist_ok=True)
base = sys.argv[1] if len(sys.argv) > 1 else 'http://localhost:5204/'
results = []
DAY = r'(Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} (Nov|Dec)'


def check(name, ok, detail=''):
    results.append(ok)
    print(f"{'PASS' if ok else 'FAIL'} {name}{': ' + detail if detail and not ok else ''}")


def footer(page, label):
    return page.locator('.swap-wizard-footer').get_by_role('button', name=label, exact=True)


def pick(page, date):
    for _ in range(3):
        if page.locator(f'[data-swap-date="{date}"]').count():
            break
        page.get_by_role('button', name='Next month').click()
    page.locator(f'[data-swap-date="{date}"]').click()


def start_search(page, leave_dates, cant_work_dates=()):
    page.get_by_role('navigation').get_by_role('button', name='Find swaps').click()
    picker = page.locator('input[list="swap-doctors"]')
    if picker.count() == 0 or not picker.is_visible():
        page.get_by_role('button', name='Search for someone else').click()
    picker.fill('Dr Rowan')
    footer(page, 'Next').click()
    for date in leave_dates:
        pick(page, date)
    footer(page, 'Next').click()
    for date in cant_work_dates:
        pick(page, date)
    for _ in range(8):
        if footer(page, 'Find swaps').count():
            footer(page, 'Find swaps').click()
            return True
        if footer(page, 'Skip').count():
            footer(page, 'Skip').click()
        elif footer(page, 'Next').count():
            footer(page, 'Next').click()
        else:
            return False
    return False


def no_sideways_scroll(page):
    return page.evaluate('document.documentElement.scrollWidth <= document.documentElement.clientWidth')


def open_context(browser, width, workspace):
    context = browser.new_context(viewport={'width': width, 'height': 1000 if width > 500 else 844}, timezone_id='Europe/London')
    context.add_init_script(
        "localStorage.setItem('rota-planner.workspace.v1', " + json.dumps(json.dumps(workspace)) + ");"
        "localStorage.setItem('rota-planner.setup-wizard-done.v1', 'yes');"
    )
    page = context.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.clock.set_fixed_time('2026-11-20T12:00:00')
    page.goto(base, wait_until='networkidle')
    return context, page, errors


def preferred_days_checks(browser, width, label):
    workspace = copy.deepcopy(base_workspace)
    workspace['swapFinder']['settings']['returnDayType'] = 'weekends'
    context, page, errors = open_context(browser, width, workspace)
    check(f'{label} weekends: search started', start_search(page, ['2026-11-30']))
    page.locator('.swap-results').wait_for(timeout=60000)
    body = page.locator('.swap-results').inner_text()
    check(f'{label} weekends: preferred pay-back days wording', 'Preferred pay-back days: weekends. Other valid days may appear further down.' in body, body[:400])
    check(f'{label} weekends: wording does not promise weekends only', 'only weekends' not in body.lower() and 'weekends only' not in body.lower())
    headlines = page.locator('.swap-option-row .swap-headline').all_inner_texts()
    check(f'{label} weekends: options listed', len(headlines) >= 2, str(headlines))
    # Bank holidays count as weekend-rate days. Options without alerts still come first, so compare within each badge.
    cards = page.locator('.swap-option-row').all_inner_texts()
    preferred = [bool(re.search(r'(give back|Return) [^.]*\b(Sat \d|Sun \d|Mon 7 Dec|7 Dec)', text)) for text in headlines]
    clean = [('No alerts' in card) for card in cards]
    misplaced = [headlines[i] for i in range(len(headlines)) for j in range(i) if clean[i] == clean[j] and preferred[i] and not preferred[j]]
    check(f'{label} weekends: the first option pays back on a weekend-rate day', bool(preferred) and preferred[0], str(headlines))
    check(f'{label} weekends: preferred pay-back days come first within each badge', not misplaced, str(list(zip(headlines, clean))))
    check(f'{label} weekends: headlines are distinct', len(set(headlines)) == len(headlines), str(headlines))
    # A three-way step date in the headline matches the shift that colleague takes in the detail.
    rows = page.locator('.swap-option-row')
    mismatches = []
    for index, text in enumerate(headlines):
        steps = re.findall(r'(Dr \w+) covers (Dr \w+) on (' + DAY + ')', text)
        if not steps:
            continue
        rows.nth(index).click()
        page.wait_for_timeout(100)
        detail = page.locator('.swap-option-detail').inner_text()
        for taker, owner, date, *_ in steps:
            if not re.search(re.escape(taker) + r' takes ' + re.escape(owner) + r"[’']s? [^\n]*on " + re.escape(date), detail):
                mismatches.append(f'{text} | {detail[:300]}')
        back = page.get_by_role('button', name='Back to options')
        if back.count() and back.first.is_visible():
            back.first.click()
            page.wait_for_timeout(100)
    check(f'{label} weekends: three-way step dates match the detail', not mismatches, str(mismatches))
    check(f'{label} weekends: no sideways scroll', no_sideways_scroll(page))
    page.screenshot(path=str(out / f'find-swaps-weekends-{label}.png'), full_page=True)
    check(f'{label} weekends: no page errors', not errors, str(errors))
    context.close()


def below_minimum_checks(browser, width, label):
    workspace = copy.deepcopy(base_workspace)
    workspace['swapFinder']['settings']['minDoctors'] = [0, 0, 1, 0, 0, 0, 0]
    workspace['swapFinder']['settings']['minDoctorsBankHoliday'] = 0
    context, page, errors = open_context(browser, width, workspace)
    check(f'{label} below minimum: search started', start_search(page, ['2026-12-03', '2026-12-04'], ['2026-12-02']))
    page.locator('.swap-results').wait_for(timeout=60000)
    rows = page.locator('.swap-option-row')
    check(f'{label} below minimum: one option', rows.count() == 1, str(rows.count()))
    card = rows.first.inner_text() if rows.count() else ''
    check(f'{label} below minimum: card warns about Wed 2 Dec', bool(re.search(r'⚠️ ?Wed 2 Dec: 0 doctors at work \(minimum 1\), below minimum', card)), card)
    check(f'{label} below minimum: not called already short', 'already short' not in card, card)
    check(f'{label} below minimum: warning shown once on the card', card.count('Wed 2 Dec: 0 doctors') == 1, card)
    rows.first.click()
    page.wait_for_timeout(150)
    detail = page.locator('.swap-option-detail').inner_text()
    check(f'{label} below minimum: detail names the leave request', 'Wed 2 Dec' in detail and 'leave' in detail.lower(), detail[:400])
    check(f'{label} below minimum: no sideways scroll', no_sideways_scroll(page))
    page.screenshot(path=str(out / f'find-swaps-below-minimum-{label}.png'), full_page=True)
    check(f'{label} below minimum: no page errors', not errors, str(errors))
    context.close()


def locum_checks(browser, width, label):
    context, page, errors = open_context(browser, width, copy.deepcopy(base_workspace))
    page.get_by_role('navigation').get_by_role('button', name='Locum checker').click()
    page.locator('label:has-text("Doctor") select').select_option(label='Dr Ellis')
    page.locator('label:has-text("Shift") select').select_option(label='Long day')
    page.locator('label:has-text("Date") input').fill('2026-12-07')
    page.locator('.locum-result').first.wait_for()
    heading = page.locator('.locum-result h3').first.inner_text()
    check(f'{label} locum: blank bank holiday is free', heading.startswith('Mon 7 Dec (bank holiday): ') and 'Not free' not in heading, heading)
    page.screenshot(path=str(out / f'locum-bank-holiday-{label}.png'), full_page=True)
    page.locator('label:has-text("Doctor") select').select_option(label='Dr Rowan')
    page.locator('label:has-text("Date") input').fill('2026-12-04')
    page.wait_for_timeout(200)
    heading = page.locator('.locum-result h3').first.inner_text()
    check(f'{label} locum: a worked night is not free', heading.startswith('Fri 4 Dec: Not free'), heading)
    page.get_by_role('button', name='When’s best?').click()
    page.locator('label:has-text("From") input').fill('2026-12-01')
    page.locator('label:has-text("To") input').fill('2026-12-13')
    page.wait_for_timeout(300)
    headings = page.locator('.locum-result h3').all_inner_texts()
    check(f'{label} locum range: dates offered', len(headings) >= 1, str(headings))
    check(f'{label} locum range: no not-free dates offered', not any('Not free' in h for h in headings), str(headings))
    check(f'{label} locum range: no ISO dates or staff ids', not any(re.search(r'\d{4}-\d{2}-\d{2}|\b(anise|bramble|cedar|dale|elder)\b', h) for h in headings), str(headings))
    check(f'{label} locum range: no sideways scroll', no_sideways_scroll(page))
    page.screenshot(path=str(out / f'locum-range-{label}.png'), full_page=True)
    check(f'{label} locum: no page errors', not errors, str(errors))
    context.close()


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    for width, label in [(1280, 'desktop'), (390, 'phone')]:
        preferred_days_checks(browser, width, label)
        below_minimum_checks(browser, width, label)
        locum_checks(browser, width, label)
    browser.close()

print(f"{sum(results)}/{len(results)} checks passed")
sys.exit(0 if all(results) else 1)
