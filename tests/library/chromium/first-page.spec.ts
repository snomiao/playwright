/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// A tab whose first page comes just as the session begins: now and then, Chrome doesn't say so.
import { wsServer as WebSocketServer, ws as WebSocket } from 'playwright-core/lib/utilsBundle';
import { contextTest as test, expect } from '../../config/browserTest';
import type { AddressInfo } from 'net';

for (const [when, answersAfter] of [['before', 0], ['after', 500]] as const) {
  test(`should know the first page of a popup that Chrome never tells of, ${when} it has loaded`, async ({ browserType, launchOptions, server }) => {
    const port = 10125 + test.info().parallelIndex * 4;
    const host = await browserType.launch({ ...launchOptions, args: ['--remote-debugging-port=' + port] });
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    // Between the two, it loses what Chrome lost.
    const between = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    let popup: string | undefined;
    let firstTree: number | undefined;
    let lost = 0;
    let answered = () => {};
    const isAnswered = new Promise<void>(resolve => answered = resolve);
    // It comes only once the session has asked where the tab is.
    server.setRoute('/first.html', (req, res) => isAnswered.then(() => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<title>Woof-Woof</title><iframe src="/title.html"></iframe>');
    }));
    between.on('connection', client => {
      const chrome = new WebSocket(webSocketDebuggerUrl);
      const waiting: string[] = [];
      chrome.on('open', () => waiting.splice(0).forEach(message => chrome.send(message)));
      client.on('message', data => {
        const { id, method, sessionId } = JSON.parse(String(data));
        if (method === 'Page.getFrameTree' && sessionId === popup)
          firstTree ??= id;
        if (chrome.readyState === WebSocket.OPEN)
          chrome.send(String(data));
        else
          waiting.push(String(data));
      });
      chrome.on('message', data => {
        const message = JSON.parse(String(data));
        const { method, params, sessionId } = message;
        if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'page' && params.targetInfo.openerId)
          popup = params.sessionId;
        if (sessionId && sessionId === popup && method === 'Page.frameNavigated' && !params.frame.parentId && ++lost)
          return;
        const isFirstTree = message.id && message.id === firstTree;
        if (isFirstTree)
          message.result.frameTree.frame.url = '';
        const isNextTree = !isFirstTree && sessionId === popup && message.result?.frameTree;
        setTimeout(() => client.send(JSON.stringify(message)), isNextTree ? answersAfter : 0);
        if (isFirstTree)
          answered();
      });
      client.on('close', () => chrome.close());
    });
    await new Promise<void>(resolve => between.address() ? resolve() : between.on('listening', resolve));
    const browser = await browserType.connectOverCDP(`ws://127.0.0.1:${(between.address() as AddressInfo).port}`);
    const page = await browser.contexts()[0].newPage();
    await page.goto(server.EMPTY_PAGE);
    const [opened] = await Promise.all([
      page.waitForEvent('popup'),
      page.evaluate(url => void window.open(url), server.CROSS_PROCESS_PREFIX + '/first.html'),
    ]);
    await opened.waitForLoadState();
    expect(lost).toBe(1);
    expect(opened.url()).toBe(server.CROSS_PROCESS_PREFIX + '/first.html');
    await expect.poll(() => opened.frames().map(frame => frame.url())).toEqual([opened.url(), server.CROSS_PROCESS_PREFIX + '/title.html']);
    expect(await opened.frames()[1].title()).toBe('Woof-Woof');
    expect(await opened.title()).toBe('Woof-Woof');
    await browser.close();
    await host.close();
    between.close();
  });
}
