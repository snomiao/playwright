/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// Sessions of one project share a tab group, and no session ever gets a tab of another one or of the user's by that.
// Against a stand-in for Chrome that tells of a tab's new group before the call that moved it is answered.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';

const NO_GROUP = -1;
const EXTENSION = 'chrome-extension://test';

// The worker's waiting times, ten times as fast. A worker that Chrome stops takes its timers with it.
const timers = new Set<ReturnType<typeof setTimeout>>();
const { setTimeout: realSetTimeout } = globalThis;
beforeAll(() => {
  globalThis.setTimeout = ((fn: any, ms = 0, ...args: any[]) => {
    const timer = realSetTimeout(fn, ms / 10, ...args);
    timers.add(timer);
    return timer;
  }) as typeof setTimeout;
});
const stopTimers = () => {
  timers.forEach(timer => clearTimeout(timer));
  timers.clear();
};
afterEach(async () => {
  browser.step = () => {};
  browser.dragging = false;
  await settle(0);
  stopTimers();
});
afterAll(() => { globalThis.setTimeout = realSetTimeout; });

type Tab = { id: number; url: string; windowId: number; index: number; groupId: number; active: boolean; pinned: boolean; discarded: boolean; openerTabId?: number };
type Group = { id: number; windowId: number; title: string; color: string };

const never = () => new Promise<never>(() => {});

// Chrome's answers and events reach the worker one by one, in the order in which things happened.
const deliver = (fn: () => void) => void setImmediate(fn);
const inOrder = (api: any): any => Object.fromEntries(Object.entries(api).map(([name, value]: [string, any]) => {
  if (value?.constructor.name === 'AsyncFunction') {
    return [name, async (...args: any[]) => await value(...args).then(
        (result: any) => new Promise(resolve => deliver(() => resolve(result))),
        (error: any) => new Promise((_, reject) => deliver(() => reject(error))))];
  }
  return [name, value && typeof value === 'object' ? inOrder(value) : value];
}));

class FakeChrome {
  tabs = new Map<number, Tab>();
  groups = new Map<number, Group>();
  stored: any = {};
  debugged = new Set<number>();
  removed: number[] = [];
  // The user holds a tab: Chrome moves none then.
  dragging = false;
  // Called before (`group`) and after (`grouped`) each step. What it returns is waited for.
  step: (name: string, arg?: any) => unknown = () => {};
  private _nextGroup = 10;
  private _nextTab = 900;
  private _listeners = new Map<string, Set<(...args: any[]) => void>>();

  start() {
    this._listeners.clear();
    this.debugged = new Set(this.debugged);
    const event = (name: string) => ({
      addListener: (l: any) => this._listeners.set(name, (this._listeners.get(name) ?? new Set()).add(l)),
      removeListener: (l: any) => this._listeners.get(name)?.delete(l),
    });
    const checkDrag = () => {
      if (this.dragging)
        throw new Error('Tabs cannot be edited right now (user may be dragging a tab).');
    };
    const group = (id: number) => {
      if (!this.groups.has(id))
        throw new Error(`No group with id: ${id}.`);
      return this.groups.get(id)!;
    };
    (globalThis as any).chrome = inOrder({
      runtime: { id: 'test', onMessage: event('message'), onStartup: event('startup'), onInstalled: event('installed'), getURL: (p: string) => `${EXTENSION}/${p}`, getManifest: () => ({ version: '0' }), getPlatformInfo: async () => ({ os: 'mac' }) },
      action: { onClicked: event('clicked'), setBadgeText: async () => {}, setTitle: async () => {}, setBadgeBackgroundColor: async () => {} },
      alarms: { onAlarm: event('alarm'), create: async () => {}, clear: async () => {} },
      idle: { queryState: async () => 'idle' },
      storage: {
        local: { get: async (key: string) => structuredClone({ [key]: this.stored[key] }), set: async (value: any) => {
          const copy = structuredClone(value);
          await this.step('save', copy);
          Object.assign(this.stored, copy);
        }, remove: async () => {} },
        session: { get: async () => ({}), set: async () => {} },
      },
      windows: { get: async () => ({ state: 'normal' }), getAll: async () => [{ tabs: [...this.tabs.values()] }], update: async () => {}, onRemoved: event('windowRemoved') },
      tabGroups: {
        query: async (q: any) => [...this.groups.values()].filter(g => Object.keys(q).every(key => (g as any)[key] === q[key])).map(g => ({ ...g })),
        get: async (id: number) => ({ ...group(id) }),
        update: async (id: number, look: any) => {
          await this.step('update', id);
          checkDrag();
          Object.assign(group(id), look);
        },
      },
      tabs: {
        onCreated: event('created'), onRemoved: event('removed'), onUpdated: event('updated'), onReplaced: event('replaced'), onActivated: event('activated'),
        get: async (id: number) => {
          await this.step('get', id);
          return this.tab(id);
        },
        query: async (q: any = {}) => [...this.tabs.values()].filter(t => ['groupId', 'windowId', 'active'].every(key => q[key] === undefined || (t as any)[key] === q[key])).map(t => ({ ...t })),
        create: async ({ url = '', windowId = 1 }: any) => this.add(this._nextTab++, { url, windowId }),
        update: async (id: number) => this.tab(id),
        group: async ({ groupId, tabIds, createProperties }: { groupId?: number, tabIds: number[], createProperties?: { windowId: number } }) => {
          await this.step('group', tabIds);
          checkDrag();
          const id = groupId ?? this._nextGroup++;
          if (groupId === undefined)
            this.groups.set(id, { id, windowId: createProperties!.windowId, title: '', color: 'blue' });
          const { windowId } = group(id);
          for (const tabId of tabIds)
            this.change(tabId, { groupId: id, windowId });
          await this.step('grouped', id);
          return id;
        },
        ungroup: async (tabIds: number | number[]) => {
          checkDrag();
          for (const id of [tabIds].flat())
            this.change(id, { groupId: NO_GROUP });
        },
        discard: async (id: number) => { this.tabs.get(id)!.discarded = true; return this.tab(id); },
        remove: async (tabIds: number | number[]) => {
          for (const id of [tabIds].flat())
            this.remove(id);
        },
      },
      scripting: { executeScript: async ({ func }: any) => [{ result: String(func).includes('rechTypedAt') ? 0 : true }] },
      debugger: {
        onEvent: event('debugger'), onDetach: event('detached'), getTargets: async () => [], sendCommand: async () => ({}),
        attach: async ({ tabId }: any) => {
          this.tab(tabId);
          if (this.debugged.has(tabId))
            throw new Error(`Another debugger is already attached to the tab with id: ${tabId}.`);
          this.debugged.add(tabId);
        },
        detach: async ({ tabId }: any) => {
          await this.step('detach', tabId);
          if (!this.debugged.delete(tabId))
            throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
        },
      },
      webNavigation: { onCreatedNavigationTarget: event('navigationTarget') },
    });
  }

