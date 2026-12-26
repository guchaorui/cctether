// Which client session a call comes from (SPEC §4.5, §5.2 "每个会话一个当前标签页"): the extension keeps
// a current tab for each, and an extension that can't is not given a call that could go astray.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDaemon } from '../src/daemon.js';
import { loadConfig, paths } from '../src/config.js';
import { connectSocket } from '../src/control.js';
import { createMcpSession, isSessionId, lineSplitter, INSTRUCTIONS } from '../src/mcp.js';
import { TOOLS } from '../src/tools.js';
import { rawBrowser, until } from './helpers.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const roots = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

/** The service itself, with a browser made by hand. `dir`: that of an earlier one, which this one replaces. */
async function service(t, info, { dir, onCall } = {}) {
  if (!dir) {
    const root = mkdtempSync(join(tmpdir(), 'cct-sess-'));
    roots.push(root);
    dir = join(root, 'h');
  }
  const logs = [];
  const d = await runDaemon({ dir, version: '0.11.0', log: (m) => logs.push(m), port: 0, exitOnSignal: false });
  t.after(() => d.shutdown('test over'));
  const browser = await rawBrowser(d.port, loadConfig(dir).key, { info, onCall });
  await until(() => d.gateway.status().info);
  return { dir, logs, browser, stop: () => d.shutdown('restart') };
}

/** A client on the control socket, as `cctether mcp` is one; `preamble`: what it says first. */
async function client(t, dir, preamble = {}) {
  const s = await connectSocket(paths(dir).socket);
  t.after(() => s.destroy());
  s.setEncoding('utf8');
  const replies = [];
  s.on('data', lineSplitter((l) => replies.push(JSON.parse(l))));
  s.write(JSON.stringify({ cctether: 1, mode: 'mcp', ...preamble }) + '\n');
  let id = 0;
  return async (name, args = {}) => {
    const mine = ++id;
    s.write(JSON.stringify({ jsonrpc: '2.0', id: mine, method: 'tools/call', params: { name, arguments: args } }) + '\n');
    const r = (await until(() => replies.find((m) => m.id === mine))).result;
    return { text: r.content[0].text, isError: r.isError === true };
  };
}

test('the session id goes to the extension with every call, and into no log', async (t) => {
  const s = await service(t);
  const session = 'a1b2c3d4-0000-4000-8000-abcdefABCDEF';
  const call = await client(t, s.dir, { session });
  await call('list_tabs');
  await call('click', { ref: 1 });
  writeFileSync(join(s.dir, 'scripts', 'a.js'), '1');
  await call('evaluate', { file: 'a.js' });
  writeFileSync(join(s.dir, 'uploads', 'a.bin'), Buffer.alloc(40_000)); // goes in fragments
  assert.equal((await call('upload_file', { files: ['a.bin'], tab: 1, origin: 'https://example.com', ref: 1 })).text, 'ok');
  assert.deepEqual(s.browser.calls.map((c) => c.tool), ['list_tabs', 'click', 'evaluate', 'upload_file']);
  for (const c of s.browser.calls) assert.equal(c.session, session, c.tool);
  assert.ok(s.browser.inbox.some((m) => m.t === 'frag'), 'the upload went in fragments');
  assert.equal(s.logs.join('\n').includes(session), false);

  // The same id again after a reconnect is the same session.
  const again = await client(t, s.dir, { session });
  await again('list_tabs');
  assert.equal(s.browser.calls.at(-1).session, session);
});

test('no session id, or a malformed one: the service makes one for the connection', async (t) => {
  const s = await service(t);
  const seen = new Set();
  for (const session of [undefined, 'short', 'x'.repeat(65), 'white space', 'line\nbreak1', 'under_score', 12345678, null, ['a1b2c3d4e5']]) {
    const call = await client(t, s.dir, { session });
    await call('list_tabs');
    await call('list_tabs');
    const [a, b] = s.browser.calls.slice(-2).map((c) => c.session);
    assert.match(a, UUID, JSON.stringify(session));
    assert.equal(a, b, 'the same for all its calls');
    seen.add(a);
  }
  assert.equal(seen.size, 9, 'another one for each connection');
  for (const id of ['abcdefgh', 'A-1-b-2-', 'x'.repeat(64)]) assert.equal(isSessionId(id), true, id);
});

