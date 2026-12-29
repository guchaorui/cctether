// `cctether mcp` when the service doesn't start, goes away, or comes back late (SPEC §4.5): one
// answer for every request, nothing sent twice, and a session that recovers by itself. The shim runs
// in this process, with short times and stand-ins for the service, for starting one and for systemd,
// so that no test touches a real service or asks about one.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { runShim, spawnDaemon, systemdBringsBack } from '../src/shim.js';
import { adminRequest, connectSocket, startControl } from '../src/control.js';
import { initConfig, paths, saveConfig } from '../src/config.js';
import { createMcpSession, lineSplitter } from '../src/mcp.js';
import { mcpToolList } from '../src/tools.js';
import { renderUnit } from '../src/system.js';
import { retryAdvice } from '../src/retry.js';
import { sleep, until } from './helpers.js';

const CLI = fileURLToPath(new URL('../bin/cctether.js', import.meta.url));
const ENTRY = fileURLToPath(new URL('./fixtures/shim-entry.js', import.meta.url));

const roots = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
function tempDir() {
  const root = mkdtempSync(join(tmpdir(), 'cct-rec-'));
  roots.push(root);
  const dir = join(root, 'h');
  mkdirSync(dir, { mode: 0o700 });
  return dir;
}

/** About a tenth of the real times. */
const FAST = {
  pollMs: 10, startMs: 600, systemdStartMs: 300, quietMs: 120, spreadMs: 50, systemdMs: 600, reconnectMs: 1200,
  downLookMs: 200, downStartsMs: [500, 500, 1000, 2000, 6000], exitMs: 30,
};

/** `cctether mcp` in this process, and its client. */
function shim(t, dir, { times, ...o } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const starts = []; // when it started a service
  const asked = []; // when it asked systemd
  const c = {
    lines: [], // { at, ...message } to the client
    looks: 0, // attempts to connect
    starts,
    asked,
    exits: [],
    send: (m) => stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n'),
    raw: (line) => stdin.write(line + '\n'),
    call: (id, name, args = {}) => c.send({ id, method: 'tools/call', params: { name, arguments: args } }),
    cancel: (id) => c.send({ method: 'notifications/cancelled', params: { requestId: id } }),
    answers: (id) => c.lines.filter((m) => m.id === id && !('method' in m)),
    async answer(id, ms = 5000) {
      return until(() => c.answers(id)[0], ms, `no answer to ${id}; got ${JSON.stringify(c.lines).slice(0, 1000)}`);
    },
    async initialize(ms) {
      c.send({ id: 'init', method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
      return c.answer('init', ms);
    },
    initialized: () => c.send({ method: 'notifications/initialized' }),
    listChanged: () => c.lines.filter((m) => m.method === 'notifications/tools/list_changed').length,
    end: () => stdin.end(),
  };
  stdout.setEncoding('utf8');
  stdout.on('data', lineSplitter((l) => c.lines.push({ at: performance.now(), ...JSON.parse(l) })));
  runShim({
    dir, version: '9.9.9', cliPath: '/nowhere/cctether.js', stdin, stdout, noteGraceMs: 100, times: { ...FAST, ...times },
    systemd: async () => { asked.push(performance.now()); return false; },
    random: () => 0,
    ...o,
    connect: (...a) => { c.looks++; return (o.connect ?? connectSocket)(...a); },
    startService: (...a) => { starts.push(performance.now()); return o.startService?.(...a); },
    exit: (code) => c.exits.push(code),
  });
  t.after(() => stdin.end());
  return c;
}

const textOf = (m) => m.result.content.map((x) => x.text).join('\n');
const DOWN = /^The cctether service could not be started\. Ask the user to run `cctether daemon` in a terminal .*this session connects to it by itself\.$/;

/**
 * A stand-in for the resident service. `answer(m, reply)`: what it does with a tools/call, by
 * default an answer that names the tool. `seen`: the client's messages, `own`: the shim's.
 */
async function service(t, dir, { tools = mcpToolList('/scripts', '/uploads', '/saved'), answer = (m, reply) => reply(`${m.params.name}:ok`) } = {}) {
  const s = { seen: [], own: [], garbage: [], connections: 0 };
  const ctl = await startControl({
    socketPath: paths(dir).socket,
    onAdmin: async () => ({ ok: true }),
    onMcp(socket, rest) {
      s.connections++;
      const feed = lineSplitter((line) => {
        let m;
        try { m = JSON.parse(line); } catch {}
        if (typeof m?.method !== 'string') return s.garbage.push(line);
        const own = String(m.id).startsWith('cctether-shim-');
        (own ? s.own : s.seen).push(m);
        const reply = (result) => { if (!socket.destroyed) socket.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n'); };
        if (m.method === 'initialize') reply({ protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'cctether', version: '9.9.9' } });
        else if (m.method === 'tools/list') reply({ tools });
        else if (m.method === 'ping') reply({});
        else if (m.method === 'tools/call') answer(m, (text) => reply({ content: [{ type: 'text', text }] }));
      });
      socket.on('data', feed);
      if (rest) feed(rest);
    },
  });
  let open = true;
  s.stop = async () => { if (open) { open = false; await ctl.close(); } };
  s.ids = () => s.seen.filter((m) => 'id' in m).map((m) => m.id);
  t.after(s.stop);
  return s;
}

/** Stop the service; resolves once the shim has noticed. */
async function goesAway(svc, c) {
  const n = c.looks;
  await svc.stop();
  await until(() => c.looks > n);
}

/** A session that is connected and has finished its handshake. */
async function connected(t, o = {}) {
  const dir = tempDir();
  const svc = await service(t, dir, o.service);
  const c = shim(t, dir, o);
  await c.initialize();
  c.initialized();
  c.send({ id: 'list', method: 'tools/list' });
  await c.answer('list');
  return { dir, svc, c };
}

// ---- a service that can't be started ---------------------------------------------------------

test('no service can be started: the client is answered here, and the session recovers when one comes', async (t) => {
  const dir = tempDir();
  const t0 = performance.now();
  const c = shim(t, dir);
  const init = await c.initialize();
  assert.ok(init.at - t0 >= FAST.startMs, `it waited only ${init.at - t0} ms for the service it started`);
  assert.equal(c.starts.length, 1, 'one start, at once');
  assert.ok(c.starts[0] - c.asked[0] < 200, 'systemd has none to wait for');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: true } }, 'the client hears later that the tools changed');
  c.initialized();
  c.send({ id: 'list', method: 'tools/list' });
  const file = (m) => m.result.tools.find((x) => x.name === 'evaluate').inputSchema.properties.file;
  assert.equal(file(await c.answer('list')), undefined, 'the list from here has no `file`');
  c.call(1, 'list_tabs');
  const r = await c.answer(1);
  assert.equal(r.result.isError, true);
  assert.match(textOf(r), DOWN);

  // The user starts it, as the message says. The next call works, in the same session.
  const svc = await service(t, dir);
  c.call(2, 'list_tabs');
  assert.equal(textOf(await c.answer(2)), 'list_tabs:ok');
  // The client has the list from here: it is told, once, that there is another one.
  await until(() => c.listChanged() === 1);
  c.send({ id: 'list2', method: 'tools/list' });
  assert.match(file(await c.answer('list2')).description, /\/scripts/);
  await sleep(150);
  assert.equal(c.listChanged(), 1);
  assert.equal(svc.connections, 1);
  for (const id of ['init', 'list', 1, 2, 'list2']) assert.equal(c.answers(id).length, 1, `answers to ${id}`);
});

