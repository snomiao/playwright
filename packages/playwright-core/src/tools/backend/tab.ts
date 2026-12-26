/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { EventEmitter } from 'events';
import debug from 'debug';
import { asLocator } from '@isomorphic/locatorGenerators';
import { locatorOrSelectorAsSelector } from '@isomorphic/locatorParser';
import { ManualPromise } from '@isomorphic/manualPromise';
import { monotonicTime } from '@isomorphic/time';
import { raceAgainstDeadline } from '@isomorphic/timeoutRunner';
import { eventsHelper } from '@utils/eventsHelper';
import { disposeAll } from '@isomorphic/disposable';
import { newCommand, selectorFor } from './ariaRefs';
import { waitForCompletion, eventWaiter } from './utils';
import { LogFile } from './logFile';
import { ModalState } from './tool';
import { handleDialog } from './dialogs';
import { extras, targetIdOf, toServer, traitsOf } from './extensionAway';
import { uploadFile } from './files';

import type { Disposable } from '@isomorphic/disposable';
import type { Context, ContextConfig } from './context';
import type * as playwright from '../../..';

export type NavigateOptions = {
  // 'none' is an alias for 'commit' (resolve as soon as the navigation commits).
  waitUntil?: 'none' | 'commit' | 'domcontentloaded' | 'load' | 'networkidle';
  timeout?: number;
};

const TabEvents = {
  modalState: 'modalState'
};

type TabEventsInterface = {
  [TabEvents.modalState]: [modalState: ModalState];
};

type Download = {
  download: playwright.Download;
  finished: boolean;
  outputFile: string;
};

type ConsoleLogEntry = {
  type: 'console';
  wallTime: number;
  message: ConsoleMessage;
};

type DownloadStartLogEntry = {
  type: 'download-start';
  wallTime: number;
  download: Download;
};

type DownloadFinishLogEntry = {
  type: 'download-finish';
  wallTime: number;
  download: Download;
};

type RequestLogEntry = {
  type: 'request';
  wallTime: number;
  request: playwright.Request;
};

type EventEntry = ConsoleLogEntry | DownloadStartLogEntry | DownloadFinishLogEntry | RequestLogEntry;


export type TabHeader = {
  title: string;
  url: string;
  current: boolean;
  crashed: boolean;
  console: { total: number, warnings: number, errors: number };
};

type TabSnapshot = {
  ariaSnapshot: string;
  modalStates: ModalState[];
  events: EventEntry[];
  consoleLink?: string;
};

export class Tab extends EventEmitter<TabEventsInterface> {
  readonly context: Context;
  // rechrome: another one after a reload of the extension, see goOnWith().
  page: playwright.Page;
  private _lastHeader: TabHeader = { title: 'about:blank', url: 'about:blank', current: false, crashed: false, console: { total: 0, warnings: 0, errors: 0 } };
  private _downloads: Download[] = [];
  private _requests: playwright.Request[] = [];
  private _onPageClose: (tab: Tab) => void;
  crashed = false;
  private _modalStates: ModalState[] = [];
  private _initializedPromise: Promise<void>;
  private _recentEventEntries: EventEntry[] = [];
  private _consoleLog: LogFile;
  private _disposables: Disposable[] = [];
  // rechrome: which of Chrome's tabs this is.
  readonly targetId: string | undefined;
  // rechrome: the extension is being reloaded. The page is closed, but the tab isn't.
  isAway = false;
  private _pageTraits!: ReturnType<typeof traitsOf>;
  readonly actionTimeoutOptions: { timeout?: number; };
  readonly navigationTimeoutOptions: { timeout?: number; };
  readonly expectTimeoutOptions: { timeout?: number; };

  constructor(context: Context, page: playwright.Page, onPageClose: (tab: Tab) => void) {
    super();
    this.context = context;
    this.page = page;
    this._onPageClose = onPageClose;
    this.targetId = targetIdOf(page);
    this._listen();
    const wallTime = Date.now();
    this._consoleLog = new LogFile(this.context, wallTime, 'console', 'Console');
    this._initializedPromise = this._initialize();
    this.actionTimeoutOptions = { timeout: context.config.timeouts?.action };
    this.navigationTimeoutOptions = { timeout: context.config.timeouts?.navigation };
    this.expectTimeoutOptions = { timeout: context.config.timeouts?.expect };
  }

