// Tools that read or drive a page as a whole: navigate, read_page, find, screenshot,
// resize_viewport, set_color_scheme, evaluate, wait_for. Each gets ctx = { tab, s } where s is the
// tab's debugger session (debugger.js).

import { ToolError, sayMore, tooLateError } from './errors.js';
import { page, pageWithLinks, linksOutsideLogins, isGivenWhole, placesOf, beforeLogin, hasLogin, cutCheckTokens, addressWithoutCheck, sleep, normalizeUrl, imageSize, withTimeout, localNote, onlyHash, pageNote, PDF_NOTE, OTHER_PROGRAM, MAY_CHANGE, checkNote } from './util.js';
import { say, join, own, q, given, at, code, capital, untrusted, carefully, carefullyWithOwn } from '../said.js';
import { notInMarker, markersIn } from '../words.js';
import { isCareful } from '../careful.js';
import { drawSketch } from './sketch.js';
import { exceptionToText } from './format.js';
import { SAVE_URL, textOf, threw } from './save.js';
import { isRestrictedUrl, restrictedMessage, cameBackSince } from '../tabs.js';
import {
  inTurn,
  dialogError, describeDialog, dialogHint, CdpError, isContextGone, detachedError, session, existingSession, enterSession, arrived, crashedNow, underWay, comingsOf, cameToPageAt, crashedError, PICTURE_LOST_MS,
  emulationsReady, saveEmulations, clearLostEmulation,
} from '../debugger.js';
import { SERIALIZE_FN } from '../page-scripts.js';
import { tabSummary, arrivedSummary, lastKnown, noPage, waitTabComplete, lostTab, stillAllowed, whoseDoing } from './browser.js';

const text = (t) => ({ type: 'text', text: t });

// ---- navigate ----------------------------------------------------------------------------------

/** " (HTTP 200)", as far as it is known how the page came. */
const howText = (st) => (st?.status ? say` (HTTP ${st.status})` : st?.bfcache ? say` (restored from the back/forward cache)` : '');

/**
 * What came of a navigation. ok: it has come to an end (debugger.js arrived); st: what was seen of
 * it, null without the debugger; to: where it goes, if not to the page that is there (t).
 */
function loadedText(t, st, ok, timeoutMs, to = t.url) {
  const title = q(t.title || '(no title)', 100);
  const pdf = st?.mime === 'application/pdf' ? say` ${PDF_NOTE}` : '';
  if (!ok) {
    if (st && !st.committed) return say`Still loading after ${timeoutMs} ms: there is no answer yet${to && say` from ${at(to)}`}, so the tab still shows the page from before. Use wait_for to wait for something that only the new page has.`;
    if (st?.pending) return say`Still loading after ${timeoutMs} ms: ${at(t.url)}${howText(st)} ${title} came, but now the tab goes on to ${at(to)}, and there is no answer yet from there. Use wait_for to wait for something that only the next page has.`;
    return say`Still loading after ${timeoutMs} ms: ${at(t.url)} ${q(t.title, 100)}. The page may be usable already; use wait_for or read_page.${pdf}`;
  }
  if (st?.stopped) return say`No new page came: the server may have sent a download or an empty response. The tab shows ${at(t.url)}.`;
  if (st && !st.committed) return say`Went to ${at(t.url)} within the same page (no new page was loaded): ${title}`;
  if (st && !st.loaded) return stillLoading(t, st);
  return say`Loaded ${at(t.url)}${howText(st)}: ${title}${pdf && say`.${pdf}`}`;
}

/** A page that is there but hasn't loaded yet. */
const stillLoading = (t, st) => say`Opened ${at(t.url)}${howText(st)}: ${q(t.title || '(no title)', 100)}. It can be used, but parts of it are still loading.`;

/** The user has taken the tab away from the call: closed it, paused, or taken it out of the group. */
const takenAway = (s) => detachedError(s.tabId, s.closed && s.endReason !== 'chrome' ? s.endReason : 'left_group');

/** Wait without the debugger until the tab has loaded, for a page tool: it ends as its session would. */
async function tabLoaded(ctx, ms) {
  const { tab, paused } = ctx;
  const lost = lostTab(ctx, tab.id);
  const ok = await waitTabComplete(tab.id, ms, lost);
  if (lost()) throw detachedError(tab.id, paused() ? 'paused' : 'left_group');
  return ok;
}

/** navigate when the current page is restricted (no debugger): plain chrome.tabs calls. */
async function navigateWithoutDebugger(ctx, args, timeoutMs) {
  const { tab } = ctx;
  const started = Date.now();
  const url = args.url != null ? normalizeUrl(args.url) : null;
  if (url != null && await isRestrictedUrl(url)) throw new ToolError('restricted_url', restrictedMessage(url));
  await stillAllowed(ctx, tab.id);
  if (url != null) {
    await chrome.tabs.update(tab.id, { url });
  } else if (args.action === 'back') {
    await chrome.tabs.goBack(tab.id);
  } else if (args.action === 'forward') {
    await chrome.tabs.goForward(tab.id);
  } else {
    await chrome.tabs.reload(tab.id);
  }
  await sleep(100);
  const ok = await tabLoaded(ctx, timeoutMs);
  return afterRestrictedLoad(ctx, args, timeoutMs, started, ok, Date.now());
}

/**
 * After a load that ended without the debugger, at loadedAt. seen: what the debugger had seen of it before
 * it was gone. If the page sent the browser on by itself: hops, how often, and was, the session that saw it.
 */
async function afterRestrictedLoad(ctx, args, timeoutMs, started, ok, loadedAt, { seen = null, hops = 0, was = ctx.s } = {}) {
  const { tab, paused, since } = ctx;
  const coming = comingsOf(tab.id);
  const now = await chrome.tabs.get(tab.id).catch(() => null);
  const came = cameToPageAt(tab.id) >= started;
  const t = await tabSummary(tab.id, now);
  if (paused() || cameBackSince(tab.id, since)) throw detachedError(tab.id, paused() ? 'paused' : 'left_group');
  if (!t.shared) {
    // The user may have taken the tab out of the group while it loaded: where it is now is not
    // for Claude to see, and cctether doesn't attach.
    return { content: [text(say`The page was told to load. The tab is no longer shared with cctether (closed, or taken out of the cctether group), so ${args.wait_for ? say`it did not wait for anything` : say`whether it loaded is not known`}.`)], tab: t };
  }
  const to = t.url;
  t.url = now.url || t.url;
  // Chrome can let go of the tab before the debugger tells of a page: extensions can't control it, or
  // none came, as for an address that another program opens. Without the debugger only the tab tells.
  const none = ok && !came && (seen ? !seen.committed : t.url === (tab.url || ''));
  const sent = none && !seen && args.url != null && /^https?:/i.test(normalizeUrl(args.url)); // (a site was asked)
  const error = was?.warnedOf(t.url);
  if (error) throw await notLoaded(was, t.url, error);
  const known = seen?.committed ? lastKnown(ctx.s, seen, t.url, ok) : null;
  const st = !ok && underWay(now) ? { ...known, pending: true } : known;
  let msg = none && !sent ? say`No new page came${args.url != null ? say`: ${OTHER_PROGRAM}` : say`.`} The tab shows ${at(t.url)}.` : loadedText(t, sent ? { stopped: true } : st, ok, timeoutMs, to);
  let look = null;
  if (ok && !seen && !none) {
    look = await lookAfterLoad(ctx, t.url, coming, !!args.wait_for);
    const { shared } = await tabSummary(tab.id); // (that took a moment)
    if (paused() || cameBackSince(tab.id, since) || !shared) throw detachedError(tab.id, paused() ? 'paused' : 'left_group');
    // A page can send the browser on by itself right after it has loaded: the next one is meant then.
    if (look.moved && hops < HOPS_MAX) {
      const over = await tabLoaded(ctx, Math.max(1, started + timeoutMs - Date.now()));
      return afterRestrictedLoad(ctx, args, timeoutMs, started, over, Date.now(), { hops: hops + 1, was: look.was ?? was });
    }
    if (look.unsure) msg = say`Tab ${tab.id} went to ${at(t.url)}: ${q(t.title || '(no title)', 100)}. But cctether can't tell whether that is the page or an error of Chrome's: ${look.unsure}`;
    if (look.note) msg = say`${msg}. ${look.note}`;
  }
  if (args.wait_for) {
    const what = waitWhat(args.wait_for);
    if (look?.blocked) return { content: [text(say`${msg} So it did not wait for ${what}.`)], tab: t };
    // The new page may be one cctether can work on: attach to wait for the condition there.
    if (await isRestrictedUrl(t.url)) {
      msg = say`${msg} ${at(t.url.split(/[?#]/)[0])} is a restricted page, so cctether can't wait for anything on it.`;
    } else if (none || st?.mime === 'application/pdf') {
      msg = say`${msg} So it did not wait for ${what}.`;
    } else if (Date.now() >= started + timeoutMs) {
      msg = say`${msg} ${noTimeLeft(what)}`; // (so there is no need to attach)
    } else {
      const s = await enterSession(tab.id, ctx);
      try {
        msg = say`${msg} ${await afterLoad(ctx, s, args.wait_for, started + timeoutMs, () => comingsOf(tab.id) !== coming, loadedAt)}`;
      } finally {
        s.leave();
      }
    }
  }
  return { content: [text(msg)], tab: t };
}

/** On a page of Chrome's own about a failed load: its code, such as "ERR_CONNECTION_REFUSED", '' if it gives none, or 'empty'. Else null. */
const ERROR_PAGE = "location.protocol !== 'chrome-error:' ? null : document.querySelector('.error-code')?.textContent.trim() ?? (document.body?.firstChild ? '' : 'empty')";

/**
 * A page has loaded without the debugger, and the tab doesn't tell whether it is the page asked for or
 * Chrome's own about what went wrong. So look at it: throws if it is Chrome's. Else { unsure, moved, note,
 * blocked, was }: unsure: why cctether can't tell; moved: because another page is there by now, or about to
 * be (was: the session that heard so); note: what else there is to say; blocked: don't wait for anything on it.
 * coming: comingsOf when the tab was at url. waits: the caller goes on to wait for something there,
 * so without a session this throws, and a dialog is left to that.
 */
async function lookAfterLoad(ctx, url, coming, waits) {
  const { tab } = ctx;
  if (url === 'about:blank' || await isRestrictedUrl(url)) return {};
  const warning = (e) => new ToolError('not_found', say`Could not load ${at(url)}. ${e.said ?? e.message}`);
  // (Whatever is found out then is not about this one.)
  const MOVED = { unsure: say`the tab has gone on to another page since.`, moved: true, blocked: true };
  const moved = () => comingsOf(tab.id) !== coming;
  let s;
  try {
    await stillAllowed(ctx, tab.id);
    s = await enterSession(tab.id, ctx);
  } catch (e) {
    const why = { paused: 'paused', not_shared: 'left_group', no_tab: 'tab_closed' }[e.code];
    if (why && !e.detached) throw detachedError(tab.id, why); // (so that the answer says that the page may have loaded)
    if (moved() || e.was) return { ...MOVED, was: e.was };
    if (e.denied === 'warning') throw warning(e);
    if (e.denied) return { note: e.said, blocked: true }; // another extension's frame: in a page, not in an error
    if (e.code === 'timeout') return { unsure: say`the time for this call ran out before it could look.`, blocked: true };
    if (e.detached || waits) throw e;
    return { unsure: e.said ?? e.message };
  }
  try {
    // A dialog is a page's: Chrome's own have none.
    const met = () => (waits ? {} : { note: say`While it was loading, ${describeDialog(s.dialog)} opened. ${dialogHint(s.dialog)}` });
    if (s.dialog) return moved() ? MOVED : met();
    const r = await s.raceDialog(s.send('Runtime.evaluate', { expression: ERROR_PAGE, returnByValue: true }, { timeoutMs: 2000 })).catch((e) => {
      if (e.detached && !s.warned) throw e;
      return { denied: e.denied === 'warning' && e };
    });
    if (moved() || s.warned) return { ...MOVED, was: s };
    if (r.denied) throw warning(r.denied);
    if (s.dialog) return met();
    const error = r.value?.result?.value;
    if (error === null) return {};
    if (typeof error !== 'string') return { unsure: say`it did not answer.` };
    // (Empty is what is behind its question about a site without https.)
    throw await notLoaded(s, url, error === 'empty' && url.startsWith('http:') ? 'net::ERR_BLOCKED_BY_CLIENT' : /^ERR_/.test(error) ? `net::${error}` : say`Chrome shows an error page`);
  } finally {
    s.leave();
  }
}

/** How many further pages navigate follows that a page sends the browser on to by itself after it has loaded. */
const HOPS_MAX = 5;

