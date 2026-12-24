// A port that is taken, and an address in the connection code with another port (SPEC §8.1, §8.2).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createWebServer } from 'node:http';
import { createServer } from 'node:net';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, freePort } from './sandbox.js';
import { sleep, EXT_ID } from './helpers.js';
import { Gateway } from '../src/gateway.js';
import { WS_PATH, loadConfig } from '../src/config.js';
import { adminRequest } from '../src/control.js';
import { freePortAfter, isListening } from '../src/system.js';

/** Another program on a port. */
async function hold(t, port) {
  const s = createServer((c) => c.destroy());
  await new Promise((r, no) => { s.once('error', no); s.listen(port, '127.0.0.1', r); });
  const release = () => new Promise((r) => s.close(r));
  t.after(release);
  return release;
}

const TAKEN = (port) => new RegExp(`✗ Port ${port} on this computer is already used by another program, or by a cctether with other settings \\([^)]*\\)\\. Choose another port:\\n\\s+cctether setup --port (\\d+)`);

test('setup stops at a taken port before it changes or asks anything, and names a free one', async (t) => {
  const sb = await sandbox(t);
  await hold(t, sb.port);
  const r = await sb.setup({}, []);
  assert.equal(r.code, 1);
  const free = Number(TAKEN(sb.port).exec(r.out)?.[1]);
  assert.ok(free > 0 && free !== sb.port, r.out);
  assert.equal(await isListening(free), false);
  assert.ok(!existsSync(join(sb.dir, 'config.json')), 'no settings were made');
  assert.ok(!existsSync(sb.unitPath));
  assert.deepEqual(r.prompts, []);

  const zh = await sb.setup({ yes: true, lang: 'zh', mode: 'ssh' });
  assert.match(zh.out, new RegExp(`这台电脑的 ${sb.port} 端口已经被别的程序占着.*\\n\\s+cctether setup --port \\d+`));

  // Following it works.
  const again = await sb.setup({ yes: true, mode: 'ssh', port: free });
  assert.equal(again.code, 0, again.out);
  // Back to the taken one: the service that runs isn't stopped for it.
  const no = await sb.setup({ yes: true, mode: 'ssh' });
  assert.equal(no.code, 1);
  assert.match(no.out, TAKEN(sb.port));
  assert.equal(loadConfig(sb.dir).port, free);
  assert.equal((await adminRequest(sb.P.socket, { cmd: 'status' }))?.port, free);
});

test('check names a taken port, and says what is true when the service is only stopped', async (t) => {
  const sb = await sandbox(t, { systemd: false });
  assert.equal((await sb.setup({ yes: true, mode: 'local' })).code, 0);
  await adminRequest(sb.P.socket, { cmd: 'stop' });
  await sleep(300);
  const stopped = await sb.check();
  assert.equal(stopped.code, 3);
  assert.match(stopped.out, /isn’t running\..*To start it now: cctether daemon/);
  assert.doesNotMatch(stopped.out, /already used/);

  const release = await hold(t, sb.port);
  const taken = await sb.check();
  assert.equal(taken.code, 3);
  assert.match(taken.out, TAKEN(sb.port));
  assert.doesNotMatch(taken.out, /To start it now/, 'it can’t start');
  await release();
});

test('a web server of someone else on the new port: check does not look for a reverse proxy there', async (t) => {
  const sb = await sandbox(t, { systemd: false });
  assert.equal((await sb.setup({ yes: true, mode: 'local' })).code, 0);
  const web = createWebServer((_req, res) => { res.writeHead(200); res.end('hello'); });
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  t.after(() => { web.closeAllConnections(); web.close(); });
  const { port } = web.address();
  // The settings changed while the service still runs with the old ones.
  const cfg = JSON.parse(readFileSync(sb.P.config, 'utf8'));
  writeFileSync(sb.P.config, JSON.stringify({ ...cfg, port }), { mode: 0o600 });
  const c = await sb.check();
  assert.ok(c.out.includes(`a web server answered “HTTP 200”: port ${port} belongs to another program.`), c.out);
  assert.doesNotMatch(c.out, /reverse proxy/);
  assert.match((await sb.check({ lang: 'zh' })).out, new RegExp(`${port} 端口现在是别的程序在用`));
});

