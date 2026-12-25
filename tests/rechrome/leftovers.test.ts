/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// Closing the tabs rech left behind (rechrome #184), against a stand-in for Chrome where a test can do something at
// any step of the search or of the closing: a session comes back, the user pins a tab, and so on.
import { afterEach, beforeAll, expect, test } from 'bun:test';

// `chrome` is the one of the test that runs, so no client may still be attaching when the next test starts.
const attaching: Promise<void>[] = [];
afterEach(async () => { await Promise.all(attaching.splice(0)); });

const EXTENSION = 'chrome-extension://test';
const TOKEN = 'synthetic-extension-token';
const NO_GROUP = -1;
const CLOSING = 7;
const CLIENT = 8;
// The tab that the extension opens itself.
const NEW = 500;

type Tab = { id: number; url: string; title: string; windowId: number; index: number; groupId: number; active: boolean; pinned: boolean; discarded: boolean; lastAccessed: number };
type Record = { session: string; graceMs: number; policy: string; tabId: number; groupId: number; openedAt: number; lostAt?: number };

const connectPage = (o: { attempt?: string | null, expires?: number } = {}) => {
  const url = new URL(`${EXTENSION}/connect.html`);
  url.searchParams.set('mcpRelayUrl', 'ws://127.0.0.1:12345/extension/synthetic-relay-path');
  if (o.attempt !== null)
    url.searchParams.set('attempt', o.attempt ?? '00000000-0000-4000-8000-000000000001');
  url.searchParams.set('expires', String(o.expires ?? 1_000_000));
  url.searchParams.set('token', TOKEN);
  return `${url.href}#synthetic-fragment`;
};

class FakeChrome {
  tabs = new Map<number, Tab>();
  history = new Map<number, { url: string, transitionType: string }[]>();
  typedAt = new Map<number, number>();
  removed: number[] = [];
  // Called before each step, with its name and tab. What it returns is waited for.
  step: (name: string, tabId?: number) => unknown = () => {};
  private _listeners = new Map<string, Set<(...args: any[]) => void>>();
  readonly api: any;

  constructor(records: Record[] = []) {
    const event = (name: string) => ({
      addListener: (l: any) => this._listeners.set(name, (this._listeners.get(name) ?? new Set()).add(l)),
      removeListener: (l: any) => this._listeners.get(name)?.delete(l),
    });
    const tab = (id: number) => {
      const found = this.tabs.get(id);
      if (!found)
        throw new Error(`No tab with id: ${id}.`);
      return { ...found };
    };
    this.api = {
      runtime: { id: 'test', onMessage: event('message'), onStartup: event('startup'), onInstalled: event('installed'), getURL: (p: string) => `${EXTENSION}/${p}`, getManifest: () => ({ version: '0' }), getPlatformInfo: async () => ({ os: 'mac' }) },
      action: { onClicked: event('clicked'), setBadgeText: async () => {}, setTitle: async () => {}, setBadgeBackgroundColor: async () => {} },
      alarms: { onAlarm: event('alarm'), create: async () => {}, clear: async () => {} },
      idle: { queryState: async () => 'idle' },
      storage: { local: { get: async () => ({ rechTabs: { tabs: records, kept: [] } }), set: async () => {} }, session: { get: async () => ({}), set: async () => {} } },
      windows: { get: async () => ({ state: 'normal' }), getAll: async () => [{ tabs: [...this.tabs.values()] }], onRemoved: event('windowRemoved') },
      tabGroups: { query: async () => [{ id: CLOSING }], get: async (id: number) => id === CLOSING ? { id, color: 'grey', title: 'closing' } : { id, color: 'blue', title: 'mine' }, update: async () => {} },
      tabs: {
        onRemoved: event('removed'), onReplaced: event('replaced'), onUpdated: event('updated'), onActivated: event('activated'), onCreated: event('created'),
        query: async (q: any = {}) => [...this.tabs.values()].filter(t => ['groupId', 'windowId', 'active'].every(key => q[key] === undefined || (t as any)[key] === q[key])).map(t => ({ ...t })),
        get: async (id: number) => { await this.step('get', id); return tab(id); },
        create: async ({ url, active }: any) => { this.add(NEW, url, { active }); return tab(NEW); },
        update: async (id: number, o: any) => this.change(id, o),
        group: async ({ tabIds }: { tabIds: number[] }) => { await this.step('group', tabIds[0]); tabIds.forEach(id => this.change(id, { groupId: CLIENT })); return CLIENT; },
        ungroup: async (ids: number[]) => [ids].flat().forEach(id => this.change(id, { groupId: NO_GROUP })),
        discard: async (id: number) => { await this.step('discard', id); this.tabs.get(id)!.discarded = true; return tab(id); },
        remove: async (id: number) => { await this.step('remove', id); this.tabs.delete(id); this.removed.push(id); this.fire('removed', id); },
      },
      scripting: { executeScript: async ({ target: { tabId }, func }: any) => {
        await this.step('ask', tabId);
        const asks = String(func);
        const result = asks.includes('visibilityState') ? this.tabs.get(tabId)!.active ? 'visible' : 'hidden' : asks.includes('rechTypedAt ??') ? this.typedAt.get(tabId) ?? 0 : true;
        return [{ result }];
      } },
      debugger: {
        onEvent: event('debugger'), onDetach: event('debuggerDetached'),
        getTargets: async () => [],
        attach: async () => {}, detach: async () => {},
        sendCommand: async ({ tabId }: any, method: string) => {
          await this.step(method, tabId);
          return method === 'Page.getNavigationHistory' ? { entries: this.history.get(tabId) ?? [] } : {};
        },
      },
      webNavigation: { onCreatedNavigationTarget: event('navigationTarget') },
    };
    (globalThis as any).chrome = this.api;
  }

