// Tools that work on the browser rather than inside a page: tabs and extensions.

import { ToolError, pausedError, tooLateError } from './errors.js';
import { normalizeUrl, withTimeout, localNote, sleep, PDF_NOTE, OTHER_PROGRAM, checkNote } from './util.js';
import { say, join, own, q, at, site, code, carefully } from '../said.js';
import { carefulIsKnown, checkSaved, isCareful, makeCareful, showFor } from '../careful.js';
import {
  sharedTabs, resolveTab, currentTab, setCurrentTab, clearCurrentTab, chooses, usesSeveral, goneText, openSharedTab,
  isHeld, heldError, holdUntil, mayTryAgain, isShared, sharedNow, isRestrictedUrl, restrictedMessage, scopeEventCount, cameBackSince,
} from '../tabs.js';
import {
  existingSession, enterSession, session, detachedError, dialogError, describeDialog, dialogHint, endedWhy, arrived, crashedNow, underWay, comingsOf, isCertError,
} from '../debugger.js';

/** Where a tab is, or goes to. (A new tab whose first address led nowhere has only that one, as pending.) */
const addressOf = (t) => (underWay(t) ? t.pendingUrl : t.url || t.pendingUrl) || '';

const summaryOf = (t) => ({ id: t.id, title: t.title ?? '', url: addressOf(t), shared: true });

/**
 * A tab's id, title and address. shared: false = it is closed or not shared any more, and neither
 * is told: what the user does in it then is not Claude's to see. (An empty address alone doesn't
 * say that: a tab whose first load never gave a page, e.g. HTTP 204, has none.)
 */
export async function tabSummary(tabId, tab = undefined) {
  const t = tab === undefined ? await chrome.tabs.get(tabId).catch(() => null) : tab;
  return t && await isShared(t) ? summaryOf(t) : { id: tabId, title: '', url: '', shared: false };
}

/** The page's process has ended. (A page that Chrome has put to sleep has none either, but attaching to it loads it.) */
export const noPage = (tab) => tab.status === 'unloaded' && !tab.discarded;

const samePage = (a, b) => a.split('#')[0] === b.split('#')[0];

/** Does st (navWatch) tell of the page at this address, if it tells of any? */
const tellsOf = (st, url) => st.url === null || samePage(url, st.url);

/**
 * Has a further page come of which the debugger tells nothing, for one because the session had
 * ended? (It can have the same address.)
 */
const untold = (s, st) => st.pending && !st.checking && (s.closed || st.expected || st.begun) && comingsOf(s.tabId) > st.pendingFrom;

/** The page at url is one more than st tells of. Only the tab says how far it is. */
const oneMore = (st, url, loaded) => ({
  ...st, url, commits: st.commits + 1, committed: true, loaded, interactive: loaded,
  pending: false, begun: false, expected: false, sameDoc: false, stopped: false, bfcache: false, status: null, mime: '', error: null, loaderId: null,
});

/** What is known of the page a tab is at, once the debugger tells no more (session s, its last state st). */
export const lastKnown = (s, st, url, loaded) => (tellsOf(st, url) && !untold(s, st) ? st : oneMore(st, url, loaded));

/** How long Chrome and the debugger may differ about where a tab is. */
const AGREE_MS = 1000;

/**
 * The page that is in the tab, and what the debugger tells of it (the state of w, navWatch of
 * session s): { t, st, to }. t is like tabSummary, but always with the address of the page that is
 * there; to is the one the tab goes to, or the same. If only the tab says yet that a further page
 * is on its way, w follows that from now on. Each of the two can also know a moment before the
 * other that a page is there: then this waits for the other, so that the address and title of one
 * page don't come with the status of another. If the debugger doesn't tell in time, st says what
 * the tab does: another page, on its way to the next one (pending).
 */
export async function arrivedSummary(s, w, tabId) {
  let end = null;
  for (let looks = 1; ; looks++) {
    let st = { ...w.st };
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const from = comingsOf(tabId);
    const t = await tabSummary(tabId, tab);
    const to = t.url;
    if (t.shared) t.url = tab.url || '';
    const goesOn = t.shared && underWay(tab);
    // (Right after a move within the page the tab goes on saying so for some ms: that is no other page.)
    const moved = goesOn && st.sameDoc && tellsOf(st, tab.pendingUrl) && looks < 5;
    if (goesOn && !moved && !st.pending && !s.closed && w.st.told === st.told) {
      w.expect(from, tab.pendingUrl);
      st = { ...w.st };
    }
    const now = w.st;
    const more = untold(s, now);
    if (!t.shared || !(now.committed || arrived(now) || more)) return { t, st: { ...now }, to }; // nothing to compare
    // The tab was at the page of st, unless another document has come to the same address meanwhile.
    const same = !more && tellsOf(st, t.url) && (now.commits === st.commits || (now.commits === st.commits + 1 && !samePage(now.url, t.url)));
    // News can be newer than the tab's answer: look again. (Of a page that goes on and on there is always news.)
    const latest = now.told === st.told || looks > 3;
    if (same && latest && !s.closed && (st.pending || !goesOn)) return { t, st, to };
    end ??= Date.now() + AGREE_MS;
    if (s.closed ? latest : Date.now() > end) {
      const error = s.warnedOf(t.url);
      return { t, st: { ...(same && !error ? st : oneMore(st, t.url, tab.status === 'complete')), pending: goesOn, ...(error && { error }) }, to };
    }
    await sleep(30);
  }
}

