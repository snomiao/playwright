/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// When the first window of a Chrome profile may be one that the extension opens, so that Chrome stays in the back.
//
// Some things from last time come back only in a window that Chrome opens at its own start: pinned tabs, and after a
// crash the offer to restore the tabs. A window that an extension opens brings neither. When it closes, Chrome notes
// that no tab is pinned, and after a crash Chrome takes it as the user's answer. Where that would lose something, the
// session starts Chrome with the connect page instead. What there is to lose stands in Chrome's own files.

import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

// What Chrome does at its start (session.restore_on_startup): open certain pages, or go on where the user left off,
// alone or with certain pages. Without any of these it opens a new tab. To go on, any first window will do, and the
// pinned tabs come back with the others.
const PAGES = 4;
const GO_ON = [1, 6];

type Settings = { pinned: boolean, atStart: number | undefined, crashed: boolean, offersTabs: boolean };

// Chrome makes it at its start. Except on Windows, it is a link to `<host>-<pid>`, and stays behind after a crash.
const lockOf = (userDataDir: string) => path.join(userDataDir, process.platform === 'win32' ? 'lockfile' : 'SingletonLock');

function readJson(...file: string[]): any {
  try {
    return JSON.parse(fs.readFileSync(path.join(...file), 'utf8'));
  } catch {
    return undefined;
  }
}

function settingsOf(userDataDir: string, profile: string): Settings | undefined {
  const preferences = readJson(userDataDir, profile, 'Preferences');
  if (!preferences)
    return undefined;
  // On macOS and Windows, Chrome keeps the settings here that it guards against other programs.
  const guarded = readJson(userDataDir, profile, 'Secure Preferences');
  // Until it closes, a profile that is loaded says so, too.
  const crashed = preferences.profile?.exit_type === 'Crashed';
  return {
    pinned: !!(guarded?.pinned_tabs ?? preferences.pinned_tabs)?.length,
    atStart: guarded?.session?.restore_on_startup ?? preferences.session?.restore_on_startup,
    crashed,
    offersTabs: crashed && !wasLoadedWell(userDataDir, profile, preferences),
  };
}

// Whether it was after a good end that Chrome loaded this profile. After a crash, it offers to restore the tabs, and that
// may still wait for the first window: with several profiles, Chrome first only asks who is using it.
function wasLoadedWell(userDataDir: string, profile: string, preferences: any): boolean {
  const changedAt = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  // It takes Chrome some seconds to save this file. Until then, it is from the last run.
  if (changedAt(path.join(userDataDir, profile, 'Preferences')) < changedAt(lockOf(userDataDir)))
    return false;
  const loads = (preferences.sessions?.event_log ?? []).filter((event: any) => event.type === 0);
  return loads.at(-1)?.crashed === false;
}

const losesNothing = ({ pinned, atStart }: Settings) => !pinned || GO_ON.includes(atStart!);

function isRunning(userDataDir: string): boolean {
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
  return fs.existsSync(name) ? fs.readFileSync(name, 'utf8') : execFileSync('/bin/ps', ['-o', 'comm=', '-p', String(pid)], { encoding: 'utf8' });
}

// For a profile that is loaded, but has no window. `profile` is its folder in there. A session that names none may
// still have a link, but nothing says to which profile.
export function mayOpenFirstWindow(userDataDir: string, profile: string | undefined): boolean {
  const settings = profile ? settingsOf(userDataDir, profile) : undefined;
  return !!settings && losesNothing(settings) && (!settings.offersTabs || GO_ON.includes(settings.atStart!));
}

// Whether Chrome may load a profile without a window, for the extension to open one. If the profile is open, that does
// nothing.
export function mayLoadWithoutWindow(userDataDir: string, profile: string | undefined): boolean {
  if (!profile)
    return false;
  // Those with a window. While Chrome doesn't run: those that had one when it quit.
  const open: string[] = readJson(userDataDir, 'Local State')?.profile?.last_active_profiles ?? [];
  const running = isRunning(userDataDir);
  if (running && open.includes(profile))
    return true;
  const settings = settingsOf(userDataDir, profile);
  if (!settings || settings.crashed || !losesNothing(settings))
    return false;
  if (running)
    return true;
  // Without a window, Chrome would quit again at once, except on macOS. There, its own start may open other profiles.
  return process.platform === 'darwin' && !open.some(other => {
    const theirs = other === profile ? undefined : settingsOf(userDataDir, other);
    return theirs && (theirs.crashed || theirs.atStart === PAGES || GO_ON.includes(theirs.atStart!));
  });
}
