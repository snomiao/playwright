/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// Going back to a page that Chrome kept in its back/forward cache, as the user's own Chrome does it.
import net from 'net';
import { contextTest, expect } from '../../config/browserTest';
import { attachFrame } from '../../config/utils';
import type { Frame, Page } from '@playwright/test';
import type { AddressInfo } from 'net';

// Playwright starts its own browsers without that cache, and Chromium has none in the build without windows.
contextTest.use({
  launchOptions: async ({ launchOptions }, use) => {
    await use({ ...launchOptions, channel: launchOptions.channel ?? 'chromium', ignoreDefaultArgs: ['--disable-back-forward-cache'] });
  }
});

// Every command takes a while to get to Chrome, as it does with an extension on a busy computer. Meanwhile, more happens there.
const COMMAND_MS = 100;
const slowTest = contextTest.extend({
  page: async ({ browserType, launchOptions }, use) => {
    contextTest.info().slow();
    const port = 10123 + contextTest.info().parallelIndex * 4;
    const host = await browserType.launch({ ...launchOptions, args: ['--remote-debugging-port=' + port] });
    const way = net.createServer(client => {
      const chrome = net.connect(port, '127.0.0.1');
      client.on('data', data => setTimeout(() => chrome.write(data), COMMAND_MS));
      chrome.pipe(client);
      for (const [end, other] of [[client, chrome], [chrome, client]])
        end.on('error', () => {}).on('close', () => other.destroy());
    });
    await new Promise<void>(resolve => way.listen(0, '127.0.0.1', resolve));
    const browser = await browserType.connectOverCDP(`http://127.0.0.1:${(way.address() as AddressInfo).port}`);
    await use(await browser.contexts()[0].newPage());
    await browser.close();
    await host.close();
    way.close();
  },
});

const described = (frame: Frame): string => `${frame.url().replace(/.*\?/, '')}(${frame.childFrames().map(described).sort().join()})`;
// The test server allows no page to be kept but those in this folder. This one notes whether it was.
const PAGE = '/cached/bfcached.html';
const isBack = (page: Page) => page.evaluate('window._persisted');
const attach = (parent: Page | Frame, prefix: string, name: string) => attachFrame(parent as Page, name, `${prefix}${PAGE}?${name}`);

// Every frame has its scripts, and has loaded.
async function check(page: Page, frames: string) {
  await expect.poll(() => described(page.mainFrame())).toBe(frames);
  for (const frame of page.frames()) {
    expect(await frame.evaluate(() => location.href)).toBe(frame.url());
    expect(await frame.locator('html').count()).toBe(1);
    await frame.waitForLoadState();
  }
}

