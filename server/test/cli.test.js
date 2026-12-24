// The command line itself: what `cctether <command>` does and says, run as its own process with a
// settings folder, a HOME and a systemctl of its own.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLI, VERSION, freePort } from './sandbox.js';
import { makeExtension, until } from './helpers.js';
import { loadConfig, paths } from '../src/config.js';
import { adminRequest } from '../src/control.js';

/** A user with nothing but a temporary home. `systemctl`: what its `is-active` prints. */
async function user(t, { systemctl = 'inactive' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'cct-cli-'));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'systemctl'), `#!/bin/sh\necho ${systemctl}\n`, { mode: 0o755 });
  const dir = join(home, 'c');
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, CCTETHER_HOME: dir, LANG: 'C.UTF-8' };
  const port = await freePort();
  const children = [];
  t.after(async () => {
    for (const c of children) if (c.exitCode === null) { c.kill(); await new Promise((r) => c.once('exit', r)); }
    rmSync(home, { recursive: true, force: true });
  });
  const run = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 60_000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return {
    home, dir, env, port, run,
    get key() { return loadConfig(dir).key.toString('base64url'); },
    config: join(dir, 'config.json'),
    edit(change) { writeFileSync(join(dir, 'config.json'), change(readFileSync(join(dir, 'config.json'), 'utf8'))); },
    async service() {
      const c = spawn(process.execPath, [CLI, 'daemon'], { env, stdio: 'ignore' });
      children.push(c);
      await until(async () => (await adminRequest(paths(dir, env).socket, { cmd: 'status' }, 500))?.ok, 20_000, 'the service doesn’t start');
      return c;
    },
    unit(text) {
      const d = join(home, '.config', 'systemd', 'user');
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'cctether.service'), text);
    },
  };
}

test('a command whose output nobody reads any more ends quietly', async (t) => {
  const u = await user(t);
  assert.equal(u.run('init').code, 0);
  for (const args of [['check'], ['status'], ['--help']]) {
    const c = spawn(process.execPath, [CLI, ...args], { env: u.env, stdio: ['ignore', 'pipe', 'pipe'] });
    c.stdout.destroy();
    let err = '';
    c.stderr.setEncoding('utf8').on('data', (s) => { err += s; });
    const [code, signal] = await new Promise((r) => { c.once('close', (...a) => r(a)); });
    assert.equal(err, '', args.join(' '));
    assert.equal(signal, null);
    assert.ok(code !== null && code < 4, `${args.join(' ')}: exit code ${code}`);
  }
});

test('--help and --version, wherever they stand, print and do nothing else', async (t) => {
  const u = await user(t);
  for (const args of [['rotate', '--help'], ['pair', '-h'], ['stop', '--help'], ['setup', '--yes', '--help'], ['--help'], ['daemon', '--port', '-h'], ['check', '--nonsense', '-h']]) {
    const r = u.run(...args);
    assert.equal(r.code, 0, args.join(' '));
    assert.match(r.out, /^cctether \S+ — .*\n\nUsage: cctether <command>/, args.join(' '));
    assert.equal(r.err, '');
  }
  for (const args of [['--version'], ['-v'], ['rotate', '--version'], ['pair', '-v']]) {
    assert.deepEqual(u.run(...args), { code: 0, out: `${VERSION}\n`, err: '' }, args.join(' '));
  }
  assert.ok(!existsSync(u.dir), 'no key was made');

  u.run('init', '--port', String(u.port));
  const { key } = u;
  const service = await u.service();
  u.run('rotate', '--help');
  u.run('stop', '-h');
  assert.ok(u.key === key, 'the key is the same');
  assert.equal(service.exitCode, null, 'the service still runs');
});

test('a word after the command that means nothing to it: the command is not run', async (t) => {
  const u = await user(t);
  u.run('init', '--port', String(u.port));
  const { key } = u;
  const service = await u.service();
  for (const args of [['rotate', 'help'], ['stop', 'help'], ['help', 'rotate']]) {
    const r = u.run(...args);
    assert.equal(r.code, 0, args.join(' '));
    assert.match(r.out, /\nUsage: cctether <command>/, args.join(' '));
  }
  assert.deepEqual(u.run('rotate', '--port', '1', 'old'), { code: 2, out: '', err: '`cctether rotate` doesn’t take "old". Nothing was done. See `cctether help`.\n' });
  assert.equal(u.run('stop', 'now').code, 2);
  assert.match(u.run('rotat', 'help').err, /^Unknown command: rotat\n/);
  assert.ok(u.key === key, 'the key is the same');
  assert.equal(service.exitCode, null, 'the service still runs');
});

