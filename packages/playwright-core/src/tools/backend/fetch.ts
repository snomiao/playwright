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

import { defineTabTool } from './tool';

const fetchSchema = z.object({
  url: z.string().describe('URL to fetch. The request is made by the host inside the page\'s own browser context, so the profile\'s cookies are sent; they are never handed to the caller.'),
  filename: z.string().optional().describe('File name to save the response body to. Defaults to the name from Content-Disposition, else the URL path\'s last segment, else `fetch-{timestamp}`.'),
  anyOrigin: z.boolean().optional().describe('Allow fetching a URL that is not the origin of any open tab. Off by default (same-origin only).'),
});

// Host-side ceiling on a fetched body. A page the profile is signed into could offer a huge file;
// the cap keeps one fetch from filling the host disk / the client link. The host may override it
// (never the caller): RECH_FETCH_MAX_BYTES is read from the serve process environment only.
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;

function resolveMaxBytes(): number {
  const raw = Number(process.env.RECH_FETCH_MAX_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_BYTES;
}

function filenameFromContentDisposition(value: string | undefined): string | undefined {
  if (!value)
    return undefined;
  // Prefer the RFC 5987 `filename*=UTF-8''...` form, then a plain `filename=`.
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i.exec(value);
  if (star) {
    try { return decodeURIComponent(star[1].trim()); } catch { /* fall through */ }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(value);
  if (plain)
    return plain[1].trim();
  return undefined;
}

const fetchUrl = defineTabTool({
  capability: 'core',

  schema: {
    name: 'browser_fetch',
    title: 'Fetch a URL in the page context',
    description: 'Fetch a URL using the current page\'s browser context (the profile\'s cookies are used by the host and never exposed to the caller) and save the response body to a file. Restricted to the origin of an open tab unless the host allows any origin.',
    inputSchema: fetchSchema,
    type: 'readOnly',
  },

  handle: async (tab, params, response) => {
    let target: URL;
    try {
      target = new URL(params.url);
    } catch {
      throw new Error(`fetch: invalid URL ${JSON.stringify(params.url)}`);
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:')
      throw new Error('fetch supports only http(s) URLs');

    // Same-origin by default: the URL must match the origin of some currently-open tab in this
    // profile, so a link can only pull what the profile is already looking at. The host (not the
    // caller) can lift this with RECH_FETCH_ANY_ORIGIN=1 in the serve environment.
    if (!params.anyOrigin && process.env.RECH_FETCH_ANY_ORIGIN !== '1') {
      const origins = new Set<string>();
      for (const t of tab.context.tabs()) {
        try { origins.add(new URL(t.page.url()).origin); } catch { /* skip about:blank etc. */ }
      }
      if (!origins.has(target.origin))
        throw new Error(`fetch is same-origin only: ${target.origin} is not an open tab's origin (open: ${[...origins].join(', ') || 'none'}). The host can allow any origin.`);
    }

    const apiResponse = await tab.page.context().request.get(params.url, { maxRedirects: 5, timeout: 60_000 });
    const status = apiResponse.status();
    if (status < 200 || status >= 300)
      throw new Error(`fetch failed: HTTP ${status} ${apiResponse.statusText()} for ${params.url}`);

    const body = await apiResponse.body();
    const maxBytes = resolveMaxBytes();
    if (body.byteLength > maxBytes)
      throw new Error(`fetched body is ${body.byteLength} bytes, over the ${maxBytes}-byte cap`);

    const suggested =
      params.filename ||
      filenameFromContentDisposition(apiResponse.headers()['content-disposition']) ||
      target.pathname.split('/').filter(Boolean).pop();

    const resolved = await response.resolveClientFile({ prefix: 'fetch', ext: 'bin', suggestedFilename: suggested }, 'Fetched file');
    await response.addFileResult(resolved, body);
    // Marker the host (rech serve) keys on to forward the body down the download path and then delete
    // the host copy. Only this tool emits `rech-fetch saved`; the body itself goes into the file, never
    // the Result section, so a page cannot forge the line. The host still re-checks the path and mtime.
    response.addTextResult(`- rech-fetch saved ${resolved.relativeName} (${body.byteLength} bytes) from ${params.url}`);
    response.addCode(`await page.context().request.get(${JSON.stringify(params.url)});`);
  },
});

export default [
  fetchUrl,
];
