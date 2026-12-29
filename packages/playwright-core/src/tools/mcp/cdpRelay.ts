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

/**
 * WebSocket server that bridges Playwright MCP and Chrome Extension.
 *
 * Endpoints:
 * - /cdp/guid - Full CDP interface for Playwright MCP
 * - /extension/guid - Extension connection
 *
 * Protocol version is controlled by PLAYWRIGHT_EXTENSION_PROTOCOL env variable:
 * - v1: single-tab, extension manages debugger attachment
 * - v2 (default): multi-tab, relay manages debugger via chrome.* APIs
 */

import { spawn } from 'child_process';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';

function defaultChromeUserDataDir(): string {
  const home = os.homedir();
  if (process.platform === 'darwin')
    return path.join(home, 'Library', 'Application Support', 'Google', 'Chrome');
  if (process.platform === 'win32')
    return path.join(home, 'AppData', 'Local', 'Google', 'Chrome', 'User Data');
  return path.join(home, '.config', 'google-chrome');
}

import debug from 'debug';
import ws, { WebSocketServer as wsServer } from 'ws';
import { ManualPromise } from '@isomorphic/manualPromise';
import { monotonicTime } from '@isomorphic/time';
import { raceAgainstDeadline } from '@isomorphic/timeoutRunner';
import { defaultAllowedHosts, isAllowedHost, urlHostFromAddress } from '@utils/httpServer';
import { defaultUserDataDirForChannel } from '@utils/chromiumChannels';
import { registry } from '../../server/registry/index';

import { playwrightExtensionId } from '../utils/extension';
import { BridgeAttempt } from './bridgeAttempt';
import { logUnhandledError } from './log';
import { ExtensionProtocolV1 } from './cdpRelayV1';
import { ExtensionProtocolV2 } from './cdpRelayV2';
import { isRunning, mayLoadWithoutWindow, mayOpenFirstWindow, offersTabs } from './chromeProfile';
import { extensionLink, rechSession, sealFor } from './extensionLink';
import * as protocol from './protocol';

import type websocket from 'ws';
import type { ExtensionCommand, ExtensionEvents } from './protocol';
import type { CDPMessage, ExtensionProtocolHandler } from './cdpRelayHandler';
import type { WebSocket, WebSocketServer } from 'ws';


const debugLogger = debug('pw:mcp:relay');

const extensionConnectionTimeout = () => {
  const configured = Number(process.env.PWMCP_TEST_CONNECTION_TIMEOUT);
  return Number.isFinite(configured) && configured > 0 ? configured : 30_000;
};

// rechrome
const BLANK_PAGE_MS = 3_000;

// rechrome: how long a session tries to open over the daemon's link to the extension.
const linkTimeout = () => Number(process.env.PWMCP_TEST_LINK_TIMEOUT) || 20_000;

// rechrome: how long a session waits for an extension that was reloaded. It is back after 1 to 3 seconds, or later on a
// busy computer. Commands wait as long, and rech gives up on them after a minute.
const awayTimeout = () => Number(process.env.PWMCP_TEST_AWAY_TIMEOUT) || 40_000;
// One that is there and only slow has longer. Its worker gives the tabs of a lost session up after RECH_TAB_GRACE.
const slowTimeout = () => Number(process.env.PWMCP_TEST_SLOW_TIMEOUT) || 100_000;
// Longer than the daemon takes to say that the extension is there and doesn't answer (30 s). One that is cut off starts anew.
const AWAY_TRY_MS = 35_000;
const AWAY_RETRY_MS = 300;
// Tabs that wait shorter than this may be closed by then.
const MIN_GRACE_MS = 20_000;

type CDPCommand = {
  id: number;
  sessionId?: string;
  method: string;
  params?: any;
};

type CDPResponse = CDPMessage;

