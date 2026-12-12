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

import { test as base, expect, extensionId, clickAllowAndSelect } from './extension-fixtures';

import type { CliResult } from './extension-fixtures';
import type { Page } from 'playwright';

// The extension harness launches a HEADED chromium (headless: false in the
// fixture). Stock playwright's page.pdf() throws "Page.pdf() is only supported
// in headless mode" in a headed browser; this fork routes page.pdf() through a
// direct CDP Page.printToPDF (crPdf.ts) that works in both. Driving the `pdf`
// CLI command over the extension relay on that headed chromium therefore proves
// printToPDF works over the relay in headed mode.
const test = base.extend<{
  startAttach: () => Promise<{ confirmationPage: Page, cliPromise: Promise<CliResult> }>,
}>({
  startAttach: async ({ browserWithExtension, cli }, use) => {
    await use(async () => {
      const browserContext = await browserWithExtension.launch();
      const confirmationPagePromise = browserContext.waitForEvent('page', page =>
        page.url().startsWith(`chrome-extension://${extensionId}/connect.html`));
      const cliPromise = cli(['attach', '--extension=chromium'], {
        env: { PWTEST_EXTENSION_USER_DATA_DIR: browserWithExtension.userDataDir },
      });
      const confirmationPage = await confirmationPagePromise;
      return { confirmationPage, cliPromise };
    });
  },
});

test('pdf saves the current tab to PDF over the extension relay (headed)', async ({ startAttach, cli, server }) => {
  test.setTimeout(60000);
  const { confirmationPage, cliPromise } = await startAttach();
  await clickAllowAndSelect(confirmationPage, 'Welcome');
  await cliPromise;

  {
    const { output } = await cli(['-s=chromium', 'goto', server.HELLO_WORLD]);
    expect(output).toContain(`- Page URL: ${server.HELLO_WORLD}`);
  }

  const { output, error } = await cli(['-s=chromium', 'pdf']);
  // The headless-only page.pdf() path would error here; the fork's CDP printToPDF must not.
  expect(error).not.toContain('headless');
  expect(output).not.toContain('### Error');
  expect(output).toContain('Page as pdf');
  expect(output).toContain('.pdf');
});
