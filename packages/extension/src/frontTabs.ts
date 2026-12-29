/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// Which tab the user has in front in each window, so that they get it back when a page of rech's comes up
// by itself: the connect page, which Chrome always opens in front, or a tab that a session's page opened.
//
// `lastAccessed` doesn't tell: a tab that opens in the background has the time it was opened, so it looks as
// if the user had been there last. Only the events do. They are kept in storage.session, because Chrome stops
// the worker after 30 idle seconds.

import { lastUsed } from './ownedTabs';
import { debugLog } from './relayConnection';

const STORE_KEY = 'rechFrontTabs';
const REMEMBER = 10;
const RESTORE_MS = 30_000;

const getTab = (tabId: number) => chrome.tabs.get(tabId).catch(() => undefined);
const isConnectPage = (tab: chrome.tabs.Tab) => [tab.url, tab.pendingUrl].some(url => url?.startsWith(chrome.runtime.getURL('connect.html')));

export class FrontTabs {
  // By window, the latest first.
  private _fronts = new Map<number, number[]>();
  // By tab: it comes up by itself once. After that, it is in front because the user went to it.
  private _givenBack = new Map<number, Promise<void>>();
  // Those that are just doing so. Chrome says they are in front, but the user didn't go there.
  private _comingUp = new Set<number>();
  // One event after the other, in the order Chrome sent them.
  private _queue: Promise<void>;

  // Listeners must be added while the worker's script runs, or the event that woke it is lost.
  constructor() {
    chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
      if (!this._comingUp.has(tabId))
        this._then(() => this._cameToFront(tabId, windowId));
    });
    chrome.tabs.onReplaced.addListener((added, removed) => this._then(() => {
      for (const [windowId, tabs] of this._fronts)
        this._fronts.set(windowId, tabs.map(tabId => tabId === removed ? added : tabId));
      return true;
    }));
    chrome.windows.onRemoved.addListener(windowId => this._then(() => this._fronts.delete(windowId)));
    this._queue = this._load().catch(error => debugLog('Error reading the tabs in front:', error));
  }

  private async _load(): Promise<void> {
    const [stored, active] = await Promise.all([chrome.storage.session.get<{ [STORE_KEY]?: [number, number[]][] }>(STORE_KEY), chrome.tabs.query({ active: true })]);
    for (const [windowId, tabs] of stored[STORE_KEY] ?? [])
      this._fronts.set(windowId, tabs);
    // The first start since the browser or the extension did.
    for (const { id, windowId } of active) {
      if (id !== undefined && !this._fronts.has(windowId))
        this._fronts.set(windowId, [id]);
    }
  }

  private _then(change: () => boolean): void {
    this._queue = this._queue.then(async () => {
      if (change())
        await chrome.storage.session.set({ [STORE_KEY]: [...this._fronts] });
    }).catch(error => debugLog('Error keeping the tabs in front:', error));
  }

  private _cameToFront(tabId: number, windowId: number): boolean {
    const tabs = this._fronts.get(windowId) ?? [];
    if (tabs[0] === tabId)
      return false;
    this._fronts.set(windowId, [tabId, ...tabs.filter(id => id !== tabId)].slice(0, REMEMBER));
    return true;
  }

  // The tab the user had in front until this one came up in its window.
  async before(tabId: number): Promise<number | undefined> {
    await this._queue;
    const windowId = (await getTab(tabId))?.windowId;
    for (const id of this._fronts.get(windowId!) ?? []) {
      const other = id === tabId ? undefined : await getTab(id);
      // Another connect page came up by itself as well.
      if (other && other.windowId === windowId && !isConnectPage(other))
        return id;
    }
  }

  // `tabId` came up by itself: puts the tab in front again that was there before, except when that is `unless`.
  giveBack(tabId: number, unless?: number): Promise<void> {
    let done = this._givenBack.get(tabId);
    if (!done) {
      this._comingUp.add(tabId);
      done = this._giveBack(tabId, unless).finally(() => this._comingUp.delete(tabId));
      this._givenBack.set(tabId, done);
    }
    return done;
  }

  private async _giveBack(tabId: number, unless?: number): Promise<void> {
    const before = await this.before(tabId);
    if (before !== undefined && before !== unless && (await getTab(tabId))?.active)
      await chrome.tabs.update(before, { active: true }).catch(() => {});
    // The user stays at it, or never went there, and then it isn't a tab to go back to either.
    const tab = await getTab(tabId);
    this._then(() => tab?.active ? this._cameToFront(tabId, tab.windowId) : this._forget(tabId));
  }

  // The extension opened a window for this tab, the profile's first one. If the user goes on where they left off, Chrome
  // adds their tabs from last time to it, but leaves the one in front that is there. This puts theirs in front again.
  giveWay({ id, windowId }: { id: number, windowId: number }, openedAt: number): void {
    const look = async () => {
      const tabs = await chrome.tabs.query({ windowId });
      // Chrome brings back when a tab was last in front, too.
      const [theirs] = tabs.filter(tab => lastUsed(tab) && lastUsed(tab) < openedAt).sort((a, b) => lastUsed(b) - lastUsed(a));
      if (!theirs)
        return;
      stop();
      if (tabs.some(tab => tab.id === id && tab.active))
        await chrome.tabs.update(theirs.id!, { active: true });
    };
    const lookAgain = () => void look().catch(error => debugLog('Error looking for the tabs from last time:', error));
    const stop = () => {
      clearTimeout(timer);
      chrome.tabs.onCreated.removeListener(lookAgain);
    };
    const timer = setTimeout(stop, RESTORE_MS);
    chrome.tabs.onCreated.addListener(lookAgain);
    lookAgain();
  }

  private _forget(tabId: number): boolean {
    for (const [windowId, tabs] of this._fronts)
      this._fronts.set(windowId, tabs.filter(id => id !== tabId));
    return true;
  }
}