  private _listen() {
    const p = this.page;
    this._disposables = [
      eventsHelper.addEventListener(p, 'console', event => this._handleConsoleMessage(messageToConsoleMessage(event))),
      eventsHelper.addEventListener(p, 'pageerror', error => this._handleConsoleMessage(pageErrorToConsoleMessage(error))),
      eventsHelper.addEventListener(p, 'request', request => this._handleRequest(request)),
      eventsHelper.addEventListener(p, 'response', response => this._handleResponse(response)),
      eventsHelper.addEventListener(p, 'requestfailed', request => this._handleRequestFailed(request)),
      eventsHelper.addEventListener(p, 'close', () => this._onClose()),
      eventsHelper.addEventListener(p, 'crash', () => { this.crashed = true; }),
      eventsHelper.addEventListener(p, 'filechooser', chooser => {
        this.setModalState({
          type: 'fileChooser',
          description: 'File chooser',
          fileChooser: chooser,
          clearedBy: { tool: uploadFile.schema.name, skill: 'upload' }
        });
      }),
      eventsHelper.addEventListener(p, 'dialog', dialog => this._dialogShown(dialog)),
      eventsHelper.addEventListener(p, 'download', download => {
        void this._downloadStarted(download);
      }),
    ];
    // eslint-disable-next-line no-restricted-syntax
    (p as any)[tabSymbol] = this;
    this._pageTraits = traitsOf(p);
  }

  // rechrome: the extension was reloaded, and the debugger is on Chrome's tab again. For Playwright that's a new page. What it
  // was told to be and has said is there already (Page.goOnFrom in the server).
  goOnWith(page: playwright.Page) {
    void disposeAll(this._disposables);
    // eslint-disable-next-line no-restricted-syntax -- there is no API to read these.
    const { _timeoutSettings } = this.page as any;
    page.setDefaultTimeout(_timeoutSettings.defaultTimeout());
    page.setDefaultNavigationTimeout(_timeoutSettings.defaultNavigationTimeout());
    this.page = page;
    this._listen();
    this._initializedPromise = this._hearWhatWasSaid();
    this.crashed = false;
    this.isAway = false;
  }

  // What the page has said after the extension went away.
  private async _hearWhatWasSaid() {
    // By then the listeners are in place.
    await this.page.requests().catch(() => []);
    const { messages, errors } = toServer(this.page)?.saidSince() ?? { messages: [], errors: [] };
    for (const message of messages) {
      // The server's have the same methods.
      this._handleConsoleMessage(messageToConsoleMessage(message as unknown as playwright.ConsoleMessage));
    }
    for (const { error } of errors)
      this._handleConsoleMessage(pageErrorToConsoleMessage(error));
  }

  // rechrome: what is on this page only because a command put it there, and what a new page doesn't have.
  leftOnPage(): string[] {
    const page = toServer(this.page);
    const isHeld = page?.keyboard.isHeld() || page?.mouse.isHeld();
    return [...extras('page', this.page, this._pageTraits), ...(isHeld ? ['a key or mouse button that is held down'] : [])];
  }

  async dispose() {
    await disposeAll(this._disposables);
    this._consoleLog.stop();
  }

  static forPage(page: playwright.Page): Tab | undefined {
    // eslint-disable-next-line no-restricted-syntax
    return (page as any)[tabSymbol];
  }

  static async collectConsoleMessages(page: playwright.Page): Promise<ConsoleMessage[]> {
    const result: ConsoleMessage[] = [];
    const messages = await page.consoleMessages().catch(() => []);
    for (const message of messages)
      result.push(messageToConsoleMessage(message));
    const errors = await page.pageErrors().catch(() => []);
    for (const error of errors)
      result.push(pageErrorToConsoleMessage(error));
    return result;
  }

