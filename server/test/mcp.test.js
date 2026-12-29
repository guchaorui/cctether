import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMcpSession, sanitizeContent, lineSplitter, compareVersions, minExtensionFor } from '../src/mcp.js';
import { LOGIN_HIDDEN } from '../src/logins.js';
import { GatewayError } from '../src/gateway.js';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { until } from './helpers.js';

function session(browser) {
  const out = [];
  const s = createMcpSession({ write: (l) => out.push(JSON.parse(l)), browser, version: '1.2.3' });
  return { out, send: (m) => s.handleLine(typeof m === 'string' ? m : JSON.stringify(m)) };
}

test('initialize and tools/list', async () => {
  const { out, send } = session(null);
  await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  assert.equal(out[0].result.protocolVersion, '2025-06-18');
  assert.equal(out[0].result.serverInfo.name, 'cctether');
  assert.match(out[0].result.instructions, /untrusted/);
  await send({ jsonrpc: '2.0', id: 'x', method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(out[1].result.protocolVersion, '2025-11-25');
  await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(out.length, 2, 'no reply to notifications');
  await send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(out[2].result.tools.length, 26);
  await send({ jsonrpc: '2.0', id: 3, method: 'ping' });
  assert.deepEqual(out[3], { jsonrpc: '2.0', id: 3, result: {} });
  await send({ jsonrpc: '2.0', id: 4, method: 'resources/list' });
  assert.equal(out[4].error.code, -32601);
  await send('{nope');
  assert.equal(out[5].error.code, -32700);
});

test('tools/call: validation, success, errors', async () => {
  const calls = [];
  const browser = {
    async call(tool, args, timeoutMs) {
      calls.push({ tool, args, timeoutMs });
      if (tool === 'close_tab') return { ok: false, error: { code: 'not_shared', message: 'Tab 5 is not shared.' } };
      if (tool === 'wait_for') throw new GatewayError('timeout', 'The browser did not answer within 20 s.');
      return { ok: true, data: { content: [{ type: 'text', text: 'ok' }, { type: 'image', data: 'AAAA', mimeType: 'image/jpeg' }, { type: 'evil', x: 1 }] } };
    },
  };
  const { out, send } = session(browser);
  await send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'screenshot', arguments: { full_page: true } } });
  assert.deepEqual(out[0].result, { content: [{ type: 'text', text: 'ok' }, { type: 'image', data: 'AAAA', mimeType: 'image/jpeg' }] });
  assert.equal(calls[0].timeoutMs, 30000);
  await send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'screenshot', arguments: { full_page: 'yes' } } });
  assert.equal(out[1].result.isError, true);
  assert.match(out[1].result.content[0].text, /full_page must be boolean/);
  assert.equal(calls.length, 1, 'invalid calls never reach the browser');
  await send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'rm_rf' } });
  assert.equal(out[2].error.code, -32602);
  await send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'close_tab', arguments: { tab: 5 } } });
  assert.deepEqual(out[3].result, { content: [{ type: 'text', text: 'Tab 5 is not shared.' }], isError: true });
  await send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'wait_for', arguments: { text: 'x', timeout_ms: 15000 } } });
  assert.equal(calls.at(-1).timeoutMs, 20000);
  assert.match(out[4].result.content[0].text, /did not answer/);
});

test('tools/call with no browser explains what the user should do', async () => {
  const { out, send } = session({ call: async () => { throw new GatewayError('no_browser', 'x'); } });
  await send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tabs', arguments: {} } });
  assert.equal(out[0].result.isError, true);
  assert.match(out[0].result.content[0].text, /No browser is connected[\s\S]*cctether pair/);
});

test('tools/call just after the browser dropped or the service started: it comes back by itself, the user need not do anything', async () => {
  const browser = { awaitingBrowser: true, call: async () => { throw new GatewayError('no_browser', 'x'); } };
  const { out, send } = session(browser);
  for (const [name, args] of [['list_tabs', {}], ['upload_file', { files: ['a.pdf'], tab: 1, origin: 'https://example.com' }]]) {
    browser.awaitingBrowser = true;
    await send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    assert.match(out.at(-1).result.content[0].text, /^No browser is connected .*reconnects by itself: wait a few seconds and try again\.$/, name);
    assert.doesNotMatch(out.at(-1).result.content[0].text, /[Aa]sk the user/);
    browser.awaitingBrowser = false;
    await send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    assert.match(out.at(-1).result.content[0].text, /^No browser is connected .*Ask the user to open Chrome/, name);
  }
});

