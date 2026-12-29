// Copyright (c) 2026 rechrome contributors.
// SPDX-License-Identifier: Apache-2.0

// How the relay gets a session opened: over the rech daemon's link to the extension, or by a start of Chrome. The
// daemon, the extension and Chrome are stand-ins.

import { afterAll, afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startIdleProgram } from './idleProgram';

const LINK = { id: 'id', url: 'ws://127.0.0.1:1/link', key: 'key' };
const runningChrome = startIdleProgram('chrome');
afterAll(() => runningChrome.stop());
const cleanups: (() => unknown)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach(cleanup => cleanup()));

type Answer = { opened?: boolean, closed?: boolean, windowless?: boolean, start?: boolean };
// `answers` is what the daemon says, one after the other. When a session is opened, the extension connects.
async function openSession(answers: (Answer | Promise<Answer>)[], { chromeRuns = true, openProfiles = [] as string[], preferences = {} } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'relay-link-'));
  const chrome = path.join(dir, 'chrome');
  const startsFile = path.join(dir, 'starts');
  writeFileSync(chrome, `#!/bin/sh\necho "$@" >> '${startsFile}'\n`);
  chmodSync(chrome, 0o755);
  const folder = path.join(dir, 'user-data', 'Profile 1');
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'Preferences'), JSON.stringify(preferences));
  writeFileSync(path.join(dir, 'user-data', 'Local State'), JSON.stringify({ profile: { last_active_profiles: openProfiles } }));
  // How Chrome shows that it runs.
  if (chromeRuns)
    symlinkSync(`host-${runningChrome.pid}`, path.join(dir, 'user-data', 'SingletonLock'));

  const asked: { url: string, folder?: string, started?: boolean, firstWindow?: boolean, usersWindow?: boolean, authorization: string | null }[] = [];
  const toldExtension: any[] = [];
  const connectExtension = (relayUrl: string) => {
    const ws = new WebSocket(relayUrl);
    ws.onopen = () => ws.send(JSON.stringify({ method: 'extension.initialized', params: [{ version: '0.2.6' }] }));
    ws.onmessage = event => {
      const message = JSON.parse(String(event.data));
      toldExtension.push({ method: message.method, params: message.params });
      ws.send(JSON.stringify({ id: message.id, result: {} }));
    };
    cleanups.push(() => ws.close());
  };
  const daemon = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: async request => {
      asked.push({ ...await request.json(), authorization: request.headers.get('authorization') });
      const answer = await answers.shift() ?? {};
      if (answer.opened)
        connectExtension(new URL(asked[asked.length - 1].url).searchParams.get('mcpRelayUrl')!);
      return Response.json(answer);
    },
  });
  const env: Record<string, string> = {
    PLAYWRIGHT_MCP_EXTENSION_LINK: JSON.stringify({ opener: `http://127.0.0.1:${daemon.port}/open`, ticket: 'ticket', link: LINK }),
    PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'profile-token',
    PLAYWRIGHT_MCP_USER_DATA_DIR: path.join(dir, 'user-data'),
    PLAYWRIGHT_MCP_PROFILE_DIRECTORY: 'Profile 1',
    PLAYWRIGHT_MCP_BRIDGE_LOG_DIR: path.join(dir, 'log'),
    PWMCP_TEST_CONNECTION_TIMEOUT: '10000',
    PWMCP_TEST_LINK_TIMEOUT: '3000',
  };
  const before = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);

  const { CDPRelayServer } = await import('../../packages/playwright-core/src/tools/mcp/cdpRelay');
  const server = http.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const relay = new CDPRelayServer(server, 'chrome', chrome);
  cleanups.push(() => {
    relay.stop();
    server.close();
    void daemon.stop(true);
    rmSync(dir, { recursive: true, force: true });
    before.forEach(([key, value]) => value === undefined ? delete process.env[key] : process.env[key] = value);
  });

  const starts = () => existsSync(startsFile) ? readFileSync(startsFile, 'utf8').trim().split('\n') : [];
  const connected = relay.establishExtensionConnection('test');
  connected.catch(() => {});
  return { connected, folder, asked, toldExtension, connectExtension, starts, stopDaemon: () => daemon.stop(true) };
}

async function until<T>(get: () => T | undefined): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const value = get();
    if (value)
      return value;
    await Bun.sleep(50);
  }
  throw new Error('timed out');
}

const connectPage = (starts: string[]) => starts.map(args => args.split(' ').find(arg => arg.startsWith('chrome-extension://'))).find(Boolean);

