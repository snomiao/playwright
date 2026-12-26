/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// Closing the tabs rech left behind (rechrome #184), against a stand-in for Chrome where a test can do something at
// any step of the search or of the closing: a session comes back, the user pins a tab, and so on.
import { afterAll, afterEach, beforeAll, expect, setSystemTime, test } from 'bun:test';

// `chrome` is the one of the test that runs, so no client may still be attaching when the next test starts.
const attaching: Promise<void>[] = [];
// The worker of a test ends with it, and its timers with that.
const timers: ReturnType<typeof setTimeout>[] = [];
const { setTimeout: realSetTimeout } = globalThis;
globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
  const timer = realSetTimeout(...args);
  timers.push(timer);
  return timer;
}) as typeof setTimeout;
afterEach(async () => {
  await Promise.all(attaching.splice(0));
  timers.splice(0).forEach(timer => clearTimeout(timer));
});
afterAll(() => { globalThis.setTimeout = realSetTimeout; });

const EXTENSION = 'chrome-extension://test';
const TOKEN = 'synthetic-extension-token';
const NO_GROUP = -1;
const CLOSING = 7;
const CLIENT = 8;
// The page through which start() asks for leftovers.
const ASKING = 999;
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
  // Tabs that still have the debugger of a worker that Chrome stopped.
  debugged = new Set<number>();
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
      storage: { local: { get: async () => ({ rechTabs: { tabs: records, kept: [] } }), set: async () => {}, remove: async () => {} }, session: { get: async () => ({}), set: async () => {} } },
      windows: { get: async () => ({ state: 'normal' }), getAll: async () => [{ tabs: [...this.tabs.values()] }], onRemoved: event('windowRemoved') },
      tabGroups: { query: async () => [{ id: CLOSING }], get: async (id: number) => id === CLOSING ? { id, color: 'grey', title: 'closing' } : { id, color: 'blue', title: 'mine' }, update: async () => {} },
      tabs: {
        onRemoved: event('removed'), onReplaced: event('replaced'), onUpdated: event('updated'), onActivated: event('activated'), onCreated: event('created'),
        query: async (q: any = {}) => [...this.tabs.values()].filter(t => ['groupId', 'windowId', 'active'].every(key => q[key] === undefined || (t as any)[key] === q[key])).map(t => ({ ...t })),
        get: async (id: number) => { await this.step('get', id); return tab(id); },
        create: async ({ url, ...o }: any) => { this.add(NEW, url, o); return tab(NEW); },
        update: async (id: number, o: any) => this.change(id, o),
        group: async ({ tabIds }: { tabIds: number[] }) => { await this.step('group', tabIds[0]); tabIds.forEach(id => this.change(id, { groupId: CLIENT })); return CLIENT; },
        ungroup: async (ids: number[]) => [ids].flat().forEach(id => this.change(id, { groupId: NO_GROUP })),
        discard: async (id: number) => { await this.step('discard', id); this.tabs.get(id)!.discarded = true; return tab(id); },
        remove: async (id: number) => {
          await this.step('remove', id);
          const windowId = this.tabs.get(id)?.windowId;
          this.tabs.delete(id);
          this.removed.push(id);
          this.fire('removed', id, { windowId, isWindowClosing: false });
        },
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
        attach: async () => {}, detach: async ({ tabId }: any) => {
          if (!this.debugged.delete(tabId))
            throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
        },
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
  browser.add(ASKING, connectPage({ expires: Date.now() + 30_000 }), { active: true, windowId: 2 });
  const connection: any = { didInitialize() {} };
  await profile._listLeftovers(connection, ASKING);
  profile._listing.clear(); // this one never ends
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

test('a worker takes the debugger of the one before it off the tabs of the list, and off no other', async () => {
  const browser = new FakeChrome([{ ...justLost(1), lostAt: undefined }, justLost(2)]).add(1, 'https://a.test/', { groupId: CLOSING }).add(2, 'https://b.test/', { groupId: CLOSING }).add(3, 'https://user.test/');
  browser.debugged = new Set([1, 3]);
  const { takeBack } = await start(browser);
  expect([...browser.debugged]).toEqual([3]);
  expect((await takeBack()).sort()).toEqual([1, 2]);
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

// The daemon asks for a session over its link, and the session's relay is a real one. With `isGone`, it isn't there any
// more. What `during` does, it does before the relay ends.
type Relay = { ws: any; heard: any[] };
async function openOverLink(profile: any, { isGone = false, fresh = false, firstWindow = false, again = false, inFront = false, name = session.session, task = undefined as string | undefined, onConnection = () => {}, during = async (_relay: Relay) => {} } = {}): Promise<{ windowless?: boolean, noTabs?: boolean }> {
  const heard: any[] = [];
  let ws: any;
  const relay = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request, server) => server.upgrade(request) ? undefined : new Response(null, { status: 404 }),
    websocket: {
      open: socket => {
        ws = socket;
        onConnection();
      },
      message: (_ws, data) => void heard.push(JSON.parse(String(data))),
    },
  });
  const url = `ws://127.0.0.1:${relay.port}/extension/one`;
  if (isGone)
    await relay.stop(true);
  if (!task)
    profile._cleanupPromise = Promise.resolve();
  const params = { mcpRelayUrl: url, client: '{"name":"client"}', rech: JSON.stringify({ ...session, session: name, background: !inFront, fresh, task }) };
  try {
    const answer = await profile._openForDaemon(`${EXTENSION}/connect.html?${new URLSearchParams(params)}`, { firstWindow, again });
    await during({ ws, heard });
    return answer;
  } finally {
    const groups = [...profile._activeGroups].filter(group => group.owner?.relayUrl === url);
    void relay.stop(true);
    // What the extension does with the tabs then must not reach the Chrome of the next test.
    await until(() => !groups.some(group => profile._activeGroups.has(group)));
    await Bun.sleep(5);
  }
}

