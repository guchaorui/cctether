// Full stack: headless Chrome + the real extension + the real server, driven through `cctether mcp`
// exactly like Claude Code does (SPEC §9).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchChrome } from './lib/chrome.js';
import { WebSocketServer } from '../../server/node_modules/ws/wrapper.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = join(ROOT, 'server/bin/cctether.js');
const EXT_DIR = join(ROOT, 'extension');
const EXT_ID = 'nfebjhhcnoilmfjacolkofphfekkjioh';
const run = promisify(execFile);

let home, port, chrome, sw, page, mcp, http, base;

async function freePort() {
  const s = createNetServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

// A person's terminal, not a command Claude Code runs (there `pair` refuses to print the code).
const termEnv = () => { const env = { ...process.env, CCTETHER_HOME: home }; delete env.CLAUDECODE; return env; };
const cli = (...args) => run(process.execPath, [CLI, ...args], { env: termEnv() }).catch((e) => e);

function mcpClient() {
  const p = spawn(process.execPath, [CLI, 'mcp'], { env: { ...process.env, CCTETHER_HOME: home }, stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = '';
  const waiting = new Map();
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      waiting.get(m.id)?.(m);
      waiting.delete(m.id);
    }
  });
  let id = 0;
  const request = (method, params, ms = 30000) => {
    const myId = ++id;
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: myId, method, params }) + '\n');
    return new Promise((resolve, reject) => {
      waiting.set(myId, resolve);
      setTimeout(() => reject(new Error(`no reply to ${method} ${JSON.stringify(params)}`)), ms);
    });
  };
  return {
    request,
    notify: (method, params) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'),
    lastId: () => id,
    async call(name, args = {}, ms) {
      const r = await request('tools/call', { name, arguments: args }, ms);
      if (r.error) throw new Error(`${name}: ${r.error.message}`);
      return r.result;
    },
    close: () => p.stdin.end(),
  };
}

const text = (r) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');

/** Send a UI command from an extension page, like the popup does. */
const ui = (msg) => page.evaluate(`chrome.runtime.sendMessage(${JSON.stringify(msg)})`);
const extStatus = () => sw.evaluate('self.cctether.getStatus()');

async function waitFor(fn, what, ms = 15000) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const waitConn = (conn, pred = () => true, ms) =>
  waitFor(async () => { const s = await extStatus(); return s.conn === conn && pred(s) ? s : null; }, `extension ${conn}`, ms);

before(async () => {
  home = join(mkdtempSync(join(tmpdir(), 'cct-e2e-')), 'home');
  port = await freePort();
  await cli('init', '--port', String(port));

  http = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    const at = (user) => `http://${user}@127.0.0.1:${http.address().port}`;
    if (req.url.startsWith('/creds/top')) {
      res.end(`<!doctype html><title>Creds page</title><img src="/creds/img.png">
        <script>console.log('creds page'); setTimeout(() => { throw new Error('creds boom'); }, 10);</script>`);
    } else if (req.url.startsWith('/creds/redir-')) {
      // Absolute, scheme-relative, and raw characters Chrome would encode in a URL it writes.
      const to = { abs: `${at('USERABS:PWABS')}/creds/after`, rel: `//USERREL:PWREL@127.0.0.1:${http.address().port}/creds/after`, odd: `${at('USERODD:PW[1]^ODD')}/creds/after`,
        three: `http:///USERTHREE:PWTHREE@127.0.0.1:${http.address().port}/creds/after`, back: `http:\\\\USERBACK:PWBACK@127.0.0.1:${http.address().port}/creds/after` };
      res.statusCode = 302;
      res.setHeader('location', to[req.url.slice('/creds/redir-'.length)]);
      res.end();
    } else if (req.url.startsWith('/creds/')) {
      res.end('ok');
    } else if (req.url.startsWith('/form')) {
      res.end(`<!doctype html><title>Form page</title>
        <h1>Sign up</h1>
        <label>Email <input id="email" name="email"></label>
        <button id="go" onclick="document.getElementById('out').textContent = 'Hello ' + document.getElementById('email').value; console.log('clicked go')">Go</button>
        <p id="out"></p>
        <script>console.warn('form page loaded')</script>`);
    } else if (req.url.startsWith('/slow')) {
      res.end(`<!doctype html><title>Slow page</title><h1 id="state">Testing</h1>
        <script>setTimeout(() => { document.getElementById('state').textContent = 'Request sent'; }, 2500);</script>`);
    } else if (req.url.startsWith('/upload')) {
      res.end(`<!doctype html><title>Upload page</title>
        <input type="file" id="f" multiple>
        <script>
          window.got = null;
          document.getElementById('f').addEventListener('change', async (e) => {
            const out = [];
            for (const f of e.target.files) {
              const d = new Uint8Array(await crypto.subtle.digest('SHA-256', await f.arrayBuffer()));
              out.push({ name: f.name, size: f.size, type: f.type, sha: [...d].map((b) => b.toString(16).padStart(2, '0')).join('') });
            }
            window.got = out;
          });
        </script>`);
    } else {
      res.end('<!doctype html><title>Other</title><p>other page</p>');
    }
  });
  new WebSocketServer({ server: http, path: '/creds/ws' }).on('connection', (ws) => ws.close());
  await new Promise((r) => http.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${http.address().port}`;

  mcp = mcpClient(); // starts the service
  const init = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
  assert.equal(init.result.serverInfo.name, 'cctether');

  chrome = await launchChrome({ extensions: [EXT_DIR] });
  assert.equal(chrome.extensionIdsByPath[EXT_DIR], EXT_ID);
  sw = await chrome.extensionWorker(EXT_ID);
  const { targetId } = await chrome.cdp.send('Target.createTarget', { url: `chrome-extension://${EXT_ID}/options/options.html` });
  page = await chrome.cdp.attach(targetId);
  await waitFor(() => page.evaluate('document.readyState === "complete"'), 'options page');
});