test('over the link, a session opens without a start of Chrome', async () => {
  const session = await openSession([{ opened: true }]);
  await session.connected;
  expect(session.starts()).toEqual([]);
  expect(session.asked).toHaveLength(1);
  expect(session.asked[0]).toEqual({ url: expect.stringContaining('/connect.html?'), folder: session.folder, authorization: 'Bearer ticket' });
  expect(session.asked[0].url).not.toContain('profile-token');
  // The extension hears where the daemon is with every session: it may have moved.
  await until(() => session.toldExtension.length);
  expect(session.toldExtension).toEqual([{ method: 'rechrome.link', params: [LINK] }]);
}, 60_000);

test('a profile that is not open is loaded without a window, and the daemon asked again', async () => {
  const session = await openSession([{ opened: false, closed: true }, { opened: true }]);
  await session.connected;
  await until(() => session.starts().length);
  expect(session.starts()).toEqual([expect.stringMatching(/^--user-data-dir=\S+ --profile-directory=Profile 1 --no-startup-window$/)]);
  expect(session.asked.map(({ started, firstWindow }) => [started, firstWindow])).toEqual([[undefined, undefined], [true, undefined]]);
}, 60_000);

test('a loaded profile without a window: the extension opens the first one', async () => {
  const session = await openSession([{ closed: true }, { windowless: true }, { opened: true }]);
  await session.connected;
  expect(session.asked.map(({ started, firstWindow }) => [started, firstWindow])).toEqual([[undefined, undefined], [true, undefined], [undefined, true]]);
  await until(() => session.starts().length);
  expect(connectPage(session.starts())).toBeUndefined();
}, 60_000);

test('when a first window of the extension would cost the user their tabs, the connect page starts Chrome', async () => {
  const preferences = { pinned_tabs: [{ url: 'https://pinned.test/' }] };
  for (const [answers, openProfiles] of [
    [[{ closed: true }], []],
    [[{ windowless: true }], []],
    // It was open a moment ago, and Chrome's files still say so.
    [[{ closed: true }, { windowless: true }], ['Profile 1']],
  ] as [Answer[], string[]][]) {
    const asks = answers.length;
    const session = await openSession(answers, { openProfiles, preferences });
    const page = await until(() => connectPage(session.starts()));
    await until(() => session.starts().length >= asks);
    expect(session.starts()).toHaveLength(asks);
    expect(session.asked).toHaveLength(asks);
    session.connectExtension(new URL(page).searchParams.get('mcpRelayUrl')!);
    await session.connected;
    cleanups.splice(0).reverse().forEach(cleanup => cleanup());
  }
}, 60_000);

test('after a crash, Chrome opens the user\'s own window first: it offers to restore the tabs there', async () => {
  const preferences = { profile: { exit_type: 'Crashed' } };
  for (const [answers, openProfiles, chromeRuns, starts] of [
    // With several profiles, Chrome only asks who is using it. They are loaded, but have no window.
    [[{ windowless: true }, { windowless: true, start: true }, { opened: true }], ['Profile 1'], true, ['']],
    // It takes a moment to open.
    [[{ windowless: true }, { windowless: true, start: true }, { windowless: true }, { opened: true }], ['Profile 1'], true, ['']],
    // The extension wasn't back yet.
    [[{ closed: true }, { windowless: true }, { windowless: true, start: true }, { opened: true }], ['Profile 1'], true, ['--no-startup-window', '']],
    // This one isn't loaded yet, or Chrome doesn't run.
    [[{ closed: true }, { closed: true, start: true }, { opened: true }], [], true, ['']],
    [[{ closed: true }, { closed: true, start: true }, { opened: true }], ['Profile 1'], false, ['']],
    // Another session has started Chrome for that window already, and it is there by now or takes a moment.
    [[{ windowless: true }, { opened: true, start: false }], ['Profile 1'], true, []],
    [[{ closed: true }, { closed: true, start: false }, { windowless: true }, { opened: true }], [], true, []],
  ] as [Answer[], string[], boolean, string[]][]) {
    const asks = answers.length;
    const session = await openSession(answers, { openProfiles, preferences, chromeRuns });
    await session.connected;
    await until(() => session.starts().length >= starts.length);
    expect(session.starts().map(args => args.replace(/^--user-data-dir=\S+ --profile-directory=Profile 1 ?/, '')).sort()).toEqual([...starts].sort());
    expect(session.asked).toHaveLength(asks);
    expect(session.asked.some(({ firstWindow }) => firstWindow)).toBe(false);
    expect(session.asked.filter(({ usersWindow }) => usersWindow)).toHaveLength(1);
    cleanups.splice(0).reverse().forEach(cleanup => cleanup());
  }
}, 60_000);

