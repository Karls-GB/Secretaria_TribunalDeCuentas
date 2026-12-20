// Content script: overlay UI (Shadow DOM), keyboard flow, and the step runner.
// Each page load reads the task state from the background and continues the
// current step, so the flow survives GeneXus postbacks and navigations.
//
// Flow (prototype):
//   step 'search'      page 1: fill W0007_TEXTOBUSQUEDA, click Buscar
//   step 'pickRow'     page 2: wait for grid; exactly 1 result = found; click W0007_DISPLAY_0001
//   step 'readDetails' page 3: read expediente data -> confirmation view
//   confirm            (prototype) nothing is submitted yet

(() => {
  if (window.__ipsstExtLoaded) return;
  window.__ipsstExtLoaded = true;

  const C = IPSST_CONFIG;
  const S = C.selectors;
  const D = IPSST_DOM;

  const IDLE = 'idle';
  const BUSY = 'busy';
  const CONFIRM = 'confirm';

  let state = {};
  let ui = null;
  let actionLock = false; // blocks double Enter while a transition is in flight
  let watchdog = null;

  // ---------------------------------------------------------------- state

  // After the extension is reloaded/updated, scripts already running in open
  // pages are disconnected from it ("Extension context invalidated").
  const STALE_MSG = 'La extensión se actualizó. Recargue la página (F5).';
  const isStale = () => !chrome.runtime?.id;

  async function send(msg) {
    if (isStale()) throw new Error(STALE_MSG);
    try {
      return await chrome.runtime.sendMessage(msg);
    } catch (err) {
      if (isStale() || /context invalidated/i.test(err?.message)) throw new Error(STALE_MSG);
      throw err;
    }
  }

  // Never fail silently: show the error in the overlay.
  function handleError(err) {
    if (isStale()) return showStale();
    console.warn('[IPSST ext]', err);
    if (ui) setMessage({ kind: 'error', text: err?.message || String(err) });
  }

  const guard = (fn) => (...args) => fn(...args).catch(handleError);

  let staleShown = false;

  function showStale() {
    staleShown = true;
    mount();
    ui.host.hidden = false;
    for (const v of Object.values(ui.views)) v.hidden = true;
    setMessage({ kind: 'error', text: STALE_MSG });
    ui.panel.focus();
  }

  async function update(patch) {
    state = await send({ type: 'set', patch });
    return state;
  }

  const phase = () => state.phase || IDLE;

  // ---------------------------------------------------------------- UI

  const CSS = `
    :host { all: initial; }
    :host([hidden]) { display: none; }
    [hidden] { display: none !important; }
    .panel {
      position: fixed; top: 16px; right: 16px; z-index: 2147483647;
      width: 440px; box-sizing: border-box; padding: 14px 16px;
      background: #fff; color: #1a1a1a; border: 2px solid #1f4e8c; border-radius: 8px;
      box-shadow: 0 8px 28px rgba(0,0,0,.28);
      font: 15px/1.35 "Segoe UI", Arial, sans-serif; outline: none;
    }
    .title { font-weight: 600; color: #1f4e8c; margin-bottom: 10px; display: flex; justify-content: space-between; }
    .key { font: 12px monospace; background: #e8eef7; border-radius: 4px; padding: 2px 6px; }
    label { display: block; font-size: 13px; color: #444; margin-bottom: 8px; }
    input {
      display: block; width: 100%; box-sizing: border-box; margin-top: 3px;
      font: 17px "Segoe UI", Arial, sans-serif; padding: 6px 8px;
      border: 1px solid #999; border-radius: 4px;
    }
    input:focus { outline: 2px solid #1f4e8c; border-color: #1f4e8c; }
    input.exp { font-family: Consolas, monospace; font-size: 19px; }
    .hint { font-size: 12px; color: #777; margin-top: 6px; }
    .busy { display: flex; align-items: center; gap: 10px; font-size: 17px; padding: 10px 0; }
    .spinner {
      width: 18px; height: 18px; border: 3px solid #c9d6ea; border-top-color: #1f4e8c;
      border-radius: 50%; animation: spin .8s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    dl { margin: 0 0 10px; display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; }
    dt { color: #555; font-size: 13px; padding-top: 3px; }
    dd { margin: 0; font-size: 17px; font-weight: 600; word-break: break-word; }
    dd.big { font-size: 21px; }
    dd.mono { font-family: Consolas, monospace; }
    button.ok {
      width: 100%; padding: 9px; font: 600 16px "Segoe UI", Arial, sans-serif;
      color: #fff; background: #1f7a3a; border: 0; border-radius: 5px; cursor: pointer;
    }
    button.ok:focus { outline: 3px solid #f0b400; outline-offset: 2px; }
    .msg { margin-top: 10px; padding: 7px 9px; border-radius: 4px; font-weight: 600; }
    .msg.ok { background: #e3f4e8; color: #17602d; }
    .msg.error { background: #fde4e4; color: #9b1c1c; }
    .msg.info { background: #eef1f5; color: #333; }
  `;

  function mount() {
    if (ui) return ui;
    const host = document.createElement('div');
    host.id = 'ipsst-ext-host';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `
      <style>${CSS}</style>
      <div class="panel" tabindex="-1">
        <div class="title"><span>Tribunal de Cuentas</span><span class="key">${C.fKey}</span></div>
        <div class="view form">
          <label>Expediente
            <input class="exp" autocomplete="off" spellcheck="false">
          </label>
          <label>Observación
            <input class="obs" autocomplete="off">
          </label>
          <div class="hint">Enter = Buscar · Esc = Cerrar</div>
        </div>
        <div class="view busy"><div class="spinner"></div><span class="busytext">Cargando…</span></div>
        <div class="view confirm">
          <dl class="data"></dl>
          <button class="ok">Confirmar (Enter)</button>
          <div class="hint">Enter = Confirmar · Esc = Cancelar</div>
        </div>
        <div class="msg"></div>
      </div>`;

    // Keep our keystrokes away from the page's own handlers (GeneXus
    // listens on <body> and may submit its form on Enter).
    for (const type of ['keydown', 'keypress', 'keyup']) {
      host.addEventListener(type, (e) => e.stopPropagation());
    }
    root.addEventListener('keydown', onOverlayKey);

    const q = (s) => root.querySelector(s);
    ui = {
      host,
      root,
      panel: q('.panel'),
      views: { form: q('.view.form'), busy: q('.view.busy'), confirm: q('.view.confirm') },
      exp: q('input.exp'),
      obs: q('input.obs'),
      busyText: q('.busytext'),
      data: q('dl.data'),
      ok: q('button.ok'),
      msg: q('.msg'),
    };
    ui.ok.addEventListener('click', guard(confirmTask));
    document.documentElement.appendChild(host);
    return ui;
  }

  const BUSY_TEXT = {
    search: 'Buscando expediente…',
    pickRow: 'Buscando en resultados…',
    readDetails: 'Abriendo expediente…',
  };

  function render() {
    if (!state.open) {
      if (ui) ui.host.hidden = true;
      return;
    }
    mount();
    ui.host.hidden = false;

    const p = phase();
    ui.views.form.hidden = p !== IDLE;
    ui.views.busy.hidden = p !== BUSY;
    ui.views.confirm.hidden = p !== CONFIRM;

    if (p === IDLE) {
      ui.exp.value = state.expediente ?? '';
      ui.obs.value = state.observacion ?? C.defaultObservation;
    }
    if (p === BUSY) {
      ui.busyText.textContent = BUSY_TEXT[state.step] || 'Cargando…';
    }
    if (p === CONFIRM) {
      renderConfirm();
    }

    setMessage(state.message);
    refocus();
  }

  function renderConfirm() {
    const d = state.data || {};
    const rows = [
      ['Expediente', d.numero, 'big mono'],
      ['Causante', d.causante, 'big'],
    ];
    ui.data.replaceChildren();
    for (const [label, value, cls] of rows) {
      if (!value) continue;
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      if (cls) dd.className = cls;
      ui.data.append(dt, dd);
    }
  }

  function setMessage(message) {
    if (!ui) return;
    ui.msg.hidden = !message;
    ui.msg.className = 'msg ' + (message?.kind || '');
    ui.msg.textContent = message?.text || '';
  }

  function refocus() {
    if (!ui || !state.open) return;
    const p = phase();
    if (p === IDLE) {
      ui.exp.focus();
      if (state.message?.kind === 'error') ui.exp.select();
    } else if (p === CONFIRM) {
      ui.ok.focus();
    } else {
      ui.panel.focus(); // swallow keys while busy
    }
  }

  // ---------------------------------------------------------------- keyboard

  const overlayVisible = () => !!ui && !ui.host.hidden;
  const focusInOverlay = () => !!ui && document.activeElement === ui.host;
  let swallowEnterUp = false;

  // Enter while the overlay is on screen but focus is elsewhere on the page:
  // take focus back and run the overlay's Enter action anyway.
  function onGlobalEnter(e) {
    e.preventDefault();
    e.stopPropagation();
    swallowEnterUp = true;
    if (e.repeat || isStale()) return;
    refocus();
    onEnter();
  }

  function onGlobalKeyUp(e) {
    if (e.key === 'Enter' && swallowEnterUp) {
      swallowEnterUp = false;
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function onEnter() {
    const p = phase();
    if (p === CONFIRM) guard(confirmTask)();
    else if (p === IDLE) guard(startTask)();
    // BUSY: ignore
  }

  function onGlobalKey(e) {
    if (e.key === 'Enter' && !e.ctrlKey && !e.altKey && !e.metaKey
        && overlayVisible() && !focusInOverlay()) {
      return onGlobalEnter(e);
    }
    if (e.key !== C.fKey || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    if (isStale()) {
      if (staleShown && !ui.host.hidden) ui.host.hidden = true;
      else showStale();
      return;
    }
    guard(toggleOverlay)();
  }

  function onOverlayKey(e) {
    if (isStale()) {
      e.preventDefault();
      if (e.key === 'Escape') ui.host.hidden = true;
      return;
    }
    const p = phase();
    if (e.key === 'Tab') {
      // Keep focus inside the overlay: cycle through its own fields only.
      e.preventDefault();
      cycleFocus(e.shiftKey);
      return;
    }
    if (p === BUSY) {
      if (e.key !== C.fKey) e.preventDefault();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!e.repeat) onEnter();
      return;
    }
    if (p === CONFIRM) {
      if (e.key === 'Escape') {
        e.preventDefault();
        guard(cancelTask)();
      }
      return;
    }
    // IDLE
    if (e.key === 'Escape') {
      e.preventDefault();
      guard(toggleOverlay)();
    }
  }

  function cycleFocus(backwards) {
    const p = phase();
    const order = p === IDLE ? [ui.exp, ui.obs] : p === CONFIRM ? [ui.ok] : [];
    if (order.length === 0) return;
    const i = order.indexOf(ui.root.activeElement);
    const step = backwards ? -1 : 1;
    const next = order[(i + step + order.length) % order.length];
    next.focus();
    if (next instanceof HTMLInputElement) next.select(); // like a normal Tab
  }

  async function toggleOverlay() {
    if (actionLock) return;
    if (!state.open) {
      await update({ open: true, message: null });
      render();
    } else if (phase() === IDLE) {
      // Keep what the user typed for the next time it opens.
      await update({ open: false, expediente: ui.exp.value, observacion: ui.obs.value });
      render();
    }
    // BUSY / CONFIRM: ignore the F-key.
  }

  // ---------------------------------------------------------------- actions

  async function startTask() {
    if (actionLock) return;
    const exp = ui.exp.value.trim().toUpperCase();
    ui.exp.value = exp;
    if (!C.expRegex.test(exp)) {
      setMessage({ kind: 'error', text: 'Número inválido. Formato: 4301-12345-2026 o 1-999-2025-A' });
      ui.exp.focus();
      ui.exp.select();
      return;
    }
    actionLock = true;
    try {
      await update({
        phase: BUSY,
        step: 'search',
        expediente: exp,
        observacion: ui.obs.value,
        data: null,
        message: null,
        navigatedToSearch: false,
        deadline: Date.now() + C.taskTimeoutMs,
      });
    } finally {
      actionLock = false;
    }
    render();
    runStep().catch(handleError);
  }

  async function confirmTask() {
    if (actionLock || phase() !== CONFIRM) return;
    actionLock = true;
    try {
      const shown = state.data?.numero || state.expediente;
      // PROTOTYPE: the real submit (e.g. adding the observation) goes here.
      await update({
        phase: IDLE,
        step: null,
        data: null,
        expediente: '',
        observacion: C.defaultObservation,
        message: { kind: 'ok', text: `✓ ${shown} confirmado (prototipo: no se envió nada).` },
      });
    } finally {
      actionLock = false;
    }
    render();
  }

  async function cancelTask() {
    if (actionLock || phase() !== CONFIRM) return;
    actionLock = true;
    try {
      await update({
        phase: IDLE,
        step: null,
        data: null,
        message: { kind: 'info', text: 'Cancelado. No se envió nada.' },
      });
    } finally {
      actionLock = false;
    }
    render();
  }

  async function fail(text) {
    clearWatchdog();
    await update({ phase: IDLE, step: null, data: null, message: { kind: 'error', text } });
    render();
  }

  // If the page doesn't navigate after a click, don't stay "Cargando…" forever.
  function armWatchdog() {
    clearWatchdog();
    watchdog = setTimeout(() => fail('La página no respondió. Intente de nuevo.'), C.navTimeoutMs);
  }

  function clearWatchdog() {
    if (watchdog) clearTimeout(watchdog);
    watchdog = null;
  }

  // ---------------------------------------------------------------- steps

  async function runStep() {
    try {
      if (location.pathname.toLowerCase().includes(S.loginPage)) {
        return fail('La sesión expiró. Inicie sesión y vuelva a intentar.');
      }
      switch (state.step) {
        case 'search': return await stepSearch();
        case 'pickRow': return await stepPickRow();
        case 'readDetails': return await stepReadDetails();
        default: return fail(`Paso desconocido: ${state.step}`);
      }
    } catch (err) {
      return fail(err?.message || String(err));
    }
  }

  async function stepSearch() {
    const input = D.$(S.searchInput);
    const button = D.$(S.searchButton);
    const env = ipsstEnv(location);
    const mustLoad = !input || !button || (env.reloadSearchPage && !state.navigatedToSearch);
    if (mustLoad) {
      if (state.navigatedToSearch) {
        return fail('No se encontró el buscador de expedientes en la página de búsqueda.');
      }
      await update({ navigatedToSearch: true });
      armWatchdog();
      location.href = new URL(env.searchPage, location.href).href;
      return;
    }
    D.setValue(input, state.expediente);
    await update({ step: 'pickRow' });
    render();
    armWatchdog();
    D.click(button);
  }

  async function stepPickRow() {
    const n = await D.waitGridRows(S.gridCount, S.gridRowNumberPrefix, {
      timeout: C.gridTimeoutMs, interval: C.pollMs,
    });
    // A search by number returns exactly one expediente when it succeeds.
    const wanted = state.expediente;
    if (n === 0) return fail(`No se encontró el expediente ${wanted}.`);
    if (n > 1) return fail(`La búsqueda de ${wanted} devolvió ${n} expedientes; se esperaba uno solo.`);

    const link = document.getElementById(S.gridDisplayIdPrefix + D.pad4(1));
    if (!link) return fail('No se encontró el botón para abrir el expediente.');

    await update({ step: 'readDetails' });
    render();
    armWatchdog();
    D.click(link);
  }

  async function stepReadDetails() {
    const sel = S.detail;
    await D.waitFor(() => D.$(sel.numero), {
      timeout: C.gridTimeoutMs, interval: C.pollMs, what: 'los datos del expediente',
    });
    const data = {};
    for (const [key, selector] of Object.entries(sel)) data[key] = D.read(selector);

    await update({ phase: CONFIRM, step: null, data });
    render();
  }

  // ---------------------------------------------------------------- init

  async function init() {
    window.addEventListener('keydown', onGlobalKey, true);
    window.addEventListener('keyup', onGlobalKeyUp, true);
    // The page may grab focus on load (GXSetUserFocus); take it back.
    window.addEventListener('load', () => setTimeout(refocus, 50));

    state = (await send({ type: 'get' })) || {};
    render();

    if (phase() === BUSY) {
      if (state.deadline && Date.now() > state.deadline) {
        return fail('Tiempo agotado. Intente de nuevo.');
      }
      runStep().catch(handleError);
    }
  }

  init().catch(handleError);
})();
