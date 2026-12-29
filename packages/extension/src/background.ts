/**
 * Modified by rechrome contributors (2026); see MODIFICATIONS.md.
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { RelayConnection, answerInTime, debugLog } from './relayConnection';
import { PendingConnections, openRelayConnection } from './pendingConnection';
import { ConnectedTabGroup, cleanupStalePlaywrightGroups, isNonDebuggableUrl } from './connectedTabGroup';
import { OwnedTabs, detachFormerWorker, rechParams, startPage } from './ownedTabs';
import { Downloads } from './downloads';
import { FrontTabs } from './frontTabs';
import { ensureToken, keepPriority } from './priority';
import { DaemonLinks } from './daemonLink';
import { workerVersion } from './version';

import type { WaitingGroup } from './connectedTabGroup';
import type { OpenAnswer, OpenOptions } from './daemonLink';
import type { RechSession } from './ownedTabs';

type PageMessage = {
  type: 'connectionRequested';
  mcpRelayUrl: string;
  protocolVersion: number;
  recoveryAttempt?: boolean;
} | {
  type: 'getTabs';
} | {
  type: 'connectToTab';
  // Picked in the connect page; absent on the token-bypass path where no tab
  // selection happens.
  tab?: chrome.tabs.Tab;
  clientName?: string;
} | {
  type: 'getConnectionStatus';
} | {
  type: 'disconnect';
} | {
  type: 'keepalive';
} | {
  type: 'tokenChanged';
};

// rechrome: a connect page that has the token asks the user nothing, it connects or fails by itself.
function asksNothing(connectUrl: string | undefined): boolean {
  if (!connectUrl?.startsWith(chrome.runtime.getURL('connect.html')) || !new URL(connectUrl).searchParams.get('token'))
    return false;
  const { task, background } = rechParams(connectUrl);
  return !!task || !!background;
}

type TabWithId = chrome.tabs.Tab & { id: number };
type SessionStart = {
  // `tookBack`: the session had them before.
  tabs: TabWithId[];
  tookBack: boolean;
  waitingGroup?: WaitingGroup;
  // Its client was there all the time, and shows nothing new.
  again?: boolean;
  relayUrl: string;
  clientName?: string;
  session?: RechSession;
  background?: boolean;
  pickedByUser?: boolean;
  takeLink: (link: unknown) => Promise<void>;
};

// rechrome: Chrome writes a profile's settings to the disk up to 10 s late.
const SAVED_MS = 15_000;
// rechrome: when a window opens and Chrome adds the tabs from last time, they are there by then.
const RESTORED_MS = 5_000;

export class PlaywrightExtension {
  // Multiple concurrent clients can share one Chrome profile — each connection gets
  // its own ConnectedTabGroup (its own Chrome tab group), so a new client no longer
  // evicts existing ones. Tabs stay isolated by per-group _groupId / attachedTabs.
  private _activeGroups = new Set<ConnectedTabGroup>();
  private _clientNames = new Map<ConnectedTabGroup, string | undefined>();
  private _pendingConnections = new PendingConnections();
  // Service worker restarts lose all connection state, so any existing
  // Playwright groups are stale. Connections wait on this before reconciling.
  // rechrome: this starts with the first connection. The worker now also starts for tab events and
  // alarms, and the cleanup ungroups every green group, the user's own included.
  private _cleanupPromise: Promise<void> | undefined;
  // rechrome: when it has to run once more, for the groups that came back with the first window.
  private _cleanUpAt = Infinity;
  // rechrome: the tabs of clients that are just connecting: the connect page, and the tab picked in it.
  private _connecting = new Set<number[]>();
  // rechrome: the sessions that are just connecting and don't have their waiting tabs back yet.
  private _comingBack = new Set<RechSession>();
  // rechrome: the tabs rech opened. Closes those of lost sessions.
  private _ownedTabs = new OwnedTabs(tabId => this._isConnected(tabId), session => [...this._comingBack].some(s => s.session === session));
  // rechrome: what the user looks at, for the sessions that work in the background.
  private _frontTabs = new FrontTabs();
  // rechrome: where the files go that the sessions' pages download. Chrome has no such list without the permission.
  private _downloads = chrome.downloads ? new Downloads() : undefined;
  // rechrome: while the first window of the profile opens: other sessions that start meanwhile go there.
  private _firstWindow: Promise<chrome.windows.Window | undefined> | undefined;
  // rechrome: when the last window closed, and whether it may have had pinned tabs. If only its last tab closed, Chrome
  // notes that there are none.
  private _lastClosed = { at: 0, pinned: false };
  // rechrome: the daemon opens sessions over these, without the connect page.
  private _daemonLinks = new DaemonLinks((connectUrl, options) => this._openForDaemon(connectUrl, options), sessions => this._inTheWay(sessions), () => this._getReadyToReload());
  private _tokenChanges = 0;
  // rechrome: the connections of `rech session leftovers`.
  private _listing = new Set<RelayConnection>();
  // rechrome: connect pages that have not said yet what they are here for, and when they opened.
  private _loading = new Map<number, number>();

  private _isConnected(tabId: number): boolean {
    return [...this._connecting].flat().includes(tabId) || [...this._activeGroups].some(group => group.holds(tabId));
  }

  constructor() {
    chrome.runtime.onMessage.addListener(this._onMessage.bind(this));
    // rechrome: so that `rech setup` finds the token in the profile without opening a page. Also after an update from a version
    // that didn't do this.
    chrome.runtime.onInstalled.addListener(() => void ensureToken());
    chrome.runtime.onStartup.addListener(() => void ensureToken());
    // rechrome: Chrome opens the connect page in front of the user's tab. They get that back before the page has
    // loaded: on a busy computer it takes seconds to connect, and it may never do.
    chrome.tabs.onCreated.addListener(tab => {
      const url = tab.pendingUrl || tab.url;
      if (url?.startsWith(chrome.runtime.getURL('connect.html')))
        this._loading.set(tab.id!, Date.now());
      if (asksNothing(url))
        void this._frontTabs.giveBack(tab.id!);
    });
    let emptied: number | undefined;
    chrome.tabs.onRemoved.addListener((_tabId, { windowId, isWindowClosing }) => { emptied = isWindowClosing ? undefined : windowId; });
    chrome.windows.onRemoved.addListener(windowId => { this._lastClosed = { at: Date.now(), pinned: windowId !== emptied }; }, { windowTypes: ['normal'] });
    chrome.action.onClicked.addListener(this._onActionClicked.bind(this));
  }

  // Promise-based message handling is not supported in Chrome: https://issues.chromium.org/issues/40753031
  private _onMessage(message: PageMessage, sender: chrome.runtime.MessageSender, sendResponse: (response: any) => void) {
    switch (message.type) {
      case 'connectionRequested':
        (async () => {
          if (message.recoveryAttempt)
            await this._retireSupersededPages(sender);
          await this._pendingConnections.create(sender.tab!.id!, message.mcpRelayUrl, message.protocolVersion);
        })().finally(() => this._loading.delete(sender.tab!.id!)).then(
            () => sendResponse({ success: true }),
            (error: any) => sendResponse({ success: false, error: error.message }));
        return true;
      case 'getTabs':
        this._getTabs().then(
            tabs => sendResponse({ success: true, tabs, currentTabId: sender.tab?.id }),
            (error: any) => sendResponse({ success: false, error: error.message }));
        return true;
      case 'connectToTab': {
        // Token-bypass (no specific pick) falls back to the connect page itself
        // so `ConnectedTabGroup` always has a concrete tab to start from. Both
        // sender.tab and UI-supplied tabs come from chrome.tabs.query / runtime
        // message sender, where `id` is always defined.
        const selectedTab = (message.tab ?? sender.tab!) as chrome.tabs.Tab & { id: number };
        this._connectTab(sender.tab!.id!, selectedTab, message.clientName, sender.url, !!message.tab).then(
            () => sendResponse({ success: true }),
            (error: any) => sendResponse({ success: false, error: error.message }));
        return true; // Return true to indicate that the response will be sent asynchronously
      }
      case 'getConnectionStatus':
        sendResponse({
          connectedTabIds: [...this._activeGroups].flatMap(group => group.connectedTabIds()),
          clientName: [...this._clientNames.values()].filter(Boolean).join(', ') || undefined,
        });
        return false;
      case 'disconnect':
        try {
          this._disconnect('User disconnected');
          sendResponse({ success: true });
        } catch (error: any) {
          sendResponse({ success: false, error: error.message });
        }
        return true;
      case 'keepalive':
        // Connect page pings us every ~20s so receiving this message resets
        // the MV3 service worker idle timer and keeps the relay WebSocket alive.
        return false;
      case 'tokenChanged':
        ++this._tokenChanges;
        void this._daemonLinks.clear();
        return false;
    }
  }

  // The single worker coordinates recovery within this profile. It never reloads
  // itself or touches live groups: only sibling connect pages for the same relay
  // attempt can be retired. A different lane/attempt is outside this ownership.
  private async _retireSupersededPages(sender: chrome.runtime.MessageSender): Promise<void> {
    const current = new URL(sender.url || sender.tab?.url || 'about:blank');
    const attempt = current.searchParams.get('attempt');
    const relay = current.searchParams.get('mcpRelayUrl');
    if (current.protocol !== 'chrome-extension:' || current.host !== chrome.runtime.id || current.pathname !== '/connect.html'
        || !/^[0-9a-f-]{36}$/.test(attempt || '') || !relay)
      return;
    const tabs = await chrome.tabs.query({});
    await Promise.all(tabs.map(async tab => {
      if (tab.id === undefined || tab.id === sender.tab?.id || this._isConnected(tab.id) || !tab.url)
        return;
      const other = new URL(tab.url);
      if (other.protocol !== current.protocol || other.host !== current.host || other.pathname !== current.pathname
          || other.searchParams.get('attempt') !== attempt || other.searchParams.get('mcpRelayUrl') !== relay)
        return;
      const latest = await chrome.tabs.get(tab.id).catch(() => undefined);
      if (latest?.url === tab.url)
        await chrome.tabs.remove(tab.id).catch(() => {});
    }));
  }

  private async _connectTab(selectorTabId: number, tab: TabWithId, clientName: string | undefined, connectUrl: string | undefined, pickedByUser: boolean): Promise<void> {
    const { session, task, background } = rechParams(connectUrl);
    const inBackground = background && !pickedByUser;
    const takeLink = this._linkTaker();
    const connecting = [selectorTabId, tab.id];
    this._connecting.add(connecting);
    if (session)
      this._comingBack.add(session);
    try {
      // rechrome: in case Chrome didn't say yet which page it is when it opened the tab.
      if (inBackground)
        await this._frontTabs.giveBack(selectorTabId);

      await this._cleanedUp();
      // Do NOT evict existing connections: multiple clients coexist, each in its own
      // tab group. (Previously: this._disconnect('Another connection is requested').)

      const connection = await this._pendingConnections.take(selectorTabId);
      if (!connection)
        throw new Error('Pending client connection closed');

      if (task === 'leftovers') {
        await this._listLeftovers(connection, selectorTabId);
        return;
      }

      if (session?.project)
        await this._ownedTabs.ready;
      const relayUrl = new URL(connectUrl || 'about:blank').searchParams.get('mcpRelayUrl') ?? '';
      const back = session && !pickedByUser ? await this._takeBack(session, relayUrl) : [];
      const waitingGroup = await ConnectedTabGroup.waitingFor(back, this._ownedTabs, session);
      const first = await this._startSession(connection, { tabs: back.length ? back : [tab], tookBack: !!back.length, waitingGroup, relayUrl, clientName, session, background: inBackground, pickedByUser, takeLink })
          .catch(async error => {
            // Nobody waits for this page any more.
            if (connection.closed && session && !pickedByUser)
              await chrome.tabs.remove(selectorTabId).catch(() => {});
            throw error;
          });
      if (first.id !== selectorTabId)
        await chrome.tabs.remove(selectorTabId).catch(() => {});
    } catch (error: any) {
      debugLog(`Failed to connect tab ${tab.id}:`, error.message);
      throw error;
    } finally {
      this._connecting.delete(connecting);
      if (session)
        this._comingBack.delete(session);
    }
  }

  // rechrome: starts the session that the connect page with this address would start, without that page. Only a
  // daemon that got its key through the connect page can ask for this. If the session needs a window and the profile
  // has none, nothing happens, unless this may open the first one.
  private async _openForDaemon(connectUrl: string, { firstWindow, again }: OpenOptions): Promise<OpenAnswer> {
    const params = new URL(connectUrl).searchParams;
    const { session, task, background } = rechParams(connectUrl);
    const takeLink = this._linkTaker();
    const relayUrl = params.get('mcpRelayUrl') ?? '';
    if (!['127.0.0.1', '[::1]'].includes(new URL(relayUrl).hostname))
      throw new Error('Only programs on this computer can connect');
    const clientName = JSON.parse(params.get('client') ?? '{}').name;
    let opened: TabWithId | undefined;
    const connecting: number[] = [];
    this._connecting.add(connecting);
    if (session)
      this._comingBack.add(session);
    try {
      await this._cleanedUp();
      if (task === 'leftovers') {
        await this._listLeftovers(await openRelayConnection(relayUrl, 2));
        return {};
      }

      // A relay takes one connection only, and without one it goes on to open the connect page. So the tabs come
      // first: a new one may fail to open.
      const back = session ? await this._takeBack(session, relayUrl, again) : [];
      const waitingGroup = await ConnectedTabGroup.waitingFor(back, this._ownedTabs, session);
      await Promise.all(waitingGroup?.theirs.map(tab => detachFormerWorker(tab.id!)) ?? []);
      if (!back.length) {
        if (again) {
          // The relay may have asked before and not waited for the answer. "No tabs" would end the session.
          if (this._ownedTabs.ofSession(session!.session).some(tabId => !this._ownedTabs.isWaiting(tabId)))
            throw new Error('An earlier connection is just taking the tabs');
          return { noTabs: true };
        }
        opened = await this._openTab(!background, firstWindow);
        if (!opened)
          return { windowless: true };
        connecting.push(opened.id);
      }
      const connection = await openRelayConnection(relayUrl, 2).catch(error => {
        this._waitAgain(session, back);
        throw error;
      });
      await this._startSession(connection, { tabs: opened ? [opened] : back, tookBack: !opened, waitingGroup, again, relayUrl, clientName, session, background, takeLink });
      return {};
    } catch (error: any) {
      debugLog('Failed to open a session for the daemon:', error.message);
      if (opened)
        await chrome.tabs.remove(opened.id).catch(() => {});
      throw error;
    } finally {
      this._connecting.delete(connecting);
      if (session)
        this._comingBack.delete(session);
    }
  }

  // rechrome: opens no tab if the profile has no window and there may be pinned tabs to bring back, which only Chrome's
  // own start does. `firstWindow`: rech found none in Chrome's files. For a while, those don't know the last ones yet.
  private async _openTab(active: boolean, firstWindow: boolean): Promise<TabWithId | undefined> {
    const url = startPage();
    let tab: chrome.tabs.Tab;
    if ((await chrome.windows.getAll({ windowTypes: ['normal'] })).length) {
      tab = await chrome.tabs.create({ url, active });
    } else if (this._firstWindow) {
      tab = await chrome.tabs.create({ url, active, windowId: (await this._firstWindow)!.id });
    } else if (!firstWindow || this._lastClosed.pinned && Date.now() < this._lastClosed.at + SAVED_MS) {
      return undefined;
    } else {
      // Chrome may be running without a window, as it does on macOS.
      const openedAt = Date.now();
      this._firstWindow = chrome.windows.create({ url, focused: active }).finally(() => this._firstWindow = undefined);
      tab = (await this._firstWindow)!.tabs![0];
      this._cleanUpAt = Date.now() + RESTORED_MS;
      if (!active)
        this._frontTabs.giveWay(tab as TabWithId, openedAt);
    }
    // The session goes on to its first address at once. Before Chrome got here, that would leave this page out of the history.
    for (const end = Date.now() + 5_000; tab.url !== url && Date.now() < end; tab = await chrome.tabs.get(tab.id!))
      await new Promise(resolve => setTimeout(resolve, 20));
    return tab as TabWithId;
  }

  // rechrome: why the extension can't reload now. A client that the daemon doesn't name, such as one of plain Playwright
  // or of another daemon, would lose its connection for good.
  private _inTheWay(sessions: string[]): string | undefined {
    // The page of a client that has given up may never say anything.
    const isLoading = [...this._loading.values()].some(openedAt => Date.now() - openedAt < 30_000);
    if (isLoading || this._connecting.size || this._comingBack.size || this._pendingConnections.isWaiting)
      return 'A session is just starting';
    const isKnown = (group: ConnectedTabGroup) => group.comesBack && sessions.includes(group.owner!.session.session);
    return [...this._activeGroups].every(isKnown) && !this._listing.size ? undefined : 'Another client is connected';
  }

  // rechrome: Chrome closes the extension's pages with it. When there is no other one, a blank tab keeps the last window open:
  // without a window Chrome quits (not on macOS).
  private async _getReadyToReload(): Promise<(() => Promise<void>) | undefined> {
    await this._pendingConnections.findGone(); // looks which of the clients that wait for the user are gone
    const tabs = await chrome.tabs.query({ windowType: 'normal' });
    if (!tabs.length || !tabs.every(({ url }) => url?.startsWith(chrome.runtime.getURL(''))))
      return undefined;
    const spare = await chrome.tabs.create({ windowId: tabs[0].windowId, url: 'about:blank', active: false });
    return () => chrome.tabs.remove(spare.id!);
  }

  // rechrome: takes the link that a client leaves, as long as the token is the one that let it in.
  private _linkTaker(): (link: unknown) => Promise<void> {
    const changes = this._tokenChanges;
    return async link => {
      if (changes !== this._tokenChanges)
        throw new Error('The token has changed');
      await this._daemonLinks.add(link);
    };
  }

  // Stale-group cleanup is best-effort. A Chrome tabGroups API call can remain pending
  // after a daemon/restart storm; never let it block all future connection messages.
  private async _cleanedUp(): Promise<void> {
    const cleanUp = () => cleanupStalePlaywrightGroups(this._ownedTabs, tabId => this._isConnected(tabId));
    if (Date.now() > this._cleanUpAt) {
      this._cleanUpAt = Infinity;
      this._cleanupPromise = cleanUp();
    }
    await Promise.race([
      // rechrome: an update leaves no stale groups. The user's own green ones would be all that is found.
      this._cleanupPromise ??= this._daemonLinks.afterUpdate.then(isUpdate => isUpdate ? undefined : cleanUp()),
      new Promise<void>(resolve => setTimeout(resolve, 2_000)),
    ]);
  }

  // Returns the first tab of the session.
  private async _startSession(connection: RelayConnection, { tabs, tookBack, waitingGroup, again, relayUrl, clientName, session, background, pickedByUser, takeLink }: SessionStart): Promise<TabWithId> {
    void keepPriority();
    // Nobody was listening for the end of the connection yet.
    if (connection.closed) {
      if (tookBack)
        this._waitAgain(session, tabs);
      throw new Error('The client went away');
    }
    // Two debuggers on one tab don't work, and it wouldn't be clear whose it is.
    if (pickedByUser && session?.project && this._ownedTabs.isTaken(tabs[0].id)) {
      const reason = 'Another session is using this tab';
      connection.close(reason);
      throw new Error(reason);
    }
    // The same session may have been opened twice at once.
    if (session && !pickedByUser)
      this._endEarlier(session, relayUrl);

    const group = new ConnectedTabGroup(connection, tabs, clientName, session && { tabs: this._ownedTabs, session, relayUrl }, {
      pickedByUser,
      tookBack,
      waitingGroup,
      frontTabs: background ? this._frontTabs : undefined,
      downloads: this._downloads,
      // Whoever has the token may open sessions anyway. A user who allows one tab doesn't allow more than that.
      takeLink: pickedByUser ? undefined : takeLink,
    });
    group.onclose = () => {
      this._activeGroups.delete(group);
      this._clientNames.delete(group);
    };
    this._activeGroups.add(group);
    this._clientNames.set(group, clientName);

    if (!background && !again) {
      await Promise.all([
        chrome.tabs.update(tabs[0].id, { active: true }),
        chrome.windows.update(tabs[0].windowId, { focused: true }),
      ]).catch(() => {});
    }
    return tabs[0];
  }

  // rechrome: a session that opens again gets the tabs its lost connection left waiting.
  private async _takeBack(session: RechSession, relayUrl: string, again = false): Promise<TabWithId[]> {
    try {
      if (!this._endEarlier(session, relayUrl, again))
        return [];
      if (!session.fresh)
        return await this._ownedTabs.takeBack(session.session, again);
      await this._ownedTabs.letGo(session.session);
      return [];
    } finally {
      this._comingBack.delete(session);
    }
  }

  // rechrome: when an earlier connection of the same session is still up, it goes first. A second page for the same
  // relay is only a retry of the first one and must not end it. `again`: the relay says that it has none any more.
  private _endEarlier({ session }: RechSession, relayUrl: string, again = false): boolean {
    for (const group of [...this._activeGroups]) {
      if (group.owner?.session.session !== session)
        continue;
      if (group.owner.relayUrl === relayUrl && !again)
        return false;
      group.close('replaced by a new connection of the same session');
    }
    return true;
  }

  // rechrome: the session didn't come back for its tabs after all.
  private _waitAgain(session: RechSession | undefined, tabs: TabWithId[]): void {
    if (session && tabs.length)
      void this._ownedTabs.lost(session.session, tabs.map(tab => tab.id));
  }

  // rechrome: what `rech session leftovers` connects for. It gets no tab to drive, only answers. Without a link to
  // the daemon, it opened the connect page for this.
  private async _listLeftovers(connection: RelayConnection, selectorTabId?: number): Promise<void> {
    let behind: number | undefined;
    if (selectorTabId !== undefined) {
      behind = await this._frontTabs.before(selectorTabId);
      await this._frontTabs.giveBack(selectorTabId);
    }
    this._listing.add(connection);
    connection.onclose = () => {
      this._listing.delete(connection);
      if (selectorTabId !== undefined)
        void chrome.tabs.remove(selectorTabId).catch(() => {});
    };
    if (connection.closed)
      return connection.onclose();
    connection.oncommand = async (method, { close }: { close?: number[] | 'all' }) => {
      if (method !== 'rechrome.leftovers')
        throw new Error(`Unknown method: ${method}`);
      return await answerInTime(connection, beforeTheLast => this._ownedTabs.leftovers(selectorTabId, behind, close, beforeTheLast));
    };
    connection.didInitialize([{ version: workerVersion(), leftovers: true }]);
  }

  private async _getTabs(): Promise<chrome.tabs.Tab[]> {
    const tabs = await chrome.tabs.query({});
    return tabs.filter(tab => !isNonDebuggableUrl(tab.url));
  }

  private async _onActionClicked(): Promise<void> {
    await chrome.tabs.create({
      url: chrome.runtime.getURL('status.html'),
      active: true
    });
  }

  // Closes every active group's connection. ConnectedTabGroup's onclose handles
  // per-group state cleanup (connectedTabIds, badges, reconcile).
  private _disconnect(reason: string) {
    for (const group of this._activeGroups) {
      group.keepTabs();
      group.close(reason);
    }
    this._activeGroups.clear();
    this._clientNames.clear();
  }
}

new PlaywrightExtension();
