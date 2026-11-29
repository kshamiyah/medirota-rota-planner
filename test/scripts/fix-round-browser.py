"""Fix round from real-rota chat testing in a real browser (independent tester).

Run `npm run build && npx vite preview --port 5203 --strictPort` first.
Uses the made-up stage3 fixture workspace, renamed to made-up doctors. Screenshots go to /tmp/fix-round-browser.
Checks Find swaps and the Locum checker at 1280 and 390 px. Prints one pass/fail line per check and exits
non-zero on any failure.
"""
import json
import re
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[2]
workspace = json.loads((root / 'test/fixtures/stage3-workspace.json').read_text())
names = {'anise': 'Dr Rowan', 'bramble': 'Dr Ellis', 'cedar': 'Dr Hart', 'dale': 'Dr Moss', 'elder': 'Dr Vale'}
for person in workspace['profile']['staff']:
    person['name'] = names[person['id']]
BANK_HOLIDAY = workspace['swapFinder']['settings']['bankHolidays'][0]

out = Path('/tmp/fix-round-browser')
out.mkdir(parents=True, exist_ok=True)
base = sys.argv[1] if len(sys.argv) > 1 else 'http://localhost:5203/'
results = []
HEADLINE = re.compile(r"^Dr \w+ covers (you|your )")
STAFF_IDS = re.compile(r'\b(anise|bramble|cedar|dale|elder)\b')


def check(name, ok, detail=''):
    results.append(ok)
    print(f"{'PASS' if ok else 'FAIL'} {name}{': ' + detail if detail and not ok else ''}")


def footer(page, label):
    page.locator('.swap-wizard-footer').get_by_role('button', name=label, exact=True).click()


def start_search(page, dates):
    picker = page.locator('input[list="swap-doctors"]')
    if picker.count() == 0 or not picker.is_visible():
        page.get_by_role('button', name='Search for someone else').click()
    picker.fill('Dr Rowan')
    footer(page, 'Next')
    for date in dates:
        page.locator(f'[data-swap-date="{date}"]').click()
    for _ in range(8):
        found = page.locator('.swap-wizard-footer').get_by_role('button', name='Find swaps', exact=True)
        if found.count():
            found.click()
            return True
        skip = page.locator('.swap-wizard-footer').get_by_role('button', name='Skip', exact=True)
        nxt = page.locator('.swap-wizard-footer').get_by_role('button', name='Next', exact=True)
        if skip.count():
            skip.click()
        elif nxt.count():
            nxt.click()
        else:
            return False
    return False


def no_sideways_scroll(page):
    return page.evaluate('document.documentElement.scrollWidth <= document.documentElement.clientWidth')


def open_context(p, clock, width):
    context = p.chromium.launch(headless=True).new_context(viewport={'width': width, 'height': 1000 if width > 500 else 844}, timezone_id='Europe/London')
    context.add_init_script(
        "localStorage.setItem('rota-planner.workspace.v1', " + json.dumps(json.dumps(workspace)) + ");"
        "localStorage.setItem('rota-planner.setup-wizard-done.v1', 'yes');"
    )
    page = context.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.clock.set_fixed_time(clock)
    page.goto(base, wait_until='networkidle')
    return context, page, errors


def find_swaps_checks(page, label):
    page.get_by_role('navigation').get_by_role('button', name='Find swaps').click()
    check(f'{label}: search started', start_search(page, ['2026-11-30']))
    page.locator('.swap-results').wait_for(timeout=60000)
    rows = page.locator('.swap-option-row')
    check(f'{label}: options listed', rows.count() >= 1, str(rows.count()))
    headlines = page.locator('.swap-option-row .swap-headline').all_inner_texts()
    check(f'{label}: every headline starts with who covers', all(HEADLINE.match(h) for h in headlines), str(headlines))
    check(f'{label}: no "1 more shifts"', not any(re.search(r'\b1 more shifts\b', h) for h in headlines), str(headlines))
    check(f'{label}: no repeated bare "covers you"', not any(h.count('covers you') > 1 for h in headlines), str(headlines))
    # No option gives anyone a shift on the blank bank holiday.
    texts = []
    for index in range(rows.count()):
        rows.nth(index).click()
        page.wait_for_timeout(100)
        texts.append(page.locator('.swap-option-detail').inner_text())
        back = page.get_by_role('button', name='Back to options')
        if back.count() and back.first.is_visible():
            back.first.click()
            page.wait_for_timeout(100)
    bh_label = 'Mon 7 Dec'
    days = workspace['swapFinder']['snapshot']['days']
    blank = [names[staff] for staff in names if days[staff].get(BANK_HOLIDAY, {}).get('status', 'blank') == 'blank']
    bad = [line for text in texts for line in text.splitlines() if bh_label in line and any(line.startswith(f'{name} takes ') for name in blank)]
    check(f'{label}: blank bank holiday people exist in the fixture', len(blank) >= 1, str(blank))
    check(f'{label}: no option gives a shift on the bank holiday to someone with nothing on the rota', not bad, str(bad))
    reasons = page.locator('details.swap-reasons')
    if reasons.get_attribute('open') is None:
        reasons.locator('summary').click()
    reason_text = reasons.inner_text()
    check(f'{label}: ruled-out reasons have no staff ids', not STAFF_IDS.search(reason_text), reason_text[:300])
    check(f'{label}: ruled-out reasons have no ISO dates or ". on"', not re.search(r'\d{4}-\d{2}-\d{2}|\. on ', reason_text), reason_text[:300])
    check(f'{label}: no sideways scroll', no_sideways_scroll(page))
    page.screenshot(path=str(out / f'find-swaps-{label}.png'), full_page=True)


