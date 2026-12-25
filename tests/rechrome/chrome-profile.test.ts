// Copyright (c) 2026 rechrome contributors.
// SPDX-License-Identifier: Apache-2.0

// When the first window of a Chrome profile may be one that the extension opens. What a wrong answer costs is the
// user's: pinned tabs, or those that Chrome offers to restore after a crash.

import { afterAll, afterEach, expect, test } from 'bun:test';
import fs, { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mayLoadWithoutWindow, mayOpenFirstWindow, offersTabs } from '../../packages/playwright-core/src/tools/mcp/chromeProfile';
import { startIdleProgram } from './idleProgram';

const cleanups: (() => unknown)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach(cleanup => cleanup()));

const SYSTEMS = ['darwin', 'linux', 'win32'] as const;
function on(platform: string) {
  const real = process.platform;
  Object.defineProperty(process, 'platform', { value: platform });
  cleanups.push(() => Object.defineProperty(process, 'platform', { value: real }));
}

const chrome = startIdleProgram('Google Chrome');
const otherProgram = startIdleProgram('other');
afterAll(() => {
  chrome.stop();
  otherProgram.stop();
});

type Files = { runs?: boolean; open?: string[]; profiles?: { [directory: string]: { Preferences?: unknown; 'Secure Preferences'?: unknown } } };
// The files of a Chrome that runs, or ran, with these profiles.
function userData({ runs = false, open = [], profiles = {} }: Files): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'chrome-profile-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'Local State'), JSON.stringify({ profile: { last_active_profiles: open } }));
  for (const [directory, files] of Object.entries(profiles)) {
    mkdirSync(path.join(dir, directory));
    for (const [name, content] of Object.entries(files))
      writeFileSync(path.join(dir, directory, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  if (runs && process.platform === 'win32')
    writeFileSync(path.join(dir, 'lockfile'), '');
  else if (runs)
    symlinkSync(`host-with-dashes-${chrome.pid}`, path.join(dir, 'SingletonLock'));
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

test('no first window for a profile in which Chrome may still offer to restore the tabs after a crash', () => {
  // Chrome notes each time that it loads the profile (type 0), and when its last window closes or it is unloaded (2).
  const loadedAfter = (...ends: ('good' | 'crash')[]) => ({
    profile: { exit_type: 'Crashed' }, // as long as it is loaded
    sessions: { event_log: ends.flatMap(end => [{ type: 0, crashed: end === 'crash' }, { type: 2, window_count: 1 }]).slice(0, -1) },
  });
  const closed = (preferences: { sessions: { event_log: object[] } }, exit_type: string, window_count = 0) => ({ profile: { exit_type }, sessions: { event_log: [...preferences.sessions.event_log, { type: 2, window_count }] } });
  const cases: [string, 'since' | 'before', object, boolean][] = [
    ['loaded as usual', 'since', loadedAfter('good', 'good'), false],
    ['loaded after a crash', 'since', loadedAfter('good', 'crash'), true],
    ['an earlier crash', 'since', loadedAfter('crash', 'good'), false],
    ['nothing is noted', 'since', CRASHED, true],
    ['only a restore is noted', 'since', { ...CRASHED, sessions: { event_log: [{ type: 1, window_count: 1 }] } }, true],
    // On macOS, Chrome goes on without a window, and keeps the profile loaded.
    ['loaded after a crash, had a window', 'since', closed(loadedAfter('crash'), 'Crashed', 1), false],
    ['had a window before the crash', 'since', loadedAfter('good', 'good', 'crash'), true],
    ['loaded after a crash, tabs restored', 'since', { ...CRASHED, sessions: { event_log: [{ type: 0, crashed: true }, { type: 1, window_count: 1 }] } }, false],
    ['tabs restored before the crash', 'since', { ...CRASHED, sessions: { event_log: [{ type: 0, crashed: false }, { type: 1, window_count: 1 }, { type: 0, crashed: true }] } }, true],
    // Chrome hasn't saved the file since it started.
    ['the last run ended well', 'before', closed(loadedAfter('crash'), 'Normal'), false],
    ['the last run crashed', 'before', loadedAfter('good', 'good'), true],
    ['they quit without an answer to the offer', 'before', closed(loadedAfter('crash'), 'Crashed', 1), true],
    // It was unloaded, and is loaded again since a moment ago.
    ['its windows were closed', 'since', closed(loadedAfter('crash'), 'Normal'), false],
    ['it had no window, so the offer still stands', 'since', closed(loadedAfter('crash'), 'Crashed'), true],
  ];
  for (const system of SYSTEMS) {
    on(system);
    const files = (savedAt: 'since' | 'before', preferences: object, runs = true) => {
      const dir = userData({ runs, open: ['Profile 1'], profiles: { 'Profile 1': { Preferences: preferences } } });
      const time = Date.now() / 1000 + (savedAt === 'since' ? 60 : -60);
      utimesSync(path.join(dir, 'Profile 1', 'Preferences'), time, time);
      return dir;
    };
    for (const [what, savedAt, preferences, offers] of cases) {
      const dir = files(savedAt, preferences);
      expect([system, what, offersTabs(dir, 'Profile 1'), mayOpenFirstWindow(dir, 'Profile 1')]).toEqual([system, what, offers, !offers]);
    }
    // The user has Chrome go on where they left off. With any first window, it restores the tabs without an offer.
    expect(mayOpenFirstWindow(files('since', { ...loadedAfter('crash'), ...atStart(1) }), 'Profile 1')).toBe(true);
    // Chrome isn't back yet: the note is from before the crash.
    expect(offersTabs(files('since', loadedAfter('good'), false), 'Profile 1')).toBe(true);
    expect(offersTabs(files('since', closed(loadedAfter('good'), 'Crashed', 1), false), 'Profile 1')).toBe(true);
    expect(offersTabs(files('since', closed(loadedAfter('good'), 'Normal'), false), 'Profile 1')).toBe(false);
  }
});

test('settings that Chrome replaces just then are not taken for those of this run', () => {
  on('linux');
  // The run that crashed had begun well. Chrome has been back for some seconds, and saves for the first time.
  const before = { ...CRASHED, sessions: { event_log: [{ type: 0, crashed: false }] } };
  const now = { ...CRASHED, sessions: { event_log: [{ type: 0, crashed: false }, { type: 0, crashed: true }] } };
  const dir = userData({ runs: true, open: ['Profile 1'], profiles: { 'Profile 1': { Preferences: before } } });
  const file = path.join(dir, 'Profile 1', 'Preferences');
  utimesSync(file, Date.now() / 1000 - 60, Date.now() / 1000 - 60);
  const { readFileSync } = fs;
  let saved = false;
  fs.readFileSync = ((...args: Parameters<typeof readFileSync>) => {
    const content = readFileSync(...args);
    if (!saved && String(content) === JSON.stringify(before)) {
      saved = true;
      writeFileSync(`${file}.new`, JSON.stringify(now));
      utimesSync(`${file}.new`, Date.now() / 1000 + 60, Date.now() / 1000 + 60);
      renameSync(`${file}.new`, file);
    }
    return content;
  }) as typeof readFileSync;
  cleanups.push(() => fs.readFileSync = readFileSync);
  expect([offersTabs(dir, 'Profile 1'), saved]).toEqual([true, true]);
  expect(offersTabs(dir, 'Profile 1')).toBe(true);
});

test('a session that names no profile leaves the first window to Chrome', () => {
  on('darwin');
  const dir = userData({ runs: true, open: ['Default'], profiles: { Default: { Preferences: CLEAN } } });
  expect(mayOpenFirstWindow(dir, undefined)).toBe(false);
  expect(mayLoadWithoutWindow(dir, undefined)).toBe(false);
  expect(offersTabs(dir, undefined)).toBe(false);
});

test('a profile that is not open is loaded without a window where Chrome stays and nothing is lost', () => {
  for (const system of SYSTEMS) {
    on(system);
    const may = (files: Files) => mayLoadWithoutWindow(userData(files), 'Profile 1');
    const clean = { 'Profile 1': { Preferences: CLEAN } };
    expect([system, may({ runs: true, profiles: clean })]).toEqual([system, true]);
    expect([system, may({ runs: false, profiles: clean })]).toEqual([system, system === 'darwin']);
    // A start for one profile never brings back the windows of others.
    const other = { Default: { Preferences: { ...CRASHED, ...atStart(1) } } };
    expect([system, may({ runs: false, open: ['Default', 'Profile 1'], profiles: { ...clean, ...other } })]).toEqual([system, system === 'darwin']);
    for (const runs of [true, false]) {
      expect(may({ runs, profiles: { 'Profile 1': { Preferences: { ...CLEAN, ...PINNED } } } })).toBe(false);
      expect(may({ runs, profiles: { 'Profile 1': { Preferences: CRASHED } } })).toBe(false); // Chrome offers to restore the tabs
      expect(may({ runs, profiles: {} })).toBe(false);
    }
    // It is open: only the extension's worker had stopped. Until it closes, Chrome's file says that it crashed.
    expect(may({ runs: true, open: ['Default', 'Profile 1'], profiles: { 'Profile 1': { Preferences: { ...CRASHED, ...PINNED } } } })).toBe(true);
  }
});

test('a lock that a crash left behind does not count as a running Chrome', () => {
  for (const [preferences, system] of [[CLEAN, 'linux'], [CRASHED, 'linux'], [CRASHED, 'darwin']] as const) {
    on(system);
    // Nobody has the number, or by now another program does.
    for (const pid of [999999999, otherProgram.pid]) {
      const dir = userData({ open: ['Profile 1'], profiles: { 'Profile 1': { Preferences: preferences } } });
      symlinkSync(`host-${pid}`, path.join(dir, 'SingletonLock'));
      expect(mayLoadWithoutWindow(dir, 'Profile 1')).toBe(false);
    }
  }
});
