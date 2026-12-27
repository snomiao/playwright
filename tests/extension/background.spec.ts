/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// rechrome #186: a session that a program opened leaves alone what the user looks at.

import fs from 'fs';
import net from 'net';
import path from 'path';
import { test, expect, clickAllowAndSelect, extensionId } from './extension-fixtures';

import type { BrowserWithExtension, CliResult } from './extension-fixtures';

test.skip(({ protocolVersion }) => protocolVersion === 1, 'rech uses protocol v2');
test.describe.configure({ timeout: 180_000 });

type Cli = (args: string[], options?: { env?: Record<string, string> }) => Promise<CliResult>;

// Runs the CLI as rech does, in a Chrome where the user has a page of theirs in front.
async function start(browserWithExtension: BrowserWithExtension, cli: Cli, usersUrl: string, { background = true } = {}) {
  const browserContext = await browserWithExtension.launch();
  const usersPage = await browserContext.newPage();
  await usersPage.goto(`chrome-extension://${extensionId}/status.html`);
  const token = (await usersPage.locator('.auth-token-code').textContent())!.split('=')[1];
  await usersPage.goto(usersUrl);

  // Looks at Chrome from a window of its own, without the extension's worker: a test may stop that one. The window
  // never was in front, so that Chrome opens new tabs in the user's.
  const opened = browserContext.waitForEvent('page');
  await browserContext.serviceWorkers()[0].evaluate(url => (globalThis as any).chrome.windows.create({ url, focused: false }), `chrome-extension://${extensionId}/manifest.json`);
  const observer = await opened;
  await observer.waitForLoadState();
  await observer.evaluate(async usersUrl => {
    const { chrome } = window as any;
    (window as any).cameToFront = [];
    chrome.tabs.onActivated.addListener(({ tabId }: { tabId: number }) => (window as any).cameToFront.push(tabId));
    const [{ windowId }] = await chrome.tabs.query({ url: usersUrl });
    // One that was opened later, but behind the user's: not the tab they were in.
    await chrome.tabs.create({ url: 'about:blank', active: false, windowId });
  }, usersUrl);

  const env = {
    PWTEST_EXTENSION_USER_DATA_DIR: browserWithExtension.userDataDir,
    PLAYWRIGHT_MCP_EXTENSION: '1',
    PLAYWRIGHT_MCP_EXTENSION_TOKEN: token,
    PLAYWRIGHT_MCP_EXTENSION_SESSION: JSON.stringify({ session: 'test-session', graceMs: 60_000, policy: 'all', ...(background ? { background } : {}) }),
    ...(background ? { PLAYWRIGHT_MCP_BACKGROUND: '1' } : {}),
  };
  const rech = async (args: string[], more: Record<string, string> = {}) => {
    const result = await cli(args, { env: { ...env, ...more } });
    expect(result.error, `rech ${args.join(' ')}`).toBe('');
    return result.output;
  };
  // What the rech daemon asks the session's process for.
  const focus = async (index?: number) => {
    const files = (await fs.promises.readdir(test.info().outputPath('daemon'), { recursive: true })).filter(file => file.endsWith('.session'));
    const { socketPath } = JSON.parse(await fs.promises.readFile(path.join(test.info().outputPath('daemon'), files[0]), 'utf8'));
    const socket = net.createConnection(socketPath);
    socket.write(JSON.stringify({ id: 1, method: 'focus', params: { index } }) + '\n');
    const answer = await new Promise<Buffer>((resolve, reject) => socket.once('data', resolve).once('error', reject));
    socket.destroy();
    return JSON.parse(String(answer));
  };

  const paths = (urls: string[]) => urls.map(url => url.replace(/^http:\/\/[^/]+/, '').replace(/^chrome-extension:\/\/[^/]+\/manifest.json$/, 'observer').replace(/^chrome-extension:\/\/[^/]+\/(\w+)\.html.*/, '$1'));
  return {
    browserContext, observer, rech, focus,
    // The tab in front of each window, the window opened first at the start.
    front: async () => paths(await observer.evaluate(async () => {
      const windows = await (window as any).chrome.windows.getAll({ populate: true });
      return windows.sort((a: any, b: any) => a.id - b.id).map((other: any) => other.tabs.find((tab: any) => tab.active).url);
    })),
    // The tabs that came to the front since the last call, if only for a moment.
    cameToFront: async () => paths(await observer.evaluate(async () => {
      const tabIds: number[] = (window as any).cameToFront.splice(0);
      return await Promise.all(tabIds.map(async tabId => (await (window as any).chrome.tabs.get(tabId)).url));
    })),
  };
}

test('a session in the background leaves the tab in front alone', async ({ browserWithExtension, cli, server }) => {
  server.setContent('/a', '<title>A</title><button onclick="document.title = document.visibilityState">press</button>', 'text/html');
  const { rech, front, cameToFront, focus, observer } = await start(browserWithExtension, cli, server.PREFIX + '/users-own');
  await rech(['open', server.PREFIX + '/a']);
  expect(await front()).toEqual(['/users-own', 'observer']);
  // For the priority of the extension's process.
  expect(await observer.evaluate(async () => (await (window as any).chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).map((page: any) => new URL(page.documentUrl).pathname))).toEqual(['/offscreen.html']);

  // From here on nothing comes up, not for a moment either.
  await cameToFront();
  await rech(['tab-new', server.PREFIX + '/b']);
  await rech(['tab-select', '0']);
  await rech(['run-code', 'async page => { await page.bringToFront(); }']);
  expect(await rech(['screenshot'])).toContain('.png');
  // The page doesn't notice: it draws, and takes clicks, as if it were in front.
  await rech(['click', 'button']);
  expect(await rech(['eval', '() => new Promise(f => requestAnimationFrame(() => f(document.title)))'])).toContain('visible');
  await rech(['goto', server.PREFIX + '/c']);
  expect(await cameToFront()).toEqual([]);
  expect(await front()).toEqual(['/users-own', 'observer']);

  // Only the one who asks for it gets a tab in front.
  expect(await focus()).toEqual({ id: 1, result: { index: 0, url: server.PREFIX + '/c' } });
  expect(await front()).toEqual(['/c', 'observer']);
  expect(await focus(1)).toEqual({ id: 1, result: { index: 1, url: server.PREFIX + '/b' } });
  expect(await front()).toEqual(['/b', 'observer']);
  expect((await focus(7)).error).toContain('7');
  await rech(['tab-select', '0']);
  expect(await front()).toEqual(['/b', 'observer']);
});

