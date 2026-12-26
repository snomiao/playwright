/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// Downloads in the user's own Chrome.
//
// Playwright has a browser put each download into a folder of its own, under a name of its own, and hears of them on the
// browser's session. An extension has no such session: the file goes to where the user's downloads go. The extension says
// when a page starts one and where the file is once it is complete (downloads.ts there). That is passed on as the browser's
// word, and the file is copied to where Playwright looks for it. The user's own copy stays.

import fs from 'fs';
import path from 'path';

import type { SendToCDPClient } from './cdpRelayHandler';

// macOS asks the user before a program reads their downloads for the first time, and has the program wait meanwhile.
const OPEN_MS = 30_000;

async function checkReadable(file: string, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      fs.promises.open(file, 'r').then(handle => handle.close()),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('the system may be asking for permission on the screen')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class Downloads {
  // Where Playwright looks for them.
  folder: string | undefined;
  emit: SendToCDPClient | undefined;

  constructor(private readonly _mainFrameOf: (tabId: number) => string | undefined, private readonly _openMs = OPEN_MS) {
  }

  onStart({ tabId, frameId = this._mainFrameOf(tabId), guid, url, suggestedFilename }: { tabId: number, frameId?: string, guid: string, url: string, suggestedFilename: string }): void {
    this.emit?.({ method: 'Browser.downloadWillBegin', params: { frameId, guid, url, suggestedFilename } });
  }

  async onEnd({ guid, path: file, error }: { guid: string, path?: string, error?: string }): Promise<void> {
    if (file && this.folder)
      error = await this._copy(file, path.join(this.folder, guid));
    this.emit?.({ method: 'Browser.downloadProgress', params: { guid, state: error ? 'canceled' : 'completed', error } });
  }

  private async _copy(from: string, to: string): Promise<string | undefined> {
    try {
      await checkReadable(from, this._openMs);
      await fs.promises.mkdir(path.dirname(to), { recursive: true });
      await fs.promises.copyFile(from, to, fs.constants.COPYFILE_FICLONE);
    } catch (e) {
      // Without the folder: a client on another computer reads this.
      return `Chrome saved it on its computer as "${path.basename(from)}", but it can't be read there (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`;
    }
  }
}