  tab(id: number): Tab {
    if (!this.tabs.has(id))
      throw new Error(`No tab with id: ${id}.`);
    return { ...this.tabs.get(id)! };
  }

  fire(name: string, ...args: any[]) {
    deliver(() => {
      for (const listener of [...this._listeners.get(name) ?? []])
        listener(...args);
    });
  }

  add(id: number, o: Partial<Tab> = {}): Tab {
    this.tabs.set(id, { id, url: `https://a.test/${id}`, windowId: 1, index: id, groupId: NO_GROUP, active: false, pinned: false, discarded: false, ...o });
    this.fire('created', this.tab(id));
    return this.tab(id);
  }

  remove(id: number) {
    const { windowId } = this.tab(id);
    this.tabs.delete(id);
    this.removed.push(id);
    this._dropEmptyGroups();
    if (this.debugged.delete(id))
      this.fire('detached', { tabId: id }, 'target_closed');
    this.fire('removed', id, { windowId, isWindowClosing: false });
  }

  change(id: number, change: Partial<Tab>) {
    Object.assign(this.tabs.get(id)!, change);
    this._dropEmptyGroups();
    this.fire('updated', id, change, this.tab(id));
  }

  private _dropEmptyGroups() {
    for (const id of this.groups.keys()) {
      if (![...this.tabs.values()].some(tab => tab.groupId === id))
        this.groups.delete(id);
    }
  }

  // As Chrome does it for a page's popup: it is in the page's group from the start, without an event about that, and
  // names the tab in front as its opener.
  popup(sourceTabId: number, tabId: number, front = sourceTabId, o: Partial<Tab> = {}) {
    this.add(tabId, { groupId: this.tab(sourceTabId).groupId, openerTabId: front, ...o });
    this.fire('navigationTarget', { sourceTabId, tabId, url: '' });
  }

  groupOf = (id: number) => this.groups.get(this.tabs.get(id)?.groupId ?? NO_GROUP);
  titleOf = (id: number) => this.groupOf(id)?.title;
  titles = () => [...this.groups.values()].map(group => group.title).sort();
}

let browser: FakeChrome;
let profile: any;

// Chrome starts the extension's worker, or stops the one before it and starts another. That one must have nothing under
// way then, except a call that `never` holds up: it would go on in the new one's Chrome.
async function startWorker() {
  stopTimers();
  browser.start();
  const { PlaywrightExtension } = await import('../../packages/extension/src/background');
  profile = new PlaywrightExtension();
  profile._cleanupPromise = Promise.resolve();
  await profile._ownedTabs.ready;
}

beforeAll(async () => {
  new FakeChrome().start();
  await import('../../packages/extension/src/background');
  await Bun.sleep(10);
});

beforeEach(async () => {
  browser = new FakeChrome();
  await startWorker();
});

// Until everything has happened that was under way.
const settle = async (ms = 25) => {
  await Bun.sleep(ms);
  const { projects } = profile._ownedTabs;
  for (let queue; queue !== projects._queue; await Bun.sleep(10)) {
    queue = projects._queue;
    await queue;
  }
};
const until = async (ok: () => unknown) => {
  for (let i = 0; i < 300 && !ok(); i++)
    await Bun.sleep(10);
};
const once = (when: (name: string, arg: any) => boolean, what: (arg: any) => unknown) => {
  let done = false;
  return (name: string, arg: any) => {
    if (done || !when(name, arg))
      return;
    done = true;
    return what(arg);
  };
};

const PROJECT = { key: 'project-key-1', name: 'shop' };
const owned = () => profile._ownedTabs;

type Options = { tab?: number, windowId?: number, pick?: number, again?: boolean, project?: typeof PROJECT | null, graceMs?: number, clientName?: string };

