// The extension's connection code (extension/background/connection.js) against a stand-in service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { makeExtension, sleep } from './helpers.js';
import { standIn } from './standin.js';
import { fragmentSlices } from '../src/gateway.js';

/** An extension connected to a stand-in service. */
async function connect(t, opts = {}) {
  const service = await standIn();
  t.after(() => service.close());
  const ext = makeExtension({ url: service.url, key: service.key, ...opts });
  t.after(() => ext.stop());
  ext.start();
  const c = await service.connected;
  c.send({ t: 'welcome', server: '9.9.9' });
  await ext.waitFor((s) => s.conn === 'connected');
  return { ext, c };
}

test('a call says which client session it comes from; anything that is not a session id counts as none', async (t) => {
  const { c } = await connect(t, { onCall: async (tool, args, { session }) => ({ ok: true, data: { tool, session } }) });
  const uuid = '0b8f6f0a-5f0e-4f0a-9d55-0c5a2f8f7a11';
  const cases = [
    [uuid, uuid], ['abcdefgh', 'abcdefgh'], ['A-9'.repeat(21), 'A-9'.repeat(21)],
    [undefined, null], [null, null], ['short', null], ['x'.repeat(65), null], ['has a space', null], ['new\nline-1', null], ['日本語日本語日本語', null], [12345678, null], [['abcdefgh'], null], ['', null],
  ];
  for (const [i, [session, expected]] of cases.entries()) {
    c.send({ t: 'call', id: i + 1, tool: 'find', args: {}, ...(session === undefined ? {} : { session }) });
    assert.deepEqual((await c.next((m) => m.t === 'result')).data, { tool: 'find', session: expected }, JSON.stringify(session));
  }
  // An upload arrives in fragments, with the session inside the message.
  const upload = JSON.stringify({ t: 'call', id: 99, tool: 'upload_file', args: { files: [{ data: 'A'.repeat(40_000) }] }, session: uuid });
  const slices = fragmentSlices(upload);
  assert.ok(slices.length > 1);
  slices.forEach((s, i) => c.send({ t: 'frag', i, n: slices.length, s }));
  assert.deepEqual((await c.next((m) => m.t === 'result')).data, { tool: 'upload_file', session: uuid });
});

test('big results go out in pieces small enough for a slow line', async (t) => {
  const big = 'A'.repeat(200_000) + '中文"\\\n\u0001😀'.repeat(5_000);
  const { c } = await connect(t, { onCall: async () => ({ ok: true, data: { content: [{ type: 'text', text: big }] } }) });
  c.send({ t: 'call', id: 1, tool: 'screenshot', args: {} });
  let text = '';
  let pieces = 0;
  for (;;) {
    const m = await c.next((x) => x.t !== 'ping' && x.t !== 'info');
    assert.equal(m.t, 'frag');
    assert.ok(m.s.length <= 32_000, `a piece of ${m.s.length} characters`);
    text += m.s;
    pieces++;
    if (m.end) break;
  }
  assert.ok(pieces > 6);
  assert.equal(JSON.parse(text).data.content[0].text, big);
});

test('replaced by another browser, then the worker restarts: the network coming back does not take over', async (t) => {
  const service = await standIn();
  t.after(() => service.close());
  let sockets = 0;
  const ext = makeExtension({ url: service.url, key: service.key, options: { createSocket: () => { sockets++; throw new Error('must not connect'); } } });
  t.after(() => ext.stop());
  ext.conn.start({ url: service.url, key: new Uint8Array(service.key) }, { replaced: true });
  ext.conn.networkLost();
  ext.conn.networkBack();
  ext.conn.tick();
  await sleep(50);
  assert.equal(ext.status.conn, 'replaced');
  assert.equal(sockets, 0);
  // Only the user takes the place back.
  ext.conn.reconnectNow();
  assert.equal(sockets, 1);
});

test('pairing with another service during a handshake: the new one is not checked with the old key', async (t) => {
  const [a, b] = [await standIn(), await standIn({ key: randomBytes(32) })];
  t.after(() => { a.close(); b.close(); });
  // Hold the first service's key at the moment it is being imported.
  const { subtle } = globalThis.crypto;
  const real = subtle.importKey;
  let held = null;
  let release;
  subtle.importKey = async (...args) => {
    held ??= new Promise((r) => { release = r; });
    await held;
    return real.apply(subtle, args);
  };
  t.after(() => { delete subtle.importKey; });
  const ext = makeExtension({ url: a.url, key: a.key });
  t.after(() => ext.stop());
  ext.start();
  while (!held) await sleep(5);
  ext.conn.start({ url: b.url, key: new Uint8Array(b.key) });
  release();
  const c = await Promise.race([b.connected, sleep(3000)]);
  assert.ok(c, `the new service was refused: ${JSON.stringify(ext.status)}`);
  c.send({ t: 'welcome', server: '9.9.9' });
  await ext.waitFor((s) => s.conn === 'connected');
});