test('the service comes back before the client finished its handshake: the tools are compared right after it', async (t) => {
  const dir = tempDir();
  const c = shim(t, dir, { times: { startMs: 50 } });
  await c.initialize();
  const svc = await service(t, dir);
  await until(() => svc.connections === 1, 3000, 'it does not look for the service by itself');
  await sleep(100);
  assert.equal(svc.own.length, 0, 'not before the end of the handshake');
  c.initialized();
  await until(() => svc.own.length === 1);
  await until(() => c.listChanged() === 1);
});

test('the service was there from the start: no tool list of its own, no notification', async (t) => {
  const { svc, c } = await connected(t);
  await sleep(100);
  assert.equal(svc.own.length, 0);
  assert.equal(c.listChanged(), 0);
  assert.equal(c.starts.length, 0);
});

test('while the service starts: a cancelled request is not sent, the others are, once and in order', async (t) => {
  const dir = tempDir();
  const c = shim(t, dir, { times: { startMs: 5000 } });
  c.call('a', 'click', { ref: 1 });
  c.call('b', 'click', { ref: 2 });
  c.call('c', 'find', { text: 'x' });
  c.cancel('b');
  await until(() => c.starts.length === 1);
  const svc = await service(t, dir);
  await c.answer('a');
  await c.answer('c');
  assert.deepEqual(svc.ids(), ['a', 'c']);
  await sleep(100);
  assert.equal(c.answers('b').length, 0);
});

// ---- a connection that is lost ---------------------------------------------------------------

test('calls in flight when the connection is lost: one answer each, at once, and never sent again', async (t) => {
  const { dir, svc, c } = await connected(t, { service: { answer: () => {} }, times: { quietMs: 1000 } });
  const calls = [
    ['click', { ref: 1 }], ['read_page', {}], ['navigate', { action: 'reload' }], ['open_tab', {}], ['scroll', { direction: 'down' }],
    ['network_requests', { clear: true }], ['mute_tab', { muted: true }], ['no_such_tool', {}],
    ['upload_file', { files: ['a.pdf'], tab: 1, origin: 'https://example.com' }],
    ['evaluate', { expression: 'key()', save_as: 'tunnel-token' }], ['type', { file: 'secret.txt' }],
  ];
  calls.forEach(([name, args], i) => c.call(i + 1, name, args));
  await until(() => svc.ids().length === calls.length + 2);
  const t0 = performance.now();
  await svc.stop();
  for (const [i, [name, args]] of calls.entries()) {
    const m = await c.answer(i + 1);
    assert.equal(m.result.isError, true);
    assert.equal(textOf(m), `The cctether service restarted while this call was running. ${retryAdvice(name, args)}`);
    assert.ok(m.at - t0 < 900, `${name}: answered after ${m.at - t0} ms, not at once`);
    if (args.save_as) assert.match(textOf(m), /see whether the file "tunnel-token" is in cctether's saved directory/);
    if (args.save_as || args.file) assert.doesNotMatch(textOf(m), /Look at the page/);
  }
  const next = await service(t, dir);
  c.call('after', 'find', { text: 'x' });
  assert.equal(textOf(await c.answer('after')), 'find:ok');
  await sleep(100);
  assert.deepEqual(next.ids(), ['after'], 'nothing of before was sent to the new service');
  for (let i = 1; i <= calls.length; i++) assert.equal(c.answers(i).length, 1);
});

test('the connection is lost before the answer to `initialize`: the session goes on, and is not sent there again', async (t) => {
  const dir = tempDir();
  const sockets = [fakeSocket(), fakeSocket()];
  let given = 0;
  const c = shim(t, dir, { connect: async () => sockets[given++] ?? null });
  c.send({ id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  c.send({ id: 'list', method: 'tools/list' });
  c.send({ id: 'ping', method: 'ping' });
  c.send({ id: 'what', method: 'no/such' });
  await until(() => sockets[0].ids().length === 4);
  sockets[0].emit('close');
  const init = await c.answer('init', 200);
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: true } });
  assert.ok((await c.answer('list', 200)).result.tools.length > 20);
  assert.deepEqual((await c.answer('ping', 200)).result, {});
  assert.equal((await c.answer('what', 200)).error.code, -32601);
  c.initialized();
  await until(() => sockets[1].wrote.length === 3);
  const [preamble, own, passed] = sockets[1].wrote;
  assert.equal(preamble.mode, 'mcp');
  assert.deepEqual([own.method, passed.method], ['tools/list', 'notifications/initialized'], 'only its own check, and what came since');
  for (const id of ['init', 'list', 'ping', 'what']) assert.equal(c.answers(id).length, 1);
});