export async function navigate(ctx, args) {
  const { tab, s, deadline = Infinity } = ctx;
  if ((args.url == null) === (args.action == null)) {
    throw new ToolError('bad_args', say`Pass either \`url\`, or \`action\` ("back", "forward" or "reload").`);
  }
  if (args.wait_for && args.wait_for.text == null && args.wait_for.selector == null) {
    throw new ToolError('bad_args', say`\`wait_for\` needs \`text\`, \`selector\`, or both.`);
  }
  const timeoutMs = args.timeout_ms ?? 30000;
  if (!s) return navigateWithoutDebugger(ctx, args, timeoutMs);
  const started = Date.now();
  const end = Math.min(started + timeoutMs, deadline);
  const left = () => Math.max(0, end - Date.now());
  const url = args.url != null ? normalizeUrl(args.url) : null;
  if (url != null && await isRestrictedUrl(url)) throw new ToolError('restricted_url', restrictedMessage(url));
  let entryId = null;
  let goal = url && URL.canParse(url) ? new URL(url).href : null; // the address it goes to, if that is known
  if (args.action === 'back' || args.action === 'forward') {
    const h = await s.guardDialog(s.send('Page.getNavigationHistory'));
    const idx = h.currentIndex + (args.action === 'back' ? -1 : 1);
    if (idx < 0 || idx >= h.entries.length) {
      throw new ToolError('not_found', say`There is no page to go ${own(args.action)} to in this tab's history.`);
    }
    entryId = h.entries[idx].id;
    goal = h.entries[idx].url;
  }
  const w = s.navWatch({ own: true, to: goal });
  // Chrome answers the command once the new document is there or has failed. All else is seen in
  // the events, so nothing waits for that answer.
  let refused = null; // { error, status, url, loaderId }, or { thrown }
  let answered = false;
  const command = async () => {
    const wait = { timeoutMs: left() + 1000 };
    if (entryId != null) return s.send('Page.navigateToHistoryEntry', { entryId }, wait);
    if (url == null) return s.send('Page.reload', { ignoreCache: false }, wait);
    const { errorText, loaderId } = await s.send('Page.navigate', { url, transitionType: 'typed' }, wait);
    if (errorText === 'net::ERR_ABORTED') w.calledOff();
    else if (errorText) {
      refused = { error: errorText, status: w.statusOf(loaderId), url, loaderId };
      // Chrome's own page about it comes a moment later. It belongs to this call, not to the next one.
      if (!w.st.error) await s.waitFor((m, p) => m === 'Page.frameNavigated' && p.frame.loaderId === loaderId, 1000);
      if (s.errorPage?.loaderId === loaderId) refused.url = s.errorPage.url; // where it had been sent on to
    } else if (!loaderId) w.within(); // only the #hash changed
  };
  command().catch((e) => { if (!e.detached && !e.noAnswer) refused = { thrown: e }; }).then(() => { answered = true; w.look(); });
  const failed = () => refused && answered;
  const over = (st) => failed() || arrived(st);
  try {
    let t;
    let st;
    let to;
    let wait = null; // what waiting for wait_for has come to while the page was loading
    let endless = false;
    for (let hops = 0; ; hops++) {
      if (args.wait_for) wait = await metWhileLoading(s, w, args.wait_for, end, failed);
      else await w.until(over, left());
      if (refused?.thrown?.denied && url != null) { // there is a page that Chrome keeps to itself
        w.stop();
        return await navigateWithoutDebugger({ ...ctx, s: null }, args, Math.max(1, end - Date.now()));
      }
      if (refused) throw refused.thrown ?? await notLoaded(s, refused.url, refused.error, refused.status, refused.loaderId);
      if (s.closed) {
        if (s.endReason !== 'chrome') throw detachedError(tab.id, s.endReason);
        // Chrome let go of the tab: it does for a PDF, and for a page extensions can't control. The
        // tab still tells when it has loaded.
        w.st.loaded = await tabLoaded(ctx, left());
        return await afterRestrictedLoad(ctx, args, timeoutMs, started, w.st.loaded, Date.now(), { seen: w.st });
      }
      ({ t, st, to } = await arrivedSummary(s, w, tab.id));
      if (!t.shared || s.taken) throw takenAway(s);
      if (wait?.met && (wait.doc !== st.commits || st.pending)) wait = { met: false, looked: false }; // in a page that is being left
      if (wait?.met || s.dialog || crashedNow(st) || arrived(st) || (st.error && !st.pending) || !left()) break;
      // Else it goes on: a page that has loaded sends the browser to the next one by itself (a
      // refresh of 0 s), and that one is meant. But not for ever.
      endless = hops >= HOPS_MAX;
      if (endless) break;
    }
    const { commits } = st;
    if (commits) s.resetWorld(); // (else it is the page that was there, and another call may be at work in it)
    const title = q(t.title || '(no title)', 100);
    let msg;
    if (s.dialog) {
      msg = st.committed ? say`Opened ${at(t.url)}${howText(st)}: ${title}. While it was loading, ${describeDialog(s.dialog)} opened. ${dialogHint(s.dialog)}`
        : say`${dialogError(tab.id, s.dialog).said} The navigation waits for it.`;
      return { content: [text(msg)], tab: t };
    }
    if (crashedNow(st)) throw crashedError(tab.id); // (not the page before: s.crashed)
    if (st.error) throw await notLoaded(s, t.url, st.error, st.status, st.loaderId);
    msg = loadedText(t, st, arrived(st) || endless, timeoutMs, to);
    // (Said of the page that is there, not of the one before when no new one came.)
    if (s.checked && st.committed && !st.pending) msg = say`${msg}${String(msg).endsWith('.') ? '' : say`.`} ${checkNote(tab.id)}`;
    if (!args.wait_for) {
      // (The title tells nothing here: when going back, Chrome puts in the one it knows from then.)
      if (st.sameDoc && !st.committed && arrived(st) && !onlyHash(tab.url, t.url)) msg = say`${msg}. The ${MAY_CHANGE}`;
      return { content: [text(msg)], tab: t };
    }
    const what = waitWhat(args.wait_for);
    if (wait.met) msg = say`${stillLoading(t, st)} ${metText(args.wait_for, wait)}`;
    else if (st.stopped) msg = say`${msg} So it did not wait for ${what}.`;
    else if (st.loaded || !st.committed && arrived(st)) msg = say`${msg} ${await afterLoad(ctx, s, args.wait_for, end, () => w.st.commits > commits)}`;
    else if (st.committed) msg = say`${msg} ${notMetText(what, wait)}`;
    return { content: [text(msg)], tab: t };
  } finally {
    w.stop();
  }
}

/** The page could not be loaded: Chrome shows its own error page. */
async function notLoaded(s, url, errorText, status = null, loaderId = null) {
  const why = await whoseDoing(s, errorText, url, loaderId);
  return new ToolError('not_found', say`Could not load ${at(url)}: ${code(errorText)}${status ? say` (HTTP ${status})` : ''}. ${why || say`Check the address, and whether the site is reachable from the user's browser.`}${localNote(url)}`);
}

// ---- read_page ---------------------------------------------------------------------------------

const NO_TEXT = say`(no visible text. If a screenshot shows some, it is in an image or a canvas, or in a closed shadow root, which cctether can't read: go by the screenshot.)`;
const NO_PAGE = say`(Chrome shows an empty page of its own here. It may be asking the user something that cctether can't see, such as whether to open a site without https: ask them to look at this tab, or use another source.)`;
const NOT_READABLE_PDF = say`(${PDF_NOTE})`;
const BODY_HIDDEN = say`the page shows nothing right now, its <body> is hidden. Some pages do that until they are ready: wait_for what you expect, or take a screenshot`;

const NUMBERS = say`Pass a [number] as \`ref\` to click, type, hover, select_option, scroll or screenshot. Numbers stay valid until the page navigates, reloads or puts another record in that row.`;
const noElements = (r, sel) => `(no interactive elements found${!r.hidden ? '' : sel ? ': this element is hidden' : `: ${BODY_HIDDEN}`})`;
/** What stands above the list of elements. */
function listHead(r, sel) {
  return say`${r.total} interactive elements${r.total > r.shown ? say` (first ${r.shown} listed)` : ''}`
    .and`${sel ? say` inside ${own(sel)}` : ''}. Viewport ${r.vw}×${r.vh}; ↑ ↓ ← → = outside the viewport in that direction.`
    .and`${r.grouped ? say` Grouped: open dialogs first, then the main content, then the rest of the page, navigation last.` : ''}`
    .and`${r.frames ? say` Elements inside frames (iframes) are listed where the frame is, after a "── in frame … ──" line; they work like the others.` : ''}`
    .and`${r.blind ? say` ${r.blind === 1 ? say`One frame` : say`${r.blind} frames`} can't be seen into (another site's, or sandboxed): listed as iframe.` : ''}`
    .and`${r.pdfs ? say` ${thereArePdfs(r)}: take a screenshot.` : ''}`;
}

/**
 * read_page in careful mode: the whole text is filtered first and divided into pages then, so that no word is
 * cut in two before it is judged. from_text is looked for in that filtered text only, so its answer depends on
 * nothing else: it can't tell what is hidden. What isn't done there (html, links) is refused before.
 */
async function readCarefully({ tab, s, showFor }, args) {
  const { mode = 'text', selector, offset = 0, max_chars: max = 20000 } = args;
  const r = await s.lib(mode === 'text' ? 'readText' : 'interactive', [{ selector }]);
  const how = { show: showFor(tab.id, r.url) };
  let header = say`Title: ${r.title}\nURL: ${at(r.url)}${selector ? say`\nSelector: ${own(selector)}${r.hidden ? say` (this element is hidden)` : ''}` : ''}`;
  let after = '';
  let { text: body, own: ours } = carefullyWithOwn(mode === 'text' ? r.text : r.lines.join('\n'), how);
  const none = !body;
  if (mode === 'text') {
    if (r.frames || r.blind || r.pdfs) header = say`${header}\n${frameNote(r)}`;
    if (none) body = String(!selector && r.url.startsWith('chrome-error:') ? NO_PAGE : !r.hidden ? NO_TEXT : selector ? '(it shows no text while it is hidden)' : `(no visible text: ${BODY_HIDDEN})`);
  } else {
    header = say`${header}\n${listHead(r, selector)}`;
    if (none) body = noElements(r, selector);
    after = NUMBERS;
  }
  const pdf = body.length < 1000 && offset === 0 && await s.lib('isPdf');
  if (pdf) body = String(NOT_READABLE_PDF);
  if (none) ours = [[0, body.length]];
  // (In the list, the words of cctether's that count only if the page has no such place aren't told from the others: all do.)
  const place = args.from_text == null || pdf ? null
    : startAt(args, mode, body, [...markersIn(body), ...(none || mode === 'text' ? ours : [])], none || mode === 'text' ? [] : ours, unreadIn(r), { none, careful: true });
  const from = notInMarker(body, Math.min(place?.offset ?? offset, body.length));
  const to = notInMarker(body, Math.min(from + max, body.length));
  const notes = [place?.note, pageNote(from, to, body.length), after, s.checked && checkNote(s.tabId)].filter(Boolean);
  // (All of it is judged here: by now the tab may be on another page than the one it is from.)
  return { content: [text(say`${untrusted(own(`${carefully(header, how)}\n\n${body.slice(from, to)}`))}${join(notes.map((n) => say`\n${n}`), '')}`)] };
}

export async function readPage(ctx, args) {
  if (isCareful(ctx.tab.id)) return readCarefully(ctx, args);
  const { s } = ctx;
  const mode = args.mode ?? 'text';
  const offset = args.offset ?? 0;
  const max = args.max_chars ?? 20000;
  const sel = args.selector;
  let header;
  let body;
  // For from_text, [from, to) each: where in body cctether itself speaks, and what it adds to say
  // which frame or element is meant. (An older page library, from before an update, gives neither.)
  let own = [];
  let labels = [];
  let links = null;
  let places;
  let unread = '';
  let after = '';
  const take = (t, r) => { ({ text: body, lists: [own, labels] } = cutCheckTokens(t, r.own ?? [], r.heads ?? [])); };
  if (mode === 'text') {
    const r = await s.lib('readText', [{ selector: sel, links: args.links }]);
    header = say`Title: ${r.title}\nURL: ${at(r.url)}${sel ? say`\nSelector: ${sel}${r.hidden ? say` (this element is hidden)` : ''}` : ''}`;
    if (r.frames || r.blind || r.pdfs) header = say`${header}\n${frameNote(r)}`;
    unread = unreadIn(r);
    const all = r.links?.map((l) => (l.address ? { ...l, address: addressWithoutCheck(l.address) } : l));
    const placed = (all ?? []).filter((l) => !l.why);
    ({ text: body, lists: [own, labels, places] } = cutCheckTokens(r.text, r.own ?? [], r.heads ?? [], placed.map((l) => [l.from, l.to])));
    if (args.links) {
      links = linksOutsideLogins(body, placed.map((l, i) => ({ address: l.address, from: places[i][0], to: places[i][1] })).filter((l) => l.to > l.from && isGivenWhole(l.address)))
        .sort((a, b) => a.to - b.to);
      header = say`${header}\n${linksNote(all, links)}`;
    }
    if (!body) {
      body = String(!sel && r.url.startsWith('chrome-error:') ? NO_PAGE : !r.hidden ? NO_TEXT : sel ? '(it shows no text while it is hidden)' : `(no visible text: ${BODY_HIDDEN})`);
      own = [[0, body.length]];
    }
  } else if (mode === 'interactive') {
    const r = await s.lib('interactive', [{ selector: sel }]);
    header = say`Title: ${r.title}\nURL: ${at(r.url)}\n${listHead(r, sel)}`;
    unread = unreadIn(r);
    take(r.lines.join('\n'), r);
    if (!body) {
      body = noElements(r, sel);
      own = [[0, body.length]];
    }
    after = NUMBERS;
  } else {
    const r = await s.lib('html', [{ selector: sel }]);
    take(r.html, r);
    unread = say`${blindText(r)}${r.capped ? say` (There are more than 20 frames; only the first 20 were looked at.)` : ''}${r.frames ? say` (The documents of ${r.frames} frame${r.frames === 1 ? '' : say`s`} in it are not part of its HTML: pass a selector for the iframe.)` : ''}${r.shadows ? say` (Neither is the shadow DOM of ${r.shadows} element${r.shadows === 1 ? '' : say`s`}: mode "text" and "interactive" read it.)` : ''}`;
    const removed = [r.scripts && `${r.scripts} inline <script> bodies`, r.styles && `${r.styles} <style> bodies`, r.attrs && `${r.attrs} long attribute values`]
      .filter(Boolean);
    if (removed.length) unread = say`${unread} (Left out, so not searched: ${join(removed, ', ')}. Use evaluate to look in them.)`;
    header = say`Title: ${r.title}\nURL: ${at(r.url)}\nHTML of ${sel || say`body`} (${body.length} characters)${removed.length ? say`; shortened: ${join(removed, ', ')}` : ''}.`
      .and`${r.frames ? say` The documents of ${r.frames} frame${r.frames === 1 ? '' : say`s`} (iframes) inside it are not included: pass a selector for the iframe to get its HTML.` : ''}`
      .and`${r.shadows ? say` The shadow DOM of ${r.shadows} element${r.shadows === 1 ? '' : say`s`} in it is not included: mode "text" and "interactive" read it; for its HTML, use evaluate with element.shadowRoot.innerHTML.` : ''}`;
  }
  // (Little enough to be a PDF: all of it is in Chrome's viewer. Asked only then, as it is one more round trip.)
  const pdf = body.length < 1000 && offset === 0 && await s.lib('isPdf');
  if (pdf) body = String(NOT_READABLE_PDF);
  const from = args.from_text == null || pdf ? null : startAt(args, mode, body, own, labels, unread);
  const p = links && !pdf ? pageWithLinks(body, links, from?.offset ?? offset, max) : page(body, from?.offset ?? offset, max);
  const out = untrusted(`${header}\n\n${p.slice}`) + [from?.note, p.note, after, s.checked && checkNote(s.tabId)].filter(Boolean).map((x) => `\n${x}`).join('');
  return { content: [text(out)] };
}

/**
 * read_page's from_text: { offset, note } of the first place in `body` that has it. In the list of
 * elements that is the beginning of its line. What cctether says there itself (ours) doesn't count;
 * what it labels frames and elements with only does if the page itself has no such place.
 * unread: what to add about parts of the page that couldn't be searched. none: is body no more than cctether's
 * word that there is nothing? careful: it is a filtered text, where the markers have to be among `ours`.
 */
