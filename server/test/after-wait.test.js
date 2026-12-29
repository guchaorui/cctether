// Calls that look, sent along with a wait_for, are made once it has ended (SPEC §5.2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMcpSession } from '../src/mcp.js';
import { startGateway, rawBrowser, sleep, until } from './helpers.js';

/** A session with a browser that answers each call when the test says so. */
function setUp(opts = {}) {
  const sent = []; // calls that got to the browser: { tool, args, opts, answer(), fail() }
  const replies = new Map();
  const time = { now: 1_000_000 };
  const stuck = { on: false }; // calls get no further than the service: a large upload is going out
  const browser = {
    browser: { id: 'first' },
    status: () => ({ connected: true, info: { extension: '0.17.0' } }),
    call: (tool, args, _ms, o) => new Promise((resolve, reject) => {
      if (!stuck.on) o.onSent?.();
      sent.push({
        tool, args, opts: o,
        answer: (r = { ok: true, data: { content: [{ type: 'text', text: `${tool} done` }] } }) => resolve(r),
        fail: (code, message) => reject(Object.assign(new Error(message), { code })),
      });
    }),
  };
  const s = createMcpSession({ write: (l) => { const m = JSON.parse(l); replies.set(m.id, m); }, browser, version: '1.2.3', now: () => time.now, ...opts });
  let id = 0;
  const line = (m) => s.handleLine(JSON.stringify({ jsonrpc: '2.0', ...m }));
  return {
    s, sent, replies, time, stuck, browser,
    tools: () => sent.map((c) => (c.args.tab === undefined ? c.tool : `${c.tool} ${c.args.tab}`)),
    call(name, args = {}) { line({ id: ++id, method: 'tools/call', params: { name, arguments: args } }); return id; },
    cancel: (requestId) => line({ method: 'notifications/cancelled', params: { requestId } }),
    text: (n) => replies.get(n)?.result.content.map((c) => c.text).join('\n'),
  };
}
const settle = () => new Promise((r) => { setImmediate(r); });
const wait = (tab) => ({ text: 'Ready', ...(tab === undefined ? {} : { tab }) });

test('a screenshot, read_page or find that comes with a wait_for is made once that has ended, however it ends', async () => {
  const ends = {
    met: (c) => c.answer(),
    'timed out': (c) => c.answer({ ok: false, error: { code: 'timeout', message: 'Waited 100 ms, but the text "Ready" did not appear.' } }),
    'no answer': (c) => c.fail('timeout', 'No answer from the browser within 15 s.'),
  };
  for (const [how, end] of Object.entries(ends)) {
    for (const tab of [7, undefined]) {
      const t = setUp();
      const at = tab === undefined ? {} : { tab };
      const w = t.call('wait_for', wait(tab));
      const looks = [t.call('screenshot', at), t.call('read_page', at), t.call('find', { ...at, text: 'x' })];
      await settle();
      assert.deepEqual(t.sent.map((c) => c.tool), ['wait_for'], how);
      end(t.sent[0]);
      await settle();
      assert.ok(t.replies.has(w));
      assert.deepEqual(t.sent.map((c) => c.tool), ['wait_for', 'screenshot', 'read_page', 'find'], `${how}: in the order they came`);
      for (const c of t.sent.slice(1)) c.answer();
      await settle();
      assert.equal(t.text(looks[0]), 'screenshot done\n(This was done once the wait_for sent just before it had ended.)');
      // Afterwards everything is as always.
      const later = t.call('screenshot', at);
      t.sent.at(-1).answer();
      await settle();
      assert.equal(t.text(later), 'screenshot done');
    }
  }
});