// A session whose relay attaches to every tab it hears of, as ours does.
async function open(name: string, { tab, windowId = 1, pick, again = false, project = PROJECT, graceMs = 600_000, clientName = name }: Options = {}) {
  const session = { session: `session-${name}`, graceMs, policy: 'all' as const, ...project && { project } };
  const relayUrl = `ws://127.0.0.1/${name}-${Math.random()}`;
  const { RelayConnection } = await import('../../packages/extension/src/relayConnection');
  const { ConnectedTabGroup } = await import('../../packages/extension/src/connectedTabGroup');
  const { detachFormerWorker } = await import('../../packages/extension/src/ownedTabs');
  const heard: number[] = [];
  let id = 0;
  const answers = new Map<number, (message: any) => void>();
  const send = (method: string, ...params: any[]) => new Promise<any>(resolve => {
    answers.set(++id, resolve);
    ws.onmessage({ data: JSON.stringify({ id, method, params }) });
  });
  const relay = { attaches: true };
  const ws: any = { readyState: 1, close() {}, send: (data: string) => {
    const message = JSON.parse(data);
    answers.get(message.id)?.(message);
    if (message.method !== 'chrome.tabs.onCreated')
      return;
    const tabId = message.params[0].id;
    heard.push(tabId);
    if (relay.attaches && !connection.attachedTabs.has(tabId))
      void send('chrome.debugger.attach', { tabId }, '1.3');
  } };
  const connection = new RelayConnection(ws, 2);
  const back = pick === undefined ? await profile._takeBack(session, relayUrl, again) : [];
  const waitingGroup = await ConnectedTabGroup.waitingFor(back, owned(), session as any);
  await Promise.all(waitingGroup?.theirs.map(theirs => detachFormerWorker(theirs.id!)) ?? []);
  const tabs = back.length ? back : [pick !== undefined ? browser.tab(pick) : browser.add(tab!, { windowId })];
  await profile._startSession(connection, { tabs, tookBack: !!back.length, waitingGroup, again, relayUrl, clientName, session, background: true, pickedByUser: pick !== undefined, takeLink: async () => {} });
  const group = [...profile._activeGroups].find((g: any) => g.owner.relayUrl === relayUrl) as any;
  return {
    group, connection, heard, relay, send,
    act: () => void send('chrome.debugger.sendCommand', { tabId: tabs[0].id }, 'Runtime.evaluate', {}),
    newTab: async () => {
      const { result: { id: tabId } } = await send('chrome.tabs.create', { url: 'about:blank' });
      await send('chrome.debugger.attach', { tabId }, '1.3');
      return tabId as number;
    },
    tabs: () => [...connection.attachedTabs].sort((a, b) => a - b),
    end: () => group.close('gone'),
  };
}

test('sessions that start at the same time share one group', async () => {
  const sessions = await Promise.all([1, 2, 3].map(tab => open(`s${tab}`, { tab })));
  await settle();
  expect(browser.groups.size).toBe(1);
  expect(browser.titles()).toEqual(['shop (3)']);
  expect([...browser.groups.values()][0].color).toBe('green');
  expect(sessions.map(s => s.tabs())).toEqual([[1], [2], [3]]);
  expect(sessions.map(s => s.group.connectedTabIds())).toEqual([[1], [2], [3]]);
});

test('sessions of another project, without one, or in another window have their own group', async () => {
  browser.add(4, { windowId: 2 });
  await Promise.all([open('a', { tab: 1 }), open('b', { tab: 2, project: { key: 'project-key-2', name: 'shop' } }), open('c', { tab: 3, project: null }), open('d', { pick: 4 })]);
  await settle();
  expect(new Set([1, 2, 3, 4].map(id => browser.tab(id).groupId)).size).toBe(4);
  expect([1, 2, 3, 4].map(browser.titleOf)).toEqual(['a', 'b', 'c', 'd']);
  expect(browser.tab(4).windowId).toBe(2);
});

test('the title counts sessions, not tabs, and one that is alone shows its name', async () => {
  const long = { key: 'project-key-1', name: 'a-project-with-a-very-long-name' };
  const a = await open('a', { tab: 1, project: long });
  await settle();
  await a.newTab();
  await settle();
  expect(browser.titles()).toEqual(['a']);
  const b = await open('b', { tab: 2, project: long });
  await settle();
  expect(browser.titles()).toEqual(['a-project-with-a-ver (2)']);
  // The same session once more is still one.
  const again = await open('b', { project: long });
  await settle();
  expect(b.connection.closed).toBe(true);
  expect(again.tabs()).toEqual([2]);
  expect(browser.titles()).toEqual(['a-project-with-a-ver (2)']);
  a.end();
  await settle();
  expect(browser.titleOf(2)).toBe('b');
});

test('a group that the user renamed keeps its name', async () => {
  await open('a', { tab: 1 });
  await settle();
  browser.groupOf(1)!.title = 'mine';
  await open('b', { tab: 2 });
  await settle();
  expect(browser.titles()).toEqual(['mine']);
});

test('a tab that a page of the session in the back opens is that session\'s, whatever Chrome names as its opener', async () => {
  const a = await open('a', { tab: 1 });
  await settle();
  const b = await open('b', { tab: 2 });
  await settle();
  a.act();
  b.act();
  browser.popup(2, 3, 1);
  // Its page is not attached yet when it opens the next one, as in a login.
  browser.popup(3, 4, 1);
  // A window of its own has no group.
  browser.popup(2, 5, 1, { groupId: NO_GROUP });
  await settle();
  expect(a.tabs()).toEqual([1]);
  expect(a.heard).toEqual([1]);
  expect(b.tabs()).toEqual([2, 3, 4, 5]);
  expect(owned().ofSession('session-b')).toEqual([2, 3, 4, 5]);
  expect(browser.titles()).toEqual(['shop (2)']);
  expect([3, 4, 5].map(browser.titleOf)).toEqual(['shop (2)', 'shop (2)', 'shop (2)']);
});

test('a tab that the user opens by a click in a session\'s page is attached to that session, and stays open', async () => {
  const a = await open('a', { tab: 1 });
  await settle();
  const b = await open('b', { tab: 2 });
  await settle();
  a.act();
  browser.popup(2, 3, 1);
  await settle();
  expect([a.tabs(), b.tabs()]).toEqual([[1], [2, 3]]);
  expect(owned().has(3)).toBe(false);
  b.end();
  await settle();
  expect([1, 2, 3].map(browser.titleOf)).toEqual(['a', 'closing', undefined]);
  expect(browser.debugged).toEqual(new Set([1]));
});

test('a tab that the user picks for a session is only that session\'s, and stays open after it', async () => {
  const a = await open('a', { tab: 1 });
  await settle();
  browser.add(5);
  const b = await open('b', { pick: 5 });
  await settle();
  expect([a.tabs(), b.tabs(), a.heard]).toEqual([[1], [5], [1]]);
  expect(browser.titleOf(5)).toBe('shop (2)');
  expect(owned().has(5)).toBe(false);
  b.end();
  await settle();
  expect(browser.tab(5).groupId).toBe(NO_GROUP);
  expect(browser.titleOf(1)).toBe('a');
});

