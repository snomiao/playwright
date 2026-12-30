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

import * as z from 'zod';
import debug from 'debug';
import { disposeAll } from '@isomorphic/disposable';
import { eventsHelper } from '@utils/eventsHelper';
import { withoutCommand } from './ariaRefs';
import { Context, formatRejectionReason } from './context';
import { ExtensionAway } from './extensionAway';
import { Response, terminalSafeText } from './response';
import { SessionLog } from './sessionLog';
import type { ContextConfig, DownloadedFile } from './context';
import type { IdleTimer } from './idleTimer';
import type * as playwright from '../../..';
import type { Tool } from './tool';
import type * as mcpServer from '../utils/mcp/server';
import type { ClientInfo, ServerBackend } from '../utils/mcp/server';
import type { Disposable } from '@isomorphic/disposable';
import type { ExtensionSession } from '../mcp/cdpRelay';
import type { Hold } from './extensionAway';

const backendDebug = debug('pw:mcp:backend');

export type BrowserBackendOptions = {
  dispose?: () => Promise<void>;
  idleTimer?: IdleTimer;
  extensionSession?: ExtensionSession;
};

export class BrowserBackend extends EventEmitter<{ disconnected: [], dynamictoolschange: [] }> implements ServerBackend {
  private _tools: Tool[];
  private _context: Context | undefined;
  private _sessionLog: SessionLog | undefined;
  private _config: ContextConfig;
  private _disconnected = false;
  // rechrome: for a session that outlives a reload of the extension.
  private _extensionAway: ExtensionAway | undefined;
  private _extensionSession: ExtensionSession | undefined;
  private _disposed = false;
  private _browserContext: playwright.BrowserContext;
  private _disposeCallback: (() => Promise<void>) | undefined;
  private _idleTimer: IdleTimer | undefined;
  private _disposables: Disposable[] = [];

  constructor(config: ContextConfig, browserContext: playwright.BrowserContext, tools: Tool[], options: BrowserBackendOptions = {}) {
    super();
    this._extensionSession = options.extensionSession;
    this._config = config;
    this._tools = tools;
    this._browserContext = browserContext;
    this._disposeCallback = options.dispose;
    this._idleTimer = options.idleTimer;
    const onDisconnected = () => {
      if (!this._disconnected)
        backendDebug('browser disconnected');
      this._markDisconnected();
    };
    this._disposables.push(eventsHelper.addEventListener(this._browserContext, 'close', onDisconnected));
    const browser = this._browserContext.browser();
    if (browser)
      this._disposables.push(eventsHelper.addEventListener(browser, 'disconnected', onDisconnected));
  }

  private _markDisconnected() {
    if (this._disconnected)
      return;
    this._disconnected = true;
    this.emit('disconnected');
  }

  async initialize(clientInfo: ClientInfo): Promise<void> {
    this._sessionLog = this._config.saveSession ? await SessionLog.create(this._config, clientInfo.cwd, clientInfo.clientId) : undefined;
    this._context = new Context(this._browserContext, {
      config: this._config,
      sessionLog: this._sessionLog,
      cwd: clientInfo.cwd,
      clientId: clientInfo.clientId,
      onWebMCPToolsChanged: () => this.emit('dynamictoolschange'),
    });
    if (this._extensionSession)
      this._extensionAway = new ExtensionAway(this._context, this._extensionSession);
  }

  dynamicTools(): mcpServer.Tool[] {
    return this._context?.currentWebMCPTools().map(tool => tool.schema) ?? [];
  }

  async dispose() {
    if (this._disposed)
      return;
    this._disposed = true;
    await disposeAll(this._disposables);
    await this._context?.dispose().catch(e => debug('pw:tools:error')(e));
    await this._disposeCallback?.().catch(e => debug('pw:tools:error')(e));
    this._markDisconnected();
  }

  // rechrome: shows the user a tab of this session, the current one if none is named.
  async bringToFront(index?: number): Promise<{ index: number, url: string }> {
    const context = this._context!;
    const tab = index === undefined ? context.currentTabOrDie() : await context.selectTab(index);
    await tab.page.bringToFront();
    return { index: context.tabs().indexOf(tab), url: tab.page.url() };
  }

  // rechrome: rech is about to reload the extension.
  async holdForReload(ms: number, evenIfLost?: boolean): Promise<Hold | undefined> {
    return await this._extensionAway?.holdForReload(ms, evenIfLost);
  }

