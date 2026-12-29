/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// The extension's end of the link to the rech daemon, against a server that does the daemon's part.
import { afterEach, expect, test } from 'bun:test';
import { createHmac } from 'crypto';

import type { DaemonLink, DaemonLinks, OpenAnswer, OpenOptions } from '../../packages/extension/src/daemonLink';

const KEY = 'k'.repeat(64);
const cleanups: (() => unknown)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach(cleanup => cleanup()));

class FakeChrome {
  stored: any = {};
  alarms = new Map<string, { periodInMinutes: number }>();
  // The version of the running worker, and the one in the extension's folder.
  version = '0.2.6';
  inFolder = '0.2.6';
  chromeNeeded = '116';
  reloads = 0;
  private _onAlarm: ((alarm: { name: string }) => void)[] = [];

  constructor() {
    this.startWorker();
  }

  // What Chrome keeps when it stops a worker: the stored values and the alarms.
  startWorker() {
    this._onAlarm = [];
    const ignored = { addListener: () => {} };
    (globalThis as any).chrome = {
      runtime: {
        onStartup: ignored, onInstalled: ignored, getManifest: () => ({ version: this.version }), reload: () => { ++this.reloads; },
        getURL: () => `data:application/json,${JSON.stringify({ version: this.inFolder, minimum_chrome_version: this.chromeNeeded })}`,
      },
      storage: { local: {
        get: async (key: string) => structuredClone({ [key]: this.stored[key] }),
        set: async (values: any) => { Object.assign(this.stored, structuredClone(values)); },
        remove: async (key: string) => { delete this.stored[key]; },
      } },
      alarms: {
        onAlarm: { addListener: (listener: any) => this._onAlarm.push(listener) },
        create: async (name: string, options: { periodInMinutes: number }) => { this.alarms.set(name, options); },
        clear: async (name: string) => this.alarms.delete(name),
      },
    };
  }

  fireAlarm() {
    for (const listener of this._onAlarm)
      listener({ name: 'rechLinks' });
  }
}

type Seen = { method: string; id?: number; params?: any; result?: object; error?: string };
type Opens = (connectUrl: string, options: OpenOptions) => Promise<OpenAnswer>;

// `key`: what the daemon believes the key to be. `refuse`: it closes with this code instead of answering.
function startDaemon({ key = KEY, refuse, port = 0 }: { key?: string; refuse?: number; port?: number } = {}) {
  const seen: Seen[] = [];
  const up: Bun.ServerWebSocket<unknown>[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    fetch: (request, server) => server.upgrade(request) ? undefined : new Response(null, { status: 404 }),
    websocket: {
      message: (ws, data) => {
        const message: Seen = JSON.parse(String(data));
        seen.push(message);
        if (message.method === 'hello' && refuse) {
          ws.close(refuse);
        } else if (message.method === 'hello') {
          ws.send(JSON.stringify({ method: 'hello', params: { nonce: 'of-the-daemon', signature: sign('daemon', message.params.id, [message.params.nonce, 'of-the-daemon']) } }));
          (ws as any).mine = message.params;
        } else if (message.method === 'ready' && message.params.signature === sign('extension', (ws as any).mine.id, ['of-the-daemon', (ws as any).mine.nonce])) {
          up.push(ws);
        }
      },
      close: ws => { up.splice(0, up.length, ...up.filter(other => other !== ws)); },
    },
  });
  const url = `ws://127.0.0.1:${server.port}/link`;
  const sign = (what: string, id: string, parts: string[]) => createHmac('sha256', key).update(['rech-link', what, id, url, ...parts].join('\n')).digest('hex');
  const stop = () => void server.stop(true);
  cleanups.push(stop);
  let calls = 0;
  const request = (method: string, params: object) => {
    const request = JSON.stringify({ id: ++calls, method, params });
    const { id, nonce } = (up[0] as any).mine;
    return { request, signature: sign('request', id, [nonce, 'of-the-daemon', request]) };
  };
  const call = async (method: string, params: object) => {
    up[0].send(JSON.stringify(request(method, params)));
    const id = calls;
    await until(() => seen.some(message => message.id === id));
    return seen.find(message => message.id === id)!;
  };
  return {
    seen, up, stop, port: server.port!,
    link: { id: 'profile-1', url, key: KEY } as DaemonLink,
    request, call,
    open: (address: string, options: Partial<OpenOptions> = {}) => call('open', { url: address, ...options }),
  };
}

