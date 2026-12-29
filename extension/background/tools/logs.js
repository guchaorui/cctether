// console_messages, network_requests, handle_dialog: read the per-tab buffers kept by
// debugger.js, and close JS dialogs.

import { ToolError } from './errors.js';
import { clip, fmtBytes, fmtTime, utcOffset } from './util.js';
import { say, join, own, q, untrusted } from '../said.js';
import { CdpError, detachedError, describeDialog, dialogHint, CONSOLE_MAX, NETWORK_MAX } from '../debugger.js';
import { closingTab } from './browser.js';
import { settle } from './input.js';
import { safeHeaders, fmtExpiry, readableBody } from '../netinfo.js';

const text = (t) => ({ type: 'text', text: t });

/** After a wait: the call ends here if the user has paused cctether or taken the tab back meanwhile. */
function stopIfTaken(s) {
  if (s.taken) throw detachedError(s.tabId, s.endReason);
}

function sinceNote(s) {
  return `cctether records a tab's messages and requests only while it is attached to the tab (this time since ${fmtTime(s.attachedAt)})`;
}

/** About how much one list may hold: more would crowd out everything else Claude is working with. */
const LIST_CHARS = 30000;

/** The newest of these lines (oldest first) that fit into one answer, at least one. */
function newestFitting(lines) {
  let from = lines.length;
  for (let room = LIST_CHARS; from > 0; from--) {
    room -= lines[from - 1].length + 1;
    if (room < 0 && from < lines.length) break;
  }
  return lines.slice(from);
}

const olderOnes = (n) => `${n} older one${n === 1 ? '' : 's'}`;
/** What isn't shown because of the size limit (n > 0), and how to get at it (null: it has just been cleared). */
const leftOut = (n, how) => ` ${olderOnes(n)} ${n === 1 ? 'was' : 'were'} left out, because one answer holds about ${LIST_CHARS.toLocaleString('en-US')} characters${how ? `: use ${how} to see ${n === 1 ? 'it' : 'them'}` : ''}.`;
/** What a full buffer dropped before anybody asked (n > 0). */
const gone = (n, what, max) => ` The ${what} keeps the newest ${max}: ${olderOnes(n)} ${n === 1 ? 'is' : 'are'} gone`;
/** The same when nothing matched. A reload, the usual advice, would only push it out again. */
const maybeGone = (n, what, max, items) => `${gone(n, what, max)}, and what you are looking for may have been among them. To catch it, clear the ${what} (clear: true), repeat the step, and look again before ${max} more ${items} come in.`;
/** The sentence after a clear; n: how many went that are not in this answer. */
const cleared = (n, what, items) => `The ${what} was cleared${n > 0 ? `, also of the ${n === 1 ? `one ${items.slice(0, -1)}` : `${n} ${items}`} not shown here` : ''}.`;

/** An address (maybe with ":line") as shown: a long one is cut, the line number stays. */
function shownWhere(where) {
  const line = /:\d+$/.exec(where)?.[0] ?? '';
  return clip(where.slice(0, where.length - line.length), 300) + line;
}

// ---- console_messages --------------------------------------------------------------------------

