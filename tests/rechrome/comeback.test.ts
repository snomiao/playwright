/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// A session's relay while the extension is reloaded. The daemon, the extension, Chrome, Playwright and the one who works with
// the session's pages are stand-ins.
import { afterAll, afterEach, expect, test } from 'bun:test';
import { createDecipheriv, createHmac } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ws from 'ws';
import { startIdleProgram } from './idleProgram';

const LINK = { id: 'profile-1', url: 'ws://127.0.0.1:1/link', key: 'k'.repeat(64) };
const runningChrome = startIdleProgram('chrome');
afterAll(() => runningChrome.stop());
const cleanups: (() => unknown)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach(cleanup => cleanup()));

type Answer = { opened?: boolean, noTabs?: boolean, busy?: boolean } | Response;

// As rech's daemon does it.
function openSealed(sealed: string): any {
  const data = Buffer.from(sealed, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', createHmac('sha256', LINK.key).update('rech-link-open').digest(), data.subarray(0, 12));
  decipher.setAAD(Buffer.from(LINK.id));
  decipher.setAuthTag(data.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString());
}

// `answer` is what the daemon says when the session wants to come back, by how often it has asked. If it says `opened`, the
// extension connects.
async function startSession({ answer = () => ({ opened: true }) as Answer | Promise<Answer>, session = { session: 'session-a', graceMs: 600_000 } as object, chromeRuns = true, hasLink = true, awayMs = 5_000 }: {
  answer?: (asked: number) => Answer | Promise<Answer>, session?: object, chromeRuns?: boolean, hasLink?: boolean, awayMs?: number
} = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'comeback-'));
  const chrome = path.join(dir, 'chrome');
  const startsFile = path.join(dir, 'starts');
  writeFileSync(chrome, `#!/bin/sh\necho "$@" >> '${startsFile}'\n`);
  chmodSync(chrome, 0o755);
  const folder = path.join(dir, 'user-data', 'Profile 1');
  mkdirSync(folder, { recursive: true });
  const lock = path.join(dir, 'user-data', 'SingletonLock');
  if (chromeRuns)
    symlinkSync(`host-${runningChrome.pid}`, lock);

  // In order: what the relay does, and what those hear who work with it.
  const log: string[] = [];
  const extension = {
    tabs: [1, 2],
    version: '0.2.8',
    // Undefined for one that doesn't know the question.
    tookBack: undefined as number | undefined,
    connections: [] as ws[],
    connect(relayUrl: string) {
      const socket = new ws(relayUrl);
      const send = (message: object) => socket.send(JSON.stringify(message));
      socket.on('error', () => {});
      socket.on('open', () => {
        for (const id of this.tabs)
          send({ method: 'chrome.tabs.onCreated', params: [{ id }] });
        send({ method: 'extension.initialized', params: [{ version: this.version, tookBack: this.tookBack }] });
      });
      socket.on('message', async data => {
        const { id, method, params } = JSON.parse(String(data));
        await this.onCommand(method, params);
        send({ id, result: params?.[1] === 'Target.getTargetInfo' ? { targetInfo: { targetId: `target-${params[0].tabId}`, type: 'page' } } : {} });
      });
      this.connections.push(socket);
    },
    onCommand: async (_method: string, _params: any[]): Promise<void> => {},
    send(method: string, ...params: any[]) {
      this.connections.at(-1)!.send(JSON.stringify({ method, params }));
    },
    // 1001 is what Chrome says when an extension is reloaded, 1006 is a connection that just breaks.
    leave(code = 1001, reason = '') {
      if (code === 1006)
        this.connections.at(-1)!.terminate();
      else
        this.connections.at(-1)!.close(code, reason);
    },
  };

  const asked: { url: URL, folder?: string, at: number }[] = [];
  const daemon = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: async request => {
      const authorization = request.headers.get('authorization')!;
      const body = await request.text();
      if (authorization === 'Bearer ticket') {
        extension.connect(new URL(JSON.parse(body).url).searchParams.get('mcpRelayUrl')!);
        return Response.json({ opened: true });
      }
      expect(authorization).toBe(`Link ${LINK.id}`);
      for (const secret of [LINK.key, 'mcpRelayUrl', 'session-a'])
        expect(body).not.toContain(secret);
      const { url, ...more } = openSealed(body);
      asked.push({ ...more, url: new URL(url) });
      log.push('asked');
      const answered = await answer(asked.length);
      if (answered instanceof Response)
        return answered;
      if (answered.opened) {
        extension.tookBack ??= extension.tabs.length;
        extension.connect(asked.at(-1)!.url.searchParams.get('mcpRelayUrl')!);
      }
      return Response.json(answered);
    },
  });
  const env: Record<string, string> = {
    PLAYWRIGHT_MCP_EXTENSION_LINK: JSON.stringify({ opener: `http://127.0.0.1:${daemon.port}/open`, ticket: 'ticket', link: hasLink ? LINK : undefined }),
    PLAYWRIGHT_MCP_EXTENSION_SESSION: JSON.stringify(session),
    PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'profile-token',
    PLAYWRIGHT_MCP_USER_DATA_DIR: path.join(dir, 'user-data'),
    PLAYWRIGHT_MCP_PROFILE_DIRECTORY: 'Profile 1',
    PLAYWRIGHT_MCP_BRIDGE_LOG_DIR: path.join(dir, 'log'),
    PWMCP_TEST_AWAY_TIMEOUT: String(awayMs),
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
  let timesBack = 0;
  relay.guest = {
    onAway: async () => { log.push('away'); },
    onBack: async targetIds => {
      log.push(`back: ${targetIds.sort()}`);
      ++timesBack;
    },
  };
  await relay.establishExtensionConnection('test');

  // Playwright.
  const playwright = new ws(relay.cdpEndpoint());
  const closed = new Promise<string>(resolve => playwright.on('close', (_code, reason) => resolve(String(reason))));
  playwright.on('message', data => {
    const { method, params } = JSON.parse(String(data));
    if (method === 'Target.attachedToTarget')
      log.push(`+${params.targetInfo.targetId}`);
    else if (method === 'Target.detachedFromTarget')
      log.push(`-${params.targetId}`);
    else if (method)
      log.push(`${method} ${JSON.stringify(params)}`);
    else
      log.push('answer');
  });
  await new Promise(resolve => playwright.on('open', resolve));
  playwright.send(JSON.stringify({ id: 1, method: 'Target.setAutoAttach', params: {} }));
  await until(() => log.includes('answer'));
  expect(log.splice(0)).toEqual(['+target-1', '+target-2', 'answer']);
  return {
    relay, extension, asked, log, closed, playwright, folder,
    // Until it has come back once more.
    leave: async (code?: number) => {
      const before = timesBack;
      extension.leave(code);
      await until(() => timesBack > before && !relay.isAway);
    },
    quitChrome: () => rmSync(lock),
    starts: () => existsSync(startsFile) ? readFileSync(startsFile, 'utf8').trim().split('\n') : [],
    phases: () => [...new Bun.Glob('*.jsonl').scanSync(path.join(dir, 'log'))].flatMap(file => readFileSync(path.join(dir, 'log', file), 'utf8').trim().split('\n')).map(line => JSON.parse(line)).map(({ phase, cause }) => cause ? `${phase}: ${cause}` : phase),
  };
}

