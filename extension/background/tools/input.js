// Mouse and keyboard tools: click, hover, drag, type, press_key, scroll, select_option.
// Input goes through CDP Input.* so the page sees real (trusted) events.

import { ToolError, sayMore, tooLateError } from './errors.js';
import { sleep, localNote, onlyHash, PDF_NOTE, OTHER_PROGRAM, MAY_CHANGE, checkNote } from './util.js';
import { say, join, own, q, given, at, code, capital, untrusted, either } from '../said.js';
import { isShared } from '../tabs.js';
import { dialogError, describeDialog, dialogHint, endedWhy, arrived, crashedNow, crashedError, dragOver } from '../debugger.js';
import { tabSummary, arrivedSummary, waitTabComplete, lostTab, isMac, chromiumMajor, whoseDoing } from './browser.js';
import { bringIn, pageZoom, shotPoint, whilePainting } from './page.js';

const text = (t) => ({ type: 'text', text: t });
const bad = (m) => new ToolError('bad_args', m);
const r0 = (n) => Math.round(n);

// ---- shared helpers ---------------------------------------------------------------------------

const BUTTON_BITS = { left: 1, right: 2, middle: 4 };
const MOD_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

function modifierBits(list) {
  let bits = 0;
  for (const m of list ?? []) bits |= MOD_BITS[m] ?? 0;
  return bits;
}

/** A last look at the page (a function of the page library), right before something is pressed: nothing is waited for in between. */
const lastLook = ({ s, deadline }, fn, arg) => s.lastLook(deadline, () => s.lib(fn, [arg]));

/** One mouse event, for TabSession.input. */
const mouse = (type, x, y, more) => ['Input.dispatchMouseEvent', { type, x, y, modifiers: 0, button: 'none', ...more }];

/** The mouse has to be there already. */
function clickEvents(x, y, { button = 'left', clickCount = 1, modifiers = 0 } = {}) {
  const events = [];
  for (let i = 1; i <= clickCount; i++) {
    events.push(mouse('mousePressed', x, y, { modifiers, button, buttons: BUTTON_BITS[button], clickCount: i }));
    events.push(mouse('mouseReleased', x, y, { modifiers, button, buttons: 0, clickCount: i }));
  }
  return events;
}

/** `row` says which one is meant of those that `text` and/or `selector` find. */
export function checkRow(args) {
  if (args.row != null && args.text == null && args.selector == null) throw bad(args.ref != null || args.x != null ? say`\`row\` goes with \`text\` and/or \`selector\`, not with \`ref\` or a point.` : say`Pass \`text\` and/or \`selector\` with \`row\`: which element in that row?`);
}

/** Check how an element was named: ref alone, or selector and/or text. */
function checkElementArgs(args) {
  if (args.ref != null && (args.selector != null || args.text != null)) throw bad(say`Pass \`ref\` alone, or \`selector\` and/or \`text\`, not both kinds.`);
  checkRow(args);
}

/**
 * The viewport point for a point argument: x, y in viewport CSS px, or with `screenshot`, a point
 * on that screenshot. Returns { x, y, from } (from: how the point was given, for the result).
 */
async function pointArg(s, tabId, args) {
  if (args.x == null || args.y == null) throw bad(args.screenshot != null ? say`Pass \`x\` and \`y\` (a point on the screenshot) with \`screenshot\`.` : say`Pass both \`x\` and \`y\`.`);
  if (args.screenshot == null) return { x: args.x, y: args.y, from: '' };
  const p = await shotPoint(s, tabId, args.screenshot, args.x, args.y);
  return { x: p.x, y: p.y, from: say` (point (${r0(args.x)}, ${r0(args.y)}) of screenshot ${args.screenshot}${p.note})` };
}

/**
 * Resolve ref / selector / text / (x, y) to a viewport point. where: the page library's function for an
 * element. act: what for, if text in a selector means "somewhere in it" (SPEC §5.2). Found by its row, the
 * point keeps `query`: whoever looks at the element again must be led to the same one.
 */
async function targetPoint(s, tabId, args, where = 'point', act = undefined) {
  const hasEl = args.ref != null || args.selector != null || args.text != null;
  const hasXY = args.x != null || args.y != null || args.screenshot != null;
  checkElementArgs(args);
  if (hasEl && hasXY) throw bad(say`Pass either an element (\`ref\`, \`selector\`, \`text\`) or a point (\`x\` and \`y\`), not both.`);
  if (hasXY) {
    const p = await pointArg(s, tabId, args);
    const { desc, off, foreign, was } = await s.lib('at', [{ x: p.x, y: p.y }]);
    return { x: p.x, y: p.y, desc, point: true, covered: null, from: p.from, off, foreign, was, shot: s.shots.get(args.screenshot)?.key };
  }
  if (!hasEl) throw bad(say`Pass \`ref\`, \`selector\` or \`text\` (or \`x\` and \`y\`) to say where.`);
  const query = args.row != null ? { row: args.row, selector: args.selector, text: args.text } : undefined;
  return bringIn(s, tabId, where, { ref: args.ref, selector: args.selector, text: args.text, row: args.row, act, query });
}

/**
 * Move the mouse onto an element found earlier (point p from the page library), then check, at
 * that very point and without scrolling, that the same element is still there, on top, where it
 * was: hover effects can open a menu over it or move it. Returns {} (press at p, without moving
 * again), or { dialog } if the move opened a JS dialog. Throws if something changed.
 */
async function moveAndRecheck(ctx, p, what, modifiers = 0, verb = 'click') {
  const { s, deadline } = ctx;
  const moved = await s.input(deadline, [mouse('mouseMoved', p.x, p.y, { modifiers })]);
  if (moved.dialog) return { dialog: moved.dialog };
  const { why } = await lastLook(ctx, 'pressCheck', { ref: p.ref, doc: p.doc, x: p.x, y: p.y, desc: p.desc });
  if (why) throw new ToolError('no_element', say`Did not ${verb} ${what}: ${why} when the mouse went over it. Take a screenshot and check before trying again.`);
  return {};
}

/** Refuse to press when something else is on top of the element at its point. */
function refuseCovered(p) {
  if (p.covered && p.off) {
    throw new ToolError('no_element', say`Did not click: ${p.desc} is disabled and lets clicks through, so ${p.covered} behind it would get the click. The page has to enable it first.`);
  }
  if (p.covered) {
    throw new ToolError('no_element', say`Did not click: ${p.covered} is on top of ${p.desc} at that point, so it would get the click. `
      // (By the ref a click in a frame is refused as well: see clickNow.)
      .and`Close or move what covers it first, or click ${p.framed ? say`the point (${r0(p.x)}, ${r0(p.y)})` : say`it by its ref (ref ${p.ref})`} if you do mean to click there.`);
  }
}

/** Record tabs created while an action runs (target=_blank links, window.open). */
function watchNewTabs(tabId) {
  const created = [];
  const fn = (t) => { created.push(t); };
  chrome.tabs.onCreated.addListener(fn);
  return { tabId, created, stop: () => chrome.tabs.onCreated.removeListener(fn) };
}

/**
 * Tabs this tab opened: matched by CDP Page.windowOpen (Chrome's openerTabId is not reliable).
 * asked: the address the page opened it with, or undefined if that is not clear. shared: whether it
 * is in the cctether group.
 */
async function openedTabs(w, newTabs) {
  const { windowOpens } = w.st;
  if (!windowOpens.length && !newTabs.created.some((t) => t.openerTabId === newTabs.tabId)) return [];
  for (let i = 0; i < 10 && newTabs.created.length < windowOpens.length; i++) await new Promise((r) => setTimeout(r, 100));
  const left = [...windowOpens];
  const out = [];
  for (const c of newTabs.created) {
    let t;
    try { t = await chrome.tabs.get(c.id); } catch { continue; }
    const i = left.findIndex((u) => u === c.pendingUrl || u === (t.pendingUrl || t.url));
    if (i >= 0 || c.openerTabId === newTabs.tabId) out.push({ tab: t, asked: i >= 0 ? left.splice(i, 1)[0] : undefined, shared: await isShared(t) });
  }
  // One that was made without its address, and has gone on from there by now: they come in the same order.
  const unclear = out.filter((o) => o.asked === undefined);
  if (unclear.length === left.length) unclear.forEach((o, i) => { o.asked = left[i]; });
  return out;
}

/** How many further pages settle follows that a page goes on to by itself after it has loaded. */
const HOPS_MAX = 3;

/**
 * After an action: wait briefly for a navigation to start; if one does, wait for it to load.
 * Returns a sentence about what happened ('' if nothing). quiet: { origin } known before the
 * action: say only whether the page stayed on it, and what kind of dialog opened, nothing the
 * page could have written (upload_file: the page has the files by then, and could put them in
 * an address, a title or a dialog). beforeTitle: the tab's title before the action. deadline: when
 * the call has to be over: it waits no longer than that.
 */
export async function settle(s, w, tabId, beforeUrl, { startMs = 400, loadMs = 10000, newTabs = null, quiet = null, beforeTitle = null, deadline = Infinity, touch = () => {} } = {}) {
  const begun = (now) => now.requested || now.sameDoc || now.committed;
  let started = await w.until(begun, Math.min(startMs, deadline - Date.now()));
  const from = Date.now();
  const end = Math.min(from + loadMs, deadline);
  let loading = false;
  let t;
  let st;
  let to;
  for (let hops = 0; ; hops++) {
    if (started) loading = !(await w.until(arrived, end - Date.now())) && !crashedNow(w.st);
    // Chrome let go of the tab (it does for a PDF): the tab still tells when it has loaded.
    if (loading && s.endReason === 'chrome') loading = !(await waitTabComplete(tabId, end - Date.now(), lostTab({ paused: () => s.released, since: s.since }, tabId)));
    ({ t, st, to } = await arrivedSummary(s, w, tabId));
    if (!started && t.shared && to !== beforeUrl) { // it begins only now: Chrome can know that first
      started = await w.until(begun, 300);
      if (started) continue;
    }
    if (!started || loading || arrived(st) || s.closed || s.dialog || crashedNow(st)) break;
    if (hops === HOPS_MAX) { loading = true; break; }
  }
  if (st.committed) s.resetWorld();
  const why = st.error && t.shared && !quiet ? await whoseDoing(s, st.error, t.url, st.loaderId) : '';
  let opened = [];
  let { shared } = t;
  if (why) shared = await chrome.tabs.get(tabId).then(isShared, () => false); // (that took a moment)
  if (newTabs) {
    opened = await openedTabs(w, newTabs);
    newTabs.stop();
    // (That can take a moment. Without the debugger nothing else tells that the tab was taken away.)
    if (shared) shared = await chrome.tabs.get(tabId).then(isShared, () => false);
  }
  // From here on nothing is waited for: what is told is told as of now.
  const notes = [];
  // cctether no longer has the tab: say only that, nothing about where it is now. (A tab that went
  // to a page extensions can't control lost its session too, but is still in the group.)
  if (!shared || s.taken) {
    if (s.endReason === 'tab_closed' || (!s.taken && !(await chrome.tabs.get(tabId).then(() => true, () => false)))) return say`The tab was closed.`;
    return say`What the page did next is not known: cctether no longer has the tab${s.closed ? say` (${endedWhy(s, { shared })})` : ''}.`;
  }
  if (to !== beforeUrl || st.committed) {
    const another = st.committed || (s.closed && !st.sameDoc); // page: Chrome can let go of the tab before it tells of one
    const how = another ? say`The page navigated to` : st.sameDoc ? say`The page changed its URL to` : say`The tab is now at`; // (the debugger told nothing)
    const status = st.status ? say` (HTTP ${st.status})` : '';
    let where = loading ? to : t.url;
    if (quiet) {
      let same = false;
      try { same = new URL(where).origin === quiet.origin; } catch { /* not a web address */ }
      where = same ? say`another address on ${at(quiet.origin)}` : say`another site (list_tabs shows which)`;
    } else where = at(where);
    if (loading) {
      notes.push(say`The page is navigating to ${where} (still loading${s.dialog ? '' : say` after ${Math.round((Date.now() - from) / 1000)} s`}).`);
    } else if (st.error) {
      notes.push(say`The page went to ${where}, but that could not be loaded: ${code(st.error)}${status}.${why && say` ${why}`}${quiet ? '' : localNote(t.url)}`);
    } else {
      notes.push(say`${how} ${where}${status}${quiet ? '' : say`: ${q(t.title || '(no title)', 100)}`}.`);
    }
    if (st.mime === 'application/pdf') notes.push(PDF_NOTE);
    if (s.checked && st.committed && !loading) notes.push(checkNote(tabId));
    // Pages with a router change the address first, and then what they show.
    if (!another && st.sameDoc && !loading && t.title && t.title === beforeTitle && !onlyHash(beforeUrl, t.url)) {
      notes.push(say`Its title is still the one from before, so the ${MAY_CHANGE}`);
    }
  } else if (s.closed && st.requested && !loading) notes.push(say`No new page came: ${OTHER_PROGRAM}`);
  if (crashedNow(st)) notes.push(crashedError(tabId).said);
  for (const { tab: nt, asked, shared: usable } of opened) {
    touch(nt.id);
    if (usable) {
      notes.push(say`It opened a new tab ${nt.id} (${nt.pendingUrl || nt.url ? at(nt.pendingUrl || nt.url) : say`loading`}), which is in the cctether group.`);
    } else { // where that tab is by now is not for Claude to see, only what this page asked for
      notes.push(say`It opened a new tab ${nt.id}${asked ? say` (${at(asked)})` : ''}; that tab is not shared with cctether, so to use it, ${asked ? say`open its URL with open_tab` : say`ask the user to share it`}.`);
    }
  }
  if (s.dialog) notes.push(dialogError(tabId, quiet ? { ...s.dialog, message: '' } : s.dialog).said);
  return join(notes, ' ');
}

