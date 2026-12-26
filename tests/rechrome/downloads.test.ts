/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// Which entry in Chrome's list of downloads belongs to a tab's download, and how its file gets to Playwright.
import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

type Item = { id: number, url: string, finalUrl: string, filename: string, state: string, danger: string, totalBytes: number, bytesReceived: number, error?: string };

// A stand-in for Chrome's list of downloads.
class FakeDownloads {
  items: Item[] = [];
  searches = 0;
  private _listeners: { [name: string]: ((arg: any) => void)[] } = { created: [], changed: [], erased: [] };

  constructor() {
    const event = (name: string) => ({ addListener: (l: any) => this._listeners[name].push(l) });
    (globalThis as any).chrome = {
      downloads: {
        onCreated: event('created'), onChanged: event('changed'), onErased: event('erased'),
        search: async ({ id }: { id: number }) => {
          ++this.searches;
          return structuredClone(this.items.filter(item => item.id === id));
        },
      },
    };
  }

  // As Chrome starts one: the name comes a moment later.
  start(finalUrl: string, more: Partial<Item> = {}): number {
    const item: Item = { id: this.items.length + 1, url: finalUrl, finalUrl, filename: '', state: 'in_progress', danger: 'safe', totalBytes: 0, bytesReceived: 0, ...more };
    this.items.push(item);
    this._listeners.created.forEach(listener => listener(structuredClone(item)));
    return item.id;
  }

  change(id: number, more: Partial<Item>) {
    Object.assign(this.items.find(item => item.id === id)!, more);
    this._listeners.changed.forEach(listener => listener({ id }));
  }

  erase(id: number) {
    this.items = this.items.filter(item => item.id !== id);
    this._listeners.erased.forEach(listener => listener(id));
  }
}

async function start({ expectMs = 200, askMs = 200 } = {}) {
  const chrome = new FakeDownloads();
  const { Downloads } = await import('../../packages/extension/src/downloads');
  return { chrome, downloads: new Downloads(expectMs, askMs) };
}

const goesOn = () => false;
const REPORT = 'https://shop.test/report.csv';

test('a tab\'s download is the next one with its address', async () => {
  const { chrome, downloads } = await start();
  // The user got the same file by hand.
  chrome.start(REPORT);
  const found = downloads.ofTab(1, REPORT);
  chrome.start('https://shop.test/other.csv');
  const id = chrome.start(REPORT, { url: 'https://shop.test/export' });
  expect(await found).toBe(id);
});

test('two downloads of one address each get their own file, in their order', async () => {
  const { chrome, downloads } = await start();
  const first = downloads.ofTab(1, REPORT);
  const firstId = chrome.start(REPORT);
  const second = downloads.ofTab(2, REPORT);
  const secondId = chrome.start(REPORT);
  expect([await first, await second]).toEqual([firstId, secondId]);
});

test('two tabs announce the same address before either is in the list', async () => {
  const { chrome, downloads } = await start();
  const found = [downloads.ofTab(1, REPORT), downloads.ofTab(2, REPORT)];
  const ids = [chrome.start(REPORT), chrome.start(REPORT)];
  expect(await Promise.all(found)).toEqual(ids);
});

test('a download that Chrome does not list is said to be missing', async () => {
  const { chrome, downloads } = await start({ expectMs: 20 });
  await expect(downloads.ofTab(1, REPORT)).rejects.toThrow('does not have it in its list');
  // Nothing waits for it any more, or it would take the next one's.
  const next = downloads.ofTab(1, REPORT);
  const id = chrome.start(REPORT);
  expect(await next).toBe(id);
});

test('a tab that was opened for a file: the entry has the address it was opened with', async () => {
  const { chrome, downloads } = await start();
  const found = downloads.ofNewTab(2, 'https://shop.test/export');
  const id = chrome.start(REPORT, { url: 'https://shop.test/export' });
  expect(await found).toBe(id);
});

