/**
 * Modified by rechrome contributors (2026); see MODIFICATIONS.md.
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

import { RelayConnection, answerInTime, debugLog } from './relayConnection';
import { isClosingGroup, isOwnPage } from './ownedTabs';
import { GROUP_COLOR as PLAYWRIGHT_GROUP_COLOR, MAX_GROUP_TITLE_LEN, retryOnDrag } from './projectGroups';
import { workerVersion } from './version';

import type { CloseReport, OwnedTabs, RechSession, TabPolicy } from './ownedTabs';
import type { Downloads } from './downloads';
import type { FrontTabs } from './frontTabs';
import type { Member } from './projectGroups';
import type { DownloadStart } from './relayConnection';

const PLAYWRIGHT_GROUP_TITLE = 'pw';
const NON_DEBUGGABLE_SCHEMES = ['chrome:', 'edge:', 'devtools:'];
const CONNECTED_BADGE = { text: '✓', color: '#4CAF50', title: 'Connected to Playwright client' };

export function isNonDebuggableUrl(url: string | undefined): boolean {
  return !!url && NON_DEBUGGABLE_SCHEMES.some(s => url.startsWith(s));
}

// First DNS label of an http(s) URL (e.g. "github.com" -> "github"), else undefined
// — used as the tab-group name when no client/agent name is supplied.
function urlDomain(url: string | undefined): string | undefined {
  if (!url)
    return undefined;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:')
      return undefined;
    return u.hostname.replace(/^www\./, '').split('.')[0];
  } catch {
    return undefined;
  }
}

// Builds a short (<=7 char) group title: client name, else first page's domain,
// else "pw". No marker — groups are identified by color for cleanup.
function groupTitle(clientName: string | undefined, seedUrl: string | undefined): string {
  return (clientName || urlDomain(seedUrl) || PLAYWRIGHT_GROUP_TITLE).slice(0, MAX_GROUP_TITLE_LEN);
}

// Ungroups Playwright groups (identified by color) left behind by a prior service
// worker. Note: a user's own green tab groups would also be ungrouped on SW restart.
// rechrome: groups with tabs of a recorded session are the business of OwnedTabs, and tabs that a client has stay.
export async function cleanupStalePlaywrightGroups(ownedTabs: OwnedTabs, isConnected: (tabId: number) => boolean): Promise<void> {
  try {
    await ownedTabs.ready;
    const groups = await chrome.tabGroups.query({ color: PLAYWRIGHT_GROUP_COLOR });
    const tabsPerGroup = await Promise.all(groups.map(g => chrome.tabs.query({ groupId: g.id })));
    const stale = tabsPerGroup.filter(tabs => !tabs.some(tab => ownedTabs.driverOf(tab.id!) !== undefined));
    const tabIds = stale.flat().map(t => t.id).filter((id): id is number => id !== undefined && !isConnected(id));
    if (tabIds.length)
      await chrome.tabs.ungroup(tabIds as [number, ...number[]]);
  } catch (error: any) {
    debugLog('Error cleaning up stale groups:', error);
  }
}

// The Playwright tab group for an active RelayConnection. The Chrome tab group
// is the single source of truth for which tabs the client targets:
//  - User drags a tab in/out → `_onTabGroupChanged` attaches/detaches.
//  - Relay attaches on its own (initial tab, popup, Target.createTarget) →
//    `_onTabAttached` pulls the new tab into the group, whose onUpdated event
//    flows back through `_onTabGroupChanged` for consistency.
// `_groupTabIds` caches group membership from Chrome events so hot-path checks
// in `_onTabUpdated` stay synchronous.
//
// rechrome: `owner` is set when rech opened the session. The tabs the session opened are then
// recorded in `owner.tabs`, which closes them if the session gets lost. Every other tab in the group
// is the user's: picked in the connect page, dragged in, or opened by a click of theirs.
//
// rechrome: when the session belongs to a project, the group is shared with the project's other sessions, so it says
// nothing about whose a tab is. The list in `owner.tabs` does, also for the user's tabs in there, and `_groupTabIds` has
// only the session's.
export type GroupOwner = { tabs: OwnedTabs; session: RechSession; relayUrl: string };
// The group that tabs of a lost session have waited in, and the user's tabs in there. In a project's group only those
// that the session had.
export type WaitingGroup = { id: number, theirs: chrome.tabs.Tab[] };
export type GroupOptions = {
  pickedByUser?: boolean;
  tookBack?: boolean;
  // Set when the session goes on in that group. A new one would be in the window that the user is working in, and take the tabs there.
  waitingGroup?: WaitingGroup;
  // Set when the session works in the background: the user then keeps the tab they have in front.
  frontTabs?: FrontTabs;
  downloads?: Downloads;
  // Set when the client may leave a link to its daemon.
  takeLink?: (link: unknown) => Promise<void>;
};
export type EndTabsParams = { keep?: boolean; skipVisible?: boolean; policy?: TabPolicy };
export type EndTabsReport = CloseReport & {
  // Tabs the user added to the session. They stay open.
  yours: number;
  // Tabs of the session that stay open because `keep` asked for it.
  kept: number;
};

export class ConnectedTabGroup implements Member {
  private _connection: RelayConnection;
  groupId: number | null = null;
  private _groupTabIds: Set<number> = new Set();
  private _onTabUpdatedListener: (tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void;
  private _onTabRemovedListener: (tabId: number) => void;
  private _onPageOpenedTabListener: (details: { sourceTabId: number, tabId: number, url: string }) => void;
  readonly title: string;
  private _selectedTabIds: Set<number>;
  // The tabs this connection put on the list. Another connection of the same session has its own.
  private _recorded = new Set<number>();
  closed = false;
  // One tab at a time: tabs that are attached together would each get a group of their own.
  private _grouping: Promise<void> = Promise.resolve();

  onclose?: () => void;

  static async waitingFor(tabs: chrome.tabs.Tab[], ownedTabs: OwnedTabs, session?: RechSession): Promise<WaitingGroup | undefined> {
    if (session?.project) {
      const theirs = await ownedTabs.givenTo(session.session);
      return tabs.length && theirs.length ? { id: theirs[0].groupId, theirs } : undefined;
    }
    const id = tabs.find(tab => tab.groupId > -1)?.groupId;
    if (id === undefined)
      return undefined;
    // The session was in a project before, with an older rech now. It leaves the others' group.
    if ([...ownedTabs.projects.sessionsIn(id)].some(other => other !== session?.session))
      return undefined;
    // Another one of the session's isn't theirs: takeBack() has refused it, as one that hangs.
    return { id, theirs: (await chrome.tabs.query({ groupId: id })).filter(tab => ownedTabs.driverOf(tab.id!) === undefined) };
  }

  constructor(connection: RelayConnection, selectedTabs: chrome.tabs.Tab[], clientName?: string, readonly owner?: GroupOwner, private _options: GroupOptions = {}) {
    const { waitingGroup } = _options;
    const project = owner?.session.project;
    this._connection = connection;
    this.title = groupTitle(clientName, selectedTabs[0].url);
    this._selectedTabIds = new Set(selectedTabs.map(tab => tab.id!));
    if (project) {
      owner.tabs.projects.join(this);
      connection.forwardsCreated = false;
    } else if (waitingGroup) {
      this.groupId = waitingGroup.id;
      this._groupTabIds = new Set([...selectedTabs.filter(tab => tab.groupId === waitingGroup.id), ...waitingGroup.theirs].map(tab => tab.id!));
      void retryOnDrag(() => this._endWaiting(waitingGroup.id)).catch(error => debugLog('Error updating the group:', error));
    }
    this._connection.onclose = () => this._onConnectionClose();
    this._connection.isOurGroup = groupId => groupId === this.groupId;
    this._connection.ontabcreated = (tabId: number) => this._recordTab(tabId);
    this._connection.ontabattached = (tabId: number) => this._onTabAttached(tabId);
    this._connection.ontabdetached = (tabId: number) => this._onTabDetached(tabId);
    this._connection.ondownload = (tabId, download) => this._onDownload(tabId, download);
    this._onTabUpdatedListener = this._onTabUpdated.bind(this);
    this._onTabRemovedListener = this._onTabRemoved.bind(this);
    this._onPageOpenedTabListener = this._onPageOpenedTab.bind(this);
    chrome.tabs.onUpdated.addListener(this._onTabUpdatedListener);
    chrome.tabs.onRemoved.addListener(this._onTabRemovedListener);
    // Seed the relay with the user-selected tab, then close out the initial
    // handshake. The relay holds Playwright-side CDP traffic until
    // `didInitialize` arrives, so it sees a fully populated tab model by the
    // time it handles `Target.setAutoAttach`.
    for (const tab of selectedTabs) {
      if (!_options.pickedByUser)
        this._recordTab(tab.id!);
      else if (project)
        owner.tabs.give(tab.id!, owner.session);
      this._connection.attachTab(tab);
    }
    for (const tab of waitingGroup?.theirs ?? []) {
      // The user may have taken it back meanwhile.
      if (project && owner.tabs.driverOf(tab.id!) !== owner.session.session)
        continue;
      if (!isNonDebuggableUrl(tab.url))
        this._connection.attachTab(tab);
      else if (project)
        this._addToGroup(tab.id!);
    }
    if (this.owner || _options.frontTabs)
      chrome.webNavigation.onCreatedNavigationTarget.addListener(this._onPageOpenedTabListener);
    this._connection.oncommand = (method, params) => this._onCommand(method, params);
    if (!this.owner) {
      this._connection.didInitialize();
      return;
    }
    this._connection.didInitialize([{
      version: workerVersion(),
      graceMs: this.owner.session.graceMs,
      tookBack: _options.tookBack ? selectedTabs.length : 0,
    }]);
  }

  // Only a session of rech's is in a project.
  get session(): RechSession {
    return this.owner!.session;
  }

  private async _onCommand(method: string, params: any): Promise<EndTabsReport | void> {
    if (method === 'rechrome.link' && this._options.takeLink)
      return await this._options.takeLink(params);
    if (method === 'rechrome.endTabs' && this.owner)
      return await this._endTabs(this.owner, params);
    throw new Error(`Unknown method: ${method}`);
  }

  private async _endTabs({ tabs, session }: GroupOwner, params: EndTabsParams): Promise<EndTabsReport> {
    const tabIds = tabs.ofSession(session.session);
    const yours = [...this._groupTabIds].filter(tabId => !tabs.has(tabId)).length;
    if (params.keep) {
      this._recorded.clear();
      for (const tabId of tabIds)
        tabs.keep(tabId);
      return { total: tabIds.length, closed: 0, failed: 0, visible: 0, blanked: false, yours, kept: tabIds.length };
    }
    this._connection.keepOpen = true;
    try {
      const report = await answerInTime<CloseReport>(this._connection, beforeTheLast => tabs.close(tabIds, {
        attached: tabId => this._connection.attachedTabs.has(tabId),
        policy: params.policy,
        skipVisible: params.skipVisible,
        // The connection may end before this is done, and the session may open again and take back what is left.
        check: tab => this.closed && !tabs.isWaiting(tab.id!) ? 'theirs' : undefined,
      }, beforeTheLast));
      return { ...report, yours, kept: 0 };
    } finally {
      this._connection.keepOpen = false;
      // rech ends the session right after this answer. If it does not, nothing is left to drive.
      setTimeout(() => {
        if (!this._connection.attachedTabs.size)
          this.close('closed by command');
      }, 2_000);
    }
  }

  // The user disconnected on the status page: what is open is theirs to keep.
  keepTabs(): void {
    this._recorded.clear();
    for (const tabId of this.owner?.tabs.ofSession(this.owner.session.session) ?? [])
      this.owner?.tabs.keep(tabId);
  }

  connectedTabIds(): number[] {
    return [...this._groupTabIds];
  }

  // Whether the session gets its tabs back after a reload of the extension. One that the user picked isn't on the list.
  get comesBack(): boolean {
    return !this._options.pickedByUser && !!this._recorded.size;
  }

  // Whether this client has the tab. Unlike connectedTabIds(), from the start: attaching and grouping take a moment.
  holds(tabId: number): boolean {
    return this._selectedTabIds.has(tabId) || this._groupTabIds.has(tabId) || this._connection.attachedTabs.has(tabId);
  }

  close(reason: string): void {
    this._connection.close(reason);
  }

  private _recordTab(tabId: number): void {
    if (!this.owner)
      return;
    this._recorded.add(tabId);
    this.owner.tabs.add(tabId, this.owner.session);
    if (this._groupTabIds.has(tabId))
      this.owner.tabs.setGroup(tabId, this.groupId!);
    // The client went away while Chrome was creating the tab.
    if (this.closed)
      void this.owner.tabs.lost(this.owner.session.session, [tabId], this.groupId ?? undefined);
  }

  // A page opened a tab: a popup, or a link with target=_blank. Chrome puts it in the page's own group,
  // so it looks like one the user dragged in, and names the tab in front as its opener, so only this
  // event says where it came from.
  private _onPageOpenedTab({ sourceTabId, tabId, url }: { sourceTabId: number, tabId: number, url: string }): void {
    const { owner, _connection: { attachedTabs, isActing } } = this;
    const project = owner?.session.project;
    // In a project's group, only this event brings the tab to its session: for the others it is another session's. The
    // page that opened it may have been opened a moment ago itself, and not be attached yet. In one that still waits, as
    // it didn't answer when the session came back, only the user can have opened something.
    if (!attachedTabs.has(sourceTabId) && !(project && owner.tabs.driverOf(sourceTabId) === owner.session.session && !owner.tabs.isWaiting(sourceTabId)))
      return;
    if (project) {
      if (!isActing)
        owner.tabs.give(tabId, owner.session);
      void this._attachOpened(tabId);
    }
    if (!isActing)
      return;
    void this._onTabForDownload(sourceTabId, tabId, url);
    this._recordTab(tabId);
    if (!project)
      void this._noticeGroup(tabId);
    // Chrome opens it in front. Whoever is watching the page that opened it goes along.
    void this._options.frontTabs?.giveBack(tabId, sourceTabId);
  }

  private async _attachOpened(tabId: number): Promise<void> {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab || this.closed || isOwnPage(tab) || this.owner!.tabs.driverOf(tabId) !== this.session.session)
      return;
    if (isNonDebuggableUrl(tab.url))
      this._addToGroup(tabId);
    else
      this._connection.attachTab(tab);
  }

  // Playwright gets a file from the browser itself, which an extension can't have. So the client is told where Chrome puts it.
  private _onDownload(tabId: number, download: DownloadStart): void {
    const { downloads } = this._options;
    if (!downloads)
      return;
    void this._tellDownload(tabId, download, downloads.ofTab(tabId, download.url).then(id => downloads.fileOf(id, () => this.closed)));
  }

  private async _onTabForDownload(sourceTabId: number, tabId: number, url: string): Promise<void> {
    const { downloads } = this._options;
    const id = await downloads?.ofNewTab(tabId, url);
    if (!downloads || id === undefined)
      return;
    // Its name is there a moment later, unless Chrome asks for one.
    const suggestedFilename = await downloads.nameOf(id, () => this.closed).catch(() => 'download');
    await this._tellDownload(sourceTabId, { guid: crypto.randomUUID(), url, suggestedFilename }, downloads.fileOf(id, () => this.closed));
  }

  private async _tellDownload(tabId: number, download: DownloadStart, file: Promise<string>): Promise<void> {
    this._connection.notify('rechrome.downloadStarted', { tabId, ...download });
    const end = await file.then(path => ({ path }), error => ({ error: error.message as string }));
    this._connection.notify('rechrome.downloadEnded', { guid: download.guid, ...end });
  }

  // A tab that Chrome creates right in the group need not get an event about it, or got it before it was recorded.
  private async _noticeGroup(tabId: number): Promise<void> {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (tab && !this.closed && this.groupId !== null && tab.groupId === this.groupId && !this._groupTabIds.has(tabId))
      this._onTabGroupChanged(tabId, tab);
  }

  private _onTabUpdated(tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab): void {
    if (changeInfo.groupId !== undefined)
      this._onTabGroupChanged(tabId, tab);
    if (changeInfo.url === undefined)
      return;
    // Chrome resets per-tab badge state on navigation, so re-apply it.
    if (this._connection.attachedTabs.has(tabId))
      void this._updateBadge(tabId, CONNECTED_BADGE);
    else if (this._groupTabIds.has(tabId) && !isNonDebuggableUrl(changeInfo.url))
      this._connection.attachTab(tab);
  }

  // Single entry point for group membership changes, whether the user dragged
  // or we grouped the tab ourselves. Attaches on entry (if debuggable) and
  // detaches on exit; a chrome:// tab stays in the group until it navigates
  // (handled in _onTabUpdated).
  private _onTabGroupChanged(tabId: number, tab: chrome.tabs.Tab): void {
    const inOurGroup = this.groupId !== null && tab.groupId === this.groupId;
    const wasInGroup = this._groupTabIds.has(tabId);
    if (inOurGroup === wasInGroup)
      return;
    if (inOurGroup) {
      if (this.owner && !this._mayEnter(this.owner, tab))
        return;
      this._groupTabIds.add(tabId);
      this.owner?.tabs.setGroup(tabId, tab.groupId);
      if (!isNonDebuggableUrl(tab.url))
        this._connection.attachTab(tab);
    } else {
      this._groupTabIds.delete(tabId);
      // Not the user: Chrome was late with a move of ours that we had given up.
      if (this.owner?.session.project && tab.groupId > -1 && this.owner.tabs.isMoving(tabId))
        this._addToGroup(tabId);
      else
        void this._onTabLeftGroup(tabId);
    }
  }

  // rechrome: no session gets the tab of another one because it is in its group.
  private _mayEnter({ tabs, session }: GroupOwner, tab: chrome.tabs.Tab): boolean {
    if (session.project && tabs.mayTake(tab, session.session))
      tabs.give(tab.id!, session);
    const driver = tabs.driverOf(tab.id!);
    return driver === session.session || driver === undefined && !session.project;
  }

  // rechrome: Chrome also takes a tab out of its group when it closes it. The tab is gone by now then,
  // and the debugger's detach event reports it.
  private async _onTabLeftGroup(tabId: number): Promise<void> {
    if (!await chrome.tabs.get(tabId).catch(() => undefined) || this._groupTabIds.has(tabId))
      return;
    this._letGo(tabId);
  }

  // The user took the tab.
  private _letGo(tabId: number): void {
    this._recorded.delete(tabId);
    if (this.owner?.session.project)
      this._selectedTabIds.delete(tabId);
    // They may have given it to another session.
    if ([undefined, this.owner?.session.session].includes(this.owner?.tabs.driverOf(tabId)))
      this.owner?.tabs.keep(tabId);
    if (this._connection.attachedTabs.has(tabId))
      this._connection.detachTab(tabId);
  }

  private _onTabRemoved(tabId: number): void {
    this._recorded.delete(tabId);
    this._groupTabIds.delete(tabId);
  }

  private _onTabAttached(tabId: number): void {
    void this._updateBadge(tabId, CONNECTED_BADGE);
    this._addToGroup(tabId);
  }

  private _addToGroup(tabId: number): void {
    this._grouping = this._grouping.then(() => this.owner?.session.project ? this._addTabToProject(this.owner, tabId) : this._addTabToGroup(tabId));
  }

  // The debugger detached (drag-out, tab close, or external action). Clear the
  // badge but leave the tab in the group — the user's intent is still there,
  // and a subsequent navigation will re-attach via _onTabUpdated.
  private _onTabDetached(tabId: number): void {
    void this._updateBadge(tabId, { text: '' });
  }

  private _onConnectionClose(): void {
    this.closed = true;
    chrome.tabs.onUpdated.removeListener(this._onTabUpdatedListener);
    chrome.tabs.onRemoved.removeListener(this._onTabRemovedListener);
    chrome.webNavigation.onCreatedNavigationTarget.removeListener(this._onPageOpenedTabListener);
    // The session's own tabs stay in their group while they wait for it to come back.
    const groupTabs = [...this._groupTabIds].filter(tabId => !this.owner?.tabs.has(tabId));
    for (const tabId of groupTabs)
      this.owner?.tabs.keep(tabId);
    this._groupTabIds.clear();
    if (this.owner?.session.project)
      this.owner.tabs.projects.leave(this);
    void this.owner?.tabs.lost(this.owner.session.session, this._recorded, this.groupId ?? undefined);
    if (groupTabs.length && !this.owner?.session.project) {
      retryOnDrag(() => chrome.tabs.ungroup(groupTabs as [number, ...number[]])).catch(error => {
        debugLog('Error ungrouping tabs on close:', error);
      });
    }
    this.onclose?.();
  }

  private async _endWaiting(groupId: number): Promise<void> {
    if (isClosingGroup(await chrome.tabGroups.get(groupId)))
      await chrome.tabGroups.update(groupId, { color: PLAYWRIGHT_GROUP_COLOR, title: this.title });
  }

  private async _updateBadge(tabId: number, { text, color, title }: { text: string; color?: string, title?: string }): Promise<void> {
    try {
      await Promise.all([
        chrome.action.setBadgeText({ tabId, text }),
        chrome.action.setTitle({ tabId, title: title || '' }),
        color ? chrome.action.setBadgeBackgroundColor({ tabId, color }) : Promise.resolve(),
      ]);
    } catch (error: any) {
      // Ignore errors as the tab may be closed already.
    }
  }

  private async _addTabToProject({ tabs }: Pick<GroupOwner, 'tabs'>, tabId: number): Promise<void> {
    if (this.closed || this._groupTabIds.has(tabId))
      return;
    const place = await tabs.projects.put(this, tabId);
    if (this.closed)
      return;
    if (place === 'in')
      this._groupTabIds.add(tabId);
    else if (place === 'theirs')
      this._letGo(tabId);
    else if (place === 'out')
      setTimeout(() => void this._addTabToProject({ tabs }, tabId), 5_000);
  }

  // Moves an already-attached tab into our Chrome tab group, creating it on
  // first use. `_groupTabIds` is updated after the await so an onUpdated event
  // that arrives concurrently (`groupId` still null, wasInGroup still false)
  // becomes a harmless no-op rather than taking the drag-out branch.
  private async _addTabToGroup(tabId: number): Promise<void> {
    if (this.closed || this._groupTabIds.has(tabId))
      return;
    try {
      const isNew = this.groupId === null;
      await retryOnDrag(async () => {
        if (this.groupId === null) {
          const { windowId } = await chrome.tabs.get(tabId);
          this.groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
          await chrome.tabGroups.update(this.groupId, { color: PLAYWRIGHT_GROUP_COLOR, title: this.title });
        } else {
          await chrome.tabs.group({ groupId: this.groupId, tabIds: [tabId] });
        }
      });
      if (this.closed && this._recorded.has(tabId)) {
        await this.owner!.tabs.lostWhileGrouping(tabId, this.owner!.session, this.groupId!);
        return;
      }
      this._groupTabIds.add(tabId);
      this.owner?.tabs.setGroup(tabId, this.groupId!);
      // rechrome: a page may have opened a tab in the group before we knew the group's id.
      for (const tab of isNew ? await chrome.tabs.query({ groupId: this.groupId! }) : []) {
        if (!this.closed)
          this._onTabGroupChanged(tab.id!, tab);
      }
    } catch (error: any) {
      debugLog('Error adding tab to group:', error);
    }
  }
}
