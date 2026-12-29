// Tab scope: only tabs in a tab group titled GROUP_TITLE ("cctether") may be used (SPEC D10).
// Membership is checked from the live tab/group state on every call, never cached (SPEC §11.5).

import { GROUP_TITLE } from '../shared/contract.js';
import { ToolError, pausedError } from './tools/errors.js';
import { say, join, own, site } from './said.js';
import { madeByUs } from './careful.js';

const GROUP_COLOR = 'cyan';
const NO_GROUP = -1; // chrome.tabGroups.TAB_GROUP_ID_NONE

const HOW_TO_SHARE = say`(cctether toolbar button → "Share this tab", or drag it into the "cctether" tab group)`;

// ---------------------------------------------------------------------------------------------
// Restricted pages

const RESTRICTED_SCHEMES = new Set([
  'chrome:', 'chrome-extension:', 'chrome-untrusted:', 'chrome-search:', 'chrome-devtools:',
  'devtools:', 'edge:', 'brave:', 'opera:', 'vivaldi:', 'view-source:', 'chrome-error:',
]);

/** Pages the debugger may not (or must not) touch. */
export async function isRestrictedUrl(url) {
  if (!url) return false;
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol === 'about:') return u.pathname !== 'blank';
  if (RESTRICTED_SCHEMES.has(u.protocol)) return true;
  if (u.protocol === 'file:') {
    try { return !(await chrome.extension.isAllowedFileSchemeAccess()); } catch { return true; }
  }
  const host = u.hostname.toLowerCase();
  if (host === 'chromewebstore.google.com') return true;
  if (host === 'chrome.google.com' && u.pathname.startsWith('/webstore')) return true;
  if (host === 'microsoftedge.microsoft.com' && u.pathname.startsWith('/addons')) return true;
  return false;
}

export function restrictedMessage(url) {
  let what = say`this kind of page`;
  try {
    const u = new URL(url);
    if (u.protocol === 'file:') {
      return say`Local files (file://) are not available: the user has not turned on "Allow access to file URLs" for cctether on chrome://extensions.`;
    }
    what = u.protocol === 'https:' || u.protocol === 'http:' ? say`${site(u.host)} (the extension store)` : say`${own(u.protocol)}// pages`;
  } catch { /* keep default */ }
  return say`Chrome does not let extensions control ${what}. Use a normal web page (http/https) instead.`;
}

// ---------------------------------------------------------------------------------------------
// Membership

/** Is this tab in a group titled "cctether"? */
export async function isShared(tab) {
  if (!tab || tab.groupId === undefined || tab.groupId === NO_GROUP) return false;
  try {
    const g = await chrome.tabGroups.get(tab.groupId);
    return g.title === GROUP_TITLE;
  } catch {
    return false;
  }
}

async function sharedGroups(windowId) {
  const groups = await chrome.tabGroups.query(windowId === undefined ? {} : { windowId });
  return groups.filter((g) => g.title === GROUP_TITLE);
}

/** All tabs currently in a cctether group, in window/tab order. */
export async function sharedTabs() {
  const groups = await sharedGroups();
  if (!groups.length) return [];
  const ids = new Set(groups.map((g) => g.id));
  const tabs = await chrome.tabs.query({});
  return tabs.filter((t) => ids.has(t.groupId));
}

export async function countSharedTabs() {
  return (await sharedTabs()).length;
}

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    throw new ToolError('no_tab', say`There is no tab with id ${tabId} (it may have been closed). Call list_tabs to see the shared tabs.`);
  }
}

// ---------------------------------------------------------------------------------------------
// Current tab: the one a call without `tab` uses, kept for each Claude Code session, so that two
// sessions don't act in each other's tabs (SPEC §5.2). Calls from a service that doesn't say
// which session they come from (before 0.11.0) share one entry, under ''.
// The agents of one session can't be told apart: once it has used more than one tab, its calls must
// say which (inUse, resolveTab).

const CURRENT_KEY = 'currentTabs'; // chrome.storage.session: [[session id, tab id or null, [used tab ids]], …], as in `current`
const MAX_SESSIONS = 100;
/**
 * The one used longest ago first. order: that of the call that chose the tab. An entry outlives its
 * tab: the session is told that it is gone, rather than sent to another one. tabId null: it closed
 * its tab itself, so it has none; order is then that of the closing call. used: every tab the session
 * has used, also ones that are gone by now (only those still shared count).
 * @type {Map<string, { tabId: number | null, order: number, used: Set<number> }>}
 */
