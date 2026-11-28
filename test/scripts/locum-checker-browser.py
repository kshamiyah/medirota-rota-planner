"""Locum checker page in a real browser (independent tester).

Run `npm run build && npx vite preview --port 5201 --strictPort` first.
Uses the made-up stage3 fixture workspace; screenshots go to /tmp/locum-checker-browser.
Prints one pass/fail line per check and exits non-zero on any failure.
"""
import json
import re
import sys
from datetime import date, timedelta
from pathlib import Path
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[2]
workspace = json.loads((root / 'test/fixtures/stage3-workspace.json').read_text())
out = Path('/tmp/locum-checker-browser')
out.mkdir(parents=True, exist_ok=True)
base = sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:5201/'
doctor = workspace['profile']['staff'][0]
days = workspace['swapFinder']['snapshot']['days'][doctor['id']]
holidays = set(workspace['swapFinder']['settings']['bankHolidays'])
results = []


def check(name, ok, detail=''):
    results.append(ok)
    print(f"{'PASS' if ok else 'FAIL'} {name}{': ' + detail if detail and not ok else ''}")


def heading_dates(page):
    year = 2026
    found = []
    for text in page.locator('.locum-result h3').all_inner_texts():
        match = re.match(r'\w+ (\d{1,2}) (\w+):', text)
        if not match:
            continue
        month = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'].index(match.group(2)) + 1
        found.append(date(year if month >= 11 else year + 1, month, int(match.group(1))).isoformat())
    return found


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    context = browser.new_context(viewport={'width': 1280, 'height': 1000}, timezone_id='Europe/London')
    context.add_init_script(
        "localStorage.setItem('rota-planner.workspace.v1', " + json.dumps(json.dumps(workspace)) + ");"
        "localStorage.setItem('rota-planner.setup-wizard-done.v1', 'yes');"
    )
    page = context.new_page()
    page.clock.set_fixed_time('2026-11-30T12:00:00')
    page.goto(base, wait_until='networkidle')

    nav = page.get_by_role('navigation').get_by_role('button', name='Locum checker')
    check('nav has Locum checker next to Find swaps', nav.count() == 1 and 'Find swaps' in page.get_by_role('navigation').inner_text())
    nav.click()
    check('page heading', page.get_by_role('heading', name='Locum checker').count() == 1)

    # Is this date OK? A night on Sat 5 Dec, the day after the doctor's two nights.
    page.locator('label:has-text("Date") input').fill('2026-12-05')
    card = page.locator('.locum-result').first
    card.wait_for()
    text = card.inner_text()
    check('one-date verdict shows', bool(re.match(r'Saturday 5 December: (Fine|Tired|Very tired)', card.locator('h3').inner_text())), card.locator('h3').inner_text())
    check('15 days in the strip', card.locator('.strain-day').count() == 15, str(card.locator('.strain-day').count()))
    check('shapes show', bool(re.search(r'[●▲■] (Fine|Tired|Very tired) to [●▲■] (Fine|Tired|Very tired)', text)))
    check('decision-aid line shows', 'This shows the pattern of the rota, not how anyone actually feels.' in text)
    check('no scores in the card', not re.search(r'\d+\.\d|workload|debt', text, re.I), text[:200])
    check('rule warnings or a no-warnings line', card.locator('.notice.warn').count() > 0 or 'No added rule warnings.' in text)
    page.screenshot(path=str(out / 'one-date-desktop.png'), full_page=True)

    # When's best? Default range is the next 6 weeks.
    page.get_by_role('button', name='When’s best?').click()
    check('range defaults to 6 weeks', page.locator('label:has-text("From") input').input_value() == '2026-11-30' and page.locator('label:has-text("To") input').input_value() == '2027-01-11')
    page.locator('.locum-result').first.wait_for()
    listed = heading_dates(page)
    free = lambda d: (days.get(d, {}).get('status') == 'zero') or (d in holidays and days.get(d, {}).get('status', 'blank') == 'blank')
    check('range lists dates', len(listed) > 0, str(listed))
    check('only free dates listed', all(free(d) for d in listed), str([d for d in listed if not free(d)]))
    warned = [bool(c.locator('.notice.warn').count()) for c in page.locator('.locum-result').all()]
    check('clean dates before warned ones', warned == sorted(warned), str(warned))
    check('shapes and decision-aid line in range results', page.locator('.locum-result').first.inner_text().count('This shows the pattern of the rota') == 1)
    page.screenshot(path=str(out / 'range-desktop.png'), full_page=True)

    page.locator('label:has-text("Shift") select').select_option(label='Long day')
    page.wait_for_timeout(300)
    long_listed = heading_dates(page)
    night_end_mornings = [(date.fromisoformat(d) + timedelta(days=1)).isoformat() for d, v in days.items() if v.get('status') == 'night']
    check('long day: no morning a night ends', len(long_listed) > 0 and not any(d in long_listed for d in night_end_mornings), str(long_listed))
    check('long day: only free dates', all(free(d) for d in long_listed), str(long_listed))

    # A custom twilight from the day job type.
    page.locator('label:has-text("Shift") select').select_option(label='Day job')
    page.locator('label:has-text("Starts") input').fill('17:00')
    page.locator('label:has-text("Ends") input').fill('23:00')
    page.wait_for_timeout(300)
    twilight = heading_dates(page)
    check('twilight range lists free dates', len(twilight) > 0 and all(free(d) for d in twilight), str(twilight))

    # Phone width.
    page.set_viewport_size({'width': 390, 'height': 844})
    page.get_by_role('button', name='Is this date OK?').click()
    page.wait_for_timeout(300)
    overflow = page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth')
    check('no page-wide sideways scroll at phone width', overflow <= 1, str(overflow))
    controls_fit = page.evaluate("[...document.querySelectorAll('.locum-controls .field, .locum-controls .seg')].every(el => el.getBoundingClientRect().right <= window.innerWidth + 1)")
    check('controls fit at phone width', controls_fit)
    check('strip readable at phone width', page.locator('.strain-strip').first.is_visible())
    page.screenshot(path=str(out / 'one-date-phone.png'), full_page=True)
    browser.close()

print(f"{sum(results)}/{len(results)} checks passed")
sys.exit(0 if all(results) else 1)
