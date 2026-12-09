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

// Launching the user's browser from a process that a supervisor keeps in a Windows Job Object
// (oxmgr >= 0.6 uses KILL_ON_JOB_CLOSE) makes the browser part of that job: restarting the
// supervised daemon would close the user's browser. A process created through WMI's
// Win32_Process.Create is parented under the WMI service, outside the job, in the caller's
// session. The relay opts in with PLAYWRIGHT_MCP_LAUNCH_OUTSIDE_JOB=1.

import { execFile } from 'child_process';
import path from 'path';

export function shouldLaunchOutsideJob(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && env.PLAYWRIGHT_MCP_LAUNCH_OUTSIDE_JOB === '1';
}

// Quote one argument the way CommandLineToArgvW / the MSVC runtime parse it back.
export function quoteWindowsArg(arg: string): string {
  if (arg && !/[\s"]/.test(arg))
    return arg;
  let result = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes++;
      continue;
    }
    if (ch === '"') {
      result += '\\'.repeat(backslashes * 2 + 1) + '"';
    } else {
      result += '\\'.repeat(backslashes) + ch;
    }
    backslashes = 0;
  }
  return result + '\\'.repeat(backslashes * 2) + '"';
}

export function windowsCommandLine(executable: string, args: string[]): string {
  return [executable, ...args].map(quoteWindowsArg).join(' ');
}

// The command line goes through the environment, never the PowerShell argv or script text,
// so a connect URL never appears in another process's command line.
const script = `$ErrorActionPreference='Stop'
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:PLAYWRIGHT_MCP_LAUNCH_COMMAND_LINE }
"$($r.ReturnValue) $($r.ProcessId)"`;

export function parseCreateResult(stdout: string): number | undefined {
  const match = /^(\d+) (\d+)$/.exec(stdout.trim());
  if (!match || match[1] !== '0')
    return undefined;
  return Number(match[2]);
}

// Resolves with the new process ID, or undefined when WMI could not create it (the caller
// then falls back to a plain spawn: a browser in the job beats no browser).
export function launchOutsideJob(executable: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<number | undefined> {
  const systemRoot = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
  const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise(resolve => {
    const child = execFile(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'], {
      windowsHide: true,
      timeout: 15_000,
      env: { ...env, SystemRoot: systemRoot, PLAYWRIGHT_MCP_LAUNCH_COMMAND_LINE: windowsCommandLine(executable, args) },
    }, (error, stdout) => resolve(error ? undefined : parseCreateResult(String(stdout))));
    child.stdin?.end(script);
  });
}
