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

// The client gives up after this long. Its page may stay open.
const WAIT_MS = 30_000;

interface PendingEntry {
  connect(): Promise<RelayConnection>;
  close(reason: string): void;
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
}

class DeferredPending implements PendingEntry {
  constructor(private _mcpRelayUrl: string, private _protocolVersion: number) {}

  async connect(): Promise<RelayConnection> {
    return openRelayConnection(this._mcpRelayUrl, this._protocolVersion);
  }

  close(_reason: string): void {
  }
}

export class PendingConnections {
  private _map = new Map<number, PendingEntry>();
  private _lastAt = 0;

  // Whether a client may still connect through one of the pages.
  get isWaiting(): boolean {
    return !!this._map.size && Date.now() < this._lastAt + WAIT_MS;
  }

  constructor() {
    chrome.tabs.onRemoved.addListener(this._onTabRemoved.bind(this));
  }

  // v1 opens the relay WS eagerly — the daemon expects a prompt connection.
  // v2 records only the descriptor; the WS opens lazily in `take` once the
  // user clicks Allow.
  async create(selectorTabId: number, mcpRelayUrl: string, protocolVersion: number): Promise<void> {
    this._lastAt = Date.now();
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