export async function consoleMessages({ tab, s }, args) {
  const level = args.level ?? 'all';
  const limit = args.limit ?? 50;
  const pat = args.pattern?.toLowerCase();
  await s.settled();
  stopIfTaken(s);
  let list = s.console;
  if (level === 'error') list = list.filter((e) => e.level === 'error');
  else if (level === 'warning') list = list.filter((e) => e.level === 'error' || e.level === 'warning');
  if (pat) list = list.filter((e) => `${e.source}: ${e.text} ${e.where}`.toLowerCase().includes(pat));
  const all = s.console.length;
  const lost = s.consoleDropped;
  if (args.clear) {
    s.console = [];
    s.consoleDropped = 0;
  }
  const filters = [level !== 'all' && `level ${level}`, pat && `containing ${q(args.pattern, 100)}`].filter(Boolean).join(', ');
  if (!list.length) {
    const why = `No console messages${filters ? ` match (${filters})` : ''} in tab ${tab.id}.`;
    const next = lost ? maybeGone(lost, 'buffer', CONSOLE_MAX, 'messages')
      : ` ${sinceNote(s)}; earlier messages of the current page are included when Chrome still has them. To capture everything from the start, reload the page (navigate with action: "reload").`;
    return { content: [text(`${why}${next}${args.clear ? ` ${cleared(all, 'buffer', 'messages')}` : ''}`)] };
  }
  const asked = list.slice(-limit).map((e) => `${fmtTime(e.t)} ${e.level} ${e.source}: ${e.text.replace(/\n/g, '\n    ')}${e.where ? ` (${shownWhere(e.where)})` : ''}`);
  const lines = newestFitting(asked);
  const head = `${lines.length} of ${list.length} console message${list.length === 1 ? '' : 's'}${filters ? ` (${filters})` : ''} in tab ${tab.id}, oldest first.`
    + `${lines.length < asked.length ? leftOut(asked.length - lines.length, args.clear ? null : 'pattern or level') : ''}${lost ? `${gone(lost, 'buffer', CONSOLE_MAX)}.` : ''} Times are browser-local (${utcOffset()}).`;
  return { content: [text(`${head}\n${untrusted(lines.join('\n'))}${args.clear ? `\n${cleared(all - lines.length, 'buffer', 'messages')}` : ''}`)] };
}

// ---- network_requests --------------------------------------------------------------------------

const BODY_MAX = 20000;
const COOKIES_SHOWN = 50;

function statusOf(e) {
  if (e.failed) return `FAILED ${e.errorText || ''}`.trim();
  if (e.status != null) return String(e.status);
  return e.worker ? 'not reported (worker script)' : 'pending';
}

function durationOf(e) {
  // (What Chrome had loaded in advance ended before it was asked for.)
  return e.endTs != null && e.startTs != null ? `${Math.max(0, Math.round((e.endTs - e.startTs) * 1000))} ms` : '';
}

function listLine(e) {
  const bits = [`#${e.id}`, e.method, statusOf(e), e.type, clip(e.url, 300)];
  const extra = [];
  if (e.size != null) extra.push(fmtBytes(e.size));
  const d = durationOf(e);
  if (d) extra.push(d);
  if (e.fromCache) extra.push('cache');
  if (e.redirectedTo) extra.push('redirect');
  if (e.worker && e.status != null) extra.push('worker script');
  return `${bits.join(' ')}${extra.length ? ` (${extra.join(', ')})` : ''}`;
}

// Headers are redacted when recorded (netinfo.js); safeHeaders is a safety net.
function headerLines(h) {
  const entries = Object.entries(safeHeaders(h));
  if (!entries.length) return ['  (none recorded)'];
  return entries.flatMap(([k, v]) => String(v).split('\n').map((line) => `  ${k}: ${line}`));
}

/** Why only the provisional headers are known (dir: 'sent' or 'received'). */
function provisionalWhy(e, dir) {
  if (e.extraLost) return 'cctether couldn\'t match Chrome\'s report to this request (it saw only part of it, e.g. it started recording in the middle)';
  if (e.fromServiceWorker) return 'a service worker answered it';
  if (e.worker) return "this is a worker's own script, which Chrome reports to the worker";
  if (e.extraNone) return e.fromCache ? 'it came from the browser cache, so nothing went over the network' : 'Chrome says this hop didn\'t go to the network (e.g. an internal redirect)';
  if (!e.finished) return `Chrome hasn't reported what was ${dir} yet`;
  return `Chrome didn't report what was actually ${dir}`;
}

function cookieSection(e, now) {
  if (e.type === 'websocket') return e.wireRequest || e.wsHandshake ? ['Cookies sent: Chrome gives no list for WebSocket handshakes (the cookie header above shows only its size).'] : [];
  if (!e.wireRequest) {
    if (e.extraNone && !e.fromServiceWorker) return ['Cookies sent: none (nothing went over the network).'];
    return ['Cookies sent: unknown (the request headers above are provisional).'];
  }
  if (!e.cookies) return ['Cookies sent: Chrome gave no list for this request (the cookie header above shows only its size).'];
  const out = [];
  const part = (label, list, total) => {
    if (!total) return;
    const shown = list.slice(0, COOKIES_SHOWN);
    out.push(`${label} (${total}${shown.length < total ? `, showing ${shown.length}` : ''}):`);
    for (const c of shown) out.push(`  ${c.line} · ${fmtExpiry(c.expires, now)}${c.why ? ` · ${c.why}` : ''}`);
  };
  if (!e.cookies.total.sent) out.push('Cookies sent: none.');
  part('Cookies sent', e.cookies.sent, e.cookies.total.sent);
  part('Cookies Chrome considered but did not send', e.cookies.notSent, e.cookies.total.notSent);
  return out;
}