function dialogNote(_tabId, d) {
  return say`It opened ${describeDialog(d)}. ${dialogHint(d)}`;
}

// ---- click / hover -----------------------------------------------------------------------------

/** How often the mouse follows an element that moves away under it. */
const FOLLOW_MAX = 2;

/**
 * Move the mouse onto the element of p (from clickPoint) and see whether it would get the click
 * now: what is under a mouse can move, or have things show up over it. Returns the point to press
 * at, { ...p, off } (with covered, if something lies over it that may get the click), or
 * { dialog } if the move opened one. Throws if the click would go to another control.
 */
async function moveOnto(ctx, p, { strict, modifiers, button, op }) {
  const { tab, s, deadline } = ctx;
  const { query, first } = p; // (as it was chosen: only its place may change)
  const over = (why, meant = '') => new ToolError('no_element', say`Did not click ${p.desc}: ${why} when the mouse went over it${meant ? say`, so that would get the click. ${meant} Else t` : say`. T`}ake a screenshot and check before trying again.`);
  if (p.other?.near) {
    // Another control would get the click, and the mouse is there already. If that one is only there
    // because of that, it isn't what was meant (and would be pressed when a refused click is repeated).
    const el = { ref: p.ref, doc: p.doc, query };
    const { back } = p.other;
    const moved = await s.input(deadline, [mouse('mouseMoved', 0, 0, { modifiers })]);
    if (moved.dialog) return { dialog: moved.dialog };
    await s.lib('clickAway', [{ ctl: p.ctl, doc: p.doc }]);
    const next = await bringIn(s, tab.id, 'clickPoint', el).catch((e) => {
      if (e.code !== 'no_element' || !back) throw e;
    });
    if (next) p = clickable(next, strict);
    else {
      // The element itself is there only because of the mouse, as in a menu that opens under it.
      const again = await s.input(deadline, [mouse('mouseMoved', back.x, back.y, { modifiers })]);
      if (again.dialog) return { dialog: again.dialog };
      await s.lib('clickBack', [el]);
      p = clickable(await bringIn(s, tab.id, 'clickPoint', el), strict);
    }
  }
  const { ctl } = p;
  for (let follow = 0; ; follow++) {
    const moved = await s.input(deadline, [mouse('mouseMoved', p.x, p.y, { modifiers })]);
    if (moved.dialog) return { dialog: moved.dialog };
    const { ref, doc, x, y, cx, cy, href, ctl: hits, leads, other, desc } = p;
    const c = await lastLook(ctx, 'clickCheck', { ref, doc, x, y, cx, cy, href, ctl: hits, leads, other, desc, strict, query, button, control: !!(modifiers & 2), first, op });
    if (c.why) throw over(c.why, c.meant);
    if (!c.moved) return { ...p, query, first, covered: c.covered, off: c.off, row: c.row };
    if (follow === FOLLOW_MAX) throw over(say`it moved away each time`);
    p = clickable(await bringIn(s, tab.id, 'clickPoint', { ref: p.ref, doc: p.doc, query }), strict);
    if (p.rival && p.ctl !== ctl) throw over(say`${p.rival} got in the way`, say`If you mean that one, click it by its ref.`);
  }
}

/**
 * The same for a point: move the mouse there and see whether a press is still for what was there. Returns
 * the point with what is there now, or { dialog }. Throws if a control has only come up there with the mouse:
 * then also when the call is repeated, until a screenshot has shown it (and a point on one from before that
 * doesn't count).
 */
async function moveToPoint(ctx, p, { modifiers, shot }) {
  const { s, deadline } = ctx;
  const moved = await s.input(deadline, [mouse('mouseMoved', p.x, p.y, { modifiers })]);
  if (moved.dialog) return { dialog: moved.dialog };
  // Whichever session it was refused for; but only a picture of its own shows a control to a session.
  const last = s.cameUp?.doc === p.was.doc ? s.cameUp : null;
  const shown = last?.shown.get(ctx.sessionId);
  const it = last && { ref: last.ref, desc: last.desc, x: last.x, y: last.y, at: shown?.at ?? last.at };
  const c = await lastLook(ctx, 'atCheck', {
    x: p.x, y: p.y, was: p.was, shot: p.shot,
    not: it && !(shown && (shot == null || shot >= shown.id)) ? it : null,
    meant: it && shown && shot == null ? it : null, // (of a point on a picture that one says it: shot)
  });
  if (c.why) {
    const others = last?.ref === c.new.ref ? last.shown : new Map();
    others.delete(ctx.sessionId);
    s.cameUp = { ...c.new, doc: p.was.doc, x: p.x, y: p.y, shown: others };
    const on = p.was.seen === false ? '' : say`, on ${p.desc}`; // (that is what lies there transparent, not what can be seen)
    throw new ToolError('no_element', say`Did not click at (${r0(p.x)}, ${r0(p.y)})${p.from}${on}: ${c.why}, so that would get the click. ${c.meant} Else take a screenshot and check before trying again.`);
  }
  return { ...p, desc: c.desc, off: c.off, note: c.note };
}

/**
 * Before the mouse goes to frames of other sites (their numbers, 0: none) in a tab that whilePainting
 * has just made draw: wait until they are drawn. false: there is nothing to wait for.
 */
const foreignDrawn = async (s, ...frames) => frames.some(Boolean) && s.painting > 0 && s.lib('foreignDrawn', [{ frames: frames.filter(Boolean) }]);

/** What look() finds, once the frame of another site that is there (its `foreign`) is drawn: that takes a moment, so it looks again. */
async function lookDrawn(s, look) {
  let r = await look();
  const page = (a) => a.was?.doc ?? a.doc;
  const first = page(r);
  for (let was = 0, i = 0; i < 3 && r.foreign !== was && await foreignDrawn(s, r.foreign); i++) {
    was = r.foreign;
    r = await look(r);
    if (page(r) !== first) throw new ToolError('navigated', say`Nothing was done: the page went to another one in the meantime. Take a screenshot first.`);
  }
  return r;
}

/** p (from clickPoint), if there may be a click at all. */
function clickable(p, strict) {
  if (p.refuse) throw new ToolError('no_element', p.refuse);
  if (strict) refuseCovered(p);
  return p;
}

export async function click(ctx, args) {
  // What it scrolls, moves or opens must be drawn, in a background tab too: only then can be seen
  // what the click would go to.
  return whilePainting(ctx.s, ctx.tab.id, () => clickNow(ctx, args));
}

const BUTTONS = ['left', 'middle', 'right']; // (as events number them)
let ops = 0; // clicks on elements that the page library watches

async function clickNow(ctx, args) {
  const { tab, s, deadline } = ctx;
  // (An element is looked at once more below; a point on a screenshot is checked again here.)
  let p = await lookDrawn(s, (was) => (was && !was.point ? was : targetPoint(s, tab.id, args, 'clickPoint', 'click')));
  // Found by its text, or in a frame (where a point is worked out through the frame), the element
  // itself must be what gets the click. Otherwise (ref or selector in the page) something that is
  // no control of its own may lie over it: the click goes ahead and the result says what got it.
  const strict = args.text != null || args.row != null || p.framed === true;
  clickable(p, strict);
  const modifiers = modifierBits(args.modifiers);
  const button = args.button ?? 'left';
  const clickCount = args.click_count ?? 1;
  const before = await tabSummary(tab.id);
  const w = s.navWatch();
  const newTabs = watchNewTabs(tab.id);
  // An element chosen by its row, or by a number that it got in one: the page library looks at each press as it comes
  // (guardPress), so that no other row gets it that took the place just then.
  let guarded = !!p.query;
  const op = ++ops;
  let clicks = 1; // how many had been begun by then
  try {
    // The last check comes after the bookkeeping above: nothing between it and the press.
    const m = p.point ? await moveToPoint(ctx, p, { modifiers, shot: args.screenshot }) : await moveOnto(ctx, p, { strict, modifiers, button: BUTTONS.indexOf(button), op });
    if (m.dialog) return { content: [text(say`Moved the mouse onto ${p.desc}, but did not click. ${dialogNote(tab.id, m.dialog)}`)] };
    p = m;
    const again = p.query && (async (nth) => {
      const o = { op, doc: p.doc, x: p.x, y: p.y, nth, button: BUTTONS.indexOf(button), control: !!(modifiers & 2) };
      const c = await s.lastLook(deadline, () => s.lib('pressAgain', [o], { timeoutMs: Math.max(1, Math.min(10000, deadline + 1000 - Date.now())) }));
      if (!c.why && !c.gone) clicks = nth;
      return c;
    });
    const r = await s.input(deadline, clickEvents(p.x, p.y, { button, clickCount, modifiers }), { again }).catch((e) => {
      if (!e.halfway) throw e;
      return { cut: true }; // the first click led to another page: settle says to which
    });
    let unsure = false;
    if (p.query && !r.dialog) {
      const stopped = r.value?.stopped;
      const seen = stopped ? { why: stopped.why, late: !stopped.none } : await s.lib('pressed', [op], { timeoutMs: 1000 }).then((v) => { guarded = false; return v; }).catch(() => null);
      if (seen?.unseen && !p.off && !p.covered && !r.cut) {
        throw new ToolError('no_element', say`Not sure where the click went: ${p.desc} did not get it as far as cctether can see. Something of another site may have come over it. Take a screenshot before doing anything else.`);
      }
      if (seen?.why) {
        throw new ToolError('no_element', seen.late || clicks > 1
          ? say`${p.desc} got only a part of the click: ${seen.why} in the middle of it, so cctether kept the rest from the page. Look at the page: ${clickCount > 1 ? say`the first click may have done something` : say`some buttons act as soon as they are pressed`}.`
          : say`Did not click ${p.desc}: ${seen.why} just as it was pressed, so cctether kept the click from the page. Look at the page again.`);
      }
      unsure = !seen && !r.cut;
    }
    const how = [
      r.cut ? say`Began to ${clickCount === 2 ? say`double` : say`triple`}-click`
        : clickCount === 2 ? say`Double-clicked` : clickCount === 3 ? say`Triple-clicked` : button === 'right' ? say`Right-clicked` : button === 'middle' ? say`Middle-clicked` : say`Clicked`,
    ];
    if (clickCount > 1 && button !== 'left') how.push(say`(${button} button)`);
    const mods = args.modifiers?.length ? say` with ${own(args.modifiers.join('+'))}` : '';
    const lines = [p.point
      ? say`${join(how, ' ')} at (${r0(p.x)}, ${r0(p.y)})${p.from}${mods}, on ${p.desc}.`
      : say`${join(how, ' ')} ${p.desc} at (${r0(p.x)}, ${r0(p.y)})${mods}${p.within ? say`, in ${p.within}` : ''}.${p.row ? say` It is ${p.row}.` : ''}`];
    if (p.covered && p.off) lines.push(say`Note: it is disabled and lets clicks through, so ${p.covered} behind it got the click.`);
    else if (p.covered) lines.push(say`Note: ${p.covered} was on top of it at that point, so that element got the click.`);
    else if (p.note) lines.push(say`Note: ${p.note}`);
    if (r.dialog) {
      newTabs.stop();
      if (r.cut) lines.push(say`A dialog came before all ${clickCount} clicks were made, and the rest was not sent.`);
      lines.push(dialogNote(tab.id, r.dialog));
    } else {
      if (r.cut) lines.push(say`The page was on its way to another address before all ${clickCount} clicks were made, and the rest was not sent.`);
      const note = await settle(s, w, tab.id, before.url, { newTabs, touch: ctx.touch, ...settleFrom(before, deadline) });
      if (note) lines.push(note);
      if (unsure && (await tabSummary(tab.id)).url === before.url) lines.push(say`Note: the page did not answer in time, so cctether could not check that it was still the same row as the click came. Look at the page.`);
      else if (!note && p.off && !p.covered) lines.push(say`It is disabled, so the page probably ignored the click.`);
    }
    return { content: [text(join(lines, ' '))] };
  } finally {
    // Not pressed after all, or a dialog is open: nothing may be in the way of the user's own clicks.
    const clean = () => s.lib('pressed', [op], { timeoutMs: 1000 }).catch(() => {});
    if (guarded && !s.dialog) await clean();
    else if (guarded) s.pastDialogs().then(clean);
    w.stop();
    newTabs.stop();
  }
}