after(async () => {
  mcp?.close();
  await chrome?.close();
  await cli('stop');
  http?.close();
  if (home) rmSync(join(home, '..'), { recursive: true, force: true });
});

test('before pairing: tools say no browser is connected', async () => {
  assert.equal((await extStatus()).conn, 'unpaired');
  const r = await mcp.call('list_tabs');
  assert.equal(r.isError, true);
  assert.match(text(r), /No browser is connected/);
});

test('pairing with a bad code is refused; with the real code it connects', async () => {
  assert.deepEqual(await ui({ type: 'pair', code: 'cctether1:nonsense' }), { ok: false, error: 'invalid_code' });
  const code = (await cli('pair')).stdout.trim();
  const r = await ui({ type: 'pair', code });
  assert.equal(r.ok, true);
  assert.match(r.fingerprint, /^[0-9a-f]{8}$/);
  assert.equal(r.server, `127.0.0.1:${port}`);
  const st = await waitConn('connected');
  assert.ok(st.serverVersion);
  const status = JSON.parse((await cli('status', '--json')).stdout);
  assert.equal(status.browser.connected, true);
  assert.match(status.browser.info.browser, /\d/);
  const stored = await sw.evaluate('chrome.storage.local.get("pairing").then(x => x.pairing)');
  assert.equal(stored.fingerprint, r.fingerprint);
});

test('tools work end to end through MCP', async () => {
  const empty = await mcp.call('list_tabs');
  assert.ok(!empty.isError, text(empty));

  const opened = await mcp.call('open_tab', { url: `${base}/form` });
  assert.ok(!opened.isError, text(opened));
  const tabId = Number(text(opened).match(/\d+/)[0]);

  const listed = text(await mcp.call('list_tabs'));
  assert.match(listed, /Form page/);

  const inter = await mcp.call('read_page', { mode: 'interactive' });
  assert.ok(!inter.isError, text(inter));
  assert.match(text(inter), /untrusted/i);
  const emailRef = Number(text(inter).match(/\[(\d+)\][^\n]*(?:textbox|input)[^\n]*Email/i)?.[1]);
  const goRef = Number(text(inter).match(/\[(\d+)\][^\n]*button[^\n]*Go/i)?.[1]);
  assert.ok(emailRef && goRef, text(inter));

  assert.ok(!(await mcp.call('type', { ref: emailRef, text: 'ada@example.com' })).isError);
  assert.ok(!(await mcp.call('click', { ref: goRef })).isError);
  const after = text(await mcp.call('read_page', {}));
  assert.match(after, /Hello ada@example\.com/);

  const shot = await mcp.call('screenshot', {});
  const img = shot.content.find((c) => c.type === 'image');
  assert.ok(img && img.data.length > 1000);
  assert.match(img.mimeType, /image\/(jpeg|png)/);

  const cons = text(await mcp.call('console_messages', {}));
  assert.match(cons, /clicked go/);
  assert.match(cons, /form page loaded/);

  const ev = text(await mcp.call('evaluate', { expression: 'document.title + "!"' }));
  assert.match(ev, /Form page!/);

  const narrow = await mcp.call('resize_viewport', { width: 390, height: 600 });
  assert.ok(!narrow.isError, text(narrow));
  assert.match(text(narrow), /viewport is now 390×600 CSS px/);
  const noArgs = await mcp.call('resize_viewport', {});
  assert.equal(noArgs.isError, true);
  assert.match(text(noArgs), /^Pass width and\/or height, or reset: true\./);
  assert.ok(!(await mcp.call('resize_viewport', { reset: true })).isError);
  const dark = await mcp.call('set_color_scheme', { scheme: 'dark' });
  assert.ok(!dark.isError, text(dark));
  assert.match(text(dark), /now sees a dark color scheme/);
  assert.ok(!(await mcp.call('set_color_scheme', { scheme: 'system' })).isError);

  // The popup's activity log saw these calls.
  const activity = await sw.evaluate('chrome.storage.session.get("activity").then(x => x.activity)');
  assert.ok(activity.some((a) => a.tool === 'click' && a.ok && a.tab?.id === tabId));
});