const TEXT_MIME = /^text\/|json|javascript|ecmascript|xml|x-www-form-urlencoded|graphql|csv|svg|yaml|toml|x-ndjson/i;

function decodeBase64Utf8(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

/** total: how long the body is, if this is only the start of it. */
function bodyText(label, body, total = body.length) {
  if (total <= BODY_MAX) return [`${label} (${total} characters):`, body];
  return [`${label} (showing the first ${BODY_MAX} of ${total} characters):`, `${body.slice(0, BODY_MAX)}…`];
}

/** Why there is no response body to show, or null. */
function noResponseBody(e) {
  if (e.type === 'websocket') return 'Response body: not available for WebSockets (frames are not recorded).';
  if (e.worker) return "Response body: not available: Chrome gives a worker's own script to the worker, not to the page.";
  if (!e.finished) return 'Response body: the request is still in progress.';
  if (e.failed) return 'Response body: none (the request failed).';
  if (e.redirectedTo) return `Response body: none (redirect to ${clip(e.redirectedTo, 300)}).`;
  if (e.bodiless) return 'Response body: none.';
  return null;
}

async function responseBody(s, e) {
  const none = noResponseBody(e);
  if (none) return [none];
  let r;
  try {
    r = await s.send('Network.getResponseBody', { requestId: e.requestId }, { timeoutMs: 8000 });
  } catch (err) {
    stopIfTaken(s);
    const why = err instanceof CdpError ? err.cdpMessage : err.message;
    return [`Response body: not available (${clip(why, 200)}). Chrome keeps bodies only for recent requests of the current page; reload and ask again if needed.`];
  }
  let isText = TEXT_MIME.test(e.mimeType || '');
  if (r.base64Encoded && !isText && !/^(image|audio|video|font)\//i.test(e.mimeType || '')) {
    // Unknown type: show it if it decodes as clean UTF-8 text.
    const probe = decodeBase64Utf8(r.body.slice(0, 8000));
    isText = !/[\u0000-\u0008\u000e-\u001f\ufffd]/.test(probe.slice(0, 2000));
  }
  if (r.base64Encoded && !isText) {
    const bytes = Math.floor((r.body.length * 3) / 4);
    return [`Response body: binary (${e.mimeType || 'unknown type'}, about ${fmtBytes(bytes)}), not shown.`];
  }
  const body = r.base64Encoded ? decodeBase64Utf8(r.body) : r.body;
  return bodyText('Response body', body);
}

async function requestBody(s, e) {
  if (e.postData == null && !e.hasPostData) return [];
  // Kept when it was sent, if it is short enough and has no files. If not all of it is text, ask
  // Chrome for the bytes: what it reported then is a guess at how to read them.
  let b = e.postData == null ? null : readableBody(e.postData, false);
  if (b?.text != null && !b.binary) return bodyText('Request body', e.postData, e.postDataLength);
  try {
    const type = Object.entries(e.requestHeaders).find(([k]) => k.toLowerCase() === 'content-type')?.[1];
    const r = await s.send('Network.getRequestPostData', { requestId: e.requestId }, { timeoutMs: 5000 });
    b = readableBody(r.postData ?? '', r.base64Encoded, type);
  } catch {
    stopIfTaken(s);
    if (!b) return ['Request body: present but not available.'];
    b.bytes = e.postDataLength;
  }
  if (b.text == null) return [`Request body: binary (${b.bytes} bytes), not shown.`];
  if (!b.binary && !b.files) return bodyText('Request body', b.text);
  const cut = b.text.length > BODY_MAX;
  const about = [
    b.files ? "without the contents of files, which Chrome doesn't report" : `${b.bytes} bytes`,
    b.binary && 'parts that are not text are only named',
    cut && `showing the first ${BODY_MAX} characters`,
  ].filter(Boolean).join('; ');
  return [`Request body (${about}):`, cut ? `${b.text.slice(0, BODY_MAX)}…` : b.text];
}

/** body: true (everything), false (no bodies) or 'only' (no headers and cookies). */
async function networkDetail(tab, s, id, body) {
  const withBodies = body !== false;
  const e = s.network.find((x) => x.id === id);
  if (!e) {
    throw new ToolError('not_found', `There is no request #${id} in tab ${tab.id}'s list. The list keeps the newest 500 requests and starts over when cctether re-attaches to the tab. Call network_requests to see the current numbers.`);
  }
  // A request can fail after its status came; then the status is what the server said, not how it went.
  const answered = e.wireStatus ?? (e.failed ? e.status : null);
  const wire = answered != null && (e.failed || answered !== e.status) ? ` (the server answered ${answered})` : '';
  const info = [`Type: ${e.type}`, `Status: ${statusOf(e)}${e.statusText && !e.failed ? ` ${e.statusText}` : ''}${wire}`];
  if (e.mimeType) info.push(`MIME: ${e.mimeType}`);
  if (e.size != null) info.push(`Transferred: ${fmtBytes(e.size)}`);
  const d = durationOf(e);
  if (d) info.push(`Time: ${d}`);
  info.push(`Started: ${fmtTime(e.wallTime)}`);
  const net = [];
  if (e.remote) net.push(`Remote: ${e.remote}`);
  if (e.protocol) net.push(`Protocol: ${e.protocol}`);
  if (!e.worker || e.status != null) net.push(`From cache: ${e.fromCache ? 'yes' : 'no'}${e.fromServiceWorker ? ' (service worker)' : ''}`);
  const lines = [`#${e.id} ${e.method} ${e.url}`, info.join(' · ')];
  if (net.length) lines.push(net.join(' · '));
  if (e.redirectedTo) lines.push(`Redirected to: ${e.redirectedTo}`);
  if (body === 'only') {
    lines.push('', ...await requestBody(s, e), ...await responseBody(s, e));
    return { content: [text(`${untrusted(lines.join('\n'))}\nHeaders and cookies were left out (body: "only"). Addresses and bodies can contain secrets.`)] };
  }
  const reqHead = e.wireRequest || e.type === 'websocket' ? 'Request headers:' : `Request headers (provisional: as the page asked for them; Chrome adds cookies and other headers when sending, but ${provisionalWhy(e, 'sent')}):`;
  lines.push('', reqHead, ...headerLines(e.requestHeaders), ...cookieSection(e, Date.now()));
  if (withBodies) {
    const rb = await requestBody(s, e);
    if (rb.length) lines.push(...rb);
  } else if (e.postData != null || e.hasPostData) lines.push('Request body: left out (body: false).');
  let respHead = 'Response headers:';
  if (e.responseHeaders && !e.wireResponse) respHead = `Response headers (as the page saw them, without Set-Cookie and some others: ${provisionalWhy(e, 'received')}):`;
  lines.push('', respHead, ...(e.responseHeaders ? headerLines(e.responseHeaders) : [e.worker ? '  (not reported)' : e.finished ? '  (none)' : '  (no response yet)']));
  lines.push(...(withBodies ? await responseBody(s, e) : [noResponseBody(e) ?? 'Response body: left out (body: false).']));
  return {
    content: [text(`${untrusted(lines.join('\n'))}\n${PRIVACY_NOTE}`)],
  };
}

const PRIVACY_NOTE = 'cctether never shows cookie values (in Cookie, Set-Cookie or the cookie lists), Authorization credentials, or the values of headers named like a token, key, session or signature; cookie details are as Chrome reported them for this request. URLs, bodies and other headers can still contain secrets.';

export async function networkRequests({ tab, s }, args) {
  if (args.id != null) return networkDetail(tab, s, args.id, args.body ?? true);
  const ignored = args.body != null ? ' (`body` was ignored: it only applies with id.)' : '';
  const limit = args.limit ?? 50;
  const pat = args.pattern?.toLowerCase();
  let list = s.network;
  if (pat) list = list.filter((e) => e.url.toLowerCase().includes(pat));
  if (args.type) list = list.filter((e) => e.type === args.type);
  if (args.failed) list = list.filter((e) => e.failed || (e.status ?? 0) >= 400);
  const all = s.network.length;
  const lost = s.networkDropped;
  if (args.clear) {
    s.network = [];
    s.networkDropped = 0;
    s.byRequestId = new Map();
    s.extra.clear();
  }
  const filters = [pat && `URL containing ${q(args.pattern, 100)}`, args.type && `type ${args.type}`, args.failed && 'failed only'].filter(Boolean).join(', ');
  if (!list.length) {
    const why = `No requests ${filters ? `match (${filters})` : 'recorded'} in tab ${tab.id}.`;
    const next = lost ? maybeGone(lost, 'list', NETWORK_MAX, 'requests')
      : ` ${sinceNote(s)}; earlier requests are not available. To capture the page's requests from the start, reload it (navigate with action: "reload") and call network_requests again.`;
    return { content: [text(`${why}${next}${args.clear ? ` ${cleared(all, 'list', 'requests')}` : ''}${ignored}`)] };
  }
  const asked = list.slice(-limit).map(listLine);
  const lines = newestFitting(asked);
  const notes = (lines.length < asked.length ? leftOut(asked.length - lines.length, args.clear ? null : 'pattern, type or failed') : '') + (lost ? `${gone(lost, 'list', NETWORK_MAX)}.` : '');
  const head = `${lines.length} of ${list.length} request${list.length === 1 ? '' : 's'}${filters ? ` (${filters})` : ''} in tab ${tab.id}, oldest first${notes ? `.${notes}` : ':'}`;
  return {
    content: [text(`${head}\n${untrusted(lines.join('\n'))}\nCall network_requests with id for headers, cookies and bodies.${args.clear ? ` ${cleared(all - lines.length, 'list', 'requests')}` : ''}${ignored}`)],
  };
}

// ---- handle_dialog -----------------------------------------------------------------------------

export async function handleDialog({ tab, s }, args) {
  const d = s.dialog;
  if (!d) {
    throw new ToolError('not_found', say`No JavaScript dialog is open in tab ${tab.id} that cctether knows of. `
      .and`If the page seems frozen, one may have opened while cctether was not attached to the tab: the user can close it in Chrome.`);
  }
  const what = say`the ${own(d.type)} dialog${d.message ? say` ${q(d.message, 200)}` : ''}`;
  const before = tab.url; // of the page that asks, not of the one it may be left for
  const params = { accept: args.accept };
  if (args.accept && args.text != null) params.promptText = args.text;
  const closes = args.accept && d.type === 'beforeunload' ? closingTab(tab.id) : null;
  const w = s.navWatch();
  try {
    // The answer is meant for that dialog, and for no other: checked with nothing awaited between
    // this and sending it (send() itself would wait for a check of the tab's sharing).
    while (s.scopeCheck) await s.scopeCheck;
    if (s.dialog && s.dialog !== d) {
      throw new ToolError('dialog_open', say`Not done: ${what} was closed meanwhile, and ${describeDialog(s.dialog)} is open in tab ${tab.id} now. ${dialogHint(s.dialog)}`);
    }
    const closed = () => new ToolError('not_found', say`Not done: ${what} in tab ${tab.id} was closed before cctether could answer it.`);
    if (!s.dialog && !s.closed) throw closed();
    try {
      await s.send('Page.handleJavaScriptDialog', params, { timeoutMs: 5000 });
    } catch (e) {
      if (!(e instanceof CdpError && /no dialog/i.test(e.cdpMessage))) throw e;
      if (s.dialog === d) s.dialog = null;
      throw closed();
    }
    if (s.dialog === d) s.dialog = null; // the page may have opened the next one already
    const lines = [say`${args.accept ? say`Accepted` : say`Dismissed`} ${what}${params.promptText != null && d.type === 'prompt' ? say` with the answer ${q(params.promptText, 200)}` : ''}.`];
    if (args.text != null && d.type !== 'prompt') lines.push(say`(\`text\` was ignored: it is only used for prompt dialogs.)`);
    // "Leave" lets the close_tab that was asking go on: the tab is gone in a moment.
    if (closes) await Promise.race([closes.catch(() => {}), s.sleep(3000)]);
    const note = await settle(s, w, tab.id, before, { startMs: 300 });
    if (note) lines.push(note);
    return { content: [text(join(lines, ' '))] };
  } finally {
    w.stop();
  }
}