async function until(isTrue: () => boolean, ms = 4_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) {
    if (isTrue())
      return;
  }
  throw new Error('Timed out: ' + isTrue);
}

async function startLinks(open: Opens = async () => ({}), inTheWay: (sessions: string[]) => string | undefined = () => undefined): Promise<DaemonLinks> {
  const { DaemonLinks } = await import('../../packages/extension/src/daemonLink');
  const links = new DaemonLinks(open, inTheWay);
  cleanups.push(() => links.clear());
  return links;
}

test('the daemon opens a session, and hears it when that fails', async () => {
  const browser = new FakeChrome(); const daemon = startDaemon(); const opened: string[] = [];
  const links = await startLinks(async (connectUrl, { firstWindow, again }) => {
    opened.push(connectUrl);
    if (connectUrl.includes('fails'))
      throw new Error('No tab');
    return again ? { noTabs: true } : { windowless: !firstWindow && connectUrl.includes('windowless') };
  });
  expect(browser.alarms.size).toBe(0);
  await links.add(daemon.link);
  await until(() => !!daemon.up.length);
  expect(daemon.seen[0].params).toMatchObject({ id: 'profile-1', version: '0.2.6' });
  // The key stays with the two.
  expect(JSON.stringify(daemon.seen)).not.toContain(KEY);
  expect(await daemon.open('connect.html?1')).toMatchObject({ result: {} });
  expect(await daemon.open('connect.html?fails')).toMatchObject({ error: 'No tab' });
  expect(opened).toEqual(['connect.html?1', 'connect.html?fails']);
  expect(await daemon.open('connect.html?windowless')).toMatchObject({ result: { windowless: true } });
  expect(await daemon.open('connect.html?windowless', { firstWindow: true })).toMatchObject({ result: { windowless: false } });
  expect(await daemon.open('connect.html?windowless', { again: true })).toMatchObject({ result: { noTabs: true } });
  // Nothing says more about where an extension runs than what it writes to its storage.
  expect(await daemon.call('prove', { proof: 'a number' })).toMatchObject({ result: {} });
  expect(browser.stored.rechProof).toBe('a number');
  expect(await daemon.call('something else', {})).toMatchObject({ error: 'Unknown method: something else' });
  // Each session offers the link again. One connection is enough.
  await links.add(daemon.link);
  await Bun.sleep(50);
  expect(daemon.up).toHaveLength(1);
  expect(browser.alarms.get('rechLinks')).toEqual({ periodInMinutes: 0.125 });
});