test('everything else goes out at once while a wait_for is under way', async () => {
  const t = setUp();
  t.call('wait_for', wait(7));
  t.call('wait_for', wait(7)); // what it waits for may be there for a moment only
  t.call('click', { tab: 7, selector: 'a' });
  t.call('evaluate', { tab: 7, expression: '1' });
  t.call('handle_dialog', { tab: 7, accept: true });
  t.call('console_messages', { tab: 7 }); // they may tell why it doesn't come
  t.call('network_requests', { tab: 7 });
  t.call('list_tabs');
  t.call('screenshot', { tab: 8 });
  t.call('read_page'); // the service can't tell which tab that is
  assert.deepEqual(t.tools(), ['wait_for 7', 'wait_for 7', 'click 7', 'evaluate 7', 'handle_dialog 7', 'console_messages 7', 'network_requests 7', 'list_tabs', 'screenshot 8', 'read_page'], 'without a moment between');
  // One without `tab` doesn't hold back one that names a tab: the extension must hear of that tab
  // at once, or a click without `tab` that comes next goes to the other one.
  const u = setUp();
  u.call('wait_for', wait());
  u.call('read_page', { tab: 8 });
  u.call('click', { selector: 'a' });
  assert.deepEqual(u.tools(), ['wait_for', 'read_page 8', 'click']);
});

test('only what comes soon after the wait_for is held back', async () => {
  const t = setUp();
  t.call('wait_for', wait(7));
  t.time.now += 5000;
  t.call('screenshot', { tab: 7 });
  t.time.now += 1;
  t.call('read_page', { tab: 7 });
  await settle();
  assert.deepEqual(t.tools(), ['wait_for 7', 'read_page 7']);
  t.sent[0].answer();
  await settle();
  assert.deepEqual(t.tools(), ['wait_for 7', 'read_page 7', 'screenshot 7']);
});

test('several waits: all those that came before it, and none that came after', async () => {
  const t = setUp();
  t.call('wait_for', wait(7));
  t.call('wait_for', wait(7));
  t.call('wait_for', wait(9));
  t.call('screenshot', { tab: 7 });
  t.call('wait_for', wait(7));
  t.sent[0].answer();
  await settle();
  assert.equal(t.sent.length, 4);
  t.sent[1].answer();
  await settle();
  assert.deepEqual(t.tools().slice(4), ['screenshot 7']);
});

test('cancelled: the wait lets go of what is behind it; what is held back is not made any more', async () => {
  const t = setUp();
  const w = t.call('wait_for', wait(7));
  const [a, b] = [t.call('screenshot', { tab: 7 }), t.call('read_page', { tab: 7 })];
  t.cancel(a);
  await settle();
  assert.equal(t.text(a), 'Cancelled. Nothing was done.');
  assert.deepEqual(t.tools(), ['wait_for 7']);
  t.cancel(w);
  await settle();
  assert.deepEqual(t.tools(), ['wait_for 7', 'read_page 7'], 'not the one that was cancelled');
  // The browser is still at the cancelled one: it holds nothing back.
  t.call('find', { tab: 7, text: 'x' });
  assert.deepEqual(t.tools().slice(2), ['find 7']);
  for (const c of t.sent) c.answer();
  await settle();
  assert.equal(t.text(b), 'read_page done', 'it does not claim that the wait had ended');
  t.cancel(b); // over: nothing happens
  // Esc cancels all of them at the same time.
  const u = setUp();
  const [x, y] = [u.call('wait_for', wait(7)), u.call('screenshot', { tab: 7 })];
  u.cancel(x);
  u.cancel(y);
  await settle();
  assert.deepEqual(u.tools(), ['wait_for 7']);
});

test('without `tab`: not made if another call may have changed the current tab meanwhile', async () => {
  for (const [name, args] of [['read_page', { tab: 8 }], ['open_tab', { url: 'https://example.com/' }], ['close_tab', { tab: 7 }]]) {
    const t = setUp();
    t.call('wait_for', wait());
    const shot = t.call('screenshot');
    t.call(name, args);
    t.sent[0].answer();
    await settle();
    assert.deepEqual(t.sent.map((c) => c.tool), ['wait_for', name]);
    assert.match(t.text(shot), /^Not done: .* Pass `tab` \(ids from list_tabs\)\.$/);
    assert.equal(t.replies.get(shot).result.isError, true);
  }
  const t = setUp();
  t.call('wait_for', wait());
  t.call('screenshot');
  t.call('click', { selector: 'a' }); // no other tab
  t.sent[0].answer();
  await settle();
  assert.deepEqual(t.tools(), ['wait_for', 'click', 'screenshot']);
});