function startAt({ from_text: wanted, selector }, mode, body, ours, labels, unread, { none = ours.length === 1 && ours[0][1] - ours[0][0] === body.length, careful = false } = {}) {
  let { at, ends, loose } = placesOf(body, wanted, [...ours, ...labels], mode);
  let lines = mode === 'interactive';
  if (!at.length && labels.length) {
    ({ at, ends, loose } = placesOf(body, wanted, ours, mode));
    lines = true;
  }
  const starts = lines ? [...new Set(at.map((i) => body.lastIndexOf('\n', i) + 1))] : at;
  const what = { text: 'text', interactive: 'list of interactive elements', html: 'HTML' }[mode];
  if (!starts.length) {
    throw new ToolError('not_found', say`${given(wanted, 200)} is not in ${careful ? say`what careful mode hands over of ` : ''}the ${what} of ${selector ? given(selector, 200) : say`the page`} `
      .and`${none ? own(body) : say`(all ${body.length} characters were searched, also ignoring capitals and spaces).`}${unread} `
      .and`${careful ? say`Hidden words can't be found this way: use common words near them, name the ones you know with \`show\` in careful_mode, or use find.`
        : say`Check the words with ${mode === 'text' ? say`a screenshot` : say`mode "text" or a screenshot`}, use wait_for if they appear later, or read without from_text.`}`);
  }
  const [first, ...more] = starts.slice(0, 6).map((i) => (lines ? i : beforeLogin(body, i)));
  const found = hasLogin(body, at[0], ends[0]) ? say`that text` : given(wanted, 100); // (a login isn't repeated)
  const others = starts.length === 1 ? say`the only one` : say`the first of ${starts.length}; the ${more.length < starts.length - 1 ? say`next ones start` : more.length === 1 ? say`other one starts` : say`others start`} at offset ${join(more, ', ')}`;
  return { offset: first, note: say`Started at the ${lines ? say`line` : say`place`} with ${found}${loose ? say`, found by ignoring capitals and spaces` : ''} (${others}). To go on, pass offset without from_text.` };
}

const cappedText = (r) => (r.capped ? say` (Only the first 20 frames were searched.)` : '');
/** What of the page isn't in its text, or in the list of its elements. */
const unreadIn = (r) => say`${blindText(r)}${cappedText(r)}${r.total > r.shown ? say` (The list has only the first ${r.shown} of ${r.total} elements.)` : ''}`;
const thereArePdfs = ({ pdfs, guess }) => say`There ${pdfs === 1 ? (guess ? say`seems to be a PDF` : say`is a PDF`) : say`${guess ? say`seem to be` : say`are`} ${pdfs} PDFs`} in the page, whose text can't be read`;

/**
 * What read_page's text says about the addresses in it. all: the links as the page library gives them
 * (linksIn; undefined from one from before an update), given: those with an address in the text.
 */
function linksNote(all, given) {
  if (!all) return 'Links: no addresses, because this page was opened before cctether was updated. Reload it and read it again.';
  const addresses = new Set(given.map((l) => l.address));
  const left = new Map();
  for (const l of all) if (!l.address || !addresses.has(l.address)) left.set(l.why ?? 'secret', (left.get(l.why ?? 'secret') ?? 0) + 1);
  const said = [
    ['long', 'over 200 characters, on this site'],
    ['huge', 'over 2000 characters'],
    ['bare', 'without words (a picture)'],
    ['place', 'to a place in this page'],
    ['other', 'not to a web address (mailto:, javascript: and the like)'],
    ['secret', 'with a login in them, or otherwise not to be shown as they are'],
    ['lost', "whose place in the text can't be told"],
  ].filter(([why]) => left.has(why)).map(([why, what]) => `${left.get(why)} ${what}`);
  return say`${given.length ? say`Links: the address follows the words, in < >. A repeated one is given only once.` : say`Links: ${all.length ? say`no address to give` : say`there are none here`}.`}`
    .and`${said.length ? say` Left out: ${join(said, ', ')}.` : ''}`
    .and`${left.has('long') || left.has('huge') || left.has('bare') || left.has('lost') ? say` Click those with mode "interactive", or get their addresses with evaluate.` : ''}`;
}

/** What read_page's text says about frames. */
function frameNote(r) {
  const parts = [];
  if (r.frames) parts.push(say`The text of ${r.frames} ${r.frames === 1 ? say`frame` : say`frames`} (iframes) follows the page's own, each after a "── frame … ──" line.`);
  if (r.blind) parts.push(say`${r.blind === 1 ? say`One frame` : say`${r.blind} frames`} can't be read (another site's, or sandboxed).`);
  if (r.pdfs) parts.push(say`${thereArePdfs(r)}.`);
  if (r.capped) parts.push(say`Only the first 20 frames were read.`);
  return join(parts, ' ');
}

// ---- find --------------------------------------------------------------------------------------

/**
 * The site a selector looks for in the addresses of links (a[href*="example.com"]), or null. Only
 * where that is plain: one selector that ends with it, and what looks like a site's name.
 */
export function siteSought(selector) {
  const part = /^[^,]*\[\s*href\s*\*=\s*(["'])([^"'\\]+)\1\s*i?\s*\]\s*$/i.exec(selector ?? '')?.[2];
  return /^(?:(?:https?:)?\/\/)?((?:[a-z\d-]+\.)+[a-z]{2,}(?::\d+)?)\/?$/i.exec(part ?? '')?.[1].toLowerCase() ?? null;
}

export async function find({ s }, args) {
  if (args.selector == null && args.text == null) throw new ToolError('bad_args', say`Pass \`selector\`, \`text\`, or both.`);
  const site = siteSought(args.selector);
  const r = await s.lib('find', [{ selector: args.selector, text: args.text, row: args.row, limit: args.limit ?? 20, site }]);
  const what = say`${args.text != null
    ? say`text ${given(args.text, 200)}${args.selector != null ? say` in what matches ${given(args.selector, 200)}` : ''}`
    : given(args.selector, 200)}${args.row != null ? say` in the row with ${given(args.row, 200)}` : ''}`;
  if (!r.count) {
    if (await s.lib('isPdf')) return { content: [text(say`Found nothing for ${what}. ${PDF_NOTE}`)] };
    const none = r.cut ? say`Among the first ${r.cut} elements that the selector finds, none is visible and has ${what}. There are more: use a narrower selector.`
      : args.text != null ? say`No visible element has ${what}.` : say`No elements match ${what}.`;
    return { content: [text(say`${none}${r.blind}`)] };
  }
  const lines = r.items.map((it) => {
    const [x, y, w, h] = it.rect;
    return say`[${it.ref}] ${it.tag}${it.attrs.length ? say` ${join(it.attrs, ' ')}` : ''}${it.text ? say` ${q(it.text, Infinity)}` : ''} at (${x}, ${y}) ${w}×${h}, ${it.vis}`
      .and`${it.contains ? say` (contains it)` : ''}${it.part ? say` (only a part of ${it.part})` : ''}${it.row ? say` ${it.row}` : ''}${it.frame}`;
  });
  const exact = r.exact != null ? say`, ${r.exact} with exactly that text or name, listed first` : '';
  const head = say`${r.count} ${r.count === 1 ? say`element` : say`elements`} match ${what}${exact}${r.count > r.items.length ? say` (showing the first ${r.items.length})` : ''}.`
    .and`${r.cut ? say` Only the first ${r.cut} elements that the selector finds were looked at: use a narrower one if it isn't here.` : ''}`;
  const aside = r.items.filter((it) => it.aside).map((it) => say`[${it.ref}]`);
  const note = aside.length ? say`\nIn ${join(aside.slice(0, 10), ', ')}${aside.length > 10 ? say` and ${aside.length - 10} more` : ''}, ${own(site)} is only in the part of the address after ? or #: `
    .and`not a link straight to that site. To find those: a[href^="https://${own(site)}/"] (without other subdomains of it).` : '';
  return {
    content: [text(say`${head}\n${untrusted(join(lines, '\n'))}\nPositions are viewport CSS pixels (x, y, width×height), also for elements in frames. Pass a [number] as \`ref\` to other tools.${note}`)],
  };
}

// ---- screenshot --------------------------------------------------------------------------------

// Claude's image limits (Claude docs, "vision-coordinates", standard tier): the long edge at most
// 1568 px, and at most 1568 visual tokens of 28×28 px. An image over either is scaled down again
// on Claude's side, and then points measured on it no longer match what we said (a 1920×1080
// viewport as 1568×882 becomes 1456×819 there). Newer models allow more, but which model is on
// the other side is unknown here.
const MAX_EDGE = 1568;
const MAX_TOKENS = 1568;
const PATCH = 28;
const FULL_PAGE_MAX_HEIGHT = 16000;
// Element screenshots are for looking closely: up to 2 image px per CSS px (SPEC §5.2). Chrome
// renders them again at that scale, so they are sharp on a 1× screen too.
const ELEMENT_MAX_SCALE = 2;

// Base64 length an image may have. Claude Code re-encodes images over 5 MB (and then points
// measured on them no longer match), and `cctether mcp` before 0.9.1 drops replies over 4 MiB.
// Only busy PNGs get near it; a bigger one is captured again, smaller.
const MAX_IMAGE_B64 = 3900000;
/** Scale factor (per side) that should bring a base64 image of length n under MAX_IMAGE_B64. */
const shrinkFor = (n) => Math.sqrt(MAX_IMAGE_B64 / n) * 0.95;

const tokensOf = (w, h) => Math.ceil(w / PATCH) * Math.ceil(h / PATCH);
const withinLimits = (w, h) => Math.max(w, h) <= MAX_EDGE && tokensOf(w, h) <= MAX_TOKENS;

/** The largest scale ≤ max at which a w×h CSS px area fits both image limits. */
export function fitScale(w, h, max = 1) {
  const fits = (s) => withinLimits(Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s)));
  let hi = Math.min(max, MAX_EDGE / Math.max(w, h));
  if (fits(hi)) return hi;
  let lo = 0;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (fits(mid)) lo = mid; else hi = mid;
  }
  return lo;
}

// Screenshots are numbered, so that click/hover/scroll can take a point on the image and convert
// it themselves (SPEC §5.2). Numbers are kept per tab session (the last SHOTS_KEPT); they start at
// a random number so that a number from before a service-worker restart is unlikely to name a
// different screenshot now.
const SHOTS_KEPT = 20;
let nextShot = 1 + Math.floor(Math.random() * 9000);
/** Screenshot number -> tab id, for a clear message when a number from another tab is used. */
const shotTabs = new Map();

function remember(s, tabId, shot) {
  const id = nextShot++;
  s.shots.set(id, shot);
  while (s.shots.size > SHOTS_KEPT) s.shots.delete(s.shots.keys().next().value);
  shotTabs.set(id, tabId);
  while (shotTabs.size > 500) shotTabs.delete(shotTabs.keys().next().value);
  return id;
}

/**
 * The viewport point for point (x, y) of screenshot `id`, after checking that the page still is
 * as the screenshot showed it. Points of full-page and element screenshots are scrolled into view
 * first if needed. Returns { x, y, note }.
 */
export async function shotPoint(s, tabId, id, x, y) {
  const shot = s.shots.get(id);
  if (!shot) {
    const other = shotTabs.get(id);
    throw new ToolError('bad_args', other != null && other !== tabId
      ? say`Screenshot ${id} is of tab ${other}, not tab ${tabId}. Pass tab: ${other}, or take a screenshot of this tab.`
      : say`Screenshot ${id} is not known for tab ${tabId}: cctether keeps the last ${SHOTS_KEPT} per tab, until it lets go of the tab (5 min without tool calls, or a pause). Take a new screenshot.`);
  }
  if (shot.kind === 'stitched') {
    throw new ToolError('bad_args', say`Screenshot ${id} was stitched together while scrolling an element, so its points can't be clicked. Use ref or text, or take a viewport screenshot.`);
  }
  if (x < 0 || y < 0 || x > shot.w || y > shot.h) {
    throw new ToolError('bad_args', say`(${x}, ${y}) is outside screenshot ${id}, which is ${shot.w}×${shot.h} px.`);
  }
  const m = await s.lib('metrics');
  const changed = [];
  if (m.doc !== shot.doc) changed.push(say`the page navigated or reloaded`);
  if (Math.abs(m.vw - shot.vw) > 1 || Math.abs(m.vh - shot.vh) > 1) changed.push(say`the viewport changed from ${shot.vw}×${shot.vh} to ${m.vw}×${m.vh} CSS px`);
  // A full-page screenshot is in page coordinates; the others show the viewport as it was.
  if (shot.kind !== 'page' && (Math.abs(m.scrollX - shot.scrollX) > 1 || Math.abs(m.scrollY - shot.scrollY) > 1)) {
    changed.push(say`the page scrolled (from x=${Math.round(shot.scrollX)}, y=${Math.round(shot.scrollY)} to x=${Math.round(m.scrollX)}, y=${Math.round(m.scrollY)})`);
  }
  if (changed.length) {
    throw new ToolError('stale_screenshot', say`Not done: since screenshot ${id}, ${join(changed, ' and ')}, so that point may show something else now. Take a new screenshot and use its number.`);
  }
  // Page coordinates of the point, then viewport coordinates now.
  const px = shot.x0 + x * shot.rx;
  const py = shot.y0 + y * shot.ry;
  let sx = m.scrollX;
  let sy = m.scrollY;
  const scrollTo = async (part) => {
    const r = await s.lib('scrollPageTo', [{ x: px, y: py, part }]);
    if (r.doc !== shot.doc) throw new ToolError('stale_screenshot', say`Not done: the page navigated while scrolling to that point of screenshot ${id}. Take a new screenshot.`);
    sx = r.scrollX;
    sy = r.scrollY;
    note = say` (scrolled the page to y=${Math.round(sy)} first)`;
  };
  const inside = () => px - sx >= 0 && py - sy >= 0 && px - sx < m.vw && py - sy < m.vh;
  let note = '';
  if (!inside() && shot.kind !== 'page') {
    throw new ToolError('bad_args', say`That point of screenshot ${id} is outside the viewport now. Scroll it into view and take a new screenshot, or use a full-page screenshot.`);
  }
  if (!inside()) {
    await scrollTo();
    if (!inside()) throw new ToolError('bad_args', say`Could not scroll page point (${Math.round(px)}, ${Math.round(py)}) of screenshot ${id} into the viewport.`);
  }
  // A picture of the whole page shows fixed and sticky elements where they were in the window at
  // that moment. With the page scrolled since, something else is there now, or they cover something else.
  if (shot.kind === 'page' && (Math.abs(sx - shot.scrollX) > 1 || Math.abs(sy - shot.scrollY) > 1)) {
    const look = () => s.lib('shotBars', [{ key: shot.key, px, py, x: px - sx, y: py - sy }]);
    let b = await look();
    for (const part of [0.5, 0.25, 0.75]) {
      if (!b.over) break;
      await scrollTo(part);
      b = await look();
    }
    const again = say`Take a new screenshot and use its number.`;
    if (b.was || b.maybe) throw new ToolError('stale_screenshot', say`Not done: that point of screenshot ${id} ${b.was ? say`is on ${b.was}` : say`may be on ${b.maybe}`}. ${again}`);
    if (b.over) throw new ToolError('stale_screenshot', say`Not done: ${b.over}, which does not scroll with the page, now covers what screenshot ${id} shows at that point. ${again}`);
  }
  // What is at the point itself: the frames there and the areas that scroll there must be as
  // the screenshot showed them (SPEC §5.2).
  const c = await s.lib('shotCheck', [{ key: shot.key, frames: shot.frames, x: px - sx, y: py - sy }]);
  if (c.refuse) throw new ToolError('bad_args', say`Not done: ${c.refuse}. cctether can't check what is there, so points of screenshots can't be used there; a new screenshot won't change that. ${c.instead}.`);
  if (c.changed.length) {
    throw new ToolError('stale_screenshot', say`Not done: since screenshot ${id}, ${join(c.changed, ' and ')}, so that point may show something else now. Take a new screenshot and use its number.`);
  }
  return { x: px - sx, y: py - sy, note };
}

/**
 * Background tab, or its window is minimized. (The page can't tell: while cctether is attached, it
 * is told that it can be seen, and gets its frames, see setFocusEmulationEnabled.)
 */
async function isHiddenTab(tabId) {
  try {
    const t = await chrome.tabs.get(tabId);
    if (!t.active) return true;
    const w = await chrome.windows.get(t.windowId);
    return w.state === 'minimized';
  } catch {
    return true;
  }
}

/** The tab's size as the browser has it, in px at 100 % zoom (what Chrome takes sizes in too), or null. */
async function tabSize(tabId) {
  const t = await chrome.tabs.get(tabId).catch(() => null);
  return t?.width > 0 && t.height > 0 ? { width: t.width, height: t.height } : null;
}

/** Calls resolve(GONE) once the page has gone, and what was asked of it has had that long to answer. Returns off(). */
const GONE = 'gone';
const pageGone = (s, resolve) => s.on((m, p) => { if (m === 'Page.frameNavigated' && !p.frame.parentId) setTimeout(resolve, PICTURE_LOST_MS, GONE); });
/** How long after the end of its call a picture may still keep others waiting (longer while a dialog is open). */
const PICTURE_STUCK_MS = 30000;

/** Milliseconds until `end`, at most `max` (as long as a command may take), and never none. */
const upTo = (end, max = 10_000) => Math.max(1, Math.min(max, end - Date.now()));

/** Before something is changed: not once the time for the call is over (it would still happen, however short its own time). */
function inTime(deadline) {
  if (Date.now() > deadline) throw tooLateError();
}

/**
 * Wait (until `end`) for a picture that an earlier call has given up on: Chrome can still be at it, and
 * then no other may begin, nor may the size of the tab change (see takePicture). One that has had no
 * answer for long is forgotten after that, or it would be in the way for ever; so is one of a page that
 * has gone meanwhile.
 */
async function pictureOver(s, end) {
  const { picture } = s;
  if (!picture) return;
  let off;
  const lost = new Promise((resolve) => { off = pageGone(s, resolve); });
  const gone = await Promise.race([picture, lost, s.sleep(upTo(end, 60_000))]);
  off();
  if (s.picture !== picture || s.closed) return;
  if (gone === GONE) {
    s.picture = null;
    return;
  }
  if (Date.now() - s.pictureAt > PICTURE_STUCK_MS && !s.dialog) s.picture = null;
  throw new ToolError('timeout', say`Not done: Chrome was still busy with an earlier picture of the tab. Try again.`);
}

/**
 * Page.captureScreenshot. While Chrome takes a picture of a part of the page, the tab has another
 * size, and afterwards it gets the size back that it had at the start. Whatever else changes the
 * size in between leaves the user's tab at a wrong one: a second picture, another viewport, the
 * window being resized, the debugger letting go. So a tab has one at a time, with no change of the
 * viewport meanwhile (the lane 'shot', debugger.js), until Chrome has answered, which can be long
 * after the call has ended (a dialog, a time limit): pictureRest. If the size was changed all the
 * same, or the answer went away with the page, the tab is put right after it.
 */
function takePicture(ctx, params, timeoutMs) {
  const { s, tab, docGen, room } = ctx;
  const tabId = tab.id;
  // For a picture of more than the window Chrome takes the scrollbars away. That would lay the page
  // out anew (wider, so things are elsewhere), and it doesn't put them back by itself: hold the page
  // at the size it has beside them, until the picture is over (room, see pageShot; not with an override).
  const beyond = params.captureBeyondViewport;
  const hold = beyond ? room : null;
  const navigated = () => {
    throw new ToolError('navigated', say`The page navigated or reloaded while its picture was being taken, so there is none. Take the screenshot again.`);
  };
  let off;
  const lost = new Promise((resolve) => { off = pageGone(s, resolve); });
  // The user (or capture) goes to the tab in the middle of it: that gives it its own size back too soon.
  let shown = false;
  const noteShown = (info) => { shown ||= info.tabId === tabId; };
  chrome.tabs.onActivated.addListener(noteShown);
  let size = null;
  let sent = false;
  let kept = false; // keepSize
  // Too late: it is another page now, and the call may be over (lost).
  const still = (end) => {
    if (s.docGen !== docGen) navigated();
    inTime(end);
  };
  const answer = (async () => {
    const end = Date.now() + timeoutMs;
    await pictureOver(s, end);
    size = await tabSize(tabId);
    const zoom = hold && await pageZoom(tabId);
    still(end);
    if (beyond) {
      kept = true;
      // (Not every document can have it, one of XML for instance.)
      await s.lib('keepSize', [true], { timeoutMs: upTo(end, timeoutMs), retry: false, check: () => still(end) }).catch(() => {});
    }
    while (s.scopeCheck) await s.scopeCheck; // (send would wait for it, after what is checked here)
    if (s.dialog) throw dialogError(tabId, s.dialog);
    still(end);
    sent = true;
    if (hold) sendViewport(s, hold, zoom).catch(() => {});
    const r = await s.send('Page.captureScreenshot', params, { timeoutMs: upTo(end, timeoutMs) });
    // Of which page it is can't be told then, nor whether that one had drawn anything yet.
    if (s.docGen !== docGen) navigated();
    return r;
  })();
  s.pictureRest = (async () => {
    const stuck = async () => {
      do await sleep(PICTURE_STUCK_MS); while (s.dialog);
      return true;
    };
    const gone = await Promise.race([answer.catch(() => {}).then(() => s.picture && Promise.race([s.picture, stuck()])), lost]);
    off();
    const now = await tabSize(tabId);
    chrome.tabs.onActivated.removeListener(noteShown);
    if (s.closed) return;
    // (Should this fail, the page does it itself after a while.)
    if (kept) await s.lib('keepSize', [false], { timeoutMs: 1000, retry: false }).catch(() => {});
    if (!sent) return; // (nothing of this one is under way)
    if (gone) s.picture = null;
    const resized = size && now && (now.width !== size.width || now.height !== size.height);
    ctx.disturbed = resized ? 'resized' : shown ? 'shown' : null;
    if (gone || resized) await fitTab(s, tabId, Date.now() + 10_000);
    else if (hold) await s.send('Emulation.clearDeviceMetricsOverride');
    if (kept) await s.lib('barsBack', [], { timeoutMs: 2000, retry: false });
  })().catch(() => {});
  return Promise.race([answer, lost.then(navigated)]);
}

/**
 * Give the tab the size it should have, wherever Chrome has it now. With a viewport override, that
 * is set again. Without one there is no command for it, but a picture does it: it puts back the size
 * it found, so one is taken while the tab is held at the right size by an override, which ends in the
 * middle of it. The page sees no more than one px less for a moment. If that is not done by `end`, or
 * Chrome is still busy with the picture (the page doesn't answer), the next picture has to see to it.
 */
async function fitTab(s, tabId, end) {
  s.unsettled = true; // until it is done
  await pictureOver(s, end);
  const zoom = await pageZoom(tabId);
  if (s.viewport) {
    await sendViewport(s, s.viewport, zoom, upTo(end));
    s.unsettled = false;
    return;
  }
  let size = await tabSize(tabId);
  for (let i = 0; size && i < 5 && Date.now() < end; i++) {
    const [, picture] = await Promise.allSettled([
      s.send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 0, mobile: false }, { timeoutMs: upTo(end) }),
      s.send('Page.captureScreenshot', { format: 'jpeg', quality: 1, clip: { x: 0, y: 0, width: size.width, height: size.height - 1, scale: 1 } }, { timeoutMs: upTo(end, 3000) }),
      s.send('Emulation.clearDeviceMetricsOverride', {}, { timeoutMs: upTo(end) }),
    ]);
    if (s.picture) return;
    await s.send('Emulation.clearDeviceMetricsOverride', {}, { timeoutMs: upTo(end) });
    const now = await tabSize(tabId);
    // (Only that picture puts the size right: one that Chrome refused has not.)
    if (picture.status === 'fulfilled' && now?.width === size.width && now.height === size.height) {
      s.unsettled = false;
      return;
    }
    size = now; // or it changed again meanwhile (the user is resizing the window)
  }
}

