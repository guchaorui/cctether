// Tool implementations. Names and arguments match server/src/tools.js (a test checks the names).
//
// runTool(name, args) → { content: [{type:'text', text} | {type:'image', data, mimeType}], tab? }
// Expected failures throw ToolError(code, message) with these codes:
//   no_tab, not_shared, restricted_url, dialog_open, debugger_busy, no_element, stale_ref,
//   ambiguous, stale_screenshot, timeout, js_error, navigated, bad_args, not_found,
//   emulation_changed, busy, not_own_mute, careful, old_page, not_saved, paused, internal
// (A pause before the call starts, and "not connected", are handled by the caller.) When the failing call had resolved
// a tab, the error carries it as `error.tab` ({ id, title, url }).
// evaluate with `save` gives { content, value } (value: the text the script gave). For a quiet call (../said.js)
// `quiet: true` is in the result, or on the error: nothing about the page is to be noted anywhere then.

import { ToolError, sayMore, pausedError, tooLateError } from './errors.js';
import { A, int, num, bool, str, oneOf, strOrStrings, listOf, pattern, obj, checkArgs } from './args.js';
import {
  resolveTab, currentTab, setCurrentTab, chooses, isRestrictedUrl, restrictedMessage, returnsSoFar, cameBackSince, scopeEventCount,
} from '../tabs.js';
import { session, inTurn, dialogError, detachedError, takeLostEmulation, underWay, crashedError, existingSession, detach, hush } from '../debugger.js';
import { listTabs, openTab, closeTab, muteTab, listExtensions, reloadExtension, noPage, tabSummary } from './browser.js';
import {
  navigate, readPage, find, screenshot, resizeViewport, setColorScheme, evaluate, waitFor,
} from './page.js';
import { checkRow, click, hover, drag, type, pressKey, scroll, selectOption } from './input.js';
import { consoleMessages, networkRequests, handleDialog } from './logs.js';
import { uploadFile, uploadFiles } from './upload.js';
import { say, own, at, isQuiet } from '../said.js';
import { carefulMode, checkShow, Exit, refuseCareful, refuseMarker, SHOW_MAX } from './careful.js';
import { carefulKnown } from '../careful.js';

export { ToolError };

/** The service's usual wait for an answer (DEFAULT_TIMEOUT_MS in server/src/tools.js). */
const DEFAULT_WAIT_MS = 30000;

const pointer = { ref: A.ref, selector: A.selector, text: A.text, x: A.x, y: A.y, screenshot: A.screenshot, tab: A.tab };

/** How click / hover / scroll may name their target: an element or a point, not both. */
function checkPointer(a) {
  const bad = (m) => { throw new ToolError('bad_args', m); };
  if (a.ref != null && (a.selector != null || a.text != null)) bad(say`Pass \`ref\` alone, or \`selector\` and/or \`text\`, not both kinds.`);
  const el = a.ref != null || a.selector != null || a.text != null;
  const pt = a.x != null || a.y != null || a.screenshot != null;
  checkRow(a);
  if (el && pt) bad(say`Pass either an element (\`ref\`, \`selector\`, \`text\`) or a point (\`x\` and \`y\`), not both.`);
  if (pt && (a.x == null || a.y == null)) bad(a.screenshot != null ? say`Pass \`x\` and \`y\` (a point on the screenshot) with \`screenshot\`.` : say`Pass both \`x\` and \`y\`.`);
}

const dragEnd = { ref: A.ref, selector: A.selector, text: A.text, x: A.x, y: A.y };

/** read_page: where to start is said in one way, and links are for the text. */
function checkRead(a) {
  if (a.links && (a.mode ?? 'text') !== 'text') throw new ToolError('bad_args', say`\`links\` is for mode "text".`);
  if (a.from_text == null) return;
  if (!a.from_text.trim()) throw new ToolError('bad_args', say`\`from_text\` is only white space.`);
  if (a.offset != null) throw new ToolError('bad_args', say`Pass \`from_text\` or \`offset\`, not both: \`from_text\` finds where to start; to go on from there, pass only the \`offset\` it gave.`);
}

