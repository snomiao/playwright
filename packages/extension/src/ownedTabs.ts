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

import { ProjectGroups } from './projectGroups';
import { debugLog } from './relayConnection';

// What rech says about the session in the connect page's `rech` parameter. Without it (an older
// rech, or plain Playwright) no tab is recorded, and everything works as it did before.
export type RechSession = {
  // The same for every connection of one named rech session, and says nothing about it.
  session: string;
  // How long the tabs of a lost session wait for it to come back.
  graceMs: number;
  policy: TabPolicy;
  // The session was closed after it got lost: its old tabs still close, and don't come back.
  fresh?: boolean;
  // The sessions of a project share a tab group. Without it (an older rech), the session has a group of its own.
  project?: { key: string; name: string };
};

// rech's RECH_CLOSE_TABS: `auto` keeps Chrome's very last tab off macOS, where closing it quits
// Chrome; `keep-last` always keeps the session's last tab. Kept tabs show about:blank.
export type TabPolicy = 'auto' | 'all' | 'keep-last';

export type OwnedTab = Omit<RechSession, 'fresh'> & {
  tabId: number;
  groupId: number;
  openedAt: number;
  // When the session's connection ended. Unset while it is connected.
  lostAt?: number;
  // Blanked and kept because it was Chrome's last tab: closed as soon as there is another one.
  blank?: boolean;
  // We are putting it into another group ourselves.
  moving?: true;
};
// A tab of the user's that a session works in. rech never closes it.
export type GivenTab = { session: string; groupId: number; moving?: true };

export type CloseReport = { total: number; closed: number; failed: number; visible: number; blanked: boolean };
export type Leftover = { id: number; url: string; title: string; openedAt?: number; lastUsedAt?: number; inUse: boolean;
  // Its session was just lost and may still come back for it. If not, the tab closes by itself then.
  closesAt?: number;
};
type Leftovers = { tabs: (Leftover & { closed?: boolean })[]; report?: CloseReport };

// Why a tab stays open: somebody may be using it, or it isn't ours to close any more.
type Reason = 'visible' | 'theirs';
type Outcome = Reason | 'closed' | 'failed' | 'blanked';
type CloseOptions = {
  attached: (tabId: number) => boolean;
  policy?: TabPolicy;
  skipVisible?: boolean;
  // Both have a last look at each tab when its turn comes: closing the others took time, and meanwhile its session
  // may be back, or the user may have turned to it. `ask` may take its time. `check` gets the tab as Chrome sees it
  // after that, and answers at once.
  ask?: (tabId: number) => Promise<Reason | undefined>;
  check?: (tab: chrome.tabs.Tab) => Reason | undefined;
};
// Called when only the profile's last tab is left to close, with the result as it will be. Chrome unloads the profile
// with that tab, and this worker with it, so nobody hears of it afterwards.
type BeforeTheLast<T> = (result: T) => Promise<void>;

const STORE_KEY = 'rechTabs';
const ALARM = 'rech-lost-tabs';
export const NO_GROUP = -1;
const CLOSING_GROUP = { color: 'grey', title: 'closing' } as const;
export const isClosingGroup = ({ color, title }: chrome.tabGroups.TabGroup) => color === CLOSING_GROUP.color && title === CLOSING_GROUP.title;
// After a reload of the extension, or when Chrome has stopped the worker, a session is back by then. Until then its group
// stays as it is.
const BACK_MS = 10_000;
// A tab that has to wait (the user is looking at it) is looked at again after this long.
const RETRY_MS = 30_000;
// No keyboard or mouse input for this long: nobody is looking at the screen.
const AWAY_SECONDS = 120;
// A page load, or a key press, that the session itself started can still land right after it is gone.
// Behind the name of a session that was closed while its tabs were waiting: nobody comes back for them.
const LET_GO = ' (closed)';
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
// The relay gives its connect page this long to connect.
const CONNECT_MS = 30_000;
// Where a tab starts that a session opens without the connect page. An extension can attach to its own pages and to
// about:blank, but not to `about:blank#something`.
export const startPage = () => chrome.runtime.getURL(`session.html?opened=${Date.now()}`);

// `background`: a program opened the session, so the user keeps what they have in front. An older rech doesn't say.
export function rechParams(url: string | undefined): { session?: RechSession; task?: string; background?: boolean } {
  try {
    const value = JSON.parse(new URL(url!).searchParams.get('rech')!);
    if (typeof value.task === 'string')
      return { task: value.task };
    const background = value.background === true;
    if (typeof value.session !== 'string' || !/^[\w-]{8,64}$/.test(value.session) || !Number.isFinite(value.graceMs) || value.graceMs < 0)
      return { background };
    const policy = value.policy === 'all' || value.policy === 'keep-last' ? value.policy : 'auto';
    const { key, name } = value.project ?? {};
    const project = typeof key === 'string' && /^[\w-]{8,64}$/.test(key) && typeof name === 'string' && name ? { key, name: name.slice(0, 64) } : undefined;
    return { session: { session: value.session, graceMs: value.graceMs, policy, fresh: value.fresh === true, ...project && { project } }, background };
  } catch {
    return {};
  }
}