// rechrome: what the session process needs from the relay beyond CDP. The extension closes the tabs
// it opened for the session, and the way its connection ended says why the session did.
export type ExtensionInfo = { version?: string, graceMs?: number, tookBack?: number };
export type SessionEnd = { cause: 'command' | 'tab-closed' | 'disconnected' | 'extension-gone' | 'relay-lost', detail: string };
export interface ExtensionSession {
  // Undefined for an extension that says nothing about itself (an older one).
  readonly info: ExtensionInfo | undefined;
  readonly end: SessionEnd | undefined;
  endTabs(params: any): Promise<any>;
  // A session in the background may bring a tab to the front only while `action` runs.
  inFront<T>(action: () => Promise<T>): Promise<T>;
  guest?: ExtensionGuest;
  // Set when the session outlives a reload of the extension: over which link it comes back, and as whom.
  readonly comesBack: { link: string, session: string, opener: string } | undefined;
  // The extension has to stay for now, or a download would be lost.
  readonly isBusy: boolean;
  readonly isAway: boolean;
  // Resolves once the extension is there again, or the session has ended.
  whenBack(): Promise<void>;
  // Called when it goes away, and when the session goes on after that.
  onchange?: (isAway: boolean) => void;
}

// rechrome: who works with the session's pages. While the extension is reloaded, Chrome keeps the tabs, but the debugger
// leaves them: Playwright's pages close, and the same tabs come back as new ones.
export interface ExtensionGuest {
  // Before the pages close. They can still say what they know. Called again if the extension goes away once more.
  onAway(): Promise<void>;
  // Resolves when the pages of these targets are there.
  onBack(targetIds: string[], isGoneAgain: AbortSignal): Promise<void>;
}

// The extension closes the connection itself with code 1000 and a reason. Chrome sends 1001 when the
// extension's worker stops or the extension is reloaded, and nothing (1006) when it quits.
export function sessionEnd(code: number, reason: string): SessionEnd {
  // An extension from before rechrome #184 says the same whoever closed the last tab.
  if (code === 1000 && reason === 'All controlled tabs detached')
    return { cause: 'tab-closed', detail: 'it has no tab left (this version of the extension does not say why)' };
  if (code === 1000 && reason === 'User disconnected')
    return { cause: 'disconnected', detail: 'the user disconnected it in the extension, and keeps its tabs' };
  if (code === 1000 && /cancelled in Chrome$/.test(reason))
    return { cause: 'extension-gone', detail: reason };
  if (code === 1000)
    return { cause: /by command$|^replaced by /.test(reason) ? 'command' : 'tab-closed', detail: reason || 'the extension closed the connection' };
  if (code === 1001)
    return { cause: 'extension-gone', detail: 'the extension was reloaded, turned off or its worker stopped' };
  return { cause: 'relay-lost', detail: `the connection to Chrome broke (code ${code}): Chrome quit or crashed` };
}

export class CDPRelayServer implements ExtensionSession {
  private _attempt = new BridgeAttempt();
  private _attemptExpires = 0;
  private _wsHost: string;
  private _browserChannel: string;
  private _executablePath?: string;
  private _cdpPath: string;
  private _extensionPath: string;
  private _wss: WebSocketServer;
  private _cdpConnection: WebSocket | null = null;
  private _extensionConnection: ExtensionConnection | null = null;
  private _protocolVersion: number;
  private _handler: ExtensionProtocolHandler;
  private _extensionConnectionPromise = new ManualPromise<void>();
  // rechrome: the session works behind what the user looks at. Every command it sends to Chrome comes through here,
  // so whoever asks for a tab in front, a tool or a script, gets an answer but not the user's screen.
  private _background: boolean;
  // The daemon says that the extension is there, and hasn't got to it yet.
  private _isExtensionSlow = false;
  private _inFront = 0;
  info: ExtensionInfo | undefined;
  end: SessionEnd | undefined;
  guest: ExtensionGuest | undefined;
  onchange: ((isAway: boolean) => void) | undefined;
  private _clientName = '';
  private _away: ManualPromise<void> | undefined;
  private _isStopped = false;