// A profile that is loaded and has no window yet.
function withoutWindow(browser: FakeChrome): number[] {
  const windows: number[] = [];
  browser.api.windows.getAll = async () => windows.map(id => ({ id }));
  browser.api.windows.create = async ({ url, focused }: any) => {
    expect(focused).toBe(false);
    await Bun.sleep(5);
    windows.push(70 + windows.length);
    return { id: windows.at(-1), tabs: [await browser.api.tabs.create({ url, active: true, windowId: windows.at(-1) })] };
  };
  let next = NEW;
  browser.api.tabs.create = async ({ url, active, windowId = windows[0] ?? 1 }: any) => ({ ...browser.add(next, url, { active, windowId }).tabs.get(next++)! });
  return windows;
}

test('the client is gone when its session opens over the link: old tabs wait again, and a new one closes', async () => {
  for (const had of [[111], []]) {
    const browser = new FakeChrome(had.map(justLost));
    had.forEach(id => browser.add(id, 'https://a.test/', { groupId: CLOSING }));
    const { profile } = await start(browser);
    await expect(openOverLink(profile, { isGone: true })).rejects.toThrow('Failed to connect');
    await Bun.sleep(5);
    expect(browser.removed).toEqual(had.length ? [] : [NEW]);
    expect(had.map(id => profile._ownedTabs.isWaiting(id))).toEqual(had.map(() => true));
    expect([profile._activeGroups.size, profile._comingBack.size, profile._connecting.size]).toEqual([0, 0, 0]);
  }
});

test('the client goes away right after its session opened over the link: its tabs wait, old or new', async () => {
  for (const had of [[111], []]) {
    const browser = new FakeChrome(had.map(justLost));
    had.forEach(id => browser.add(id, 'https://a.test/', { groupId: CLOSING }));
    const { profile } = await start(browser);
    await openOverLink(profile, { during: async ({ ws }) => ws.close() });
    await until(() => !profile._activeGroups.size);
    await Bun.sleep(5);
    expect(browser.removed).toEqual([]);
    expect(profile._ownedTabs.ofSession('session-a')).toEqual(had.length ? had : [NEW]);
    expect(profile._ownedTabs.isWaiting(had[0] ?? NEW)).toBe(true);
  }
});

test('a worker that is slow to find the old tabs of a session opens none that stays behind', async () => {
  const browser = new FakeChrome([justLost(71)]).add(71, 'https://a.test/', { groupId: CLOSING });
  const get = browser.api.storage.local.get;
  browser.api.storage.local.get = async (key: string) => { await Bun.sleep(100); return await get(key); };
  const { PlaywrightExtension } = await import('../../packages/extension/src/background');
  const profile: any = new PlaywrightExtension();
  profile._ownedTabs._wake = () => {};
  await openOverLink(profile, { during: async () => expect([...profile._activeGroups][0].connectedTabIds()).toEqual([71]) });
  expect([...browser.tabs.keys()]).toEqual([71]);
  expect(profile._ownedTabs.ofSession('session-a')).toEqual([71]);
});

// What a worker finds that starts after a reload: the sessions' tabs in their groups, one of the user's among them.
const connected = (tabId: number, graceMs = 600_000) => ({ session: 'session-a', graceMs, policy: 'all', tabId, groupId: CLIENT, openedAt: 1 });
function afterReload(...records: Record[]) {
  const browser = new FakeChrome(records);
  records.forEach(({ tabId }) => browser.add(tabId, `https://a.test/${tabId}`, { groupId: CLIENT, windowId: 3 }));
  const groups = new Map([[CLIENT, { color: 'green', title: 'client' }], [CLOSING, { color: 'grey', title: 'closing' }]]);
  Object.assign(browser.api.tabGroups, {
    get: async (id: number) => ({ id, ...groups.get(id)! }),
    query: async ({ color }: any = {}) => [...groups].filter(([, group]) => group.color === color).map(([id]) => ({ id })),
    update: async (id: number, look: any) => void groups.set(id, look),
  });
  return { browser, groups };
}