/** drag's two ends: each an element or a point; `to` may also be an offset (dx, dy) from `from`. */
function checkDrag(a) {
  const bad = (m) => { throw new ToolError('bad_args', m); };
  for (const [k, o] of [['from', a.from], ['to', a.to]]) {
    if (o.ref != null && (o.selector != null || o.text != null)) bad(say`In \`${k}\`, pass \`ref\` alone, or \`selector\` and/or \`text\`, not both kinds.`);
    const kinds = [o.ref != null || o.selector != null || o.text != null, o.x != null || o.y != null, o.dx != null || o.dy != null].filter(Boolean).length;
    if (kinds > 1) bad(say`In \`${k}\`, pass one of: an element (\`ref\`, \`selector\`, \`text\`), a point (\`x\` and \`y\`)${k === 'to' ? say`, or an offset (\`dx\` and \`dy\`)` : ''}.`);
    if (!kinds) bad(say`\`${k}\` is empty: pass an element (\`ref\`, \`selector\`, \`text\`) or a point (\`x\` and \`y\`)${k === 'to' ? say`, or an offset (\`dx\` and \`dy\`)` : ''}.`);
    if ((o.x != null) !== (o.y != null)) bad(say`In \`${k}\`, pass both \`x\` and \`y\`.`);
    if ((o.dx != null) !== (o.dy != null)) bad(say`In \`to\`, pass both \`dx\` and \`dy\` (0 is fine).`);
  }
  if (a.screenshot != null && a.from.x == null && a.to.x == null) bad(say`\`screenshot\` is for points (\`x\`, \`y\`) in \`from\` or \`to\`; neither has one.`);
}

/**
 * kind: 'browser' = run(args, ctx); 'page' = resolve tab, attach debugger, run({ tab, s, ...ctx }, args).
 *   ctx (made in runTool): { paused, live, cancelled, sessionId, startedAt, deadline, order, name,
 *   touch }. touch(id) says that the call is about this tab, so that its answer is filtered if the tab
 *   is in careful mode; a page tool's own tab is known.
 * looks: the tool only looks at the page: true, or a function of the arguments. Everything else
 *   acts: it needs a tab the session has used or names, and repeating it blindly may do harm.
 * waitMs(args): how long the service waits for the answer, where that isn't DEFAULT_WAIT_MS
 *   (toolTimeoutMs in server/src/tools.js; a test compares them).
 * restrictedOk: the tool works even if the tab shows a restricted page (s is null then).
 * dialogOk: the tool may run while a JS dialog is open.
 * ownsEmulation: the tool manages an emulation itself (resize_viewport, set_color_scheme), so it
 *   neither shows nor consumes the "emulation ended" note (see runPageTool). It sets a state, so
 *   doing it twice is the same as once.
 * check(args): argument combinations to refuse before any tab is touched.
 * lane: calls of this lane on one tab run one after another (debugger.js inTurn).
 * records: it tells what cctether has recorded, also of a page that has crashed.
 * reads: it may act, but what it answers is from the page: nothing to hand over once the user has
 *   taken the page away (like that of the tools that look).
 * gesture: the tool holds the mouse button (drag): it runs alone on its tab.
 */
