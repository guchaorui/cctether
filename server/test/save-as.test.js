// evaluate with `save_as`, and type with `file`: the text stays out of the conversation (SPEC §5.2).
// What the service sends, in which order, what becomes of the text, and all that it says about it.
// (What happens on the disk: saved.test.js.)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, readdirSync, existsSync, renameSync, symlinkSync, realpathSync, statSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMcpSession, minExtensionFor } from '../src/mcp.js';
import { GatewayError } from '../src/gateway.js';
import { retryAdvice } from '../src/retry.js';
import { mcpToolList } from '../src/tools.js';
import { startGateway, rawBrowser, makeExtension, sleep, until } from './helpers.js';

const SECRET = 'sk_test_FAKE_0123456789';
const base = realpathSync(mkdtempSync(join(tmpdir(), 'cct-save-as-')));
chmodSync(base, 0o700);
test.after(() => rmSync(base, { recursive: true, force: true }));
// Whatever a test left unanswered is answered now (the gateway would give up on it): no file stays open.
const unanswered = [];
afterEach(() => { for (const c of unanswered.splice(0)) c.error('gone', 'The test is over.'); });
let n = 0;

/** Fresh directories, as the service has them, with a script and a text to type. */
function dirs() {
  const c = join(base, `c${++n}`);
  const d = { scriptsDir: join(c, 'scripts'), uploadsDir: join(c, 'uploads'), savedDir: join(c, 'saved') };
  for (const x of [c, ...Object.values(d)]) mkdirSync(x, { mode: 0o700 });
  writeFileSync(join(d.scriptsDir, 's.js'), 'document.querySelector("#key").textContent');
  writeFileSync(join(d.uploadsDir, 'secret.txt'), SECRET);
  return d;
}

/**
 * A session with a browser that answers each call when the test says so. `step`: what is done at the
 * steps of saving (see prepareSave); `everything`: all that the client was told and that was logged.
 */
function setUp({ extension = '0.17.0', version = '0.17.0', info = { extension }, connected = true, uploads } = {}) {
  const d = dirs();
  const sent = []; // { tool, args, ms, opts, answer(), fail() }
  const replies = new Map();
  const everything = [];
  const hooks = { homeDir: base, step: null };
  const browser = {
    browser: connected ? { id: 'A', info } : null,
    status: () => ({ connected, info }),
    call(tool, args, ms, o) {
      if (o.connection !== undefined && o.connection !== this.browser) return Promise.reject(new GatewayError('disconnected', 'The browser connection changed while cctether was preparing the call, so nothing was run.'));
      return new Promise((resolve, reject) => {
        o.onSent?.();
        const c = {
          tool, args, ms, opts: o, answer: resolve, fail: reject,
          value: (value, content = []) => resolve({ ok: true, data: { content, value } }),
          error: (code, message) => resolve({ ok: false, error: { code, message } }),
        };
        sent.push(c);
        unanswered.push(c);
      });
    },
  };
  const s = createMcpSession({
    write: (l) => { everything.push(l); const m = JSON.parse(l); replies.set(m.id, m); }, log: (l) => everything.push(l), browser, version, ...d, ...(uploads && { uploads }),
    saveOpts: { homeDir: base, step: (x) => hooks.step?.(x) },
  });
  let id = 0;
  const line = (m) => s.handleLine(JSON.stringify({ jsonrpc: '2.0', ...m }));
  return {
    ...d, s, sent, replies, everything, hooks, browser,
    call(name, args = {}) { line({ id: ++id, method: 'tools/call', params: { name, arguments: args } }); return id; },
    cancel: (requestId) => line({ method: 'notifications/cancelled', params: { requestId } }),
    reply: async (i) => { const { result } = await until(() => replies.get(i)); return { text: result.content.map((c) => c.text).join('\n'), isError: !!result.isError, content: result.content }; },
    nth: (i) => until(() => sent[i]),
    saved: () => readdirSync(d.savedDir),
  };
}
const save = { expression: 'key()', save_as: 'token' };
const upload = { files: ['secret.txt'], selector: '#f', tab: 1, origin: 'https://a.example' };
/** Neither the text nor advice that would bring it into the conversation. */
const quiet = (text) => {
  assert.doesNotMatch(text, /FAKE/);
  assert.doesNotMatch(text.replace("Don't look with screenshot or read_page", '').replace("don't run it without `save_as`", '').replace("don't pass it as `text` instead", ''), /screenshot|read_page|without `save_as`|`text`/);
};
const noTrace = (t) => { for (const l of t.everything) assert.doesNotMatch(l, /FAKE/); };