test('a settings file that isn’t JSON: said without quoting it, for the key may be in what it quotes', async (t) => {
  const u = await user(t);
  u.run('init');
  const { key } = u;
  const good = readFileSync(u.config, 'utf8');
  const typos = {
    'no opening quote': (s) => s.replace('"key": "', '"key": '),
    'single quotes': (s) => s.replace(/"key": "([^"]*)"/, "\"key\": '$1'"),
    'no comma before it': (s) => s.replace('"version": 1,', '"version": 1'),
    'cut off': (s) => s.slice(0, s.indexOf('"key": "') + 20),
    'only the key': () => key,
    'the key as JSON': () => JSON.stringify(key),
  };
  for (const [name, change] of Object.entries(typos)) {
    for (const cmd of ['status', 'check', 'rotate', 'pair', 'daemon']) {
      u.edit(() => change(good));
      const r = u.run(cmd);
      const said = r.out + r.err;
      let shown = 0;
      for (let i = 4; i <= key.length; i++) if (said.includes(key.slice(0, i))) shown = i;
      assert.equal(shown, 0, `${name}, ${cmd}: characters of the key shown`);
      assert.match(r.err, /config\.json is not valid JSON.* delete it and run `cctether setup`/, `${name}, ${cmd}`);
      assert.doesNotMatch(r.err, /\n\s+at /, 'no stack trace');
      assert.equal(r.code, 2);
    }
  }
  u.edit(() => typos['no comma before it'](good));
  assert.match(u.run('status').err, /not valid JSON \(line 3, column 3\)\./, 'where it is, when Node says so');
});

test('a damaged key: every command says what to run, and rotate mends it and keeps the rest', async (t) => {
  const u = await user(t);
  u.run('init', '--port', String(u.port), '--url', 'wss://browser.example.com/cctether');
  const own = 'abcdefghijklmnopabcdefghijklmnop';
  u.edit((s) => s.replace('"extensionIds": []', `"extensionIds": ["${own}"]`).replace('"trustProxy": null', '"trustProxy": false').replace(/"key": "[^"]*"/, '"key": "tooshort"'));
  for (const args of [['status'], ['check'], ['pair'], ['setup', '--yes', '--no-service', '--no-mcp']]) {
    const r = u.run(...args);
    assert.equal(r.code, 2, args[0]);
    assert.match(r.err, /^[^\n]*Run `cctether rotate` to make a new one\.\n$/, `${args[0]}: one line`);
  }
  const r = u.run('rotate');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /The old connection code no longer works\./);
  const cfg = loadConfig(u.dir);
  assert.equal(cfg.key.length, 32);
  assert.equal(cfg.port, u.port);
  assert.equal(cfg.publicUrl, 'wss://browser.example.com/cctether');
  assert.ok(cfg.extensionIds.includes(own));
  assert.equal(cfg.trustProxySetting, false);
  u.edit((s) => s.replace(/"port": \d+/, '"port": 0'));
  assert.match(u.run('rotate').err, /"port" must be 1-65535/, 'anything else that is wrong is still said');
});

test('rotate doesn’t call the old code dead while a service it can’t reach goes on accepting it', async (t) => {
  const u = await user(t);
  u.run('init', '--port', String(u.port));
  await u.service();
  assert.match(u.run('rotate').out, /The old connection code no longer works; the browser was disconnected\./);

  const { key } = loadConfig(u.dir);
  unlinkSync(paths(u.dir, u.env).socket);
  const lost = u.run('rotate');
  assert.equal(lost.code, 0);
  assert.doesNotMatch(lost.out, /no longer works/);
  assert.match(lost.out, new RegExp(`still listens on port ${u.port} and did not confirm[\\s\\S]*OLD\\s+connection code may still work[\\s\\S]*end its process`));
  const old = makeExtension({ url: `ws://127.0.0.1:${u.port}/cctether`, key });
  t.after(() => old.stop());
  old.start();
  await old.waitFor((s) => s.conn === 'connected'); // it is true
});

test('rotate and stop name the systemd command when the background service is meant', async (t) => {
  const u = await user(t, { systemctl: 'active' });
  u.run('init', '--port', String(u.port));
  const other = '[Service]\nEnvironment="CCTETHER_HOME=/somewhere/else"\nExecStart=/x daemon\n';
  u.unit(other);
  let service = await u.service();
  assert.equal(u.run('stop').out, 'Stopped.\n', 'the unit has other settings');
  await until(() => service.exitCode !== null);

  u.unit(other.replace('/somewhere/else', u.dir));
  service = await u.service();
  assert.match(u.run('stop').out, /^Stopped\.\nThe background service will start it again in a few seconds\. To keep it stopped: systemctl --user stop cctether\n$/);
  await until(() => service.exitCode !== null);

  await u.service();
  unlinkSync(paths(u.dir, u.env).socket);
  const r = u.run('rotate');
  assert.match(r.out, /may still work until it is restarted:\n\s+systemctl --user restart cctether\n/);
  assert.match(u.run('stop').out, /^Not stopped: no service answers[^\n]*\nTo stop that: systemctl --user stop cctether\n$/, 'it still runs');
});