const unlessCleared = (a) => a.clear !== true;
const base64Chars = (files) => files.reduce((n, f) => n + f.data.length, 0);
const TOOLS = {
  list_tabs: { kind: 'browser', args: {}, run: listTabs },
  open_tab: { kind: 'browser', waitMs: () => 35000, args: { url: str(0, 8192), active: bool(), muted: bool(), careful: bool() }, run: openTab },
  close_tab: { kind: 'browser', args: { tab: A.tab }, required: ['tab'], run: closeTab },
  mute_tab: { kind: 'browser', args: { muted: bool(), tab: A.tab }, run: muteTab },
  careful_mode: { kind: 'browser', args: { tab: A.tab, show: listOf(SHOW_MAX, str(1, 100)) }, check: checkShow, run: carefulMode },
  navigate: {
    kind: 'page', restrictedOk: true, waitMs: (a) => (a.timeout_ms ?? 30000) + 5000,
    args: {
      url: str(1, 8192), action: oneOf('back', 'forward', 'reload'), tab: A.tab, timeout_ms: A.timeout(120000),
      wait_for: obj({ text: A.text, selector: A.selector }),
    },
    run: navigate,
  },
  read_page: {
    kind: 'page', looks: true,
    args: {
      mode: oneOf('text', 'interactive', 'html'), links: bool(), selector: A.selector, from_text: str(1, 200), offset: int(0),
      max_chars: int(500, 100000), tab: A.tab,
    },
    check: checkRead,
    run: readPage,
  },
  find: {
    kind: 'page', looks: true, args: { selector: A.selector, text: A.text, row: A.text, limit: int(1, 200), tab: A.tab },
    check: (a) => { checkRow(a); if (a.selector == null && a.text == null) throw new ToolError('bad_args', say`Pass \`selector\`, \`text\`, or both.`); },
    run: find,
  },
  screenshot: {
    kind: 'page', lane: 'shot', looks: true, waitMs: (a) => (a.full_page && (a.ref != null || a.selector != null) ? 90000 : DEFAULT_WAIT_MS),
    args: {
      full_page: bool(), ref: A.ref, selector: A.selector, format: oneOf('jpeg', 'png'),
      quality: int(1, 100), tab: A.tab,
    },
    run: screenshot,
  },
  resize_viewport: {
    kind: 'page', lane: 'shot', ownsEmulation: true,
    args: { width: int(200, 3840), height: int(200, 3840), reset: bool(), tab: A.tab },
    run: resizeViewport,
  },
  set_color_scheme: {
    kind: 'page', ownsEmulation: true,
    args: { scheme: oneOf('dark', 'light', 'system'), tab: A.tab },
    required: ['scheme'],
    run: setColorScheme,
  },
  click: {
    kind: 'page', lane: 'input',
    args: {
      ...pointer, row: A.text, button: oneOf('left', 'right', 'middle'), click_count: int(1, 3),
      modifiers: listOf(4, oneOf('Alt', 'Control', 'Meta', 'Shift')),
    },
    check: checkPointer,
    run: click,
  },
  type: {
    kind: 'page', lane: 'input',
    args: { text: str(0, 100000), ref: A.ref, selector: A.selector, clear: bool(), submit: bool(), tab: A.tab },
    required: ['text'],
    run: type,
  },
  press_key: { kind: 'page', lane: 'input', args: { key: str(1, 100), repeat: int(1, 50), tab: A.tab }, required: ['key'], run: pressKey },
  scroll: {
    kind: 'page', lane: 'input',
    args: { ...pointer, direction: oneOf('up', 'down', 'left', 'right'), amount: int(1, 100000) },
    check: checkPointer,
    run: scroll,
  },
  hover: { kind: 'page', lane: 'input', args: { ...pointer, row: A.text }, check: checkPointer, run: hover },
  drag: {
    kind: 'page', lane: 'input', waitMs: (a) => DEFAULT_WAIT_MS + (a.hold_ms ?? 0),
    args: {
      from: obj(dragEnd), to: obj({ ...dragEnd, dx: num(), dy: num() }), screenshot: A.screenshot,
      steps: int(1, 100), hold_ms: int(0, 5000), modifiers: listOf(4, oneOf('Alt', 'Control', 'Meta', 'Shift')), tab: A.tab,
    },
    required: ['from', 'to'],
    check: checkDrag,
    gesture: true,
    run: drag,
  },
  select_option: {
    kind: 'page', lane: 'input',
    args: { ref: A.ref, selector: A.selector, value: strOrStrings(100), tab: A.tab },
    required: ['value'],
    run: selectOption,
  },
  wait_for: {
    kind: 'page', looks: true, waitMs: (a) => (a.timeout_ms ?? 10000) + 5000,
    args: { text: str(1, 1000), selector: A.selector, gone: bool(), timeout_ms: A.timeout(600000), tab: A.tab },
    run: waitFor,
  },
  evaluate: {
    kind: 'page', reads: true, waitMs: (a) => (a.timeout_ms ?? 10000) + 5000,
    // save: its text is for a file on the service's side (save.js).
    args: { expression: str(1, 200000), save: bool(), world: oneOf('page', 'isolated'), timeout_ms: A.timeout(120000), tab: A.tab },
    required: ['expression'],
    run: evaluate,
  },
  upload_file: {
    kind: 'page', lane: 'input', waitMs: (a) => Math.min(240000, 60000 + Math.ceil((base64Chars(a.files) / 1048576) * 6000)),
    // files: what the service read from its uploads directory, [{ name, type, data (base64) }].
    args: { files: uploadFiles(), ref: A.ref, selector: A.selector, text: A.text, drop: bool(), tab: A.tab, origin: str(1, 2000) },
    required: ['files', 'tab', 'origin'],
    check: (a) => { if (a.ref != null && (a.selector != null || a.text != null)) throw new ToolError('bad_args', say`Pass \`ref\` alone, or \`selector\` and/or \`text\`, not both kinds.`); },
    run: uploadFile,
  },
  console_messages: {
    kind: 'page', looks: unlessCleared, records: true,
    args: {
      level: oneOf('error', 'warning', 'all'), pattern: str(0, 500), limit: int(1, 500), clear: bool(), tab: A.tab,
    },
    run: consoleMessages,
  },
  network_requests: {
    kind: 'page', looks: unlessCleared, records: true,
    args: {
      id: int(1), body: oneOf(true, false, 'only'), pattern: str(0, 500),
      type: oneOf('document', 'xhr', 'fetch', 'script', 'stylesheet', 'image', 'font', 'media', 'websocket', 'other'),
      failed: bool(), limit: int(1, 500), clear: bool(), tab: A.tab,
    },
    run: networkRequests,
  },
  handle_dialog: {
    kind: 'page', dialogOk: true,
    args: { accept: bool(), text: str(0, 10000), tab: A.tab },
    required: ['accept'],
    run: handleDialog,
  },
  list_extensions: { kind: 'browser', args: {}, run: listExtensions },
  reload_extension: {
    kind: 'browser',
    args: { id: pattern(/^[a-p]{32}$/, 'an extension id (32 letters a–p) from list_extensions') },
    required: ['id'],
    run: reloadExtension,
  },
};

