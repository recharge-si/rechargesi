// Static harness for the collection filters. No Shopify CLI, no npm install in the theme.
//
// Renders snippets/recharge-filters.liquid with a tiny Liquid subset (enough for that one file;
// throws on a missing translation key), emulates what snippets/recharge-filter-item.liquid
// outputs per product from a catalogue export, and serves the theme's own CSS and JS. Nothing
// leaves localhost.
//
//   RF_CATALOG=/path/catalog.jsonl node scripts/recharge-filters/harness.mjs
//   http://127.0.0.1:4848/collection/<type id>?lang=sl
//
// Paging is emulated like the theme does it, with a smaller page so a test catalogue spans
// several pages (RF_PAGE_SIZE, default 250): `?page=N` renders page N, and the Section Rendering
// API is answered for `section_id=recharge-filter-data` (values only) and `section_id=main`
// (the grid's cards).
//
// The catalogue export is JSON lines from the hub's catalog_product / catalog_variant tables:
//   { t, v, img, path, pm: { "recharge.key": {type, value} }, variants: [{ price, a, mf: {...} }] }
// Metafield values are stored as Shopify returns them (value as a string), which is what the
// Liquid `json` filter is emulated from.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const readJsonc = (file) => JSON.parse(read(file).replace(/^\s*\/\*[\s\S]*?\*\//, ''));

const filters = JSON.parse(read('scripts/recharge-filters/filters.json'));
const locales = { en: readJsonc('locales/en.default.json'), sl: readJsonc('locales/sl.json') };

export function loadCatalog(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l))
    .map((p) => ({ ...p, path: typeof p.path === 'string' ? JSON.parse(p.path) : p.path || [] }));
}

/* ---------------------------------------------------------------- tiny Liquid */

function t(lang, key, args = {}) {
  let v = key.split('.').reduce((o, k) => (o == null ? o : o[k]), locales[lang]);
  if (v === undefined) throw new Error(`Missing translation ${lang}: ${key}`);
  if (typeof v === 'object') {
    const n = Number(args.count);
    const cat = new Intl.PluralRules(lang).select(n);
    v = v[cat] ?? v.other;
    if (v === undefined) throw new Error(`Missing plural ${cat} for ${lang}: ${key}`);
  }
  return v.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name) => String(args[name] ?? ''));
}

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function expression(expr, ctx) {
  const parts = expr.split('|').map((s) => s.trim());
  let value;
  const head = parts.shift();
  const lit = /^'([^']*)'$/.exec(head);
  if (lit) value = lit[1];
  else value = head.split('.').reduce((o, k) => (o == null ? o : o[k]), ctx);
  for (const f of parts) {
    const [name, rest] = f.split(/:(.*)/s).map((s) => s && s.trim());
    const args = {};
    for (const m of (rest || '').matchAll(/(\w+):\s*('([^']*)'|[\w.]+)/g)) args[m[1]] = m[3] ?? m[2];
    if (name === 't') value = t(ctx.lang, value, args);
    else if (name === 'json') value = JSON.stringify(value);
    else if (name === 'escape') value = escapeHtml(value);
    else if (name === 'asset_url') value = `/assets/${value}`;
    else if (name === 'stylesheet_tag') value = `<link rel="stylesheet" href="${value}">`;
    else if (name === 'inline_asset_content') value = read(`assets/${value}`);
    else throw new Error(`Harness Liquid: no filter ${name}`);
  }
  return value ?? '';
}

