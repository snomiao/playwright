// Copyright (c) 2026 rechrome contributors.
// SPDX-License-Identifier: Apache-2.0

// One Chrome tab group for all sessions of a project. The group only shows what belongs together: which session has a tab
// is in the list (`ownedTabs.ts`), never in the group.
//
// Every change to these groups goes through one queue, so that sessions that start together share one group.

import { NO_GROUP, currentId, getTab, isClosingGroup, within } from './ownedTabs';
import { debugLog } from './relayConnection';

import type { GivenTab, OwnedTab, RechSession } from './ownedTabs';

export const GROUP_COLOR = 'green';
export const MAX_GROUP_TITLE_LEN = 24;

// A connected session.
export type Member = { readonly session: RechSession; readonly title: string; readonly closed: boolean; groupId: number | null };
type Store = {
  tabs: ReadonlyMap<number, OwnedTab>;
  given: ReadonlyMap<number, GivenTab>;
  keptFrom: ReadonlyMap<number, string>;
  going: ReadonlySet<number>;
  driverOf(tabId: number): string | undefined;
  setGroup(tabId: number, groupId: number): void;
  keep(tabId: number): void;
  save(): Promise<void>;
};
type LostTab = { tabId: number; lostAt?: number };
// `isCalled`: Chrome has been told.
type Move = { tabIds: number[]; isCalled: boolean };

// A call to Chrome can stay pending, and must not hold up the other sessions for longer than this.
const STEP_MS = 5_000;
const TITLE_MS = 2_000;
const LATER_MS = 5_000;
const TOO_LONG = 'Chrome takes too long';
const DRAGGING = 'user may be dragging a tab';
// The group went away with its last tab after we looked.
const VANISHED = 'No group with id';
// A tab closed after we looked. Chrome then leaves the others where they are, too.
const CLOSED = 'No tab with id';

const says = (error: any, ...messages: string[]) => messages.some(message => error?.message?.includes(message));

// Chrome throws "user may be dragging a tab" while a drag is in progress.
// Retry with backoff until it clears (or we give up).
export async function retryOnDrag(fn: () => Promise<void>, ...alsoOn: string[]): Promise<void> {
  const delays = [0, 100, 200, 400, 800];
  let lastError: unknown;
  for (const delay of delays) {
    if (delay)
      await new Promise(resolve => setTimeout(resolve, delay));
    try {
      await fn();
      return;
    } catch (error: any) {
      if (!says(error, DRAGGING, ...alsoOn))
        throw error;
      lastError = error;
    }
  }
  throw lastError;
}

export class ProjectGroups {
  private _members = new Set<Member>();
  private _queue: Promise<unknown> = Promise.resolve();
  // What we called a group. One with another title was renamed by the user.
  private _titles = new Map<number, string>();
  // Groups that we made for waiting tabs. Chrome may not show it yet.
  private _closing = new Set<number>();
  // Those of them that don't look like it yet.
  private _unmarked = new Set<number>();
  // What is on its way, the oldest first. One that Chrome has not answered in time may still happen.
  private _moves = new Set<Move>();

  constructor(private _store: Store) {}

  join(member: Member): void {
    this._members.add(member);
  }

  // Its own tabs are the business of toClosing().
  leave(member: Member): void {
    this._members.delete(member);
    this.letGivenGo(member.session.session);
    // A step that is still running may only now find out which group it is.
    this._settleLater(member.session.session, () => member.groupId);
  }

  isLive(session: string): boolean {
    return [...this._members].some(m => m.session.session === session && !m.closed);
  }

  // Without a connection, nothing but the group says that a session had these tabs. They are only the user's again.
  letGivenGo(session: string): void {
    if (this.isLive(session))
      return;
    const groups = new Set<number>();
    for (const [tabId, given] of [...this._store.given]) {
      if (given.session !== session)
        continue;
      groups.add(given.groupId);
      this._store.keep(tabId);
    }
    groups.delete(NO_GROUP);
    for (const groupId of groups)
      this._settleLater(session, () => groupId);
  }

  // The sessions that are in the group, or will be again.
  sessionsIn(groupId: number): Set<string> {
    return new Set([
      ...[...this._members].filter(m => !m.closed && m.groupId === groupId).map(m => m.session.session),
      ...this._entries().filter(t => t.groupId === groupId).map(t => t.session),
    ]);
  }