test('tools/call: an extension older than the server gets a clear "update the extension" message', async () => {
  // What an extension before 0.4.0 answers for resize_viewport (extension/background/app.js onCall).
  const unknown = { ok: false, error: { code: 'bad_args', message: 'Unknown tool "resize_viewport". Update the cctether extension?' } };
  const answer = async (tool) => (tool === 'resize_viewport' ? unknown : { ok: false, error: { code: 'bad_args', message: '`x` must be a number.' } });

  const withStatus = session({ call: answer, status: () => ({ connected: true, info: { extension: '0.3.3', browser: 'Chrome 156' } }) });
  await withStatus.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'resize_viewport', arguments: { width: 390 } } });
  assert.equal(withStatus.out[0].result.isError, true);
  assert.equal(withStatus.out[0].result.content[0].text,
    'resize_viewport is not supported by the connected cctether browser extension (version 0.3.3; this server is 1.2.3). '
    + 'The extension is older than the server: ask the user to update it (chrome://extensions → Developer mode → Update). '
    + 'If the Chrome Web Store does not have the new version yet, this tool can\'t be used for now.');

  // Any other bad_args answer from an older extension says the argument may be newer than it.
  await withStatus.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'click', arguments: { x: 1, y: 2 } } });
  assert.deepEqual(withStatus.out[1].result, {
    content: [{
      type: 'text',
      text: '`x` must be a number.\n(The connected cctether browser extension is version 0.3.3, older than this server, 1.2.3: this argument or value may be newer than the extension. '
        + 'Ask the user to update the extension; until then, use the arguments the error says it accepts.)',
    }],
    isError: true,
  });
  // From an extension as new as the server (or newer), it passes through unchanged.
  for (const extension of ['1.2.3', '1.10.0']) {
    const same = session({ call: answer, status: () => ({ connected: true, info: { extension } }) });
    await same.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'click', arguments: { x: 1, y: 2 } } });
    assert.deepEqual(same.out[0].result, { content: [{ type: 'text', text: '`x` must be a number.' }], isError: true });
  }

  // A browser object without status() (or without info yet): the version is "unknown".
  const bare = session({ call: answer });
  await bare.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'resize_viewport', arguments: { reset: true } } });
  assert.equal(bare.out[0].result.isError, true);
  assert.match(bare.out[0].result.content[0].text, /^resize_viewport is not supported by the connected cctether browser extension \(version unknown; this server is 1\.2\.3\)\. .*ask the user to update it/);
  const noInfo = session({ call: answer, status: () => ({ connected: false }) });
  await noInfo.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'resize_viewport', arguments: { width: 400 } } });
  assert.match(noInfo.out[0].result.content[0].text, /\(version unknown; this server is 1\.2\.3\)/);
});

test('tools/call: a call an older extension would quietly answer differently is refused by version', async () => {
  const calls = [];
  const call = async (tool, args) => { calls.push({ tool, args }); return { ok: true, data: { content: [{ type: 'text', text: 'done' }] } }; };
  const old = session({ call, status: () => ({ connected: true, info: { extension: '0.4.0' } }) });
  // Before 0.5.0, screenshot with an element and full_page returned only the element's visible part.
  await old.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'screenshot', arguments: { selector: '#pane', full_page: true } } });
  assert.equal(old.out[0].result.isError, true);
  assert.match(old.out[0].result.content[0].text, /^A screenshot of an element's whole scrollable content \(full_page with ref or selector\) needs the cctether browser extension 0\.5\.0 or newer; the connected one is 0\.4\.0 \(this server is 1\.2\.3\)\. Ask the user to update the extension\. Until then: /);
  assert.equal(calls.length, 0, 'not sent to the extension');
  // The same tool otherwise, and the combination with a new enough extension, go through.
  await old.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'screenshot', arguments: { full_page: true } } });
  await old.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'screenshot', arguments: { ref: 3, full_page: false } } });
  const fresh = session({ call, status: () => ({ connected: true, info: { extension: '0.5.0' } }) });
  await fresh.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'screenshot', arguments: { ref: 3, full_page: true } } });
  // Without a known extension version, cctether can't tell: it sends the call.
  const unknown = session({ call });
  await unknown.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'screenshot', arguments: { ref: 3, full_page: true } } });
  assert.deepEqual(calls.map((c) => c.args), [{ full_page: true }, { ref: 3, full_page: false }, { ref: 3, full_page: true }, { ref: 3, full_page: true }]);
  assert.equal(fresh.out[0].result.content[0].text, 'done');
});