test('requests that come while the service is away are held and sent once, in order; a cancelled one is not sent', async (t) => {
  const { dir, svc, c } = await connected(t, { times: { quietMs: 3000 } });
  await goesAway(svc, c);
  c.call(1, 'click', { ref: 1 });
  c.call(2, 'type', { text: 'x' });
  c.send({ id: 3, method: 'ping' });
  c.cancel(2);
  c.call('2', 'press_key', { key: 'Enter' }); // another id: a string
  await sleep(100);
  assert.deepEqual(c.lines.filter((m) => [1, 2, 3, '2'].includes(m.id)), [], 'held, not answered');
  const next = await service(t, dir);
  assert.equal(textOf(await c.answer(1)), 'click:ok');
  await c.answer(3);
  await c.answer('2');
  assert.deepEqual(next.ids(), [1, 3, '2']);
  await sleep(100);
  assert.equal(c.answers(2).length, 0, 'the client doesn\'t wait for it');
  assert.equal(c.starts.length, 0);
});

test('a call that is cancelled after it was sent still gets no second answer', async (t) => {
  const { svc, c } = await connected(t, { service: { answer: () => {} } });
  c.call(1, 'click', { ref: 1 });
  await until(() => svc.ids().includes(1));
  c.cancel(1);
  await until(() => svc.seen.some((m) => m.method === 'notifications/cancelled'), 2000, 'the service was not told');
  await svc.stop();
  await c.answer(1);
  await sleep(FAST.reconnectMs);
  assert.equal(c.answers(1).length, 1);
});

test('the service doesn\'t come back: what is held is answered within the limit, and what comes later at once', async (t) => {
  const { svc, c } = await connected(t);
  await goesAway(svc, c);
  const t0 = performance.now();
  c.call(1, 'click', { ref: 1 });
  c.send({ id: 2, method: 'ping' });
  const r = await c.answer(1);
  assert.match(textOf(r), DOWN, 'not sent, so no advice about something that may have happened');
  assert.deepEqual((await c.answer(2)).result, {});
  assert.ok(r.at - t0 >= FAST.quietMs + FAST.startMs - 50 && r.at - t0 < FAST.reconnectMs + 1000, `after ${r.at - t0} ms`);
  assert.equal(c.starts.length, 1, 'one service was started');
  for (let id = 3; id < 6; id++) {
    const t1 = performance.now();
    c.call(id, 'read_page');
    const later = await c.answer(id);
    assert.match(textOf(later), DOWN);
    assert.ok(later.at - t1 < 150, `answered after ${later.at - t1} ms`);
  }
  for (let id = 1; id < 6; id++) assert.equal(c.answers(id).length, 1);
});

test('down: the client keeps the tools it has while the service is away, and hears of new ones after it', async (t) => {
  const { dir, svc, c } = await connected(t, { times: { startMs: 100, downLookMs: 60_000 } });
  await goesAway(svc, c);
  c.call(1, 'click', { ref: 1 });
  assert.match(textOf(await c.answer(1)), DOWN);
  // It fetches the list from here, which lacks some things, and calls after the grace period.
  c.send({ id: 'here', method: 'tools/list' });
  await c.answer('here');
  await sleep(150);
  c.call(2, 'click', { ref: 1 });
  assert.match(textOf(await c.answer(2)), DOWN, 'no note about tools that would be gone');
  assert.equal(c.listChanged(), 0);
  await service(t, dir);
  c.call(3, 'find', { text: 'x' });
  assert.equal(textOf(await c.answer(3)), 'find:ok', 'the same tools as at first: no note');
  await until(() => c.listChanged() === 1, 2000, 'the client still has the list from here');
});

test('down: a tool or an argument that only the last service knew is no mistake of the client', async (t) => {
  // The service was newer than this process, whose own copy of the tools lacks them.
  const { svc, c } = await connected(t, { times: { startMs: 50 } });
  await goesAway(svc, c);
  const calls = [['tool_of_a_newer_service', {}], ['click', { argument_of_a_newer_service: 1 }]];
  calls.forEach(([name, args], i) => c.call(i, name, args)); // held
  await c.answer(0);
  calls.forEach(([name, args], i) => c.call(i + 2, name, args)); // down already
  for (const id of [0, 1, 2, 3]) {
    const m = await c.answer(id);
    assert.equal(m.error, undefined);
    assert.match(textOf(m), DOWN);
  }
});

// ---- who starts the service, and when --------------------------------------------------------

test('after a lost connection it only looks for a while, so that several sessions don\'t each start a service', async (t) => {
  for (const [r, wait] of [[0, FAST.quietMs], [0.999, FAST.quietMs + FAST.spreadMs]]) {
    const { svc, c } = await connected(t, { random: () => r });
    await svc.stop();
    const t0 = performance.now();
    await until(() => c.starts.length === 1);
    const took = c.starts[0] - t0;
    assert.ok(took >= wait - 15 && took < wait + 400, `started one after ${took} ms, not ${wait}`);
    assert.equal(c.asked.length, 1, 'systemd is asked once');
    assert.ok(c.asked[0] - t0 >= wait - 15, 'and only after that while');
  }
  // It came back in time: nobody is started or asked.
  const { dir, svc, c } = await connected(t, { times: { quietMs: 2000 } });
  await svc.stop();
  const next = await service(t, dir);
  await until(() => next.connections === 1);
  await sleep(100);
  assert.deepEqual([c.starts.length, c.asked.length], [0, 0]);
});

test('systemd is bringing the service back: it gets more time before one is started here', async (t) => {
  const { svc, c } = await connected(t, { systemd: async () => true });
  const t0 = performance.now();
  await goesAway(svc, c);
  c.call(1, 'read_page');
  await until(() => c.starts.length === 1);
  const took = c.starts[0] - t0;
  assert.ok(took >= FAST.systemdMs - 5 && took < FAST.systemdMs + 500, `started one after ${took} ms`);
  const r = await c.answer(1);
  assert.match(textOf(r), DOWN);
  assert.ok(r.at - t0 < FAST.reconnectMs + 600, `the whole recovery took ${r.at - t0} ms`);

  // And if it does come back in that time, none is started.
  const b = await connected(t, { systemd: async () => true, times: { systemdMs: 5000 } });
  await b.svc.stop();
  await sleep(FAST.quietMs + 150);
  const next = await service(t, b.dir);
  await until(() => next.connections === 1);
  assert.equal(b.c.starts.length, 0);
  // An answer that never comes, or a failure, is a no.
  const e = await connected(t, { systemd: async () => { throw new Error('no systemd here'); } });
  await e.svc.stop();
  await until(() => e.c.starts.length === 1);
});