def leave_today_checks(page, label):
    page.get_by_role('navigation').get_by_role('button', name='Find swaps').click()
    start_search(page, ['2026-11-30'])
    page.wait_for_timeout(1500)
    body = page.locator('body').inner_text()
    check(f'{label}: a long day today is to sort out by hand', bool(re.search(r'sort(ing)? (out )?by hand|Sort these by hand', body, re.I)), body[:400])
    check(f'{label}: a long day today is not called a part shift', 'part shift' not in body.lower(), body[:400])
    check(f'{label}: no swap options for today', page.locator('.swap-option-row').count() == 0)
    check(f'{label}: no sideways scroll', no_sideways_scroll(page))
    page.screenshot(path=str(out / f'leave-today-{label}.png'), full_page=True)


def locum_checks(page, label, width):
    page.get_by_role('navigation').get_by_role('button', name='Locum checker').click()
    page.locator('label:has-text("Doctor") select').select_option(label='Dr Rowan')
    page.locator('label:has-text("Shift") select').select_option(label='Long day')
    page.locator('label:has-text("Date") input').fill('2026-12-04')
    page.locator('.locum-result').first.wait_for()
    heading = page.locator('.locum-result h3').first.inner_text()
    check(f'{label} locum: night-block day is not free', heading == "Fri 4 Dec: Not free: you're working Ward Alpha on Thu 3 Dec", heading)
    check(f'{label} locum: no two-shifts warning on a not-free day', 'Two shifts at once' not in page.locator('.locum-result').first.inner_text())
    page.screenshot(path=str(out / f'locum-not-free-{label}.png'), full_page=True)
    page.locator('label:has-text("Date") input').fill(BANK_HOLIDAY)
    page.wait_for_timeout(200)
    heading = page.locator('.locum-result h3').first.inner_text()
    check(f'{label} locum: bank holiday is marked', heading.startswith('Mon 7 Dec (bank holiday): '), heading)
    strip = page.locator('.strain-strip').first.bounding_box()
    check(f'{label} locum: strip fits the screen', strip is not None and strip['x'] >= 0 and strip['x'] + strip['width'] <= width + 1, str(strip))
    selected = page.locator('.strain-strip [aria-current="date"]')
    box = selected.first.bounding_box() if selected.count() == 1 else None
    check(f'{label} locum: chosen date marked once and in view', box is not None and box['x'] >= 0 and box['x'] + box['width'] <= width + 1, str(box))
    check(f'{label} locum: no sideways scroll', no_sideways_scroll(page))
    page.screenshot(path=str(out / f'locum-bank-holiday-{label}.png'), full_page=True)
    page.get_by_role('button', name='When’s best?').click()
    page.locator('label:has-text("From") input').fill('2026-12-01')
    page.locator('label:has-text("To") input').fill('2026-12-13')
    page.wait_for_timeout(300)
    headings = page.locator('.locum-result h3').all_inner_texts()
    check(f'{label} locum range: no not-free dates offered', headings and not any('Not free' in h for h in headings), str(headings))
    check(f'{label} locum range: worked night dates left out', not any(h.startswith(('Thu 3 Dec', 'Fri 4 Dec')) for h in headings), str(headings))
    check(f'{label} locum range: no sideways scroll', no_sideways_scroll(page))
    page.screenshot(path=str(out / f'locum-range-{label}.png'), full_page=True)


with sync_playwright() as p:
    for width, label in [(1280, 'desktop'), (390, 'phone')]:
        context, page, errors = open_context(p, '2026-11-20T12:00:00', width)
        find_swaps_checks(page, label)
        locum_checks(page, label, width)
        check(f'{label}: no page errors', not errors, str(errors))
        context.close()
        context, page, errors = open_context(p, '2026-11-30T09:00:00', width)
        leave_today_checks(page, f'{label} today')
        check(f'{label} today: no page errors', not errors, str(errors))
        context.close()

print(f"{sum(results)}/{len(results)} checks passed")
sys.exit(0 if all(results) else 1)