test('after a reload, a session goes on in its group, with all its tabs and those the user put there', async () => {
  const { browser, groups } = afterReload(connected(121), connected(122));
  browser.add(123, 'https://user.test/', { groupId: CLIENT, windowId: 3 }).add(124, 'chrome://settings/', { groupId: CLIENT, windowId: 3 }).add(125, 'https://user.test/');
  browser.debugged.add(123); // Chrome had only stopped the worker
  browser.typedAt.set(121, Date.now() + 60_000); // between the two, the user typed in it
  browser.api.scripting.executeScript = async () => { throw new Error('Cannot access contents of the page'); }; // an error page
  const { profile } = await start(browser);
  const moved: string[] = [];
  browser.step = name => void (['group', 'remove'].includes(name) && moved.push(name));
  await openOverLink(profile, { again: true, during: async ({ heard }) => {
    await until(() => heard.some(message => message.method === 'extension.initialized'));
    const [ready] = heard.splice(-1);
    expect(ready).toMatchObject({ method: 'extension.initialized', params: [{ tookBack: 2, graceMs: 600_000 }] });
    expect(heard.map(message => [message.method, message.params[0].id]).sort()).toEqual([121, 122, 123].map(id => ['chrome.tabs.onCreated', id]));
    expect(browser.debugged.size).toBe(0);
    const [group] = profile._activeGroups;
    expect(group.connectedTabIds().sort()).toEqual([121, 122, 123, 124]);
    expect(profile._ownedTabs.ofSession('session-a')).toEqual([121, 122]);
    expect([121, 122].map(id => profile._ownedTabs.isWaiting(id))).toEqual([false, false]);
    // It never said that it closes.
    expect(groups.get(CLIENT)).toEqual({ color: 'green', title: 'client' });
    expect(moved).toEqual([]);
    expect([...browser.tabs.values()].filter(tab => tab.windowId === 3).map(tab => tab.groupId)).toEqual([CLIENT, CLIENT, CLIENT, CLIENT]);
  } });
});

test('a group that says "closing" gets its name back, and a session that was opened to be seen comes back quietly, too', async () => {
  const { browser, groups } = afterReload(connected(121));
  groups.set(CLIENT, { color: 'grey', title: 'closing' });
  const { profile } = await start(browser);
  const shown: number[] = [];
  browser.api.tabs.update = async (id: number) => { shown.push(id); };
  await openOverLink(profile, { again: true, inFront: true, during: async () => {
    await until(() => groups.get(CLIENT)!.color === 'green');
    expect(groups.get(CLIENT)).toEqual({ color: 'green', title: 'client' });
  } });
  expect(shown).toEqual([]);
});

for (const again of [false, true]) {
  test(`a session goes on without its tab that is asleep or hangs (${again ? 'after a reload' : 'opened again'})`, async () => {
    const { browser } = afterReload(...[121, 122, 124].map(id => ({ ...connected(id), ...again ? {} : { lostAt: Date.now() } })));
    browser.change(122, { discarded: true });
    browser.add(123, 'https://user.test/', { groupId: CLIENT });
    // After a reload nobody asks: the page may just be busy.
    browser.step = (name, id) => name === 'ask' && id === 124 && !again ? new Promise(() => {}) : undefined;
    const { profile } = await start(browser);
    const attached: number[] = [];
    browser.api.debugger.attach = async ({ tabId }: any) => void attached.push(tabId);
    await openOverLink(profile, { again, during: async ({ heard }) => {
      await until(() => heard.some(message => message.method === 'extension.initialized'));
      const [group] = profile._activeGroups;
      expect(group.connectedTabIds().sort()).toEqual(again ? [121, 123, 124] : [121]);
      expect(heard.filter(message => message.method === 'chrome.tabs.onCreated').map(message => message.params[0].id).sort()).toEqual(again ? [121, 123, 124] : [121]);
      await until(() => browser.removed.includes(122));
      await Bun.sleep(10);
      // Closing that one leaves the others in the group.
      expect(browser.tabs.get(121)!.groupId).toBe(CLIENT);
      expect(browser.tabs.get(123)!.groupId).toBe(again ? CLIENT : NO_GROUP);
    } });
  }, 30_000);
}

test('a relay that asks again before a slow worker has answered is not told that the tabs are gone', async () => {
  const { browser } = afterReload(connected(121));
  const { get } = browser.api.storage.local;
  browser.api.storage.local.get = async (key: string) => { await Bun.sleep(100); return await get(key); };
  const { PlaywrightExtension } = await import('../../packages/extension/src/background');
  const profile: any = new PlaywrightExtension();
  profile._ownedTabs._wake = () => {};
  const answers = await Promise.allSettled([1, 2].map(() => openOverLink(profile, { again: true, during: async () => { await Bun.sleep(50); } })));
  expect(answers.map(answer => answer.status === 'fulfilled' ? answer.value : answer.reason.message).sort()).toEqual(['An earlier connection is just taking the tabs', {}]);
});

test('a session that has no tab left after a reload gets no new one', async () => {
  const { browser } = afterReload();
  const { profile } = await start(browser);
  let connections = 0;
  expect(await openOverLink(profile, { again: true, onConnection: () => { connections++; } })).toEqual({ noTabs: true });
  expect([connections, browser.tabs.has(NEW), profile._activeGroups.size, profile._comingBack.size, profile._connecting.size]).toEqual([0, false, 0, 0, 0]);
});