test('a session that starts while systemd is bringing the service back: none is started beside it', async (t) => {
  const dir = tempDir();
  const c = shim(t, dir, { systemd: async () => true });
  const init = c.initialize();
  await sleep(150);
  const svc = await service(t, dir);
  assert.equal((await init).result.serverInfo.version, '9.9.9');
  await sleep(FAST.systemdStartMs);
  assert.deepEqual([c.starts.length, svc.connections], [0, 1]);

  // It doesn't come after all: one is started here, and the client doesn't wait for long.
  const t0 = performance.now();
  const b = shim(t, tempDir(), { systemd: async () => true });
  const r = await b.initialize();
  const took = b.starts[0] - t0;
  assert.ok(took >= FAST.systemdStartMs - 15 && took < FAST.systemdStartMs + 400, `started one after ${took} ms`);
  assert.ok(r.at - t0 < FAST.systemdStartMs + FAST.startMs + 400, `answered after ${r.at - t0} ms`);

  // The client leaves while systemd is asked: nothing is started any more.
  let answer;
  const e = shim(t, tempDir(), { systemd: () => new Promise((done) => { answer = done; }) });
  await until(() => answer);
  e.end();
  await until(() => e.exits.length);
  answer(false);
  await sleep(50);
  assert.equal(e.starts.length, 0);
});

test('down: it starts a service now and then, further and further apart, and looks more often than that', async (t) => {
  const dir = tempDir();
  const looks = [];
  // The real times, 100 times faster: looks every 20 ms, starts after 50, 100, 200, 400, 1000, 1600 ms.
  const c = shim(t, dir, {
    times: { startMs: 20, downLookMs: 20, downStartsMs: [50, 50, 100, 200, 600] },
    connect: async () => { looks.push(performance.now()); return null; },
  });
  await until(() => c.starts.length === 7, 5000);
  const waits = c.starts.slice(1).map((x, i) => x - c.starts[i]);
  // The first one is the start of the session itself.
  [[1, 50], [2, 100], [3, 200], [4, 600], [5, 600]].forEach(([i, wait]) => {
    assert.ok(waits[i] >= wait - 3 && waits[i] < wait + 150, `wait ${i}: ${Math.round(waits[i])} ms, not ${wait}`);
  });
  const between = looks.filter((x) => x > c.starts[5] && x < c.starts[6]).length;
  assert.ok(between >= 8 && between <= 31, `${between} looks in 600 ms`);
});

test('down, back for a moment, and down again: it doesn\'t look and start twice as often', async (t) => {
  const dir = tempDir();
  let sock = null;
  const c = shim(t, dir, {
    times: { startMs: 20, quietMs: 20, downLookMs: 400, downStartsMs: [600] },
    connect: async () => sock,
  });
  await c.initialize();
  await sleep(50);
  sock = fakeSocket();
  c.call(1, 'find', { text: 'x' }); // finds the service, while the loop is asleep
  await until(() => sock.ids().includes(1));
  const s = sock;
  sock = null;
  s.emit('close');
  await until(() => c.starts.length === 2);
  await sleep(100); // down again, and the first loop has not woken up yet
  const [looks, starts] = [c.looks, c.starts.length];
  await sleep(1300);
  assert.ok(c.looks - looks <= 5, `${c.looks - looks} looks in 1.3 s, one each 0.4 s and one before each start`);
  assert.ok(c.starts.length - starts <= 2, `${c.starts.length - starts} starts in 1.3 s, one each 0.6 s`);
});

test('down: before each start it looks whether the service is back, and gives systemd its time', async (t) => {
  let there = null;
  let coming = false;
  const asked = [];
  // It hardly ever looks except before a start.
  const c = shim(t, tempDir(), {
    times: { startMs: 20, systemdStartMs: 300, downLookMs: 60_000, downStartsMs: [200, 200] },
    connect: async () => there,
    systemd: async () => { asked.push(performance.now()); return coming; },
  });
  await c.initialize();
  assert.equal(c.starts.length, 1);
  coming = true;
  await until(() => c.starts.length === 2);
  const waited = c.starts[1] - asked[1];
  assert.ok(waited >= 285, `systemd got ${waited} ms`); // but not forever: it may be starting something broken
  await until(() => asked.length === 3);
  there = fakeSocket();
  c.call(1, 'find', { text: 'x' });
  await until(() => there.ids().includes(1));
  await sleep(500);
  assert.equal(c.starts.length, 2, 'started one beside it');

  // Back between two looks, with nobody asking.
  there = null;
  coming = false;
  const d = shim(t, tempDir(), { times: { startMs: 20, downLookMs: 60_000, downStartsMs: [300] }, connect: async () => there });
  await d.initialize();
  there = fakeSocket();
  const [looks] = [d.looks];
  await until(() => d.looks > looks);
  await sleep(400);
  assert.deepEqual([d.starts.length, d.looks], [1, looks + 1]);
});

test('down, and back for a moment while systemd is asked: only one of the two that look for it starts one', async (t) => {
  let there = null;
  const answers = [];
  const c = shim(t, tempDir(), {
    times: { startMs: 20, quietMs: 20, downLookMs: 60_000, downStartsMs: [50] },
    connect: async () => there,
    systemd: () => (answers.length ? new Promise((done) => { answers.push(done); }) : (answers.push(null), Promise.resolve(false))),
  });
  await c.initialize();
  await until(() => answers.length === 2); // stayDown() asks
  const s = there = fakeSocket();
  c.call(1, 'find', { text: 'x' });
  await until(() => s.ids().includes(1));
  there = null;
  s.emit('close');
  await until(() => answers.length === 3); // reconnect() asks
  answers[1](false);
  await sleep(50);
  assert.equal(c.starts.length, 1);
  answers[2](false);
  await until(() => c.starts.length === 2);
});

test('down, and back for a moment while it waits for systemd: after that only one looks for the service, not two', async (t) => {
  let there = null;
  let coming = false;
  const c = shim(t, tempDir(), {
    // Two looks are far enough apart for a service to come and go in between.
    times: { pollMs: 150, startMs: 20, quietMs: 10_000, systemdStartMs: 10_000, downLookMs: 60_000, downStartsMs: [50] },
    connect: async () => there,
    systemd: async () => coming,
  });
  await c.initialize();
  assert.equal(c.starts.length, 1);
  coming = true;
  const looks = c.looks;
  await until(() => c.looks >= looks + 3); // stayDown() waits for systemd, and looks meanwhile
  const s = there = fakeSocket();
  c.call(1, 'find', { text: 'x' });
  await until(() => s.ids().includes(1));
  there = null;
  s.emit('close');
  // From here on reconnect() is at it.
  const from = c.looks;
  await sleep(1200);
  assert.ok(c.looks - from >= 2 && c.looks - from <= 9, `${c.looks - from} looks in 1.2 s, one each 150 ms`);
});

