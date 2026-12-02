/*
 * Collection filters that run in the browser (snippets/recharge-filters.liquid).
 *
 * Every product of the collection is on the page (the grid paginates by 250 when this is on),
 * each grid item carrying its own values in a <script class="rf-item">. The filters shown are
 * the ones the collection's products actually have values for, so there is no store-wide cap
 * like Search & Discovery's 25. Within one filter the choices are OR, across filters AND; a
 * variant field matches when any variant matches.
 *
 * Desktop (990px+) shows the filters as a sticky sidebar of collapsible groups next to the grid;
 * below that the same groups move into a drawer opened from a Filters button. A range filter
 * draws how the products spread over it (what the other filters leave), a long list can be
 * searched.
 *
 * State lives in the address (rf.<key>=a|b, rf.<key>=lo~hi, rf.sort=...) so a filtered page can
 * be shared and survives a reload. Without JavaScript every product is simply shown.
 */
(() => {
  if (customElements.get('recharge-filters')) return;

  const DESKTOP = window.matchMedia('(min-width: 990px)');
  const VISIBLE_OPTIONS = 8; // a longer list shows "Show all"
  const SEARCH_FROM = 10; // a list this long gets a search box
  const OPEN_GROUPS = 5; // groups open on first load (plus any that are active)
  const BINS = 24; // bars in a range's histogram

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

      this.items = [...this.grid.children].flatMap((el, index) => {
        const raw = el.querySelector('script.rf-item');
        if (!raw) return [];
        try {
          return [{ el, index, ...this.normalize(JSON.parse(raw.textContent)) }];
        } catch {
          return [];
        }
      });
      if (this.items.length === 0) return;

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
      this.classList.add('rf--ready');
      this.apply({ write: false });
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
      return { title: String(data.t || ''), price: Number(data.p) || 0, values };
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

    matches(item, exceptId) {
      for (const filter of this.filters) {
        if (filter.id === exceptId || !this.active(filter)) continue;
        if (!this.passes(filter, item)) return false;
      }
      return true;
    }

    /* ----------------------------------------------------------------- state */

    readUrl() {
      const params = new URLSearchParams(window.location.search);
      for (const filter of this.filters) {
        const raw = params.get(`rf.${filter.id}`);
        if (!raw) continue;
        if (filter.kind === 'range') {
          const [lo, hi] = raw.split('~').map(Number);
          if (Number.isFinite(lo) && Number.isFinite(hi)) {
            this.state.set(filter.id, {
              lo: Math.max(filter.min, Math.min(lo, hi)),
              hi: Math.min(filter.max, Math.max(lo, hi)),
            });
          }
        } else {
          const codes = new Set(filter.options.map((o) => o.code));
          const set = new Set(raw.split('|').filter((c) => codes.has(c)));
          if (set.size) this.state.set(filter.id, { set });
        }
      }
      const sort = params.get('rf.sort');
      if (sort && this.t.sort?.[sort]) this.sort = sort;
    }

    writeUrl() {
      const url = new URL(window.location.href);
      for (const key of [...url.searchParams.keys()]) if (key.startsWith('rf.')) url.searchParams.delete(key);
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

    apply({ write = true } = {}) {
      let shown = 0;
      for (const item of this.items) {
        const ok = this.matches(item);
        item.el.classList.toggle('rf-hidden', !ok);
        if (ok) shown++;
      }
      this.shown = shown;
      this.reorder();
      this.sync();
      this.renderActive();

      this.querySelector('.rf__count').textContent = this.plural_('count', shown);
      this.querySelector('.rf__sheet-apply').textContent = this.plural_('showResults', shown);
      const empty = this.querySelector('.rf__empty');
      empty.hidden = shown > 0;
      const activeCount = this.filters.filter((f) => this.active(f)).length;
      const openLabel = this.querySelector('.rf__mobile-open-label');
      openLabel.textContent = activeCount ? `${this.t.filters} (${activeCount})` : this.t.filters;
      this.querySelector('.rf__side-clear').hidden = activeCount === 0;
      if (write) this.writeUrl();
    }

    plural_(key, n) {
      const forms = this.t[key] || {};
      const sample = { one: '1', two: '2', few: '3', other: '5' }[this.plural.select(n)] || '5';
      const text = forms[sample] || forms['5'] || String(n);
      return text.replace(sample, this.number.format(n));
    }

    reorder() {
      const by = {
        featured: (a, b) => a.index - b.index,
        'price-asc': (a, b) => a.price - b.price || a.index - b.index,
        'price-desc': (a, b) => b.price - a.price || a.index - b.index,
        'title-asc': (a, b) => a.title.localeCompare(b.title, this.locale) || a.index - b.index,
        'title-desc': (a, b) => b.title.localeCompare(a.title, this.locale) || a.index - b.index,
      }[this.sort];
      const sorted = [...this.items].sort(by);
      const current = [...this.grid.children].filter((el) => this.items.some((i) => i.el === el));
      if (sorted.every((item, i) => current[i] === item.el)) return;
      const frag = document.createDocumentFragment();
      for (const item of sorted) frag.appendChild(item.el);
      this.grid.appendChild(frag);
    }

    /* Keeps every control (desktop field, mobile sheet) in step with the state and counts. */
    sync() {
      for (const filter of this.filters) {
        const active = this.active(filter);
        const s = this.state.get(filter.id);
        // How many products each choice would leave, given every other filter.
        const counts = new Map();
        if (filter.kind !== 'range') {
          for (const item of this.items) {
            const v = item.values[filter.id];
            if (!v || !this.matches(item, filter.id)) continue;
            for (const code of v) counts.set(code, (counts.get(code) || 0) + 1);
          }
        }
        for (const ref of this.inputs.get(filter.id) || []) {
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
        if (!v || !v.length || !this.matches(item, filter.id)) continue;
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
    renderGroups() {
      const host = this.querySelector('.rf__groups');
      host.replaceChildren();
      this.filters.forEach((filter, i) => {
        const details = document.createElement('details');
        details.className = 'rf__group';
        details.open = i < OPEN_GROUPS || this.active(filter);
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
        details.append(summary, panel);
        host.appendChild(details);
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
    }
  }

  customElements.define('recharge-filters', RechargeFilters);
})();
