/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// A session's tab on its way to about:blank. The stand-in for the browser says what Chrome 148 and 159 say, in their order, and
// has what matters of their rules. The real ones are tested in rech (session-tabs.browser.test.ts).
import { expect, spyOn, test } from 'bun:test';
import http from 'node:http';
import { isBlankPage } from '../../packages/playwright-core/src/tools/mcp/blankPage';
import { BrowserModel } from '../../packages/playwright-core/src/tools/mcp/browserModel';
import { CDPRelayServer } from '../../packages/playwright-core/src/tools/mcp/cdpRelay';

const REFUSED = 'http://127.0.0.1:1/about:blank';
const EXTENSION = 'chrome-extension://id';
const MAIN = 'main-frame';
type Event = [method: string, params: any, sessionId?: string];

const cleared: Event = ['Runtime.executionContextsCleared', {}];
const navigated = (loaderId: string, url: string, more = {}, id = MAIN): Event => ['Page.frameNavigated', { frame: { id, loaderId, url, ...more } }];
const lifecycle = (loaderId: string, name: string, frameId = MAIN): Event => ['Page.lifecycleEvent', { frameId, loaderId, name }];
const context = (page: string, origin: string, isDefault: boolean, frameId = MAIN): Event =>
  ['Runtime.executionContextCreated', { context: { id: isDefault ? 1 : 2, uniqueId: `${isDefault ? 'page' : 'own'} ${page}`, name: isDefault ? '' : '__playwright_utility_world_page@1', origin, auxData: { frameId, isDefault } } }];
// Another extension's script in the page, or one of our own.
const foreign = (page: string, origin = 'chrome-extension://other'): Event =>
  ['Runtime.executionContextCreated', { context: { id: 3, uniqueId: `foreign ${page}`, name: 'Its name', origin, auxData: { frameId: MAIN, isDefault: false } } }];
const request = (loaderId: string, url: string, requestId = loaderId): Event => ['Network.requestWillBeSent', { frameId: MAIN, loaderId, requestId, request: { url } }];
const paused = (url: string): Event => ['Fetch.requestPaused', { frameId: MAIN, networkId: 'network', requestId: `job ${url}`, request: { url } }];
const thrown: Event = ['Runtime.exceptionThrown', { exceptionDetails: { executionContextId: 1 } }];
const logged: Event = ['Log.entryAdded', { entry: { text: 'Failed to load resource' } }];

// Everything that Chrome says of a page. `id` is another one than the page's own when Playwright hears of it as the one it waits for.
const shown = (page: string, url: string, origin: string, id = page): Event[] =>
  [cleared, lifecycle(page, 'init'), cleared, navigated(id, url), context(page, origin, true), context(page, origin, false), lifecycle(page, 'DOMContentLoaded'), lifecycle(page, 'load')];
const blank = (page: string, id = page) => shown(page, 'about:blank', '://', id);
// What is left of a page of the way.
const passed = (page: string): Event[] => [cleared, lifecycle(page, 'init'), cleared];

const turn = () => new Promise<void>(done => setImmediate(done));
const turns = async (count = 30) => {
  for (let i = 0; i < count; i++)
    await turn();
};

class Tab {
  readonly heard: Event[] = [];
  readonly sent: [method: string, params: any][] = [];
  readonly model = new BrowserModel((method, params) => this.run(method, params));
  page = { id: 'L0', url: 'https://a.test/', origin: 'https://a.test' };
  // The page that opened the tab, as the tab sees it, and as Chrome's main process knows it.
  opener: { seen: boolean, known: boolean } = { seen: false, known: false };
  isCrashed = false;
  base: string | undefined;
  // Where another extension redirects the refused address.
  redirected: string | undefined;
  // Other rules than those of the Chrome that we know.
  answer: (method: string, params: any) => any = () => undefined;
  // Where the browser's events go.
  onEvent = (source: { tabId: number, sessionId?: string }, method: string, params: any) => this.model.onDebuggerEvent(source, method, params);
  private _pages = 0;

  constructor() {
    this.model.connectOverCDP(({ method, params, sessionId }) => void this.heard.push(sessionId === 'pw-tab-1' ? [method!, params] : [method!, params, sessionId ?? 'browser']));
  }

