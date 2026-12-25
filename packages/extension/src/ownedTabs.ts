// Copyright (c) 2026 rechrome contributors.
// SPDX-License-Identifier: Apache-2.0

// Which tabs rech opened, and closing them once their session is gone (rechrome #184).
//
// A tab is rech's when a rech session opened it: the connect page that became the session's tab, a
// tab the session created, and what its pages opened while it worked in them (popups). Any other tab
// in a session's group is the user's, and is only ever let go.
//
// This lives in the extension because its worker is the one part that is still there when the
// session process was killed, the daemon was stopped or the connection broke. The list is kept in
// storage.local: a worker restart loses all memory, and a reload of the extension also empties
// storage.session.
//
// When a session is lost, its tabs stay for a grace period, in a grey group named "closing". The
// session can take them back by connecting again. The user keeps one by dragging it out of that
// group, by typing in it or by going to another page in it, and it stays as long as they look at it.

import { debugLog } from './relayConnection';

// What rech says about the session in the connect page's `rech` parameter. Without it (an older
// rech, or plain Playwright) no tab is recorded, and everything works as it did before.
export type RechSession = {
  // The same for every connection of one named rech session, and says nothing about it.
  session: string;
  // How long the tabs of a lost session wait for it to come back.
  graceMs: number;
  policy: TabPolicy;
};

// rech's RECH_CLOSE_TABS: `auto` keeps Chrome's very last tab off macOS, where closing it quits
// Chrome; `keep-last` always keeps the session's last tab. Kept tabs show about:blank.
export type TabPolicy = 'auto' | 'all' | 'keep-last';

type OwnedTab = RechSession & {
  tabId: number;
  groupId: number;
  openedAt: number;
  // When the session's connection ended. Unset while it is connected.
  lostAt?: number;
  // Blanked and kept because it was Chrome's last tab: closed as soon as there is another one.
  blank?: boolean;
};

export type CloseReport = { total: number; closed: number; failed: number; visible: number; blanked: boolean };
export type Leftover = { id: number; url: string; title: string; openedAt?: number; lastUsedAt?: number; inUse: boolean };

const STORE_KEY = 'rechTabs';
const ALARM = 'rech-lost-tabs';
const NO_GROUP = -1;
const CLOSING_GROUP = { color: 'grey', title: 'closing' } as const;
// A tab that has to wait (the user is looking at it) is looked at again after this long.
const RETRY_MS = 30_000;
// No keyboard or mouse input for this long: nobody is looking at the screen.
const AWAY_SECONDS = 120;
// A page load, or a key press, that the session itself started can still land right after it is gone.
const LOAD_SETTLE_MS = 5_000;
const TYPING_SETTLE_MS = 1_000;
// How long a page has to answer us. On a busy computer a background tab gets little time, so one that is to
// be closed as hung, without knowing whether the user typed in it, has longer. A session that takes its tabs
// back can't wait that long: the connect page gives the worker 10 s.
const ANSWER_MS = 5_000;
const PATIENCE_MS = 15_000;
// How the history says the user went to a page: a search from the address bar, a bookmark. An address
// typed by hand looks the same as one rech opened.
const USER_TRANSITIONS = new Set(['address_bar', 'auto_bookmark', 'generated', 'keyword', 'keyword_generated']);

export function rechParams(url: string | undefined): { session?: RechSession; task?: string } {
  try {
    const value = JSON.parse(new URL(url!).searchParams.get('rech')!);
    if (typeof value.task === 'string')
      return { task: value.task };
    if (typeof value.session !== 'string' || !/^[\w-]{8,64}$/.test(value.session) || !Number.isFinite(value.graceMs) || value.graceMs < 0)
      return {};
    const policy = value.policy === 'all' || value.policy === 'keep-last' ? value.policy : 'auto';
    return { session: { session: value.session, graceMs: value.graceMs, policy } };
  } catch {
    return {};
  }
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<undefined>(resolve => timer = setTimeout(() => resolve(undefined), ms))]);
  } finally {
    clearTimeout(timer);
  }
}

