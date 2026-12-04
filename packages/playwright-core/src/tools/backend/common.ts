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

import * as z from 'zod';
import { defineTabTool, defineTool } from './tool';
import { renderTabsMarkdown } from './response';

const close = defineTool({
  capability: 'core',

  schema: {
    name: 'browser_close',
    title: 'Close browser',
    description: 'Close the page',
    inputSchema: z.object({}),
    type: 'action',
  },

  handle: async (context, params, response) => {
    const result = renderTabsMarkdown([]);
    response.addTextResult(result.join('\n'));
    response.addCode(`await page.close()`);
    response.setClose();
  },
});

const resize = defineTabTool({
  capability: 'core',
  schema: {
    name: 'browser_resize',
    title: 'Resize browser window',
    description: 'Resize the browser window',
    inputSchema: z.object({
      width: z.number().describe('Width of the browser window'),
      height: z.number().describe('Height of the browser window'),
    }),
    type: 'action',
  },

  handle: async (tab, params, response) => {
    response.addCode(`await page.setViewportSize({ width: ${params.width}, height: ${params.height} });`);
    await tab.page.setViewportSize({ width: params.width, height: params.height });
  },
});

const setColorScheme = defineTabTool({
  capability: 'core',
  schema: {
    name: 'browser_set_color_scheme',
    title: 'Set color scheme',
    description: 'Emulate the prefers-color-scheme media feature for this session (light, dark, or system). Persists across navigations and newly-opened tabs in the session.',
    inputSchema: z.object({
      colorScheme: z.enum(['light', 'dark', 'system']).describe('The color scheme to emulate: "light", "dark", or "system" (follow the real OS/browser theme)'),
    }),
    type: 'action',
  },

  handle: async (tab, params, response) => {
    const colorScheme = params.colorScheme === 'system' ? null : params.colorScheme;
    response.addCode(`await page.emulateMedia({ colorScheme: ${colorScheme === null ? 'null' : `'${colorScheme}'`} });`);
    await tab.context.setEmulatedColorScheme(colorScheme);
    response.addTextResult(`Color scheme set to "${params.colorScheme}".`);
  },
});

export default [
  close,
  resize,
  setColorScheme
];