export async function browserVersion() {
  const uad = navigator.userAgentData;
  try {
    const h = await uad.getHighEntropyValues(['fullVersionList']);
    const brands = (h.fullVersionList ?? []).filter((b) => !/not.?a.?brand/i.test(b.brand));
    const b = brands.find((x) => x.brand !== 'Chromium') ?? brands[0];
    return say`${own(b.brand)} ${own(b.version)} on ${own(uad.platform || 'unknown OS')}`;
  } catch {
    const m = navigator.userAgent.match(/Chrome\/([\d.]+)/);
    return say`Chrome ${m?.[1] ?? say`(unknown version)`}`;
  }
}

/** The number of the Chromium that this browser is made of, or NaN. */
export function chromiumMajor() {
  const brand = navigator.userAgentData?.brands?.find((b) => b.brand === 'Chromium');
  return Number(brand?.version ?? /Chrome\/(\d+)/.exec(navigator.userAgent)?.[1]);
}

export function isMac() {
  return navigator.userAgentData?.platform === 'macOS' || /Mac/.test(navigator.platform ?? '');
}

/** Wait until a tab reports status "complete" (or the timeout passes, or stop() says to give up). */
export function waitTabComplete(tabId, timeoutMs, stop = () => false) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poll);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      resolve(ok);
    };
    const onUpdated = (id, info, tab) => {
      if (id === tabId && info.status === 'complete' && !tab.pendingUrl) finish(true);
    };
    const onRemoved = (id) => { if (id === tabId) finish(false); };
    const look = () => chrome.tabs.get(tabId).then((t) => {
      if (t.status === 'complete' && !t.pendingUrl && t.url) finish(true);
    }, () => finish(false));
    const timer = setTimeout(() => finish(false), timeoutMs);
    // (Not every end has an event: when another program takes the address, the tab just stops loading.)
    const poll = setInterval(() => { if (stop()) finish(false); else look(); }, 100);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    look();
  });
}

/**
 * For such a wait: a function to ask now and then whether the user has paused or taken the tab away
 * since the call (ctx) began, as there is no session here that would end. (That a tab is out of the
 * group it knows a moment later.)
 */
export function lostTab({ paused, since }, tabId) {
  let seen = -1; // looked at once in any case: it may have left the group just before
  let out = false;
  return () => {
    const n = scopeEventCount();
    if (n !== seen) {
      seen = n;
      out = false;
      chrome.tabs.get(tabId).then(isShared).then((shared) => { if (scopeEventCount() === n) out = !shared; }, () => {});
    }
    return paused() || out || cameBackSince(tabId, since);
  };
}

// ---- list_tabs ---------------------------------------------------------------------------------