// Chrome may give a tab a new id when it discards it. By old id.
const newIds = new Map<number, number>();
export const currentId = (tabId: number): number => newIds.has(tabId) ? currentId(newIds.get(tabId)!) : tabId;

const getTab = (tabId: number) => chrome.tabs.get(currentId(tabId)).catch(() => undefined);
const lastUsed = (tab: chrome.tabs.Tab) => (tab as { lastAccessed?: number }).lastAccessed ?? 0;

// Whether a debugger is on the tab: DevTools, another extension, a client on the debugging port.
const isDebugged = async (tabId: number) => (await chrome.debugger.getTargets()).some(target => target.tabId === tabId && target.attached);
// Chrome doesn't say which tab a DevTools window belongs to: while there is one, any tab with a debugger may be it.
const isInDevTools = async (tabId: number) => await isDebugged(tabId) && (await chrome.debugger.getTargets()).some(target => target.url.startsWith('devtools://'));

// Runs a function in the page, out of its own scripts' sight, also while it is still loading. No answers when
// it can't be asked: an error page, a sleeping tab, a page of Chrome's. Undefined when it doesn't answer in
// time: it hangs or shows a dialog.
async function askFrames<T>(tabId: number, func: () => T, allFrames: boolean, ms = ANSWER_MS): Promise<T[] | undefined> {
  const answers = chrome.scripting.executeScript({ target: { tabId, allFrames }, func, injectImmediately: true }).then(r => r.map(frame => frame.result as T), () => []);
  return await within(answers, ms);
}

const askPage = async <T>(tabId: number, func: () => T, ms?: number) => (await askFrames(tabId, func, false, ms))?.[0];

// In a page: remembers when something was last typed, pasted or picked in it. After the session is
// lost, only the user can do that.
function watchTyping(): void {
  const scope = globalThis as { rechTypedAt?: number };
  if (scope.rechTypedAt !== undefined)
    return;
  scope.rechTypedAt = 0;
  addEventListener('input', event => {
    if (event.isTrusted)
      scope.rechTypedAt = Date.now();
  }, { capture: true, passive: true });
}

// The tab the user had in front until this one opened in its window.
export async function tabBehind(tabId: number): Promise<number | undefined> {
  const tab = await getTab(tabId);
  const others = tab ? (await chrome.tabs.query({ windowId: tab.windowId })).filter(t => t.id !== tabId && lastUsed(t)) : [];
  return others.sort((a, b) => lastUsed(b) - lastUsed(a))[0]?.id;
}

// ─── Closing a tab for good ────────────────────────────────────────────────

async function removeTab(tabId: number, ms: number): Promise<boolean> {
  await within(chrome.tabs.remove(currentId(tabId)).catch(() => {}), ms);
  return !await getTab(tabId);
}

// Runs `action` while the debugger answers the page's dialogs: "leave site?" with yes, any other
// with cancel, so that no confirm() is agreed to on the user's behalf.
async function answeringDialogs<T>(tabId: number, attached: boolean, action: () => Promise<T>): Promise<T> {
  const target = { tabId };
  const answer = (accept: boolean) => chrome.debugger.sendCommand(target, 'Page.handleJavaScriptDialog', { accept }).catch(() => {});
  if (!attached) {
    try {
      await chrome.debugger.attach(target, '1.3');
    } catch {
      return await action(); // A page of Chrome itself: it has no dialogs.
    }
    await within(chrome.debugger.sendCommand(target, 'Page.enable').catch(() => {}), 1_000);
  }
  const onEvent = (source: chrome.debugger.Debuggee, method: string, params?: any) => {
    if (source.tabId === tabId && method === 'Page.javascriptDialogOpening')
      void answer(params?.type === 'beforeunload');
  };
  chrome.debugger.onEvent.addListener(onEvent);
  try {
    await within(answer(false), 1_000); // One that is open already.
    return await action();
  } finally {
    chrome.debugger.onEvent.removeListener(onEvent);
    if (!attached)
      await chrome.debugger.detach(target).catch(() => {});
  }
}

