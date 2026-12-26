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

// rechrome: what rech's daemon tells a session's process about the extension. Its other half is extension-link.ts in rech.

import crypto from 'crypto';

export type Link = { id: string, url: string, key: string };

// `opener` has the daemon open a session over its link, `link` is what the extension needs to know to make one.
export function extensionLink(): { opener?: string, ticket?: string, link?: Link } | undefined {
  try {
    return JSON.parse(process.env.PLAYWRIGHT_MCP_EXTENSION_LINK!);
  } catch {
  }
}

// What the extension knows the session by, and how long it keeps the tabs of one that got lost.
export function rechSession(): { session?: string, graceMs?: number, fresh?: boolean } {
  try {
    return JSON.parse(process.env.PLAYWRIGHT_MCP_EXTENSION_SESSION!) ?? {};
  } catch {
    return {};
  }
}

// A request to the daemon long after the start: the ticket is only good for a few minutes. The daemon may be away right
// then, and another program listen at its port, so nobody else can read it: whoever knows where the extension
// connects to could do so in its place.
export function sealFor(link: Link, request: object): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', crypto.createHmac('sha256', link.key).update('rech-link-open').digest(), iv);
  cipher.setAAD(Buffer.from(link.id));
  const text = Buffer.concat([cipher.update(JSON.stringify({ ...request, at: Date.now() })), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), text]).toString('base64url');
}