  // A command of the relay's, as the extension passes it on.
  async run(method: string, [, command, params]: any[]): Promise<any> {
    if (method !== 'chrome.debugger.sendCommand')
      return {};
    this.sent.push([command, params]);
    await turn();
    return await this.answer(command, params) ?? await this._on(command, params);
  }

  // As Playwright starts.
  async attach() {
    this.model.onTabCreated({ id: 1 } as any);
    await this.model.enableAutoAttach();
    const { frameTree } = await this.model.sendCommand('pw-tab-1', 'Page.getFrameTree', undefined);
    this.heard.length = this.sent.length = 0;
    return frameTree.frame;
  }

  say(...events: Event[]) {
    for (const [method, params, sessionId] of events)
      this.onEvent({ tabId: 1, sessionId }, method, structuredClone(params));
  }

  async goto(url: string, params: object = { frameId: MAIN }, sessionId = 'pw-tab-1') {
    const answer = await this.model.sendCommand(sessionId, 'Page.navigate', { url, ...params });
    this.heard.push(['answer', answer]);
    await turns();
  }

  // The way of any page into the tab.
  async show(url: string, origin: string, id = `L${++this._pages}`) {
    this.page = { id, url, origin };
    this.say(...shown(id, url, origin));
    await turns();
  }

  private async _on(command: string, params: any) {
    const targetInfo = { targetId: MAIN, url: this.page.url, canAccessOpener: this.opener.known };
    if (command === 'Target.getTargetInfo')
      return { targetInfo };
    if (command === 'Page.getFrameTree')
      return { frameTree: { frame: { id: MAIN, loaderId: this.page.id, url: this.page.url } } };
    if (command === 'Page.navigate')
      return this._open(params.url, EXTENSION);
    if (command === 'Runtime.evaluate') {
      if (params.uniqueContextId !== `own ${this.page.id}`)
        throw new Error('uniqueContextId not found');
      const tab = this;
      const scope = {
        name: 'its name',
        document: { documentElement: { append: (element: any) => tab.base = element.href }, createElement: () => ({}) },
        location: { replace: (url: string) => void this._open(url, this.page.origin) },
        // One finds the tab itself by its own name.
        open(url: string, name: string) {
          if (!url && name === this.name)
            tab.opener = { seen: true, known: true };
        },
        // Chrome's main process hears only of a change.
        set opener(opener: null) { tab.opener = { seen: false, known: tab.opener.known && !tab.opener.seen }; },
      };
      new Function('scope', `with (scope) { ${params.expression} }`)(scope);
      expect(scope.name).toBe('its name');
      return { result: { type: 'undefined' } };
    }
    return {};
  }

  private _open(url: string, origin: string) {
    const id = `L${++this._pages}`;
    if (url === REFUSED && !this.redirected) {
      this.say(request(id, REFUSED));
      setImmediate(() => {
        this.page = { id, url: 'chrome-error://chromewebdata/', origin: '://' };
        this.say(cleared, lifecycle(id, 'init'), cleared, navigated(id, this.page.url, { unreachableUrl: REFUSED }), context(id, '://', true), thrown, context(id, '://', false),
            request(id, 'data:image/png;base64,', '80224.2'), logged, lifecycle(id, 'DOMContentLoaded'), lifecycle(id, 'load'));
      });
      return { frameId: MAIN, loaderId: id, errorText: 'net::ERR_UNSAFE_PORT' };
    }
    if (this.page.url.startsWith('chrome-error:') && this.opener.known)
      this.isCrashed = true;
    setImmediate(() => this.show(this.redirected ?? url, origin, id));
    return { frameId: MAIN, loaderId: id };
  }
}

const tabAt = async (url = 'https://a.test/', origin = 'https://a.test') => {
  const tab = new Tab();
  tab.page = { id: 'L0', url, origin };
  await tab.attach();
  return tab;
};
const answered = (loaderId: string): Event => ['answer', { frameId: MAIN, loaderId }];

test('the tab goes over a page that belongs to nobody, and Playwright only hears of the blank one', async () => {
  const tab = await tabAt();
  await tab.goto('about:blank');
  // The page has the id from the answer.
  expect(tab.heard).toEqual([answered('L1'), ...passed('L1'), ...blank('L2', 'L1')]);
  expect(tab.page).toEqual({ id: 'L2', url: 'about:blank', origin: '://' });
  expect(tab.base).toBe('about:blank');
  expect(tab.sent.map(([method]) => method)).toEqual(['Page.navigate', 'Target.getTargetInfo', 'Runtime.evaluate']);

  // From then on, everything is passed on again. The next time is the same, also for a script that names no frame.
  tab.heard.length = 0;
  const own = [thrown, logged, request('L2', 'https://a.test/image'), lifecycle('L2', 'networkIdle'), context('L2', '://', false)];
  tab.say(...own);
  expect(tab.heard).toEqual(own);
  tab.heard.length = 0;
  await tab.goto('about:blank', {});
  expect(tab.heard).toEqual([answered('L3'), ...passed('L3'), ...blank('L4', 'L3')]);
});