test('stop says so when an open session is going to start the service again', async (t) => {
  const u = await user(t);
  u.run('init', '--port', String(u.port));
  const { socket } = paths(u.dir, u.env);
  const connected = () => until(async () => (await adminRequest(socket, { cmd: 'status' }, 500))?.mcpSessions === 1);
  await u.service();
  const session = spawn(process.execPath, [CLI, 'mcp'], { env: u.env, stdio: ['pipe', 'ignore', 'inherit'] });
  try {
    await connected();
    assert.match(u.run('stop').out, /^Stopped\.\nClaude Code is open \(sessions: 1\) and will start it again in a few seconds\. To keep it stopped, close Claude Code first\.\n$/);
    await connected(); // it is true

    // Systemd's is not the only one that comes back.
    writeFileSync(join(u.home, 'bin', 'systemctl'), '#!/bin/sh\necho active\n');
    u.unit(`[Service]\nEnvironment="CCTETHER_HOME=${u.dir}"\nExecStart=/x daemon\n`);
    assert.match(u.run('stop').out, /^Stopped\.\nThe background service will start it again[^\n]*\nClaude Code is open \(sessions: 1\) and will start it again, too\. To keep it stopped, close Claude Code first\.\n$/);
  } finally {
    const gone = new Promise((r) => session.once('exit', r));
    session.stdin.end();
    await gone;
    await adminRequest(socket, { cmd: 'stop' });
  }
});

test('status doesn’t call a service "not running" that has its port and only doesn’t answer', async (t) => {
  const u = await user(t);
  u.run('init', '--port', String(u.port));
  assert.match(u.run('status').out, /Service: +not running \(it starts automatically/);
  await u.service();
  unlinkSync(paths(u.dir, u.env).socket);
  const r = u.run('status');
  assert.equal(r.code, 3);
  assert.doesNotMatch(r.out, /not running/);
  assert.match(r.out, new RegExp(`Service: +no answer, but something listens on port ${u.port}\\. Run \`cctether check\`: it says what that is and what to do\\.`));
});

test('the service on a taken port: says so in a line, with a port that is free', async (t) => {
  const u = await user(t);
  const holder = createServer(() => {});
  await new Promise((r) => holder.listen(u.port, '127.0.0.1', r));
  t.after(() => holder.close());
  u.run('init', '--port', String(u.port));
  const c = spawn(process.execPath, [CLI, 'daemon'], { env: u.env, stdio: ['ignore', 'ignore', 'pipe'] });
  let said = '';
  c.stderr.on('data', (d) => { said += d; });
  const code = await new Promise((r) => c.once('exit', r));
  assert.equal(code, 2);
  assert.doesNotMatch(said, /\n\s+at /, 'no stack trace');
  const port = Number(/used by another program, or by a cctether with other settings.*`cctether setup --port (\d+)`/.exec(said)?.[1]);
  assert.ok(port > 0 && port !== u.port, said);
  const s = createServer();
  await new Promise((r, no) => { s.once('error', no); s.listen(port, '127.0.0.1', r); });
  s.close();
});

test('the service on a port that its own copy still has: another port is not the way out', async (t) => {
  const u = await user(t);
  u.run('init', '--port', String(u.port));
  await u.service();
  unlinkSync(paths(u.dir, u.env).socket); // a session is told that no service can be started, and to run this
  const r = u.run('daemon');
  assert.equal(r.code, 2);
  assert.doesNotMatch(r.err, /another program|--port/);
  assert.match(r.err, new RegExp(`The cctether service of these settings already runs on port ${u.port}, but it doesn’t answer commands\\. Run \`cctether check\`: it says how to restart it\\.`));
  assert.match(u.run('check').out, /doesn’t answer commands[\s\S]*End its process/);
});

test('an old Node gets a message it can read', async (t) => {
  const u = await user(t);
  const preload = join(u.home, 'old.cjs');
  writeFileSync(preload, `
    Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '18.19.1' } });
    Object.defineProperty(process, 'version', { value: 'v18.19.1' });`);
  const r = spawnSync(process.execPath, ['-r', preload, CLI, 'init'], { env: u.env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.equal(r.stderr, 'cctether needs Node.js 22 or newer (this is v18.19.1). Get it at https://nodejs.org/en/download\n');
  assert.ok(!existsSync(u.dir));
  // Node 12 reads the whole file before it runs a line: nothing newer may be in it, nor an import that is read at once.
  const entry = readFileSync(CLI, 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(entry, /\?\?|\?\.|^\s*import\s[^(]|\bawait\b|[&|?]{2}=|#\w+\s*[;=(]/m);
});
