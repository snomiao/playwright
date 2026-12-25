#!/usr/bin/env node
// Copyright (c) 2026 rechrome contributors.
// SPDX-License-Identifier: Apache-2.0

// Stands in for starting Chrome a second time, which opens the address in the running Chrome. Headless
// Chrome does not do that, so this opens it there through the debugging port.
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const userDataDir = args.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
const [port] = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8').split('\n');
void fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(args[args.length - 1])}`, { method: 'PUT' });
