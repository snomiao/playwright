/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// Put in by the build (vite.sw.config.mts).
declare const WORKER_VERSION: string | undefined;

// The version of the code that runs. The manifest can be newer: after a restart Chrome reads that one anew, but it
// keeps running the worker that it had until the extension is reloaded.
export const workerVersion = () => typeof WORKER_VERSION === 'string' ? WORKER_VERSION : chrome.runtime.getManifest().version;