  fire(name: string, ...args: any[]) {
    for (const listener of [...this._listeners.get(name) ?? []])
      listener(...args);
  }

  add(id: number, url: string, o: Partial<Tab> = {}): this {
    this.tabs.set(id, { id, url, title: `Page ${id}`, windowId: 1, index: id, groupId: NO_GROUP, active: false, pinned: false, discarded: false, lastAccessed: id, ...o });
    return this;
  }

  // A tab from before there was a list: its history starts with rech's connect page.
  addOld(id: number, url: string, o: Partial<Tab> = {}, first = connectPage()): this {
    this.history.set(id, [{ url: first, transitionType: 'auto_toplevel' }, { url, transitionType: 'typed' }]);
    return this.add(id, url, o);
  }

  // As Chrome does it when a tab is moved, pinned, navigated or brought to the front.
  change(id: number, change: Partial<Tab>) {
    Object.assign(this.tabs.get(id)!, change, change.active ? { lastAccessed: Date.now() } : {});
    this.fire('updated', id, change, { ...this.tabs.get(id)! });
  }

  // The user goes to the tab, does something in it, and leaves it again.
  visit(id: number, change: Partial<Tab> = {}) {
    this.change(id, { active: true });
    this.change(id, change);
    this.change(id, { active: false });
  }
}

// The module starts an extension of its own when it is loaded. It gets a Chrome without tabs.
beforeAll(async () => {
  new FakeChrome();
  await import('../../packages/extension/src/background');
  await Bun.sleep(10);
});

// Its time is up, but the tab is still there, as when the user was looking at it.
const lostRecord = (tabId: number, session = 'session-a'): Record => ({ session, graceMs: 600_000, policy: 'all', tabId, groupId: CLOSING, openedAt: 1, lostAt: Date.now() - 700_000 });
const justLost = (tabId: number): Record => ({ ...lostRecord(tabId), lostAt: Date.now() });

// Without `timers`, only the test closes tabs whose time is up.
async function start(browser: FakeChrome, { timers = false } = {}) {
  const { PlaywrightExtension } = await import('../../packages/extension/src/background');
  const { ConnectedTabGroup } = await import('../../packages/extension/src/connectedTabGroup');
  const profile: any = new PlaywrightExtension();
  if (!timers)
    profile._ownedTabs._wake = () => {};
  await profile._ownedTabs.ready;
  const asking = 999;
  browser.add(asking, connectPage({ expires: Date.now() + 30_000 }), { active: true, windowId: 2 });
  const connection: any = { didInitialize() {} };
  await profile._listLeftovers(connection, asking);
  return {
    profile,
    // A client that got these tabs. Attaching to them takes Chrome a moment.
    connect: async (tabIds: number[], owner?: any) => {
      const client: any = { attachedTabs: new Set(), didInitialize() {}, detachTab() {}, attachTab(tab: Tab) {
        attaching.push(new Promise(done => setTimeout(() => { client.attachedTabs.add(tab.id); client.ontabattached(tab.id); setTimeout(done); })));
      } };
      const group = new ConnectedTabGroup(client, tabIds.map(id => ({ ...browser.tabs.get(id)! })) as any, 'client', owner && { tabs: profile._ownedTabs, session: owner, relayUrl: '' });
      group.onclose = () => profile._activeGroups.delete(group);
      profile._activeGroups.add(group);
      return client;
    },
    leftovers: async (close?: 'all' | number[]) => await connection.oncommand('rechrome.leftovers', { close }) as { tabs: { id: number, url: string, title: string, openedAt?: number, closed?: boolean }[], report?: any },
    takeBack: async (session = 'session-a') => (await profile._ownedTabs.takeBack(session)).map((tab: Tab) => tab.id) as number[],
  };
}

// At most 3 s. What is still not so by then fails the check that follows.
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 300 && !ok(); i++)
    await Bun.sleep(10);
};