test('a page that another one has opened lets go of that one first, or Chrome would crash', async () => {
  // The second has gone to another site: then the tab doesn't see it any more.
  for (const opener of [{ seen: true, known: true }, { seen: false, known: true }]) {
    const tab = await tabAt();
    tab.opener = opener;
    await tab.goto('about:blank');
    expect(tab).toMatchObject({ isCrashed: false, page: { url: 'about:blank', origin: '://' }, opener: { seen: false, known: false } });
  }
  // One that comes in between.
  const late = await tabAt();
  late.answer = method => void (method === 'Runtime.evaluate' && (late.opener = { seen: true, known: true }));
  await late.goto('about:blank');
  expect(late).toMatchObject({ isCrashed: false, page: { url: 'about:blank', origin: '://' } });

  // In a Chrome where it doesn't work, the tab stays at the error page, and Playwright hears of that one.
  const tab = await tabAt();
  tab.answer = method => method === 'Target.getTargetInfo' ? { targetInfo: { canAccessOpener: true } } : undefined;
  await tab.goto('about:blank');
  expect(tab.isCrashed).toBe(false);
  expect(tab.heard).toEqual([answered('L1'), ...passed('L1'), navigated('L1', 'chrome-error://chromewebdata/', { unreachableUrl: REFUSED }), context('L1', '://', true), thrown, context('L1', '://', false),
    logged, lifecycle('L1', 'DOMContentLoaded'), lifecycle('L1', 'load')]);
  tab.heard.length = 0;
  tab.say(thrown, lifecycle('L1', 'networkIdle'));
  await tab.show('https://a.test/', 'https://a.test', 'L9');
  expect(tab.heard).toEqual([thrown, lifecycle('L1', 'networkIdle'), ...shown('L9', 'https://a.test/', 'https://a.test')]);
});

test('when the tab stays at the error page for another reason, Playwright hears of it after a while', async () => {
  const timers = spyOn(globalThis, 'setTimeout'); const ended = spyOn(globalThis, 'clearTimeout');
  try {
    const tab = await tabAt();
    await tab.goto('about:blank');
    tab.heard.length = 0;
    tab.answer = method => method === 'Runtime.evaluate' ? {} : undefined;
    await tab.goto('about:blank');
    expect(tab.heard).toEqual([answered('L3'), ...passed('L3')]);
    const [giveUp, patience] = timers.mock.calls.at(-1)!;
    expect(patience).toBe(10_000);
    (giveUp as () => void)();
    expect(tab.heard.slice(4, 6)).toEqual([navigated('L3', 'chrome-error://chromewebdata/', { unreachableUrl: REFUSED }), context('L3', '://', true)]);

    // Nobody waits any more once the tab has gone on.
    tab.answer = () => undefined;
    await tab.goto('about:blank');
    expect(ended.mock.calls.flat()).toContain(timers.mock.results.at(-1)!.value);
  } finally {
    timers.mockRestore();
    ended.mockRestore();
  }
});

test('the extension\'s own blank page, however the tab came there, gives way to one that belongs to nobody', async () => {
  const tab = await tabAt();
  await tab.show('about:blank', EXTENSION, 'mine');
  // Playwright knows where the tab is, but can't run anything there.
  expect(tab.heard).toEqual([...blank('mine').filter(([method]) => method !== 'Runtime.executionContextCreated'), ...passed('L1'), ...blank('L2', 'L1')]);
  expect(tab.page.origin).toBe('://');
  // Another extension may redirect the tab to such an address.
  for (const url of ['about:blank?x', 'about:blank#x']) {
    await tab.show(url, EXTENSION);
    expect(tab.page).toMatchObject({ url: 'about:blank', origin: '://' });
  }

  // Also when the session finds it, or finds the tab on its way.
  for (const [url, origin] of [['about:blank', EXTENSION], ['chrome-error://chromewebdata/', '://']] as const) {
    const found = new Tab();
    found.page = { id: 'L0', url, origin };
    found.answer = method => method === 'Page.getFrameTree' ? { frameTree: { frame: { id: MAIN, loaderId: 'L0', url, unreachableUrl: url === 'about:blank' ? undefined : REFUSED } } } : undefined;
    expect((await found.attach()).url).toBe(url);
    found.say(context('L0', origin, true), context('L0', origin, false), context('L0', origin, false));
    await turns();
    expect(found.heard.filter(([method]) => method === 'Runtime.executionContextCreated')).toEqual(blank(`L${url === 'about:blank' ? 2 : 1}`).slice(4, 6));
    expect(found.page).toMatchObject({ url: 'about:blank', origin: '://' });
  }
});

