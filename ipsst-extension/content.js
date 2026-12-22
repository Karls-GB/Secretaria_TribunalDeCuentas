// Content script: overlay UI (Shadow DOM), keyboard flow, and the step runner.
// Each page load reads the task state from the background and continues the
// current step, so the flow survives GeneXus postbacks and navigations.
//
// Flow (Reingreso from Tribunal de Cuentas):
//   step 'search'        page 1: fill W0007_TEXTOBUSQUEDA, click Buscar
//   step 'pickRow'       page 2: wait for grid; exactly 1 result = found; click W0007_DISPLAY_0001
//   step 'readDetails'   page 3: estado must be FUERA DE LA INSTITUCION -> confirmation view
//   --- user confirms (Enter) ---
//   step 'reingresar'    page 3: click BTN_PASEEXT; its confirm() is accepted by page-hooks.js
//   step 'fillReingreso' page 4: put the observation in "Obser. del Pase", click Reingresar
//   step 'checkResult'   final page: estado no longer FUERA DE LA INSTITUCION = success
//
// Session expired (a step lands on the login page): phase 'waitLogin'. The first
// non-login page loaded afterwards means the user logged in, and the task restarts
// from the search. If the user had already confirmed, it continues to the reingreso
// on its own (only if page 3 shows the same number and the estado is still valid).