/** How long to wait for a picture, and after which time to bring a tab in the background to the front for it. */
const PICTURE_MS = 23000;
const FRONT_MS = 8000;

async function capture(ctx, params, hidden) {
  const { s, tab, deadline = Infinity } = ctx;
  // A hidden (background) tab only paints a fresh frame when something asks for frames; without
  // this a capture after the page changed can stall for seconds. A tiny screencast keeps it
  // painting while we capture, without bringing the tab to the front.
  s.capturing++; // tells a resize_viewport reset not to stop the screencast under us
  let timer;
  let inFront = false;
  try {
    if (hidden) {
      const frame = s.waitFor((m) => m === 'Page.screencastFrame', 1000);
      await startScreencast(s);
      await frame;
    }
    const left = deadline - Date.now();
    if (left <= 0) throw new ToolError('timeout', say`Not done: the time for this call ran out before the screenshot was finished. Try again.`);
    const picture = s.guardDialog(takePicture(ctx, params, Math.min(PICTURE_MS, left)));
    const slow = await Promise.race([picture.then(() => false, () => false), new Promise((r) => { timer = setTimeout(r, FRONT_MS, true); })]);
    // Still nothing: bring the tab to the front, and go on waiting. (Not ask again: see takePicture.)
    if (slow && !(await stillAllowed(ctx, tab.id)).active) {
      // (Chrome refuses while the user holds a tab with the mouse.)
      inFront = await chrome.tabs.update(tab.id, { active: true }).then(() => true, () => false);
      ctx.broughtToFront ||= inFront;
    }
    const r = await picture;
    // Until the tab has its own size again: but what is late then is only the end of that.
    await Promise.race([s.pictureRest, sleep(upTo(deadline, 60_000))]);
    // Then it isn't a picture of what was asked for: Chrome fills it with copies of what is in the window.
    if (ctx.disturbed) {
      const e = new ToolError('busy', say`The tab was resized, or brought to the front, each time its picture was being taken, so there is no good one. Take the screenshot again.`);
      e.disturbed = ctx.disturbed;
      throw e;
    }
    return r;
  } catch (e) {
    if (inFront && e.noAnswer) sayMore(e, say` The tab was brought to the front for it.`);
    throw e;
  } finally {
    clearTimeout(timer);
    s.pictureRest.then(() => {
      s.capturing--;
      stopScreencastIfUnused(s);
    });
  }
}

// Small, but not tiny: Chrome gives no frame at all if one side of it would come out less than 1 px,
// and a tab has the shape of the picture while one is taken (a table row is very flat).
const SCREENCAST = { format: 'jpeg', quality: 1, maxWidth: 400, maxHeight: 400, everyNthFrame: 1 };

// A tab has one screencast, shared by everything that needs a background tab to keep painting
// (captures, whilePainting, the stitched capture). The last user to finish stops it.
function startScreencast(s) {
  s.screencast = true;
  return s.send('Page.startScreencast', SCREENCAST, { timeoutMs: 3000 }).catch(() => {});
}

function stopScreencastIfUnused(s) {
  if (!s.screencast || s.capturing || s.painting) return;
  s.screencast = false;
  s.send('Page.stopScreencast', {}, { timeoutMs: 3000 }).catch(() => {});
}

/**
 * Chrome wants the area of a picture in px at 100 % zoom; CSS px are bigger or smaller when the user
 * has zoomed the page.
 */
const unzoomed = (c, zoom) => ({ x: c.x * zoom, y: c.y * zoom, width: c.width * zoom, height: c.height * zoom });

/** Said if a picture came only once the tab was in front (capture). */
const frontNote = (ctx) => (ctx.broughtToFront ? ' Chrome drew nothing for the tab in the background, so cctether brought it to the front.' : '');

/** Three decimals: at 2000 → 1568 px, 1.28 instead of 1.2755 would be 7 px off at the far edge. */
const round3 = (n) => Math.round(n * 1000) / 1000;

/**
 * How the image relates to CSS px, from CSS px per image px. `smaller`: the format, if the image
 * was made smaller to keep the file under MAX_IMAGE_B64 (rather than for Claude's size limits).
 */
function scaleNote(cssPerPx, smaller) {
  const r = round3(cssPerPx);
  const why = smaller ? `to keep the file under 4 MB${smaller === 'png' ? '; format "jpeg" keeps more detail' : ''}` : "to fit Claude's image size limits";
  if (r >= 1.01) return `scaled down ${why}: 1 image px = ${r} CSS px.`;
  if (r > 0.99) return smaller ? `1 px = 1 CSS px (not ${ELEMENT_MAX_SCALE}×, ${why}).` : '1 px = 1 CSS px.';
  const z = Math.round(100 / cssPerPx) / 100;
  return `rendered at ${z}× for detail${z < ELEMENT_MAX_SCALE - 0.01 ? ` (not ${ELEMENT_MAX_SCALE}×, ${why})` : ''}: 1 image px = ${r} CSS px.`;
}

/** How to get the rest of an element that the box it scrolls in cuts off (page-scripts.js cutByBox). */
function boxNote(b) {
  const start = `it is cut off by [${b.ref}] ${b.desc}, the box it scrolls in.`;
  if (!b.y || b.frame) return `${start} Scroll that with scroll (ref: ${b.ref}, direction "${b.y ? 'down' : 'right'}") and take more screenshots.`;
  return `${start} To capture all that scrolls in there, call screenshot with ref: ${b.ref} and full_page: true${b.x ? ' (as wide as the box is)' : ''}.`;
}

/**
 * Chrome's bar ("... started debugging this browser") slides in when cctether attaches, and takes room
 * from the page step by step. Wait until the tab keeps its size: a picture during that is no good
 * (capture), and the points of one from before it can't be used.
 */
async function barIsIn(s, tabId) {
  const end = s.attachedAt + 1000;
  let was = null;
  let since = Date.now();
  while (Date.now() < Math.min(end, since + 100) && !s.closed) {
    const now = await tabSize(tabId);
    if (now?.width !== was?.width || now?.height !== was?.height) since = Date.now();
    was = now;
    await sleep(20);
  }
}

/** How often to take a picture again that something has disturbed (capture). */
const RETAKES = 2;

/** Careful mode's screenshot. It has no number: a point on it can't be used, and nothing counts as seen. */
async function sketchShot({ tab, s, showFor }) {
  const r = await s.lib('sketch');
  const scale = fitScale(r.w, r.h);
  const data = await blobToB64(await drawSketch(r, showFor(tab.id, r.url), scale));
  return {
    content: [
      text(say`Sketch of what the window shows now (${r.w}×${r.h} CSS px${scale < 1 ? say`, drawn at ${Math.round(scale * 100)} %` : ''}${r.y > 0 ? say`, scrolled to y=${r.y}` : ''}). `
        .and`Grey bars: text that is left out. Crossed boxes: pictures, drawings and frames that aren't looked into. Rounded boxes: buttons and fields; what a field holds is not drawn (see read_page with mode "interactive"). `
        .and`Colors and icons are missing, too. Points on it can't be used: click by \`ref\`, \`selector\` or \`text\`.${r.more ? say` There was too much for one sketch, so some is missing.` : ''}`),
      { type: 'image', data, mimeType: 'image/png', sketch: true },
    ],
  };
}