test('after a crash, the connect page opens when Chrome opens no window or the extension does not come back', async () => {
  for (const [answers, openProfiles, starts] of [
    [[{ windowless: true }, { windowless: true, start: true }, ...Array(50).fill({ windowless: true })], [], ['']],
    [[{ windowless: true }, { windowless: true, start: true }, {}], [], ['']],
    [[{ closed: true }, { closed: true, start: true }, {}], [], ['']],
    // The user's window comes first, even if the extension doesn't. Else the offer would be in the window of this page, and
    // go with the session.
    [[{ closed: true }, {}, { start: true }, {}], ['Profile 1'], ['--no-startup-window', '']],
    [[{ closed: true }, {}, { start: false }, {}], ['Profile 1'], ['--no-startup-window']],
  ] as [Answer[], string[], string[]][]) {
    const session = await openSession(answers, { openProfiles, preferences: { profile: { exit_type: 'Crashed' } } });
    const page = await until(() => connectPage(session.starts()));
    await until(() => session.starts().length > starts.length);
    // Each is a process of its own, and may say so later than the next one.
    expect(session.starts().map(args => args.replace(/^--user-data-dir=\S+ --profile-directory=Profile 1 ?/, '').replace(/^chrome-extension:.*/, 'connect page')).sort())
        .toEqual([...starts, 'connect page'].sort());
    session.connectExtension(new URL(page).searchParams.get('mcpRelayUrl')!);
    await session.connected;
    cleanups.splice(0).reverse().forEach(cleanup => cleanup());
  }
}, 60_000);

// On macOS, Chrome runs without a window as well.
test.skipIf(process.platform === 'darwin')('when Chrome does not run, the connect page starts it', async () => {
  const session = await openSession([{ closed: true }], { chromeRuns: false });
  const page = await until(() => connectPage(session.starts()));
  expect(session.starts()).toHaveLength(1);
  session.connectExtension(new URL(page).searchParams.get('mcpRelayUrl')!);
  await session.connected;
}, 60_000);

test('without a link the connect page opens, at once or when loading the profile did not help', async () => {
  for (const [answers, asks] of [[[{ opened: false }], 1], [[{ closed: true }, { closed: false }], 2]] as const) {
    const session = await openSession([...answers]);
    const page = await until(() => connectPage(session.starts()));
    expect(new URL(page).searchParams.get('token')).toBe('profile-token');
    // The first start is a process of its own and may say so later than the second.
    await until(() => session.starts().length >= asks);
    expect(session.starts()).toHaveLength(asks);
    expect(session.asked).toHaveLength(asks);
    session.connectExtension(new URL(page).searchParams.get('mcpRelayUrl')!);
    await session.connected;
    cleanups.splice(0).reverse().forEach(cleanup => cleanup());
  }
}, 60_000);

test('a daemon that does not answer does not keep a session from opening', async () => {
  const session = await openSession([Bun.sleep(2_000).then(() => ({ closed: true })), new Promise<never>(() => {})]);
  const startedAt = Date.now();
  const page = await until(() => connectPage(session.starts()));
  // One time limit for all that is asked, here 3 s, so that enough is left for the connect page.
  expect(Date.now() - startedAt).toBeLessThan(4_500);
  session.connectExtension(new URL(page).searchParams.get('mcpRelayUrl')!);
  await session.connected;
}, 60_000);

test('a daemon that is gone does not keep a session from opening', async () => {
  const session = await openSession([]);
  await session.stopDaemon();
  const page = await until(() => connectPage(session.starts()));
  session.connectExtension(new URL(page).searchParams.get('mcpRelayUrl')!);
  await session.connected;
}, 60_000);

test('a web page can not connect to the relay, even if it knows the address', async () => {
  const { CDPRelayServer } = await import('../../packages/playwright-core/src/tools/mcp/cdpRelay');
  const server = http.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => server.close());
  const relay = new CDPRelayServer(server, 'chrome');
  cleanups.push(() => relay.stop());
  const { port, pathname } = new URL(relay.extensionEndpoint());
  const connect = (headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: pathname, headers: {
      'connection': 'Upgrade', 'upgrade': 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers,
    } });
    request.on('response', response => resolve(response.statusCode!));
    request.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve(response.statusCode!);
    });
    request.on('error', reject);
  });
  expect(await connect({ origin: 'https://example.com' })).toBe(401);
  expect(await connect({ origin: 'null' })).toBe(401);
  expect(await connect({ host: `example.com:${port}` })).toBe(401);
  expect(await connect({ origin: 'chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm' })).toBe(101);
});