test('a tab that the user drags in is for a session that is alone there, and nobody\'s when there are more', async () => {
  const a = await open('a', { tab: 1 });
  await settle();
  browser.add(5);
  browser.change(5, { groupId: browser.tab(1).groupId });
  await settle();
  expect(a.tabs()).toEqual([1, 5]);
  expect(owned().has(5)).toBe(false);

  const b = await open('b', { tab: 2 });
  await settle();
  browser.add(6);
  browser.change(6, { groupId: browser.tab(1).groupId });
  await settle();
  browser.change(6, { url: 'https://elsewhere.test/' });
  await settle();
  expect([a.tabs(), b.tabs()]).toEqual([[1, 5], [2]]);

  // Nobody's tab stays with the group as long as there is a session.
  a.end();
  await settle();
  expect([5, 6].map(browser.titleOf)).toEqual([undefined, 'b']);
  b.end();
  await settle();
  expect(browser.tab(6).groupId).toBe(NO_GROUP);
  expect(browser.removed).toEqual([]);
});

test('a tab that something else opened in the group is not a gift, until the user puts it there', async () => {
  const a = await open('a', { tab: 1 });
  await settle();
  const { groupId } = browser.tab(1);
  browser.add(5, { groupId });
  browser.fire('updated', 5, { groupId }, browser.tab(5));
  await settle();
  expect(a.tabs()).toEqual([1]);
  browser.change(5, { groupId: NO_GROUP });
  browser.change(5, { groupId });
  await settle();
  expect(a.tabs()).toEqual([1, 5]);
});

test('another client\'s connect page in the group is not attached', async () => {
  const a = await open('a', { tab: 1 });
  await settle();
  browser.add(5, { url: `${EXTENSION}/connect.html` });
  browser.change(5, { groupId: browser.tab(1).groupId });
  browser.popup(1, 6, 1, { url: `${EXTENSION}/connect.html` });
  await settle();
  expect(a.tabs()).toEqual([1]);
});

for (const way of ['straight', 'with a stop outside every group'] as const) {
  for (const state of ['connected', 'waiting', 'kept'] as const) {
    test(`a tab dragged into another session's group is not that session's (${way}, ${state})`, async () => {
      const a = await open('a', { tab: 1 });
      await settle();
      browser.popup(1, 3);
      a.act();
      browser.popup(1, 4);
      await settle();
      const b = await open('b', { tab: 2, project: { key: 'project-key-2', name: 'other' } });
      await settle();
      if (state === 'waiting') {
        a.end();
        await settle();
      } else if (state === 'kept') {
        await a.send('rechrome.endTabs', { keep: true });
        a.end();
        await settle();
      }
      for (const tabId of [3, 4]) {
        if (way !== 'straight')
          browser.change(tabId, { groupId: NO_GROUP });
        browser.change(tabId, { groupId: browser.tab(2).groupId });
      }
      await settle();
      expect(b.tabs()).toEqual([2]);
      expect(b.heard).toEqual([2]);
      expect(owned().driverOf(4)).toBeUndefined();
      if (state === 'connected') {
        expect(a.tabs()).toEqual([1]);
        // It can get them back.
        browser.change(4, { groupId: browser.tab(1).groupId });
        await settle();
        expect(a.tabs()).toEqual([1, 4]);
        expect(owned().has(4)).toBe(false);
      }
    });
  }
}

test('without a project, too, a connected session\'s tab is not taken by dragging it straight over', async () => {
  const a = await open('a', { tab: 1, project: null });
  await settle();
  await a.newTab();
  await settle();
  const b = await open('b', { tab: 2, project: null });
  await settle();
  browser.change(1, { groupId: browser.tab(2).groupId });
  await settle();
  expect([a.tabs(), b.tabs(), b.heard]).toEqual([[900], [2], [2]]);
});

test('a session that is lost takes only its own tabs to "closing", one group per window', async () => {
  const a = await open('a', { tab: 1 });
  const b = await open('b', { tab: 2 });
  await settle();
  a.act();
  browser.popup(1, 3);
  await settle();
  const other = browser.tab(1).groupId;
  browser.add(6);
  browser.change(6, { groupId: other });
  browser.popup(1, 4); // Chrome has just created it
  await new Promise(resolve => setImmediate(resolve));
  a.end();
  await settle(60);
  expect([1, 3, 4].map(id => owned().isWaiting(id))).toEqual([true, true, true]);
  expect([1, 3, 4].map(browser.titleOf)).toEqual(['closing', 'closing', 'closing']);
  expect(new Set([1, 3, 4].map(id => browser.tab(id).groupId)).size).toBe(1);
  expect([2, 6].map(id => browser.tab(id).groupId)).toEqual([other, other]);
  expect(browser.titleOf(2)).toBe('b');
  expect(b.tabs()).toEqual([2]);

  // And it gets them back, into the project's group.
  const back = await open('a');
  await settle();
  expect(back.tabs()).toEqual([1, 3, 4]);
  expect([1, 2, 3, 4, 6].map(id => browser.tab(id).groupId)).toEqual([1, 2, 3, 4, 6].map(() => other));
  expect(browser.titles()).toEqual(['shop (2)']);
  expect(browser.removed).toEqual([]);
});

for (const when of ['save', 'group', 'grouped', 'update']) {
  test(`a session that comes back while its tabs are on their way to "closing" keeps them all (${when})`, async () => {
    const a = await open('a', { tab: 1 });
    const b = await open('b', { tab: 2 });
    await settle();
    await a.newTab();
    await settle();
    let back: Promise<Awaited<ReturnType<typeof open>>> | undefined;
    let moves = 0;
    const comeBack = once(name => name === when && owned().isWaiting(1), async () => {
      back = open('a');
      await Bun.sleep(5);
    });
    browser.step = (name, arg) => {
      moves += Number(name === 'group');
      return comeBack(name, arg);
    };
    a.end();
    await until(() => back);
    await settle(60);
    expect((await back!).tabs()).toEqual([1, 900]);
    expect(b.tabs()).toEqual([2]);
    expect(owned().ofSession('session-a').sort()).toEqual([1, 900]);
    expect(browser.titles()).toEqual(['shop (2)']);
    // Before the move has begun, there is nothing to take back.
    if (when === 'save')
      expect(moves).toBe(0);
    // Also if the worker is stopped now.
    await startWorker();
    expect(owned().ofSession('session-a').sort()).toEqual([1, 900]);
  });
}

