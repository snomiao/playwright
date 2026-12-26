/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// Which tab the user gets back when one comes up by itself, against a stand-in for Chrome's windows.
import { expect, test } from 'bun:test';

const CONNECT_PAGE = 'chrome-extension://test/connect.html';

type Tab = { id: number; windowId: number; url: string; pendingUrl?: string; active: boolean; lastAccessed: number };

class FakeWindows {
  tabs = new Map<number, Tab>();
  stored: any = {};
  private _listeners: { [name: string]: ((...args: any[]) => void)[] } = {};

  constructor() {
    const event = (name: string) => ({
      addListener: (l: any) => (this._listeners[name] ??= []).push(l),
      removeListener: (l: any) => this._listeners[name] = this._listeners[name].filter(other => other !== l),
    });
    (globalThis as any).chrome = {
      runtime: { getURL: (path: string) => `chrome-extension://test/${path}` },
      storage: { session: { get: async (key: string) => structuredClone({ [key]: this.stored[key] }), set: async (values: any) => { Object.assign(this.stored, structuredClone(values)); } } },
      windows: { onRemoved: event('windowRemoved') },
      tabs: {
        onActivated: event('activated'), onReplaced: event('replaced'), onCreated: event('created'),
        query: async (q: any) => [...this.tabs.values()].filter(tab => Object.keys(q).every(key => (tab as any)[key] === q[key])).map(tab => ({ ...tab })),
        get: async (id: number) => {
          if (!this.tabs.has(id))
            throw new Error(`No tab with id: ${id}.`);
          return { ...this.tabs.get(id)! };
        },
        update: async (id: number) => this.show(id),
      },
    };
  }

  // As Chrome opens a tab: in front unless told otherwise.
  open(id: number, url = `https://page-${id}.test/`, { windowId = 1, active = true } = {}): this {
    this.tabs.set(id, { id, windowId, url, active: false, lastAccessed: Date.now() });
    if (active)
      this.show(id);
    this.fire('created', { ...this.tabs.get(id) });
    return this;
  }

  // As Chrome brings back a window from last time, in the first one that opens: all its tabs at once, none in front.
  restore(windowId: number, lastAccessed: { [id: number]: number }) {
    for (const id of Object.keys(lastAccessed).map(Number))
      this.tabs.set(id, { id, windowId, url: `https://page-${id}.test/`, active: false, lastAccessed: lastAccessed[id] });
    for (const id of Object.keys(lastAccessed).map(Number))
      this.fire('created', { ...this.tabs.get(id) });
  }

  listens(name: string) {
    return this._listeners[name]?.length ?? 0;
  }

  show(id: number) {
    const { windowId } = this.tabs.get(id)!;
    for (const tab of this.tabs.values())
      tab.active = tab.windowId === windowId ? tab.id === id : tab.active;
    this.fire('activated', { tabId: id, windowId });
  }

  close(id: number, next?: number) {
    this.tabs.delete(id);
    if (next !== undefined)
      this.show(next);
  }

  fire(name: string, ...args: any[]) {
    for (const listener of this._listeners[name] ?? [])
      listener(...args);
  }

  // Chrome stops an idle worker and starts it again, with nothing left but what it stored.
  stopWorker() {
    this._listeners = {};
  }

  front(windowId = 1) {
    return [...this.tabs.values()].find(tab => tab.active && tab.windowId === windowId)?.id;
  }
}

async function start() {
  const { FrontTabs } = await import('../../packages/extension/src/frontTabs');
  return new FrontTabs();
}

test('the user gets back the tab they had, not the one that opened last behind it', async () => {
  const browser = new FakeWindows().open(1).open(2);
  const front = await start();
  browser.show(1);
  browser.open(3, undefined, { active: false }).open(4, CONNECT_PAGE);
  expect(await front.before(4)).toBe(1);
  await front.giveBack(4);
  expect(browser.front()).toBe(1);
});

test('each window keeps its own tab', async () => {
  const browser = new FakeWindows().open(1).open(2, undefined, { windowId: 2 });
  const front = await start();
  browser.open(3, CONNECT_PAGE).open(4, CONNECT_PAGE, { windowId: 2 });
  await front.giveBack(4);
  expect([browser.front(1), browser.front(2)]).toEqual([3, 2]);
  await front.giveBack(3);
  expect([browser.front(1), browser.front(2)]).toEqual([1, 2]);
});

test('when many sessions start at once, the user stays where they were', async () => {
  const browser = new FakeWindows().open(1);
  const front = await start();
  // Each comes up before the ones ahead of it are given back, and some have gone on to their session's page by then.
  const givenBack = Array.from({ length: 12 }, async (_, i) => {
    const id = i + 2;
    browser.open(id, CONNECT_PAGE, { active: false });
    const done = front.giveBack(id);
    browser.show(id);
    if (i % 2)
      browser.tabs.get(id)!.url = `https://session-${id}.test/`;
    await done;
  });
  await Promise.all(givenBack);
  expect(browser.front()).toBe(1);
  // The user goes to one of them, and comes back to it when the next session starts.
  browser.show(5);
  browser.open(20, CONNECT_PAGE);
  await front.giveBack(20);
  expect(browser.front()).toBe(5);
});

