// chrome.debugger (CDP 1.3) sessions, one per tab, attached on demand.
//
// Each session keeps per-tab buffers (console, network, the open JS dialog), tracks execution
// contexts so the 'cctether' isolated world can be re-created after navigation, and detaches
// after IDLE_MS without tool calls (not while a dialog waits for an answer). app.js gets told about
// the attached-tab count and about the user pressing "Cancel" on Chrome's "is debugging this
// browser" bar.
// Emulations (resize_viewport, set_color_scheme) only live as long as the session; when a session
// that had one ends, the tab is noted in lostEmulations so the next tool call on it can say so
// (tools/index.js). They are also kept in chrome.storage.session, so that still works after the
// service worker was recycled.

import { ToolError, sayMore, pausedError, tooLateError } from './tools/errors.js';
import { withTimeout, sleep, clip } from './tools/util.js';
import { say, join, own, q, capital, untrusted, theMark } from './said.js';
import { formatConsoleArgs, consoleLevel, exceptionToText, location } from './tools/format.js';
import { isShared, sharedNow, restrictedMessage, onTabReturned, returnsSoFar, cameBackSince } from './tabs.js';
import { LIB_CALL } from './page-scripts.js';
import { isCareful, opensWindow } from './careful.js';
import { redactHeaders, cookieLists, shortUrl, ownCopy, ExtraInfoMatcher } from './netinfo.js';

const PROTOCOL = '1.3';
export const WORLD_NAME = 'cctether';
const IDLE_MS = 5 * 60 * 1000;
export const CONSOLE_MAX = 500;
export const NETWORK_MAX = 500;
/** Characters kept of one console message, and shown of one value inside an object (as Chrome's own previews do). */
const CONSOLE_TEXT_MAX = 4000;
const PREVIEW_VALUE_MAX = 100;
const DEFAULT_TIMEOUT_MS = 10000;
const ENABLE_TIMEOUT_MS = 5000;
/** How long after the page has gone it may still answer the mouse or a key. */
const INPUT_LOST_MS = 1000;
/**
 * How long letting go of a tab waits for a picture that Chrome is taking of it (detach). Nothing is
 * sent to the tab in that time; only Chrome's bar stays that much longer.
 */
const PICTURE_REST_MS = 10_000;
/** How long after the page has gone its picture may still come. */
export const PICTURE_LOST_MS = 1000;
/** Characters of a request body kept in case Chrome no longer has it: as many as network_requests shows. */
const POST_DATA_KEEP = 20000;

/**
 * Tabs let go of in the middle of a drag → where the mouse was. In a page that had made an HTML
 * drag of it, Chrome gives the mouse to nobody any more, not to the user either, until that is
 * ended (endCutDrag, right after letting go; where it wasn't possible then, the next attach) or the
 * page is loaded anew.
 * @type {Map<number, { x: number, y: number }>}
 */
const cutDrags = new Map();
/** How long a drag that was cut short may keep cctether from letting go of the tab: twice at most. */
const DRAG_REST_MS = 1500;
/** How long a call that needs the mouse waits for others to end, so that such a drag can be ended first. */
const DRAG_LEFT_MS = 5000;
/**
 * The command that ends such a drag. It is no input: the page only hears that the drag is over
 * (dragend), and nothing is dropped. Only ever in another debugging session than the one that made
 * the drag, and Input.cancelDragging, which works in that one alone, never: until Chrome 160 the
 * whole browser crashes if a drag is cancelled before the page has answered the first "dragover",
 * unless the session that waits for this answer is gone.
 */
const dragCancel = (at) => ['Input.dispatchDragEvent', { type: 'dragCancel', x: at.x, y: at.y, data: { items: [], dragOperationsMask: 1 } }];
/** @type {Map<number, TabSession>} */
const sessions = new Map();
/** @type {Map<number, { p: Promise<TabSession>, epoch: number }>} */
const attaching = new Map();
/** Tabs that are being detached from (that can take a moment, see detach): attaching waits for it. */
const releasing = new Map();
/**
 * Tabs that Chrome is still attached to although it was told to let go of them (release): on a warning
 * of its own, as about a site's certificate, it refuses even that, until the next page is there.
 * Each with the timer of the next try, or null if only something that happens in the tab leads to one.
 */
const kept = new Map();
const notKept = (tabId) => { clearTimeout(kept.get(tabId)); kept.delete(tabId); };
/** Those of them, or of `releasing`, in which something has happened since Chrome was last told. */
const stirred = new Set();
/** How long after Chrome has refused it is told once more, if nothing happens in the tab. */
const KEPT_AGAIN_MS = 1000;
/**
 * How long nobody attaches to a tab that a warning of Chrome's is about to come to (leaveWarning). It can
 * take 3 s: Chrome first finds out whether it is a public network that wants a sign-in.
 */
const WARNING_MS = 5000;
/** Tabs let go of in the middle of a picture and not put right since: Chrome may have left them at a wrong size. */
const unsettled = new Set();
/** Counts the times every tab was let go of (detachAll): an attach that began before ends too. */
let epoch = 0;
/**
 * @typedef {{ viewport?: {width: number, height: number}, scheme?: 'dark' | 'light' }} Emulation
 * One record per tab, with a part per emulation tool: viewport (resize_viewport) and scheme
 * (set_color_scheme).
 */
/**
 * Emulations that ended because the debugger let go of the tab (Chrome drops them on detach and
 * cctether doesn't re-apply them). The next tool call on the tab reports them once, so the change
 * in the page doesn't go unnoticed.
 * @type {Map<number, Emulation>}
 */
const lostEmulations = new Map();
/**
 * chrome.storage.session key of every emulation cctether set that was neither undone nor
 * reported yet, active or lost ({ [tabId]: Emulation }). It is derived from the in-memory state
 * (live sessions' `viewport` / `colorScheme`, and lostEmulations) on every write, never edited
 * entry by entry. The service worker is recycled during long disconnects; the next instance loads
 * what is left and treats it as lost (see loadEmulations).
 */
const EMULATIONS_KEY = 'emulations';
/** @type {Promise<void> | null} */
let emulationsLoaded = null;
let hooks = {};
let lastCancelNotice = 0;

/**
 * @param {{ onUserCanceled?: () => void, onAttachedCountChanged?: (n: number) => void }} h
 */
export function setDebuggerHooks(h) {
  hooks = { ...hooks, ...h };
}

export function attachedCount() {
  return sessions.size;
}

function notifyCount() {
  try { hooks.onAttachedCountChanged?.(sessions.size); } catch (e) { console.error(e); }
}

/** A CDP error answer (as opposed to a timeout or a detach). */
export class CdpError extends Error {
  constructor(method, message) {
    super(`${method}: ${message}`);
    this.method = method;
    this.cdpMessage = message;
  }
}

function chromeErrorText(e) {
  const raw = String(e?.message ?? e);
  try {
    const j = JSON.parse(raw);
    if (j && typeof j.message === 'string') return j.message;
  } catch { /* not JSON */ }
  return raw;
}

/**
 * The tab's session ended under a call. tools/index.js words it by the reason (endReason) for every
 * tool that doesn't give an exact account of its own.
 */
export function detachedError(tabId, endReason = null) {
  const e = new ToolError('no_tab', say`cctether lost its connection to tab ${tabId}.`);
  e.detached = { endReason };
  return e;
}

/** The page's process has ended ("Aw, Snap!"): nothing will answer until the page is loaded again. */
export function crashedError(tabId) {
  const e = new ToolError('no_tab', say`The page in tab ${tabId} has crashed, so there is nothing to look at or act on. Load it again with navigate (action: "reload").`);
  e.crashed = true;
  return e;
}

/**
 * Why cctether no longer has the tab of an ended session: "(...)" after a sentence about the tab.
 * shared: false if the tab is known to be out of the group (Chrome may have let go of it before).
 */
export function endedWhy(s, { shared = true } = {}) {
  if (s.released) return say`the user paused cctether`;
  if (s.takenBack) return say`the user took it out of the cctether group`;
  if (s.endReason === 'tab_closed') return say`it was closed`;
  if (s.endReason === 'left_group' || !shared) return say`it left the cctether group`;
  return say`it crashed, or went to a page extensions can't control`;
}

/** "a JavaScript confirm dialog saying "…"" */
export function describeDialog(d) {
  const what = d.type === 'beforeunload' ? say`a "Leave site?" (beforeunload) dialog` : say`a JavaScript ${own(d.type)} dialog`;
  const says = d.quiet ? say` (what it says is left out: a call with \`file\` or \`save_as\` has just run in this tab or the one that opened it, and its text could be in it)`
    : d.message ? say` saying ${q(d.message, 300)}` : '';
  return say`${what}${d.type === 'beforeunload' && d.quiet ? '' : says}`;
}

export function dialogHint(d) {
  const how = d.type === 'prompt' ? say`accept: true with text for the answer, or accept: false` : say`accept: true or false`;
  return say`The page is frozen until it is closed: call handle_dialog first (${how}).${d.quiet && d.type !== 'beforeunload' ? say` If you can't tell what it asks, let the user answer it.` : ''}`;
}

/** The error every tab tool (except handle_dialog) throws while a JS dialog is open. */
export function dialogError(tabId, d) {
  const desc = describeDialog(d);
  return new ToolError('dialog_open', say`${capital(desc)} is open in tab ${tabId}. ${dialogHint(d)}`);
}

/**
 * What a page says while a quiet call (said.js) acts on its tab, or right after, can have the text in it that is
 * not to be told. So of a dialog that opens then, of an error that nobody caught and of what Chrome itself writes to
 * the console, only the kind is kept: from when the call begins to act until HUSH_MS after its end, and as long as
 * such a dialog is open and HUSH_MS more, as the next one often says the same. By tab, as the user can pause in
 * between, which ends the session. spans: all those times, not only the last one: whenever cctether is attached anew,
 * Chrome tells the errors of the page once more, each with the time when it happened. now: the last of them, if it is
 * this tab's own. holds: the calls, and the open dialog, that keep it going.
 * @typedef {{ from: number, to: number, shared?: true }} Span shared: another tab goes by it, too (opensHushed)
 * @type {Map<number, { holds: number, spans: Span[], now: Span | null, dialogOver: (() => void) | null, asked: number }>}
 */
const hushes = new Map();
const HUSH_MS = 3000;
const SPANS_MAX = 100;
const newHush = (spans = []) => ({ holds: 0, spans, now: null, dialogOver: null, asked: 0 });
const active = (t) => ({ from, to }) => t >= from && t < to;
/** Was, or is, this tab hushed at that time? */
const hushedAt = (tabId, t = Date.now()) => !!hushes.get(tabId)?.spans.some(active(t));
/** A quiet call begins to act on this tab. Returns what to call once it is over. */
export function hush(tabId) {
  if (!hushes.has(tabId)) hushes.set(tabId, newHush());
  const h = hushes.get(tabId);
  if (!h.now || h.now.to <= Date.now() || (h.now.shared && !h.holds)) {
    h.now = { from: Date.now(), to: 0 };
    h.spans = [...h.spans, h.now].slice(-SPANS_MAX);
  }
  h.now.to = Infinity;
  h.holds++;
  return () => {
    h.holds--;
    if (!h.holds) h.now.to = Date.now() + HUSH_MS;
  };
}
/** A dialog opens on a hushed tab. */
function hushDialog(tabId) {
  const over = hush(tabId);
  dialogOver(tabId);
  hushes.get(tabId).dialogOver = over;
}
function dialogOver(tabId) {
  const h = hushes.get(tabId);
  if (!h?.dialogOver) return;
  h.dialogOver();
  h.dialogOver = null;
  h.asked = Date.now();
}
/** Has such a dialog been open in this tab since then? (The session it was in can be over by now.) */
export function quietDialogSince(tabId, t) {
  const h = hushes.get(tabId);
  return !!h && (!!h.dialogOver || h.asked >= t);
}
/**
 * If one was open when the last session of the tab ended, Chrome tells the new one nothing of it. But the page
 * answers nothing as long as it is open, however long that takes.
 */