test('a blank page keeps its name over a reload of the extension', async () => {
  const tab = await tabAt();
  await tab.goto('about:blank');
  expect(tab.heard).toContainEqual(navigated('L1', 'about:blank'));
  tab.model.onExtensionAway();
  tab.model.onTabCreated({ id: 1 } as any);
  await tab.model.enableAutoAttach();
  expect(await tab.model.sendCommand('pw-tab-2', 'Page.getFrameTree', undefined)).toEqual({ frameTree: { frame: { id: MAIN, loaderId: 'L1', url: 'about:blank' } } });
});

// `rech close` with keep-last: the extension has sent the tab there, and answers before it has arrived. Or, since 0.2.8, a new
// tab has taken its place.
test('the tab that a session leaves blank gets there before the session goes', async () => {
  const server = http.createServer();
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const relay = new CDPRelayServer(server, 'chrome'); const tab = new Tab();
  const connect = async (url: string, onMessage: (message: any) => unknown) => {
    const ws = new WebSocket(url);
    ws.onmessage = event => void onMessage(JSON.parse(String(event.data)));
    await new Promise(done => ws.onopen = done);
    return (message: object) => ws.send(JSON.stringify(message));
  };
  try {
    const extension = await connect(relay.extensionEndpoint(), async ({ id, method, params }) => {
      if (method !== 'rechrome.endTabs')
        return extension({ id, result: await tab.run(method, params) });
      const [{ blanked, isLate, isLost, isGone }] = params;
      if (isGone)
        return extension({ id, result: { blanked } }), extension({ method: 'chrome.tabs.onRemoved', params: [1, {}] });
      if (isLate) {
        tab.say(context(tab.page.id, tab.page.origin, true)); // the page that it still has
        setTimeout(() => tab.show('about:blank', EXTENSION), 50);
      }
      if (blanked && !isLate && !isLost)
        await tab.show('about:blank', EXTENSION).then(() => Bun.sleep(100));
      extension({ id, result: { blanked } });
    });
    tab.onEvent = (...params) => extension({ method: 'chrome.debugger.onEvent', params });
    extension({ method: 'extension.initialized', params: [{ version: '0.2.7' }] });
    extension({ method: 'chrome.tabs.onCreated', params: [{ id: 1 }] });
    const answers = new Map<number, () => void>();
    const client = await connect(relay.cdpEndpoint(), ({ id }) => answers.get(id)?.());
    for (const [id, method, sessionId] of [[1, 'Target.setAutoAttach'], [2, 'Page.getFrameTree', 'pw-tab-1']] as const)
      await new Promise<void>(done => client({ id, method, sessionId, ...(answers.set(id, done), {}) }));

    // It was at one before: that doesn't count.
    await tab.show('about:blank', '://');
    await tab.show('https://a.test/', 'https://a.test');
    // It gets there after the answer, before it, or not at all.
    for (const how of [{ blanked: true, isLate: true }, { blanked: true }, { blanked: false }, { blanked: true, isGone: true }]) {
      const start = Date.now();
      expect(await relay.endTabs(how)).toEqual({ blanked: how.blanked });
      expect(tab.page).toMatchObject(how.blanked && !how.isGone ? { url: 'about:blank', origin: '://' } : {});
      expect(Date.now() - start).toBeLessThan(2_000);
      await tab.show('https://a.test/', 'https://a.test');
    }
    // It says that it has sent the tab there, but nothing comes. Then the session doesn't wait for ever.
    const start = Date.now();
    expect(await relay.endTabs({ blanked: true, isLost: true })).toEqual({ blanked: true });
    expect(Date.now() - start).toBeLessThan(4_500);
  } finally {
    relay.stop();
    server.close();
  }
});

