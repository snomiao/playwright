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

import fs from 'fs';
import net from 'net';
import path from 'path';

import { decorateServer } from '@utils/network';
import { makeSocketPath } from '@utils/fileUtils';
import { gracefullyProcessExitDoNotHang } from '@utils/processLauncher';

import { BrowserBackend } from '../backend/browserBackend';
import { ownFiles } from '../backend/response';
import { browserTools } from '../backend/tools';
import { parseCommand } from './command';
import { commands } from './commands';

import { SocketConnection } from '../utils/socketConnection';
import type * as playwright from '../../..';
import type { IdleTimer } from '../backend/idleTimer';
import type { SessionConfig, ClientInfo } from '../cli-client/registry';
import type { CallToolRequest, CallToolResult } from '../backend/tool';
import type { ContextConfig } from '../backend/context';
import type { BrowserInfo } from '../../serverRegistry';
import type { ClientInfo as McpClientInfo } from '../utils/mcp/server';
import type { ExtensionSession, SessionEnd } from '../mcp/cdpRelay';

async function socketExists(socketPath: string): Promise<boolean> {
  try {
    const stat = await fs.promises.stat(socketPath);
    if (stat?.isSocket())
      return true;
  } catch (e) {
  }
  return false;
}

function isSameSocket(a: fs.Stats, b: fs.Stats): boolean {
  return b.isSocket() && a.dev === b.dev && a.ino === b.ino;
}

function monitorSocketPath(socketPath: string, socketStat: fs.Stats, onGone: () => void) {
  async function checkSocketPath() {
    const currentStat = await fs.promises.stat(socketPath).catch(() => undefined);
    if (!currentStat || !isSameSocket(socketStat, currentStat)) {
      onGone();
      return;
    }
    scheduleSocketCheck();
  }

  function scheduleSocketCheck() {
    const timer = setTimeout(() => void checkSocketPath(), 1000);
    timer.unref();
  }

  scheduleSocketCheck();
}

export async function startCliDaemonServer(
  sessionName: string,
  browserContext: playwright.BrowserContext,
  browserInfo: BrowserInfo,
  contextConfig: ContextConfig,
  clientInfo: ClientInfo,
  mcpClientInfo: McpClientInfo,
  options: {
    ownership?: 'attached' | 'own',
    persistent?: boolean,
    idleTimer?: IdleTimer,
    extension?: boolean,
    extensionSession?: ExtensionSession,
  }
): Promise<string> {
  const sessionConfig = createSessionConfig(clientInfo, sessionName, browserInfo, options);
  const { socketPath } = sessionConfig;

  // Clean up existing socket file on Unix
  if (process.platform !== 'win32' && await socketExists(socketPath)) {
    try {
      await fs.promises.unlink(socketPath);
    } catch (error) {
      throw error;
    }
  }

  const backend = new BrowserBackend(contextConfig, browserContext, browserTools, { idleTimer: options.idleTimer, extensionSession: options.extensionSession });
  await backend.initialize(mcpClientInfo);

  if (browserContext.isClosed())
    throw new Error('Browser context was closed before the daemon could start');

  // rechrome: connections that asked to hear why this session ends (method `watch`). One that
  // closes without that word means this process was killed.
  const watchers = new Set<SocketConnection>();
  const tellWatchers = async (end: SessionEnd) => {
    const told = [...watchers].map(watcher => watcher.send({ method: 'ended', params: end }).catch(() => {}));
    watchers.clear();
    await Promise.all(told);
  };

  // They also hear when the extension is away, and when the session goes on.
  if (options.extensionSession) {
    options.extensionSession.onchange = isAway => {
      for (const watcher of watchers)
        void watcher.send({ method: isAway ? 'away' : 'back', params: {} }).catch(() => {});
    };
  }

  // rechrome: what rech's daemon wants the next one to have. We don't get the key.
  let sealed: string | undefined;

  const server = net.createServer(socket => {
    const connection = new SocketConnection(socket);
    const abortController = new AbortController();
    connection.onclose = () => {
      watchers.delete(connection);
      abortController.abort();
    };
    connection.onmessage = async message => {
      const { id, method, params } = message;
      try {
        if (method === 'stop') {
          if (params?.closeTabs) {
            if (!options.extension)
              throw new Error(`--close-tabs works only for a session attached with --extension.`);
            await Promise.all(browserContext.pages().map(page => page.close()));
          }
          await exit({ cause: 'command', detail: 'closed by command' }, async () => connection.send({ id, result: 'ok' }).catch(() => {}));
        } else if (method === 'run') {
          const { toolName, toolParams } = parseCliCommand(params.args);
          toolParams._meta = { cwd: params.cwd, raw: params.raw || params.json, json: !!params.json, commandName: params.args._[0], handsOver: params.handsOver, aside: params.aside, wake: params.wake };
          // rechrome: rech's own scripts wait for nothing. As an option in `args`, a session from before it would refuse them.
          if (params.wait)
            toolParams.wait = params.wait;
          const response = await backend.callTool(toolName, toolParams, abortController.signal);
          // rechrome: whoever asked has given up waiting. The next one gets the files.
          if (abortController.signal.aborted)
            backend.keepDownloaded(response.downloaded);
          await connection.send({ id, result: formatResult(response) });
        } else if (method === 'wrote') {
          // rechrome: which of these files are from this session alone?
          await connection.send({ id, result: params.files.filter((file: string) => ownFiles.has(file)) });
        } else if (method === 'takeDownloaded') {
          // rechrome: before it closes the session.
          await connection.send({ id, result: backend.takeDownloaded() });
        } else if (method === 'keepSealed') {
          sealed = params.sealed ?? sealed;
          await connection.send({ id, result: { sealed } });
        } else if (method === 'watch') {
          watchers.add(connection);
          const { info, comesBack } = options.extensionSession ?? {};
          await connection.send({ id, result: { pid: process.pid, extension: info, keepsSealed: true, comesBack } });
        } else if (method === 'holdForReload') {
          await connection.send({ id, result: await backend.holdForReload(params.ms, params.evenIfLost) });
        } else if (method === 'release') {
          backend.release();
          await connection.send({ id, result: 'ok' });
        } else if (method === 'focus') {
          const bringToFront = () => backend.bringToFront(params?.index);
          await connection.send({ id, result: await (options.extensionSession?.inFront(bringToFront) ?? bringToFront()) });
        } else if (method === 'endTabs' && options.extensionSession) {
          await connection.send({ id, result: await options.extensionSession.endTabs(params) });
        } else {
          throw new Error(`Unknown method: ${method}`);
        }
      } catch (e) {
        const error = process.env.PWDEBUGIMPL ? (e as Error).stack || (e as Error).message : (e as Error).message;
        connection.send({ id, error }).catch(() => {});
      }
    };
  });

  decorateServer(server);

  // A stop request, the browser closing and the socket going away all end the daemon, and
  // exiting itself closes the browser and removes the socket. Exit only once: closing the
  // browser again while it is closing force-kills it.
  let exiting = false;
  let socketStat: fs.Stats | undefined;
  async function exit(end: SessionEnd, onExit?: () => Promise<void>) {
    if (exiting) {
      // rechrome: whoever asks for it meanwhile still gets an answer.
      await onExit?.();
      return;
    }
    exiting = true;
    await tellWatchers(end);
    // rechrome: a newer session of this name may have its own there by now. Without them, that one would end too.
    const currentStat = socketStat && await fs.promises.stat(socketPath).catch(() => undefined);
    if (!currentStat || isSameSocket(socketStat!, currentStat))
      await deleteSessionFile(clientInfo, sessionConfig);
    gracefullyProcessExitDoNotHang(0, onExit);
  }
  browserContext.on('close', () => void exit(options.extensionSession?.end ?? { cause: 'relay-lost', detail: 'the browser was closed' }));

  await new Promise<void>((resolve, reject) => {
    server.on('error', reject);
    server.listen(socketPath, () => resolve());
  });

  await saveSessionFile(clientInfo, sessionConfig);
  options.idleTimer?.poke();
  if (process.platform !== 'win32') {
    socketStat = await fs.promises.stat(socketPath);
    monitorSocketPath(socketPath, socketStat, () => void exit({ cause: 'relay-lost', detail: 'its socket is gone, so no command can reach it any more' }));
  }
  return socketPath;
}