export async function listTabs(_args, { sessionId, paused }) {
  const tabs = await sharedTabs();
  let current = await currentTab(sessionId);
  let which = say`"current" is the tab used when you don't pass \`tab\``;
  if (sessionId == null) { // an older service, whose calls without `tab` go where they always went
    try { current = (await resolveTab(undefined)).id; } catch { /* none */ }
  } else if (!tabs.some((t) => t.id === current)) {
    which = current == null ? say`you have no current tab yet, so pass \`tab\``
      : say`${goneText(current, await chrome.tabs.get(current).catch(() => null))}, so pass \`tab\``;
  } else if (await usesSeveral(sessionId)) {
    which = say`you have used more than one, so pass \`tab\` in every call`;
    current = null;
  }
  const known = await carefulIsKnown();
  const lines = [];
  if (!tabs.length) {
    lines.push(say`No tabs are shared with cctether. Open a page with open_tab, or ask the user to share a tab (cctether toolbar button → "Share this tab", or drag the tab into the "cctether" tab group).`);
  } else {
    lines.push(say`Shared tabs (${tabs.length}); ${which}:`);
    for (const t of tabs) {
      const flags = [];
      if (t.id === current) flags.push(say`current`);
      if (t.active) flags.push(say`visible to the user`);
      if (t.status === 'loading') flags.push(say`loading`);
      if (t.discarded) flags.push(say`asleep (discarded)`);
      if (existingSession(t.id)?.dialog) flags.push(say`${own(existingSession(t.id).dialog.type)} dialog open`);
      const vp = existingSession(t.id)?.viewport;
      if (vp) flags.push(say`viewport override ${vp.width}×${vp.height}`);
      const scheme = existingSession(t.id)?.colorScheme;
      if (scheme) flags.push(say`color scheme ${own(scheme)}`);
      const by = mutedBy(t.mutedInfo);
      if (by !== undefined) flags.push(by === 'cctether' ? say`muted` : say`muted ${own(MUTED_BY[by])}`);
      if (t.audible) flags.push(say`playing sound`);
      if (await isRestrictedUrl(addressOf(t))) flags.push(say`restricted page, navigate it first`);
      lines.push((careful) => {
        if (!known) return say`- tab ${t.id}: cctether can't tell now whether it is in careful mode, so nothing else is said of it`;
        if (careful(t.id)) flags.unshift(say`careful mode`);
        const line = say`- tab ${t.id}: ${q(t.title || '(no title)', 100)} ${at(addressOf(t), 300)}${flags.length ? say` (${join(flags, ', ')})` : ''}`;
        return careful(t.id) ? own(carefully(line, { show: showFor(sessionId, t.id, addressOf(t)) })) : line;
      });
    }
  }
  lines.push(say`Browser: ${await browserVersion()}. cctether extension ${chrome.runtime.getManifest().version}.`);
  if (paused()) throw pausedError(); // what Chrome only told after the pause is not handed over
  // (Which tabs are careful is looked at last: another call may just have turned it on.)
  return { content: [{ type: 'text', text: join(lines.map((l) => (typeof l === 'function' ? l(isCareful) : l)), '\n') }] };
}

// ---- open_tab / close_tab ---------------------------------------------------------------------