test('it goes only to the browser connection there was when it came', async (t) => {
  const { gw, port, key } = await startGateway();
  t.after(() => gw.close());
  const calls = [];
  const onCall = (m) => { calls.push(m.tool); return m.tool === 'wait_for' ? null : { content: [{ type: 'text', text: 'ok' }] }; }; // (the wait gets no answer)
  const first = await rawBrowser(port, key, { onCall });
  await until(() => gw.browser);
  const u = setUp({ browser: gw });
  const w = u.call('wait_for', wait(7));
  const shot = u.call('screenshot', { tab: 7 });
  await until(() => calls.length);
  const second = await rawBrowser(port, key, { onCall });
  t.after(() => { first.tcp.socket.destroy(); second.tcp.socket.destroy(); });
  await until(() => u.replies.has(w) && u.replies.has(shot));
  assert.deepEqual(calls, ['wait_for'], 'not to the new one');
  assert.match(u.text(shot), /nothing was run\..* Try again\.$/);
});

test('the client is gone: what is held back is dropped', async () => {
  const t = setUp();
  t.call('wait_for', wait(7));
  t.call('screenshot', { tab: 7 });
  t.s.close();
  await settle();
  t.sent[0].answer();
  await settle();
  assert.deepEqual(t.tools(), ['wait_for 7']);
});

test('calls whose file is read keep their place, and one held back takes none', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'cct-after-wait-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  chmodSync(base, 0o700);
  const dir = join(base, 'uploads');
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'a.txt'), 'text');
  const u = setUp({ uploadsDir: dir });
  u.call('type', { file: 'a.txt', tab: 7 });
  u.call('wait_for', wait(7)); // behind the file already; the picture comes along with it all the same
  u.call('screenshot', { tab: 7 });
  u.call('type', { file: 'a.txt', tab: 7 });
  await until(() => u.sent.length === 3);
  assert.deepEqual(u.tools(), ['type 7', 'wait_for 7', 'type 7'], 'the second file does not wait for the picture');
  await sleep(50);
  assert.equal(u.sent.length, 3);
  u.sent[1].answer();
  await settle();
  assert.equal(u.tools()[3], 'screenshot 7');
});

test('the wait ends while a file sent before the call is still read: it can still be cancelled, dropped or refused', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'cct-after-wait-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  chmodSync(base, 0o700);
  const dir = join(base, 'uploads');
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'a.txt'), 'text');
  const then = {
    nothing: [() => {}, ['wait_for', 'type', 'screenshot'], /^screenshot done/],
    cancelled: [(u, shot) => u.cancel(shot), ['wait_for', 'type'], /^Cancelled/],
    'the client is gone': [(u) => u.s.close(), ['wait_for'], /^Cancelled/],
    'another tab': [(u) => u.call('read_page', { tab: 8 }), ['wait_for', 'type', 'read_page 8'], /^Not done: /],
  };
  for (const [what, [act, tools, answer]] of Object.entries(then)) {
    const u = setUp({ uploadsDir: dir });
    u.call('wait_for', wait());
    u.call('type', { file: 'a.txt' }); // being read from here on
    const shot = u.call('screenshot');
    u.sent[0].answer();
    for (let i = 0; i < 20; i++) await null; // the wait is over, and no file read yet
    assert.deepEqual(u.tools(), ['wait_for'], what);
    act(u, shot);
    await until(() => u.sent.length === tools.length);
    await sleep(20);
    assert.deepEqual(u.tools(), tools, what);
    u.sent.at(-1).answer();
    await settle();
    assert.match(u.text(shot), answer, what);
  }
});