test('careful mode is not even asked for of an extension that may not know it', async () => {
  for (const [info, says] of [[{ extension: '0.15.0' }, 'the connected one is 0.15.0'], [{}, "the connected one doesn't say which it is"], [null, "the connected one doesn't say which it is"]]) {
    const { out, send } = session({ call: async () => assert.fail('it was asked'), status: () => ({ connected: true, info }) });
    for (const [name, args] of [['careful_mode', {}], ['open_tab', { url: 'https://example.com', careful: true }]]) {
      await send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      const { isError, content: [{ text }] } = out.pop().result;
      assert.ok(isError);
      assert.equal(text, `Careful mode needs the cctether browser extension 0.16.0 or newer; ${says} (this server is 1.2.3). `
        + "Ask the user to update the extension. Until then: don't open or look at pages that may show secrets; let the user do that step.");
    }
  }
  assert.equal(minExtensionFor('open_tab', { careful: false }), null);
});

test('compareVersions and minExtensionFor', () => {
  assert.ok(compareVersions('0.4.0', '0.5.0') < 0);
  assert.ok(compareVersions('0.10.0', '0.9.9') > 0);
  assert.equal(compareVersions('0.5.0', '0.5'), 0);
  assert.ok(compareVersions('1.0.0-beta', '1.0.1') < 0);
  assert.equal(minExtensionFor('screenshot', { full_page: true }), null);
  assert.equal(minExtensionFor('screenshot', { selector: 'x' }), null);
  assert.equal(minExtensionFor('screenshot', { selector: 'x', full_page: true }).version, '0.5.0');
  assert.equal(minExtensionFor('click', { selector: 'x', full_page: true }), null);
});

test('sanitizeContent drops malformed items', () => {
  assert.deepEqual(sanitizeContent(undefined), [{ type: 'text', text: '(no output)' }]);
  assert.deepEqual(sanitizeContent([{ type: 'image', data: 'not base64!', mimeType: 'image/png' }, { type: 'image', data: 'AAAA', mimeType: 'text/html' }]), [{ type: 'text', text: '(no output)' }]);
});

test('logins in web addresses are hidden in results and errors, from any extension version', async () => {
  const L = LOGIN_HIDDEN;
  // As an older extension sends it, too: nothing is hidden there.
  const page = 'Loaded http://tu:tp@127.0.0.1:1/top (HTTP 200)\n    at http://tu:tp@127.0.0.1:1/top:1:94';
  const answers = {
    navigate: { ok: true, data: { content: [{ type: 'text', text: page }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }, { type: 'text', text: '- tab 7: "x" https://alice:verylongsecr…' }] } },
    close_tab: { ok: false, error: { code: 'not_shared', message: 'Tab 7 (http://eu:ep@h/) is not shared.' } },
    click: { ok: false, error: { code: 'bad_args', message: '`x` must be a number (http://bu:bp@h/).' } },
  };
  const { out, send } = session({ call: async (tool) => answers[tool], status: () => ({ connected: true, info: { extension: '0.9.1' } }) });
  await send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'navigate', arguments: { action: 'reload' } } });
  assert.deepEqual(out[0].result.content, [
    { type: 'text', text: `Loaded http://${L}@127.0.0.1:1/top (HTTP 200)\n    at http://${L}@127.0.0.1:1/top:1:94` },
    { type: 'image', data: 'AAAA', mimeType: 'image/png' },
    { type: 'text', text: '- tab 7: "x" https://[cut off, hidden by cctether]…' },
  ]);
  await send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'close_tab', arguments: { tab: 7 } } });
  assert.deepEqual(out[1].result, { content: [{ type: 'text', text: `Tab 7 (http://${L}@h/) is not shared.` }], isError: true });
  await send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'click', arguments: { x: 1, y: 2 } } });
  assert.match(out[2].result.content[0].text, /^`x` must be a number \(http:\/\/\[login hidden by cctether\]@h\/\)\.\n\(The connected cctether browser extension is version 0\.9\.1/);
  const all = JSON.stringify(out);
  for (const s of ['tp@', 'tu:', 'alice', 'verylong', 'ep@', 'eu:', 'bp@', 'bu:']) assert.ok(!all.includes(s), s);
});