test('logins in web addresses never reach Claude: tabs, requests, redirects, console, evaluate', async () => {
  const L = '[login hidden by cctether]';
  const host = base.slice('http://'.length);
  const top = `http://USERTOP:PWTOP@${host}/creds/top`;
  const outputs = [];
  const run = async (name, args) => {
    const r = await mcp.call(name, args);
    assert.ok(!r.isError, `${name}: ${text(r)}`);
    outputs.push(text(r));
    return text(r);
  };

  const opened = await run('open_tab', { url: top });
  assert.ok(opened.includes(`http://${L}@${host}/creds/top`), opened);
  const tab = Number(opened.match(/tab (\d+)/)[1]);
  // (The tests before this one used another tab, in the same session: it has to say which.)
  const unsaid = await mcp.call('evaluate', { expression: '1' });
  assert.equal(unsaid.isError, true);
  assert.match(text(unsaid), new RegExp(`^Not done: this session uses more than one tab \\(.*\\btab ${tab}\\b.*\\), so cctether can't tell which one you mean\\. From now on, pass \`tab\` in every call`));
  const ev = await run('evaluate', { tab, expression: `(async () => {
    const xhr = (url, ...login) => new Promise((done) => { const x = new XMLHttpRequest(); x.open('GET', url, true, ...login); x.onloadend = () => done(x.status); x.send(); });
    await xhr('/creds/xhr', 'USERXHR', 'PWXHR');
    for (const k of ['abs', 'rel', 'odd', 'three', 'back']) await xhr('/creds/redir-' + k);
    await new Promise((done) => { const w = new WebSocket('ws://USERWS:PWWS@${host}/creds/ws'); w.onclose = w.onerror = done; setTimeout(done, 3000); });
    return document.URL;
  })()` });
  assert.ok(ev.includes(`http://${L}@${host}/creds/top`), ev);
  await run('list_tabs', {});
  const list = await run('network_requests', { tab });
  assert.ok(list.includes(`http://${L}@${host}/creds/img.png`), list);
  assert.ok(list.includes(`ws://${L}@${host}/creds/ws`), list);
  for (const id of [...list.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1]))) await run('network_requests', { tab, id, body: false });
  const details = outputs.join('\n');
  assert.ok(details.includes(`location: http://${L}@${host}/creds/after`), 'absolute Location');
  assert.ok(details.includes(`location: //${L}@${host}/creds/after`), 'scheme-relative Location');
  const cons = await run('console_messages', { tab });
  assert.match(cons, /creds boom/);
  assert.ok(cons.includes(`http://${L}@${host}/creds/top:`), cons);
  await run('navigate', { tab, action: 'reload' });
  await run('close_tab', { tab });

  const all = outputs.join('\n');
  assert.ok(details.includes(`location: http:///${L}@${host}/creds/after`), 'Location with three slashes');
  assert.ok(details.includes(`location: http:\\\\${L}@${host}/creds/after`), 'Location with backslashes');
  for (const secret of ['USERTOP', 'PWTOP', 'USERXHR', 'PWXHR', 'USERABS', 'PWABS', 'USERREL', 'PWREL', 'USERODD', 'ODD', 'USERTHREE', 'PWTHREE', 'USERBACK', 'PWBACK', 'USERWS', 'PWWS']) {
    assert.ok(!all.includes(secret), `${secret} reached Claude:\n${all.split('\n').filter((l) => l.includes(secret)).join('\n')}`);
  }
});