test('two sessions and an extension that has one current tab for all: what acts must name its tab', async (t) => {
  const s = await service(t, { extension: '0.10.2' });
  const a = await client(t, s.dir, { session: 'session-a' });
  const b = await client(t, s.dir, { session: 'session-b' });
  // Alone: nothing changes once it has named its tab.
  assert.equal((await a('read_page', { tab: 4 })).isError, false);
  assert.equal((await a('click', { ref: 1 })).isError, false);
  // b comes: its click could land on the page a is reading.
  const r = await b('click', { ref: 1 });
  assert.equal(r.isError, true);
  assert.match(r.text, /^Nothing was done: another cctether session has used the browser .*version 0\.10\.2.*Pass `tab` \(ids from list_tabs\)\./);
  // It may have the number from reading the other session's page: in its own tab that is another element.
  assert.match(r.text, /Element numbers \(`ref`\) belong to the tab they were read from\.$/);
  assert.deepEqual(s.browser.calls.map((c) => `${c.session} ${c.tool}`), ['session-a read_page', 'session-a click'], 'nothing was sent for b');
  // With `tab`, what only looks, and what has no tab: as always.
  for (const [tool, args] of [['click', { ref: 1, tab: 5 }], ['read_page', {}], ['console_messages', {}], ['list_tabs', {}], ['open_tab', {}], ['list_extensions', {}], ['reload_extension', { id: 'a'.repeat(32) }]]) {
    assert.equal((await b(tool, args)).isError, false, tool);
  }
  // Now that b is there, the same goes for a, and for every tool that acts.
  for (const [tool, args] of [
    ['click', { ref: 1 }], ['type', { text: 'x' }], ['press_key', { key: 'Enter' }], ['scroll', { direction: 'down' }], ['hover', { ref: 1 }],
    ['drag', { from: { ref: 1 }, to: { ref: 2 } }], ['select_option', { ref: 1, value: 'x' }], ['evaluate', { expression: '1' }],
    ['navigate', { url: 'https://example.com' }], ['mute_tab', {}], ['resize_viewport', { width: 500 }],
    ['set_color_scheme', { scheme: 'dark' }], ['handle_dialog', { accept: true }],
    ['console_messages', { clear: true }], ['network_requests', { clear: true }],
  ]) {
    assert.match((await a(tool, args)).text, /^Nothing was done: another cctether session/, tool);
  }
});

test('the guard: only for older extensions, and only for half an hour after the other session\'s last call', async () => {
  let time = 1_000_000;
  let status = { connected: true, info: { extension: '0.10.2' } };
  const sent = [];
  const browser = {
    status: () => status,
    async call(tool, args, ms, opts) { sent.push(opts.session); return { ok: true, data: { content: [{ type: 'text', text: 'ok' }] } }; },
  };
  const lastCalls = new Map();
  const refusals = [];
  const mk = (sessionId) => {
    const out = [];
    const s = createMcpSession({ write: (l) => out.push(JSON.parse(l)), browser, version: '0.11.0', sessionId, lastCalls, now: () => time });
    return async (name, args) => {
      await s.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }));
      const r = out.at(-1).result;
      if (r.isError) refusals.push(r.content[0].text);
      return r.isError === true ? 'refused' : 'sent';
    };
  };
  const a = mk('session-a');
  const b = mk('session-b');
  await a('read_page', {});
  time += 30 * 60_000;
  assert.equal(await b('click', { ref: 1 }), 'refused');
  assert.deepEqual(sent, ['session-a'], 'a refused call is no call to the browser');
  time += 1;
  assert.equal(await b('click', { ref: 1 }), 'sent', 'the other session is long done');
  assert.equal(await a('click', { ref: 1 }), 'refused', 'now it is the other way round');
  // The extension keeps them apart itself from 0.11.0 on; before it has said its version, it may be an old one.
  for (const [extension, expected] of [['0.11.0', 'sent'], ['0.12.3', 'sent'], ['1.0', 'sent'], ['0.9.1', 'refused'], [null, 'refused']]) {
    status = { connected: true, info: extension && { extension } };
    assert.equal(await a('click', { ref: 1 }), expected, String(extension));
    await b('read_page', {});
  }
  assert.match(refusals.at(-2), /the connected extension \(version 0\.9\.1\) keeps one current tab for all sessions/);
  assert.match(refusals.at(-1), /the connected extension, whose version is not known yet, may keep one current tab/);
  // No browser: that is what the client is told, not this.
  status = { connected: false };
  assert.equal(await a('click', { ref: 1 }), 'sent');
  // And a call that found no browser hasn't used it.
  time += 31 * 60_000;
  assert.equal(await b('read_page', {}), 'sent');
  status = { connected: true, info: { extension: '0.10.2' } };
  assert.equal(await a('click', { ref: 1 }), 'sent');
});