test('a relay that asks once more has lost the connection, even if this side did not notice', async () => {
  const { browser } = afterReload(connected(121));
  const { profile } = await start(browser);
  await openOverLink(profile, { again: true, during: async () => {
    const [group] = profile._activeGroups;
    const params = { mcpRelayUrl: group.owner.relayUrl, rech: JSON.stringify({ ...session, background: true }) };
    expect(await profile._openForDaemon(`${EXTENSION}/connect.html?${new URLSearchParams(params)}`, { firstWindow: false, again: true })).toEqual({});
    expect(profile._activeGroups.size).toBe(1);
    expect(profile._activeGroups.has(group)).toBe(false);
  } });
});

test('after a reload, a group says that it closes only when its session is not back in time, and lets the user\'s tabs go then', async () => {
  const { browser, groups } = afterReload(connected(121, 2_000), { ...connected(131), session: 'session-b', groupId: 9 });
  browser.change(131, { groupId: 9 });
  groups.set(9, { color: 'green', title: 'other' });
  browser.add(123, 'https://user.test/', { groupId: CLIENT }).add(133, 'https://user.test/', { groupId: 9 });
  const { profile } = await start(browser);
  await openOverLink(profile, { again: true, name: 'session-b', during: async () => {
    expect([...groups.values()].map(group => group.title)).toEqual(['client', 'closing', 'other']);
    expect([123, 133].map(id => browser.tabs.get(id)!.groupId)).toEqual([CLIENT, 9]);
    await until(() => groups.get(CLIENT)!.title === 'closing');
    await until(() => browser.tabs.get(123)!.groupId === NO_GROUP);
    expect([...groups.values()].map(group => group.title)).toEqual(['closing', 'closing', 'other']);
    expect([123, 133].map(id => browser.tabs.get(id)!.groupId)).toEqual([NO_GROUP, 9]);
  } });
});

test('the green groups that nobody has are dissolved, but not those of sessions that still come back, and none after an update', async () => {
  for (const reloadedFor of [undefined, '0']) {
    const { browser, groups } = afterReload(connected(121));
    groups.set(9, { color: 'green', title: 'mine' });
    browser.add(123, 'https://user.test/', { groupId: CLIENT }).add(133, 'https://user.test/', { groupId: 9 });
    const { get } = browser.api.storage.local;
    browser.api.storage.local.get = async (key: string) => key === 'rechReloadedFor' ? { [key]: reloadedFor } : await get(key);
    const { profile } = await start(browser);
    await profile._cleanedUp();
    expect([121, 123, 133].map(id => browser.tabs.get(id)!.groupId)).toEqual([CLIENT, CLIENT, reloadedFor ? 9 : NO_GROUP]);
  }
});

test('a session that opens twice at once over the link goes on in one of them, and the tab of the other one waits', async () => {
  const browser = new FakeChrome();
  const { profile } = await start(browser);
  let next = NEW;
  browser.api.tabs.create = async ({ url, active }: any) => {
    const id = next++;
    await Bun.sleep(20);
    return { ...browser.add(id, url, { active }).tabs.get(id)! };
  };
  let open = 0;
  let checked = false;
  const during = async () => {
    if (++open < 2)
      return await until(() => checked);
    await Bun.sleep(50);
    expect(profile._activeGroups.size).toBe(1);
    const [group] = profile._activeGroups;
    const [own, other] = group.holds(NEW) ? [NEW, NEW + 1] : [NEW + 1, NEW];
    expect([group.holds(own), group.holds(other)]).toEqual([true, false]);
    expect([own, other].map(id => profile._ownedTabs.isWaiting(id))).toEqual([false, true]);
    checked = true;
  };
  await Promise.all([openOverLink(profile, { during }), openOverLink(profile, { during })]);
});

test('no reload under a client that would not come back after it', async () => {
  expect.assertions(5);
  const browser = new FakeChrome().add(1, 'https://a.test/');
  const { profile, connect } = await start(browser);
  const inTheWay = (...sessions: string[]) => profile._inTheWay(sessions);
  expect(inTheWay()).toBeUndefined();
  browser.api.tabs.create = (create => async (options: any) => {
    expect(inTheWay('session-a')).toBe('A session is just starting');
    return await create(options);
  })(browser.api.tabs.create);
  await openOverLink(profile, { during: async () => {
    expect([inTheWay('session-b', 'session-a'), inTheWay('session-b'), inTheWay()]).toEqual([undefined, 'Another client is connected', 'Another client is connected']);
    const other = await connect([1], undefined); // as plain Playwright does
    expect(inTheWay('session-a')).toBe('Another client is connected');
    other.onclose();
    expect(inTheWay('session-a')).toBeUndefined();
  } });
});

