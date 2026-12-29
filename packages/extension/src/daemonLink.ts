/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// A standing link to the rech daemon. Over it, the daemon opens a session without starting Chrome: that would
// bring Chrome to the front, with the connect page in it.
//
// The first session in a profile comes through the connect page, which checks the extension's token. Its relay
// hands over the daemon's address and a key. From then on the extension connects there by itself, also after
// Chrome or the daemon was restarted. Each side proves that it has the key before the other does what it says:
// while the daemon is away, any program on this computer could be listening at its address. On macOS it could even
// pass on the messages of both once the daemon is back, so each request of the daemon's is signed as well.
//
// The key doesn't tell a profile from its copy. So the daemon also has the extension write a number to its storage,
// and looks for it in the folder of the profile that it means.
//
// Chrome stops a worker after 30 idle seconds. Messages keep it running (since Chrome 116), and an alarm brings
// it back if it stopped anyway: sooner than the daemon stops waiting for it (10 s).
//
// Over the link, the daemon can also have the extension reload itself, once a newer version is in its folder.

import { keepPriority } from './priority';
import { debugLog } from './relayConnection';
import { workerVersion } from './version';

const STORE_KEY = 'rechLinks';
// The version that this worker reloaded for, until that one runs.
const RELOAD_KEY = 'rechReloadedFor';
const PROOF_KEY = 'rechProof';
const ALARM = 'rechLinks';
const KEEPALIVE_MS = 20_000;
const ANSWER_MS = 5_000;
// After a link is lost: the daemon is back in a few seconds if it was restarted.
const RETRY_MS = [500, 1_000, 2_000, 4_000, 8_000];
// Then the alarm tries, rarely once the daemon seems to be gone for good. In an extension from a store, 30 s was
// long the shortest that Chrome allowed.
const ALARM_MINUTES = 0.125;
const AWAY_ALARM_MINUTES = 5;
const AWAY_MS = 10 * 60_000;
const FORGET_MS = 30 * 24 * 60 * 60_000;
const MAX_LINKS = 4;
// The daemon's answer to a key that it doesn't know (any more).
const UNKNOWN_KEY = 4401;

// `id` names the daemon and the profile. The key is only ever used to sign.
export type DaemonLink = { id: string; url: string; key: string };
// `firstWindow`: it may open one if there is none. `again`: the session is still there and wants its tabs back after a reload of
// this extension. If it has none left, no new one is opened.
export type OpenOptions = { firstWindow: boolean; again: boolean };
export type OpenAnswer = { windowless?: boolean; noTabs?: boolean };
type StoredLink = DaemonLink & { lostAt?: number };

const isLink = (link: any): link is DaemonLink => /^[\w-]{8,64}$/.test(link?.id) && /^[\w-]{32,128}$/.test(link?.key)
  && /^ws:\/\/(127\.0\.0\.1|\[::1\]):\d{1,5}\/link$/.test(link?.url);

// The address is part of it: whoever listens at an old address of the daemon can't pass on what the daemon
// answers at its new one.
async function sign(link: DaemonLink, what: 'daemon' | 'extension' | 'request', parts: string[]): Promise<string> {
  const bytes = (text: string) => new TextEncoder().encode(text);
  const key = await crypto.subtle.importKey('raw', bytes(link.key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, bytes(['rech-link', what, link.id, link.url, ...parts].join('\n')));
  return Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, '0')).join('');
}

export class DaemonLinks {
  private _links: StoredLink[] = [];
  // The connections, also those that are not up yet. By link id.
  private _sockets = new Map<string, WebSocket>();
  private _retries = new Map<string, number>();
  private _ready: Promise<void>;
  // Whether this worker runs because the daemon had the extension reloaded: every client is one of rech's then.
  readonly afterUpdate: Promise<boolean>;