test('systemdBringsBack: asks only about a unit that serves this folder, and never waits long', async (t) => {
  const dir = tempDir();
  const root = join(dir, '..');
  const bin = join(root, 'bin');
  const units = join(root, 'xdg', 'systemd', 'user');
  mkdirSync(bin);
  mkdirSync(units, { recursive: true });
  const calls = join(root, 'calls');
  const env = { PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: join(root, 'xdg') };
  const systemctl = (script) => { writeFileSync(join(bin, 'systemctl'), `#!/bin/sh\necho "$@ $XDG_RUNTIME_DIR" >> '${calls}'\n${script}\n`); chmodSync(join(bin, 'systemctl'), 0o755); };
  const unit = (configDir) => writeFileSync(join(units, 'cctether.service'), renderUnit({ nodePath: '/n', cliPath: '/c', configDir }));
  systemctl('echo active');
  assert.equal(await systemdBringsBack(dir, env), false, 'no unit');
  unit(join(root, 'other'));
  assert.equal(await systemdBringsBack(dir, env), false, 'the unit is for another folder');
  assert.equal(existsSync(calls), false, 'systemd was not asked about it');
  unit(dir);
  for (const [state, expected] of [['active', true], ['activating', true], ['deactivating', true], ['reloading', true], ['inactive', false], ['failed', false], ['unknown', false]]) {
    systemctl(`echo ${state}\n${state === 'active' ? '' : 'exit 3'}`);
    assert.equal(await systemdBringsBack(dir, env), expected, state);
  }
  // A change made with `systemctl --user edit` can give it other settings.
  systemctl('echo active');
  const edits = join(units, 'cctether.service.d');
  mkdirSync(edits);
  writeFileSync(join(edits, 'override.conf'), '[Service]\nEnvironment=CCTETHER_HOME=/other\n');
  assert.equal(await systemdBringsBack(dir, env), false, 'an edit names another folder');
  unit('/other');
  writeFileSync(join(edits, 'override.conf'), `[Service]\nEnvironment=CCTETHER_HOME=${dir}\n`);
  assert.equal(await systemdBringsBack(dir, env), true, 'an edit names this folder');
  rmSync(edits, { recursive: true });
  unit(dir);
  await systemdBringsBack(dir, { ...env, XDG_RUNTIME_DIR: '/run/other' });
  // A client that passes on only a few variables: systemd is where it usually is.
  const asked = readFileSync(calls, 'utf8').trim().split('\n');
  assert.equal(asked[0], `--user is-active cctether /run/user/${process.getuid()}`);
  assert.equal(asked.at(-1), '--user is-active cctether /run/other');
  systemctl('exec sleep 20');
  const t0 = performance.now();
  assert.equal(await systemdBringsBack(dir, env), false, 'no answer');
  assert.ok(performance.now() - t0 < 5000);
  assert.equal(await systemdBringsBack(dir, { ...env, PATH: join(root, 'empty') }), false, 'no systemctl');
  // A unit that names no folder uses the default one, and systemd found it by the same XDG_CONFIG_HOME.
  writeFileSync(join(units, 'cctether.service'), '[Service]\nExecStart=/n /c daemon\n');
  systemctl('echo active');
  assert.equal(await systemdBringsBack(dir, env), false);
  assert.equal(await systemdBringsBack(join(root, 'xdg', 'cctether'), env), true);
  assert.equal(await systemdBringsBack(join(homedir(), '.config', 'cctether'), env), false);
});

// ---- sockets ---------------------------------------------------------------------------------

/** A connection to nothing: what the shim writes is in `wrote`. */
function fakeSocket() {
  const s = new EventEmitter();
  return Object.assign(s, {
    wrote: [],
    ended: false,
    setEncoding() {},
    write(line) { s.wrote.push(JSON.parse(line)); },
    end() { s.ended = true; },
    destroy() {},
    answer: (id, text) => s.emit('data', JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }) + '\n'),
    ids: () => s.wrote.filter((m) => 'id' in m).map((m) => m.id),
  });
}

test('one attempt to connect at a time, however many requests ask for one', async (t) => {
  const dir = tempDir();
  let now = 0;
  let most = 0;
  let total = 0;
  const c = shim(t, dir, {
    times: { startMs: 60, downLookMs: 30, downStartsMs: [60_000] },
    connect: async () => { total++; most = Math.max(most, ++now); await sleep(25); now--; return null; },
  });
  c.call(0, 'find', { text: 'x' });
  await c.answer(0);
  for (let i = 1; i <= 60; i++) { c.call(i, 'find', { text: 'x' }); await sleep(3); }
  await c.answer(60);
  assert.equal(most, 1);
  assert.ok(total > 5);
  for (let i = 0; i <= 60; i++) assert.equal(c.answers(i).length, 1, `answers to ${i}`);
});

test('a call that comes while an attempt from before the service was there is under way is not told that there is none', async (t) => {
  const dir = tempDir();
  let svc = null;
  let begun = 0;
  const c = shim(t, dir, {
    times: { startMs: 60, downLookMs: 100, downStartsMs: [60_000] },
    connect: async (path, ms) => { begun++; const s = svc && await connectSocket(path, ms); await sleep(60); return s; },
  });
  c.call(0, 'list_tabs');
  assert.match(textOf(await c.answer(0)), DOWN);
  const n = begun;
  await until(() => begun > n); // it looks by itself
  svc = await service(t, dir);
  c.call(1, 'list_tabs');
  assert.equal(textOf(await c.answer(1)), 'list_tabs:ok');
});

