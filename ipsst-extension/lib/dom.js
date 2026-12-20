// DOM helpers for GeneXus pages.

const IPSST_DOM = {
  $(selector, root = document) {
    return root.querySelector(selector);
  },

  // Trimmed value of a field, '' if missing. Collapses inner whitespace.
  read(selector) {
    const el = document.querySelector(selector);
    return el ? String(el.value ?? el.textContent ?? '').replace(/\s+/g, ' ').trim() : '';
  },

  // Set a value so GeneXus notices it: .value + input/change/blur events.
  // Doesn't call focus(), to avoid stealing focus from the overlay.
  setValue(el, value) {
    el.value = value;
    for (const type of ['input', 'change', 'blur']) {
      el.dispatchEvent(new Event(type, { bubbles: true }));
    }
  },

  click(el) {
    el.click();
  },

  pad4(n) {
    return String(n).padStart(4, '0');
  },

  sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  },

  // Poll until fn() returns a truthy value; throws on timeout.
  async waitFor(fn, { timeout, interval, what = 'elemento' }) {
    const end = Date.now() + timeout;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) throw new Error(`Tiempo agotado esperando ${what}.`);
      await IPSST_DOM.sleep(interval);
    }
  },

  // GeneXus sets nRC_<Grid> before the rows are rendered: wait until
  // the number of row fields reaches nRC. Returns the row count.
  async waitGridRows(countSelector, rowPrefix, { timeout, interval }) {
    const countEl = await IPSST_DOM.waitFor(() => document.querySelector(countSelector), {
      timeout, interval, what: 'la grilla de resultados',
    });
    const n = parseInt(countEl.value, 10) || 0;
    if (n === 0) return 0;
    await IPSST_DOM.waitFor(
      () => document.querySelectorAll(`input[name^='${rowPrefix}']`).length >= n,
      { timeout, interval, what: 'las filas de la grilla' },
    );
    return n;
  },
};