  // `_open` starts the session that a connect page with this address would start. If it needs a window for that and
  // there is none, it says so, unless it may open the first one. `_inTheWay`: why the extension can't reload now. That
  // ends every connection, and only these sessions come back after it. `_getReady`: what has to be done before
  // that. It returns how to undo it, if the extension doesn't reload after all.
  // Listeners must be added while the worker's script runs, or the event that woke it is lost.
  constructor(private _open: (connectUrl: string, options: OpenOptions) => Promise<OpenAnswer>, private _inTheWay: (sessions: string[]) => string | undefined, private _getReady: () => Promise<(() => Promise<void>) | void> = async () => {}) {
    chrome.alarms.onAlarm.addListener(alarm => {
      if (alarm.name === ALARM)
        void this._ready.then(() => this._links.forEach(link => this._connect(link)));
    });
    // Chrome starts the worker for these; starting it is all they are for.
    chrome.runtime.onStartup.addListener(() => {});
    chrome.runtime.onInstalled.addListener(() => {});
    this.afterUpdate = this._reloadedFor().then(version => version === workerVersion()).catch(() => false);
    this._ready = this._load().catch(error => debugLog('Error reading the links:', error));
  }

  private async _load(): Promise<void> {
    const stored = (await chrome.storage.local.get(STORE_KEY))[STORE_KEY];
    this._links = (Array.isArray(stored) ? stored : []).filter(isLink);
    this._links.forEach(link => this._connect(link));
    this._setAlarm();
    if (await this.afterUpdate)
      await chrome.storage.local.remove(RELOAD_KEY);
  }

  private _save(): void {
    void chrome.storage.local.set({ [STORE_KEY]: this._links }).catch(error => debugLog('Error keeping the links:', error));
    this._setAlarm();
  }

  private _setAlarm(): void {
    if (!this._links.length) {
      void chrome.alarms.clear(ALARM);
      return;
    }
    const isAway = this._links.every(link => link.lostAt && Date.now() > link.lostAt + AWAY_MS);
    void chrome.alarms.create(ALARM, { periodInMinutes: isAway ? AWAY_ALARM_MINUTES : ALARM_MINUTES });
  }

  // A session's relay says where its daemon is. The relay was let in with the extension's token.
  async add(link: unknown): Promise<void> {
    await this._ready;
    if (!isLink(link))
      throw new Error('Not a link');
    const { id, url, key } = link;
    const known = this._links.find(other => other.id === id);
    if (known?.url === url && known.key === key) {
      this._connect(known);
      return;
    }
    this._drop(id);
    this._links.slice(MAX_LINKS - 1).forEach(link => this._drop(link.id));
    this._links = [{ id, url, key }, ...this._links];
    this._save();
    this._connect(this._links[0]);
  }

  // The user made a new token: whoever had the old one is out, over the links as well.
  async clear(): Promise<void> {
    await this._ready;
    for (const { id } of this._links)
      this._drop(id);
    this._save();
  }

  private _drop(id: string): void {
    this._links = this._links.filter(link => link.id !== id);
    this._retries.delete(id);
    const socket = this._sockets.get(id);
    this._sockets.delete(id);
    socket?.close();
  }

  private _connect(link: StoredLink): void {
    if (this._sockets.has(link.id) || !this._links.includes(link))
      return;
    let socket: WebSocket;
    try {
      socket = new WebSocket(link.url);
    } catch (error) {
      debugLog('Error connecting to the daemon:', error);
      return;
    }
    this._sockets.set(link.id, socket);
    const mine = crypto.randomUUID();
    let isUp = false;
    let theirs = '';
    const answered = new Set<number>();
    // Nobody there, or not the daemon.
    const tooLate = setTimeout(() => socket.close(), ANSWER_MS);
    const keepAlive = setInterval(() => isUp && socket.send(JSON.stringify({ method: 'ping' })), KEEPALIVE_MS);
    const send = (message: object) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(message));