test('... also not if it was another call that began that attempt', async (t) => {
  const dir = tempDir();
  let svc = null;
  let begun = 0;
  const c = shim(t, dir, {
    times: { startMs: 60, downLookMs: 60_000, downStartsMs: [60_000] },
    connect: async (path, ms) => { begun++; const s = svc && await connectSocket(path, ms); await sleep(100); return s; },
  });
  c.call(0, 'list_tabs');
  assert.match(textOf(await c.answer(0)), DOWN);
  await sleep(150);
  const n = begun;
  c.call(1, 'list_tabs');
  await until(() => begun === n + 1);
  svc = await service(t, dir);
  c.call(2, 'list_tabs');
  c.call(3, 'list_tabs');
  assert.match(textOf(await c.answer(1)), DOWN);
  assert.equal(textOf(await c.answer(2)), 'list_tabs:ok');
  assert.equal(textOf(await c.answer(3)), 'list_tabs:ok');
  assert.equal(begun, n + 2);
});

test('what an old connection still says changes nothing', async (t) => {
  const dir = tempDir();
  const sockets = [fakeSocket(), fakeSocket()];
  const [old, now] = sockets;
  let given = 0;
  const c = shim(t, dir, { connect: async () => sockets[given++] ?? null });
  c.call(1, 'click', { ref: 1 });
  await until(() => old.ids().includes(1));
  old.emit('close');
  assert.match(textOf(await c.answer(1)), /^The cctether service restarted/);
  c.call(1, 'click', { ref: 1 }); // the same id again, as some clients do
  c.call(2, 'find', { text: 'x' });
  await until(() => now.ids().length === 2);
  old.answer(1, 'late');
  old.answer(2, 'late');
  old.emit('close');
  old.emit('error', new Error('late'));
  await sleep(FAST.quietMs + 100);
  assert.deepEqual([c.answers(1).length, c.answers(2).length], [1, 0], 'nothing from it reaches the client');
  assert.equal(given, 2, 'its close starts no search');
  now.answer(2, 'right');
  now.answer(1, 'right');
  assert.equal(textOf(await c.answer(2)), 'right');
  await until(() => c.answers(1).length === 2);
  assert.deepEqual(now.ids().filter((id) => typeof id === 'number'), [1, 2]);
});

test('a service that hangs up at once: no wild loop, and every request is answered', async (t) => {
  const dir = tempDir();
  let given = 0;
  const c = shim(t, dir, {
    times: { pollMs: 50, quietMs: 300 },
    connect: async () => { given++; const s = fakeSocket(); setTimeout(() => s.emit('close'), 1); return s; },
  });
  c.call(1, 'find', { text: 'x' });
  await sleep(600);
  c.call(2, 'find', { text: 'x' });
  await c.answer(1);
  await c.answer(2);
  assert.ok(given <= 25, `${given} connections in 0.6 s`);
  assert.equal(c.answers(1).length, 1);
});

test('whatever happens in whatever order: one answer for each request, and none sent twice', async (t) => {
  const kinds = { service: 0, down: 0, lost: 0, dropped: 0 }; // how the requests ended
  // (How often each comes depends on how fast the computer is: on with it until there are enough.)
  for (let seed = 1; seed <= 6 || (seed <= 40 && Object.values(kinds).some((n) => n < 5)); seed++) {
    let state = seed;
    const rnd = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; };
    const sockets = [];
    let up = true;
    const c = shim(t, tempDir(), {
      times: { pollMs: 2, startMs: 25, systemdStartMs: 15, quietMs: 10, spreadMs: 10, systemdMs: 20, reconnectMs: 50, downLookMs: 10, downStartsMs: [15, 30] },
      random: rnd,
      systemd: async () => { await sleep(rnd() * 5); return rnd() < 0.5; },
      async connect() {
        await sleep(rnd() * 3);
        if (!up) return null;
        const s = fakeSocket();
        sockets.push(s);
        const write = s.write;
        s.write = (line) => {
          write(line);
          const m = JSON.parse(line);
          // Some requests never get an answer; some answers come when the connection is gone already.
          if ('id' in m && rnd() < 0.8) setTimeout(() => s.answer(m.id, `from ${sockets.indexOf(s)}`), rnd() * 12);
        };
        return s;
      },
    });
    const ids = [];
    const cancelled = new Set();
    for (let i = 1; i <= 150; i++) {
      const what = rnd();
      if (what < 0.75) {
        ids.push(i);
        if (rnd() < 0.8) c.call(i, ['click', 'find', 'navigate'][i % 3]);
        else c.send({ id: i, method: ['ping', 'tools/list'][i % 2] });
      } else if (what < 0.9 && ids.length) {
        const id = ids[Math.floor(rnd() * ids.length)];
        cancelled.add(id);
        c.cancel(id);
      } else if ((up = !up) === false) sockets.at(-1)?.emit('close');
      if (rnd() < 0.5) await sleep(rnd() * 8);
    }
    // The end: what the last service has not answered is answered when it goes, too.
    up = true;
    await until(() => sockets.at(-1)?.listenerCount('close'));
    await sleep(100);
    sockets.at(-1).emit('close');
    await sleep(100);
    const sentIds = sockets.flatMap((s) => s.ids());
    for (const id of ids) {
      const times = sentIds.filter((x) => x === id).length;
      assert.ok(times <= 1, `seed ${seed}: ${id} was sent ${times} times`);
      const answers = c.answers(id);
      // Cancelled before it was sent: dropped, without an answer.
      if (!answers.length && cancelled.has(id) && times === 0) { kinds.dropped++; continue; }
      assert.equal(answers.length, 1, `seed ${seed}: answers to ${id}, sent ${times} times`);
      const text = answers[0].result?.content?.[0].text ?? '';
      if (/^from/.test(text)) kinds.service++;
      else if (DOWN.test(text)) kinds.down++;
      else if (/^The cctether service restarted/.test(text)) kinds.lost++;
      if (DOWN.test(text)) assert.equal(times, 0, `seed ${seed}: ${id} was sent, so "not started" is wrong`);
    }
    c.end();
  }
  for (const [kind, n] of Object.entries(kinds)) assert.ok(n >= 5, `${kind}: only ${n}`);
});