export async function hover(ctx, args) {
  return whilePainting(ctx.s, ctx.tab.id, () => hoverNow(ctx, args));
}

async function hoverNow({ tab, s, deadline }, args) {
  const p = await lookDrawn(s, (was) => (was && !was.point ? bringIn(s, tab.id, 'point', { ref: was.ref, doc: was.doc, act: 'hover', query: was.query }) : targetPoint(s, tab.id, args, 'point', 'hover')));
  const r = await s.input(deadline, [mouse('mouseMoved', p.x, p.y)]);
  const lines = [p.point ? say`Moved the mouse to (${r0(p.x)}, ${r0(p.y)})${p.from}, over ${p.desc}.` : say`Moved the mouse over ${p.desc} at (${r0(p.x)}, ${r0(p.y)}).${p.row ? say` It is ${p.row}.` : ''}`];
  if (p.covered) lines.push(say`Note: ${p.covered} is on top of it at that point.`);
  if (r.dialog) lines.push(dialogNote(s.tabId, r.dialog));
  return { content: [text(join(lines, ' '))] };
}

// ---- drag ---------------------------------------------------------------------------------------
//
// Real mouse events: press on `from`, move in steps, release on `to`. Chrome turns them into HTML
// drag and drop by itself when the page starts one (SPEC §11 第 16 条), so there is one way to
// drag; the page library only notes what the page did, for the result.

const DRAG_STEP_MS = 16;
const DRAG_BUDGET_MS = 20000; // the service waits 30 s (plus hold_ms) for the result
const DRAG_CLEANUP_MS = 6000; // after DRAG_BUDGET_MS: for the commands still out, and letting go
const isEl = (o) => o.ref != null || o.selector != null || o.text != null;
const elTarget = (o) => ({ ref: o.ref, selector: o.selector, text: o.text });

/** A point end of drag: x, y in the viewport, or on `screenshot`. */
async function dragPoint(s, tabId, o, screenshot) {
  const p = await pointArg(s, tabId, { x: o.x, y: o.y, screenshot });
  const r = await s.lib('at', [{ x: p.x, y: p.y }]);
  return { x: p.x, y: p.y, desc: r.desc, from: p.from, foreign: r.foreign };
}

export async function drag({ tab, s, startedAt = Date.now(), touch }, args) {
  const { from, to } = args;
  const steps = args.steps ?? 10;
  const modifiers = modifierBits(args.modifiers);
  if (args.screenshot != null && s.shots.get(args.screenshot)?.kind === 'page') {
    throw bad(`Screenshot ${args.screenshot} is a full-page one: drag needs both ends in the viewport. Take a viewport screenshot (no full_page) and use its number.`);
  }
  // The extension's own deadlines come before the service gives up waiting (server/src/tools.js):
  // no new input after `deadline`; every command, letting go of the button too, ends by `hard`.
  const deadline = startedAt + DRAG_BUDGET_MS + (args.hold_ms ?? 0);
  const hard = deadline + DRAG_CLEANUP_MS;
  const left = () => Math.max(1, Math.min(10000, hard - Date.now()));
  const before = (await tabSummary(tab.id)).url;
  const w = s.navWatch();
  const newTabs = watchNewTabs(tab.id);
  // A dialog seen during the drag stays seen, even if handle_dialog closes it meanwhile.
  let dialog = s.dialog;
  const offDialog = s.on((m) => { if (m === 'Page.javascriptDialogOpening') dialog ??= s.dialog; });
  /** Wait until no check of the tab's sharing is pending (a new one may start while waiting). */
  const scopeSettled = async () => { while (s.scopeCheck) await s.scopeCheck; };
  /** Why no more input may be sent now (null: it may). Call right after scopeSettled(). */
  const blockedNow = () => {
    if (s.closed) return `cctether no longer has the tab (${endedWhy(s)})`;
    if (dialog) return `${describeDialog(dialog)} opened`;
    if (w.st.committed) return 'the page navigated';
    return null;
  };
  const blocked = async () => { await scopeSettled(); return blockedNow(); };
  const late = () => (Date.now() > deadline ? `it took longer than ${Math.round((DRAG_BUDGET_MS + (args.hold_ms ?? 0)) / 1000)} s` : null);
  const halt = async () => (await blocked()) ?? late();
  const input = async (params) => {
    const r = await s.raceDialog(s.send('Input.dispatchMouseEvent', { modifiers, ...params }, { timeoutMs: left() }));
    if (r.dialog) dialog ??= r.dialog;
    return r;
  };
  const pause = (ms) => Promise.race([sleep(ms), s.dialogSignal]); // a dialog cuts it short
  // What to do about the dialog: handle it, if it is still open.
  const dialogNext = () => (s.dialog ? dialogHint(s.dialog) : 'It has been closed since.');
  // What the page made of the drag (null: it can't say). It tells only once.
  let seen = null;
  let told = false;
  const outcome = async (timeoutMs) => {
    if (!told) {
      seen = await s.lib('dragResult', [], { timeoutMs }).then((r) => { told = true; return r; }, () => null);
      if (s.dragAt && told) s.dragAt.asked = true;
      if (s.dragAt && dragOver(seen, s.dragAt)) s.dragAt = null;
    }
    return seen;
  };
  let pressed = false;
  let released = 'no'; // 'sent' once the release went out, 'yes' once it was answered
  let at = null; // where the mouse is, once pressed
  let done = 0; // steps made
  let stop = null; // why the drag stopped early
  try {
    // Elements first, as they may scroll into view; then points, which refuse if the page scrolled
    // since their screenshot. `to` is measured again, without scrolling, once `from` is in place.
    const toEl = isEl(to) ? await bringIn(s, tab.id, 'point', elTarget(to)) : null;
    const a = isEl(from) ? await bringIn(s, tab.id, 'point', elTarget(from)) : await dragPoint(s, tab.id, from, args.screenshot);
    // Pressing starts something on whatever is there: never on something covering the element.
    if (a.covered) {
      throw new ToolError('no_element', say`Did not drag: ${a.covered} is on top of ${a.desc} at that point, so it would get the press. Close or move what covers it first.`);
    }
    const measureTo = async () => {
      if (toEl) {
        return s.lib('pointNow', [{ ref: toEl.ref, doc: toEl.doc }]).catch((e) => {
          if (e.code === 'no_element') throw new ToolError('no_element', say`${e.message} drag needs both ends in view at once: scroll so that both are visible (or make the viewport bigger with resize_viewport), then try again.`);
          throw e;
        });
      }
      if (to.dx != null) {
        const x = a.x + to.dx;
        const y = a.y + to.dy;
        const r = await s.lib('at', [{ x, y }]);
        return { x, y, desc: r.desc, from: '', foreign: r.foreign };
      }
      return dragPoint(s, tab.id, to, args.screenshot);
    };
    let b = await measureTo();
    if (Math.hypot(b.x - a.x, b.y - a.y) < 2) throw bad('`from` and `to` are the same point: nothing to drag.');

    return await whilePainting(s, tab.id, async () => {
      await foreignDrawn(s, a.foreign, b.foreign);
      await s.lib('dragWatch');
      let why = await halt();
      if (!why) {
        await input({ type: 'mouseMoved', x: a.x, y: a.y, button: 'none' });
        why = await halt();
      }
      // Hovering may have changed the page: `to` as it is now, then `from` must still be the one on
      // top, unchanged and where it was (a screenshot point: the page didn't scroll). Done after any
      // pending check of the tab's sharing, and again if another one started meanwhile.
      while (!why) {
        await scopeSettled();
        const gen = s.scopeGen;
        b = await measureTo();
        if (a.ref != null) {
          const r = await s.lib('pressCheck', [{ ref: a.ref, doc: a.doc, x: a.x, y: a.y, desc: a.desc }]);
          if (r.why) throw new ToolError('no_element', say`Did not drag ${a.desc}: ${r.why} when the mouse went over it. Take a screenshot and check before trying again.`);
        } else if (args.screenshot != null && from.x != null) {
          await pointArg(s, tab.id, { x: from.x, y: from.y, screenshot: args.screenshot }); // refuses if the page scrolled
        }
        if (s.scopeCheck || s.scopeGen !== gen) continue; // a check ran meanwhile: again
        why = blockedNow() ?? late();
        break;
      }
      if (why) {
        const lines = [`Did not drag ${a.desc}: ${why} before the button was pressed.`];
        if (dialog) lines.push(dialogNext());
        return { content: [text(lines.join(' '))] };
      }
      pressed = true;
      s.dragAt = a;
      at = a;
      await input({ type: 'mousePressed', x: a.x, y: a.y, button: 'left', buttons: 1, clickCount: 1 });
      if (args.hold_ms) await pause(args.hold_ms);
      for (let i = 1; i <= steps; i++) {
        stop = await halt();
        if (stop) break;
        const p = { x: a.x + (b.x - a.x) * (i / steps), y: a.y + (b.y - a.y) * (i / steps) };
        await input({ type: 'mouseMoved', x: p.x, y: p.y, button: 'left', buttons: 1 });
        at = p;
        done = i;
        await pause(DRAG_STEP_MS);
      }
      stop ??= await halt();
      if (!stop) {
        released = 'sent';
        const r = await input({ type: 'mouseReleased', x: b.x, y: b.y, button: 'left', buttons: 0, clickCount: 1 });
        s.dragAt = null; // (not before: it may still have been stopped)
        if (r.dialog) stop = `${describeDialog(dialog)} opened as it was released`;
        else released = 'yes';
      }
      await pause(50); // drop and mouseup handlers
      // What follows only adds to the result: skipped when the time is nearly up.
      const room = () => hard - Date.now();
      const live = !s.closed && !w.st.committed && !s.dialog && room() > 1500;
      if (live) await outcome(Math.min(2000, room() - 1000));
      const mods = args.modifiers?.length ? own(` with ${args.modifiers.join('+')} held`) : '';
      const where = (p) => `(${r0(p.x)}, ${r0(p.y)})`;
      const lines = [];
      if (released === 'no') {
        lines.push(say`Started dragging ${a.desc} from ${where(a)}${a.from ?? ''} towards ${where(b)}${mods}, but stopped after ${done} of ${steps} steps, at ${where(at)}: ${stop}.`);
        lines.push(say`The mouse button was not released (no more input was sent to the page).${dialog ? say` ${dialogNext()}` : ''} Check the page with a screenshot.`);
      } else {
        lines.push(say`Dragged ${a.desc} from ${where(a)}${a.from ?? ''} to ${where(b)}${b.from ?? ''}${mods}, in ${steps} step${steps === 1 ? '' : say`s`}. Before the drag, ${b.desc} was at the end point.`);
        if (released === 'sent') lines.push(say`The button release was sent, but ${stop}. ${dialogNext()} Then check the page.`);
      }
      // Only a drag that ended says anything for sure (a cancelled dragstart doesn't start one).
      if (seen?.start && seen.ended) {
        const effect = seen.effect === 'none' ? 'drop effect "none": nothing accepted the drop' : `drop effect ${JSON.stringify(seen.effect)}`;
        lines.push(say`The page handled it as HTML drag and drop: dragstart on ${seen.start}, ${seen.drop ? say`drop on ${seen.drop}` : say`no drop event seen`}, ${effect}.`);
      }
      if (!s.closed && room() > 1500) {
        // Raced with the time left: the drag's own outcome is what must come back in time.
        const left = room() - 1000;
        const note = await Promise.race([
          settle(s, w, tab.id, before, { newTabs, touch, startMs: Math.min(400, left), loadMs: Math.min(10000, left) }).catch(() => ''),
          sleep(left).then(() => ''),
        ]);
        if (note) lines.push(note);
      }
      if (released === 'yes') lines.push(say`Check the result with a screenshot or read_page.`);
      return { content: [text(lines.join(' '))] };
    });
  } catch (e) {
    // Something failed in the middle: if nothing stands in the way and there is time, let go of the
    // button where the mouse is. Not in an HTML drag, where that would be a drop: that is cancelled
    // instead once this call is over (TabSession.freeMouse). Say exactly how far that got.
    if (pressed && e instanceof Error) {
      let note;
      // Is it sure that the page has made no HTML drag of it? (A page that didn't answer may still be about to.)
      const plain = async () => {
        if (e.noAnswer) return false;
        await outcome(1000);
        return !s.dragAt;
      };
      const tooLate = () => hard - Date.now() < 1000;
      if (released === 'sent') {
        note = 'the button release was sent, but its answer did not come, so it may or may not have taken effect';
      } else if (released === 'yes') {
        note = 'the mouse button was released';
      } else if (s.crashed || await blocked() || tooLate()) {
        note = 'the mouse button was not released (no more input was sent to the page)';
      } else if (!(await plain())) {
        note = 'the mouse button was not released (a drag and drop that the page has begun is cancelled instead)';
      } else if (s.crashed || await blocked() || tooLate()) {
        note = 'the mouse button was not released (no more input was sent to the page)';
      } else {
        const ok = await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.y, modifiers, button: 'left', buttons: 0, clickCount: 1 }, { timeoutMs: left() })
          .then(() => true, () => false);
        if (ok) s.dragAt = null;
        note = ok ? `the mouse button was released at (${r0(at.x)}, ${r0(at.y)})` : 'releasing the mouse button failed or was not answered: it may still be held';
      }
      e.account = `The drag stopped after ${done} of ${steps} steps; ${note}. Check the page.`; // kept if tools/index.js words the rest anew
      sayMore(e, ` (${e.account})`);
    }
    throw e;
  } finally {
    offDialog();
    w.stop();
    newTabs.stop();
    // Stop watching (already done unless something failed), if there is time.
    if (!w.st.committed && !s.dialog && !s.closed && hard - Date.now() > 1500) await outcome(1000);
  }
}

