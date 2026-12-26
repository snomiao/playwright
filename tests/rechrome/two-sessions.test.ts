/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// Which session gets a tab that a page opens, when two sessions have tabs in one window (rechrome #184).
import { expect, test } from 'bun:test';

type Tab = { id: number; url: string; pendingUrl?: string; groupId: number; openerTabId?: number };

// A stand-in for Chrome with tab groups. As in Chrome, a page's popup is created in the page's group, with the tab in
// front as its opener.
class FakeChrome {
  tabs = new Map<number, Tab>();
  front = 0;
  // Called when a group was created, before the one who asked for it hears its id.
  ongroup: (groupId: number) => unknown = () => {};
  private _groups = 0;
  private _listeners = new Map<string, Set<(...args: any[]) => void>>();

  constructor() {
    const event = (name: string) => ({
      addListener: (l: any) => this._listeners.set(name, (this._listeners.get(name) ?? new Set()).add(l)),
      removeListener: (l: any) => this._listeners.get(name)?.delete(l),
    });
    (globalThis as any).chrome = {
      runtime: { getManifest: () => ({ version: '0' }), getURL: (path: string) => `chrome-extension://test/${path}` },
      action: { setBadgeText: async () => {}, setTitle: async () => {}, setBadgeBackgroundColor: async () => {} },
      tabGroups: { update: async () => {} },
      tabs: {
        onCreated: event('created'), onRemoved: event('removed'), onUpdated: event('updated'),
        get: async (id: number) => ({ ...this.tabs.get(id)! }),
        query: async ({ groupId }: any) => [...this.tabs.values()].filter(t => t.groupId === groupId).map(t => ({ ...t })),
        group: async ({ groupId, tabIds }: { groupId?: number, tabIds: number[] }) => {
          const id = groupId ?? ++this._groups;
          for (const tabId of tabIds) {
            this.tabs.get(tabId)!.groupId = id;
            this.fire('updated', tabId, { groupId: id }, { ...this.tabs.get(tabId)! });
          }
          if (groupId === undefined)
            await this.ongroup(id);
          return id;
        },
      },
      debugger: { onEvent: event('debugger'), onDetach: event('detached'), attach: async () => {}, detach: async () => {}, sendCommand: async () => ({}) },
      webNavigation: { onCreatedNavigationTarget: event('navigationTarget') },
    };
  }

  fire(name: string, ...args: any[]) {
    for (const listener of [...this._listeners.get(name) ?? []])
      listener(...args);
  }

  popup(sourceTabId: number, tabId: number) {
    const tab = { id: tabId, url: 'https://a.test/popup', groupId: this.tabs.get(sourceTabId)!.groupId, openerTabId: this.front };
    this.tabs.set(tabId, tab);
    this.fire('created', { ...tab });
    this.fire('navigationTarget', { sourceTabId, tabId });
  }
}

// A tab that Chrome opens for another program: no group, the tab in front as its opener, and not loaded yet.
const opened = (browser: FakeChrome, id: number, address: string): Tab => ({ id, url: '', pendingUrl: address, groupId: -1, openerTabId: browser.front });

const settle = () => Bun.sleep(20);

async function setUp() {
  const browser = new FakeChrome();
  const { RelayConnection } = await import('../../packages/extension/src/relayConnection');
  const { ConnectedTabGroup } = await import('../../packages/extension/src/connectedTabGroup');
  // The list of the sessions' tabs, and those that are the user's.
  const list = new Map<number, string>();
  const users = new Set<number>();
  const tabs: any = {
    has: (id: number) => list.has(id),
    driverOf: (id: number) => list.get(id),
    add: (id: number, { session }: any) => { users.delete(id); list.set(id, session); },
    keep: (id: number) => { list.delete(id); users.add(id); },
    setGroup() {}, lost: async () => {},
  };
  // A client whose relay attaches to every tab it hears of, as ours does.
  const connect = (session: string, tabId: number) => {
    browser.tabs.set(tabId, { id: tabId, url: `https://a.test/${session}`, groupId: -1 });
    browser.front = tabId;
    let id = 0;
    const send = (method: string, ...params: any[]) => ws.onmessage({ data: JSON.stringify({ id: ++id, method, params }) });
    const ws: any = { readyState: 1, close() {}, send: (data: string) => {
      const { method, params } = JSON.parse(data);
      if (method === 'chrome.tabs.onCreated' && !connection.attachedTabs.has(params[0].id))
        send('chrome.debugger.attach', { tabId: params[0].id }, '1.3');
    } };
    const connection = new RelayConnection(ws, 2);
    const group = new ConnectedTabGroup(connection, [{ ...browser.tabs.get(tabId)! }] as any, session, { tabs, session: { session } as any, relayUrl: '' });
    return { group, send, act: () => send('chrome.debugger.sendCommand', { tabId }, 'Runtime.evaluate', {}), tabs: () => [...connection.attachedTabs] };
  };
  return { browser, connect, list, users };
}

