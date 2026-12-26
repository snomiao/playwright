/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// Where a session's tab can go back to. How it goes there is tested in tests/library/chromium/going-back.spec.ts.
import { expect, test } from 'bun:test';
import { BrowserModel } from '../../packages/playwright-core/src/tools/mcp/browserModel';

test('the page of the extension that the tab comes from is not in its history', async () => {
  const ours = 'chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm';
  const historyOf = async (currentIndex: number, ...urls: string[]) => {
    const model = new BrowserModel(async (_, [, method]) => method === 'Page.getNavigationHistory' ? { currentIndex, entries: urls.map((url, id) => ({ id, url })) } : {});
    model.onTabCreated({ id: 1 } as any);
    await model.enableAutoAttach();
    const history = await model.sendCommand('pw-tab-1', 'Page.getNavigationHistory', undefined);
    return [history.currentIndex, ...history.entries.map(({ id }: { id: number }) => id)];
  };
  expect(await historyOf(1, `${ours}/session.html?opened=1`, 'https://a.test/')).toEqual([0, 1]);
  expect(await historyOf(2, `${ours}/connect.html?mcpRelayUrl=x`, 'about:blank', 'https://a.test/', 'https://b.test/')).toEqual([1, 1, 2, 3]);
  // A tab of the user's may have any page there, and the tab may be at that page of the extension.
  expect(await historyOf(1, 'https://a.test/', `${ours}/status.html`, 'https://b.test/')).toEqual([1, 0, 1, 2]);
  expect(await historyOf(1, 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/', 'https://a.test/')).toEqual([1, 0, 1]);
  expect(await historyOf(0, `${ours}/session.html?opened=1`, 'https://a.test/')).toEqual([0, 0, 1]);
});