function awaitDialogOver(s) {
  if (!hushes.get(s.tabId)?.dialogOver) return;
  chrome.debugger.sendCommand({ tabId: s.tabId }, 'Page.getFrameTree').then(() => { if (!s.closed && !s.dialog) dialogOver(s.tabId); }, () => {});
}
/**
 * A hushed tab opens a window: Chrome makes the tab for it a moment later (and doesn't tell reliably from which one).
 * That one is hushed as long as the first one is from now, and for no quiet call that is made there later.
 */
const OPENING_MS = 1000;
let opening = { spans: [], until: 0 };
function opensHushed(tabId) {
  const now = Date.now();
  const spans = hushes.get(tabId)?.spans.filter(active(now)) ?? [];
  for (const s of spans) s.shared = true;
  if (spans.length) opening = { spans: [...new Set([...(now < opening.until ? opening.spans : []), ...spans])], until: now + OPENING_MS };
}
const LEFT_OUT = '(what it says is left out: a call with `file` or `save_as` had just run in this tab or the one that opened it, and its text could be in it)';

const NET_TYPES = {
  Document: 'document', XHR: 'xhr', Fetch: 'fetch', Script: 'script', Stylesheet: 'stylesheet',
  Image: 'image', Font: 'font', Media: 'media', WebSocket: 'websocket',
};
const netType = (t) => NET_TYPES[t] ?? 'other';

function needsPreview(a) {
  return a && a.type === 'object' && a.objectId && !a.preview && !['null', 'error', 'node', 'regexp', 'date'].includes(a.subtype);
}

/** Build a Runtime.ObjectPreview from Runtime.getProperties output (for replayed messages). */
function propsToPreview(o, props) {
  const isArray = o.subtype === 'array' || o.subtype === 'typedarray';
  const max = isArray ? 100 : 5;
  const own = props.filter((p) => p.enumerable && p.isOwn !== false && (!isArray || /^\d+$/.test(p.name)));
  const properties = own.slice(0, max).map((p) => {
    const v = p.value;
    if (!v) return { name: p.name, type: 'accessor', value: '(...)' };
    if (v.type === 'object' && v.subtype !== 'null') {
      return { name: p.name, type: 'object', subtype: v.subtype, value: clip(v.description ?? 'Object', PREVIEW_VALUE_MAX) };
    }
    return {
      name: p.name, type: v.type, subtype: v.subtype,
      value: clip(v.type === 'string' ? v.value : (v.unserializableValue ?? (v.type === 'undefined' ? 'undefined' : String(v.value ?? v.description))), PREVIEW_VALUE_MAX),
    };
  });
  return { type: 'object', subtype: o.subtype, description: o.description, overflow: own.length > max, properties };
}

function consoleText(type, args) {
  const text = formatConsoleArgs(args);
  if (type === 'assert') return `Assertion failed${text ? `: ${text}` : ''}`;
  if (type === 'clear') return 'console.clear() was called';
  if (type === 'trace') return `${text ? `${text} ` : ''}(console.trace)`;
  return text;
}

const capText = (t) => ownCopy(t.length > CONSOLE_TEXT_MAX ? `${t.slice(0, CONSOLE_TEXT_MAX)}… (${t.length} chars)` : t);

export function isContextGone(e) {
  return e instanceof CdpError && /Cannot find context|uniqueContextId not found|context was destroyed|Execution context|Inspected target navigated|No frame/i.test(e.cdpMessage);
}

/** How long a navigation that seems to have come to nothing may still turn out otherwise (navWatch). */
const CALLED_OFF_MS = 500;

/**
 * Whether a navigation (the st of navWatch) has come to an end: the document has loaded, stayed (only
 * its address changed, or nothing new came), or can be used although it hasn't loaded: its HTML has
 * been read and it changed its address itself, as pages with a router do when they are ready.
 * Never while a further document is on its way.
 */
export const arrived = (st) => !st.pending && (st.loaded || st.stopped || (st.sameDoc && (st.interactive || !st.committed)));

/** Whether the page has crashed for good: one that is on its way would still come. (st: see navWatch.) */
export const crashedNow = (st) => st.crashed && !st.pending;

/** Whether a further page is on its way to a tab. (An address that led nowhere can stay there as pending.) */
export const underWay = (tab) => !!tab.pendingUrl && tab.status === 'loading';

/** Only what is known here. Whether trying again is safe depends on the tool: tools/index.js. */
function noAnswerError(ms, what) {
  const e = new ToolError('timeout', ms < 1000 ? say`The time for this call ran out before the page answered (${own(what)}).` : say`The page did not answer within ${Math.round(ms / 100) / 10} s (${own(what)}).`);
  e.noAnswer = true;
  return e;
}

/** What only the page itself can answer. */
const TO_PAGE = /^(Runtime|Input|DOM)\.|^Page\.(captureScreenshot|createIsolatedWorld|getFrameTree|getLayoutMetrics)$/;

class TabSession {
  /** since: returnsSoFar() when cctether began to attach. */
  constructor(tabId, since) {
    this.tabId = tabId;
    this.since = since;
    this.target = { tabId };
    this.epoch = epoch;
    this.closed = false;
    /** Why it ended: 'paused', 'left_group', 'tab_closed', 'idle' or 'chrome'; null while it lives. */
    this.endReason = null;
    this.mainFrameId = null;
    /** As long as that is not known (a page that is busy while cctether attaches can't say): most likely it is this one (attach). */
    this.likelyFrame = null;
    /** The loader of the navigation of the main frame that Chrome began with last, and where it goes. */
    this.begun = null;
    this.goesTo = '';
    /** What each frame has begun with while it was not known yet which one is the main one: frame -> { loaderId, url }. */
    this.early = new Map();
    /** What ended this session, if that was a warning of Chrome's about a page: { url, error } (leaveWarning). */
    this.warned = null;
    /** Whether, by the site's own account, the page there is Cloudflare's check of the browser and not the one asked for. */
    this.checked = false;
    /** If the page there is Chrome's own about one that failed: { url, loaderId } of that one, else null. */
    this.errorPage = null;
    /** Main-frame navigations that committed since cctether attached, and when the last one did. */
    this.docGen = 0;
    this.docSince = 0;
    /** The page there has crashed. What is sent to it then never gets an answer. */
    this.crashed = false;
    /** It had crashed before cctether attached (then nothing of the next page is heard either) or during a drag: not for the next page (tools/index.js). */
    this.deaf = false;
    /** How many calls are using this session (enter, leave). */
    this.busy = 0;
    /** Whether one of them holds the mouse button (drag). */
    this.gesture = false;
    /** Calls taking turns on this tab: per lane, a promise for when the last in line is done (inTurn). */
    this.lanes = new Map();
    /** Settles when the last input action has gone out to its end (input). */
    this.inputRest = Promise.resolve();
    /** Pending while the tab's sharing is being checked again after a group change (recheckScope). */
    this.scopeCheck = null;
    /** Counts those checks, so a check that started and ended meanwhile is noticed too. */
    this.scopeGen = 0;
    this.idleTimer = null;
    this.attachedAt = Date.now();
    /** @type {Array<{t:number, level:string, source:string, text:string, where:string}>} */
    this.console = [];
    this.network = [];
    /** How many each has dropped at its limit, since cctether attached or the last clear. */
    this.consoleDropped = 0;
    this.networkDropped = 0;
    this.byRequestId = new Map();
    /** Matches the headers actually sent and received, and the cookies, to request hops. */
    this.extra = new ExtraInfoMatcher({ applyRequest: applyRequestInfo, applyResponse: applyResponseInfo });
    this.nextNetId = 1;
    this.dialog = null;
    /** How many dialogs the page has shown, and the wait for it to come out of them (pastDialogs). */
    this.dialogs = 0;
    this.passing = null;
    this.contexts = new Map();
    /** The contexts were cleared, and what page has come is not told yet (activated). */
    this.cleared = false;
    /** The loader of the page that refreshFrame has just passed on as a navigation. */
    this.passedOn = null;
    this.worldCtx = null;
    this.worldIsNew = false;
    /** While a dialog is open or was just closed: what puts the page back as it was before a long picture (tools/page.js). */
    this.restoring = null;
    this.worldPromise = null;
    this.listeners = new Set();
    this.pending = new Set();
    /** The resize_viewport override in effect (requested CSS px), or null. */
    this.viewport = null;
    /** The set_color_scheme override in effect ('dark' | 'light'), or null. */
    this.colorScheme = null;
    /** resize_viewport and set_color_scheme calls on this tab run one after another (tools/page.js). */
    this.emulationQueue = Promise.resolve();
    /** Screenshot captures in progress (tools/page.js capture()), which rely on a screencast. */
    this.capturing = 0;
    /** Settles once Chrome has answered the Page.captureScreenshot it is working on (send); null: none. pictureAt: when that was sent. */
    this.picture = null;
    this.pictureAt = 0;
    /** Settles once the last picture is over and the tab has its size back (tools/page.js takePicture()). */
    this.pictureRest = Promise.resolve();
    /** The session before ended in the middle of a picture (unsettled): the tab may have a wrong size. */
    this.unsettled = unsettled.delete(tabId);
    /** False until attach() has checked the tab is still shared and enabled the CDP domains. */
    this.ready = false;
    /** Where the mouse went down for a drag that has not ended (tools/input.js). */
    this.dragAt = null;
    /** Whether that ended this session (freeMouse). */
    this.freed = false;
    /** Settles once Chrome has answered the last mouse event. */
    this.mouseRest = Promise.resolve();
    /** Calls keeping this (background) tab painting with a screencast (tools/page.js whilePainting). */
    this.painting = 0;
    /** Whether cctether has a screencast running on this tab (tools/page.js). */
    this.screencast = false;
    /** Recent screenshots by number, to turn image points into viewport points (tools/page.js). */
    this.shots = new Map();
    /**
     * The control that a click at a point was refused for last, as it only came up with the mouse: { ref, doc,
     * desc, x, y (that point), session (of that click) } (tools/input.js). shown: the number of the first screenshot
     * of that session that shows it since.
     */
    this.cameUp = null;
    this.newDialogSignal();
  }

  newDialogSignal() {
    this.dialogSignal = new Promise((r) => { this.resolveDialog = r; });
  }

  dialogGone() {
    this.dialog = null;
    dialogOver(this.tabId);
  }

  /** Does what the page says now, or said at that time, have to be left out (hush)? */
  hushed(t) {
    return hushedAt(this.tabId) || (t !== undefined && hushedAt(this.tabId, t));
  }

  /**
   * This session as a quiet call sees it: in what the page library tells it, cctether's own words are marked, as in
   * careful mode, but only for this call. Others that run on the tab at the same time get what they always get.
   */
  quietly() {
    return new Proxy(this, {
      get: (s, k) => (k === 'lib' ? (fn, args, o) => s.lib(fn, args, { ...o, quiet: true }) : typeof s[k] === 'function' ? s[k].bind(s) : s[k]),
      set: (s, k, v) => { s[k] = v; return true; },
    });
  }

  /** A call begins to use this session: until it leaves, neither idling nor freeMouse ends it. */
  enter() {
    this.busy++;
  }

  /** It is done. The last one out ends a drag that was stopped half way (the next call waits for that). */
  leave() {
    this.busy--;
    this.touch();
    if (this.dragLeft) this.freeMouse().catch(() => {});
  }

  touch() {
    clearTimeout(this.idleTimer);
    if (this.closed) return;
    this.idleTimer = setTimeout(() => {
      // An open dialog (Claude may be asking the user what to answer) could not be answered any
      // more: a later session doesn't get to know of it.
      if (this.busy > 0 || this.dialog) this.touch();
      else detach(this.tabId, 'idle');
    }, IDLE_MS);
  }

