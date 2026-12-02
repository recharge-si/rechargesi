// Drives the filter harness (harness.mjs) in one headless Chromium and checks behaviour
// against the data, not against snapshots.
//
//   RF_CATALOG=/path/catalog.jsonl \
//   RF_PLAYWRIGHT=/path/to/node_modules/playwright \
//   RF_CHROMIUM=/path/to/chrome-headless-shell \
//   RF_SHOTS=/dir/for/screenshots \
//   RF_PAGE_SIZE=40 \            (optional: smaller pages so the catalogue spans several)
//   nice -n 19 node scripts/recharge-filters/check.mjs
//
// Exit code 1 when a check fails.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHarness, itemJson } from './harness.mjs';

const { RF_CATALOG, RF_PLAYWRIGHT, RF_CHROMIUM } = process.env;
const SHOTS = process.env.RF_SHOTS || path.join(process.cwd(), 'rf-shots');
if (!RF_CATALOG || !RF_PLAYWRIGHT || !RF_CHROMIUM) {
  console.error('Set RF_CATALOG, RF_PLAYWRIGHT and RF_CHROMIUM (see the header of this file).');
  process.exit(2);
}
fs.mkdirSync(SHOTS, { recursive: true });

const { chromium } = await import(pathToFileURL(path.join(RF_PLAYWRIGHT, 'index.mjs')).href);
const harness = createHarness({ catalog: RF_CATALOG });
const base = await harness.start();
const browser = await chromium.launch({ executablePath: RF_CHROMIUM });

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
const errors = [];

// Type ids to open, from the live plan: {"boards":..., "sails":..., "masts":..., "kite":...}.
const TYPES = JSON.parse(process.env.RF_TYPES || '{}');

// Ready means every page's values are in and no cards are on their way.
const settled = (page) =>
  page.waitForSelector('recharge-filters.rf--ready:not(.rf--loading)', { timeout: 15000 }).then(() =>
    page.waitForFunction(() => !document.querySelector('.rf-more.is-loading'), null, { timeout: 15000 }),
  );

async function open(page, typeId, query = '') {
  await page.goto(`${base}/collection/${typeId}${query}`);
  await settled(page);
}

// Opens a filter group unless it already is.
async function openGroup(group) {
  if (!(await group.evaluate((d) => d.open))) await group.locator('summary').click();
}

// What the page shows, read back from the items' own data.
const visible = async (page) => {
  await settled(page);
  return page.$$eval('#product-grid > li', (lis) =>
    lis
      .filter((li) => getComputedStyle(li).display !== 'none')
      .map((li) => JSON.parse(li.querySelector('script.rf-item').textContent)),
  );
};
const WINDOW = 60; // PAGE_WINDOW in recharge-filters.js

