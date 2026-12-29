/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// Whether a tab that a page opens comes from the client or from the user's click (rechrome #184).
import { afterEach, expect, setSystemTime, test } from 'bun:test';

afterEach(() => { setSystemTime(); });

async function connect() {
  const event = { addListener() {}, removeListener() {} };
  let answer = () => {};
  (globalThis as any).chrome = {
    debugger: { onEvent: event, onDetach: event, sendCommand: () => new Promise<object>(resolve => { answer = () => resolve({}); }) },
    runtime: { getURL: (page: string) => `chrome-extension://test/${page}` },
    tabs: { get: async (id: number) => ({ id, url: 'https://example.com/' }), onCreated: event, onRemoved: event, onUpdated: event },
  };
  const { RelayConnection } = await import('../../packages/extension/src/relayConnection');
  const ws: any = { send() {}, close() {}, readyState: 1 };
  const connection = new RelayConnection(ws, 2);
  let id = 0;
  return {
    connection,
    // Sends the command and leaves it running.
    start: async (method: string) => {
      ws.onmessage({ data: JSON.stringify({ id: ++id, method: 'chrome.debugger.sendCommand', params: [{ tabId: 1 }, method, {}] }) });
      await Bun.sleep(5);
    },
    finish: async () => { answer(); await Bun.sleep(5); },
    later: (ms: number) => setSystemTime(new Date(Date.now() + ms)),
    end: () => connection.close('done'),
  };
}

for (const method of ['Runtime.evaluate', 'Runtime.callFunctionOn']) {
  test(`${method} that never ends does not make the user's later clicks the client's`, async () => {
    const { connection, start, finish, later, end } = await connect();
    expect(connection.isActing).toBe(false);
    await start(method);
    expect(connection.isActing).toBe(true);
    later(7_000);
    expect(connection.isActing).toBe(false);
    // The user leaves the page, which ends it.
    await finish();
    expect(connection.isActing).toBe(false);
    end();
  });
}

test('a click or a navigation counts for as long as it takes, and a moment longer', async () => {
  const { connection, start, finish, later, end } = await connect();
  await start('Input.dispatchMouseEvent');
  later(20_000);
  expect(connection.isActing).toBe(true);
  await finish();
  expect(connection.isActing).toBe(true);
  later(7_000);
  expect(connection.isActing).toBe(false);
  end();
});