  /**
   * Send a CDP command. Every call has a timeout: calls into a frozen page never answer. Nothing
   * goes out once the session has ended, nor while the tab's sharing is being checked again.
   */
  async send(method, params = {}, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    while (this.scopeCheck) await this.scopeCheck;
    if (this.closed) throw detachedError(this.tabId, this.endReason);
    const toPage = TO_PAGE.test(method);
    if (toPage && this.crashed) throw crashedError(this.tabId);
    const p = chrome.debugger.sendCommand(this.target, method, params).then((answer) => {
      if (this.taken) throw detachedError(this.tabId, this.endReason);
      return answer;
    }, (e) => {
      const msg = chromeErrorText(e);
      if (this.closed || /not attached|Detached while handling/i.test(msg)) throw detachedError(this.tabId, this.endReason);
      const denied = deniedError(this.tabId, msg);
      // This session is of no use any more. (Once the call has heard why.)
      if (denied?.denied === 'warning') setTimeout(() => { if (!this.closed) detach(this.tabId, 'chrome', { endDrag: false }); });
      if (denied) throw denied;
      throw new CdpError(method, msg);
    });
    if (method === 'Input.dispatchMouseEvent') this.mouseRest = p.then(() => {}, () => {});
    if (method === 'Page.captureScreenshot') {
      const over = () => { if (this.picture === answered) this.picture = null; };
      // With its page the answer can go away for good. (Then it must not keep others waiting, nor a pause.)
      let settled;
      const lost = new Promise((resolve) => {
        settled = this.on((m, p) => {
          if (m === 'Page.frameNavigated' && !p.frame.parentId) setTimeout(resolve, PICTURE_LOST_MS);
          else if (m === 'Inspector.targetCrashed') resolve();
        });
      });
      // (Cut off by the end of the debugging, also when Chrome or the user ended it: see dropSession.)
      const answered = this.picture = Promise.race([p, lost]).then(over, (e) => { if (!e.detached) over(); }).finally(settled);
      this.pictureAt = Date.now();
    }
    // The session can end some time before Chrome detaches (detach): what waits here ends with it.
    let off;
    const ended = new Promise((_, reject) => {
      off = this.on((m) => {
        if (m === 'cctether.detached') reject(detachedError(this.tabId, this.endReason));
        else if (m === 'Inspector.targetCrashed' && toPage) reject(crashedError(this.tabId));
      });
    });
    return withTimeout(Promise.race([p, ended]).finally(off), timeoutMs, () => noAnswerError(timeoutMs, method));
  }

  /** A drag stopped half way (by a dialog, an error or its time limit), and that may still have the mouse. */
  get dragLeft() {
    return !!this.dragAt && !this.closed && !this.dialog && !this.gesture;
  }

  /**
   * After such a drag the page may keep the mouse (see cutDrags), and would swallow the next click.
   * If it had made an HTML drag of it, or can't say, this ends the session, which ends the drag;
   * the next call begins a new one. Not while a call still runs in it: then the last one that ends
   * does it (leave), and no input is sent before that (session).
   */
  freeMouse() {
    this.freeing ??= (async () => {
      const at = this.dragAt;
      if (!this.dragLeft) return;
      if (!at.asked) {
        const seen = await this.lib('dragResult', [], { timeoutMs: 1000 }).catch(() => null);
        if (!this.dragLeft || this.dragAt !== at) return;
        at.asked = true; // it tells only once
        if (dragOver(seen, at)) { this.dragAt = null; return; }
      }
      if (this.busy > 0) return;
      this.freed = true;
      await detach(this.tabId, 'chrome');
    })().finally(() => {
      this.freeing = null;
      if (this.busy === 0 && this.dragLeft) this.freeMouse().catch(() => {}); // the last call left just now
    });
    return this.freeing;
  }

  /** Reject with dialog_open as soon as a JS dialog opens while `promise` is pending. */
  guardDialog(promise) {
    if (this.dialog) {
      promise.catch(() => {});
      return Promise.reject(dialogError(this.tabId, this.dialog));
    }
    promise.catch(() => {});
    return Promise.race([promise, this.dialogSignal.then((d) => { throw dialogError(this.tabId, d); })]);
  }

  /** Resolve to { value } or, if a dialog opens first, { dialog }. */
  raceDialog(promise) {
    promise.catch(() => {});
    return Promise.race([promise.then((value) => ({ value })), this.dialogSignal.then((dialog) => ({ dialog }))]);
  }

  /**
   * Wait until the page has come out of its dialogs: while one is open, Chrome drops all input, and
   * answers that it was sent. A page can open the next one at once, so it must have answered since
   * the last was closed. (One that shows none and doesn't answer is busy: Chrome keeps the input for
   * it.) Resolves to the number of dialogs the page has shown by then (this.dialogs).
   */
  pastDialogs() {
    this.passing ??= (async () => {
      for (;;) {
        while (this.dialog && !this.closed) await this.waitFor((m) => m === 'Page.javascriptDialogClosed', 2 ** 31 - 1);
        const n = this.dialogs;
        if (!this.closed) await this.raceDialog(this.send('Runtime.evaluate', { expression: '1' })).catch(() => {});
        if (this.closed || n === this.dialogs) return n;
      }
    })().finally(() => { this.passing = null; });
    return this.passing;
  }

  /**
   * What `look`, the last look at the page before something is pressed, says of it. If a check of the
   * tab's sharing has begun by then, input() waits for that first, and the page can change meanwhile:
   * so it looks again.
   */
  async lastLook(deadline, look) {
    for (;;) {
      const r = await look();
      if (!this.scopeCheck || Date.now() > deadline) return r;
      await this.scopeCheck;
    }
  }

  /**
   * Send one whole input action: a click, a key press, a piece of text. events: [method, params]
   * each. It isn't begun when the time for the call is over (late(): the error for that) or a
   * dialog is open. Once begun it goes on to its end, unless the page opens a dialog in the middle
   * (it can on mousedown), goes to another page, doesn't answer, or the time is over: then nothing
   * more is pressed. But what is down is always let go of again; half a click would leave the
   * button down.
   *
   * With a dialog the call hears of it at once: { dialog, cut }. What is down is let go of when that
   * is closed; until then it is no other call's turn (inTurn). cut: something was still to be pressed.
   * maxMs: how long the page may take for one event. together: send all without waiting for that.
   * again(n): looks at the page before the nth of several clicks, and resolves to { why } if that must not be sent
   * (then the answer is { value: { stopped: what it said } }), or { gone } if the page has gone.
   * begins(): called right before the first is sent.
   */
  async input(deadline, events, { late = tooLateError, maxMs = 10000, together = false, begins, again = null } = {}) {
    while (this.scopeCheck) await this.scopeCheck; // send() would wait for it, after what is checked here
    if (this.dialog) throw dialogError(this.tabId, this.dialog);
    if (Date.now() > deadline) throw late();
    if (!this.closed) begins?.();
    const how = { cut: false, again, why: null };
    const all = this.sendInput(deadline, events, maxMs, together, how);
    this.inputRest = all.catch(() => {});
    const r = await this.raceDialog(all);
    return r.dialog ? { dialog: r.dialog, cut: how.cut } : r;
  }

  async sendInput(deadline, events, maxMs, together, how) {
    const answers = [];
    const down = new Set(); // the button and the keys that are
    let next = 0;
    let dialog = false; // one has opened since this began
    let past = this.dialogs; // how many the page has come out of
    let unanswered = null; // then the rest follows without waiting: it is in line behind that event
    const letsGo = ([, p]) => (p.type === 'mouseReleased' && down.has(p.button)) || (p.type === 'keyUp' && down.has(p.code || p.key));
    let left = false; // the page has gone, or is about to: the rest was meant for that one
    const world = this.worldCtx; // cctether's own in that page, which goes with it
    let pageGone; // what was on its way to it then often never gets an answer
    const gone = new Promise((resolve) => { pageGone = resolve; });
    const off = this.on((m, p) => {
      if (m === 'Page.frameNavigated' && !p.frame.parentId) {
        left = true;
        setTimeout(pageGone, INPUT_LOST_MS);
      }
      // Often Chrome tells of the new page only when the next press would be in it already.
      if (m === 'Page.frameRequestedNavigation' && this.isMain(p.frameId) && p.disposition === 'currentTab') left = true;
      if (m !== 'Page.javascriptDialogOpening' || dialog) return;
      dialog = true;
      how.cut = !events.slice(next).every(letsGo);
    });
    try {
      for (const event of events) {
        const [method, params] = event;
        // Did the click before this one lead to another page? Chrome tells of that right before or right after
        // it has answered the click, but before the page answers anything else. (No answer: then it isn't known.)
        // (Chrome 159 and later refuse some simpler questions to extensions, like Runtime.getIsolateId.)
        const again = params.type === 'mousePressed' && params.clickCount > 1 && !together && !how.why;
        if (again && world != null && this.worldCtx !== world) left = true;
        if (again && !left && !this.dialog && !unanswered) {
          const ask = { expression: '1', ...(world != null && { contextId: world }) };
          const said = this.send('Runtime.evaluate', ask, { timeoutMs: Math.max(1, Math.min(maxMs, deadline + 1000 - Date.now())) }).catch((e) => {
            if (e instanceof CdpError && /context|navigated/i.test(e.message)) {
              left = true;
              return;
            }
            if (!e.noAnswer) throw e;
            if (this.dialog) return;
            const [n, all] = [params.clickCount - 1, Math.max(...events.map(([, p]) => p.clickCount ?? 0))];
            sayMore(e, say` ${n} of ${all} clicks ${n === 1 ? say`was` : say`were`} sent, the rest was not.`);
            unanswered ??= e;
          });
          await this.raceDialog(Promise.race([said, gone]));
        }
        // send() would wait for that check too, but after what is looked at here.
        while (!together && !this.closed) {
          if (this.scopeCheck) await this.scopeCheck;
          else if (letsGo(event) && past !== this.dialogs) past = await this.pastDialogs();
          else break;
        }
        if (again && how.again && !dialog && !left && !unanswered && !this.closed && Date.now() <= deadline) {
          const { value: said } = await this.raceDialog(how.again(params.clickCount)).catch(() => ({ value: { why: say`the page did not answer` } }));
          if (said?.gone) left = true;
          else if (said?.why) how.why = said;
        }
        next++;
        if (letsGo(event)) down.delete(params.button ?? (params.code || params.key));
        else if (!together && (dialog || left || unanswered || how.why || (next > 1 && Date.now() > deadline))) {
          how.cut = true;
          continue;
        } else if (params.type === 'mousePressed') down.add(params.button);
        else if (params.type === 'keyDown' || params.type === 'rawKeyDown') down.add(params.code || params.key);
        const answer = this.send(method, params, { timeoutMs: Math.max(1, Math.min(maxMs, deadline + 1000 - Date.now())) }).catch((e) => {
          if (!e.noAnswer) throw e;
          if (this.dialog) return this.pastDialogs().then((n) => { past = n; });
          unanswered ??= e;
        });
        answers.push(Promise.race([answer, gone]));
        if (!together && !unanswered) await answers.at(-1);
      }
      await Promise.all(answers);
    } finally {
      off();
    }
    if (unanswered) throw unanswered;
    if (how.why && !left && !dialog) return { stopped: how.why };
    if (how.cut && left && !dialog) {
      const e = new ToolError('navigated', say`The page was on its way to another one before all of it was sent, and the rest was not sent. A key or button that was down has been let go of. Look at the page before you go on.`);
      e.halfway = true;
      throw e;
    }
    if (how.cut) throw new ToolError('timeout', say`The time for this call ran out before all of it was sent, as the page answers slowly. A key or button that was down has been let go of. Look at the page before you repeat it.`);
  }

  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Resolve with { method, params } of the first event matching pred, or null after ms or when the session ends. */
  waitFor(pred, ms) {
    return new Promise((resolve) => {
      if (this.closed) { resolve(null); return; }
      let off = null;
      const timer = setTimeout(() => { off?.(); resolve(null); }, ms);
      off = this.on((m, p) => {
        if (m === 'cctether.detached' || pred(m, p)) {
          clearTimeout(timer);
          off();
          resolve(m === 'cctether.detached' ? null : { method: m, params: p });
        }
      });
    });
  }