  // Puts the session's tab into the project's group. `out`: Chrome doesn't let us now, but may later. `theirs`: the user
  // took it, so the session has to let go of it. The answer comes in one go with the last look at the tab.
  async put(member: Member, tabId: number): Promise<'in' | 'out' | 'theirs' | undefined> {
    const { session } = member.session;
    const isOurs = () => !member.closed && this._store.driverOf(tabId) === session;
    let from: number | undefined;
    let moved = false;
    let left: number | undefined;
    let isRefused = false;
    await this._run(isCurrent => retryOnDrag(async () => {
      const tab = await getTab(tabId);
      if (!tab || !isOurs())
        return;
      from = tab.groupId;
      // Not a group of the user's that the tab was picked from.
      const isGroupOurs = from !== NO_GROUP && this._entry(tabId)?.groupId === from;
      const target = await this._find(member, tab);
      if (!isCurrent())
        return;
      if (target !== undefined && target === tab.groupId) {
        member.groupId = target;
      } else {
        await this._move([tabId], target, tab.windowId, isCurrent, now => now.groupId === from && isOurs(), (groupId, isLate) => {
          // By now the project may have another group.
          if (isLate)
            return;
          member.groupId = groupId;
          moved = true;
          left = isGroupOurs ? from : undefined;
        });
      }
    }, VANISHED)).catch(error => {
      isRefused = !says(error, DRAGGING, TOO_LONG, VANISHED);
      debugLog('Error adding tab to group:', error);
    });
    if (member.groupId !== null) {
      const { groupId } = member;
      void this._do(() => this._retitle(groupId));
    }
    if (left !== undefined) {
      const groupId = left;
      this._settleLater(session, () => groupId);
    }

    const tab = await getTab(tabId);
    if (!tab || member.closed)
      return undefined;
    if (!isOurs())
      return 'theirs';
    if (tab.groupId === member.groupId) {
      this._store.setGroup(tabId, tab.groupId);
      return 'in';
    }
    // An earlier move that Chrome was late with is not the user's doing.
    const entry = this._entry(tabId);
    const isOurDoing = tab.groupId !== NO_GROUP && (entry?.moving || entry?.groupId === tab.groupId);
    if (!moved && (from === undefined || tab.groupId === from || isOurDoing))
      return isRefused ? undefined : 'out';
    this._store.keep(tabId);
    return 'theirs';
  }

  // Tabs of a lost session go to a "closing" group of its own, one per window. The others in the project's group stay.
  async toClosing(lost: LostTab[]): Promise<void> {
    const asked = lost.map(({ tabId, lostAt }) => ({ tabId, lostAt }));
    const left = new Map<string, { session: string, groupId: number }>();
    await this._do(isCurrent => retryOnDrag(async () => {
      // Its session may be back, or lost once more, and the user may have taken it.
      const isWaiting = (tab: chrome.tabs.Tab) => {
        const record = this._store.tabs.get(tab.id!);
        return record?.lostAt !== undefined && asked.some(t => currentId(t.tabId) === tab.id && t.lostAt === record.lostAt) && record.groupId === tab.groupId && !tab.pinned && !this._store.going.has(tab.id!);
      };
      const parts = new Map<string, { session: string, windowId: number, tabIds: number[] }>();
      for (const { tabId, lostAt } of asked) {
        const tab = await getTab(tabId);
        const record = tab && this._store.tabs.get(tab.id!);
        if (!tab || !record || tab.groupId === NO_GROUP)
          continue;
        // A popup that Chrome had just created right in the group.
        if (record.groupId === NO_GROUP && record.lostAt === lostAt && this._groupsOf(record.project?.key).includes(tab.groupId))
          this._store.setGroup(tab.id!, tab.groupId);
        if (!isWaiting(tab) || await this._isClosing(tab.groupId))
          continue;
        const { session } = record;
        left.set(`${session} ${tab.groupId}`, { session, groupId: tab.groupId });
        const part = `${session} ${tab.windowId}`;
        if (!parts.has(part))
          parts.set(part, { session, windowId: tab.windowId, tabIds: [] });
        parts.get(part)!.tabIds.push(tab.id!);
      }
      for (const { session, windowId, tabIds } of parts.values()) {
        const target = await this._closingGroupOf(session, windowId);
        if (!isCurrent())
          return;
        await this._move(tabIds, target, windowId, isCurrent, isWaiting, groupId => {
          this._closing.add(groupId);
          this._unmarked.add(groupId);
        });
      }
      for (const groupId of this._unmarked) {
        await within(chrome.tabGroups.update(groupId, { color: 'grey', title: 'closing' }), TITLE_MS).catch(error => {
          if (says(error, DRAGGING))
            throw error;
        });
        this._unmarked.delete(groupId);
      }
      for (const { session, groupId } of left.values()) {
        if (isCurrent())
          await this._settle(session, groupId);
      }
    }, VANISHED, CLOSED));
  }