export async function screenshot(ctx, args) {
  if (isCareful(ctx.tab.id)) return sketchShot(ctx);
  const { tab, s, deadline = Infinity } = ctx;
  if (s.unsettled) await whilePainting(s, tab.id, () => fitTab(s, tab.id, deadline));
  // While a picture is put together from several, what is to be clicked would move away under the mouse.
  const long = args.full_page && (args.ref != null || args.selector != null);
  const shoot = long ? (...a) => inTurn(s, 'input', deadline, () => scrollerShot(...a)) : pageShot;
  for (let i = 0; ; i++) {
    await barIsIn(s, tab.id);
    try {
      return await shoot(ctx, args);
    } catch (e) {
      if (!e.disturbed || i === RETAKES) throw e;
    }
  }
}

async function pageShot(ctx, args) {
  const { tab, s } = ctx;
  const format = args.format ?? 'jpeg';
  const quality = args.quality ?? 75;
  const element = args.ref != null || args.selector != null;
  let clip;
  let mode;
  let beyond = false;
  let cut = '';
  let m;
  const measure = async () => {
    // For takePicture: the page this is about, and the room its scrollbars leave it. (A size set with
    // resize_viewport is often right at a breakpoint, and that can be one in a script: it stays.)
    const room = !s.viewport && (element || !!args.full_page);
    m = await s.lib('metrics', [{ shot: true, page: !element && !!args.full_page, room }]);
    ctx.docGen = s.docGen;
    ctx.room = m.room;
  };
  if (element) {
    const r = await bringIn(s, tab.id, 'elementRect', { ref: args.ref, selector: args.selector });
    await measure();
    const x = Math.max(0, r.x + m.scrollX);
    const y = Math.max(0, r.y + m.scrollY);
    clip = { x, y, width: Math.min(r.width, m.docW - x), height: Math.min(r.height, m.docH - y) };
    beyond = r.x < 0 || r.y < 0 || r.x + r.width > r.vw || r.y + r.height > r.vh;
    if (clip.height > FULL_PAGE_MAX_HEIGHT) { clip.height = FULL_PAGE_MAX_HEIGHT; cut = ` Cut at ${FULL_PAGE_MAX_HEIGHT} CSS px tall.`; }
    if (r.cut) cut += ' Only the part that can be seen through its frame (iframe) is in the image.';
    if (r.box) cut += ` Not all of it is in the image: ${boxNote(r.box)}`;
    if (r.hidden) cut += ` It is not in the image: it lies outside ${r.hidden}, which hides what sticks out of it. The image shows what is in its place.`;
    mode = `element ${r.desc}`;
  } else if (args.full_page) {
    await measure();
    const lm = await s.guardDialog(s.send('Page.getLayoutMetrics'));
    const W = Math.ceil(lm.cssContentSize?.width ?? m.docW);
    const H = Math.ceil(lm.cssContentSize?.height ?? m.docH);
    clip = { x: 0, y: 0, width: W, height: Math.min(H, FULL_PAGE_MAX_HEIGHT) };
    if (H > FULL_PAGE_MAX_HEIGHT) cut = ` The page is ${H} CSS px tall; the image stops at ${FULL_PAGE_MAX_HEIGHT}.`;
    beyond = true;
    mode = 'full page';
  } else {
    await measure();
    clip = { x: m.scrollX, y: m.scrollY, width: m.vw, height: m.vh };
    mode = 'viewport';
  }
  if (!(clip.width >= 1 && clip.height >= 1)) {
    throw new ToolError('no_element', say`There is nothing to capture (zero-size area).`);
  }
  const fit = fitScale(clip.width, clip.height, element ? ELEMENT_MAX_SCALE : 1);
  const params = {
    format,
    clip: { ...unzoomed(clip, await pageZoom(tab.id)), scale: fit / (m.dpr || 1) },
    captureBeyondViewport: beyond,
    fromSurface: true,
  };
  if (format === 'jpeg') params.quality = quality;
  const hidden = await isHiddenTab(tab.id);
  const want = { width: Math.round(clip.width * fit), height: Math.round(clip.height * fit) };
  let r = await capture(ctx, params, hidden);
  // Without room (see measure) the scrollbars are gone now, and the page is wider than it was measured.
  if (beyond && !ctx.room && !ctx.wider && (await s.lib('metrics')).cw > m.cw) {
    ctx.wider = true;
    return pageShot(ctx, args);
  }
  let size = imageSize(r.data) ?? want;
  // Measured on the longer side: on a side a few px long, a wrong scale is hardly a difference.
  const L = want.width >= want.height ? 'width' : 'height';
  if (Math.abs(size[L] - want[L]) > 1) {
    // Chrome ignores a devicePixelRatio emulated by another debugging client (e.g. DevTools'
    // device mode) when scaling captures: correct the scale and capture again. Measured on a
    // small first image the correction is rough, so it is refined up to twice; of the corrected
    // captures the one closest to the size wanted is kept, preferring one not larger.
    const off = (z) => z[L] - want[L];
    const better = (a, b) => (off(a) <= 0) !== (off(b) <= 0) ? off(a) <= 0 : Math.abs(off(a)) < Math.abs(off(b));
    let best = null;
    for (let i = 0; i < 3 && off(size) !== 0; i++) {
      params.clip.scale *= want[L] / size[L];
      r = await capture(ctx, params, hidden);
      size = imageSize(r.data) ?? want;
      if (!best || better(size, best.size)) best = { r, size, scale: params.clip.scale };
    }
    ({ r, size } = best);
    params.clip.scale = best.scale;
  }
  // Last, the image as it will be returned must be within Claude's size limits (it may be
  // rounded differently from what fitScale assumed, or the scale may have changed between
  // captures, e.g. the window moved to another screen) and the file small enough. Claude would
  // scale it down again and points measured on it would be off: one that still isn't, after a
  // few tries, is not returned.
  let smaller = false;
  for (let i = 0; ; i++) {
    const over = !withinLimits(size.width, size.height);
    const heavy = r.data.length > MAX_IMAGE_B64;
    if (!over && !heavy) break;
    if (i === 4) throw new ToolError('internal', say`Could not get an image within Claude's image size limits and under 4 MB (the scale changed between captures?). Try again${format === 'png' ? say`, or with format "jpeg"` : ''}.`);
    let k = over ? fitScale(size.width, size.height) * 0.998 : 1;
    if (heavy) {
      k = Math.min(k, shrinkFor(r.data.length));
      smaller = true;
    }
    params.clip.scale *= k;
    r = await capture(ctx, params, hidden);
    size = imageSize(r.data) ?? want;
  }
  // Each axis on its own: the image size is rounded per axis.
  const id = remember(s, tab.id, {
    kind: mode === 'viewport' ? 'viewport' : mode === 'full page' ? 'page' : 'element', doc: m.doc, vw: m.vw, vh: m.vh, scrollX: m.scrollX, scrollY: m.scrollY,
    key: m.key, frames: m.frames,
    x0: clip.x, y0: clip.y, rx: clip.width / size.width, ry: clip.height / size.height, w: size.width, h: size.height,
  });
  // Is the control in it that a click at a point was refused for? From now on it may be meant.
  // (By this session: what another one sees, this one doesn't know.)
  const up = s.cameUp?.shown.has(ctx.sessionId) ? null : s.cameUp;
  const asked = up && { doc: up.doc, ref: up.ref, desc: up.desc, x: up.x, y: up.y };
  const at = await s.lib('pictureTaken', [{ key: m.key, clip, asked }]).catch(() => null);
  const onGiven = at ? () => up.shown.set(ctx.sessionId, { id, at }) : null;
  let desc = `${size.width}×${size.height} ${format.toUpperCase()}, ${mode}, ${scaleNote(clip.width / size.width, smaller && format)}`;
  desc += ` This is screenshot ${id}: to click, hover or scroll at a point you see in it, pass the point's image x, y with screenshot: ${id}`
    + `${mode === 'full page' ? ' (the page is scrolled to it first if needed)' : ''}; cctether converts them.`;
  if (mode === 'full page') desc += ` The viewport is currently scrolled to y=${Math.round(m.scrollY)}.`;
  desc += cut;
  if (mode === 'full page' && (clip.height <= m.vh + 1 || m.locked)) {
    // An app shell: the page doesn't scroll, a pane inside it does. Say how to get all of it.
    const pane = await s.lib('mainScroller').catch(() => null);
    if (await s.lib('isPdf').catch(() => false)) desc += ' It is a PDF: the image shows only the part that is in view. Scroll to see more.';
    else if (pane?.frame) {
      desc += ` The page itself does not scroll: its content scrolls inside [${pane.ref}] ${pane.desc} (${pane.height} CSS px tall), which is a frame or in one. Capturing all of a frame's content in one image isn't supported yet: scroll it with scroll (ref: ${pane.ref}, direction "down") and take more screenshots.`;
    } else if (pane) {
      desc += ` The page itself does not scroll: its content scrolls inside [${pane.ref}] ${pane.desc} (${pane.height} CSS px tall). To capture all of that, call screenshot with ref: ${pane.ref} and full_page: true.`;
    }
  }
  // The size measured for this capture, not the requested one: a resize running at the same
  // time may or may not have happened yet.
  if (s.viewport) desc += ` Viewport: ${m.vw}×${m.vh} CSS px (resize_viewport override).`;
  if (s.colorScheme) desc += ` Color scheme: ${s.colorScheme} (set_color_scheme override).`;
  desc += frontNote(ctx);
  return {
    content: [
      { type: 'image', data: r.data, mimeType: `image/${format}` },
      text(desc),
    ],
    onGiven,
  };
}

// ---- screenshot of an element's whole scrollable content ---------------------------------------
//
// Scroll the element step by step, capture the part of its box that shows new content each time,
// and stitch the parts on a canvas. Sticky or fixed bars at the box's top and bottom edges are
// measured at every step, so they appear once (at the top / bottom) rather than in every part.
// Parts are placed by the scroll position actually reached; rows no step showed are reported.

const STITCH_MAX_STEPS = 80;

function b64ToBlob(b64, type) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}

async function blobToB64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function scrollerShot(ctx, args) {
  const { tab, s } = ctx;
  const format = args.format ?? 'jpeg';
  const quality = args.quality ?? 75;
  const info = await s.lib('scrollerInfo', [{ ref: args.ref, selector: args.selector }]);
  ctx.docGen = s.docGen;
  const dpr = (await s.lib('metrics')).dpr || 1;
  const zoom = await pageZoom(tab.id);
  // Keep the tab painting for the whole run (one screencast, frames acknowledged), so that each
  // capture shows the new scroll position, also in a background tab.
  s.capturing++;
  const off = s.on((method, p) => {
    if (method === 'Page.screencastFrame') s.send('Page.screencastFrameAck', { sessionId: p.sessionId }, { timeoutMs: 2000 }).catch(() => {});
  });
  const painted = () => s.waitFor((method) => method === 'Page.screencastFrame', 500);
  let first = painted();
  await startScreencast(s);
  let st = null;
  try {
    let steps = 0;
    const look = async (top) => {
      const r = await s.lib('scrollerStep', [{ ref: info.ref, top, doc: info.doc, n: info.n, first: steps === 0 }]);
      if (r.doc !== info.doc) throw new ToolError('navigated', say`The page navigated while cctether was scrolling through the element to capture it.`);
      return r;
    };
    const step = async (top) => {
      let next = painted();
      let r = await look(top);
      await (first ?? next);
      first = null;
      // By now the page has seen that it was scrolled: a bar may have come up, or a header started to stay.
      for (let i = 0; i < 3; i++) {
        next = painted();
        r = await look();
        if (!r.changed) break;
        await next;
      }
      return r;
    };
    st = await step(0);
    const total = Math.min(st.height, FULL_PAGE_MAX_HEIGHT);
    const W = st.box.width;
    const fit = fitScale(W, total, ELEMENT_MAX_SCALE);
    // Corrects the capture scale once if Chrome doesn't scale captures by the devicePixelRatio the
    // page reports (see screenshot): parts would otherwise be stretched up to size, not sharp.
    let corr = 1;
    let corrected = false;
    const outW = Math.max(1, Math.round(W * fit));
    const outH = Math.max(1, Math.round(total * fit));
    let canvas = new OffscreenCanvas(outW, outH);
    const g = canvas.getContext('2d');
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, outW, outH);
    let covered = 0;
    let retried = false;
    let parts = 0;
    const gaps = [];
    const over = new Set();
    const once = new Set();
    /** Take what is shown of the content from x = left to right and y = from to `to` now, and put it in its place. */
    const put = async (left, from, right, to) => {
      const { box } = st;
      const clip = { x: st.scrollX + box.left + left, y: st.scrollY + box.top + (from - st.top), width: right - left, height: to - from };
      const shoot = async () => {
        for (let i = 0; ; i++) {
          try {
            const part = await capture(ctx, { format: 'png', clip: { ...unzoomed(clip, zoom), scale: (fit / dpr) * corr }, captureBeyondViewport: false, fromSurface: true }, false);
            return createImageBitmap(b64ToBlob(part.data, 'image/png'));
          } catch (e) {
            if (e.disturbed !== 'shown' || i === RETAKES) throw e; // (with another size, things are elsewhere: from the start)
          }
        }
      };
      let bmp = await shoot();
      const byW = clip.width >= clip.height;
      const want = Math.round((byW ? clip.width : clip.height) * fit);
      const got = byW ? bmp.width : bmp.height;
      if (!corrected && Math.abs(got - want) > 1) {
        corrected = true;
        corr *= want / got;
        bmp.close();
        bmp = await shoot();
      }
      const [x0, x1] = [left, right].map((x) => Math.round((x / box.width) * outW));
      const [y0, y1] = [from, to].map((y) => Math.round(y * fit));
      g.drawImage(bmp, x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0));
      bmp.close();
      parts++;
    };
    for (;;) {
      const t = st.top;
      const box = st.box;
      const bars = st.bars;
      bars.over.forEach((d) => over.add(d));
      const { atEnd } = st;
      // Sticky bars inside it are shown once (at the top in the first part, at the bottom in the
      // last); things floating over it from outside are never part of it.
      const topCut = steps === 0 ? bars.topOut : Math.max(bars.top, bars.topOut);
      const bottomCut = atEnd ? bars.bottomOut : Math.max(bars.bottom, bars.bottomOut);
      const bandTop = t + topCut;
      const bandBottom = t + box.height - bottomCut;
      if (steps > 0 && bandTop > covered + 1 && !retried) {
        // Something at the top that the last step didn't have (a header that sticks only after
        // some scrolling): step back so the rows under it are shown once more.
        retried = true;
        st = await step(Math.max(0, covered - topCut));
        continue;
      }
      if (bandTop > covered + 1) gaps.push([Math.round(covered), Math.round(Math.min(bandTop, total))]);
      const from = Math.max(bandTop, covered);
      const to = Math.min(bandBottom, total);
      if (to > from) {
        await put(0, from, box.width, to);
        // What is only shown at the end may begin higher up, in rows that have been taken without it.
        for (const f of st.foot) {
          const [top, bottom] = [Math.max(bandTop, t + f.top), Math.min(from, t + f.bottom)];
          if (bottom - top >= 1 && f.right - f.left >= 1) await put(f.left, top, f.right, bottom);
        }
        st.showing.forEach((d) => once.add(d));
        covered = to;
      }
      steps++;
      retried = false;
      if (atEnd || covered >= total) break;
      const next = covered - topCut;
      if (steps >= STITCH_MAX_STEPS || next <= t + 0.5) break;
      st = await step(next);
      if (st.top <= t + 0.5) break; // it doesn't go any further
    }
    // It has become shorter meanwhile (its header floats now, for example): there is nothing more to take.
    const tall = st.atEnd && covered >= st.height - 1 ? Math.min(total, st.height) : total;
    if (covered < tall - 1) gaps.push([Math.round(covered), Math.round(tall)]);
    const mime = format === 'png' ? 'image/png' : 'image/jpeg';
    const encode = async (c) => blobToB64(await c.convertToBlob(format === 'png' ? { type: mime } : { type: mime, quality: quality / 100 }));
    let fw = outW;
    let fh = Math.max(1, Math.round(tall * fit));
    if (fh < outH) {
      const all = canvas;
      canvas = new OffscreenCanvas(fw, fh);
      canvas.getContext('2d').drawImage(all, 0, 0);
    }
    let data = await encode(canvas);
    let smaller = false;
    for (let i = 0; data.length > MAX_IMAGE_B64; i++) {
      if (i === 3) throw new ToolError('internal', say`Could not make the stitched image smaller than 4 MB. Try again${format === 'png' ? say` with format "jpeg"` : ''}, or capture a smaller element.`);
      smaller = true;
      const k = shrinkFor(data.length);
      fw = Math.max(1, Math.round(fw * k));
      fh = Math.max(1, Math.round(fh * k));
      const small = new OffscreenCanvas(fw, fh);
      small.getContext('2d').drawImage(canvas, 0, 0, fw, fh);
      data = await encode(small);
    }
    const id = remember(s, tab.id, { kind: 'stitched' });
    let desc = `${fw}×${fh} ${format.toUpperCase()}, the whole scrollable content of ${info.desc} (${st.height} CSS px tall), stitched from ${parts} capture${parts === 1 ? '' : 's'} while scrolling it`
      + `${st.box.cut ? ' (only the part of its width and height inside the viewport)' : ''}`;
    desc += `; ${scaleNote(W / fw, smaller && format)}`;
    if (st.height > FULL_PAGE_MAX_HEIGHT) desc += ` The image stops at ${FULL_PAGE_MAX_HEIGHT} CSS px.`;
    if (gaps.length) desc += ` Rows not captured (left white): ${gaps.map(([a, b]) => `${a}–${b}`).join(', ')} CSS px from the top.`;
    const out = st.floats.filter((d) => !once.has(d));
    if (once.size) desc += ' What stays in place while it scrolls is in the image once (listed below).';
    if (out.length || st.late.length) desc += ' What floats over it was left out (listed below).';
    if (st.again.length) desc += ' Something that stays in place could not be put aside, and may be in the image more than once (listed below).';
    if (over.size) {
      desc += ' Something outside it lay over part of it (e.g. a banner or popup; listed below): rows it hid across much of the width were taken from other scroll positions where possible. Close it to capture everything.';
    }
    desc += ' Scrolling it may have loaded or changed content (lazy loading, virtual lists show only some rows).'
      + ` This is screenshot ${id}; its points can't be used with click. Use ref or text, or a viewport screenshot.${frontNote(ctx)}`;
    const named = [['Once', [...once]], ['Left out', out], ['Left out, as it began to float only while scrolling', st.late], ['Maybe more than once', st.again], ['Over it', [...over]]].filter(([, l]) => l.length);
    if (named.length) desc += `\n${untrusted(named.map(([k, l]) => `${k}: ${l.slice(0, 8).join(', ')}${l.length > 8 ? ` and ${l.length - 8} more` : ''}`).join('\n'))}`;
    return { content: [{ type: 'image', data, mimeType: mime }, text(desc)] };
  } finally {
    off();
    s.capturing--;
    stopScreencastIfUnused(s);
    // Everything back to where it was. While a dialog is open the page stands still, and nothing can be put
    // back: then as soon as it is closed.
    const back = () => s.lib('scrollerRestore', [info.n], { retry: false }).catch(() => {});
    if (!s.dialog && !s.closed) await back();
    if (s.dialog) {
      s.restoring = (async () => { // (the next call waits for it: tools/index.js)
        while (s.dialog && await s.waitFor((m) => m === 'Page.javascriptDialogClosed', 2 ** 31 - 1)) await back();
      })().finally(() => { s.restoring = null; });
    }
  }
}