test('messages in one JSON array are taken apart: each is held, cancelled and answered by itself', async (t) => {
  const { dir, svc, c } = await connected(t, { times: { quietMs: 3000 } });
  const call = (id, name) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } });
  c.raw(JSON.stringify([call(1, 'find'), { jsonrpc: '2.0', method: 'notifications/x' }, call(2, 'read_page')]));
  await c.answer(1);
  await c.answer(2);
  assert.deepEqual(svc.ids().slice(-2), [1, 2]);
  await goesAway(svc, c);
  c.raw(JSON.stringify([call(3, 'click'), call(4, 'type')]));
  c.cancel(3);
  c.raw('{nonsense');
  c.raw(JSON.stringify([call(5, 'hover'), 7, null, [call(6, 'drag')]]));
  const next = await service(t, dir);
  assert.equal(textOf(await c.answer(4)), 'type:ok');
  assert.equal(textOf(await c.answer(5)), 'hover:ok');
  assert.deepEqual(next.ids(), [4, 5]);
  // What is no message is passed on too: the service says what is wrong with it.
  assert.deepEqual(next.garbage, ['{nonsense', '7', 'null', JSON.stringify([[call(6, 'drag')]])]);
  for (const [id, n] of [[1, 1], [2, 1], [3, 0], [4, 1], [5, 1]]) assert.equal(c.answers(id).length, n, `answers to ${id}`);
});

test('an array inside such an array is no message: the service says so, and nothing in it runs', async (t) => {
  const { dir, svc, c } = await connected(t, { times: { quietMs: 3000 } });
  const ran = [];
  const browser = {
    status: () => ({ connected: true, info: { extension: '9.9.9' } }),
    call: async (tool) => { ran.push(tool); return { ok: true, data: { content: [{ type: 'text', text: `${tool}:ok` }] } }; },
  };
  const call = (id, name) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { ref: 1, ...(name === 'find' && { ref: undefined, text: 'x' }) } } });
  await goesAway(svc, c);
  c.raw(JSON.stringify([[call(1, 'click')], call(2, 'hover'), [[call(3, 'click')]], []]));
  c.cancel(1);
  // The real thing, not a stand-in: it takes an array on a line for a batch.
  const ctl = await startControl({
    socketPath: paths(dir).socket,
    onAdmin: async () => ({ ok: true }),
    onMcp(socket, rest) {
      const s = createMcpSession({ write: (l) => socket.write(`${l}\n`), browser, version: '9.9.9' });
      const feed = lineSplitter((l) => s.handleLine(l));
      socket.on('data', feed);
      if (rest) feed(rest);
    },
  });
  t.after(() => ctl.close());
  assert.equal(textOf(await c.answer(2)), 'hover:ok');
  c.raw(JSON.stringify([[call(4, 'click')], call(5, 'find')]));
  assert.equal(textOf(await c.answer(5)), 'find:ok');
  assert.deepEqual(ran, ['hover', 'find']);
  assert.equal(c.lines.filter((m) => m.id === null && m.error?.message === 'Invalid request').length, 4);
});

test('one that can\'t be written again, as it is nested too deep, takes nothing from the others in the array', async (t) => {
  const { dir, svc, c } = await connected(t, { times: { quietMs: 3000 } });
  const deep = '['.repeat(20_000) + ']'.repeat(20_000);
  const NOTHING = /^Nothing was done: its arguments are nested too deep\.$/;
  const call = (id, args) => `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"click","arguments":${args}}}`;
  await goesAway(svc, c);
  c.raw(`[${call(1, '{"ref":1}')},${call(2, deep)},{"jsonrpc":"2.0","method":"notifications/x","params":${deep}},${call(3, '{"ref":3}')},${deep}]`);
  assert.match(textOf(await c.answer(2)), NOTHING);
  assert.equal(c.lines.filter((m) => m.id === null).length, 1, 'only the last one is neither a request nor a notification');
  c.cancel(1);
  const next = await service(t, dir);
  assert.equal(textOf(await c.answer(3)), 'click:ok');
  assert.deepEqual(next.ids(), [3]);
  assert.deepEqual(next.garbage, []);
});

test('a cancellation counts however long its reason is, and gets no answer', async (t) => {
  const { dir, svc, c } = await connected(t, { times: { quietMs: 3000 }, service: { answer: (m, reply) => { if (m.params.name === 'find') reply('find:ok'); } } });
  const reason = 'x'.repeat(4.5 * 1024 * 1024);
  const cancel = (id) => c.send({ method: 'notifications/cancelled', params: { requestId: id, reason } });
  c.call(1, 'upload_file', {});
  await until(() => svc.ids().includes(1));
  cancel(1); // it was sent: the service has to know, it can still stop an upload
  await until(() => svc.seen.some((m) => m.method === 'notifications/cancelled'));
  assert.deepEqual(svc.seen.at(-1).params, { requestId: 1 });
  await goesAway(svc, c);
  c.call(2, 'click', { ref: 1 });
  cancel(2);
  c.send({ method: 'notifications/x', params: { reason } });
  c.call(3, 'find', { text: 'x' });
  const next = await service(t, dir);
  assert.equal(textOf(await c.answer(3)), 'find:ok');
  assert.deepEqual(next.ids(), [3]);
  assert.deepEqual(next.garbage, []);
  assert.deepEqual(c.lines.filter((m) => m.id === null || m.error), []);
  assert.equal(svc.connections, 1, 'the service hung up');
});

test('what is too long for the service is answered here, whether that is there or not', async (t) => {
  const { svc, c } = await connected(t);
  const long = 'x'.repeat(4.5 * 1024 * 1024);
  const NOTHING = /^Nothing was done: this is more than 4 MB, and the browser takes at most 1 MB\. Send less/;
  c.call(1, 'evaluate', { expression: long });
  assert.match(textOf(await c.answer(1)), NOTHING);
  // One in a batch, and a batch that is long only as a whole.
  const half = 'x'.repeat(2.5 * 1024 * 1024);
  const call = (id, text) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'type', arguments: { text } } });
  c.raw(JSON.stringify([call(2, long), call(3, half), call(4, half)]));
  assert.match(textOf(await c.answer(2)), NOTHING);
  assert.equal(textOf(await c.answer(3)), 'type:ok');
  assert.equal(textOf(await c.answer(4)), 'type:ok');
  c.send({ id: 5, method: 'tools/list', params: { long } });
  const r = await c.answer(5);
  assert.equal(r.error.code, -32600);
  assert.match(r.error.message, NOTHING);
  // So long that nobody reads it: whose it was is not known.
  c.raw('x'.repeat(33 * 1024 * 1024));
  assert.match((await until(() => c.lines.find((m) => m.id === null), 10_000)).error.message, NOTHING);
  c.call(6, 'find', { text: 'x' });
  assert.equal(textOf(await c.answer(6)), 'find:ok');
  assert.equal(svc.connections, 1, 'the service hung up');
  assert.deepEqual(svc.ids().slice(-3), [3, 4, 6]);
  await goesAway(svc, c);
  c.call(7, 'evaluate', { expression: long });
  assert.match(textOf(await c.answer(7)), NOTHING);
});