  release() {
    this._extensionAway?.release();
  }

  // rechrome: the files that pages have downloaded and that no answer has handed over yet.
  takeDownloaded(): DownloadedFile[] {
    return this._context!.takeDownloaded();
  }

  // rechrome: what an answer that nobody got wanted to hand over.
  keepDownloaded(files: DownloadedFile[] = []) {
    files.forEach(file => this._context!.addDownloaded(file));
  }

  async callTool(name: string, rawArguments: mcpServer.CallToolRequest['params']['arguments'] & { _meta?: Record<string, any> } = {}, signal?: AbortSignal): Promise<mcpServer.CallToolResult & { downloaded?: DownloadedFile[] }> {
    this._idleTimer?.poke();
    const json = !!rawArguments._meta?.json;
    const context = this._context!;
    const formatError = (message: string): mcpServer.CallToolResult => {
      message = context.redactSecrets(message);
      const text = json ? JSON.stringify({ isError: true, error: message }, null, 2) : `### Error\n${message}`;
      return {
        content: [{ type: 'text' as const, text: context.config.skillMode ? terminalSafeText(text, json) : text }],
        isError: true,
      };
    };
    const commandName = context.config.skillMode ? rawArguments._meta?.commandName : undefined;

    let parsedArguments: any;
    let handle: (params: any, response: Response) => Promise<void>;
    const tool = this._tools.find(tool => tool.schema.name === name);
    if (tool) {
      try {
        parsedArguments = tool.schema.inputSchema.parse(rawArguments);
      } catch (error) {
        if (error instanceof z.ZodError) {
          if (context.config.skillMode) {
            const details = error.issues.map(issue => `${issue.path.length ? `'${issue.path.join('.')}' argument: ` : ''}${issue.message}`).join('\n');
            return formatError(`Invalid arguments for ${commandName ? `command "${commandName}"` : 'command'}:\n${details}`);
          }
          return formatError(`Invalid arguments for tool "${name}":\n${z.prettifyError(error)}`);
        }
        throw error;
      }
      handle = (params, response) => tool.handle(context, params, response, signal);
    } else {
      const webmcpTool = context.currentWebMCPTools().find(tool => tool.schema.name === name);
      if (!webmcpTool)
        return formatError(`Tool "${name}" not found`);
      // Page-registered WebMCP tools validate their own input, only strip the meta.
      parsedArguments = { ...rawArguments };
      delete parsedArguments._meta;
      handle = webmcpTool.handle;
    }

    const cwd = rawArguments._meta?.cwd;
    const raw = !!rawArguments._meta?.raw;
    const { handsOver, aside, wake } = rawArguments._meta ?? {};
    const refusal = await this._extensionAway?.beforeCommand(signal, !!aside);
    if (refusal)
      return formatError(refusal);
    const timesAway = this._extensionAway?.count ?? 0;
    const response = new Response(context, name, parsedArguments, { relativeTo: cwd, raw, json, commandName, handsOver, aside, wake });
    // rechrome: a promise that an earlier script didn't wait for. Listeners and route handlers that fail go to Tab.logError().
    const keepFailures = () => {
      for (const reason of context.drainPendingUnhandledRejections().slice(-5))
        context.addLeftoverFailure(reason);
    };
    keepFailures();
    context.setRunningTool(name);
    let responseObject: mcpServer.CallToolResult & { isClose?: boolean, downloaded?: DownloadedFile[] };
    try {
      await handle(parsedArguments, response);
      if (name !== 'browser_run_code_unsafe')
        keepFailures();
      for (const reason of context.drainPendingUnhandledRejections())
        response.addError(formatRejectionReason(reason));
      responseObject = await response.serialize();
      this._sessionLog?.logResponse(name, parsedArguments, responseObject);
    } catch (error: any) {
      const errorMessage = context.config.skillMode && error instanceof Error ? error.message : String(error);
      const messages = [errorMessage, ...context.drainPendingUnhandledRejections().filter(reason => reason !== error).map(formatRejectionReason)];
      const message = messages.join('\n\n');
      responseObject = formatError(this._extensionAway?.explain(message, timesAway) ?? message);
    } finally {
      context.setRunningTool(undefined);
    }
    for (const content of responseObject.content) {
      if (content.type === 'text')
        content.text = withoutCommand(content.text);
    }
    if (this._disconnected || responseObject.isClose) {
      delete responseObject.isClose;
      await this.dispose();
    }
    return responseObject;
  }
}