test('error texts are limited too, and unknown argument names are cut', async () => {
  const { out, send } = session({ call: async () => ({ ok: true, data: { content: [] } }) });
  // Within the 4 MiB line limit; hiding each "://a@" would make it 6 times longer.
  await send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tabs', arguments: { ['://a@'.repeat(70_000)]: 1 } } });
  const t = out[0].result.content[0].text;
  assert.equal(out[0].result.isError, true);
  assert.ok(t.length < 1000, t.length);
  assert.match(t, /is not a known argument/);
});

test('sanitizeContent: the 2,000,000 character cut never leaves half a login', () => {
  const MAX = 2_000_000;
  for (const at of [MAX - 30, MAX - 20, MAX - 10, MAX - 3, MAX]) {
    const text = 'x'.repeat(at) + 'https://alice:S3CR3TPW@example.com/p';
    const [c] = sanitizeContent([{ type: 'text', text }]);
    assert.ok(c.text.endsWith('\n…[truncated]'));
    assert.ok(c.text.length <= MAX + '\n…[truncated]'.length);
    assert.ok(!/alice|S3C|S3CR3TPW/.test(c.text.slice(MAX - 40)), c.text.slice(MAX - 40));
  }
  // Hiding makes it longer: cut again.
  const dense = 'http://a@h/ '.repeat(200_000);
  const [d] = sanitizeContent([{ type: 'text', text: dense }]);
  assert.ok(d.text.endsWith('\n…[truncated]'));
  assert.ok(!/\/\/a@/.test(d.text));
});

test('lineSplitter handles split chunks and overflow', () => {
  const lines = [];
  let overflow = 0;
  const feed = lineSplitter((l) => lines.push(l), { maxLine: 10, onOverflow: () => overflow++ });
  feed('ab');
  feed('c\nde\n');
  feed('f');
  assert.deepEqual(lines, ['abc', 'de']);
  feed('x'.repeat(20));
  assert.equal(overflow, 1);
  // The rest of the over-long line is dropped too, not passed on as a line of its own; the next
  // line is whole again.
  feed('y'.repeat(30));
  assert.equal(overflow, 1);
  feed('zz\nok\n');
  assert.deepEqual(lines, ['abc', 'de', 'ok']);
  // Over the limit however it is cut into chunks: with its newline in the same chunk, or with
  // the limit reached only by the chunk that has the newline.
  feed('again'.repeat(5) + '\nfine\n');
  assert.equal(overflow, 2);
  feed('abcde');
  feed('fghijk\nyes\n');
  assert.equal(overflow, 3);
  assert.deepEqual(lines, ['abc', 'de', 'ok', 'fine', 'yes']);
  // Exactly at the limit is fine, also in many pieces.
  feed('0123456789\n');
  assert.deepEqual(lines.at(-1), '0123456789');
  for (const c of 'abcdefghij\n\nz') feed(c);
  assert.deepEqual(lines.slice(-2), ['abcdefghij', '']);
  // Several lines in a chunk that begins in the middle of a too long one.
  feed('y'.repeat(20));
  feed('y\nw\nv\nu');
  feed('\n');
  assert.equal(overflow, 4);
  assert.deepEqual(lines.slice(-3), ['w', 'v', 'u']);
});

test('evaluate file: the service reads the script and sends it as expression', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cct-mcp-scripts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'hello.js'), 'document.title + "!"');
  const calls = [];
  const browser = { async call(tool, args) { calls.push({ tool, args }); return { ok: true, data: { content: [{ type: 'text', text: 'ran' }] } }; } };
  const out = [];
  const s = createMcpSession({ write: (l) => out.push(JSON.parse(l)), browser, version: '1.2.3', scriptsDir: dir });
  const send = (m) => s.handleLine(JSON.stringify(m));
  await send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const ev = out[0].result.tools.find((x) => x.name === 'evaluate');
  assert.ok(ev.inputSchema.properties.file.description.includes(dir), 'the description names the directory');
  assert.equal(ev.inputSchema.required, undefined);
  await send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'evaluate', arguments: { file: 'hello.js', world: 'isolated' } } });
  assert.equal(out[1].result.content[0].text, 'ran');
  assert.deepEqual(calls, [{ tool: 'evaluate', args: { expression: 'document.title + "!"', world: 'isolated' } }]);
  for (const [args, re] of [
    [{ file: 'hello.js', expression: '1' }, /not both/],
    [{}, /Pass `expression`/],
    [{ file: '../x.js' }, /There is no file|not in cctether's scripts directory/],
    [{ file: 'nope.txt' }, /not a \.js file/],
  ]) {
    await send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'evaluate', arguments: args } });
    const r = out.at(-1).result;
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, re);
  }
  assert.equal(calls.length, 1, 'refused calls never reach the browser');
  // A session without a scripts directory (the shim's fallback) has no `file` at all.
  const plain = session(null);
  await plain.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(plain.out[0].result.tools.find((x) => x.name === 'evaluate').inputSchema.properties.file, undefined);
});

