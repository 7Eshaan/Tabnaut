/**
 * The tab Tabnaut works on: the active tab in the panel's own window. Tests
 * (and debugging) can pin a tab with `?tab=<id>` in the panel URL, since a
 * panel opened as a normal tab would otherwise see itself.
 */
import type { Browser } from 'wxt/browser';

export type Tab = Browser.tabs.Tab;

function pinnedTabId(): number | null {
  const value = new URLSearchParams(location.search).get('tab');
  const id = value === null ? Number.NaN : Number(value);
  return Number.isInteger(id) ? id : null;
}

export async function currentTab(): Promise<Tab | undefined> {
  const pinned = pinnedTabId();
  if (pinned !== null) return browser.tabs.get(pinned).catch(() => undefined);
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  return tab;
}

/**
 * The window the panel belongs to. A panel pinned to a tab (in tests) belongs
 * to that tab's window, as a side panel there would.
 */
export async function panelWindowId(): Promise<number> {
  const pinned = pinnedTabId();
  if (pinned !== null) {
    const tab = await browser.tabs.get(pinned).catch(() => undefined);
    if (tab?.windowId !== undefined) return tab.windowId;
  }
  const win = await browser.windows.getCurrent();
  return win.id ?? browser.windows.WINDOW_ID_NONE;
}

/** Calls `onChange` when the current tab switches, navigates or finishes loading. */
export function watchCurrentTab(onChange: () => void): () => void {
  let windowId: number | undefined;
  void browser.windows.getCurrent().then((win) => {
    windowId = win.id;
  });
  const pinned = pinnedTabId();

  const activated = (info: Browser.tabs.OnActivatedInfo) => {
    if (pinned === null && (windowId === undefined || info.windowId === windowId)) onChange();
  };
  const updated = (tabId: number, change: Browser.tabs.OnUpdatedInfo, tab: Tab) => {
    if (!('url' in change) && change.status !== 'complete') return;
    const ours = pinned !== null ? tabId === pinned : tab.active && tab.windowId === windowId;
    if (ours) onChange();
  };
  browser.tabs.onActivated.addListener(activated);
  browser.tabs.onUpdated.addListener(updated);
  return () => {
    browser.tabs.onActivated.removeListener(activated);
    browser.tabs.onUpdated.removeListener(updated);
  };
}
