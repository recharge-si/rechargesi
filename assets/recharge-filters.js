/*
 * Collection filters that run in the browser (snippets/recharge-filters.liquid).
 *
 * Every grid item carries its own values in a <script class="rf-item">. The page renders up to
 * 250 products (Liquid's maximum per page); for a larger collection the other pages' values come
 * from sections/recharge-filter-data.liquid through the Section Rendering API, so the filters
 * and counts cover the whole collection. The grid shows the first PAGE_WINDOW matches with a
 * "Show more" button; cards of products from other pages are fetched (one request per page of
 * 250, cached) only when they are about to be shown.
 *
 * The filters shown are the ones the collection's products actually have values for, so there
 * is no store-wide cap like Search & Discovery's 25. On a mixed collection a Category filter
 * (the next level of the catalogue path below what every product shares) comes first, and a
 * field filter appears only once most of the remaining products have that field (RELEVANT). Within one filter the choices are OR, across
 * filters AND; a variant field matches when any variant matches.
 *
 * Desktop (990px+) shows the filters as a sticky sidebar of collapsible groups next to the grid;
 * below that the same groups move into a drawer opened from a Filters button. A range filter
 * draws how the products spread over it (what the other filters leave), a long list can be
 * searched.
 *
 * State lives in the address (rf.<key>=a|b, rf.<key>=lo~hi, rf.sort=...) so a filtered page can
 * be shared and survives a reload. Without JavaScript the page shows its 250 with page links.
 */