  private async _initialize() {
    for (const message of await Tab.collectConsoleMessages(this.page))
      this._handleConsoleMessage(message);
    const requests = await this.page.requests().catch(() => []);
    for (const request of requests.filter(r => r.existingResponse() || r.failure()))
      this._requests.push(request);
    for (const initPage of this.context.config.browser?.initPage || []) {
      try {
        const { default: func } = require(initPage);
        await func({ page: this.page });
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        throw new Error(`Failed to load init page "${initPage}": ${reason}`, { cause: e });
      }
    }
  }

  modalStates(): ModalState[] {
    return this._modalStates;
  }

  setModalState(modalState: ModalState) {
    this._modalStates.push(modalState);
    this.emit(TabEvents.modalState, modalState);
  }

  clearModalState(modalState: ModalState) {
    this._modalStates = this._modalStates.filter(state => state !== modalState);
  }

  private _dialogShown(dialog: playwright.Dialog) {
    this.setModalState({
      type: 'dialog',
      description: `"${dialog.type()}" dialog with message "${dialog.message()}"`,
      dialog,
      clearedBy: { tool: handleDialog.schema.name, skill: 'dialog-accept or dialog-dismiss' }
    });
  }

  private async _downloadStarted(download: playwright.Download) {
    // Do not trust web names.
    const outputFile = await this.context.outputFile({ suggestedFilename: sanitizeForFilePath(download.suggestedFilename()), prefix: 'download', ext: 'bin' }, { origin: 'code' });
    const entry = {
      download,
      finished: false,
      outputFile,
    };
    this._downloads.push(entry);
    this._addLogEntry({ type: 'download-start', wallTime: Date.now(), download: entry });
    const startTime = monotonicTime();
    try {
      await download.saveAs(entry.outputFile);
    } catch (e) {
      // rechrome: nobody waits for this, and a later command is not to blame.
      const reason = String(e instanceof Error ? e.message : e).replace(/^download\.saveAs: /, '');
      this.context.addFailure(`The download of ${download.suggestedFilename()} has failed: ${reason}`, startTime);
      return;
    }
    entry.finished = true;
    this.context.addDownloaded({ name: download.suggestedFilename(), path: entry.outputFile });
    this._addLogEntry({ type: 'download-finish', wallTime: Date.now(), download: entry });
  }

  private _clearCollectedArtifacts() {
    this._downloads.length = 0;
    this._requests.length = 0;
    this._recentEventEntries.length = 0;
    this._resetLogs();
  }

  private _resetLogs() {
    const wallTime = Date.now();
    this._consoleLog.stop();
    this._consoleLog = new LogFile(this.context, wallTime, 'console', 'Console');
  }

  private _handleRequest(request: playwright.Request) {
    this._requests.push(request);
    // TODO: request start time is not available for fetch() before the
    // response is received, so we use Date.now() as a fallback.
    const wallTime = request.timing().startTime || Date.now();
    this._addLogEntry({ type: 'request', wallTime, request });
  }

  private _handleResponse(response: playwright.Response) {
    const timing = response.request().timing();
    const wallTime = timing.responseStart + timing.startTime;
    this._addLogEntry({ type: 'request', wallTime, request: response.request() });
  }

  private _handleRequestFailed(request: playwright.Request) {
    this._requests.push(request);
    const timing = request.timing();
    const wallTime = timing.responseEnd + timing.startTime;
    this._addLogEntry({ type: 'request', wallTime, request });
  }

  private _handleConsoleMessage(message: ConsoleMessage) {
    const wallTime = message.timestamp;
    this._addLogEntry({ type: 'console', wallTime, message });
    if (shouldIncludeMessage(this.context.config.console?.level, message.type))
      this._consoleLog.appendLine(wallTime, message.toString());
  }

  logErrorMessage(text: string) {
    this._handleConsoleMessage(pageErrorToConsoleMessage(new Error(text)));
  }

  private _addLogEntry(entry: EventEntry) {
    this._recentEventEntries.push(entry);
  }

