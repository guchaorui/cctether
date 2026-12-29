// The resident service end to end: control socket, `cctether mcp`, admin commands, permissions.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, statSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { makeExtension, sleep, until } from './helpers.js';
import { decodePairingCode } from '../src/pairing.js';
import { adminRequest, connectSocket } from '../src/control.js';

const CLI = fileURLToPath(new URL('../bin/cctether.js', import.meta.url));
const run = promisify(execFile);

async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

/** Temporary config folders, removed once every test (and its own cleanup) has finished. */
const tempRoots = [];
after(() => { for (const r of tempRoots) rmSync(r, { recursive: true, force: true }); });
function tempHome() {
  const root = mkdtempSync(join(tmpdir(), 'cct-'));
  tempRoots.push(root);
  return join(root, 'home');
}

/** The environment of a person's terminal (not a command Claude Code runs: no CLAUDECODE). */
function termEnv(home, extra = {}) {
  const env = { ...process.env, CCTETHER_HOME: home, ...extra };
  delete env.CLAUDECODE;
  return env;
}

function cli(home, ...args) {
  return run(process.execPath, [CLI, ...args], { env: termEnv(home) }).catch((e) => e);
}

/** Talk MCP to `cctether mcp` over stdio. */
function mcpClient(home) {
  // Its own XDG folder: if it ever wonders whether systemd restarts the service, it finds no unit.
  const env = { ...process.env, CCTETHER_HOME: home, XDG_CONFIG_HOME: join(home, 'xdg') };
  const p = spawn(process.execPath, [CLI, 'mcp'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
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
  return {
    proc: p,
    request(method, params, ms = 8000) {
      const myId = ++id;
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: myId, method, params }) + '\n');
      return new Promise((resolve, reject) => {
        waiting.set(myId, resolve);
        setTimeout(() => reject(new Error(`no reply to ${method}`)), ms);
      });
    },
    close() { p.stdin.end(); },
  };
}

test('cctether mcp starts the service, which serves MCP and admin commands', async (t) => {
  const home = tempHome();
  const port = await freePort();
  const init = await cli(home, 'init', '--port', String(port));
  assert.match(init.stdout, /Created/);

  const mcp = mcpClient(home);
  let mcp2 = null;
  // Close every MCP client before stopping the service: an open one would start it again.
  t.after(async () => { mcp.close(); mcp2?.close(); await sleep(400); await cli(home, 'stop'); });
  const init1 = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init1.result.serverInfo.name, 'cctether');
  const list = await mcp.request('tools/list', {});
  assert.equal(list.result.tools.length, 26);

  // Permissions: only this user can reach the control socket or read the key.
  assert.equal(statSync(home).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, 'control.sock')).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, 'config.json')).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, 'daemon.log')).mode & 0o777, 0o600);

  // No browser yet, and the service has only just started.
  const r1 = await mcp.request('tools/call', { name: 'list_tabs', arguments: {} });
  assert.equal(r1.result.isError, true);
  assert.match(r1.result.content[0].text, /No browser is connected .*reconnects by itself/);

  // Pair a (simulated) extension using the code `cctether pair` prints.
  const pair = await cli(home, 'pair');
  const code = pair.stdout.trim();
  const { url, key } = decodePairingCode(code);
  assert.equal(url, `ws://127.0.0.1:${port}/cctether`);
  assert.doesNotMatch(pair.stderr, new RegExp(key.toString('base64url')), 'the key itself is only in the code on stdout');
  const ext = makeExtension({ url, key });
  ext.start();
  await ext.waitFor((s) => s.conn === 'connected');
  t.after(() => ext.stop());

  const r2 = await mcp.request('tools/call', { name: 'list_tabs', arguments: {} });
  assert.deepEqual(r2.result, { content: [{ type: 'text', text: 'list_tabs:{}' }] });

  // A second MCP client shares the same service and browser.
  mcp2 = mcpClient(home);
  const r3 = await mcp2.request('tools/call', { name: 'find', arguments: { selector: 'h1' } });
  assert.deepEqual(r3.result.content[0].text, 'find:{"selector":"h1"}');

  const status = JSON.parse((await cli(home, 'status', '--json')).stdout);
  assert.equal(status.running, true);
  assert.equal(status.browser.connected, true);
  assert.equal(status.mcpSessions, 2);
  assert.equal(status.port, port);
  assert.equal(JSON.stringify(status).includes(key.toString('base64url')), false, 'status never shows the key');

  // A second service refuses to start while this one runs.
  const second = await cli(home, 'daemon');
  assert.match(second.stderr, /already running/);

  // rotate: the browser is dropped and its old code stops working.
  const rot = await cli(home, 'rotate');
  assert.match(rot.stdout, /New key made/);
  await ext.waitFor((s) => s.conn === 'disconnected' && s.error?.code === 'server_auth_failed', 5000);
  const r4 = await mcp.request('tools/call', { name: 'list_tabs', arguments: {} });
  assert.match(r4.result.content[0].text, /No browser is connected/);
});

