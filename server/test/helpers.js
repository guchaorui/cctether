import { WebSocket as WsClient } from 'ws';
import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';
import { Gateway } from '../src/gateway.js';
import { FailureLimiter } from '../src/ratelimit.js';
import { PROTO, LABEL_CLIENT, b64u, fromB64u, newNonce, proof, deriveSessionKeys, SessionCipher } from '../src/protocol.js';
import { Connection } from '../../extension/background/connection.js';
import { DEFAULT_EXTENSION_IDS } from '../src/config.js';

export const EXT_ID = DEFAULT_EXTENSION_IDS[0];
export const ORIGIN = `chrome-extension://${EXT_ID}`;

export async function startGateway(opts = {}) {
  const key = opts.key ?? randomBytes(32);
  const logs = [];
  const gw = new Gateway({
    key, extensionIds: [EXT_ID], version: '9.9.9', log: (m) => logs.push(m),
    limiter: opts.limiter ?? new FailureLimiter(), handshakeTimeoutMs: opts.handshakeTimeoutMs ?? 1000,
    idleTimeoutMs: opts.idleTimeoutMs, refusedLingerMs: opts.refusedLingerMs, quietMs: opts.quietMs,
    reconnectMs: opts.reconnectMs,
  });
  const port = await gw.listen(0);
  return { gw, key, port, url: `ws://127.0.0.1:${port}/cctether`, logs };
}

/** The real extension connection code, with a Node WebSocket that can set Origin. */
export function makeExtension({ url, key, origin = ORIGIN, onCall, headers, options = {} } = {}) {
  const statuses = [];
  let status = {};
  const waiters = [];
  const conn = new Connection({
    createSocket: (u) => new WsClient(u, { origin, headers }),
    onStatus: (patch) => {
      status = { ...status, ...patch };
      statuses.push(status);
      for (const w of [...waiters]) if (w.pred(status)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(status); }
    },
    onCall: onCall ?? (async (tool, args) => ({ ok: true, data: { content: [{ type: 'text', text: `${tool}:${JSON.stringify(args)}` }] } })),
    getInfo: () => ({ extension: '0.1.0', browser: 'TestBrowser 1', platform: 'test' }),
    ...options,
  });
  return {
    conn,
    statuses,
    get status() { return status; },
    waitFor(pred, ms = 3000) {
      if (pred(status)) return Promise.resolve(status);
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) { waiters.splice(i, 1); reject(new Error(`timeout; last status ${JSON.stringify(status)}`)); } }, ms);
      });
    },
    start: () => conn.start({ url, key: new Uint8Array(key) }),
    stop: () => conn.stop(),
  };
}

/** A raw client for poking at the handshake by hand. */
export function rawClient(url, { origin = ORIGIN, headers } = {}) {
  const ws = new WsClient(url, { origin, headers });
  const inbox = [];
  const waiters = [];
  let closed = null;
  ws.on('message', (data, isBinary) => {
    const m = isBinary ? data : JSON.parse(data.toString());
    const w = waiters.shift();
    if (w) w(m); else inbox.push(m);
  });
  const closedP = new Promise((r) => ws.on('close', (code) => { closed = code; r(code); }));
  ws.on('error', () => {});
  return {
    ws,
    opened: new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); ws.on('unexpected-response', (_req, res) => reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode }))); }),
    next: (ms = 2000) => inbox.length ? Promise.resolve(inbox.shift()) : new Promise((resolve, reject) => {
      waiters.push(resolve);
      setTimeout(() => reject(new Error('no message')), ms);
    }),
    closed: closedP,
    get closeCode() { return closed; },
    send: (obj) => ws.send(typeof obj === 'string' || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj)),
  };
}

/** One WebSocket frame from a client, masked with zeros. `length`: what the header says, if not true. */
export function wsFrame(payload, { opcode = 2, length = payload.length } = {}) {
  let head;
  if (length < 126) head = Buffer.from([0x80 | opcode, 0x80 | length]);
  else if (length < 65536) { head = Buffer.from([0x80 | opcode, 0x80 | 126, 0, 0]); head.writeUInt16BE(length, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(length), 2); }
  return Buffer.concat([head, Buffer.alloc(4), payload]);
}

/**
 * A client on a bare TCP socket, for what a WebSocket library never does: stop in the middle of a
 * frame, go on after the close frame, never answer it.
 * @param {Buffer} [o.head]  bytes sent in one piece with the upgrade request
 */