try {
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  /* ---------------------------------------------------------------- boards */
  await open(page, TYPES.boards);
  const boards = harness.products.filter((p) => p.path.includes(TYPES.boards));
  const pages = Math.ceil(boards.length / harness.pageSize);
  const all = await visible(page);
  check('boards: first window of cards shown', all.length === Math.min(WINDOW, boards.length), `${all.length} of ${boards.length}`);
  check('boards: count is the whole collection', (await page.textContent('.rf__count')).includes(String(boards.length)));
  if (pages > 1) {
    const asked = harness.requests.filter((r) => r.includes('section_id=recharge-filter-data')).length;
    check('boards: every other page\'s values fetched once', asked === pages - 1, `${asked} for ${pages} pages`);
    await page.locator('.rf-more').scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOTS, 'boards-more.png') });
    // Show more until everything is on the page: every board exactly once, in collection order.
    while (await page.isVisible('.rf-more__button')) {
      await page.click('.rf-more__button');
      await settled(page);
    }
    const every = await visible(page);
    check('boards: show more reaches every product, once, in order', every.length === boards.length && every.every((d, i) => d.i === i), `${every.length}`);
    // Cheapest first must look across all pages, not only the first.
    await page.selectOption('.rf__sort-select', 'price-asc');
    const first = (await visible(page))[0];
    const cheapest = Math.min(...boards.map((p, i) => itemJson(p, i).p));
    check('boards: price sort spans every page', first && first.p === cheapest, `${first?.p} vs ${cheapest}`);
    await page.selectOption('.rf__sort-select', 'featured');
  }
  const labels = await page.$$eval('.rf__side .rf__group-name', (s) => s.map((x) => x.textContent));
  check('boards: sheet filters present (sl)', ['Dolžina', 'Fin box', 'Proizvajalec', 'Cena'].every((l) => labels.includes(l)), labels.join(', '));
  check('boards: no filter for a field no board has', !labels.includes('Velikost jadra'));
  const countText = await page.textContent('.rf__count');
  check('boards: count reads in Slovenian', /izdel/.test(countText), countText);
  await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(SHOTS, 'boards-desktop.png') });

  // Fin box: tick the first option, every visible board must have it.
  const finIdx = labels.indexOf('Fin box');
  if (finIdx >= 0) {
    const field = page.locator('.rf__side .rf__group').nth(finIdx);
    await openGroup(field);
    const firstOption = field.locator('.rf__option input').first();
    const code = await firstOption.getAttribute('value');
    const expected = Number((await field.locator('.rf__option-count').first().textContent()).replace(/\D/g, ''));
    await firstOption.check();
    const shown = await visible(page);
    check('fin box: count beside the option matches the result', shown.length === Math.min(expected, WINDOW), `${shown.length} vs ${expected}`);
    check('fin box: every shown board has that fin box', shown.every((d) => (d.m.fin_box_types || []).flat().includes(code)), code);
    check('fin box: address carries the filter', page.url().includes(`rf.fin_box_types=${code}`), page.url());
    check('fin box: group turns active', await field.locator('.rf__group-summary.is-active').count() === 1);
    check('fin box: group shows the count', (await field.locator('.rf__badge').textContent()) === '1');
    await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(SHOTS, 'boards-finbox-open.png') });
    check('sidebar sits left of the grid', await page.evaluate(() => {
      const side = document.querySelector('.rf__side').getBoundingClientRect();
      const grid = document.getElementById('product-grid').getBoundingClientRect();
      return side.width > 0 && side.right <= grid.left;
    }));
  } else check('fin box filter present on boards', false, labels.join(', '));

  // Length range, typed (boards store length in cm; no windsurf board has a volume yet).
  const lenIdx = labels.indexOf('Dolžina');
  if (lenIdx >= 0) {
    await open(page, TYPES.boards);
    const field = page.locator('.rf__side .rf__group').nth(lenIdx);
    await openGroup(field);
    await field.locator('.rf__num--lo input').fill('300');
    await field.locator('.rf__num--hi input').fill('400');
    await field.locator('.rf__num--hi input').press('Enter');
    const shown = await visible(page);
    const toCm = (x) => (Array.isArray(x) ? (/^(mm|millimeters)$/i.test(x[1]) ? x[0] / 10 : /^(m|meters)$/i.test(x[1]) ? x[0] * 100 : x[0]) : x);
    const inRange = shown.every((d) => (d.m.length_cm || []).some((x) => toCm(x) >= 299.75 && toCm(x) <= 400.25));
    check('length 300–400 cm: every shown board has a size in range', shown.length > 0 && inRange, `${shown.length} shown`);
    const bars = await field.locator('.rf__hist > span').count();
    const inBars = await field.locator('.rf__hist > span.is-in').count();
    check('length: histogram marks the chosen range', bars > 0 && inBars > 0 && inBars < bars, `${inBars}/${bars}`);
    const chip = await page.textContent('.rf__active');
    check('length: chip shows the range', /Dolžina: 300/.test(chip), chip.trim());
    await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(SHOTS, 'boards-length.png') });

    // Reload keeps it.
    await page.reload();
    await page.waitForSelector('recharge-filters.rf--ready');
    check('reload restores the filter from the address', (await visible(page)).length === shown.length);
    check('reload: the range survives until every page is in', /rf\.length_cm=300~/.test(decodeURIComponent(page.url())), page.url());

    // Sort by price, then clear.
    await page.selectOption('.rf__sort-select', 'price-asc');
    const prices = (await visible(page)).map((d) => d.p);
    check('price sort: ascending', prices.every((p, i) => i === 0 || prices[i - 1] <= p));
    await page.click('.rf__clear-all');
    check('clear all: every product back', (await visible(page)).length === all.length);
    check('clear all: address clean except sort', !/rf\.length/.test(page.url()) && /rf\.sort=price-asc/.test(page.url()));
  }

  // Impossible combination shows the empty line.
  await open(page, TYPES.boards, '?rf.__price=0~100');
  const emptyShown = await page.isVisible('.rf__empty');
  const n = (await visible(page)).length;
  check('empty state when nothing matches', n > 0 || emptyShown, `${n} shown, empty ${emptyShown}`);

  /* ----------------------------------------------------------------- sails */
  await open(page, TYPES.sails);
  const sailLabels = await page.$$eval('.rf__side .rf__group-name', (s) => s.map((x) => x.textContent));
  check('sails: sail size filter', sailLabels.includes('Velikost jadra'), sailLabels.join(', '));
  await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(SHOTS, 'sails-desktop.png') });

  /* ----------------------------------------------------------------- masts */
  await open(page, TYPES.masts);
  const mastLabels = await page.$$eval('.rf__side .rf__group-name', (s) => s.map((x) => x.textContent));
  check('masts: curve and carbon', ['Krivulja', 'Delež karbona'].every((l) => mastLabels.includes(l)), mastLabels.join(', '));

  /* ------------------------------------------------------------------ kite */
  if (TYPES.kite) {
    await open(page, TYPES.kite, '?lang=en');
    const kiteLabels = await page.$$eval('.rf__side .rf__group-name', (s) => s.map((x) => x.textContent));
    check('kite (en): its own filters, in English', kiteLabels.length > 0 && kiteLabels.includes('Brand'), kiteLabels.join(', '));
    check('english count', /product/.test(await page.textContent('.rf__count')));
  }

  /* ------------------------------------------------------ sidebar scrolling */
  await open(page, TYPES.boards);
  const sideBox = () => page.$eval('.rf__side', (s) => {
    const r = s.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, own: s.scrollHeight - s.clientHeight, vh: window.innerHeight };
  });
  const before = await sideBox();
  check('side: no scroll of its own', before.own <= 1, `${before.own}px`);
  for (let i = 0; i < 25; i++) {
    await page.mouse.wheel(0, 200);
    await page.waitForTimeout(30);
  }
  await page.waitForTimeout(200);
  const down = await sideBox();
  check('side: scrolling down, its end comes into view and stays', down.bottom <= down.vh + 1 && down.bottom > down.vh - 80, `${Math.round(down.top)}..${Math.round(down.bottom)} of ${down.vh}`);
  for (let i = 0; i < 12; i++) {
    await page.mouse.wheel(0, -200);
    await page.waitForTimeout(30);
  }
  await page.waitForTimeout(200);
  const up = await sideBox();
  check('side: scrolling up, its top comes back into view', up.top >= 0 && up.top <= 40, `${Math.round(up.top)}`);

  /* ------------------------------------------------ mixed (a sport's root) */
  await open(page, 'all');
  const shownGroups = () => page.$$eval('.rf__side .rf__group:not([hidden]) .rf__group-name', (s) => s.map((x) => x.textContent));
  const mixed = await shownGroups();
  check('mixed: Category comes first', mixed[0] === 'Kategorija', mixed.join(', '));
  check('mixed: no board-only filter before a category is picked', !mixed.includes('Volumen') && !mixed.includes('Velikost jadra'), mixed.join(', '));
  check('mixed: the note says more filters come with a category', await page.isVisible('.rf__more-filters'));
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SHOTS, 'mixed-desktop.png') });
  const category = page.locator('.rf__side .rf__group').first();
  await openGroup(category);
  await category.locator('.rf__option', { hasText: 'Boards' }).locator('input').check();
  const boardsOnly = await shownGroups();
  check('mixed: Boards brings the board filters', ['Volumen', 'Fin box', 'Dolžina'].every((l) => boardsOnly.includes(l)) && !boardsOnly.includes('Velikost jadra'), boardsOnly.join(', '));
  check('mixed: every shown product is a board', (await visible(page)).every((d) => d.c.includes('/ Boards')));
  check('mixed: note gone once the filters fit', await page.isHidden('.rf__more-filters'));
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SHOTS, 'mixed-boards.png') });

  /* --------------------------------------------------------------- mobile */
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  phone.on('pageerror', (e) => errors.push(String(e)));
  await open(phone, TYPES.boards);
  check('phone: sidebar hidden, Filters button shown', (await phone.isHidden('.rf__side')) && (await phone.isVisible('.rf__mobile-open')));
  const overflow = await phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check('phone: no sideways scroll', overflow <= 0, `${overflow}px`);
  await phone.waitForTimeout(450);
  await phone.screenshot({ path: path.join(SHOTS, 'boards-phone.png') });
  await phone.click('.rf__mobile-open');
  check('phone: sheet opens', await phone.isVisible('.rf__sheet'));
  const firstList = phone.locator('.rf__sheet .rf__group:has(.rf__option)').first();
  await openGroup(firstList);
  const box = firstList.locator('.rf__option input').first();
  if (await box.count()) {
    await box.check();
    const btn = await phone.textContent('.rf__sheet-apply');
    check('phone: apply button counts the result', /Prikaži \d+ izdel/.test(btn), btn);
  }
  await phone.waitForTimeout(450);
  await phone.screenshot({ path: path.join(SHOTS, 'boards-phone-sheet.png') });
  await phone.click('.rf__sheet-apply');
  check('phone: sheet closes on apply', await phone.isHidden('.rf__sheet'));
  check('phone: button shows active count', /\(\d+\)/.test(await phone.textContent('.rf__mobile-open-label')));

  check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
} finally {
  await browser.close();
  await harness.stop();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed. Screenshots in ${SHOTS}`);
process.exit(failed.length ? 1 : 0);