(() => {
  if (customElements.get('recharge-filters')) return;

  const DESKTOP = window.matchMedia('(min-width: 990px)');
  const VISIBLE_OPTIONS = 8; // a longer list shows "Show all"
  const SEARCH_FROM = 10; // a list this long gets a search box
  const OPEN_GROUPS = 5; // groups open on first load (plus any that are active)
  const BINS = 24; // bars in a range's histogram
  const PAGE_WINDOW = 60; // cards shown at first and added by "Show more"
  // A product-field filter shows only when at least this share of the products the other
  // filters leave are of a type that has the field (filled in or not): on a mixed collection
  // (Windsurf: boards, sails, masts) Volume waits until Category = Boards, instead of offering
  // a board field for a sail. Applicability, not filled values, so a field whose data is still
  // being filled in does not vanish.
  const RELEVANT = 0.9;
  const GENERAL = new Set(['__category', '__vendor', '__price', '__availability']);
  const DATA_SECTION = 'recharge-filter-data';

  // Units to a common base per dimension: length cm, volume l, weight kg.
  const UNITS = {
    mm: ['len', 0.1], millimeters: ['len', 0.1],
    cm: ['len', 1], centimeters: ['len', 1],
    m: ['len', 100], meters: ['len', 100],
    in: ['len', 2.54], inches: ['len', 2.54],
    ft: ['len', 30.48], feet: ['len', 30.48],
    ml: ['vol', 0.001], milliliters: ['vol', 0.001],
    cl: ['vol', 0.01], centiliters: ['vol', 0.01],
    l: ['vol', 1], liters: ['vol', 1],
    g: ['mass', 0.001], grams: ['mass', 0.001],
    kg: ['mass', 1], kilograms: ['mass', 1],
    lb: ['mass', 0.453592], pounds: ['mass', 0.453592],
    oz: ['mass', 0.0283495], ounces: ['mass', 0.0283495],
  };
  const unitInfo = (u) => UNITS[String(u || '').toLowerCase()];

  function convert(value, unit, target) {
    const from = unitInfo(unit);
    const to = unitInfo(target);
    if (!from || !to || from[0] !== to[0]) return value;
    return (value * from[1]) / to[1];
  }

  const humanize = (code) => {
    const text = String(code).replace(/[_-]+/g, ' ').trim();
    return text.charAt(0).toUpperCase() + text.slice(1);
  };

  class RechargeFilters extends HTMLElement {
    connectedCallback() {
      if (this.ready) return;
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => this.init(), { once: true });
      } else {
        this.init();
      }
    }

    init() {
      if (this.ready) return;
      this.ready = true;
      this.grid = document.getElementById(this.dataset.grid);
      if (!this.grid) return;
      this.lang = String(this.dataset.lang || '').toLowerCase().startsWith('sl') ? 'sl' : 'en';
      this.locale = this.lang === 'sl' ? 'sl-SI' : 'en';
      this.defs = this.readJson('.rf-defs') || {};
      this.t = this.readJson('.rf-strings') || {};
      this.plural = new Intl.PluralRules(this.locale);
      this.number = new Intl.NumberFormat(this.locale, { maximumFractionDigits: 1 });
      try {
        this.money = new Intl.NumberFormat(this.locale, {
          style: 'currency',
          currency: this.dataset.currency || 'EUR',
          maximumFractionDigits: 0,
        });
      } catch {
        this.money = this.number;
      }

      this.page = Number(this.dataset.page) || 1;
      this.pages = Number(this.dataset.pages) || 1;
      this.total = Number(this.dataset.total) || 0;
      this.byId = new Map();
      this.cardPages = new Map(); // page -> promise of its cards
      this.items = this.parseItems(this.grid.children, this.page, (node) => node.closest('li'));
      if (this.items.length === 0) return;
      this.loaded = this.pages <= 1;
      this.limit = PAGE_WINDOW;

      this.filters = this.buildFilters();
      this.state = new Map();
      this.sort = 'featured';
      this.inputs = new Map(); // filter id -> elements to keep in step with the state
      this.readUrl();

      this.querySelector('.rf__mobile-open').hidden = this.filters.length === 0;
      this.querySelector('.rf__side').hidden = this.filters.length === 0;
      this.renderGroups();
      this.bindSheet();
      this.renderSort();
      this.bindGlobal();
      this.placeGroups();
      this.renderMore();
      for (const nav of document.querySelectorAll('.rf-pages')) nav.hidden = true;
      this.classList.add('rf--ready');
      this.apply({ write: false });
      if (!this.loaded) this.loadAll();
    }

    /* Items from rf-item scripts under `root`; `elOf` finds a script's grid item (null: no card
       yet). An item already known (same product id) is not added twice. */
    parseItems(root, page, elOf) {
      const scripts = root instanceof Element || root instanceof Document
        ? root.querySelectorAll('script.rf-item')
        : [...root].flatMap((el) => [...el.querySelectorAll('script.rf-item')]);
      const items = [];
      for (const raw of scripts) {
        let data;
        try {
          data = JSON.parse(raw.textContent);
        } catch {
          continue;
        }
        const id = String(data.id ?? `${page}:${items.length}`);
        if (this.byId.has(id)) continue;
        const item = { id, page, el: elOf(raw), ...this.normalize(data) };
        if (!Number.isFinite(item.index)) item.index = (page - 1) * 250 + items.length;
        this.byId.set(id, item);
        items.push(item);
      }
      return items;
    }

    sectionUrl(sectionId, page) {
      const url = new URL(window.location.pathname, window.location.origin);
      url.searchParams.set('page', page);
      url.searchParams.set('section_id', sectionId);
      return url;
    }

    async fetchDoc(url) {
      const response = await fetch(url, { credentials: 'same-origin' });
      if (!response.ok) throw new Error(`${response.status} ${url}`);
      return new DOMParser().parseFromString(await response.text(), 'text/html');
    }

    /* The other pages' filter values, three requests at a time. Then the filters are rebuilt
       over the whole collection, keeping what the visitor already picked. */
    async loadAll() {
      this.classList.add('rf--loading');
      this.failed = false;
      const todo = [];
      for (let p = 1; p <= this.pages; p++) if (p !== this.page && !this.loadedPages?.has(p)) todo.push(p);
      this.loadedPages ||= new Set([this.page]);
      const worker = async () => {
        while (todo.length) {
          const p = todo.shift();
          try {
            const doc = await this.fetchDoc(this.sectionUrl(DATA_SECTION, p));
            this.items.push(...this.parseItems(doc, p, () => null));
            this.loadedPages.add(p);
          } catch {
            this.failed = true;
          }
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      this.items.sort((a, b) => a.index - b.index);
      this.loaded = true;
      this.classList.remove('rf--loading');

      const open = new Set(
        [...this.querySelectorAll('.rf__group')].filter((d) => d.open).map((d) => d.dataset.filter),
      );
      this.filters = this.buildFilters();
      this.inputs = new Map();
      this.readUrl({ merge: true });
      this.querySelector('.rf__mobile-open').hidden = this.filters.length === 0;
      this.querySelector('.rf__side').hidden = this.filters.length === 0;
      this.renderGroups(open);
      this.apply({ keepLimit: true, write: false });
    }

    /* Cards of one page of the grid section, matched to items by product id. */
    loadCards(page) {
      if (!this.cardPages.has(page)) {
        const promise = this.fetchDoc(this.sectionUrl(this.dataset.section, page)).then((doc) => {
          for (const raw of doc.querySelectorAll('#product-grid > li script.rf-item')) {
            try {
              const item = this.byId.get(String(JSON.parse(raw.textContent).id));
              if (item && !item.el) item.el = raw.closest('li');
            } catch {
              /* a broken item stays without a card */
            }
          }
        });
        promise.catch(() => this.cardPages.delete(page));
        this.cardPages.set(page, promise);
      }
      return this.cardPages.get(page);
    }

    readJson(selector) {
      const node = this.querySelector(selector);
      if (!node) return null;
      try {
        return JSON.parse(node.textContent);
      } catch {
        return null;
      }
    }

    /* ------------------------------------------------------------------ data */

    normalize(data) {
      const values = {};
      for (const [key, list] of Object.entries(data.m || {})) {
        const def = this.defs[key];
        if (!def || !Array.isArray(list)) continue;
        if (def.kind === 'range') {
          const nums = [];
          for (const v of list) {
            if (Array.isArray(v) && v.length === 2 && typeof v[1] === 'string') {
              const n = Number(v[0]);
              if (Number.isFinite(n)) nums.push(convert(n, v[1], def.unit));
            } else {
              const n = typeof v === 'number' ? v : parseFloat(v);
              if (Number.isFinite(n)) nums.push(n);
            }
          }
          if (nums.length) values[key] = nums;
        } else {
          const codes = new Set();
          for (const v of list.flat()) {
            if (v === null || v === undefined || v === '') continue;
            codes.add(typeof v === 'boolean' ? String(v) : String(v).trim());
          }
          if (codes.size) values[key] = codes;
        }
      }
      values.__vendor = new Set(data.v ? [String(data.v)] : []);
      values.__price = Number.isFinite(data.p) ? [data.p] : [];
      values.__availability = new Set([data.a ? 'in' : 'out']);
      const path = String(data.c || '').split(' / ').map((s) => s.trim()).filter(Boolean);
      const fields = new Set(Object.keys(data.m || {})); // what the product's type has
      return {
        title: String(data.t || ''),
        price: Number(data.p) || 0,
        index: Number.isFinite(data.i) ? data.i : NaN,
        path,
        fields,
        values,
      };
    }

    buildFilters() {
      const filters = [];
      const lang = this.lang;
      const listFilter = (id, label, options, kind = 'list') => {
        const seen = new Map();
        let missing = 0;
        for (const item of this.items) {
          const set = item.values[id];
          if (!set || set.size === 0) {
            missing++;
            continue;
          }
          for (const code of set) seen.set(code, (seen.get(code) || 0) + 1);
        }
        if (seen.size === 0 || (seen.size === 1 && missing === 0)) return;
        const known = Object.keys(options || {});
        const codes = [...seen.keys()].sort((a, b) => {
          const ia = known.indexOf(a);
          const ib = known.indexOf(b);
          if (ia !== -1 || ib !== -1) return (ia === -1 ? 1e9 : ia) - (ib === -1 ? 1e9 : ib);
          return a.localeCompare(b, this.locale, { numeric: true, sensitivity: 'base' });
        });
        filters.push({
          id,
          kind,
          label,
          options: codes.map((code) => ({
            code,
            label: options?.[code]?.[lang] || options?.[code]?.en || humanize(code),
          })),
        });
      };
      const rangeFilter = (id, label, unit, money = false) => {
        let min = Infinity;
        let max = -Infinity;
        for (const item of this.items) {
          for (const n of item.values[id] || []) {
            if (n < min) min = n;
            if (n > max) max = n;
          }
        }
        if (!(min < max)) return;
        const span = max - min;
        const step = money ? 100 : span <= 5 ? 0.1 : span <= 60 ? 0.5 : 1;
        min = Math.floor(min / step) * step;
        max = Math.ceil(max / step) * step;
        filters.push({ id, kind: 'range', label, unit, money, min: this.round(min, step), max: this.round(max, step), step });
      };

      // Category: the first path level where the products differ ("Windsurf / Boards" and
      // "Windsurf / Sails" -> Boards, Sails). A product without a path tag has none.
      const withPath = this.items.filter((item) => item.path.length);
      let depth = 0;
      if (withPath.length) {
        const first = withPath[0].path;
        while (depth < first.length && withPath.every((item) => item.path[depth] === first[depth])) depth++;
      }
      for (const item of this.items) {
        const level = item.path[depth];
        item.values.__category = new Set(level ? [level] : []);
      }
      listFilter('__category', this.t.category || 'Category');

      for (const [key, def] of Object.entries(this.defs)) {
        const label = def.label?.[lang] || def.label?.en || humanize(key);
        if (def.kind === 'range') rangeFilter(key, label, def.unit);
        else if (def.kind === 'bool') {
          listFilter(key, label, { true: { en: this.t.yes, sl: this.t.yes }, false: { en: this.t.no, sl: this.t.no } }, 'bool');
        } else listFilter(key, label, def.options);
      }
      listFilter('__vendor', this.t.vendor || 'Brand');
      rangeFilter('__price', this.t.price || 'Price', '', true);
      listFilter('__availability', this.t.availability || 'Availability', {
        in: { en: this.t.inStock, sl: this.t.inStock },
        out: { en: this.t.soldOut, sl: this.t.soldOut },
      });
      return filters;
    }

    round(n, step) {
      const digits = step < 1 ? 1 : 0;
      return Number(n.toFixed(digits));
    }

    /* ------------------------------------------------------------- matching */

    active(filter) {
      const s = this.state.get(filter.id);
      if (!s) return false;
      if (filter.kind === 'range') return s.lo > filter.min || s.hi < filter.max;
      return s.set.size > 0;
    }

    passes(filter, item) {
      const s = this.state.get(filter.id);
      const v = item.values[filter.id];
      if (filter.kind === 'range') {
        if (!v || !v.length) return false;
        const eps = filter.step / 2;
        return v.some((n) => n >= s.lo - eps && n <= s.hi + eps);
      }
      if (!v) return false;
      for (const code of s.set) if (v.has(code)) return true;
      return false;
    }

    /* Not `matches`: that would shadow Element.prototype.matches on this element. */
    fits(item, exceptId) {
      for (const filter of this.filters) {
        if (filter.id === exceptId || !this.active(filter)) continue;
        if (!this.passes(filter, item)) return false;
      }
      return true;
    }

    /* ----------------------------------------------------------------- state */

    /* With `merge`, only filters the visitor has not touched yet are taken from the address (the
       first read happened before every page's values were in). Ranges are not clamped to the
       first page's bounds, which may be narrower than the collection's. */
    readUrl({ merge = false } = {}) {
      const params = new URLSearchParams(window.location.search);
      for (const filter of this.filters) {
        const raw = params.get(`rf.${filter.id}`);
        if (!raw || (merge && this.state.has(filter.id))) continue;
        if (filter.kind === 'range') {
          const [lo, hi] = raw.split('~').map(Number);
          if (Number.isFinite(lo) && Number.isFinite(hi)) {
            this.state.set(filter.id, { lo: Math.min(lo, hi), hi: Math.max(lo, hi) });
          }
        } else {
          const codes = new Set(filter.options.map((o) => o.code));
          const set = new Set(raw.split('|').filter((c) => codes.has(c)));
          if (set.size) this.state.set(filter.id, { set });
        }
      }
      const sort = params.get('rf.sort');
      if (!merge && sort && this.t.sort?.[sort]) this.sort = sort;
    }

    writeUrl() {
      const url = new URL(window.location.href);
      const known = new Set(this.filters.map((f) => `rf.${f.id}`));
      for (const key of [...url.searchParams.keys()]) {
        // Until every page is in, a filter only later pages have is kept as the address has it.
        if (key.startsWith('rf.') && (this.loaded || known.has(key) || key === 'rf.sort')) url.searchParams.delete(key);
      }
      for (const filter of this.filters) {
        if (!this.active(filter)) continue;
        const s = this.state.get(filter.id);
        url.searchParams.set(`rf.${filter.id}`, filter.kind === 'range' ? `${s.lo}~${s.hi}` : [...s.set].join('|'));
      }
      if (this.sort !== 'featured') url.searchParams.set('rf.sort', this.sort);
      window.history.replaceState(window.history.state, '', url);
    }

    toggle(filter, code, on) {
      const s = this.state.get(filter.id) || { set: new Set() };
      if (on) s.set.add(code);
      else s.set.delete(code);
      this.state.set(filter.id, s);
      this.apply();
    }

    setRange(filter, lo, hi) {
      lo = Number.isFinite(lo) ? lo : filter.min;
      hi = Number.isFinite(hi) ? hi : filter.max;
      if (lo > hi) [lo, hi] = [hi, lo];
      this.state.set(filter.id, {
        lo: Math.max(filter.min, Math.min(lo, filter.max)),
        hi: Math.min(filter.max, Math.max(hi, filter.min)),
      });
      this.apply();
    }

    clear(filter) {
      this.state.delete(filter.id);
      this.apply();
    }

    clearAll() {
      this.state.clear();
      this.apply();
    }

    /* ----------------------------------------------------------------- apply */

    apply({ write = true, keepLimit = false } = {}) {
      if (!keepLimit) this.limit = PAGE_WINDOW;
      const by = {
        featured: (a, b) => a.index - b.index,
        'price-asc': (a, b) => a.price - b.price || a.index - b.index,
        'price-desc': (a, b) => b.price - a.price || a.index - b.index,
        'title-asc': (a, b) => a.title.localeCompare(b.title, this.locale) || a.index - b.index,
        'title-desc': (a, b) => b.title.localeCompare(a.title, this.locale) || a.index - b.index,
      }[this.sort];
      this.matched = this.items.filter((item) => this.fits(item)).sort(by);
      const activeCount = this.filters.filter((f) => this.active(f)).length;
      // Before every page is in, an unfiltered count is the collection's own total.
      this.shown = !this.loaded && activeCount === 0 ? Math.max(this.total, this.matched.length) : this.matched.length;
      this.renderGrid();
      this.sync();
      this.renderActive();

      const counting = !this.loaded && activeCount > 0;
      this.querySelector('.rf__count').textContent = counting ? this.t.loading : this.plural_('count', this.shown);
      this.querySelector('.rf__sheet-apply').textContent = counting ? this.t.loading : this.plural_('showResults', this.shown);
      this.querySelector('.rf__empty').hidden = this.shown > 0 || !this.loaded;
      const openLabel = this.querySelector('.rf__mobile-open-label');
      openLabel.textContent = activeCount ? `${this.t.filters} (${activeCount})` : this.t.filters;
      this.querySelector('.rf__side-clear').hidden = activeCount === 0;
      if (write) this.writeUrl();
    }

    /* The grid holds the first `limit` matches, in order. Matches from other pages get their
       cards fetched first; the grid fills in when they arrive. */
    renderGrid() {
      const want = this.matched.slice(0, this.limit);
      const missing = [...new Set(want.filter((item) => !item.el).map((item) => item.page))];
      const token = (this.renderToken = (this.renderToken || 0) + 1);
      if (missing.length) {
        this.cardsLoading = true;
        Promise.allSettled(missing.map((p) => this.loadCards(p))).then((results) => {
          this.cardsFailed = results.some((r) => r.status === 'rejected');
          this.cardsLoading = false;
          if (token === this.renderToken) this.renderGrid();
        });
      } else {
        this.cardsLoading = false;
      }
      const els = want.filter((item) => item.el).map((item) => item.el);
      const current = [...this.grid.children];
      if (els.length !== current.length || els.some((el, i) => current[i] !== el)) {
        const frag = document.createDocumentFragment();
        for (const el of els) {
          el.classList.remove('rf-hidden');
          frag.appendChild(el);
        }
        this.grid.replaceChildren(frag);
      }
      this.updateMore(els.length);
    }

    /* "Showing 60 of 312", a progress line and "Show 60 more" under the grid. */
    renderMore() {
      const more = document.createElement('div');
      more.className = 'rf-more';
      more.hidden = true;
      const status = document.createElement('p');
      status.className = 'rf-more__status';
      status.setAttribute('aria-live', 'polite');
      const bar = document.createElement('div');
      bar.className = 'rf-more__bar';
      bar.setAttribute('aria-hidden', 'true');
      bar.appendChild(document.createElement('span'));
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'rf-more__button';
      button.addEventListener('click', () => {
        if (this.failed || this.cardsFailed) {
          this.cardsFailed = false;
          if (this.failed) this.loadAll();
          else this.renderGrid();
          return;
        }
        this.limit += PAGE_WINDOW;
        this.renderGrid();
      });
      more.append(status, bar, button);
      const host = this.grid.closest('.collection') || this.grid;
      host.after(more);
      this.more = { more, status, bar: bar.firstChild, button };
    }

    updateMore(onPage) {
      if (!this.more) return;
      const { more, status, bar, button } = this.more;
      const total = this.shown;
      const left = total - onPage;
      const broken = this.failed || this.cardsFailed;
      more.hidden = total <= onPage && !this.cardsLoading && !broken;
      more.classList.toggle('is-loading', !!this.cardsLoading);
      status.textContent = broken
        ? this.t.loadError
        : (this.t.showing || '').replace('__SHOWN__', this.number.format(onPage)).replace('__TOTAL__', this.number.format(total));
      bar.style.width = `${total ? Math.min(100, (onPage / total) * 100) : 0}%`;
      button.disabled = !!this.cardsLoading;
      button.hidden = !broken && left <= 0 && !this.cardsLoading;
      button.textContent = broken
        ? this.t.retry
        : this.cardsLoading
          ? this.t.loading
          : this.plural_('showMore', Math.min(PAGE_WINDOW, Math.max(left, 0)));
    }

    plural_(key, n) {
      const forms = this.t[key] || {};
      const sample = { one: '1', two: '2', few: '3', other: '5' }[this.plural.select(n)] || '5';
      const text = forms[sample] || forms['5'] || String(n);
      return text.replace(sample, this.number.format(n));
    }

    /* Keeps every control (desktop field, mobile sheet) in step with the state and counts. */
    sync() {
      let hiddenFields = 0;
      for (const filter of this.filters) {
        const active = this.active(filter);
        const s = this.state.get(filter.id);
        let relevant = true;
        if (!GENERAL.has(filter.id) && !active) {
          let pool = 0;
          let carry = 0;
          for (const item of this.items) {
            if (!this.fits(item, filter.id)) continue;
            pool++;
            if (item.fields.has(filter.id)) carry++;
          }
          relevant = pool > 0 && carry / pool >= RELEVANT;
          if (!relevant) hiddenFields++;
        }
        // How many products each choice would leave, given every other filter.
        const counts = new Map();
        if (filter.kind !== 'range') {
          for (const item of this.items) {
            const v = item.values[filter.id];
            if (!v || !this.fits(item, filter.id)) continue;
            for (const code of v) counts.set(code, (counts.get(code) || 0) + 1);
          }
        }
        for (const ref of this.inputs.get(filter.id) || []) {
          if (ref.group) ref.group.hidden = !relevant;
          if (ref.trigger) {
            ref.trigger.classList.toggle('is-active', active);
            // A list says how many are ticked, a range says the range itself.
            if (!active) ref.badge.textContent = '';
            else if (filter.kind === 'range') ref.badge.textContent = this.rangeText(filter, s.lo, s.hi);
            else ref.badge.textContent = String(s.set.size);
            ref.badge.classList.toggle('rf__badge--value', filter.kind === 'range');
            ref.badge.hidden = !ref.badge.textContent;
          }
          if (ref.clear) ref.clear.hidden = !active;
          if (filter.kind === 'range') {
            const lo = active ? s.lo : filter.min;
            const hi = active ? s.hi : filter.max;
            if (document.activeElement !== ref.lo) ref.lo.value = this.toInput(filter, lo);
            if (document.activeElement !== ref.hi) ref.hi.value = this.toInput(filter, hi);
            ref.sliderLo.value = lo;
            ref.sliderHi.value = hi;
            ref.track.style.setProperty('--rf-lo', `${((lo - filter.min) / (filter.max - filter.min)) * 100}%`);
            ref.track.style.setProperty('--rf-hi', `${((hi - filter.min) / (filter.max - filter.min)) * 100}%`);
            this.drawHistogram(filter, ref, lo, hi);
          } else {
            for (const box of ref.boxes) {
              const code = box.value;
              box.checked = !!s?.set.has(code);
              const n = counts.get(code) || 0;
              const row = box.closest('.rf__option');
              row.querySelector('.rf__option-count').textContent = `(${n})`;
              row.classList.toggle('is-empty', n === 0 && !box.checked);
            }
          }
        }
      }
      const note = this.querySelector('.rf__more-filters');
      // Only while no category is picked: after that, what stays hidden belongs to other categories.
      const category = this.filters.find((f) => f.id === '__category');
      if (note) note.hidden = hiddenFields === 0 || !category || this.active(category);
    }

    toInput(filter, n) {
      return filter.money ? String(Math.round(n / 100)) : String(this.round(n, filter.step));
    }

    fromInput(filter, text) {
      const n = parseFloat(String(text).replace(',', '.'));
      if (!Number.isFinite(n)) return NaN;
      return filter.money ? n * 100 : n;
    }

    formatValue(filter, n) {
      if (filter.money) return this.money.format(n / 100);
      return `${this.number.format(n)}${filter.unit ? ` ${filter.unit}` : ''}`;
    }

    rangeText(filter, lo, hi) {
      if (filter.money) return `${this.money.format(lo / 100)} – ${this.money.format(hi / 100)}`;
      return `${this.number.format(lo)} – ${this.formatValue(filter, hi)}`;
    }

    /* How the products the other filters leave spread over the range; a product with several
       sizes counts once in every bar one of its sizes falls in. */
    drawHistogram(filter, ref, lo, hi) {
      const bins = new Array(BINS).fill(0);
      const span = filter.max - filter.min;
      for (const item of this.items) {
        const v = item.values[filter.id];
        if (!v || !v.length || !this.fits(item, filter.id)) continue;
        const hit = new Set();
        for (const n of v) hit.add(Math.min(BINS - 1, Math.max(0, Math.floor(((n - filter.min) / span) * BINS))));
        for (const b of hit) bins[b]++;
      }
      const top = Math.max(1, ...bins);
      ref.bars.forEach((bar, i) => {
        const from = filter.min + (span * i) / BINS;
        const to = filter.min + (span * (i + 1)) / BINS;
        bar.style.height = bins[i] ? `${Math.max(8, (bins[i] / top) * 100)}%` : '0';
        bar.classList.toggle('is-in', to > lo && from < hi);
      });
    }

    /* ---------------------------------------------------------------- render */

    /* One collapsible group per filter. The same groups sit in the sidebar on desktop and move
       into the drawer below 990px (placeGroups), so there is one set of controls to keep in step. */
    renderGroups(open = null) {
      const host = this.querySelector('.rf__groups');
      host.replaceChildren();
      this.filters.forEach((filter, i) => {
        const details = document.createElement('details');
        details.className = 'rf__group';
        details.dataset.filter = filter.id;
        // Brand and price are useful before anything else is picked, so they start open too.
        const startOpen = i < OPEN_GROUPS || filter.id === '__vendor' || filter.id === '__price';
        details.open = (open ? open.has(filter.id) : startOpen) || this.active(filter);
        const summary = document.createElement('summary');
        summary.className = 'rf__group-summary';
        const name = document.createElement('span');
        name.className = 'rf__group-name';
        name.textContent = filter.label;
        const badge = document.createElement('span');
        badge.className = 'rf__badge';
        badge.hidden = true;
        summary.append(name, badge, this.caret());
        const panel = document.createElement('div');
        panel.className = 'rf__group-body';
        const ref = this.panelContent(filter, panel, `g${i}`);
        ref.trigger = summary;
        ref.badge = badge;
        ref.group = details;
        details.append(summary, panel);
        host.appendChild(details);
        if (filter.id === '__category') {
          const note = document.createElement('p');
          note.className = 'rf__more-filters';
          note.textContent = this.t.moreFilters || '';
          note.hidden = true;
          host.appendChild(note);
        }
      });
    }

    placeGroups() {
      const groups = this.querySelector('.rf__groups');
      const target = DESKTOP.matches ? this.querySelector('.rf__side') : this.querySelector('.rf__sheet-body');
      if (groups.parentElement !== target) target.appendChild(groups);
      const sheet = this.querySelector('.rf__sheet');
      if (DESKTOP.matches && sheet.open) this.closeSheet();
    }

    closeSheet() {
      const sheet = this.querySelector('.rf__sheet');
      if (typeof sheet.close === 'function') sheet.close();
      else sheet.removeAttribute('open');
    }

    bindSheet() {
      const sheet = this.querySelector('.rf__sheet');
      this.querySelector('.rf__mobile-open').addEventListener('click', () => {
        if (typeof sheet.showModal === 'function') sheet.showModal();
        else sheet.setAttribute('open', '');
      });
      this.querySelector('.rf__sheet-close').addEventListener('click', () => this.closeSheet());
      this.querySelector('.rf__sheet-apply').addEventListener('click', () => {
        this.closeSheet();
        this.grid.scrollIntoView({ block: 'start', behavior: 'smooth' });
      });
      this.querySelector('.rf__sheet-clear').addEventListener('click', () => this.clearAll());
      sheet.addEventListener('click', (event) => {
        if (event.target === sheet) this.closeSheet();
      });
    }

    renderSort() {
      const select = this.querySelector('.rf__sort-select');
      select.replaceChildren();
      for (const [value, label] of Object.entries(this.t.sort || {})) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        select.appendChild(option);
      }
      select.value = this.sort;
      select.addEventListener('change', () => {
        this.sort = select.value;
        this.apply();
      });
    }

    caret() {
      const caret = document.createElement('span');
      caret.className = 'rf__caret';
      caret.setAttribute('aria-hidden', 'true');
      return caret;
    }

    /* The body of one filter, in a desktop panel or a mobile group. */
    panelContent(filter, host, prefix) {
      const ref = {};
      const head = document.createElement('div');
      head.className = 'rf__panel-head';
      const title = document.createElement('span');
      title.textContent = filter.label;
      const clear = document.createElement('button');
      clear.type = 'button';
      clear.className = 'rf__clear';
      clear.textContent = this.t.clear;
      clear.hidden = true;
      clear.addEventListener('click', () => this.clear(filter));
      head.append(title, clear);
      host.appendChild(head);
      ref.clear = clear;

      if (filter.kind === 'range') {
        const wrap = document.createElement('div');
        wrap.className = 'rf__range';
        const hist = document.createElement('div');
        hist.className = 'rf__hist';
        hist.setAttribute('aria-hidden', 'true');
        ref.bars = Array.from({ length: BINS }, () => hist.appendChild(document.createElement('span')));
        const track = document.createElement('div');
        track.className = 'rf__track';
        const sliderLo = this.slider(filter, `${this.t.min} ${filter.label}`);
        const sliderHi = this.slider(filter, `${this.t.max} ${filter.label}`);
        sliderLo.value = filter.min;
        sliderHi.value = filter.max;
        const onSlide = () => this.setRange(filter, Number(sliderLo.value), Number(sliderHi.value));
        sliderLo.addEventListener('input', onSlide);
        sliderHi.addEventListener('input', onSlide);
        track.append(sliderLo, sliderHi);

        const boxes = document.createElement('div');
        boxes.className = 'rf__range-inputs';
        const box = (label, cls) => {
          const l = document.createElement('label');
          l.className = `rf__num ${cls}`;
          const span = document.createElement('span');
          span.textContent = label;
          const input = document.createElement('input');
          input.type = 'text';
          input.inputMode = 'decimal';
          input.autocomplete = 'off';
          const unit = document.createElement('span');
          unit.className = 'rf__num-unit';
          unit.textContent = filter.money ? '€' : filter.unit || '';
          l.append(span, input, unit);
          boxes.appendChild(l);
          return input;
        };
        const lo = box(this.t.min, 'rf__num--lo');
        const hi = box(this.t.max, 'rf__num--hi');
        const commit = () => this.setRange(filter, this.fromInput(filter, lo.value), this.fromInput(filter, hi.value));
        for (const input of [lo, hi]) {
          input.addEventListener('change', commit);
          input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commit();
            }
          });
        }
        const scale = document.createElement('div');
        scale.className = 'rf__scale';
        scale.innerHTML = '<span></span><span></span>';
        scale.children[0].textContent = this.formatValue(filter, filter.min);
        scale.children[1].textContent = this.formatValue(filter, filter.max);
        wrap.append(hist, track, scale, boxes);
        host.appendChild(wrap);
        Object.assign(ref, { lo, hi, sliderLo, sliderHi, track });
      } else {
        const list = document.createElement('ul');
        list.className = 'rf__options';
        let more = null;
        if (filter.options.length >= SEARCH_FROM) {
          const find = document.createElement('input');
          find.type = 'search';
          find.className = 'rf__find';
          find.placeholder = this.t.search || 'Search';
          find.setAttribute('aria-label', `${this.t.search || 'Search'}: ${filter.label}`);
          find.autocomplete = 'off';
          find.addEventListener('input', () => {
            const q = find.value.trim().toLocaleLowerCase(this.locale);
            list.classList.toggle('is-searching', q !== '');
            for (const li of list.children) {
              const text = li.querySelector('.rf__option-label').textContent.toLocaleLowerCase(this.locale);
              li.hidden = q !== '' && !text.includes(q);
            }
            if (more) more.hidden = q !== '';
          });
          host.appendChild(find);
        }
        ref.boxes = filter.options.map((option, i) => {
          const li = document.createElement('li');
          li.className = 'rf__option';
          if (i >= VISIBLE_OPTIONS) li.classList.add('rf__option--more');
          const label = document.createElement('label');
          const box = document.createElement('input');
          box.type = 'checkbox';
          box.value = option.code;
          box.id = `${this.dataset.grid}-${prefix}-${i}`;
          box.addEventListener('change', () => this.toggle(filter, option.code, box.checked));
          const text = document.createElement('span');
          text.className = 'rf__option-label';
          text.textContent = option.label;
          const count = document.createElement('span');
          count.className = 'rf__option-count';
          label.append(box, text, count);
          li.appendChild(label);
          list.appendChild(li);
          return box;
        });
        host.appendChild(list);
        if (filter.options.length > VISIBLE_OPTIONS) {
          more = document.createElement('button');
          more.type = 'button';
          more.className = 'rf__more';
          const label = () => (list.classList.contains('is-expanded') ? this.t.showLess : this.plural_('showAll', filter.options.length));
          more.textContent = label();
          more.addEventListener('click', () => {
            list.classList.toggle('is-expanded');
            more.textContent = label();
          });
          host.appendChild(more);
        }
      }
      const refs = this.inputs.get(filter.id) || [];
      refs.push(ref);
      this.inputs.set(filter.id, refs);
      return ref;
    }

    slider(filter, label) {
      const input = document.createElement('input');
      input.type = 'range';
      input.min = filter.min;
      input.max = filter.max;
      input.step = filter.step;
      input.setAttribute('aria-label', label);
      return input;
    }

    renderActive() {
      const host = this.querySelector('.rf__active');
      host.replaceChildren();
      let any = false;
      const chip = (text, onRemove) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'rf__chip';
        b.setAttribute('aria-label', (this.t.removeFilter || '__LABEL__').replace('__LABEL__', text));
        const span = document.createElement('span');
        span.textContent = text;
        const x = document.createElement('span');
        x.className = 'rf__chip-x';
        x.setAttribute('aria-hidden', 'true');
        x.textContent = '✕';
        b.append(span, x);
        b.addEventListener('click', onRemove);
        host.appendChild(b);
        any = true;
      };
      for (const filter of this.filters) {
        if (!this.active(filter)) continue;
        const s = this.state.get(filter.id);
        if (filter.kind === 'range') {
          chip(`${filter.label}: ${this.rangeText(filter, s.lo, s.hi)}`, () => this.clear(filter));
        } else {
          for (const code of s.set) {
            const option = filter.options.find((o) => o.code === code);
            chip(`${filter.label}: ${option ? option.label : code}`, () => this.toggle(filter, code, false));
          }
        }
      }
      if (any) {
        const all = document.createElement('button');
        all.type = 'button';
        all.className = 'rf__clear-all';
        all.textContent = this.t.clearAll;
        all.addEventListener('click', () => this.clearAll());
        host.appendChild(all);
      }
      host.hidden = !any;
    }

    /* ---------------------------------------------------------------- global */

    bindGlobal() {
      this.querySelector('.rf__empty-clear').addEventListener('click', () => this.clearAll());
      this.querySelector('.rf__side-clear').addEventListener('click', () => this.clearAll());
      DESKTOP.addEventListener?.('change', () => this.placeGroups());
      this.stickSide();
    }

    /* The sidebar's sticky `top`, moved with the scroll: it can sit anywhere between "its top
       under the header" and "its bottom at the window's bottom", and every scroll moves it by
       the scroll's distance within that range. A short sidebar simply stays under the header. */
    stickSide() {
      const side = this.querySelector('.rf__side');
      const header = document.querySelector('.section-header');
      const GAP = 16;
      let offset = null;
      let lastY = window.scrollY;
      let frame = 0;
      const update = () => {
        frame = 0;
        if (!DESKTOP.matches || side.hidden) {
          side.style.top = '';
          return;
        }
        const shown =
          header &&
          header.classList.contains('shopify-section-header-sticky') &&
          !header.classList.contains('shopify-section-header-hidden');
        const below = (shown ? Math.max(0, header.getBoundingClientRect().bottom) : 0) + GAP;
        const lowest = Math.min(below, window.innerHeight - side.offsetHeight - GAP);
        const y = window.scrollY;
        offset = offset === null ? below : offset - (y - lastY);
        lastY = y;
        offset = Math.max(lowest, Math.min(below, offset));
        side.style.top = `${Math.round(offset)}px`;
      };
      const queue = () => {
        if (!frame) frame = requestAnimationFrame(update);
      };
      window.addEventListener('scroll', queue, { passive: true });
      window.addEventListener('resize', queue);
      // Groups opening and closing change the sidebar's height.
      if ('ResizeObserver' in window) new ResizeObserver(queue).observe(side);
      update();
    }
  }

  customElements.define('recharge-filters', RechargeFilters);
})();