// ---- emulation (resize_viewport, set_color_scheme) ----------------------------------------------
//
// Both emulate something for this one tab through the debugger, without touching the browser's
// window or settings. Chrome drops emulations when the debugger detaches; debugger.js records
// that and tools/index.js tells Claude on the next call.

const POLL_MS = 75;

/**
 * Run the emulation tools on one tab one after another (one queue for both): two width-only
 * calls must not race, and every call sees the state the previous one left.
 */
function queued({ s, deadline = Infinity }, fn) {
  let begun = false;
  const run = s.emulationQueue.then(async () => {
    // The records of an earlier worker instance must be in place before a call changes them.
    await emulationsReady();
    inTime(deadline);
    begun = true;
    return fn();
  });
  s.emulationQueue = run.catch(() => {}); // a failed call must not block the next one
  if (deadline === Infinity) return run;
  // Nor may the one before keep this one waiting for longer than its time. (Its turn does nothing then.)
  return Promise.race([run, sleep(Math.max(0, deadline - Date.now()) + 50).then(() => (begun ? run : Promise.reject(tooLateError())))]);
}

/**
 * Read the page's metrics until done(metrics) or ms pass. Errors are ignored (the page may be
 * navigating). Returns the last reading, or null if there was none.
 */
async function pollMetrics(s, done, ms) {
  const deadline = Date.now() + ms;
  let last = null;
  for (;;) {
    const left = deadline - Date.now();
    try {
      last = await withTimeout(s.lib('metrics'), Math.max(100, left), () => new Error('timeout'));
      if (done(last)) return last;
    } catch { /* navigating or busy: try again */ }
    if (s.closed || Date.now() + POLL_MS >= deadline) return last;
    await sleep(POLL_MS);
  }
}

// ---- resize_viewport ---------------------------------------------------------------------------
//
// Emulates a viewport size (Emulation.setDeviceMetricsOverride). A desktop viewport, not a phone
// (mobile: false; the device pixel ratio stays). The tab is not brought to the front.

const VIEWPORT_MIN = 200;
const VIEWPORT_MAX = 3840;
const SET_SETTLE_MS = 1500;
const RESET_SETTLE_MS = 1000;

export async function pageZoom(tabId) {
  try {
    const z = await chrome.tabs.getZoom(tabId);
    return z > 0 ? z : 1;
  } catch {
    return 1;
  }
}

export async function resizeViewport(ctx, args) {
  const reset = args.reset === true;
  const sized = args.width != null || args.height != null;
  if (reset && sized) throw new ToolError('bad_args', say`Pass either reset: true, or width/height, not both.`);
  if (!reset && !sized) throw new ToolError('bad_args', say`Pass width and/or height, or reset: true.`);
  return queued(ctx, () => (reset ? resetViewport(ctx) : setViewport(ctx, args)));
}

/** Chrome takes the size before page zoom. Both dimensions are always sent: 0 ("keep") is unreliable in background tabs. */
function sendViewport(s, { width, height }, zoom, timeoutMs) {
  return s.send('Emulation.setDeviceMetricsOverride', {
    width: Math.round(width * zoom), height: Math.round(height * zoom), deviceScaleFactor: 0, mobile: false,
  }, { timeoutMs });
}

async function setViewport({ tab, s, deadline = Infinity }, args) {
  await pictureOver(s, deadline);
  const before = await s.lib('metrics', [], { timeoutMs: upTo(deadline) });
  // An omitted dimension keeps its size at the time of the call (and from then on).
  const pick = (dim, measured) => {
    if (args[dim] != null) return args[dim];
    const v = s.viewport ? s.viewport[dim] : measured;
    if (!(v >= VIEWPORT_MIN && v <= VIEWPORT_MAX)) {
      throw new ToolError('bad_args', say`The current ${dim} is ${v} CSS px, outside ${VIEWPORT_MIN}–${VIEWPORT_MAX}: pass both width and height.`);
    }
    return v;
  };
  const width = pick('width', before.vw);
  const height = pick('height', before.vh);
  const zoom = await pageZoom(tab.id);
  // Record the override before sending it: if the session ends while the command is on its way,
  // dropSession() must see it (Chrome may have applied it, and drops it with the session).
  if (s.closed) throw detachedError(tab.id, s.endReason); // ended before anything was sent: nothing to record
  inTime(deadline);
  const prev = s.viewport;
  s.viewport = { width, height };
  saveEmulations();
  try {
    await sendViewport(s, s.viewport, zoom, upTo(deadline));
  } catch (e) {
    // Chrome refused it, so nothing changed: put the previous state back. (After a timeout it may
    // have been applied; and once the session is closed, what dropSession() recorded stands.)
    if (e instanceof CdpError && !s.closed) {
      s.viewport = prev;
      saveEmulations();
    }
    throw e;
  }
  // The session ended while the command was on its way, taking the override with it: keep the
  // lost record dropSession() made, so the next call reports it.
  if (s.closed) throw detachedError(tab.id, s.endReason);
  clearLostEmulation(tab.id, 'viewport');
  const near = (m) => Math.abs(m.vw - width) <= 1 && Math.abs(m.vh - height) <= 1;
  const now = await pollMetrics(s, near, upTo(deadline, SET_SETTLE_MS));
  // Ended during the wait: say so rather than "remains active"; dropSession() recorded it.
  if (s.closed) throw detachedError(tab.id, s.endReason);
  let msg;
  if (!now) {
    msg = say`Viewport override set to ${width}×${height} CSS px for tab ${tab.id}, but the page did not report its size in time (it may be loading or busy). Check with screenshot.`;
  } else if (!near(now)) {
    msg = say`Requested ${width}×${height}; the page reports ${now.vw}×${now.vh} CSS px. The override remains active (reset: true clears it).`;
  } else {
    msg = say`Tab ${tab.id} viewport is now ${now.vw}×${now.vh} CSS px (was ${before.vw}×${before.vh}). Only this tab's page is resized; the browser window is unchanged. `
      .and`Element positions changed: take a new screenshot before using coordinates. `
      .and`The override lasts until reset: true, or until cctether detaches from the tab (5 min without tool calls, or a pause).`;
  }
  return { content: [text(msg)] };
}

async function resetViewport({ tab, s, deadline = Infinity }) {
  await pictureOver(s, deadline);
  const before = await s.lib('metrics', [], { timeoutMs: upTo(deadline) });
  const had = s.viewport;
  // Sent even without a known override: harmless, and it clears one left by an earlier
  // service-worker instance. Only the size override is cleared: set_color_scheme's stays.
  // If this fails, the record stays (also the lost one dropSession() makes if the session ends
  // meanwhile).
  inTime(deadline);
  await s.send('Emulation.clearDeviceMetricsOverride', {}, { timeoutMs: upTo(deadline) });
  // The session ended while the command was on its way: what dropSession() recorded stands, and
  // a newer session on this tab is not this call's business.
  if (s.closed) throw detachedError(tab.id, s.endReason);
  s.viewport = null;
  clearLostEmulation(tab.id, 'viewport');
  // Right after the clear, a background tab can report an earlier override's size for up to about
  // a second before its real one. So wait for the real size as the browser knows it (an override
  // doesn't change the tab's size in chrome.tabs), and keep a hidden tab painting meanwhile,
  // which makes Chrome apply the change within a few frames. Also without a known override: one
  // may be left from an earlier worker instance or a reset that timed out.
  let real = await realViewport(tab.id);
  const back = real
    ? (m) => Math.abs(m.vw - real.vw) <= 1 && Math.abs(m.vh - real.vh) <= 1
    : had ? (m) => m.vw !== before.vw || m.vh !== before.vh : () => true;
  const now = await whilePainting(s, tab.id, async () => {
    const m = await pollMetrics(s, back, upTo(deadline, RESET_SETTLE_MS));
    real &&= await realViewport(tab.id) ?? real; // (it changes while Chrome's bar slides in, see barIsIn)
    // Chrome may have kept the tab at a wrong size (see takePicture), also from before cctether's
    // time on the tab.
    if (s.closed || !real || (m && back(m) && !s.unsettled && await drawnWhole(s, tab.id, m, deadline))) return m;
    await fitTab(s, tab.id, deadline);
    return await pollMetrics(s, back, upTo(deadline, RESET_SETTLE_MS)) ?? m;
  });
  if (s.closed) throw detachedError(tab.id, s.endReason); // ended during the wait: no "back at" report
  let msg;
  if (!had) {
    if (now && back(now)) {
      msg = say`Tab ${tab.id} has no viewport override from cctether; its viewport is ${now.vw}×${now.vh} CSS px.`;
    } else if (now) {
      msg = say`Tab ${tab.id} has no viewport override from cctether, but the page reports ${now.vw}×${now.vh} CSS px where the browser says ${Math.round(real.vw)}×${Math.round(real.vh)} (it may be loading or busy). Check with screenshot.`;
    } else {
      msg = say`Tab ${tab.id} has no viewport override from cctether; the page did not report its size in time (it may be loading or busy).`;
    }
  } else if (now && back(now)) {
    msg = say`Tab ${tab.id} is back at its real viewport, ${now.vw}×${now.vh} CSS px (the override was ${had.width}×${had.height}).`;
  } else if (now) {
    msg = say`Cleared the ${had.width}×${had.height} viewport override on tab ${tab.id}, but the page still reports ${now.vw}×${now.vh} CSS px (it may be loading or busy). Check with screenshot.`;
  } else {
    msg = say`Cleared the ${had.width}×${had.height} viewport override on tab ${tab.id}, but the page did not report its size in time (it may be loading or busy). Check with screenshot.`;
  }
  return { content: [text(msg)] };
}

/** The tab's real viewport in CSS px according to the browser, or null if it doesn't say. */
async function realViewport(tabId) {
  const [size, zoom] = await Promise.all([tabSize(tabId), pageZoom(tabId)]);
  return size && { vw: size.width / zoom, vh: size.height / zoom };
}

/**
 * Does what Chrome draws fill the tab? The page doesn't always notice when it doesn't, but a picture
 * of no particular part shows what there is (that one doesn't change the size). m: the page's metrics.
 */
async function drawnWhole(s, tabId, m, end) {
  const [size, zoom] = await Promise.all([tabSize(tabId), pageZoom(tabId)]);
  if (Date.now() > end) return true;
  const r = await s.send('Page.captureScreenshot', { format: 'jpeg', quality: 1 }, { timeoutMs: upTo(end, 3000) }).catch(() => null);
  const px = r && imageSize(r.data);
  if (!px || !size) return true; // not known
  const off = (a, b) => Math.abs(a - (b * m.dpr) / zoom) > 2;
  return !off(px.width, size.width) && !off(px.height, size.height);
}