test('save_as: what goes to the browser, what is saved, and what is said', async () => {
  const t = setUp();
  const id = t.call('evaluate', { ...save, world: 'isolated', timeout_ms: 20_000, tab: 7 });
  const c = await t.nth(0);
  assert.deepEqual([c.tool, c.args], ['evaluate', { expression: 'key()', world: 'isolated', timeout_ms: 20_000, tab: 7, save: true }], 'never the name of the file');
  assert.equal(c.ms, 55_000, '30 s more than for a call without it, here only');
  assert.equal(c.opts.connection, t.browser.browser);
  assert.ok(!('fromFile' in c.opts));
  assert.match(t.saved().join(), /^\.saving-[0-9a-f]{16}$/, 'ready before the script runs');
  c.value(SECRET);
  const path = join(t.savedDir, 'token');
  const r = await t.reply(id);
  assert.deepEqual(r, {
    isError: false, content: [{ type: 'text', text: r.text }],
    text: `Saved: the text the script gave is in ${path}, which only this user can read. It is not shown here. Don't print the file: let the program that needs the text read it (\`< file\` or \`"$(cat file)"\`), and delete it after use.`,
  });
  assert.equal(readFileSync(path, 'utf8'), SECRET);
  assert.deepEqual(t.saved(), ['token'], 'the hidden file is gone before the answer');
  noTrace(t);
  // Without it, a call is as it was.
  t.call('evaluate', { expression: '1' });
  const plain = await t.nth(1);
  assert.deepEqual([plain.args, plain.ms, plain.opts.connection], [{ expression: '1' }, 15_000, undefined]);
});

test('save_as: the extension\'s own words come after, and a text that looks wrong is pointed out', async () => {
  const hint = /Check the script: the page may still hide the text \(as dots or asterisks\), or it has white space at an end, or a broken character \(U\+FFFD\)\./;
  for (const [value, wrong] of [
    ['••••••••', true], ['********', true], ['＊＊＊', true], ['∗∗∗ …', true], [' x', true], ['x\n', true], ['\u00a0x', true], ['x\u200b', true], [' ', true], ['\ufffdabc', true],
    [SECRET, false], ['春暖花开', false], ['a b', false], ['1', false], ['**bold**', false],
  ]) {
    const t = setUp();
    const id = t.call('evaluate', save);
    (await t.nth(0)).value(value, [{ type: 'text', text: 'Careful mode is on.' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }]);
    const r = await t.reply(id);
    assert.equal(hint.test(r.text), wrong, JSON.stringify(value));
    assert.match(r.text, /\nCareful mode is on\.$/);
    assert.equal(readFileSync(join(t.savedDir, 'token'), 'utf8'), value);
    assert.doesNotMatch(r.text, /\d+ characters/, 'no length');
  }
});

test('save_as together with `file`: the script is read, and nothing of it goes anywhere else', async () => {
  const t = setUp();
  const id = t.call('evaluate', { file: 's.js', save_as: 'token', tab: 1 });
  const c = await t.nth(0);
  assert.deepEqual(c.args, { expression: 'document.querySelector("#key").textContent', tab: 1, save: true });
  c.value(SECRET);
  assert.match((await t.reply(id)).text, /^Saved: /);
  // A script that can't be read: nothing was made on the disk.
  const steps = [];
  t.hooks.step = (x) => { steps.push(x); };
  assert.match((await t.reply(t.call('evaluate', { file: 'gone.js', save_as: 'other' }))).text, /There is no file/);
  assert.match((await t.reply(t.call('evaluate', { save_as: 'other' }))).text, /Pass `expression`/);
  assert.match((await t.reply(t.call('evaluate', { file: 's.js', expression: '1', save_as: 'other' }))).text, /not both/);
  assert.deepEqual([steps, t.sent.length, t.saved()], [[], 1, ['token']]);
});