// Shows another tab of the window, as Chrome does when its active tab closes.
async function activateNeighbour(tab: chrome.tabs.Tab): Promise<boolean> {
  const others = (await chrome.tabs.query({ windowId: tab.windowId })).filter(t => t.id !== tab.id);
  const next = others.find(t => t.id === tab.openerTabId) ?? others.find(t => t.index > tab.index) ?? others[others.length - 1];
  if (next?.id === undefined)
    return false;
  return !!await chrome.tabs.update(next.id, { active: true }).catch(() => undefined);
}

// chrome.tabs.remove alone is not enough: a page with unsaved input stays open, and Chrome brings it
// to the front to ask. A background tab is discarded first, which drops its page without asking and
// also works on a page that hangs. The only tab of a window can't be discarded, and a tab with a debugger
// on it must not be: if that one changed the page's size (DevTools' device toolbar does), the discard
// crashes the whole browser (seen in Chrome 148, not in 159). There the question is answered through the
// debugger.
async function closeTab(tabId: number, attached: boolean): Promise<boolean> {
  const tab = await getTab(tabId);
  if (!tab)
    return true;
  if (!attached && !await isDebugged(tabId) && (!tab.active || await activateNeighbour(tab))) {
    const discarded = await within(chrome.tabs.discard(tabId).catch(() => undefined), 2_000);
    // onReplaced says so as well, but maybe later.
    if (discarded?.id !== undefined && discarded.id !== tabId)
      newIds.set(tabId, discarded.id);
    if ((await getTab(tabId))?.discarded !== false && await removeTab(tabId, 2_000))
      return true;
  }
  return await answeringDialogs(currentId(tabId), attached, () => removeTab(tabId, 5_000));
}

async function blankTab(tabId: number, attached: boolean): Promise<void> {
  await answeringDialogs(tabId, attached, async () => {
    await within(chrome.tabs.update(tabId, { url: 'about:blank' }).catch(() => undefined), 2_000);
  });
}

// ─── The list ──────────────────────────────────────────────────────────────

export class OwnedTabs {
  private _tabs = new Map<number, OwnedTab>();
  // Tabs that were rech's and that the user, or `rech close --keep-tabs`, decided to keep.
  private _kept = new Set<number>();
  private _saving: Promise<void> = Promise.resolve();
  private _timer: ReturnType<typeof setTimeout> | undefined;
  private _sweeping: Promise<void> | undefined;
  private _closing: Promise<unknown> = Promise.resolve();
  private _sweptAt = 0;
  readonly ready: Promise<void>;

