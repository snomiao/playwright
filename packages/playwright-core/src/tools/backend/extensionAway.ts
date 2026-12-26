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

// rechrome: rech's extension can be reloaded under a session: rech does it for an update, the user at chrome://extensions. Chrome
// keeps the tabs, but the debugger leaves them. For Playwright they close, and a few seconds later the same tabs come back as
// new pages (cdpRelay.ts). The session's tabs go on with those, and commands wait until then.
//
// Lost is what scripts have set on Playwright's old page objects, such as page.route(). So a session that has any of it says no
// when rech asks whether it may reload the extension. If somebody else does, the next commands are refused and say what is gone:
// without that route, a click may do what the script wanted to prevent.

import { ManualPromise } from '@isomorphic/manualPromise';
import { monotonicTime } from '@isomorphic/time';

import type * as playwright from '../../..';
import type { CRBrowserContext } from '../../server/chromium/crBrowser';
import type { CRPage } from '../../server/chromium/crPage';
import type { Page as ServerPage } from '../../server/page';
import type { ExtensionGuest, ExtensionSession } from '../mcp/cdpRelay';
import type { Context } from './context';

// Pages come up in a moment. One that takes longer hangs.
const PAGES_MS = 10_000;
const ANSWER_MS = 2_000;
// A script sends its next commands before anybody has read what was said to the first.
const PAUSE_MS = 5_000;
const REFUSE_MS = 30_000;

// `inUse` ends by itself, `wouldLose` was set up to stay.
export type Hold = { isHeld: boolean, inUse: string[], wouldLose: string[] };

export class ExtensionAway implements ExtensionGuest {
  // How often it was.
  count = 0;
  private _isAway = false;
  private _held: ManualPromise<void> | undefined;
  private _holdTimer: NodeJS.Timeout | undefined;
  // What was on the pages when the last command began. While one runs, it has listeners of its own there.
  private _left: string[] = [];
  private _gone: string[] = [];
  private _refused: { first: number, last: number } | undefined;

  constructor(private readonly _context: Context, private readonly _extension: ExtensionSession) {
    _extension.guest = this;
  }

  // Waits until the extension is there. Returns why the command must not run, if so.
  async beforeCommand(signal: AbortSignal | undefined, aside: boolean): Promise<string | undefined> {
    while (this._held || this._extension.isAway) {
      const isAborted = new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }));
      await Promise.race([Promise.all([this._held, this._extension.whenBack()]), isAborted]);
      if (signal?.aborted)
        return 'Nobody waits for this command any more. It was not run.';
    }
    if (!this._context.isRunningTool())
      this._left = this._leftOnPages();
    return aside ? undefined : this._refusal();
  }

  private _refusal(): string | undefined {
    const now = monotonicTime();
    if (this._refused && (now - this._refused.last > PAUSE_MS || now - this._refused.first > REFUSE_MS)) {
      this._gone = [];
      this._refused = undefined;
    }
    if (!this._gone.length)
      return undefined;
    this._refused = { first: this._refused?.first ?? now, last: now };
    return `The extension was reloaded since the last command. The tabs are the same, but this is gone: ${listOf(this._gone)}. Set up again what you need. This command was not run.`;
  }

  // The error of a command. `countBefore` is from when it began.
  explain(error: string, countBefore: number): string {
    if (this.count !== countBefore)
      return `The extension was reloaded while this command ran. It may have done something already: look at the page before you repeat it.\n\n${error}`;
    if (this.count && /has been closed/.test(error))
      return `${error}\n\nThe extension was reloaded since this session began. If this is about an object that an earlier script kept, such as a page or a locator, get it anew from \`page\`.`;
    return error;
  }

  // rech wants to reload the extension. If the session agrees, it has new commands wait for it, but not longer than `ms` if
  // nothing happens. Otherwise it says what is going on, and what would be lost or have a gap. With `evenIfLost`, nobody has
  // used the session for long, and it agrees to that, too: whoever comes next hears of it.
  async holdForReload(ms: number, evenIfLost = false): Promise<Hold> {
    const inUse = this._context.underWay();
    if (this._extension.isBusy)
      inUse.push('a download');
    const comesBack = !!this._extension.comesBack;
    const wouldLose = comesBack ? this._context.wouldLose() : ['its tabs'];
    if (!this._context.isRunningTool())
      wouldLose.push(...this._leftOnPages());
    if (inUse.length || !comesBack || wouldLose.length && !evenIfLost)
      return { isHeld: false, inUse, wouldLose: namesOf(wouldLose) };
    this.release();
    const held = this._held = new ManualPromise<void>();
    this._holdTimer = setTimeout(() => this.release(), ms);
    // Chrome closes the extension's own pages with it. A tab may still be at the one where it started.
    const tabs = this._context.tabs();
    await within(Promise.all(tabs.map(tab => tab.leaveStartPage())));
    let problem: string | undefined;
    if (!evenIfLost && !await within(this._areCalm()))
      problem = 'a page that does not answer or shows a highlight';
    else if (!evenIfLost && tabs.some(tab => tab.page.url().startsWith('chrome-extension:')))
      problem = 'a page of the extension';
    if (!problem)
      return { isHeld: true, inUse, wouldLose: [] };
    if (this._held === held)
      this.release();
    return { isHeld: false, inUse, wouldLose: [problem] };
  }

  release() {
    clearTimeout(this._holdTimer);
    const held = this._held;
    this._held = undefined;
    held?.resolve();
  }

  // A page that hangs wouldn't come back. A highlight would stay on the page for good: only the script that drew it can remove it.
  private async _areCalm(): Promise<boolean> {
    const frames = this._context.tabs().flatMap(tab => tab.page.frames());
    const hasHighlight = await Promise.all(frames.map(frame => frame.evaluate(() => !!document.querySelector('x-pw-glass')).catch(() => false)));
    return !hasHighlight.includes(true);
  }

  private _leftOnPages(): string[] {
    return this._context.tabs().flatMap(tab => tab.leftOnPage());
  }

  async onAway() {
    const isNew = !this._isAway;
    this._isAway = true;
    if (isNew) {
      ++this.count;
      this._refused = undefined;
      this._gone.push(...(this._context.isRunningTool() ? this._left : this._leftOnPages()), ...this._context.takeModalStates());
    }
    this._context.tabsGoAway(isNew);
  }

  async onBack(targetIds: string[], isGoneAgain: AbortSignal) {
    const isMissing = () => this._context.tabs().some(tab => tab.isAway && targetIds.includes(tab.targetId!));
    const deadline = monotonicTime() + PAGES_MS;
    while (isMissing() && monotonicTime() < deadline && !isGoneAgain.aborted)
      await new Promise(resolve => setTimeout(resolve, 20));
    if (isGoneAgain.aborted)
      return;
    for (const tab of this._context.tabs().filter(tab => tab.isAway)) {
      this._gone.push(`the tab ${tab.page.url()}`);
      tab.drop();
    }
    this._isAway = false;
    this.release();
  }
}

