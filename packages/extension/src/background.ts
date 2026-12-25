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

import { RelayConnection, debugLog } from './relayConnection';
import { PendingConnections, openRelayConnection } from './pendingConnection';
import { ConnectedTabGroup, cleanupStalePlaywrightGroups, isNonDebuggableUrl } from './connectedTabGroup';
import { OwnedTabs, rechParams, startPage } from './ownedTabs';
import { FrontTabs } from './frontTabs';
import { DaemonLinks } from './daemonLink';
import { workerVersion } from './version';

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
  // The tab the session starts in, unless it gets back the ones it had.
  tab: () => Promise<TabWithId>;
  relayUrl: string;
  clientName?: string;
  session?: RechSession;
  background?: boolean;
  pickedByUser?: boolean;
};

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
  // rechrome: the tabs of clients that are just connecting: the connect page, and the tab picked in it.
  private _connecting = new Set<number[]>();
  // rechrome: the sessions that are just connecting and don't have their waiting tabs back yet.
  private _comingBack = new Set<RechSession>();
  // rechrome: the tabs rech opened. Closes those of lost sessions.
  private _ownedTabs = new OwnedTabs(tabId => this._isConnected(tabId), session => [...this._comingBack].some(s => s.session === session));
  // rechrome: what the user looks at, for the sessions that work in the background.
  private _frontTabs = new FrontTabs();
  // rechrome: the daemon opens sessions over these, without the connect page.
  // While the first window of the profile opens: other sessions that start meanwhile go there.
  private _firstWindow: Promise<chrome.windows.Window> | undefined;
  private _daemonLinks = new DaemonLinks(connectUrl => this._openForDaemon(connectUrl), () => !!this._connecting.size || !!this._comingBack.size || this._pendingConnections.isWaiting);

  private _isConnected(tabId: number): boolean {
    return [...this._connecting].flat().includes(tabId) || [...this._activeGroups].some(group => group.holds(tabId));
  }

  constructor() {
    chrome.runtime.onMessage.addListener(this._onMessage.bind(this));
    // rechrome: Chrome opens the connect page in front of the user's tab. They get that back before the page has
    // loaded: on a busy computer it takes seconds to connect, and it may never do.
    chrome.tabs.onCreated.addListener(tab => {
      if (asksNothing(tab.pendingUrl || tab.url))
        void this._frontTabs.giveBack(tab.id!);
    });
    chrome.action.onClicked.addListener(this._onActionClicked.bind(this));
  }

  // Promise-based message handling is not supported in Chrome: https://issues.chromium.org/issues/40753031
  private _onMessage(message: PageMessage, sender: chrome.runtime.MessageSender, sendResponse: (response: any) => void) {
    switch (message.type) {
      case 'connectionRequested':
        (async () => {
          if (message.recoveryAttempt) await this._retireSupersededPages(sender);
          await this._pendingConnections.create(sender.tab!.id!, message.mcpRelayUrl, message.protocolVersion);
        })().then(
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
        || !/^[0-9a-f-]{36}$/.test(attempt || '') || !relay) return;
    const tabs = await chrome.tabs.query({});
    await Promise.all(tabs.map(async tab => {
      if (tab.id === undefined || tab.id === sender.tab?.id || this._isConnected(tab.id) || !tab.url) return;
      const other = new URL(tab.url);
      if (other.protocol !== current.protocol || other.host !== current.host || other.pathname !== current.pathname
          || other.searchParams.get('attempt') !== attempt || other.searchParams.get('mcpRelayUrl') !== relay) return;
      const latest = await chrome.tabs.get(tab.id).catch(() => undefined);
      if (latest?.url === tab.url) await chrome.tabs.remove(tab.id).catch(() => {});
    }));
  }

  private async _connectTab(selectorTabId: number, tab: TabWithId, clientName: string | undefined, connectUrl: string | undefined, pickedByUser: boolean): Promise<void> {
    const { session, task, background } = rechParams(connectUrl);
    const inBackground = background && !pickedByUser;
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

      const relayUrl = new URL(connectUrl || 'about:blank').searchParams.get('mcpRelayUrl') ?? '';
      const first = await this._startSession(connection, { tab: async () => tab, relayUrl, clientName, session, background: inBackground, pickedByUser })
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
  // daemon that got its key through the connect page can ask for this.
  private async _openForDaemon(connectUrl: string): Promise<void> {
    const params = new URL(connectUrl).searchParams;
    const { session, task, background } = rechParams(connectUrl);
    const relayUrl = params.get('mcpRelayUrl') ?? '';
    if (!['127.0.0.1', '[::1]'].includes(new URL(relayUrl).hostname))
      throw new Error('Only programs on this computer can connect');
    if (task === 'leftovers') {
      await this._cleanedUp();
      await this._listLeftovers(await openRelayConnection(relayUrl, 2));
      return;
    }

    const clientName = JSON.parse(params.get('client') ?? '{}').name;
    let opened: TabWithId | undefined;
    const connecting: number[] = [];
    this._connecting.add(connecting);
    if (session)
      this._comingBack.add(session);
    const tab = async () => {
      opened ??= await this._openTab(!background);
      connecting.push(opened.id);
      return opened;
    };
    try {
      await this._cleanedUp();
      // A relay takes one connection only, and without one it goes on to open the connect page. So the
      // tab, which may fail to open, comes first.
      if (!session || session.fresh || !this._ownedTabs.ofSession(session.session).length)
        await tab();
      const connection = await openRelayConnection(relayUrl, 2);
      await this._startSession(connection, { tab, relayUrl, clientName, session, background });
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

  private async _openTab(active: boolean): Promise<TabWithId> {
    const url = startPage();
    let tab: chrome.tabs.Tab;
    if ((await chrome.windows.getAll({ windowTypes: ['normal'] })).length) {
      tab = await chrome.tabs.create({ url, active });
    } else if (this._firstWindow) {
      tab = await chrome.tabs.create({ url, active, windowId: (await this._firstWindow).id });
    } else {
      // Chrome may be running without a window, as it does on macOS.
      const openedAt = Date.now();
      this._firstWindow = chrome.windows.create({ url, focused: active }).finally(() => this._firstWindow = undefined);
      tab = (await this._firstWindow).tabs![0];
      if (!active)
        this._frontTabs.giveWay(tab as TabWithId, openedAt);
    }
    // The session goes on to its first address at once. Before Chrome got here, that would leave this page out of the history.
    for (const end = Date.now() + 5_000; tab.url !== url && Date.now() < end; tab = await chrome.tabs.get(tab.id!))
      await new Promise(resolve => setTimeout(resolve, 20));
    return tab as TabWithId;
  }

  // Stale-group cleanup is best-effort. A Chrome tabGroups API call can remain pending
  // after a daemon/restart storm; never let it block all future connection messages.
  private async _cleanedUp(): Promise<void> {
    await Promise.race([
      this._cleanupPromise ??= cleanupStalePlaywrightGroups(this._ownedTabs),
      new Promise<void>(resolve => setTimeout(resolve, 2_000)),
    ]);
  }

  // Returns the first tab of the session.
  private async _startSession(connection: RelayConnection, { tab, relayUrl, clientName, session, background, pickedByUser }: SessionStart): Promise<TabWithId> {
    let taken: TabWithId[] = [];
    if (session && !pickedByUser) {
      taken = await this._takeBack(session, relayUrl);
      this._comingBack.delete(session);
    }
    const tookBack = !!taken.length;
    const tabs = tookBack ? taken : [await tab()];
    // Nobody was listening for the end of the connection yet.
    if (connection.closed) {
      if (tookBack)
        void this._ownedTabs.lost(session!.session, taken.map(t => t.id));
      throw new Error('The client went away');
    }

    const group = new ConnectedTabGroup(connection, tabs, clientName, session && { tabs: this._ownedTabs, session, relayUrl }, {
      pickedByUser,
      tookBack,
      frontTabs: background ? this._frontTabs : undefined,
      // Whoever has the token may open sessions anyway. A user who allows one tab doesn't allow more than that.
      daemonLinks: pickedByUser ? undefined : this._daemonLinks,
    });
    group.onclose = () => {
      this._activeGroups.delete(group);
      this._clientNames.delete(group);
    };
    this._activeGroups.add(group);
    this._clientNames.set(group, clientName);

    if (!background) {
      await Promise.all([
        chrome.tabs.update(tabs[0].id, { active: true }),
        chrome.windows.update(tabs[0].windowId, { focused: true }),
      ]).catch(() => {});
    }
    return tabs[0];
  }

  // rechrome: a session that opens again gets the tabs its lost connection left waiting. When the
  // earlier connection of the same session is still up, it goes first. A second page for the same
  // relay is only a retry of the first one and must not end it.
  private async _takeBack({ session, fresh }: RechSession, relayUrl: string): Promise<TabWithId[]> {
    for (const group of [...this._activeGroups]) {
      if (group.owner?.session.session !== session)
        continue;
      if (group.owner.relayUrl === relayUrl)
        return [];
      group.close('replaced by a new connection of the same session');
    }
    if (fresh) {
      await this._ownedTabs.letGo(session);
      return [];
    }
    return await this._ownedTabs.takeBack(session);
  }

  // rechrome: what `rech session leftovers` connects for. It gets no tab to drive, only answers. Without a link to
  // the daemon, it opened the connect page for this.
  private async _listLeftovers(connection: RelayConnection, selectorTabId?: number): Promise<void> {
    let behind: number | undefined;
    if (selectorTabId !== undefined) {
      behind = await this._frontTabs.before(selectorTabId);
      await this._frontTabs.giveBack(selectorTabId);
      connection.onclose = () => void chrome.tabs.remove(selectorTabId).catch(() => {});
      if (connection.closed)
        return connection.onclose();
    }
    connection.oncommand = async (method, { close }: { close?: number[] | 'all' }) => {
      if (method !== 'rechrome.leftovers')
        throw new Error(`Unknown method: ${method}`);
      return await this._ownedTabs.leftovers(selectorTabId, behind, close);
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