  private _updatedListener = (tabId: number, change: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void this.ready.then(() => this._onTabUpdated(tabId, change, tab));
  // The user moved on, or another tab opened: a tab that had to wait may go now.
  private _recheckListener = () => void this.ready.then(() => {
    if ([...this._tabs.values()].some(t => t.lostAt !== undefined && Date.now() >= t.lostAt + t.graceMs))
      this._wake(1_000);
  });

  // Listeners must be added while the worker's script runs, or the event that woke it is lost.
  constructor() {
    chrome.alarms.onAlarm.addListener(alarm => {
      if (alarm.name === ALARM)
        void this._sweep();
    });
    // Tab ids mean nothing after a browser restart.
    chrome.runtime.onStartup.addListener(() => void this.ready.then(() => {
      this._tabs.clear();
      this._kept.clear();
      this._save();
    }));
    chrome.tabs.onRemoved.addListener(tabId => void this.ready.then(() => this._forget(tabId)));
    chrome.tabs.onReplaced.addListener((added, removed) => {
      newIds.set(removed, added);
      void this.ready.then(() => {
        const tab = this._tabs.get(removed);
        if (tab)
          this._tabs.set(added, { ...tab, tabId: added });
        if (this._kept.has(removed))
          this._kept.add(added);
        this._forget(removed);
      });
    });
    this._listen(true);
    this.ready = this._load().catch(error => debugLog('Error reading the tab list:', error)).then(() => this._listen(!!this._tabs.size));
  }

  // Chrome wakes the worker for these events whenever the user does something with any tab, so they are
  // off while there is no tab to look after.
  private _listen(on: boolean): void {
    const method = on ? 'addListener' : 'removeListener';
    chrome.tabs.onUpdated[method](this._updatedListener);
    chrome.tabs.onActivated[method](this._recheckListener);
    chrome.tabs.onCreated[method](this._recheckListener);
  }

  // A worker that starts has no connection yet, so every recorded session is lost.
  private async _load(): Promise<void> {
    const stored = (await chrome.storage.local.get(STORE_KEY))[STORE_KEY] as { tabs?: OwnedTab[], kept?: number[] } | undefined;
    const now = Date.now();
    const lost: OwnedTab[] = [];
    for (const record of stored?.tabs ?? []) {
      const tab = await getTab(record.tabId);
      if (!tab)
        continue;
      // In another group, or in none: the user took it while the worker was away.
      if (tab.groupId !== record.groupId) {
        this._kept.add(record.tabId);
        continue;
      }
      if (record.lostAt === undefined)
        lost.push(record);
      this._tabs.set(record.tabId, { ...record, lostAt: record.lostAt ?? now });
    }
    for (const tabId of stored?.kept ?? []) {
      if (await getTab(tabId))
        this._kept.add(tabId);
    }
    if (!stored?.tabs?.length)
      return;
    this._save();
    this._schedule();
    void this._startWaiting(lost);
  }

  private _save(): void {
    this._listen(!!this._tabs.size);
    const value = { tabs: [...this._tabs.values()], kept: [...this._kept] };
    this._saving = this._saving.then(() => chrome.storage.local.set({ [STORE_KEY]: value })).catch(error => debugLog('Error saving the tab list:', error));
  }

  private _forget(tabId: number): void {
    if (this._tabs.delete(tabId) || this._kept.delete(tabId))
      this._save();
  }

  // ─── Used by a connected session ─────────────────────────────────────────

  add(tabId: number, session: RechSession): void {
    const known = this._tabs.get(tabId);
    this._kept.delete(tabId);
    this._tabs.set(tabId, { ...session, tabId, groupId: known?.groupId ?? NO_GROUP, openedAt: known?.openedAt ?? Date.now() });
    this._save();
    this._schedule();
  }

  setGroup(tabId: number, groupId: number): void {
    const tab = this._tabs.get(tabId);
    if (!tab || tab.groupId === groupId)
      return;
    tab.groupId = groupId;
    this._save();
  }

  // The tab is the user's: it is never closed, nor listed as left behind.
  keep(tabId: number): void {
    this._tabs.delete(tabId);
    this._kept.add(tabId);
    this._save();
  }

  has(tabId: number): boolean {
    return this._tabs.has(tabId);
  }

  ofSession(session: string): number[] {
    return [...this._tabs.values()].filter(t => t.session === session).map(t => t.tabId);
  }

  // The session's connection ended without `rech close`: its tabs start waiting.
  async lost(session: string): Promise<void> {
    await this.ready;
    const tabs = [...this._tabs.values()].filter(t => t.session === session && t.lostAt === undefined);
    for (const tab of tabs)
      tab.lostAt = Date.now();
    this._save();
    this._schedule();
    await this._startWaiting(tabs);
  }

  // A lost session is back: its tabs that still answer, the last used first. One that the user typed in is
  // theirs. One that hangs, sleeps or shows a dialog would block the new connection: its time is up.
  async takeBack(session: string): Promise<(chrome.tabs.Tab & { id: number })[]> {
    await this.ready;
    // What is closing right now must not be taken back.
    await within(this._closing, 3_000);
    const lost = [...this._tabs.values()].filter(t => t.session === session && t.lostAt !== undefined).map(t => ({ ...t }));
    for (const { tabId } of lost) {
      const record = this._tabs.get(tabId)!;
      delete record.lostAt;
      delete record.blank;
    }
    this._save();
    const back: (chrome.tabs.Tab & { id: number })[] = [];
    await Promise.all(lost.map(async lostTab => {
      const tab = await getTab(lostTab.tabId);
      const [answers, typedIn] = tab && !tab.discarded ? await Promise.all([askPage(lostTab.tabId, () => true), this._wasTypedIn(lostTab, ANSWER_MS)]) : [];
      const record = this._tabs.get(lostTab.tabId);
      if (answers && typedIn)
        await this._handOver(lostTab.tabId);
      else if (answers)
        back.push({ ...tab!, id: tab!.id! });
      else if (record)
        Object.assign(record, { lostAt: lostTab.lostAt, graceMs: 0 });
    }));
    this._save();
    void this._sweep();
    await this._releaseOthers(lost.map(t => t.groupId));
    return back.sort((a, b) => lastUsed(b) - lastUsed(a));
  }

  async close(tabIds: number[], options: { attached: (tabId: number) => boolean, policy?: TabPolicy, skipVisible?: boolean, onlyLost?: boolean }): Promise<CloseReport> {
    const report: CloseReport = { total: tabIds.length, closed: 0, failed: 0, visible: 0, blanked: false };
    const tabs = (await Promise.all(tabIds.map(getTab))).filter(tab => !!tab);
    report.closed = tabIds.length - tabs.length;
    // Background tabs first, so that no window shows one tab after the other.
    tabs.sort((a, b) => Number(a.active) - Number(b.active));
    for (const { id } of tabs) {
      const tabId = id!;
      // Its session came back while others were closing.
      if (options.onlyLost && this._tabs.get(tabId)?.lostAt === undefined)
        continue;
      const attached = options.attached(tabId);
      if (options.skipVisible && await this._isVisible(tabId)) {
        ++report.visible;
        continue;
      }
      const policy = options.policy ?? this._tabs.get(tabId)?.policy ?? 'auto';
      if (await this._mustStay(tabId, tabIds, policy)) {
        await blankTab(tabId, attached);
        report.blanked = true;
        const record = this._tabs.get(tabId);
        if (policy === 'keep-last')
          this.keep(tabId);
        else if (record)
          record.blank = true;
        this._save();
        continue;
      }
      if (await closeTab(tabId, options.attached(tabId))) {
        ++report.closed;
        this._forget(tabId);
      } else {
        ++report.failed;
      }
    }
    return report;
  }

  // ─── Lost sessions ───────────────────────────────────────────────────────

  private _onTabUpdated(tabId: number, change: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab): void {
    const record = this._tabs.get(tabId);
    if (record?.lostAt === undefined)
      return;
    // Dragged out of the "closing" group, or pinned: the user keeps it.
    if (change.groupId !== undefined && change.groupId !== record.groupId)
      this.keep(tabId);
    // No session is there to load another page, so with the user in front of it, it was the user.
    else if (change.url !== undefined && !record.blank && tab.active && Date.now() > record.lostAt + LOAD_SETTLE_MS)
      void this._isLookedAt(tabId).then(async looking => looking && await this._handOver(tabId));
    else if (change.url !== undefined && record.blank && change.url !== 'about:blank')
      void this._handOver(tabId);
    else if (change.status === 'complete')
      void askFrames(tabId, watchTyping, true);
  }

  private async _handOver(tabId: number): Promise<void> {
    this.keep(tabId);
    await chrome.tabs.ungroup(tabId).catch(() => {});
  }

  private async _startWaiting(tabs: OwnedTab[]): Promise<void> {
    await Promise.all([
      ...tabs.map(t => askFrames(t.tabId, watchTyping, true)),
      ...[...new Set(tabs.map(t => t.groupId))].filter(groupId => groupId !== NO_GROUP)
          .map(groupId => chrome.tabGroups.update(groupId, { ...CLOSING_GROUP }).catch(() => {})),
    ]);
    await this._releaseOthers(tabs.map(t => t.groupId));
  }

  // A tab of the user's in a "closing" group is not closing.
  private async _releaseOthers(groupIds: number[]): Promise<void> {
    for (const groupId of new Set(groupIds)) {
      const tabs = groupId === NO_GROUP ? [] : await chrome.tabs.query({ groupId });
      const others = tabs.map(t => t.id!).filter(tabId => !this._tabs.has(tabId));
      if (others.length)
        await chrome.tabs.ungroup(others).catch(() => {});
    }
  }

  // By the user, since the session was lost. Undefined when the page doesn't say in time. The page itself is
  // also asked alone, because one frame that hangs holds up the answer of all.
  private async _wasTypedIn(tab: OwnedTab, ms: number): Promise<boolean | undefined> {
    const typedAt = () => (globalThis as { rechTypedAt?: number }).rechTypedAt ?? 0;
    const [page, frames] = await Promise.all([false, true].map(allFrames => askFrames(tab.tabId, typedAt, allFrames, ms)));
    if (page || frames)
      return [...page ?? [], ...frames ?? []].some(at => at > tab.lostAt! + TYPING_SETTLE_MS);
  }

  private _schedule(): void {
    const tabs = [...this._tabs.values()];
    const waiting = tabs.filter(t => t.lostAt !== undefined && !t.blank);
    clearTimeout(this._timer);
    if (!waiting.length) {
      // While a session is connected, this only matters if Chrome stops the worker: started again, the
      // worker finds the session lost.
      if (tabs.some(t => t.lostAt === undefined))
        void chrome.alarms.create(ALARM, { delayInMinutes: 1 });
      else
        void chrome.alarms.clear(ALARM);
      return;
    }
    // What the last sweep saw and left open had a reason to stay, so it waits for the next round.
    const next = Math.min(...waiting.map(t => t.lostAt! + t.graceMs).map(due => due > this._sweptAt ? due : this._sweptAt + RETRY_MS));
    this._wake(Math.max(next - Date.now(), 0));
  }

  // The timer is exact but dies with the worker, which Chrome stops after 30 idle seconds. The alarm
  // wakes the worker again.
  private _wake(ms: number): void {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => void this._sweep(), ms);
    void chrome.alarms.create(ALARM, { when: Date.now() + ms + 500 });
  }