  /** The error because of which Chrome shows its warning instead of the page at this address, if that ended this session; else null. */
  warnedOf(url) {
    return this.warned && this.warned.url.split('#')[0] === url.split('#')[0] ? this.warned.error : null;
  }

  /**
   * Whether the user has paused cctether since this session began. Unlike endReason also when it
   * had ended before that: a call can still be waiting for a tab that Chrome let go of.
   */
  get released() {
    return this.epoch !== epoch;
  }

  /** The same for the tab being taken out of the group and put back. */
  get takenBack() {
    return cameBackSince(this.tabId, this.since);
  }

  /**
   * The user has paused cctether, taken the tab away or closed it: what the page says is not for
   * this call any more. (If only Chrome let go of the tab, as it does for a PDF or when the page
   * crashes, what was recorded is worth having, and the tab still tells how it loads.)
   */
  get taken() {
    return this.released || this.takenBack || (this.closed && this.endReason !== 'chrome');
  }

  /** Wait ms, but no longer than the session lives. */
  async sleep(ms) {
    await this.waitFor(() => false, ms);
  }

  /**
   * Follow the main frame's navigations from now on. A navigation goes through these states, and st
   * says which it has reached. What is said about a document is said anew with every commit.
   *
   * - asked for by the page, or begun by Chrome: requested, and pending until it has come to
   *   something. The document there is still the old one. Beginning to load alone says nothing:
   *   Chrome also reports that when only the address changes. begun: by Chrome. expected: the
   *   debugger tells nothing of it, only the tab does. pendingFrom: how many pages had come to the
   *   tab by then (comingsOf).
   * - answered: the status and the type are kept by loader until the document with that loader is
   *   there. (Another answer, a 204 for one, says nothing about the document that stays.)
   * - committed: the new document is there (commits counts them): url, status, mime, error (the
   *   network error, if it is Chrome's error page), bfcache.
   * - its HTML has been read: interactive. It has loaded: loaded.
   * - sameDoc: the address (url) changed without a new document since the last commit.
   * - came to nothing (a download, an empty answer, called off, "Leave site?" answered with no):
   *   stopped, if no document had been committed before; else the one that is there goes on.
   * - crashed: the page that is there has, since the watch began. (One on its way still comes.)
   * told counts the news, so that one that came meanwhile is noticed.
   *
   * until(pred, ms) gives pred(st) as soon as it is true, a dialog is open, the session has ended,
   * the page has crashed and no other is on its way, or the time is over. look(): something else that pred depends on has changed. expect(from, to): the
   * tab says that it is on its way to the address `to`, and the debugger has told nothing of it; from is pendingFrom.
   * calledOff(): Chrome says that what is under way came to nothing. within(): that it only led to
   * another place in the page. statusOf(loader): before its document is there.
   * fresh: a tab just opened, whose first, blank page may only be arriving now: that one is left out.
   * own: the caller begins a navigation itself: a page still coming from the one before is left out. If it isn't
   * known which frame is the page's, the debugger's news of it may go by unseen: then the tab is asked from the start.
   * to: the address it goes to, if known.
   */
  navWatch({ fresh = false, own = false, to = null } = {}) {
    const st = {
      requested: false, committed: false, commits: 0, loaded: false, sameDoc: false, stopped: false, status: null, bfcache: false, windowOpens: [],
      pending: false, pendingFrom: 0, begun: false, expected: false, interactive: false, mime: '', url: null, error: null, told: 0, crashed: false,
      checking: 0, // asking whose the news is that has just come (navigatedWithinDocument)
    };
    const before = this.begun; // its document may still be on its way
    const unsure = own && !this.mainFrameId; // (see own above)
    let asked = false; // by the page; Chrome has not begun with it yet
    let loader = null; // of the navigation Chrome has begun with
    let byTab = null; // comingsOf when only the tab said that the page that is there had come
    let goal = to; // where the tab is on its way to, if only the caller or the tab says so (expect)
    let answers = new Map(); // loader -> { status, error, aborted }
    let notify = null;
    let timer = null;
    let turn = 0; // of askTab(); another one if something has happened since
    let live = true; // until stop()
    const answer = (id) => answers.get(id) ?? answers.set(id, {}).get(id);
    /** The news now is this: what the tab was to be asked about is over, or was the one before. */
    const news = (by, id) => {
      asked = by === 'page';
      loader = id;
      st.expected = false;
      turn++;
      clearTimeout(timer);
      timer = null;
    };
    const ask = () => news('page', loader);
    const begun = (id) => {
      // (If the tab told of it first, it can even have come since.)
      if (id !== loader && !st.expected) st.pendingFrom = comingsOf(this.tabId);
      news('Chrome', id);
      st.requested = true;
      st.stopped = false;
    };
    /** Was that only to another place in the page that is there, and it is at that place now? */
    const onlyHere = () => st.expected && st.sameDoc && (st.url === null || goal?.split('#')[0] === st.url.split('#')[0]);
    const nothingCame = () => {
      const stopped = !onlyHere();
      news(null, null);
      if (!st.committed) Object.assign(st, { requested: false, stopped });
    };
    const came = (doc) => {
      news(null, null);
      st.commits++;
      Object.assign(st, { requested: true, committed: true, sameDoc: false, stopped: false, crashed: false }, doc);
    };
    /**
     * Ask the tab about the page on its way, once there has been no news of it for a while. Not at
     * once: another one may be taking its place, or its document come after all (Chrome tells of
     * one from the back/forward cache only after the loading has stopped).
     * ended: Chrome has said that it came to nothing. sure: the tab has said before that it is there.
     */
    const askTab = (ended, sure = false) => {
      const mine = ++turn;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const tab = await chrome.tabs.get(this.tabId).catch(() => null);
        if (turn !== mine) return;
        timer = null;
        if (st.checking) {
          askTab(ended, sure);
          return;
        }
        const loaded = tab?.status !== 'loading';
        const coming = comingsOf(this.tabId);
        const there = st.pending && coming > st.pendingFrom && (st.expected || this.closed || unsure || (!ended && (st.begun || loaded)));
        // (If it is under way: it may have been the page before that stopped loading, just when this one began.)
        if (!tab || underWay(tab)) {
          if (tab || !this.closed) askTab(ended);
          return;
        }
        if (there && !sure && !this.closed) { // the debugger may tell of it after all
          askTab(ended, true);
          return;
        }
        if (there) {
          came({ url: tab.url, status: null, mime: '', error: null, loaderId: null, bfcache: false, loaded, interactive: loaded });
          byTab = coming;
        } else if (ended || (this.closed && st.pending)) {
          nothingCame();
        } else if (byTab != null && loaded) {
          st.loaded = st.interactive = true;
        } else {
          askTab(false);
          return;
        }
        look();
      }, CALLED_OFF_MS);
    };
    const calledOff = () => {
      if (live) askTab(true); // (Chrome's answer to the command can come that late)
    };
    const look = () => {
      st.told++;
      const pending = asked || loader != null;
      if (pending && !st.pending && loader == null) st.pendingFrom = comingsOf(this.tabId);
      st.pending = pending;
      st.begun = loader != null;
      if ((pending || (byTab != null && !st.loaded)) && timer == null && live) askTab(false);
      notify?.();
    };
    const expect = (from = comingsOf(this.tabId), to = null) => {
      if (!live || st.pending) return;
      st.requested = true;
      st.stopped = false;
      ask();
      st.expected = true;
      goal = to;
      look();
      st.pendingFrom = from;
      calledOff(); // unless the tab is still on its way then
    };
    /** The address changed within the page that is there. */
    const within = (url = null) => {
      st.sameDoc = true;
      if (url !== null) st.url = url;
      if (onlyHere() || (url === null && st.expected)) news(null, null);
      else if (st.pending && url !== null) st.pendingFrom++; // (the tab says that something has come then, too)
    };
    const off = this.on((m, p) => {
      switch (m) {
        case 'Page.frameRequestedNavigation':
          if (!this.isMain(p.frameId) || (p.disposition ?? 'currentTab') !== 'currentTab') return;
          st.requested = true;
          st.stopped = false;
          ask();
          break;
        // A page that sends the browser on as soon as it has loaded (<meta http-equiv="refresh">).
        case 'Page.frameScheduledNavigation':
          if (!this.isMain(p.frameId) || !/refresh/i.test(p.reason) || p.delay >= 1) return;
          ask();
          break;
        case 'Page.frameClearedScheduledNavigation': // Chrome begins with it in a moment, if at all
          if (!this.isMain(p.frameId) || !asked) return;
          calledOff();
          return;
        case 'Page.frameStartedNavigating':
          if (!this.isMain(p.frameId) || /sameDocument/i.test(p.navigationType)) return;
          begun(p.loaderId);
          break;
        case 'Network.requestWillBeSent': // (all that Chrome before 132 says about it)
          if (p.type !== 'Document' || !this.isMain(p.frameId) || p.requestId !== p.loaderId) return;
          begun(p.loaderId);
          break;
        case 'Network.responseReceived':
          if (p.type !== 'Document' || !this.isMain(p.frameId)) return;
          answer(p.loaderId).status = p.response?.status ?? null;
          break;
        case 'Network.loadingFailed':
          if (p.requestId !== loader) return;
          answer(loader).error = p.errorText;
          if (p.errorText !== 'net::ERR_ABORTED') return; // Chrome's error page follows
          answer(loader).aborted = true;
          calledOff();
          return;
        case 'Page.frameNavigated': {
          if (p.frame.parentId || (fresh && p.frame.url === 'about:blank')) return;
          const bfcache = p.type === 'BackForwardCacheRestore'; // (with the loader it had when it was new)
          // The page of the navigation before (Chrome's error page, for one) was just coming when
          // this one began, which takes its place in a moment.
          if (!bfcache && p.frame.loaderId === before && (own || (loader != null && loader !== before))) return;
          const a = answers.get(p.frame.loaderId);
          answers = new Map();
          const failed = p.frame.unreachableUrl;
          if (byTab === comingsOf(this.tabId)) st.commits--; // that is the one the tab has told of
          byTab = null;
          came({
            url: failed || p.frame.url, status: a?.status ?? null, mime: p.frame.mimeType ?? '',
            error: failed ? a?.error || 'net::ERR_FAILED' : null, loaderId: p.frame.loaderId, bfcache, loaded: bfcache, interactive: bfcache,
          });
          break;
        }
        case 'Page.navigatedWithinDocument':
          if (this.isMain(p.frameId)) {
            within(p.url);
            break;
          }
          // The guess can be wrong. By now the page can say which frame is its own.
          if (unsure && st.expected && p.url === goal && !this.mainFrameId) {
            st.checking++;
            this.refreshFrame().catch(() => {}).then(() => {
              st.checking--;
              if (!live || !st.expected || !this.isMain(p.frameId)) return;
              within(p.url);
              look();
            });
          }
          return;
        case 'Page.domContentEventFired':
          st.interactive = st.committed;
          break;
        case 'Page.loadEventFired':
          st.loaded = st.interactive = st.committed;
          break;
        case 'Page.frameStoppedLoading':
          if (!this.isMain(p.frameId) || asked) return; // asked: this ends the one before it
          if (loader == null) {
            st.loaded = st.committed;
          } else if (answers.get(loader)?.aborted) {
            nothingCame();
            st.loaded = st.committed;
          } else {
            calledOff();
            return;
          }
          break;
        case 'Inspector.targetCrashed':
          st.crashed = true;
          break;
        case 'Page.windowOpen':
          st.windowOpens.push(p.url);
          return;
        case 'Page.javascriptDialogOpening':
        case 'cctether.detached':
          break;
        default:
          return;
      }
      look();
    });
    const until = (pred, ms) => new Promise((resolve) => {
      const over = () => pred(st) || this.closed || this.dialog || crashedNow(st);
      if (over()) { resolve(!!pred(st)); return; }
      const time = setTimeout(() => { notify = null; resolve(false); }, Math.max(0, ms));
      notify = () => {
        if (over()) { clearTimeout(time); notify = null; resolve(!!pred(st)); }
      };
    });
    const stop = () => { live = false; turn++; clearTimeout(timer); off(); };
    const statusOf = (id) => answers.get(id)?.status ?? null;
    if (unsure) {
      st.requested = true;
      ask();
      st.expected = true;
      look();
    }
    return { st, until, look, expect, calledOff, within, statusOf, stop };
  }

  /** The page's own script context in the main frame: { id, uniqueId }, or null if there is none now. */
  mainContext() {
    let found = null;
    // The newest one: a document that was just left can still be listed for a moment.
    for (const [id, c] of this.contexts) if (c.isDefault && c.frameId === this.mainFrameId) found = { id, uniqueId: c.uniqueId };
    return found;
  }

  /**
   * Ask which frame is the main one. A tab keeps it from page to page, except when Chrome shows a
   * page it had made ready in advance (a site's speculation rules ask for that): it has a frame of
   * its own, and Chrome tells only of its scripts' contexts. For everybody who follows the tab it
   * is a navigation like any other, so it is passed on as one.
   */
  async refreshFrame() {
    const { docGen } = this;
    const { frameTree: { frame } } = await this.send('Page.getFrameTree', {}, { timeoutMs: ENABLE_TIMEOUT_MS });
    if (this.closed || this.docGen !== docGen || frame.id === this.mainFrameId) return;
    if (!this.mainFrameId) { this.mainFrameId = frame.id; this.errorPage = errorPageOf(frame); return; }
    this.handleEvent('Page.frameNavigated', { frame, type: 'Navigation' });
    this.passedOn = frame.loaderId;
    // It may have loaded long ago, and then doesn't say so again.
    this.send('Runtime.evaluate', { expression: 'document.readyState' }, { timeoutMs: ENABLE_TIMEOUT_MS }).then(({ result }) => {
      if (this.closed || this.docGen !== docGen + 1) return; // it was about another page
      if (result.value !== 'loading') this.handleEvent('Page.domContentEventFired', {});
      if (result.value === 'complete') this.handleEvent('Page.loadEventFired', {});
    }).catch(() => {});
  }

  isMain(frameId) {
    return frameId === (this.mainFrameId ?? this.likelyFrame);
  }

  /** Execution context id of the 'cctether' isolated world in the main frame (created on demand). */
  async world() {
    if (this.worldCtx != null) return this.worldCtx;
    if (!this.worldPromise) {
      this.worldPromise = (async () => {
        if (!this.mainFrameId) await this.refreshFrame();
        const create = () => this.send('Page.createIsolatedWorld', { frameId: this.mainFrameId, worldName: WORLD_NAME, grantUniveralAccess: false });
        let r;
        try {
          r = await create();
        } catch (e) {
          if (!(e instanceof CdpError)) throw e;
          await this.refreshFrame();
          r = await create();
        }
        this.worldCtx = r.executionContextId;
        // It may be the one of an earlier session on this page, which had to stop in the middle of something.
        this.worldIsNew = true;
        return this.worldCtx;
      })().finally(() => { this.worldPromise = null; });
    }
    return this.worldPromise;
  }

  /**
   * Call a function of the page library (page-scripts.js) in the isolated world. Library
   * functions report expected failures as { __error: { code, message } }. If the page's world
   * went away (a navigation), the call is tried again in the new one, unless `retry` is false.
   * check(): throws if the call must not go out after all; run right before it is sent.
   * timeoutMs: for all of it. (Without that each step has its own time.) quiet: see quietly.
   */
  async lib(fn, args = [], { timeoutMs = null, retry = true, check = null, quiet = false } = {}) {
    const end = timeoutMs == null ? Infinity : Date.now() + timeoutMs;
    const left = () => Math.max(1, Math.min(DEFAULT_TIMEOUT_MS, end - Date.now()));
    for (let attempt = 0; ; attempt++) {
      let ctx;
      try {
        const world = this.guardDialog(this.world());
        ctx = await (end === Infinity ? world : withTimeout(world, left(), () => noAnswerError(timeoutMs, fn)));
        check?.(); // last synchronous checks of the caller, right before the command goes out
        const isNew = this.worldIsNew;
        this.worldIsNew = false;
        const r = await this.guardDialog(this.send('Runtime.callFunctionOn', {
          functionDeclaration: LIB_CALL,
          executionContextId: ctx,
          arguments: [{ value: fn }, { value: args }, { value: isNew }, { value: isCareful(this.tabId) ? theMark() : null }, { value: quiet ? theMark() : null }],
          returnByValue: true,
          awaitPromise: true,
        }, { timeoutMs: end === Infinity ? DEFAULT_TIMEOUT_MS : Math.max(1, end - Date.now()) }));
        if (r.exceptionDetails) {
          throw new ToolError('internal', say`cctether's page script "${own(fn)}" failed: ${exceptionToText(r.exceptionDetails)}`);
        }
        const v = r.result?.value;
        if (v && typeof v === 'object' && v.__error) {
          const { code, message, list } = v.__error;
          if (code === 'old_page') throw new ToolError(code, say`Not done: this page was opened before cctether was updated, and typing from a file needs it anew. Reload it (navigate with action: "reload"), then try again.`);
          if (code === 'careful') throw new ToolError(code, say`Not done: this page was opened before cctether was updated, and careful mode needs it anew. Reload it (navigate with action: "reload"), then try again.`);
          const err = new ToolError(code, Array.isArray(list) ? say`${message}\n${untrusted(join(list, '\n'))}` : message);
          err.fromPage = true; // the library's own answer: it ran, and says what happened
          throw err;
        }
        return v;
      } catch (e) {
        // retry: false for calls that must not run in another document than the one before.
        if (retry && attempt < 3 && isContextGone(e) && Date.now() < end) {
          if (ctx === undefined || this.worldCtx === ctx) this.worldCtx = null;
          await sleep(100 * (attempt + 1));
          continue;
        }
        throw e;
      }
    }
  }

  /**
   * A page or a frame has failed because of a certificate: a warning comes if it is the main one. While Chrome
   * waits for a site to answer, the page that is there can't say which one that is (refreshFrame).
   */
  async certFailed({ requestId, errorText }) {
    const before = comingsOf(this.tabId);
    if (requestId !== this.begun) {
      const [frame, nav] = [...this.early].find(([, e]) => e.loaderId === requestId) ?? [];
      if (!nav) return;
      const { docGen } = this;
      const first = this.mainFrameId ? null : await firstFrame(this.tabId);
      if (this.closed || frame !== (this.mainFrameId ?? first)) return;
      // The tab may have gone on meanwhile. (The warning itself can be there by now, too: it belongs to this one.)
      if (this.early.get(frame) !== nav || (this.begun && this.begun !== requestId)) return;
      if (this.docGen !== docGen && this.errorPage?.loaderId !== requestId) return;
      this.goesTo = nav.url;
    }
    leaveWarning(this, errorText, before);
  }

  /** Forget the isolated world (e.g. after a navigation was detected). */
  resetWorld() {
    this.worldCtx = null;
  }

  // ---- events ------------------------------------------------------------------------------

  handleEvent(method, p) {
    if (method === 'Page.frameNavigated' && !p.frame.parentId) {
      const known = this.passedOn === p.frame.loaderId; // Chrome does tell it, after refreshFrame has
      this.passedOn = null;
      if (known) return;
    }
    switch (method) {
      case 'Runtime.executionContextCreated': {
        const c = p.context;
        this.contexts.set(c.id, { uniqueId: c.uniqueId, name: c.name, origin: c.origin, isDefault: !!c.auxData?.isDefault, type: c.auxData?.type, frameId: c.auxData?.frameId });
        if (this.cleared && c.auxData?.isDefault) {
          this.cleared = false;
          if (c.auxData.frameId !== this.mainFrameId) this.activated().catch(() => {});
        }
        break;
      }
      case 'Runtime.executionContextDestroyed':
        this.contexts.delete(p.executionContextId);
        if (p.executionContextId === this.worldCtx) this.worldCtx = null;
        break;
      case 'Runtime.executionContextsCleared':
        this.contexts.clear();
        this.worldCtx = null;
        this.cleared = true;
        break;
      case 'Runtime.consoleAPICalled': {
        const entry = { t: p.timestamp, level: consoleLevel(p.type), source: this.sourceLabel(p.executionContextId), text: consoleText(p.type, p.args), where: location('', null, p.stackTrace) };
        this.addConsole(entry);
        // Messages replayed by Runtime.enable carry objects without previews: describe them.
        if (p.args?.some(needsPreview)) this.track(this.withPreviews(p.args).then((args) => { entry.text = capText(consoleText(p.type, args)); }));
        break;
      }
      case 'Runtime.exceptionThrown': {
        const d = p.exceptionDetails;
        if (this.hushed(p.timestamp)) {
          this.addConsole({ t: p.timestamp, level: 'error', source: this.sourceLabel(d.executionContextId), text: `Uncaught error ${LEFT_OUT}`, where: '' });
          break;
        }
        const entry = { t: p.timestamp, level: 'error', source: this.sourceLabel(d.executionContextId), text: exceptionToText(d), where: location(d.url, d.lineNumber, d.stackTrace) };
        this.addConsole(entry);
        if (needsPreview(d.exception)) this.track(this.withPreviews([d.exception]).then(([exception]) => { entry.text = capText(exceptionToText({ ...d, exception })); }));
        break;
      }
      case 'Log.entryAdded': {
        const e = p.entry;
        // (An error that nobody caught in a worker comes this way, too. The others are Chrome's own remarks, which
        // quote what a field was given, and addresses that could not be loaded.)
        if (this.hushed(e.timestamp)) {
          this.addConsole({ t: e.timestamp, level: consoleLevel(e.level), source: 'browser', text: `${e.source === 'worker' ? 'Uncaught error' : 'Message'} ${LEFT_OUT}`, where: '' });
          break;
        }
        this.addConsole({ t: e.timestamp, level: consoleLevel(e.level), source: 'browser', text: e.text ?? '', where: location(e.url, e.lineNumber, e.stackTrace) });
        break;
      }
      case 'Page.javascriptDialogOpening': {
        this.dialogs++;
        this.dialog = this.hushed() ? { type: p.type, message: '', url: '', defaultPrompt: '', since: Date.now(), quiet: true }
          : { type: p.type, message: p.message ?? '', url: p.url, defaultPrompt: p.defaultPrompt ?? '', since: Date.now() };
        if (this.dialog.quiet) hushDialog(this.tabId);
        const resolve = this.resolveDialog;
        this.newDialogSignal();
        resolve(this.dialog);
        break;
      }
      case 'Page.javascriptDialogClosed':
        this.dialogGone();
        if (this.dragLeft) this.freeMouse().catch(() => {}); // it had stopped the drag
        break;
      case 'Page.frameStartedNavigating':
        if (/sameDocument/i.test(p.navigationType)) break;
        if (!this.mainFrameId) this.early.set(p.frameId, { loaderId: p.loaderId, url: p.url });
        if (this.isMain(p.frameId)) this.begun = p.loaderId;
        break;
      case 'Inspector.targetCrashed':
        this.crashed = true;
        dialogOver(this.tabId); // (Chrome doesn't tell that it is closed then)
        // Chrome ends the drag of a page that crashes, but this session takes no mouse events any more.
        if (this.dragAt) { this.dragAt = null; this.deaf = true; }
        break;
      case 'Page.frameNavigated':
        if (!p.frame.parentId) {
          this.crashed = false;
          if (!this.dialog) dialogOver(this.tabId); // one of the page before
          this.dragAt = null; // that page has gone, and Chrome has ended the drag with it
          this.cleared = false;
          this.mainFrameId = p.frame.id;
          this.checked = this.byRequestId.get(p.frame.loaderId)?.checked ?? false;
          this.errorPage = errorPageOf(p.frame);
          this.docGen++;
          this.docSince = Date.now();
          this.addConsole({ t: Date.now(), level: 'info', source: 'cctether', text: `--- navigated to ${p.frame.url} ---`, where: '' });
        }
        break;
      case 'Network.requestWillBeSent':
        if (p.type === 'Document' && p.requestId === p.loaderId) {
          if (!this.mainFrameId) this.early.set(p.frameId, { loaderId: p.loaderId, url: p.request.url });
          if (this.isMain(p.frameId)) {
            this.begun = p.loaderId; // (Chrome before 132)
            this.goesTo = p.request.url;
          }
        }
        this.netRequest(p);
        break;
      case 'Network.responseReceived': this.netResponse(p); break;
      case 'Network.loadingFinished': this.netFinished(p); break;
      case 'Network.loadingFailed': this.netFailed(p); break;
      // These carry cookie values and credentials: redacted on arrival, kept only redacted, and
      // not handed to the generic listeners below (netinfo.js).
      case 'Network.requestWillBeSentExtraInfo':
        this.extra.addRequestInfo(p.requestId, { headers: redactHeaders(p.headers), cookies: cookieLists(p.associatedCookies) });
        return;
      case 'Network.responseReceivedExtraInfo':
        this.extra.addResponseInfo(p.requestId, {
          headers: redactHeaders(p.headers, { blocked: p.blockedCookies, exempted: p.exemptedCookies }),
          status: Number.isInteger(p.statusCode) ? p.statusCode : null,
        });
        return;
      case 'Network.webSocketWillSendHandshakeRequest': {
        const e = this.byRequestId.get(p.requestId);
        if (e && !e.wireRequest) {
          e.requestHeaders = redactHeaders(p.request?.headers);
          e.wsHandshake = true;
        }
        return;
      }
      case 'Network.signedExchangeReceived': {
        // DevTools matches these with its own rules; cctether doesn't try (SPEC §5.2). A prefetch
        // comes with an empty (or unknown) requestId and only the URL tells which request it is,
        // as in DevTools: give up on every running request to that URL rather than guess.
        if (p.requestId && this.extra.chains.has(p.requestId)) this.extra.abandon(p.requestId);
        else if (p.info?.outerResponse?.url) this.extra.abandonUrl(p.info.outerResponse.url);
        break;
      }
      case 'Network.requestServedFromCache': {
        const e = this.byRequestId.get(p.requestId);
        if (e) e.fromCache = true;
        break;
      }
      case 'Network.webSocketCreated':
        this.netAdd({ requestId: p.requestId, url: shortUrl(p.url), method: 'GET', type: 'websocket', requestHeaders: redactHeaders({}), wallTime: Date.now(), startTs: null });
        break;
      case 'Network.webSocketHandshakeResponseReceived': {
        const e = this.byRequestId.get(p.requestId);
        if (e) {
          e.status = p.response.status;
          e.statusText = p.response.statusText;
          e.responseHeaders = redactHeaders(p.response.headers);
          e.wireResponse = true;
          if (p.response.requestHeaders) {
            // The handshake as sent. Chrome gives no cookie list for it.
            e.requestHeaders = redactHeaders(p.response.requestHeaders);
            e.wireRequest = true;
          }
        }
        return;
      }
      // Without a status it never opened, and this is why. Once it was open it keeps its status.
      case 'Network.webSocketFrameError':
      case 'Network.webSocketClosed': {
        const e = this.byRequestId.get(p.requestId);
        if (!e) break;
        if (method === 'Network.webSocketClosed' || e.status == null) e.finished = true;
        if (e.status == null && !e.failed) {
          e.failed = true;
          e.errorText = p.errorMessage || 'closed before the connection was established';
        }
        break;
      }
      default:
        break;
    }
    for (const fn of [...this.listeners]) {
      try { fn(method, p); } catch (e) { console.error('cctether: event listener failed', e); }
    }
    if (method === 'Network.loadingFailed' && isCertError(p.errorText)) this.certFailed(p);
  }

  /**
   * All scripts' contexts are gone, and the first new one belongs to another frame than the main
   * one: a page that was ready in advance (refreshFrame), or one from the back/forward cache, which
   * can have a frame of its own, too, and of which Chrome tells a moment later.
   */
  async activated() {
    const { docGen } = this;
    await this.waitFor((m, p) => m === 'Page.frameNavigated' && !p.frame.parentId, 100);
    if (this.docGen === docGen) await this.refreshFrame();
  }

  /** Remember a background job that console_messages should wait for. */
  track(promise) {
    const job = promise.catch(() => {}).finally(() => this.pending.delete(job));
    this.pending.add(job);
  }

  /** Wait (briefly) for background jobs such as console previews. */
  async settled(ms = 2000) {
    if (!this.pending.size) return;
    await Promise.race([Promise.allSettled([...this.pending]), sleep(ms)]);
  }

  /** The same values, with a preview for the objects that came without one. */
  async withPreviews(args) {
    const out = [];
    for (const a of args) {
      if (!needsPreview(a)) { out.push(a); continue; }
      try {
        // getProperties does not run page code (getters are reported, not called).
        const r = await this.send('Runtime.getProperties', { objectId: a.objectId, ownProperties: true, generatePreview: true }, { timeoutMs: 2000 });
        out.push({ ...a, preview: propsToPreview(a, r.result ?? []) });
      } catch {
        out.push(a);
      }
    }
    return out;
  }

  sourceLabel(ctxId) {
    const c = this.contexts.get(ctxId);
    if (!c || c.isDefault) return c && c.frameId && this.mainFrameId && c.frameId !== this.mainFrameId ? 'page (iframe)' : 'page';
    if (c.origin?.startsWith('chrome-extension://')) return `extension ${c.name || c.origin.slice(19)}`;
    if (c.name === WORLD_NAME) return 'cctether';
    return c.name ? `script world ${c.name}` : 'page';
  }

  addConsole(entry) {
    entry.text = capText(entry.text);
    this.console.push(entry);
    if (this.console.length > CONSOLE_MAX) this.consoleDropped += this.console.splice(0, this.console.length - CONSOLE_MAX).length;
  }

  netAdd(e) {
    const entry = {
      id: this.nextNetId++, status: null, statusText: '', mimeType: '', responseHeaders: null,
      finished: false, failed: false, errorText: '', fromCache: false, size: null, endTs: null,
      postData: null, hasPostData: false, remote: '', protocol: '', ...e,
    };
    this.network.push(entry);
    this.byRequestId.set(entry.requestId, entry);
    if (this.network.length > NETWORK_MAX) {
      const old = this.network.shift();
      this.networkDropped++;
      if (this.byRequestId.get(old.requestId) === old) this.byRequestId.delete(old.requestId);
      this.extra.forget(old.requestId, old);
    }
    return entry;
  }

  netRequest(p) {
    const prev = this.byRequestId.get(p.requestId);
    // The same request again without a redirect (also after a clear): DevTools ignores these too.
    if (!p.redirectResponse && (prev || this.extra.running(p.requestId))) return;
    if (prev) {
      applyResponse(prev, p.redirectResponse);
      prev.finished = true;
      prev.endTs = p.timestamp;
      prev.redirectedTo = shortUrl(p.request.url);
    }
    const pd = p.request.postData;
    const entry = this.netAdd({
      requestId: p.requestId,
      url: shortUrl(p.request.url),
      method: p.request.method,
      type: netType(p.type),
      requestHeaders: redactHeaders(p.request.headers),
      postData: pd ? ownCopy(pd.slice(0, POST_DATA_KEEP)) : null,
      postDataLength: pd ? pd.length : 0,
      hasPostData: !!p.request.hasPostData,
      wallTime: p.wallTime ? p.wallTime * 1000 : Date.now(),
      startTs: p.timestamp,
      frameId: p.frameId,
      loaderId: p.loaderId,
      // A worker's own script: what comes after this event goes to the worker, not to the page.
      worker: p.type === 'Script' && !p.loaderId && p.documentURL === p.request.url,
    });
    this.extra.request(p.requestId, entry, p.redirectResponse ? { hasExtraInfo: p.redirectHasExtraInfo } : null);
    // All but the headers and the status on the wire: take those when they come (applyResponseInfo).
    if (entry.worker) this.extra.ended(p.requestId);
  }

  netResponse(p) {
    const e = this.byRequestId.get(p.requestId);
    if (e) {
      applyResponse(e, p.response);
      if (p.type) e.type = netType(p.type);
    }
    // Also after a clear: the request's later infos must still line up.
    this.extra.response(p.requestId, p.hasExtraInfo);
  }

  netFinished(p) {
    this.extra.ended(p.requestId);
    const e = this.byRequestId.get(p.requestId);
    if (!e) return;
    e.finished = true;
    e.endTs = p.timestamp;
    e.size = p.encodedDataLength;
  }

  netFailed(p) {
    this.extra.ended(p.requestId);
    const e = this.byRequestId.get(p.requestId);
    if (!e) return;
    e.finished = true;
    e.endTs = p.timestamp;
    if (p.type) e.type = netType(p.type);
    // An answer without a body has come in full with its headers. That Chrome then gives up on the
    // rest, unless the page reads the nothing that comes, is no failure: most pages send a DELETE
    // and look at its status only.
    if (p.canceled && e.bodiless) return;
    e.failed = true;
    e.errorText = p.blockedReason ? `${p.errorText} (blocked: ${p.blockedReason})` : (p.canceled ? `${p.errorText} (canceled)` : p.errorText);
  }

  dispose(reason) {
    if (this.closed) return;
    this.closed = true;
    this.endReason = reason;
    clearTimeout(this.idleTimer);
    for (const fn of [...this.listeners]) {
      try { fn('cctether.detached', {}); } catch { /* ignore */ }
    }
    this.listeners.clear();
  }
}