// ---- the end ---------------------------------------------------------------------------------

test('stdin ends: so does the process, whatever it is doing, and it starts nothing any more', async (t) => {
  const quick = { times: { exitMs: 50 } };
  const done = async (c, what) => {
    const { looks, starts: { length: n } } = c;
    const t0 = performance.now();
    c.end();
    await until(() => c.exits.length, 2000, `${what}: still running`);
    assert.ok(performance.now() - t0 < 1000, what);
    assert.deepEqual(c.exits, [0]);
    await sleep(FAST.quietMs + FAST.spreadMs + 100);
    assert.equal(c.starts.length, n, `${what}: it started a service after that`);
    assert.ok(c.looks <= looks + 1, `${what}: it looked for the service after that`);
  };
  // Waiting for the service it has started.
  const a = shim(t, tempDir(), { times: { startMs: 60_000, exitMs: 50 } });
  a.call(1, 'find', { text: 'x' });
  await until(() => a.starts.length === 1);
  await done(a, 'at the start');
  // Connected.
  const b = await connected(t, quick);
  await done(b.c, 'connected');
  // Right after the connection was lost.
  const c = await connected(t, quick);
  await c.svc.stop();
  await sleep(20);
  await done(c.c, 'reconnecting');
  // Down.
  const d = shim(t, tempDir(), { times: { startMs: 20, downStartsMs: [100], exitMs: 50 } });
  await d.initialize();
  await done(d, 'down');
});

test('a request piped in all at once, stdin closed behind it, is still answered if the service is there', async (t) => {
  const dir = tempDir();
  await service(t, dir);
  const c = shim(t, dir, { times: { exitMs: 200 } });
  c.call(1, 'find', { text: 'x' });
  c.end();
  assert.equal(textOf(await c.answer(1)), 'find:ok');
  await until(() => c.exits.length);
});

// ---- with real processes ---------------------------------------------------------------------

test('the real process ends with its stdin, also while it waits for a service', async (t) => {
  const dir = tempDir();
  const p = spawn(process.execPath, [ENTRY, dir, '100'], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, XDG_CONFIG_HOME: join(dir, 'xdg') } });
  t.after(() => p.kill());
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n');
  await until(() => existsSync(paths(dir).log), 5000, 'it did not try to start a service');
  p.stdin.end();
  const t0 = performance.now();
  const code = await new Promise((r) => p.on('exit', r));
  assert.equal(code, 0);
  assert.ok(performance.now() - t0 < 3000, `it took ${performance.now() - t0} ms`);
});

test('its own Node is gone (uninstalled since it started): the session lives on and finds the service that comes', async (t) => {
  const dir = tempDir();
  const node = process.execPath;
  process.execPath = join(dir, 'no-such-node');
  t.after(() => { process.execPath = node; });
  const c = shim(t, dir, { times: { startMs: 100 }, startService: spawnDaemon });
  c.call(1, 'find', { text: 'x' });
  assert.match(textOf(await c.answer(1)), DOWN);
  process.execPath = node;
  await service(t, dir);
  c.call(2, 'find', { text: 'x' });
  assert.equal(textOf(await c.answer(2)), 'find:ok');
});

test('the service can\'t even be tried to start (its folder can\'t be written): the client is told', async (t) => {
  const c = shim(t, tempDir(), { times: { startMs: 100 }, startService: () => { throw new Error('EACCES'); } });
  c.call(1, 'find', { text: 'x' });
  assert.match(textOf(await c.answer(1)), DOWN);
});

test('the real service, while another program has its port: answered in time, and back once the port is free', async (t) => {
  const dir = tempDir();
  const thief = createServer((s) => s.destroy());
  const listen = (port) => new Promise((resolve, reject) => { thief.once('error', reject); thief.listen(port, '127.0.0.1', () => { thief.off('error', reject); resolve(thief.address().port); }); });
  const port = await listen(0);
  await new Promise((r) => thief.close(r));
  saveConfig(dir, { ...initConfig(dir).cfg, port });
  const env = { ...process.env, CCTETHER_HOME: dir, XDG_CONFIG_HOME: join(dir, 'xdg') };
  const pids = [];
  const c = shim(t, dir, {
    times: { startMs: 20_000, quietMs: 100, reconnectMs: 1500, downLookMs: 200, downStartsMs: [1000] },
    startService: (P) => pids.push(spawnDaemon(P, CLI, env)),
  });
  t.after(async () => {
    c.end();
    thief.close();
    const alive = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };
    for (const pid of pids) if (alive(pid)) process.kill(pid);
    await until(() => !pids.some(alive));
  });
  await c.initialize(20_000); // a new Node process, on a computer that may be busy
  c.initialized();
  c.call(1, 'list_tabs');
  assert.match(textOf(await c.answer(1)), /^No browser is connected/, 'the real service answers');
  // Take the port as soon as it lets go of it.
  const n = c.looks;
  await adminRequest(paths(dir).socket, { cmd: 'stop' });
  await until(() => listen(port).then(() => true, () => false));
  await until(() => c.looks > n);
  const t0 = performance.now();
  c.call(2, 'list_tabs');
  const r = await c.answer(2, 10_000);
  assert.match(textOf(r), DOWN);
  assert.ok(r.at - t0 < 4000, `answered after ${r.at - t0} ms`);
  await until(() => /used by another program/.test(readFileSync(paths(dir).log, 'utf8')), 5000, 'the log doesn\'t say why');
  await new Promise((r2) => thief.close(r2));
  await until(async () => { const s = await connectSocket(paths(dir).socket, 500); s?.destroy(); return s; }, 10_000, 'it did not start the service again');
  c.call(3, 'list_tabs');
  assert.match(textOf(await c.answer(3)), /^No browser is connected/);
  for (const id of [1, 2, 3]) assert.equal(c.answers(id).length, 1);
});