test('upload_file: files from the uploads directory reach the page, in fragments over the real connection', async () => {
  const { writeFileSync, statSync } = await import('node:fs');
  const { createHash, randomBytes } = await import('node:crypto');
  const dir = join(home, 'uploads');
  assert.equal(statSync(dir).mode & 0o777, 0o700, 'the service made the uploads directory, private');
  // 5 MB: more than one frame, so it goes in fragments.
  const big = randomBytes(5 * 1024 * 1024);
  writeFileSync(join(dir, 'big data.bin'), big);
  writeFileSync(join(dir, '说明.txt'), '你好');
  const listed = await mcp.request('tools/list', {});
  assert.ok(listed.result.tools.find((x) => x.name === 'upload_file').description.includes(dir));
  const opened = await mcp.call('open_tab', { url: `${base}/upload` });
  const tab = Number(text(opened).match(/\d+/)[0]);
  const origin = base;
  const r = await mcp.call('upload_file', { tab, origin, selector: '#f', files: ['big data.bin', '说明.txt'] }, 60000);
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /^Gave 2 files "big data\.bin" \(5\.2 MB, application\/octet-stream\), "说明\.txt" \(6 B, text\/plain\) to file#f on /);
  const got = await waitFor(async () => {
    const v = await mcp.call('evaluate', { tab, expression: 'window.got' });
    const m = text(v).match(/<untrusted-page-content>\n([\s\S]*)\n<\/untrusted-page-content>/);
    const parsed = m && JSON.parse(m[1]);
    return parsed && parsed.length ? parsed : null;
  }, 'the page to read the files');
  assert.deepEqual(got, [
    { name: 'big data.bin', size: big.length, type: 'application/octet-stream', sha: createHash('sha256').update(big).digest('hex') },
    { name: '说明.txt', size: 6, type: 'text/plain', sha: createHash('sha256').update('你好').digest('hex') },
  ]);
  // Cancelled by the client (Esc in Claude Code) right after asking: nothing reaches the page.
  writeFileSync(join(dir, 'huge.bin'), randomBytes(15 * 1024 * 1024));
  await mcp.call('evaluate', { tab, expression: 'window.got = null; true' });
  const pending = mcp.request('tools/call', { name: 'upload_file', arguments: { tab, origin, selector: '#f', files: ['huge.bin'] } }, 60000);
  await sleep(50);
  mcp.notify('notifications/cancelled', { requestId: mcp.lastId() });
  const cancelled = (await pending).result;
  assert.equal(cancelled.isError, true);
  assert.match(text(cancelled), /^(Cancelled\. Nothing was uploaded|Not done: it was cancelled, so nothing was given to the page)/);
  // Cancelled while being sent, the connection was reset: wait until the service has it back.
  await waitFor(async () => !(await mcp.call('list_tabs')).isError, 'the browser to be back');
  await sleep(300);
  assert.match(text(await mcp.call('evaluate', { tab, expression: 'window.got' })), /\nnull\n/);

  // Refused by the service before anything is sent: a path, another site.
  const path = await mcp.call('upload_file', { tab, origin, files: ['../config.json'] });
  assert.match(text(path), /^Nothing was uploaded: .*is a path/);
  const other = await mcp.call('upload_file', { tab, origin: 'https://example.com', selector: '#f', files: ['说明.txt'] });
  assert.match(text(other), /not https:\/\/example\.com, so nothing was given/);
  // The connection is still fine afterwards.
  assert.ok(!(await mcp.call('list_tabs')).isError);
  // The popup's activity list has the uploads with the site only, no tab title.
  const activity = await sw.evaluate('chrome.storage.session.get("activity").then(x => x.activity)');
  const up = activity.filter((a) => a.tool === 'upload_file');
  assert.ok(up.length >= 2 && up.every((a) => a.tab?.title === ''), JSON.stringify(up.slice(0, 2)));
  assert.ok(up.some((a) => a.ok && a.tab.host === new URL(base).host), 'a successful one under its site');
  assert.ok(up.some((a) => !a.ok && a.tab.host === 'example.com'), 'a refused one under the site Claude named');
  await mcp.call('close_tab', { tab });
});