test('evaluate file: the call goes only to the browser connection there was when it came', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cct-mcp-scripts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'a.js'), '1');
  const A = { id: 'A' };
  const seen = [];
  const browser = {
    browser: A,
    async call(tool, args, timeoutMs, opts) {
      seen.push(opts);
      if (opts && opts.connection !== this.browser) throw new GatewayError('disconnected', 'The browser connection changed while cctether was preparing the call, so nothing was run.');
      return { ok: true, data: { content: [{ type: 'text', text: 'ran' }] } };
    },
  };
  const out = [];
  const s = createMcpSession({ write: (l) => out.push(JSON.parse(l)), browser, version: '1.2.3', scriptsDir: dir });
  await s.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'evaluate', arguments: { file: 'a.js' } } }));
  assert.equal(out[0].result.content[0].text, 'ran');
  assert.equal(seen[0].connection, A);
  // Another browser connected while the file was read: not sent to it.
  const p = s.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'evaluate', arguments: { file: 'a.js' } } }));
  browser.browser = { id: 'B' };
  await p;
  assert.equal(out[1].result.isError, true);
  assert.match(out[1].result.content[0].text, /connection changed/);
  // A plain expression is not pinned.
  await s.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'evaluate', arguments: { expression: '1' } } }));
  assert.equal(seen.at(-1).connection, undefined);
});

test('type file: the text goes as text, only to the browser connection there was when the call came', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'cct-mcp-type-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  chmodSync(base, 0o700);
  const dir = join(base, 'uploads');
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'long.txt'), 'line 1\nline 2\n');
  const A = { id: 'A' };
  const calls = [];
  const browser = {
    browser: A,
    status: () => ({ connected: true, info: { extension: '0.17.0' } }),
    async call(tool, args, timeoutMs, opts) {
      calls.push({ tool, args, connection: opts?.connection, ...('fromFile' in opts && { fromFile: opts.fromFile }) });
      if (opts?.connection && opts.connection !== this.browser) throw new GatewayError('disconnected', 'The browser connection changed while cctether was preparing the call, so nothing was run.');
      return { ok: true, data: { content: [{ type: 'text', text: 'typed' }] } };
    },
  };
  const out = [];
  const s = createMcpSession({ write: (l) => out.push(JSON.parse(l)), browser, version: '1.2.3', scriptsDir: '/the/scripts', uploadsDir: dir });
  const type = async (args) => { await s.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'type', arguments: args } })); return out.at(-1).result; };
  await s.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  const props = (name) => out.at(-1).result.tools.find((x) => x.name === name).inputSchema.properties;
  assert.ok(props('type').file.description.includes(dir), 'the description names the directory');
  assert.ok(props('evaluate').file.description.includes('/the/scripts'));
  assert.equal((await type({ file: 'long.txt', tab: 7, clear: true })).content[0].text, 'typed');
  assert.deepEqual(calls.at(-1), { tool: 'type', args: { tab: 7, clear: true, text: 'line 1\nline 2' }, connection: A, fromFile: true });
  await type({ text: 'x', tab: 7 });
  assert.deepEqual(calls.at(-1), { tool: 'type', args: { text: 'x', tab: 7 }, connection: undefined }, 'plain text is not pinned, and nothing says that it comes from a file');
  const n = calls.length;
  for (const [args, re] of [[{ tab: 7 }, /^Pass `text`/], [{ tab: 7, text: 'a', file: 'long.txt' }, /not both/], [{ tab: 7, file: 'nope.txt' }, /^Nothing was typed: There is no file "nope\.txt"/], [{ tab: 7, file: '' }, /too short/]]) {
    const r = await type(args);
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, re);
  }
  assert.equal(calls.length, n, 'refused calls never reach the browser');
  // Another browser connected while the file was read: not sent to it.
  const p = type({ file: 'long.txt', tab: 7 });
  browser.browser = { id: 'B' };
  assert.match((await p).content[0].text, /connection changed/);
  // Without an uploads directory (the shim's fallback) there is no `file`.
  const plain = createMcpSession({ write: (l) => out.push(JSON.parse(l)), browser, version: '1.2.3', scriptsDir: '/the/scripts' });
  await plain.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  assert.equal(props('type').file, undefined);
  assert.ok(props('evaluate').file);
});