  constructor(server: http.Server, browserChannel: string, executablePath?: string, private readonly _options: { userDataDir?: string, profileDirectory?: string, background?: boolean } = {}) {
    const address = server.address() as net.AddressInfo;
    this._wsHost = `ws://${urlHostFromAddress(address)}:${address.port}`;
    this._background = _options.background || process.env.PLAYWRIGHT_MCP_BACKGROUND === '1';
    this._browserChannel = browserChannel;
    this._executablePath = executablePath;
    this._protocolVersion = parseInt(process.env.PLAYWRIGHT_EXTENSION_PROTOCOL ?? protocol.DEFAULT_VERSION.toString(), 10);

    const sendCommand = (method: string, params: any): Promise<any> => {
      if (!this._extensionConnection)
        throw new Error('Extension not connected');
      return this._extensionConnection.send(method as keyof ExtensionCommand, params);
    };

    if (this._protocolVersion >= 2)
      this._handler = new ExtensionProtocolV2(sendCommand, this._background);
    else
      this._handler = new ExtensionProtocolV1(sendCommand);

    const uuid = crypto.randomUUID();
    this._cdpPath = `/cdp/${uuid}`;
    this._extensionPath = `/extension/${uuid}`;

    void this._extensionConnectionPromise.catch(logUnhandledError);
    this._wss = new wsServer({ server, verifyClient: ({ req }: { req: http.IncomingMessage }) => isAllowedUpgrade(req) });
    this._wss.on('connection', this._onConnection.bind(this));
  }

  cdpEndpoint() {
    return `${this._wsHost}${this._cdpPath}`;
  }

  extensionEndpoint() {
    return `${this._wsHost}${this._extensionPath}`;
  }