const once = (when: (name: string, tabId?: number) => boolean, what: () => unknown) => {
  let done = false;
  return (name: string, tabId?: number) => {
    if (done || !when(name, tabId))
      return;
    done = true;
    return what();
  };
};

// While the history of tab 50 is being read, long after every other tab was looked at.
const duringTheSearch = (what: () => unknown) => once((name, tabId) => name === 'Page.getNavigationHistory' && tabId === 50, async () => {
  await Bun.sleep(20);
  await what();
});

for (const close of ['all', [1]] as const) {
  const how = close === 'all' ? 'all' : 'by number';

  test(`a session that comes back during the search keeps its tab (${how})`, async () => {
    const browser = new FakeChrome([lostRecord(1)]).add(1, 'https://a.test/', { groupId: CLOSING }).add(50, 'https://user.test/');
    const { leftovers, takeBack } = await start(browser);
    let back: number[] = [];
    browser.step = duringTheSearch(async () => back = await takeBack());
    const { tabs, report } = await leftovers(close as any);
    expect(back).toEqual([1]);
    expect(browser.removed).toEqual([]);
    expect(tabs).toEqual([]);
    expect(report).toMatchObject({ total: 0, closed: 0, failed: 0, visible: 0 });
  });

  for (const [what, act] of Object.entries({
    'is pinned': (browser: FakeChrome) => browser.change(1, { pinned: true }),
    'is dragged into a group': (browser: FakeChrome) => browser.change(1, { groupId: 3 }),
    'is picked by a client that connects': (_: FakeChrome, host: Awaited<ReturnType<typeof start>>) => host.profile._connecting.add([60, 1]),
    'is given to a client': (_: FakeChrome, host: Awaited<ReturnType<typeof start>>) => { void host.connect([1]); },
    'is kept': (_: FakeChrome, host: Awaited<ReturnType<typeof start>>) => host.profile._ownedTabs.keep(1),
  })) {
    test(`a tab that ${what} during the search stays (${how})`, async () => {
      const browser = new FakeChrome().addOld(1, 'https://a.test/').add(50, 'https://user.test/');
      const host = await start(browser);
      browser.step = duringTheSearch(() => act(browser, host));
      const { tabs } = await host.leftovers(close as any);
      expect(browser.removed).toEqual([]);
      expect(tabs).toEqual([]);
    });
  }

  for (const [what, act] of Object.entries({
    'turns to': (browser: FakeChrome) => browser.change(1, { active: true }),
    'visits': (browser: FakeChrome) => browser.visit(1),
    'goes to another page in': (browser: FakeChrome) => browser.visit(1, { url: 'https://elsewhere.test/' }),
  })) {
    test(`a tab that the user ${what} during the search stays, and the answer says so (${how})`, async () => {
      const browser = new FakeChrome().addOld(1, 'https://a.test/').add(50, 'https://user.test/');
      const { leftovers } = await start(browser);
      browser.step = duringTheSearch(() => act(browser));
      const { tabs, report } = await leftovers(close as any);
      expect(browser.removed).toEqual([]);
      expect(tabs.map(tab => [tab.id, tab.closed])).toEqual([[1, false]]);
      expect(report).toMatchObject({ total: 1, closed: 0, failed: 0, visible: 1 });
    });
  }

  test(`a page that goes elsewhere by itself during the search is still a leftover (${how})`, async () => {
    const browser = new FakeChrome().addOld(1, 'https://a.test/').add(50, 'https://user.test/');
    const { leftovers } = await start(browser);
    browser.step = duringTheSearch(() => browser.change(1, { url: 'https://a.test/#next' }));
    expect((await leftovers(close as any)).tabs.map(tab => [tab.id, tab.closed])).toEqual([[1, true]]);
    expect(browser.removed).toEqual([1]);
  });

  test(`a waiting tab that the user typed in is theirs (${how})`, async () => {
    const browser = new FakeChrome([lostRecord(1)]).add(1, 'https://a.test/', { groupId: CLOSING });
    browser.typedAt.set(1, Date.now() + 5_000);
    const { leftovers } = await start(browser);
    expect((await leftovers(close as any)).tabs).toEqual([]);
    expect(browser.removed).toEqual([]);
    expect(browser.tabs.get(1)!.groupId).toBe(NO_GROUP);
  });
}

test('each tab is looked at again when its turn comes, not only after the search', async () => {
  const browser = new FakeChrome([{ ...lostRecord(2, 'session-b'), openedAt: Date.now() }]).addOld(1, 'https://a.test/').add(2, 'https://b.test/', { groupId: CLOSING })
      .addOld(3, 'https://c.test/').addOld(4, 'https://d.test/').addOld(5, 'https://e.test/');
  const { leftovers, takeBack, connect } = await start(browser);
  let back: number[] = [];
  browser.step = once((name, tabId) => name === 'remove' && tabId === 1, async () => {
    back = await takeBack('session-b');
    browser.change(3, { pinned: true });
    void connect([4]);
  });
  const { tabs, report } = await leftovers('all');
  expect(back).toEqual([2]);
  expect(browser.removed.sort()).toEqual([1, 5]);
  expect(tabs.map(tab => [tab.id, tab.closed]).sort()).toEqual([[1, true], [5, true]]);
  expect(report).toMatchObject({ total: 2, closed: 2 });
});