export const TOOL_NAMES = Object.freeze(Object.keys(TOOLS));

/** How long the service waits for a call's answer, in ms (tests compare it with the service's own). */
export const toolWaitMs = (name, args) => TOOLS[name].waitMs?.(args) ?? DEFAULT_WAIT_MS;
/** An answer must be on its way this long before the service gives up on the call. */
const ANSWER_MS = 2000;

/** Argument names per tool (tests compare them with the server's JSON schemas). */
export const TOOL_ARGS = Object.freeze(Object.fromEntries(Object.entries(TOOLS).map(([n, d]) => [n, Object.keys(d.args)])));

// Emulations that ended when the debugger let go of the tab are reported once, on the next tool
// call. The text doesn't guess the exact cause and doesn't claim the page is back to normal now.
const ENDED = say`ended when cctether detached from this tab (for example after 5 minutes without tool calls, or a pause)`;

/** What ended, for a lost record { viewport?, scheme? }. */
function lostWhat(e) {
  const vp = e.viewport && say`${e.viewport.width}×${e.viewport.height} viewport override`;
  if (vp && e.scheme) return say`${vp} (resize_viewport) and the ${own(e.scheme)} color scheme (set_color_scheme)`;
  return vp ? say`${vp} set with resize_viewport` : say`${own(e.scheme)} color scheme set with set_color_scheme`;
}

function lostNote(e) {
  const again = e.viewport && e.scheme ? say`Set them again if you still need them.`
    : say`Call ${e.viewport ? say`resize_viewport` : say`set_color_scheme`} again if you still need it.`;
  return say`Note: the ${lostWhat(e)} ${ENDED}. ${again}`;
}

/** Names everything that was lost: the record is used up by this refusal. */
const emulationChanged = (e) => new ToolError('emulation_changed', say`Not done. The ${lostWhat(e)} ${ENDED}, `
  .and`so the page may look different from your last screenshot and (x, y) may point somewhere else. Take a new screenshot (or set it again), then retry.`);

/** Append the note to an error's message (unexpected errors too: runTool keeps the note). */
function withNote(e, note) {
  if (e instanceof ToolError) e.add(say`\n${note}`);
  else if (e && typeof e === 'object') e.note = note;
  return e;
}

/**
 * What a call that failed under way should say: why it was cut short, if its tab was taken from
 * it, and whether to try again. What Chrome had been told already can't be taken back, so a call
 * that acts says that it may have worked, or exactly how far it got if it knows (error.account).
 */
