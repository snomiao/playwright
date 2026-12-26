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

import debug from 'debug';
import { withoutCommand } from './ariaRefs';
import { Context } from './context';
import { ExtensionAway } from './extensionAway';
import { Response } from './response';
import { SessionLog } from './sessionLog';
import type { ContextConfig, DownloadedFile } from './context';
import type * as playwright from '../../..';
import type { Tool } from './tool';
import type * as mcpServer from '../utils/mcp/server';
import type { ClientInfo, ServerBackend } from '../utils/mcp/server';
import type { ExtensionSession } from '../mcp/cdpRelay';
import type { Hold } from './extensionAway';

export class BrowserBackend implements ServerBackend {
  private _tools: Tool[];
  private _context: Context | undefined;
  private _sessionLog: SessionLog | undefined;
  private _config: ContextConfig;
  private _disconnected = false;
  // rechrome: for a session that outlives a reload of the extension.
  private _extensionAway: ExtensionAway | undefined;
  readonly browserContext: playwright.BrowserContext;

  constructor(config: ContextConfig, browserContext: playwright.BrowserContext, tools: Tool[], private readonly _extensionSession?: ExtensionSession) {
    this._config = config;
    this._tools = tools;
    this.browserContext = browserContext;
    const markDisconnected = () => { this._disconnected = true; };
    this.browserContext.once('close', markDisconnected);
    this.browserContext.browser()?.once('disconnected', markDisconnected);
  }

  async initialize(clientInfo: ClientInfo): Promise<void> {
    this._sessionLog = this._config.saveSession ? await SessionLog.create(this._config, clientInfo.cwd) : undefined;
    this._context = new Context(this.browserContext, {
      config: this._config,
      sessionLog: this._sessionLog,
      cwd: clientInfo.cwd,
    });
    if (this._extensionSession)
      this._extensionAway = new ExtensionAway(this._context, this._extensionSession);
  }

  async dispose() {
    await this._context?.dispose().catch(e => debug('pw:tools:error')(e));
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

  async callTool(name: string, rawArguments: mcpServer.CallToolRequest['params']['arguments'] & { _meta?: Record<string, any> } = {}, signal?: AbortSignal): Promise<mcpServer.CallToolResult & { isClose?: boolean, downloaded?: DownloadedFile[] }> {
    const json = !!rawArguments._meta?.json;
    const formatError = (message: string): mcpServer.CallToolResult => ({
      content: [{ type: 'text' as const, text: json ? JSON.stringify({ isError: true, error: message }, null, 2) : `### Error\n${message}` }],
      isError: true,
    });
    const tool = this._tools.find(tool => tool.schema.name === name)!;
    if (!tool)
      return formatError(`Tool "${name}" not found`);
    // eslint-disable-next-line no-restricted-syntax
    const parsedArguments = tool.schema.inputSchema.parse(rawArguments) as any;
    const cwd = rawArguments._meta?.cwd;
    const raw = !!rawArguments._meta?.raw;
    const context = this._context!;
    const { handsOver, aside } = rawArguments._meta ?? {};
    const refusal = await this._extensionAway?.beforeCommand(signal, !!aside);
    if (refusal)
      return formatError(refusal);
    const timesAway = this._extensionAway?.count ?? 0;
    const response = new Response(context, name, parsedArguments, { relativeTo: cwd, raw, json, handsOver, aside });
    // rechrome: a promise that an earlier script didn't wait for, or a route handler that it set. Not a failure of this command.
    const keepFailures = () => {
      for (const reason of context.drainPendingUnhandledRejections().slice(-5))
        context.addFailure(`Something that an earlier script left behind has failed: ${formatRejectionReason(reason)}`);
    };
    keepFailures();
    context.setRunningTool(name);
    let responseObject: mcpServer.CallToolResult & { isClose?: boolean, downloaded?: DownloadedFile[] };
    try {
      await tool.handle(context, parsedArguments, response, signal);
      if (name !== 'browser_run_code_unsafe')
        keepFailures();
      for (const reason of context.drainPendingUnhandledRejections())
        response.addError(formatRejectionReason(reason));
      responseObject = await response.serialize();
      this._sessionLog?.logResponse(name, parsedArguments, responseObject);
    } catch (error: any) {
      const messages = [String(error), ...context.drainPendingUnhandledRejections().map(formatRejectionReason)];
      const message = messages.join('\n\n');
      responseObject = formatError(this._extensionAway?.explain(message, timesAway) ?? message);
    } finally {
      context.setRunningTool(undefined);
    }
    if (this._disconnected)
      responseObject.isClose = true;
    for (const content of responseObject.content) {
      if (content.type === 'text')
        content.text = withoutCommand(content.text);
    }
    return responseObject;
  }
}

function formatRejectionReason(reason: unknown): string {
  if (reason instanceof Error)
    return reason.stack ?? reason.message;
  return String(reason);
}