export async function openTab(args, ctx) {
  const { paused, sessionId, deadline, since } = ctx;
  const url = normalizeUrl(args.url ?? 'about:blank');
  const active = args.active === true;
  const muted = args.muted === true; // false or left out: Chrome's own sound settings apply, untouched
  const blank = url === 'about:blank';
  const chosen = chooses(sessionId); // before anything is awaited
  let id;
  try {
    if (await isRestrictedUrl(url)) throw new ToolError('restricted_url', restrictedMessage(url));
    ({ id } = await openSharedTab(active, ctx));
    if (args.careful === true) {
      await makeCareful({ id }).catch((e) => {
        e.tab = { id, title: '', url: '' };
        e.say(say`Opened tab ${id} but did not load ${at(url, 300)}. ${e.said}`);
        throw e;
      });
    }
    ctx.touch(id);
    await setCurrentTab(id, ctx);
  } finally {
    chosen();
  }
  if (muted) await muteNewTab(id, url, ctx);
  let s = null;
  let w = null;
  if (!blank) {
    // Attach before loading the page so its requests and console output are recorded from the start.
    try { s = await session(id, ctx); } catch { /* recorded from the first tool call that attaches instead */ }
    // Checked again right before loading, with nothing awaited after: the tab may have left the
    // group, cctether been paused, or the mute been undone while the debugger attached.
    const t0 = await stillAllowed(ctx, id).catch(loadStop(id, url));
    if (muted && mutedBy(t0.mutedInfo) === undefined) throw notLoaded(id, url, say`its mute was undone (by an extension) before the page loaded`, 'internal');
    w = s?.navWatch({ fresh: true });
  }
  const from = Date.now();
  const left = () => Math.max(0, Math.min(from + 30000, deadline) - Date.now());
  const lost = lostTab(ctx, id);
  let loaded = false;
  let t;
  let to;
  let st = null; // without the debugger
  try {
    if (!blank) await chrome.tabs.update(id, { url });
    // The debugger tells how the loading goes (debugger.js navWatch); without it, and once Chrome
    // has let go of the tab (it does for a PDF), the tab's own state has to do.
    for (let hops = 0; ; hops++) {
      if (w && !s.closed) loaded = await w.until(arrived, left());
      if (!w || (s.closed && s.endReason === 'chrome')) loaded = await waitTabComplete(id, left(), lost);
      if (w && s.closed) w.st.loaded = loaded;
      if (!w) { t = await tabSummary(id); break; }
      ({ t, st, to } = await arrivedSummary(s, w, id));
      if (!st.committed) t.url = to; // rather than the blank page's
      // (A page may send the browser on right after it has loaded: the next one is the one that is meant.)
      if (!loaded || s.closed || s.dialog || crashedNow(st) || arrived(st)) break;
      if (hops === 5) { loaded = false; break; }
    }
  } finally {
    w?.stop();
  }
  const waited = Math.round((Date.now() - from) / 1000); // (shorter if the tab left the group, also if it is back)
  const why = st?.error && t.shared ? await whoseDoing(s, st.error, t.url, st.loaderId) : '';
  if (why) t.shared = await chrome.tabs.get(id).then(isShared, () => false); // (that took a moment)
  let end = null;
  if (paused()) end = ['paused', 'the user paused cctether'];
  else if (!t.shared) end = await chrome.tabs.get(id).then(() => ['not_shared', 'it left the cctether group'], () => ['no_tab', 'it was closed']);
  else if (cameBackSince(id, since)) end = ['not_shared', 'the user took it out of the cctether group. It is shared again now'];
  if (end) {
    const e = new ToolError(end[0], say`Opened tab ${id}${blank ? '' : say` and began to load ${at(url, 300)} in it`}, but then ${own(end[1])}.`);
    e.tab = t;
    throw e;
  }
  const where = active ? say`in the foreground` : say`in the background (the user's view did not change)`;
  let sound = '';
  if (muted) {
    const now = await chrome.tabs.get(id).then((x) => mutedBy(x.mutedInfo), () => undefined);
    sound = now === undefined ? say`, but something unmuted it while it loaded` : say`, muted`;
  }
  // A call that started later may have chosen another tab meanwhile.
  const current = (await currentTab(sessionId)) === id;
  const several = await usesSeveral(sessionId);
  const text = say`Opened tab ${id} ${where}${sound}: ${q(t.title || '(no title)', 100)} ${at(t.url)}`
    .and`. ${loadNote(st, loaded, waited, t.url, existingSession(id)?.dialog, why)}${s?.checked ? say`${checkNote(id)} ` : ''}`
    .and`${several ? say`This session uses more than one tab: pass \`tab\`: ${id} in every call for this one.`
      : current ? say`It is now the current tab.` : say`Another tab is the current one by now: pass \`tab\`: ${id} to use this one.`}`;
  return { content: [{ type: 'text', text }], tab: t };
}

/** On Chrome's page about net::ERR_BLOCKED_BY_CLIENT: with an error page it says that an extension did it; behind a question of its own the page is empty. */
const WHO = `new Promise((resolve) => {
  const look = () => resolve(location.protocol !== 'chrome-error:' ? '' : document.querySelector('#main-frame-error') ? 'extension' : document.body?.firstChild ? '' : 'question');
  if (document.readyState === 'complete') look(); else addEventListener('load', look);
})`;

/**
 * For an error that comes from the browser itself, not from the site or the network: whose doing it is,
 * and what there is to do. '' for any other. Chrome has the same one for a page that an extension
 * blocks, for its question whether to open a site without https, and for warnings of its own. It never
 * says to click such a thing away: the same question comes for an address that doesn't exist, and what the
 * user allows there holds for more than this one page.
 * loaderId: that of the page that failed, if it is known: the same address can have failed again since.
 */
export async function whoseDoing(s, error, url, loaderId = null) {
  const look = say`ask the user to look at tab ${s.tabId}`;
  if (isCertError(error)) return say`Chrome doesn't trust the site's certificate, and shows the user a warning that cctether can't see or use. Check the address, use another source, or ${look}.`;
  if (error !== 'net::ERR_BLOCKED_BY_CLIENT') return '';
  // The page that is there by now can be about something else.
  const page = s.errorPage;
  const about = (u) => (URL.canParse(u) ? new URL(u).href.split('#')[0] : u);
  let who = page && about(page.url) === about(url) && (loaderId ?? page.loaderId) === page.loaderId && await s.send('Runtime.evaluate', { expression: WHO, awaitPromise: true, returnByValue: true }, { timeoutMs: 2000 })
    .then((r) => r.result?.value, (e) => e.denied);
  if (s.errorPage !== page || (who === 'question' && !url.startsWith('http:'))) who = '';
  switch (who) {
    case 'question': return say`Chrome could not open ${site(new URL(url).host)} over https, and may be asking the user whether to go on without. cctether can't see or answer that. Check the address, use another source, or ${look}.`;
    case 'extension': return say`By Chrome's account, an extension in the user's browser blocked it (an ad blocker, for one). Check the address, use another source, or ask the user.`;
    case 'warning': return say`Chrome itself holds it back, and tells the user why on a page that cctether can't see or use, most likely a security warning. Use another source, or ${look}.`;
    default: return say`Chrome itself or an extension in the user's browser blocked it. Check the address, use another source, or ${look}.`;
  }
}