test('it reloads for the version in its folder, once, and not while something is in the way', async () => {
  const browser = new FakeChrome(); const daemon = startDaemon(); let problem: string | undefined = 'A session is just starting';
  const comeBack: string[][] = [];
  const links = await startLinks(undefined, sessions => {
    comeBack.push(sessions);
    return problem;
  });
  await links.add(daemon.link);
  await until(() => !!daemon.up.length);
  const reload = (version: string, sessions?: string[], until?: number) => daemon.call('reload', { version, sessions, until });
  expect(await reload('0.2.6')).toMatchObject({ error: 'Version 0.2.6 is running' });
  expect(await reload('0.2.7')).toMatchObject({ error: 'Version 0.2.6 is in the folder' });
  browser.inFolder = '0.2.7';
  expect(await reload('0.2.7')).toMatchObject({ error: 'A session is just starting' });
  problem = undefined;
  // The sessions don't wait for it any more.
  expect(await reload('0.2.7', [], Date.now() - 1)).toMatchObject({ error: 'It took too long' });
  // Chrome would not load it, and this one would be gone.
  const { userAgent } = navigator;
  const runIn = (value: string) => Object.defineProperty(navigator, 'userAgent', { value, configurable: true });
  cleanups.push(() => runIn(userAgent));
  runIn('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36');
  browser.chromeNeeded = '149';
  expect(await reload('0.2.7')).toMatchObject({ error: 'Version 0.2.7 needs Chrome 149' });
  browser.chromeNeeded = '148';
  expect(browser.reloads).toBe(0);
  expect(browser.stored.rechReloadedFor).toBeUndefined();
  expect(await reload('0.2.7', ['session-a'], Date.now() + 5_000)).toMatchObject({ result: {} });
  expect(comeBack).toEqual([[], ['session-a']]);
  await until(() => browser.reloads === 1);

  // If the old worker is back after that, another reload won't help either.
  daemon.up[0].close();
  await until(() => !daemon.up.length);
  browser.startWorker();
  const old = await startLinks();
  expect(await old.afterUpdate).toBe(false);
  await until(() => !!daemon.up.length);
  expect(await reload('0.2.7')).toMatchObject({ error: 'After a reload for 0.2.7, 0.2.6 was still running' });
  await old.clear();

  // The new one is ready for the next.
  browser.version = '0.2.7';
  browser.startWorker();
  expect(await (await startLinks()).afterUpdate).toBe(true);
  await until(() => !browser.stored.rechReloadedFor);
  browser.startWorker(); // Chrome had stopped it
  expect(await (await startLinks()).afterUpdate).toBe(false);
});

test('whoever listens at the address without the key can open nothing', async () => {
  new FakeChrome();
  const stranger = startDaemon({ key: 'another key' }); const opened: string[] = [];
  const links = await startLinks(async connectUrl => { opened.push(connectUrl); return {}; });
  await links.add(stranger.link);
  await until(() => stranger.seen.length > 1);
  expect(stranger.seen.every(message => message.method === 'hello')).toBe(true);
  expect(stranger.up).toHaveLength(0);
  expect(opened).toEqual([]);
});

test('whoever passes on the messages of the two can have nothing done, not even once more', async () => {
  new FakeChrome();
  const daemon = startDaemon(); const opened: string[] = [];
  const links = await startLinks(async connectUrl => { opened.push(connectUrl); return {}; });
  await links.add(daemon.link);
  await until(() => !!daemon.up.length);
  const real = daemon.request('open', { url: 'connect.html?real' });
  const say = async (message: object) => { daemon.up[0].send(JSON.stringify(message)); await Bun.sleep(50); };
  await say(real);
  await say(real);
  expect(opened).toEqual(['connect.html?real']);
  expect(daemon.up).toHaveLength(1);

  const { request, signature } = daemon.request('open', { url: 'connect.html?another' });
  for (const forged of [
    { id: 9, method: 'open', params: { url: 'connect.html?forged' } },
    { request: request.replace('another', 'forged'), signature },
    { request, signature: real.signature },
    { request },
  ]) {
    await until(() => !!daemon.up.length);
    await say(forged);
    expect(daemon.up).toHaveLength(0);
  }
  // What was said in an earlier connection is of no use in this one.
  await until(() => !!daemon.up.length);
  await say(real);
  expect(opened).toEqual(['connect.html?real']);
}, 20_000);

test('only an address on this computer is a link', async () => {
  const browser = new FakeChrome(); const links = await startLinks();
  for (const url of ['ws://192.168.1.2:80/link', 'ws://localhost.test:80/link', 'wss://127.0.0.1:80/link', 'ws://127.0.0.1:80/other', 'ws://127.0.0.1:80@evil.test/link'])
    await expect(links.add({ id: 'profile-1', key: KEY, url })).rejects.toThrow('Not a link');
  for (const link of [undefined, {}, { id: 'profile-1', url: 'ws://127.0.0.1:80/link', key: 'short' }])
    await expect(links.add(link)).rejects.toThrow('Not a link');
  expect(browser.stored).toEqual({});
});

