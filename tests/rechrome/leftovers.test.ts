/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// Closing the tabs rech left behind (rechrome #184), against a stand-in for Chrome where a test can do something at
// any step of the search or of the closing: a session comes back, the user pins a tab, and so on.
import { expect, test } from 'bun:test';

const EXTENSION = 'chrome-extension://test';
const TOKEN = 'synthetic-extension-token';
const NO_GROUP = -1;
const CLOSING = 7;
const CLIENT = 8;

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
      runtime: { id: 'test', onMessage: event('message'), onStartup: event('startup'), onInstalled: event('installed'), getURL: (p: string) => EXTENSION + p, getManifest: () => ({ version: '0' }), getPlatformInfo: async () => ({ os: 'mac' }) },
      action: { onClicked: event('clicked'), setBadgeText: async () => {}, setTitle: async () => {}, setBadgeBackgroundColor: async () => {} },
      alarms: { onAlarm: event('alarm'), create: async () => {}, clear: async () => {} },
      idle: { queryState: async () => 'idle' },
      storage: { local: { get: async () => ({ rechTabs: { tabs: records, kept: [] } }), set: async () => {} }, session: { get: async () => ({}), set: async () => {} } },
      windows: { get: async () => ({ state: 'normal' }), getAll: async () => [{ tabs: [...this.tabs.values()] }], onRemoved: event('windowRemoved') },
      tabGroups: { query: async () => [{ id: CLOSING }], get: async (id: number) => id === CLOSING ? { id, color: 'grey', title: 'closing' } : { id, color: 'blue', title: 'mine' }, update: async () => {} },
      tabs: {
        onRemoved: event('removed'), onReplaced: event('replaced'), onUpdated: event('updated'), onActivated: event('activated'), onCreated: event('created'),
        query: async (q: any = {}) => [...this.tabs.values()].filter(t => ['groupId', 'windowId', 'active'].every(key => q[key] === undefined || (t as any)[key] === q[key])).map(t => ({ ...t })),
        get: async (id: number) => tab(id),
        update: async (id: number, o: any) => this.change(id, o),
        group: async ({ tabIds }: { tabIds: number[] }) => { tabIds.forEach(id => this.change(id, { groupId: CLIENT })); return CLIENT; },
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
        onEvent: event('debugger'),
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

const lostRecord = (tabId: number, session = 'session-a'): Record => ({ session, graceMs: 600_000, policy: 'all', tabId, groupId: CLOSING, openedAt: 1, lostAt: Date.now() });

async function start(browser: FakeChrome) {
  const { PlaywrightExtension } = await import('../../packages/extension/src/background');
  const { ConnectedTabGroup } = await import('../../packages/extension/src/connectedTabGroup');
  const profile: any = new PlaywrightExtension();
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
        setTimeout(() => { client.attachedTabs.add(tab.id); client.ontabattached(tab.id); });
      } };
      profile._activeGroups.add(new ConnectedTabGroup(client, tabIds.map(id => ({ ...browser.tabs.get(id)! })) as any, 'client', owner && { tabs: profile._ownedTabs, session: owner, relayUrl: '' }));
      return client;
    },
    leftovers: async (close?: 'all' | number[]) => await connection.oncommand('rechrome.leftovers', { close }) as { tabs: { id: number, url: string, title: string, closed?: boolean }[], report?: any },
    takeBack: async (session = 'session-a') => (await profile._ownedTabs.takeBack(session)).map((tab: Tab) => tab.id) as number[],
  };
}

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