const current = new Map();
/** Tabs that calls under way are just choosing, by session: a tab id, or OPENING for one that has none yet. */
const choosing = new Map();
const OPENING = 'opening';
/** The session whose entry is the last one. */
let latest = null;
/** The new id of each tab that Chrome has given another one. */
const replacedBy = new Map();
/** Everything below waits for the entries of an earlier service-worker instance. */
const currentLoaded = loadCurrent();

async function loadCurrent() {
  let saved = null;
  try { saved = (await chrome.storage.session.get(CURRENT_KEY))?.[CURRENT_KEY]; } catch { /* start empty */ }
  if (!Array.isArray(saved)) return;
  for (const e of saved) {
    if (typeof e?.[0] !== 'string') continue;
    current.set(e[0], { tabId: Number.isInteger(e[1]) ? e[1] : null, order: 0, used: new Set(Array.isArray(e[2]) ? e[2] : []) });
  }
  latest = [...current.keys()].pop() ?? null;
}

function saveCurrent() {
  const tabs = [...current].filter(([, e]) => e.tabId !== null || e.used.size).map(([id, e]) => [id, e.tabId, [...e.used]]);
  chrome.storage.session.set({ [CURRENT_KEY]: tabs }).catch(() => {});
}

/** The id a tab has now, if Chrome has given it another one. */
function idNow(tabId) {
  while (replacedBy.has(tabId)) tabId = replacedBy.get(tabId);
  return tabId;
}

/** Write a session's entry as the one used last. Saved if that, or a tab in it, is news. Returns it. */
function putCurrent(id, { tabId, order, used }) {
  const entry = { tabId: idNow(tabId), order, used: new Set([...used].map(idNow)) };
  const was = current.get(id);
  current.delete(id);
  current.set(id, entry);
  if (current.size > MAX_SESSIONS) current.delete(current.keys().next().value);
  if (was?.tabId !== entry.tabId || latest !== id || [...entry.used].some((t) => !was.used.has(t))) saveCurrent();
  latest = id;
  return entry;
}

/** The tab the session's calls use when they don't pass `tab`, or null. It may be gone by now. */
export async function currentTab(sessionId) {
  return (await inUse(sessionId)).tabId;
}

/** The session's current tab (or null), and the others it has used or is just choosing: both as of one moment. */
async function inUse(sessionId) {
  await currentLoaded;
  const id = sessionId ?? '';
  let e = current.get(id);
  if (e) e = putCurrent(id, e);
  const tabId = e?.tabId ?? null;
  const others = new Set([...(e?.used ?? []), ...(choosing.get(id) ?? []).map(idNow)]);
  others.delete(tabId);
  return { tabId, others };
}

/** Those of `others` that count: shared now, or just being opened. */
async function stillThere(others) {
  if (!others.size) return [];
  const shared = new Set((await sharedTabs()).map((t) => t.id));
  const there = new Set();
  for (let t of others) {
    // (Chrome may have given a tab another id since, or during the look, or both.)
    while (!shared.has(t) && replacedBy.has(t)) t = replacedBy.get(t);
    if (t === OPENING || shared.has(t)) there.add(t);
  }
  return [...there];
}

/** Has the session used other shared tabs besides its current one? Then a call without `tab` is refused. */
export async function usesSeveral(sessionId) {
  return sessionId != null && (await stillThere((await inUse(sessionId)).others)).length > 0;
}

/**
 * A call of the session begins to choose a tab: it counts as used from now on, before it is found
 * (or opened: no tabId). Returns what to call once it is the current one, or won't be.
 */
export function chooses(sessionId, tabId = OPENING) {
  const id = sessionId ?? '';
  if (!choosing.has(id)) choosing.set(id, []);
  const list = choosing.get(id);
  list.push(tabId);
  return () => {
    list.splice(list.indexOf(tabId), 1);
    if (!list.length && choosing.get(id) === list) choosing.delete(id);
  };
}

/** cur: the session's current tab, or null; more: the others it uses (stillThere). */
function severalError(cur, more) {
  const ids = [cur, ...more].filter(Number.isInteger).sort((a, b) => a - b).map((t) => say`tab ${t}`);
  if (more.includes(OPENING)) ids.push(say`one that is just being opened`);
  return new ToolError('no_tab', say`Not done: this session ${ids.length > 1 ? say`uses more than one tab` : say`has no current tab, but uses another one`} (${join(ids, ', ')}), so cctether can't tell which one you mean. `
    .and`From now on, pass \`tab\` in every call (list_tabs shows what is in each).`);
}

