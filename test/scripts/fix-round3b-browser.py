"""Fix round 3 in a real browser (independent tester).

Run `npm run build && npx vite preview --port 5205 --strictPort` first.
Uses the made-up stage3 fixture workspace, renamed to made-up doctors. Screenshots go to /tmp/fix-round3b-browser.
Checks Find swaps (training clash, preferred pay-back order, Find 50 more) and the Locum checker at 1280 and 390 px.
Prints one pass/fail line per check and exits non-zero on any failure.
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

out = Path('/tmp/fix-round3b-browser')
out.mkdir(parents=True, exist_ok=True)
base = sys.argv[1] if len(sys.argv) > 1 else 'http://localhost:5205/'
results = []
DAY = r'(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (\d{1,2}) (Nov|Dec|Jan)'
BANK_HOLIDAYS = {('Mon', '7', 'Dec')}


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


def start_search(page, leave_dates):
    page.get_by_role('navigation').get_by_role('button', name='Find swaps').click()
    picker = page.locator('input[list="swap-doctors"]')
    if picker.count() == 0 or not picker.is_visible():
        page.get_by_role('button', name='Search for someone else').click()
    picker.fill('Dr Rowan')
    footer(page, 'Next').click()
    for date in leave_dates:
        pick(page, date)
    footer(page, 'Next').click()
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


def back_to_options(page):
    back = page.get_by_role('button', name='Back to options')
    if back.count() and back.first.is_visible():
        back.first.click()
        page.wait_for_timeout(100)


def training_checks(browser, width, label):
    workspace = copy.deepcopy(base_workspace)
    workspace['swapFinder']['snapshot']['days']['cedar']['2026-11-30'] = {'status': 'training', 'activity': 'Training'}
    context, page, errors = open_context(browser, width, workspace)
    check(f'{label} training: search started', start_search(page, ['2026-11-30']))
    page.locator('.swap-results').wait_for(timeout=60000)
    rows = page.locator('.swap-option-row')
    found = None
    for index in range(rows.count()):
        rows.nth(index).click()
        page.wait_for_timeout(100)
        detail = page.locator('.swap-option-detail').inner_text()
        if 'misses training' in detail:
            found = (index, rows.nth(index).inner_text() if width > 500 else '', detail)
            break
        back_to_options(page)
    check(f'{label} training: an option has Dr Hart working the long day instead of training', found is not None)
    if found:
        check(f'{label} training: the closer look names who misses training and when', '⚠️ Dr Hart misses training on Mon 30 Nov' in found[2], found[2][:500])
        detail = found[2]
        staffing = detail.split('Staffing', 1)[1].split('Checks', 1)[0] if 'Staffing' in detail else ''
        check(f'{label} training: the note sits under Checks, not in the staffing lines', 'misses training' not in staffing and detail.find('Checks') < detail.find('misses training'), detail[:600])
        page.screenshot(path=str(out / f'find-swaps-training-{label}.png'), full_page=True)
    check(f'{label} training: no sideways scroll', no_sideways_scroll(page))
    check(f'{label} training: no page errors', not errors, str(errors))
    context.close()


def pay_back_dates(headline):
    clause = re.search(r'(?:You give back|Return) ([^.]*)', headline)
    return re.findall(DAY, clause.group(1)) if clause else []


def preferred(headline, preference):
    dates = pay_back_dates(headline)
    if not dates:
        return None
    weekend = [day in ('Sat', 'Sun') or (day, num, month) in BANK_HOLIDAYS for day, num, month in dates]
    return all(weekend) if preference == 'weekends' else not any(weekend)


def busier_workspace():
    """Two more made-up doctors and December Zero days, so the first page is cut and Find 50 more appears."""
    workspace = copy.deepcopy(base_workspace)
    snapshot = workspace['swapFinder']['snapshot']
    dates = sorted(snapshot['days']['anise'])
    ward = snapshot['days']['anise']['2026-11-30']['activity']
    template = next(person for person in workspace['profile']['staff'] if person['id'] == 'bramble')
    for staff_id, name, offset in [('quinn', 'Dr Quinn', 1), ('hayes', 'Dr Hayes', 4)]:
        workspace['profile']['staff'].append({**copy.deepcopy(template), 'id': staff_id, 'name': name})
        snapshot['days'][staff_id] = {date: ({'status': 'longDay', 'activity': ward} if (index + offset) % 3 == 0 else {'status': 'zero'}) for index, date in enumerate(dates)}
    for staff_id in ['bramble', 'cedar', 'dale', 'elder']:
        for date in dates:
            if '2026-12-01' <= date <= '2026-12-31' and snapshot['days'][staff_id].get(date, {}).get('status') == 'blank':
                snapshot['days'][staff_id][date] = {'status': 'zero'}
    return workspace


def preferred_order_checks(browser, width, label, preference):
    workspace = busier_workspace()
    workspace['swapFinder']['settings']['returnDayType'] = preference
    context, page, errors = open_context(browser, width, workspace)
    check(f'{label} {preference}: search started', start_search(page, ['2026-11-30']))
    page.locator('.swap-results').wait_for(timeout=60000)
    body = page.locator('.swap-results').inner_text()
    check(f'{label} {preference}: preferred pay-back wording', f'Preferred pay-back days: {preference}. Other valid days may appear further down.' in body, body[:300])

    def order_ok(stage):
        headlines = page.locator('.swap-option-row .swap-headline').all_inner_texts()
        cards = page.locator('.swap-option-row').all_inner_texts()
        clean = ['No alerts' in card for card in cards]
        marks = [preferred(text, preference) for text in headlines]
        misplaced = [headlines[i] for i in range(len(headlines)) for j in range(i)
                     if clean[i] == clean[j] and marks[i] is True and marks[j] is False]
        check(f'{label} {preference} {stage}: options listed', len(headlines) >= 1, str(headlines))
        check(f'{label} {preference} {stage}: preferred pay-back days come first within each badge', not misplaced, str(list(zip(headlines, marks, clean))))
        check(f'{label} {preference} {stage}: headlines are distinct', len(set(headlines)) == len(headlines), str(headlines))
        return headlines

    before = order_ok('first page')
    more = page.locator('.swap-more-plans button')
    check(f'{label} {preference}: Find 50 more is offered', more.count() > 0)
    if more.count():
        more.first.click()
        page.wait_for_timeout(500)
        page.wait_for_function("() => [...document.querySelectorAll('.swap-more-plans button')].every(button => !button.disabled)", timeout=60000)
        page.wait_for_timeout(500)
        after = order_ok('after Find 50 more')
        check(f'{label} {preference}: Find 50 more keeps every earlier option', all(item in after for item in before), str(set(before) - set(after)))
        check(f'{label} {preference}: Find 50 more adds options', len(after) >= len(before), f'{len(before)} then {len(after)}')
    check(f'{label} {preference}: no sideways scroll', no_sideways_scroll(page))
    page.screenshot(path=str(out / f'find-swaps-{preference}-{label}.png'), full_page=True)
    check(f'{label} {preference}: no page errors', not errors, str(errors))
    context.close()


def band(heading):
    verdict = heading.split(': ', 1)[1] if ': ' in heading else heading
    verdict = re.sub(r'^No rota information for you on [^;]+; treated as a bank holiday off\. ', '', verdict)
    return 0 if verdict.startswith('Fine') else 1 if verdict.startswith('Tired') else 2


def locum_checks(browser, width, label):
    context, page, errors = open_context(browser, width, copy.deepcopy(base_workspace))
    page.get_by_role('navigation').get_by_role('button', name='Locum checker').click()
    page.locator('label:has-text("Doctor") select').select_option(label='Dr Ellis')
    page.locator('label:has-text("Shift") select').select_option(label='Long day')
    page.locator('label:has-text("Date") input').fill('2026-12-07')
    page.locator('.locum-result').first.wait_for()
    heading = page.locator('.locum-result h3').first.inner_text()
    check(f'{label} locum: blank bank holiday says there is no rota information',
          heading.startswith('Mon 7 Dec (bank holiday): No rota information for you on Mon 7 Dec (bank holiday); treated as a bank holiday off. '), heading)
    check(f'{label} locum: blank bank holiday is still free', 'Not free' not in heading, heading)
    page.screenshot(path=str(out / f'locum-bank-holiday-{label}.png'), full_page=True)
    page.locator('label:has-text("Date") input').fill('2026-12-09')
    page.wait_for_timeout(200)
    heading = page.locator('.locum-result h3').first.inner_text()
    check(f'{label} locum: an ordinary Zero day has no missing-rota wording', 'No rota information' not in heading, heading)
    page.get_by_role('button', name='When’s best?').click()
    page.locator('label:has-text("From") input').fill('2026-12-01')
    page.locator('label:has-text("To") input').fill('2026-12-13')
    page.wait_for_timeout(300)
    headings = page.locator('.locum-result h3').all_inner_texts()
    check(f'{label} locum range: dates offered', len(headings) >= 2, str(headings))
    bands = [band(item) for item in headings]
    check(f'{label} locum range: Fine before Tired before Very tired', bands == sorted(bands), str(headings))
    holiday = [item for item in headings if item.startswith('Mon 7 Dec')]
    check(f'{label} locum range: bank holiday result carries the wording', bool(holiday) and 'No rota information for you on Mon 7 Dec (bank holiday)' in holiday[0], str(headings))
    check(f'{label} locum range: no ISO dates or staff ids', not any(re.search(r'\d{4}-\d{2}-\d{2}|\b(anise|bramble|cedar|dale|elder)\b', h) for h in headings), str(headings))
    check(f'{label} locum range: no sideways scroll', no_sideways_scroll(page))
    page.screenshot(path=str(out / f'locum-range-{label}.png'), full_page=True)
    check(f'{label} locum: no page errors', not errors, str(errors))
    context.close()


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    for width, label in [(1280, 'desktop'), (390, 'phone')]:
        training_checks(browser, width, label)
        preferred_order_checks(browser, width, label, 'weekdays')
        preferred_order_checks(browser, width, label, 'weekends')
        locum_checks(browser, width, label)
    browser.close()

print(f"{sum(results)}/{len(results)} checks passed")
sys.exit(0 if all(results) else 1)
