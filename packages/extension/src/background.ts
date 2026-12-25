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
import { PendingConnections } from './pendingConnection';
import { ConnectedTabGroup, cleanupStalePlaywrightGroups, isNonDebuggableUrl } from './connectedTabGroup';
import { OwnedTabs, currentId, rechParams, tabBehind } from './ownedTabs';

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
  // rechrome: the tabs rech opened. Closes those of lost sessions.
  private _ownedTabs = new OwnedTabs();

  constructor() {
    chrome.runtime.onMessage.addListener(this._onMessage.bind(this));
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
    const attached = new Set([...this._activeGroups].flatMap(g => g.connectedTabIds()));
    const tabs = await chrome.tabs.query({});
    await Promise.all(tabs.map(async tab => {
      if (tab.id === undefined || tab.id === sender.tab?.id || attached.has(tab.id) || !tab.url) return;
      const other = new URL(tab.url);
      if (other.protocol !== current.protocol || other.host !== current.host || other.pathname !== current.pathname
          || other.searchParams.get('attempt') !== attempt || other.searchParams.get('mcpRelayUrl') !== relay) return;
      const latest = await chrome.tabs.get(tab.id).catch(() => undefined);
      if (latest?.url === tab.url) await chrome.tabs.remove(tab.id).catch(() => {});
    }));
  }

  private async _connectTab(selectorTabId: number, tab: chrome.tabs.Tab & { id: number }, clientName: string | undefined, connectUrl: string | undefined, pickedByUser: boolean): Promise<void> {
    const { session, task } = rechParams(connectUrl);
    try {
      // Stale-group cleanup is best-effort. A Chrome tabGroups API call can remain pending
      // after a daemon/restart storm; never let it block all future connection messages.
      await Promise.race([
        this._cleanupPromise ??= cleanupStalePlaywrightGroups(this._ownedTabs),
        new Promise<void>(resolve => setTimeout(resolve, 2_000)),
      ]);
      // Do NOT evict existing connections: multiple clients coexist, each in its own
      // tab group. (Previously: this._disconnect('Another connection is requested').)

      const connection = await this._pendingConnections.take(selectorTabId);
      if (!connection)
        throw new Error('Pending client connection closed');

      if (task === 'leftovers') {
        await this._listLeftovers(connection, selectorTabId);
        return;
      }

      let tabs = [tab];
      let tookBack = false;
      const relayUrl = new URL(connectUrl || 'about:blank').searchParams.get('mcpRelayUrl') ?? '';
      if (session && !pickedByUser) {
        const taken = await this._takeBack(session.session, relayUrl);
        tookBack = !!taken.length;
        if (tookBack) {
          tabs = taken;
          tab = taken[0];
        }
      }

      const group = new ConnectedTabGroup(connection, tabs, clientName, session && { tabs: this._ownedTabs, session, relayUrl }, { pickedByUser, tookBack });
      group.onclose = () => {
        this._activeGroups.delete(group);
        this._clientNames.delete(group);
      };
      this._activeGroups.add(group);
      this._clientNames.set(group, clientName);

      await Promise.all([
        chrome.tabs.update(tab.id, { active: true }),
        chrome.windows.update(tab.windowId, { focused: true }),
      ]).catch(() => {});

      if (tab.id !== selectorTabId)
        await chrome.tabs.remove(selectorTabId).catch(() => {});
    } catch (error: any) {
      debugLog(`Failed to connect tab ${tab.id}:`, error.message);
      throw error;
    }
  }

  // rechrome: a session that opens again gets the tabs its lost connection left waiting. When the
  // earlier connection of the same session is still up, it goes first. A second page for the same
  // relay is only a retry of the first one and must not end it.
  private async _takeBack(session: string, relayUrl: string): Promise<(chrome.tabs.Tab & { id: number })[]> {
    for (const group of [...this._activeGroups]) {
      if (group.owner?.session.session !== session)
        continue;
      if (group.owner.relayUrl === relayUrl)
        return [];
      group.close('replaced by a new connection of the same session');
    }
    return await this._ownedTabs.takeBack(session);
  }

  // rechrome: `rech session leftovers` opened this page. It gets no tab to drive, only answers.
  private async _listLeftovers(connection: RelayConnection, selectorTabId: number): Promise<void> {
    const behind = await tabBehind(selectorTabId);
    const connected = () => new Set([...this._activeGroups].flatMap(group => group.connectedTabIds()));
    connection.onclose = async () => {
      // The user gets back the tab they had in front; Chrome would show the one next to this page.
      if (behind !== undefined && (await chrome.tabs.get(selectorTabId).catch(() => undefined))?.active)
        await chrome.tabs.update(behind, { active: true }).catch(() => {});
      await chrome.tabs.remove(selectorTabId).catch(() => {});
    };
    connection.oncommand = async (method, { close }: { close?: number[] | 'all' }) => {
      if (method !== 'rechrome.leftovers')
        throw new Error(`Unknown method: ${method}`);
      const live = connected();
      const tabs = await this._ownedTabs.leftovers(tabId => live.has(tabId), selectorTabId, behind);
      if (!close)
        return { tabs };
      const asked = close === 'all' ? tabs : tabs.filter(tab => close.includes(tab.id));
      // With "all", nobody looked at the list first: a tab the user has in front, or in DevTools, stays.
      const picked = close === 'all' ? asked.filter(tab => !tab.inUse) : asked;
      const report = await this._ownedTabs.close(picked.map(tab => tab.id), { attached: () => false });
      const open = new Set((await chrome.tabs.query({})).map(tab => tab.id));
      return { tabs: asked.map(tab => ({ ...tab, closed: !open.has(currentId(tab.id)) })), report: { ...report, visible: asked.length - picked.length } };
    };
    connection.didInitialize([{ version: chrome.runtime.getManifest().version, leftovers: true }]);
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