  private _entries(): (OwnedTab | GivenTab)[] {
    return [...this._store.tabs.values(), ...this._store.given.values()];
  }

  // Never by title or colour: the user may have a group that looks the same. Those of connected sessions come first, and
  // the ones where only `self` has tabs last.
  private _groupsOf(key: string | undefined, self?: string): number[] {
    if (key === undefined)
      return [];
    return [
      ...[...this._members].filter(m => m.session.project?.key === key).map(m => m.groupId ?? NO_GROUP),
      ...[...this._store.tabs.values()].filter(t => t.project?.key === key).sort((a, b) => Number(a.session === self) - Number(b.session === self)).map(t => t.groupId),
    ].filter(groupId => groupId !== NO_GROUP);
  }

  // A session stays in its group, wherever the user puts that. One that starts goes to the project's group in its tab's window.
  private async _find(member: Member, tab: chrome.tabs.Tab): Promise<number | undefined> {
    const home = member.groupId;
    const isAtHome = this._entries().some(t => t.session === member.session.session && t.groupId === home);
    const others = [...new Set(this._groupsOf(member.session.project?.key, member.session.session))].filter(groupId => groupId !== home);
    for (const groupId of home === null ? others : isAtHome ? [home, ...others] : [...others, home]) {
      const group = await chrome.tabGroups.get(groupId).catch(() => undefined);
      if (group && !this._closing.has(groupId) && !isClosingGroup(group) && (groupId === home || group.windowId === tab.windowId))
        return groupId;
    }
  }

  private async _closingGroupOf(session: string, windowId: number): Promise<number | undefined> {
    for (const groupId of new Set([...this._store.tabs.values()].filter(t => t.session === session && t.lostAt !== undefined).map(t => t.groupId))) {
      const group = groupId === NO_GROUP ? undefined : await chrome.tabGroups.get(groupId).catch(() => undefined);
      if (group?.windowId === windowId && await this._isClosing(groupId))
        return groupId;
    }
  }

  private async _isClosing(groupId: number): Promise<boolean> {
    if (this._closing.has(groupId))
      return true;
    const group = await chrome.tabGroups.get(groupId).catch(() => undefined);
    return !!group && isClosingGroup(group);
  }

  // Without `target`, into a new group. `isStillSo` has the last word on each tab, `onMoved` hears the group's id at once.
  // If Chrome answers after the step was given up, this still sees to where the tabs are now.
  private async _move(tabIds: number[], target: number | undefined, windowId: number, isCurrent: () => boolean, isStillSo: (tab: chrome.tabs.Tab) => boolean, onMoved: (groupId: number, isLate: boolean) => void): Promise<void> {
    // Written down first: if Chrome stops the worker now, the next one would take this for the user's doing.
    const move: Move = { tabIds: [...tabIds], isCalled: false };
    this._moves.add(move);
    for (const tabId of tabIds) {
      const entry = this._entry(tabId);
      if (entry)
        entry.moving = true;
    }
    await this._store.save();
    const tabs = await Promise.all(tabIds.map(getTab));
    if (!isCurrent())
      return;
    const ready = tabs.filter(tab => !!tab).filter(isStillSo).map(tab => tab.id!);
    let groupId: number | undefined;
    let failed: { error: unknown } | undefined;
    move.isCalled = true;
    try {
      if (ready.length)
        groupId = await chrome.tabs.group(target === undefined ? { tabIds: ready as [number], createProperties: { windowId } } : { tabIds: ready as [number], groupId: target });
    } catch (error) {
      failed = { error };
    }
    const isLate = !isCurrent();
    if (groupId !== undefined)
      onMoved(groupId, isLate);
    const lost: LostTab[] = [];
    const left = new Map<number, string>();
    for (const tabId of tabIds) {
      const tab = await getTab(tabId);
      // Chrome has answered a later move of this tab.
      if (!move.tabIds.includes(tabId))
        continue;
      this._drop(move, tabId);
      if (tab && groupId !== undefined && ready.includes(tab.id!)) {
        // Chrome does one after the other, so it won't do an earlier one any more.
        for (const earlier of [...this._moves].slice(0, [...this._moves].indexOf(move)))
          this._drop(earlier, tabId);
      }
      // Looked up again: meanwhile the session may have come back, which makes a new entry.
      const entry = this._entry(tabId);
      if (!entry)
        continue;
      const isMoving = this._isMoving(tabId);
      if (!isMoving)
        delete entry.moving;
      if (!tab)
        continue;
      if (groupId !== undefined && tab.groupId === groupId) {
        if (entry.groupId !== NO_GROUP)
          left.set(entry.groupId, entry.session);
        left.set(groupId, entry.session);
        if ('lostAt' in entry && entry.lostAt !== undefined)
          lost.push({ tabId: tab.id!, lostAt: entry.lostAt });
        entry.groupId = groupId;
      // The user took it. While it was being moved, nobody else looked at that.
      } else if (!isMoving && (groupId !== undefined && ready.includes(tab.id!) || 'lostAt' in entry && entry.lostAt !== undefined && tab.groupId !== entry.groupId)) {
        this._store.keep(tab.id!);
      }
    }
    this._moves.delete(move);
    void this._store.save();
    if (failed)
      throw failed.error;
    // Nobody waits for this step any more, so the rest of its work is still to do. A tab whose session is back goes home
    // by itself.
    if (isLate) {
      void this.toClosing(lost);
      for (const [leftId, session] of left)
        this._settleLater(session, () => leftId);
    }
  }

