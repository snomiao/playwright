/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// The extension makes its token by itself, so that `rech setup` finds it without a page that somebody has to open.

import { test, expect, extensionId } from './extension-fixtures';

import type { BrowserContext, Page } from 'playwright';

test.skip(({ protocolVersion }) => protocolVersion === 1, 'has nothing to do with the protocol');

const url = (path: string) => `chrome-extension://${extensionId}/${path}`;
const FORM = /^[\w-]{43}$/;

// This address has the extension's localStorage, and no script that could make a token.
async function watch(browserContext: BrowserContext): Promise<Page> {
  const page = await browserContext.newPage();
  await page.goto(url('manifest.json'));
  return page;
}
const stored = (page: Page) => page.evaluate(() => localStorage.getItem('auth-token'));
const shown = async (page: Page) => (await page.locator('.auth-token-code').textContent())!.split('=')[1];
const hasOffscreenPage = (page: Page) => page.evaluate(async () => (await (window as any).chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length > 0);

test('the extension has a token right after it was loaded, and no page stays for it', async ({ browserWithExtension }) => {
  const browserContext = await browserWithExtension.launch('cdp-unpacked');
  const page = await watch(browserContext);
  await expect.poll(() => stored(page)).toMatch(FORM);
  await expect.poll(() => hasOffscreenPage(page)).toBe(false);
  expect(browserContext.pages().filter(other => other !== page && other.url().startsWith('chrome-extension:'))).toEqual([]);

  const token = await stored(page);
  await page.goto(url('status.html'));
  expect(await shown(page)).toBe(token);
});

test('a token that is there stays when the extension starts again', async ({ browserWithExtension }) => {
  const browserContext = await browserWithExtension.launch('cdp-unpacked');
  let page = await watch(browserContext);
  await expect.poll(() => stored(page)).toMatch(FORM);
  await expect.poll(() => hasOffscreenPage(page)).toBe(false);
  const token = 'x'.repeat(43);
  await page.evaluate(token => localStorage.setItem('auth-token', token), token);

  // It closes its own pages.
  const again = browserContext.waitForEvent('serviceworker');
  await page.evaluate(() => (window as any).chrome.runtime.reload()).catch(() => {});
  const worker = await again;
  // The page has been there once the worker's turn for it is over.
  await worker.evaluate(() => new Promise(resolve => setTimeout(resolve, 2000)));
  page = await watch(browserContext);
  await expect.poll(() => hasOffscreenPage(page)).toBe(false);
  expect(await stored(page)).toBe(token);

  // Without one, the same start makes a new one: so the page did run.
  await page.evaluate(() => localStorage.removeItem('auth-token'));
  const third = browserContext.waitForEvent('serviceworker');
  await page.evaluate(() => (window as any).chrome.runtime.reload()).catch(() => {});
  await third;
  page = await watch(browserContext);
  await expect.poll(() => stored(page)).toMatch(FORM);
  expect(await stored(page)).not.toBe(token);
});

test('pages that start at the same moment agree on one token', async ({ browserWithExtension }) => {
  const browserContext = await browserWithExtension.launch('cdp-unpacked');
  const page = await watch(browserContext);
  await expect.poll(() => stored(page)).toMatch(FORM);
  await expect.poll(() => hasOffscreenPage(page)).toBe(false);
  const pages = await Promise.all([1, 2, 3].map(() => browserContext.newPage()));
  // Which one is first differs from computer to computer, so the others start a bit later each time.
  for (const delay of [0, 50, 100, 200, 400]) {
    await page.evaluate(() => {
      localStorage.removeItem('auth-token');
      (window as any).seen = [];
      // Another page's writes: the first makes the token, a second one would replace it.
      (window as any).onstorage = (event: StorageEvent) => event.key === 'auth-token' && event.newValue && (window as any).seen.push(event.newValue);
    });
    await Promise.all([
      page.evaluate(() => (window as any).chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['LOCAL_STORAGE'], justification: 'test' })),
      page.waitForTimeout(delay).then(() => Promise.all(pages.map(other => other.goto(url('status.html'))))),
    ]);
    const tokens = await Promise.all(pages.map(shown));
    await page.waitForTimeout(200); // for one that is written late
    const token = await stored(page);
    expect(token).toMatch(FORM);
    expect(tokens).toEqual([token, token, token]);
    expect(await page.evaluate(() => (window as any).seen)).toEqual([token]);
    await page.evaluate(() => (window as any).chrome.offscreen.closeDocument());
  }
});