async function explained(e, { def, args, tab, s, paused, since, began }) {
  if (!e?.detached && !e?.noAnswer && !e?.crashed) return e;
  // Looking again, or setting the same state again, does no harm.
  const again = looksOnly(def, args) || def.ownsEmulation;
  const now = e.detached || e.crashed ? null : await chrome.tabs.get(tab.id).catch(() => null);
  if (e.noAnswer && now && noPage(now)) e = crashedError(tab.id); // before cctether came to the tab
  if (e.crashed && s && !s.mainFrameId) s.deaf = true;
  if (e.crashed) {
    if (began && !again && !e.notRun) sayMore(e, say` What was running may already have taken effect.`);
    return e;
  }
  if (e.noAnswer) {
    if (tab.shared && now && underWay(now)) {
      sayMore(e, say` The tab is waiting for another page ("${at(tab.url, 300)}"), and Chrome can hold back everything for the page that is there until that one has answered.`
        .and`${again ? '' : say` What was sent may still take effect.`} Wait for something on the new page (wait_for), or load another one (navigate).`);
      return e;
    }
    sayMore(e, again ? say` It may be busy or frozen, or show a dialog cctether can't see (the user can close that): try again. `
      .and`If it stays like that, close the tab and open its address again (close_tab, open_tab): a frozen page doesn't reload.`
      : say` What was sent may still take effect: look at the page (screenshot or read_page) before repeating it.`);
    return e;
  }
  if (!began && paused()) return pausedError();
  const maybe = e.account ? say` ${e.account}` : began && !again ? say` What was running may already have taken effect.` : '';
  if (paused()) return pausedError(say`The user paused cctether while this call was running, which stopped it.${maybe}`);
  const there = await chrome.tabs.get(tab.id).then(() => true, () => false); // onRemoved may still be on its way
  // (A wait may have gone on in a new session.)
  switch (!there ? 'tab_closed' : cameBackSince(tab.id, since) || !tab.shared ? 'left_group' : e.detached.endReason ?? s?.endReason) {
    case 'left_group': // by now it may be back
      return new ToolError('not_shared', say`The user took tab ${tab.id} out of the cctether group while this call was running, which stopped it.${maybe} ${tab.shared ? say`It is shared again now.` : say`To use the tab again, ask the user to share it.`}`);
    case 'tab_closed':
      return new ToolError('no_tab', say`Tab ${tab.id} was closed while this call was running.${maybe} Call list_tabs to see the shared tabs.`);
    default:
      return new ToolError('no_tab', say`cctether lost its connection to tab ${tab.id}: it crashed, or went to a page extensions can't control.${maybe} Call list_tabs to see it.`);
  }
}

const looksOnly = (def, args) => (typeof def.looks === 'function' ? def.looks(args) : def.looks === true);