// ---- keyboard ----------------------------------------------------------------------------------

const MOD_ALIASES = {
  alt: 'Alt', option: 'Alt', opt: 'Alt',
  ctrl: 'Control', control: 'Control',
  meta: 'Meta', cmd: 'Meta', command: 'Meta', super: 'Meta', win: 'Meta', windows: 'Meta',
  shift: 'Shift',
};
const MOD_DEFS = {
  Alt: { key: 'Alt', code: 'AltLeft', keyCode: 18, location: 1 },
  Control: { key: 'Control', code: 'ControlLeft', keyCode: 17, location: 1 },
  Meta: { key: 'Meta', code: 'MetaLeft', keyCode: 91, location: 1 },
  Shift: { key: 'Shift', code: 'ShiftLeft', keyCode: 16, location: 1 },
};

const k = (key, code, keyCode, txt) => ({ key, code, keyCode, ...(txt ? { text: txt } : {}) });
const NAMED = {
  enter: k('Enter', 'Enter', 13, '\r'), return: k('Enter', 'Enter', 13, '\r'),
  tab: k('Tab', 'Tab', 9),
  escape: k('Escape', 'Escape', 27), esc: k('Escape', 'Escape', 27),
  backspace: k('Backspace', 'Backspace', 8),
  delete: k('Delete', 'Delete', 46), del: k('Delete', 'Delete', 46),
  insert: k('Insert', 'Insert', 45),
  arrowup: k('ArrowUp', 'ArrowUp', 38), up: k('ArrowUp', 'ArrowUp', 38),
  arrowdown: k('ArrowDown', 'ArrowDown', 40), down: k('ArrowDown', 'ArrowDown', 40),
  arrowleft: k('ArrowLeft', 'ArrowLeft', 37), left: k('ArrowLeft', 'ArrowLeft', 37),
  arrowright: k('ArrowRight', 'ArrowRight', 39), right: k('ArrowRight', 'ArrowRight', 39),
  home: k('Home', 'Home', 36), end: k('End', 'End', 35),
  pageup: k('PageUp', 'PageUp', 33), pgup: k('PageUp', 'PageUp', 33),
  pagedown: k('PageDown', 'PageDown', 34), pgdn: k('PageDown', 'PageDown', 34),
  space: k(' ', 'Space', 32, ' '), spacebar: k(' ', 'Space', 32, ' '),
  capslock: k('CapsLock', 'CapsLock', 20), contextmenu: k('ContextMenu', 'ContextMenu', 93),
  numlock: k('NumLock', 'NumLock', 144), scrolllock: k('ScrollLock', 'ScrollLock', 145),
  pause: k('Pause', 'Pause', 19), printscreen: k('PrintScreen', 'PrintScreen', 44),
  plus: k('+', 'Equal', 187, '+'),
};
for (let i = 1; i <= 24; i++) NAMED[`f${i}`] = k(`F${i}`, `F${i}`, 111 + i);

const PUNCT = {
  '`': ['Backquote', 192, '~'], '-': ['Minus', 189, '_'], '=': ['Equal', 187, '+'], '[': ['BracketLeft', 219, '{'],
  ']': ['BracketRight', 221, '}'], '\\': ['Backslash', 220, '|'], ';': ['Semicolon', 186, ':'], "'": ['Quote', 222, '"'],
  ',': ['Comma', 188, '<'], '.': ['Period', 190, '>'], '/': ['Slash', 191, '?'],
};
const DIGIT_SHIFTED = ')!@#$%^&*(';

function charDef(ch, shift) {
  if (/^[a-z]$/i.test(ch)) {
    const up = ch.toUpperCase();
    const t = shift || ch === up ? up : ch.toLowerCase();
    return k(t, `Key${up}`, up.charCodeAt(0), t);
  }
  if (/^\d$/.test(ch)) {
    const t = shift ? DIGIT_SHIFTED[Number(ch)] : ch;
    return k(t, `Digit${ch}`, 48 + Number(ch), t);
  }
  if (PUNCT[ch]) {
    const [code, kc, sh] = PUNCT[ch];
    const t = shift ? sh : ch;
    return k(t, code, kc, t);
  }
  for (const [code, kc, sh] of Object.values(PUNCT)) if (sh === ch) return k(ch, code, kc, ch);
  const d = DIGIT_SHIFTED.indexOf(ch);
  if (d >= 0) return k(ch, `Digit${d}`, 48 + d, ch);
  return { key: ch, code: '', keyCode: 0, text: ch };
}

/** "Control+Shift+K" → { bits, def, label } */
export function parseKey(spec) {
  const raw = String(spec);
  if (!raw.trim() && raw !== ' ') throw bad(say`\`key\` is empty.`);
  let parts;
  if (raw === '+') parts = ['+'];
  else if (raw.endsWith('++')) parts = [...raw.slice(0, -2).split('+'), '+'];
  else parts = raw.split('+');
  const main = parts.pop();
  let bits = 0;
  for (const p of parts) {
    const m = MOD_ALIASES[p.trim().toLowerCase()];
    if (!m) throw bad(say`Unknown modifier ${given(p)} in ${given(raw)}. Use Control, Shift, Alt or Meta (Cmd on a Mac).`);
    bits |= MOD_BITS[m];
  }
  const lower = main.trim().toLowerCase();
  let def;
  if (MOD_ALIASES[lower]) {
    const m = MOD_ALIASES[lower];
    def = MOD_DEFS[m];
    bits &= ~MOD_BITS[m];
    return { bits, def, modifierOnly: m };
  }
  if (main === ' ') def = NAMED.space;
  else if (NAMED[lower]) def = NAMED[lower];
  else if ([...main].length === 1) {
    // With Control/Alt/Meta, "Control+A" means the A key: a lowercase letter unless Shift is held.
    const ch = bits & ~MOD_BITS.Shift ? main.toLowerCase() : main;
    def = charDef(ch, (bits & MOD_BITS.Shift) !== 0);
  }
  else throw bad(say`Unknown key ${given(main)}. Examples: Enter, Tab, Escape, Backspace, ArrowDown, PageDown, F5, a, Control+A, Shift+Tab, Meta+Shift+P.`);
  return { bits, def };
}

// Editing shortcuts that macOS handles in the browser UI layer, so synthetic key events need an
// explicit editing command (CDP Input.dispatchKeyEvent `commands`).
export const MAC_COMMANDS = {
  'Meta+KeyA': ['selectAll'], 'Meta+KeyC': ['copy'], 'Meta+KeyX': ['cut'], 'Meta+KeyV': ['paste'],
  'Meta+KeyZ': ['undo'], 'Meta+Shift+KeyZ': ['redo'],
  'Meta+ArrowLeft': ['moveToBeginningOfLine'], 'Meta+ArrowRight': ['moveToEndOfLine'],
  'Meta+ArrowUp': ['moveToBeginningOfDocument'], 'Meta+ArrowDown': ['moveToEndOfDocument'],
  'Meta+Shift+ArrowLeft': ['moveToBeginningOfLineAndModifySelection'], 'Meta+Shift+ArrowRight': ['moveToEndOfLineAndModifySelection'],
  'Meta+Shift+ArrowUp': ['moveToBeginningOfDocumentAndModifySelection'], 'Meta+Shift+ArrowDown': ['moveToEndOfDocumentAndModifySelection'],
  'Alt+ArrowLeft': ['moveWordLeft'], 'Alt+ArrowRight': ['moveWordRight'],
  'Alt+Backspace': ['deleteWordBackward'], 'Meta+Backspace': ['deleteToBeginningOfLine'],
};

