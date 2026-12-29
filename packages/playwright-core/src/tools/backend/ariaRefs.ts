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

// rechrome: `aria-ref=17:e5` is e5 as command 17 uses it. A page may have made another row of its element since the snapshot, so
// the element has to be what the snapshot has shown when the command first uses it (hasAriaRef). From then on it may change: often
// the command itself changes it. `aria-ref=:e5` only looks, and `aria-ref=e5` is the element whatever has become of it.

import type * as playwright from '../../..';

let lastCommand = 0;

export function newCommand(): string {
  return String(++lastCommand);
}

export function selectorFor(command: string, selector: string): string {
  return selector.replace(/(^|>>\s*)aria-ref=/g, `$&${command}:`);
}

// A script may put its refs together, so this can't look for them. page.getByRef(ref) makes a selector of `ref`.
export function scriptFor(command: string, code: string): string {
  return code
      .replace(/(?<![\w[-])aria-ref\s*=/g, `$&${command}:`)
      .replace(/(\.getByRef\s*\(\s*)((?:[^()]|\([^()]*\))+?)(\s*,?\s*\))/g, `$1'${command}:' + ($2)$3`);
}

export function withoutCommand(text: string): string {
  return text.replace(/(aria-ref\s*=)\d*:/g, '$1');
}

// For what the page keeps by its selector until a later command.
export function forAnyCommand(page: playwright.Page, locator: playwright.Locator): playwright.Locator {
  // eslint-disable-next-line no-restricted-syntax -- there is no other way to get at the selector.
  return page.locator(withoutCommand((locator as any)._selector));
}