test('type file: a text from the uploads directory gets into the field, over the real connection', async () => {
  const { writeFileSync } = await import('node:fs');
  const listed = await mcp.request('tools/list', {});
  assert.ok(listed.result.tools.find((x) => x.name === 'type').inputSchema.properties.file.description.includes(join(home, 'uploads')));
  const long = `${Array.from({ length: 300 }, (_, i) => `  line ${i} — 第 ${i} 行 😀`).join('\n')}\n`;
  writeFileSync(join(home, 'uploads', 'long text.md'), `\ufeff${long}`);
  const tab = Number(text(await mcp.call('open_tab', { url: `${base}/upload` })).match(/\d+/)[0]);
  await mcp.call('evaluate', { tab, expression: `document.body.insertAdjacentHTML('beforeend', '<textarea id="long">old</textarea>'); 1` });
  const r = await mcp.call('type', { tab, selector: '#long', file: 'long text.md', clear: true }, 60000);
  assert.ok(!r.isError, text(r));
  const got = text(await mcp.call('evaluate', { tab, expression: `(() => { const v = document.querySelector('#long').value; return v.length + ' ' + (v === ${JSON.stringify(long.slice(0, -1))}); })()` }));
  assert.match(got, new RegExp(`"${long.length - 1} true"`));
  const no = await mcp.call('type', { tab, selector: '#long', file: '../config.json' });
  assert.match(text(no), /^Nothing was typed: .*is a path/);
  assert.match(text(await mcp.call('type', { tab, selector: '#long' })), /^Pass `text` \(what to type\) or `file`\./);
  await mcp.call('close_tab', { tab });
});

test('save_as and type file: a text goes from the page into a private file and back, and is in no answer and not in the log', async () => {
  const { readFileSync, readdirSync, statSync, copyFileSync } = await import('node:fs');
  // Made up. (With what a text can lose on its way: quotes, a line break, a letter of four bytes, white space at the end.)
  const KEY = 'sk_test_FAKE7Qm2Zr9XwLp4';
  const secret = `${KEY} "\\" 密钥 \u{1F511}\r\n `;
  const dir = join(home, 'saved');
  const listed = await mcp.request('tools/list', {});
  assert.ok(listed.result.tools.find((x) => x.name === 'evaluate').inputSchema.properties.save_as.description.includes(dir));
  const tab = Number(text(await mcp.call('open_tab', { url: `${base}/other?save` })).match(/\d+/)[0]);
  const said = [];
  const call = async (name, args) => {
    const r = await mcp.call(name, { tab, ...args });
    said.push(text(r));
    return r;
  };
  await mcp.call('evaluate', { tab, expression: `window.runs = 0; document.body.innerHTML = '<textarea id="t" aria-label="Token"></textarea>'; 1` });
  const script = `runs++; ${JSON.stringify(secret)}`;

  const saved = await call('evaluate', { expression: script, save_as: 'tunnel-token' });
  assert.ok(!saved.isError, text(saved));
  assert.ok(text(saved).startsWith(`Saved: the text the script gave is in ${join(dir, 'tunnel-token')}, which only this user can read.`), text(saved));
  assert.equal(readFileSync(join(dir, 'tunnel-token'), 'utf8'), secret);
  assert.deepEqual([dir, join(dir, 'tunnel-token')].map((p) => statSync(p).mode & 0o777), [0o700, 0o600]);

  const taken = await call('evaluate', { expression: script, save_as: 'tunnel-token' });
  assert.equal(taken.isError, true);
  assert.match(text(taken), /^Nothing was run: There is a "tunnel-token" in the saved directory already/);
  assert.match(text(await mcp.call('evaluate', { tab, expression: 'runs' })), /\n1\n/, 'the script did not run a second time');

  const failed = await call('evaluate', { expression: `JSON.parse(${JSON.stringify(secret)})`, save_as: 'other' });
  assert.equal(failed.isError, true);
  assert.match(text(failed), /^The script failed: SyntaxError at line 1, column 6 \(what it parses is not valid JSON\)\. .*Nothing was saved/);
  assert.deepEqual(readdirSync(dir), ['tunnel-token'], 'nothing else is left there');

  copyFileSync(join(dir, 'tunnel-token'), join(home, 'uploads', 'token'));
  const typed = await call('type', { selector: '#t', file: 'token' });
  assert.ok(!typed.isError, text(typed));
  assert.match(text(typed), /The field now holds exactly the text from the file\.$/);
  assert.match(text(await mcp.call('evaluate', { tab, expression: `t.value === ${JSON.stringify(secret.replace('\r\n', '\n'))}` })), /\ntrue\n/);

  const log = readFileSync(join(home, 'daemon.log'), 'utf8');
  assert.match(log, /browser connected/);
  for (const [what, all] of [['an answer', said.join('\n')], ['the log', log]]) {
    for (let i = 0; i + 6 <= KEY.length; i++) assert.ok(!all.includes(KEY.slice(i, i + 6)), `${KEY.slice(i, i + 6)} is in ${what}:\n${all}`);
  }
  await mcp.call('close_tab', { tab });
});