// A newer version is in the extension's folder. Returns who was connected at each reload.
function withNewVersion(browser: FakeChrome, profile: any): (string | undefined)[] {
  const { runtime } = browser.api;
  const { getURL } = runtime;
  const cutOff: (string | undefined)[] = [];
  runtime.getURL = (page: string) => page === 'manifest.json' ? 'data:application/json,{"version":"9.9.9"}' : getURL(page);
  runtime.reload = () => cutOff.push(profile._inTheWay([]));
  return cutOff;
}

for (const protocol of [1, 2]) {
  test(`a client that waits for the user's answer is in the way of a reload as long as it is there (protocol ${protocol})`, async () => {
    const browser = new FakeChrome().add(60, connectPage({ attempt: null }));
    browser.api.tabs.sendMessage = async () => {};
    const { profile } = await start(browser);
    const cutOff = withNewVersion(browser, profile);
    // As Playwright's relay does with connections to a path that isn't its own.
    const relay = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch: (request, server) => server.upgrade(request, { data: new URL(request.url).pathname }) ? undefined : new Response(null, { status: 404 }),
      websocket: { data: '', open: ws => {
        if (ws.data !== '/extension/one')
          ws.close(4004, 'Invalid path');
      }, message: () => {} },
    });
    const asked = new Promise(resolve => profile._onMessage({ type: 'connectionRequested', mcpRelayUrl: `ws://127.0.0.1:${relay.port}/extension/one`, protocolVersion: protocol }, { tab: { id: 60 } }, resolve));
    expect(await asked).toEqual({ success: true });
    try {
      setSystemTime(Date.now() + 60_000);
      await expect(profile._daemonLinks._reload('9.9.9', [])).rejects.toThrow('A session is just starting');
      await relay.stop(true); // its page is still open
      await until(() => protocol === 2 || !profile._pendingConnections._map.size);
      await profile._daemonLinks._reload('9.9.9', []);
      expect(cutOff).toEqual([undefined]);
    } finally {
      setSystemTime();
    }
  });
}

test('when Chrome would close every tab with the extension, a blank one keeps the last window open', async () => {
  const own = `${EXTENSION}/status.html`;
  for (const [others, isSpared] of [[[], true], [[own], true], [['https://user.test/'], false], [['about:blank'], false]] as const) {
    const browser = new FakeChrome().add(1, own, { windowId: 3 });
    others.forEach((url, i) => browser.add(2 + i, url));
    const { profile } = await start(browser);
    browser.tabs.delete(ASKING);
    const cutOff = withNewVersion(browser, profile);
    await profile._daemonLinks._reload('9.9.9', []);
    await until(() => !!cutOff.length);
    expect(cutOff).toEqual([undefined]);
    expect(browser.tabs.get(NEW)).toEqual(isSpared ? expect.objectContaining({ url: 'about:blank', windowId: 3, active: false }) : undefined);
    expect(browser.removed).toEqual([]);
  }

  // It doesn't stay when the extension can't reload after all.
  const browser = new FakeChrome().add(1, own);
  const { profile, connect } = await start(browser);
  browser.tabs.delete(ASKING);
  const cutOff = withNewVersion(browser, profile);
  browser.api.storage.local.set = async () => void await connect([1], undefined);
  await expect(profile._daemonLinks._reload('9.9.9', [])).rejects.toThrow('Another client is connected');
  expect(browser.removed).toEqual([NEW]);
  expect(cutOff).toEqual([]);
});

// If the extension sent the last tab to about:blank, Chrome would close it when the extension is reloaded.
for (const policy of ['keep-last', 'auto']) {
  test(`a tab that has to stay makes room for a new blank one (${policy})`, async () => {
    const setUp = async () => {
      const browser = new FakeChrome([1, 2].map(id => ({ ...lostRecord(id), policy }))).add(1, 'https://a.test/', { groupId: CLOSING }).add(2, 'https://b.test/', { groupId: CLOSING, windowId: 3, index: 4, active: true });
      browser.api.runtime.getPlatformInfo = async () => ({ os: 'linux' });
      const { profile } = await start(browser);
      browser.tabs.delete(ASKING);
      const close = async () => (await profile._ownedTabs.close([1, 2], { attached: () => false }));
      return { browser, tabs: profile._ownedTabs, close };
    };
    const { browser, tabs, close } = await setUp();
    let made = 0;
    const { create } = browser.api.tabs;
    browser.api.tabs.create = (o: any) => { made++; return create(o); };
    let stored: any;
    browser.api.storage.local.set = async ({ rechTabs }: any) => { stored = JSON.parse(JSON.stringify(rechTabs ?? stored)); };
    expect(await close()).toEqual({ total: 2, closed: 1, failed: 0, visible: 0, blanked: true });
    expect(browser.removed).toEqual([1, 2]);
    expect([...browser.tabs.values()]).toEqual([expect.objectContaining({ id: NEW, url: 'about:blank', windowId: 3, index: 4, active: true })]);
    // The next worker has to know it.
    await until(() => stored?.tabs.length + stored?.kept.length === 1);
    expect(stored).toMatchObject(policy === 'auto' ? { tabs: [{ tabId: NEW, blank: true }] } : { kept: [NEW] });

    // It stays as long as it is the only one. The one that `keep-last` keeps stays after that, too.
    await tabs._sweep();
    browser.change(NEW, { active: false });
    await tabs._sweep();
    expect([made, browser.removed]).toEqual([1, [1, 2]]);
    browser.add(50, 'https://user.test/');
    await tabs._sweep();
    expect(browser.removed).toEqual(policy === 'auto' ? [1, 2, NEW] : [1, 2]);

    // The tab doesn't close: the new one goes again.
    const other = await setUp();
    const { remove } = other.browser.api.tabs;
    other.browser.api.tabs.remove = async (id: number) => id === 2 ? undefined : remove(id);
    expect(await other.close()).toEqual({ total: 2, closed: 1, failed: 1, visible: 0, blanked: false });
    expect(other.browser.removed).toEqual([1, NEW]);
    expect(other.tabs.has(2)).toBe(true);
  });
}

