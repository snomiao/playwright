/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// Where a session's socket is. rechrome looks for it there, and reads the session's name from the file's.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';

import { makeSocketPath } from '../../packages/utils/fileUtils';

const NAMES = ['PWTEST_SOCKETS_DIR', 'PLAYWRIGHT_SOCKETS_DIR', 'XDG_RUNTIME_DIR'];
let before: (string | undefined)[];
let root: string;

function set(name: string, value: string | undefined) {
  if (value === undefined)
    delete process.env[name];
  else
    process.env[name] = value;
}

beforeEach(() => {
  root = mkdtempSync('/tmp/pws-'); // the address of a socket has to be short
  before = NAMES.map(name => process.env[name]);
  NAMES.forEach(name => set(name, undefined));
  process.env.XDG_RUNTIME_DIR = path.join(root, 'run');
});

afterEach(() => {
  NAMES.forEach((name, i) => set(name, before[i]));
  rmSync(root, { recursive: true, force: true });
});

test.skipIf(process.platform === 'win32')('both names of the folder for sockets work, and come before XDG_RUNTIME_DIR', () => {
  expect(makeSocketPath('cli', 'a')).toBe(path.join(root, 'run', 'playwright', 'cli', 'a.sock'));
  process.env.PLAYWRIGHT_SOCKETS_DIR = path.join(root, 'old');
  expect(makeSocketPath('cli', 'a')).toBe(path.join(root, 'old', 'cli', 'a.sock'));
  process.env.PWTEST_SOCKETS_DIR = path.join(root, 'new');
  expect(makeSocketPath('cli', 'a')).toBe(path.join(root, 'new', 'cli', 'a.sock'));
});

test.skipIf(process.platform === 'win32')('sessions with different names have different sockets', () => {
  process.env.PWTEST_SOCKETS_DIR = root;
  const file = (name: string) => path.basename(makeSocketPath('cli', name));
  expect(file('0123abcd-iso_cafe')).toBe('0123abcd-iso_cafe.sock');
  expect(new Set(['a_b', 'a-b', 'a.b', 'あ', 'い'].map(file)).size).toBe(5);
  expect(file('a/../b c')).toBe('a-..-b-c.sock');
  expect(file('n'.repeat(120))).toMatch(/^[0-9a-f]{16}\.sock$/);
});
