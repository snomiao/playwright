// Copyright (c) 2026 rechrome contributors.
// SPDX-License-Identifier: Apache-2.0

import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// A program with this name that does nothing: the lock of a running Chrome names a process, and rech looks at its name.
export function startIdleProgram(name: string): { pid: number, stop(): void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'idle-program-'));
  symlinkSync(process.execPath, path.join(dir, name));
  const program = Bun.spawn([path.join(dir, name), '-e', 'setInterval(() => {}, 60_000)'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  return {
    pid: program.pid,
    stop: () => {
      program.kill();
      rmSync(dir, { recursive: true });
    },
  };
}