  private async _sweep(): Promise<void> {
    await this.ready;
    this._sweeping ??= (async () => {
      this._sweptAt = Date.now();
      const due = [...this._tabs.values()].filter(t => t.lostAt !== undefined && Date.now() >= t.lostAt + t.graceMs);
      // All at once, because a page that hangs takes the whole time.
      const hangs = await Promise.all(due.map(async t => await this._wasTypedIn(t, PATIENCE_MS) === undefined));
      // One session at a time: the keep-last rule is about a session's own tabs.
      for (const session of new Set(due.map(t => t.session))) {
        const mayGo = await Promise.all(due.map(async (t, i) => {
          if (t.session !== session)
            return false;
          // Asked again, because the user may have typed while others were slow. A page that answered before
          // and is silent now gets its next chance later.
          const typedIn = await this._wasTypedIn(t, ANSWER_MS);
          if (typedIn)
            await this._handOver(t.tabId);
          return (typedIn === false || (typedIn === undefined && hangs[i])) && !await this._isLookedAt(t.tabId);
        }));
        const tabIds = due.filter((t, i) => mayGo[i] && this._tabs.get(t.tabId)?.lostAt !== undefined).map(t => t.tabId);
        if (!tabIds.length)
          continue;
        const closing = this.close(tabIds, { attached: () => false, onlyLost: true });
        this._closing = closing.catch(() => {});
        await closing;
      }
      await this._releaseOthers(due.map(t => t.groupId));
    })().catch(error => debugLog('Error closing the tabs of a lost session:', error)).finally(() => {
      this._sweeping = undefined;
      this._schedule();
    });
    await this._sweeping;
  }