/** Statuses that never come with a body. */
const NO_BODY = new Set([204, 205, 304]);

function applyResponse(e, r) {
  e.status = r.status;
  e.bodiless = e.method === 'HEAD' || NO_BODY.has(r.status)
    || Object.entries(r.headers ?? {}).some(([k, v]) => k.toLowerCase() === 'content-length' && String(v).trim() === '0');
  e.statusText = r.statusText ?? '';
  e.mimeType = r.mimeType ?? '';
  // https://developers.cloudflare.com/cloudflare-challenges/challenge-types/challenge-pages/detect-response/
  e.checked = Object.entries(r.headers ?? {}).some(([k, v]) => k.toLowerCase() === 'cf-mitigated' && v === 'challenge');
  // The headers actually received (applyResponseInfo) are better; keep them if they came first.
  if (!e.wireResponse) e.responseHeaders = redactHeaders(r.headers);
  e.fromCache ||= !!(r.fromDiskCache || r.fromPrefetchCache || r.fromServiceWorker);
  if (r.fromServiceWorker) e.fromServiceWorker = true;
  e.remote = r.remoteIPAddress ? `${r.remoteIPAddress}${r.remotePort ? `:${r.remotePort}` : ''}` : '';
  e.protocol = r.protocol ?? '';
}