test('a tab that was opened for a page has no file', async () => {
  const { downloads } = await start({ expectMs: 20 });
  expect(await downloads.ofNewTab(2, 'https://shop.test/')).toBe(undefined);
});

test('a new tab that announces its download itself is not reported twice', async () => {
  const { chrome, downloads } = await start({ expectMs: 50 });
  const asNewTab = downloads.ofNewTab(2, REPORT);
  const asTab = downloads.ofTab(2, REPORT);
  const id = chrome.start(REPORT);
  expect([await asTab, await asNewTab]).toEqual([id, undefined]);
});

test('the file is there when Chrome says that it is complete', async () => {
  const { chrome, downloads } = await start();
  const id = chrome.start(REPORT);
  let isThere = false;
  const file = downloads.fileOf(id, goesOn).then(file => { isThere = true; return file; });
  const name = downloads.nameOf(id, goesOn);
  chrome.change(id, { filename: '/home/user/Downloads/report (1).csv' });
  expect(await name).toBe('report (1).csv');
  await Bun.sleep(20);
  expect(isThere).toBe(false);
  chrome.change(id, { state: 'complete' });
  expect(await file).toBe('/home/user/Downloads/report (1).csv');
});

test('on Windows, the name is what comes after the last backslash', async () => {
  const { chrome, downloads } = await start();
  expect(await downloads.nameOf(chrome.start(REPORT, { filename: 'C:\\Users\\user\\Downloads\\report.csv' }), goesOn)).toBe('report.csv');
});

for (const [what, change, reason] of [
  ['its user cancels it', { state: 'interrupted', error: 'USER_CANCELED' }, 'it was canceled in Chrome'],
  ['the network fails', { state: 'interrupted', error: 'NETWORK_FAILED' }, 'Chrome could not finish it (NETWORK_FAILED)'],
  ['Chrome takes it for dangerous', { filename: '/d/setup.exe', danger: 'uncommon' }, 'takes it for dangerous and asks on its screen'],
] as const) {
  test(`there is no file, and it is said why, when ${what}`, async () => {
    const { chrome, downloads } = await start();
    const id = chrome.start(REPORT);
    const file = downloads.fileOf(id, goesOn);
    file.catch(() => {});
    await Bun.sleep(10);
    chrome.change(id, change);
    await expect(file).rejects.toThrow(reason);
  });
}

test('there is no file when it is taken off the list', async () => {
  const { chrome, downloads } = await start();
  const id = chrome.start(REPORT);
  const file = downloads.fileOf(id, goesOn);
  file.catch(() => {});
  await Bun.sleep(10);
  chrome.erase(id);
  await expect(file).rejects.toThrow('removed from the list');
});

test('a dangerous one that its user has kept is a file like any other', async () => {
  const { chrome, downloads } = await start();
  const id = chrome.start(REPORT, { filename: '/d/setup.exe', danger: 'accepted', state: 'complete' });
  expect(await downloads.fileOf(id, goesOn)).toBe('/d/setup.exe');
});

test('when Chrome waits for its user, that is said after a while', async () => {
  const { chrome, downloads } = await start({ askMs: 50 });
  await expect(downloads.fileOf(chrome.start(REPORT), goesOn)).rejects.toThrow('asks on its screen where to save it');
  // Over a connection that isn't secure, for example. Chrome doesn't say why.
  await expect(downloads.fileOf(chrome.start(REPORT, { filename: '/d/a.zip', totalBytes: 9, bytesReceived: 9 }), goesOn)).rejects.toThrow('asks on its screen whether to keep it');
});

test('a slow download is waited for, however long it takes', async () => {
  const { chrome, downloads } = await start({ askMs: 50 });
  const slow = chrome.start(REPORT, { filename: '/d/a.zip', totalBytes: 9, bytesReceived: 3 });
  // Chrome sends it to be checked, which can take minutes.
  const checked = chrome.start(REPORT, { filename: '/d/b.zip', totalBytes: 9, bytesReceived: 9, danger: 'asyncScanning' });
  const files = [downloads.fileOf(slow, goesOn), downloads.fileOf(checked, goesOn)];
  await Bun.sleep(150);
  chrome.change(slow, { state: 'complete', bytesReceived: 9 });
  chrome.change(checked, { state: 'complete', danger: 'deepScannedSafe' });
  expect(await Promise.all(files)).toEqual(['/d/a.zip', '/d/b.zip']);
});

