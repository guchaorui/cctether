// A slow line from the browser (SPEC §4.4): while a large result is on its way, the extension's ping
// waits behind it. The service shows that it is there, so that the extension keeps the connection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createServer, connect } from 'node:net';
import { BrowserConnection } from '../src/gateway.js';
import { SessionCipher } from '../src/protocol.js';
import { startGateway, makeExtension, rawBrowser, sleep, until } from './helpers.js';

const text = (s) => ({ content: [{ type: 'text', text: s }] });
const pongs = (b) => b.inbox.filter((m) => m.t === 'pong');

/** Send `bytes` in `n` pieces, one every `ms`. */
async function dribble(socket, bytes, n, ms) {
  const size = Math.ceil(bytes.length / n);
  for (let i = 0; i < bytes.length && socket.writable; i += size) {
    socket.write(bytes.subarray(i, i + size));
    await sleep(ms);
  }
}

test('one frame that arrives very slowly: the browser gets a pong now and then', async (t) => {
  const g = await startGateway({ quietMs: 200 });
  const b = await rawBrowser(g.port, g.key, { onCall: () => null });
  t.after(async () => { b.socket.destroy(); await g.gw.close(); });
  const answer = g.gw.call('screenshot', {}, 10_000);
  await until(() => b.calls.length === 1);
  await sleep(500);
  assert.equal(pongs(b).length, 0, 'nothing comes in: nothing to answer');
  const t0 = Date.now();
  await dribble(b.socket, b.seal({ t: 'result', id: b.calls[0].id, ok: true, data: text('x'.repeat(5000)) }), 50, 30);
  const took = Date.now() - t0;
  assert.deepEqual((await answer).data, text('x'.repeat(5000)), 'the frame was still good');
  const times = pongs(b).map((m) => m.at);
  assert.ok(times.length >= 4 && times.length <= took / 200 + 1, `${times.length} pongs in ${took} ms`);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 100, `two pongs ${times[i] - times[i - 1]} ms apart`);
  // A ping gets its own answer as always, and only that.
  const n = pongs(b).length;
  await sleep(300);
  b.send({ t: 'ping' });
  await until(() => pongs(b).length > n);
  await sleep(50);
  assert.equal(pongs(b).length, n + 1);
});

test('bytes alone don\'t keep a connection: without a whole frame it still ends as idle', async (t) => {
  const g = await startGateway({ quietMs: 100, idleTimeoutMs: 600 });
  const b = await rawBrowser(g.port, g.key);
  t.after(async () => { b.socket.destroy(); await g.gw.close(); });
  let sent = false;
  const sending = dribble(b.socket, b.seal({ t: 'ping', pad: 'x'.repeat(5000) }), 60, 30).then(() => { sent = true; });
  assert.equal(await b.tcp.closeCode(), 4408);
  assert.equal(sent, false, 'closed in the middle of the frame');
  assert.ok(pongs(b).length >= 2);
  const n = pongs(b).length;
  await sending;
  assert.equal(pongs(b).length, n, 'none after the end');
});

test('fragments going out count as sending; nothing listens on the socket once the connection is over', async (t) => {
  const [up, down] = [randomBytes(32), randomBytes(32)];
  const reader = new SessionCipher(up, down);
  const sent = []; // { t, at }
  const count = (t) => sent.filter((m) => m.t === t).length;
  const ws = Object.assign(new EventEmitter(), {
    bufferedAmount: 0,
    // Each frame is on its way for 40 ms: the next fragment waits for that.
    send(frame) { sent.push({ t: reader.open(frame).t, at: performance.now() }); this.bufferedAmount = 1e6; setTimeout(() => { this.bufferedAmount = 0; }, 40); },
    close() {},
    terminate() {},
  });
  const socket = new EventEmitter();
  const c = new BrowserConnection(ws, new SessionCipher(down, up), '127.0.0.1', '9.9.9', () => {}, { socket, quietMs: 150 });
  c.start();
  const bytes = setInterval(() => socket.emit('data', Buffer.from('x')), 10);
  t.after(() => clearInterval(bytes));
  const call = c.call('upload_file', { data: 'A'.repeat(300_000) }, 10_000, { fragments: true }).catch((e) => e.code);
  await until(() => count('frag') === 19);
  await until(() => sent.at(-1).t === 'pong', 5000, 'no pong after the fragments');
  sent.forEach((m, i) => { if (m.t === 'pong') assert.ok(m.at - sent[i - 1].at >= 149, `a pong ${m.at - sent[i - 1].at} ms after another message`); });
  assert.equal(socket.listenerCount('data'), 1);
  c.close(4503, 'shutdown');
  assert.equal(socket.listenerCount('data'), 0);
  assert.equal(await call, 'disconnected');
});

/** A TCP relay that passes client → server bytes at `rate` bytes/s, and makes the client wait. */
async function slowUplink(targetPort, rate) {
  const sockets = new Set();
  const server = createServer((client) => {
    const upstream = connect(targetPort, '127.0.0.1');
    for (const s of [client, upstream]) { sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); }
    let waiting = Buffer.alloc(0);
    const tick = setInterval(() => {
      upstream.write(waiting.subarray(0, rate / 50));
      waiting = waiting.subarray(rate / 50);
      if (waiting.length < 16 * 1024) client.resume();
    }, 20);
    client.on('data', (d) => { waiting = Buffer.concat([waiting, d]); if (waiting.length >= 16 * 1024) client.pause(); });
    upstream.on('data', (d) => client.write(d));
    client.on('close', () => { clearInterval(tick); upstream.destroy(); });
    upstream.on('close', () => { clearInterval(tick); client.destroy(); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, close() { for (const s of sockets) s.destroy(); server.close(); } };
}

test('the extension keeps the connection while a large result crawls through a slow line', async (t) => {
  // Everything ten times faster than in real life: a heartbeat of 1 s, a pong due within 1 s.
  const g = await startGateway({ quietMs: 300 });
  const line = await slowUplink(g.port, 300_000);
  const big = 'x'.repeat(1_200_000); // about 4 s
  const ext = makeExtension({
    url: `ws://127.0.0.1:${line.port}/cctether`, key: g.key, options: { heartbeatMs: 1000, pongTimeoutMs: 1000 },
    onCall: async () => ({ ok: true, data: text(big) }),
  });
  t.after(async () => { ext.stop(); line.close(); await g.gw.close(); });
  ext.start();
  await ext.waitFor((s) => s.conn === 'connected');
  const before = ext.statuses.length;
  const t0 = Date.now();
  assert.equal((await g.gw.call('screenshot', {}, 20_000)).data.content[0].text.length, big.length);
  assert.ok(Date.now() - t0 > 2500, `it took only ${Date.now() - t0} ms`);
  assert.ok(ext.statuses.slice(before).every((s) => s.conn === 'connected'), 'the connection dropped');
});