    socket.onopen = () => send({ method: 'hello', params: { id: link.id, nonce: mine, version: workerVersion(), manifest: chrome.runtime.getManifest().version } });
    socket.onmessage = async event => {
      const message = JSON.parse(event.data);
      if (!isUp) {
        const { nonce, signature } = message.params ?? {};
        if (message.method !== 'hello' || typeof nonce !== 'string' || signature !== await sign(link, 'daemon', [mine, nonce])) {
          debugLog('Whoever answers at the address of the daemon is not the daemon');
          socket.close();
          return;
        }
        isUp = true;
        theirs = nonce;
        void keepPriority();
        clearTimeout(tooLate);
        send({ method: 'ready', params: { signature: await sign(link, 'extension', [nonce, mine]) } });
        this._retries.delete(link.id);
        if (link.lostAt) {
          delete link.lostAt;
          this._save();
        }
        return;
      }
      if (typeof message.request !== 'string' || message.signature !== await sign(link, 'request', [mine, theirs, message.request])) {
        debugLog('Somebody sits between the daemon and this extension');
        socket.close();
        return;
      }
      const { id, method, params } = JSON.parse(message.request);
      // Said once more by somebody else, or the link was dropped just now.
      if (answered.has(id) || this._sockets.get(link.id) !== socket)
        return;
      answered.add(id);
      try {
        send({ id, result: await this._do(method, params) });
      } catch (error: any) {
        send({ id, error: error.message });
      }
    };
    socket.onclose = event => {
      clearTimeout(tooLate);
      clearInterval(keepAlive);
      if (this._sockets.get(link.id) !== socket)
        return;
      this._sockets.delete(link.id);
      this._onLost(link, event.code);
    };
  }

  private async _do(method: string, params: any): Promise<object> {
    if (method === 'open')
      return await this._open(params.url, { firstWindow: params.firstWindow === true, again: params.again === true });
    if (method === 'prove')
      await chrome.storage.local.set({ [PROOF_KEY]: params.proof });
    else if (method === 'reload')
      await this._reload(params.version, params.sessions ?? [], params.until);
    else
      throw new Error(`Unknown method: ${method}`);
    return {};
  }

  private async _reloadedFor(): Promise<string | undefined> {
    return (await chrome.storage.local.get<{ [RELOAD_KEY]?: string }>(RELOAD_KEY))[RELOAD_KEY];
  }

  // Until `until`, the sessions have their commands wait for it.
  private async _reload(version: string, sessions: string[], until = Infinity): Promise<void> {
    if (version === workerVersion())
      throw new Error(`Version ${version} is running`);
    // The daemon copies the manifest last. When that one is new, the other files are, too.
    const { version: inFolder, minimum_chrome_version: chromeNeeded } = await (await fetch(chrome.runtime.getURL('manifest.json'))).json();
    if (inFolder !== version)
      throw new Error(`Version ${inFolder} is in the folder`);
    // An older Chrome doesn't load it, and this one would be gone.
    if (parseInt(chromeNeeded, 10) > Number(navigator.userAgent.match(/Chrome\/(\d+)/)?.[1]))
      throw new Error(`Version ${version} needs Chrome ${chromeNeeded}`);
    // Chrome turns an extension off that reloads itself again and again.
    if (await this._reloadedFor() === version)
      throw new Error(`After a reload for ${version}, ${workerVersion()} was still running`);
    const undo = await this._getReady();
    await chrome.storage.local.set({ [RELOAD_KEY]: version });
    // Nobody can connect between the two. The daemon may hear of it only by the end of this connection.
    const problem = Date.now() > until ? 'It took too long' : this._inTheWay(sessions);
    if (!problem)
      return chrome.runtime.reload();
    await Promise.all([chrome.storage.local.remove(RELOAD_KEY), undo?.()]);
    throw new Error(problem);
  }

  private _onLost(link: StoredLink, code: number): void {
    if (code === UNKNOWN_KEY || Date.now() > (link.lostAt ?? Infinity) + FORGET_MS) {
      this._drop(link.id);
      this._save();
      return;
    }
    if (!link.lostAt) {
      link.lostAt = Date.now();
      this._save();
    } else {
      this._setAlarm();
    }
    const retry = this._retries.get(link.id) ?? 0;
    this._retries.set(link.id, retry + 1);
    if (retry < RETRY_MS.length)
      setTimeout(() => this._connect(link), RETRY_MS[retry]);
  }
}
