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

import { spawn } from 'child_process';
import { randomUUID } from 'crypto';

import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { processExit } from '../../bootstrap';
import { libPath } from '../../package';
import { compareSemver, SocketConnection } from '../utils/socketConnection';
import { resolveSessionName } from './registry';

import type { SessionConfig, ClientInfo, SessionFile } from './registry';
import type { MinimistArgs } from './minimist';

export class Session {
  readonly name: string;
  readonly config: SessionConfig;
  private _sessionFile: SessionFile;

  constructor(sessionFile: SessionFile) {
    this.config = sessionFile.config;
    this.name = this.config.name;
    this._sessionFile = sessionFile;
  }

  isCompatible(clientInfo: ClientInfo): boolean {
    return compareSemver(clientInfo.version, this.config.version) >= 0;
  }

  async run(clientInfo: ClientInfo, args: MinimistArgs, options?: { raw?: boolean, json?: boolean }): Promise<{ text: string, isError?: boolean }> {
    if (!this.isCompatible(clientInfo))
      throw new Error(`Client is v${clientInfo.version}, session '${this.name}' is v${this.config.version}. Run\n\n  playwright-cli${this.name !== 'default' ? ` -s=${this.name}` : ''} open\n\nto restart the browser session.`);

    const { socket } = await this._connect();
    if (!socket)
      throw new Error(`Browser '${this.name}' is not open. Run\n\n  playwright-cli${this.name !== 'default' ? ` -s=${this.name}` : ''} open\n\nto start the browser session.`);
    // Keep the hint on this request. The daemon that 'open' starts outlives this caller.
    const wake = process.env.PLAYWRIGHT_CLI_WAKE === '1' ? { wake: true } : {};
    return await SocketConnectionClient.sendAndClose(socket, 'run', { args, cwd: process.cwd(), raw: options?.raw, json: options?.json, ...wake });
  }

  async stop(options: { closeTabs?: boolean } = {}): Promise<{ wasOpen: boolean }> {
    if (!await this.canConnect())
      return { wasOpen: false };
    await this._stopDaemon(options);
    return { wasOpen: true };
  }

  async deleteData(): Promise<{ existed: boolean, deletedUserDataDir: boolean }> {
    await this.stop();

    const browserToken = this.config.browser.launchOptions.channel ?? this.config.browser.browserName;
    const dataDirs = await fs.promises.readdir(this._sessionFile.daemonDir).catch(() => []);
    const matchingEntries = dataDirs.filter(file => file === `${this.name}.session` || file === `ud-${this.name}-${browserToken}`);
    if (matchingEntries.length === 0)
      return { existed: false, deletedUserDataDir: false };

    let deletedUserDataDir = false;
    for (const entry of matchingEntries) {
      const userDataDir = path.resolve(this._sessionFile.daemonDir, entry);
      for (let i = 0; i < 5; i++) {
        try {
          await fs.promises.rm(userDataDir, { recursive: true });
          if (entry.startsWith('ud-'))
            deletedUserDataDir = true;
          break;
        } catch (e: any) {
          if (e.code === 'ENOENT')
            break;
          await new Promise(resolve => setTimeout(resolve, 1000));
          if (i === 4)
            throw e;
        }
      }
    }
    return { existed: true, deletedUserDataDir };
  }

  private async _connect(): Promise<{ socket?: net.Socket, error?: Error }> {
    return await new Promise(resolve => {
      const socket = net.createConnection(this.config.socketPath, () => {
        resolve({ socket });
      });
      socket.on('error', error => {
        if (os.platform() !== 'win32')
          void fs.promises.unlink(this.config.socketPath).catch(() => {}).then(() => resolve({ error }));
        else
          resolve({ error });
      });
    });
  }

  async canConnect(): Promise<boolean> {
    const { socket } = await this._connect();
    if (socket) {
      socket.destroy();
      return true;
    }
    return false;
  }

