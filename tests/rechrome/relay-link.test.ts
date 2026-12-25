// Copyright (c) 2026 rechrome contributors.
// SPDX-License-Identifier: Apache-2.0

// How the relay gets a session opened: over the rech daemon's link to the extension, or by a start of Chrome. The
// daemon, the extension and Chrome are stand-ins.

import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

const LINK = { id: 'id', url: 'ws://127.0.0.1:1/link', key: 'key' };
const cleanups: (() => unknown)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach(cleanup => cleanup()));

// `answers` is what the daemon says, one after the other. When a session is opened, the extension connects.
async function openSession(answers: { opened?: boolean, closed?: boolean }[], { chromeRuns = true } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'relay-link-'));
  const chrome = path.join(dir, 'chrome');
  const startsFile = path.join(dir, 'starts');
  writeFileSync(chrome, `#!/bin/sh\necho "$@" >> '${startsFile}'\n`);
  chmodSync(chrome, 0o755);
  // How Chrome shows that it runs.
  mkdirSync(path.join(dir, 'user-data'));
  if (chromeRuns)
    symlinkSync(`host-${process.pid}`, path.join(dir, 'user-data', 'SingletonLock'));

  const asked: { url: string, started: boolean, authorization: string | null }[] = [];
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
      const answer = answers.shift() ?? {};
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
  return { connected, asked, toldExtension, connectExtension, starts, stopDaemon: () => daemon.stop(true) };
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
  expect(session.asked[0]).toMatchObject({ started: false, authorization: 'Bearer ticket' });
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
  expect(session.asked.map(({ started }) => started)).toEqual([false, true]);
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
    expect(session.starts()).toHaveLength(asks);
    expect(session.asked).toHaveLength(asks);
    session.connectExtension(new URL(page).searchParams.get('mcpRelayUrl')!);
    await session.connected;
    cleanups.splice(0).reverse().forEach(cleanup => cleanup());
  }
}, 60_000);

test('a daemon that is gone does not keep a session from opening', async () => {
  const session = await openSession([]);
  await session.stopDaemon();
  const page = await until(() => connectPage(session.starts()));
  session.connectExtension(new URL(page).searchParams.get('mcpRelayUrl')!);
  await session.connected;
}, 60_000);