async function until<T>(get: () => T | undefined, ms = 5_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(10)) {
    const value = get();
    if (value)
      return value;
  }
  throw new Error(`Timed out: ${get}`);
}

for (const code of [1001, 1006]) {
  test(`a session goes on with its tabs after a reload of the extension (code ${code})`, async () => {
    const session = await startSession();
    expect(session.relay.comesBack).toEqual({ link: 'profile-1', session: 'session-a', opener: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/open$/) });
    expect(session.relay.isAway).toBe(false);
    await session.leave(code);
    // The one who works with the pages hears of it while they still answer, and again when they are back.
    await until(() => session.log.length === 7);
    const inOrder = (...entries: string[]) => expect(session.log.filter(entry => entries.includes(entry))).toEqual(entries);
    inOrder('away', 'asked', 'back: target-1,target-2');
    inOrder('away', '-target-1', '-target-2', '+target-1', '+target-2');

    const [{ url, folder, at }] = session.asked;
    expect(folder).toBe(session.folder);
    expect(Math.abs(Date.now() - at)).toBeLessThan(10_000);
    expect(url.searchParams.get('token')).toBeNull();
    expect(JSON.parse(url.searchParams.get('rech')!)).toEqual({ session: 'session-a', graceMs: 600_000 });

    // It works as before.
    session.playwright.send(JSON.stringify({ id: 2, method: 'Target.getTargetInfo', params: {} }));
    await until(() => session.log.includes('answer'));
    expect(session.relay.end).toBeUndefined();
    expect(session.starts()).toEqual([]);
    expect(session.phases().slice(-3)).toEqual([`away: ${code === 1001 ? 'extension-gone' : 'relay-lost'}`, 'ws-accepted', 'back']);

    // And again.
    await session.leave(code);
    expect(session.relay.end).toBeUndefined();
  }, 30_000);
}