const comboName = (bits, def) => [bits & MOD_BITS.Control && 'Control', bits & MOD_BITS.Meta && 'Meta', bits & MOD_BITS.Alt && 'Alt', bits & MOD_BITS.Shift && 'Shift', def.code]
  .filter(Boolean).join('+');

function macCommands(bits, def) {
  return MAC_COMMANDS[comboName(bits, def)];
}

// Windows and Linux habits that do nothing useful on a Mac. Claude Code often runs on Linux while the
// browser is on a Mac, and on a real test Control+A just silently didn't select anything.
const MAC_INSTEAD = {
  'Control+KeyA': 'Meta+A', 'Control+KeyC': 'Meta+C', 'Control+KeyX': 'Meta+X', 'Control+KeyV': 'Meta+V',
  'Control+KeyZ': 'Meta+Z', 'Control+Shift+KeyZ': 'Meta+Shift+Z', 'Control+KeyY': 'Meta+Shift+Z',
  'Control+ArrowLeft': 'Alt+ArrowLeft', 'Control+ArrowRight': 'Alt+ArrowRight', 'Control+Backspace': 'Alt+Backspace',
};

/** On a Mac: the sentence to add when `pressed` looks like a shortcut from another system, else null. */
export function macHint({ bits, def, modifierOnly }, pressed) {
  const instead = modifierOnly ? null : MAC_INSTEAD[comboName(bits, def)];
  return instead ? say`This browser is on macOS, where ${own(pressed)} isn't an editing shortcut. Did you mean ${own(instead)}?` : null;
}

/** One key event, for TabSession.input. */
function keyEvent(type, def, modifiers, { txt, commands } = {}) {
  const p = {
    type, key: def.key, windowsVirtualKeyCode: def.keyCode, nativeVirtualKeyCode: def.keyCode,
    modifiers, location: def.location ?? 0, autoRepeat: false, isKeypad: false,
  };
  if (def.code) p.code = def.code;
  if (txt) { p.text = txt; p.unmodifiedText = txt; }
  if (commands) p.commands = commands;
  return ['Input.dispatchKeyEvent', p];
}

/** The events of pressing a key or key combination (as parseKey returns it). */
export function comboEvents({ bits, def, modifierOnly }, mac = isMac()) {
  if (modifierOnly) return [keyEvent('rawKeyDown', def, bits | MOD_BITS[modifierOnly]), keyEvent('keyUp', def, bits)];
  const held = ['Control', 'Alt', 'Meta', 'Shift'].filter((m) => bits & MOD_BITS[m]);
  const events = [];
  let cur = 0;
  for (const m of held) {
    cur |= MOD_BITS[m];
    events.push(keyEvent('rawKeyDown', MOD_DEFS[m], cur));
  }
  // With Control/Alt/Meta held the key produces no character (only Shift changes the text).
  const txt = bits & ~MOD_BITS.Shift ? '' : (def.text ?? '');
  events.push(keyEvent(txt ? 'keyDown' : 'rawKeyDown', def, bits, { txt, commands: mac ? macCommands(bits, def) : undefined }));
  events.push(keyEvent('keyUp', def, bits));
  for (const m of held.reverse()) {
    cur &= ~MOD_BITS[m];
    events.push(keyEvent('keyUp', MOD_DEFS[m], cur));
  }
  return events;
}

/** No key is pressed again this close to the end of a call's time: what comes after it takes a while too. */
const KEYS_REST_MS = 3000;
/** What settle() is told about the call: the title before, and how long it may take. */
const settleFrom = (tab, deadline) => ({ beforeTitle: tab.title, deadline, loadMs: Math.max(0, Math.min(10000, Math.floor((deadline - Date.now()) / 100) * 100)) });
const plural = (n, one, many = `${one}s`) => say`${n} ${own(String(n === 1 ? one : many))}`;

export async function pressKey(ctx, args) {
  // Keys scroll and open things: a tab in the background must draw that, or it comes much later.
  return whilePainting(ctx.s, ctx.tab.id, () => pressKeys(ctx, args));
}

async function pressKeys({ tab, s, deadline }, args) {
  const combo = parseKey(args.key);
  const repeat = args.repeat ?? 1;
  const before = await tabSummary(tab.id);
  const w = s.navWatch();
  let done = 0;
  try {
    while (done < repeat) {
      if (done && (w.st.requested || Date.now() > deadline - KEYS_REST_MS)) break;
      const r = await s.input(deadline, comboEvents(combo));
      if (!r.cut) done++;
      if (r.dialog) {
        const lines = done ? [say`Pressed ${own(args.key)}${done > 1 ? say` ${done} times` : ''}.`] : [];
        if (r.cut) lines.push(say`${done ? say`The next time a` : say`Did not press all of ${own(args.key)}: a`} dialog opened before all of its keys were down, and the rest was not sent.`);
        return { content: [text(join([...lines, dialogNote(tab.id, r.dialog)], ' '))] };
      }
    }
    const lines = [done < repeat && w.st.requested ? say`Pressed ${own(args.key)} ${plural(done, 'time')}, not ${repeat}: then the page was on its way to another one, which the rest was not meant for.`
      : done < repeat ? say`Pressed ${own(args.key)} ${plural(done, 'time')}, not ${repeat}: the page answers so slowly that the time for this call ran out. Look at the page before you press it again.`
      : say`Pressed ${own(args.key)}${repeat > 1 ? say` ${repeat} times` : ''}.`];
    const note = await settle(s, w, tab.id, before.url, { startMs: 250, ...settleFrom(before, deadline) });
    if (note) lines.push(note);
    else {
      try {
        const a = await s.lib('active', [], { timeoutMs: 2000 });
        lines.push(a.none ? say`Nothing is focused now.` : say`Focus is on ${a.desc}.`);
      } catch { /* page busy: skip */ }
    }
    const hint = isMac() ? macHint(combo, args.key) : null;
    if (hint) lines.push(hint);
    return { content: [text(join(lines, ' '))] };
  } catch (e) {
    const unsure = e.detached || e.noAnswer;
    if (repeat > 1 && done < repeat && (done || unsure)) {
      e.account = say`${own(args.key)} had been pressed ${done} of ${repeat} times${unsure ? say`; one more may already have taken effect` : ''}.`;
      sayMore(e, say` (${e.account})`); // kept if tools/index.js words the rest anew
    }
    throw e;
  } finally {
    w.stop();
  }
}

// ---- type --------------------------------------------------------------------------------------
//
// What has the focus decides how text goes in and what `clear` may do. typingKind in the page
// library says what it is, for every way of getting here, and is asked again before each step.

/** Some editors (Slate, CKEditor) take over a selection only a moment later. */
const SELECTION_MS = 150;
/** How long an editor may take to show that it was cleared, or that text went in. */
const SHOWN_MS = 1200;

/**
 * Call a function of the page library that changes something: { value }, or { dialog } if the page
 * opened a dialog while it ran (it goes on when the dialog is closed).
 */
async function change(s, fn, args) {
  let sent = false;
  try {
    return { value: await s.lib(fn, [args], { check: () => { sent = true; } }) };
  } catch (e) {
    if (sent && e.code === 'dialog_open' && s.dialog) return { dialog: s.dialog };
    throw e;
  }
}

export async function type(ctx, args) {
  const { tab, s, deadline } = ctx;
  if (args.ref != null && args.selector != null) throw bad(say`Pass \`ref\` or \`selector\`, not both.`);
  const write = args.clear === true || args.text.length > 0;
  const target = { ref: args.ref, selector: args.selector, write };
  const hasTarget = args.ref != null || args.selector != null;
  // Typing is pinned to one element (SPEC §5.2): the one that got the focus for the target, or
  // the focused one. Before each step the focus must still be on it.
  let a;
  // With a target, the focus must be somewhere cctether can see (SPEC §5.2): typing into a frame
  // it can't look into is only done blind, without a target, clear or submit.
  const blindTarget = (desc) => new ToolError('no_element', say`The focus went into a frame cctether can't see into (another site's, sandboxed, or a PDF) when it focused ${desc}, so it can't check where the text would go. Click the field inside it (e.g. at a point of a screenshot), then call type without ref or selector (and without clear or submit).`);
  if (hasTarget) {
    const f = await s.lib('focus', [target]);
    if (f.focused) {
      if (f.blind) throw blindTarget(f.desc);
      a = f;
    } else {
      // Not focusable by script (e.g. a wrapper element): click it like a user would, but only
      // if it is what gets the click, and only accept the focus if it went to it. The element
      // focus() found, by its number: the selector is not looked up again.
      const p = await bringIn(s, tab.id, 'point', { ref: f.target, doc: f.doc });
      if (p.covered) throw new ToolError('no_element', say`Did not click ${p.desc} to focus it: ${p.covered} is on top of it at that point, so it would get the click. Close or move what covers it first.`);
      const m = await moveAndRecheck(ctx, p, say`${p.desc} (to focus it)`);
      if (m.dialog) return { content: [text(say`Moved the mouse onto ${p.desc} to focus it. ${dialogNote(tab.id, m.dialog)}`)] };
      const r = await s.input(deadline, clickEvents(p.x, p.y));
      if (r.dialog) return { content: [text(say`Clicked ${p.desc} to focus it. ${dialogNote(tab.id, r.dialog)}`)] };
      const on = await s.lib('focusedOn', [{ ref: p.ref, doc: p.doc }]);
      if (!on.ok) {
        throw new ToolError('no_element', say`${f.desc} could not be focused: clicking it put the focus on ${on.now}, so cctether typed nothing. Pick an input, textarea or editable element.`);
      }
      if (on.none) throw new ToolError('no_element', say`${f.desc} could not be focused (clicking it did not focus anything), so there is nowhere to type. Pick an input, textarea or editable element.`);
      if (on.blind) throw blindTarget(f.desc);
      a = on;
    }
  } else {
    a = await s.lib('active');
    if (a.none) throw new ToolError('no_element', say`No element is focused. Pass \`ref\` or \`selector\` to say where to type.`);
  }
  const pin = { ref: a.ref, doc: a.doc };
  const { kind, monaco, desc } = await s.lib('pinnedKind', [{ pin, write, when: 'before typing' }]);
  if (kind === 'blind' && (args.clear || args.submit)) {
    throw new ToolError('no_element', say`The focus is in ${desc}, a frame cctether can't see into (another site's, sandboxed, or a PDF), so it can't check what clear or submit would act on. Type without clear and submit (press_key can press Enter).`);
  }
  if (args.clear && kind === 'other') {
    throw new ToolError('no_element', say`${desc} is not a text field, so cctether can't tell what clear would delete there (in a table or a list perhaps everything). Nothing was cleared or typed. Focus the text field itself (a table cell often has to be double-clicked first), or type without clear.`);
  }
  if (args.clear && kind === 'terminal') {
    throw bad(say`${desc}: what can be deleted there is up to the program that runs in it, so clear does nothing. Nothing was typed. Press Control+U (deletes the line, in a shell) or Control+C with press_key, then type without clear.`);
  }
  const chars = kind === 'terminal' ? terminalChars(args.text, desc) : null;
  const t = { ...ctx, desc, kind, monaco, chars, pin };
  // Whether an editor was cleared, and whether it took the text, is read off what it shows: a tab
  // in the background must draw it for that.
  const go = () => typeInto(t, args);
  return kind === 'code' || (kind === 'rich' && args.clear) ? whilePainting(s, tab.id, go) : go();
}