test('a tab opened by the session in the back is its own, not the one of the session in front', async () => {
  const { browser, connect, list, users } = await setUp();
  const back = connect('back', 1);
  await settle();
  const front = connect('front', 2);
  await settle();
  back.act();
  browser.popup(1, 3);
  await settle();
  expect(back.tabs()).toEqual([1, 3]);
  expect(front.tabs()).toEqual([2]);
  expect([...list]).toEqual([[1, 'back'], [2, 'front'], [3, 'back']]);
  expect([...users]).toEqual([]);
  expect(browser.tabs.get(3)!.groupId).toBe(browser.tabs.get(1)!.groupId);

  // The one in front still gets its own.
  front.act();
  browser.popup(2, 4);
  await settle();
  expect(back.tabs()).toEqual([1, 3]);
  expect(front.tabs()).toEqual([2, 4]);
  expect(list.get(4)).toBe('front');
  back.group.close('done');
  front.group.close('done');
});

test("another session's connect page is not the session's in front", async () => {
  for (const loaded of [false, true]) {
    const { browser, connect } = await setUp();
    const front = connect('front', 1);
    await settle();
    front.act();
    const page = opened(browser, 2, 'chrome-extension://test/connect.html?attempt=x');
    if (loaded)
      Object.assign(page, { url: page.pendingUrl, pendingUrl: undefined });
    browser.tabs.set(2, page);
    browser.fire('created', { ...page });
    await settle();
    expect({ loaded, tabs: front.tabs() }).toEqual({ loaded, tabs: [1] });
    expect(browser.tabs.get(2)!.groupId).toBe(-1);

    // Pages of other extensions and of the web are not meant.
    const other = opened(browser, 3, 'chrome-extension://test2/connect.html');
    browser.tabs.set(3, other);
    browser.fire('created', { ...other });
    await settle();
    expect(front.tabs()).toEqual([1, 3]);
    front.group.close('done');
  }
});

test("no client has Chrome pause the service workers of its pages: the connect page's is the extension itself", async () => {
  const { connect } = await setUp();
  const sent: any[] = [];
  (globalThis as any).chrome.debugger.sendCommand = async (_: any, method: string, params: any) => {
    sent.push([method, params]);
    return {};
  };
  const { group, send } = connect('a', 1);
  await settle();
  const params = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
  send('chrome.debugger.sendCommand', { tabId: 1 }, 'Target.setAutoAttach', params);
  send('chrome.debugger.sendCommand', { tabId: 1 }, 'Target.setAutoAttach', { ...params, filter: [{}] });
  send('chrome.debugger.sendCommand', { tabId: 1 }, 'Page.enable');
  await settle();
  expect(sent).toEqual([
    ['Target.setAutoAttach', { ...params, filter: [{ type: 'service_worker', exclude: true }, { type: 'browser', exclude: true }, { type: 'tab', exclude: true }, {}] }],
    ['Target.setAutoAttach', { ...params, filter: [{}] }],
    ['Page.enable', undefined],
  ]);
  group.close('done');
});

test('a tab the user opens from the session in the back stays theirs', async () => {
  const { browser, connect, list } = await setUp();
  const back = connect('back', 1);
  await settle();
  const front = connect('front', 2);
  await settle();
  front.act();
  browser.popup(1, 3);
  await settle();
  expect(list.has(3)).toBe(false);
  expect(front.tabs()).toEqual([2]);
  back.group.close('done');
  front.group.close('done');
});

test('a tab that a page opens while its group is being created is not missed', async () => {
  const { browser, connect, list } = await setUp();
  browser.ongroup = async () => {
    browser.ongroup = () => {};
    client.act();
    browser.popup(1, 3);
    await settle();
  };
  const client = connect('only', 1);
  await Bun.sleep(60);
  expect(client.tabs()).toEqual([1, 3]);
  expect([...list]).toEqual([[1, 'only'], [3, 'only']]);
  client.group.close('done');
});