function renderLiquid(src, ctx) {
  let out = src.replace(/\{%-?\s*doc\s*-?%\}[\s\S]*?\{%-?\s*enddoc\s*-?%\}/g, '');
  out = out.replace(/\{%-?\s*comment\s*-?%\}[\s\S]*?\{%-?\s*endcomment\s*-?%\}/g, '');
  out = out.replace(/\{%-?\s*capture (\w+)\s*-?%\}([\s\S]*?)\{%-?\s*endcapture\s*-?%\}/g, (_, name, body) => {
    ctx[name] = renderLiquid(body, ctx);
    return '';
  });
  out = out.replace(/\{%-?\s*render '([\w-]+)'\s*-?%\}/g, (_, name) => renderLiquid(read(`snippets/${name}.liquid`), ctx));
  out = out.replace(/\{\{-?\s*([\s\S]*?)\s*-?\}\}/g, (_, expr) => expression(expr, ctx));
  if (/\{%|\{\{/.test(out)) throw new Error(`Harness Liquid: unsupported tag left in output: ${out.match(/\{[%{][^\n]*/)[0]}`);
  return out;
}

/* --------------------------------------------- what recharge-filter-item emits */

function liquidValue(mf) {
  const { type, value } = mf;
  if (type === 'dimension' || type === 'volume' || type === 'weight') {
    const m = JSON.parse(value);
    return [Number(m.value), m.unit];
  }
  if (type.startsWith('list.')) return JSON.parse(value);
  if (type === 'boolean') return value === true || value === 'true';
  if (type === 'number_integer' || type === 'number_decimal') return Number(value);
  return value;
}

export function itemJson(product, index = 0) {
  const typeId = product.path[product.path.length - 1];
  const keys = filters.keysByType[typeId] || [];
  const variants = product.variants || [];
  const m = {};
  for (const entry of keys) {
    const [scope, key] = [entry[0], entry.slice(2)];
    const full = `recharge.${key}`;
    const values = [];
    if (scope === 'p') {
      if (product.pm?.[full]) values.push(liquidValue(product.pm[full]));
    } else {
      for (const v of variants) if (v.mf?.[full]) values.push(liquidValue(v.mf[full]));
    }
    m[key] = values;
  }
  const prices = variants.map((v) => Number(v.price)).filter(Number.isFinite);
  return {
    id: product.id ?? index + 1,
    i: index,
    u: `/products/${index + 1}`,
    c: product.c || '',
    v: product.v,
    p: prices.length ? Math.min(...prices) : 0,
    a: variants.some((v) => v.a),
    t: product.t,
    m,
  };
}

/* ----------------------------------------------------------------------- page */

function cardItem(p, index, lang) {
  const data = itemJson(p, index);
  const price = (data.p / 100).toLocaleString(lang === 'sl' ? 'sl-SI' : 'en', { style: 'currency', currency: 'EUR' });
  return `<li class="hgrid__item"><div class="hcard">${
    p.img ? `<img src="${escapeHtml(p.img)}&width=300" alt="" loading="lazy" width="300" height="300">` : '<div class="hcard__ph"></div>'
  }<p class="hcard__title">${escapeHtml(p.t)}</p><p class="hcard__price">${price}${data.a ? '' : ' · sold out'}</p></div>
<script type="application/json" class="rf-item">${JSON.stringify(data).replace(/</g, '\\u003c')}</script></li>`;
}

/* One page of a collection: [first index, its products]. */
function pageOf(products, n, size) {
  const from = (n - 1) * size;
  return [from, products.slice(from, from + size)];
}

/* What the Section Rendering API would answer for this page. */
export function sectionHtml({ products, lang, sectionId, n, size }) {
  const [from, slice] = pageOf(products, n, size);
  if (sectionId === 'recharge-filter-data') {
    return `<div id="shopify-section-recharge-filter-data"><div class="rf-data" data-page="${n}">${slice
      .map((p, i) => `<script type="application/json" class="rf-item">${JSON.stringify(itemJson(p, from + i)).replace(/</g, '\\u003c')}</script>`)
      .join('')}</div></div>`;
  }
  return `<div id="shopify-section-${sectionId}"><div class="collection page-width"><ul id="product-grid" class="hgrid">${slice
    .map((p, i) => cardItem(p, from + i, lang))
    .join('\n')}</ul></div></div>`;
}

export function page({ products, lang, title, n = 1, size = 250 }) {
  const pages = Math.max(1, Math.ceil(products.length / size));
  const ctx = {
    lang,
    grid_id: 'product-grid',
    section_id: 'main',
    total: products.length,
    paginate: { current_page: n, pages },
    request: { locale: { iso_code: lang } },
    cart: { currency: { iso_code: 'EUR' } },
  };
  const toolbar = renderLiquid(read('snippets/recharge-filters.liquid'), ctx);
  const [from, slice] = pageOf(products, n, size);
  const items = slice.map((p, i) => cardItem(p, from + i, lang)).join('\n');
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>:root{--page-width:120rem;--color-foreground:18,18,18;--color-background:255,255,255;--font-body-family:Assistant,sans-serif}
html{font-size:62.5%}body{margin:0;font-family:var(--font-body-family);font-size:1.6rem;color:rgb(var(--color-foreground));background:#fff}
.page-width{max-width:var(--page-width);margin:0 auto;padding:0 1.5rem}@media (min-width:750px){.page-width{padding:0 5rem}}
h1{font-size:3rem;margin:2rem 0 0}
.hgrid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:1.6rem;list-style:none;margin:0;padding:0}@media (max-width:1399px){.hgrid{grid-template-columns:repeat(3,minmax(0,1fr))}}@media (max-width:749px){.hgrid{grid-template-columns:repeat(2,minmax(0,1fr))}}
.hcard img,.hcard__ph{width:100%;aspect-ratio:1;object-fit:contain;background:#f3f3f3;display:block}.hcard__title{font-weight:700;font-size:1.4rem;margin:.8rem 0 .2rem}.hcard__price{margin:0;font-size:1.3rem}
</style>
<link rel="stylesheet" href="/assets/base.css"><link rel="stylesheet" href="/assets/recharge.css">
</head><body><main><div class="page-width"><h1>${escapeHtml(title)}</h1></div>
<div class="rf-layout page-width">
${toolbar}
<div class="product-grid-container"><div class="collection page-width"><ul id="product-grid" class="hgrid">
${items}
</ul></div></div></div></main></body></html>`;
}

export function createHarness({ catalog, port = 4848, pageSize = Number(process.env.RF_PAGE_SIZE) || 250 }) {
  const products = loadCatalog(catalog);
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    try {
      if (url.pathname.startsWith('/assets/')) {
        const file = path.join(ROOT, 'assets', path.basename(url.pathname));
        if (!fs.existsSync(file)) {
          res.writeHead(404).end();
          return;
        }
        const type = file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'image/svg+xml';
        res.writeHead(200, { 'content-type': type }).end(fs.readFileSync(file));
        return;
      }
      const m = /^\/collection\/([\w]+)$/.exec(url.pathname);
      if (m) {
        const typeId = m[1];
        // `all`: every product, a mixed collection like a sport's root.
        const inType = typeId === 'all' ? products : products.filter((p) => p.path.includes(typeId));
        const lang = url.searchParams.get('lang') === 'en' ? 'en' : 'sl';
        const n = Math.max(1, Number(url.searchParams.get('page')) || 1);
        const sectionId = url.searchParams.get('section_id');
        const html = sectionId
          ? sectionHtml({ products: inType, lang, sectionId, n, size: pageSize })
          : page({ products: inType, lang, title: `${typeId} (${inType.length})`, n, size: pageSize });
        requests.push(url.pathname + url.search);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
        return;
      }
      res.writeHead(404).end('not found');
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain' }).end(String(error.stack || error));
    }
  });
  return {
    products,
    pageSize,
    requests,
    start: () => new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(`http://127.0.0.1:${port}`))),
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const catalog = process.env.RF_CATALOG;
  if (!catalog) {
    console.error('Set RF_CATALOG to a catalogue export (see the header of this file).');
    process.exit(2);
  }
  const h = createHarness({ catalog });
  console.log(`Serving on ${await h.start()}/collection/<type id>?lang=sl`);
}