  private _onClose() {
    if (!this.isAway)
      this.drop();
  }

  // rechrome: the tab is gone in Chrome, too.
  drop() {
    this._clearCollectedArtifacts();
    this._onPageClose(this);
  }

  async headerSnapshot(): Promise<TabHeader & { changed: boolean }> {
    let title: string | undefined;
    let consoleCounts = { total: 0, errors: 0, warnings: 0 };
    if (!this.crashed) {
      await this._raceAgainstModalStates(async () => {
        // rechrome: every answer has the titles of all tabs, and a busy page can't say its own.
        const answer = await raceAgainstDeadline(() => this.page.title(), monotonicTime() + (this.isCurrentTab() ? 5000 : 1000));
        if (!answer.timedOut)
          title = answer.result;
        else if (this._lastHeader.url === this.page.url())
          title = this._lastHeader.title;
      });
      consoleCounts = await this.consoleMessageCount();
    }
    const newHeader: TabHeader = {
      title: title ?? '',
      url: this.page.url(),
      current: this.isCurrentTab(),
      crashed: this.crashed,
      console: consoleCounts,
    };

    if (!tabHeaderEquals(this._lastHeader, newHeader)) {
      this._lastHeader = newHeader;
      return { ...this._lastHeader, changed: true };
    }
    return { ...this._lastHeader, changed: false };
  }

  isCurrentTab(): boolean {
    return this === this.context.currentTab();
  }

  async waitForLoadState(state: 'load', options?: { timeout?: number }): Promise<void> {
    await this._initializedPromise;
    await this.page.waitForLoadState(state, options).catch(e => debug('pw:tools:error')(e));
  }

  async checkUrlAndNavigate(url: string, options?: NavigateOptions): Promise<string> {
    try {
      new URL(url);
    } catch (e) {
      if (url.startsWith('localhost'))
        url = 'http://' + url;
      else
        url = 'https://' + url;
    }
    try {
      this.context.checkUrlAllowed(url);
    } catch (e) {
      await this.leaveStartPage();
      throw e;
    }
    await this.navigate(url, options);
    return url;
  }

  async navigate(url: string, options?: NavigateOptions) {
    await this._initializedPromise;

    this._clearCollectedArtifacts();

    // Bounded, caller-controllable wait. Default stays `domcontentloaded` (NOT
    // networkidle) so a page whose network never idles (SSE/websocket/poll) opens
    // promptly. `none` == `commit`: resolve as soon as navigation commits and skip
    // the post-load wait, for pages that never fire `load`.
    const requested = options?.waitUntil ?? 'domcontentloaded';
    const waitUntil = requested === 'none' ? 'commit' : requested;
    const timeoutOptions = options?.timeout !== undefined ? { timeout: options.timeout } : this.navigationTimeoutOptions;

    const { promise: downloadEvent, abort: abortDownloadEvent } = eventWaiter<playwright.Download>(this.page, 'download', 3000);
    let modalStates: ModalState[];
    try {
      const go = async () => {
        await this.page.goto(url, { waitUntil, ...timeoutOptions });
      };
      // A dialog or file chooser that is open already keeps nobody from leaving the page.
      if (this.modalStates().length) {
        await go();
        modalStates = [];
      } else {
        modalStates = await this._raceAgainstModalStates(go);
      }
      abortDownloadEvent();
    } catch (_e: unknown) {
      const e = _e as Error;
      const mightBeDownload =
        e.message.includes('net::ERR_ABORTED') // chromium
        || e.message.includes('Download is starting'); // firefox + webkit
      if (!mightBeDownload) {
        abortDownloadEvent();
        await this.leaveStartPage();
        throw e;
      }
      // on chromium, the download event is fired *after* page.goto rejects, so we wait a lil bit
      const download = await downloadEvent;
      await this.leaveStartPage();
      if (!download)
        throw e;
      // Make sure other "download" listeners are notified first.
      await new Promise(resolve => setTimeout(resolve, 500));
      return;
    }

    if (modalStates.length)
      return;

    // For the fast/no-wait modes we deliberately do NOT block on `load` — the caller
    // asked to return as soon as the navigation committed.
    if (requested === 'none' || requested === 'commit')
      return;

    // Cap load event to 5 seconds, the page is operational at this point.
    await this.waitForLoadState('load', { timeout: 5000 });
  }