test('save_as: refused before the script runs', async () => {
  const t = setUp();
  writeFileSync(join(t.savedDir, 'taken'), 'theirs');
  for (const [args, re] of [
    [{ save_as: 'taken' }, /^Nothing was run: There is a "taken" in the saved directory already/],
    [{ save_as: 'my token' }, /save_as has the wrong format \(it must match \^\[A-Za-z0-9\]\[A-Za-z0-9\._-\]\{0,63\}\$\)/],
    [{ save_as: '../x' }, /wrong format/], [{ save_as: '' }, /wrong format/], [{ save_as: 5 }, /must be string/], [{ save_as: null }, /must be string/],
    [{ save_as: 'x', save: true }, /arguments\.save is not a known argument/],
  ]) {
    const r = await t.reply(t.call('evaluate', { expression: 'key()', ...args }));
    assert.ok(r.isError);
    assert.match(r.text, re);
  }
  chmodSync(join(t.savedDir, '..'), 0o770);
  assert.match((await t.reply(t.call('evaluate', save))).text, /^Nothing was run: The directory 1 level above the saved directory can be changed by another user/);
  chmodSync(join(t.savedDir, '..'), 0o700);
  assert.deepEqual([t.sent.length, t.saved()], [0, ['taken']]);
  // Two at once: only the first one's script runs.
  const [a, b] = [t.call('evaluate', save), t.call('evaluate', { ...save, save_as: 'TOKEN' })];
  assert.match((await t.reply(b)).text, /^Nothing was run: Another call is about to save "TOKEN"/);
  assert.equal(t.sent.length, 1);
  t.sent[0].value(SECRET);
  assert.match((await t.reply(a)).text, /^Saved/);
  // Where there is no directory for it (the shim's own answers) there is no such argument.
  const list = (...a) => mcpToolList(...a).find((x) => x.name === 'evaluate').inputSchema.properties;
  assert.deepEqual([list('/s', '/u').save_as, list('/s', '/u').file.description.includes('/s')], [undefined, true]);
  await t.s.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 'list', method: 'tools/list' }));
  assert.ok(t.replies.get('list').result.tools.find((x) => x.name === 'evaluate').inputSchema.properties.save_as.description.includes(`${t.savedDir},`), 'a client is told of it');
  assert.match(list('/s', '/u', '/the/$& saved').save_as.description, /in \/the\/\$& saved,/, 'the full path');
  const none = createMcpSession({ write: (l) => { none.out = JSON.parse(l); }, browser: t.browser, version: '0.17.0' });
  await none.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'evaluate', arguments: save } }));
  assert.match(none.out.result.content[0].text, /^Nothing was run: `save_as` is not available here/);
});