test('the service restarts, and such an extension still has another session\'s tab as the current one: nothing acts there', async (t) => {
  // Like 0.10.2: one current tab for all, and it outlives the service.
  let current = null;
  const ran = [];
  const onCall = ({ tool, args }) => {
    if (args.tab) current = args.tab;
    ran.push(`${tool} ${current}`);
    return { content: [{ type: 'text', text: 'ok' }] };
  };
  const info = { extension: '0.10.2' };
  let s = await service(t, info, { onCall });
  let a = await client(t, s.dir, { session: 'session-a' });
  let b = await client(t, s.dir, { session: 'session-b' });
  await a('click', { ref: 1, tab: 1 });
  await b('click', { ref: 1, tab: 2 });
  await s.stop();
  s = await service(t, info, { onCall, dir: s.dir });
  a = await client(t, s.dir, { session: 'session-a' });
  b = await client(t, s.dir, { session: 'session-b' });
  const refused = /^Nothing was done: the cctether service started less than 30 minutes ago and can't tell whether another session used the browser before that, and the connected extension \(version 0\.10\.2\) keeps one current tab for all sessions, so this could have acted on another session's tab\. Pass `tab` /;
  assert.match((await a('click', { ref: 1 })).text, refused);
  // To look is always possible, but what it sees may be the other one's tab.
  assert.equal((await a('read_page')).isError, false);
  assert.match((await a('type', { ref: 1, text: 'x' })).text, refused);
  assert.deepEqual(ran.splice(0), ['click 1', 'click 2', 'read_page 2']);
  // Once it has named its tab, it goes on as always.
  await a('click', { ref: 1, tab: 1 });
  await a('click', { ref: 1 });
  assert.match((await b('click', { ref: 1 })).text, /^Nothing was done: another cctether session has used the browser/);
  assert.deepEqual(ran, ['click 1', 'click 1']);
});

test('after a start of the service: how long, and what makes the current tab a session\'s own', async () => {
  let time = 1_000_000;
  let extension = '0.10.2';
  let answer = { ok: true, data: { content: [] } };
  let connection = {};
  const mk = () => {
    const out = [];
    const browser = { status: () => ({ connected: true, info: { extension } }), get browser() { return connection; }, call: async () => answer };
    const s = createMcpSession({ write: (l) => out.push(JSON.parse(l)), browser, version: '0.11.0', sessionId: 'session-a', startedAt: 1_000_000, now: () => time });
    return async (name, args = {}) => {
      await s.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }));
      return /^Nothing was done: the cctether service started/.test(out.at(-1).result.content[0].text) ? 'refused' : 'sent';
    };
  };
  let a = mk();
  assert.equal(await a('click', { ref: 1 }), 'refused');
  // To mute a tab doesn't make it the current one.
  await a('mute_tab', { tab: 3 });
  assert.equal(await a('click', { ref: 1 }), 'refused');
  // A tab it opened is its own, until it closes it.
  await a('open_tab');
  assert.equal(await a('click', { ref: 1 }), 'sent');
  await a('close_tab', { tab: 3 });
  assert.equal(await a('click', { ref: 1 }), 'refused');
  // It named a tab that isn't there: the current one is still any.
  answer = { ok: false, error: { code: 'no_tab', message: 'There is no tab with id 9.' } };
  await a('click', { ref: 1, tab: 9 });
  answer = { ok: true, data: { content: [] } };
  assert.equal(await a('click', { ref: 1 }), 'refused');
  // It names one, and another browser takes over: that one has a current tab from before too.
  await a('click', { ref: 1, tab: 3 });
  await a('mute_tab', { tab: 4 });
  assert.equal(await a('click', { ref: 1 }), 'sent');
  connection = {};
  assert.equal(await a('click', { ref: 1 }), 'refused');
  // Half an hour later no session from before is at it any more.
  time += 30 * 60_000;
  assert.equal(await a('click', { ref: 1 }), 'refused');
  time += 1;
  assert.equal(await a('click', { ref: 1 }), 'sent');
  // An extension with a current tab for each session: nothing of this.
  time = 1_000_000;
  extension = '0.11.0';
  a = mk();
  assert.equal(await a('click', { ref: 1 }), 'sent');
});

test('a session that is long over leaves nothing behind in the service, whatever the extension', async () => {
  for (const extension of ['0.10.2', '0.11.0']) {
    let time = 0;
    const lastCalls = new Map();
    const browser = { status: () => ({ connected: true, info: { extension } }), call: async () => ({ ok: true, data: { content: [] } }) };
    for (let i = 0; i < 200; i++) {
      time += 60_000;
      const s = createMcpSession({ write() {}, browser, version: '0.11.0', sessionId: `session-${i}`, lastCalls, now: () => time });
      await s.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_page', arguments: { tab: 1 } } }));
    }
    assert.equal(lastCalls.size, 31, `extension ${extension}: only those of the last 30 minutes`);
  }
});

test('the client is told that its own agents share a current tab, and when `tab` is required', () => {
  assert.match(INSTRUCTIONS, /Once this session has used more than one tab, pass `tab` in every call, also when several agents of one session .* share one current tab/);
  const read = TOOLS.find((t) => t.name === 'read_page').inputSchema;
  assert.match(read.properties.tab.description, /required once it has used more than one/);
  assert.ok(!read.required?.includes('tab'), 'an only tab need not be named');
});