test('a tab that is closing is not given back, and one that was given back is not closed', async () => {
  const browser = new FakeChrome([lostRecord(1), lostRecord(2)]).add(1, 'https://a.test/', { groupId: CLOSING }).add(2, 'https://b.test/', { groupId: CLOSING });
  const { leftovers, takeBack } = await start(browser);
  let back: Promise<number[]> | undefined;
  browser.step = once(name => name === 'discard', () => { back = takeBack(); });
  const { tabs } = await leftovers('all');
  expect(await back).toEqual([2]);
  expect(browser.removed).toEqual([1]);
  expect(tabs.map(tab => tab.id)).toEqual([1]);
});

test('who picks a tab in use by its number gets it closed; "all" leaves it', async () => {
  const browser = new FakeChrome().addOld(1, 'https://a.test/', { active: true });
  const { leftovers } = await start(browser);
  expect((await leftovers('all')).report).toMatchObject({ total: 1, closed: 0, visible: 1 });
  expect(browser.removed).toEqual([]);
  expect((await leftovers([1])).tabs.map(tab => tab.closed)).toEqual([true]);
});

test('a connect page is listed once nobody can connect through it any more, without what its address holds', async () => {
  const browser = new FakeChrome([{ ...lostRecord(1), openedAt: 5 }])
      .add(1, connectPage(), { groupId: CLOSING, title: connectPage() }) // its session was lost before it went anywhere
      .add(2, connectPage()) // nobody connected in time
      .add(3, connectPage({ expires: Date.now() + 20_000 })) // a session that is just opening
      .add(4, connectPage({ attempt: null })) // another Playwright client's
      .addOld(5, 'https://a.test/', {}, connectPage({ attempt: null })); // and one of its tabs
  const { leftovers } = await start(browser);
  const listed = await leftovers();
  expect(listed.tabs.map(tab => [tab.id, tab.url, tab.title])).toEqual([[1, `${EXTENSION}/connect.html`, ''], [2, `${EXTENSION}/connect.html`, '']]);
  expect(JSON.stringify(listed)).not.toMatch(/synthetic/);
  const closed = await leftovers('all');
  expect(browser.removed.sort()).toEqual([1, 2]);
  expect(JSON.stringify(closed)).not.toMatch(/synthetic/);
});

test('a tab that a session opened without the connect page is known by how its history starts', async () => {
  const startPage = (opened: number, extension = EXTENSION) => `${extension}/session.html?opened=${opened}`;
  const browser = new FakeChrome()
      .addOld(1, 'https://a.test/', {}, startPage(1_000_000))
      .add(2, startPage(1_000_001)) // its session was lost before it went anywhere
      .add(3, startPage(Date.now())) // a session that is just opening
      .addOld(4, 'https://a.test/', {}, 'about:blank') // the user's
      .addOld(5, 'https://a.test/', {}, startPage(1_000_002, 'chrome-extension://other'));
  const { leftovers } = await start(browser);
  expect((await leftovers()).tabs.map(tab => [tab.id, tab.url, tab.openedAt])).toEqual([[1, 'https://a.test/', 1_000_000], [2, `${EXTENSION}/session.html`, 1_000_001]]);
});

test('a tab the user drags out of a session while its others close stays', async () => {
  const browser = new FakeChrome().add(1, 'https://a.test/').add(2, 'https://b.test/').add(3, 'https://c.test/');
  const { connect } = await start(browser);
  const client = await connect([1, 2, 3], { session: 'session-a', graceMs: 600_000, policy: 'all' });
  await Bun.sleep(10);
  expect([1, 2, 3].map(id => browser.tabs.get(id)!.groupId)).toEqual([CLIENT, CLIENT, CLIENT]);
  browser.step = once((name, tabId) => name === 'remove' && tabId === 1, () => browser.change(2, { groupId: NO_GROUP }));
  expect(await client.oncommand('rechrome.endTabs', {})).toMatchObject({ total: 2, closed: 2, failed: 0, visible: 0 });
  expect(browser.removed).toEqual([1, 3]);
});

test('when the time of a lost session is up, a tab the user turned to while others closed stays', async () => {
  const due = (tabId: number) => ({ ...lostRecord(tabId), graceMs: 0, lostAt: Date.now() - 60_000 });
  const browser = new FakeChrome([due(1), due(2), due(3)]).add(1, 'https://a.test/', { groupId: CLOSING }).add(2, 'https://b.test/', { groupId: CLOSING }).add(3, 'https://c.test/', { groupId: CLOSING });
  browser.api.idle.queryState = async () => 'active';
  browser.step = once((name, tabId) => name === 'remove' && tabId === 1, () => {
    browser.typedAt.set(2, Date.now());
    browser.change(3, { active: true });
  });
  const { profile } = await start(browser);
  await profile._ownedTabs._sweep();
  expect(browser.removed).toEqual([1]);
});

