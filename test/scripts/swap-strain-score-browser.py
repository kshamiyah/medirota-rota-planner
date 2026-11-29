"""Swap strain score round in a real browser (independent tester).

Run `npm run build && npx vite preview --port 5202 --strictPort` first.
Uses the made-up stage3 fixture workspace, renamed to made-up doctors, with the same small changes as
stage-b-check-together-browser.py so a two-step option appears. Screenshots go to /tmp/swap-strain-browser.
Prints one pass/fail line per check and exits non-zero on any failure.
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
days = workspace['swapFinder']['snapshot']['days']
days['elder']['2026-12-03'] = {'status': 'longDay', 'activity': 'Ward Alpha', 'sessions': ['am', 'pm', 'eve']}
for date in ['2026-12-03', '2026-12-04']:
    days['bramble'][date] = {'status': 'zero', 'activity': 'Zero Day', 'sessions': ['am']}
for date in ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25']:
    days['elder'][date] = {'status': 'zero', 'activity': 'Zero Day', 'sessions': ['am']}

out = Path('/tmp/swap-strain-browser')
out.mkdir(parents=True, exist_ok=True)
base = sys.argv[1] if len(sys.argv) > 1 else 'http://localhost:5202/'
results = []
HEADLINE = re.compile(r"^Dr \w+( and Dr \w+)? covers? you\b.*\.$")
SCORE = re.compile(r'^Strain: (🟢 Low|🟡 Medium|🔴 High)\. ')
PERSON = re.compile(r'^Dr \w+: [●▲■] ')


def check(name, ok, detail=''):
    results.append(ok)
    print(f"{'PASS' if ok else 'FAIL'} {name}{': ' + detail if detail and not ok else ''}")


def footer(page, label):
    page.locator('.swap-wizard-footer').get_by_role('button', name=label, exact=True).click()


def search(page, dates, months_ahead=0):
    picker = page.locator('input[list="swap-doctors"]')
    if picker.count() == 0 or not picker.is_visible():
        page.get_by_role('button', name='Search for someone else').click()
    picker.fill('Dr Rowan')
    footer(page, 'Next')
    for _ in range(months_ahead):
        page.get_by_role('button', name='Next month').click()
    for date in dates:
        page.locator(f'[data-swap-date="{date}"]').click()
    for _ in range(8):
        found = page.locator('.swap-wizard-footer').get_by_role('button', name='Find swaps', exact=True)
        if found.count():
            found.click()
            break
        skip = page.locator('.swap-wizard-footer').get_by_role('button', name='Skip', exact=True)
        (skip if skip.count() else page.locator('.swap-wizard-footer').get_by_role('button', name='Next', exact=True)).click()
    page.locator('.swap-results').wait_for(timeout=60000)


def no_sideways_scroll(page):
    return page.evaluate('document.documentElement.scrollWidth <= document.documentElement.clientWidth')


def check_cards(page, label):
    rows = page.locator('.swap-option-row')
    check(f'{label}: options listed', rows.count() >= 1, str(rows.count()))
    for index in range(rows.count()):
        row = rows.nth(index)
        headlines = row.locator('.swap-headline').all_inner_texts()
        scores = row.locator('.strain-line').all_inner_texts()
        check(f'{label}: row {index + 1} has one plain headline', len(headlines) == 1 and bool(HEADLINE.match(headlines[0])), str(headlines))
        check(f'{label}: row {index + 1} has one score line', len(scores) == 1 and bool(SCORE.match(scores[0])), str(scores))
        check(f'{label}: row {index + 1} has no per-person lines', not re.search(r'[●▲■]', row.inner_text()), row.inner_text())
    detail = page.locator('.swap-option-detail')
    scores = detail.locator('.strain-score').all_inner_texts()
    check(f'{label}: open card has one score line', len(scores) == 1 and bool(SCORE.match(scores[0])), str(scores))
    check(f'{label}: open card score matches its row', scores[:1] == page.locator('.swap-option-row[aria-current="true"] .strain-line').all_inner_texts(), str(scores))
    everyone = detail.locator('details.swap-everyone')
    lines = detail.locator('.strain-line')
    inside = detail.locator('details.swap-everyone .strain-line')
    check(f'{label}: per-person lines only under "Show everyone\'s changes"', lines.count() > 0 and lines.count() == inside.count(), f'{lines.count()} {inside.count()}')
    check(f'{label}: per-person lines hidden until opened', not inside.first.is_visible())
    everyone.locator('summary').click()
    shown = inside.all_inner_texts()
    check(f'{label}: per-person lines show when opened', all(PERSON.match(line) for line in shown) and inside.first.is_visible(), str(shown))
    everyone.locator('summary').click()


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    context = browser.new_context(viewport={'width': 1280, 'height': 1000}, timezone_id='Europe/London')
    context.add_init_script(
        "localStorage.setItem('rota-planner.workspace.v1', " + json.dumps(json.dumps(workspace)) + ");"
        "localStorage.setItem('rota-planner.setup-wizard-done.v1', 'yes');"
    )
    page = context.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.clock.set_fixed_time('2026-11-20T12:00:00')
    page.goto(base, wait_until='networkidle')
    page.get_by_role('navigation').get_by_role('button', name='Find swaps').click()

    search(page, ['2026-11-30'])
    check_cards(page, 'desktop')
    page.screenshot(path=str(out / '1-find-swaps-desktop.png'), full_page=True)

    page.set_viewport_size({'width': 390, 'height': 844})
    page.wait_for_timeout(300)
    check('find swaps: no sideways scroll at 390px', no_sideways_scroll(page))
    rows_fit = page.evaluate("[...document.querySelectorAll('.swap-option-row')].every(el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth + 1; })")
    check('find swaps: option rows fit at 390px', rows_fit)
    page.locator('.swap-option-row').first.click()
    page.wait_for_timeout(300)
    check_cards(page, 'phone')
    page.screenshot(path=str(out / '2-find-swaps-phone.png'), full_page=True)
    page.set_viewport_size({'width': 1280, 'height': 1000})

    # Two nights on Thu 3 and Fri 4 Dec give a two-step option.
    page.get_by_role('button', name='Change my answers').click()
    if page.locator('input[list="swap-doctors"]').count() and page.locator('input[list="swap-doctors"]').is_visible():
        footer(page, 'Next')
    page.locator('[data-swap-date="2026-11-30"]').click()
    page.get_by_role('button', name='Next month').click()
    page.locator('[data-swap-date="2026-12-03"]').click()
    page.locator('[data-swap-date="2026-12-04"]').click()
    for _ in range(8):
        found = page.locator('.swap-wizard-footer').get_by_role('button', name='Find swaps', exact=True)
        if found.count():
            found.click()
            break
        skip = page.locator('.swap-wizard-footer').get_by_role('button', name='Skip', exact=True)
        (skip if skip.count() else page.locator('.swap-wizard-footer').get_by_role('button', name='Next', exact=True)).click()
    page.locator('.swap-two-steps').wait_for(timeout=60000)
    card = page.locator('.swap-two-step').first
    headline = card.locator('.swap-headline').all_inner_texts()
    scores = card.locator('.strain-score').all_inner_texts()
    check('two-step card: one plain headline', len(headline) == 1 and bool(HEADLINE.match(headline[0])), str(headline))
    check('two-step card: one score line', len(scores) == 1 and bool(SCORE.match(scores[0])), str(scores))
    lines = card.locator('.strain-line')
    check('two-step card: per-person lines only under "Show everyone\'s changes"', lines.count() == card.locator('details.swap-everyone .strain-line').count())
    check('two-step card: First before Then', card.inner_text().find('First: ') < card.inner_text().find('Then: ') and 'First: ' in card.inner_text())
    page.screenshot(path=str(out / '3-two-step-desktop.png'), full_page=True)

    # Locum checker strip at phone width, with the chosen date in view.
    page.get_by_role('navigation').get_by_role('button', name='Locum checker').click()
    page.set_viewport_size({'width': 390, 'height': 844})
    for chosen in ['2026-12-05', '2026-12-12']:
        page.locator('label:has-text("Date") input').fill(chosen)
        page.locator('.locum-result').first.wait_for()
        page.wait_for_timeout(300)
        check(f'locum {chosen}: no sideways scroll at 390px', no_sideways_scroll(page))
        strip = page.locator('.strain-strip').first.bounding_box()
        check(f'locum {chosen}: strip fits 390px', strip is not None and strip['x'] >= 0 and strip['x'] + strip['width'] <= 391, str(strip))
        selected = page.locator('.strain-strip [aria-current="date"]')
        box = selected.first.bounding_box() if selected.count() == 1 else None
        check(f'locum {chosen}: chosen date marked once', selected.count() == 1 and 'strain-day-selected' in (selected.first.get_attribute('class') or ''))
        check(f'locum {chosen}: chosen date in view', box is not None and box['x'] >= 0 and box['x'] + box['width'] <= 391, str(box))
        layout = page.evaluate("""() => {
          const card = document.querySelector('.locum-result').getBoundingClientRect();
          const days = [...document.querySelectorAll('.strain-strip .strain-day')].map(el => el.getBoundingClientRect());
          return { rows: new Set(days.map(r => Math.round(r.top))).size, inside: days.every(r => r.bottom <= card.bottom + 1 && r.right <= card.right + 1) };
        }""")
        check(f'locum {chosen}: strip wraps to at most two rows inside the card', layout['rows'] <= 2 and layout['inside'], str(layout))
        page.screenshot(path=str(out / f'4-locum-phone-{chosen}.png'), full_page=True)
    check('no page errors', not errors, str(errors))
    browser.close()

print(f"{sum(results)}/{len(results)} checks passed")
sys.exit(0 if all(results) else 1)