test('an extension older than 0.17.0, or one that hasn\'t said its version: nothing is sent, read or made', async () => {
  for (const [info, says] of [[{ extension: '0.16.0' }, 'the connected one is 0.16.0'], [{ extension: '0.5.0' }, 'the connected one is 0.5.0'], [null, "the connected one hasn't said yet which it is (if it connected only a moment ago, try again in a few seconds)"], [{}, "the connected one hasn't said yet"]]) {
    const t = setUp({ info });
    rmSync(t.savedDir, { recursive: true }); // it would be made
    rmSync(t.uploadsDir, { recursive: true }); // it would be missed
    const a = await t.reply(t.call('evaluate', { ...save, file: 'gone.js' }));
    assert.ok(a.isError);
    assert.ok(a.text.startsWith(`evaluate with \`save_as\` needs the cctether browser extension 0.17.0 or newer; ${says}`), a.text);
    assert.match(a.text, /Ask the user to update the extension\. Until then: don't run it without `save_as`, which would bring the text into this conversation; let the user do that step\.$/);
    const b = await t.reply(t.call('type', { file: 'secret.txt', tab: 1 }));
    assert.ok(b.text.startsWith(`type with \`file\` needs the cctether browser extension 0.17.0 or newer; ${says}`), b.text);
    assert.match(b.text, /Until then: don't pass it as `text` instead, which would bring what is in the file into this conversation; let the user type it\.$/);
    assert.equal(t.sent.length, 0);
    assert.ok(!existsSync(t.savedDir));
    // The same tools without them are as they were.
    t.call('evaluate', { expression: '1', tab: 1 });
    t.call('type', { text: 'x', tab: 1 });
    assert.equal(t.sent.length, 2);
  }
  assert.equal(minExtensionFor('evaluate', { expression: '1', file: 'a.js' }), null);
  assert.equal(minExtensionFor('type', { text: '1' }), null);
  // No browser at all: as always, and nothing is made.
  const t = setUp({ connected: false });
  rmSync(t.savedDir, { recursive: true });
  assert.match((await t.reply(t.call('evaluate', save))).text, /^No browser is connected/);
  assert.ok(!existsSync(t.savedDir));
});

test('save_as keeps its place among the other calls until it is sent, and not longer', async () => {
  const t = setUp();
  const first = t.call('type', { file: 'secret.txt', selector: '#a' });
  const id = t.call('evaluate', save);
  t.call('read_page', { tab: 12 });
  t.call('evaluate', { ...save, save_as: 'second' });
  t.call('list_tabs');
  await t.nth(4);
  assert.deepEqual(t.sent.map((c) => c.tool + (c.args.tab ?? '')), ['type', 'evaluate', 'read_page12', 'evaluate', 'list_tabs'], 'in the order they came, before any answer');
  assert.equal(t.sent[0].opts.fromFile, true);
  t.sent[1].value(SECRET);
  assert.match((await t.reply(id)).text, /^Saved/);
  t.sent[0].answer({ ok: true, data: { content: [{ type: 'text', text: 'Typed.' }] } });
  assert.equal((await t.reply(first)).text, 'Typed.');
  // One that is refused lets the next ones go as well.
  writeFileSync(join(t.savedDir, 'taken'), '');
  t.call('evaluate', { ...save, save_as: 'taken' });
  t.call('list_extensions');
  assert.equal((await t.nth(5)).tool, 'list_extensions');
});

test('save_as: only the browser that was connected when the call came gets it', async () => {
  for (const when of ['made', 'ready']) {
    const t = setUp();
    t.hooks.step = (x) => { if (x === when) t.browser.browser = { id: 'B' }; };
    const r = await t.reply(t.call('evaluate', save));
    assert.match(r.text, /The browser connection changed while cctether was preparing the call, so nothing was run\. .*Try again\.$/);
    assert.deepEqual([t.sent.length, t.saved()], [0, []]);
  }
  // Also while it waits for a call before it.
  const t = setUp();
  t.call('type', { file: 'secret.txt' });
  const id = t.call('evaluate', save);
  t.browser.browser = { id: 'B' };
  assert.match((await t.reply(id)).text, /nothing was run/);
  assert.deepEqual([t.sent.length, t.saved()], [0, []]);
});

const stops = { cancelled: (t, id) => t.cancel(id), 'the client is gone': (t) => t.s.close() };

test('save_as, cancelled or its client gone, before it is sent: it is never sent', async () => {
  for (const [how, stop] of Object.entries(stops)) {
    // While it waits for its turn.
    const t = setUp();
    t.call('type', { file: 'secret.txt' });
    const id = t.call('evaluate', save);
    stop(t, id);
    assert.match((await t.reply(id)).text, /^Cancelled\. Nothing was done\.$/, how);
    if (how === 'cancelled') await t.nth(0);
    await sleep(20);
    assert.deepEqual([t.sent.map((c) => c.tool), t.saved()], [how === 'cancelled' ? ['type'] : [], []], 'the one before it was not cancelled');
    // At each step of getting ready.
    for (const when of ['made', 'ready']) {
      const u = setUp();
      let i = null;
      u.hooks.step = (x) => { if (x === when) stop(u, i); };
      i = u.call('evaluate', save);
      const after = u.call('list_tabs');
      assert.match((await u.reply(i)).text, /^Cancelled\. Nothing was done\.$/, `${how}, ${when}`);
      if (how === 'cancelled') await u.nth(0);
      else assert.equal((await u.reply(after)).text, 'Cancelled. Nothing was done.');
      assert.deepEqual([u.sent.map((c) => c.tool), u.saved()], [how === 'cancelled' ? ['list_tabs'] : [], []], 'the next one goes on, if there is still a client');
    }
  }
});

test('any call behind one that is being got ready, cancelled or its client gone: it is not made any more', async () => {
  for (const [how, stop] of Object.entries(stops)) {
    for (const [name, args] of [['click', { selector: '#buy' }], ['type', { file: 'secret.txt' }], ['evaluate', { file: 's.js' }], ['wait_for', { text: 'x' }], ['evaluate', { ...save, save_as: 'other' }]]) {
      const t = setUp();
      let i = null;
      t.hooks.step = (x) => { if (x === 'ready' && i) { stop(t, i); i = null; } };
      t.call('evaluate', save);
      i = t.call(name, args);
      const id = i;
      const last = how === 'cancelled' ? t.call('list_tabs') : null;
      assert.equal((await t.reply(id)).text, 'Cancelled. Nothing was done.', `${how}: ${name}`);
      if (last) await t.nth(1);
      await sleep(20);
      assert.deepEqual(t.sent.map((c) => c.args.save_as ?? c.tool), last ? ['evaluate', 'list_tabs'] : [], `${how}: ${name}`);
    }
    // One whose own file is being read.
    const u = setUp();
    const id = u.call('type', { file: 'secret.txt' });
    stop(u, id);
    assert.equal((await u.reply(id)).text, 'Cancelled. Nothing was done.');
    assert.deepEqual(u.sent, []);
  }
});

test('the calls behind one that is got ready are sent in their order, also an upload whose files were read long before', async () => {
  for (const first of [['type', { file: 'secret.txt' }], ['evaluate', save]]) {
    const t = setUp({ info: { extension: '0.17.0', frag: true } });
    let go;
    t.hooks.step = (x) => (x === 'ready' ? new Promise((r) => { go = r; }) : undefined);
    t.call(...first);
    t.call('click', { selector: '#a' });
    t.call('upload_file', upload);
    t.call('press_key', { key: 'a' });
    await sleep(50);
    go?.();
    await t.nth(3);
    assert.deepEqual(t.sent.map((c) => c.tool), [first[0], 'click', 'upload_file', 'press_key']);
  }
});

test('an upload that waits for its turn, cancelled or its client gone: the files go nowhere', async () => {
  for (const [how, stop] of Object.entries(stops)) {
    const t = setUp({ info: { extension: '0.17.0', frag: true } });
    let go;
    t.hooks.step = (x) => (x === 'ready' ? new Promise((r) => { go = r; }) : undefined);
    t.call('evaluate', save);
    const id = t.call('upload_file', upload);
    await until(() => go);
    await sleep(20);
    stop(t, id);
    assert.equal((await t.reply(id)).text, 'Cancelled. Nothing was uploaded.', how);
    go();
    await sleep(50);
    assert.deepEqual(t.sent.map((c) => c.tool), how === 'cancelled' ? ['evaluate'] : [], how);
    // The next one is not refused as a second one at once.
    if (how === 'cancelled') { t.call('upload_file', upload); assert.equal((await t.nth(1)).tool, 'upload_file'); }
  }
  // Under way already: a cancellation stops it, a client that goes away doesn't (that would end the connection for all).
  const t = setUp({ info: { extension: '0.17.0', frag: true } });
  const id = t.call('upload_file', upload);
  const { signal } = (await t.nth(0)).opts;
  t.s.close();
  assert.equal(signal.aborted, false);
  t.cancel(id);
  assert.equal(signal.aborted, true);
});

test('an upload whose files can\'t be read for now, cancelled or its client gone, keeps no other one waiting', async () => {
  const real = fsp.open;
  for (const [how, stop] of Object.entries(stops)) {
    const uploads = { busy: false };
    const t = setUp({ info: { extension: '0.17.0', frag: true }, uploads });
    const other = setUp({ info: { extension: '0.17.0', frag: true }, uploads });
    let go;
    fsp.open = async (p, ...a) => { if (String(p).endsWith('secret.txt') && !go) await new Promise((r) => { go = r; }); return real(p, ...a); };
    syncBuiltinESMExports();
    try {
      const id = t.call('upload_file', upload);
      await until(() => go);
      const refused = other.call('upload_file', upload);
      assert.match((await other.reply(refused)).text, /Another upload is in progress/);
      stop(t, id);
      assert.equal((await t.reply(id)).text, 'Cancelled. Nothing was done.', how);
      other.call('upload_file', upload);
      const c = await other.nth(0);
      go(); // the first one is over now, and lets go of nothing that is not its own
      await sleep(50);
      assert.deepEqual([t.sent.length, !!uploads.busy], [0, true]);
      c.answer({ ok: true, data: { content: [{ type: 'text', text: 'Uploaded.' }] } });
      await until(() => !uploads.busy);
    } finally {
      fsp.open = real;
      syncBuiltinESMExports();
    }
  }
});

test('one in the middle is cancelled: the order of the others stays, whatever kinds they are', async () => {
  const kinds = [['click', { selector: '#a' }], ['type', { file: 'secret.txt' }], ['upload_file', upload], ['evaluate', { ...save, save_as: 'x' }], ['wait_for', { text: 'x' }]];
  for (const second of kinds) {
    for (const last of kinds) {
      if (second[0] === 'upload_file' && last[0] === 'upload_file') continue; // (one at a time)
      const t = setUp({ info: { extension: '0.17.0', frag: true } });
      t.call('evaluate', { ...save, save_as: 'first' });
      t.call(...second);
      const id = t.call('evaluate', { ...save, save_as: 'middle' });
      t.call(last[0], { ...last[1], ...(last[1].save_as && { save_as: 'y' }), tab: 2 }); // (another one: a click waits for a wait_for in its tab)
      t.cancel(id);
      await t.nth(2);
      assert.deepEqual(t.sent.map((c) => [c.tool, c.args.tab]), [['evaluate', undefined], [second[0], second[1].tab], [last[0], 2]]);
      for (const c of t.sent) c.error('gone', 'x');
    }
  }
});

test('save_as that hangs while it is got ready: once it is cancelled, the calls behind it go on', async () => {
  const t = setUp();
  let go;
  t.hooks.step = (x) => (x === 'made' ? new Promise((r) => { go = r; }) : undefined);
  const id = t.call('evaluate', save);
  t.call('click', { selector: '#a' });
  await until(() => go);
  await sleep(20);
  assert.deepEqual(t.sent, []);
  t.cancel(id);
  assert.equal((await t.nth(0)).tool, 'click');
  assert.equal((await t.reply(id)).text, 'Cancelled. Nothing was done.', 'answered, though the disk still hangs');
  go();
  await until(() => !t.saved().length);
  assert.deepEqual([t.sent.length, t.saved()], [1, []]);
});

test('save_as, cancelled or its client gone, once the script runs: nothing is saved, up to the link', async () => {
  for (const [how, stop] of Object.entries(stops)) {
    for (const when of ['running', 'written', 'linked']) {
      const t = setUp();
      let id = null;
      t.hooks.step = (x) => { if (x === when) stop(t, id); };
      id = t.call('evaluate', save);
      const c = await t.nth(0);
      if (when === 'running') stop(t, id);
      assert.equal(c.opts.signal.aborted, false, 'the extension is told nothing: it has no use for it');
      c.value(SECRET);
      const { text } = await t.reply(id);
      if (when === 'linked') {
        assert.match(text, /^Saved: /);
        assert.equal(readFileSync(join(t.savedDir, 'token'), 'utf8'), SECRET);
      } else assert.equal(text, 'Cancelled. The script has run, but nothing was saved.');
      assert.deepEqual(t.saved(), when === 'linked' ? ['token'] : [], `${how}, ${when}`);
      noTrace(t);
      // Another request's cancellation, or a late one, does nothing.
      t.cancel(id);
      const next = t.call('evaluate', { ...save, save_as: 'next' });
      if (how !== 'cancelled') continue;
      t.cancel(999);
      (await t.nth(1)).value(SECRET);
      assert.match((await t.reply(next)).text, /^Saved/);
    }
  }
});

test('save_as: the name taken meanwhile, the directory swapped, the file moved: said as it is, without the text', async () => {
  const run = async (f, step) => {
    const t = setUp();
    t.hooks.step = step?.(t);
    const id = t.call('evaluate', save);
    const c = await t.nth(0);
    f?.(t);
    c.value(SECRET);
    const r = await t.reply(id);
    noTrace(t);
    quiet(r.text);
    return { t, ...r };
  };
  const a = await run((t) => writeFileSync(join(t.savedDir, 'token'), 'theirs'));
  assert.ok(a.text.startsWith(`Saved: the text the script gave is in ${join(a.t.savedDir, 'token-2')}, `));
  assert.match(a.text, /The name "token" was taken meanwhile, so it is "token-2"\.$/);
  const b = await run((t) => { renameSync(t.savedDir, `${t.savedDir}-old`); symlinkSync(`${t.savedDir}-old`, t.savedDir); });
  assert.ok(b.isError);
  assert.match(b.text, /^The script has run, but its text was not saved: The saved directory is not a private directory.* It is not shown here, and cctether doesn't have it any more\. .*a secret that is shown only once may have to be made anew\.$/);
  assert.match(b.t.everything.find((l) => !l.startsWith('{')), /^evaluate: a text was not saved \(not_private\)$/);
  const c = await run(null, (t) => (x) => { if (x === 'linked') renameSync(join(t.savedDir, 'token'), join(t.savedDir, 'mine')); });
  assert.equal(c.isError, false);
  assert.match(c.text, /^The text the script gave was saved as .*\/token, but it is not where it is expected any more: /);
  assert.doesNotMatch(c.text, /not saved/);
  assert.equal(readFileSync(join(c.t.savedDir, 'mine'), 'utf8'), SECRET);
  assert.deepEqual(c.t.saved(), ['mine']);
});

test('save_as: an answer without a proper text is not saved, and nothing of it is passed on', async () => {
  const content = [{ type: 'text', text: `"${SECRET}"` }];
  for (const [data, re] of [
    [{ content }, /^The script may have run, but its result didn't come the way it should, so nothing was saved\./], [{ content, value: null }, /didn't come/], [{ content, value: { SECRET } }, /didn't come/], [undefined, /didn't come/], [null, /didn't come/], [SECRET, /didn't come/],
    [{ content, value: '' }, /^The script has run, but its text was not saved: The value is an empty text\./], [{ content, value: SECRET.repeat(10_000) }, /longer than 100000 characters/],
  ]) {
    const t = setUp();
    const id = t.call('evaluate', save);
    (await t.nth(0)).answer({ ok: true, data });
    const r = await t.reply(id);
    assert.ok(r.isError);
    assert.match(r.text, re);
    quiet(r.text);
    noTrace(t);
    assert.deepEqual(t.saved(), []);
  }
  // Of any other call, a `value` is dropped.
  const t = setUp();
  const id = t.call('evaluate', { expression: '1' });
  (await t.nth(0)).value(SECRET, [{ type: 'text', text: '1' }]);
  assert.equal((await t.reply(id)).text, '1');
  noTrace(t);
});

test('save_as: the extension\'s errors are passed on, and that nothing was saved', async () => {
  for (const [code, message, says] of [
    ['js_error', 'The script threw a TypeError (line 2, column 5). Nothing was saved; it may have run up to there.', null],
    ['not_saved', 'The script gave a number, not a text. Nothing was saved.', null],
    ['paused', 'The user has paused cctether. Nothing was done.', null],
    ['timeout', 'The script did not finish within 10 s.', 'The script did not finish within 10 s. Nothing was saved.'],
  ]) {
    const t = setUp();
    const id = t.call('evaluate', save);
    (await t.nth(0)).error(code, message);
    assert.deepEqual([(await t.reply(id)).text, t.saved()], [says ?? message, []]);
  }
  // A service newer than the extension: no advice to leave out what it doesn't know.
  for (const [name, args] of [['evaluate', save], ['type', { file: 'secret.txt' }]]) {
    const t = setUp({ version: '0.18.0' });
    const id = t.call(name, args);
    (await t.nth(0)).error('bad_args', 'Unknown argument `later`.');
    const { text } = await t.reply(id);
    assert.match(text, /^Unknown argument `later`\.\n\(The connected cctether browser extension is version 0\.17\.0, older than this server, 0\.18\.0: .*Ask the user to update the extension\.\)/);
    assert.doesNotMatch(text, /until then/);
  }
});

test('no answer: what is said doesn\'t lead to a second run, or to a look at the page', async () => {
  const errors = [
    [new GatewayError('timeout', 'The browser did not answer within 45 s.'), false],
    [new GatewayError('disconnected', 'The browser disconnected before answering.'), false],
    [new GatewayError('timeout', 'It waited 45 s for a large upload to the browser to finish and was not sent. Nothing was run.'), true],
    [new GatewayError('disconnected', 'The browser disconnected before the whole message reached it. Nothing was run.'), true],
    [new GatewayError('busy', 'The connection to the browser is busy sending a large upload. Try again when it is done.'), true],
    [new Error(`something odd: ${SECRET}`), false],
  ];
  for (const [e, unsent] of errors) {
    for (const [name, args] of [['evaluate', save], ['type', { file: 'secret.txt', submit: true }]]) {
      const t = setUp();
      const id = t.call(name, args);
      (await t.nth(0)).fail(e);
      const { text } = await t.reply(id);
      if (unsent) assert.match(text, /[Nn]othing was run.*[Tt]ry again/);
      else assert.ok(text.endsWith(` ${retryAdvice(name, args)}`), text);
      quiet(text);
      noTrace(t);
      assert.deepEqual(t.saved(), []);
    }
  }
});

const MiB = 1024 * 1024;

test('through the real gateway: the message, cancelled behind a large upload, and a browser that leaves', async (t) => {
  const g = await startGateway();
  t.after(() => g.gw.close());
  const d = dirs();
  const replies = new Map();
  const s = createMcpSession({ write: (l) => { const m = JSON.parse(l); replies.set(m.id, m.result); }, log: (l) => g.logs.push(l), browser: g.gw, version: '0.17.0', ...d, saveOpts: { homeDir: base }, sessionId: 'session-1' });
  const call = (id, name, args) => { s.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })); };
  const text = async (id) => (await until(() => replies.get(id))).content.map((c) => c.text).join('\n');
  const browser = async (onCall) => {
    const b = await rawBrowser(g.port, g.key, { info: { extension: '0.17.0' }, onCall });
    t.after(() => b.socket.destroy());
    await until(() => g.gw.status().info?.extension === '0.17.0');
    return b;
  };
  const a = await browser((m) => (m.args.save ? { content: [], value: '中'.repeat(100_000) } : { content: [{ type: 'text', text: 'ok' }] }));
  // Exactly the messages the extension expects.
  call(1, 'evaluate', { ...save, tab: 3 });
  assert.match(await text(1), /^Saved/);
  call(2, 'type', { file: 'secret.txt', tab: 3 });
  call(3, 'type', { text: 'x', tab: 3 });
  assert.equal(await text(3), 'ok');
  assert.deepEqual(a.calls.map(({ id, ...m }) => m), [
    { t: 'call', tool: 'evaluate', args: { expression: 'key()', tab: 3, save: true }, session: 'session-1' },
    { t: 'call', tool: 'type', args: { text: SECRET, tab: 3 }, session: 'session-1', fromFile: true },
    { t: 'call', tool: 'type', args: { text: 'x', tab: 3 }, session: 'session-1' },
  ]);
  assert.equal(statSync(join(d.savedDir, 'token')).size, 300_000);

  // Behind an upload that is going out (the browser reads nothing for now): cancelled, it never arrives.
  a.socket.pause();
  const big = g.gw.call('upload_file', { data: 'A'.repeat(20 * MiB) }, 30_000, { fragments: true });
  call(4, 'evaluate', { ...save, save_as: 'four' });
  call(7, 'click', { selector: '#buy', tab: 3 }); // behind that one
  await until(() => readdirSync(d.savedDir).length === 2);
  await sleep(100);
  assert.ok(!replies.has(4));
  s.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 4 } }));
  assert.equal(await text(4), 'Cancelled. Nothing was done.');
  call(8, 'click', { selector: '#buy', tab: 3 }); // straight to the gateway
  await sleep(50);
  for (const requestId of [7, 8]) {
    assert.ok(!replies.has(requestId));
    s.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } }));
    assert.equal(await text(requestId), 'Cancelled. Nothing was done.');
  }
  a.socket.resume();
  await big;
  call(5, 'list_tabs', {});
  await text(5);
  assert.deepEqual(a.calls.slice(3).map((m) => m.tool), ['upload_file', 'list_tabs']);

  // The browser goes while the script runs, and another one comes: nothing is saved, nothing sent again.
  a.socket.destroy();
  await until(() => !g.gw.status().connected);
  const b = await browser(() => null);
  call(6, 'evaluate', { ...save, save_as: 'six' });
  await until(() => b.calls.length === 1);
  const c = await browser(() => ({ content: [], value: 'late' }));
  assert.match(await text(6), /^The browser disconnected before answering\. .*see whether the file "six" is in cctether's saved directory/);
  await sleep(50);
  assert.equal(c.calls.length, 0);
  assert.deepEqual(readdirSync(d.savedDir), ['token']);
  for (const l of g.logs) assert.doesNotMatch(l, /FAKE|中|token|four|six/);
});