/**
 * Make a tab the session's current one, for a call that chose it. Calls overlap: the choice of the
 * call that started last (order) stands, whichever ends last. Returns whether this one does.
 */
export async function setCurrentTab(tabId, { sessionId = null, order = 0 } = {}) {
  await currentLoaded;
  const id = sessionId ?? '';
  const e = current.get(id);
  const used = [...(e?.used ?? []), tabId];
  if (e?.order > order) {
    putCurrent(id, { ...e, used });
    return false;
  }
  putCurrent(id, { tabId, order, used });
  return true;
}

/**
 * The session closed its current tab itself: it has none now (nothing to be told about). A call
 * that started before the closing one (order) and is still under way must not bring the tab back.
 */
export async function clearCurrentTab(tabId, { sessionId = null, order = 0 } = {}) {
  await currentLoaded;
  const id = sessionId ?? '';
  const e = current.get(id);
  if (e?.tabId === tabId) putCurrent(id, { ...e, tabId: null, order: Math.max(e.order, order) });
}

/**
 * Resolve the `tab` argument of a tool (SPEC §5.2 参数约定). Returns a chrome.tabs.Tab that is
 * shared. Throws ToolError no_tab / not_shared / bad_args. looks: the tool only looks at the page,
 * so a session without a current tab may start with the tab the user has in front. A session that
 * has used other tabs too must say which one, also to look: it may be several agents. What counts is
 * what it had used when the call came: a tab that another call chooses after that changes nothing.
 */
export async function resolveTab(tabArg, { sessionId = null, looks = true } = {}) {
  if (tabArg !== undefined && tabArg !== null) {
    if (!Number.isInteger(tabArg) || tabArg < 0) {
      throw new ToolError('bad_args', say`\`tab\` must be a tab id (an integer) from list_tabs.`);
    }
    const tab = await getTab(tabArg);
    if (!(await isShared(tab))) {
      throw new ToolError('not_shared', say`Tab ${tabArg} is not shared with cctether, so it can't be used. To use it, ask the user to share it ${HOW_TO_SHARE}, or open the page yourself with open_tab.`);
    }
    return tab;
  }
  const { tabId: cur, others } = await inUse(sessionId);
  if (sessionId != null && cur != null) {
    let tab = null;
    try { tab = await chrome.tabs.get(cur); } catch { /* closed */ }
    if (tab && await isShared(tab)) {
      const more = await stillThere(others);
      if (more.length) throw severalError(cur, more);
      return tab;
    }
    // Never quietly another tab instead: what this call is about is not there.
    throw new ToolError(tab ? 'not_shared' : 'no_tab', say`Not done: ${goneText(cur, tab)}. Call list_tabs, then pass \`tab\`.`);
  }
  const shared = await sharedTabs();
  if (!shared.length) {
    throw new ToolError('no_tab', say`No tab is shared with cctether yet. Open a page with open_tab, or ask the user to share a tab ${HOW_TO_SHARE}.`);
  }
  if (sessionId != null && !looks) {
    throw new ToolError('no_tab', say`Not done: cctether doesn't know which tab you mean. Call list_tabs, then pass \`tab\`.`);
  }
  if (cur != null) {
    const t = shared.find((x) => x.id === cur);
    if (t) return t;
  }
  let win = null;
  try { win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }); } catch { /* none */ }
  const first = (win && shared.find((t) => t.active && t.windowId === win.id)) || (shared.length === 1 ? shared[0] : null);
  if (first) {
    // Not if it has used, or is just choosing, another one.
    const more = sessionId == null ? [] : await stillThere(others);
    if (more.some((t) => t !== first.id)) throw severalError(null, more);
    return first;
  }
  throw new ToolError('no_tab', say`${shared.length} tabs are shared and none of them is the current tab. Call list_tabs and pass \`tab\`.`);
}

/** What became of a session's current tab: tab is what chrome.tabs says about it now, null if it is closed. */
export const goneText = (tabId, tab) => say`your current tab (tab ${tabId}) ${tab ? say`is no longer shared with cctether (it left the "cctether" tab group)` : say`was closed`}`;

// ---------------------------------------------------------------------------------------------
// Group changes (serialised so two calls can't create two groups in one window)