test('it comes back after the daemon did, and after the worker did', async () => {
  const browser = new FakeChrome(); const daemon = startDaemon();
  const links = await startLinks();
  await links.add(daemon.link);
  await until(() => !!daemon.up.length);
  daemon.stop();
  await until(() => !!browser.stored.rechLinks[0].lostAt);
  const again = startDaemon({ port: daemon.port });
  await until(() => !!again.up.length);
  expect(browser.stored.rechLinks).toEqual([daemon.link]);

  // Chrome stops the worker: its connections go with it.
  again.stop();
  browser.startWorker();
  const later = startDaemon({ port: daemon.port });
  await startLinks();
  await until(() => !!later.up.length);
  expect(await later.open('connect.html')).toMatchObject({ result: {} });
});

test('an alarm tries again when the daemon has been away for longer', async () => {
  const browser = new FakeChrome(); const daemon = startDaemon();
  daemon.stop();
  browser.stored.rechLinks = [{ ...daemon.link, lostAt: Date.now() - 60 * 60_000 }];
  await startLinks();
  await until(() => browser.alarms.get('rechLinks')?.periodInMinutes === 5);
  const again = startDaemon({ port: daemon.port });
  browser.fireAlarm();
  await until(() => !!again.up.length);
  expect(browser.alarms.get('rechLinks')).toEqual({ periodInMinutes: 0.125 });
});

test('a link that has to make room for another ends, and none is left after a new token', async () => {
  const browser = new FakeChrome(); const links = await startLinks();
  const daemons = [1, 2, 3, 4, 5].map(n => { const daemon = startDaemon(); return { ...daemon, link: { ...daemon.link, id: `profile-${n}` } }; });
  for (const daemon of daemons) {
    await links.add(daemon.link);
    await until(() => !!daemon.up.length);
  }
  await until(() => !daemons[0].up.length);
  expect(browser.stored.rechLinks.map((link: DaemonLink) => link.id)).toEqual(['profile-5', 'profile-4', 'profile-3', 'profile-2']);
  await links.clear();
  await until(() => daemons.every(daemon => !daemon.up.length));
});

test('it forgets a link that the daemon no longer knows, and all of them with a new token', async () => {
  const browser = new FakeChrome(); const refusing = startDaemon({ refuse: 4401 }); const daemon = startDaemon();
  const links = await startLinks();
  await links.add(refusing.link);
  await until(() => browser.stored.rechLinks.length === 0);
  expect(browser.alarms.size).toBe(0);

  await links.add(daemon.link);
  await until(() => !!daemon.up.length);
  await links.clear();
  await until(() => !daemon.up.length);
  expect(browser.stored.rechLinks).toEqual([]);
  await Bun.sleep(700);
  expect(daemon.up).toHaveLength(0);
});

test('with a link, the extension has a page that keeps its priority, and only one', async () => {
  const browser = new FakeChrome(); const daemon = startDaemon();
  const pages: string[] = [];
  let isRefused = true;
  const offscreen = {
    hasDocument: async () => !!pages.length,
    createDocument: async ({ url }: { url: string }) => {
      if (isRefused)
        throw new Error('Not now');
      pages.push(url);
    },
  };
  (globalThis as any).chrome.offscreen = offscreen;
  const links = await startLinks(async () => ({}));
  expect(pages).toEqual([]);
  await links.add(daemon.link);
  await until(() => !!daemon.up.length);
  // Without the page the link works all the same, and it is tried again with the next one.
  expect(await daemon.call('prove', { proof: 'a number' })).toMatchObject({ result: {} });
  expect(pages).toEqual([]);
  isRefused = false;
  const connections = daemon.seen.filter(({ method }) => method === 'hello').length;
  daemon.up[0].close();
  await until(() => daemon.seen.filter(({ method }) => method === 'hello').length > connections && !!pages.length);
  daemon.up.at(-1)!.close();
  await new Promise(f => setTimeout(f, 1_500));
  expect(pages).toEqual(['offscreen.html']);
  expect(browser.stored.rechLinks).toHaveLength(1);
}, 20_000);