  static async startDaemon(clientInfo: ClientInfo, cliArgs: MinimistArgs, mode: 'open' | 'attach'): Promise<{ pid: number | undefined, sessionName: string, endpoint: string | undefined, tookBack: number }> {
    await fs.promises.mkdir(clientInfo.daemonProfilesDir, { recursive: true });

    const cliPath = libPath('entry', 'cliDaemon.js');
    const sessionName = resolveSessionName(cliArgs.session as string);
    const errLog = path.join(clientInfo.daemonProfilesDir, sessionName + '-' + randomUUID() + '.err');
    const err = fs.openSync(errLog, 'wx', 0o600);

    const args = [
      cliPath,
      sessionName,
    ];
    if (cliArgs.headed)
      args.push('--headed');
    if (cliArgs.mobile)
      args.push('--mobile');
    if (cliArgs.device)
      args.push(`--device=${cliArgs.device}`);
    if (cliArgs.browser)
      args.push(`--browser=${cliArgs.browser}`);
    if (cliArgs.persistent)
      args.push('--persistent');
    if (cliArgs.profile)
      args.push(`--profile=${cliArgs.profile}`);
    if (cliArgs.config)
      args.push(`--config=${cliArgs.config}`);
    if (cliArgs['idle-timeout'] !== undefined)
      args.push(`--idle-timeout=${cliArgs['idle-timeout']}`);
    if (cliArgs.extension)
      args.push('--extension');
    if (cliArgs['profile-dir-name'])
      args.push(`--profile-dir-name=${cliArgs['profile-dir-name']}`);
    if (cliArgs['tab-group'] === false)
      args.push('--no-tab-group');
    if (cliArgs['session-color'])
      args.push(`--session-color=${cliArgs['session-color']}`);
    if (cliArgs.cdp)
      args.push(`--cdp=${cliArgs.cdp}`);
    else if (cliArgs.endpoint)
      args.push(`--endpoint=${cliArgs.endpoint}`);

    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: ['ignore', 'pipe', err],
      cwd: process.cwd(), // Will be used as root.
      windowsHide: true,
    });

    let signalled = false;
    // A termination signal to THIS client while the daemon is still starting up
    // (e.g. the server-side timeout kill, or a user Ctrl-C on a slow `open`) must
    // NOT cascade to the detached browser daemon. Killing the daemon here is what
    // made a slow/timed-out `open` leave the session "not open" for every later
    // command. Detach and exit the client instead; the daemon keeps running so a
    // retry / follow-up command still reaches the browser, and a genuinely dead
    // session is reaped by `list`/replaced on the next `open`.
    const onSignal = () => {
      signalled = true;
      child.unref();
      // eslint-disable-next-line no-restricted-syntax
      processExit(0);
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    let outLog = '';
    // rechrome: tabs a lost session of this name had left, which the new one drives again.
    let tookBack = 0;
    const rejectWithPid = (reject: (e: Error) => void, message: string) =>
      reject(Object.assign(new Error(`Daemon pid=${child.pid}: ${message}`), { daemonPid: child.pid }));
    await new Promise<void>((resolve, reject) => {
      child.stdout!.on('data', data => {
        outLog += data.toString();
        const successMatch = outLog.match(/^(?:Took back (\d+) tab.*\n)?Daemon listening on /m);
        if (successMatch) {
          tookBack = Number(successMatch[1] ?? 0);
          resolve();
        }
      });
      child.on('close', code => {
        if (!signalled) {
          const errLogContent = fs.readFileSync(errLog, 'utf-8');
          // rechrome: why it failed comes first. rech shows that line, and reads in it what to do about it.
          const error = outLog.match(/^### Error\n([\s\S]*)/m)?.[1].trim();
          rejectWithPid(reject, (error || `Daemon process exited with code ${code}` + (outLog ? '\n' + outLog : '')) + (errLogContent ? '\n' + errLogContent : ''));
        }
      });
    });

    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    child.stdout!.destroy();
    child.unref();

    return { pid: child.pid, sessionName, endpoint: cliArgs.endpoint as string | undefined, tookBack };
  }

  private async _stopDaemon(options: { closeTabs?: boolean }): Promise<void> {
    const { socket } = await this._connect();
    if (!socket)
      return;

    let error: Error | undefined;
    await SocketConnectionClient.sendAndClose(socket, 'stop', options).catch(e => error = e);
    if (error && !error?.message?.includes('Session closed'))
      throw error;
  }

  async deleteSessionConfig() {
    await fs.promises.rm(this._sessionFile.file).catch(() => {});
  }
}

class SocketConnectionClient {
  private _connection: SocketConnection;
  private _nextMessageId = 1;
  private _callbacks = new Map<number, { resolve: (o: any) => void, reject: (e: Error) => void, method: string, params: any }>();

  constructor(socket: net.Socket) {
    this._connection = new SocketConnection(socket);
    this._connection.onmessage = message => this._onMessage(message);
    this._connection.onclose = () => this._rejectCallbacks();
  }

  async send(method: string, params: any = {}): Promise<any> {
    const messageId = this._nextMessageId++;
    const message = {
      id: messageId,
      method,
      params,
    };
    const responsePromise = new Promise<any>((resolve, reject) => {
      this._callbacks.set(messageId, { resolve, reject, method, params });
    });
    const [result] = await Promise.all([responsePromise, this._connection.send(message)]);
    return result;
  }

  static async sendAndClose(socket: net.Socket, method: string, params: any = {}): Promise<any> {
    const connection = new SocketConnectionClient(socket);
    try {
      return await connection.send(method, params);
    } finally {
      connection.close();
    }
  }

  close() {
    this._connection.close();
  }

  private _onMessage(object: { id: number, error?: string, result: any }) {
    if (object.id && this._callbacks.has(object.id)) {
      const callback = this._callbacks.get(object.id)!;
      this._callbacks.delete(object.id);
      if (object.error)
        callback.reject(new Error(object.error));
      else
        callback.resolve(object.result);
    } else if (object.id) {
      throw new Error(`Unexpected message id: ${object.id}`);
    } else {
      throw new Error(`Unexpected message without id: ${JSON.stringify(object)}`);
    }
  }

  private _rejectCallbacks() {
    for (const callback of this._callbacks.values())
      callback.reject(new Error('Session closed'));
    this._callbacks.clear();
  }
}