test('calls sent while a `file` is read stay behind it: none can choose another current tab first', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'cct-mcp-turn-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  chmodSync(base, 0o700);
  const dir = join(base, 'uploads');
  const scripts = join(base, 'scripts');
  for (const d of [dir, scripts]) mkdirSync(d, { mode: 0o700 });
  writeFileSync(join(dir, 'secret.txt'), 'for A only');
  writeFileSync(join(scripts, 's.js'), '1');
  // Like the extension: a call that names a tab makes it the current one, one that doesn't goes there.
  let current = 'A';
  const seen = [];
  const browser = {
    browser: { id: 'A' },
    status: () => ({ connected: true, info: { extension: '0.17.0' } }),
    call: async (tool, args) => {
      current = args.tab ?? current;
      seen.push(`${tool}${args.text ? ` ${args.text}` : ''} in ${current}`);
      return { ok: true, data: { content: [] } };
    },
  };
  const out = [];
  const s = createMcpSession({ write: (l) => out.push(JSON.parse(l)), browser, version: '1.2.3', scriptsDir: scripts, uploadsDir: dir });
  const send = (id, name, args) => s.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }));
  await Promise.all([
    send(1, 'type', { file: 'secret.txt', selector: '#a' }), send(2, 'read_page', { tab: 11 }), send(3, 'type', { text: 'x', selector: '#b' }),
    send(4, 'evaluate', { file: 's.js' }), send(5, 'type', { file: 'missing.txt' }), send(6, 'type', { selector: '#c' }), send(7, 'read_page', { tab: 12 }), send(8, 'list_tabs', {}),
  ]);
  assert.deepEqual(seen, ['type for A only in A', 'read_page in 11', 'type x in 11', 'evaluate in 11', 'read_page in 12', 'list_tabs in 12']);
  assert.equal(out.length, 8, 'each is answered, also after one that failed');
  // Once it is out, the next ones don't wait for its answer.
  let answer;
  browser.call = async (tool) => { seen.push(tool); if (tool === 'type') await new Promise((r) => { answer = r; }); return { ok: true, data: { content: [] } }; };
  const typing = send(9, 'type', { file: 'secret.txt', tab: 11 });
  await send(10, 'list_tabs', {});
  assert.deepEqual(seen.slice(-2), ['type', 'list_tabs']);
  answer();
  await typing;
});

test('upload_file, which reads files too, keeps its place among the other calls', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'cct-mcp-turn-up-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  chmodSync(base, 0o700);
  const dir = join(base, 'uploads');
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'a.txt'), 'for A only');
  let current = 1;
  const seen = [];
  const browser = {
    browser: { info: { extension: '0.17.0', frag: true } },
    status: () => ({ connected: true, info: { extension: '0.17.0' } }),
    call: async (tool, args) => {
      current = args.tab ?? current;
      seen.push(`${tool} in ${current}`);
      return { ok: true, data: { content: [] } };
    },
  };
  const uploads = { busy: false };
  const out = [];
  const s = createMcpSession({ write: (l) => out.push(JSON.parse(l)), browser, version: '0.12.0', uploadsDir: dir, uploads });
  const send = (id, name, args) => s.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }));
  const upload = { files: ['a.txt'], tab: 2, origin: 'https://b.example', selector: '#f' };
  await Promise.all([send(1, 'type', { file: 'a.txt', selector: '#a' }), send(2, 'upload_file', upload), send(3, 'type', { text: 'x', selector: '#b' })]);
  assert.deepEqual(seen, ['type in 1', 'upload_file in 2', 'type in 2']);
  // Cancelled while it waits for its turn; the next ones still go out.
  const all = [send(4, 'type', { file: 'a.txt', tab: 1 }), send(5, 'upload_file', upload)];
  await s.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5 } }));
  await Promise.all([...all, send(6, 'list_tabs', {})]);
  assert.deepEqual(seen.slice(3), ['type in 1', 'list_tabs in 1']);
  assert.match(out.find((x) => x.id === 5).result.content[0].text, /^Cancelled\. Nothing was uploaded/);
  assert.equal(uploads.busy, false);
  // Refused at once, it doesn't let the ones after it past the ones before it.
  for (const refused of [() => { uploads.busy = true; return upload; }, () => { uploads.busy = false; return { ...upload, files: ['missing.txt'] }; }]) {
    current = 1;
    seen.length = 0;
    await Promise.all([send(7, 'type', { file: 'a.txt', selector: '#a' }), send(8, 'upload_file', refused()), send(9, 'read_page', { tab: 2 }), send(10, 'type', { text: 'x' })]);
    assert.deepEqual(seen, ['type in 1', 'read_page in 2', 'type in 2']);
  }
});