test('the connect page goes behind at once, whether it gets anywhere or not', async ({ browserWithExtension, cli, server }) => {
  const { browserContext, rech, front, cameToFront } = await start(browserWithExtension, cli, server.PREFIX + '/users-own');
  const asked = browserContext.waitForEvent('page', page => page.url().includes('/connect.html'));
  const opening = rech(['open', server.PREFIX + '/a'], { PLAYWRIGHT_MCP_EXTENSION_TOKEN: 'wrong', PWMCP_TEST_CONNECTION_TIMEOUT: '15000' }).catch(error => error);
  const page = await asked;
  await expect.poll(front).toEqual(['/users-own', 'observer']);
  expect(await cameToFront()).toEqual(['connect', '/users-own']);
  await expect(page.getByText('Invalid token provided.')).toBeVisible();
  // The user goes there to see what it says, and stays.
  await page.bringToFront();
  expect(await front()).toEqual(['connect', 'observer']);
  expect(String(await opening)).toContain('Extension connection timeout');
});

test('what a page of the session opens stays in the background too, unless the user watches that page', async ({ browserWithExtension, cli, server }) => {
  server.setContent('/a', '<a href="/linked" target=_blank>link</a>', 'text/html');
  const { rech, front, focus } = await start(browserWithExtension, cli, server.PREFIX + '/users-own');
  await rech(['open', server.PREFIX + '/a']);
  await rech(['click', 'a']);
  await expect.poll(async () => await rech(['tab-list'])).toContain('/linked');
  await expect.poll(front).toEqual(['/users-own', 'observer']);
  await rech(['eval', `() => { window.open('/opened'); }`]);
  await expect.poll(async () => await rech(['tab-list'])).toContain('/opened');
  await expect.poll(front).toEqual(['/users-own', 'observer']);

  await focus(0);
  await rech(['click', 'a']);
  await new Promise(f => setTimeout(f, 1_000));
  expect(await front()).toEqual(['/linked', 'observer']);
});

test('with several windows, none of them shows another tab', async ({ browserWithExtension, cli, server }) => {
  const { browserContext, observer, rech, front } = await start(browserWithExtension, cli, server.PREFIX + '/users-own');
  await rech(['open', server.PREFIX + '/a']);
  const opened = browserContext.waitForEvent('page');
  await observer.evaluate(url => (window as any).chrome.windows.create({ url, focused: true }), server.PREFIX + '/other-window');
  await (await opened).waitForURL('**/other-window');
  await rech(['tab-new', server.PREFIX + '/b']);
  await rech(['close']);
  expect(await front()).toEqual(['/users-own', 'observer', '/other-window']);
});

test('a worker that was asleep when the session opened knows the user\'s tab', async ({ browserWithExtension, cli, server }) => {
  const { browserContext, rech, front } = await start(browserWithExtension, cli, server.PREFIX + '/users-own');
  const cdp = await browserContext.browser()!.newBrowserCDPSession();
  const worker = async () => (await cdp.send('Target.getTargets')).targetInfos.find(target => target.type === 'service_worker')?.targetId;
  const stopped = await worker();
  await cdp.send('Target.closeTarget', { targetId: stopped! });
  await expect.poll(worker).not.toBe(stopped);
  await rech(['open', server.PREFIX + '/a']);
  expect(await front()).toEqual(['/users-own', 'observer']);
});

test('who picks the tab in the connect page sees it, and a session in the foreground comes up as ever', async ({ browserWithExtension, cli, server }) => {
  const { browserContext, rech, front } = await start(browserWithExtension, cli, server.PREFIX + '/users-own');
  const asked = browserContext.waitForEvent('page', page => page.url().includes('/connect.html'));
  const opening = rech(['open', server.PREFIX + '/a'], { PLAYWRIGHT_MCP_EXTENSION_TOKEN: '' });
  await (await asked).waitForLoadState();
  expect(await front()).toEqual(['connect', 'observer']);
  await clickAllowAndSelect(await asked, 'Welcome');
  await opening;
  expect(await front()).toEqual(['/a', 'observer']);
  await rech(['close']);

  const foreground = { PLAYWRIGHT_MCP_EXTENSION_SESSION: JSON.stringify({ session: 'test-session', graceMs: 60_000, policy: 'all' }), PLAYWRIGHT_MCP_BACKGROUND: '' };
  await rech(['open', server.PREFIX + '/b'], foreground);
  expect(await front()).toEqual(['/b', 'observer']);
  await rech(['tab-new', server.PREFIX + '/c'], foreground);
  expect(await front()).toEqual(['/c', 'observer']);
  await rech(['tab-select', '0'], foreground);
  expect(await front()).toEqual(['/b', 'observer']);
});
