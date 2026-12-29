/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// Commands for the whole browser, which Playwright sends without a session: a tab has to take them.
import { expect, test } from 'bun:test';

import { ExtensionProtocolV1 } from '../../packages/playwright-core/src/tools/mcp/cdpRelayV1';
import { ExtensionProtocolV2 } from '../../packages/playwright-core/src/tools/mcp/cdpRelayV2';

async function start({ tabs = 1 } = {}) {
  const sent: any[] = [];
  const relay = new ExtensionProtocolV2(async (method: string, params: any) => {
    if (method !== 'chrome.debugger.sendCommand')
      return {};
    if (params[1] === 'Target.getTargetInfo')
      return { targetInfo: { targetId: `T${params[0].tabId}` } };
    sent.push(params);
    return { by: params[0].tabId };
  });
  relay.connectOverCDP(() => {});
  for (let id = 1; id <= tabs; id++)
    relay.handleExtensionEvent('chrome.tabs.onCreated', [{ id }]);
  relay.handleExtensionEvent('extension.initialized', []);
  await relay.handleCDPCommand('Target.setAutoAttach', {}, undefined);
  return { relay, sent };
}

for (const method of ['Storage.getCookies', 'Storage.setCookies', 'Browser.grantPermissions', 'Browser.resetPermissions']) {
  test(`${method} goes through a tab`, async () => {
    const { relay, sent } = await start();
    const params = { some: 'thing' };
    expect(await relay.handleCDPCommand(method, params, undefined)).toEqual({ result: { by: 1 } });
    expect(sent).toEqual([[{ tabId: 1, sessionId: undefined }, method, params]]);
    // One for a tab is passed on as it is.
    expect(await relay.handleCDPCommand(method, params, 'pw-tab-1')).toBeUndefined();

    const empty = await start({ tabs: 0 });
    await expect(empty.relay.handleCDPCommand(method, params, undefined)).rejects.toThrow('no tab is attached yet');
  });
}

test('clearCookies() doesn\'t delete all cookies of the user\'s profile', async () => {
  const { relay, sent } = await start();
  await expect(relay.handleCDPCommand('Storage.clearCookies', {}, undefined)).rejects.toThrow('sign the user out everywhere');
  expect(sent).toEqual([]);
});

test('nor over the first protocol', async () => {
  const relay = new ExtensionProtocolV1(async () => ({}));
  await expect(relay.handleCDPCommand('Storage.clearCookies', {}, undefined)).rejects.toThrow('sign the user out everywhere');
  expect(await relay.handleCDPCommand('Storage.getCookies', {}, undefined)).toBeUndefined();
});