async function runPageTool(def, args, ctx) {
  const { paused, sessionId, deadline, since, name } = ctx;
  const chosen = args.tab != null ? chooses(sessionId, args.tab) : () => {};
  let tab;
  try {
    tab = await resolveTab(args.tab, { sessionId, looks: looksOnly(def, args) });
    // Only a call that chose the tab sets it: one that just uses the session's tab must not undo
    // the choice of a call that started before it and is still under way.
    if (args.tab != null || tab.id !== await currentTab(sessionId)) await setCurrentTab(tab.id, ctx);
  } finally {
    chosen();
  }
  ctx.touch(tab.id);
  refuseCareful(name, args, tab.id);
  let summary = null;
  let lost = null;
  let s = null;
  let began = false;
  /** Has the user paused, or taken the tab away, since the call began? t: the tab as it was a moment ago. account: see explained(). */
  const gone = async (t, account = null) => {
    while (s?.scopeCheck) await s.scopeCheck; // (it has begun, and takes a moment)
    // (Without a session nobody else has looked since: what t says can be old by now.)
    for (let n, i = 0; !s && !paused() && n !== scopeEventCount(); i++) {
      if (i === 5 || (i && Date.now() > deadline)) {
        const acted = began && !looksOnly(def, args) && !def.ownsEmulation;
        throw new ToolError('busy', say`Tab groups kept changing while cctether checked whether tab ${tab.id} is still shared.`
          .and`${acted ? say` ${account ?? say`What was running may already have taken effect.`} Look at the tab before you repeat it.` : say` Try again in a moment.`}`);
      }
      n = scopeEventCount();
      t = await tabSummary(tab.id);
    }
    return paused() || cameBackSince(tab.id, since) || s?.taken || !t.shared;
  };
  const input = def.lane === 'input';
  /** Get the tab's session, and all that must be known before anything is done in it. */
  const takeHold = async (blind) => {
    s = await session(tab.id, { ...ctx, input });
    if (blind && !s.mainFrameId) s.deaf = true;
    if (s.dialog && !def.dialogOk) throw dialogError(tab.id, s.dialog);
    // Only for a shared tab cctether is attached to and that is not blocked: taking the record
    // means the note is shown now.
    if (def.ownsEmulation) return;
    const e = await takeLostEmulation(tab.id);
    // Coordinates were most likely measured on a screenshot taken under the emulation (a dark
    // theme can hide or move things too): refuse once rather than click somewhere else. The
    // record is used up, so a retry runs.
    if (e && (args.x != null || args.y != null || args.from?.x != null || args.to?.x != null)) throw emulationChanged(e);
    if (e) lost = { ...lost, ...e };
  };
  try {
    const url = tab.pendingUrl || tab.url;
    if (await isRestrictedUrl(url)) {
      if (!def.restrictedOk) {
        throw new ToolError('restricted_url', say`Tab ${tab.id} shows ${at(url.split(/[?#]/)[0])}. ${restrictedMessage(url)} Navigate the tab to a web page first (navigate), or use open_tab.`);
      }
    } else {
      // Did it crash before cctether came to the tab? Then the debugger tells nothing of the next
      // page either, only the tab does.
      const known = existingSession(tab.id);
      const blind = (noPage(tab) && !known?.mainFrameId) || !!(known?.deaf && known.crashed);
      if ((known?.crashed || (known && blind)) && !def.restrictedOk && !def.records) throw crashedError(tab.id);
      // And if it is attached to the tab since then: nothing of the next page will reach that session.
      // (Nor will the mouse of one whose page crashed during a drag reach the next page.)
      if (known && blind) known.deaf = true;
      if (known?.deaf && (!blind || def.restrictedOk)) await detach(tab.id, 'chrome');
      // Again if a stopped drag was ended meanwhile, and the session with it, or still has to be.
      // Nothing is awaited between this look and s.enter(): from there on the session is kept.
      try {
        if (!blind || !def.restrictedOk) do await takeHold(blind); while (s.freed || (input && (s.dragLeft || s.freeing)));
      } catch (e) {
        // A page that Chrome keeps to itself, such as a warning: navigate can still go to another address from there.
        if (!e.denied || !def.restrictedOk || args.url == null) throw e;
        s = null;
      }
    }
    if (s) {
      // A drag holds the mouse button down: it runs alone on its tab (a dialog it opened can be
      // handled). Checked right before the call starts, with nothing awaited in between.
      if (s.gesture && !def.dialogOk) throw new ToolError('busy', say`A drag is in progress on tab ${tab.id}. Try again in a moment.`);
      if (def.gesture && s.busy > 0) throw new ToolError('busy', say`Not done: another call is still running on tab ${tab.id}, and drag needs the tab to itself. Try again in a moment.`);
      s.enter(); // also while it waits for its turn
      if (def.gesture) s.gesture = true;
    }
    try {
      const run = async () => {
        // A long picture that a dialog had cut short puts the page back as it was first (page.js).
        if (s?.restoring && !s.dialog) await s.raceDialog(s.restoring);
        if (paused()) throw pausedError();
        // (A session begun after that knows nothing of it.)
        if (cameBackSince(tab.id, since)) throw detachedError(tab.id, 'left_group');
        // Attaching or waiting for its turn may have taken long, and a dialog have opened meanwhile.
        if (s?.dialog && !def.dialogOk) throw dialogError(tab.id, s.dialog);
        if (Date.now() > deadline) throw tooLateError();
        refuseCareful(name, args, tab.id); // (another call may have turned it on meanwhile)
        began = true;
        // Who answers a dialog of a quiet call's is one, too: the page may go on to an address with the text in it.
        if (s?.dialog?.quiet) ctx.goQuiet();
        if (!s || !ctx.quiet) return def.run({ tab, s, ...ctx }, args);
        const over = hush(tab.id); // (not while it waited for its turn: what the page said then was another call's)
        try { return await def.run({ tab, s: s.quietly(), ...ctx }, args); } finally { over(); }
      };
      const result = await (s && def.lane ? inTurn(s, def.lane, deadline, run) : run());
      result.tab ??= await tabSummary(tab.id);
      // The user has taken the page away since it answered: what it showed is not handed over any
      // more. (One that acted still tells what it did.)
      if ((def.looks || def.reads) && await gone(result.tab)) throw detachedError(tab.id, s?.endReason);
      if (lost) result.content.push({ type: 'text', text: lostNote(lost) });
      return result;
    } finally {
      if (s) {
        if (def.gesture) s.gesture = false;
        s.leave();
      }
    }
  } catch (err) {
    const why = async (error) => {
      summary = await tabSummary(tab.id);
      return explained(error, { def, args, tab: summary, s, paused, since, began });
    };
    let e = await why(err);
    // An error can hold something of the page, too: once that has been taken away, only how far the call
    // got is told (account). The last thing to wait for. (The tool may have noticed itself, and said so.)
    if (!err?.detached && !['paused', 'not_shared'].includes(err?.code) && await gone(summary, err?.account)) {
      e = await why(Object.assign(detachedError(tab.id, s?.endReason), { account: err?.account }));
    }
    if (lost) e = withNote(e, lostNote(lost));
    if (e && typeof e === 'object') e.tab ??= summary;
    throw e;
  }
}