/** Run fn while a background tab is made to paint (the same tiny screencast as capture() uses). */
export async function whilePainting(s, tabId, fn) {
  const hidden = await isHiddenTab(tabId);
  if (hidden) {
    s.painting++;
    await startScreencast(s);
  }
  try {
    return await fn();
  } finally {
    // Stopping the screencast while a screenshot is capturing, or another call still keeps the
    // tab painting, would stall that one (a capture: up to 8 s, then it brings the tab to the
    // front): the last one to finish stops it.
    if (hidden) s.painting--;
    stopScreencastIfUnused(s);
  }
}

/**
 * Scroll an element ({ ref } or { selector, text }) into view with the library's `point`, `scrollTo`
 * or `elementRect`, which say where it is then. Chrome may have put off drawing what was far off
 * screen (content-visibility: auto). It and what is around it get their real size only with the
 * next frame, and that can push it away: look again until it stays where it is. Only its place is
 * looked at anew: `first` has the name and the address it was chosen with, `query` what it was chosen by
 * if that was its row, or the number of an element in one (guardPress in the page library).
 */
export async function bringIn(s, tabId, fn, target) {
  let p = await s.lib(fn, [target]);
  const kept = { query: target.query ?? (p.held ? { held: p.held } : undefined), first: { desc: p.desc, href: p.href } };
  if (!p.late) return { ...p, ...kept };
  return whilePainting(s, tabId, async () => {
    for (let i = 0; i < 10; i++) {
      const was = p;
      await sleep(50);
      p = await s.lib(fn, [{ ref: was.ref, doc: was.doc, query: kept.query, act: target.act }]);
      if (!p.late && Math.abs(p.x - was.x) <= 1 && Math.abs(p.y - was.y) <= 1) break;
    }
    return { ...p, ...kept };
  });
}

// ---- set_color_scheme --------------------------------------------------------------------------
//
// Emulates the prefers-color-scheme media feature (Emulation.setEmulatedMedia). The browser's own
// setting is not changed; a site's own theme switch or saved theme is not touched.

const SCHEME_SETTLE_MS = 1000;
const READ_MS = 1000;

/** This session's media emulation, as cctether set it. */
const mediaConfig = (s) => ({ colorScheme: s.colorScheme });

/**
 * The only place that sends Emulation.setEmulatedMedia. Each call submits the WHOLE media
 * emulation config: anything not in it (the media type, other features) is cleared. So it is
 * built only from the live session's own config, never from a lost record (that would quietly
 * re-apply an override that ended), and any future media emulation (reduced motion, print) must
 * be added to mediaConfig and sent from here.
 */
function sendMedia(s, config, timeoutMs) {
  return s.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: config.colorScheme ?? '' }],
  }, { timeoutMs });
}

const schemeOf = (m) => (m.dark ? 'dark' : 'light');

export async function setColorScheme(ctx, args) {
  return queued(ctx, () => (args.scheme === 'system' ? removeColorScheme(ctx) : applyColorScheme(ctx, args.scheme)));
}

async function applyColorScheme({ tab, s, deadline = Infinity }, scheme) {
  const before = await s.lib('metrics', [], { timeoutMs: upTo(deadline) });
  // Record first, then send, as setViewport does.
  if (s.closed) throw detachedError(tab.id, s.endReason);
  inTime(deadline);
  const prev = s.colorScheme;
  s.colorScheme = scheme;
  saveEmulations();
  try {
    await sendMedia(s, mediaConfig(s), upTo(deadline));
  } catch (e) {
    if (e instanceof CdpError && !s.closed) {
      s.colorScheme = prev;
      saveEmulations();
    }
    throw e;
  }
  if (s.closed) throw detachedError(tab.id, s.endReason);
  clearLostEmulation(tab.id, 'scheme');
  const now = await pollMetrics(s, (m) => schemeOf(m) === scheme, upTo(deadline, SCHEME_SETTLE_MS));
  if (s.closed) throw detachedError(tab.id, s.endReason); // ended during the wait: no "remains active" report
  let msg;
  if (!now) {
    msg = say`Color scheme override set to ${scheme} for tab ${tab.id}, but the page did not answer in time (it may be loading or busy). Check with screenshot.`;
  } else if (schemeOf(now) !== scheme) {
    msg = say`Requested ${scheme}, but the page still reports a ${schemeOf(now)} color scheme. The override remains active (scheme: "system" clears it).`;
  } else {
    msg = say`Tab ${tab.id} now sees a ${scheme} color scheme (the page reported ${schemeOf(before)} before). Only this tab is affected; the browser's own setting is unchanged. `
      .and`Only the prefers-color-scheme media feature changes: a site's own theme switch or saved theme is not touched. `
      .and`Take a new screenshot to see the result. `
      .and`The override lasts until scheme: "system", or until cctether detaches from the tab (5 min without tool calls, or a pause).`;
  }
  return { content: [text(msg)] };
}

async function removeColorScheme({ tab, s, deadline = Infinity }) {
  const had = s.colorScheme;
  // Sent even without a known override (harmless; clears one an earlier worker instance left).
  await sendMedia(s, { ...mediaConfig(s), colorScheme: null }, upTo(deadline));
  if (s.closed) throw detachedError(tab.id, s.endReason); // what dropSession() recorded stands
  s.colorScheme = null;
  clearLostEmulation(tab.id, 'scheme');
  // Read once, without waiting for a change: when the override equaled the browser's own scheme,
  // nothing changes. (Retried only while the read itself fails, e.g. during a navigation.)
  const now = await pollMetrics(s, () => true, upTo(deadline, READ_MS));
  if (s.closed) throw detachedError(tab.id, s.endReason);
  const what = had
    ? say`Removed the ${own(had)} color scheme override from tab ${tab.id}`
    : say`Tab ${tab.id} has no color scheme override from cctether`;
  const page = now
    ? (had ? say`; the page now reports ${schemeOf(now)}.` : say`; the page reports ${schemeOf(now)}.`)
    : say`; the page did not answer in time.`;
  return { content: [text(say`${what}${page}`)] };
}

// ---- evaluate ----------------------------------------------------------------------------------

const EVAL_MAX = 20000;
/** About how many characters of a result are written out at all, to say how long it is. */
const EVAL_WALK_MAX = 200000;

/** The page went away around a running expression (Chrome: "Inspected target navigated or closed", ...). */
const navigatedError = () => new ToolError('navigated', say`The page navigated or reloaded while the expression was running (or just as it was about to start), so there is no result. `
  .and`If the expression itself navigated (clicked a link, submitted a form, changed location), that part probably worked. `
  .and`Check the page with read_page or wait_for before running it again, in case it already had an effect.`);

// Each call gets its own object group: releasing a shared one at the end of one call would free
// the result of another call running at the same time.
let evalSeq = 0;

/** How long evaluate waits for a document that is just being set up to get a place to run scripts in. */
const CONTEXT_MS = 1000;

/**
 * Where to run the script: the unique id of a context of the document that was there when the call
 * came. A script is written for that page, and must not press the buttons of the next one, however
 * the call is held up: while cctether attaches, waits, or while Chrome keeps the command back
 * because the tab is waiting for a server. Chrome runs nothing for the id of a context that is gone.
 */
async function scriptContext({ tab, s, startedAt }, world) {
  const gen = s.docGen;
  if (tab.discarded && s.attachedAt >= startedAt) {
    throw new ToolError('navigated', say`Nothing was run: Chrome had put the tab to sleep to save memory, and it is loading its page again now. Wait for something on the page (wait_for), then run the script again.`);
  }
  if (s.docSince >= startedAt) throw await documentGone(s);
  // Nobody was watching the tab until cctether attached to it, or while its frame is not known.
  const unwatched = s.attachedAt >= startedAt || !s.mainContext();
  if (!s.mainContext()) {
    // Which frame is the page's may not be known: a page that is busy while cctether attaches can't say.
    const until = Date.now() + CONTEXT_MS;
    await Promise.race([s.refreshFrame().catch(() => {}), s.sleep(CONTEXT_MS)]);
    if (s.docGen === gen && !s.mainContext()) await s.waitFor(() => s.docGen !== gen || s.mainContext(), until - Date.now());
  }
  const main = s.mainContext();
  if (s.closed) throw detachedError(tab.id, s.endReason);
  // Go by what Chrome tells of any tab then.
  const now = unwatched ? await chrome.tabs.get(tab.id).catch(() => null) : tab;
  if (s.docGen !== gen || now?.url !== tab.url || (unwatched && cameToPageAt(tab.id) >= startedAt)) throw await documentGone(s);
  if (!main && now && noPage(now)) throw Object.assign(crashedError(tab.id), { notRun: true }); // before cctether came to the tab
  if (!main && now && underWay(now)) {
    const { url } = await tabSummary(tab.id, now);
    throw new ToolError('timeout', say`Nothing was run: the tab is waiting for another page ("${at(url, 300)}"), and Chrome can hold back everything for the page that is there until that one has answered. Use wait_for to wait for the new page first.`);
  }
  if (!main) throw new ToolError('timeout', say`Nothing was run: the page has no place to run scripts in yet. It may be busy, or still starting: try again in a moment.`);
  if (world !== 'isolated') return main.uniqueId;
  let id;
  try {
    id = await s.guardDialog(s.world());
  } catch (e) {
    if (s.docGen !== gen && isContextGone(e)) throw await documentGone(s);
    throw e;
  }
  // It may have been made in the document after that.
  const own = s.contexts.get(id);
  if (s.docGen !== gen || !own || s.contexts.get(main.id)?.uniqueId !== main.uniqueId) throw await documentGone(s);
  return own.uniqueId;
}

async function documentGone(s) {
  const t = await tabSummary(s.tabId);
  if (s.taken || !t.shared) return Object.assign(takenAway(s), { account: say`Nothing was run.` });
  return new ToolError('navigated', say`Nothing was run: the tab went to another page (or reloaded) before the script could start, and it was meant for the page before. `
    .and`The tab is now at ${at(t.url)} ${q(t.title, 100)}. Look at the page first (read_page), then run the script again if it is meant for this one.`);
}

/**
 * Did Chrome refuse the script because it declares a name that was there before it? That is found
 * out before any of it runs, and reported without a place (0:0). A name the script itself declares
 * twice is reported where the second one is, and so is what an eval() in it complains about. (A
 * module it imports may be refused without a place, too, but then no script is named.)
 */
const nameTaken = (d) => !!d.scriptId && d.exception?.className === 'SyntaxError' && d.lineNumber === 0 && d.columnNumber === 0
  && /^SyntaxError: Identifier '[^'\n]+' has already been declared(\n|$)/.test(d.exception.description ?? '');
const NAME_TAKEN = say`That name was there before: from an earlier evaluate call, or the page has it. Put the whole script in a block, { … }: const, let and class in it are then its own, `
  .and`and the value of its last expression still comes back (await works too). var and function get out of a block: use (async () => { …; return value; })() for those.`;

/** What a script came to, in careful mode: only a text, true, false or nothing is handed over. */
function carefulResult(o, show) {
  if (o.type === 'undefined') return say`Result: undefined`;
  if (o.type === 'boolean') return say`Result: ${o.value}`;
  if (o.type !== 'string') return say`The script ran, but its result (${own(o.subtype ?? o.type)}) is not handed over: in careful mode it has to be a text, true, false or nothing. If running it again does no harm, let it return one of those.`;
  const all = carefully(o.value, { show });
  const to = notInMarker(all, Math.min(all.length, EVAL_MAX));
  return say`Result (string):\n${untrusted(own(JSON.stringify(all.slice(0, to))))}${to < all.length ? say`\nTruncated: showing ${to} of ${all.length} characters. Return less to see the rest.` : ''}`;
}