test('what is read along with a wait_for shows the page as it is after it', async () => {
  // As Claude Code sends them for two calls in one message: the second without waiting for the first.
  const tab = Number(text(await mcp.call('open_tab', { url: `${base}/slow` })).match(/tab (\d+)/)[1]);
  const [waited, read, shot] = await Promise.all([
    mcp.call('wait_for', { tab, text: 'Request sent' }), mcp.call('read_page', { tab }), mcp.call('screenshot', { tab }),
  ]);
  assert.match(text(waited), /Found the text "Request sent" after/);
  assert.match(text(read), /Request sent/);
  assert.doesNotMatch(text(read), /Testing/);
  for (const r of [read, shot]) assert.match(text(r), /once the wait_for sent just before it had ended/);
  assert.equal(shot.content[0].type, 'image');
  await mcp.call('close_tab', { tab });
});

test('tabs outside the cctether group are refused', async () => {
  const { targetId } = await chrome.cdp.send('Target.createTarget', { url: `${base}/other` });
  await sleep(500);
  const tabId = await sw.evaluate(`chrome.tabs.query({}).then(ts => ts.find(t => t.url.endsWith('/other')).id)`);
  const r = await mcp.call('read_page', { tab: tabId });
  assert.equal(r.isError, true);
  assert.match(text(r), /share|group/i);
  // The user shares it from the popup; now it works.
  assert.deepEqual(await ui({ type: 'shareTab', tabId }), { ok: true });
  const ok = await mcp.call('read_page', { tab: tabId });
  assert.ok(!ok.isError, text(ok));
  assert.match(text(ok), /other page/);
  assert.equal((await ui({ type: 'tabInfo', tabId })).shared, true);
  await ui({ type: 'unshareTab', tabId });
  assert.equal((await mcp.call('read_page', { tab: tabId })).isError, true);
  await chrome.cdp.send('Target.closeTarget', { targetId });
});

test('pause refuses every tool until resumed', async () => {
  await ui({ type: 'setPaused', paused: true });
  const r = await mcp.call('list_tabs');
  assert.equal(r.isError, true);
  assert.match(text(r), /paused/);
  assert.equal(await sw.evaluate('self.cctether.getStatus().attachedTabs'), 0, 'pausing detaches the debugger');
  await ui({ type: 'setPaused', paused: false });
  assert.ok(!(await mcp.call('list_tabs')).isError);
});