test('after hanging up on an over-long line, the service runs nothing else that came with it', async (t) => {
  const home = tempHome();
  const port = await freePort();
  await cli(home, 'init', '--port', String(port));
  const mcp = mcpClient(home);
  t.after(async () => { mcp.close(); await sleep(400); await cli(home, 'stop'); });
  await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  const { url, key } = decodePairingCode((await cli(home, 'pair')).stdout.trim());
  const calls = [];
  const ext = makeExtension({ url, key, onCall: async (tool, args) => { calls.push(tool); return { ok: true, data: { content: [{ type: 'text', text: 'done' }] } }; } });
  ext.start();
  await ext.waitFor((s) => s.conn === 'connected');
  t.after(() => ext.stop());
  // A raw MCP connection: most of a line just under the limit, then (in one later chunk) the rest
  // of it, which goes over, and a click.
  const s = await connectSocket(join(home, 'control.sock'));
  t.after(() => s.destroy());
  s.write(JSON.stringify({ cctether: 1, mode: 'mcp' }) + '\n');
  s.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } }) + '\n');
  const closed = new Promise((r) => s.on('close', r));
  s.on('error', () => {});
  s.resume(); // read what comes back, or the end of the connection is never seen
  s.write('x'.repeat(4 * 1024 * 1024 - 10));
  await sleep(300);
  s.write('x'.repeat(20) + '\n' + JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'click', arguments: { selector: 'b' } } }) + '\n');
  await closed;
  await sleep(300);
  assert.deepEqual(calls, []);
  // Others are not affected.
  const r = await mcp.request('tools/call', { name: 'click', arguments: { selector: 'a', tab: 1 } });
  assert.equal(r.result.content[0].text, 'done');
  assert.deepEqual(calls, ['click']);
});