test('a session that began without the old tabs of its name asks for all that it has now', async () => {
  const session = await startSession({ session: { session: 'session-a', graceMs: 600_000, fresh: true } });
  await session.leave();
  expect(JSON.parse(session.asked[0].url.searchParams.get('rech')!)).toEqual({ session: 'session-a', graceMs: 600_000 });
}, 30_000);

test('a session asks until the extension is there', async () => {
  const session = await startSession({ answer: async asked => asked === 1 ? new Response('no', { status: 503 }) : { opened: asked > 3 } });
  await session.leave();
  expect(session.asked).toHaveLength(4);
  expect(session.relay.end).toBeUndefined();
}, 30_000);

test('an extension that goes away once more while it comes back is waited for again', async () => {
  for (const when of ['attach', 'onBack']) {
    const session = await startSession();
    const left = new Set<ws>();
    const leaveTwice = async () => {
      const connection = session.extension.connections.at(-1)!;
      if (left.size === 2 && !left.has(connection))
        return;
      left.add(connection);
      session.extension.leave();
      await Bun.sleep(100);
    };
    if (when === 'attach')
      session.extension.onCommand = async method => { await (method === 'chrome.debugger.attach' && leaveTwice()); };
    else
      session.relay.guest!.onBack = (onBack => async (...args) => { await leaveTwice(); await onBack(...args); })(session.relay.guest!.onBack);
    session.extension.leave();
    await until(() => session.asked.length === 3 && !session.relay.isAway);
    expect(left.size).toBe(2);
    expect(session.relay.end).toBeUndefined();
    expect(session.playwright.readyState).toBe(ws.OPEN);
    expect(session.relay.isAway).toBe(false);
    cleanups.splice(0).reverse().forEach(cleanup => cleanup());
  }
}, 30_000);

test('a session ends when none of its tabs is left, and when an older extension opens it a new one', async () => {
  for (const isOlder of [false, true]) {
    const session = await startSession({ answer: () => isOlder ? { opened: true } : { noTabs: true } });
    if (isOlder)
      session.extension.tookBack = 0;
    session.extension.leave();
    expect(await session.closed).toContain('its tabs were gone when the extension came back');
    expect(session.relay.end).toEqual({ cause: 'tab-closed', detail: 'its tabs were gone when the extension came back' });
    expect(session.relay.isAway).toBe(false);
    await session.relay.whenBack();
    expect(session.log.some(entry => entry.startsWith('back'))).toBe(false);
    expect(session.asked).toHaveLength(1);
    cleanups.splice(0).reverse().forEach(cleanup => cleanup());
  }
}, 30_000);

test('a session ends when the extension does not come back in time, and nobody starts Chrome for it', async () => {
  const session = await startSession({ answer: () => ({}), awayMs: 1_000 });
  const startedAt = Date.now();
  session.extension.leave();
  await session.closed;
  expect(Date.now() - startedAt).toBeGreaterThan(900);
  expect(Date.now() - startedAt).toBeLessThan(5_000);
  expect(session.relay.end?.cause).toBe('extension-gone');
  expect(session.asked.length).toBeGreaterThan(1);
  expect(session.starts()).toEqual([]);
  expect(session.phases().slice(-2)).toEqual(['away: extension-gone', 'closed: extension-gone']);
}, 30_000);

