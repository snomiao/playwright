/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// How a tab gets to about:blank.
//
// Such a page belongs to whoever sends the tab there, which is the extension when it passes Page.navigate on. It has to
// belong to nobody, as without an extension. Chrome also closes the extension's own pages when the extension is reloaded.
//
// So the tab goes to an address first that Chrome refuses by itself, without a connection. The error page belongs to nobody,
// and so does the blank page that it goes on to. Playwright hears only of that one.
//
// A tab may still come to a blank page of the extension's: back to an old one, or when another extension redirects it there.
// Playwright gets no script context of such a page, and the tab goes on in the same way.

import { logUnhandledError } from './log';

// Nobody else opens this one, so Chrome's events tell by it what they are about.
const REFUSED = 'http://127.0.0.1:1/about:blank';
const PATIENCE_MS = 10_000;
const ATTEMPTS = 3;
// The error page has an address of its own. Links in the page and relative ones would start from that.
const KEEP_ADDRESS = `(document.documentElement ?? document).append(Object.assign(document.createElement('base'), { href: 'about:blank' }));`;

// For a moment the tab is its own opener: only a change gets to Chrome's main process, and here, `opener` is null already when
// the page that opened the tab has gone to another site.
const LET_GO_OF_OPENER = `{ const before = name; name = 'rechrome'; open('', name); name = before; opener = null; }`;

type Frame = { id: string, loaderId: string, url: string, unreachableUrl?: string };

// Throws for addresses that an extension can't open. Chrome crashes when it sends a tab to about:version (seen in 148 and 159). It
// doesn't let it at a tab any more that is at view-source:… (159) or about:blank#x (148), not even to send it elsewhere.
export function isBlankPage(url: string): boolean {
  const address = URL.canParse(url) ? new URL(url).href : '';
  if (address !== 'about:blank' && /^(about|view-source):/.test(address))
    throw new Error(`An extension can't open ${url}. Of such addresses, only about:blank works.`);
  return address === 'about:blank';
}

// The blank pages of a tab.
export class BlankPages {
  private _url: string | undefined;
  // While the tab is there: what Playwright hasn't heard of it.
  private _errorPage: { loaderId: string, hidden: [method: string, params: any][], timer: NodeJS.Timeout } | undefined;
  private _isLeaving = false;
  // The tab is at a blank page of the extension's.
  private _isOurs = false;
  // So many times in a row, the tab has come to a blank page of the extension's.
  private _attempts = 0;

  constructor(
    private readonly _frameId: string,
    private readonly _send: (method: string, params?: any) => Promise<any>,
    private readonly _emit: (method: string, params: any) => void,
    // The tab is at a blank page and stays there.
    private readonly _onBlank: () => void,
    // By the loader of a blank page, the one that Playwright knows it by. It asks again when the extension was reloaded.
    private readonly _loaders: Map<string, string>) {}

  // Instead of Page.navigate, and answers like it.
  async open() {
    const { frameId, loaderId, errorText } = await this._send('Page.navigate', { url: REFUSED });
    // The page didn't let go of the tab (beforeunload), or somebody has sent it elsewhere.
    return errorText === 'net::ERR_ABORTED' ? { frameId, loaderId, errorText } : { frameId, loaderId };
  }

  // The tab is at another page. Returns whether Playwright mustn't hear of it.
  arrive(frame: Frame): boolean {
    const before = this._errorPage;
    clearTimeout(before?.timer);
    this._errorPage = undefined;
    this._isLeaving = this._isOurs = false;
    this._url = frame.url;
    if (frame.unreachableUrl === REFUSED) {
      const timer = setTimeout(() => this._show(), PATIENCE_MS);
      timer.unref?.();
      this._errorPage = { loaderId: frame.loaderId, hidden: [], timer };
      return true;
    }
    // Playwright waits for the page that Page.navigate has named, and takes any other one for an interruption.
    if (before && frame.url === 'about:blank')
      this._loaders.set(frame.loaderId, before.loaderId);
    frame.loaderId = this._loaders.get(frame.loaderId) ?? frame.loaderId;
    return false;
  }

  // Whether Playwright mustn't hear of an event.
  hides(method: string, params: any): boolean {
    switch (method) {
      case 'Network.requestWillBeSent':
        return params.request.url === REFUSED || !!this._errorPage && params.loaderId === this._errorPage.loaderId;
      case 'Fetch.requestPaused':
        if (params.request.url !== REFUSED)
          return false;
        this._send('Fetch.continueRequest', { requestId: params.requestId }).catch(logUnhandledError);
        return true;
      case 'Page.frameNavigated':
        if (params.frame.id !== this._frameId || !this.arrive(params.frame))
          return false;
        break;
      case 'Runtime.executionContextCreated': {
        const { auxData, name, origin, uniqueId } = params.context;
        if (auxData?.frameId !== this._frameId)
          return false;
        // Only the world of the page itself tells whose the page is. Every extension may have one of its own there.
        if (auxData.isDefault && !this._errorPage) {
          const isBlank = /^about:blank([?#]|$)/.test(this._url ?? '');
          this._isOurs = isBlank && origin.startsWith('chrome-extension:');
          if (!this._isOurs) {
            this._attempts = 0;
            if (isBlank)
              this._onBlank();
          }
        }
        if (!this._errorPage && !this._isOurs)
          return false;
        // In Playwright's world. In that of the page, an init script may have changed what `opener` does.
        if (name.startsWith('__playwright_utility_world') && !this._isLeaving) {
          this._isLeaving = true;
          this._leave(uniqueId).catch(logUnhandledError);
        }
        if (!this._errorPage)
          return true;
        break;
      }
      case 'Runtime.exceptionThrown':
      case 'Log.entryAdded':
        break;
      case 'Page.lifecycleEvent':
        if (params.loaderId !== this._errorPage?.loaderId)
          return false;
        break;
      default:
        return false;
    }
    this._errorPage?.hidden.push([method, params]);
    return !!this._errorPage;
  }

  // The unique id is there only in this very page. The tab may be at another one by now.
  private async _leave(uniqueContextId: string) {
    const run = (expression: string) => this._send('Runtime.evaluate', { uniqueContextId, expression });
    if (!this._errorPage) {
      // In its place in the tab's history: otherwise going back would bring it again. Not for ever, if another extension
      // redirects this address, too.
      if (++this._attempts > ATTEMPTS)
        this._emit('Inspector.targetCrashed', {});
      else
        await run(`location.replace('${REFUSED}')`);
      return;
    }
    // Chrome would put the blank page into the process of the page that opened the tab, where it doesn't belong, and crash
    // (seen in 148 and 159).
    const hasOpener = async () => (await this._send('Target.getTargetInfo')).targetInfo.canAccessOpener;
    if (await hasOpener()) {
      await run(LET_GO_OF_OPENER);
      if (await hasOpener())
        return this._show();
    }
    await run(`opener = null; ${KEEP_ADDRESS} location.replace('about:blank')`);
  }

  // The tab stays at the error page. Playwright hears of it after all, or the session would wait for good.
  private _show() {
    const hidden = this._errorPage?.hidden ?? [];
    clearTimeout(this._errorPage?.timer);
    this._errorPage = undefined;
    for (const [method, params] of hidden)
      this._emit(method, params);
  }
}