export async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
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

export const getTab = (tabId: number) => chrome.tabs.get(currentId(tabId)).catch(() => undefined);
export const lastUsed = (tab: chrome.tabs.Tab) => (tab as { lastAccessed?: number }).lastAccessed ?? 0;

// One of this extension's, such as another client's connect page.
export const isOwnPage = (tab: chrome.tabs.Tab) => (tab.pendingUrl || tab.url || '').startsWith(chrome.runtime.getURL(''));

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

// Chrome leaves the debugger on a tab when it stops the worker. The next worker can't attach then: "Another debugger
// is already attached". A session that got such a tab back would go on in a new one.
export const detachFormerWorker = (tabId: number) => within(chrome.debugger.detach({ tabId }).catch(() => {}), 1_000);

// ─── The list ──────────────────────────────────────────────────────────────

export class OwnedTabs {
  private _tabs = new Map<number, OwnedTab>();
  // Tabs that were rech's and that the user, or `rech close --keep-tabs`, decided to keep.
  private _kept = new Set<number>();
  // Tabs of the user's that sessions of a project work in.
  private _given = new Map<number, GivenTab>();
  // Which session had a tab that is the user's now. Only that one gets it again when the user drags it into a group.
  private _keptFrom = new Map<number, string>();
  // The group that Chrome created a tab in. The user didn't put it there: a page, or another program, opened it.
  private _bornIn = new Map<number, number>();
  private _saving: Promise<void> = Promise.resolve();
  private _timer: ReturnType<typeof setTimeout> | undefined;
  private _sweeping: Promise<void> | undefined;
  // Tabs that are closing right now. Their session doesn't get them back.
  private _going = new Set<number>();
  private _sweptAt = 0;
  readonly projects = new ProjectGroups({
    tabs: this._tabs, given: this._given, keptFrom: this._keptFrom, going: this._going,
    driverOf: tabId => this.driverOf(tabId), setGroup: (tabId, groupId) => this.setGroup(tabId, groupId), keep: tabId => this.keep(tabId), save: () => this._save(),
  });
  readonly ready: Promise<void>;

  private _updatedListener = (tabId: number, change: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => {
    if (change.groupId !== undefined && change.groupId !== this._bornIn.get(tabId))
      this._bornIn.delete(tabId);
    void this.ready.then(() => this._onTabUpdated(tabId, change, tab));
  };
  private _createdListener = (tab: chrome.tabs.Tab) => {
    if (tab.groupId > NO_GROUP)
      this._bornIn.set(tab.id!, tab.groupId);
    this._recheckListener();
  };
  // The user moved on, or another tab opened: a tab that had to wait may go now.
  private _recheckListener = () => void this.ready.then(() => {
    if ([...this._tabs.values()].some(t => t.lostAt !== undefined && Date.now() >= t.lostAt + t.graceMs))
      this._wake(1_000);
  });

  // `_isConnected` says whether a client has a tab, or is about to get it, and `_isComingBack` whether a lost session
  // is just connecting.
  // Listeners must be added while the worker's script runs, or the event that woke it is lost.
  constructor(private _isConnected: (tabId: number) => boolean, private _isComingBack: (session: string) => boolean = () => false) {
    chrome.alarms.onAlarm.addListener(alarm => {
      if (alarm.name === ALARM)
        void this._sweep();
    });
    // Tab ids mean nothing after a browser restart.
    chrome.runtime.onStartup.addListener(() => void this.ready.then(() => {
      this._tabs.clear();
      this._kept.clear();
      this._given.clear();
      this._keptFrom.clear();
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
        for (const map of [this._given, this._keptFrom, this._bornIn] as Map<number, any>[]) {
          if (map.has(removed))
            map.set(added, map.get(removed));
        }
        if (this._going.has(removed))
          this._going.add(added);
        this._forget(removed);
      });
    });
    this._listen(true);
    this.ready = this._load().catch(error => debugLog('Error reading the tab list:', error)).then(() => this._listen(this._isUsed()));
    // A session that only had tabs of the user's doesn't come back for them.
    void this.ready.then(() => {
      for (const { session } of [...this._given.values()]) {
        if (!this.ofSession(session).length)
          this.projects.letGivenGo(session);
      }
    });
  }