test('a session that was closed after it got lost starts without its old tabs, and they still close', async () => {
  const browser = new FakeChrome([justLost(71), justLost(72)]).add(71, 'https://a.test/', { groupId: CLOSING }).add(72, 'https://b.test/', { groupId: CLOSING });
  const { profile, takeBack } = await start(browser);
  expect(await profile._takeBack({ session: 'session-a', graceMs: 600_000, policy: 'all', fresh: true }, '')).toEqual([]);
  expect(await takeBack()).toEqual([]); // nor does a later connection get them
  for (const tab of profile._ownedTabs._tabs.values())
    tab.lostAt = Date.now() - 700_000;
  for (let i = 0; i < 100 && browser.removed.length < 2; i++) {
    await profile._ownedTabs._sweep(); // returns at once while takeBack()'s own is still running
    await Bun.sleep(10);
  }
  expect(browser.removed.sort()).toEqual([71, 72]);
});

test('a waiting time longer than a timer can hold does not keep the worker busy', async () => {
  const browser = new FakeChrome([{ ...justLost(71), graceMs: 30 * 24 * 3600_000 }]).add(71, 'https://a.test/', { groupId: CLOSING });
  let alarms = 0;
  browser.api.alarms.create = async () => { ++alarms; };
  await start(browser, { timers: true });
  await Bun.sleep(300);
  expect(alarms).toBeGreaterThan(0);
  expect(alarms).toBeLessThan(10);
  expect(browser.removed).toEqual([]);
});

test('"all" leaves the tabs of a session that was just lost: it can still come back for them', async () => {
  const browser = new FakeChrome([justLost(71), justLost(72)]).add(71, 'https://a.test/', { groupId: CLOSING }).add(72, 'https://b.test/', { groupId: CLOSING }).addOld(73, 'https://c.test/');
  const { leftovers, takeBack } = await start(browser);
  expect((await leftovers()).tabs.map((tab: any) => [tab.id, tab.closesAt > Date.now()])).toEqual([[71, true], [72, true], [73, false]]);
  const { tabs, report } = await leftovers('all');
  expect(tabs.map(tab => [tab.id, tab.closed])).toEqual([[73, true]]);
  expect(report).toMatchObject({ total: 1, closed: 1, visible: 0 });
  expect((await leftovers([72])).tabs.map(tab => [tab.id, tab.closed])).toEqual([[72, true]]); // picked by its number
  expect(await takeBack()).toEqual([71]);
  expect(browser.removed).toEqual([73, 72]);
});

test('"all" leaves a tab whose session came back and was lost again while others closed', async () => {
  const browser = new FakeChrome([{ ...lostRecord(72), openedAt: Date.now() }]).addOld(71, 'https://a.test/').add(72, 'https://b.test/', { groupId: CLOSING });
  const { leftovers, profile } = await start(browser);
  browser.step = once((name, tabId) => name === 'remove' && tabId === 71, () => { profile._ownedTabs._tabs.get(72).lostAt = Date.now(); });
  expect((await leftovers('all')).tabs.map(tab => tab.id)).toEqual([71]);
  expect(browser.removed).toEqual([71]);
});

test('"all" closes the waiting tabs of a session that was closed: nobody comes back for them', async () => {
  const browser = new FakeChrome([justLost(71)]).add(71, 'https://a.test/', { groupId: CLOSING });
  const { leftovers, profile } = await start(browser);
  await profile._ownedTabs.letGo('session-a');
  expect((await leftovers('all')).tabs.map(tab => [tab.id, tab.closed])).toEqual([[71, true]]);
});

for (const [when, wait] of [['a while later', 30], ['at once', 0]] as const) {
  test(`popups that Chrome creates right in the session's group go with it when it is lost ${when}`, async () => {
    const browser = new FakeChrome().add(81, 'https://a.test/');
    const { connect, profile } = await start(browser);
    const client = await connect([81], { session: 'session-a', graceMs: 0, policy: 'all' });
    await Bun.sleep(30);
    client.isActing = true;
    browser.add(82, 'https://a.test/popup', { groupId: CLIENT }); // no event says that it is in the group
    browser.fire('navigationTarget', { sourceTabId: 81, tabId: 82 });
    await Bun.sleep(wait);
    client.onclose();
    for (let i = 0; i < 100 && browser.removed.length < 2; i++) {
      await profile._ownedTabs._sweep();
      await Bun.sleep(10);
    }
    expect(browser.removed.sort()).toEqual([81, 82]);
  });
}

