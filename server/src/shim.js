// `cctether mcp`: what MCP clients run. It passes messages between stdin/stdout and the resident
// service's control socket, starts the service if it isn't running (D11), and gets over a service
// that restarts, stops or can't start (SPEC §4.5). When the service is back it compares the tool
// list with the client's and tells the client if it changed (listwatch.js).
//
// There is a connection to the service, or there is none, in one of two ways:
//   connected      messages go to the service.
//   reconnecting   messages are held while start() or reconnect() finds the service or starts one.
//                  Also the state at the start. Ends in connected or, after 12 s at most, in down.
//   down           there is no service. A message gets one more look whether it is there, then the
//                  fallback session in here answers. stayDown() goes on looking and starting.
// look() is the only way to connected, lost() the only way out of it.
//
// A request of the client is in one place at a time:
//   held           not sent. A cancellation drops it; else it is sent, or answered by the fallback.
//   sent           with the service (or the fallback, which answers at once). Its answer takes it
//                  out. If the connection is lost first, lost() has all that are left answered here.
//   neither        it had its answer.
// It never goes back from sent to held: it may have run, and running it again can do harm. So each
// gets one answer, and none is sent twice.

import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { openSync, closeSync, mkdirSync, readFileSync, statSync, renameSync, chmodSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { paths } from './config.js';
import { connectSocket } from './control.js';
import { createMcpSession, lineSplitter, MAX_LINE } from './mcp.js';
import { createListWatch, completeList, NOTE_GRACE_MS } from './listwatch.js';
import { MAX_FROM_EXTENSION } from './protocol.js';
import { retryAdvice } from './retry.js';
import { UNIT_NAME, unitFile, unitServes } from './system.js';

const LOG_MAX = 1024 * 1024;
const CHECK_TIMEOUT_MS = 5000;
const SYSTEMD_TIMEOUT_MS = 1000;
// A tool result can be as large as what the extension may send (MAX_FROM_EXTENSION, e.g. a PNG
// screenshot of a busy page): lines from the service are allowed well over that.
const SERVICE_LINE_MAX = 2 * MAX_FROM_EXTENSION;
/** A message of the client that is too long for the service is still read here, up to this: it needs an answer. */
const CLIENT_LINE_MAX = 8 * MAX_LINE;
/** Why a message can't be sent on. */
const TOO_LONG = `this is more than ${MAX_LINE / 1024 / 1024} MB, and the browser takes at most 1 MB. Send less (e.g. a shorter script).`;
const TOO_DEEP = 'its arguments are nested too deep.';
const LIST_CHANGED = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });

const TIMES = {
  connectMs: 1000, // one attempt to connect
  pollMs: 100, // between two looks while a service is expected
  startMs: 6000, // how long a service started here may take
  systemdStartMs: 3000, // at the start: how long to wait first for one that systemd is bringing back (it does after 2 s)
  // After a lost connection the service is usually being restarted. Only look for this long, plus a
  // random part of spreadMs, so that several sessions don't all start one of their own.
  quietMs: 1000,
  spreadMs: 500,
  systemdMs: 6000, // ... or this long in all, if systemd says it is coming back
  reconnectMs: 12_000, // the limit for all of it
  downLookMs: 2000, // when down: between two looks
  downStartsMs: [5000, 5000, 10_000, 20_000, 60_000], // ... and before each new start (the last one repeats)
  exitMs: 200, // after the client closed stdin: for answers that are on their way
};

/** A JSON-RPC request id as MCP has them: a string or a number. */
const isId = (v) => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));

export function spawnDaemon(P, cliPath, env = process.env, extraArgs = []) {
  mkdirSync(P.dir, { recursive: true, mode: 0o700 });
  try {
    if (statSync(P.log).size > LOG_MAX) renameSync(P.log, P.log + '.1');
  } catch {}
  const fd = openSync(P.log, 'a', 0o600);
  try { chmodSync(P.log, 0o600); } catch {}
  const child = spawn(process.execPath, [cliPath, 'daemon', ...extraArgs], {
    detached: true,
    stdio: ['ignore', fd, fd],
    env,
  });
  // This Node may have been uninstalled since (an upgrade): whoever waits for the service sees that
  // it doesn't come.
  child.on('error', () => {});
  child.unref();
  closeSync(fd);
  return child.pid;
}