for (const [how, test] of [['directly', contextTest], ['slowly', slowTest]] as const) {
  test.describe(how, () => {
    test('should finish going back and forward', async ({ page, server }) => {
      const [one, two] = [`${server.PREFIX}${PAGE}?one`, `${server.PREFIX}${PAGE}?two`];
      await page.goto(one);
      await page.goto(two);
      const events: string[] = [];
      page.on('framenavigated', frame => events.push(frame.url()));
      page.on('domcontentloaded', () => events.push('domcontentloaded'));
      page.on('load', () => events.push('load'));
      expect(await page.goBack()).toBe(null);
      expect(await isBack(page)).toBe(true);
      expect(events).toEqual([one, 'domcontentloaded', 'load']);
      await page.goForward();
      expect(page.url()).toBe(two);
      expect(await isBack(page)).toBe(true);
      // Also when the page does it.
      await Promise.all([page.waitForURL(one), page.evaluate(() => history.back())]);
      expect(await isBack(page)).toBe(true);
    });

    test('should bring back every frame', async ({ page, server }) => {
      const { PREFIX: here, CROSS_PROCESS_PREFIX: elsewhere } = server;
      await page.goto(`${here}${PAGE}?one`);
      const near = await attach(page, here, 'near');
      const far = await attach(near, elsewhere, 'far');
      await attach(await attach(far, elsewhere, 'farther'), here, 'home');
      await attach(page, elsewhere, 'beside');
      const one = 'one(beside(),near(far(farther(home()))))';
      await check(page, one);

      await page.goto(`${here}${PAGE}?two`);
      await attach(await attach(page, elsewhere, 'other'), elsewhere, 'inner');
      const two = 'two(other(inner()))';
      for (let i = 0; i < 3; i++) {
        const start = Date.now();
        await page.goBack();
        // It has loaded when they are all there. Only on a slow computer, Playwright doesn't wait for the last ones.
        if (Date.now() - start < 1_000)
          expect(described(page.mainFrame())).toBe(one);
        await check(page, one);
        expect(await isBack(page)).toBe(true);
        await page.goForward();
        await check(page, two);
        expect(await isBack(page)).toBe(true);
      }

      // It goes on from there as from any other page.
      await page.goBack();
      await page.frames().find(frame => frame.url().endsWith('?far'))!.evaluate(url => void (location.href = url), `${here}${PAGE}?moved`);
      await page.evaluate(() => document.getElementById('beside')!.remove());
      await check(page, 'one(near(moved()))');
      await page.goto(`${elsewhere}${PAGE}?three`);
      await check(page, 'three()');
    });

    test('should know the frames that a page changes as it comes back', async ({ page, server }) => {
      const { PREFIX: here, CROSS_PROCESS_PREFIX: elsewhere } = server;
      await page.goto(`${here}${PAGE}?one`);
      for (const name of ['gone', 'moved'])
        await attach(page, here, name);
      await attach(page, elsewhere, 'far-gone');
      await (await attach(page, here, 'stays')).evaluate(url => window.addEventListener('pageshow', () => {
        document.body.append(Object.assign(document.createElement('iframe'), { src: url }));
      }), `${elsewhere}${PAGE}?inside`);
      await page.evaluate(([here, elsewhere]) => window.addEventListener('pageshow', () => {
        for (const name of ['gone', 'far-gone'])
          document.getElementById(name)!.remove();
        (document.getElementById('moved') as HTMLIFrameElement).src = here + '?new';
        for (const url of ['about:blank', here + '?added', elsewhere + '?far-added'])
          document.body.append(Object.assign(document.createElement('iframe'), { src: url }));
      }), [here + PAGE, elsewhere + PAGE]);
      await page.goto(`${here}${PAGE}?two`);
      await page.goBack();
      expect(await isBack(page)).toBe(true);
      await check(page, 'one(about:blank(),added(),far-added(),new(),stays(inside()))');
    });

    test('should go along with a page that leaves as it comes back', async ({ page, server }) => {
      const next = `${server.CROSS_PROCESS_PREFIX}${PAGE}?next`;
      await page.goto(`${server.PREFIX}${PAGE}?one`);
      await page.evaluate(next => window.addEventListener('pageshow', () => {
        location.href = next;
        // Chrome gets there before this page answers.
        const end = Date.now() + 1_000;
        while (Date.now() < end) {}
      }), next);
      await page.goto(`${server.PREFIX}${PAGE}?two`);
      const events: string[] = [];
      page.on('framenavigated', frame => events.push(frame.url()));
      await Promise.all([page.waitForURL(next), page.evaluate(() => void history.back())]);
      await check(page, 'next()');
      await page.waitForTimeout(1_500);
      await check(page, 'next()');
      expect(events.filter(url => url === next)).toHaveLength(1);
    });

    test('should not wait for a frame that hangs', async ({ page, server }) => {
      await page.goto(`${server.PREFIX}${PAGE}?one`);
      const far = await attach(page, server.CROSS_PROCESS_PREFIX, 'far');
      await far.evaluate(() => window.addEventListener('pageshow', () => {
        const end = Date.now() + 8_000;
        while (Date.now() < end) {}
      }));
      await page.goto(`${server.PREFIX}${PAGE}?two`);
      const start = Date.now();
      await page.goBack();
      expect(Date.now() - start).toBeLessThan(6_000);
      expect(await isBack(page)).toBe(true);
      await check(page, 'one(far())');
    });

    test('should keep up with two at once', async ({ page, server }) => {
      const { PREFIX: here, CROSS_PROCESS_PREFIX: elsewhere } = server;
      for (const name of ['one', 'two', 'three']) {
        await page.goto(`${here}${PAGE}?${name}`);
        await attach(await attach(page, elsewhere, name + '-far'), elsewhere, name + '-farther');
      }
      const client = await page.context().newCDPSession(page);
      const { entries } = await client.send('Page.getNavigationHistory');
      const go = (name: string) => client.send('Page.navigateToHistoryEntry', { entryId: entries.find(({ url }) => url.endsWith('?' + name))!.id });
      const wereBack: unknown[] = [];
      for (const [first, second] of [['two', 'one'], ['two', 'three'], ['one', 'two'], ['three', 'one']]) {
        await Promise.all([go(first), go(second)]);
        await page.waitForURL(new RegExp(`\\?${second}$`));
        // Chrome may have to load the page again. Then it is without the frames that this test has put there.
        wereBack.push(await isBack(page));
        await check(page, wereBack.at(-1) ? `${second}(${second}-far(${second}-farther()))` : `${second}()`);
      }
      expect(wereBack).toContain(true);
    });

    test('should know the frames of a page that it comes back to at once', async ({ page, server }) => {
      const { PREFIX: here, CROSS_PROCESS_PREFIX: elsewhere } = server;
      await page.goto(`${here}${PAGE}?one`);
      await attach(await attach(page, here, 'near'), elsewhere, 'far');
      await page.goto(`${here}${PAGE}?two`);
      await page.evaluate(() => window.addEventListener('pageshow', () => history.back()));
      await page.goBack();
      for (let i = 0; i < 3; i++) {
        const isThere = page.waitForEvent('framenavigated', frame => frame === page.mainFrame() && frame.url().endsWith('?one'));
        await page.evaluate(() => history.forward()).catch(() => {});
        await isThere;
        await check(page, 'one(near(far()))');
        expect(await isBack(page)).toBe(true);
      }
    });

    test('should give each element its own ref after going back', async ({ page, server }) => {
      await page.goto(server.PREFIX + PAGE);
      await page.evaluate(() => {
        document.body.innerHTML = '<button>One</button><button>Two</button><iframe srcdoc="<button>Inside</button>"></iframe>';
        window.addEventListener('pageshow', () => {
          const button = document.createElement('button');
          button.textContent = 'New';
          document.body.prepend(button);
        });
        return new Promise(done => document.querySelector('iframe')!.onload = done);
      });
      const refOf = (snapshot: string, name: string) => snapshot.match(new RegExp(`"${name}".* \\[ref=(\\w+)\\]`))![1];
      const before = await page.ariaSnapshot({ mode: 'ai' });
      await page.goto(`${server.PREFIX}${PAGE}?two`);
      await page.goBack();
      expect(await isBack(page)).toBe(true);
      // As after loading it: a ref is good once the page has been read.
      for (const name of ['One', 'Two'])
        await expect(page.locator(`aria-ref=${refOf(before, name)}`)).toHaveCount(0);

      const after = await page.ariaSnapshot({ mode: 'ai' });
      const refs = [...after.matchAll(/\[ref=(\w+)\]/g)].map(([, ref]) => ref);
      expect(new Set(refs).size).toBe(refs.length);
      for (const name of ['New', 'One', 'Two', 'Inside'])
        await expect(page.locator(`aria-ref=${refOf(after, name)}`)).toHaveText(name);
    });
  });
}

contextTest('should know a page from before it was there', async ({ browserType, launchOptions, server }) => {
  const { PREFIX: here, CROSS_PROCESS_PREFIX: elsewhere } = server;
  const port = 10123 + contextTest.info().parallelIndex * 4;
  const host = await browserType.launch({ ...launchOptions, args: ['--remote-debugging-port=' + port] });
  const first = await browserType.connectOverCDP(`http://127.0.0.1:${port}`);
  const page = await first.contexts()[0].newPage();
  await page.goto(`${here}${PAGE}?one`);
  await attach(await attach(await attach(page, elsewhere, 'far'), elsewhere, 'farther'), here, 'home');
  await page.goto(`${here}${PAGE}?two`);
  await attach(await attach(await attach(page, elsewhere, 'other'), elsewhere, 'inner'), here, 'home');
  await first.close();

  const second = await browserType.connectOverCDP(`http://127.0.0.1:${port}`);
  const same = second.contexts()[0].pages().find(page => page.url().endsWith('?two'))!;
  await check(same, 'two(other(inner(home())))');
  await same.goBack();
  await check(same, 'one(far(farther(home())))');
  expect(await isBack(same)).toBe(true);
  await second.close();
  await host.close();
});
