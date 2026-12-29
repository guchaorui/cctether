// Which tabs are in careful mode (SPEC §5.2), where only known words of a page are handed over. A tab
// that is stays so until it is closed; there is no way to turn it off. Three ways lead there:
// careful_mode or open_tab said so; a careful tab opened it; or it is a copy of a careful one
// (duplicated, or closed and opened again by the user), which Chrome makes with its exact address.
//
// What is known is kept in memory and in two places: storage.local, for a restart of the browser
// (the ids of the open ones and the hosts they were on, no addresses), and storage.session, for one
// of the service worker (also their addresses, and those of the ones closed since). Whatever can't
// be told counts as careful, or stops the call.

import { ToolError } from './tools/errors.js';
import { say, useMark } from './said.js';

const LOCAL = 'carefulTabs';
const SESSION = 'carefulState';
/** A tab that comes this soon after a careful one began to open a window is taken for that window. */
const OPENING_MS = 10000;
const HOSTS_KEPT = 3;
const CLOSED_KEPT = 200;
const SHOWS_KEPT = 100;

useMark(`\uE000${crypto.randomUUID().slice(0, 13)}`);

/** (here: the site it is on right now, '' for a page of none; stay: counts how often that changed) @type {Map<number, { hosts: string[], url: string, here?: string, stay?: number, why: 'asked' | 'child' | 'copy' | 'restored' }>} the careful tabs that are open */
const tabs = new Map();
/** Ids of careful tabs that were closed or replaced: a call may still be about one. */
const gone = new Set();
/** Addresses of closed ones, for when the user opens one again. */
let closed = [];
/** Hosts that careful tabs were on when the browser quit: their tabs come back with new ids, perhaps later. */
let restored = new Set();
/** `${session}|${tab}` -> { host, words }: what Claude may see besides (careful_mode's show). */
const shows = new Map();
/** Tabs that cctether opened itself: nobody's children. */
const ours = new Set();
let openingUntil = 0;

const webUrl = (t) => [t?.pendingUrl, t?.url].find((u) => /^https?:/i.test(u ?? '')) ?? '';
/** Where it is, not where it is going. */
const addressNow = (t) => t?.url || t?.pendingUrl || '';
const hostOf = (url) => { try { return new URL(url).host; } catch { return ''; } };

// ---- storage -----------------------------------------------------------------------------------

let failed = false; // storage.local didn't take the last write
let writing = Promise.resolve();

/** Write what is known by then, one write after another. False: storage.local didn't take it. */
function save() {
  const run = writing.then(async () => {
    // (What changes from here on asks for a write of its own.)
    const open = [...tabs].map(([id, { hosts }]) => [id, hosts]);
    const all = {
      tabs: [...tabs].map(([id, t]) => [id, t]), closed, restored: [...restored], shows: [...shows], gone: [...gone].slice(-CLOSED_KEPT),
    };
    // Without the second one a restart of the worker would look like one of the browser: more would be careful, not less.
    const second = chrome.storage.session.set({ [SESSION]: all }).catch(() => {});
    const saved = await chrome.storage.local.set({ [LOCAL]: open }).then(() => true, () => false);
    failed = !saved;
    await second;
    return saved;
  });
  writing = run.catch(() => {});
  return run;
}

// ---- events ------------------------------------------------------------------------------------
// Chrome may start the worker for one of these, before anything is read from the storage. What a
// tab was made with is only known at that moment, so they wait in line and are looked at in order.

let known = false; // the storage has been read
let line = []; // { kind, args, look }

function onEvent(kind, look) {
  return (...args) => {
    const at = Date.now();
    if (known) look(at, ...args);
    else line.push({ kind, args, look: () => look(at, ...args) });
  };
}

function add(id, why, url = '') {
  const t = tabs.get(id);
  if (t) {
    if (why === 'asked') t.why = why;
    return;
  }
  const web = /^https?:/i.test(url) ? url : '';
  const host = hostOf(web);
  gone.delete(id);
  tabs.set(id, { hosts: host ? [host] : [], url: web, here: host, why });
  save();
}

/** It has gone to this address. */
function visited(t, url) {
  const here = /^https?:/i.test(url) ? hostOf(url) : '';
  if (here !== t.here) t.stay = (t.stay ?? 0) + 1;
  t.here = here;
  if (!t.here || t.url === url) return;
  t.url = url;
  if (t.hosts.at(-1) !== t.here) t.hosts = [...t.hosts.filter((h) => h !== t.here), t.here].slice(-HOSTS_KEPT);
  save();
}

function drop(id) {
  const t = tabs.get(id);
  if (!t) return null;
  tabs.delete(id);
  gone.add(id);
  return t;
}

