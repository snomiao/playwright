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

import fs from 'fs';

import { test, expect } from './cli-fixtures';

test('run-code inline', async ({ cli, server }) => {
  server.setContent('/', `
    <button onclick="document.title = 'clicked'">Submit</button>
  `, 'text/html');
  await cli('open', server.PREFIX);
  const { output } = await cli('run-code', 'async (page) => { await page.getByRole("button", { name: "Submit" }).click(); return await page.title(); }');
  expect(output).toContain('clicked');
});

test('run-code from file', async ({ cli, server }) => {
  server.setContent('/', `
    <button onclick="document.title = 'from-file'">Submit</button>
  `, 'text/html');
  await cli('open', server.PREFIX);

  const code = 'async (page) => { await page.getByRole("button", { name: "Submit" }).click(); return await page.title(); }';
  await fs.promises.writeFile(test.info().outputPath('script.js'), code);

  const { output } = await cli('run-code', '--filename=script.js');
  expect(output).toContain('from-file');
});

test('run-code from file with template literals', async ({ cli, server }) => {
  server.setContent('/', `
    <button onclick="document.title = 'templated'">Submit</button>
  `, 'text/html');
  await cli('open', server.PREFIX);

  const code = [
    'async (page) => {',
    '  await page.getByRole("button", { name: "Submit" }).click();',
    '  const title = await page.title();',
    '  return `result: ${title}`;',
    '}',
  ].join('\n');
  await fs.promises.writeFile(test.info().outputPath('template-script.js'), code);

  const { output } = await cli('run-code', '--filename=template-script.js');
  expect(output).toContain('result: templated');
});

// rechrome
test('a script that throws exits with 1', async ({ cli, server }) => {
  await cli('open', server.HELLO_WORLD);
  for (const command of [['run-code', 'async page => { throw new Error("boom"); }'], ['eval', '() => { throw new Error("boom"); }'], ['--json', 'eval', '() => { throw new Error("boom"); }']]) {
    const { output, exitCode } = await cli(...command);
    expect(output).toContain('boom');
    expect(exitCode).toBe(1);
  }
  const { output, exitCode } = await cli('--raw', 'eval', '() => 1 + 1');
  expect(output).toBe('2');
  expect(exitCode).toBe(0);
});

test('--wait none answers while a request that the script made is still open', async ({ cli, server }) => {
  const requested = Promise.withResolvers<() => void>();
  server.setRoute('/late', (req, res) => requested.resolve(() => res.end('late')));
  await cli('open', server.HELLO_WORLD);
  for (const command of [['eval', '() => { void fetch("/late").then(() => document.title = "answered"); return document.title; }'], ['run-code', 'async page => await page.title()']]) {
    const { output, exitCode } = await cli('--raw', ...command, '--wait=none');
    expect(output).toBe('"Title"');
    expect(exitCode).toBe(0);
  }
  (await requested.promise)();
  await expect(async () => expect((await cli('--raw', 'eval', '() => document.title', '--wait=none')).output).toBe('"answered"')).toPass();
  const { error, output, exitCode } = await cli('eval', '() => 1', '--wait=load');
  expect(error + output).toContain('wait');
  expect(exitCode).toBe(1);
});

test('the page is read only for an answer that shows it', async ({ cli, server }, testInfo) => {
  await cli('open', server.HELLO_WORLD);
  const reads = async (...command: string[]) => {
    await cli('tracing-start');
    await cli(...command);
    const [, trace] = (await cli('tracing-stop')).output.match(/\[Trace\]\((.*?)\)/)!;
    return (await fs.promises.readFile(testInfo.outputPath(trace), 'utf8')).split('\n').filter(line => line.includes('ariaSnapshot') && line.includes('"type":"before"')).length;
  };
  expect(await reads('snapshot')).toBeGreaterThan(0);
  expect(await reads('eval', '() => document.title')).toBe(0);
  expect(await reads('run-code', 'async page => await page.title()')).toBe(0);
  expect(await reads('tab-list')).toBe(0);

  // Nor for a ref from before a command that may have changed the page: a look at its element is enough.
  await cli('snapshot');
  expect(await reads('click', 'e1')).toBe(1);
  await cli('eval', '() => document.title');
  expect(await reads('click', 'e1')).toBe(1);
});