async function saveSessionFile(clientInfo: ClientInfo, sessionConfig: SessionConfig) {
  await fs.promises.mkdir(clientInfo.daemonProfilesDir, { recursive: true });
  const sessionFile = path.join(clientInfo.daemonProfilesDir, `${sessionConfig.name}.session`);
  await fs.promises.writeFile(sessionFile, JSON.stringify(sessionConfig, null, 2));
}

async function deleteSessionFile(clientInfo: ClientInfo, sessionConfig: SessionConfig) {
  await fs.promises.unlink(sessionConfig.socketPath).catch(() => {});
  if (!sessionConfig.cli.persistent) {
    const sessionFile = path.join(clientInfo.daemonProfilesDir, `${sessionConfig.name}.session`);
    await fs.promises.rm(sessionFile).catch(() => {});
  }
}

function formatResult(result: CallToolResult) {
  const isError = result.isError;
  const text = result.content[0].type === 'text' ? result.content[0].text : undefined;
  return { isError, text, downloaded: result.downloaded };
}

function parseCliCommand(args: Record<string, string> & { _: string[] }): { toolName: string, toolParams: NonNullable<CallToolRequest['params']['arguments']> } {
  const command = commands[args._[0]];
  if (!command)
    throw new Error('Command is required');
  return parseCommand(command, args);
}

function daemonSocketPath(clientInfo: ClientInfo, sessionName: string): string {
  return makeSocketPath('cli', `${clientInfo.workspaceDirHash}-${sessionName}`);
}

function createSessionConfig(clientInfo: ClientInfo, sessionName: string, browserInfo: BrowserInfo, options: {
  ownership?: 'attached' | 'own',
  persistent?: boolean,
} = {}): SessionConfig {
  return {
    name: sessionName,
    version: clientInfo.version,
    timestamp: Date.now(),
    socketPath: daemonSocketPath(clientInfo, sessionName),
    workspaceDir: clientInfo.workspaceDir,
    attached: options.ownership === 'attached' ? true : undefined,
    cli: { persistent: options.persistent },
    browser: {
      browserName: browserInfo.browserName,
      launchOptions: browserInfo.launchOptions,
      userDataDir: browserInfo.userDataDir,
    },
  };
}