  // Chrome wakes the worker for these events whenever the user does something with any tab, so they are
  // off while there is no tab to look after.
  private _listen(on: boolean): void {
    const method = on ? 'addListener' : 'removeListener';
    chrome.tabs.onUpdated[method](this._updatedListener);
    chrome.tabs.onActivated[method](this._recheckListener);
    chrome.tabs.onCreated[method](this._createdListener);
  }

  private _isUsed(): boolean {
    return !!this._tabs.size || !!this._given.size;
  }

  // A worker that starts has no connection yet, so every recorded session is lost.
  private async _load(): Promise<void> {
    const stored = (await chrome.storage.local.get(STORE_KEY))[STORE_KEY] as { tabs?: OwnedTab[], kept?: number[], given?: [number, GivenTab][], keptFrom?: [number, string][] } | undefined;
    const now = Date.now();
    // In another group, or in none: the user took it while the worker was away. Unless the worker was just moving it.
    const isTheirs = (tab: chrome.tabs.Tab, { groupId, moving }: { groupId: number, moving?: true }) => tab.groupId !== groupId && !(moving && tab.groupId !== NO_GROUP);
    for (const { moving, ...record } of stored?.tabs ?? []) {
      const tab = await getTab(record.tabId);
      if (!tab)
        continue;
      await detachFormerWorker(record.tabId);
      if (isTheirs(tab, { ...record, moving })) {
        this._kept.add(record.tabId);
        this._keptFrom.set(record.tabId, record.session);
        continue;
      }
      this._tabs.set(record.tabId, { ...record, groupId: tab.groupId, lostAt: record.lostAt ?? now });
    }
    for (const [tabId, given] of stored?.given ?? []) {
      const tab = await getTab(tabId);
      if (!tab)
        continue;
      this._given.set(tabId, { session: given.session, groupId: tab.groupId });
      if (isTheirs(tab, given))
        this.keep(tabId);
    }
    for (const [tabId, session] of stored?.keptFrom ?? []) {
      if (await getTab(tabId))
        this._keptFrom.set(tabId, session);
    }
    for (const tabId of stored?.kept ?? []) {
      if (await getTab(tabId))
        this._kept.add(tabId);
    }
    if (!stored?.tabs?.length && !stored?.given?.length)
      return;
    this._save();
    this._schedule();
    // Another worker may have found them lost, and ended before their time to come back was over, or before it had put
    // them all into a "closing" group.
    const lost = [...this._tabs.values()].filter(tab => tab.project || tab.lostAt! > now - BACK_MS).map(tab => ({ ...tab }));
    for (const { tabId } of lost)
      void askFrames(tabId, watchTyping, true);
    for (const session of new Set(lost.map(tab => tab.session))) {
      const own = lost.filter(tab => tab.session === session);
      setTimeout(() => {
        const waiting = own.map(({ tabId, lostAt }) => [this._tabs.get(currentId(tabId)), lostAt] as const).filter(([tab, lostAt]) => tab?.lostAt === lostAt).map(([tab]) => tab!);
        if (waiting.length)
          void this._startWaiting(waiting);
        else if (!this.ofSession(session).length)
          this.projects.letGivenGo(session);
      }, Math.min(BACK_MS, ...own.map(tab => tab.graceMs)));
    }
  }

  private _save(): Promise<void> {
    this._listen(this._isUsed());
    // `kept` stays a list of numbers: an older version reads it after a rollback. The entries go on changing, so this is a copy.
    const value = structuredClone({ tabs: [...this._tabs.values()], kept: [...this._kept], given: [...this._given], keptFrom: [...this._keptFrom] });
    return this._saving = this._saving.then(() => chrome.storage.local.set({ [STORE_KEY]: value })).catch(error => debugLog('Error saving the tab list:', error));
  }

  private _forget(tabId: number): void {
    this._bornIn.delete(tabId);
    const known = [this._tabs, this._kept, this._given, this._keptFrom].map(list => list.delete(tabId));
    if (known.includes(true))
      this._save();
  }

  // ─── Used by a connected session ─────────────────────────────────────────

  add(tabId: number, { session, graceMs, policy, project }: RechSession): void {
    const known = this._tabs.get(tabId);
    this._kept.delete(tabId);
    this._given.delete(tabId);
    this._keptFrom.delete(tabId);
    this._tabs.set(tabId, { session, graceMs, policy, ...project && { project }, tabId, groupId: known?.groupId ?? NO_GROUP, openedAt: known?.openedAt ?? Date.now(), ...known?.moving && { moving: true } });
    this._save();
    this._schedule();
  }

  // The session that works in the tab, or that the tab waits for.
  driverOf(tabId: number): string | undefined {
    const id = currentId(tabId);
    return (this._tabs.get(id) ?? this._given.get(id))?.session;
  }