test('a client that connects at the last moment is not cut off by a reload', async () => {
  const browser = new FakeChrome().add(1, 'https://a.test/');
  const { profile, connect } = await start(browser);
  const cutOff = withNewVersion(browser, profile);
  const notes: any[] = [];
  Object.assign(browser.api.storage.local, {
    set: async (values: any) => {
      notes.push(values);
      await connect([1], undefined);
    },
    remove: async (key: string) => void notes.push(key),
  });
  await expect(profile._daemonLinks._reload('9.9.9', [])).rejects.toThrow('Another client is connected');
  await Bun.sleep(150);
  expect(cutOff).toEqual([]);
  // Otherwise the extension would refuse this version from now on.
  expect(notes).toEqual([{ rechReloadedFor: '9.9.9' }, 'rechReloadedFor']);
});

test('a connect page that is still loading is in the way of a reload, until it says what it is here for', async () => {
  const browser = new FakeChrome();
  const { profile } = await start(browser);
  const inTheWay = () => profile._inTheWay([]);
  browser.fire('created', { id: 1, url: 'https://user.test/' });
  expect(inTheWay()).toBeUndefined();
  browser.fire('created', { id: 61, url: '', pendingUrl: `${EXTENSION}/connect.html?client=another` });
  expect(inTheWay()).toBe('A session is just starting');
  // Its client is gone by then.
  const answer = await new Promise(resolve => profile._onMessage({ type: 'connectionRequested', mcpRelayUrl: 'ws://127.0.0.1:1/gone', protocolVersion: 1 }, { tab: { id: 61 } }, resolve));
  expect(answer).toMatchObject({ success: false });
  expect(inTheWay()).toBeUndefined();
  // This one never says anything.
  browser.fire('created', { id: 62, url: connectPage() });
  expect(inTheWay()).toBe('A session is just starting');
  try {
    setSystemTime(Date.now() + 31_000);
    expect(inTheWay()).toBeUndefined();
  } finally {
    setSystemTime();
  }
});

test('no reload while leftovers are being closed', async () => {
  const browser = new FakeChrome().addOld(1, 'https://a.test/').addOld(2, 'https://b.test/');
  const { profile } = await start(browser);
  const inTheWay: (string | undefined)[] = [];
  browser.step = name => {
    if (name === 'remove')
      inTheWay.push(profile._inTheWay([]));
  };
  await openOverLink(profile, { task: 'leftovers', during: async ({ ws, heard }) => {
    ws.send(JSON.stringify({ id: 1, method: 'rechrome.leftovers', params: [{ close: 'all' }] }));
    await until(() => heard.some(message => message.id === 1));
    ws.close();
    await until(() => !profile._listing.size);
  } });
  expect(inTheWay).toEqual(['Another client is connected', 'Another client is connected']);
  expect(profile._inTheWay([])).toBeUndefined();
});

// The answers so far, and which tabs were gone by then.
function answers(browser: FakeChrome, heard: any[], ids: number[]): Promise<any[]> {
  return Promise.all(ids.map(async id => {
    await until(() => heard.some(message => message.id === id));
    return { ...heard.find(message => message.id === id).result, gone: [...browser.removed] };
  }));
}

test('who closes the last tab of a profile has the answer before it goes: Chrome unloads the extension with it', async () => {
  const browser = new FakeChrome().add(1, 'https://a.test/');
  const { profile } = await start(browser);
  const close = async ({ ws, heard }: Relay) => {
    ws.send(JSON.stringify({ id: 1, method: 'rechrome.endTabs', params: [{ policy: 'all' }] }));
    return (await answers(browser, heard, [1]))[0];
  };
  // The profile has other tabs.
  await openOverLink(profile, { during: async relay => {
    expect(await close(relay)).toMatchObject({ total: 1, closed: 1, failed: 0, yours: 0, gone: [NEW] });
  } });
  // It has no others. The tab goes once the session has ended.
  browser.tabs.clear();
  browser.removed = [];
  await openOverLink(profile, { during: async relay => {
    expect(await close(relay)).toMatchObject({ total: 1, closed: 1, failed: 0, yours: 0, gone: [] });
    await Bun.sleep(100);
    expect(browser.removed).toEqual([]);
    relay.ws.close();
    await until(() => browser.removed.length > 0);
  } });
  expect(browser.removed).toEqual([NEW]);
  expect(profile._ownedTabs.has(NEW)).toBe(false);
});

