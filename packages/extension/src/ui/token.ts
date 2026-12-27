/**
 * Modified by rechrome contributors (2026); see MODIFICATIONS.md.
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

// The only place that makes tokens. Moved here from authToken.tsx, so that the offscreen page can do it without React.

const KEY = 'auth-token';

function generateAuthToken(): string {
  // Generate a cryptographically secure random token
  const array = new Uint8Array(32);
  crypto.getRandomValues(array);
  // Convert to base64 and make it URL-safe
  return btoa(String.fromCharCode.apply(null, Array.from(array)))
      .replace(/[+/=]/g, match => {
        switch (match) {
          case '+': return '-';
          case '/': return '_';
          case '=': return '';
          default: return match;
        }
      });
}

/** For the user who wants another one: whoever has the old one is out. */
export function renewAuthToken(): string {
  const token = generateAuthToken();
  localStorage.setItem(KEY, token);
  return token;
}

// Two pages may ask at the same moment. All pages of an extension run in one thread, so no other one gets in between the
// look and the write as long as there is no `await` here.
export const getOrCreateAuthToken = (): string => localStorage.getItem(KEY) || renewAuthToken();