/** While the worker starts: every address that a careful tab is known to have been at, whenever that was; the host, if only that is known. */
const early = new Set();
function rememberClosed(url) {
  if (url) closed = [...closed.filter((u) => u !== url), url].slice(-CLOSED_KEPT);
}
/** Is there, or was there, a careful tab with exactly this address? */
const isCopy = (url) => !!url && (closed.includes(url) || early.has(url) || early.has(hostOf(url)) || [...tabs.values()].some((t) => t.url === url));

chrome.tabs.onCreated.addListener(onEvent('created', (at, tab) => {
  if (ours.has(tab.id) || tabs.has(tab.id)) return;
  const url = webUrl(tab);
  const urls = [url, webUrl({ url: tab.url })]; // where it goes, and where it is
  const blank = /^(?:chrome|edge|brave|about:newtab)/i.test(tab.pendingUrl || tab.url || ''); // a new tab of the user's own
  if (isCareful(tab.openerTabId) && !blank) add(tab.id, 'child', url);
  else if (at < openingUntil && !blank) add(tab.id, 'child', url);
  else if (urls.some(isCopy)) add(tab.id, 'copy', url);
  else if (urls.some((u) => restored.has(hostOf(u)))) add(tab.id, 'restored', url);
}));
chrome.tabs.onUpdated.addListener(onEvent('updated', (_at, id, info) => {
  const t = info.url && tabs.get(id);
  if (t) visited(t, info.url);
}));
chrome.tabs.onRemoved.addListener(onEvent('removed', (_at, id) => {
  ours.delete(id);
  for (const key of shows.keys()) if (key.endsWith(`|${id}`)) shows.delete(key);
  const t = drop(id);
  if (!t) return;
  rememberClosed(t.url);
  save();
}));
chrome.tabs.onReplaced.addListener(onEvent('replaced', (_at, id, oldId) => {
  const t = drop(oldId);
  if (!t) return;
  tabs.set(id, t);
  for (const [key, v] of [...shows]) if (key.endsWith(`|${oldId}`)) { shows.delete(key); shows.set(key.replace(/\d+$/, id), v); }
  save();
  if (!known) return; // (the look at all tabs tells)
  visited(t, ''); // Chrome doesn't say here where that one is
  chrome.tabs.get(id).then((tab) => { if (tabs.get(id) === t) visited(t, addressNow(tab)); }, () => {});
}));

/** The debugger heard that a careful tab opens a window: Chrome makes the tab for it right after. */
export const opensWindow = onEvent('opens', (at, tabId) => {
  if (isCareful(tabId)) openingUntil = at + OPENING_MS;
});

/** cctether made this tab itself. (Its event may have come before.) */
export function madeByUs(tabId) {
  ours.add(tabId);
  if (tabs.get(tabId)?.why !== 'child') return;
  tabs.delete(tabId);
  save();
}

// ---- reading it all ----------------------------------------------------------------------------

/**
 * What is known, from what was written down (hosts: the lasting copy; now: the other one), how the tabs are
 * (open), and the events that waited. An address that a tab has now and no event told is one from before them.
 */
function replay(hosts, now, open, waiting) {
  const byId = new Map(open.map((t) => [t.id, t]));
  const before = new Map(now?.tabs ?? []);
  for (const [id, h] of hosts) if (!before.has(id)) before.set(id, { hosts: h, url: '', why: 'asked' });
  closed = [...now?.closed ?? []];
  restored = new Set(now?.restored ?? []);
  for (const id of now?.gone ?? []) gone.add(id);
  for (const [key, v] of now?.shows ?? []) shows.set(key, v);
  const some = (kind, f) => waiting.some((e) => e.kind === kind && f(...e.args));
  const idsOf = (id) => waiting.reduce((ids, { kind, args: [to, from] }) => (kind === 'replaced' && from === ids.at(-1) ? [...ids, to] : ids), [id]);
  const begin = (id, t) => { // what else is known of a careful tab, for what comes after this
    if (t.url) early.add(t.url);
    else for (const h of t.hosts) early.add(h);
    const ids = idsOf(id);
    const tab = byId.get(ids.find((x) => byId.has(x)));
    // It was closed; or the browser was started anew, and the tabs are back under other ids, or will be. (One could even have its id now.)
    if (!t.url && ![tab?.url, tab?.pendingUrl].some((u) => t.hosts.includes(hostOf(u)))) for (const h of t.hosts) restored.add(h);
    if (tab) {
      early.add(tab.url).add(tab.pendingUrl);
      const url = addressNow(tab);
      if (!t.url || !some('updated', (x, info) => ids.includes(x) && info?.url === url)) visited(t, url);
    }
  };
  for (const [id, t] of before) {
    if (now || byId.has(id) || idsOf(id).length > 1 || some('removed', (x) => x === id)) tabs.set(id, t);
    begin(id, t);
  }
  // (One whose beginning is in line is judged by that: it may have been blank at first.)
  if (!now) {
    for (const t of open) {
      if (!tabs.has(t.id) && !some('created', (x) => x.id === t.id) && [t.url, t.pendingUrl].some((u) => restored.has(hostOf(u)))) add(t.id, 'restored', addressNow(t));
    }
  }
  for (const { kind, args: [tab], look } of waiting) {
    look();
    if (kind === 'created' && tabs.has(tab.id)) begin(tab.id, tabs.get(tab.id));
  }
  for (const [id, t] of [...tabs]) {
    if (byId.has(id)) {
      if (!some('updated', (x, info) => x === id && info?.url)) visited(t, addressNow(byId.get(id)));
    } else if (before.get(id) === t) { // closed while the worker slept
      drop(id);
      rememberClosed(t.url);
    }
  }
  early.clear();
}