/** Makes the error for a call whose time is over. `done`: what was done until then. */
const late = (done, next = say`Try again.`) => () => new ToolError('timeout', say`${done}: the time for this call ran out, as the page answers slowly. ${next}`);
/** Send nothing more to the page once the time for the call is over. (TabSession.input checks it itself.) */
function inTime(deadline, tooLate) {
  if (Date.now() > deadline) throw tooLate();
}

const press = ({ s, deadline }, key, tooLate) => s.input(deadline, comboEvents(parseKey(key)), { late: tooLate });

async function typeInto(t, args) {
  const { tab, s, deadline, desc, kind, pin } = t;
  const lines = [];
  const answer = (dialog) => {
    if (dialog) lines.push(dialogNote(tab.id, dialog));
    return { content: [text(join(lines, ' '))] };
  };
  let cleared = ''; // what the result says about it
  let emptied = false;
  if (args.clear && kind !== 'date') {
    const c = await clearFocused(t);
    if (c.dialog) {
      lines.push(say`${c.did} Nothing was typed.`);
      return answer(c.dialog);
    }
    cleared = say` (${c.cleared})`;
    emptied = c.emptied;
  }
  const p = await putText({ ...t, submit: args.submit, size: either(plural([...args.text].length, 'character'), say`the text`), to: say`${desc}${cleared}` }, args).catch((e) => {
    throw emptied ? withLoss(e, (field) => say`What ${field} held before is gone: it had been cleared by then.`, desc, say` Whether the new text went in is not known.`) : e;
  });
  lines.push(...p.lines);
  if (p.dialog) {
    if (args.submit) lines.push(say`Enter was not pressed.`);
    return answer(p.dialog);
  }
  if (!args.submit) {
    if (kind === 'date' || kind === 'field' || kind === 'rich') {
      try {
        const v = await s.lib('valueOf', [{ pin, ...(t.quiet && { text: args.text }) }], { timeoutMs: 3000 });
        if (t.quiet) lines.push(heldNote(v.held));
        else if (v.empty && args.text.trim()) lines.push(say`It holds nothing now, so the page may not have taken the text: take a screenshot.`);
        else if (v.value != null) lines.push(say`Its value is now ${q(v.value, 200)}.`); // (none for a password)
      } catch {
        // (An ordinary answer says nothing then. Here the comparison is all there is.)
        if (t.quiet && s.dialog) return answer(s.dialog);
        if (t.quiet) lines.push(heldNote('unknown'));
      }
    }
    return answer();
  }
  const before = await tabSummary(tab.id);
  const w = s.navWatch();
  try {
    // Right before the key: nothing between this check and Enter.
    await lastLook(t, 'checkFocus', { pin, when: 'before pressing Enter (the text was typed)' }).catch((e) => {
      if (e.fromPage && !String(e.said).includes('the text was typed')) e.add(say` The text was typed, but Enter was not pressed.`); // (the field is gone, say)
      throw e;
    });
    const r = await press(t, 'Enter', late(say`The text was typed, but Enter was not pressed`, say`Look at the page, then press it with press_key.`));
    lines.push(say`Pressed Enter.`);
    if (r.dialog) return answer(r.dialog);
    const note = await settle(s, w, tab.id, before.url, { startMs: 500, ...settleFrom(before, deadline) });
    if (note) lines.push(note);
    return answer();
  } finally {
    w.stop();
  }
}

/** For a text from a file: what the field holds now, as the page library compared it (heldNow). */
function heldNote(held) {
  switch (held) {
    case 'same': return say`The field now holds exactly the text from the file.`;
    case 'space': return say`The field now holds the text from the file, but some spaces or line breaks are different.`;
    case 'more': return say`The field now holds the text from the file and something else besides: it may have been there before (pass \`clear\` to replace it), or the page has added it.`;
    case 'cut': return say`The field now holds only the beginning of the text from the file: it may take no more than that.`;
    case 'other': return say`What the field holds now is not the same as the text from the file: the page or the browser has changed it, or did not take it. (A field for a number or an address may only write it another way.) If it matters, look at the page.`;
    case 'empty': return say`The field holds nothing now, so the page may not have taken the text. Look at the page.`;
    default: return say`Whether the field took the text can't be told: cctether could not read what it holds now. Look at the page.`;
  }
}

/**
 * An error that also tells what is gone: gone(name of the field). Was the call cut short, tools/index.js words that
 * anew and keeps only e.account: without the name, which is from the page, and with `more`.
 */
function withLoss(e, gone, desc, more = '') {
  sayMore(e, say` ${gone(desc)}`);
  e.account = say`${gone(say`the field`)}${more}`;
  return e;
}

/**
 * Empty what has the focus. Returns { cleared, emptied } (what to say about it; whether it held anything), or
 * { dialog, did } if the page opened a dialog meanwhile. Throws, with nothing typed, if text is left.
 */
async function clearFocused(t) {
  const { s, deadline, desc, kind, pin } = t;
  const o = { pin, kind, when: 'before clearing' };
  let start;
  for (const until = Date.now() + SHOWN_MS; ;) {
    start = await s.lib('clearStart', [o]);
    if (!start.unread || Date.now() > until) break;
    await s.sleep(50); // an editor that hasn't drawn its lines yet
  }
  if (start.unread) {
    throw new ToolError('no_element', say`cctether can't read what ${desc} shows, so it could not check that clear works there. Nothing was cleared or typed. Use press_key: Control+A (Meta+A if the browser is on macOS), look at a screenshot to see what is selected, then Backspace, then type without clear.`);
  }
  const unseen = start.unseen ? say`; this field can't be seen itself, so take a screenshot of what the page shows` : '';
  const empty = { cleared: say`it was empty already${unseen}` };
  if (!start.len) return empty;
  const nothing = late(say`Nothing was cleared or typed`);
  if (kind !== 'field') {
    if (start.selected) await s.sleep(SELECTION_MS);
    const r = await press(t, isMac() ? 'Meta+A' : 'Control+A', nothing);
    if (r.dialog) return { dialog: r.dialog, did: say`${r.cut ? say`Began to press` : say`Pressed`} the select-all keys in ${desc} to clear it. Nothing was deleted.` };
    await s.sleep(SELECTION_MS);
  }
  if ((await lastLook(t, 'clearReady', o)).nothing) return empty;
  const r = await press(t, 'Backspace', nothing);
  if (r.dialog) return { dialog: r.dialog, did: say`Selected everything in ${desc} and pressed Backspace. Whether it is empty now is not known: look at it once the dialog is closed.` };
  const left = async () => {
    try { return (await s.lib('clearLeft', [{ ...o, when: 'while clearing' }])).left; } catch (e) {
      throw withLoss(e, (field) => say`Backspace had been pressed with everything in ${field} selected, so what it held is most likely gone.`, desc);
    }
  };
  if (kind === 'field') {
    if (!(await left())) return { cleared: say`after clearing it${unseen}`, emptied: true };
    inTime(deadline, late(say`Pressed Backspace in ${desc}, but it still holds something. Nothing was typed`, say`Look at the page before you try again.`));
    const f = await change(s, 'forceClear', { ...o, when: 'while clearing' });
    if (f.dialog) return { dialog: f.dialog, did: say`Emptied ${desc}. Look at it once the dialog is closed: the page may have put something back.` };
    return { cleared: say`after clearing it${f.value.left ? say`, but the page put something back` : ''}${unseen}`, emptied: true };
  }
  for (const until = Date.now() + SHOWN_MS; ;) {
    if (!(await left())) return { cleared: say`after clearing it`, emptied: true };
    if (Date.now() > until) {
      if (kind === 'code' && !(await isDrawn(t))) {
        throw new ToolError('no_element', say`Pressed the select-all keys and Backspace in ${desc}, but the page is not being drawn, so cctether can't see whether it is empty now. Nothing was typed. Take a screenshot.`);
      }
      throw new ToolError('no_element', say`Could not clear ${desc}: it still shows something after select-all and Backspace, so it may be read-only. Nothing was typed. Take a screenshot to see what it holds now.`);
    }
    await s.sleep(50);
  }
}

/**
 * Put the text in, in the way that is right for what has the focus. Returns { lines } (what to say
 * about it) and, if the page opened one meanwhile, { dialog }.
 */
async function putText(t, args) {
  const { s, deadline, desc, kind, pin, size, to } = t;
  const o = { pin, kind, when: 'before typing' };
  const nothing = late(say`Nothing was typed`);
  if (kind === 'terminal') return pressText(t);
  if (kind === 'date' && (args.text || args.clear)) {
    inTime(deadline, nothing);
    const r = await change(s, 'setDate', { ...o, text: args.text });
    return { dialog: r.dialog, lines: [args.text ? say`Set ${desc} to ${t.quiet ? say`the text from the file` : either(given(args.text), say`the given value`)}.` : say`Cleared ${desc}.`] };
  }
  if (!args.text) return { lines: [say`Typed ${size} into ${to}.`] };
  const manyLines = /[\r\n]/.test(args.text);
  if (kind === 'code') return putCode(t, args.text, o, nothing, t.monaco && manyLines);
  await lastLook(t, 'checkReady', o);
  const r = await insertText(t, args.text, nothing);
  if (r.dialog) return { dialog: r.dialog, lines: [say`Sent ${size} to ${to}. Look at what it holds once the dialog is closed.`] };
  const lines = [say`Typed ${size} into ${to}.`];
  if (kind === 'blind') {
    lines.push(say`It is inside a frame cctether can't see into, so it can't check where the text went or what the field shows now; take a screenshot.`);
    if (manyLines) lines.push(say`If it is a code editor, it may have indented the lines itself or added brackets. If it is a terminal, the line breaks may be missing: send it line by line there, and press Enter with press_key.`);
  } else if (kind === 'other') lines.push(say`Note: it is not a text field, so the text may not have gone anywhere; check with read_page.`);
  return { lines };
}

/** Is the page drawn at all? If not (on a busy computer, for one), that nothing changed in it says nothing. */
const isDrawn = async ({ s, deadline }) => Date.now() < deadline && s.lib('drawn').catch((e) => { if (e.detached) throw e; return false; });

async function insertText({ s, deadline, desc, submit }, value, tooLate) {
  const from = Date.now();
  try {
    return await s.input(deadline, [['Input.insertText', { text: value }]], { late: tooLate, maxMs: 20000 });
  } catch (e) {
    if (e.noAnswer) {
      e.noAnswer = false; // said here, and better
      e.say(say`The page did not answer within ${Math.round((Date.now() - from) / 1000)} s while the text went into ${desc}. All of it may still arrive (many lines take long): wait a moment and read the field before you type anything again.${submit ? say` Enter was not pressed.` : ''}`);
    }
    throw e;
  }
}

/**
 * Text into a code editor. Its hidden input doesn't tell what became of it, but the lines the
 * editor shows do: they must have changed. asPaste: several lines into Monaco, which takes typed
 * text as single key presses, so it indents every line itself and adds closing brackets. It takes
 * a paste as it is.
 */