test('the service of these settings, out of reach for commands, isn’t taken for another program', async (t) => {
  for (const [systemd, mode] of [[true, 'ssh'], [false, 'local']]) {
    const sb = await sandbox(t, { systemd, claude: false });
    assert.equal((await sb.setup({ yes: true, mode })).code, 0);
    const { pid } = await adminRequest(sb.P.socket, { cmd: 'status' });
    t.after(() => { try { process.kill(pid); } catch {} });
    unlinkSync(sb.P.socket);
    const c = await sb.check();
    assert.equal(c.code, 3);
    assert.ok(c.out.includes(`✗ The cctether service runs (port ${sb.port}), but it doesn’t answer commands. Maybe ${sb.P.socket} was deleted.`), c.out);
    assert.doesNotMatch(c.out, /already used|--port/, 'another port would only mean pairing again');
    assert.match(c.out, systemd ? /Restart it:\n\s+systemctl --user restart cctether\n/ : /was deleted\. End its process[^\n]*:\n\s+(ss|lsof) .*\d/);
    assert.match((await sb.check({ lang: 'zh' })).out, /cctether 服务在运行（\d+ 端口），可是不回应命令/);
    if (systemd) continue; // there setup goes on: it restarts the service itself
    const again = await sb.setup({ yes: true, mode });
    assert.equal(again.code, 1);
    assert.match(again.out, /doesn’t answer commands/);
    assert.doesNotMatch(again.out, /already used|--port/);
  }
});

test('setup says so when the port turns out to be taken only at the start', async (t) => {
  // systemd calls the service active, but it doesn't answer: it may be what has the port, and a
  // restart would help, so setup goes on. Here it isn't.
  const sb = await sandbox(t, { claude: false });
  assert.equal((await sb.setup({ yes: true, mode: 'ssh' })).code, 0);
  await adminRequest(sb.P.socket, { cmd: 'stop' });
  await sleep(300);
  await hold(t, sb.port);
  assert.ok(sb.active);
  const r = await sb.setup({ mode: 'ssh' }, ['n']); // no to the background service
  assert.equal(r.code, 1);
  assert.match(r.out, TAKEN(sb.port));
  assert.doesNotMatch(r.out, /To see why, run/);
});

test('setup stops at once if systemd’s service has the port and it won’t do anything about that', async (t) => {
  const sb = await sandbox(t);
  assert.equal((await sb.setup({ yes: true, mode: 'ssh', claudeMd: false })).code, 0);
  const own = readFileSync(sb.unitPath, 'utf8');
  const before = (await adminRequest(sb.P.socket, { cmd: 'status' })).pid;
  t.after(() => { try { process.kill(before); } catch {} });
  const other = join(sb.root, 'other');
  const as = { dir: other, env: { ...sb.env, CCTETHER_HOME: other } };
  const nothingDone = async (r, name) => {
    assert.equal(r.code, 1, `${name}\n${r.out}`);
    assert.doesNotMatch(r.out, /How will your browser reach/, name);
    assert.deepEqual(r.prompts, [], name);
  };

  // It has the settings of another folder. --yes doesn't replace it, and --no-service never does.
  for (const [name, opts] of [['--yes', { yes: true, mode: 'ssh' }], ['--no-service', { service: false }]]) {
    const claude = sb.readClaude();
    const r = await sb.setup(opts, [], as);
    await nothingDone(r, name);
    assert.match(r.out, TAKEN(sb.port), name);
    assert.ok(!existsSync(other), `${name}: no settings were made`);
    assert.deepEqual(sb.readClaude(), claude, name);
  }

  // It has these settings, but its control socket was deleted: the advice is to restart it.
  unlinkSync(sb.P.socket);
  const config = readFileSync(sb.P.config, 'utf8');
  for (const [name, unit, opts] of [
    ['--no-service', own, { yes: true, mode: 'https', url: 'wss://new.example', service: false }],
    ['a unit the user wrote, --yes', own.slice(own.indexOf('[Unit]')), { yes: true, mode: 'https', url: 'wss://new.example' }],
  ]) {
    writeFileSync(sb.unitPath, unit);
    const r = await sb.setup(opts);
    await nothingDone(r, name);
    assert.match(r.out, /doesn’t answer commands[^\n]*Restart it:\n\s+systemctl --user restart cctether\n/, name);
    assert.equal(readFileSync(sb.P.config, 'utf8'), config, name);
  }

  // Asked, the user can have it replaced: setup goes on to that question.
  const asked = await sb.setup({ mode: 'ssh', mcp: false }, ['', 'n'], as);
  assert.match(asked.prompts[1], /Replace it\?/);
  // And with its own unit setup restarts the service by itself.
  writeFileSync(sb.unitPath, own);
  const mended = await sb.setup({ yes: true });
  assert.equal(mended.code, 0, mended.out);
  assert.notEqual((await adminRequest(sb.P.socket, { cmd: 'status' })).pid, before);
});

