// Background service worker: holds the task state per tab.
// State lives in chrome.storage.session (not in memory), so it survives the
// worker being suspended and is wiped when the browser closes.

const keyFor = (tabId) => `tab:${tabId}`;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender.tab?.id;
  if (tabId == null) return false;

  (async () => {
    const key = keyFor(tabId);
    const current = (await chrome.storage.session.get(key))[key] || {};

    switch (msg.type) {
      case 'get':
        return current;
      case 'set': {
        const next = { ...current, ...msg.patch };
        await chrome.storage.session.set({ [key]: next });
        return next;
      }
      default:
        return current;
    }
  })().then(sendResponse, (err) => sendResponse({ error: String(err) }));

  return true; // async response
});

// The task is tied to its tab: drop the state when the tab closes.
chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove(keyFor(tabId));
});