/** What there is to say about how the page of a new tab loaded, with a space after it, or ''. st: null without the debugger. why: see whoseDoing. */
function loadNote(st, loaded, waited, url, dialog, why) {
  if (dialog) return say`While it was loading, ${describeDialog(dialog)} opened. ${dialogHint(dialog)} `;
  if (st?.error) return say`But the page could not be loaded: ${code(st.error)}${st.status ? say` (HTTP ${st.status})` : ''}.${why && say` ${why}`}${localNote(url)} `;
  if (st && crashedNow(st)) return say`But the page crashed while it was loading. Load it again with navigate (action: "reload"). `;
  if (st?.stopped) return say`But no page came: the server may have sent a download or an empty response. `;
  if (loaded && st && !st.committed && url === 'about:blank') return say`But no page came: ${OTHER_PROGRAM} `;
  const notes = [];
  if (st?.status >= 400) notes.push(say`But the server answered with HTTP ${st.status}.${localNote(url)}`);
  if (st?.mime === 'application/pdf') notes.push(PDF_NOTE);
  if (!loaded) {
    notes.push(say`It is still loading after ${waited} s; use wait_for or read_page later.`);
  } else if (st?.committed && !st.loaded) {
    notes.push(say`It can be used, but parts of it are still loading.`);
  }
  return join(notes.map((n) => say`${n} `), '');
}

/**
 * Tabs Chrome was told to close that are still there, by id: the page may be asking "Leave site?".
 * Closing such a tab once more closes it without an answer, and what was entered there is lost.
 * running: the close_tab call is still waiting; gone: settles when the tab is closed (null if an
 * earlier instance of the worker told Chrome to: the ids are kept for the next one).
 * @type {Map<number, { running: boolean, gone?: Promise<void> | null }>}
 */
const closing = new Map();
const CLOSING_KEY = 'closingTabs'; // chrome.storage.session
let closingLoaded = null;
/** Before anything is closed: what an earlier instance told Chrome. Fails, and is tried anew next time, if that can't be read. */
function loadClosing() {
  closingLoaded ??= (async () => {
    const s = await chrome.storage.session.get(CLOSING_KEY);
    for (const id of s[CLOSING_KEY] ?? []) closing.set(id, { running: false, gone: null });
  })().catch((e) => { closingLoaded = null; throw e; });
  return closingLoaded;
}
/** Resolves once the next instance of the worker would know it too. */
function setClosing(tabId, mark) {
  if (mark) closing.set(tabId, mark);
  else closing.delete(tabId);
  return chrome.storage.session.set({ [CLOSING_KEY]: [...closing.keys()] });
}
const notClosing = (tabId) => { setClosing(tabId, null).catch(() => {}); };
chrome.tabs.onRemoved.addListener((tabId) => {
  loadClosing().then(() => { if (closing.get(tabId)?.gone === null) notClosing(tabId); }, () => {});
});
/** For handle_dialog: settles when a tab that close_tab has asked to close is gone; null if none was. */
export const closingTab = (tabId) => closing.get(tabId)?.gone ?? null;

/** How long to wait for a tab to close: with the debugger (its dialogs are seen at once), and without. */
const CLOSE_MS = 10000;
const CLOSE_BLIND_MS = 3000;
const HELD = Symbol('held');

export async function closeTab(args, ctx) {
  const tab = await resolveTab(args.tab, { sessionId: ctx.sessionId, looks: false });
  ctx.touch(tab.id);
  checkSaved(tab.id);
  const summary = summaryOf(tab);
  try {
    await closeAsked(tab, ctx);
  } catch (e) {
    if (e && typeof e === 'object') e.tab ??= summary;
    throw e;
  }
  return { content: [{ type: 'text', text: say`Closed tab ${tab.id}: ${q(summary.title, 100)} ${at(summary.url)}` }], tab: summary };
}

/** Close a tab as if the user did: the page may ask first. Returns once it is gone, else throws. */
async function closeAsked(tab, ctx) {
  const { id } = tab;
  const cantNote = (e) => { throw new ToolError('internal', say`Not done: Chrome's storage failed (${e?.message ?? e}), and without it a second close could skip a question of the page ("Leave site?") and lose what was entered. Try again, or ask the user to close the tab.`); };
  await loadClosing().catch(cantNote);
  // Only an attached tab tells about its dialogs. Where that isn't possible (or takes too long),
  // close it without. (A discarded tab has no page to ask, and attaching would load it again.)
  let s = null;
  if (!tab.discarded && !(await isRestrictedUrl(tab.pendingUrl || tab.url))) {
    let late = false;
    const taking = enterSession(id, ctx).then((got) => { if (late) got.leave(); else s = got; });
    await withTimeout(taking, 2000, null).catch(() => {});
    late = true;
  }
  const latest = () => {
    if (!s || s.closed) {
      s?.leave();
      s = existingSession(id);
      s?.enter();
    }
    return s;
  };
  try {
    await stillAllowed(ctx, id); // or the session there now may be a newer call's
    await closeWatched(id, latest, ctx, cantNote);
  } finally {
    s?.leave();
  }
}

