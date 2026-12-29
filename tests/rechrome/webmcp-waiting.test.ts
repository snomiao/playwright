/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// A tab lists the tools of a page again when they change, once the page has loaded. Until then nothing of that may look like
// something that a script has left on the page: a session with any of it refuses a reload of the extension.
import { expect, test } from 'bun:test';
import { EventEmitter } from 'events';

async function setUp() {
  const { Tab } = await import('../../packages/playwright-core/src/tools/backend/tab');
  const loadStates = new Set<string>();
  const lists = { count: 0 };
  const frame: any = {
    _loadStates: loadStates, url: () => 'https://a.test/', name: () => '', parentFrame: () => null,
    webmcp: Object.assign(new EventEmitter(), { tools: async () => { ++lists.count; return []; } }),
    // As Playwright does it: the listeners stay until the page has loaded.
    waitForLoadState: () => new Promise<void>(resolve => {
      if (loadStates.has('load'))
        return resolve();
      for (const event of ['close', 'crash', 'framedetached'])
        page.on(event, () => {});
    }),
  };
  const page: any = Object.assign(new EventEmitter(), {
    _routes: [], _webSocketRoutes: [], _bindings: new Map(), _locatorHandlers: new Map(), _connection: {},
    url: () => 'https://a.test/', frames: () => [frame], mainFrame: () => frame, waitForLoadState: () => frame.waitForLoadState(),
    consoleMessages: async () => [], pageErrors: async () => [], requests: async () => [],
  });
  const context: any = { config: {}, maybeNotifyWebMCPToolsChanged() {}, outputFile: async () => '/dev/null' };
  const tab = new Tab(context, page, undefined, () => {});
  await tab.waitForInitialized();
  const load = () => { loadStates.add('load'); page.emit('load', page); };
  return { tab, page, frame, lists, load, loadStates };
}

test('tools that change before the page has loaded are listed once, after it', async () => {
  const { tab, frame, lists, load } = await setUp();
  frame.webmcp.emit('toolsupdated');
  await Bun.sleep(5);
  frame.webmcp.emit('toolsupdated');
  await Bun.sleep(5);
  expect(tab.leftOnPage()).toEqual([]);
  expect(lists.count).toBe(0);
  load();
  await Bun.sleep(5);
  expect(lists.count).toBe(1);
  expect(tab.leftOnPage()).toEqual([]);
});

test('later changes are listed at once, also after another page', async () => {
  const { page, frame, lists, load, loadStates } = await setUp();
  load();
  await Bun.sleep(5);
  expect(lists.count).toBe(0);
  frame.webmcp.emit('toolsupdated');
  frame.webmcp.emit('toolsupdated');
  await Bun.sleep(5);
  expect(lists.count).toBe(1);
  loadStates.clear();
  frame.webmcp.emit('toolsupdated');
  await Bun.sleep(5);
  expect(lists.count).toBe(1);
  load();
  await Bun.sleep(5);
  expect(lists.count).toBe(2);
  expect(page.listenerCount('load')).toBe(1);
});

test('what a script leaves is still found', async () => {
  const { tab, page } = await setUp();
  page.on('close', () => {});
  expect(tab.leftOnPage()).toEqual([`page.on('close')`]);
});