let groupLock = Promise.resolve();
function withGroupLock(fn) {
  const p = groupLock.then(fn, fn);
  groupLock = p.catch(() => {});
  return p;
}

/** Put a tab into its window's cctether group (created if missing). check(): called between the steps; it throws to stop there. */
async function addToGroup(tab, check = () => {}) {
  if (tab.pinned) await chrome.tabs.update(tab.id, { pinned: false });
  const [g] = await sharedGroups(tab.windowId);
  check();
  if (g) {
    await chrome.tabs.group({ groupId: g.id, tabIds: [tab.id] });
    return g.id;
  }
  const groupId = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
  check();
  await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: GROUP_COLOR });
  return groupId;
}

function groupError(e) {
  const msg = String(e?.message ?? e);
  if (/normal window/i.test(msg)) {
    return new ToolError('internal', say`Tabs in pop-up or app windows cannot be put in a tab group. Open the page in a normal browser window.`);
  }
  return new ToolError('internal', say`Could not put the tab into the cctether group: ${msg}`);
}

/** Put a tab into its window's cctether group (created if missing). */
export async function shareTab(tabId) {
  const tab = await getTab(tabId);
  const url = tab.pendingUrl || tab.url;
  if (await isRestrictedUrl(url)) throw new ToolError('restricted_url', restrictedMessage(url));
  if (await isShared(tab)) return;
  await withGroupLock(async () => {
    const fresh = await getTab(tabId);
    if (await isShared(fresh)) return;
    try { await addToGroup(fresh); } catch (e) { throw groupError(e); }
  });
}

/** Take a tab out of the cctether group. */
export async function unshareTab(tabId) {
  const tab = await getTab(tabId);
  if (!(await isShared(tab))) return;
  await withGroupLock(() => chrome.tabs.ungroup(tabId));
}

export async function tabInfo(tabId) {
  const tab = await getTab(tabId);
  return { shared: await isShared(tab), restricted: await isRestrictedUrl(tab.pendingUrl || tab.url) };
}

/**
 * Open a new tab in the cctether group: in the window that already has the group (preferring
 * the last-focused one), else the last-focused normal window, else a new window. Not for a call
 * the user has paused, or one that waited for others past its deadline. If the user pauses while it
 * is being opened, it stays as it is at that moment: not even closed.
 */
export async function openSharedTab(url, active, { paused = () => false, deadline = Infinity } = {}) {
  return withGroupLock(async () => {
    let last = null;
    try { last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }); } catch { /* none */ }
    if (last && last.type !== 'normal') last = null;
    const groups = await sharedGroups();
    const g = groups.find((x) => x.windowId === last?.id) ?? groups[0];
    const windowId = g ? g.windowId : last?.id;
    // Right before the tab is made, with nothing awaited in between.
    if (paused()) throw pausedError();
    if (Date.now() > deadline) throw new ToolError('busy', say`Not done: other tabs were being opened for so long that this call ran out of time. No tab was opened. Try again.`);
    let tab;
    if (windowId === undefined) {
      const w = await chrome.windows.create({ url, focused: !!active, type: 'normal' });
      tab = w.tabs[0];
    } else {
      tab = await chrome.tabs.create({ windowId, url, active: !!active });
    }
    madeByUs(tab.id);
    const check = () => { if (paused()) throw pausedError(); };
    try {
      check();
      if (g) await chrome.tabs.group({ groupId: g.id, tabIds: [tab.id] });
      else await addToGroup(tab, check);
      check();
    } catch (e) {
      if (paused()) throw await leftOpen(tab.id);
      await chrome.tabs.remove(tab.id).catch(() => {}); // rather than leave a blank tab behind
      throw groupError(e);
    }
    if (active) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    return chrome.tabs.get(tab.id);
  });
}

/** openSharedTab was stopped by a pause with the tab already there: what became of it. */
async function leftOpen(tabId) {
  const t = await chrome.tabs.get(tabId).catch(() => null);
  const state = !t ? say`It is closed by now.`
    : say`cctether loaded nothing in it and left it as it is: it is ${await isShared(t) ? say`in the cctether group` : say`not shared with cctether, so only the user can use or close it`}.`;
  const e = pausedError(say`Opened tab ${tabId}, but then the user paused cctether. ${state}`);
  e.tab = { id: tabId, title: '', url: '' };
  return e;
}

// ---------------------------------------------------------------------------------------------
// Change notifications (registered at module load so they work after a service-worker restart)

const changeCallbacks = new Set();
let debounceTimer = null;