test('a worker that is stopped between the move and its record doesn\'t take it for the user\'s doing, either way', async () => {
  let a = await open('a', { tab: 1 });
  await open('b', { tab: 2 });
  await settle();
  const { groupId } = browser.tab(1);
  let isStopped = false;
  const stop = () => once(name => name === 'grouped', () => {
    isStopped = true;
    return never();
  });
  browser.step = stop();
  a.end();
  await until(() => isStopped);
  browser.step = () => {};
  expect(browser.tab(1).groupId).not.toBe(groupId);
  await startWorker();
  expect(owned().ofSession('session-a')).toEqual([1]);

  isStopped = false;
  browser.step = stop();
  a = await open('a');
  await until(() => isStopped);
  browser.step = () => {};
  expect(browser.tab(1).groupId).toBe(groupId);
  await startWorker();
  expect(owned().ofSession('session-a')).toEqual([1]);
  expect(owned().ofSession('session-b')).toEqual([2]);
});

test('a worker that is stopped while a session comes back in the middle of the move doesn\'t lose the tab either', async () => {
  const a = await open('a', { tab: 1 });
  await open('b', { tab: 2 });
  await settle();
  let isBack = false;
  browser.step = once(name => name === 'grouped', async () => {
    await open('a');
    isBack = true;
    return never();
  });
  a.end();
  await until(() => isBack);
  await startWorker();
  expect(owned().ofSession('session-a')).toEqual([1]);
});

test('after a restart of the worker, each session gets only its own tabs', async () => {
  const a = await open('a', { tab: 1 });
  await open('b', { tab: 2 });
  await settle();
  browser.popup(2, 5); // the user clicked there
  await settle();
  const { groupId } = browser.tab(1);
  browser.add(6);
  browser.change(6, { groupId });
  browser.debugged.add(6); // DevTools or another extension
  await settle();
  expect(a.tabs()).toEqual([1]);

  await startWorker();
  const detached: number[] = [];
  browser.step = (name, tabId) => void (name === 'detach' && detached.push(tabId));
  expect(browser.titles()).toEqual(['shop (2)']);
  const [a2, b2] = [await open('a', { again: true }), await open('b', { again: true })];
  await settle();
  expect([a2.tabs(), b2.tabs()]).toEqual([[1], [2, 5]]);
  expect(detached).toEqual([5]);
  expect(browser.debugged).toEqual(new Set([1, 2, 5, 6]));
  expect(owned().has(5)).toBe(false);
  expect([1, 2, 5, 6].map(id => browser.tab(id).groupId)).toEqual([groupId, groupId, groupId, groupId]);
  expect(browser.titles()).toEqual(['shop (2)']);
});

test('after a restart, a tab that the user takes back before its session is there again is only theirs', async () => {
  await open('a', { tab: 1 });
  await settle();
  browser.popup(1, 5);
  await settle();
  await startWorker();
  browser.change(5, { groupId: NO_GROUP });
  await settle();
  const a = await open('a', { again: true });
  await settle();
  expect(a.tabs()).toEqual([1]);
  expect(browser.tab(5).groupId).toBe(NO_GROUP);
});

test('after a restart, a session that doesn\'t come back closes in one group, and nobody waits for a picked tab', async () => {
  const a = await open('a', { tab: 1 });
  await open('b', { tab: 2 });
  browser.add(5);
  await open('c', { pick: 5 });
  await settle();
  for (let i = 0; i < 4; i++)
    await a.newTab();
  await settle();
  await startWorker();
  await open('b', { again: true });
  await settle();
  expect(browser.tab(5).groupId).toBe(NO_GROUP);
  expect(owned().driverOf(5)).toBeUndefined();
  expect(browser.titles()).toEqual(['shop (2)']);
  await until(() => browser.titleOf(1) === 'closing');
  await settle();
  expect([1, 900, 901, 902, 903].map(id => browser.tab(id).groupId)).toEqual(Array(5).fill(browser.tab(1).groupId));
  expect(browser.titles()).toEqual(['b', 'closing']);
});

test('after a restart with nothing but a picked tab, that is only the user\'s', async () => {
  browser.add(5);
  await open('c', { pick: 5 });
  await settle();
  browser.add(6);
  browser.change(6, { groupId: browser.tab(5).groupId });
  await settle();
  await startWorker();
  await settle();
  expect([5, 6].map(id => browser.tab(id).groupId)).toEqual([NO_GROUP, NO_GROUP]);
  expect(browser.stored.rechTabs).toMatchObject({ tabs: [], given: [], kept: [5, 6] });
});

test('a session that is opened again lets go of what the user gave it, and of nothing else in the group', async () => {
  await open('a', { tab: 1 });
  await settle();
  browser.popup(1, 5);
  await settle();
  browser.add(6);
  await open('b', { pick: 6 });
  await settle();
  await startWorker();
  owned().give(6, { session: 'session-b' }); // as if it was just coming back
  const { groupId } = browser.tab(1);
  owned().setGroup(6, groupId);
  browser.change(6, { groupId });
  const a = await open('a');
  await settle();
  expect(a.tabs()).toEqual([1]);
  expect([5, 6].map(id => browser.tab(id).groupId)).toEqual([NO_GROUP, groupId]);
  expect(owned().driverOf(6)).toBe('session-b');
});