  // rechrome: a session's tab starts at a page of the extension. It doesn't stay there when the first address is refused or
  // doesn't answer, or when Chrome shows no page for it, as for a download.
  async leaveStartPage() {
    if (/^chrome-extension:\/\/\w+\/(connect|session)\.html\?/.test(this.page.url()))
      await this.page.goto('about:blank', this.navigationTimeoutOptions).catch(() => {});
  }

  async reload() {
    await this._initializedPromise;
    await this._raceAgainstModalStates(async () => {
      await this.page.reload(this.navigationTimeoutOptions);
    });
  }

  async goBack() {
    await this._goInHistory(options => this.page.goBack(options));
  }

  async goForward() {
    await this._goInHistory(options => this.page.goForward(options));
  }

  // rechrome: with 'commit', as upstream has it, a page that Chrome has to load again would still be empty in the snapshot.
  private async _goInHistory(go: (options: { waitUntil: 'domcontentloaded', timeout?: number }) => Promise<unknown>) {
    await this._initializedPromise;
    const modalStates = await this._raceAgainstModalStates(async () => {
      await go({ waitUntil: 'domcontentloaded', ...this.navigationTimeoutOptions });
    });
    if (!modalStates.length)
      await this.waitForLoadState('load', { timeout: 5000 });
  }

  async consoleMessageCount(): Promise<{ total: number, errors: number, warnings: number }> {
    await this._initializedPromise;
    const messages = await this.page.consoleMessages({ filter: 'since-navigation' });
    const pageErrors = await this.page.pageErrors({ filter: 'since-navigation' });
    let errors = pageErrors.length;
    let warnings = 0;
    for (const message of messages) {
      if (message.type() === 'error')
        errors++;
      else if (message.type() === 'warning')
        warnings++;
    }
    return { total: messages.length + pageErrors.length, errors, warnings };
  }

  async consoleMessages(level: ConsoleMessageLevel, all?: boolean): Promise<ConsoleMessage[]> {
    await this._initializedPromise;
    const result: ConsoleMessage[] = [];
    const messages = await this.page.consoleMessages({ filter: all ? 'all' : 'since-navigation' });
    for (const message of messages) {
      const cm = messageToConsoleMessage(message);
      if (shouldIncludeMessage(level, cm.type))
        result.push(cm);
    }
    if (shouldIncludeMessage(level, 'error')) {
      const errors = await this.page.pageErrors({ filter: all ? 'all' : 'since-navigation' });
      for (const error of errors)
        result.push(pageErrorToConsoleMessage(error));
    }
    return result;
  }

  async clearConsoleMessages() {
    await this._initializedPromise;
    await Promise.all([
      this.page.clearConsoleMessages(),
      this.page.clearPageErrors()
    ]);
  }

  async requests(): Promise<playwright.Request[]> {
    await this._initializedPromise;
    return this._requests;
  }

  async clearRequests() {
    await this._initializedPromise;
    this._requests.length = 0;
  }

  // rechrome: `withoutAria` is for an answer that doesn't show the page. Reading a big page takes seconds, and the page
  // stands still meanwhile.
  async captureSnapshot(root: playwright.Locator | undefined, depth: number | undefined, boxes: boolean | undefined, relativeTo: string | undefined, withoutAria?: boolean): Promise<TabSnapshot> {
    await this._initializedPromise;
    let tabSnapshot: TabSnapshot | undefined;
    const modalStates = await this._raceAgainstModalStates(async () => {
      const ariaSnapshot = withoutAria ? '' : root
        ? await root.ariaSnapshot({ mode: 'ai', depth, boxes })
        : await this.page.ariaSnapshot({ mode: 'ai', depth, boxes });
      tabSnapshot = {
        ariaSnapshot,
        modalStates: [],
        events: [],
      };
    });
    if (tabSnapshot) {
      tabSnapshot.consoleLink = await this._consoleLog.take(relativeTo);
      tabSnapshot.events = this._recentEventEntries;
      this._recentEventEntries = [];
    }

    return tabSnapshot ?? {
      ariaSnapshot: '',
      modalStates,
      events: [],
    };
  }

