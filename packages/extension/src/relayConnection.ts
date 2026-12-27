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

export function debugLog(...args: unknown[]): void {
  const enabled = true;
  if (enabled) {
    // eslint-disable-next-line no-console
    console.log('[Extension]', ...args);
  }
}

import {
  ProtocolCommand, ProtocolHandler, ProtocolV1Handler, ProtocolV2Handler,
  RelayContext, resolveChromeMember,
} from './protocolHandlers';

export type DownloadStart = { guid: string, url: string, suggestedFilename: string, frameId?: string };

type ProtocolResponse = {
  id?: number;
  method?: string;
  params?: any;
  result?: any;
  error?: string;
};

// chrome.* events the extension forwards to the relay (positional params).
const CHROME_EVENT_METHODS = [
  'chrome.debugger.onEvent',
  'chrome.debugger.onDetach',
  'chrome.tabs.onCreated',
  'chrome.tabs.onRemoved',
];

// rechrome: CDP commands after which a page may open a tab: input, scripts and navigation. Chrome lets
// a page do so for 5 seconds after a click.
const ACTIONS = /^(Input\.|Runtime\.(evaluate|callFunctionOn)$|Page\.(navigate|navigateToHistoryEntry|reload|handleJavaScriptDialog)$)/;
const ACTION_WINDOW_MS = 6_000;
// These are answered when they are done. A script may never be: it waits for a promise of the page. What it is
// allowed to open, it opens right after it starts.
const FINISHES = /^(Input|Page)\./;

// rechrome: for a command that closes tabs. Chrome unloads a profile with its last tab, and this worker with it, before it
// can answer. So `close` gives its answer before that tab goes, and waits until the client has it and ends the connection.
export async function answerInTime<T>(connection: { readonly closed: boolean }, close: (answer: (result: T) => Promise<void>) => Promise<T>, ms = 5_000): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const answer = async (result: T) => {
      resolve(result);
      const end = Date.now() + ms;
      while (!connection.closed && Date.now() < end)
        await new Promise(next => setTimeout(next, 20));
    };
    close(answer).then(resolve, reject);
  });
}

export class RelayConnection {
  private _ws: WebSocket;
  private _handler: ProtocolHandler;
  // Tabs whose debugger we have explicitly attached for this connection.
  private _attachedTabs = new Set<number>();
  // Once we've attached at least one tab, detaching the last one closes the connection.
  private _hasEverAttached = false;
  private _eventListeners: Array<{ remove: () => void }> = [];
  private _closed = false;
  private _keepAliveInterval: ReturnType<typeof setInterval>;
  // rechrome: tabs the client is closing, to tell them from tabs closed in Chrome.
  private _removing = new Set<number>();
  private _actionsRunning = 0;
  private _lastActionAt = 0;
  // rechrome: while set, the connection outlives its last tab, so that the answer to "close the
  // tabs" still gets through.
  keepOpen = false;

  // rechrome: whether the client hears of tabs that Chrome says its tabs opened. Chrome names the tab in front as the opener,
  // which may be another session's in the same group.
  forwardsCreated = true;

  onclose?: () => void;
  ontabattached?: (tabId: number) => void;
  ontabdetached?: (tabId: number) => void;
  ontabcreated?: (tabId: number) => void;
  // rechrome: whether this is the client's own tab group.
  isOurGroup?: (groupId: number) => boolean;
  // rechrome: a tab has started a download, with what the debugger says about it.
  ondownload?: (tabId: number, download: DownloadStart) => void;
  // rechrome: commands of our own, `rechrome.*`.
  oncommand?: (method: string, params: any) => Promise<any>;

  get closed(): boolean {
    return this._closed;
  }

  get attachedTabs(): ReadonlySet<number> {
    return this._attachedTabs;
  }

  // rechrome: the client is doing something in its tabs, or just did. A tab that one of them opens now
  // comes from the client; otherwise the user clicked there.
  get isActing(): boolean {
    return this._actionsRunning > 0 || Date.now() < this._lastActionAt + ACTION_WINDOW_MS;
  }

