"""Find swaps: check options together and two-step options in a real browser (independent tester).

Run `npm run build && npx vite preview --port 5201 --strictPort` first.
Uses the made-up stage3 fixture workspace, renamed to made-up doctors, with two small changes so a
two-step option appears. Screenshots go to /tmp/stage-b-browser.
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
# Dr Vale has two nights that match Dr Rowan's, but works a long day on the first of Dr Rowan's nights.
days['elder']['2026-12-03'] = {'status': 'longDay', 'activity': 'Ward Alpha', 'sessions': ['am', 'pm', 'eve']}
for date in ['2026-12-03', '2026-12-04']:
    days['bramble'][date] = {'status': 'zero', 'activity': 'Zero Day', 'sessions': ['am']}
for date in ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25']:
    days['elder'][date] = {'status': 'zero', 'activity': 'Zero Day', 'sessions': ['am']}

out = Path('/tmp/stage-b-browser')
out.mkdir(parents=True, exist_ok=True)
base = sys.argv[1] if len(sys.argv) > 1 else 'http://localhost:5201/'
results = []


def check(name, ok, detail=''):
    results.append(ok)
    print(f"{'PASS' if ok else 'FAIL'} {name}{': ' + detail if detail and not ok else ''}")


def footer(page, label):
    page.locator('.swap-wizard-footer').get_by_role('button', name=label, exact=True).click()


def search(page, dates, months_ahead=0):
    """Run a Find swaps search for Dr Rowan on the given dates with default answers."""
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


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    context = browser.new_context(viewport={'width': 1280, 'height': 1000}, timezone_id='Europe/London')
    context.add_init_script(
        "localStorage.setItem('rota-planner.workspace.v1', " + json.dumps(json.dumps(workspace)) + ");"
        "localStorage.setItem('rota-planner.setup-wizard-done.v1', 'yes');"
    )
    page = context.new_page()
    page.clock.set_fixed_time('2026-11-20T12:00:00')
    page.goto(base, wait_until='networkidle')
    page.get_by_role('navigation').get_by_role('button', name='Find swaps').click()

    # First search: Mon 30 Nov long day. Add two of its options.
    search(page, ['2026-11-30'])
    rows = page.locator('.swap-option-row')
    check('first search lists options', rows.count() >= 2, str(rows.count()))
    for index in range(2):
        rows.nth(index).click()
        page.locator('.swap-option-detail').get_by_role('button', name='Add to check').click()
    items = page.locator('.swap-check-item')
    labels = items.all_inner_texts()
    check('two options in the list', items.count() == 2, str(labels))
    check('list uses S1 references', [text.split(' ')[0] for text in labels] == ['S1-1', 'S1-2'], str(labels))
    check('list shows the date and option', all('Mon 30 Nov' in text for text in labels), str(labels))
    together = page.locator('.swap-check-together')
    together.get_by_role('button', name='Check together').click()
    verdict = together.locator('.swap-check-result').inner_text()
    conflict = "Can't do both: S1-1 and S1-2 both move your Ward Alpha long day on Mon 30 Nov"
    check('same-search options cannot both happen', "Can't do all of these" in verdict, verdict)
    check('one plain conflict line with references', verdict.count("Can't do both") == 1 and conflict in verdict, verdict)
    page.screenshot(path=str(out / '1-first-search-checked.png'), full_page=True)

    items.nth(1).get_by_role('button', name='Remove').click()
    check('remove leaves one option', page.locator('.swap-check-item').count() == 1)
    check('Check together needs two options', not together.get_by_role('button', name='Check together').is_enabled())
    check('old result cleared after remove', page.locator('.swap-check-result').count() == 0 or conflict not in page.locator('.swap-check-result').inner_text())

    # Second search: Dr Rowan's two nights on Thu 3 and Fri 4 Dec.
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
    check('no-options message points to the two-step options', page.get_by_text('No one-step options found').count() == 1 and page.get_by_text('No swap options found').count() == 0)
    check('list kept across searches', page.locator('.swap-check-item').count() == 1)
    two = page.locator('.swap-two-steps')
    card = two.locator('.swap-two-step').first
    text = card.inner_text()
    lines = [line for line in text.split('\n') if line.strip()]
    check('two-step heading', 'Option T1 · Two steps' in text, text[:120])
    first = next((i for i, line in enumerate(lines) if line.startswith('First: ')), -1)
    then = next((i for i, line in enumerate(lines) if line.startswith('Then: ')), -1)
    check('first step names who covers the colleague\'s own shift', first >= 0 and "Dr Ellis covers Dr Vale's Ward Alpha long day on Thu 3 Dec" in lines[first], str(lines))
    check('then step names who takes your nights', then > first >= 0 and 'Dr Vale takes your' in lines[then] and 'Thu 3 Dec to Fri 4 Dec' in lines[then], str(lines))
    check('two-step card never says Straight swap', 'Straight swap' not in text and 'Direct swap' not in text, text)
    page.screenshot(path=str(out / '2-two-steps.png'), full_page=True)
    card.get_by_role('button', name='Add to check').click()
    labels = page.locator('.swap-check-item').all_inner_texts()
    check('two-step option added with a T reference', [text.split(' ')[0] for text in labels] == ['S1-1', 'S2-T1'], str(labels))
    together.get_by_role('button', name='Check together').click()
    verdict = together.locator('.swap-check-result').inner_text()
    check('options from two searches checked together', bool(re.match(r"(Work together|Work together, with alerts|Can't do all of these)", verdict)), verdict)
    check('no repeated lines in the result', len(set(verdict.split('\n'))) == len(verdict.split('\n')), verdict)
    print('  together result:', verdict.replace('\n', ' | ')[:400])
    page.screenshot(path=str(out / '3-together-desktop.png'), full_page=True)

    # Phone width.
    page.set_viewport_size({'width': 390, 'height': 844})
    page.wait_for_timeout(300)
    check('no sideways scroll at 390px', no_sideways_scroll(page))
    for selector in ['.swap-check-together', '.swap-two-step']:
        box = page.locator(selector).first.bounding_box()
        check(f'{selector} fits the phone width', box is not None and box['x'] >= 0 and box['x'] + box['width'] <= 390, str(box))
    remove = page.locator('.swap-check-item').first.get_by_role('button', name='Remove').bounding_box()
    check('Remove button inside the screen', remove is not None and remove['x'] + remove['width'] <= 390, str(remove))
    page.screenshot(path=str(out / '4-phone.png'), full_page=True)
    browser.close()

sys.exit(0 if all(results) else 1)