export async function evaluate(ctx, args) {
  const { tab, s, deadline = Infinity } = ctx;
  const { save = false } = args; // its text goes into a file: it is in `value` and nowhere else (save.js)
  const world = args.world ?? 'page';
  const group = `cctether-eval-${++evalSeq}`;
  const uniqueContextId = await scriptContext(ctx, world);
  while (s.scopeCheck) await s.scopeCheck; // (send would)
  if (s.dialog) throw dialogError(tab.id, s.dialog);
  if (Date.now() > deadline) throw tooLateError();
  const timeoutMs = Math.max(1, Math.min(args.timeout_ms ?? 10000, deadline - Date.now()));
  const params = {
    expression: save ? `${args.expression}\n//# sourceURL=${SAVE_URL}` : args.expression,
    uniqueContextId,
    replMode: true,
    awaitPromise: true,
    returnByValue: false,
    generatePreview: !save && !isCareful(tab.id), // of what it throws
    userGesture: true,
    timeout: timeoutMs,
    objectGroup: group,
  };
  const timeoutError = async () => {
    const now = await chrome.tabs.get(tab.id).catch(() => null);
    const t = await tabSummary(tab.id, now);
    if (s.taken || !t.shared) return takenAway(s);
    // Chrome may hold everything for the page back then (see scriptContext).
    if (underWay(now)) return new ToolError('timeout', say`The expression did not finish within ${timeoutMs} ms. The tab is waiting for another page ("${at(t.url, 300)}"), so it may not have begun; it will not run in that one. Use wait_for to wait for the new page first.`);
    if (save) return new ToolError('timeout', say`The script did not finish within ${timeoutMs} ms (a long loop, or a promise that never settles?). Nothing was saved, but what it has done by now stays done: before you run it again with a larger timeout_ms, think of what a second run does. A secret that is shown only once may have to be made anew.`);
    return new ToolError('timeout', say`The expression did not finish within ${timeoutMs} ms (a long loop, or a promise that never settles?). Pass a larger timeout_ms if it needs more time.`);
  };
  let r;
  const t0 = Date.now();
  try {
    r = await s.raceDialog(s.send('Runtime.evaluate', params, { timeoutMs: timeoutMs + 500 }));
  } catch (e) {
    if (e instanceof ToolError && e.code === 'timeout') throw await timeoutError();
    // Refused before anything ran. (A script cut off by a navigation gets "Inspected target
    // navigated or closed" instead.)
    if (e instanceof CdpError && /Cannot find context|uniqueContextId not found/i.test(e.cdpMessage)) throw await documentGone(s);
    if (isContextGone(e)) throw navigatedError();
    // A script stopped by Runtime.evaluate's own `timeout` ends with a bare "Internal error".
    if (e instanceof CdpError && Date.now() - t0 >= timeoutMs * 0.9) throw await timeoutError();
    throw e;
  }
  const dialogResult = (d) => {
    if (save) throw new ToolError('dialog_open', say`Nothing was saved: ${describeDialog(d)} opened while the script ran, so what the script gives is lost. ${dialogHint(d)} The script goes on after that.`);
    return { content: [text(d.quiet ? say`The expression opened ${describeDialog(d)}, so its result is not available. ${dialogHint(d)}`
      : say`The expression opened a JavaScript ${own(d.type)} dialog (${q(d.message, 200)}), so its result is not available. The page is frozen until the dialog is closed: call handle_dialog.`)] };
  };
  if (r.dialog) return dialogResult(r.dialog);
  let res = r.value;
  let awaited = false;
  try {
    // In REPL mode only a top-level `await` is awaited; a Promise that is the value of the
    // expression (an async function's result) comes back as is. Wait for it within the same time.
    if (!res.exceptionDetails && res.result?.subtype === 'promise' && res.result.objectId) {
      const left = timeoutMs - (Date.now() - t0);
      if (left <= 0) throw await timeoutError();
      let ar;
      try {
        ar = await s.raceDialog(s.send('Runtime.awaitPromise', { promiseObjectId: res.result.objectId, returnByValue: false, generatePreview: !save && !isCareful(tab.id) }, { timeoutMs: left }));
      } catch (e) {
        if (e instanceof ToolError && e.code === 'timeout') throw await timeoutError();
        if (isContextGone(e)) throw navigatedError();
        throw e;
      }
      if (ar.dialog) return dialogResult(ar.dialog);
      res = ar.value;
      awaited = true;
    }
    if (res.exceptionDetails && save) {
      if (!res.exceptionDetails.exception && /terminat/i.test(res.exceptionDetails.text ?? '')) throw await timeoutError(); // (nothing was thrown)
      if (!awaited && nameTaken(res.exceptionDetails)) throw new ToolError('js_error', say`Nothing was run or saved: the script declares a name that is taken. ${NAME_TAKEN}`);
      throw threw(res.exceptionDetails, { awaited });
    }
    if (res.exceptionDetails) {
      const msg = exceptionToText(res.exceptionDetails, { whole: isCareful(tab.id) });
      if (/terminat/i.test(msg) && !/Uncaught \w*Error: /.test(msg.replace(/terminat/gi, ''))) throw await timeoutError();
      if (!awaited && nameTaken(res.exceptionDetails)) throw new ToolError('js_error', say`Nothing was run.\n${untrusted(msg)}\n${NAME_TAKEN}`);
      throw new ToolError('js_error', say`The expression threw an error.\n${untrusted(msg)}`);
    }
    const o = res.result;
    if (save) return { content: [], value: textOf(o) };
    if (isCareful(tab.id)) return { content: [text(carefulResult(o, ctx.showFor(tab.id)))] };
    let type = o.subtype && o.subtype !== 'null' ? o.subtype : o.type;
    if (o.subtype === 'null') type = 'null';
    let json;
    let cut = false; // more than SERIALIZE_FN writes out
    if (o.objectId) {
      const sr = await s.guardDialog(s.send('Runtime.callFunctionOn', {
        objectId: o.objectId, functionDeclaration: SERIALIZE_FN, arguments: [{ value: EVAL_WALK_MAX }], returnByValue: true,
      }, { timeoutMs: 5000 })).catch((e) => { throw isContextGone(e) ? navigatedError() : e; });
      if (sr.exceptionDetails) json = `[could not serialise: ${exceptionToText(sr.exceptionDetails)}]`;
      else ({ json, cut } = sr.result.value);
      if (o.type === 'object' && o.className && !o.subtype && o.className !== 'Object') type = `object ${o.className}`;
    } else if (o.type === 'undefined') {
      json = 'undefined';
    } else if (o.unserializableValue) {
      json = o.unserializableValue;
    } else {
      json = JSON.stringify(o.value);
    }
    let note = '';
    if (json.length > EVAL_MAX) {
      note = say`\nTruncated: showing ${EVAL_MAX} of ${cut ? say`more than ` : ''}${json.length} characters. Return a smaller value (e.g. pick fields or slice) to see the rest.`;
      json = `${json.slice(0, EVAL_MAX)}…`;
    }
    const where = world === 'isolated' ? 'isolated world' : 'page';
    return { content: [text(say`Result (${type}, ran in the ${where}${awaited ? say`, after awaiting the returned Promise` : ''}):\n${untrusted(json)}${note}`)] };
  } finally {
    s.send('Runtime.releaseObjectGroup', { objectGroup: group }, { timeoutMs: 2000 }).catch(() => {});
  }
}

// ---- wait_for ----------------------------------------------------------------------------------

/** "the text "Ready"" / "an element matching ".status" with text "Ready"". */
function waitWhat(c) {
  return c.selector
    ? say`an element matching ${given(c.selector, 200)}${c.text != null ? say` with text ${given(c.text, 200)}` : ''}`
    : say`the text ${given(c.text, 200)}`;
}

/**
 * Look for condition c ({ text?, selector?, gone? }) once: what the page says ({ found, desc, blind,
 * pdf, t0 }), or null if it didn't answer (busy, frozen, or between two documents). Takes no longer
 * than until the deadline (or half a second), and nothing is sent after that.
 */
async function look(s, c, deadline) {
  const end = Date.now() + Math.max(500, Math.min(3000, deadline - Date.now()));
  const late = () => new ToolError('timeout', say`too late`);
  try {
    return await withTimeout(s.lib('waitCheck', [{ text: c.text, selector: c.selector, locate: !c.gone && !c.selector }], {
      timeoutMs: end - Date.now(), check: () => { if (Date.now() >= end) throw late(); },
    }), end - Date.now(), late);
  } catch (e) {
    if (e instanceof ToolError && (e.crashed || e.denied || ['bad_args', 'dialog_open', 'stale_ref'].includes(e.code))) throw e;
    return null; // (also when the tab was just lost, which the session may only hear a moment later)
  }
}

const LOOK_MS = 200;
/** Met while the page still loads: it must still be so this much later. */
const STILL_MET_MS = 500;

/**
 * navigate's wait_for while the page still loads: look from the moment the new document is there,
 * as a single image that never comes would hold up everything else. What is there early can still
 * be replaced (a page that is sent on by a script, or draws itself anew): it counts if it is still
 * there half a second later, in the same document, with no other one on its way.
 * Returns { met: true, desc, ms, ... } if it was met; { met: false, looked } once the load is over
 * (also for what was found just before: the caller looks again), or cut short, or time is up.
 */
async function metWhileLoading(s, w, c, deadline, refused) {
  const { st } = w;
  const over = () => refused() || (!st.pending && (st.loaded || st.error || st.stopped || st.crashed || (st.sameDoc && !st.committed)));
  const left = () => deadline - Date.now();
  let doc = 0; // the document looked at, by its commit
  let since = 0;
  let found = null;
  let looked = false;
  return whilePainting(s, s.tabId, async () => {
    for (;;) {
      await w.until(() => over() || (st.committed && !st.pending), left());
      if (over() || s.closed || s.dialog || st.pending || !st.committed) return { met: false, looked };
      if (doc !== st.commits) {
        doc = st.commits;
        since = Date.now();
        found = null;
        looked = false;
      }
      let r;
      try { r = await look(s, c, deadline); } catch (e) {
        if (s.dialog || s.closed || st.crashed || (e.denied && over())) continue;
        throw e;
      }
      if (doc !== st.commits || st.pending) { found = null; continue; } // it may have been another one
      if (r) looked = true;
      if (r?.found && found) return { ...r, met: true, first: false, ms: found.at - since, doc };
      found = r?.found ? { at: Date.now() } : null;
      if (!found && left() <= 0) return { met: false, looked };
      await w.until(() => over() || st.pending || doc !== st.commits, Math.min(found ? STILL_MET_MS : LOOK_MS, Math.max(0, left())));
      if (st.pending) found = null;
    }
  });
}

/**
 * Poll until condition c ({ text?, selector?, gone?, bound?, moved?, loadedAt? }) holds or
 * `deadline` passes. Read-only: it only looks at the page. bound: only the document that is there
 * now counts (changed: it navigated away; moved() says so too, and so does a document that began to
 * load after loadedAt).
 * If Chrome lets go of the tab (it does when a PDF opens in a frame, or a link to another program),
 * the page is still there: cctether takes hold of it again and goes on.
 * Returns { met, changed?, first (it held at the first check), looked (any check got an answer), ms, desc, pdf? }.
 */
async function waitUntil(ctx, s, c, deadline) {
  const now = { started: Date.now(), met: false, first: true, looked: false, blind: 0, desc: '', t0: null };
  for (let tries = 0; ; tries++) {
    s.enter();
    try {
      if (!s.closed && await whilePainting(s, s.tabId, () => poll(s, c, deadline, now))) return { ...now, ms: Date.now() - now.started };
    } finally {
      s.leave();
    }
    if (s.endReason !== 'chrome' || tries === 20 || Date.now() >= deadline) throw now.denied ?? detachedError(s.tabId, s.endReason);
    s = await attachAgain(ctx, s, now);
  }
}

/** The tab's new session after Chrome let go of it, or the old one if it is not to be had yet (now.denied: why, if Chrome says). */
async function attachAgain(ctx, s, now) {
  const { tabId } = s;
  await sleep(250); // the frame that made Chrome let go of it is still loading
  const t = await chrome.tabs.get(tabId).catch(() => null);
  if (!t || ctx.paused() || await isRestrictedUrl(t.url)) throw detachedError(tabId, s.endReason);
  try {
    return await session(tabId, ctx);
  } catch (e) {
    if (ctx.paused()) throw detachedError(tabId, 'paused');
    if (e.code !== 'restricted_url' && !e.detached) throw e;
    now.denied = e.denied ? e : null;
    return s;
  }
}

/** waitUntil's checks in one session; what they find goes into `now`. False: Chrome let go of the tab. */
async function poll(s, c, deadline, now) {
  for (;;) {
    if (s.closed) return false;
    if (s.dialog) throw dialogError(s.tabId, s.dialog);
    const r = await look(s, c, deadline);
    if (r) {
      now.looked = true;
      now.blind = r.blind;
      now.pdfs = r.pdfs;
      now.guess = r.guess;
      if (r.pdf) return now.pdf = true;
      if (c.bound) {
        now.t0 ??= r.t0;
        if (r.t0 !== now.t0 || r.t0 > (c.loadedAt ?? Infinity)) return now.changed = true;
      }
    }
    if (c.moved?.()) return now.changed = true;
    if (r && r.found !== !!c.gone) {
      now.desc = r.desc;
      return now.met = true;
    }
    if (r) now.first = false;
    else if (!now.looked && !s.mainFrameId) { // did it crash before cctether came to the tab?
      const t = await chrome.tabs.get(s.tabId).catch(() => null);
      if (t && noPage(t)) throw crashedError(s.tabId);
    }
    if (Date.now() >= deadline) return true;
    // Often at first, then once a second for long waits.
    await s.sleep(Math.min(Date.now() - now.started < 10000 ? LOOK_MS : 1000, Math.max(0, deadline - Date.now())));
  }
}

const pdfWords = ({ pdfs, guess }) => say`${guess ? say`What seems to be ` : ''}${pdfs > 1 ? say`${pdfs} PDFs` : guess ? say`a PDF` : say`A PDF`}`;
/** ' (N frames … can't be searched)', when the page has frames cctether can't look into. */
const blindText = (w) => say`${w.blind ? say` (${w.blind === 1 ? say`One frame` : say`${w.blind} frames`} on the page can't be searched: another site's, or sandboxed.)` : ''}${w.pdfs ? say` (${pdfWords(w)} on the page can't be searched: take a screenshot to see ${w.pdfs === 1 ? say`it` : say`them`}.)` : ''}`;

/** The sentence for a met condition. */
function metText(c, w) {
  const what = waitWhat(c);
  const What = capital(what);
  const secs = own((w.ms / 1000).toFixed(1));
  if (c.gone) return say`${w.first ? say`${What} was not there at the first check.` : say`${What} is gone (after ${secs} s).`}${blindText(w)}`;
  const where = w.desc ? say`\n${untrusted(w.desc)}` : '';
  return w.first
    ? say`${What} was already there when the wait started (found at the first check, so it may not be the new content you are waiting for).${where}`
    : say`Found ${what} after ${secs} s.${where}`;
}

/** Nothing on the page ever answered: whether it is there is not known. */
const NOT_LOOKED = say`the page did not answer, so cctether could not look`;

export async function waitFor(ctx, args) {
  const { tab, s, deadline = Infinity } = ctx;
  if (args.text == null && args.selector == null) {
    throw new ToolError('bad_args', say`Pass \`text\`, \`selector\`, or both.`);
  }
  const timeoutMs = args.timeout_ms ?? 10000;
  const c = { text: args.text, selector: args.selector, gone: args.gone === true };
  const w = await waitUntil(ctx, s, c, Math.min(Date.now() + timeoutMs, deadline));
  if (w.pdf) throw new ToolError('not_found', say`Did not wait: tab ${tab.id} shows a PDF, whose text cctether can't read. Take a screenshot to see it, and scroll to see more.`);
  if (w.met) return { content: [text(metText(c, w))] };
  const what = waitWhat(c);
  const checked = existingSession(tab.id)?.checked ? say` ${checkNote(tab.id)}` : '';
  if (!w.looked) {
    throw new ToolError('timeout', say`Waited ${timeoutMs} ms, but ${NOT_LOOKED} for ${what}.${checked || say` It may be busy or frozen: take a screenshot, wait longer with timeout_ms, or close the tab and open its address again (close_tab, open_tab).`}`);
  }
  throw new ToolError('timeout', c.gone ? say`Waited ${timeoutMs} ms, but ${what} is still there.${checked}`
    : checked ? say`Waited ${timeoutMs} ms, but ${what} did not appear.${checked}`
    : say`Waited ${timeoutMs} ms, but ${what} did not appear.${blindText(w)} Check the page with read_page or screenshot, or wait longer with timeout_ms.`);
}

/** wait_for's condition was not met by the time navigate's time was up, with the page still loading. */
function notMetText(what, w) {
  return w.looked ? say`So far, ${what} has not appeared: use wait_for to keep waiting, there is no need to load it again.`
    : say`But ${NOT_LOOKED} for ${what}: use wait_for.`;
}

const noTimeLeft = (what) => say`There was no time left to wait for ${what}: use wait_for.`;

/**
 * navigate's wait_for: after the load, wait for the condition in the time left. Not reaching it is
 * not an error: the page did load. Only the page that was just loaded counts: `moved()` says the
 * tab has committed another navigation since (when the caller watched the load), and every check
 * compares the document. Returns a sentence.
 */
async function afterLoad(ctx, s, cond, deadline, moved = () => false, loadedAt = null) {
  const c = { text: cond.text, selector: cond.selector, bound: true, moved, loadedAt };
  const what = waitWhat(c);
  if (Date.now() >= deadline) return noTimeLeft(what);
  let w;
  try {
    w = await waitUntil(ctx, s, c, deadline);
  } catch (e) {
    if (e.code !== 'dialog_open') throw e;
    return say`But before ${what} appeared: ${e.said ?? e.message}`;
  }
  if (w.met) return metText(c, w);
  if (w.pdf) return say`${PDF_NOTE} So it did not wait for ${what}.`;
  if (w.changed) {
    const t = await tabSummary(s.tabId);
    return say`But the page navigated again (now ${at(t.url)}) before ${what} appeared, so cctether stopped waiting. Check the page with read_page or screenshot.`;
  }
  if (!w.looked) return say`But ${NOT_LOOKED} for ${what}: use wait_for.`;
  return say`But ${what} did not appear within the remaining ${own((w.ms / 1000).toFixed(1))} s (the page may still be rendering): use wait_for to keep waiting, there is no need to load it again.`;
}