test('what a script left behind fails no later command', async ({ cli, server }) => {
  const late = Promise.withResolvers<void>();
  server.setRoute('/late', (req, res) => void late.promise.then(() => res.end('late')));
  await cli('open', server.HELLO_WORLD);
  const left = await cli('run-code', `async page => { void page.evaluate(() => fetch('/late').then(r => r.text())).then(() => { throw new Error('nobody waits for this'); }); }`, '--wait=none');
  expect(left.exitCode).toBe(0);
  late.resolve();
  await new Promise(f => setTimeout(f, 1000));

  // A caller of --raw reads the value alone, so the news waits for an answer that has room for it.
  const { output, exitCode } = await cli('--raw', 'run-code', 'async page => 1 + 1');
  expect(output).toBe('2');
  expect(exitCode).toBe(0);
  const next = await cli('tab-list');
  expect(next.output).toContain('- Something that an earlier script left behind has failed: Error: nobody waits for this');
  expect(next.output).not.toContain('### Error');
  expect(next.exitCode).toBe(0);
  expect((await cli('tab-list')).output).not.toContain('nobody waits');

  // A route handler of its fails while another command is running.
  server.setContent('/page', `<button onclick="fetch('/api')">Load</button>`, 'text/html');
  server.setContent('/api', 'this is not JSON', 'text/plain');
  await cli('goto', server.PREFIX + '/page');
  await cli('run-code', `async page => { await page.route('**/api', async route => { await (await route.fetch()).json(); }); }`);
  const click = await cli('click', 'button');
  expect(click.output).toContain('- Something that an earlier script left behind has failed: SyntaxError');
  expect(click.output).not.toContain('### Error');
  expect(click.exitCode).toBe(0);
  // One that fails in its own command is that one's failure.
  const own = await cli('run-code', `async page => { void Promise.reject(new Error('my own')); await page.waitForTimeout(100); }`);
  expect(own.output).toContain('my own');
  expect(own.exitCode).toBe(1);
});

test('run-code delayed route with setTimeout', async ({ cli, server }) => {
  server.setContent('/', '<div>Hello</div>', 'text/html');
  await cli('open', server.PREFIX);
  await cli('run-code', `async page => {
    await page.route('**/api/slow', async route => {
      await new Promise(r => setTimeout(r, 100));
      await route.fulfill({ body: 'loaded' });
    });
  }`);
  const { output } = await cli('eval', 'async () => { const r = await fetch("/api/slow"); return r.text(); }');
  expect(output).toContain('loaded');
});

test('run-code reports route handler exception', async ({ cli, server }) => {
  server.setContent('/', '<div>Hello</div>', 'text/html');
  await cli('open', server.PREFIX);
  const { output } = await cli('run-code', `async page => {
    await page.route('**/route-throws', async route => {
      throw new Error('route handler failed');
    });
    await page.goto('${server.PREFIX}/route-throws', { timeout: 5000 });
  }`);
  // The request is aborted, and the handler error goes to the console messages.
  expect(output).toContain('### Error');
  const { output: consoleOutput } = await cli('console', 'error');
  expect(consoleOutput).toContain('Error: route handler failed');

  server.setContent('/next', '<title>Next</title>', 'text/html');
  const { output: gotoOutput } = await cli('goto', server.PREFIX + '/next');
  expect(gotoOutput).toContain('Page Title: Next');
});

test('run-code error strips terminal escape sequences', async ({ cli, server }) => {
  await cli('open', server.PREFIX);
  const { output } = await cli('run-code', `async page => {
    throw new Error(await page.evaluate(() => String.fromCharCode(27) + '[31mBOOM' + String.fromCharCode(27) + '[0m'));
  }`);
  expect(output).toContain('### Error\nError: BOOM');
});