/** closeAsked. latest(): the session that tells about the page's dialogs by now (null: there is none). */
async function closeWatched(id, latest, ctx, cantNote) {
  const { paused, deadline } = ctx;
  let s = latest();
  if (s?.dialog) throw dialogError(id, s.dialog);
  if (closing.has(id) && !closing.get(id).running) {
    // The question may have been answered where cctether didn't see it. A page that answers now
    // isn't waiting for one any more.
    const mark = closing.get(id);
    const answers = s && await s.send('Runtime.evaluate', { expression: '1' }, { timeoutMs: 1000 }).then(() => true, () => false);
    if (answers && closing.get(id) === mark) notClosing(id);
  }
  await stillAllowed(ctx, id);
  if (s?.dialog) throw dialogError(id, s.dialog);
  if (closing.has(id)) {
    throw new ToolError('busy', closing.get(id).running ? say`Not done: another close_tab for tab ${id} is still under way.`
      : say`Not done: Chrome was asked to close tab ${id} before, and it is still open: the page may be asking the user whether to leave. Closing it again would skip that question and lose what was entered. Ask the user to look at the tab.`);
  }
  const mark = { running: true, gone: undefined };
  // Only while this close stands: once it was called off ("Cancel"), the tab closes some other day.
  let off = null; // stop listening to the page's dialogs
  const ended = () => {
    off?.();
    if (closing.get(id) !== mark) return false;
    notClosing(id);
    return true;
  };
  /** Ask Chrome to close it, and wait for what comes of that: the page's question, nothing (it is closed), or HELD: Chrome refused at once (tabs.js). */
  const ask = () => {
    const sees = s && !s.closed;
    const waitMs = Math.max(0, Math.min(sees ? CLOSE_MS : CLOSE_BLIND_MS, deadline - Date.now()));
    let timer;
    let over = false;
    mark.gone = chrome.tabs.remove(id).then(() => (ended() ? clearCurrentTab(id, ctx) : undefined));
    const refused = mark.gone.catch((e) => {
      if (!isHeld(e) || over) {
        ended();
        throw e;
      }
      mark.gone = undefined; // nothing was asked for
      off?.();
      return HELD;
    });
    refused.catch(() => {});
    return Promise.race([
      refused,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new ToolError('timeout', say`Asked Chrome to close tab ${id}, but it is still open after ${Math.round(waitMs / 1000)} s. ${sees ? '' : say`The page may be asking the user whether to leave, which cctether can't see here: ask the user to look at the tab. `}list_tabs shows whether it has closed since.`)), waitMs);
        off = s?.on((m, p) => {
          if (m === 'Page.javascriptDialogOpening') resolve(s.dialog);
          else if (m === 'Page.javascriptDialogClosed' && !p.result) ended();
          else if (m === 'cctether.detached' && s.endReason !== 'tab_closed') {
            reject(new ToolError(paused() ? 'paused' : 'not_shared', say`Asked Chrome to close tab ${id}, but cctether lost the tab before it was closed (${endedWhy(s)}). It may still close.`));
          }
        });
      }),
    ]).finally(() => { clearTimeout(timer); over = true; });
  };
  const until = holdUntil(deadline - 1000); // (leaves time to hear what comes of the last try)
  let dialog = null;
  try {
    const noted = setClosing(id, mark).catch(cantNote);
    do {
      try {
        if (dialog === HELD && !(await mayTryAgain(until))) throw heldError(say`Not done, tab ${id} is still open`);
        await noted;
        // Once more, as that took a moment.
        await stillAllowed(ctx, id);
        s = latest();
        if (s?.dialog) throw dialogError(id, s.dialog);
      } catch (e) {
        ended();
        throw e;
      }
      dialog = await ask();
    } while (dialog === HELD);
  } finally {
    mark.running = false;
  }
  if (!dialog) return;
  if (dialog.type !== 'beforeunload') throw dialogError(id, dialog);
  throw new ToolError('dialog_open', say`Tab ${id} is not closed yet: the page asks "Leave site?", as something entered there may not be saved. `
    .and`handle_dialog with accept: true closes the tab, and what was entered is lost; accept: false keeps the tab open. If you did not enter it yourself, ask the user first.`);
}

// ---- mute_tab ----------------------------------------------------------------------------------
// Chrome's own tab mute (SPEC §5.2 静音). Once an extension has set a tab's mute state (either
// way), Chrome stops applying the site's sound setting to that tab until it closes. So cctether
// writes only when the state has to change, unmutes only a mute it set itself, and never touches
// a tab outside the group (a tab it muted stays muted if it leaves).