test('several connect pages at once are not taken for tabs of the user', async () => {
  const browser = new FakeWindows().open(1);
  const front = await start();
  browser.open(2, CONNECT_PAGE).open(3, CONNECT_PAGE).open(4, 'about:blank');
  // Chrome has not gone to its address yet.
  browser.tabs.get(4)!.pendingUrl = CONNECT_PAGE;
  await Promise.all([2, 3, 4].map(id => front.giveBack(id)));
  expect(browser.front()).toBe(1);
  // One that has become a session's page is none either: the user never went to it.
  browser.tabs.get(2)!.url = 'https://session.test/';
  browser.open(5, CONNECT_PAGE);
  expect(await front.before(5)).toBe(1);
});

test('a tab that the user goes to is theirs from then on', async () => {
  const browser = new FakeWindows().open(1);
  const front = await start();
  browser.open(2, 'https://session.test/');
  await front.giveBack(2);
  browser.show(2);
  browser.open(3, CONNECT_PAGE);
  await front.giveBack(3);
  expect(browser.front()).toBe(2);
});

test('a tab is given back once: when it is in front again, the user went to it', async () => {
  const browser = new FakeWindows().open(1);
  const front = await start();
  browser.open(2, CONNECT_PAGE);
  await Promise.all([front.giveBack(2), front.giveBack(2)]);
  expect(browser.front()).toBe(1);
  browser.show(2);
  await front.giveBack(2);
  expect(browser.front()).toBe(2);
});

test('nothing changes for a tab that is no longer in front, and for the one that is to stay', async () => {
  const browser = new FakeWindows().open(1).open(2);
  const front = await start();
  browser.open(3);
  browser.show(1);
  await front.giveBack(3);
  expect(browser.front()).toBe(1);
  // The user watches page 1, which opens page 4: they go along.
  browser.open(4);
  await front.giveBack(4, 1);
  expect(browser.front()).toBe(4);
});

test('a closed tab, or one in another window by now, is not brought back: the one before is', async () => {
  const browser = new FakeWindows().open(1).open(2).open(3).open(4);
  const front = await start();
  browser.show(1);
  browser.show(2);
  browser.show(3);
  browser.close(3, 4);
  browser.show(2);
  browser.open(5, CONNECT_PAGE);
  browser.close(2);
  browser.tabs.get(4)!.windowId = 7;
  expect(await front.before(5)).toBe(1);
  browser.close(1);
  expect(await front.before(5)).toBeUndefined();
  await front.giveBack(5);
  expect(browser.front()).toBe(5);
});

for (const when of ['at once', 'later'] as const) {
  test(`tabs from last time that Chrome adds to a session's window come to the front (${when})`, async () => {
    const browser = new FakeWindows();
    const front = await start();
    const openedAt = Date.now();
    browser.open(1, 'https://session.test/', { windowId: 7 });
    const lastTime = { 2: openedAt - 9_000, 3: openedAt - 5_000, 4: openedAt - 7_000 };
    if (when === 'at once')
      browser.restore(7, lastTime);
    front.giveWay({ id: 1, windowId: 7 }, openedAt);
    await Bun.sleep(5);
    if (when === 'later') {
      // The session's own second tab isn't one of them.
      browser.open(5, 'https://session.test/two', { windowId: 7, active: false });
      await Bun.sleep(5);
      expect(browser.front(7)).toBe(1);
      browser.restore(7, lastTime);
      await Bun.sleep(5);
    }
    expect(browser.front(7)).toBe(3);
    expect(browser.listens('created')).toBe(0);
  });
}

test('a user who is somewhere else already when their tabs from last time come back stays there', async () => {
  const browser = new FakeWindows();
  const front = await start();
  const openedAt = Date.now();
  browser.open(1, 'https://session.test/', { windowId: 7 });
  front.giveWay({ id: 1, windowId: 7 }, openedAt);
  browser.open(2, 'https://user.test/', { windowId: 7 });
  browser.restore(7, { 3: openedAt - 5_000 });
  await Bun.sleep(5);
  expect(browser.front(7)).toBe(2);
});

test('a new worker knows what the one before it saw', async () => {
  const browser = new FakeWindows().open(1).open(2);
  const before = await start();
  browser.show(1);
  expect(await before.before(1)).toBe(2);
  browser.stopWorker();
  // The connect page wakes it: Chrome sends the event once the script has run.
  browser.tabs.set(3, { id: 3, windowId: 1, url: CONNECT_PAGE, active: false });
  browser.tabs.get(1)!.active = false;
  browser.tabs.get(3)!.active = true;
  const front = await start();
  browser.fire('activated', { tabId: 3, windowId: 1 });
  expect(await front.before(3)).toBe(1);
  await front.giveBack(3);
  expect(browser.front()).toBe(1);
});

test('a tab that got a new id is still known, a closed window is not', async () => {
  const browser = new FakeWindows().open(1);
  const front = await start();
  browser.tabs.set(9, { ...browser.tabs.get(1)!, id: 9 });
  browser.tabs.delete(1);
  browser.fire('replaced', 9, 1);
  browser.open(2, CONNECT_PAGE);
  expect(await front.before(2)).toBe(9);
  browser.open(3, undefined, { windowId: 2 });
  browser.fire('windowRemoved', 2);
  await front.before(2);
  expect(browser.stored.rechFrontTabs.map(([windowId]: [number]) => windowId)).toEqual([1]);
});
