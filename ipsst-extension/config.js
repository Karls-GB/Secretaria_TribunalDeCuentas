// ALL selectors, URLs and settings live here, so a site change is a one-file fix.

const IPSST_CONFIG = {
  // Bare key that opens/closes the overlay. The site registers F1, F5 and F12.
  fKey: 'F2',

  defaultObservation: 'Sin observaciones.-',

  // From ExpValidation.cs (applied after trim + uppercase).
  expRegex: /^(43(0[1-9]|[1-4]\d|50)|1)-\d{1,6}-\d{4}(-[A-Z])?$/,

  // Max time a page may take to respond after a click / navigation.
  navTimeoutMs: 15000,
  // Max time for the whole "prepare" phase.
  taskTimeoutMs: 60000,
  // GeneXus grid wait.
  gridTimeoutMs: 10000,
  pollMs: 200,

  selectors: {
    loginPage: 'hexplogin.aspx',

    // Page 1 / 2: Buscar Expedientes
    searchInput: '#W0007_TEXTOBUSQUEDA',
    searchButton: "input[name='W0007BUTTON1']",
    gridCount: "input[name='W0007nRC_Gridexp']",
    gridRowNumberPrefix: 'W0007_EXPNUMERONUEVO_', // + 0001, 0002, ...
    gridDisplayIdPrefix: 'W0007_DISPLAY_',         // + 0001, 0002, ...

    // Page 3: expediente detail (hviewexpedientes.aspx?{expId})
    detail: {
      numero: "input[name='EXPNOMBRENUEVO']", // with letter, e.g. 4301-35016-2021-C
      causante: "input[name='EXPCAUSANTE']",
    },
  },

  // The real site uses .aspx; the local mock server uses the saved .html pages.
  // searchPage is resolved relative to the current page (/expedientes/).
  environments: {
    live: {
      host: 'webinterna.ipsst.local:8080',
      searchPage: 'hviewbuscarexpte.aspx?Expedientes',
      reloadSearchPage: false,
    },
    // The saved pages' Buscar button on page 2 and menu links point to the
    // real site, so locally the search page is always loaded fresh first.
    local: {
      searchPage: 'hviewbuscarexpte.html',
      reloadSearchPage: true,
    },
  },
};

function ipsstEnv(loc) {
  const { live, local } = IPSST_CONFIG.environments;
  return loc.host === live.host ? live : local;
}
