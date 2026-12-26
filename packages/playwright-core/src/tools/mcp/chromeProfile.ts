/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// When the first window of a Chrome profile may be one that the extension opens, so that Chrome stays in the back.
//
// Some things from last time come back only in a window that Chrome opens at its own start: pinned tabs, and after a
// crash the offer to restore the tabs. A window that an extension opens brings neither. When it closes, Chrome notes
// that no tab is pinned, and after a crash Chrome takes it as the user's answer. Where that would lose something, the
// session starts Chrome instead. What there is to lose stands in Chrome's own files.

import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

// What Chrome does at its start (session.restore_on_startup): go on where the user left off, alone or with certain
// pages. For that, any first window will do, and the pinned tabs come back with the others.
const GO_ON = [1, 6];

type Settings = { pinned: boolean, atStart: number | undefined, crashed: boolean, offersTabs: boolean };

// Chrome makes it at its start. Except on Windows, it is a link to `<host>-<pid>`, and stays behind after a crash.
const lockOf = (userDataDir: string) => path.join(userDataDir, process.platform === 'win32' ? 'lockfile' : 'SingletonLock');

// Chrome puts a new file in the place of the old one, maybe right now. So the time has to be that of the file that was read.
function readJson(...file: string[]): { json: any, savedAt: number } | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(path.join(...file), 'r');
    return { json: JSON.parse(fs.readFileSync(fd, 'utf8')), savedAt: fs.fstatSync(fd).mtimeMs };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined)
      fs.closeSync(fd);
  }
}

function settingsOf(userDataDir: string, profile: string): Settings | undefined {
  const file = readJson(userDataDir, profile, 'Preferences');
  if (!file?.json)
    return undefined;
  const preferences = file.json;
  // On macOS and Windows, Chrome keeps the settings here that it guards against other programs.
  const guarded = readJson(userDataDir, profile, 'Secure Preferences')?.json;
  // A profile that is loaded says so, too, until it closes.
  const crashed = preferences.profile?.exit_type === 'Crashed';
  return {
    pinned: !!(guarded?.pinned_tabs ?? preferences.pinned_tabs)?.length,
    atStart: guarded?.session?.restore_on_startup ?? preferences.session?.restore_on_startup,
    crashed,
    offersTabs: crashed && stillOffersTabs(userDataDir, preferences, file.savedAt),
  };
}

// After a crash, Chrome offers to restore the tabs in the first window that it opens itself. With several profiles, it only
// asks who is using it at first. So a profile may be loaded, and the offer is still to come.
function stillOffersTabs(userDataDir: string, preferences: any, savedAt: number): boolean {
  // It takes Chrome some seconds to save its settings. Until then, they are from the last run.
  if (!isRunning(userDataDir) || savedAt < (fs.lstatSync(lockOf(userDataDir), { throwIfNoEntry: false })?.mtimeMs ?? 0))
    return true;
  // Chrome notes when it loads the profile (0), and whether that is after a crash. Once it has restored the tabs (1), or
  // the last window has closed (2), there is nothing left to offer.
  const events: any[] = preferences.sessions?.event_log ?? [];
  const loaded = events.findLastIndex(event => event.type === 0);
  return loaded < 0 || events[loaded].crashed !== false && !events.slice(loaded).some(event => event.type === 1 || event.type === 2 && event.window_count > 0);
}

const losesNothing = ({ pinned, atStart }: Settings) => !pinned || GO_ON.includes(atStart!);

export function isRunning(userDataDir: string): boolean {
  if (process.platform === 'win32')
    return fs.existsSync(lockOf(userDataDir));
  try {
    const pid = Number(fs.readlinkSync(lockOf(userDataDir)).split('-').pop());
    // The number may belong to another program by now. Chrome itself looks at the name, too.
    return process.kill(pid, 0) && /chrom/i.test(path.basename(programOf(pid)));
  } catch {
    return false;
  }
}

function programOf(pid: number): string {
  const name = `/proc/${pid}/comm`;
  return fs.existsSync(name) ? fs.readFileSync(name, 'utf8') : execFileSync('/bin/ps', ['-o', 'comm=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 });
}

// For a profile that is loaded, but has no window. `profile` is its folder in there. A session that names none may
// still have a link, but nothing says to which profile.
export function mayOpenFirstWindow(userDataDir: string, profile: string | undefined): boolean {
  const settings = profile ? settingsOf(userDataDir, profile) : undefined;
  return !!settings && losesNothing(settings) && (!settings.offersTabs || GO_ON.includes(settings.atStart!));
}

// Whether Chrome may still have to offer the tabs from before a crash, in the next window that it opens itself.
export function offersTabs(userDataDir: string, profile: string | undefined): boolean {
  return !!profile && !!settingsOf(userDataDir, profile)?.offersTabs;
}

// Whether Chrome may load a profile without a window, for the extension to open one. If the profile is open, that does
// nothing.
export function mayLoadWithoutWindow(userDataDir: string, profile: string | undefined): boolean {
  if (!profile)
    return false;
  const running = isRunning(userDataDir);
  const open: string[] = readJson(userDataDir, 'Local State')?.json?.profile?.last_active_profiles ?? [];
  if (running && open.includes(profile))
    return true;
  const settings = settingsOf(userDataDir, profile);
  if (!settings || settings.crashed || !losesNothing(settings))
    return false;
  // Without a window, Chrome would quit again at once, except on macOS. What other profiles had open doesn't matter: this
  // brings back none of their windows.
  return running || process.platform === 'darwin';
}