let loading = null;

function load() {
  loading ??= (async () => {
    const [local, session, open] = await Promise.all([
      chrome.storage.local.get(LOCAL), chrome.storage.session.get(SESSION), chrome.tabs.query({}),
    ]);
    const waiting = line;
    line = [];
    replay(local[LOCAL] ?? [], session[SESSION], open, waiting);
    known = true;
    save();
  })().catch((e) => { loading = null; throw e; });
  return loading;
}
load().catch(() => {});

/**
 * Before a call is answered: is it known which tabs are careful? Throws if it can't be told, or if
 * it could not be written down (then it would be forgotten with the next restart).
 */
export async function carefulKnown() {
  try {
    await load();
  } catch {
    throw new ToolError('careful', say`Not done: Chrome's storage failed, so cctether can't tell which tabs are in careful mode. Try again; if it stays like that, ask the user to restart Chrome.`);
  }
  await writing; // (one may be under way)
  if (failed) await save();
}

/** Has it been read? (list_tabs answers also without, but doesn't say what the tabs are.) */
export const carefulIsKnown = () => load().then(() => true, () => false);

// ---- asking ------------------------------------------------------------------------------------

/** Also of one that is closed by now. */
export const isCareful = (tabId) => tabs.has(tabId) || gone.has(tabId);
export const anyCareful = () => !known || tabs.size > 0 || gone.size > 0;

/** For a call that is about a careful tab. */
export function checkSaved(tabId) {
  if (failed && isCareful(tabId)) {
    throw new ToolError('careful', say`Not done: Chrome's storage doesn't take what cctether has to remember about tabs in careful mode, so the protection could be lost. Try again; if it stays like that, ask the user to restart Chrome.`);
  }
}

/** Turn it on. Resolves once that is written down, else throws (it is on all the same). */
export async function makeCareful(tab) {
  add(tab.id, 'asked', webUrl(tab));
  const t = tabs.get(tab.id);
  if (t && addressNow(tab)) visited(t, addressNow(tab));
  if (!(await save())) checkSaved(tab.id);
}

/** Changes when a careful tab goes to another site, also if it comes back. '' while it is on none. */
export const stayOf = (tabId) => (siteOf(tabId) ? `${tabs.get(tabId).stay ?? 0} ${siteOf(tabId)}` : '');

/** The site a careful tab is on now; '' for none, such as about:blank. */
export const siteOf = (tabId) => tabs.get(tabId)?.here ?? '';

/** Words that this session may see in the tab while it is on the site it is on now. Returns that; '' if it is on none. */
export async function setShow(sessionId, tabId, words) {
  const key = `${sessionId}|${tabId}`;
  const host = siteOf(tabId);
  shows.delete(key);
  if (words.length && host) shows.set(key, { host, words });
  for (const k of [...shows.keys()].slice(0, -SHOWS_KEPT)) shows.delete(k);
  await save();
  return host;
}

/** url: where the text is from, if that is known. */
export function showFor(sessionId, tabId, url) {
  const v = sessionId == null ? null : shows.get(`${sessionId}|${tabId}`);
  return new Set(v && v.host === siteOf(tabId) && (url === undefined || v.host === hostOf(url)) ? v.words : []);
}

/** Other tabs on the same host that are not careful, for careful_mode to name. */
export const othersThere = (all, tab) => all.filter((t) => t.id !== tab.id && !isCareful(t.id) && hostOf(webUrl(t)) && hostOf(webUrl(t)) === hostOf(webUrl(tab)));
