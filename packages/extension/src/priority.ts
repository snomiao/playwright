/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// Keeps the extension's process out of the background priority. A process with nothing but a worker in it gets the lowest one
// (4 in place of 20 on macOS). On a busy computer the worker then doesn't answer for so long that Chrome stops it, and every
// session in the profile loses its connection. An offscreen page counts as something to see, and it runs in the same process.

import { debugLog } from './relayConnection';

let asked: Promise<void> | undefined;

/** To be called whenever somebody depends on the worker. The page outlives it, and there can only be one. */
export function keepPriority(): Promise<void> {
  return asked ??= (async () => {
    if (!await chrome.offscreen.hasDocument())
      await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['WORKERS' as chrome.offscreen.Reason], justification: 'Keeps the connection to the rech daemon while the computer is busy.' });
  })().catch(error => {
    // It works without, too.
    debugLog('Error keeping the priority:', error);
    asked = undefined;
  });
}
