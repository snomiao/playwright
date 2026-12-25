/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// rechrome #184: which tabs rech opened, and what becomes of them once their session is gone.

import { test, expect, extensionId } from './extension-fixtures';

import type { BrowserContext } from 'playwright';
import type { BrowserWithExtension, CliResult } from './extension-fixtures';

test.skip(({ protocolVersion }) => protocolVersion === 1, 'rech uses protocol v2');
test.describe.configure({ timeout: 180_000 });

type Rech = (args: string[]) => Promise<CliResult>;

// Runs the CLI as rech does: with a token, and with the session's id for the extension.
async function startRech(browserWithExtension: BrowserWithExtension, cli: (args: string[], options?: { env?: Record<string, string> }) => Promise<CliResult>, graceMs: number): Promise<{ browserContext: BrowserContext, rech: Rech }> {
  const browserContext = await browserWithExtension.launch();
  const page = await browserContext.newPage();
  await page.goto(`chrome-extension://${extensionId}/status.html`);
  const token = (await page.locator('.auth-token-code').textContent())!.split('=')[1];
  await page.close();
  const env = {
    PWTEST_EXTENSION_USER_DATA_DIR: browserWithExtension.userDataDir,
    PLAYWRIGHT_MCP_EXTENSION: '1',
    PLAYWRIGHT_MCP_EXTENSION_TOKEN: token,
    PLAYWRIGHT_MCP_EXTENSION_SESSION: JSON.stringify({ session: 'test-session', graceMs, policy: 'all' }),
  };
  const rech = async (args: string[]) => {
    const result = await cli(args, { env });
    expect(result.error, `rech ${args.join(' ')}`).toBe('');
    return result;
  };
  return { browserContext, rech };
}

async function openAndKill(rech: Rech, url: string) {
  const { output } = await rech(['open', url]);
  process.kill(Number(output.match(/opened with pid (\d+)/)![1]), 'SIGKILL');
}

const paths = (browserContext: BrowserContext) => browserContext.pages().map(page => page.url().replace(/^http:\/\/[^/]+/, '')).filter(url => url.startsWith('/')).sort();

test('the tabs of a lost session close, and those of the user stay', async ({ browserWithExtension, cli, server }) => {
  server.setContent('/a', '<title>A</title><a href="/by-user" target=_blank>link</a>', 'text/html');
  const { browserContext, rech } = await startRech(browserWithExtension, cli, 2_000);
  const usersPage = await browserContext.newPage();
  await usersPage.goto(server.PREFIX + '/users-own');

  const { output } = await rech(['open', server.PREFIX + '/a']);
  await rech(['tab-new', server.PREFIX + '/b']);
  await rech(['tab-select', '0']);
  await rech(['eval', `() => { window.open('/by-session'); }`]);
  await expect.poll(() => paths(browserContext)).toEqual(['/a', '/b', '/by-session', '/users-own']);

  // Long after the last command, a click in the session's page is the user's.
  await new Promise(f => setTimeout(f, 7_000));
  await browserContext.pages().find(page => page.url().endsWith('/a'))!.getByText('link').click();
  await expect.poll(() => paths(browserContext)).toEqual(['/a', '/b', '/by-session', '/by-user', '/users-own']);

  process.kill(Number(output.match(/opened with pid (\d+)/)![1]), 'SIGKILL');
  await usersPage.bringToFront();
  await expect.poll(() => paths(browserContext), { timeout: 20_000 }).toEqual(['/by-user', '/users-own']);
});

test('a lost session that opens again has its tab back', async ({ browserWithExtension, cli, server }) => {
  const { browserContext, rech } = await startRech(browserWithExtension, cli, 6_000);
  await openAndKill(rech, server.PREFIX + '/a');
  const page = browserContext.pages().find(page => page.url().endsWith('/a'));

  const { output } = await rech(['open']);
  expect(output).toContain(`- Page URL: ${server.PREFIX}/a`);
  await new Promise(f => setTimeout(f, 7_000));
  expect(paths(browserContext)).toEqual(['/a']);
  expect(browserContext.pages()).toContain(page);

  await rech(['close']);
});

test('a session runs scripts in the tab it has back, also when messages arrive all at once', async ({ browserWithExtension, cli, server }) => {
  server.setContent('/a', '<title>Page A</title>', 'text/html');
  const { browserContext, rech } = await startRech(browserWithExtension, cli, 20_000);
  await openAndKill(rech, server.PREFIX + '/a');
  // As a worker that gets little time does: it sends everything it has in one go.
  await browserContext.serviceWorkers()[0].evaluate(() => {
    const send = WebSocket.prototype.send;
    const waiting: (() => void)[] = [];
    WebSocket.prototype.send = function(this: WebSocket, data: any) {
      if (waiting.push(() => send.call(this, data)) === 1)
        setTimeout(() => waiting.splice(0).forEach(sendNow => sendNow()), 100);
    };
  });

  await rech(['open']);
  const { output } = await rech(['eval', '() => document.title']);
  expect(output).toContain('Page A');
  await rech(['close']);
});

test('the user keeps a waiting tab by typing in it', async ({ browserWithExtension, cli, server }) => {
  server.setContent('/a', '<title>A</title><input>', 'text/html');
  const { browserContext, rech } = await startRech(browserWithExtension, cli, 5_000);
  const usersPage = await browserContext.newPage();
  await openAndKill(rech, server.PREFIX + '/a');
  await new Promise(f => setTimeout(f, 1_500));
  await browserContext.pages().find(page => page.url().endsWith('/a'))!.locator('input').pressSequentially('mine');
  await usersPage.bringToFront();
  await new Promise(f => setTimeout(f, 7_000));
  expect(paths(browserContext)).toEqual(['/a']);
});

test('a worker started by a tab event leaves the user\'s green group alone', async ({ browserWithExtension }) => {
  const browserContext = await browserWithExtension.launch();
  const [worker] = browserContext.serviceWorkers();
  await worker.evaluate(async () => {
    const { chrome } = globalThis as any;
    const tab = await chrome.tabs.create({ url: 'about:blank' });
    await chrome.tabGroups.update(await chrome.tabs.group({ tabIds: [tab.id] }), { color: 'green', title: 'mine' });
  });
  const cdp = await browserContext.browser()!.newBrowserCDPSession();
  const { targetInfos } = await cdp.send('Target.getTargets');
  await cdp.send('Target.closeTarget', { targetId: targetInfos.find(target => target.type === 'service_worker')!.targetId });

  const page = await browserContext.newPage();
  await page.close();
  await new Promise(f => setTimeout(f, 1_000));
  // A page of the extension without a script, so that it does not start the worker itself.
  const extensionPage = await browserContext.newPage();
  await extensionPage.goto(`chrome-extension://${extensionId}/manifest.json`);
  expect(await extensionPage.evaluate(async () => (await (globalThis as any).chrome.tabGroups.query({})).map((group: any) => group.title))).toEqual(['mine']);
});
