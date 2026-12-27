/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// The offscreen page. An extension can only have one, and it is there for two things:
//
// - It keeps the extension's process out of the background priority. A process with nothing but a worker in it gets the lowest
//   one (4 in place of 20 on macOS). On a busy computer the worker then doesn't answer for so long that Chrome stops it, and every
//   session in the profile loses its connection. An offscreen page counts as something to see, and it runs in the same process.
// - It makes the extension's token when there is none (ui/offscreen.ts): that is in localStorage, which a worker doesn't have.

import { debugLog } from './relayConnection';

let asked: Promise<void> | undefined;
// One after the other: Chrome refuses a second page, and one that is just closing would still pass for there.
let last: Promise<unknown> = Promise.resolve();

function inTurn<T>(task: () => Promise<T>): Promise<T> {
  const result = last.then(task);
  last = result.catch(() => {});
  return result;
}

/** Returns once the page has loaded, and so has run its script. False when it was there already. */
async function open(reason: 'WORKERS' | 'LOCAL_STORAGE', justification: string): Promise<boolean> {
  if (await chrome.offscreen.hasDocument())
    return false;
  await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: [reason as chrome.offscreen.Reason], justification });
  return true;
}

/** To be called whenever somebody depends on the worker. The page outlives it. */
export function keepPriority(): Promise<void> {
  return asked ??= inTurn(async () => {
    await open('WORKERS', 'Keeps the connection to the rech daemon while the computer is busy.');
  }).catch(error => {
    // It works without, too.
    debugLog('Error keeping the priority:', error);
    asked = undefined;
  });
}

/** Has the page make the extension's token, if there is none. The page doesn't stay for that: it would keep the process running. */
export function ensureToken(): Promise<void> {
  return inTurn(async () => {
    if (await open('LOCAL_STORAGE', 'Makes the token with which programs on this computer connect.') && !asked)
      await chrome.offscreen.closeDocument();
  }).catch(error => {
    // The connect page and the status page make one, too.
    debugLog('Error making the token:', error);
  });
}