test('an address with a port of its own: the SSH line has it, and check says when it fits', async (t) => {
  const sb = await sandbox(t, { systemd: false, claude: false });
  const url = 'ws://127.0.0.1:28999/cctether';
  const ssh = await sb.setup({ yes: true, mode: 'ssh', url });
  assert.equal(ssh.code, 0, ssh.out);
  assert.match(ssh.out, new RegExp(`LocalForward 28999 127\\.0\\.0\\.1:${sb.port}\\n[^\\n]*ssh -L 28999:127\\.0\\.0\\.1:${sb.port} `));
  const c = await sb.check();
  assert.equal(c.code, 0);
  assert.ok(c.out.includes(`· The connection code has the address ${url}, but the service uses port ${sb.port}.`), c.out);
  const cmd = `cctether setup --mode local --url ws://127.0.0.1:${sb.port}/cctether`;
  assert.ok(c.out.includes(cmd), c.out);

  // Chrome on this computer, with that address still saved: setup says so, too.
  const local = await sb.setup({ yes: true, mode: 'local' });
  assert.match(local.out, /! But the service uses port \d+, so Chrome on this computer can’t connect there/);
  assert.ok(local.out.includes(cmd), local.out);
  await sb.setup({ yes: true, mode: 'local', url: `ws://127.0.0.1:${sb.port}/cctether` });
  assert.equal(loadConfig(sb.dir).publicUrl, null, 'the usual address isn’t saved');
  assert.doesNotMatch((await sb.check()).out, /The connection code has/);
  const port = await freePort();
  const moved = await sb.setup({ yes: true, mode: 'ssh', port });
  assert.match(moved.out, new RegExp(`LocalForward ${port} 127\\.0\\.0\\.1:${port}`), 'so it follows a new port');
});

test('the service leaves nothing behind at each try for a taken port', async (t) => {
  const port = await freePort();
  const release = await hold(t, port);
  const gw = new Gateway({ key: Buffer.alloc(32, 7), extensionIds: [EXT_ID], path: WS_PATH, version: '0', log: () => {}, trustProxy: false });
  t.after(() => gw.close());
  const warnings = [];
  const onWarning = (w) => warnings.push(w.message);
  process.on('warning', onWarning);
  t.after(() => process.off('warning', onWarning));
  for (let i = 0; i < 15; i++) await assert.rejects(gw.listen(port), { code: 'EADDRINUSE' });
  await release();
  assert.equal(await gw.listen(port), port);
  await sleep(20);
  assert.deepEqual(warnings, [], 'no “possible memory leak”');
});

test('freePortAfter skips what is taken and stays in range', async (t) => {
  const port = await freePort();
  const next = await freePortAfter(port);
  await hold(t, next);
  assert.notEqual(await freePortAfter(port), next);
  const high = await freePortAfter(65535);
  assert.ok(high > 1024 && high < 65535);
});
