/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// The status page has the token, and the button that gives it to `rech setup`. When somebody opens it in a tab that a client
// drives, the client can only go to another page, or close it.

import { test, expect, extensionId, connectAndNavigate } from './extension-fixtures';

const REFUSED = /This is the extension's own page\. Only a person can use it\./;

for (const path of ['status.html', 'status.html?setup=1', '%73tatus.html']) {
  test(`a client can't read or use ${path} in its own tab`, async ({ startExtensionClient, server }) => {
    server.setContent('/web', '<title>Web</title><button>Press me</button>', 'text/html');
    const { browserContext, client } = await startExtensionClient();
    await connectAndNavigate(browserContext, client, server.PREFIX + '/web');
    const call = async (name: string, args = {}) => JSON.stringify(await client.callTool({ name, arguments: args }));
    expect(await call('browser_snapshot')).toContain('Press me');

    const page = browserContext.pages().find(page => page.url().endsWith('/web'))!;
    await page.goto(`chrome-extension://${extensionId}/${path}`);
    await expect(page.getByRole('button').first()).toBeVisible();
    const token = (await page.evaluate(() => localStorage.getItem('auth-token')))!;
    expect(token).toMatch(/^[\w-]{43}$/);
    await page.evaluate(() => {
      (window as any).events = [];
      for (const type of ['keydown', 'mousedown', 'mousemove'])
        addEventListener(type, () => (window as any).events.push(type), true);
    });
    for (const [name, args] of [
      ['browser_snapshot'], ['browser_take_screenshot'], ['browser_press_key', { key: 'Tab' }], ['browser_evaluate', { function: '() => localStorage.getItem("auth-token")' }],
    ] as [string, object?][]) {
      const answer = await call(name, args);
      expect(answer, name).toMatch(REFUSED);
      expect(answer).not.toContain(token);
      expect(answer).not.toContain('"image"');
    }
    expect(await page.evaluate(() => (window as any).events)).toEqual([]);

    expect(await call('browser_navigate', { url: server.PREFIX + '/web' })).toContain('Web');
    expect(await call('browser_snapshot')).toContain('Press me');
  });
}