const session = { session: 'session-a', graceMs: 600_000, policy: 'all' };
const due = (tabId: number) => ({ ...lostRecord(tabId), graceMs: 0 });

// The session comes back at every call the worker makes, and a moment after it.
for (const how of ['all', 'by number', 'its time is up']) {
  test(`a lost tab is given back or closed, never both, whenever its session comes back (${how})`, async () => {
    for (const later of [false, true]) {
      for (let at = 0; ; at++) {
        const browser = new FakeChrome([how === 'its time is up' ? due(1) : lostRecord(1)]).add(1, 'https://a.test/', { groupId: CLOSING });
        const host = await start(browser);
        let calls = 0;
        let back: Promise<number[]> | undefined;
        browser.step = () => {
          if (calls++ === at)
            back = later ? new Promise(resolve => setTimeout(() => resolve(host.takeBack()), 1)) : host.takeBack();
        };
        if (how === 'its time is up')
          await host.profile._ownedTabs._sweep();
        else
          await host.leftovers(how === 'all' ? 'all' : [1]);
        if (!back) {
          expect(at).toBeGreaterThan(5);
          break;
        }
        await back;
        await Bun.sleep(later ? 60 : 0);
        expect({ at, later, closed: browser.removed.length + (await back).length }).toEqual({ at, later, closed: 1 });
      }
    }
  });
}

test('a tab that would not close is still a leftover, and closes the next time', async () => {
  const browser = new FakeChrome([lostRecord(1)]).add(1, 'https://a.test/', { groupId: CLOSING });
  const { leftovers } = await start(browser);
  const { remove } = browser.api.tabs;
  browser.api.tabs.remove = async () => { throw new Error('no'); };
  expect((await leftovers('all')).report).toMatchObject({ total: 1, closed: 0, failed: 1 });
  browser.api.tabs.remove = remove;
  expect((await leftovers('all')).report).toMatchObject({ total: 1, closed: 1, failed: 0 });
});

test('a second connection that the relay refuses does not make the tabs of the first one lost', async () => {
  const browser = new FakeChrome().add(1, 'https://a.test/').add(2, connectPage());
  const { profile, connect } = await start(browser);
  await connect([1], session);
  const refused = await connect([2], session);
  await Bun.sleep(10); // both are in their groups
  refused.onclose();
  await Bun.sleep(5);
  expect(profile._ownedTabs.has(1)).toBe(true);
  expect([1, 2].map(id => profile._ownedTabs.isWaiting(id))).toEqual([false, true]);
});

// Numbers of its own: the module remembers which one became which.
test('a tab whose number Chrome changed is still the one its connection had', async () => {
  const browser = new FakeChrome().add(90, 'https://a.test/');
  const { profile, connect } = await start(browser);
  const client = await connect([90], session);
  await Bun.sleep(5);
  browser.add(91, 'https://a.test/', { groupId: CLIENT });
  browser.fire('replaced', 91, 90);
  await Bun.sleep(5);
  client.onclose();
  await Bun.sleep(5);
  expect(profile._ownedTabs.isWaiting(91)).toBe(true);
});

test('a close that is still running leaves the tabs that the session has back', async () => {
  const browser = new FakeChrome().add(101, 'https://a.test/').add(102, 'https://b.test/').add(103, 'https://c.test/');
  const { connect, takeBack } = await start(browser);
  const client = await connect([101, 102, 103], { ...session, session: 'session-c' });
  await Bun.sleep(10);
  let back: number[] = [];
  browser.step = once((name, tabId) => name === 'remove' && tabId === 101, async () => {
    client.onclose();
    back = await takeBack('session-c');
  });
  await client.oncommand('rechrome.endTabs', {});
  expect(back.sort()).toEqual([102, 103]);
  expect(browser.removed).toEqual([101]);
});

for (const [who, relay] of [['its client', 'ws://127.0.0.1:12345/other'], ['a second page of it', 'ws://127.0.0.1:12345/first']] as const) {
  test(`${who} goes away while a session gets its tabs back: they wait again, and no other tab does`, async () => {
    const browser = new FakeChrome([justLost(111)]).add(111, 'https://a.test/', { groupId: CLOSING }).add(112, 'https://b.test/').add(113, connectPage());
    const { profile, connect } = await start(browser);
    const second = who !== 'its client';
    if (second) {
      await connect([112], session);
      await Bun.sleep(10); // it is in its group
      [...profile._activeGroups][0].owner.relayUrl = relay;
    }
    const gone: any = { closed: false, attachedTabs: new Set(), didInitialize() {}, attachTab() {} };
    profile._cleanupPromise = Promise.resolve();
    profile._pendingConnections.take = async () => { gone.closed = second; return gone; };
    browser.step = once((name, tabId) => name === 'ask' && tabId === 111, () => { gone.closed = true; });
    const page = `${EXTENSION}/connect.html?${new URLSearchParams({ mcpRelayUrl: relay, rech: JSON.stringify(session) })}`;
    await expect(profile._connectTab(113, { ...browser.tabs.get(113)! }, 'client', page, false)).rejects.toThrow('went away');
    await Bun.sleep(5);
    expect(browser.removed).toEqual([113]);
    expect(profile._ownedTabs.isWaiting(111)).toBe(true);
    expect(profile._ownedTabs.has(112)).toBe(second);
    expect(profile._ownedTabs.isWaiting(112)).toBe(false);
    expect(profile._activeGroups.size).toBe(second ? 1 : 0);
    expect(profile._comingBack.size).toBe(0);
  });
}