  // Whether we are putting it into another group, or Chrome may still do so.
  isMoving(tabId: number): boolean {
    const id = currentId(tabId);
    return !!(this._tabs.get(id) ?? this._given.get(id))?.moving;
  }

  // Whether a connected session has it.
  isTaken(tabId: number): boolean {
    const record = this._tabs.get(tabId);
    const given = this._given.get(tabId);
    return record ? record.lostAt === undefined : !!given && this.projects.isLive(given.session);
  }

  // The user gives a session one of their tabs. A lost session loses it that way.
  give(tabId: number, { session }: RechSession): void {
    if (this.isTaken(tabId))
      return;
    const known = this._tabs.get(tabId) ?? this._given.get(tabId);
    this._tabs.delete(tabId);
    this._kept.delete(tabId);
    this._keptFrom.delete(tabId);
    this._given.set(tabId, { session, groupId: known?.groupId ?? NO_GROUP });
    this._save();
    this._schedule();
  }

  async givenTo(session: string): Promise<chrome.tabs.Tab[]> {
    const tabs = await Promise.all([...this._given].filter(([, given]) => given.session === session).map(([tabId]) => getTab(tabId)));
    return tabs.filter(tab => !!tab);
  }

  // Whether the user gives the session a tab by putting it into its group. When several sessions are in there, nobody
  // can tell which one is meant.
  mayTake(tab: chrome.tabs.Tab, session: string): boolean {
    const tabId = tab.id!;
    if (this.driverOf(tabId) !== undefined || this._isConnected(tabId) || this._bornIn.get(tabId) === tab.groupId || isOwnPage(tab))
      return false;
    const from = this._keptFrom.get(tabId);
    if (from !== undefined)
      return from === session;
    return [...this.projects.sessionsIn(tab.groupId)].every(other => other === session);
  }

  setGroup(tabId: number, groupId: number): void {
    const tab = this._tabs.get(tabId) ?? this._given.get(tabId);
    if (!tab || tab.groupId === groupId)
      return;
    tab.groupId = groupId;
    this._save();
  }

  // The tab is the user's: it is never closed, nor listed as left behind.
  keep(tabId: number): void {
    const driver = this.driverOf(tabId);
    // Said twice, it still knows whose it was.
    if (driver !== undefined)
      this._keptFrom.set(tabId, driver);
    this._given.delete(tabId);
    this._tabs.delete(tabId);
    this._kept.add(tabId);
    this._save();
  }

  has(tabId: number): boolean {
    return this._tabs.has(tabId);
  }

  isWaiting(tabId: number): boolean {
    return this._tabs.get(tabId)?.lostAt !== undefined;
  }

  ofSession(session: string): number[] {
    return [...this._tabs.values()].filter(t => t.session === session).map(t => t.tabId);
  }

  // The session's connection ended without `rech close`: its tabs start waiting. Only `own`, the ones this connection
  // had: the relay refuses a second connection of a session, and the first one goes on.
  // `groupId`: the session's group. A popup that Chrome had just created in it may not be recorded there yet, and would
  // look like one the user put somewhere.
  async lost(session: string, own: Iterable<number>, groupId?: number): Promise<void> {
    await this.ready;
    const ids = new Set([...own].map(currentId));
    const tabs = [...this._tabs.values()].filter(t => t.session === session && t.lostAt === undefined && ids.has(t.tabId));
    for (const tab of tabs)
      tab.lostAt = Date.now();
    await Promise.all(tabs.filter(t => t.groupId === NO_GROUP).map(async record => {
      if (groupId !== undefined && (await getTab(record.tabId))?.groupId === groupId)
        record.groupId = groupId;
    }));
    this._save();
    this._schedule();
    await this._startWaiting(tabs);
  }

  // The connection ended while Chrome was putting this tab into its group. That looks like the user's doing.
  async lostWhileGrouping(tabId: number, session: RechSession, groupId: number): Promise<void> {
    const tab = await getTab(tabId);
    // It may be back in the session by now, or really be the user's.
    if (!tab || tab.pinned || tab.groupId !== groupId || this._tabs.has(tab.id!) && !this.isWaiting(tab.id!))
      return;
    if (!this._tabs.has(tab.id!))
      this.add(tab.id!, session);
    const record = this._tabs.get(tab.id!)!;
    record.lostAt ??= Date.now();
    record.groupId = groupId;
    this._save();
    this._schedule();
    await this._startWaiting([record]);
  }

  // The session was closed while its tabs were waiting. They close when their time is up, whatever a new session of
  // the same name does.
  async letGo(session: string): Promise<void> {
    await this.ready;
    for (const tab of this._tabs.values()) {
      if (tab.session === session && tab.lostAt !== undefined)
        tab.session = `${session}${LET_GO}`;
    }
    this._save();
  }