test('two groups of a project that are in one window by now become one when their sessions come back', async () => {
  await open('a', { tab: 1 });
  await settle();
  browser.add(3);
  await open('b', { tab: 2, windowId: 2 });
  await settle();
  browser.change(3, { groupId: browser.tab(1).groupId, url: `${EXTENSION}/status.html` }); // it stays nobody's
  await settle();
  expect(browser.titles()).toEqual(['a', 'b']);
  await startWorker();
  browser.groupOf(2)!.windowId = 1;
  browser.tabs.get(2)!.windowId = 1;
  await open('a', { again: true });
  await settle();
  const b = await open('b', { again: true });
  await settle();
  expect(b.tabs()).toEqual([2]);
  expect([1, 2, 3].map(browser.titleOf)).toEqual(['shop (2)', 'shop (2)', undefined]);
});

test('the group goes away before the next session\'s tab gets there', async () => {
  const a = await open('a', { tab: 1 });
  await settle();
  browser.step = once((name, tabIds) => name === 'group' && tabIds.includes(2), () => browser.remove(1));
  const b = await open('b', { tab: 2 });
  await settle();
  expect(browser.titleOf(2)).toBe('b');
  expect(b.group.connectedTabIds()).toEqual([2]);
  expect(a.connection.closed).toBe(true);
});

test('while the user drags a tab, a lost session\'s tabs move later, but not one that the user took meanwhile', async () => {
  const a = await open('a', { tab: 1 });
  await open('b', { tab: 2 });
  await settle();
  await a.newTab();
  await settle();
  browser.dragging = true;
  a.end();
  await settle(60);
  browser.change(1, { groupId: NO_GROUP });
  await settle(200);
  expect(browser.titleOf(900)).toBe('shop (2)');
  browser.dragging = false;
  await until(() => browser.titleOf(900) === 'closing');
  await settle();
  expect(browser.tab(1).groupId).toBe(NO_GROUP);
  expect(owned().driverOf(1)).toBeUndefined();
  expect(browser.titles()).toEqual(['b', 'closing']);
});

test('a drag at the end of the last session keeps no tab of the user\'s in its group', async () => {
  const a = await open('a', { tab: 1 });
  await settle();
  browser.add(5);
  browser.change(5, { groupId: browser.tab(1).groupId });
  await settle();
  browser.dragging = true;
  a.end();
  await settle(250);
  browser.dragging = false;
  await until(() => browser.tab(5).groupId === NO_GROUP && browser.titleOf(1) === 'closing');
  expect(browser.tab(5).groupId).toBe(NO_GROUP);
  expect(browser.titles()).toEqual(['closing']);
});

test('a session that starts during a drag is not ended by it, and joins the group later', async () => {
  browser.dragging = true;
  const a = await open('a', { tab: 1 });
  await settle(250);
  expect(a.tabs()).toEqual([1]);
  browser.dragging = false;
  await until(() => a.group.connectedTabIds().length);
  expect(browser.titles()).toEqual(['a']);
});

for (const [who, when] of [['first', 'grouped'], ['first', 'looked at'], ['first', 'update'], ['next', 'grouped']] as const) {
  test(`a session's ${who} tab that the user drags out while it is being put into the group is let go (${when})`, async () => {
    const a = await open('a', { tab: 1 });
    await settle();
    let tabId = 0;
    let looks = 0;
    const isTime = (name: string, id: number) => when === 'looked at' ? name === 'get' && id === tabId && browser.tab(id).groupId > -1 && ++looks === 2 : name === when;
    browser.step = once(isTime, () => browser.change(tabId, { groupId: NO_GROUP }));
    if (who === 'first') {
      tabId = 2;
      const b = await open('b', { tab: 2 });
      await settle();
      expect(b.connection.closed).toBe(true);
    } else {
      tabId = 900;
      await a.newTab();
      await settle();
    }
    expect(browser.tab(tabId).groupId).toBe(NO_GROUP);
    expect(browser.debugged).toEqual(new Set([1]));
    expect(owned().driverOf(tabId)).toBeUndefined();
    expect(a.tabs()).toEqual([1]);
    expect(a.group.holds(tabId)).toBe(false);
  });
}

test('a waiting tab that the user picks for another session is not given back to the lost one', async () => {
  const a = await open('a', { tab: 1 });
  await settle();
  await a.newTab();
  await settle();
  a.end();
  await settle();
  const b = await open('b', { pick: 1 });
  await settle();
  const back = await open('a');
  await settle();
  expect([back.tabs(), b.tabs()]).toEqual([[900], [1]]);
  expect([1, 900].map(browser.titleOf)).toEqual(['shop (2)', 'shop (2)']);
});

test('a tab that a connected session has can\'t be picked for another one', async () => {
  const a = await open('a', { tab: 1 });
  await settle();
  await expect(open('b', { pick: 1 })).rejects.toThrow('Another session is using this tab');
  await settle();
  expect(a.tabs()).toEqual([1]);
  expect(browser.titles()).toEqual(['a']);
  expect(profile._activeGroups.size).toBe(1);
});

test('a client that goes away before its picked tab is in the group leaves nothing behind', async () => {
  const a = await open('a', { tab: 1 });
  await settle();
  browser.add(5);
  const b = await open('b', { pick: 5 });
  b.end();
  await settle();
  expect(owned().driverOf(5)).toBeUndefined();
  expect(browser.tab(5).groupId).toBe(NO_GROUP);
  expect(browser.titles()).toEqual(['a']);

  // The same while Chrome is moving it.
  browser.add(6);
  browser.step = once((name, tabIds) => name === 'group' && tabIds.includes(6), () => c.end());
  const c = await open('c', { pick: 6 });
  await settle();
  expect(owned().driverOf(6)).toBeUndefined();
  expect(browser.tab(6).groupId).toBe(NO_GROUP);
  expect(browser.titles()).toEqual(['a']);
  expect(a.tabs()).toEqual([1]);
});

