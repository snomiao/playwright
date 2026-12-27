/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// `rech setup` asks for the token in the address of the status page, and gets it after a click on Allow. The test plays setup.

import crypto from 'crypto';
import http from 'http';
import { test as base, expect, extensionId } from './extension-fixtures';

import type { AddressInfo } from 'net';
import type { BrowserContext, Page } from 'playwright';

const PROTOCOL = 'rech-setup-1';
const GONE = /This setup isn't waiting any more/;
const url = (path: string) => `chrome-extension://${extensionId}/${path}`;
const sha = (...lines: string[]) => crypto.createHash('sha256').update([PROTOCOL, ...lines].join('\n')).digest();

type Who = { setup: string; computer: string; profile: string };
type Setup = {
  who: Who;
  requests: { path: string; origin?: string; type?: string; body: string }[];
  /** The status it answers with, in place of the usual one. */
  refuse: { hello?: number; answer?: number };
  address(promised?: Partial<Who>): string;
  code(): string;
  token(): string;
  stop(): void;
};

const test = base.extend<{ startSetup: (names?: Partial<Who>) => Promise<Setup> }>({
  startSetup: async ({}, use) => {
    const servers: http.Server[] = [];
    await use(async names => {
      const ecdh = crypto.createECDH('prime256v1');
      const who: Who = { setup: ecdh.generateKeys('base64url'), computer: 'computer-a', profile: 'Profile 2', ...names };
      const requests: Setup['requests'] = [];
      const refuse: Setup['refuse'] = {};
      const server = http.createServer(async (request, response) => {
        let body = '';
        for await (const chunk of request)
          body += chunk;
        const path = request.url!.slice('/handover/'.length) as 'hello' | 'answer';
        requests.push({ path, origin: request.headers.origin, type: request.headers['content-type'], body });
        response.statusCode = refuse[path] ?? (path === 'hello' ? 200 : 204);
        response.end(response.statusCode === 200 ? JSON.stringify(who) : undefined);
      });
      servers.push(server);
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const body = (path: string) => JSON.parse(requests.findLast(request => request.path === path)!.body);
      const transcript = () => sha(who.setup, body('hello').page, who.computer, who.profile);
      return {
        who, requests, refuse,
        stop: () => {
          server.closeAllConnections();
          server.close();
        },
        address: promised => {
          const { setup, computer, profile } = { ...who, ...promised };
          return url(`status.html?setup=${port}.${sha(setup, computer, profile).toString('base64url')}`);
        },
        code: () => String(transcript().readUInt32BE(0) % 1_000_000).padStart(6, '0').replace(/^.../, '$& '),
        token: () => {
          const { page, iv, sealed } = body('answer');
          expect(page).toBe(body('hello').page);
          const secret = ecdh.computeSecret(Buffer.from(page, 'base64url'));
          const key = Buffer.from(crypto.hkdfSync('sha256', secret, transcript(), `${PROTOCOL} token`, 32));
          const bytes = Buffer.from(sealed, 'base64url');
          const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url')).setAuthTag(bytes.subarray(-16));
          return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString()).token;
        },
      };
    });
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
  },
});

test.skip(({ protocolVersion }) => protocolVersion === 1, 'has nothing to do with the protocol');

const allow = (page: Page) => page.getByRole('button', { name: 'Allow' });
const stored = (page: Page) => page.evaluate(() => localStorage.getItem('auth-token'));
async function open(browserContext: BrowserContext, address: string): Promise<Page> {
  const page = await browserContext.newPage();
  await page.goto(address);
  return page;
}

test('Allow gives the token to this setup, and nothing is sent before', async ({ browserWithExtension, startSetup }) => {
  const browserContext = await browserWithExtension.launch();
  const setup = await startSetup();
  const page = await open(browserContext, setup.address());
  await expect(page.locator('.setup-code')).toHaveText(/^\d{3} \d{3}$/);
  expect(await page.locator('.setup-code').textContent()).toBe(setup.code());
  await expect(page.locator('.setup-card')).toContainText('rech setup on computer-a. Is that this computer?');
  await expect(page.locator('.setup-card')).toContainText(`for the profile Profile 2. This page can't tell whether this window is that profile.`);
  await expect(page).toHaveTitle('Allow rech setup?');
  await expect(allow(page)).toBeEnabled();
  await expect(allow(page)).not.toBeFocused();

  const token = (await stored(page))!;
  expect(token).toMatch(/^[\w-]{43}$/);
  expect(setup.requests).toEqual([{ path: 'hello', origin: `chrome-extension://${extensionId}`, type: 'text/plain;charset=UTF-8', body: expect.stringMatching(/^\{"page":"[\w-]{87}"\}$/) }]);

  await allow(page).click();
  await expect(page.locator('.setup-card')).toHaveText('Setup has it. Go back to the terminal.');
  expect(setup.token()).toBe(token);
  expect(setup.requests.map(request => request.path)).toEqual(['hello', 'answer']);
  expect(JSON.stringify(setup.requests)).not.toContain(token);
  expect(page.url()).not.toContain(token);
});

