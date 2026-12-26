/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// What a session's commands do while the extension is reloaded, and what they hear after it. The pages and the relay are
// stand-ins; session-tabs.browser.test.ts in rech does it with real ones.
import { afterEach, expect, spyOn, test } from 'bun:test';
import type { ExtensionAway } from '../../packages/playwright-core/src/tools/backend/extensionAway';

const EXTENSION = 'chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm';
let skipped = 0;
const { now } = performance;
const clock = spyOn(performance, 'now').mockImplementation(() => now.call(performance) + skipped);
const later = (ms: number) => { skipped += ms; };
afterEach(() => { skipped = 0; clock.mockClear(); });

type FakeTab = { url: string, targetId: string, isAway: boolean, left: string[], page: any, leftOnPage(): string[], drop(): void, leaveStartPage(): Promise<void> };

async function setUp(...urls: string[]) {
  const { ExtensionAway } = await import('../../packages/playwright-core/src/tools/backend/extensionAway');
  const tabs: FakeTab[] = urls.map((url, i) => ({
    url, targetId: `target-${i}`, isAway: false, left: [],
    page: { url: () => tabs[i].url, frames: () => [{ evaluate: async () => false }] },
    leftOnPage() { return this.left; },
    async leaveStartPage() { this.url = this.url.replace(/^.*\/session\.html.*/, 'about:blank'); },
    drop() { tabs.splice(tabs.indexOf(this), 1); },
  }));
  const session = {
    tabs, isRunning: false, underWay: [] as string[], wouldLose: [] as string[], dialogs: [] as string[],
    extension: { isAway: false, isBusy: false, comesBack: { link: 'link', session: 'session' } as object | undefined, whenBack: async () => {}, guest: undefined as ExtensionAway | undefined },
    // As the relay does it. `back` is what Chrome has kept.
    async leave() {
      const { promise, resolve } = Promise.withResolvers<void>();
      Object.assign(this.extension, { isAway: true, whenBack: () => promise });
      await away.onAway();
      return async (back = tabs.map(tab => tab.targetId)) => {
        const onBack = away.onBack(back, new AbortController().signal);
        for (const tab of tabs.filter(tab => back.includes(tab.targetId)))
          tab.isAway = false;
        await onBack;
        this.extension.isAway = false;
        resolve();
      };
    },
  };
  const context: any = {
    isRunningTool: () => session.isRunning, tabs: () => [...tabs], underWay: () => [...session.underWay], wouldLose: () => [...session.wouldLose],
    takeModalStates: () => session.dialogs.splice(0),
    tabsGoAway: () => tabs.forEach(tab => { tab.isAway = true; }),
  };
  const away = new ExtensionAway(context, session.extension as any);
  expect(session.extension.guest).toBe(away);
  return { ...session, session, away };
}

const isDone = async (promise: Promise<unknown>, ms = 20) => await Promise.race([promise.then(() => true), Bun.sleep(ms).then(() => false)]);

test('commands wait for a reload that was announced, until the extension is back', async () => {
  const { session, away } = await setUp('https://a.test/');
  expect(await away.beforeCommand(undefined, false)).toBeUndefined();
  expect(await away.holdForReload(10_000)).toEqual({ isHeld: true, inUse: [], wouldLose: [] });
  const command = away.beforeCommand(undefined, false);
  expect(await isDone(command)).toBe(false);
  const comeBack = await session.leave();
  expect(await isDone(command)).toBe(false);
  await comeBack();
  expect(await command).toBeUndefined();
  expect(away.count).toBe(1);
});

test('nobody waits longer than announced for a reload that does not come, nor when it is called off', async () => {
  const { away } = await setUp('https://a.test/');
  await away.holdForReload(50);
  expect(await isDone(away.beforeCommand(undefined, false), 1_000)).toBe(true);
  await away.holdForReload(10_000);
  const command = away.beforeCommand(undefined, false);
  expect(await isDone(command)).toBe(false);
  away.release();
  expect(await command).toBeUndefined();
  // The time of the first one doesn't end the second.
  await away.holdForReload(50);
  await away.holdForReload(10_000);
  expect(await isDone(away.beforeCommand(undefined, false), 100)).toBe(false);
  away.release();
});

test('a command does not run when whoever sent it has gone meanwhile', async () => {
  const { away } = await setUp('https://a.test/');
  await away.holdForReload(10_000);
  const client = new AbortController(); const command = away.beforeCommand(client.signal, false);
  client.abort();
  expect(await command).toContain('It was not run');
  away.release();
});

test('a session says what is going on and what it would lose, and keeps no command waiting then', async () => {
  const { session, away, tabs } = await setUp('https://a.test/', 'https://b.test/');
  const hold = async (evenIfLost?: boolean) => {
    const answer = await away.holdForReload(10_000, evenIfLost);
    expect(await isDone(away.beforeCommand(undefined, false))).toBe(!answer.isHeld);
    away.release();
    return answer;
  };
  session.underWay = ['a video recording'];
  session.extension.isBusy = true;
  expect(await hold(true)).toEqual({ isHeld: false, inUse: ['a video recording', 'a download'], wouldLose: [] });
  session.underWay = [];
  session.extension.isBusy = false;

  tabs[0].left = ['page.route()'];
  tabs[1].left = ['page.route()', `page.${'x'.repeat(200)}`];
  session.wouldLose = ['being offline'];
  expect(await hold()).toEqual({ isHeld: false, inUse: [], wouldLose: ['being offline', 'page.route()', `page.${'x'.repeat(95)}…`] });
  expect(await hold(true)).toEqual({ isHeld: true, inUse: [], wouldLose: [] });
  // What a running command has on the page is its own.
  session.isRunning = true;
  session.underWay = ['a command'];
  expect(await away.holdForReload(10_000)).toEqual({ isHeld: false, inUse: ['a command'], wouldLose: ['being offline'] });
  session.isRunning = false;
  session.underWay = session.wouldLose = tabs[0].left = tabs[1].left = [];

  // Its tabs would not come back at all.
  session.extension.comesBack = undefined;
  expect(await hold(true)).toEqual({ isHeld: false, inUse: [], wouldLose: ['its tabs'] });
});

