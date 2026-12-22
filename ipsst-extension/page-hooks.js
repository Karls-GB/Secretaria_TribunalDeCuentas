// Runs in the page's own JavaScript world (MAIN), so it can answer the site's
// native confirm() dialogs, which content scripts can't reach.
//
// It accepts ONE dialog, and only when content.js has just armed it by setting
// <html data-ipsst-auto-confirm="<expected text>"> right before clicking the
// button, and the dialog text contains that expected text. Every other
// confirm() on the site behaves normally.

(() => {
  const nativeConfirm = window.confirm;

  window.confirm = function (message) {
    const root = document.documentElement;
    const expected = root.dataset.ipsstAutoConfirm;
    if (expected && String(message).includes(expected)) {
      delete root.dataset.ipsstAutoConfirm;
      return true;
    }
    return nativeConfirm.call(window, message);
  };
})();