  private _javaScriptBlocked(): boolean {
    return this._modalStates.some(state => state.type === 'dialog');
  }

  private async _raceAgainstModalStates(action: () => Promise<void>): Promise<ModalState[]> {
    if (this.modalStates().length)
      return this.modalStates();

    const promise = new ManualPromise<ModalState[]>();
    const listener = (modalState: ModalState) => promise.resolve([modalState]);
    this.once(TabEvents.modalState, listener);

    try {
      return await Promise.race([action().then(() => []), promise]);
    } finally {
      this.off(TabEvents.modalState, listener);
    }
  }

  // rechrome: with `wait: 'none'`, without waiting for what the callback set off.
  async waitForCompletion(callback: () => Promise<void>, wait?: 'none') {
    await this._initializedPromise;
    await this._raceAgainstModalStates(() => wait === 'none' ? callback() : waitForCompletion(this, callback));
  }

  async targetLocator(params: { element?: string, target: string }): Promise<{ locator: playwright.Locator, resolved: string }> {
    await this._initializedPromise;
    return (await this.targetLocators([params]))[0];
  }

  async targetLocators(params: { element?: string, target: string }[]): Promise<{ locator: playwright.Locator, resolved: string }[]> {
    await this._initializedPromise;
    const command = newCommand();
    const locators = Promise.all(params.map(async param => {
      if (!param.target.match(/^(f\d+)?e\d+$/)) {
        const selector = locatorOrSelectorAsSelector('javascript', param.target, this.context.config.testIdAttribute || 'data-testid');
        const handle = await this.page.$(selectorFor('', selector));
        if (!handle)
          throw new Error(`"${param.target}" does not match any elements.`);
        handle.dispose().catch(() => {});
        return { locator: this.page.locator(selectorFor(command, selector)), resolved: asLocator('javascript', selector) };
      } else {
        let locator = this.page.locator(`aria-ref=${command}:${param.target}`);
        if (param.element)
          locator = locator.describe(param.element);
        // rechrome: a drag may change its target before it gets there.
        const resolved = await this._resolveRef(param.target, params.length > 1 ? command : '');
        return { locator, resolved: resolved.toString() };
      }
    }));
    // rechrome: a page that has opened a dialog meanwhile doesn't answer.
    await this._raceAgainstModalStates(() => locators.then(() => {}, () => {}));
    if (this._javaScriptBlocked())
      throw new Error('The page has opened a dialog. Answer it first.');
    return await locators;
  }