  constructor(ws: WebSocket, protocolVersion: number) {
    this._ws = ws;
    const context: RelayContext = {
      attachedTabs: this._attachedTabs,
      sendMessage: msg => this._sendMessage(msg),
      notifyTabAttached: tabId => this._notifyTabAttached(tabId),
      notifyTabDetached: tabId => this._notifyTabDetached(tabId),
      notifyTabsRemoving: tabIds => [tabIds].flat().forEach(tabId => this._removing.add(tabId)),
      notifyTabCreated: tabId => this.ontabcreated?.(tabId),
    };
    this._handler = protocolVersion === 1
      ? new ProtocolV1Handler(context)
      : new ProtocolV2Handler(context);
    this._installEventForwarders();
    this._ws.onmessage = this._onMessage.bind(this);
    this._ws.onclose = () => this._onClose();
    // Chrome MV3 may suspend a service worker whose WebSocket has no traffic for 30s.
    // Emit an ignored protocol event every 20s so the worker remains alive while a
    // Playwright session is active. The relay intentionally ignores unknown events.
    this._keepAliveInterval = setInterval(() => {
      this._sendMessage({ method: 'extension.keepalive', params: [] });
    }, 20_000);
  }

  // Signals the end of the initial-tab handshake — call after the initial
  // round of `attachTab` invocations. For v2 this sends `extension.initialized`
  // so the relay can unblock Playwright CDP traffic; v1 has no handshake.
  didInitialize(params?: any[]): void {
    this._handler.didInitialize(params);
  }

  close(message: string): void {
    this._ws.close(1000, message);
    // ws.onclose is called asynchronously, so we call it here to avoid forwarding
    // CDP events to the closed connection.
    this._onClose();
  }

  // Called when the UI adds a tab to the Playwright group. The handler asks
  // the relay to attach; the normal command path fires ontabattached.
  attachTab(tab: chrome.tabs.Tab): void {
    if (this._closed || this._attachedTabs.has(tab.id!))
      return;
    this._handler.onUserAttachRequest(tab);
  }

  // Called when the UI removes a tab from the Playwright group. We detach the
  // debugger and update bookkeeping; the handler emits the wire-level detach
  // notification for protocols that have one.
  detachTab(tabId: number): void {
    if (this._closed || !this._attachedTabs.has(tabId))
      return;
    chrome.debugger.detach({ tabId }).catch(error => {
      debugLog('Error detaching tab:', error);
    });
    this._notifyTabDetached(tabId);
    this._handler.onUserDetachRequest(tabId);
    this._checkLastTabDetached('its last tab was taken out of the tab group in Chrome');
  }

  private _notifyTabAttached(tabId: number): void {
    // rechrome: the client went away meanwhile.
    if (this._closed) {
      chrome.debugger.detach({ tabId }).catch(() => {});
      return;
    }
    this._attachedTabs.add(tabId);
    this._hasEverAttached = true;
    this.ontabattached?.(tabId);
  }

  private _notifyTabDetached(tabId: number): void {
    this._attachedTabs.delete(tabId);
    this.ontabdetached?.(tabId);
  }

  private _installEventForwarders(): void {
    for (const fullMethod of CHROME_EVENT_METHODS) {
      const target = resolveChromeMember(fullMethod);
      const listener = (...args: any[]) => this._onChromeEvent(fullMethod, args);
      target.obj[target.name].addListener(listener);
      this._eventListeners.push({
        remove: () => target.obj[target.name].removeListener(listener),
      });
    }
  }

  private _onClose() {
    if (this._closed)
      return;
    this._closed = true;
    clearInterval(this._keepAliveInterval);
    for (const l of this._eventListeners)
      l.remove();
    this._eventListeners = [];
    for (const tabId of [...this._attachedTabs]) {
      chrome.debugger.detach({ tabId }).catch(() => {});
      this._notifyTabDetached(tabId);
    }
    this.onclose?.();
  }

  // `reason` goes to the relay, which has rech log it.
  private _checkLastTabDetached(reason: string): void {
    if (this._hasEverAttached && this._attachedTabs.size === 0 && !this.keepOpen)
      this.close(reason);
  }