  // A lost session is back: its tabs that still answer, the last used first. One that the user typed in is
  // theirs. One that hangs, sleeps or shows a dialog would block the new connection: its time is up.
  // `again`: for the session it was only this extension that was away. It gets all that are there, whatever is in them, and the
  // user's tabs stay in its group.
  async takeBack(session: string, again = false): Promise<(chrome.tabs.Tab & { id: number })[]> {
    await this.ready;
    // In one go, as _closeOne() does it: a tab either comes back or closes.
    const lost = [...this._tabs.values()].filter(t => t.session === session && t.lostAt !== undefined && !this._going.has(t.tabId)).map(t => ({ ...t }));
    for (const { tabId } of lost) {
      const record = this._tabs.get(tabId)!;
      delete record.lostAt;
      delete record.blank;
    }
    this._save();
    const back: (chrome.tabs.Tab & { id: number })[] = [];
    await Promise.all(lost.map(async lostTab => {
      const tab = await getTab(lostTab.tabId);
      const [answers, typedIn] = again ? [!!tab && !tab.discarded, false] : tab && !tab.discarded ? await Promise.all([askPage(lostTab.tabId, () => true), this._wasTypedIn(lostTab.tabId, lostTab.lostAt!, ANSWER_MS)]) : [];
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
    if (!again) {
      this.projects.letGivenGo(session);
      await this._releaseOthers(lost);
    }
    return back.sort((a, b) => lastUsed(b) - lastUsed(a));
  }

  async close(tabIds: number[], options: CloseOptions, beforeTheLast?: BeforeTheLast<CloseReport>): Promise<CloseReport> {
    return reportOf(await this._closeTabs(tabIds, options, beforeTheLast && (outcomes => beforeTheLast(reportOf(outcomes)))));
  }

  private async _closeTabs(tabIds: number[], options: CloseOptions, beforeTheLast?: BeforeTheLast<Map<number, Outcome>>): Promise<Map<number, Outcome>> {
    const outcomes = new Map<number, Outcome>();
    // Background tabs first, so that no window shows one tab after the other.
    const tabs = await Promise.all(tabIds.map(async id => ({ id, active: !!(await getTab(id))?.active })));
    tabs.sort((a, b) => Number(a.active) - Number(b.active));
    for (const [i, { id }] of tabs.entries()) {
      outcomes.set(id, await this._closeOne(id, tabIds, options, beforeTheLast && (async () => {
        const left = tabs.slice(i).map(tab => [tab.id, 'closed'] as const);
        // Chrome has no other tab any more, so one that took longer is gone, too.
        const before = [...outcomes].map(([tabId, outcome]) => [tabId, outcome === 'failed' ? 'closed' : outcome] as const);
        await beforeTheLast(new Map([...before, ...left]));
      })));
    }
    // One that took longer may be gone by now.
    for (const [id, outcome] of outcomes) {
      if (outcome === 'failed' && !await getTab(id))
        outcomes.set(id, 'closed');
    }
    return outcomes;
  }

  private async _closeOne(id: number, all: number[], options: CloseOptions, beforeTheLast?: () => Promise<void>): Promise<Outcome> {
    if (options.skipVisible && await this._isVisible(currentId(id)))
      return 'visible';
    const reason = await options.ask?.(id);
    if (reason)
      return reason;
    const policy = options.policy ?? this._tabs.get(currentId(id))?.policy ?? 'auto';
    const mustStay = await this._mustStay(currentId(id), all, policy);
    const tab = await getTab(id);
    if (!tab)
      return 'closed';
    // From here until it is marked as closing in one go: whatever happened before counts, and a session that comes
    // back after that doesn't get it.
    const tabId = tab.id!;
    const reasonToStay = (current: chrome.tabs.Tab) => this._kept.has(current.id!) ? 'theirs' : options.check?.(current);
    const stays = this._going.has(tabId) ? 'theirs' : reasonToStay(tab);
    if (stays)
      return stays;
    this._going.add(tabId);
    try {
      if (mustStay)
        return this._tabs.get(tabId)?.blank || await this._replaceWithBlank(tab, options.attached(tabId), policy) ? 'blanked' : 'failed';
      if (beforeTheLast && !(await chrome.tabs.query({})).some(other => other.id !== tabId && !this._going.has(other.id!))) {
        await beforeTheLast();
        // Meanwhile the user may have turned to it, or taken it.
        if (options.skipVisible && await this._isVisible(currentId(tabId)))
          return 'visible';
        const current = await getTab(tabId);
        const staysNow = current && reasonToStay(current);
        if (staysNow)
          return staysNow;
      }
      if (!await closeTab(tabId, options.attached(tabId)))
        return 'failed';
      this._forget(tabId);
      return 'closed';
    } finally {
      this._going.delete(tabId);
      this._going.delete(currentId(tabId));
    }
  }

  // A new tab takes its place. If we sent this one to about:blank, that page would be the extension's, and Chrome would close it
  // when the extension is reloaded.
  private async _replaceWithBlank({ id, windowId, index, active }: chrome.tabs.Tab, attached: boolean, policy: TabPolicy): Promise<boolean> {
    const record = this._tabs.get(id!);
    const blank = await chrome.tabs.create({ windowId, index, active, url: 'about:blank' }).catch(() => undefined);
    if (!blank)
      return false;
    if (!await closeTab(id!, attached)) {
      await removeTab(blank.id!, 2_000);
      return false;
    }
    if (policy === 'keep-last')
      this._kept.add(blank.id!);
    else if (record)
      this._tabs.set(blank.id!, { ...record, tabId: blank.id!, groupId: blank.groupId, lostAt: record.lostAt ?? Date.now(), blank: true });
    this._tabs.delete(id!);
    this._save(); // Chrome may have told us already that the old one is gone, and then nobody listened any more
    return true;
  }

  // Until when a lost session can still come back for this tab.
  private _waitsUntil(tabId: number): number | undefined {
    const record = this._tabs.get(tabId);
    const until = record?.lostAt === undefined || record.session.endsWith(LET_GO) ? 0 : record.lostAt + record.graceMs;
    return until > Date.now() ? until : undefined;
  }

  // Whether no session has the tab and the user didn't take it over, by pinning it or putting it in a group.
  // `closingGroups` are those a restart of Chrome brought back.
  private _isNobodys(tab: chrome.tabs.Tab, closingGroups?: Set<number>): boolean {
    const tabId = tab.id!;
    if (tab.pinned || this._kept.has(tabId) || this._given.has(tabId) || this._isConnected(tabId))
      return false;
    const record = this._tabs.get(tabId);
    if (record)
      return record.lostAt !== undefined && tab.groupId === record.groupId && !this._isComingBack(record.session);
    return tab.groupId === NO_GROUP || !!closingGroups?.has(tab.groupId);
  }

  // ─── Lost sessions ───────────────────────────────────────────────────────

  private _onTabUpdated(tabId: number, change: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab): void {
    const given = this._given.get(tabId);
    // While its session is away, nobody else sees that the user takes it back.
    if (given && change.groupId !== undefined && change.groupId !== given.groupId && !given.moving && !this.projects.isLive(given.session))
      this.keep(tabId);
    const record = this._tabs.get(tabId);
    if (record?.lostAt === undefined)
      return;
    // Dragged out of the "closing" group, or pinned: the user keeps it.
    if (change.groupId !== undefined && change.groupId !== record.groupId && !record.moving)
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
    const inProjects = tabs.filter(t => t.project);
    const alone = tabs.filter(t => !t.project);
    for (const session of new Set(inProjects.map(t => t.session)))
      this.projects.letGivenGo(session);
    await Promise.all([
      ...tabs.map(t => askFrames(t.tabId, watchTyping, true)),
      ...inProjects.length ? [this.projects.toClosing(inProjects)] : [],
      ...[...new Set(alone.map(t => t.groupId))].filter(groupId => groupId !== NO_GROUP)
          .map(groupId => chrome.tabGroups.update(groupId, { ...CLOSING_GROUP }).catch(() => {})),
    ]);
    await this._releaseOthers(alone);
  }

  // A tab of the user's in a "closing" group is not closing.
  private async _releaseOthers(waiting: OwnedTab[]): Promise<void> {
    for (const [groupId, { project }] of new Map(waiting.map(t => [t.groupId, t]))) {
      // Other sessions, and what the user gave them, may be in a project's group. This call can stay pending, and a session
      // that comes back waits for us.
      if (project && !await within(chrome.tabGroups.get(groupId).then(isClosingGroup, () => false), 2_000))
        continue;
      const tabs = groupId === NO_GROUP ? [] : await chrome.tabs.query({ groupId });
      const others = tabs.map(t => t.id!).filter(tabId => !this._tabs.has(tabId));
      if (others.length)
        await chrome.tabs.ungroup(others as [number, ...number[]]).catch(() => {});
    }
  }

  // By the user, since the session was lost. Undefined when the page doesn't say in time. The page itself is
  // also asked alone, because one frame that hangs holds up the answer of all.
  private async _wasTypedIn(tabId: number, lostAt: number, ms: number): Promise<boolean | undefined> {
    const typedAt = () => (globalThis as { rechTypedAt?: number }).rechTypedAt ?? 0;
    const [page, frames] = await Promise.all([false, true].map(allFrames => askFrames(tabId, typedAt, allFrames, ms)));
    if (page || frames)
      return [...page ?? [], ...frames ?? []].some(at => at > lostAt + TYPING_SETTLE_MS);
  }

  // The same, and the tab is the user's then, unless its session got it back meanwhile.
  private async _tookOverByTyping(tabId: number, lostAt: number, ms: number): Promise<boolean | undefined> {
    const typedIn = await this._wasTypedIn(tabId, lostAt, ms);
    if (typedIn && this._tabs.get(tabId)?.lostAt !== undefined)
      await this._handOver(tabId);
    return typedIn;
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
    // setTimeout can't wait longer than this, and fires at once instead. The sweep then schedules the rest.
    ms = Math.min(ms, 2 ** 31 - 1);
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
      const hangs = new Set<number>();
      await Promise.all(due.map(async ({ tabId, lostAt }) => {
        if (await this._wasTypedIn(tabId, lostAt!, PATIENCE_MS) === undefined)
          hangs.add(tabId);
      }));
      // One session at a time: the keep-last rule is about a session's own tabs.
      const usedAt = new Map<number, number>();
      for (const session of new Set(due.map(t => t.session))) {
        await this.close(due.filter(t => t.session === session).map(t => t.tabId), {
          attached: () => false,
          ask: async tabId => {
            const now = await getTab(tabId);
            const lostAt = this._tabs.get(tabId)?.lostAt;
            if (!now || lostAt === undefined)
              return 'theirs';
            usedAt.set(now.id!, lastUsed(now));
            const typedIn = await this._tookOverByTyping(tabId, lostAt, hangs.has(tabId) ? 1_000 : ANSWER_MS);
            if (typedIn)
              return 'theirs';
            // A page that answered before and is silent now gets its next chance later.
            return typedIn === undefined && !hangs.has(tabId) || await this._isLookedAt(tabId) ? 'visible' : undefined;
          },
          check: tab => !this._isNobodys(tab) ? 'theirs' : lastUsed(tab) !== usedAt.get(tab.id!) ? 'visible' : undefined,
        });
      }
      // Unless the session goes on in that group without the tab that was due.
      const inUse = new Set([...this._tabs.values()].filter(t => t.lostAt === undefined).map(t => t.groupId));
      await this._releaseOthers(due.filter(t => !inUse.has(t.groupId)));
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
      const others = closing.filter(id => currentId(id) !== tabId);
      return !(await Promise.all(others.map(getTab))).some(tab => !!tab);
    }
    if ((await chrome.runtime.getPlatformInfo()).os === 'mac')
      return false;
    const windows = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
    return !windows.some(w => w.tabs?.some(t => t.id !== tabId));
  }

  // ─── Tabs left behind before there was a list ────────────────────────────

  // Tabs that provably came from rech and belong to no session: on the list and lost, or with this
  // extension's own connect page, or startPage(), as the first entry of their history. A tab the session
  // opened as a second one (`tab-new`) starts at about:blank, like any other, so it can't be told apart.
  // Reading a tab's history takes the debugger, so this runs only when rech asks for it.
  // `askingTabId` is rech's page that asks, and `behind` the tab it covers. With `close`, closes them.
  async leftovers(askingTabId: number | undefined, behind: number | undefined, close?: 'all' | number[], beforeTheLast?: BeforeTheLast<Leftovers>): Promise<Leftovers> {
    await this.ready;
    // Chrome brings tabs and their groups back after a restart, but the list is empty then.
    const closingGroups = new Set((await chrome.tabGroups.query(CLOSING_GROUP)).map(group => group.id));
    const isNobodys = (tab: chrome.tabs.Tab) => this._isNobodys(tab, closingGroups);
    const isLeft = (tab: chrome.tabs.Tab) => !this._going.has(tab.id!) && isNobodys(tab);
    const look = (tabId: number) => within(this._leftover(tabId, isLeft, behind), 5_000);
    const candidates = (await chrome.tabs.query({})).filter(tab => tab.id !== undefined && tab.id !== askingTabId && isLeft(tab));
    const usedAtStart = new Map(candidates.map(tab => [tab.id!, lastUsed(tab)]));
    const tabs: Leftover[] = [];
    for (let i = 0; i < candidates.length; i += 8)
      tabs.push(...(await Promise.all(candidates.slice(i, i + 8).map(tab => look(tab.id!)))).filter(tab => !!tab));
    tabs.sort((a, b) => (a.openedAt ?? 0) - (b.openedAt ?? 0));
    if (!close)
      return { tabs };

    // With "all", nobody looked at the list first: a tab whose session may still come back is left alone, and one the
    // user has in front, or in DevTools, stays. One picked by its number goes even then, but not when the user turned
    // to it only after the search began.
    const waits = (tabId: number) => close === 'all' && this._waitsUntil(tabId) !== undefined;
    const asked = new Map(tabs.filter(tab => close === 'all' ? tab.closesAt === undefined : close.includes(tab.id)).map(tab => [tab.id, tab]));
    const picked = [...asked.values()].filter(tab => close !== 'all' || !tab.inUse);
    const usedSince = (tab: chrome.tabs.Tab, before: Leftover) => lastUsed(tab) !== usedAtStart.get(before.id);
    const resultOf = (outcomes: Map<number, Outcome>): Leftovers => {
      const all = new Map([...asked.keys()].map(id => [id, outcomes.get(id) ?? 'visible']));
      // By now it may be somebody's, so it wasn't left behind.
      const found = [...asked.values()].filter(tab => all.get(tab.id) !== 'theirs');
      return { tabs: found.map(tab => ({ ...tab, closed: all.get(tab.id) === 'closed' })), report: reportOf(all) };
    };
    return resultOf(await this._closeTabs(picked.map(tab => tab.id), {
      attached: () => false,
      ask: async tabId => {
        const now = await look(tabId);
        if (now === null)
          return 'theirs';
        return !now || now.inUse && !asked.get(tabId)!.inUse ? 'visible' : undefined;
      },
      check: tab => !isNobodys(tab) || waits(tab.id!) ? 'theirs' : usedSince(tab, picked.find(({ id }) => currentId(id) === tab.id)!) ? 'visible' : undefined,
    }, beforeTheLast && (outcomes => beforeTheLast(resultOf(outcomes)))));
  }

  // What leftovers() says about a tab. Null if rech didn't open it, or if it is somebody's.
  private async _leftover(id: number, isLeft: (tab: chrome.tabs.Tab) => boolean, behind: number | undefined): Promise<Leftover | null> {
    const tab = await getTab(id);
    if (!tab || !isLeft(tab))
      return null;
    const tabId = tab.id!;
    const record = this._tabs.get(tabId);
    const openedAt = record ? record.openedAt : await connectPageTime(tab);
    if (openedAt === undefined)
      return null;
    const [typedIn, inUse] = await Promise.all([
      record && !tab.discarded ? this._tookOverByTyping(tabId, record.lostAt!, 2_000) : false,
      isInDevTools(tabId).then(inDevTools => inDevTools || this._isVisible(tabId, 2_000)),
    ]);
    if (typedIn)
      return null;
    // This extension's own page: its address holds the token, and Chrome may show the address as its title.
    const own = !!tab.url?.startsWith(chrome.runtime.getURL(''));
    return {
      id,
      url: own ? tab.url!.replace(/[?#].*/, '') : tab.url ?? '',
      title: own ? '' : tab.title ?? '',
      openedAt: openedAt || undefined,
      lastUsedAt: lastUsed(tab) || undefined,
      // A page that doesn't say whether the user typed in it may be in use.
      inUse: id === behind || inUse || typedIn === undefined,
      closesAt: this._waitsUntil(tabId),
    };
  }
}

function reportOf(outcomes: Map<number, Outcome>): CloseReport {
  const count = (outcome: Outcome) => [...outcomes.values()].filter(o => o === outcome).length;
  return { total: outcomes.size - count('theirs'), closed: count('closed'), failed: count('failed'), visible: count('visible'), blanked: !!count('blanked') };
}

// When rech opened the tab, with its connect page or for the daemon. Undefined if somebody else did, if the user went on
// in the tab, or while a client may still connect through the page.
async function connectPageTime(tab: chrome.tabs.Tab): Promise<number | undefined> {
  const own = connectTime(tab.url);
  if (own !== undefined)
    return Date.now() > own + CONNECT_MS ? own : undefined;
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

// Only rech's relay names the attempt in its connect page. Plain Playwright uses the same page of the same
// extension, and its tabs are none of rech's business.
function connectTime(value: string | undefined): number | undefined {
  try {
    const url = new URL(value!);
    if (url.protocol !== 'chrome-extension:' || url.host !== chrome.runtime.id)
      return undefined;
    if (url.pathname === '/session.html')
      return Number(url.searchParams.get('opened')) || 0;
    if (url.pathname !== '/connect.html' || !url.searchParams.get('mcpRelayUrl') || !/^[0-9a-f-]{36}$/.test(url.searchParams.get('attempt') ?? ''))
      return undefined;
    return Math.max(Number(url.searchParams.get('expires')) - CONNECT_MS, 0) || 0;
  } catch {
    return undefined;
  }
}
