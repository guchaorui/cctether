// Connections the service turns away (SPEC §4.4): they hear why, and are then neither read nor
// waited for. Raw sockets, because a WebSocket library always answers a close frame.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { PROTO, b64u } from '../src/protocol.js';
import { startGateway, rawClient, tcpClient, makeExtension, wsFrame, sleep, until } from './helpers.js';

const EVIL = 'https://not-allowed.example';
const hello = () => ({ t: 'hello', proto: PROTO, cn: b64u(randomBytes(32)) });

/** Not awaited: it waits until the clients are gone, and those are ended in later hooks. */
const finallyClose = (t, g) => t.after(() => { g.gw.close(); });

/** Each of these clients has been told off: the service's close frame has arrived. */
const allRefused = (clients) => until(() => clients.every((c) => c.frames.some((f) => f.opcode === 8)));

/** Go on sending a byte now and then: that is how a client on a bare socket notices it was cut off. */
function keepTalking(c) {
  const timer = setInterval(() => { if (c.socket.writable) c.socket.write('x'); }, 40);
  c.socket.on('close', () => clearInterval(timer));
}

/** Every way to be turned away: [name, what the client does, HTTP status, close code, error code]. */
const WAYS = [
  ['a web page (Origin not allowed)', (g) => tcpClient(g.port, { origin: EVIL }), 101, 4403, 'origin_rejected'],
  ['another path', (g) => tcpClient(g.port, { path: '/other' }), 404],
  ['not a hello', (g) => { const c = tcpClient(g.port); c.text({ t: 'auth' }); return c; }, 101, 4400],
  ['another protocol version', (g) => { const c = tcpClient(g.port); c.text({ ...hello(), proto: PROTO + 1 }); return c; }, 101, 4426, 'update_server'],
  ['the wrong key', async (g) => {
    const c = tcpClient(g.port);
    c.text(hello());
    assert.equal(JSON.parse((await c.next()).payload).t, 'challenge');
    c.text({ t: 'auth', cp: b64u(randomBytes(32)) });
    return c;
  }, 101, 4401, 'auth_rejected'],
  ['silence', (g) => tcpClient(g.port), 101, 4408],
];

test('a client that was turned away and never answers is cut off after about a second', async (t) => {
  const g = await startGateway({ handshakeTimeoutMs: 300 });
  finallyClose(t, g);
  await Promise.all(WAYS.map(async ([name, act, status, code, error]) => {
    const c = await act(g);
    t.after(() => c.socket.destroy());
    await until(() => c.endedAt, 3000, `${name}: the service did not finish`);
    keepTalking(c);
    assert.equal(c.status, status, name);
    if (code) {
      assert.equal(await c.closeCode(), code, name);
      const said = c.frames.filter((f) => f.opcode === 1).map((f) => JSON.parse(f.payload).code);
      assert.deepEqual(said, error ? [error] : [], name);
    }
    await until(() => c.closedAt, 8000, `${name}: still connected`);
    const took = c.closedAt - c.endedAt;
    assert.ok(took > 700 && took < 5000, `${name}: cut off after ${took} ms`);
  }));
});

test('too many handshakes at once: the ones turned away with a 503 are cut off too', async (t) => {
  const g = await startGateway({ handshakeTimeoutMs: 20_000 });
  finallyClose(t, g);
  const waiting = Array.from({ length: 16 }, () => tcpClient(g.port));
  t.after(() => waiting.forEach((c) => c.socket.destroy()));
  await until(() => waiting.every((c) => c.status === 101));
  const c = tcpClient(g.port, { head: Buffer.alloc(1000) });
  t.after(() => c.socket.destroy());
  await until(() => c.endedAt);
  assert.equal(c.status, 503);
  keepTalking(c);
  await until(() => c.closedAt, 8000, 'still connected');
});