  private async _isVisible(tabId: number, ms?: number): Promise<boolean> {
    const tab = await getTab(tabId);
    if (!tab?.active || (await chrome.windows.get(tab.windowId).catch(() => undefined))?.state === 'minimized')
      return false;
    // Also "hidden" when other windows cover this one. No answer: it is the active tab, so assume it is seen.
    return await askPage(tabId, () => document.visibilityState, ms) !== 'hidden';
  }

  private async _isLookedAt(tabId: number): Promise<boolean> {
    return await isInDevTools(tabId) || await this._isVisible(tabId) && await chrome.idle.queryState(AWAY_SECONDS) === 'active';
  }

  // Whether closing this tab, the last of `closing`, breaks the policy.
  private async _mustStay(tabId: number, closing: number[], policy: TabPolicy): Promise<boolean> {
    if (policy === 'all')
      return false;
    if (policy === 'keep-last') {
      const others = closing.filter(id => id !== tabId);
      return !(await Promise.all(others.map(getTab))).some(tab => !!tab);
    }
    if ((await chrome.runtime.getPlatformInfo()).os === 'mac')
      return false;
    const windows = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
    return !windows.some(w => w.tabs?.some(t => t.id !== tabId));
  }

  // ─── Tabs left behind before there was a list ────────────────────────────