test('when two sessions end at once and have the last tabs of a profile, both have the answer in time', async () => {
  const browser = new FakeChrome().add(1, 'https://a.test/').add(2, 'https://b.test/');
  const { connect } = await start(browser);
  const clients = [await connect([1], session), await connect([2], { ...session, session: 'session-b' })];
  await Bun.sleep(10);
  browser.tabs.delete(ASKING);
  const reports = await Promise.all(clients.map(async client => ({ ...await client.oncommand('rechrome.endTabs', {}), gone: [...browser.removed] })));
  expect(reports.map(({ closed, total, gone }) => [closed, total, gone])).toEqual([[1, 1, []], [1, 1, []]]);
  clients.forEach(client => { client.closed = true; });
  await until(() => browser.removed.length === 2);
  expect(browser.removed.toSorted()).toEqual([1, 2]);
});

test('a tab that is just closing is not listed as left behind', async () => {
  const browser = new FakeChrome([due(1)]).add(1, 'https://a.test/', { groupId: CLOSING });
  const { profile, leftovers } = await start(browser);
  let listed: number[] | undefined;
  browser.step = once((name, tabId) => name === 'remove' && tabId === 1, async () => { listed = (await leftovers()).tabs.map(tab => tab.id); });
  await profile._ownedTabs._sweep();
  expect([listed, browser.removed]).toEqual([[], [1]]);
});

test('who closes the last leftovers of a profile has the answer in time, too', async () => {
  const browser = new FakeChrome().addOld(1, 'https://a.test/').addOld(2, 'https://b.test/').addOld(3, 'https://c.test/');
  const { profile } = await start(browser);
  browser.tabs.delete(ASKING);
  // The user closes one themselves meanwhile.
  browser.step = once((name, tabId) => name === 'remove' && tabId === 1, () => { browser.tabs.delete(3); });
  await openOverLink(profile, { task: 'leftovers', during: async ({ ws, heard }) => {
    ws.send(JSON.stringify({ id: 1, method: 'rechrome.leftovers', params: [{ close: 'all' }] }));
    const [{ tabs, report, gone }] = await answers(browser, heard, [1]);
    expect(tabs.map((tab: any) => [tab.id, tab.closed])).toEqual([[1, true], [2, true], [3, true]]);
    expect(report).toMatchObject({ total: 3, closed: 3 });
    expect(gone).toEqual([1]);
    ws.close();
    await until(() => browser.removed.length === 2);
  } });
  expect(browser.removed).toEqual([1, 2]);
});

test('the last tab of a profile stays if the user takes it or turns to it while the answer is on its way', async () => {
  for (const [what, params, change, waits] of [
    ['takes it', {}, { groupId: NO_GROUP }, false],
    ['turns to the tab of an idle session', { skipVisible: true }, { active: true }, true],
  ] as const) {
    const browser = new FakeChrome().add(1, 'https://a.test/');
    const { profile, connect } = await start(browser);
    const client = await connect([1], session);
    await Bun.sleep(10);
    browser.tabs.delete(ASKING);
    expect(await client.oncommand('rechrome.endTabs', params)).toMatchObject({ total: 1, closed: 1 });
    browser.change(1, change);
    client.closed = true;
    client.onclose();
    await Bun.sleep(100);
    expect({ what, removed: browser.removed, waits: profile._ownedTabs.isWaiting(1) }).toEqual({ what, removed: [], waits });
  }
});

test('a tab that took longer to close is not reported as open once the last one is about to go', async () => {
  const browser = new FakeChrome().add(1, 'https://a.test/').add(2, 'https://b.test/');
  const { connect } = await start(browser);
  const client = await connect([1, 2], session);
  await Bun.sleep(10);
  browser.tabs.delete(ASKING);
  const { remove } = browser.api.tabs;
  let tries = 0;
  browser.api.tabs.remove = async (id: number) => id === 1 ? void ++tries : await remove(id);
  browser.step = (name, tabId) => { // rech has given up on the first one
    if (name === 'get' && tabId === 2 && tries)
      browser.tabs.delete(1);
  };
  expect(await client.oncommand('rechrome.endTabs', {})).toMatchObject({ total: 2, closed: 2, failed: 0 });
  expect([tries, browser.removed]).toEqual([1, []]);
  client.closed = true;
  await until(() => browser.removed.length === 1);
  expect(browser.removed).toEqual([2]);
});

test('a client that does not end the connection after its answer holds up the last tab only for a while', async () => {
  const { answerInTime } = await import('../../packages/extension/src/relayConnection');
  const startedAt = Date.now();
  let closedAfter = 0;
  expect(await answerInTime({ closed: false }, async answer => {
    await answer('early');
    closedAfter = Date.now() - startedAt;
    return 'late';
  }, 100)).toBe('early');
  await until(() => closedAfter > 0);
  expect(closedAfter).toBeGreaterThanOrEqual(100);
});