test('an ordinary client gets the reason and the close code, and is not kept waiting', async (t) => {
  const g = await startGateway({ refusedLingerMs: 8000 });
  finallyClose(t, g);
  for (const [origin, first, code, error] of [
    [EVIL, null, 4403, 'origin_rejected'],
    [undefined, { ...hello(), proto: 0 }, 4426, 'update_extension'],
    [undefined, { t: 'nonsense' }, 4400, null],
  ]) {
    const c = rawClient(g.url, origin && { origin });
    await c.opened;
    const t0 = Date.now();
    if (first) c.send(first);
    if (error) assert.equal((await c.next()).code, error);
    assert.equal(await c.closed, code);
    assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0} ms`);
  }
});

test('what a client sends after it was turned away is not kept in memory', async (t) => {
  setFlagsFromString('--expose_gc');
  const gc = runInNewContext('gc');
  const g = await startGateway({ refusedLingerMs: 60_000 }); // long, to measure without hurry
  finallyClose(t, g);
  const memory = async () => { await sleep(300); gc(); await sleep(50); gc(); return process.memoryUsage().arrayBuffers; };
  const N = 40;
  const start = wsFrame(Buffer.alloc(0), { length: 1_000_000 }); // a frame that says 1,000,000 bytes and never ends
  const rest = Buffer.alloc(999_000);
  const clients = [];
  t.after(() => clients.forEach((c) => c.socket.destroy()));

  const before = await memory();
  for (let i = 0; i < N; i++) clients.push(tcpClient(g.port, { origin: EVIL }));
  await allRefused(clients);
  for (const c of clients) { c.socket.write(start); c.socket.write(rest); }
  const kept = (await memory()) - before;
  // Not nothing: Node itself reads on until its own buffer is full (64 KiB), and then stops.
  assert.ok(kept < N * 300_000, `${Math.round(kept / N / 1000)} KB are kept for each`);

  // Bytes that come with the upgrade request are read before anyone is refused: they are dropped.
  for (const c of clients.splice(0)) c.socket.destroy();
  const M = 150;
  const head = Buffer.concat([start, Buffer.alloc(50_000)]);
  const before2 = await memory();
  for (let i = 0; i < M; i++) clients.push(tcpClient(g.port, { origin: EVIL, head }));
  await allRefused(clients);
  const kept2 = (await memory()) - before2;
  assert.ok(kept2 < M * 25_000, `${Math.round(kept2 / M / 1000)} KB are kept for each`);
});

test('a client that sends more than a handshake takes is turned away, and not read to the end', async (t) => {
  const gc = runInNewContext('gc');
  const g = await startGateway({ handshakeTimeoutMs: 20_000, refusedLingerMs: 60_000 });
  finallyClose(t, g);
  const memory = async () => { await sleep(300); gc(); await sleep(50); gc(); return process.memoryUsage().arrayBuffers; };
  const N = 16;
  const clients = Array.from({ length: N }, () => tcpClient(g.port));
  t.after(() => clients.forEach((c) => c.socket.destroy()));
  await until(() => clients.every((c) => c.status === 101));
  const before = await memory();
  // A frame of a megabyte that never ends: until then it is no message anybody could refuse.
  for (const c of clients) { c.socket.write(wsFrame(Buffer.alloc(0), { length: 1_000_000 })); c.socket.write(Buffer.alloc(999_000)); }
  await allRefused(clients);
  assert.equal(await clients[0].closeCode(), 4400);
  assert.equal(g.logs.filter((l) => /^handshake failed .*: too much data$/.test(l)).length, N);
  const kept = (await memory()) - before;
  assert.ok(kept < N * 300_000, `${Math.round(kept / N / 1000)} KB are kept for each`);
  // And their places are free: the next one isn't told 503.
  const next = tcpClient(g.port);
  t.after(() => next.socket.destroy());
  await until(() => next.status);
  assert.equal(next.status, 101);
});

test('refused connections take none of the 16 places: the user\'s own browser still gets in', async (t) => {
  const g = await startGateway({ refusedLingerMs: 60_000 });
  finallyClose(t, g);
  const refused = Array.from({ length: 40 }, () => tcpClient(g.port, { origin: EVIL }));
  t.after(() => refused.forEach((c) => c.socket.destroy()));
  await allRefused(refused);
  const ext = makeExtension({ url: g.url, key: g.key });
  t.after(() => ext.stop());
  ext.start();
  await ext.waitFor((s) => s.conn === 'connected');
});

test('a frame that breaks the rules harms nobody, whenever it comes', async (t) => {
  const g = await startGateway({ handshakeTimeoutMs: 20_000, refusedLingerMs: 200 });
  finallyClose(t, g);
  const broken = Buffer.from([0xf1, 0x80, 0, 0, 0, 0]); // reserved bits set
  const huge = wsFrame(Buffer.alloc(0), { length: 1024 * 1024 + 1 });
  for (const bad of [broken, huge]) {
    // With the request of a client that is refused, right after it, and after the refusal.
    const a = tcpClient(g.port, { origin: EVIL, head: bad });
    const b = tcpClient(g.port, { origin: EVIL });
    b.socket.write(bad);
    const c = tcpClient(g.port, { origin: EVIL });
    await until(() => c.endedAt);
    c.socket.write(bad);
    for (const x of [a, b, c]) {
      assert.equal(await x.closeCode(), 4403);
      keepTalking(x);
      await until(() => x.closedAt, 8000, 'still connected');
    }
  }
  // From a client that is let in so far: its handshake has failed, at once, and that counts.
  const failures = () => g.logs.filter((l) => /handshake failed .*bad frame/.test(l)).length;
  for (const [i, bad] of [broken, huge, broken, huge, broken].entries()) {
    const n = failures();
    // Also in one piece with its request.
    const c = tcpClient(g.port, i < 2 ? { head: bad } : {});
    if (i >= 2) c.socket.write(bad);
    await until(() => failures() === n + 1, 8000, 'the handshake went on');
    keepTalking(c);
    await until(() => c.closedAt, 8000, 'still connected');
  }
  const next = rawClient(g.url);
  assert.deepEqual(await next.next(), { t: 'error', code: 'rate_limited' });
  assert.equal(await next.closed, 4401);
});