  async establishExtensionConnection(clientName: string) {
    debugLogger('Establishing extension connection');
    this._clientName = clientName;
    const isOpen = await this._openOverLink(clientName);
    this._attempt.record(isOpen ? 'link' : 'launch');
    this._attemptExpires = Date.now() + extensionConnectionTimeout();
    if (!isOpen)
      this._openConnectPageInBrowser(clientName);
    debugLogger('Waiting for incoming extension connection');
    const timeout = extensionConnectionTimeout();
    let established = false;
    // If the first connect page sees no response after 10s, open one fresh page against
    // the same relay endpoint. All background operations are bounded, so this recovers a
    // transient stuck message without restarting Chrome or the extension.
    // recoveryAttempt=1 prevents another retry loop.
    const recoveryTimer = process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN ? setTimeout(() => {
      if (!established) {
        debugLogger('Retrying extension connection after service worker recovery');
        this._attempt.record('recovery-page');
        this._openConnectPageInBrowser(clientName, true);
      }
    }, 12_000) : undefined;
    try {
      await Promise.race([
        (async () => {
          await this._extensionConnectionPromise;
          await this._handler.ready();
        })(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(
            `Extension connection timeout after ${timeout}ms. Automatic recovery retry failed; reload the Playwright MCP Bridge extension at chrome://extensions and retry.`)), timeout)),
      ]);
      established = true;
      this._attempt.record('initialized');
      this._offerLink();
    } catch (error) {
      this._attempt.record('timeout');
      throw error;
    } finally {
      clearTimeout(recoveryTimer);
    }
    debugLogger('Extension connection established');
  }

  // rechrome: the rech daemon may have a standing link to the extension. Over it, the extension connects here without
  // the connect page. Starting Chrome with that one's address would bring Chrome to the front.
  private async _openOverLink(clientName: string): Promise<boolean> {
    const { opener, ticket } = extensionLink() ?? {};
    if (!opener || this._protocolVersion < 2)
      return false;
    const url = this._connectPageUrl(clientName);
    url.searchParams.delete('token');
    const userDataDir = this._userDataDir() ?? this._defaultUserDataDir();
    const directory = this._profileDirectory();
    const folder = this._profileFolder();
    // If it takes longer, the connect page still has time to connect before the client gives up.
    const signal = AbortSignal.timeout(linkTimeout());
    const ask = async (more: { started?: boolean, firstWindow?: boolean, usersWindow?: boolean } = {}): Promise<{ opened?: boolean, closed?: boolean, windowless?: boolean, start?: boolean }> => {
      const response = await fetch(opener, { method: 'POST', headers: { authorization: `Bearer ${ticket}` }, body: JSON.stringify({ url: url.href, folder, ...more }), signal });
      return await response.json();
    };
    // The profile had a link, but may not be open. Chrome loads it without showing anything, and the extension starts with
    // it. In a profile that is open, this does nothing.
    const load = async () => {
      this._attempt.record('silent-launch');
      this._startChrome('--no-startup-window');
      return await ask({ started: true });
    };
    // After a crash, Chrome offers to restore the tabs in the first window that it opens itself. That one is the user's, as
    // from Chrome's icon: it stays when the session ends, and with it the offer. The session's tab comes behind it. Each
    // start of this kind opens another window, so the daemon lets only one of the sessions do it that come back at once.
    const openUsersWindow = async () => {
      let answer = await ask({ usersWindow: true });
      if (answer.start) {
        this._attempt.record('plain-launch');
        this._startChrome();
      }
      while (!answer.opened) {
        // Without the extension, the connect page comes next. By then, the user's window has to be there.
        await new Promise(resolve => setTimeout(resolve, 1_000));
        answer = await ask({ started: true });
        if (!answer.windowless)
          break;
      }
      return answer;
    };
    const open = async () => {
      try {
        let answer = await ask();
        if (!answer.closed && !answer.windowless)
          return answer.opened === true;
        if (answer.closed && mayLoadWithoutWindow(userDataDir, directory))
          answer = await load();
        if (answer.windowless && mayOpenFirstWindow(userDataDir, directory))
          answer = await ask({ firstWindow: true });
        if (!answer.opened && offersTabs(userDataDir, directory))
          answer = await openUsersWindow();
        return answer.opened === true;
      } catch (error) {
        debugLogger('No link to the extension:', error);
        return false;
      }
    };
    // On a busy computer the answer can take longer than the connection itself.
    return await Promise.race([open(), this._extensionConnectionPromise.then(() => true)]);
  }

  // Where the connect page would open. The daemon uses the link only if the extension runs there.
  private _profileFolder(): string | undefined {
    const directory = this._profileDirectory();
    return directory && path.join(this._userDataDir() ?? this._defaultUserDataDir(), directory);
  }

  // From then on the extension connects to the daemon by itself. It refuses when the user only allowed this
  // session, and an older one doesn't know the command.
  private _offerLink(): void {
    const { link } = extensionLink() ?? {};
    if (link)
      this._extensionConnection?.send('rechrome.link', [link]).catch(error => debugLogger('The extension takes no link:', error));
  }

  private _connectPageUrl(clientName: string, recoveryAttempt = false): URL {
    const mcpRelayEndpoint = `${this._wsHost}${this._extensionPath}`;
    const url = new URL(`chrome-extension://${playwrightExtensionId}/connect.html`);
    url.searchParams.set('mcpRelayUrl', mcpRelayEndpoint);
    const client = {
      // PLAYWRIGHT_MCP_CLIENT_NAME (set by the rechrome daemon to a short identity
      // label) names the Chrome tab group so concurrent same-profile sessions are
      // distinguishable; falls back to the MCP client name.
      name: process.env.PLAYWRIGHT_MCP_CLIENT_NAME || clientName,
      // Not used anymore.
      version: undefined,
    };
    url.searchParams.set('client', JSON.stringify(client));
    url.searchParams.set('protocolVersion', this._protocolVersion.toString());
    url.searchParams.set('attempt', this._attempt.id);
    url.searchParams.set('expires', String(this._attemptExpires));
    if (recoveryAttempt)
      url.searchParams.set('recoveryAttempt', '1');
    if (!recoveryAttempt && process.env.PWMCP_TEST_EXTENSION_HANG_ONCE)
      url.searchParams.set('testHangOnce', '1');
    const token = process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
    if (token)
      url.searchParams.set('token', token);
    // rechrome: which rech session this is, for the extension's list of tabs. JSON, not read here.
    if (process.env.PLAYWRIGHT_MCP_EXTENSION_SESSION)
      url.searchParams.set('rech', process.env.PLAYWRIGHT_MCP_EXTENSION_SESSION);
    return url;
  }

  private _openConnectPageInBrowser(clientName: string, recoveryAttempt = false) {
    // Recovery is coordinated by the profile's worker. A stalled client must
    // never reload the extension and disconnect unrelated live clients.
    this._startChrome(this._connectPageUrl(clientName, recoveryAttempt).toString());
  }

  private _userDataDir(): string | undefined {
    return this._options.userDataDir
        || process.env.PWTEST_EXTENSION_USER_DATA_DIR
        || process.env.PLAYWRIGHT_MCP_USER_DATA_DIR
        || (this._profileDirectory() ? this._defaultUserDataDir() : undefined);
  }

  private _profileDirectory(): string | undefined {
    return this._options.profileDirectory ?? process.env.PLAYWRIGHT_MCP_PROFILE_DIRECTORY;
  }

  private _defaultUserDataDir(): string {
    const dir = this._browserChannel === 'chrome' ? undefined : defaultUserDataDirForChannel(this._browserChannel);
    return dir ?? defaultChromeUserDataDir();
  }

  // Starts Chrome in the session's profile, or tells the one that runs already.
  private _startChrome(arg?: string) {
    // Managed profiles rely on a command-line-loaded bridge on every launch.
    // Branded Chrome rejects --load-extension, so use our Chromium distribution.
    const loadExtension = process.env.PLAYWRIGHT_MCP_LOAD_EXTENSION;
    const channel = loadExtension || registry.isChromiumAlias(this._browserChannel) ? 'chromium' : this._browserChannel;
    let executablePath = loadExtension ? undefined : this._executablePath;
    if (!executablePath) {
      const executableInfo = registry.findExecutable(channel);
      if (!executableInfo)
        throw new Error(`Unsupported channel: "${this._browserChannel}"`);
      executablePath = executableInfo.executablePath();
      if (!executablePath)
        throw new Error(`"${this._browserChannel}" executable not found. Make sure it is installed at a standard location.`);
    }

    const profileDirectory = this._profileDirectory();
    const args: string[] = [];
    const userDataDir = this._userDataDir();
    if (userDataDir)
      args.push(`--user-data-dir=${userDataDir}`);
    if (profileDirectory)
      args.push(`--profile-directory=${profileDirectory}`);
    if (loadExtension) {
      // Chromium 137+ ignores --load-extension unless this feature is turned off.
      args.push(`--load-extension=${loadExtension}`, '--disable-features=DisableLoadExtensionCommandLineSwitch');
    }
    if (os.platform() === 'linux' && channel === 'chromium')
      args.push('--no-sandbox');
    if (arg)
      args.push(arg);
    const launcher = spawn(executablePath, args, {
      windowsHide: true,
      detached: true,
      shell: false,
      stdio: 'ignore',
    });
    launcher.on('error', () => this._attempt.record('launch-failed'));
  }

  async endTabs(params: any): Promise<any> {
    await this.whenBack();
    if (!this.info?.version)
      throw new Error('This extension does not close tabs itself');
    if (!this._extensionConnection)
      throw new Error('Extension not connected');
    const blankPage = this._handler.nextBlankPage?.();
    const report = await this._extensionConnection.send('rechrome.endTabs', [params]);
    // The extension leaves a blank tab in place of the last one. Before 0.2.8, it sends that one to about:blank, and only as long
    // as the session is there does it get to a page that belongs to nobody (blankPage.ts).
    if (report.blanked)
      await raceAgainstDeadline(async () => blankPage, monotonicTime() + BLANK_PAGE_MS);
    return report;
  }

  async inFront<T>(action: () => Promise<T>): Promise<T> {
    await this.whenBack();
    ++this._inFront;
    try {
      return await action();
    } finally {
      --this._inFront;
    }
  }

  get isBusy(): boolean {
    return !!this._handler.isBusy;
  }

  // The extension keeps the tabs of a session that it knows by name, and can be asked for them only over the link.
  get comesBack(): { link: string, session: string, opener: string } | undefined {
    const { opener, link } = extensionLink() ?? {};
    const { session, graceMs = 0 } = rechSession();
    if (!this.guest || !this.info?.version || !opener || !link || !session || graceMs < MIN_GRACE_MS || !this._handler.onExtensionBack)
      return undefined;
    return { link: link.id, session, opener };
  }

  get isAway(): boolean {
    return !!this._away;
  }

  async whenBack(): Promise<void> {
    await this._away;
  }

  // Chrome says "going away" when the extension is reloaded or its worker stops, and nothing if the worker crashed. It says
  // nothing either when it quits itself, and then the tabs are gone.
  private _mayComeBack(code: number): boolean {
    return !this._isStopped && this._cdpConnection?.readyState === ws.OPEN && !!this.comesBack
      && (code === 1001 || code === 1006 && this._isChromeRunning());
  }

  private _isChromeRunning(): boolean {
    return isRunning(this._userDataDir() ?? this._defaultUserDataDir());
  }

  // Never starts Chrome, and opens no connect page: the user has just reloaded the extension, or nobody is there at all.
  private async _comeBack(code: number, end: SessionEnd): Promise<void> {
    const away = this._away = new ManualPromise<void>();
    const start = Date.now();
    let deadline = start + Math.min(awayTimeout(), rechSession().graceMs!);
    this._isExtensionSlow = false;
    this._attempt.record('away', end.cause);
    this.onchange?.(true);
    let isBack: boolean | undefined;
    while (isBack === undefined && !this._isStopped && Date.now() < deadline && (code === 1001 || this._isChromeRunning())) {
      try {
        isBack = await this._tryToComeBack(AbortSignal.timeout(Math.max(1, Math.min(AWAY_TRY_MS, deadline - Date.now()))));
      } catch (error) {
        debugLogger('The extension is not back yet:', error);
      }
      if (isBack)
        break;
      if (this._isExtensionSlow)
        deadline = start + Math.min(Math.max(awayTimeout(), slowTimeout()), rechSession().graceMs!);
      this._dropExtensionConnection();
      await new Promise(resolve => setTimeout(resolve, AWAY_RETRY_MS));
    }
    this._away = undefined;
    if (isBack) {
      this._attempt.record('back');
      this.onchange?.(false);
    } else {
      this._endSession(isBack === false ? { cause: 'tab-closed', detail: 'its tabs were gone when the extension came back' } : end);
    }
    away.resolve();
  }

  // Undefined when the extension can't be asked yet, or went away once more. False when it has none of the tabs any more.
  private async _tryToComeBack(signal: AbortSignal): Promise<boolean | undefined> {
    await this.guest!.onAway();
    this._handler.onExtensionAway!();
    this._extensionConnectionPromise = new ManualPromise<void>();
    void this._extensionConnectionPromise.catch(logUnhandledError);
    const hasTabs = await this._askForTabs(signal);
    if (!hasTabs)
      return hasTabs;
    await raceAgainst([signal], this._extensionConnectionPromise);
    const connection = this._extensionConnection;
    if (!connection)
      return undefined;
    const signals = [signal, connection.closed];
    await raceAgainst(signals, this._handler.ready());
    // An extension that doesn't know the question opens a new tab.
    if (!this.info?.tookBack)
      return false;
    const targetIds = await raceAgainst(signals, this._handler.onExtensionBack!());
    await raceAgainst(signals, this.guest!.onBack(targetIds, connection.closed));
    return true;
  }

  private _dropExtensionConnection(): void {
    const connection = this._extensionConnection;
    this._extensionConnection = null;
    if (!connection)
      return;
    connection.onclose = undefined;
    connection.onmessage = undefined;
    connection.close('trying again');
  }

  private async _askForTabs(signal: AbortSignal): Promise<boolean | undefined> {
    const { opener, link } = extensionLink()!;
    this._attemptExpires = Date.now() + extensionConnectionTimeout();
    const url = this._connectPageUrl(this._clientName);
    url.searchParams.delete('token');
    // That was about the tabs that an earlier session of this name had.
    url.searchParams.set('rech', JSON.stringify({ ...rechSession(), fresh: undefined }));
    const ask = async () => {
      const response = await fetch(opener!, { method: 'POST', headers: { authorization: `Link ${link!.id}` }, body: sealFor(link!, { url: url.href, folder: this._profileFolder() }), signal });
      const { opened, noTabs, busy } = await response.json();
      this._isExtensionSlow ||= !!busy;
      return opened ? true : noTabs ? false : undefined;
    };
    return await Promise.race([ask(), this._extensionConnectionPromise.then(() => true)]);
  }

  stop(): void {
    this._closeConnections('Server stopped');
    this._wss.close();
  }

  private _closeConnections(reason: string) {
    this._closeCDPConnection(reason);
    this._closeExtensionConnection(reason);
  }

  private _onConnection(ws: WebSocket, request: http.IncomingMessage): void {
    const url = new URL(`http://localhost${request.url}`);
    debugLogger(`New connection to ${url.pathname}`);
    if (url.pathname === this._cdpPath) {
      this._handlePlaywrightConnection(ws);
    } else if (url.pathname === this._extensionPath) {
      this._handleExtensionConnection(ws);
    } else {
      debugLogger(`Invalid path: ${url.pathname}`);
      ws.close(4004, 'Invalid path');
    }
  }

  private _handlePlaywrightConnection(ws: WebSocket): void {
    if (!this._extensionConnection) {
      debugLogger('Rejecting Playwright connection: extension not connected');
      ws.close(1000, 'Extension not connected');
      return;
    }
    if (this._cdpConnection) {
      debugLogger('Rejecting second Playwright connection');
      ws.close(1000, 'Another CDP client already connected');
      return;
    }
    this._cdpConnection = ws;
    this._handler.connectOverCDP(msg => this._sendToCDPClient(msg));
    ws.on('message', async data => {
      try {
        await this._handlePlaywrightMessage(JSON.parse(data.toString()));
      } catch (error: any) {
        debugLogger(`Error while handling Playwright message\n${data.toString()}\n`, error);
      }
    });
    ws.on('close', () => {
      this._closeExtensionConnection('Playwright client disconnected');
      debugLogger('Playwright WebSocket closed');
    });
    ws.on('error', error => {
      debugLogger('Playwright WebSocket error:', error);
    });
    debugLogger('Playwright MCP connected');
  }

  private _closeExtensionConnection(reason: string) {
    this._isStopped = true;
    this._extensionConnection?.close(reason);
    if (!this._extensionConnectionPromise.isDone())
      this._extensionConnectionPromise.reject(new Error(reason));
  }

  private _closeCDPConnection(reason: string) {
    if (this._cdpConnection?.readyState === ws.OPEN)
      this._cdpConnection.close(1000, reason);
  }

  private _handleExtensionConnection(ws: WebSocket): void {
    if (this._extensionConnection) {
      ws.close(1000, 'Another extension connection already established');
      return;
    }
    this._attempt.record('ws-accepted');
    this._extensionConnection = new ExtensionConnection(ws);
    this._extensionConnection.onclose = (code, reason) => {
      debugLogger('Extension WebSocket closed:', code, reason);
      const end = sessionEnd(code, reason);
      if (!this._away && !this._mayComeBack(code)) {
        this._endSession(end, reason || end.detail, reason || String(code));
        return;
      }
      this._extensionConnection = null;
      this._handler.onExtensionDisconnect(end.detail);
      // If it went away once more, _comeBack() is on it.
      if (!this._away)
        void this._comeBack(code, end);
    };
    this._extensionConnection.onmessage = (method, params) => {
      if (method === 'extension.initialized')
        this.info = (params as ExtensionInfo[])[0];
      this._handler.handleExtensionEvent(method, params);
    };
    this._extensionConnectionPromise.resolve();
  }

  private _endSession(end: SessionEnd, reason = end.detail, closeReason = reason) {
    this.end = end;
    this._attempt.record('closed', end.cause);
    this._handler.onExtensionDisconnect(reason);
    this._closeCDPConnection(`Extension disconnected: ${closeReason}`);
  }

  private async _handlePlaywrightMessage(message: CDPCommand): Promise<void> {
    debugLogger('← Playwright:', `${message.method} (id=${message.id})`);
    const { id, sessionId, method, params } = message;
    try {
      const result = await this._handleCDPCommand(method, params, sessionId);
      this._sendToCDPClient({ id, sessionId, result });
    } catch (e) {
      debugLogger('Error in the extension:', e);
      this._sendToCDPClient({
        id,
        sessionId,
        error: { message: (e as Error).message }
      });
    }
  }

  private async _handleCDPCommand(method: string, params: any, sessionId: string | undefined): Promise<any> {
    switch (method) {
      case 'Browser.getVersion': {
        return {
          protocolVersion: '1.3',
          product: 'Chrome/Extension-Bridge',
          userAgent: 'CDP-Bridge-Server/1.0.0',
        };
      }
      case 'Page.bringToFront': {
        if (this._background && !this._inFront)
          return { };
        break;
      }
    }
    const handled = await this._handler.handleCDPCommand(method, params, sessionId);
    if (handled)
      return handled.result;
    return await this._handler.forwardToExtension(method, params, sessionId);
  }

  private _sendToCDPClient(message: CDPResponse): void {
    debugLogger('→ Playwright:', `${message.method ?? `response(id=${message.id})`}`);
    this._cdpConnection?.send(JSON.stringify(message));
  }
}