/** Network.requestWillBeSentExtraInfo, matched to its hop: the headers actually sent and the cookies. */
function applyRequestInfo(e, info) {
  e.requestHeaders = info.headers;
  e.wireRequest = true;
  e.cookies = info.cookies;
}

/** Network.responseReceivedExtraInfo, matched to its hop: the headers actually received. */
function applyResponseInfo(e, info) {
  e.responseHeaders = info.headers;
  e.wireResponse = true;
  if (info.status != null) e.wireStatus = info.status;
  if (e.worker) e.status = info.status;
}

// ---- attach / detach -------------------------------------------------------------------------

/** What a frame says of a page that failed, if it shows Chrome's own page about that (TabSession.errorPage). */
const errorPageOf = (frame) => (frame.unreachableUrl ? { url: frame.unreachableUrl, loaderId: frame.loaderId } : null);

/** Errors after which Chrome shows its warning about a site's certificate. */
export const isCertError = (error) => /^net::ERR_CERT(IFICATE)?_/.test(error ?? '');

/**
 * Chrome says no to an extension because of what the tab shows right now, although its address is an
 * ordinary one. denied: 'warning' (a page of Chrome's own), or 'frame' (another extension's, in the page).
 */
function deniedError(tabId, msg) {
  const warning = /^Cannot attach to this target/i.test(msg);
  if (!warning && !/chrome-extension:\/\/ URL of different extension/i.test(msg)) return null;
  const e = new ToolError('restricted_url', warning
    ? say`Chrome shows a page of its own in tab ${tabId}, most likely a warning (about the site's certificate, for one), and no extension can see or use that. Ask the user to look at the tab, or open another address in it (navigate with \`url\`).`
    : say`Another extension of the user's has put a frame of its own into the page in tab ${tabId}, and while it is there, Chrome lets no other extension control that page. Use another page (navigate with \`url\`, or open_tab), or ask the user.`);
  e.denied = warning ? 'warning' : 'frame';
  return e;
}

