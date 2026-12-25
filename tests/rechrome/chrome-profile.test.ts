// Copyright (c) 2026 rechrome contributors.
// SPDX-License-Identifier: Apache-2.0

// When the first window of a Chrome profile may be one that the extension opens. What a wrong answer costs is the
// user's: pinned tabs, or the windows of other profiles.

import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mayLoadWithoutWindow, mayOpenFirstWindow } from '../../packages/playwright-core/src/tools/mcp/chromeProfile';

const cleanups: (() => unknown)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach(cleanup => cleanup()));

const SYSTEMS = ['darwin', 'linux', 'win32'] as const;
function on(platform: string) {
  const real = process.platform;
  Object.defineProperty(process, 'platform', { value: platform });
  cleanups.push(() => Object.defineProperty(process, 'platform', { value: real }));
}

type Files = { runs?: boolean; open?: string[]; lastUsed?: string; profiles?: { [directory: string]: { Preferences?: unknown; 'Secure Preferences'?: unknown } } };
// The files of a Chrome that runs, or ran, with these profiles.
function userData({ runs = false, open = [], lastUsed, profiles = {} }: Files): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'chrome-profile-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'Local State'), JSON.stringify({ profile: { last_active_profiles: open, last_used: lastUsed } }));
  for (const [directory, files] of Object.entries(profiles)) {
    mkdirSync(path.join(dir, directory));
    for (const [name, content] of Object.entries(files))
      writeFileSync(path.join(dir, directory, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  if (runs && process.platform === 'win32')
    writeFileSync(path.join(dir, 'lockfile'), '');
  else if (runs)
    symlinkSync(`host-with-dashes-${process.pid}`, path.join(dir, 'SingletonLock'));
  return dir;
}

const PINNED = { pinned_tabs: [{ url: 'https://pinned.test/' }] };
const atStart = (value: number) => ({ session: { restore_on_startup: value } });
const CLEAN = { profile: { exit_type: 'Normal' } };
const CRASHED = { profile: { exit_type: 'Crashed' } };

test('no first window for a profile whose pinned tabs only a start of Chrome brings back', () => {
  const [NEW_TAB, PAGES, GO_ON, GO_ON_WITH_PAGES] = [5, 4, 1, 6].map(atStart);
  const cases: [string, NonNullable<Files['profiles']>[string], boolean][] = [
    ['nothing is pinned', { Preferences: CLEAN }, true],
    ['nothing is pinned any more', { Preferences: { pinned_tabs: [] } }, true],
    ['pinned', { Preferences: PINNED }, false],
    ['pinned, opens a new tab', { Preferences: { ...PINNED, ...NEW_TAB } }, false],
    ['pinned, opens certain pages', { Preferences: { ...PINNED, ...PAGES } }, false],
    ['pinned, goes on where the user left off', { Preferences: { ...PINNED, ...GO_ON } }, true],
    ['pinned, goes on with certain pages', { Preferences: { ...PINNED, ...GO_ON_WITH_PAGES } }, true],
    // On macOS and Windows both settings are in the guarded file.
    ['pinned, guarded', { 'Preferences': CLEAN, 'Secure Preferences': PINNED }, false],
    ['pinned and goes on, guarded', { 'Preferences': CLEAN, 'Secure Preferences': { ...PINNED, ...GO_ON } }, true],
    ['the guarded file counts', { 'Preferences': { ...PINNED, ...GO_ON }, 'Secure Preferences': { ...PINNED, ...NEW_TAB } }, false],
    ['nothing is pinned any more, guarded', { 'Preferences': PINNED, 'Secure Preferences': { pinned_tabs: [] } }, true],
    ['no settings to look at', {}, false],
    ['settings that are just being written', { Preferences: '{"pinned_tabs":[{"ur' }, false],
  ];
  for (const [what, files, may] of cases) {
    const dir = userData({ profiles: { 'Profile 1': files } });
    expect([what, mayOpenFirstWindow(dir, 'Profile 1')]).toEqual([what, may]);
  }
  expect(mayOpenFirstWindow(path.join(tmpdir(), 'there-is-no-such-folder'), 'Profile 1')).toBe(false);
});

test('without a profile it is the one that was used last', () => {
  const profiles = { 'Default': { Preferences: CLEAN }, 'Profile 2': { Preferences: PINNED } };
  expect(mayOpenFirstWindow(userData({ profiles }), undefined)).toBe(true);
  expect(mayOpenFirstWindow(userData({ profiles, lastUsed: 'Profile 2' }), undefined)).toBe(false);
});

test('a profile that is not open is loaded without a window where Chrome stays and nothing is lost', () => {
  for (const system of SYSTEMS) {
    on(system);
    const may = (files: Files) => mayLoadWithoutWindow(userData(files), 'Profile 1');
    const clean = { 'Profile 1': { Preferences: CLEAN } };
    expect([system, may({ runs: true, profiles: clean })]).toEqual([system, true]);
    expect([system, may({ runs: false, profiles: clean })]).toEqual([system, system === 'darwin']);
    for (const runs of [true, false]) {
      expect(may({ runs, profiles: { 'Profile 1': { Preferences: { ...CLEAN, ...PINNED } } } })).toBe(false);
      expect(may({ runs, profiles: { 'Profile 1': { Preferences: CRASHED } } })).toBe(false); // Chrome offers to restore the tabs
      expect(may({ runs, profiles: {} })).toBe(false);
    }
    // It is open: only the extension's worker had stopped. Until it closes, Chrome's file says that it crashed.
    expect(may({ runs: true, open: ['Default', 'Profile 1'], profiles: { 'Profile 1': { Preferences: { ...CRASHED, ...PINNED } } } })).toBe(true);
  }
});

test('Chrome isn\'t running: its own start brings back the windows of other profiles', () => {
  on('darwin');
  const may = (others: NonNullable<Files['profiles']>, open: string[]) => mayLoadWithoutWindow(userData({ open, profiles: { 'Profile 1': { Preferences: CLEAN }, ...others } }), 'Profile 1');
  const goesOn = { Default: { 'Preferences': CLEAN, 'Secure Preferences': atStart(1) } };
  expect(may(goesOn, ['Default', 'Profile 1'])).toBe(false);
  expect(may(goesOn, ['Profile 1'])).toBe(true); // it had no window when Chrome quit
  expect(may({ Default: { Preferences: atStart(4) } }, ['Default'])).toBe(false);
  expect(may({ Default: { Preferences: CRASHED } }, ['Default'])).toBe(false);
  // Chrome opens no window for a mere new tab, and none for a profile that is gone.
  expect(may({ Default: { Preferences: { ...CLEAN, ...atStart(5) } } }, ['Default'])).toBe(true);
  expect(may({ Default: { Preferences: CLEAN } }, ['Default', 'Profile 9'])).toBe(true);
});

test('a lock that a crash left behind does not count as a running Chrome', () => {
  on('linux');
  const dir = userData({ profiles: { 'Profile 1': { Preferences: CLEAN } } });
  symlinkSync('host-999999999', path.join(dir, 'SingletonLock'));
  expect(mayLoadWithoutWindow(dir, 'Profile 1')).toBe(false);
});