test('the token is the one of the click, not of the start', async ({ browserWithExtension, startSetup }) => {
  const browserContext = await browserWithExtension.launch();
  const setup = await startSetup();
  const page = await open(browserContext, setup.address());
  const before = await stored(page);
  await page.getByRole('button', { name: 'Show the token' }).click();
  await page.getByRole('button', { name: 'Generate new token' }).click();
  await allow(page).click();
  await expect(page.locator('.setup-card')).toHaveText(/^Setup has it/);
  expect(setup.token()).not.toBe(before);
  expect(setup.token()).toBe(await stored(page));
});

test('no Allow when the answer is not what the address has promised', async ({ browserWithExtension, startSetup }) => {
  const browserContext = await browserWithExtension.launch();
  const setup = await startSetup();
  const otherKey = crypto.createECDH('prime256v1').generateKeys('base64url');
  for (const promised of [{ setup: otherKey }, { computer: 'computer-b' }, { profile: 'Profile 3' }]) {
    const page = await open(browserContext, setup.address(promised));
    await expect(page.locator('.setup-card')).toHaveText(GONE);
    await expect(allow(page)).toHaveCount(0);
    await expect(page.locator('.setup-code')).toHaveCount(0);
    await page.close();
  }
  expect(setup.requests.map(request => request.path)).toEqual(['hello', 'hello', 'hello']);
});

test('names that could look like others are refused, not cleaned', async ({ browserWithExtension, startSetup }) => {
  const browserContext = await browserWithExtension.launch();
  for (const computer of ['computer-a\u200b', '\u202ecomputer-a', 'computer-a\nx', 'computer\u00a0a', 'a\u3164', '', 'a'.repeat(65)]) {
    const setup = await startSetup({ computer });
    const page = await open(browserContext, setup.address());
    await expect(page.locator('.setup-card')).toHaveText(GONE);
    await page.close();
  }
  const computer = '仕事用 é 🙂' + '🙂'.repeat(55);
  const page = await open(browserContext, (await startSetup({ computer })).address());
  await expect(page.locator('.setup-card')).toContainText(computer);
});

test('no Allow when nobody waits, or when setup refuses', async ({ browserWithExtension, startSetup }) => {
  const browserContext = await browserWithExtension.launch();
  const setup = await startSetup();
  const hash = setup.address().split('.').at(-1);
  for (const value of [`0.${hash}`, `65536.${hash}`, `80.${hash}x`, '1', '', `127.0.0.1:80.${hash}`]) {
    const page = await open(browserContext, url(`status.html?setup=${value}`));
    await expect(page.locator('.setup-card')).toHaveText(GONE);
    await expect(allow(page)).toHaveCount(0);
    await page.close();
  }
  expect(setup.requests).toEqual([]);

  setup.refuse.hello = 410;
  const refused = await open(browserContext, setup.address());
  await expect(refused.locator('.setup-card')).toHaveText(GONE);

  // Another page has asked in between.
  setup.refuse.hello = undefined;
  setup.refuse.answer = 410;
  const page = await open(browserContext, setup.address());
  await allow(page).click();
  await expect(page.locator('.setup-card')).toHaveText(GONE);

  // Setup is over: the tab stays, and is loaded again.
  const address = setup.address();
  setup.stop();
  await page.goto(address);
  await expect(page.locator('.setup-card')).toHaveText(GONE);
  await expect(allow(page)).toHaveCount(0);
});