// The daemon asks for a session over its link, and the session's relay is a real one.
async function openOverLink(profile: any, { hangsUp = false, fresh = false, name = session.session, task = undefined as string | undefined, onConnection = () => {} } = {}): Promise<void> {
  const relay = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request, server) => server.upgrade(request) ? undefined : new Response(null, { status: 404 }),
    websocket: {
      open: ws => {
        onConnection();
        if (hangsUp)
          setTimeout(() => ws.close(), 10);
      },
      message: () => {},
    },
  });
  if (!task)
    profile._cleanupPromise = Promise.resolve();
  const takeBack = profile._takeBack.bind(profile);
  profile._takeBack = async (...args: any[]) => {
    const taken = await takeBack(...args);
    await Bun.sleep(hangsUp ? 200 : 0); // by then the extension has heard that nobody is there
    return taken;
  };
  const params = { mcpRelayUrl: `ws://127.0.0.1:${relay.port}/extension/one`, client: '{"name":"client"}', rech: JSON.stringify({ ...session, session: name, background: true, fresh, task }) };
  try {
    await profile._openForDaemon(`${EXTENSION}/connect.html?${new URLSearchParams(params)}`);
  } finally {
    void relay.stop(true);
  }
}

test('the client goes away while its session opens over the link: old tabs wait again, and a new one closes', async () => {
  for (const had of [[111], []]) {
    const browser = new FakeChrome(had.map(justLost));
    had.forEach(id => browser.add(id, 'https://a.test/', { groupId: CLOSING }));
    const { profile } = await start(browser);
    await expect(openOverLink(profile, { hangsUp: true })).rejects.toThrow('went away');
    await Bun.sleep(5);
    expect(browser.removed).toEqual(had.length ? [] : [NEW]);
    expect(had.map(id => profile._ownedTabs.isWaiting(id))).toEqual(had.map(() => true));
    expect([profile._activeGroups.size, profile._comingBack.size, profile._connecting.size]).toEqual([0, 0, 0]);
  }
});

test('over the link, too, a session that was closed after it got lost starts in a new tab', async () => {
  const browser = new FakeChrome([justLost(71)]).add(71, 'https://a.test/', { groupId: CLOSING });
  const { profile } = await start(browser);
  // The relay takes one connection only. If there can be no tab, it must still be free for the connect page.
  let hadTab = false;
  await openOverLink(profile, { fresh: true, onConnection: () => { hadTab = browser.tabs.has(NEW); } });
  expect(hadTab).toBe(true);
  expect(profile._ownedTabs.ofSession('session-a')).toEqual([NEW]);
  expect(browser.tabs.get(NEW)!.active).toBe(false);
  expect(browser.tabs.get(NEW)!.url).toStartWith(`${EXTENSION}/session.html?opened=`); // for `leftovers`, should its session be lost
  expect(browser.removed).toEqual([]); // its time isn't up yet
});

test('sessions that open over the link at once in a profile without a window share one', async () => {
  const browser = new FakeChrome();
  const windows: number[] = [];
  const tabs: number[] = [];
  const open = (url: string, windowId: number, active: boolean) => {
    const id = NEW + tabs.length;
    tabs.push(id);
    return { ...browser.add(id, url, { windowId, active }).tabs.get(id)! };
  };
  browser.api.windows.getAll = async () => windows.map(id => ({ id }));
  browser.api.windows.create = async ({ url, focused }: any) => {
    expect(focused).toBe(false);
    await Bun.sleep(5);
    windows.push(70 + windows.length);
    return { id: windows.at(-1), tabs: [open(url, windows.at(-1)!, true)] };
  };
  const { profile } = await start(browser);
  browser.api.tabs.create = async ({ url, active, windowId = windows[0] }: any) => open(url, windowId, active);
  await Promise.all(['one', 'two', 'three'].map(name => openOverLink(profile, { name })));
  await openOverLink(profile, { name: 'four' });
  expect(windows).toEqual([70]);
  expect(tabs.map(id => browser.tabs.get(id)!).map(tab => [tab.windowId, tab.active])).toEqual([[70, true], [70, false], [70, false], [70, false]]);
});