test('a wait_for that has not got to the browser yet holds nothing back: the order stays', async () => {
  // Or, should it end without ever getting there, the click would be first, and go to the tab
  // the session used before.
  const t = setUp();
  t.stuck.on = true;
  const w = t.call('wait_for', wait(7));
  t.call('read_page', { tab: 7 });
  t.call('click', { selector: 'a' });
  assert.deepEqual(t.tools(), ['wait_for 7', 'read_page 7', 'click']);
  t.sent[0].fail('timeout', 'It waited 15 s for a large upload to the browser to finish and was not sent. Nothing was run.');
  await settle();
  assert.match(t.text(w), /Nothing was run\. Try again\.$/);
  assert.equal(t.sent.length, 3);
});

test('over the real connection, behind a large upload: nothing overtakes, and once the wait_for is out it holds back again', async (t) => {
  const { gw, port, key } = await startGateway();
  t.after(() => gw.close());
  const b = await rawBrowser(port, key, { onCall: (m) => (m.tool === 'wait_for' ? null : { content: [{ type: 'text', text: 'ok' }] }) });
  t.after(() => b.tcp.socket.destroy());
  const browser = { // the first wait_for ends sooner than it would
    get browser() { return gw.browser; },
    status: () => gw.status(),
    call: (tool, args, ms, o) => gw.call(tool, args, tool === 'wait_for' && args.tab === 7 ? 300 : ms, o),
  };
  const u = setUp({ browser });
  b.tcp.socket.pause(); // the browser reads nothing for now
  const upload = gw.call('upload_file', { data: 'A'.repeat(20 * 1024 * 1024) }, 30_000, { fragments: true });
  await sleep(100);
  const w = u.call('wait_for', wait(7));
  u.call('read_page', { tab: 7 });
  u.call('click', { selector: 'a' });
  await until(() => u.replies.has(w));
  assert.match(u.text(w), /was not sent\. Nothing was run\./);
  u.call('wait_for', wait(9));
  b.tcp.socket.resume();
  await upload;
  await until(() => b.calls.some((c) => c.tool === 'wait_for'), 10_000);
  u.call('screenshot', { tab: 9 });
  await sleep(100);
  assert.deepEqual(b.calls.map((c) => c.tool), ['upload_file', 'read_page', 'click', 'wait_for'], 'the picture waits');
  b.send({ t: 'result', id: b.calls.at(-1).id, ok: true, data: { content: [] } });
  await until(() => b.calls.at(-1).tool === 'screenshot');
});

test('let go of, but behind a large upload in the service: it can still be cancelled or dropped', async (t) => {
  const { gw, port, key } = await startGateway();
  t.after(() => gw.close());
  for (const [what, act, comes] of [['nothing', () => {}, true], ['cancelled', (u, shot) => u.cancel(shot), false], ['the client is gone', (u) => u.s.close(), false]]) {
    const b = await rawBrowser(port, key, { onCall: (m) => (['wait_for', 'screenshot'].includes(m.tool) ? null : { content: [] }) });
    const u = setUp({ browser: gw });
    const w = u.call('wait_for', wait(7));
    const shot = u.call('screenshot', { tab: 7 });
    await until(() => b.calls.length === 1);
    b.tcp.socket.pause();
    const upload = gw.call('upload_file', { data: 'A'.repeat(20 * 1024 * 1024) }, 30_000, { fragments: true });
    await sleep(100);
    u.cancel(w);
    await settle();
    act(u, shot);
    await settle();
    assert.equal(u.text(shot), comes ? undefined : 'Cancelled. Nothing was done.', what);
    b.tcp.socket.resume();
    await upload;
    await sleep(100);
    assert.deepEqual(b.calls.map((c) => c.tool), ['wait_for', 'upload_file', ...(comes ? ['screenshot'] : [])], what);
    // Once the browser has it, it runs to the end, as every call that looks.
    if (comes) {
      u.cancel(shot);
      await sleep(50);
      assert.ok(!b.inbox.some((m) => m.t === 'cancel'));
      b.send({ t: 'result', id: b.calls.at(-1).id, ok: true, data: { content: [{ type: 'text', text: 'picture' }] } });
      await until(() => u.text(shot)?.startsWith('picture'));
    }
    b.tcp.socket.destroy();
    await until(() => !gw.browser);
  }
});