  // Filters chrome.* events to attached tabs, delegates wire formatting to the
  // handler, then runs shared detach bookkeeping.
  private _onChromeEvent(fullMethod: string, args: any[]): void {
    const tabId = this._tabIdForEventArgs(fullMethod, args);
    if (tabId === undefined || !this._attachedTabs.has(tabId))
      return;
    this._handler.forwardChromeEvent(fullMethod, args);
    if (fullMethod === 'chrome.debugger.onEvent' && args[1] === 'Page.downloadWillBegin')
      this.ondownload?.(tabId, args[2]);
    // chrome.debugger.onDetach is the single source of truth for detach bookkeeping.
    if (fullMethod === 'chrome.debugger.onDetach') {
      this._notifyTabDetached(tabId);
      this._checkLastTabDetached(args[1] === 'canceled_by_user' ? 'debugging was cancelled in Chrome'
        : this._removing.has(tabId) ? 'its last tab was closed by command'
          : 'its last tab was closed in Chrome');
    }
  }

  // Returns the tabId an event refers to, for filtering by _attachedTabs.
  private _tabIdForEventArgs(fullMethod: string, args: any[]): number | undefined {
    switch (fullMethod) {
      case 'chrome.debugger.onEvent':
      case 'chrome.debugger.onDetach':
        return (args[0] as chrome.debugger.Debuggee | undefined)?.tabId;
      case 'chrome.tabs.onCreated': {
        if (!this.forwardsCreated)
          return undefined;
        const tab = args[0] as chrome.tabs.Tab;
        // Forward only popups opened by an attached tab; report the opener so cdpRelay
        // can filter / decide. We use the openerTabId for the attached-tab check.
        // rechrome: Chrome names the tab in front as the opener, but creates the tab in the group of the
        // page that opened it. In another client's group, it is that client's.
        if (tab.groupId > -1 && this.isOurGroup && !this.isOurGroup(tab.groupId))
          return undefined;
        // A page of this extension is another client's connect page. It has no group yet, and the client that
        // comes through it could not attach to it any more.
        if ((tab.pendingUrl || tab.url || '').startsWith(chrome.runtime.getURL('')))
          return undefined;
        return tab.openerTabId;
      }
      case 'chrome.tabs.onRemoved':
        return args[0] as number;
    }
    return undefined;
  }

  private _onMessage(event: MessageEvent): void {
    this._onMessageAsync(event).catch(e => debugLog('Error handling message:', e));
  }

  private async _onMessageAsync(event: MessageEvent): Promise<void> {
    let message: ProtocolCommand;
    try {
      message = JSON.parse(event.data);
    } catch (error: any) {
      debugLog(`Error parsing message ${event.data}:`, error);
      this._sendError(-32700, `Error parsing message: ${error.message}`);
      return;
    }

    const response: ProtocolResponse = {
      id: message.id,
    };
    const isAction = message.method === 'chrome.debugger.sendCommand' && ACTIONS.test(message.params?.[1]);
    const finishes = isAction && FINISHES.test(message.params?.[1]);
    if (isAction)
      this._lastActionAt = Date.now();
    if (finishes)
      ++this._actionsRunning;
    try {
      if (this.oncommand && message.method?.startsWith('rechrome.'))
        response.result = await this.oncommand(message.method, message.params?.[0] ?? {});
      else
        response.result = await this._handler.handleCommand(message);
    } catch (error: any) {
      debugLog(`Error handling command ${JSON.stringify(message)}:`, error);
      response.error = error.message;
    } finally {
      // A script that never settled ends when the user leaves the page. That is not the client's doing.
      if (finishes) {
        --this._actionsRunning;
        this._lastActionAt = Date.now();
      }
    }
    this._sendMessage(response);
  }

  // rechrome: an event of our own. A client that doesn't know it takes no notice.
  notify(method: string, ...params: any[]): void {
    this._sendMessage({ method, params });
  }

  private _sendError(code: number, message: string): void {
    this._sendMessage({
      error: {
        code,
        message,
      },
    });
  }

  private _sendMessage(message: any): void {
    if (this._ws.readyState === WebSocket.OPEN)
      this._ws.send(JSON.stringify(message));
  }
}