test('calls sent one after another reach the browser in that order', async () => {
  const seen = [];
  const browser = { browser: { id: 'A' }, call: async (tool) => { seen.push(tool); return { ok: true, data: { content: [] } }; } };
  const s = createMcpSession({ write: () => {}, browser, version: '1.2.3', scriptsDir: '/the/scripts', uploadsDir: '/the/uploads' });
  const send = (id, name, args) => s.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { tab: 7, ...args } } }));
  await Promise.all([
    send(1, 'click', { selector: '#q' }), send(2, 'type', { text: 'words' }), send(3, 'press_key', { key: 'Enter' }),
    send(4, 'evaluate', { expression: '1' }), send(5, 'type', { text: '', clear: true }), send(6, 'click', { selector: '#other' }),
  ]);
  assert.deepEqual(seen, ['click', 'type', 'press_key', 'evaluate', 'type', 'click']);
});

test('network_requests body: true, false or "only"; an older extension says that it is older', async () => {
  const seen = [];
  const browser = {
    status: () => ({ connected: true, info: { extension: '0.11.1' } }),
    async call(tool, args) {
      seen.push(args);
      return args.body === 'only' ? { ok: false, error: { code: 'bad_args', message: '`body` must be true or false.' } } : { ok: true, data: { content: [{ type: 'text', text: 'all' }] } };
    },
  };
  const out = [];
  const s = createMcpSession({ write: (l) => out.push(JSON.parse(l)), browser, version: '0.12.0' });
  const ask = async (args) => { await s.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'network_requests', arguments: args } })); return out.at(-1).result; };
  for (const body of [true, false]) assert.equal((await ask({ id: 1, body })).content[0].text, 'all');
  const old = await ask({ id: 1, body: 'only' });
  assert.equal(old.isError, true);
  assert.match(old.content[0].text, /must be true or false\.\n\(The connected cctether browser extension is version 0\.11\.1, older than this server/);
  const n = seen.length;
  assert.match((await ask({ id: 1, body: 'all' })).content[0].text, /body must be one of: true, false, only/);
  assert.equal(seen.length, n);
});