/** These work without knowing which tabs are in careful mode (list_tabs says so then). */
const TABLESS = new Set(['list_tabs', 'list_extensions', 'reload_extension']);

/** Calls so far: which of two started last (the current tab, tabs.js). */
let calls = 0;

/**
 * Run one tool. Never evaluates anything received here in the extension's own context:
 * `evaluate` sends its expression to the page through CDP.
 * paused(): whether the user has paused cctether since the call started; live(): whether the
 * connection the call came on is still up; cancelled(): whether the client cancelled the call;
 * sessionId: the Claude Code session it comes from (null: an older service, which doesn't say);
 * startedAt: when it reached the extension; fromFile: type's text comes from a file (the call is a quiet one then).
 * The call must be over by its deadline, a little before the service stops waiting: after it,
 * nothing new is sent to the page.
 */
export async function runTool(name, args, { paused = () => false, live = () => true, cancelled = () => false, sessionId = null, startedAt = Date.now(), fromFile = false } = {}) {
  const order = ++calls;
  const since = returnsSoFar(); // what the user takes away from now on is no longer this call's (tabs.js)
  const def = typeof name === 'string' && Object.hasOwn(TOOLS, name) ? TOOLS[name] : null;
  if (!def) throw new ToolError('bad_args', say`Unknown tool ${JSON.stringify(String(name)).slice(0, 80)}. Tools: ${own(TOOL_NAMES.join(', '))}.`);
  const exit = new Exit(name, args, sessionId, isQuiet(name, args, fromFile));
  try {
    const clean = checkArgs(name, args, def.args, def.required);
    refuseMarker(clean);
    def.check?.(clean);
    if (!TABLESS.has(name)) await carefulKnown();
    const ctx = { paused, live, cancelled, sessionId, startedAt, deadline: startedAt + toolWaitMs(name, clean) - ANSWER_MS, order, since, name,
      get quiet() { return exit.quiet; }, goQuiet: () => { exit.quiet = true; }, touch: (id) => exit.touch(id), showFor: (id, url) => exit.showFor(id, url) };
    const result = def.kind === 'page' ? await runPageTool(def, clean, ctx) : await def.run(clean, ctx);
    return exit.result(result);
  } catch (e) {
    let err = e;
    if (!(e instanceof ToolError)) {
      err = new ToolError('internal', say`${own(name)} failed unexpectedly: ${e?.message ?? e}${e?.more ?? ''}${e?.note ? say`\n${e.note}` : ''}`);
      if (e?.tab) err.tab = e.tab;
    }
    err.say(exit.error(err));
    err.quiet = exit.unnamed;
    throw err;
  }
}