test('nobody asks for the file any more once the session has ended', async () => {
  const { chrome, downloads } = await start();
  const id = chrome.start(REPORT, { filename: '/d/a.zip' });
  let isOver = false;
  const file = downloads.fileOf(id, () => isOver);
  file.catch(() => {});
  isOver = true;
  chrome.change(id, {});
  await expect(file).rejects.toThrow('session has ended');
  const { searches } = chrome;
  chrome.change(id, {});
  await Bun.sleep(20);
  expect(chrome.searches).toBe(searches);
});

// The session's side.
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()));

async function startRelay(openMs?: number) {
  const { Downloads } = await import('../../packages/playwright-core/src/tools/mcp/downloads');
  const dir = mkdtempSync(path.join(tmpdir(), 'downloads-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const sent: any[] = [];
  const downloads = new Downloads(tabId => `frame-of-${tabId}`, openMs);
  downloads.emit = message => sent.push(message);
  downloads.folder = path.join(dir, 'artifacts');
  const saved = path.join(dir, 'report (1).csv');
  writeFileSync(saved, 'n\n1\n');
  return { dir, sent, downloads, saved, copy: path.join(dir, 'artifacts', 'guid') };
}
const STARTED = { tabId: 7, guid: 'guid', url: REPORT, suggestedFilename: 'report.csv' };

test('Playwright hears of a download as if the browser told it, and finds the file under its id', async () => {
  const { sent, downloads, saved, copy } = await startRelay();
  downloads.onStart({ ...STARTED, frameId: 'frame' });
  expect(sent).toEqual([{ method: 'Browser.downloadWillBegin', params: { frameId: 'frame', guid: 'guid', url: REPORT, suggestedFilename: 'report.csv' } }]);
  await downloads.onEnd({ guid: 'guid', path: saved });
  expect(sent[1]).toEqual({ method: 'Browser.downloadProgress', params: { guid: 'guid', state: 'completed', error: undefined } });
  expect(readFileSync(copy, 'utf8')).toBe('n\n1\n');
  // The user keeps theirs.
  expect(readFileSync(saved, 'utf8')).toBe('n\n1\n');
});

test('a download that had a tab of its own belongs to the page that opened it', async () => {
  const { sent, downloads } = await startRelay();
  downloads.onStart(STARTED);
  expect(sent[0].params.frameId).toBe('frame-of-7');
});

test('a download that failed says why', async () => {
  const { sent, downloads, copy } = await startRelay();
  await downloads.onEnd({ guid: 'guid', error: 'it was canceled in Chrome' });
  expect(sent).toEqual([{ method: 'Browser.downloadProgress', params: { guid: 'guid', state: 'canceled', error: 'it was canceled in Chrome' } }]);
  expect(existsSync(copy)).toBe(false);
});

test('a file that cannot be read is named, but not the folder it is in', async () => {
  const { dir, sent, downloads, saved } = await startRelay();
  chmodSync(saved, 0o000);
  await downloads.onEnd({ guid: 'guid', path: saved });
  await downloads.onEnd({ guid: 'gone', path: path.join(dir, 'gone.csv') });
  expect(sent.map(message => message.params.state)).toEqual(['canceled', 'canceled']);
  if (process.getuid?.() !== 0)
    expect(sent[0].params.error).toBe('Chrome saved it on its computer as "report (1).csv", but it can\'t be read there (EACCES)');
  expect(sent[1].params.error).toBe('Chrome saved it on its computer as "gone.csv", but it can\'t be read there (ENOENT)');
});