test('the script of an extension in a page says nothing about whose the page is', async () => {
  for (const origin of ['https://a.test', '://']) {
    const tab = await tabAt();
    await tab.show('about:blank', origin, 'other');
    const scripts = [foreign('other'), foreign('other', EXTENSION)];
    tab.say(...scripts);
    await turns();
    expect(tab.heard).toEqual([...shown('other', 'about:blank', origin), ...scripts]);
    expect(tab.sent).toEqual([]);
  }
  // Nor does it get the tab away from a page of the extension's: only Playwright's own world does.
  const tab = new Tab();
  tab.page = { id: 'L0', url: 'about:blank', origin: EXTENSION };
  await tab.attach();
  tab.say(context('L0', EXTENSION, true), foreign('L0'));
  await turns();
  expect(tab).toMatchObject({ sent: [], heard: [] });
  tab.say(context('L0', EXTENSION, false));
  await turns();
  expect(tab.page).toMatchObject({ url: 'about:blank', origin: '://' });
});

test('any other page stays: the blank page of a site, and what else the extension has', async () => {
  for (const [url, origin] of [['about:blank', 'https://a.test'], ['about:blank', '://'], [`${EXTENSION}/session.html`, EXTENSION], ['chrome-error://chromewebdata/', '://']] as const) {
    const tab = await tabAt();
    await tab.show(url, origin, 'other');
    expect(tab.heard).toEqual(shown('other', url, origin));
    expect(tab.sent).toEqual([]);
    const found = await tabAt(url, origin);
    found.say(context('L0', origin, true), context('L0', origin, false));
    await turns();
    expect(found.heard).toEqual([context('L0', origin, true), context('L0', origin, false)]);
    expect(found.sent).toEqual([]);
  }
  // Nor is a frame's like that of the tab.
  const tab = await tabAt('about:blank', '://');
  const others = [navigated('frame', 'about:blank', {}, 'frame'), context('frame', EXTENSION, false, 'frame')];
  tab.say(...others);
  await turns();
  expect(tab.heard).toEqual(others);
  expect(tab.sent).toEqual([]);
});

test('when another extension brings the tab back every time, it counts as crashed', async () => {
  const tab = await tabAt();
  tab.redirected = 'about:blank';
  await tab.goto('about:blank');
  expect(tab.sent.filter(([method]) => method === 'Runtime.evaluate')).toHaveLength(3);
  expect(tab.heard.filter(([method]) => method === 'Inspector.targetCrashed')).toEqual([['Inspector.targetCrashed', {}]]);
  expect(tab.heard.filter(([method]) => method === 'Runtime.executionContextCreated')).toEqual([]);

  // It may come there as often as it likes when it gets away each time.
  const other = await tabAt();
  for (let i = 0; i < 5; i++)
    await other.show('about:blank', EXTENSION);
  expect(other.heard.filter(([method]) => method === 'Inspector.targetCrashed')).toEqual([]);
  expect(other.heard.filter(([method]) => method === 'Runtime.executionContextCreated')).toHaveLength(10);
});

test('a session that catches requests isn\'t asked about the refused address', async () => {
  const tab = await tabAt();
  tab.answer = (method, params) => void (method === 'Page.navigate' && tab.say(paused('https://a.test/'), paused(params.url)));
  await tab.goto('about:blank');
  expect(tab.sent[1]).toEqual(['Fetch.continueRequest', { requestId: `job ${REFUSED}` }]);
  expect(tab.heard.filter(([method]) => method === 'Fetch.requestPaused')).toEqual([paused('https://a.test/')]);
});

test('what the rest of the tab does meanwhile is passed on', async () => {
  const others: Event[] = [navigated('L8', 'https://b.test/', {}, 'frame'), context('L8', 'https://b.test', true, 'frame'), request('L0', 'https://a.test/'), lifecycle('L0', 'load'),
    // Another process has its own names for things.
    ['Runtime.exceptionThrown', { exceptionDetails: { executionContextId: 1 } }, 'child'], ['Log.entryAdded', { entry: { text: 'x' } }, 'child']];
  const tab = await tabAt();
  tab.answer = method => void (method === 'Target.getTargetInfo' && tab.say(...others));
  await tab.goto('about:blank');
  expect(tab.heard).toEqual([answered('L1'), ...passed('L1'), ...others, ...blank('L2', 'L1')]);
});