test('a daemon that never answers does not keep a session longer than that', async () => {
  const session = await startSession({ answer: () => new Promise(() => {}), awayMs: 1_000 });
  session.extension.leave();
  await session.closed;
  expect(session.asked).toHaveLength(1);
}, 30_000);

test('a session waits longer for an extension that is there and only slow, but not for ever', async () => {
  process.env.PWMCP_TEST_SLOW_TIMEOUT = '3000';
  cleanups.push(() => delete process.env.PWMCP_TEST_SLOW_TIMEOUT);
  let isBusy = true;
  const session = await startSession({ answer: () => isBusy ? { busy: true } : { opened: true }, awayMs: 500 });
  setTimeout(() => isBusy = false, 1_500);
  await session.leave();
  expect(session.relay.end).toBeUndefined();

  isBusy = true;
  const since = Date.now();
  session.extension.leave();
  await session.closed;
  expect(Date.now() - since).toBeGreaterThan(2_500);
}, 30_000);

test('a session does not wait for an extension that has ended it, nor for a Chrome that is gone', async () => {
  for (const [what, options, leave] of [
    ['its tab was closed', {}, (extension: any) => extension.leave(1000, 'All tabs closed')],
    ['Chrome quit', { chromeRuns: false }, (extension: any) => extension.leave(1006)],
    ['it has no name', { session: {} }, (extension: any) => extension.leave()],
    ['its tabs close at once', { session: { session: 'session-a', graceMs: 1_000 } }, (extension: any) => extension.leave()],
    ['there is no link', { hasLink: false }, (extension: any) => extension.leave()],
  ] as const) {
    const session = await startSession(options);
    expect([what, !!session.relay.comesBack]).toEqual([what, ['its tab was closed', 'Chrome quit'].includes(what)]);
    leave(session.extension);
    await session.closed;
    expect([what, session.relay.isAway, session.asked.length, !!session.relay.end]).toEqual([what, false, 0, true]);
    cleanups.splice(0).reverse().forEach(cleanup => cleanup());
  }
}, 30_000);

test('Chrome quits while a session waits for the extension', async () => {
  const session = await startSession({ answer: () => ({}) });
  session.extension.leave(1006);
  await until(() => session.asked.length);
  session.quitChrome();
  await session.closed;
  expect(session.relay.end?.cause).toBe('relay-lost');
}, 30_000);

test('a session that is closed while it waits asks no more', async () => {
  const session = await startSession({ answer: () => ({}) });
  session.extension.leave();
  await until(() => session.asked.length);
  session.relay.stop();
  await session.relay.whenBack();
  const { length } = session.asked;
  await Bun.sleep(700);
  expect(session.asked).toHaveLength(length);
}, 30_000);

test('a download holds up a reload, and fails with a reason if it comes anyway', async () => {
  const session = await startSession();
  expect(session.relay.isBusy).toBe(false);
  session.extension.send('rechrome.downloadStarted', { tabId: 1, guid: 'one', url: 'https://a.test/file', suggestedFilename: 'file' });
  await until(() => session.relay.isBusy);
  await session.leave();
  expect(session.relay.isBusy).toBe(false);
  expect(session.log.find(entry => entry.startsWith('Browser.downloadProgress'))).toMatch(/"canceled".*the extension was reloaded meanwhile/);
}, 30_000);

test('closing the tabs waits until the extension is there', async () => {
  let mayComeBack = () => {};
  const session = await startSession({ answer: async () => { await new Promise<void>(resolve => { mayComeBack = resolve; }); return { opened: true }; } });
  const heard: string[] = [];
  session.extension.onCommand = async method => void heard.push(method);
  session.extension.leave();
  await until(() => session.asked.length);
  const ending = session.relay.endTabs({ keep: false });
  await Bun.sleep(50);
  expect(heard).toEqual([]);
  mayComeBack();
  await ending;
  expect(heard.at(-1)).toBe('rechrome.endTabs');
  expect(session.relay.end).toBeUndefined();
}, 30_000);