test('the extension\'s own connection code passes the text on whole, whatever is in it', async (t) => {
  const g = await startGateway();
  const d = dirs();
  const values = ['\u0000\u0001"\\'.repeat(25_000), '\ufeff\r\n\r\u2028 http://user:pass@host/ …[truncated]', '😀'.repeat(50_000)];
  const ext = makeExtension({ url: g.url, key: g.key, onCall: async (tool, args) => ({ ok: true, data: { content: [], value: values[args.tab] } }), options: { getInfo: () => ({ extension: '0.17.0', browser: 'TestBrowser 1', platform: 'test' }) } });
  t.after(() => { ext.stop(); g.gw.close(); });
  ext.start();
  await ext.waitFor((s) => s.conn === 'connected');
  await until(() => g.gw.status().info);
  const out = [];
  const s = createMcpSession({ write: (l) => out.push(l), browser: g.gw, version: '0.17.0', ...d, saveOpts: { homeDir: base } });
  for (const i of values.keys()) {
    await s.handleLine(JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'evaluate', arguments: { expression: 'x', save_as: `v${i}`, tab: i } } }));
    assert.equal(readFileSync(join(d.savedDir, `v${i}`), 'utf8'), values[i]);
    assert.doesNotMatch(out[i], /pass@|😀|u0001/);
  }
});