(() => {
  if (window.__ipsstExtLoaded) return;
  window.__ipsstExtLoaded = true;

  const C = IPSST_CONFIG;
  const S = C.selectors;
  const D = IPSST_DOM;

  const IDLE = 'idle';
  const BUSY = 'busy';
  const CONFIRM = 'confirm';
  const WAIT_LOGIN = 'waitLogin';

  const onLoginPage = location.pathname.toLowerCase().includes(C.selectors.loginPage);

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
    input, select {
      display: block; width: 100%; box-sizing: border-box; margin-top: 3px;
      font: 17px "Segoe UI", Arial, sans-serif; padding: 6px 8px;
      border: 1px solid #999; border-radius: 4px; background: #fff; color: #1a1a1a;
    }
    input:focus, select:focus { outline: 2px solid #1f4e8c; border-color: #1f4e8c; }
    select.empty { color: #888; }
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
    .msg.warn { background: #fff3cd; color: #7a5200; }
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
            <select class="obs-sel"></select>
          </label>
          <label>Otra observación
            <input class="obs-text" autocomplete="off" placeholder="Escribir si no se eligió una de la lista">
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
      obsSel: q('select.obs-sel'),
      obsText: q('input.obs-text'),
      busyText: q('.busytext'),
      data: q('dl.data'),
      ok: q('button.ok'),
      msg: q('.msg'),
    };
    ui.ok.addEventListener('click', guard(confirmTask));

    // Observation list: an empty "— Otra —" entry plus the configured texts.
    const none = new Option('— Otra —', '');
    ui.obsSel.append(none, ...C.observationOptions.map((t) => new Option(t, t)));

    // The list and the text field are mutually exclusive: using one clears the other.
    // (Only on an actual change, so tabbing through erases nothing.)
    ui.obsSel.addEventListener('change', () => {
      if (ui.obsSel.value) ui.obsText.value = '';
      markEmptySelect();
    });
    ui.obsText.addEventListener('input', () => {
      if (ui.obsText.value) ui.obsSel.value = '';
      markEmptySelect();
    });
    document.documentElement.appendChild(host);
    return ui;
  }

  // ---------------------------------------------------------------- observation

  const defaultObservation = () => C.observationOptions[0];

  // The observation to send: the chosen list entry, or else the typed text.
  function getObservacion() {
    return ui.obsSel.value || ui.obsText.value.trim();
  }

  // Show a stored observation: in the list if it is one of its entries, else as typed text.
  function setObservacion(value) {
    if (C.observationOptions.includes(value)) {
      ui.obsSel.value = value;
      ui.obsText.value = '';
    } else {
      ui.obsSel.value = '';
      ui.obsText.value = value || '';
    }
    markEmptySelect();
  }

  function markEmptySelect() {
    ui.obsSel.classList.toggle('empty', !ui.obsSel.value);
  }

  const BUSY_TEXT = {
    search: 'Buscando expediente…',
    pickRow: 'Buscando en resultados…',
    readDetails: 'Abriendo expediente…',
    reingresar: 'Reingresando expediente…',
    fillReingreso: 'Cargando observación…',
    checkResult: 'Verificando resultado…',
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
      setObservacion(state.observacion ?? defaultObservation());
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
    // On the login page, never take focus away from the login form.
    if (!ui || !state.open || onLoginPage || phase() === WAIT_LOGIN) return;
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
    // Waiting for login: Esc (anywhere) cancels the automatic retry.
    if (e.key === 'Escape' && phase() === WAIT_LOGIN && !isStale()) {
      e.preventDefault();
      e.stopPropagation();
      guard(cancelRetry)();
      return;
    }
    // On the login page Enter belongs to the login form.
    if (e.key === 'Enter' && !e.ctrlKey && !e.altKey && !e.metaKey
        && overlayVisible() && !focusInOverlay()
        && !onLoginPage && phase() !== WAIT_LOGIN) {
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
    if (p === BUSY || p === WAIT_LOGIN) {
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
    const order = p === IDLE ? [ui.exp, ui.obsSel, ui.obsText] : p === CONFIRM ? [ui.ok] : [];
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
      await update({ open: false, expediente: ui.exp.value, observacion: getObservacion() });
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
    const observacion = getObservacion();
    if (!observacion) {
      setMessage({ kind: 'error', text: 'Elija una observación de la lista o escriba otra.' });
      ui.obsSel.focus();
      return;
    }
    actionLock = true;
    try {
      await update({
        phase: BUSY,
        step: 'search',
        expediente: exp,
        observacion,
        data: null,
        message: null,
        navigatedToSearch: false,
        confirmedNumero: null,
        autoSubmit: false,
        resumeMode: null,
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
      await update({
        phase: BUSY,
        step: 'reingresar',
        // Remembered in case the session expires: after login, the reingreso
        // continues on its own only for this same expediente.
        confirmedNumero: state.data?.numero || null,
        deadline: Date.now() + C.taskTimeoutMs,
      });
    } finally {
      actionLock = false;
    }
    render();
    runStep().catch(handleError);
  }

  async function cancelTask() {
    if (actionLock || phase() !== CONFIRM) return;
    actionLock = true;
    try {
      await update({
        phase: IDLE,
        step: null,
        data: null,
        message: { kind: 'info', text: 'Cancelado.' },
      });
    } finally {
      actionLock = false;
    }
    render();
  }

  // ---------------------------------------------------------------- session expired

  // A step landed on the login page. Wait for the user to log in, then retry.
  async function sessionExpired() {
    clearWatchdog();
    const numero = state.data?.numero || state.confirmedNumero || state.expediente;
    const step = state.step;

    if (step === 'checkResult') {
      // "Reingresar" on page 4 was clicked: unknown whether it went through. Don't retry.
      return fail(`La sesión expiró al reingresar ${numero}. Verifique el expediente antes de reintentar.`);
    }

    // Already confirmed (clicked "Reingr. Expte.") -> continue the reingreso after login.
    // Otherwise -> search again and stop at the confirmation.
    const submit = !!state.confirmedNumero && (step === 'reingresar' || step === 'fillReingreso');
    const what = submit ? `el reingreso de ${numero} continuará` : `la búsqueda de ${numero} se reanudará`;
    await update({
      phase: WAIT_LOGIN,
      step: null,
      resumeMode: submit ? 'submit' : 'confirm',
      message: { kind: 'warn', text: `La sesión expiró. Inicie sesión nuevamente` },
    });
    render();
  }

  // First non-login page after the session expired: the user is logged in again.
  async function resumeAfterLogin() {
    const autoSubmit = state.resumeMode === 'submit';
    await update({
      phase: BUSY,
      step: 'search',
      navigatedToSearch: false,
      data: null,
      message: null,
      autoSubmit,
      resumeMode: null,
      deadline: Date.now() + C.taskTimeoutMs,
    });
    render();
    await runStep();
  }

  async function cancelRetry() {
    await update({
      phase: IDLE,
      step: null,
      resumeMode: null,
      autoSubmit: false,
      confirmedNumero: null,
      message: { kind: 'info', text: 'Reintento cancelado. No se envió nada.' },
    });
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
      if (onLoginPage) return await sessionExpired();
      switch (state.step) {
        case 'search': return await stepSearch();
        case 'pickRow': return await stepPickRow();
        case 'readDetails': return await stepReadDetails();
        case 'reingresar': return await stepReingresar();
        case 'fillReingreso': return await stepFillReingreso();
        case 'checkResult': return await stepCheckResult();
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

    if (data.estado.toUpperCase() !== S.requiredEstado) {
      return fail(`No se puede reingresar. El expediente no se encuentra fuera de la institucion`);
    }

    // Retry after the session expired, and the user had already confirmed this
    // same expediente: continue straight to the reingreso.
    if (state.autoSubmit) {
      if (data.numero && data.numero === state.confirmedNumero) {
        await update({ step: 'reingresar', data, autoSubmit: false });
        return stepReingresar();
      }
      // Different number: don't continue on our own, ask again.
      await update({
        phase: CONFIRM, step: null, data, autoSubmit: false,
        message: { kind: 'warn', text: 'Se volvió a buscar tras iniciar sesión. Confirme de nuevo.' },
      });
      return render();
    }

    await update({ phase: CONFIRM, step: null, data });
    render();
  }

  // Page 3, after the user confirmed: click "Reingr. Expte.".
  async function stepReingresar() {
    const button = D.$(S.reingresoButton);
    if (!button) return fail('No se encontró el botón "Reingr. Expte." en la página del expediente.');
    const estado = D.read(S.detail.estado).toUpperCase();
    if (estado !== S.requiredEstado) {
      return fail(`El estado cambió a "${estado}". No se reingresó nada.`);
    }

    // Advance the step BEFORE clicking: the click leaves this page.
    await update({ step: 'fillReingreso' });
    render();
    armWatchdog();
    // Let page-hooks.js accept the site's "¿Desea Reingresar...?" dialog, once.
    const root = document.documentElement;
    root.dataset.ipsstAutoConfirm = S.reingresoConfirmText;
    try {
      D.click(button); // the onclick (and its confirm()) runs synchronously here
    } finally {
      delete root.dataset.ipsstAutoConfirm;
    }
  }

  // Page 4: fill "Obser. del Pase" and click "Reingresar". Everything else stays as is.
  async function stepFillReingreso() {
    const R = S.reingreso;
    await D.waitFor(() => D.$(R.observaciones) || D.$(S.errorViewer), {
      timeout: C.gridTimeoutMs, interval: C.pollMs, what: 'el formulario de reingreso',
    });
    const textarea = D.$(R.observaciones);
    const submit = D.$(R.submit);
    if (!textarea || !submit) {
      return fail(siteError() || 'No se abrió el formulario de reingreso.');
    }

    // Safety: this form must belong to the expediente the user confirmed.
    const numero = D.read(R.numero);
    if (numero && state.data?.numero && numero !== state.data.numero) {
      return fail(`El formulario de reingreso es de otro expediente (${numero}). No se envió nada.`);
    }

    D.setValue(textarea, state.observacion ?? '');
    await update({ step: 'checkResult' });
    render();
    armWatchdog();
    D.click(submit);
  }

  // Final page: success when the expediente is no longer FUERA DE LA INSTITUCION.
  async function stepCheckResult() {
    const numero = state.data?.numero || state.expediente;
    if (D.$(S.reingreso.submit)) {
      // Still on the form: the site rejected it.
      return fail(siteError() || `El sitio no aceptó el reingreso de ${numero}. Reintente nuevamente.`);
    }
    const estado = D.read(S.detail.estado).toUpperCase();
    if (!estado) {
      return fail(`No se pudo verificar el resultado de ${numero}. Revise la página.`);
    }
    if (estado === S.requiredEstado) {
      return fail(`${numero} sigue "${estado}". Revise la página.`);
    }

    clearWatchdog();
    await update({
      phase: IDLE,
      step: null,
      data: null,
      expediente: '',
      observacion: defaultObservation(),
      message: { kind: 'ok', text: `✓ ${numero} reingresado (estado: ${estado}).` },
    });
    render();
  }

  // Text of GeneXus error messages on the page, if any.
  function siteError() {
    return [...document.querySelectorAll(S.errorViewer)]
      .map((el) => el.textContent.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join(' ');
  }

  // ---------------------------------------------------------------- init

  async function init() {
    window.addEventListener('keydown', onGlobalKey, true);
    window.addEventListener('keyup', onGlobalKeyUp, true);
    // The page may grab focus on load (GXSetUserFocus); take it back.
    window.addEventListener('load', () => setTimeout(refocus, 50));

    state = (await send({ type: 'get' })) || {};

    // Session expired while the confirmation was on screen (e.g. page reloaded).
    if (onLoginPage && phase() === CONFIRM) {
      await update({ step: null, confirmedNumero: null });
      return sessionExpired();
    }
    if (phase() === WAIT_LOGIN) {
      render();
      if (!onLoginPage) await resumeAfterLogin();
      return;
    }

    render();

    if (phase() === BUSY) {
      if (onLoginPage) return sessionExpired();
      if (state.deadline && Date.now() > state.deadline) {
        return fail('Tiempo agotado. Intente de nuevo.');
      }
      runStep().catch(handleError);
    }
  }

  init().catch(handleError);
})();