async function putCode(t, value, o, tooLate, asPaste) {
  const { s, deadline, desc, pin, size, to } = t;
  await s.lib('drawn'); // so that what changes from here on is the text's doing
  inTime(deadline, tooLate);
  let pasted = false;
  if (asPaste) {
    const r = await change(s, 'pasteInto', { ...o, text: value });
    if (r.dialog) return { dialog: r.dialog, lines: [say`Handed ${size} to ${to} as one paste. Look at what it shows once the dialog is closed.`] };
    pasted = r.value.taken;
  }
  if (!pasted) {
    await lastLook(t, 'codeBefore', o);
    const r = await insertText(t, value, tooLate);
    if (r.dialog) return { dialog: r.dialog, lines: [say`Sent ${size} to ${to}. Look at what it shows once the dialog is closed.`] };
  }
  const rows = value.replace(/(\r\n?|\n)$/, '').split(/\r\n?|\n/);
  const last = pasted ? rows.findLast((l) => l.trim())?.trim() : null;
  let now = null;
  for (const until = Date.now() + SHOWN_MS; ;) {
    // (The text can lead away from the editor, or close it.)
    now = await s.lib('codeAfter', [{ pin, last }]).catch((e) => { if (e.detached) throw e; return { unread: true }; });
    if ((now.changed && (now.last || !last)) || now.unread || Date.now() > until) break;
    await s.sleep(30);
  }
  if (!now.changed && !now.unread && !(await isDrawn(t))) now = { unread: true };
  const note = asPaste && !pasted ? say` It did not take a paste, so this went in like typing: it may have indented the lines itself or added brackets.` : '';
  if (now.unread) return { lines: [say`Sent ${size} to ${to}.${note} cctether can't read what it shows now: take a screenshot.`] };
  if (now.changed) {
    return { lines: [pasted ? say`Pasted ${size}${either(say` (${plural(rows.length, 'line')})`, '')} into ${to} as one block${now.last ? say`; it shows the last line` : ''}.` : say`Typed ${size} into ${to}.${note}`] };
  }
  const same = say`but the lines it shows are the same as before, so it may be read-only`;
  if (pasted) throw new ToolError('no_element', say`Handed ${size} to ${desc} as one paste, ${same}. Take a screenshot before you try again.`);
  return { lines: [say`Sent ${size} to ${to}, ${same} (or the text only went over a bracket the editor had added). Take a screenshot.${note}`] };
}

const TERMINAL_MAX = 2000;
const TERMINAL_BATCH = 100;

/** Characters that arrive only as the key they stand for. All others go by their text, control characters too. */
const TERMINAL_KEYS = { '\n': NAMED.enter, '\t': NAMED.tab, '\x7f': NAMED.backspace };

/** The characters to press in a terminal, line breaks as \n. Throws for what can't be pressed. */
function terminalChars(value, desc) {
  const chars = [...value.replace(/\r\n?/g, '\n')];
  const no = (why) => bad(say`Nothing was typed. ${desc} gets text as key presses, ${why}`);
  if (chars.some((c) => c.length > 1 || (c >= '\ud800' && c <= '\udfff'))) throw no(say`which can't carry emoji and other characters outside the basic plane. Write them another way (e.g. as escapes in the command).`);
  if (chars.length > TERMINAL_MAX) throw no(say`so at most ${TERMINAL_MAX} characters per call${either(say` (this has ${chars.length})`, '')}. Send it in parts, or put it into a file on that computer another way.`);
  return chars;
}

/**
 * Text into a terminal built on xterm.js, as real key presses. With its screen reader support on
 * it ignores inserted text, and otherwise it loses the line breaks in it. The events go out
 * without waiting for each answer, up to the next line break and at most TERMINAL_BATCH at a time;
 * in between it is checked that they still go where they should.
 */
async function pressText(t) {
  const { s, deadline, desc, kind, pin, chars } = t;
  let sent = 0;
  let batch = 0; // the last ones sent
  const total = chars.length;
  // (The text can be from a file: how long it is, is not told in careful mode.)
  const soFar = () => either(say`${sent} of ${plural(total, 'character')} had been sent as key presses`, say`A part of the text had been sent as key presses`);
  const check = () => lastLook(t, 'checkReady', { pin, kind, when: sent ? 'typing' : 'before typing' });
  try {
    while (sent < total) {
      await check();
      const nl = chars.indexOf('\n', sent) + 1 || total;
      const part = chars.slice(sent, Math.min(nl, sent + TERMINAL_BATCH));
      const events = part.flatMap((c) => {
        const def = TERMINAL_KEYS[c] ?? { key: c, code: '', keyCode: 0, text: c };
        return [keyEvent(def.text ? 'keyDown' : 'rawKeyDown', def, 0, { txt: def.text }), keyEvent('keyUp', def, 0)];
      });
      const begins = () => { batch = part.length; sent += batch; };
      const r = await s.input(deadline, events, { together: true, late: late(say`Stopped typing`, ''), begins });
      if (r.dialog) return { dialog: r.dialog, lines: [say`Typing into ${desc} stopped: ${soFar()}. Look at the terminal before you send the rest.`] };
    }
    if (total) await check();
  } catch (e) {
    const where = batch && e.fromPage ? either(say`, the last ${batch} of them perhaps not to the terminal`, say`, the end of it perhaps not to the terminal`) : '';
    e.account = say`${soFar()}${where}. Look at the terminal (screenshot) before you send the rest.`; // kept if tools/index.js words the rest anew
    if (sent) {
      sayMore(e, say` ${e.account}`);
      e.noAnswer = false; // says all there is to say
    }
    throw e;
  }
  const count = (c) => chars.filter((x) => x === c).length;
  const keys = [[count('\n'), say`line break`, say`Enter`], [count('\t'), say`tab`, say`the Tab key`]].filter(([n]) => n).map(([n, name, key]) => say`${plural(n, name)} as ${key}`);
  return { lines: [total ? say`Sent ${either(plural(total, 'character'), say`the text`)} to ${desc} as key presses${keys.length ? either(say` (${join(keys, ', ')})`, '') : ''}. cctether can't see what the program in the terminal did with them: take a screenshot.` : say`Typed ${either(say`0 characters`, say`the text`)} into ${desc}.`] };
}

// ---- scroll ------------------------------------------------------------------------------------

function scrollSummary(st) {
  const p = st.page;
  return say`Page scroll position: x=${p.x}, y=${p.y} (max x=${p.maxX}, max y=${p.maxY}; viewport ${p.vw}×${p.vh}).`;
}

/** The first area of the chain (innermost first) whose position differs, or null. */
const movedArea = (a, b) => a.chain.find((c, i) => b.chain[i] && (c.top !== b.chain[i].top || c.left !== b.chain[i].left)) ?? null;
const sameScroll = (a, b) => a.page.x === b.page.x && a.page.y === b.page.y && !movedArea(a, b);

/** How long a movement may take: smooth wheel scrolling 0.2 s, that of some sites more than a second. */
const REST_MS = 3000;

export async function scroll(ctx, args) {
  // A tab in the background draws hardly anything: the wheel would move it only after the answer,
  // under the next call's hands.
  return whilePainting(ctx.s, ctx.tab.id, () => scrollNow(ctx, args));
}

/** Call a function of the page library that waits for the page to stand still. */
const rest = ({ s, deadline }, fn, arg, max = REST_MS) => {
  const left = Math.max(0, deadline - Date.now());
  const ms = Math.min(max, left);
  return s.lib(fn, [{ ...arg, ms }], { timeoutMs: Math.min(ms + 5000, left + 1000) });
};

async function scrollNow(ctx, args) {
  const { tab, s, deadline } = ctx;
  const hasEl = isEl(args);
  checkElementArgs(args);
  if (hasEl && (args.x != null || args.y != null || args.screenshot != null)) throw bad(say`Pass either an element (\`ref\`, \`selector\`, \`text\`) or a point (\`x\`, \`y\`), not both.`);
  if (hasEl && args.direction == null) {
    let r = await bringIn(s, tab.id, 'scrollTo', elTarget(args));
    let st = await rest(ctx, 'scrolledTo', { ref: r.ref, doc: r.doc }, 1000);
    if (st.at && !st.seen && !st.hidden) { // something else was still moving the page
      r = await bringIn(s, tab.id, 'scrollTo', { ref: r.ref, doc: r.doc });
      st = await rest(ctx, 'scrolledTo', { ref: r.ref, doc: r.doc }, 1000);
    }
    let done = say`Scrolled ${r.desc} into view; its centre is now at (${st.at?.x}, ${st.at?.y}).`;
    if (!st.at) done = say`Scrolled ${r.desc} into view; the page has taken it out or replaced it since, so find it again.`;
    else if (st.hidden) done = say`Did not scroll to ${r.desc}: the page hides it, so it has no place there.`;
    else if (!st.seen) done = say`Tried to scroll ${r.desc} into view, but it is not in the viewport: something else moves the page or it, or cuts it off. Its centre is now at (${st.at.x}, ${st.at.y}).`;
    return { content: [text(say`${done} ${scrollSummary(st)}`)] };
  }
  const dir = args.direction ?? 'down';
  let x;
  let y;
  let target = elTarget(args);
  // Find the point, and the scrolling areas there. Those are found once: afterwards the same areas are
  // read again (the content under the point moves, so asking the point again could name other areas).
  const aim = async () => {
    if (hasEl) {
      const p = await bringIn(s, tab.id, 'point', target);
      target = { ref: p.ref, doc: p.doc };
      ({ x, y } = p);
    } else if (args.x != null || args.y != null || args.screenshot != null) {
      ({ x, y } = await pointArg(s, tab.id, args));
      await s.lib('at', [{ x, y }]); // validates the point
    } else {
      const m = await s.lib('metrics');
      x = Math.floor(m.vw / 2);
      y = Math.floor(m.vh / 2);
    }
    return s.lib('wheelWatch', [{ x, y }]);
  };
  // Up to 157 Chrome takes the way the wheel turns in px at 100 % zoom, since 158 in CSS px (as it
  // always did the point).
  const zoom = chromiumMajor() < 158 ? await pageZoom(tab.id) : 1;
  const before = await lookDrawn(s, aim);
  const again = { chain: before.chain.map((c) => c.ref), doc: before.doc };
  const vertical = dir === 'up' || dir === 'down';
  const amount = args.amount ?? Math.max(1, Math.round((vertical ? before.page.vh : before.page.vw) * 0.8));
  const dx = vertical ? 0 : dir === 'left' ? -amount : amount;
  const dy = vertical ? (dir === 'up' ? -amount : amount) : 0;
  const wheel = await s.input(deadline, [mouse('mouseWheel', x, y, { deltaX: dx * zoom, deltaY: dy * zoom })]);
  if (wheel.dialog) throw dialogError(tab.id, wheel.dialog);
  let after = await rest(ctx, 'wheelRest', { ...again, from: before.from });
  if (after.pdf) return { content: [text(say`Turned the mouse wheel ${dir} by ${amount} px over the PDF. cctether can't see how far it has scrolled: take a screenshot.`)] };
  const { still, user } = after;
  const unseen = !after.lost && user && sameScroll(after, before); // that took the wheel, not what cctether can see
  // Nothing moved: scroll with script instead (not if an area is gone: what to move is unclear).
  if (!after.lost && !user && sameScroll(after, before) && Date.now() < deadline) {
    const left = () => ({ timeoutMs: Math.max(1, Math.min(10_000, deadline + 1000 - Date.now())) });
    const done = await s.lib('scrollByJs', [{ ...again, dx, dy }], { ...left(), check: () => inTime(deadline, tooLateError) });
    after = await s.lib('scrollState', [again], left());
    if (!done) after.lost = true;
  }
  const lines = [];
  const inner = after.lost ? null : movedArea(after, before);
  if (after.doc !== before.doc) {
    lines.push(say`The page navigated or reloaded while scrolling; take a screenshot to see where things are now.`);
  } else if (after.lost) {
    lines.push(say`The scrolling area at (${r0(x)}, ${r0(y)}) changed or went away while scrolling; take a screenshot to see where things are now.`);
  } else if (unseen) {
    lines.push(say`cctether saw nothing scroll, but at (${r0(x)}, ${r0(y)}) is ${user}: it may have reacted. Take a screenshot to see. To scroll the page itself, pass a point (x, y) next to it.`);
  } else if (sameScroll(after, before)) {
    lines.push(say`Nothing scrolled ${own(dir)}: the page${before.chain.length ? say` and the scrollable areas at that point are` : say` is`} already at the ${{ up: 'top', down: 'bottom', left: say`left edge`, right: say`right edge` }[dir]}, or the area at (${r0(x)}, ${r0(y)}) can't scroll.`);
  } else if (inner) {
    lines.push(say`Scrolled ${own(dir)} inside ${inner.desc}: its scroll position is now top=${inner.top}, left=${inner.left} (max top=${inner.maxTop}, max left=${inner.maxLeft}).`);
  } else {
    const moved = vertical ? Math.abs(after.page.y - before.page.y) : Math.abs(after.page.x - before.page.x);
    lines.push(say`Scrolled ${own(dir)} ${moved} px.`);
  }
  if (!still && !sameScroll(after, before)) lines.push(say`It is still moving.`);
  lines.push(scrollSummary(after));
  return { content: [text(join(lines, ' '))] };
}