const MUTED_BY = {
  cctether: 'by cctether',
  user: 'by the user (or the site\'s sound setting)',
  extension: 'by another extension',
  other: 'by Chrome (not by cctether)',
};

/**
 * Who muted a tab, from its mutedInfo: 'cctether' | 'user' | 'extension' | 'other', or undefined
 * when it is not muted.
 */
export function mutedBy(info, selfId = chrome.runtime.id) {
  if (!info?.muted) return undefined;
  if (info.reason === 'extension') return info.extensionId === selfId ? 'cctether' : 'extension';
  return info.reason === 'user' ? 'user' : 'other';
}

/**
 * Right before a direct chrome.tabs / chrome.windows change made for a call (ctx): may it still be
 * made? Returns the tab as it is now, so the caller decides from it (mutedInfo too) and makes the
 * change with nothing awaited in between. Throws not_shared or no_tab if the tab left the group
 * (since the call began: ctx.since) or was closed, paused if the user paused cctether since then,
 * timeout after its deadline, and why the call's debugger session (ctx.s) is over, if it is.
 * (How the tab is looked at: sharedNow.)
 */
export async function stillAllowed({ paused = () => false, deadline = Infinity, s = null, since = Infinity }, tabId) {
  const { tab, shared } = await sharedNow(tabId, () => {
    if (paused()) throw pausedError();
    if (s?.closed) throw detachedError(tabId, s.endReason);
  });
  if (!tab) throw new ToolError('no_tab', say`Tab ${tabId} was closed.`);
  if (shared === false) throw new ToolError('not_shared', say`Tab ${tabId} left the cctether group, so cctether did not change it.`);
  if (cameBackSince(tabId, since)) throw new ToolError('not_shared', say`The user took tab ${tabId} out of the cctether group while this call was running, so cctether did not change it. It is shared again now.`);
  if (Date.now() > deadline) throw tooLateError();
  if (shared === null) throw new ToolError('busy', say`Tab groups kept changing while cctether checked tab ${tabId}, so it did not change it. Try again in a moment.`);
  return tab;
}

/** open_tab stopped before loading the page: the tab stays as it is (unless it was closed). */
const STOP_WHY = {
  no_tab: say`it was closed`, not_shared: say`it left the cctether group`, busy: say`tab groups kept changing while cctether checked it`,
  paused: say`cctether was paused`, timeout: say`the time for this call ran out`,
};
const loadStop = (tabId, url) => (e) => { throw e.code in STOP_WHY ? notLoaded(tabId, url, STOP_WHY[e.code], e.code) : e; };

function notLoaded(tabId, url, why, code) {
  const closed = code === 'no_tab';
  const e = new ToolError(code, say`Opened tab ${tabId} but did not load ${at(url, 300)}: ${why}.${closed ? '' : say` cctether loaded nothing in it.`}`);
  e.tab = { id: tabId, title: '', url: '' };
  return e;
}

/**
 * open_tab with muted: mute the blank tab before it loads the page (unless something already
 * muted it: no write then); if it isn't muted afterwards, don't load the page.
 */
async function muteNewTab(tabId, url, ctx) {
  const t = await stillAllowed(ctx, tabId).catch(loadStop(tabId, url));
  if (mutedBy(t.mutedInfo) === undefined) await chrome.tabs.update(tabId, { muted: true }).catch(() => {});
  const now = await chrome.tabs.get(tabId).then((x) => mutedBy(x.mutedInfo), () => undefined);
  if (now === undefined) throw notLoaded(tabId, url, say`Chrome did not mute it. Try mute_tab on it, then navigate; or close it with close_tab`, 'internal');
}