test('a text saved to a file, from end to end: the folder, what the start clears away, what check is told, the log', async (t) => {
  const SECRET = 'sk_test_FAKE_0123456789';
  const home = tempHome();
  const port = await freePort();
  await cli(home, 'init', '--port', String(port));
  // Left by a service that was killed while it saved; and files that are none of ours, or finished.
  const dir = join(home, 'saved');
  mkdirSync(dir, { mode: 0o700 });
  for (const f of ['.saving-0123456789abcdef', '.saving-notes', 'older']) writeFileSync(join(dir, f), 'x', { mode: 0o600 });
  const mcp = mcpClient(home);
  t.after(async () => { mcp.close(); await sleep(400); await cli(home, 'stop'); });
  await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  const { evaluate } = Object.fromEntries((await mcp.request('tools/list', {})).result.tools.map((x) => [x.name, x.inputSchema.properties]));
  assert.ok(evaluate.save_as.description.includes(`${dir},`), 'the full path is in the description');
  await until(() => !existsSync(join(dir, '.saving-0123456789abcdef')));
  assert.deepEqual(readdirSync(dir).sort(), ['.saving-notes', 'older']);

  const { url, key } = decodePairingCode((await cli(home, 'pair')).stdout.trim());
  const calls = [];
  const ext = makeExtension({
    url, key, options: { getInfo: () => ({ extension: '0.17.0', browser: 'TestBrowser 1', platform: 'test' }) },
    onCall: async (tool, args) => { calls.push({ tool, args }); if (args.expression === 'hangs()') await new Promise(() => {}); return { ok: true, data: { content: [], value: SECRET } }; },
  });
  ext.start();
  t.after(() => ext.stop());
  await ext.waitFor((s) => s.conn === 'connected');
  const call = async (args) => (await mcp.request('tools/call', { name: 'evaluate', arguments: args })).result.content[0].text;
  const said = await until(async () => { const r = await call({ expression: 'key()', save_as: 'token' }); return /hasn't said yet/.test(r) ? null : r; });
  assert.ok(said.startsWith(`Saved: the text the script gave is in ${join(dir, 'token')}, `), said);
  assert.deepEqual(calls, [{ tool: 'evaluate', args: { expression: 'key()', save: true } }]);
  assert.equal(readFileSync(join(dir, 'token'), 'utf8'), SECRET);
  assert.equal(statSync(join(dir, 'token')).mode & 0o777, 0o600);

  // What setup and check ask for.
  const a = await adminRequest(join(home, 'control.sock'), { cmd: 'uploads' }, 5000);
  assert.deepEqual([a.ok, a.uploads.ok, a.saved.ok, a.saved.dir, a.saved.files], [true, true, true, dir, 2]);
  assert.ok(Math.abs(a.saved.oldest - Date.now()) < 60_000);
  assert.doesNotMatch(JSON.stringify(a), /token|older|FAKE/, 'a number and a time, no names');
  const check = await cli(home, 'check');
  assert.match(check.stdout, /upload_file and save_as can use their folders in .*: uploads, saved/);
  assert.match(check.stdout, /2 files saved with save_as are still in /);

  // The folder deleted while the service runs: made again.
  rmSync(dir, { recursive: true });
  assert.match(await call({ expression: 'key()', save_as: 'again' }), /^Saved/);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const log = readFileSync(join(home, 'daemon.log'), 'utf8');
  assert.match(log, /removed 1 unfinished file from the saved directory/);
  assert.doesNotMatch(log, /FAKE|token|again|key\(\)/);

  // Stopped while a script runs: no hidden file stays behind.
  call({ expression: 'hangs()', save_as: 'never' }).catch(() => {});
  await until(() => readdirSync(dir).some((f) => f.startsWith('.saving-')) && calls.at(-1).args.expression === 'hangs()');
  mcp.close(); // (or it would start the service again, which sweeps)
  await cli(home, 'stop');
  await until(() => !existsSync(join(home, 'control.sock')));
  await until(() => !readdirSync(dir).some((f) => f.startsWith('.saving-')));
  assert.deepEqual(readdirSync(dir), ['again']);
});

test('a client that goes away during a wait_for: the call held back behind it is not made any more', async (t) => {
  const home = tempHome();
  const port = await freePort();
  await cli(home, 'init', '--port', String(port));
  const mcp = mcpClient(home);
  t.after(async () => { mcp.close(); await sleep(400); await cli(home, 'stop'); });
  await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  const { url, key } = decodePairingCode((await cli(home, 'pair')).stdout.trim());
  const calls = [];
  const answers = [];
  const ext = makeExtension({ url, key, onCall: (tool) => { calls.push(tool); return new Promise((r) => { answers.push(() => r({ ok: true, data: { content: [{ type: 'text', text: 'done' }] } })); }); } });
  ext.start();
  await ext.waitFor((s) => s.conn === 'connected');
  t.after(() => ext.stop());
  for (const goes of [true, false]) {
    calls.length = answers.length = 0;
    const s = await connectSocket(join(home, 'control.sock'));
    t.after(() => s.destroy());
    s.resume();
    const line = (o) => s.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
    s.write(JSON.stringify({ cctether: 1, mode: 'mcp' }) + '\n');
    line({ id: 1, method: 'tools/call', params: { name: 'wait_for', arguments: { text: 'x', tab: 1 } } });
    line({ id: 2, method: 'tools/call', params: { name: 'screenshot', arguments: { tab: 1 } } });
    const deadline = Date.now() + 5000;
    while (!answers.length && Date.now() < deadline) await sleep(20);
    assert.deepEqual(calls, ['wait_for']);
    if (goes) { s.destroy(); await sleep(200); }
    answers[0]();
    await sleep(300);
    assert.deepEqual(calls, goes ? ['wait_for'] : ['wait_for', 'screenshot']);
    answers[1]?.();
  }
});

test('cctether mcp survives a service restart', async (t) => {
  const home = tempHome();
  const port = await freePort();
  await cli(home, 'init', '--port', String(port));
  const mcp = mcpClient(home);
  t.after(async () => { mcp.close(); await cli(home, 'stop'); });
  assert.equal((await mcp.request('tools/list', {})).result.tools.length, 26);
  await cli(home, 'stop');
  await sleep(300);
  // The shim notices, restarts the service and carries on.
  const again = await mcp.request('tools/list', {}, 15000);
  assert.equal(again.result.tools.length, 26);
  const st = JSON.parse((await cli(home, 'status', '--json')).stdout);
  assert.equal(st.running, true);
});

test('pair --url saves a public address; bad URLs are refused', async () => {
  const home = tempHome();
  const bad = await cli(home, 'pair', '--url', 'ws://browser.example.com/cctether');
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /wss:\/\//);
  const ok = await cli(home, 'pair', '--url', 'wss://browser.example.com/cctether');
  assert.equal(decodePairingCode(ok.stdout.trim()).url, 'wss://browser.example.com/cctether');
  const again = await cli(home, 'pair');
  assert.equal(decodePairingCode(again.stdout.trim()).url, 'wss://browser.example.com/cctether');
  assert.ok(existsSync(join(home, 'config.json')));
  assert.equal(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).publicUrl, 'wss://browser.example.com/cctether');
});

test('a service started by systemd takes over from one Claude Code started', async (t) => {
  const home = tempHome();
  const port = await freePort();
  await cli(home, 'init', '--port', String(port));
  t.after(() => cli(home, 'stop'));
  // INVOCATION_ID set on purpose: it leaks into everything a systemd service starts (CI runners
  // too), so it must not be what makes a service take over.
  const start = (args = []) => {
    const p = spawn(process.execPath, [CLI, 'daemon', ...args], { env: { ...process.env, CCTETHER_HOME: home, INVOCATION_ID: 'inherited' }, stdio: 'ignore', detached: true });
    return p;
  };
  const status = async () => { const r = await cli(home, 'status', '--json'); return JSON.parse(r.stdout); };
  const stray = start();
  for (let i = 0; i < 50 && !(await status()).running; i++) await sleep(100);
  assert.equal((await status()).pid, stray.pid);

  stray.unref();
  // Without --takeover a second copy just leaves; with it (the systemd service), it takes over.
  const plain = start();
  await new Promise((r) => plain.on('exit', r));
  assert.equal((await status()).pid, stray.pid);
  const managed = start(['--takeover']);
  managed.unref();
  let st;
  for (let i = 0; i < 60; i++) {
    st = await status();
    if (st.running && st.pid === managed.pid) break;
    await sleep(100);
  }
  assert.equal(st.pid, managed.pid);
  assert.equal(st.port, port);
});