test('Allow wants a real click, after a second in front without a break', async ({ browserWithExtension, startSetup }) => {
  const browserContext = await browserWithExtension.launch();
  const setup = await startSetup();
  const page = await browserContext.newPage();
  // From the page's own clock: when Allow comes, and when it goes.
  await page.addInitScript(() => {
    const seen: { at: number; isOn: boolean }[] = (window as any).seen = [];
    new MutationObserver(() => {
      const button = document.querySelector<HTMLButtonElement>('.setup-allow');
      if (button && seen.at(-1)?.isOn !== !button.disabled)
        seen.push({ at: performance.now(), isOn: !button.disabled });
    }).observe(document, { subtree: true, childList: true, attributes: true });
  });
  await page.goto(setup.address());
  await expect(allow(page)).toBeEnabled();
  const seen = () => page.evaluate(() => (window as any).seen as { at: number; isOn: boolean }[]);
  const first = await seen();
  expect(first.map(({ isOn }) => isOn)).toEqual([false, true]);
  expect(first[1].at - first[0].at).toBeGreaterThan(950);

  // Playwright gives every page the focus, so the test takes it away.
  await page.evaluate(() => {
    document.hasFocus = () => false;
    window.dispatchEvent(new Event('blur'));
  });
  await expect(allow(page)).toBeDisabled();
  await page.waitForTimeout(1300);
  await expect(allow(page)).toBeDisabled();
  const back = await page.evaluate(() => {
    document.hasFocus = () => true;
    window.dispatchEvent(new Event('focus'));
    return performance.now();
  });
  await expect(allow(page)).toBeEnabled();
  expect((await seen()).at(-1)!.at - back).toBeGreaterThan(950);

  await allow(page).evaluate((button: HTMLButtonElement) => {
    button.click();
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await page.waitForTimeout(500);
  expect(setup.requests.map(request => request.path)).toEqual(['hello']);
  await allow(page).click();
  await expect.poll(() => setup.requests.map(request => request.path)).toEqual(['hello', 'answer']);
});

test('a web page can not open it', async ({ browserWithExtension, startSetup, server }) => {
  const browserContext = await browserWithExtension.launch();
  const setup = await startSetup();
  const address = setup.address();
  server.setContent('/web', `<a href="${address}">link</a><a href="${address}" target="_blank">tab</a>`, 'text/html');
  const page = await open(browserContext, server.PREFIX + '/web');
  await page.evaluate(address => {
    const frame = document.createElement('iframe');
    frame.src = address;
    document.body.append(frame);
    window.open(address);
  }, address);
  await page.getByText('tab').click();
  await page.waitForTimeout(500);
  await page.getByText('link').click();
  await page.waitForTimeout(500);
  await page.goto(server.PREFIX + '/web');
  await page.evaluate(address => { location.href = address; }, address);
  await page.waitForTimeout(1000);
  expect(setup.requests).toEqual([]);
  // The same address works when the user opens it.
  await expect(allow(await open(browserContext, address))).toBeVisible();
});

test('in a frame, the page says nothing about the request', async ({ browserWithExtension, startSetup }) => {
  const browserContext = await browserWithExtension.launch();
  const setup = await startSetup();
  const page = await open(browserContext, url('status.html')); // only a page of the extension can have it in a frame
  await page.evaluate(address => {
    const frame = document.createElement('iframe');
    frame.src = address;
    document.body.append(frame);
  }, setup.address());
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('.auth-token-code')).toBeVisible();
  await expect(frame.locator('.setup-card')).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(setup.requests).toEqual([]);
});

test('the card does not need the worker, and the usual status page has none', async ({ browserWithExtension, startSetup }) => {
  const browserContext = await browserWithExtension.launch();
  const setup = await startSetup();
  const usual = await open(browserContext, url('status.html'));
  await expect(usual.locator('.status-banner')).toContainText('No clients are currently connected');
  await expect(usual.locator('.auth-token-code')).toBeVisible();
  await expect(usual.locator('.setup-card')).toHaveCount(0);

  const page = await browserContext.newPage();
  await page.addInitScript(() => {
    (window as any).asked = 0;
    (window as any).chrome.runtime.sendMessage = () => { ++(window as any).asked; return new Promise(() => {}); };
  });
  await page.goto(setup.address());
  await allow(page).click();
  await expect(page.locator('.setup-card')).toHaveText(/^Setup has it/);
  expect(await page.evaluate(() => (window as any).asked)).toBe(0);
  await expect(page.locator('.status-banner')).toHaveCount(0);
});

test('the token is only shown when the user asks for it', async ({ browserWithExtension, startSetup }) => {
  const browserContext = await browserWithExtension.launch();
  const page = await open(browserContext, (await startSetup()).address());
  await expect(allow(page)).toBeVisible();
  const token = (await stored(page))!;
  expect(await page.content()).not.toContain(token);
  await page.getByRole('button', { name: 'Show the token' }).click();
  await expect(page.locator('.auth-token-code')).toHaveText(`PLAYWRIGHT_MCP_EXTENSION_TOKEN=${token}`);
});