test('kept tabs leave the group with their session, and nobody\'s only with the last one', async () => {
  const a = await open('a', { tab: 1 });
  const b = await open('b', { tab: 2 });
  await settle();
  browser.add(6);
  browser.change(6, { groupId: browser.tab(1).groupId });
  await a.send('rechrome.endTabs', { keep: true });
  a.end();
  await settle();
  expect([1, 2, 6].map(browser.titleOf)).toEqual([undefined, 'b', 'b']);
  await b.send('rechrome.endTabs', { policy: 'all' });
  b.end();
  await settle();
  expect(browser.removed).toEqual([2]);
  expect(browser.tab(6).groupId).toBe(NO_GROUP);

  // The user disconnects all of them.
  await open('c', { tab: 11 });
  await open('d', { tab: 12 });
  await settle();
  profile._disconnect('User disconnected');
  await settle();
  expect([11, 12].map(id => browser.tab(id).groupId)).toEqual([NO_GROUP, NO_GROUP]);
  expect(browser.groups.size).toBe(0);
});

test('when the user ungroups the group, its tabs are theirs, and the sessions end', async () => {
  const [a, b] = [await open('a', { tab: 1 }), await open('b', { tab: 2 })];
  await settle();
  browser.change(1, { groupId: NO_GROUP });
  browser.change(2, { groupId: NO_GROUP });
  await settle();
  expect([a, b].map(s => s.connection.closed)).toEqual([true, true]);
  expect([1, 2].map(id => owned().driverOf(id))).toEqual([undefined, undefined]);
  expect(browser.debugged.size).toBe(0);
});

test('a tab that gets a new id while its move is waiting still goes to "closing"', async () => {
  const a = await open('a', { tab: 71 });
  await open('b', { tab: 2 });
  await settle();
  browser.step = once((name, stored) => name === 'save' && stored.rechTabs?.tabs.some((tab: any) => tab.moving), () => {
    browser.tabs.set(72, { ...browser.tab(71), id: 72 });
    browser.tabs.delete(71);
    browser.fire('replaced', 72, 71);
  });
  a.end();
  await until(() => browser.titleOf(72) === 'closing');
  await settle();
  expect(browser.titles()).toEqual(['b', 'closing']);
  expect(owned().ofSession('session-a')).toEqual([72]);
  expect(owned()._tabs.get(72)).toEqual(expect.objectContaining({ tabId: 72, groupId: browser.tab(72).groupId }));
  expect(owned()._tabs.get(72).moving).toBeUndefined();
  await startWorker();
  expect(owned().ofSession('session-a')).toEqual([72]);
});

test('a call that Chrome never answers holds up the other sessions only for a while', async () => {
  browser.step = once(name => name === 'group', never);
  const a = await open('a', { tab: 1 });
  const b = await open('b', { tab: 2 });
  await until(() => b.group.connectedTabIds().length);
  await until(() => a.group.connectedTabIds().length);
  await settle();
  expect([a.tabs(), b.tabs()]).toEqual([[1], [2]]);
  expect(browser.titles()).toEqual(['shop (2)']);
  expect(owned()._tabs.get(1).moving).toBeUndefined();
});

test('a tab that the user opens from one the session did not get back is theirs', async () => {
  const a = await open('a', { tab: 1 });
  await settle();
  await a.newTab();
  await settle();
  a.end();
  await settle();
  // The user is just turning to a tab that slept, so it doesn't answer.
  (globalThis as any).chrome.idle.queryState = async () => 'active';
  Object.assign(browser.tabs.get(900)!, { discarded: true, active: true });
  const back = await open('a');
  await settle();
  browser.tabs.get(900)!.discarded = false;
  back.act();
  browser.popup(900, 950);
  await settle();
  expect([back.tabs(), back.heard]).toEqual([[1], [1]]);
  expect(owned().driverOf(950)).toBeUndefined();
  await back.send('rechrome.endTabs', { policy: 'all' });
  await settle();
  expect(browser.removed).not.toContain(950);
});

test('a session that comes back without a project leaves the shared group, and the others\' tabs there alone', async () => {
  await open('a', { tab: 1 });
  await settle();
  browser.add(5);
  const b = await open('b', { pick: 5 });
  await settle();
  const old = await open('a', { project: null });
  await settle();
  expect([old.tabs(), old.heard, b.tabs()]).toEqual([[1], [1], [5]]);
  expect(browser.tab(1).groupId).not.toBe(browser.tab(5).groupId);
  old.end();
  await settle();
  expect(b.tabs()).toEqual([5]);
  expect(browser.titleOf(1)).toBe('closing');
  expect(browser.titleOf(5)).not.toBe('closing');
});

for (const isPicked of [false, true]) {
  test(`a tab that the user takes back while its session is connecting is not attached${isPicked ? ', and stays with the session they gave it to' : ''}`, async () => {
    await open('a', { tab: 1 });
    await settle();
    browser.popup(1, 5);
    await settle();
    await startWorker();
    browser.step = once((name, tabId) => name === 'detach' && tabId === 5, async () => {
      browser.change(5, { groupId: NO_GROUP });
      await Bun.sleep(5);
      if (isPicked)
        owned().give(5, { session: 'session-b' });
    });
    const a = await open('a', { again: true });
    await settle();
    expect([a.tabs(), a.heard]).toEqual([[1], [1]]);
    expect(owned().driverOf(5)).toBe(isPicked ? 'session-b' : undefined);
  });
}

test('a session that lets go of a tab leaves it to the one that the user gave it to', async () => {
  const a = await open('a', { tab: 1 });
  await settle();
  browser.popup(1, 5);
  await settle();
  owned().keep(5);
  owned().give(5, { session: 'session-b' });
  browser.change(5, { groupId: NO_GROUP });
  await settle();
  expect(a.tabs()).toEqual([1]);
  expect(owned().driverOf(5)).toBe('session-b');
});

// Longer than a step may take.
const late = () => once(name => name === 'group', () => Bun.sleep(700));

test('a lost session\'s tab still closes when Chrome is late with its move', async () => {
  const a = await open('a', { tab: 1 });
  await open('b', { tab: 2 });
  await settle();
  browser.step = late();
  a.end();
  await until(() => browser.titleOf(1) !== 'shop (2)');
  await settle(60);
  expect(owned().isWaiting(1)).toBe(true);
  expect(owned()._tabs.get(1)).toMatchObject({ groupId: browser.tab(1).groupId });
  expect(owned().isMoving(1)).toBe(false);
  // At once, not only when the step is tried again.
  expect(browser.titles()).toEqual(['b', 'closing']);
});