async function attachErrorFor(tabId, msg) {
  const denied = deniedError(tabId, msg);
  if (denied) return denied;
  if (/No tab with/i.test(msg)) return new ToolError('no_tab', say`Tab ${tabId} no longer exists. Call list_tabs.`);
  if (/already attached/i.test(msg)) {
    return new ToolError('debugger_busy', say`Another debugger is attached to tab ${tabId} (DevTools or another extension), so cctether can't control it. Ask the user to close DevTools on that tab or turn off the other debugging extension, then try again.`);
  }
  if (/Cannot access|chrome:\/\/|chrome-extension:\/\//i.test(msg)) {
    let url = '';
    try { const t = await chrome.tabs.get(tabId); url = t.pendingUrl || t.url; } catch { /* gone */ }
    return new ToolError('restricted_url', say`${restrictedMessage(url)} Navigate tab ${tabId} to a web page first, or use open_tab.`);
  }
  return new ToolError('internal', say`Could not attach the debugger to tab ${tabId}: ${msg}`);
}

/** The id of the frame that a tab began with. Chrome itself knows it, also while the page doesn't answer. */
const firstFrame = async (tabId) => (await chrome.debugger.getTargets().catch(() => [])).find((t) => t.tabId === tabId && t.type === 'page')?.id ?? null;

async function attach(tabId) {
  const target = { tabId };
  const began = epoch;
  const since = returnsSoFar();
  // Every tab was let go of meanwhile (a pause), or the user took this one away for a moment.
  const taken = () => epoch !== began || cameBackSince(tabId, since);
  const takenError = () => detachedError(tabId, epoch !== began ? undefined : 'left_group');
  const notShared = () => new ToolError('not_shared', say`Tab ${tabId} is no longer shared with cctether: it left the "cctether" tab group. Ask the user to share it again, or use open_tab.`);
  /** Once this has waited, what the caller knew of the tab is old. (If it is closed, Chrome says so.) */
  const look = async () => {
    const { tab, shared } = await sharedNow(tabId, () => { if (taken()) throw takenError(); });
    if (taken()) throw takenError();
    if (tab && shared === false) throw notShared();
    if (shared === null) throw new ToolError('busy', say`Tab groups kept changing while cctether checked whether tab ${tabId} is still shared. Try again in a moment.`);
  };
  const wait = releasing.has(tabId) || kept.has(tabId);
  await releasing.get(tabId);
  // Of the session before, on a page where Chrome didn't let go of it.
  if (kept.has(tabId)) await release(tabId);
  if (wait) await look();
  try {
    await chrome.debugger.attach(target, PROTOCOL);
  } catch (e) {
    let msg = chromeErrorText(e);
    if (/already attached/i.test(msg)) {
      // Possibly our own attachment, left over from an earlier service-worker instance.
      try {
        await chrome.debugger.detach(target);
        await look();
        await chrome.debugger.attach(target, PROTOCOL);
        msg = null;
      } catch (e2) {
        if (e2 instanceof ToolError || e2.detached) throw e2;
        msg = /not attached/i.test(chromeErrorText(e2)) ? msg : chromeErrorText(e2);
      }
    }
    if (msg) throw await attachErrorFor(tabId, msg);
  }
  // Let go of it too, before anything is sent to it.
  if (taken()) {
    await release(tabId);
    throw takenError();
  }
  notKept(tabId);
  const s = new TabSession(tabId, since);
  sessions.set(tabId, s);
  notifyCount();
  // The caller checked that the tab is shared, but it may have left the group since, and the
  // scope listeners below only watch tabs that have a session. Now it has one: check again.
  let now = null;
  try { now = await chrome.tabs.get(tabId); } catch { /* closed */ }
  if (!(await isShared(now))) {
    await detach(tabId, now ? 'left_group' : 'tab_closed');
    if (s.endReason !== 'left_group') throw detachedError(tabId, s.endReason);
    throw notShared();
  }
  // Console buffer starts empty; Runtime.enable replays messages logged before we attached.
  const steps = [
    s.send('Page.enable', {}, { timeoutMs: ENABLE_TIMEOUT_MS }),
    s.refreshFrame(),
    s.send('Runtime.enable', {}, { timeoutMs: ENABLE_TIMEOUT_MS }),
    s.send('Log.enable', {}, { timeoutMs: ENABLE_TIMEOUT_MS }),
    s.send('Network.enable', { maxTotalBufferSize: 20_000_000, maxResourceBufferSize: 5_000_000, maxPostDataSize: 65536 }, { timeoutMs: ENABLE_TIMEOUT_MS }),
    s.send('Emulation.setFocusEmulationEnabled', { enabled: true }, { timeoutMs: ENABLE_TIMEOUT_MS }),
  ];
  const cut = cutDrags.get(tabId);
  if (cut) {
    steps.push(s.send(...dragCancel(cut), { timeoutMs: ENABLE_TIMEOUT_MS })
      .then(() => { if (cutDrags.get(tabId) === cut) cutDrags.delete(tabId); }));
  }
  awaitDialogOver(s);
  // If a dialog is already open, page-side enables hang until it closes: don't wait for them.
  await Promise.race([Promise.allSettled(steps), s.dialogSignal]);
  if (!s.mainFrameId && !s.closed) {
    // The debugger's target has the id of the frame that the tab began with. (Only a page that Chrome had
    // prepared in advance brings a frame of its own, and then no frame has that id any more.)
    s.likelyFrame = await firstFrame(tabId);
  }
  if (s.closed) throw Object.assign(detachedError(tabId, s.endReason), s.warned && { was: s }); // (who asked can still say what it was)
  s.ready = true;
  s.touch();
  return s;
}

/**
 * Ensure the debugger is attached to the tab and return its session. Never for a call the user
 * has paused (ctx.paused) or taken the tab from (ctx.since), also when a newer call has attached
 * again since. input: the call is going to use the mouse or the keyboard, so a drag that was cut
 * short must have ended (TabSession.freeMouse); that waits for calls still running, but not for long.
 */
export async function session(tabId, { paused = () => false, since = Infinity, input = false } = {}) {
  const patience = Date.now() + DRAG_LEFT_MS;
  for (;;) {
    if (paused()) throw pausedError();
    if (cameBackSince(tabId, since)) throw detachedError(tabId, 'left_group');
    const existing = sessions.get(tabId);
    // A session still being set up (its scope check not done yet) is not handed out: wait for it.
    if (existing && !existing.closed && existing.ready) {
      if (existing.dragLeft || existing.freeing) await existing.freeMouse();
      if (existing.closed) continue;
      existing.touch();
      if (!input || !existing.dragLeft) return existing;
      if (Date.now() > patience) throw new ToolError('busy', say`Not done: a drag that stopped half way still holds the mouse in tab ${tabId}, and it can only be ended when the other calls running on this tab are over. Try again in a moment.`);
      await sleep(50);
      continue;
    }
    const running = attaching.get(tabId);
    if (!running) break;
    if (running.epoch === epoch && !cameBackSince(tabId, running.since)) return running.p;
    // Begun before the tab was let go of, so it will fail: attach anew once it has.
    await running.p.catch(() => {});
  }
  const mine = { epoch, since: returnsSoFar(), p: attach(tabId).finally(() => {
    attaching.delete(tabId);
    if (stirred.delete(tabId) && kept.has(tabId)) releaseAgain(tabId); // (it came to nothing)
  }) };
  attaching.set(tabId, mine);
  return mine.p;
}

/** session(), for a call that needs just that one: it counts as using it from the start (enter; the caller must leave). */
export async function enterSession(tabId, opts) {
  for (;;) {
    const s = await session(tabId, opts);
    if (s.freed) continue; // only just (freeMouse)
    s.enter();
    return s;
  }
}

/** The session for a tab if the debugger is attached, without attaching. */
export function existingSession(tabId) {
  const s = sessions.get(tabId);
  return s && !s.closed ? s : null;
}

/**
 * Forget a tab's session. Both ways a session ends come through here: cctether detaching
 * (detach) and Chrome reporting that the debugger was detached (onDetach, tab closed). A session
 * is in the map only once, so its emulations are recorded as lost exactly once.
 * reason: the session's endReason. Returns false if there was no session.
 */
function dropSession(tabId, reason) {
  const s = sessions.get(tabId);
  if (!s) return false;
  sessions.delete(tabId);
  if (s.dragAt) cutDrags.set(tabId, s.dragAt);
  if (s.picture || s.unsettled) unsettled.add(tabId);
  const parts = s.closed ? null : sessionEmulation(s);
  if (parts) {
    // By part: what this session had replaces that part; a part it didn't have stays pending.
    lostEmulations.set(tabId, { ...lostEmulations.get(tabId), ...parts });
    saveEmulations();
  }
  s.dispose(reason);
  notifyCount();
  return true;
}

/** Does what the page saw of a drag (dragResult) say that no HTML drag goes on? at: where it began. */
export const dragOver = (seen, at) => !!seen && !at.foreign && (!seen.start || seen.ended);

/**
 * End the drag that letting go of a tab has cut short. This is the one thing still sent to a tab
 * after a pause, or after the user took it away: else their own mouse would be dead in that page.
 * (While a dialog is open there is no answer, but it takes effect as soon as that is closed.)
 */
async function endCutDrag(tabId) {
  const cut = cutDrags.get(tabId);
  if (!cut) return; // the tab has been closed
  const target = { tabId };
  try {
    await chrome.debugger.attach(target, PROTOCOL);
  } catch { return; } // gone, or somebody else's now
  const sent = chrome.debugger.sendCommand(target, ...dragCancel(cut)).then(() => true, () => false);
  if (await Promise.race([sent, sleep(DRAG_REST_MS)]) && cutDrags.get(tabId) === cut) cutDrags.delete(tabId);
  await release(tabId);
}

/**
 * Tell Chrome to let go of a tab. If it won't yet, that is noted (kept), and it is told once more in a
 * moment, unless this was that time (last). Resolves to whether it has let go.
 */
async function release(tabId, last = false) {
  let msg = null;
  try { await chrome.debugger.detach({ tabId }); } catch (e) { msg = chromeErrorText(e); }
  const refused = msg !== null && !/not attached|No tab with/i.test(msg);
  notKept(tabId);
  if (refused) kept.set(tabId, last ? null : setTimeout(releaseAgain, KEPT_AGAIN_MS, tabId, true));
  return !refused;
}

/**
 * Something has happened in a tab that may still be attached although no session is for it (or, last:
 * nothing has, for a while): tell Chrome again. What has happened is not looked at. While somebody is
 * telling it, or attaches (attach tells it, too), it is only noted, for when that is over.
 */
function releaseAgain(tabId, last = false) {
  if (sessions.has(tabId)) return;
  if (attaching.has(tabId) || releasing.has(tabId)) { stirred.add(tabId); return; }
  holdOff(tabId, (async () => {
    stirred.delete(tabId);
    let free = await release(tabId, last);
    while (!free && stirred.delete(tabId)) free = await release(tabId);
  })());
}

/** Nobody attaches to the tab before `gone` is over. */
async function holdOff(tabId, gone) {
  releasing.set(tabId, gone);
  await gone;
  if (releasing.get(tabId) !== gone) return;
  releasing.delete(tabId);
  if (stirred.delete(tabId) && kept.has(tabId)) releaseAgain(tabId);
}

/**
 * The page the tab goes to has failed because of its certificate, and in a moment Chrome shows a warning
 * of its own instead. There a session is of no use, and Chrome wouldn't even let go of the tab: not when the
 * user pauses either, or takes the tab back, and goes on to a page that is none of cctether's business. So
 * this ends the session now, while that still works. before: comingsOf when it failed.
 */