test('upload_file: the service reads the files and sends their contents, in fragments, to the connection it checked', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'cct-mcp-up-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, 'uploads');
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(base, 0o700);
  writeFileSync(join(dir, 'a.pdf'), 'PDF');
  writeFileSync(join(dir, 'b.png'), Buffer.from([1, 2, 3, 4]));
  const conn = { info: { extension: '0.8.0', frag: true } };
  const calls = [];
  let answer = async () => ({ ok: true, data: { content: [{ type: 'text', text: 'given' }] } });
  const browser = {
    browser: conn,
    status: () => ({ info: conn.info }),
    async call(tool, args, timeoutMs, opts) {
      calls.push({ tool, args, timeoutMs, opts });
      if (opts?.connection !== this.browser) throw new GatewayError('disconnected', 'The browser connection changed while cctether was preparing the call, so nothing was run.');
      return answer();
    },
  };
  const uploads = { busy: false };
  const mk = () => {
    const out = [];
    const s = createMcpSession({ write: (l) => out.push(JSON.parse(l)), browser, version: '0.8.0', uploadsDir: dir, uploads });
    return { out, call: async (args) => { await s.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'upload_file', arguments: args } })); return out.at(-1).result; } };
  };
  const one = mk();
  // tools/list names the directory.
  const list = createMcpSession({ write: (l) => { list.out = JSON.parse(l); }, browser, version: '0.8.0', uploadsDir: dir });
  await list.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  assert.ok(list.out.result.tools.find((x) => x.name === 'upload_file').description.includes(dir));

  const args = { files: ['b.png', 'a.pdf'], tab: 7, origin: 'https://example.com', selector: '#f' };
  assert.equal((await one.call(args)).content[0].text, 'given');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, {
    files: [{ name: 'b.png', type: 'image/png', data: 'AQIDBA==' }, { name: 'a.pdf', type: 'application/pdf', data: 'UERG' }],
    tab: 7, origin: 'https://example.com', selector: '#f',
  });
  assert.equal(calls[0].opts.connection, conn, 'pinned to the connection that was checked');
  assert.equal(calls[0].opts.fragments, true);
  assert.ok(calls[0].timeoutMs >= 60000);

  // Required arguments; refusals before anything is sent.
  for (const [a, re] of [
    [{ files: ['a.pdf'], origin: 'https://example.com' }, /tab is required/],
    [{ files: ['a.pdf'], tab: 7 }, /origin is required/],
    [{ files: [], tab: 7, origin: 'https://example.com' }, /at least 1/],
    [{ files: ['../x'], tab: 7, origin: 'https://example.com' }, /Nothing was uploaded: .*is a path/],
    [{ files: ['nope.pdf'], tab: 7, origin: 'https://example.com' }, /Nothing was uploaded: There is no file/],
  ]) {
    const r = await one.call(a);
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, re);
  }
  assert.equal(calls.length, 1, 'refused calls never reach the browser');

  // The connection: still starting up, or an extension that can't take fragments: said before any file is read.
  conn.info = null;
  assert.match((await one.call({ ...args, files: ['nope.pdf'] })).content[0].text, /still setting up/);
  conn.info = { extension: '0.7.0', frag: false };
  assert.match((await one.call({ ...args, files: ['nope.pdf'] })).content[0].text, /needs the cctether browser extension 0\.8\.0 or newer; the connected one is 0\.7\.0/);
  conn.info = { extension: '0.8.0', frag: true };

  // One upload at a time, across sessions.
  let release;
  answer = () => new Promise((r) => { release = () => r({ ok: true, data: { content: [{ type: 'text', text: 'given' }] } }); });
  const first = one.call(args);
  await until(() => release);
  assert.match((await mk().call(args)).content[0].text, /Another upload is in progress/);
  release();
  await first;
  answer = async () => ({ ok: true, data: { content: [{ type: 'text', text: 'given' }] } });
  assert.equal((await mk().call(args)).content[0].text, 'given', 'free again afterwards');

  // What the gateway says, said for an upload.
  for (const [err, re] of [
    [new GatewayError('timeout', 'The browser did not answer within 60 s.'), /may or may not have been given to the page: check the page/],
    [new GatewayError('disconnected', 'The browser disconnected before answering.'), /may or may not have been given/],
    [new GatewayError('disconnected', 'The browser disconnected before the whole message reached it. Nothing was run.'), /^Nothing was uploaded: .*try again/],
    [new GatewayError('send_timeout', 'Sending it to the browser took more than 60 s (a slow connection?), so cctether stopped and the browser reconnects. Nothing was run.'), /^Nothing was uploaded/],
    [new GatewayError('too_large', 'The message for the browser is too large.'), /^Nothing was uploaded/],
  ]) {
    answer = async () => { throw err; };
    assert.match((await one.call(args)).content[0].text, re);
    assert.equal(uploads.busy, false);
  }
  // The client cancels: the call gets an aborted signal (the gateway acts on it), the answer says so.
  let seenSignal = null;
  answer = () => new Promise((resolve, reject) => {
    seenSignal = calls.at(-1).opts.signal;
    seenSignal.addEventListener('abort', () => reject(new GatewayError('cancelled', 'It was cancelled before it reached the browser. Nothing was run.')));
  });
  const s2 = createMcpSession({ write: (l) => s2.out.push(JSON.parse(l)), browser, version: '0.8.0', uploadsDir: dir, uploads });
  s2.out = [];
  const pc = s2.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 'up-7', method: 'tools/call', params: { name: 'upload_file', arguments: args } }));
  await until(() => seenSignal);
  assert.equal(seenSignal.aborted, false);
  await s2.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'other' } }));
  assert.equal(seenSignal.aborted, false, 'another request id does nothing');
  await s2.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'up-7' } }));
  await pc;
  assert.match(s2.out.at(-1).result.content[0].text, /^Cancelled\. Nothing was uploaded/);
  assert.equal(uploads.busy, false);

  // Another browser connected while the files were read: not sent to it.
  answer = async () => ({ ok: true, data: {} });
  const n = calls.length;
  const p = one.call(args);
  browser.browser = { info: { extension: '0.8.0', frag: true } };
  assert.match((await p).content[0].text, /^Nothing was uploaded: The browser connection changed/);
  assert.equal(calls.length, n + 1);
});