test('when the tab goes elsewhere on the way, Playwright hears of another page than the one it waits for', async () => {
  for (const [url, more] of [['https://user.test/', {}], ['chrome-error://chromewebdata/', { unreachableUrl: 'https://nowhere.test/' }]] as const) {
    const tab = await tabAt();
    const elsewhere: Event[] = [cleared, navigated('user', url, more), context('user', '://', true), context('user', '://', false)];
    tab.answer = method => {
      if (method === 'Target.getTargetInfo') {
        tab.page.id = 'user';
        tab.say(...elsewhere);
      }
    };
    await tab.goto('about:blank');
    expect(tab.heard).toEqual([answered('L1'), ...passed('L1'), ...elsewhere]);
  }
});

test('of two at once, the later one arrives', async () => {
  const tab = await tabAt();
  let first: ((answer: object) => void) | undefined;
  tab.answer = (method, params) => {
    if (method !== 'Page.navigate')
      return;
    // Chrome gives up the first when the second starts.
    if (!first) {
      tab.say(request('L1', params.url));
      return new Promise(done => first = done);
    }
    first({ frameId: MAIN, loaderId: 'L1', errorText: 'net::ERR_ABORTED' });
  };
  await Promise.all([tab.goto('about:blank'), tab.goto('about:blank')]);
  const [aborted, , ...rest] = tab.heard;
  expect(aborted).toEqual(['answer', { frameId: MAIN, loaderId: 'L1', errorText: 'net::ERR_ABORTED' }]);
  expect(rest).toEqual([...passed('L1'), ...blank('L2', 'L1')]);
});

test('a page that doesn\'t want to be left stays, and what goes wrong is the answer', async () => {
  const tab = await tabAt();
  // Such a navigation may have no id.
  const stays = { frameId: MAIN, errorText: 'net::ERR_ABORTED' };
  tab.answer = () => stays;
  await tab.goto('about:blank');
  expect(tab.heard).toEqual([['answer', stays]]);
  tab.answer = () => { throw new Error('Debugger is not attached'); };
  await expect(tab.goto('about:blank')).rejects.toThrow('Debugger is not attached');
  tab.answer = () => undefined;
  await tab.goto('about:blank');
  expect(tab.page).toMatchObject({ url: 'about:blank', origin: '://' });
});

test('a frame stays where it is', async () => {
  const tab = await tabAt();
  tab.say(['Target.attachedToTarget', { sessionId: 'child' }]);
  for (const [params, sessionId] of [[{ frameId: 'frame' }], [{ frameId: 'child-frame' }, 'child'], [{}, 'child']] as const)
    await expect(tab.goto('about:blank', params, sessionId)).rejects.toThrow('An extension can\'t send a frame to about:blank. The page around it can, with iframe.src = \'about:blank\'.');
  expect(tab.sent).toEqual([]);
  tab.answer = method => method === 'Page.navigate' ? { frameId: 'frame', loaderId: 'L5' } : undefined;
  await tab.goto('https://b.test/', { frameId: 'child-frame' }, 'child');
  expect(tab.sent).toEqual([['Page.navigate', { url: 'https://b.test/', frameId: 'child-frame' }]]);
});

test('no other address with about: gets to Chrome', async () => {
  for (const url of ['about:blank', ' about:blank\n', 'About:blank'])
    expect(isBlankPage(url)).toBe(true);
  for (const url of ['https://a.test/about:blank', 'http://about:80/', 'data:text/html,about:blank', 'chrome://about', 'https://view-source:80/', '', 'nonsense'])
    expect(isBlankPage(url)).toBe(false);
  for (const url of ['about:version', 'about:', 'about:srcdoc', 'about:blank/', 'about:blank?a', 'about:blank#b', 'ABOUT:BLANK', 'view-source:about:blank', 'view-source:https://a.test/', 'View-Source:ABOUT:foo'])
    expect(() => isBlankPage(url)).toThrow(`An extension can't open ${url}. Of such addresses, only about:blank works.`);
  const tab = await tabAt();
  await expect(tab.goto('about:version')).rejects.toThrow('An extension can\'t open about:version');
  await tab.goto('https://a.test/');
  expect(tab.sent.map(([, params]) => params.url)).toEqual(['https://a.test/']);
});