  private _isMoving(tabId: number): boolean {
    return [...this._moves].some(move => move.tabIds.some(id => currentId(id) === currentId(tabId)));
  }

  private _drop(move: Move, tabId: number): void {
    move.tabIds = move.tabIds.filter(id => currentId(id) !== currentId(tabId));
  }

  private _entry(tabId: number): OwnedTab | GivenTab | undefined {
    const id = currentId(tabId);
    return this._store.tabs.get(id) ?? this._store.given.get(id);
  }

  private _settleLater(session: string, group: () => number | null): void {
    void this._do(() => retryOnDrag(async () => {
      const groupId = group();
      if (groupId !== null)
        await this._settle(session, groupId);
    }, CLOSED));
  }

  // After a session has left the group: what it had of the user's goes out, and with the last session everything does.
  // In a "closing" group, nothing of the user's stays.
  private async _settle(session: string, groupId: number): Promise<void> {
    const isClosing = await this._isClosing(groupId);
    const tabs = await chrome.tabs.query({ groupId });
    const isUsed = !!this.sessionsIn(groupId).size;
    const theirs = tabs.map(tab => tab.id!).filter(tabId => this._store.driverOf(tabId) === undefined && (isClosing || !isUsed || this._store.keptFrom.get(tabId) === session));
    if (theirs.length)
      await chrome.tabs.ungroup(theirs as [number]);
    if (isUsed && !isClosing)
      void this._do(() => this._retitle(groupId));
  }

  private async _retitle(groupId: number): Promise<void> {
    await retryOnDrag(async () => {
      const group = await chrome.tabGroups.get(groupId).catch(() => undefined);
      const known = this._titles.get(groupId);
      if (!group || isClosingGroup(group) || known !== undefined && group.title !== known)
        return;
      const title = this._titleOf(groupId);
      if (title === undefined || title === known)
        return;
      await within(chrome.tabGroups.update(groupId, known === undefined ? { color: GROUP_COLOR, title } : { title }), TITLE_MS);
      this._titles.set(groupId, title);
    });
  }

  private _titleOf(groupId: number): string | undefined {
    const count = this.sessionsIn(groupId).size;
    const members = [...this._members].filter(m => !m.closed && m.groupId === groupId);
    // One that is lost or not back yet keeps the title that is there.
    if (count < 2)
      return members[0]?.title;
    const { project } = members[0]?.session ?? [...this._store.tabs.values()].find(t => t.groupId === groupId) ?? {};
    const suffix = ` (${count})`;
    return project && project.name.slice(0, MAX_GROUP_TITLE_LEN - suffix.length) + suffix;
  }

  // One step after the other. When one takes too long, the next one starts, and `isCurrent` tells the late one to stop.
  private async _run(step: (isCurrent: () => boolean) => Promise<void>): Promise<void> {
    const done = this._queue.then(async () => {
      let isCurrent = true;
      try {
        if (!await within(step(() => isCurrent).then(() => true), STEP_MS))
          throw new Error(TOO_LONG);
      } finally {
        isCurrent = false;
        for (const move of [...this._moves].filter(m => !m.isCalled)) {
          this._moves.delete(move);
          for (const tabId of move.tabIds.filter(id => !this._isMoving(id)))
            delete this._entry(tabId)?.moving;
        }
      }
    });
    this._queue = done.catch(() => {});
    await done;
  }

  // For what no session waits for. If the user drags a tab all the while, once more a little later.
  private async _do(step: (isCurrent: () => boolean) => Promise<void>, isAgain = false): Promise<void> {
    await this._run(step).catch(error => {
      if (!isAgain && says(error, DRAGGING, TOO_LONG))
        setTimeout(() => void this._do(step, true), LATER_MS);
      else
        debugLog('Error updating the tab groups:', error);
    });
  }
}