const within = (answer: Promise<unknown>) => Promise.race([answer.catch(() => false), new Promise<false>(resolve => setTimeout(resolve, ANSWER_MS, false))]);

// They may hold what a page or a script has named.
const namesOf = (items: string[]) => [...new Set(items)].map(item => item.length > 100 ? item.slice(0, 100) + '…' : item);

function listOf(items: string[]): string {
  const names = namesOf(items);
  return names.slice(0, 10).join(', ') + (names.length > 10 ? ` and ${names.length - 10} more` : '');
}

// What a page or context has by itself, to tell what scripts have added.
type Traits = { listeners: Map<string | symbol, number>, fields: Set<string> };

export function traitsOf(object: playwright.Page | playwright.BrowserContext): Traits {
  // eslint-disable-next-line no-restricted-syntax -- eventNames() is on Playwright's own emitter, but not in its types.
  const emitter = object as any as NodeJS.EventEmitter;
  return { listeners: new Map(emitter.eventNames().map(event => [event, emitter.listenerCount(event)])), fields: new Set(Object.keys(object)) };
}

export function extras(name: 'page' | 'context', object: playwright.Page | playwright.BrowserContext, before: Traits): string[] {
  // eslint-disable-next-line no-restricted-syntax -- there is no API for these.
  const { _routes, _webSocketRoutes, _bindings, _locatorHandlers } = object as any;
  const { listeners, fields } = traitsOf(object);
  return [
    ...(_routes.length ? [`${name}.route()`] : []),
    ...(_webSocketRoutes.length ? [`${name}.routeWebSocket()`] : []),
    ...(_locatorHandlers?.size ? [`${name}.addLocatorHandler()`] : []),
    ...[..._bindings.keys()].map(binding => `${name}.exposeFunction('${binding}')`),
    ...[...listeners].filter(([event, count]) => count > (before.listeners.get(event) ?? 0)).map(([event]) => `${name}.on('${String(event)}')`),
    ...[...fields].filter(field => !before.fields.has(field)).map(field => `${name}.${field}`),
  ];
}

export function toServer(page: playwright.Page): ServerPage | undefined;
export function toServer(browserContext: playwright.BrowserContext): CRBrowserContext | undefined;
export function toServer(object: playwright.Page | playwright.BrowserContext): any {
  try {
    // eslint-disable-next-line no-restricted-syntax -- a session has the server in its own process, except for a remote browser.
    return (object as any)._connection.toImpl?.(object);
  } catch {
    // The page has just closed there.
  }
}

export function targetIdOf(page: playwright.Page): string | undefined {
  return (toServer(page)?.delegate as CRPage | undefined)?._targetId;
}