  // Tabs that provably came from rech and belong to no session: on the list and lost, or with this
  // extension's own connect page as the first entry of their history. A tab the session opened as a
  // second one (`tab-new`) starts at about:blank, like any other, so it can't be told apart.
  // Reading a tab's history takes the debugger, so this runs only when rech asks for it.
  // `askingTabId` is rech's page that asks, and `behind` the tab it covers.
  async leftovers(isConnected: (tabId: number) => boolean, askingTabId: number, behind: number | undefined): Promise<Leftover[]> {
    await this.ready;
    const found: Leftover[] = [];
    const tabs = await chrome.tabs.query({});
    // Chrome brings tabs and their groups back after a restart, but the list is empty then.
    const closing = new Set((await chrome.tabGroups.query(CLOSING_GROUP)).map(group => group.id));
    const check = async (tab: chrome.tabs.Tab) => {
      const record = this._tabs.get(tab.id!);
      const openedAt = record ? record.openedAt : await connectPageTime(tab);
      if (record || openedAt !== undefined)
        found.push({ id: tab.id!, url: tab.url ?? '', title: tab.title ?? '', openedAt: openedAt || undefined, lastUsedAt: lastUsed(tab) || undefined, inUse: tab.id === behind || await isInDevTools(tab.id!) || await this._isVisible(tab.id!, 2_000) });
    };
    const candidates = tabs.filter(tab => tab.id !== undefined && tab.id !== askingTabId && !isConnected(tab.id) && !this._kept.has(tab.id)
        // Pinned or put in a group: the user took it over.
        && !tab.pinned && (this._tabs.has(tab.id) ? this._tabs.get(tab.id)!.lostAt !== undefined : tab.groupId === NO_GROUP || closing.has(tab.groupId)));
    for (let i = 0; i < candidates.length; i += 8)
      await Promise.all(candidates.slice(i, i + 8).map(tab => within(check(tab), 5_000)));
    return found.sort((a, b) => (a.openedAt ?? 0) - (b.openedAt ?? 0));
  }
}

// When this extension's connect page opened the tab: 0 if the page doesn't say. Undefined if another
// page did, or if the user went on in the tab.
async function connectPageTime(tab: chrome.tabs.Tab): Promise<number | undefined> {
  const own = connectTime(tab.url);
  if (own !== undefined)
    return own;
  if (!tab.url || !/^(https?|file|about|data|blob):/.test(tab.url))
    return undefined;
  const target = { tabId: tab.id! };
  try {
    await chrome.debugger.attach(target, '1.3');
  } catch {
    return undefined;
  }
  try {
    const history: any = await chrome.debugger.sendCommand(target, 'Page.getNavigationHistory');
    const entries: { url: string, transitionType: string }[] = history?.entries ?? [];
    return entries.some(entry => USER_TRANSITIONS.has(entry.transitionType)) ? undefined : connectTime(entries[0]?.url);
  } catch {
    return undefined;
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
}

function connectTime(value: string | undefined): number | undefined {
  try {
    const url = new URL(value!);
    if (url.protocol !== 'chrome-extension:' || url.host !== chrome.runtime.id || url.pathname !== '/connect.html' || !url.searchParams.get('mcpRelayUrl'))
      return undefined;
    // The relay sets the expiry 30 s after it opens the page.
    const expires = Number(url.searchParams.get('expires'));
    return expires > 30_000 ? expires - 30_000 : 0;
  } catch {
    return undefined;
  }
}