function leaveWarning(s, error, before) {
  const { tabId } = s;
  s.warned = { url: s.goesTo, error };
  if (!dropSession(tabId, 'chrome')) return;
  holdOff(tabId, (async () => {
    await release(tabId);
    // Who attached now would be there when the warning comes.
    for (const end = Date.now() + WARNING_MS; comingsOf(tabId) === before && Date.now() < end;) await sleep(20);
  })());
}

/**
 * End a tab's session, at once, and detach. While Chrome takes a picture of a part of a page, the
 * tab has another size, and a detach would leave it at that: so that waits until Chrome is done
 * with it, but not for long. endDrag: also end a drag that this cuts short (endCutDrag).
 */
export async function detach(tabId, reason, { endDrag = true } = {}) {
  const s = sessions.get(tabId);
  if (!dropSession(tabId, reason)) return;
  const gone = (async () => {
    if (s.dragAt && endDrag && !s.dialog) await Promise.race([s.mouseRest, sleep(DRAG_REST_MS)]); // what is on its way may begin the HTML drag
    if (s.picture) await Promise.race([s.picture, sleep(PICTURE_REST_MS)]);
    if (await release(tabId) && s.dragAt && endDrag) await endCutDrag(tabId);
  })();
  await holdOff(tabId, gone);
}

/**
 * Detach from every tab (pause / disconnect). All sessions are closed before anything is awaited:
 * from this very tick on they send nothing more. An attach on its way lets go again by itself.
 * how: see detach.
 */
export async function detachAll(reason, how) {
  epoch++;
  const released = [...sessions.keys()].map((id) => detach(id, reason, how));
  await Promise.allSettled([...released, ...[...attaching.values()].map((a) => a.p)]);
}

/**
 * Let go of tabs that an earlier instance of this service worker left attached (it crashed): Chrome
 * keeps them attached, with its bar, and nothing else would ever release them. Detaching from a
 * tab only somebody else is attached to just fails.
 */
export async function releaseLeftovers() {
  const targets = await chrome.debugger.getTargets();
  await Promise.allSettled(targets
    .filter((t) => t.attached && t.tabId !== undefined && !sessions.has(t.tabId) && !attaching.has(t.tabId) && !releasing.has(t.tabId))
    .map((t) => { releaseAgain(t.tabId); return releasing.get(t.tabId); }));
}

/** What the calls of a lane do (inTurn). */
const LANES = { input: say`clicks, typing, scrolling or long screenshots`, shot: say`screenshots or viewport changes` };

/**
 * Take turns: calls of one lane on one tab run one after another, in the order they came ('input':
 * two callers can't move the focus or the mouse under each other's hands; 'shot': whatever makes
 * Chrome change the tab's size, see tools/page.js takePicture()). A call whose turn does not come
 * before `deadline` leaves the queue without having run.
 */
export async function inTurn(s, lane, deadline, fn) {
  const ahead = s.lanes.get(lane);
  let done;
  const mine = new Promise((r) => { done = r; });
  // Whoever comes next waits for everybody ahead of this call too, as this call may give up.
  const last = (ahead ?? Promise.resolve()).then(() => mine).then(() => { if (s.lanes.get(lane) === last) s.lanes.delete(lane); });
  s.lanes.set(lane, last);
  try {
    if (ahead) {
      let timer;
      let off;
      const turn = !s.closed && !s.dialog && await Promise.race([
        ahead.then(() => true),
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
          off = s.on((m) => { if (m === 'cctether.detached' || m === 'Page.javascriptDialogOpening') resolve(false); });
        }),
      ]).finally(() => { clearTimeout(timer); off(); });
      if (s.closed) throw detachedError(s.tabId, s.endReason);
      if (s.dialog) throw dialogError(s.tabId, s.dialog);
      if (!turn || Date.now() >= deadline) {
        throw new ToolError('busy', say`Not done: earlier ${LANES[lane]} on tab ${s.tabId} took so long that this call's turn did not come in time. Try again.`);
      }
    }
    return await fn();
  } finally {
    // What Chrome is still busy with counts too, also if the call has ended before that.
    (lane === 'shot' ? s.pictureRest : s.inputRest).then(done);
  }
}

// ---- emulation records ---------------------------------------------------------------------------
//
// The truth is in memory: the `viewport` / `colorScheme` of every live session, and
// lostEmulations. The stored object is only ever derived from it (saveEmulations), after the
// one-time load, so no async flow can remove or restore another flow's entry by tab id.

/** A session's emulations as a record, or null if it has none. */
function sessionEmulation(s) {
  const e = {};
  if (s.viewport) e.viewport = { width: s.viewport.width, height: s.viewport.height };
  if (s.colorScheme) e.scheme = s.colorScheme;
  return e.viewport || e.scheme ? e : null;
}

/** A clean copy of a stored record, or null if nothing in it is valid. */
function parseEmulation(v) {
  const e = {};
  const vp = v?.viewport;
  if (Number.isInteger(vp?.width) && Number.isInteger(vp?.height)) e.viewport = { width: vp.width, height: vp.height };
  if (v?.scheme === 'dark' || v?.scheme === 'light') e.scheme = v.scheme;
  return e.viewport || e.scheme ? e : null;
}

/** Resolves once the records left by an earlier service-worker instance are loaded. */
export function emulationsReady() {
  emulationsLoaded ??= loadEmulations();
  return emulationsLoaded;
}

async function loadEmulations() {
  let found = null;
  try { found = (await chrome.storage.session.get(EMULATIONS_KEY))?.[EMULATIONS_KEY]; } catch { /* nothing stored */ }
  if (!found || typeof found !== 'object') return;
  for (const [key, v] of Object.entries(found)) {
    const tabId = Number(key);
    const e = parseEmulation(v);
    if (!Number.isInteger(tabId) || !e) continue;
    try { await chrome.tabs.get(tabId); } catch { continue; } // closed while no worker was running
    // Set by an earlier worker instance, so it has ended: Chrome drops emulations with the
    // debugger session, and attach() replaces a session the old instance left attached. A part
    // already pending in this instance is newer: keep it.
    lostEmulations.set(tabId, { ...e, ...lostEmulations.get(tabId) });
  }
  saveEmulations(); // without the tabs that are gone
}

/**
 * Write the stored object, built from the in-memory state when the write happens (after the
 * load). Per tab and part, a live session's value wins over a pending lost one.
 * Fire-and-forget, like setCurrentTab: everything works without storage, just not across a
 * worker restart.
 */
export function saveEmulations() {
  emulationsReady().then(() => {
    const out = {};
    for (const [tabId, e] of lostEmulations) out[tabId] = parseEmulation(e);
    for (const [tabId, s] of sessions) {
      const live = s.closed ? null : sessionEmulation(s);
      if (live) out[tabId] = { ...out[tabId], ...live };
    }
    return chrome.storage.session.set({ [EMULATIONS_KEY]: out });
  }).catch(() => {});
}

/** The emulations that ended with the tab's last debugger session, if any; forgets them (reported once). */
export async function takeLostEmulation(tabId) {
  await emulationsReady();
  const e = lostEmulations.get(tabId) ?? null;
  if (e) {
    lostEmulations.delete(tabId);
    saveEmulations();
  }
  return e;
}

/**
 * Forget one part of a lost record without reporting it, because its tool set or undid it since:
 * part 'viewport' (resize_viewport) or 'scheme' (set_color_scheme). The other part stays pending.
 */
export function clearLostEmulation(tabId, part) {
  const e = lostEmulations.get(tabId);
  if (e) {
    const rest = { ...e };
    delete rest[part];
    if (rest.viewport || rest.scheme) lostEmulations.set(tabId, rest);
    else lostEmulations.delete(tabId);
  }
  saveEmulations();
}

/** Lost records not reported yet, { [tabId]: Emulation } (for tests, through the self.cctether hook). */
export async function pendingEmulations() {
  await emulationsReady();
  return Object.fromEntries(lostEmulations);
}

// ---- global listeners (registered at module load) ---------------------------------------------

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.sessionId || source.tabId === undefined) return; // child targets are not used
  const s = sessions.get(source.tabId);
  // (Also a link with target=_blank or a middle click. The tab for it comes a moment later.)
  if (method === 'Page.windowOpen' || (method === 'Page.frameRequestedNavigation' && /^new(?:Tab|Window)$/.test(params?.disposition))) {
    opensWindow(source.tabId);
    opensHushed(source.tabId);
  }
  if (s && !s.closed) s.handleEvent(method, params ?? {});
  else releaseAgain(source.tabId);
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  notKept(source.tabId);
  // (A closed tab: onRemoved came first. "Cancel" in Chrome's bar pauses cctether, below.)
  dropSession(source.tabId, reason === 'canceled_by_user' ? 'paused' : 'chrome');
  if (reason === 'canceled_by_user' && Date.now() - lastCancelNotice > 1000) {
    lastCancelNotice = Date.now();
    try { hooks.onUserCanceled?.(); } catch (e) { console.error(e); }
  }
});

chrome.tabs.onCreated.addListener((tab) => {
  if (Date.now() < opening.until && !hushes.has(tab.id)) hushes.set(tab.id, newHush(opening.spans));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  comings.delete(tabId);
  dropSession(tabId, 'tab_closed');
  cutDrags.delete(tabId);
  unsettled.delete(tabId);
  dialogOver(tabId); // (a tab that was opened from there can still go by it)
  hushes.delete(tabId);
  notKept(tabId);
  // Also when onDetach already ended the session (and recorded its emulations): a closed tab
  // never leaves an entry behind. After the load, which could otherwise bring it back.
  emulationsReady().then(() => {
    lostEmulations.delete(tabId);
    saveEmulations();
  });
});

emulationsReady();

// A tab that leaves the cctether group (or whose group is renamed) is no longer Claude's. Until
// its check is done, `s.scopeCheck` is pending, and nothing is sent to the tab (TabSession.send).
function recheckScope(tabIds) {
  for (const id of tabIds) {
    const s = sessions.get(id);
    if (!s) continue;
    const run = (async () => {
      const tab = await chrome.tabs.get(id).catch(() => null);
      const shared = tab && await isShared(tab);
      if (sessions.get(id) !== s) return; // ended meanwhile: this says nothing about a newer one
      if (!tab) dropSession(id, 'tab_closed');
      else if (!shared) detach(id, 'left_group'); // (the session ends at once: nothing waits for the rest)
    })();
    const p = Promise.all([s.scopeCheck, run]).catch(() => {}).finally(() => { if (s.scopeCheck === p) s.scopeCheck = null; });
    s.scopeCheck = p;
    s.scopeGen++;
  }
}
/**
 * How often each tab has come to another document (or address), by its id, and when it last did:
 * what cctether has to go by where the debugger tells nothing. (Chrome says "loading" then, also
 * for the same address, but not when a navigation leads nowhere.)
 */
const comings = new Map();
export const comingsOf = (tabId) => comings.get(tabId)?.n ?? 0;
export const cameToPageAt = (tabId) => comings.get(tabId)?.at ?? 0;
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading') comings.set(tabId, { n: comingsOf(tabId) + 1, at: Date.now() });
  if ('groupId' in info && sessions.has(tabId)) recheckScope([tabId]);
  if (kept.has(tabId) || releasing.has(tabId) || attaching.has(tabId)) releaseAgain(tabId);
});
// Taken out and put back, perhaps before the check could see it: the session is over all the same,
// with whatever is under way in it or still waits to be sent. The next call starts a new one.
onTabReturned((tabId) => detach(tabId, 'left_group'));
chrome.tabs.onAttached.addListener((tabId) => { if (sessions.has(tabId)) recheckScope([tabId]); });
chrome.tabGroups.onUpdated.addListener(() => { if (sessions.size) recheckScope([...sessions.keys()]); });
chrome.tabGroups.onRemoved.addListener(() => { if (sessions.size) recheckScope([...sessions.keys()]); });

