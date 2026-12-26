// Copyright (c) 2026 rechrome contributors.
// SPDX-License-Identifier: Apache-2.0

// Where Chrome puts a file that a client's page downloads.
//
// The debugger says that a tab starts a download, but not where the file goes. Chrome's list of downloads says where, but
// not which tab. The new entry in the list comes right after the tab's event, whatever the download is: a link, a form, a
// redirect, a blob: or data: address, in a frame of another site. So it is the next one with that address.
//
// A link that opens in a new tab is different: Chrome closes the tab again when it gets a file, often before the debugger
// is there to see it. The entry then comes after the event about the new tab, with the address where that one was going.

type Item = chrome.downloads.DownloadItem;
type Expected = { newTab?: number, isIt: (item: Item) => boolean, found: (id: number) => void };

const EXPECT_MS = 10_000;
const ASK_MS = 20_000;
// Chrome waits for its user with these. (One that it still checks is `safe`.)
const HELD_BACK = ['file', 'url', 'content', 'uncommon', 'host', 'unwanted', 'accountCompromise', 'promptForScanning', 'promptForLocalPasswordScanning'];

// What Chrome wants to know from its user before it goes on, if the item stays like this. A usual one doesn't.
function question(item: Item): string | undefined {
  if (!item.filename)
    return 'where to save it';
  if (item.totalBytes > 0 && item.bytesReceived === item.totalBytes && !/^async/.test(item.danger))
    return 'whether to keep it';
}

export class Downloads {
  private _expected: Expected[] = [];
  private _watchers = new Set<(id: number) => void>();

  constructor(private readonly _expectMs = EXPECT_MS, private readonly _askMs = ASK_MS) {
    const onChange = (id: number) => this._watchers.forEach(watcher => watcher(id));
    chrome.downloads.onCreated.addListener(item => {
      const index = this._expected.findIndex(expected => expected.isIt(item));
      if (index !== -1)
        this._expected.splice(index, 1)[0].found(item.id);
    });
    chrome.downloads.onChanged.addListener(({ id }) => onChange(id));
    chrome.downloads.onErased.addListener(onChange);
  }

  /** The download that a tab's event has just announced. */
  async ofTab(tabId: number, finalUrl: string): Promise<number> {
    this._expected = this._expected.filter(expected => expected.newTab !== tabId);
    const id = await this._next({ isIt: item => item.finalUrl === finalUrl });
    if (id === undefined)
      throw new Error('Chrome does not have it in its list of downloads');
    return id;
  }

  /** The download that a tab was opened for, if it was. */
  async ofNewTab(tabId: number, url: string): Promise<number | undefined> {
    return await this._next({ newTab: tabId, isIt: item => item.url === url });
  }

  /** What Chrome calls the file. */
  async nameOf(id: number, isOver: () => boolean): Promise<string> {
    return (await this._when(id, item => !!item.filename, isOver)).filename.split(/[\\/]/).pop()!;
  }

  /** Where the file is, once it is complete. */
  async fileOf(id: number, isOver: () => boolean): Promise<string> {
    return (await this._when(id, item => item.state === 'complete', isOver)).filename;
  }

  private _next(expected: Omit<Expected, 'found'>): Promise<number | undefined> {
    return new Promise(resolve => {
      const entry = { ...expected, found: resolve };
      this._expected.push(entry);
      setTimeout(() => {
        this._expected = this._expected.filter(other => other !== entry);
        resolve(undefined);
      }, this._expectMs);
    });
  }

  private async _when(id: number, isTrue: (item: Item) => boolean, isOver: () => boolean): Promise<Item> {
    let asksSince: number | undefined;
    while (!isOver()) {
      const changed = this._change(id);
      const [item] = await chrome.downloads.search({ id });
      if (!item)
        throw new Error('it was removed from the list of downloads in Chrome');
      if (item.state === 'interrupted')
        throw new Error(item.error === 'USER_CANCELED' ? 'it was canceled in Chrome' : `Chrome could not finish it (${item.error})`);
      if (isTrue(item))
        return item;
      if (HELD_BACK.includes(item.danger))
        throw new Error('Chrome takes it for dangerous and asks on its screen whether to keep it');
      const asks = question(item);
      asksSince = asks ? asksSince ?? Date.now() : undefined;
      if (Date.now() >= asksSince! + this._askMs)
        throw new Error(`Chrome asks on its screen ${asks}`);
      await changed;
    }
    throw new Error('the session has ended');
  }

  /** Something about this download changes, or a second has gone by. */
  private _change(id: number): Promise<void> {
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        this._watchers.delete(watcher);
        resolve();
      };
      const watcher = (changed: number) => changed === id && done();
      const timer = setTimeout(done, 1_000);
      this._watchers.add(watcher);
    });
  }
}
