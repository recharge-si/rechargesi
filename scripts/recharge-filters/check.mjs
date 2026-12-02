// Drives the filter harness (harness.mjs) in one headless Chromium and checks behaviour
// against the data, not against snapshots.
//
//   RF_CATALOG=/path/catalog.jsonl \
//   RF_PLAYWRIGHT=/path/to/node_modules/playwright \
//   RF_CHROMIUM=/path/to/chrome-headless-shell \
//   RF_SHOTS=/dir/for/screenshots \
//   nice -n 19 node scripts/recharge-filters/check.mjs
//
// Exit code 1 when a check fails.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHarness } from './harness.mjs';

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

async function open(page, typeId, query = '') {
  await page.goto(`${base}/collection/${typeId}${query}`);
  await page.waitForSelector('recharge-filters.rf--ready', { timeout: 10000 });
}

// Opens a filter group unless it already is.
async function openGroup(group) {
  if (!(await group.evaluate((d) => d.open))) await group.locator('summary').click();
}

// What the page shows, read back from the items' own data.
const visible = (page) =>
  page.$$eval('#product-grid > li', (lis) =>
    lis
      .filter((li) => getComputedStyle(li).display !== 'none')
      .map((li) => JSON.parse(li.querySelector('script.rf-item').textContent)),
  );

try {
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  /* ---------------------------------------------------------------- boards */
  await open(page, TYPES.boards);
  const all = await visible(page);
  check('boards: every product shown at first', all.length === harness.products.filter((p) => p.path.includes(TYPES.boards)).length, `${all.length}`);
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
    check('fin box: count beside the option matches the result', shown.length === expected, `${shown.length} vs ${expected}`);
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