// ---- select_option -----------------------------------------------------------------------------

export async function selectOption(ctx, args) {
  const { tab, s, deadline } = ctx;
  if (args.ref != null && args.selector != null) throw bad(say`Pass \`ref\` or \`selector\`, not both.`);
  if (args.ref == null && args.selector == null) throw bad(say`Pass \`ref\` or \`selector\` for the dropdown.`);
  const values = Array.isArray(args.value) ? args.value : [args.value];
  const t = await s.lib('ddTarget', [{ ref: args.ref, selector: args.selector }]);
  if (!t.native) return customSelect(ctx, t, values);
  inTime(deadline, tooLateError);
  // The select ddTarget found, by its number: the selector is not looked up a second time.
  const did = await change(s, 'selectOption', { ref: t.ref, doc: t.doc, values });
  if (did.dialog) {
    return { content: [text(say`Tried to select ${join(values.map((v) => given(v)), ', ')} in ${t.desc}. ${dialogNote(tab.id, did.dialog)} Then check what is selected before you select anything again.`)] };
  }
  const r = did.value;
  if (!r.matched) {
    const list = join(r.options.map((o) => say`value=${q(o.value, Infinity)} label=${q(o.label, Infinity)}${o.disabled ? say` (disabled)` : ''}`), '\n');
    throw new ToolError('not_found', say`No option of ${r.desc} matches ${join(values.map((v) => given(v)), ', ')} (by value or label). Options${r.total > r.options.length ? say` (first ${r.options.length} of ${r.total})` : ''}:\n${untrusted(list || '(none)')}`);
  }
  const lines = [say`Selected ${join(r.chosen.map((c) => q(c)), ', ') || say`(nothing)`} in ${r.desc}.`];
  if (r.unmatched.length) lines.push(say`Not found (by value or label): ${join(r.unmatched.map((v) => given(v)), ', ')}.`);
  if (!r.multiple && values.length > 1) lines.push(say`It is a single-choice <select>, so only the first match was used.`);
  return { content: [text(join(lines, ' '))] };
}

const OPEN_WAIT_MS = 2000;
const SETTLE_MAX_MS = 1000;
const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
/** What the page's shownValue() leaves out. */
const ZERO_WIDTH = /[\u200b-\u200d\ufeff]/g;

const optionLine = (o) => say`[${o.ref}] option ${q(o.label, Infinity)}${o.value != null && o.value !== o.label ? say` value=${q(o.value, Infinity)}` : ''}${o.selected ? say` selected` : ''}${o.disabled ? say` disabled` : ''}`;

function optionList(options, max = 30) {
  const lines = options.slice(0, max).map(optionLine);
  if (options.length > max) lines.push(say`… and ${options.length - max} more`);
  return untrusted(join(lines, '\n') || '(none)');
}

/**
 * select_option on an element that declares it is a dropdown (SPEC §5.2): open it with a real
 * click if needed, find the option in the list it names (aria-controls / aria-owns) or holds, and
 * click that option with a real click. Never guesses which list belongs to it.
 */
async function customSelect(ctx, t, values) {
  if (values.length !== 1) throw bad(say`${t.desc} is a custom dropdown: pass one value per call.`);
  // A background tab draws no frames, so opening and closing animations would not move on (and
  // input is slow): keep it painting for the whole call.
  return whilePainting(ctx.s, ctx.tab.id, () => pickCustom(ctx, t, values[0]));
}

async function pickCustom(ctx, t, value) {
  const { tab, s, deadline } = ctx;
  let opened = false;
  if (!t.list && !t.expanded) {
    const p = await bringIn(s, tab.id, 'openPoint', { ref: t.ref, doc: t.doc });
    if (p.covered && !p.own) throw new ToolError('no_element', say`Did not open ${t.desc}: ${p.covered} is on top of it. Close what covers it first.`);
    const m = await s.input(deadline, [mouse('mouseMoved', p.x, p.y)]);
    if (m.dialog) return { content: [text(say`Moved the mouse onto ${t.desc}, but did not click. ${dialogNote(tab.id, m.dialog)}`)] };
    const now = await lastLook(ctx, 'openCheck', { ref: p.ref, doc: p.doc });
    if (now.came) {
      throw new ToolError('no_element', say`Did not open ${t.desc}: ${now.came} came on top of it when the mouse went over it. `
        .and`Take a screenshot; it can be opened by a click at a point that is free, and then select_option goes on.`);
    }
    const r = await s.input(deadline, clickEvents(now.x, now.y));
    if (r.dialog) return { content: [text(say`Clicked ${t.desc} to open it. ${dialogNote(tab.id, r.dialog)}`)] };
    opened = true;
  }
  // The list may be rendered a moment later, and many widgets name it only once it is open.
  let list;
  for (const until = Date.now() + (opened ? OPEN_WAIT_MS : 0); ;) {
    list = await s.lib('ddOptions', [{ ref: t.ref, doc: t.doc }]);
    if (list.total || Date.now() >= until) break;
    await sleep(100);
  }
  const did = opened ? say`Opened ${t.desc}` : say`${capital(t.desc)} is open`;
  if (!list.total) {
    const vis = await s.lib('visibleOptions', [{ limit: 30 }]);
    const why = list.named
      ? say`the list it names (aria-controls / aria-owns) has no visible options (some widgets render options elsewhere, or only a few at a time)`
      : say`it does not say which list belongs to it (no aria-controls or aria-owns, and no options inside it)`;
    throw new ToolError('not_found', say`${did}, but ${why}, so cctether did not pick an option. It is left open. `
      .and`${vis.total
        ? say`Options visible on the page now${vis.total > vis.lines.length ? say` (first ${vis.lines.length} of ${vis.total})` : ''}; click the right one with click and its ref:\n${untrusted(join(vis.lines, '\n'))}`
        : say`No option-like elements are visible on the page: take a screenshot, then click the option with click and text.`}`);
  }
  const m = await s.lib('ddPick', [{ ref: t.ref, doc: t.doc, value }]);
  if (!m.option) {
    const more = (shown, total) => (total > shown ? say`\n… and ${total - shown} more` : '');
    throw new ToolError('not_found', m.many
      ? say`${m.count} options of ${t.desc} ${m.how} (${given(value)}), so cctether did not pick one; click the right one with click and its ref. ${opened ? say`It is left open. ` : ''}Matching options:\n${optionList(m.many)}${more(m.many.length, m.count)}`
      : say`No option of ${t.desc} matches ${given(value)} (by value or label). ${opened ? say`It is left open. ` : ''}Options${m.total > m.options.length ? say` (first ${m.options.length} of ${m.total})` : ''}:\n${optionList(m.options)}`);
  }
  const o = m.option;
  if (o.disabled) throw new ToolError('not_found', say`The option ${q(o.label)} of ${t.desc} is disabled.`);
  if (o.selected && m.multi) {
    return { content: [text(say`${q(o.label)} is already selected in ${t.desc} (clicking it again would deselect it), so nothing was clicked.`)] };
  }
  // A list that is still opening (a menu growing or fading in) often ignores clicks: wait until
  // it has settled (seen on a real MUI Select: 0.17 s and 0.25 s transitions).
  for (const until = Date.now() + SETTLE_MAX_MS; ;) {
    const { left } = await s.lib('ddSettling', [{ ref: o.ref, doc: t.doc }]);
    if (!left || Date.now() >= until) break;
    await sleep(Math.min(left + 20, until - Date.now()));
  }
  // Scroll the option into view (also inside the list), move the mouse onto it, and check again
  // that it is the option that is there (hover effects can move or cover things) before pressing.
  const p2 = await bringIn(s, tab.id, 'point', { ref: o.ref, doc: t.doc });
  if (p2.covered) throw new ToolError('no_element', say`Did not click the option ${q(o.label)}: ${p2.covered} is on top of it.`);
  const m2 = await moveAndRecheck(ctx, p2, say`the option ${q(o.label)}`);
  if (m2.dialog) return { content: [text(say`Moved the mouse onto the option ${q(o.label)} of ${t.desc}. ${dialogNote(tab.id, m2.dialog)}`)] };
  const before = await tabSummary(tab.id); // before the last check: nothing may come between it and the press
  // Last check, in one go right before pressing: the value still picks this same option, it is
  // still not selected if selecting again would deselect it, and it is on top at that point.
  const fin = await lastLook(ctx, 'ddFinal', { ref: t.ref, doc: t.doc, value, opt: o, x: p2.x, y: p2.y });
  if (!fin.same) {
    throw new ToolError('no_element', say`Did not click the option ${q(o.label)}: the list changed when the mouse went over it${fin.now ? say` (the value now picks ${q(fin.now.label)}${fin.now.disabled ? say`, disabled` : ''})` : ''}. Take a screenshot and check before trying again.`);
  }
  if (fin.multi && fin.selected) {
    return { content: [text(say`${q(o.label)} became selected in ${t.desc} when the mouse went over it (clicking it would deselect it), so nothing was clicked.`)] };
  }
  if (!fin.onTop) throw new ToolError('no_element', say`Did not click the option ${q(o.label)}: ${fin.hit} is on top of it now.`);
  const w = s.navWatch();
  try {
    const r = await s.input(deadline, clickEvents(p2.x, p2.y));
    const head = say`${opened ? say`Opened ${t.desc} and clicked` : say`Clicked`} its option ${q(o.label)}.`;
    if (r.dialog) return { content: [text(say`${head} ${dialogNote(tab.id, r.dialog)}`)] };
    const note = await settle(s, w, tab.id, before.url, { startMs: 150, ...settleFrom(before, deadline) });
    if (note) return { content: [text(say`${head} ${note}`)] };
    // Read back what the dropdown shows, so a retry doesn't click again blindly; and wait for its
    // list to finish closing (a closing menu or backdrop would cover it for the next call).
    let now = null;
    const until = Date.now() + 1000;
    for (;;) {
      try { now = await s.lib('ddShown', [{ ref: t.ref, doc: t.doc }], { timeoutMs: 2000 }); } catch { now = null; }
      const done = !now || now.gone || (norm(now.shown).toLowerCase().includes(norm(o.label.replace(ZERO_WIDTH, '')).toLowerCase()) && (m.multi || (!now.expanded && !now.covered)));
      if (done || Date.now() >= until) break;
      await sleep(80);
    }
    let after;
    if (!now) after = say`Could not read what the dropdown shows now; check with a screenshot before trying again.`;
    else if (now.gone) after = say`The dropdown is no longer on the page; check with a screenshot before trying again.`;
    else after = say`It now shows ${now.shown ? q(now.shown, 200) : say`nothing`}${now.expanded ? say` and is still open` : ''}.`;
    return { content: [text(say`${head} ${after}`)] };
  } finally {
    w.stop();
  }
}
