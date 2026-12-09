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


import { test, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  launchOutsideJob, parseCreateResult, quoteWindowsArg, shouldLaunchOutsideJob, windowsCommandLine,
} from '../../packages/playwright-core/src/tools/mcp/windowsLaunch';

test('only Windows with the opt-in launches outside the job', () => {
  expect(shouldLaunchOutsideJob({ PLAYWRIGHT_MCP_LAUNCH_OUTSIDE_JOB: '1' }, 'win32')).toBe(true);
  expect(shouldLaunchOutsideJob({}, 'win32')).toBe(false);
  expect(shouldLaunchOutsideJob({ PLAYWRIGHT_MCP_LAUNCH_OUTSIDE_JOB: '0' }, 'win32')).toBe(false);
  expect(shouldLaunchOutsideJob({ PLAYWRIGHT_MCP_LAUNCH_OUTSIDE_JOB: '1' }, 'darwin')).toBe(false);
});

test('arguments are quoted the way Windows parses them back', () => {
  expect(quoteWindowsArg('--profile-directory=Default')).toBe('--profile-directory=Default');
  expect(quoteWindowsArg('')).toBe('""');
  expect(quoteWindowsArg('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')).toBe('"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"');
  expect(quoteWindowsArg('--user-data-dir=C:\\Users\\a b\\User Data\\')).toBe('"--user-data-dir=C:\\Users\\a b\\User Data\\\\"');
  expect(quoteWindowsArg('say "hi"')).toBe('"say \\"hi\\""');
  expect(windowsCommandLine('C:\\x y\\b.exe', ['--a', 'c d'])).toBe('"C:\\x y\\b.exe" --a "c d"');
});

test('only a successful Win32_Process.Create yields a process ID', () => {
  expect(parseCreateResult('0 1234\r\n')).toBe(1234);
  expect(parseCreateResult('9 0')).toBeUndefined();
  expect(parseCreateResult('')).toBeUndefined();
  expect(parseCreateResult('Invoke-CimMethod : Access denied')).toBeUndefined();
});

test.skipIf(process.platform !== 'win32')('a WMI launch keeps every argument and is not our child', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pw-launch-'));
  try {
    const out = join(dir, 'argv.json');
    const args = ['--user-data-dir=C:\\Users\\a b\\User Data\\', 'say "hi"', 'chrome-extension://x/connect.html?a=1&b=%22'];
    const script = `require('fs').writeFileSync(process.argv[1], JSON.stringify({ argv: process.argv.slice(2), ppid: process.ppid }))`;
    const node = Bun.which('node');
    expect(node).toBeTruthy();
    const pid = await launchOutsideJob(node!, ['-e', script, out, ...args]);
    expect(pid).toBeGreaterThan(0);
    for (let i = 0; i < 100 && !existsSync(out); i++)
      await new Promise(r => setTimeout(r, 100));
    const result = JSON.parse(readFileSync(out, 'utf8'));
    expect(result.argv).toEqual(args);
    const parent = execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${result.ppid}).ProcessName`], { encoding: 'utf8' }).trim();
    expect(parent).toBe('WmiPrvSE');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