  // rechrome: see ariaRefs.ts. Never by reading the page again: that takes long, and if another page has come, it gives the same
  // refs to other elements. An element that is only busy for a moment, as a button that says "Saving…", gets 2 seconds. After
  // that, the error says what it is now, with a new ref for that: the old one must not work when it is simply tried again.
  private async _resolveRef(ref: string, command: string): Promise<playwright.Locator> {
    const deadline = monotonicTime() + 2000;
    while (true) {
      const resolved = await this.page.locator(`aria-ref=${command}:${ref}`).normalize().catch(() => undefined);
      if (resolved)
        return resolved;
      const isThere = await this.page.locator(`aria-ref=${ref}`).count().catch(() => 0);
      if (!isThere)
        throw new Error(`Ref ${ref} not found in the current page snapshot. Try capturing new snapshot.`);
      if (monotonicTime() > deadline) {
        const now = await this.page.locator(`aria-ref=${ref}`).ariaSnapshot({ mode: 'ai', depth: 1, timeout: 1000 }).catch(() => '');
        // Without its value, which may be a password.
        const [, description, newRef] = now.match(/^- '?(.*? \[ref=(\w+)\])/) ?? [];
        throw new Error(`Ref ${ref} not found in the current page snapshot: its element ${newRef ? `is ${description} now. Use ${newRef} if you mean that. Otherwise try` : 'is hidden or has another role now. Try'} capturing new snapshot, or use a selector if it keeps changing.`);
      }
      await new Promise(f => setTimeout(f, 100));
    }
  }

  async waitForTimeout(time: number) {
    if (this._javaScriptBlocked()) {
      await new Promise(f => setTimeout(f, time));
      return;
    }

    await this.page.evaluate(() => new Promise(f => setTimeout(f, 1000))).catch(() => {});
  }
}

export type ConsoleMessage = {
  type: ReturnType<playwright.ConsoleMessage['type']>;
  timestamp: number;
  text: string;
  toString(): string;
};

function messageToConsoleMessage(message: playwright.ConsoleMessage): ConsoleMessage {
  return {
    type: message.type(),
    timestamp: message.timestamp(),
    text: message.text(),
    toString: () => `[${message.type().toUpperCase()}] ${message.text()} @ ${message.location().url}:${message.location().lineNumber}`,
  };
}

function pageErrorToConsoleMessage(errorOrValue: Error | any): ConsoleMessage {
  if (errorOrValue instanceof Error) {
    return {
      type: 'error',
      timestamp: Date.now(),
      text: errorOrValue.message,
      toString: () => errorOrValue.stack || errorOrValue.message,
    };
  }
  return {
    type: 'error',
    timestamp: Date.now(),
    text: String(errorOrValue),
    toString: () => String(errorOrValue),
  };
}

export function renderModalStates(config: ContextConfig, modalStates: ModalState[]): string[] {
  const result: string[] = [];
  if (modalStates.length === 0)
    result.push('- There is no modal state present');
  for (const state of modalStates)
    result.push(`- [${state.description}]: can be handled by ${config.skillMode ? state.clearedBy.skill : state.clearedBy.tool}`);
  return result;
}

type ConsoleMessageType = ReturnType<playwright.ConsoleMessage['type']>;
type ConsoleMessageLevel = 'error' | 'warning' | 'info' | 'debug';
const consoleMessageLevels: ConsoleMessageLevel[] = ['error', 'warning', 'info', 'debug'];

export function shouldIncludeMessage(thresholdLevel: ConsoleMessageLevel | undefined, type: ConsoleMessageType): boolean {
  const messageLevel = consoleLevelForMessageType(type);
  return consoleMessageLevels.indexOf(messageLevel) <= consoleMessageLevels.indexOf(thresholdLevel || 'info');
}

function consoleLevelForMessageType(type: ConsoleMessageType): ConsoleMessageLevel {
  switch (type) {
    case 'assert':
    case 'error':
      return 'error';
    case 'warning':
      return 'warning';
    case 'count':
    case 'dir':
    case 'dirxml':
    case 'info':
    case 'log':
    case 'table':
    case 'time':
    case 'timeEnd':
      return 'info';
    case 'clear':
    case 'debug':
    case 'endGroup':
    case 'profile':
    case 'profileEnd':
    case 'startGroup':
    case 'startGroupCollapsed':
    case 'trace':
      return 'debug';
    default:
      return 'info';
  }
}

const tabSymbol = Symbol('tabSymbol');

function sanitizeForFilePath(s: string) {
  const sanitize = (s: string) => s.replace(/[\x00-\x2C\x2E-\x2F\x3A-\x40\x5B-\x60\x7B-\x7F]+/g, '-');
  const separator = s.lastIndexOf('.');
  if (separator === -1)
    return sanitize(s);
  return sanitize(s.substring(0, separator)) + '.' + sanitize(s.substring(separator + 1));
}

function tabHeaderEquals(a: TabHeader, b: TabHeader): boolean {
  return a.title === b.title &&
      a.url === b.url &&
      a.current === b.current &&
      a.crashed === b.crashed &&
      a.console.errors === b.console.errors &&
      a.console.warnings === b.console.warnings &&
      a.console.total === b.console.total;
}