export function tcpClient(port, { origin = ORIGIN, path = '/cctether', head = Buffer.alloc(0) } = {}) {
  const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
  const c = {
    socket,
    status: null, // of the HTTP answer
    frames: [], // { opcode, payload } from the service
    onFrame: null,
    endedAt: null, // the service finished sending
    closedAt: null, // the connection is gone
    /** The first frame not taken yet. */
    next: async () => { await until(() => c.frames.length, 5000, 'no frame came'); return c.frames.shift(); },
    /** The code in the close frame the service sent. */
    closeCode: async () => (await until(() => c.frames.find((f) => f.opcode === 8), 5000, 'no close frame came')).payload.readUInt16BE(0),
    text: (obj) => socket.write(wsFrame(Buffer.from(JSON.stringify(obj)), { opcode: 1 })),
  };
  socket.on('error', () => {});
  socket.on('end', () => { c.endedAt = Date.now(); });
  socket.on('close', () => { c.closedAt = Date.now(); });
  let buf = Buffer.alloc(0);
  socket.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    if (c.status === null) {
      const i = buf.indexOf('\r\n\r\n');
      if (i < 0) return;
      c.status = Number(buf.toString('latin1', 9, 12));
      buf = buf.subarray(i + 4);
    }
    while (buf.length >= 2) {
      const short = buf[1] & 0x7f;
      const at = short === 126 ? 4 : short === 127 ? 10 : 2;
      if (buf.length < at) return;
      const n = short === 126 ? buf.readUInt16BE(2) : short === 127 ? Number(buf.readBigUInt64BE(2)) : short;
      if (buf.length < at + n) return;
      const frame = { opcode: buf[0] & 0x0f, payload: buf.subarray(at, at + n) };
      buf = buf.subarray(at + n);
      if (c.onFrame) c.onFrame(frame); else c.frames.push(frame);
    }
  });
  socket.write(Buffer.concat([Buffer.from(`GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n`
    + `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nOrigin: ${origin}\r\n\r\n`), head]));
  return c;
}

/**
 * A browser made by hand on a tcpClient, authenticated with `key`. `inbox` has the decrypted
 * messages from the service, `calls` its calls (fragments joined); `onCall` gives their results.
 */
export async function rawBrowser(port, key, { info = {}, onCall = () => ({ content: [{ type: 'text', text: 'ok' }] }) } = {}) {
  const c = tcpClient(port);
  const cn = newNonce();
  c.text({ t: 'hello', proto: PROTO, cn: b64u(cn) });
  const sn = fromB64u(JSON.parse((await c.next()).payload).sn, 32);
  const { c2s, s2c } = deriveSessionKeys(key, cn, sn);
  const cipher = new SessionCipher(c2s, s2c);
  const b = {
    ...c, // the socket and its frames; `closedAt` and `endedAt` stay on `tcp`
    tcp: c,
    inbox: [], // { at, ...message }
    calls: [],
    /** The bytes of one encrypted message as a frame, e.g. to send them piece by piece. */
    seal: (obj) => wsFrame(cipher.seal(obj)),
    send: (obj) => c.socket.write(b.seal(obj)),
  };
  let pieces = [];
  c.onFrame = ({ opcode, payload }) => {
    if (opcode !== 2) return void c.frames.push({ opcode, payload });
    let m = cipher.open(Buffer.from(payload));
    b.inbox.push({ at: Date.now(), ...m });
    if (m.t === 'frag') {
      pieces.push(m.s);
      if (pieces.length < m.n) return;
      m = JSON.parse(pieces.join(''));
      pieces = [];
    }
    if (m.t !== 'call') return;
    b.calls.push(m);
    const data = onCall(m);
    if (data) b.send({ t: 'result', id: m.id, ok: true, data });
  };
  c.text({ t: 'auth', cp: b64u(proof(key, LABEL_CLIENT, cn, sn)) });
  await until(() => b.inbox.some((m) => m.t === 'welcome'), 5000, 'not let in');
  b.send({ t: 'info', extension: '0.11.0', browser: 'TestBrowser 1', platform: 'test', frag: true, ...info });
  return b;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait until fn() gives something, and return that. */
export async function until(fn, ms = 5000, what = 'timed out waiting') {
  for (const end = Date.now() + ms; ; await sleep(10)) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(what);
  }
}

/** A TCP relay in front of the gateway that can silently stop passing data (a dead network path). */
export async function blackholeProxy(targetPort) {
  const { createServer, connect } = await import('node:net');
  let dead = false;
  const sockets = new Set();
  const server = createServer((client) => {
    const upstream = connect(targetPort, '127.0.0.1');
    for (const s of [client, upstream]) { sockets.add(s); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); }
    client.on('data', (d) => { if (!dead) upstream.write(d); });
    upstream.on('data', (d) => { if (!dead) client.write(d); });
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    kill() { dead = true; },
    close() { for (const s of sockets) s.destroy(); server.close(); },
  };
}