/** What `systemctl is-active` says of a service that is there or will be in a moment. */
const COMING = new Set(['active', 'activating', 'deactivating', 'reloading']);

/** Will systemd bring back the service that uses this configuration folder? Asked only if it has one. */
export async function systemdBringsBack(dir, env = process.env) {
  let unit;
  try { unit = readFileSync(unitFile(env), 'utf8'); } catch { return false; }
  if (!unitServes(unit, dir, env)) return false;
  // Without this variable systemctl can't reach the user's systemd, and some MCP clients pass on only a few.
  const withRuntimeDir = { XDG_RUNTIME_DIR: `/run/user/${process.getuid()}`, ...env };
  return new Promise((done) => {
    execFile('systemctl', ['--user', 'is-active', UNIT_NAME], { env: withRuntimeDir, timeout: SYSTEMD_TIMEOUT_MS }, (_err, stdout) => done(COMING.has(String(stdout).trim())));
  });
}

/**
 * Start passing messages; ends the process when the client closes stdin.
 * @param {object} o
 * @param {string} o.dir      configuration folder
 * @param {string} o.version
 * @param {string} o.cliPath  the CLI that starts the service
 * The rest is for tests: streams, shorter times, and stand-ins for whatever is outside.
 */
export function runShim({
  dir, version, cliPath, stdin = process.stdin, stdout = process.stdout, noteGraceMs = NOTE_GRACE_MS, times = {},
  connect = connectSocket, startService = spawnDaemon, systemd = systemdBringsBack, random = Math.random, exit = process.exit,
}) {
  const P = paths(dir);
  const T = { ...TIMES, ...times };
  // The same session id after every reconnect: the extension keeps a current tab for it (SPEC §4.5).
  const preamble = JSON.stringify({ cctether: 1, mode: 'mcp', session: randomUUID() }) + '\n';
  const writeOut = (line) => stdout.write(line + '\n');

  let sock = null; // the connection; callbacks of any other socket change nothing
  let looking = null; // the attempt to connect, if one is being made
  let looks = 0; // attempts begun
  let failed = 0; // the number of the last one that found no service
  let down = null; // set when down: tells the present stayDown() from an earlier one that is still asleep
  let closing = false; // the client closed stdin
  let held = []; // messages in the order they came: { line, req, after }; req is null if it is no request; after: looks by then
  let sent = []; // requests: { id, method, at, cursor, cancelled, and advice (tool calls) or line (others) }

  const watch = createListWatch({ notify: () => writeOut(LIST_CHANGED), graceMs: noteGraceMs });
  let served = false; // a service, or the fallback, has served this client before
  let toCheck = false; // ... so the tools of the present service have to be compared
  let check = null; // ... by this shim's own tools/list: { id, timer }
  const ownIds = new Set(); // ids of requests this shim sent itself: their replies stay here

  const fallback = createMcpSession({
    write: (line) => onAnswer(line, true),
    browser: null,
    version,
    unavailable: `The cctether service could not be started. Ask the user to run \`cctether daemon\` in a terminal on this computer to see the error (log: ${P.log}). `
      + 'Once the service runs, this session connects to it by itself.',
  });
  const toFallback = (line) => { served = true; fallback.handleLine(line); };
  const toService = (line) => sock.write(line + '\n');

  // --- messages from the client --------------------------------------------------------------

  function onLine(line) {
    if (!line.trim()) return;
    let m;
    try { m = JSON.parse(line); } catch { return onMessage(null, line); } // whoever answers says so
    if (!Array.isArray(m)) return onMessage(m, line);
    // One by one, so that each has its own place and can be cancelled. An array among them is no
    // message, but alone on a line it would be the next batch: it stays inside of one.
    for (const x of m) {
      let one = null;
      try { one = JSON.stringify(Array.isArray(x) ? [x] : x); } catch { /* reading takes deeper nesting than writing */ }
      onMessage(x, one);
    }
  }

  /** One message; `line` is what to send on, null if it can't be written again. */
  function onMessage(m, line) {
    const params = m?.params && typeof m.params === 'object' ? m.params : {};
    const cancels = m?.method === 'notifications/cancelled' && m.id === undefined && isId(params.requestId);
    if (cancels) {
      held = held.filter((x) => x.req?.id !== params.requestId);
      // The reply of one that was sent, if it still comes, is passed on as it is but counts for nothing here.
      for (const r of sent) if (r.id === params.requestId) r.cancelled = true;
    }
    const why = line === null ? TOO_DEEP : line.length > MAX_LINE ? TOO_LONG : null;
    if (why && !cancels) return refuse(m, why);
    // A cancellation counts whatever its reason is.
    if (why) line = JSON.stringify({ jsonrpc: '2.0', method: m.method, params: { requestId: params.requestId } });
    if (line.length > MAX_LINE) return;
    let req = null;
    if (typeof m?.method === 'string' && isId(m.id)) {
      req = { id: m.id, method: m.method, at: Date.now(), cursor: params.cursor != null, cancelled: false };
      if (m.method === 'tools/call') req.advice = retryAdvice(params.name, params.arguments);
      else req.line = line;
    }
    if (sock) give({ line, req }, toService);
    else {
      held.push({ line, req, after: looks });
      if (down) answerHeld();
    }
    watch.fromClient(m);
    checkTools(); // it may have waited for the end of the client's handshake
  }

  /** Answers a message that can't be sent on, if it is one that gets an answer. Without `m` it was too long even for here. */
  function refuse(m, why) {
    const isObject = m && typeof m === 'object' && !Array.isArray(m);
    if (isObject && ('method' in m) !== ('id' in m)) return; // a notification, or a reply
    const text = `Nothing was done: ${why}`;
    const id = isId(m?.id) ? m.id : null;
    if (id !== null && m.method === 'tools/call') writeOut(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: true } }));
    else writeOut(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32600, message: text } }));
  }

  function give({ line, req }, to) {
    if (req) sent.push(req);
    to(line);
  }

  function giveHeld(to) {
    const messages = held;
    held = [];
    for (const m of messages) give(m, to);
  }

  /**
   * There is no service: the fallback answers. But not a message that came while the last attempt was
   * under way: that one may have begun before the service was there. For it cctether looks once more.
   */
  async function answerHeld() {
    for (;;) {
      const late = held.filter((x) => x.after >= failed);
      held = held.filter((x) => x.after < failed);
      giveHeld(toFallback);
      held = late;
      if (!held.length) return;
      await look();
      if (!down) return; // attach() has given them all to the service
    }
  }

  // --- answers -------------------------------------------------------------------------------

  /** A line from the service, or from the fallback (`here`). */
  function onAnswer(line, here = false) {
    let m;
    try { m = JSON.parse(line); } catch { return writeOut(line); }
    if (!m || typeof m !== 'object' || Array.isArray(m) || !('id' in m) || 'method' in m || !isId(m.id)) return writeOut(line);
    if (typeof m.id === 'string' && ownIds.delete(m.id)) {
      if (check?.id === m.id) {
        clearTimeout(check.timer);
        check = null;
        const tools = completeList(m);
        if (tools) watch.serviceList(tools);
      }
      return;
    }
    const i = sent.findIndex((r) => r.id === m.id);
    const req = i < 0 ? null : sent.splice(i, 1)[0];
    // No note about other tools on "no service": the next service may have the ones the client knows.
    const noted = req && !req.cancelled && !(here && req.method === 'tools/call') && watch.reply(req, m);
    writeOut(noted ? JSON.stringify(m) : line);
  }

  /** After a change of service, once the client has finished its handshake: is its tool list still right (SPEC §4.5)? */
  function checkTools() {
    if (!toCheck || !sock || !watch.ready) return;
    toCheck = false;
    const id = `cctether-shim-${randomUUID()}`;
    ownIds.add(id);
    check = { id, timer: setTimeout(() => { if (check?.id === id) check = null; }, CHECK_TIMEOUT_MS) };
    check.timer.unref();
    toService(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list' }));
  }

  // --- the connection ------------------------------------------------------------------------

  /** Is the service there? Then connect. Only one attempt at a time: who asks meanwhile gets the same. */
  function look() {
    if (sock) return Promise.resolve(true);
    if (looking) return looking;
    const n = ++looks;
    looking = connect(P.socket, T.connectMs).then((s) => {
      looking = null;
      if (s) attach(s);
      else failed = n;
      return s !== null;
    });
    return looking;
  }

  function attach(s) {
    sock = s;
    down = null;
    s.setEncoding('utf8');
    s.on('data', lineSplitter((line) => { if (s === sock) onAnswer(line); }, { maxLine: SERVICE_LINE_MAX }));
    s.on('error', () => {});
    s.on('close', () => { if (s === sock) lost(); });
    s.write(preamble);
    if (served) {
      watch.reconnected();
      toCheck = true;
      checkTools();
    }
    served = true;
    giveHeld(toService);
  }

  function lost() {
    sock = null;
    ownIds.clear();
    if (check) { clearTimeout(check.timer); check = null; }
    if (closing) return;
    const left = sent;
    sent = [];
    for (const req of left) {
      // The fallback gives the right answer to all but tool calls. An error instead would cost the
      // client the whole session if this happens to be its `initialize`.
      if (req.line) give({ line: req.line, req }, toFallback);
      else writeOut(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: `The cctether service restarted while this call was running. ${req.advice}` }], isError: true } }));
    }
    reconnect();
  }

  /** Look for `ms`, at least once. True if the service was found, or if it is `over`: nobody here needs it any more. */
  async function lookFor(ms, over = () => closing) {
    const until = performance.now() + ms;
    do {
      await sleep(T.pollMs);
      if (over() || await look()) return true;
    } while (performance.now() < until);
    return over();
  }

  function tryStart() {
    // It can fail right here, e.g. if the log can't be written: then no service comes, like one that stops at once.
    try { startService(P, cliPath); } catch {}
  }

  /**
   * Start a service, unless one is there or comes by itself (just updated, or crashed: systemd
   * starts it again). True if it did, and waiting for that service is still up to the caller.
   */
  async function startIfNone() {
    const me = down;
    const over = () => closing || sock || down !== me; // the last: it was there for a moment, and reconnect() is at it
    if (await look() || over()) return false;
    const coming = await systemd(dir).catch(() => false);
    if (over() || (coming && await lookFor(T.systemdStartMs, over)) || over()) return false;
    tryStart();
    return true;
  }

  async function start() {
    if (!await startIfNone()) return;
    if (!await lookFor(T.startMs)) stayDown();
  }

  async function reconnect() {
    const since = performance.now();
    const left = (ms) => since + ms - performance.now();
    if (await lookFor(T.quietMs + random() * T.spreadMs)) return;
    const coming = await systemd(dir).catch(() => false);
    if (await lookFor(coming ? left(T.systemdMs) : 0)) return;
    tryStart();
    if (!await lookFor(Math.min(T.startMs, left(T.reconnectMs)))) stayDown();
  }

  async function stayDown() {
    const me = down = {};
    answerHeld();
    let starts = 0;
    // Each time counted from now: after this process was stopped for an hour (Ctrl-Z) there is
    // nothing to catch up on.
    let lookAt = performance.now() + T.downLookMs;
    let startAt = performance.now() + T.downStartsMs[0];
    for (;;) {
      await sleep(Math.max(0, Math.min(lookAt, startAt) - performance.now()));
      if (closing || down !== me) return;
      if (performance.now() >= startAt) {
        if (!await startIfNone()) return;
        starts = Math.min(starts + 1, T.downStartsMs.length - 1);
        startAt = performance.now() + T.downStartsMs[starts];
      } else if (performance.now() < lookAt) continue; // a timer can be a little early
      else if (await look()) return;
      lookAt = performance.now() + T.downLookMs;
    }
  }

  stdin.setEncoding('utf8');
  stdin.on('data', lineSplitter(onLine, { maxLine: CLIENT_LINE_MAX, onOverflow: () => refuse(null, TOO_LONG) }));
  stdin.on('end', () => {
    closing = true;
    sock?.end();
    setTimeout(() => exit(0), T.exitMs).unref();
  });
  start();
}