test('a session that is back when Chrome is late with moving its tab away keeps it, and it goes back into the group', async () => {
  const a = await open('a', { tab: 1 });
  await open('b', { tab: 2 });
  await settle();
  const { groupId } = browser.tab(1);
  browser.step = late();
  a.end();
  await Bun.sleep(100);
  const back = await open('a');
  await until(() => browser.tab(1).groupId !== groupId);
  await until(() => browser.tab(1).groupId === groupId);
  await settle();
  expect(back.connection.closed).toBe(false);
  expect(back.tabs()).toEqual([1]);
  expect(back.group.connectedTabIds()).toEqual([1]);
  expect(owned().driverOf(1)).toBe('session-a');
  expect(browser.titles()).toEqual(['shop (2)']);
  // From here on, a drag is the user's again.
  browser.change(1, { groupId: NO_GROUP });
  await settle();
  expect(back.connection.closed).toBe(true);
  expect(owned().driverOf(1)).toBeUndefined();
});

test('a session whose first move Chrome is late with ends up in the project\'s group', async () => {
  browser.step = late();
  const a = await open('a', { tab: 1 });
  const b = await open('b', { tab: 2 });
  await until(() => a.group.connectedTabIds().length && b.group.connectedTabIds().length);
  await settle();
  expect([a.tabs(), b.tabs()]).toEqual([[1], [2]]);
  expect(browser.titles()).toEqual(['shop (2)']);
});

test('a session that is lost before Chrome has done its late first move closes in a "closing" group', async () => {
  browser.step = late();
  const a = await open('a', { tab: 1 });
  await settle(20);
  a.end();
  await until(() => browser.titleOf(1) === 'closing');
  await settle();
  expect(browser.titles()).toEqual(['closing']);
  expect(owned().isWaiting(1)).toBe(true);
  expect(owned()._tabs.get(1).groupId).toBe(browser.tab(1).groupId);
});

for (const what of ['a lost session comes back', 'the other lost tabs close'] as const) {
  test(`${what} although Chrome doesn't say what a group looks like`, async () => {
    const a = await open('a', { tab: 1, graceMs: 1_000 });
    const b = await open('b', { tab: 2 });
    await settle();
    a.end();
    b.end();
    await settle();
    const { get } = chrome.tabGroups;
    chrome.tabGroups.get = () => {
      chrome.tabGroups.get = get;
      return never();
    };
    if (what === 'a lost session comes back') {
      const back = await Promise.race([open('a'), Bun.sleep(1_000)]);
      await settle();
      expect(back?.tabs()).toEqual([1]);
      return;
    }
    for (const tabId of [1, 2]) {
      owned()._tabs.get(tabId).lostAt = 1;
      await Promise.race([owned()._sweep(), Bun.sleep(1_000)]);
    }
    expect(browser.removed).toEqual([1, 2]);
  });
}

test('a drag that takes longer than two tries doesn\'t leave a session\'s tab in "closing"', async () => {
  const a = await open('a', { tab: 1 });
  await settle();
  a.end();
  await settle();
  browser.dragging = true;
  const back = await open('a');
  await Bun.sleep(1_100);
  expect(browser.titleOf(1)).toBe('closing');
  browser.dragging = false;
  await until(() => browser.titleOf(1) === 'a');
  expect(browser.titleOf(1)).toBe('a');
  expect(back.group.connectedTabIds()).toEqual([1]);
});

test('a tab that Chrome refuses to move is not tried again and again', async () => {
  let tries = 0;
  browser.step = name => {
    if (name === 'group') {
      ++tries;
      throw new Error('Tabs can only be moved to and from normal windows.');
    }
  };
  const a = await open('a', { tab: 1 });
  await Bun.sleep(1_200);
  expect(tries).toBe(1);
  expect(a.tabs()).toEqual([1]);
});

test('a lost session\'s tab that closes as they move doesn\'t hold back the others', async () => {
  const a = await open('a', { tab: 1 });
  await open('b', { tab: 2 });
  await settle();
  await a.newTab();
  await settle();
  browser.step = once(name => name === 'group', () => {
    browser.remove(1);
    throw new Error('No tab with id: 1.');
  });
  a.end();
  await settle(60);
  expect(browser.titleOf(900)).toBe('closing');
  expect(browser.titles()).toEqual(['b', 'closing']);
});

test('a tab of the user\'s doesn\'t stay in the "closing" group that a session came back from', async () => {
  await open('a', { tab: 1 });
  await settle();
  await startWorker();
  await until(() => browser.titleOf(1) === 'closing');
  await settle();
  browser.add(6);
  browser.change(6, { groupId: browser.tab(1).groupId });
  await settle();
  await open('a', { again: true });
  await settle();
  expect(browser.titleOf(1)).toBe('a');
  expect(browser.tab(6).groupId).toBe(NO_GROUP);
});

test('rech says which project a session belongs to', async () => {
  const { rechParams } = await import('../../packages/extension/src/ownedTabs');
  const session = { session: 'session-a', graceMs: 5, policy: 'all' };
  const parse = (project?: any) => rechParams(`${EXTENSION}/connect.html?${new URLSearchParams({ rech: JSON.stringify({ ...session, background: true, project }) })}`);
  const plain = { session: { ...session, fresh: false }, background: true };
  expect(parse(PROJECT)).toEqual({ session: { ...plain.session, project: PROJECT }, background: true } as any);
  expect(parse({ key: 'project-key-1', name: 'x'.repeat(99) }).session!.project!.name).toBe('x'.repeat(64));
  for (const wrong of [undefined, null, 7, 'text', {}, { key: 'short', name: 'x' }, { key: 'project-key-1' }, { key: 'project-key-1', name: '' }, { key: 'project key 1', name: 'x' }, { key: 7, name: 'x' }])
    expect(parse(wrong)).toEqual(plain as any);
});