test('when the extension can open no tab, the relay is still free for the connect page', async () => {
  // The old tab sleeps, so the session needs a new one.
  const browser = new FakeChrome([justLost(71)]).add(71, 'https://a.test/', { groupId: CLOSING, discarded: true });
  const { profile } = await start(browser);
  browser.api.tabs.create = async () => { throw new Error('Tabs cannot be edited right now (user may be dragging a tab).'); };
  let connections = 0;
  await expect(openOverLink(profile, { onConnection: () => { connections++; } })).rejects.toThrow('dragging');
  await Bun.sleep(50);
  expect(connections).toBe(0);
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
  const { profile } = await start(browser);
  const windows = withoutWindow(browser);
  await Promise.all(['one', 'two', 'three'].map(name => openOverLink(profile, { name: `session-${name}`, firstWindow: true })));
  await openOverLink(profile, { name: 'session-four' }); // now there is one
  expect(windows).toEqual([70]);
  expect([0, 1, 2, 3].map(n => browser.tabs.get(NEW + n)!).map(tab => [tab.windowId, tab.active])).toEqual([[70, true], [70, false], [70, false], [70, false]]);
});

test('the extension opens no first window on its own account: Chrome may have pinned tabs to bring back', async () => {
  const browser = new FakeChrome();
  const { profile } = await start(browser);
  const windows = withoutWindow(browser);
  let connections = 0;
  let sessions = 0;
  const open = async (firstWindow: boolean) => (await openOverLink(profile, { firstWindow, name: `session-${++sessions}`, onConnection: () => { connections++; } })).windowless ?? false;
  expect(await open(false)).toBe(true);

  // A whole window closes. rech found no pinned tabs in Chrome's files, but those may not know of this window's yet.
  const close = (isWindowClosing: boolean) => {
    browser.fire('removed', 60, { windowId: 69, isWindowClosing });
    browser.fire('windowRemoved', 69);
  };
  close(true);
  expect(await open(true)).toBe(true);
  expect([windows.length, connections, browser.tabs.has(NEW)]).toEqual([0, 0, false]);
  expect([profile._activeGroups.size, profile._comingBack.size, profile._connecting.size]).toEqual([0, 0, 0]);
  profile._lastClosed.at -= 15_000; // now they do
  expect(await open(true)).toBe(false);
  expect([windows.length, connections]).toEqual([1, 1]);

  // As a session's window closes: with its last tab. No other tab can have been pinned in there.
  windows.length = 0;
  close(false);
  expect(await open(true)).toBe(false);
  expect(await open(false)).toBe(false);
  expect(windows).toEqual([70]);
});

test('tabs of lost sessions that come back with the first window are found, and the groups of connected ones stay', async () => {
  const browser = new FakeChrome();
  const { profile, connect } = await start(browser);
  const windows = withoutWindow(browser);
  const RESTORED = 9;
  browser.api.tabGroups.query = async ({ color }: any) => (color === 'green' ? [CLIENT, RESTORED] : [CLOSING]).map(id => ({ id }));
  let listed: number[] | undefined;
  profile._listLeftovers = async () => { listed = (await profile._ownedTabs.leftovers()).tabs.map((tab: Tab) => tab.id); };
  await openOverLink(profile, { firstWindow: true });
  // If the user goes on where they left off, Chrome adds their tabs from last time.
  browser.addOld(1, 'https://a.test/', { groupId: RESTORED, windowId: windows[0] });
  browser.add(50, 'https://user.test/').add(51, 'https://b.test/');
  await connect([51], { ...session, session: 'session-b' });
  await until(() => browser.tabs.get(51)!.groupId === CLIENT);
  browser.change(50, { groupId: CLIENT }); // the user gives this one to the session

  await openOverLink(profile, { task: 'leftovers' });
  expect(listed).not.toContain(1); // Chrome may still be at it
  expect(profile._cleanUpAt).toBeLessThan(Date.now() + 10_000);
  profile._cleanUpAt = Date.now() - 1;
  await openOverLink(profile, { task: 'leftovers' });
  expect(listed).toContain(1);
  expect([50, 51].map(id => browser.tabs.get(id)!.groupId)).toEqual([CLIENT, CLIENT]);
});

test('a client that was let in with an old token leaves no link', async () => {
  for (const changed of [false, true]) {
    const browser = new FakeChrome();
    const { profile } = await start(browser);
    await openOverLink(profile, { during: async ({ ws, heard }) => {
      if (changed)
        profile._onMessage({ type: 'tokenChanged' }, {}, () => {});
      ws.send(JSON.stringify({ id: 1, method: 'rechrome.link', params: [{ id: 'profile-1', url: 'ws://127.0.0.1:1/link', key: 'k'.repeat(32) }] }));
      await until(() => heard.some(message => message.id === 1));
      expect(heard.find(message => message.id === 1).error).toBe(changed ? 'The token has changed' : undefined);
    } });
    expect(profile._daemonLinks._links).toHaveLength(changed ? 0 : 1);
    await profile._daemonLinks.clear();
  }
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
