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

interface PendingEntry {
  connect(): Promise<RelayConnection>;
  close(reason: string): void;
  isGone(): Promise<boolean>;
}

class EagerPending implements PendingEntry {
  private _connection: RelayConnection;
  onclose?: () => void;

  static async create(mcpRelayUrl: string, protocolVersion: number): Promise<EagerPending> {
    const connection = await openRelayConnection(mcpRelayUrl, protocolVersion);
    return new EagerPending(connection);
  }

  private constructor(connection: RelayConnection) {
    this._connection = connection;
    this._connection.onclose = () => this.onclose?.();
  }

  async connect(): Promise<RelayConnection> {
    return this._connection;
  }

  close(reason: string): void {
    this._connection.close(reason);
  }

  // rechrome: it is off the list as soon as its client is gone.
  async isGone(): Promise<boolean> {
    return false;
  }
}

class DeferredPending implements PendingEntry {
  constructor(private _mcpRelayUrl: string, private _protocolVersion: number) {}

  async connect(): Promise<RelayConnection> {
    return openRelayConnection(this._mcpRelayUrl, this._protocolVersion);
  }

  close(_reason: string): void {
  }

  // rechrome: whether nobody listens at the client's port any more. A relay that is there lets everybody in, and sends
  // them away again when they come for another path.
  async isGone(): Promise<boolean> {
    const socket = new WebSocket(new URL('/', this._mcpRelayUrl));
    const isGone = await new Promise<boolean>(resolve => {
      socket.onopen = () => resolve(false);
      socket.onerror = () => resolve(true);
      setTimeout(resolve, 1000, false);
    });
    socket.close();
    return isGone;
  }
}

export class PendingConnections {
  private _map = new Map<number, PendingEntry>();
  private _gone = new WeakSet<PendingEntry>();

  // rechrome: whether a client may still connect through one of the pages. How long that takes is up to the user.
  get isWaiting(): boolean {
    return [...this._map.values()].some(entry => !this._gone.has(entry));
  }

  // rechrome: a page doesn't hear that its client is gone, and stays open.
  async findGone(): Promise<void> {
    await Promise.all([...this._map.values()].map(async entry => {
      if (await entry.isGone())
        this._gone.add(entry);
    }));
  }

  constructor() {
    chrome.tabs.onRemoved.addListener(this._onTabRemoved.bind(this));
  }

  // v1 opens the relay WS eagerly — the daemon expects a prompt connection.
  // v2 records only the descriptor; the WS opens lazily in `take` once the
  // user clicks Allow.
  async create(selectorTabId: number, mcpRelayUrl: string, protocolVersion: number): Promise<void> {
    if (protocolVersion !== 1) {
      this._map.set(selectorTabId, new DeferredPending(mcpRelayUrl, protocolVersion));
      return;
    }
    const entry = await EagerPending.create(mcpRelayUrl, protocolVersion);
    entry.onclose = () => {
      if (this._map.get(selectorTabId) !== entry)
        return;
      this._map.delete(selectorTabId);
      chrome.tabs.sendMessage(selectorTabId, { type: 'pendingConnectionClosed' }).catch(() => {});
    };
    this._map.set(selectorTabId, entry);
  }

  async take(selectorTabId: number): Promise<RelayConnection | undefined> {
    const entry = this._map.get(selectorTabId);
    if (!entry)
      return undefined;
    this._map.delete(selectorTabId);
    return entry.connect();
  }

  private _onTabRemoved(tabId: number): void {
    const entry = this._map.get(tabId);
    if (!entry)
      return;
    this._map.delete(tabId);
    entry.close('Browser tab closed');
  }
}

export async function openRelayConnection(mcpRelayUrl: string, protocolVersion: number): Promise<RelayConnection> {
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    socket = new WebSocket(mcpRelayUrl);
    await new Promise<void>((resolve, reject) => {
      socket!.onopen = () => resolve();
      socket!.onerror = () => reject(new Error('WebSocket error'));
      timer = setTimeout(() => reject(new Error('Connection timeout')), 5000);
    });
    return new RelayConnection(socket, protocolVersion);
  } catch (error: any) {
    socket?.close();
    const message = `Failed to connect to MCP relay: ${error.message}`;
    debugLog(message);
    throw new Error(message);
  } finally {
    clearTimeout(timer);
  }
}