test('a page that hangs, or one with a highlight, is not taken along', async () => {
  const { away, tabs } = await setUp('https://a.test/', 'https://b.test/');
  const why = { isHeld: false, inUse: [], wouldLose: ['a page that does not answer or shows a highlight'] };
  tabs[1].page.frames = () => [{ evaluate: async () => false }, { evaluate: async () => true }];
  expect(await away.holdForReload(10_000)).toEqual(why);
  expect(await isDone(away.beforeCommand(undefined, false))).toBe(true);
  // A frame that has just gone is no reason.
  tabs[1].page.frames = () => [{ evaluate: async () => { throw new Error('Frame was detached'); } }];
  expect((await away.holdForReload(10_000)).isHeld).toBe(true);
  away.release();
  tabs[1].page.frames = () => [{ evaluate: () => new Promise(() => {}) }];
  const start = Date.now();
  expect(await away.holdForReload(10_000)).toEqual(why);
  expect(Date.now() - start).toBeLessThan(4_000);
  expect((await away.holdForReload(10_000, true)).isHeld).toBe(true);
  away.release();
});

test('a tab that is still where it started goes on to a blank page, and one at another page of the extension is not taken along', async () => {
  const { away, tabs } = await setUp('about:blank', `${EXTENSION}/session.html?opened=1`, 'https://a.test/');
  expect(await away.holdForReload(10_000)).toEqual({ isHeld: true, inUse: [], wouldLose: [] });
  expect(tabs.map(tab => tab.url)).toEqual(['about:blank', 'about:blank', 'https://a.test/']);
  away.release();

  const why = { isHeld: false, inUse: [], wouldLose: ['a page of the extension'] };
  tabs[2].url = `${EXTENSION}/status.html`;
  expect(await away.holdForReload(10_000)).toEqual(why);
  expect(await isDone(away.beforeCommand(undefined, false))).toBe(true);
  // Nobody has used it for long.
  expect((await away.holdForReload(10_000, true)).isHeld).toBe(true);
  away.release();
  // It didn't get away from there: the connection may have gone just now.
  Object.assign(tabs[2], { url: `${EXTENSION}/session.html?opened=2`, leaveStartPage: async () => { throw new Error('Target closed'); } });
  expect(await away.holdForReload(10_000)).toEqual(why);
});

test('after a reload that nobody announced, no command runs before somebody can have read what is gone', async () => {
  const { session, away, tabs } = await setUp('https://a.test/', 'https://b.test/');
  tabs[0].left = ['page.route()'];
  session.dialogs = ['an open dialog'];
  expect(await away.beforeCommand(undefined, false)).toBeUndefined();
  await (await session.leave())(['target-0']);
  tabs[0].left = [];
  const says = expect.stringContaining('this is gone: page.route(), an open dialog, the tab https://b.test/. Set up again what you need. This command was not run.');
  // A script sends the next ones right away.
  for (let i = 0; i < 3; i++) {
    expect(await away.beforeCommand(undefined, false)).toEqual(says);
    later(4_000);
  }
  // rech's own questions in between are answered.
  expect(await away.beforeCommand(undefined, true)).toBeUndefined();
  later(1_500);
  expect(await away.beforeCommand(undefined, false)).toBeUndefined();

  // One that never pauses isn't refused for ever.
  tabs[0].left = ['page.on(\'dialog\')'];
  await (await session.leave())();
  tabs[0].left = [];
  let refused = 0;
  for (; await away.beforeCommand(undefined, false); refused++)
    later(2_000);
  expect(refused).toBe(15);
  expect(away.count).toBe(2);
});

test('a second reload before the next command adds to what is gone', async () => {
  const { session, away, tabs } = await setUp('https://a.test/');
  tabs[0].left = ['page.route()'];
  await (await session.leave())();
  tabs[0].left = ['page.clock'];
  await (await session.leave())();
  tabs[0].left = [];
  expect(await away.beforeCommand(undefined, false)).toContain('this is gone: page.route(), page.clock.');
});

test('a command that was running hears that it may have done something, and one with an old object where to get a new one', async () => {
  const { session, away, tabs } = await setUp('https://a.test/');
  tabs[0].left = ['page.route()'];
  await away.beforeCommand(undefined, false);
  session.isRunning = true;
  const before = away.count; const closed = 'Error: page.waitForTimeout: Target page, context or browser has been closed';
  expect(away.explain(closed, before)).toBe(closed);
  tabs[0].left = ['page.route()', 'page.on(\'response\')']; // the second one is the command's own
  await (await session.leave())();
  tabs[0].left = [];
  expect(away.explain(closed, before)).toMatch(/^The extension was reloaded while this command ran\. .*look at the page before you repeat it/);
  session.isRunning = false;
  expect(await away.beforeCommand(undefined, false)).toContain('this is gone: page.route(). Set up');
  expect(away.explain(closed, away.count)).toContain('get it anew from `page`');
  expect(away.explain('Error: Ref e5 not found', away.count)).toBe('Error: Ref e5 not found');
});