function changed() {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    for (const cb of changeCallbacks) {
      try { cb(); } catch (e) { console.error('onSharedTabsChanged callback failed', e); }
    }
  }, 200);
}

/** Call cb() (debounced) whenever the set of shared tabs may have changed. */
export function onSharedTabsChanged(cb) {
  changeCallbacks.add(cb);
  return () => changeCallbacks.delete(cb);
}

// Counts events that can change which tabs are shared (not debounced). A check that reads a tab
// and its group in several calls compares it before and after, and starts again if it moved: a
// rename or a move during the reads can't be seen in the reads themselves (sharedNow).
let scopeEvents = 0;
export const scopeEventCount = () => scopeEvents;
const scopeChanged = () => { scopeEvents++; changed(); };

/**
 * Is this tab shared right now? { tab, shared }: tab is null if it is closed; shared is null if tab
 * groups change so often that it can't be told. Read are the tab, its group, then the tab again (it may
 * have left the group while the group was read). If a tab or group event came in meanwhile (a rename
 * keeps the group id), all of it again. stop() can throw, to end it.
 * Chrome can't check and change in one step: what remains is the time of one call.
 */
export async function sharedNow(tabId, stop = () => {}) {
  const get = () => chrome.tabs.get(tabId).catch(() => null);
  let tab = null;
  for (let i = 0; i < 5; i++) {
    const n = scopeEvents;
    const t = await get();
    const shared = !!t && await isShared(t);
    tab = t && await get();
    if (!tab) return { tab: null, shared: false };
    stop();
    if (!shared || tab.groupId !== t.groupId) return { tab, shared: false };
    if (scopeEvents === n) return { tab, shared: true };
  }
  return { tab, shared: null };
}

// A tab that was taken out of its group and put back at once looks the same as before when cctether
// gets to look at it. What was running on it is over all the same: the user has taken it away.
// Only the events tell: it is in a group again, or in another one, and has stayed in its window.
// (When a whole group moves to another window, each of its tabs leaves it and comes back too, but is
// detached from the window in between. Then nothing was taken away.)
/** The group each tab was in last, and whether it has left it since, as far as events told. */
const lastGroup = new Map();
const takenOut = new Set();
let returns = 0; // of all tabs together
const returnedAt = new Map(); // by tab, the last one's number
/** For cameBackSince: how many times tabs were taken out and put back until now. */
export const returnsSoFar = () => returns;
/** Was the tab taken out of its group and put back since returnsSoFar() was `since`? Whatever was begun before that must not go on. */
export const cameBackSince = (tabId, since) => (returnedAt.get(tabId) ?? 0) > since;
let returned = () => {};
/** cb(tabId) is called when that happens. (There is one listener: debugger.js.) */
export function onTabReturned(cb) { returned = cb; }

chrome.tabs.onCreated.addListener(changed);
chrome.tabs.onRemoved.addListener((tabId) => {
  takenOut.delete(tabId);
  lastGroup.delete(tabId);
  returnedAt.delete(tabId);
  scopeChanged();
});
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (!('groupId' in info)) {
    if ('url' in info) changed();
    return;
  }
  if (info.groupId === NO_GROUP) takenOut.add(tabId);
  else {
    const was = lastGroup.get(tabId);
    lastGroup.set(tabId, info.groupId);
    if (takenOut.delete(tabId) || (was !== undefined && was !== info.groupId)) {
      returnedAt.set(tabId, ++returns);
      returned(tabId);
    }
  }
  scopeChanged();
});
chrome.tabs.onAttached.addListener(scopeChanged);
chrome.tabs.onDetached.addListener((tabId) => {
  takenOut.delete(tabId);
  lastGroup.delete(tabId);
  scopeChanged();
});
chrome.tabs.onReplaced.addListener((tabId, oldId) => {
  scopeChanged();
  // The same tab under a new id: still the current one of whoever used it, or is just finding it.
  replacedBy.set(oldId, tabId);
  replacedBy.delete(tabId);
  currentLoaded.then(() => {
    for (const e of current.values()) {
      if (e.tabId === oldId) e.tabId = tabId;
      if (e.used.delete(oldId)) e.used.add(tabId);
    }
    saveCurrent();
  });
});
chrome.tabGroups.onCreated.addListener(scopeChanged);
chrome.tabGroups.onUpdated.addListener(scopeChanged);
chrome.tabGroups.onRemoved.addListener(scopeChanged);