test('emulations end with a pause, and the next call on the tab says so once', async () => {
  const opened = await mcp.call('open_tab', { url: `${base}/other?viewport` });
  assert.ok(!opened.isError, text(opened));
  const tab = Number(text(opened).match(/Opened tab (\d+)/)[1]);
  const width = async () => Number(text(await mcp.call('evaluate', { tab, expression: 'innerWidth' })).match(/\n(\d+)\n/)[1]);
  // The real width, once cctether is attached and the page agrees with the browser about it.
  await waitFor(() => sw.evaluate(`chrome.debugger.getTargets().then((ts) => ts.some((t) => t.tabId === ${tab} && t.attached))`), 'the debugger to attach');
  const real = await waitFor(async () => {
    const [w, own] = [await width(), await sw.evaluate(`chrome.tabs.get(${tab}).then((t) => t.width)`)];
    return w === own && w;
  }, 'the page width to settle');
  const dark = async () => text(await mcp.call('evaluate', { tab, expression: 'matchMedia("(prefers-color-scheme: dark)").matches' })).includes('\ntrue\n');
  assert.ok(!(await mcp.call('resize_viewport', { tab, width: 390, height: 600 })).isError);
  assert.ok(!(await mcp.call('set_color_scheme', { tab, scheme: 'dark' })).isError);
  assert.equal(await width(), 390);
  assert.equal(await dark(), true);
  await ui({ type: 'setPaused', paused: true });
  await waitFor(async () => (await sw.evaluate('self.cctether.getStatus().attachedTabs')) === 0, 'the debugger to detach');
  await ui({ type: 'setPaused', paused: false });
  const r = await mcp.call('read_page', { tab });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /other page/);
  assert.match(r.content.at(-1).text, /^Note: the 390×600 viewport override \(resize_viewport\) and the dark color scheme \(set_color_scheme\) ended when cctether detached from this tab \(for example after 5 minutes without tool calls, or a pause\)\. Set them again if you still need them\.$/);
  // Chrome restores the size itself when the debugger lets go (a background tab may lag a moment).
  await waitFor(async () => (await width()) === real, 'the page to be back at its real width');
  await waitFor(async () => !(await dark()), 'the page to be back at the browser\'s color scheme');
  assert.doesNotMatch(text(await mcp.call('read_page', { tab })), /Note: the/);
  assert.ok(!(await mcp.call('close_tab', { tab })).isError);
});

test('the extension reconnects after the service restarts', async () => {
  await cli('stop');
  await waitConn('disconnected');
  // The next MCP call restarts the service via the shim; the extension comes back on its own.
  await mcp.request('tools/list', {});
  await waitConn('connected', () => true, 40000);
  assert.ok(!(await mcp.call('list_tabs')).isError);
});

test('losing the network shows "offline" at once and reconnects when it is back', async () => {
  await waitConn('connected');
  const net = (offline) => sw.send('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await sw.send('Network.enable');
  try {
    const t0 = Date.now();
    await net(true);
    const st = await waitConn('disconnected', (s) => s.error?.code === 'offline', 5000);
    assert.ok(Date.now() - t0 < 3000, `offline shown after ${Date.now() - t0} ms`);
    assert.equal(st.retryAt, null);
  } finally {
    await net(false);
  }
  await waitConn('connected', () => true, 10000);
  await sw.send('Network.disable');
});

test('a second browser replaces this one; reconnect takes it back', async () => {
  const { WebSocket } = await import(join(ROOT, 'server/node_modules/ws/wrapper.mjs'));
  const { Connection } = await import(join(ROOT, 'extension/background/connection.js'));
  const { parsePairingCode } = await import(join(ROOT, 'extension/shared/pairing.js'));
  const code = (await cli('pair')).stdout.trim();
  const p = parsePairingCode(code);
  let other;
  const otherConnected = new Promise((resolve) => {
    other = new Connection({
      createSocket: (u) => new WebSocket(u, { origin: `chrome-extension://${EXT_ID}` }),
      onStatus: (s) => { if (s.conn === 'connected') resolve(); },
      onCall: async () => ({ ok: true, data: { content: [{ type: 'text', text: 'other browser' }] } }),
      getInfo: () => ({ extension: '0', browser: 'Other', platform: 'test' }),
    });
    other.start({ url: p.url, key: p.key });
  });
  await otherConnected;
  await waitConn('replaced');
  await sleep(1500);
  assert.equal((await extStatus()).conn, 'replaced', 'no automatic retry');
  other.stop();
  await ui({ type: 'reconnect' });
  await waitConn('connected');
});

test('after `cctether rotate` the old pairing fails; pairing again fixes it', async () => {
  await cli('rotate');
  const st = await waitConn('disconnected', (s) => s.error?.code === 'server_auth_failed');
  assert.ok(st.retryAt > Date.now() + 60_000);
  const code = (await cli('pair')).stdout.trim();
  assert.equal((await ui({ type: 'pair', code })).ok, true);
  await waitConn('connected');
  assert.ok(!(await mcp.call('list_tabs')).isError);
});

test('unpairing disconnects and forgets the key', async () => {
  assert.deepEqual(await ui({ type: 'unpair' }), { ok: true });
  await waitConn('unpaired');
  assert.equal(await sw.evaluate('chrome.storage.local.get("pairing").then(x => x.pairing ?? null)'), null);
  const r = await mcp.call('list_tabs');
  assert.match(text(r), /No browser is connected/);
});