test('over the link, too, the tabs of sessions that a restart of Chrome ended are found', async () => {
  const browser = new FakeChrome().addOld(1, 'https://a.test/', { groupId: CLIENT }).add(50, 'https://user.test/');
  browser.api.tabGroups.query = async ({ color }: any) => [{ id: color === 'green' ? CLIENT : CLOSING }]; // Chrome brings the groups back, too
  const { profile } = await start(browser);
  let listed: number[] | undefined;
  profile._listLeftovers = async () => { listed = (await profile._ownedTabs.leftovers()).tabs.map((tab: Tab) => tab.id); };
  await openOverLink(profile, { task: 'leftovers' });
  expect(listed).toEqual([1]);
});

test('a tab picked by its number stays when the user turns to it after a slow search', async () => {
  const browser = new FakeChrome([lostRecord(1)]).add(1, 'https://a.test/', { groupId: CLOSING }).add(50, 'https://user.test/');
  const { leftovers, profile } = await start(browser);
  profile._ownedTabs._wasTypedIn = async () => undefined; // the page doesn't say, so it may be in use
  browser.step = duringTheSearch(() => browser.change(1, { active: true }));
  expect((await leftovers([1])).tabs.map(tab => tab.closed)).toEqual([false]);
  expect(browser.removed).toEqual([]);
});

test('the tabs of a session that is just connecting are not closed', async () => {
  const browser = new FakeChrome([due(1)]).add(1, 'https://a.test/', { groupId: CLOSING });
  const { profile, leftovers, takeBack } = await start(browser);
  profile._comingBack.add(session);
  await profile._ownedTabs._sweep();
  await leftovers('all');
  expect(browser.removed).toEqual([]);
  profile._comingBack.delete(session);
  expect(await takeBack()).toEqual([1]);
});

test('when the time of a lost session is up, a tab the user turns to at the last moment stays', async () => {
  for (let at = 0; ; at++) {
    const browser = new FakeChrome([due(1)]).add(1, 'https://a.test/', { groupId: CLOSING });
    browser.api.idle.queryState = async () => 'active';
    const { profile } = await start(browser);
    let calls = 0;
    let turned = false;
    let marked = false;
    browser.step = () => {
      marked ||= profile._ownedTabs._going.has(1);
      if (!marked && calls++ === at) {
        turned = true;
        browser.change(1, { active: true });
      }
    };
    await profile._ownedTabs._sweep();
    if (!turned) {
      expect(at).toBeGreaterThan(3);
      break;
    }
    expect({ at, removed: browser.removed }).toEqual({ at, removed: [] });
  }
});

test("a tab that is being grouped when the client goes away is lost, not the user's, unless its session has it back", async () => {
  for (const back of [false, true]) {
    const browser = new FakeChrome().add(1, 'https://a.test/');
    const { profile, connect, takeBack } = await start(browser);
    const client = await connect([1], session);
    browser.step = once(name => name === 'group', async () => {
      client.onclose();
      await Bun.sleep(5);
      if (back)
        expect(await takeBack()).toEqual([1]);
    });
    await until(() => browser.tabs.get(1)!.groupId === CLIENT && profile._ownedTabs.isWaiting(1) === !back);
    await Bun.sleep(10);
    expect(profile._ownedTabs.has(1)).toBe(true);
    expect(profile._ownedTabs.isWaiting(1)).toBe(!back);
  }
});

// The relay attaches the tabs that a session gets back all at once.
test('tabs that are attached at the same time share one group, and the list knows it', async () => {
  const ids = [121, 122, 123];
  const browser = new FakeChrome();
  ids.forEach(id => browser.add(id, `https://a.test/${id}`));
  let groups = 20;
  browser.api.tabs.group = async ({ tabIds, groupId = ++groups }: any) => {
    await Bun.sleep(1);
    tabIds.forEach((id: number) => browser.change(id, { groupId }));
    return groupId;
  };
  browser.api.tabGroups.update = () => Bun.sleep(3);
  const { connect, profile } = await start(browser);
  await connect(ids, session);
  const listed = () => ids.map(id => profile._ownedTabs._tabs.get(id)?.groupId);
  await until(() => !listed().includes(NO_GROUP));
  await Bun.sleep(20);
  expect(ids.map(id => browser.tabs.get(id)!.groupId)).toEqual([21, 21, 21]);
  expect(listed()).toEqual([21, 21, 21]);
});

test('a tab that Chrome is still creating when the client goes away is lost, too', async () => {
  const browser = new FakeChrome().add(131, 'https://a.test/').add(132, 'about:blank');
  const { connect, profile } = await start(browser);
  const client = await connect([131], session);
  await until(() => browser.tabs.get(131)!.groupId === CLIENT);
  client.onclose();
  await Bun.sleep(10);
  client.ontabcreated(132);
  await until(() => profile._ownedTabs.isWaiting(132));
  expect(profile._ownedTabs.isWaiting(132)).toBe(true);
});