export async function muteTab(args, ctx) {
  const want = args.muted !== false;
  const tab = await resolveTab(args.tab, { sessionId: ctx.sessionId, looks: false });
  ctx.touch(tab.id);
  checkSaved(tab.id);
  const { id } = tab;
  const summary = summaryOf(tab);
  // Decided from this read, and written with nothing awaited in between.
  const t = await stillAllowed(ctx, id);
  const by = mutedBy(t.mutedInfo);
  const done = (text) => ({ content: [{ type: 'text', text }], tab: summary });
  // Nothing to change: no write (it would make cctether the owner of the tab's mute state).
  if (want && by !== undefined) return done(say`Tab ${id} was already muted (${own(MUTED_BY[by])}); it stays muted.`);
  if (!want && by === undefined) return done(say`Tab ${id} was not muted; nothing changed.`);
  if (!want && by !== 'cctether') {
    const e = new ToolError('not_own_mute', say`Did not unmute tab ${id}: it was muted ${own(MUTED_BY[by])}, and cctether only undoes its own mute. `
      .and`${by === 'user' ? say`If the user wants to hear it, ask them to unmute it in Chrome (right-click the tab → Unmute site).`
        // (Once an extension has set it, Chrome no longer goes by the site's setting for this tab.)
        : by === 'extension' ? say`Ask the user to unmute it with that extension: Chrome's own "Unmute site" does nothing on such a tab.`
          : say`Ask the user to unmute it in Chrome.`}`);
    e.tab = summary;
    throw e;
  }
  await chrome.tabs.update(id, { muted: want });
  const after = await chrome.tabs.get(id);
  if (!(await isShared(after))) {
    const e = new ToolError('not_shared', say`Tab ${id} left the cctether group just as it was ${want ? say`muted` : say`unmuted`}; it is ${after.mutedInfo?.muted ? say`muted` : say`not muted`} now.`);
    e.tab = summary;
    throw e;
  }
  const now = mutedBy(after.mutedInfo);
  if ((now !== undefined) !== want) {
    const e = new ToolError('internal', say`Asked Chrome to ${want ? say`mute` : say`unmute`} tab ${id}, but it is ${now === undefined ? say`not muted` : say`muted ${own(MUTED_BY[now])}`}.`);
    e.tab = summary;
    throw e;
  }
  return done(want ? say`Muted tab ${id}: no sound from it reaches the user, also after it navigates.`
    : say`Unmuted tab ${id} (it was muted by cctether).`);
}

// ---- extensions ------------------------------------------------------------------------------

const TYPE_LABEL = {
  hosted_app: 'hosted app', packaged_app: 'app', legacy_packaged_app: 'legacy app', theme: 'theme', login_screen_extension: 'login screen extension',
};

function extLine(e) {
  const bits = [e.enabled ? 'enabled' : say`disabled${e.disabledReason && e.disabledReason !== 'unknown' ? say` (${e.disabledReason})` : ''}`];
  if (e.installType === 'development') bits.push(say`unpacked`);
  else if (e.installType === 'admin') bits.push(say`installed by policy`);
  if (TYPE_LABEL[e.type]) bits.push(TYPE_LABEL[e.type]);
  if (e.id === chrome.runtime.id) bits.push(say`this is cctether itself`);
  return say`- ${q(e.name, 80)} v${e.version} id=${e.id}: ${join(bits, ', ')}`;
}

export async function listExtensions(_args, { paused }) {
  const all = await chrome.management.getAll();
  if (paused()) throw pausedError();
  all.sort((a, b) => (a.installType === 'development' ? 0 : 1) - (b.installType === 'development' ? 0 : 1) || a.name.localeCompare(b.name));
  const n = all.filter((e) => e.installType === 'development').length;
  const text = [`${all.length} extension${all.length === 1 ? '' : 's'} installed (${n} unpacked):`, ...all.map(extLine)].join('\n');
  return { content: [{ type: 'text', text }] };
}

export async function reloadExtension(args, { paused }) {
  const id = args.id;
  if (id === chrome.runtime.id) {
    throw new ToolError('bad_args', say`That is cctether itself. It can't reload itself: the connection to you would drop. Ask the user to click the reload button for cctether on chrome://extensions.`);
  }
  let info;
  try { info = await chrome.management.get(id); } catch {
    throw new ToolError('not_found', say`No installed extension has the id ${id}. Call list_extensions to see the ids.`);
  }
  if (info.mayDisable === false) {
    throw new ToolError('bad_args', say`${q(info.name)} is installed by policy and can't be turned off and on.`);
  }
  if (!info.enabled) {
    throw new ToolError('bad_args', say`Not done: ${q(info.name)} is switched off, and reloading would switch it on. That is for the user to do, on chrome://extensions; it reads its files again then.`);
  }
  if (paused()) throw pausedError();
  try {
    await withTimeout(chrome.management.setEnabled(id, false), 10000, new Error('timed out disabling'));
    await withTimeout(chrome.management.setEnabled(id, true), 10000, new Error('timed out enabling'));
  } catch (e) {
    throw new ToolError('internal', say`Could not reload ${q(info.name)}: ${e?.message ?? e}. Ask the user to click its reload button on chrome://extensions.`);
  }
  const now = await chrome.management.get(id);
  const text = `Reloaded ${q(now.name)} v${now.version} (${now.enabled ? 'enabled' : 'still disabled'}) by turning it off and on.`
    + ' Its code (background, content scripts, pages) was read again from disk.'
    + ' Changes to manifest.json are NOT picked up this way: if you changed the manifest, ask the user to click the reload button for this extension on chrome://extensions.'
    + ' Tabs that were already open keep the old content scripts until they are reloaded (navigate with action: "reload").';
  return { content: [{ type: 'text', text }] };
}