// A web page may open a WebSocket to any port of this computer, and always says where it is from. The extension isn't one, and
// Playwright sends no origin.
function isAllowedUpgrade(request: http.IncomingMessage): boolean {
  return isAllowedHost(request, defaultAllowedHosts('127.0.0.1')) && !/^(https?:|null$)/i.test(request.headers.origin ?? '');
}

async function raceAgainst<T>(signals: AbortSignal[], promise: Promise<T>): Promise<T> {
  return await Promise.race([
    promise,
    ...signals.map(signal => new Promise<never>((_, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.aborted ? onAbort() : signal.addEventListener('abort', onAbort, { once: true });
    })),
  ]);
}

type ExtensionResponse = {
  id?: number;
  method?: string;
  params?: any;
  result?: any;
  error?: string;
};

class ExtensionConnection {
  private readonly _ws: WebSocket;
  private readonly _closed = new AbortController();
  // rechrome
  readonly closed = this._closed.signal;
  private readonly _callbacks = new Map<number, { resolve: (o: any) => void, reject: (e: Error) => void, error: Error }>();
  private _lastId = 0;

  onmessage?: <M extends keyof ExtensionEvents>(method: M, params: ExtensionEvents[M]['params']) => void;
  onclose?: (code: number, reason: string) => void;

