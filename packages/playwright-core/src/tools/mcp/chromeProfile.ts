/**
 * Copyright (c) 2026 rechrome contributors.
 * SPDX-License-Identifier: Apache-2.0
 */

// When the first window of a Chrome profile may be one that the extension opens, so that Chrome stays in the back.
//
// Some things from last time come back only in Chrome's own start: pinned tabs, the windows of other profiles, and
// after a crash the offer to restore the tabs. A window that an extension opens brings none of them, and when it
// closes, Chrome notes that no tab is pinned. Where that would lose something, the session starts Chrome with the
// connect page instead. What there is to lose stands in Chrome's own files.

import fs from 'fs';
import path from 'path';

// What Chrome does at its start (session.restore_on_startup): open certain pages, or go on where the user left off,
// alone or with certain pages. Without any of these it opens a new tab. To go on, any first window will do, and the
// pinned tabs come back with the others.
const PAGES = 4;
const GO_ON = [1, 6];

type Settings = { pinned: boolean, atStart: number | undefined, crashed: boolean };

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
  return {
    pinned: !!(guarded?.pinned_tabs ?? preferences.pinned_tabs)?.length,
    atStart: guarded?.session?.restore_on_startup ?? preferences.session?.restore_on_startup,
    // Until it closes, an open profile says so, too.
    crashed: preferences.profile?.exit_type === 'Crashed',
  };
}

const losesNothing = ({ pinned, atStart }: Settings) => !pinned || GO_ON.includes(atStart!);

function isRunning(userDataDir: string): boolean {
  if (process.platform === 'win32')
    return fs.existsSync(path.join(userDataDir, 'lockfile'));
  try {
    // A link to `<host>-<pid>`. It stays behind when Chrome crashes.
    return process.kill(Number(fs.readlinkSync(path.join(userDataDir, 'SingletonLock')).split('-').pop()), 0);
  } catch {
    return false;
  }
}

// `directory` is the profile's folder in there. Without one, Chrome takes the profile that was used last.
function profilesOf(userDataDir: string, directory: string | undefined): { profile: string, open: string[] } {
  const profiles = readJson(userDataDir, 'Local State')?.profile;
  // `open`: those with a window. While Chrome doesn't run: those that had one when it quit.
  return { profile: directory ?? profiles?.last_used ?? 'Default', open: profiles?.last_active_profiles ?? [] };
}

// For a profile that is loaded, but has no window.
export function mayOpenFirstWindow(userDataDir: string, directory: string | undefined): boolean {
  const settings = settingsOf(userDataDir, profilesOf(userDataDir, directory).profile);
  return !!settings && losesNothing(settings);
}

// Whether Chrome may load a profile without a window, for the extension to open one. If the profile is open, that does
// nothing.
export function mayLoadWithoutWindow(userDataDir: string, directory: string | undefined): boolean {
  const { profile, open } = profilesOf(userDataDir, directory);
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