  constructor(ws: WebSocket) {
    this._ws = ws;
    // rechrome: one task per message, as Playwright's own transports do it. The 'ws' module handles messages
    // that arrive together in one go, and events are passed on at once but answers only after a few promise
    // steps. So the script contexts of a page that was already loaded overtook its frame tree, Playwright
    // dropped them, and every script in that page hung.
    this._ws.on('message', event => setImmediate(() => this._onMessage(event)));
    this._ws.on('close', (code, reason) => setImmediate(() => this._onClose(code, reason)));
    this._ws.on('error', this._onError.bind(this));
  }

  async send<M extends keyof ExtensionCommand>(method: M, params: ExtensionCommand[M]['params']): Promise<any> {
    if (this._ws.readyState !== ws.OPEN)
      throw new Error(`Unexpected WebSocket state: ${this._ws.readyState}`);
    const id = ++this._lastId;
    this._ws.send(JSON.stringify({ id, method, params }));
    const error = new Error(`Protocol error: ${method}`);
    return new Promise((resolve, reject) => {
      this._callbacks.set(id, { resolve, reject, error });
    });
  }

  close(message: string) {
    debugLogger('closing extension connection:', message);
    this._closed.abort(new Error(message));
    if (this._ws.readyState === ws.OPEN)
      this._ws.close(1000, message);
  }

  private _onMessage(event: websocket.RawData) {
    const eventData = event.toString();
    let parsedJson;
    try {
      parsedJson = JSON.parse(eventData);
    } catch (e: any) {
      debugLogger(`<closing ws> Closing websocket due to malformed JSON. eventData=${eventData} e=${e?.message}`);
      this._ws.close();
      return;
    }
    try {
      this._handleParsedMessage(parsedJson);
    } catch (e: any) {
      debugLogger(`<closing ws> Closing websocket due to failed onmessage callback. eventData=${eventData} e=${e?.message}`);
      this._ws.close();
    }
  }

  private _handleParsedMessage(object: ExtensionResponse) {
    if (object.id && this._callbacks.has(object.id)) {
      const callback = this._callbacks.get(object.id)!;
      this._callbacks.delete(object.id);
      if (object.error) {
        const error = callback.error;
        error.message = object.error;
        callback.reject(error);
      } else {
        callback.resolve(object.result);
      }
    } else if (object.id) {
      debugLogger('← Extension: unexpected response', object);
    } else {
      this.onmessage?.(object.method! as keyof ExtensionEvents, object.params);
    }
  }

  // An EventEmitter listener gets the code and the reason, not a CloseEvent.
  private _onClose(code: number, reason: Buffer) {
    debugLogger(`<ws closed> code=${code} reason=${reason}`);
    this._dispose();
    this._closed.abort(new Error('The extension is gone again'));
    this.onclose?.(code, reason.toString());
  }

  private _onError(event: websocket.ErrorEvent) {
    debugLogger(`<ws error> message=${event.message} type=${event.type} target=${event.target}`);
    this._dispose();
  }

  private _dispose() {
    for (const callback of this._callbacks.values())
      callback.reject(new Error('WebSocket closed'));
    this._callbacks.clear();
  }
}
