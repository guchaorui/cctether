// `cctether setup` and `cctether check` (SPEC §8.1, §8.2).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, symlinkSync, existsSync, rmSync, statSync, lstatSync, chmodSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { startGateway, makeExtension, sleep, EXT_ID } from './helpers.js';
import { sandbox, freePort, CLI, VERSION } from './sandbox.js';
import { checkAddress } from '../src/check.js';
import { runSetup, runCheck, normalizePublicUrl, shellJoin, caddySnippet, uploadsReport } from '../src/setup.js';
import { renderUnit, sdQuote, UNIT_HEADER, UnitError, unitConfigDir, npmPrefixWritable } from '../src/system.js';
import { loadConfig, paths } from '../src/config.js';
import { decodePairingCode } from '../src/pairing.js';
import { adminRequest } from '../src/control.js';
import { spawnDaemon } from '../src/shim.js';

// --- check ---------------------------------------------------------------------------------

test('check: the right key reaches the service; a wrong key is a different server', async (t) => {
  const { gw, key, url } = await startGateway();
  t.after(() => gw.close());
  assert.deepEqual(await checkAddress({ url, key, extensionId: EXT_ID }), { ok: true });
  const r = await checkAddress({ url, key: randomBytes(32), extensionId: EXT_ID });
  assert.equal(r.reason, 'wrong_server');
});

test('check: never replaces the connected browser and never counts as a failed login', async (t) => {
  const { gw, key, url } = await startGateway();
  t.after(() => gw.close());
  const ext = makeExtension({ url, key });
  ext.start();
  t.after(() => ext.stop());
  await ext.waitFor((s) => s.conn === 'connected');
  // More checks than the failure limit (5 per minute), including ones with the wrong key.
  for (let i = 0; i < 4; i++) assert.equal((await checkAddress({ url, key, extensionId: EXT_ID })).ok, true);
  for (let i = 0; i < 4; i++) assert.equal((await checkAddress({ url, key: randomBytes(32), extensionId: EXT_ID })).reason, 'wrong_server');
  assert.equal((await checkAddress({ url, key, extensionId: EXT_ID })).ok, true, 'not rate limited');
  await sleep(100);
  assert.equal(ext.status.conn, 'connected');
  assert.equal(gw.status().connected, true);
});

test('check: explains refused ports, wrong paths, proxies that can’t reach it, and strangers', async (t) => {
  const { gw, key, port } = await startGateway();
  t.after(() => gw.close());
  const extensionId = EXT_ID;

  const closed = await freePort();
  assert.equal((await checkAddress({ url: `ws://127.0.0.1:${closed}/cctether`, key, extensionId })).reason, 'refused');

  const wrongPath = await checkAddress({ url: `ws://127.0.0.1:${port}/elsewhere`, key, extensionId });
  assert.deepEqual([wrongPath.reason, wrongPath.status], ['http', 404]);

  assert.equal((await checkAddress({ url: `ws://127.0.0.1:${port}/cctether`, key, extensionId: 'a'.repeat(32) })).reason, 'origin_rejected');

  const proxy = createServer((_req, res) => { res.writeHead(502); res.end(); });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const bad = await checkAddress({ url: `ws://127.0.0.1:${proxy.address().port}/cctether`, key, extensionId });
  assert.deepEqual([bad.reason, bad.status], ['http', 502]);

  const other = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  other.on('connection', (ws) => ws.on('message', () => ws.send('{"hello":"world"}')));
  await new Promise((r) => other.on('listening', r));
  t.after(() => other.close());
  assert.equal((await checkAddress({ url: `ws://127.0.0.1:${other.address().port}/cctether`, key, extensionId })).reason, 'not_cctether');

  const silent = createNetServer(() => {}); // accepts, never answers
  await new Promise((r) => silent.listen(0, '127.0.0.1', r));
  t.after(() => silent.close());
  const slow = await checkAddress({ url: `ws://127.0.0.1:${silent.address().port}/cctether`, key, extensionId, timeoutMs: 300 });
  assert.equal(slow.reason, 'timeout');

  assert.equal((await checkAddress({ url: 'wss://cctether-test.invalid/cctether', key, extensionId })).reason, 'dns');
});

// --- small helpers -------------------------------------------------------------------------

test('setup: public addresses are tidied up', () => {
  assert.deepEqual(normalizePublicUrl('browser.example.com'), { url: 'wss://browser.example.com/cctether', path: '/cctether', addedPath: true });
  assert.deepEqual(normalizePublicUrl('https://browser.example.com/'), { url: 'wss://browser.example.com/cctether', path: '/cctether', addedPath: true });
  assert.deepEqual(normalizePublicUrl(' wss://b.example.com:8443/cctether '), { url: 'wss://b.example.com:8443/cctether', path: '/cctether', addedPath: false });
  assert.equal(normalizePublicUrl('wss://b.example.com/tether').path, '/tether');
  assert.deepEqual(normalizePublicUrl('wss://b.example.com/cctether/'), { url: 'wss://b.example.com/cctether', path: '/cctether', addedPath: false });
  assert.equal(normalizePublicUrl('ws://b.example.com/cctether'), null);
  assert.equal(normalizePublicUrl('http://b.example.com'), null);
  assert.equal(normalizePublicUrl(''), null);
});

test('setup: the systemd unit quotes paths and can drop the sandbox', () => {
  // $ is only special on Exec lines; % everywhere; control characters are refused
  assert.equal(sdQuote('/a b/100%/$HOME"x', { exec: true }), '"/a b/100%%/$$HOME\\"x"');
  assert.equal(sdQuote('/a/$x%'), '"/a/$x%%"');
  assert.throws(() => sdQuote('/a\nExecStartPre=/bin/evil'), UnitError);
  const unit = renderUnit({ nodePath: '/opt/node 22/bin/node', cliPath: '/x/cli.js', configDir: '/h/.config/cctether', socketPath: '/h/.config/cctether/control.sock' });
  assert.ok(unit.startsWith(UNIT_HEADER));
  assert.match(unit, /^ExecStart="\/opt\/node 22\/bin\/node" "\/x\/cli.js" daemon --takeover$/m);
  assert.match(unit, /^ReadWritePaths="\/h\/.config\/cctether"$/m);
  assert.match(unit, /^ProtectSystem=strict$/m);
  assert.match(unit, /^Environment="CCTETHER_HOME=\/h\/.config\/cctether"$/m, 'always explicit');
  assert.equal(unitConfigDir(unit), '/h/.config/cctether');
  const odd = renderUnit({ nodePath: '/n', cliPath: '/c', configDir: '/h/a "b" $5%', socketPath: '/h/a "b" $5%/control.sock' });
  assert.equal(unitConfigDir(odd), '/h/a "b" $5%');
  const custom = renderUnit({ nodePath: '/n', cliPath: '/c', configDir: '/very/long', socketPath: '/run/user/1/cctether-abc.sock', sandbox: false });
  assert.doesNotMatch(custom, /ProtectSystem|ReadWritePaths/);
  const sock = renderUnit({ nodePath: '/n', cliPath: '/c', configDir: '/very/long', socketPath: '/run/user/1/cctether-abc.sock' });
  assert.match(sock, /^ReadWritePaths="\/very\/long" "\/run\/user\/1"$/m);
  assert.match(caddySnippet('b.example.com', '/tether', 27182), /@tether path \/tether\n\s+handle @tether \{\n\s+rewrite \* \/cctether\n/);
  assert.doesNotMatch(caddySnippet('b.example.com', '/cctether', 27182), /rewrite/);
  assert.equal(shellJoin(['/a/node', '/b c/cli.js', 'mcp']), "/a/node '/b c/cli.js' mcp");
});

// --- the whole flow, with systemctl / loginctl / claude / npm faked (sandbox.js) --------------

test('setup over HTTPS: asks, writes the service, adds to Claude Code, checks, prints the code', async (t) => {
  const sb = await sandbox(t);
  const r = await sb.setup({}, ['3', 'cctether-test.invalid', '', '']);
  assert.equal(r.code, 0, r.out);
  // Questions: mode, address, background service, the CLAUDE.md note (defaults: yes); nothing else
  assert.equal(r.prompts.length, 4, r.prompts.join('\n'));
  assert.match(r.prompts[3], /use cctether by itself whenever a task needs a browser/);
  assert.match(readFileSync(join(sb.env.CLAUDE_CONFIG_DIR, 'CLAUDE.md'), 'utf8'), /^<!-- cctether:start .*-->\n## Browser \(cctether\)\n[\s\S]*mcp__cctether__\*[\s\S]*<!-- cctether:end -->\n$/);

  const cfg = loadConfig(sb.dir);
  assert.equal(cfg.publicUrl, 'wss://cctether-test.invalid/cctether');
  assert.equal(cfg.port, sb.port);

  const unit = readFileSync(sb.unitPath, 'utf8');
  assert.match(unit, new RegExp(`ExecStart=".*node.*" "${CLI.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}" daemon --takeover`));
  assert.match(unit, /Environment="CCTETHER_HOME=/);
  assert.ok(sb.calls.includes('systemctl --user enable cctether'));
  assert.ok(sb.calls.includes('systemctl --user start cctether'));

  const reg = sb.readClaude().mcpServers.cctether;
  assert.equal(reg.command, join(sb.root, 'global', 'bin', 'cctether'));
  assert.deepEqual(reg.args, ['mcp']);
  assert.equal(reg.env.CCTETHER_HOME, sb.dir);

  assert.match(r.out, /ws:\/\/127\.0\.0\.1:\d+\/cctether answers, and it’s this computer’s cctether/);
  assert.match(r.out, /wss:\/\/cctether-test\.invalid\/cctether: can’t find the address cctether-test\.invalid/);
  assert.match(r.out, /sudo loginctl enable-linger/);
  assert.match(r.out, /cctether-test\.invalid \{/, 'Caddy example');

  const codeLine = r.lines.find((l) => l.startsWith('cctether1:'));
  const decoded = decodePairingCode(codeLine);
  assert.equal(decoded.url, cfg.publicUrl);
  assert.ok(decoded.key.equals(cfg.key));
  // The key appears nowhere except inside the code
  assert.equal(r.out.split(cfg.key.toString('base64url')).length, 1);
});

test('setup again: keeps the key, the service and the registration; nothing to ask with --yes', async (t) => {
  const sb = await sandbox(t, { linger: true });
  const first = await sb.setup({ yes: true, mode: 'ssh' });
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /starts when the computer boots/);
  const key = loadConfig(sb.dir).key;
  const unitBefore = readFileSync(sb.unitPath, 'utf8');
  sb.calls.length = 0;

  const again = await sb.setup({ yes: true });
  assert.equal(again.code, 0, again.out);
  assert.ok(loadConfig(sb.dir).key.equals(key), 'same key');
  assert.equal(readFileSync(sb.unitPath, 'utf8'), unitBefore);
  assert.match(again.out, /→ Through an SSH tunnel/, 'remembers the SSH choice (a service is installed, no public address)');
  assert.match(again.out, /Already added to Claude Code/);
  assert.ok(!sb.calls.some((c) => c.startsWith('claude mcp add')), sb.calls.join('\n'));
  assert.ok(!sb.calls.some((c) => / (start|restart) cctether$/.test(c)), 'running service of this version is left alone');
});

test('setup keeps a hand-written service unit unless told otherwise; replaces a different Claude Code entry when asked', async (t) => {
  const sb = await sandbox(t);
  mkdirSync(join(sb.env.XDG_CONFIG_HOME, 'systemd', 'user'), { recursive: true });
  const mine = '[Service]\nExecStart=/somewhere/else daemon\n';
  writeFileSync(sb.unitPath, mine);
  writeFileSync(sb.claudeJson, JSON.stringify({ mcpServers: { cctether: { type: 'stdio', command: 'npx', args: ['cctether', 'mcp'], env: {} } } }));

  // mode 2 (ssh), replace Claude entry? (default yes), CLAUDE.md note? (no)
  const r = await sb.setup({ service: false }, ['2', '', 'n']);
  assert.equal(r.code, 0, r.out);
  assert.equal(readFileSync(sb.unitPath, 'utf8'), mine, '--no-service leaves it alone');
  assert.match(r.prompts.at(-2), /Replace it with/);
  assert.match(r.out, /No note added/);
  assert.equal(sb.readClaude().mcpServers.cctether.command, join(sb.root, 'global', 'bin', 'cctether'));

  const r2 = await sb.setup({ yes: true });
  assert.equal(readFileSync(sb.unitPath, 'utf8'), mine, 'hand-written unit kept by default');
  assert.match(r2.out, /Kept your own/);

  // Setup's own, but for other settings: which, is said if that can be told.
  for (const [dir, question] of [['/else', /settings in \/else\. Replace it with one for /], ['%t/x', /already exists and is different from what setup would write\. Replace it\?/]]) {
    writeFileSync(sb.unitPath, `${UNIT_HEADER}\n[Service]\nEnvironment=CCTETHER_HOME=${dir}\nExecStart=/n /c daemon\n`);
    const asked = await sb.setup({ mode: 'ssh', mcp: false }, ['', 'n']);
    const prompt = asked.prompts.find((p) => p.includes(sb.unitPath));
    assert.match(prompt ?? '', question, asked.prompts.join('\n'));
    assert.ok(!prompt.includes('\0'));
  }
});

test('setup retries without the sandbox when systemd can’t set it up (status 226)', async (t) => {
  const sb = await sandbox(t, { failSandbox: true });
  const r = await sb.setup({ yes: true, mode: 'ssh' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Background service installed and running/);
  const unit = readFileSync(sb.unitPath, 'utf8');
  assert.doesNotMatch(unit, /ProtectSystem/);
  assert.match(unit, /NoNewPrivileges=yes/);

  // Again: the service that runs is not stopped for another try. One that has to start gets one.
  const starts = () => sb.calls.splice(0).filter((c) => / (start|restart) cctether$/.test(c)).length;
  starts();
  const again = await sb.setup({ yes: true });
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /Background service installed and running/);
  assert.equal(starts(), 0);
  assert.equal(readFileSync(sb.unitPath, 'utf8'), unit);
  await adminRequest(sb.P.socket, { cmd: 'stop' });
  assert.equal((await sb.setup({ yes: true })).code, 0);
  assert.equal(starts(), 2);
  assert.equal(readFileSync(sb.unitPath, 'utf8'), unit);
});

test('setup without systemd or claude: explains instead, and still works', async (t) => {
  const sb = await sandbox(t, { claude: false, systemd: false });
  const r = await sb.setup({ yes: true, mode: 'local' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /systemd isn’t available/);
  assert.match(r.out, /isn’t on this computer’s PATH/);
  assert.match(r.out, /"CCTETHER_HOME"/, 'MCP client JSON carries the custom config folder');
  assert.match(r.out, /answers, and it’s this computer’s cctether/);
  assert.ok(!existsSync(sb.unitPath));
});

test('setup switches from HTTPS back to local, and refuses bad input', async (t) => {
  const sb = await sandbox(t, { systemd: false });
  await sb.setup({ yes: true, mode: 'https', url: 'wss://cctether-test.invalid/cctether' });
  assert.equal(loadConfig(sb.dir).publicUrl, 'wss://cctether-test.invalid/cctether');
  await sb.setup({ yes: true, mode: 'local' });
  assert.equal(loadConfig(sb.dir).publicUrl, null);

  const bad = await sb.setup({ yes: true, mode: 'https', url: 'ws://cctether-test.invalid' });
  assert.equal(bad.code, 2);
  // Interactive: a wrong menu answer and a wrong address are asked again
  // Answers that make no sense, forever (not a person at the keyboard): setup gives up instead of spinning
  const spin = await sb.setup({}, Array(50).fill('banana'));
  assert.equal(spin.code, 2);
  assert.match(spin.out, /too many answers/);
  const r = await sb.setup({}, ['7', '3', 'http://nope', 'wss://cctether-test.invalid/x', 'n']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Type 1, 2 or 3/);
  assert.match(r.out, /must start with wss:\/\//);
  assert.match(r.out, /rewrite \/x to \/cctether/);
});

test('setup needs a terminal or --yes; refuses Windows; speaks Chinese when asked', async (t) => {
  const sb = await sandbox(t, { systemd: false });
  const lines = [];
  const base = { dir: sb.dir, version: VERSION, cliPath: CLI, env: sb.env, write: (l) => lines.push(l), ask: async () => '' };
  assert.equal(await runSetup({ ...base, opts: {}, interactive: false, platform: 'linux' }), 2);
  assert.match(lines.pop(), /pass --yes/);
  assert.equal(await runSetup({ ...base, opts: { yes: true }, interactive: false, platform: 'win32' }), 1);
  assert.match(lines.pop(), /WSL/);

  const zh = await sb.setup({ yes: true, mode: 'local', lang: 'zh' });
  assert.equal(zh.code, 0);
  assert.match(zh.out, /cctether 安装向导/);
  assert.match(zh.out, /有回应，是这台电脑上的 cctether/);
  assert.match(zh.out, /在 Chrome 里装上 cctether 插件：https:\/\/chromewebstore\.google\.com\/detail\/cctether\/mbkadoolgknacadjkfjjajldmllbkdib/);
});

test('setup from npx installs cctether first (or explains why it can’t)', async (t) => {
  const sb = await sandbox(t, { systemd: false, claude: false });
  // A fake global npm prefix the fake `npm install -g` fills with a copy that points at this tree
  const prefix = join(sb.root, 'npm-global');
  mkdirSync(join(prefix, 'lib', 'node_modules'), { recursive: true });
  const npx = { kind: 'npx', cliPath: '/home/u/.npm/_npx/123/node_modules/cctether/bin/cctether.js' };
  // Real npx puts its temporary copy first on PATH; it must not count as "installed".
  const npxPkg = join(sb.root, 'npmcache', '_npx', 'abc', 'node_modules', 'cctether');
  const npxBin = join(sb.root, 'npmcache', '_npx', 'abc', 'node_modules', '.bin');
  mkdirSync(join(npxPkg, 'bin'), { recursive: true });
  mkdirSync(npxBin, { recursive: true });
  writeFileSync(join(npxPkg, 'package.json'), JSON.stringify({ name: 'cctether', version: VERSION }));
  writeFileSync(join(npxPkg, 'bin', 'cctether.js'), '', { mode: 0o755 });
  symlinkSync(join(npxPkg, 'bin', 'cctether.js'), join(npxBin, 'cctether'));
  const env = { ...sb.env, PATH: `${npxBin}:${sb.env.PATH}` };
  const calls = [];
  const runFn = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'npm' && args[0] === 'prefix') return { status: 0, stdout: prefix + '\n', stderr: '' };
    if (cmd === 'npm' && args[0] === 'install') {
      const pkg = join(prefix, 'lib', 'node_modules', 'cctether');
      mkdirSync(join(pkg, 'bin'), { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'cctether', version: VERSION }));
      writeFileSync(join(pkg, 'bin', 'cctether.js'), `import ${JSON.stringify(CLI)};\n`);
      mkdirSync(join(prefix, 'bin'), { recursive: true });
      symlinkSync(join(pkg, 'bin', 'cctether.js'), join(prefix, 'bin', 'cctether'));
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: '' };
  };
  const lines = [];
  const code = await runSetup({
    dir: sb.dir, version: VERSION, cliPath: npx.cliPath, self: npx, opts: { yes: true, mode: 'local', port: sb.port }, env,
    platform: 'linux', runFn, write: (l) => lines.push(l), interactive: false, ask: async () => '',
    // the copy above just imports this tree's CLI; start the daemon from the tree itself
    startDaemon: (P, _cli, e) => spawnDaemon(P, CLI, e),
  });
  const out = lines.join('\n');
  assert.equal(code, 0, out);
  assert.ok(calls.includes(`npm install -g cctether@${VERSION}`), calls.join('\n'));
  assert.doesNotMatch(out, /_npx/, 'nothing points into the npx cache');
  assert.match(out, new RegExp(`Installed cctether ${VERSION.replace(/\./g, '\\.')}`));
  assert.match(out, /isn’t on your PATH/);
  assert.match(out, new RegExp(`claude mcp add -s user cctether -e CCTETHER_HOME=\\S+ -- ${join(prefix, 'bin', 'cctether').replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} mcp`));

  // With a node next to it (nvm, for example) both are named, and it isn't installed again.
  symlinkSync(process.execPath, join(prefix, 'bin', 'node'));
  calls.length = 0;
  const lines1 = [];
  assert.equal(await runSetup({
    dir: sb.dir, version: VERSION, cliPath: npx.cliPath, self: npx, opts: { yes: true, mode: 'local' }, env,
    platform: 'linux', runFn, write: (l) => lines1.push(l), interactive: false, ask: async () => '',
  }), 0);
  assert.ok(lines1.join('\n').includes(` -- ${join(prefix, 'bin', 'node')} ${join(prefix, 'bin', 'cctether')} mcp\n`));
  assert.ok(!calls.some((c) => c.startsWith('npm install')));

  // Declining the install stops setup before anything else happens (an empty npm folder this time)
  const emptyPrefix = join(sb.root, 'npm-empty');
  mkdirSync(emptyPrefix);
  const runEmpty = (cmd, args) => (cmd === 'npm' && args[0] === 'prefix' ? { status: 0, stdout: emptyPrefix + '\n', stderr: '' } : runFn(cmd, args));
  const lines2 = [];
  const declined = await runSetup({
    dir: join(sb.root, 'other'), version: VERSION, cliPath: npx.cliPath, self: npx, opts: {}, env: { ...env, CCTETHER_HOME: join(sb.root, 'other') },
    platform: 'linux', runFn: runEmpty, write: (l) => lines2.push(l), interactive: true, ask: async () => 'n',
  });
  assert.equal(declined, 1);
  assert.match(lines2.join('\n'), /npm install -g cctether/);
  assert.ok(!existsSync(join(sb.root, 'other', 'config.json')));

  // --no-install from npx: explain and stop, without running npm
  calls.length = 0;
  const lines3 = [];
  const noInstall = await runSetup({
    dir: join(sb.root, 'other'), version: VERSION, cliPath: npx.cliPath, self: npx, opts: { yes: true, install: false, mode: 'local' },
    env: { ...env, CCTETHER_HOME: join(sb.root, 'other') }, platform: 'linux', runFn, write: (l) => lines3.push(l), interactive: false, ask: async () => '',
  });
  assert.equal(noInstall, 1);
  assert.match(lines3.join('\n'), /--no-install/);
  assert.ok(!calls.some((c) => c.startsWith('npm install')));
  assert.ok(!existsSync(join(sb.root, 'other', 'config.json')));
});

test('setup with --yes never replaces a different Claude Code entry, and checks flags before changing anything', async (t) => {
  const sb = await sandbox(t, { systemd: false });
  const wrapper = join(sb.root, 'wrapper');
  writeFileSync(wrapper, '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(sb.claudeJson, JSON.stringify({ mcpServers: { cctether: { type: 'stdio', command: wrapper, args: ['mcp'], env: { HTTPS_PROXY: 'x' } } } }));
  const r = await sb.setup({ yes: true, mode: 'local' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Kept it: --yes doesn’t replace it/);
  assert.equal(sb.readClaude().mcpServers.cctether.command, wrapper);

  const sb2 = await sandbox(t, { systemd: false });
  const bad = await sb2.setup({ yes: true, mode: 'https' });
  assert.equal(bad.code, 2);
  assert.match(bad.out, /give the address with --url/);
  assert.ok(!existsSync(join(sb2.dir, 'config.json')), 'no key made for a run that was going to fail');
  const bad2 = await sb2.setup({ yes: true, mode: 'https', url: 'ftp://x' });
  assert.equal(bad2.code, 2);
  assert.ok(!existsSync(join(sb2.dir, 'config.json')));
});

test('setup reports failure: exit code 1 and a different closing line when the service won’t start', async (t) => {
  const sb = await sandbox(t, { failStart: true });
  const r = await sb.setup({ yes: true, mode: 'ssh' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /The background service didn’t start: Job for cctether.service failed/);
  assert.match(r.out, /Something above needs fixing/);
  assert.doesNotMatch(r.out, /This computer is ready/);
});

test('setup only prints the connection code on a terminal', async (t) => {
  const sb = await sandbox(t, { systemd: false });
  const r = await sb.setup({ yes: true, mode: 'local' }, [], { showCode: false });
  assert.equal(r.code, 0, r.out);
  assert.ok(!r.lines.some((l) => l.includes('cctether1:')), r.out);
  assert.match(r.out, /run `cctether pair` in a terminal/);
});

test('setup hands a service Claude Code started over to systemd', async (t) => {
  const sb = await sandbox(t, { linger: true });
  await sb.setup({ yes: true, mode: 'ssh', service: false });
  const before = await adminRequest(sb.P.socket, { cmd: 'status' });
  assert.ok(before?.ok, 'a copy started outside systemd is running');
  const r = await sb.setup({ yes: true, mode: 'ssh' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Background service installed and running/);
  const after = await adminRequest(sb.P.socket, { cmd: 'status' });
  assert.equal(after.pid, sb.mainPid, 'the service answering is the one systemd started');
  assert.notEqual(after.pid, before.pid);
});

test('setup won’t silently take over a service unit written for another settings folder', async (t) => {
  const sb = await sandbox(t);
  mkdirSync(join(sb.env.XDG_CONFIG_HOME, 'systemd', 'user'), { recursive: true });
  const other = renderUnit({ nodePath: '/n', cliPath: '/c', configDir: '/somewhere/else', socketPath: '/somewhere/else/control.sock' });
  writeFileSync(sb.unitPath, other);
  const r = await sb.setup({ yes: true, mode: 'ssh' });
  assert.equal(r.code, 0, r.out);
  assert.equal(readFileSync(sb.unitPath, 'utf8'), other);
  assert.match(r.out, /Kept your own/);
  assert.ok(!sb.calls.some((c) => / (start|restart) cctether$/.test(c)), 'the other service isn’t touched');
});

test('cctether check on its own: reports the service, the addresses and the browser', async (t) => {
  const sb = await sandbox(t, { systemd: false });
  const lines = [];
  assert.equal(await runCheck({ dir: sb.dir, cliPath: CLI, version: VERSION, write: (l) => lines.push(l), env: sb.env }), 3, 'not set up');
  await sb.setup({ yes: true, mode: 'https', url: 'wss://cctether-test.invalid/cctether' });
  lines.length = 0;
  assert.equal(await runCheck({ dir: sb.dir, cliPath: CLI, version: VERSION, write: (l) => lines.push(l), env: sb.env }), 1);
  const out = lines.join('\n');
  assert.match(out, /service is running/);
  assert.match(out, /answers, and it’s this computer’s cctether/);
  assert.match(out, /can’t find the address/);
  assert.match(out, /No browser is connected/);

  // A stale service version is pointed out
  lines.length = 0;
  await runCheck({ dir: sb.dir, cliPath: CLI, version: '99.0.0', write: (l) => lines.push(l), env: sb.env });
  assert.match(lines.join('\n'), /The running service is version .*, but this is 99\.0\.0/);

  await adminRequest(sb.P.socket, { cmd: 'stop' });
  await sleep(300);
  lines.length = 0;
  assert.equal(await runCheck({ dir: sb.dir, cliPath: CLI, version: VERSION, write: (l) => lines.push(l), env: sb.env }), 3);
  assert.match(lines.join('\n'), /isn’t running/);
});

test('cli: setup flags are parsed and checked', async () => {
  const { spawnSync } = await import('node:child_process');
  const home = mkdtempSync(join(tmpdir(), 'cct-cli-'));
  const env = { ...process.env, CCTETHER_HOME: home };
  delete env.CLAUDECODE;
  const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(run('setup', '--mode', 'tunnel').stderr, /--mode must be local, ssh or https/);
  assert.match(run('setup', '--lang', 'fr').stderr, /--lang must be en or zh/);
  const r = run('setup'); // stdin is not a terminal
  assert.equal(r.status, 2);
  assert.match(r.stdout, /pass --yes/);
  assert.match(run('help').stdout, /setup .*start here/);
  assert.match(run('setup', '--takeover').stderr, /--takeover only goes with `cctether daemon`/);
  // Inside Claude Code (CLAUDECODE=1), pair won't print the code: it would land in the conversation.
  const inClaude = spawnSync(process.execPath, [CLI, 'pair'], { encoding: 'utf8', env: { ...env, CLAUDECODE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(inClaude.status, 2);
  assert.equal(inClaude.stdout, '');
  assert.match(inClaude.stderr, /doesn’t print it inside Claude Code/);
  assert.match(run('pair').stdout, /^cctether1:/, 'in a terminal of your own it does');
  rmSync(home, { recursive: true, force: true });
});

test('setup can tell Claude (in its CLAUDE.md) to use cctether by itself; keeps the rest of the file', async (t) => {
  const sb = await sandbox(t, { systemd: false });
  const md = join(sb.env.CLAUDE_CONFIG_DIR, 'CLAUDE.md');
  const mine = '# My rules\n\n- Be brief.\n';
  writeFileSync(md, mine, { mode: 0o600 });

  // --yes alone doesn't touch it, but says how
  const quiet = await sb.setup({ yes: true, mode: 'local' });
  assert.match(quiet.out, /run setup again with --claude-md/);
  assert.equal(readFileSync(md, 'utf8'), mine);

  const add = await sb.setup({ yes: true, mode: 'local', claudeMd: true });
  assert.match(add.out, /Added a note to/);
  const text = readFileSync(md, 'utf8');
  assert.ok(text.startsWith(mine + '\n<!-- cctether:start'), text);
  assert.equal(statSync(md).mode & 0o777, 0o600, 'file mode kept');

  // Again: nothing changes; in Chinese the note is refreshed in place, not added twice
  assert.match((await sb.setup({ yes: true, mode: 'local' })).out, /already tells Claude/);
  const zh = await sb.setup({ yes: true, mode: 'local', lang: 'zh' });
  assert.match(zh.out, /更新了/);
  const after = readFileSync(md, 'utf8');
  assert.equal(after.split('cctether:start').length, 2, 'one note only');
  assert.match(after, /## 浏览器（cctether）/);
  assert.ok(after.startsWith(mine));

  // --no-claude-md: not even a hint
  const no = await sb.setup({ yes: true, mode: 'local', claudeMd: false });
  assert.doesNotMatch(no.out, /CLAUDE\.md|--claude-md/);
});

test('the CLAUDE.md note never damages the rest of the file', async (t) => {
  const { upsertClaudeMdNote, findClaudeMdNote } = await import('../src/system.js');
  const dir = mkdtempSync(join(tmpdir(), 'cct-md-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const md = join(dir, 'CLAUDE.md');
  const body = '## Browser\nUse cctether.';
  const note = (c) => upsertClaudeMdNote(md, body, 'test', c);

  // A leftover start line (the user deleted the rest): left alone, not matched across user text
  writeFileSync(md, '# Mine\n<!-- cctether:start old -->\n## My later notes\n- important A\n');
  assert.equal(note(), 'ambiguous');
  assert.equal(readFileSync(md, 'utf8'), '# Mine\n<!-- cctether:start old -->\n## My later notes\n- important A\n');

  // Markers that aren't whole lines don't count; "$&" in the file is kept literally
  writeFileSync(md, '# Mine $& `<!-- cctether:start x -->` and `<!-- cctether:end -->`\n');
  assert.equal(note(), 'added');
  assert.ok(readFileSync(md, 'utf8').startsWith('# Mine $& `<!-- cctether:start x -->` and `<!-- cctether:end -->`\n\n<!-- cctether:start test -->\n'));
  assert.equal(note(), 'same');

  // An emptied note means "no thanks": kept empty unless forced
  writeFileSync(md, '# Mine\n\n<!-- cctether:start test -->\n<!-- cctether:end -->\n\n# After\n');
  assert.equal(findClaudeMdNote(readFileSync(md, 'utf8')).state, 'empty');
  assert.equal(note(), 'optedOut');
  assert.equal(note({ force: true }), 'updated');
  assert.match(readFileSync(md, 'utf8'), /^# Mine\n\n<!-- cctether:start test -->\n## Browser\nUse cctether\.\n<!-- cctether:end -->\n\n# After\n$/);

  // CRLF stays CRLF, and the note is found again (not added twice)
  writeFileSync(md, '# Mine\r\n- a\r\n');
  assert.equal(note(), 'added');
  assert.equal(note(), 'same');
  const crlf = readFileSync(md, 'utf8');
  assert.equal(crlf.split('cctether:start').length, 2);
  assert.ok(!/[^\r]\n/.test(crlf), 'every line ends with CRLF');

  // A symlink stays a symlink; the real file gets the note
  const real = join(dir, 'dotfiles-CLAUDE.md');
  writeFileSync(real, '# Dotfiles\n');
  const link = join(dir, 'link.md');
  symlinkSync(real, link);
  assert.equal(upsertClaudeMdNote(link, body, 'test'), 'added');
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.match(readFileSync(real, 'utf8'), /cctether:start/);

  // Read-only: refused, not replaced; not UTF-8: refused
  const ro = join(dir, 'ro.md');
  writeFileSync(ro, '# Read only\n', { mode: 0o444 });
  if (process.getuid?.() !== 0) assert.throws(() => upsertClaudeMdNote(ro, body, 'test'), /EACCES|EPERM/);
  assert.equal(readFileSync(ro, 'utf8'), '# Read only\n');
  const bin = join(dir, 'bin.md');
  writeFileSync(bin, Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]));
  assert.throws(() => upsertClaudeMdNote(bin, body, 'test'));
  assert.deepEqual([...readFileSync(bin)], [0x23, 0x20, 0xff, 0xfe, 0x0a]);
});

test('setup skips the CLAUDE.md note when Claude Code isn’t set up, and prints commands once', async (t) => {
  const sb = await sandbox(t, { systemd: false });
  const r = await sb.setup({ yes: true, mode: 'local', mcp: false, claudeMd: true });
  assert.equal(r.code, 0, r.out);
  assert.ok(!existsSync(join(sb.env.CLAUDE_CONFIG_DIR, 'CLAUDE.md')), 'no note about tools that aren’t registered');
  assert.equal(r.out.split('claude mcp add').length, 2, r.out);
  assert.match(r.out, /To add it later:\n\s+claude mcp add -s user cctether -e CCTETHER_HOME=\S+ -- \S+ mcp\n/);
});

test('npm’s global folder: missing folders count as the nearest one that exists; broken paths don’t', (t) => {
  if (process.getuid?.() === 0) return t.skip('root can write anywhere');
  const root = mkdtempSync(join(tmpdir(), 'cct-npmpfx-'));
  t.after(() => { chmodSync(join(root, 'ro'), 0o755); rmSync(root, { recursive: true, force: true }); });
  // `npm config set prefix ~/.local` on a new account: ~/.local doesn't exist yet, npm makes it.
  mkdirSync(join(root, 'home'));
  assert.equal(npmPrefixWritable(join(root, 'home', '.local')), true);
  mkdirSync(join(root, 'home', '.local', 'lib', 'node_modules'), { recursive: true });
  assert.equal(npmPrefixWritable(join(root, 'home', '.local')), true);
  // A read-only prefix (like /usr for a user), or only its bin folder read-only.
  mkdirSync(join(root, 'ro', 'lib', 'node_modules'), { recursive: true });
  chmodSync(join(root, 'ro'), 0o555);
  assert.equal(npmPrefixWritable(join(root, 'ro')), false, 'bin would be made in a read-only folder');
  chmodSync(join(root, 'ro'), 0o755);
  mkdirSync(join(root, 'ro', 'bin'));
  chmodSync(join(root, 'ro', 'bin'), 0o555);
  assert.equal(npmPrefixWritable(join(root, 'ro')), false, 'bin is read-only');
  chmodSync(join(root, 'ro', 'bin'), 0o755);
  assert.equal(npmPrefixWritable(join(root, 'ro')), true);
  // A file where a folder should be, or a dangling link: no.
  writeFileSync(join(root, 'file'), '');
  assert.equal(npmPrefixWritable(join(root, 'file', 'prefix')), false);
  symlinkSync(join(root, 'nowhere'), join(root, 'dangling'));
  assert.equal(npmPrefixWritable(join(root, 'dangling')), false);
});

test('setup from npx doesn’t ask to install when it can’t, and says how to fix it', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root can write anywhere');
  const sb = await sandbox(t, { systemd: false, claude: false });
  const prefix = join(sb.root, 'npm-ro');
  mkdirSync(join(prefix, 'lib', 'node_modules'), { recursive: true });
  chmodSync(join(prefix, 'lib', 'node_modules'), 0o555);
  const npx = { kind: 'npx', cliPath: '/home/u/.npm/_npx/123/node_modules/cctether/bin/cctether.js' };
  const calls = [];
  const runFn = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    return cmd === 'npm' && args[0] === 'prefix' ? { status: 0, stdout: prefix + '\n', stderr: '' } : { status: 1, stdout: '', stderr: '' };
  };
  const lines = [];
  const code = await runSetup({
    dir: sb.dir, version: VERSION, cliPath: npx.cliPath, self: npx, opts: {}, env: sb.env,
    platform: 'linux', runFn, write: (l) => lines.push(l), interactive: true,
    ask: async (q) => assert.fail(`asked: ${q}`),
  });
  const out = lines.join('\n');
  assert.equal(code, 1, out);
  assert.match(out, /can’t write to npm’s global folder/);
  assert.match(out, /npm config set prefix ~\/\.local/);
  assert.ok(!calls.some((c) => c.startsWith('npm install')), calls.join('\n'));
  assert.ok(!existsSync(join(sb.dir, 'config.json')));
  chmodSync(join(prefix, 'lib', 'node_modules'), 0o755);
});

test('setup and check point out a group-writable folder above the uploads folder; setup fixes it only when told to', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root');
  if (process.platform !== 'linux') return t.skip('the fix is offered on Linux only (it opens each level through /proc/self/fd)');
  const sb = await sandbox(t, { systemd: false, claude: false });
  const first = await sb.setup({ yes: true, mode: 'local' });
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, new RegExp(`✓ upload_file and save_as can use their folders in ${sb.dir}: uploads, saved\\n`));
  const mode = (p) => statSync(p).mode & 0o7777;
  // Like ~/.config on Debian and Ubuntu: the folders above, writable by the group.
  chmodSync(sb.root, 0o770);
  chmodSync(sb.dir, 0o770);

  // --yes: says so and prints the command, changes nothing; not a failure.
  const y = await sb.setup({ yes: true, mode: 'local' });
  assert.equal(y.code, 0, y.out);
  assert.match(y.out, new RegExp(`upload_file and save_as are off: others can change ${sb.root} too, so files there could be swapped\\.`));
  assert.equal((y.out.match(/are off|is off/g) ?? []).length, 1, 'one folder above keeps both from working: told once');
  assert.match(y.out, /umask 002/);
  assert.match(y.out, new RegExp(`To fix it, run:\\n\\s+chmod go-w -- ${sb.root}`));
  assert.equal(mode(sb.root), 0o770);

  // check: the same, without asking; the exit code is about the address only.
  const lines = [];
  assert.equal(await runCheck({ dir: sb.dir, cliPath: CLI, version: VERSION, write: (l) => lines.push(l), env: sb.env }), 0);
  assert.match(lines.join('\n'), new RegExp(`To fix it, run:\\n\\s+chmod go-w -- ${sb.root}`));
  assert.equal(mode(sb.root), 0o770);

  // At a terminal, declined: left as it is.
  const n = await sb.setup({ mode: 'local' }, ['n']);
  assert.equal(n.code, 0, n.out);
  assert.match(n.prompts.at(-1), new RegExp(`Make it writable only by you\\? This runs: chmod go-w -- ${sb.root}`));
  assert.match(n.out, new RegExp(`Left as it is\\. To fix it later, run:\\n\\s+chmod go-w -- ${sb.root}`));
  assert.equal(mode(sb.root), 0o770);

  // Accepted: one folder at a time, as the service names them (from the root down), asking again.
  const a = await sb.setup({ mode: 'local' }, ['y', 'y']);
  assert.equal(a.code, 0, a.out);
  assert.equal(a.prompts.length, 2);
  assert.match(a.prompts[1], new RegExp(`chmod go-w -- ${sb.dir}`));
  assert.equal(mode(sb.root), 0o750);
  assert.equal(mode(sb.dir), 0o750);
  assert.match(a.out, new RegExp(`Done\\. upload_file and save_as can now use their folders in ${sb.dir}: uploads, saved\\n`));
  assert.equal((a.out.match(/umask 002/g) ?? []).length, 1, 'the explanation once');
});

test('the uploads report: what it offers, and what it never touches', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root');
  if (process.platform !== 'linux') return t.skip('the fix is offered on Linux only');
  const { createText } = await import('../src/text.js');
  const { createStyle } = await import('../src/setup.js');
  const style = createStyle(false);
  const tx = createText('en', style);
  const run = async (dir, answers, { ask = async () => true } = {}) => {
    const lines = [];
    const asked = [];
    await uploadsReport({
      t: tx, style, dir, out: { line: (l) => lines.push(l) },
      // As a service older than 0.17.0 answers, which has no `saved`.
      ask: async (q) => { asked.push(q); return ask(q); }, query: async () => (answers.length ? { ok: true, uploads: answers.shift() } : null),
    });
    return { out: lines.join('\n'), asked };
  };
  const here = mkdtempSync(join(tmpdir(), 'cct-rep-'));
  t.after(() => rmSync(here, { recursive: true, force: true }));
  const conf = join(here, 'conf'); // `here` is above its uploads folder, by the path as written
  chmodSync(here, 0o770);
  const st = statSync(here, { bigint: true });
  const target = { ok: false, code: 'above_writable', level: 2, path: here, dev: String(st.dev), ino: String(st.ino), message: 'm' };
  const mode = () => statSync(here).mode & 0o777;

  assert.deepEqual(await run(conf, []), { out: '', asked: [] }, 'no answer (an older service, a timeout)');
  // Named, but with another device or inode: not offered, and no command to copy (it could hit something else).
  let r = await run(conf, [{ ...target, ino: '1' }]);
  assert.deepEqual(r.asked, []);
  assert.match(r.out, /others can change/);
  assert.match(r.out, /If it’s yours, make it writable only by you \(chmod go-w\)/);
  assert.doesNotMatch(r.out, /chmod go-w --/);
  // Reached through a link in the middle of the configured path: not offered either.
  mkdirSync(join(here, 'real', 'sub'), { recursive: true });
  chmodSync(join(here, 'real', 'sub'), 0o770);
  symlinkSync(join(here, 'real'), join(here, 'link'));
  const sub = statSync(join(here, 'real', 'sub'), { bigint: true });
  r = await run(join(here, 'link', 'sub', 'conf'), [{ ...target, path: join(here, 'link', 'sub'), dev: String(sub.dev), ino: String(sub.ino) }]);
  assert.deepEqual(r.asked, []);
  assert.doesNotMatch(r.out, /chmod go-w --/);
  assert.equal(statSync(join(here, 'real', 'sub')).mode & 0o777, 0o770);
  // A folder that isn't above this configuration's uploads folder (a swapped socket could name any): never offered, no command.
  r = await run('/somewhere/else', [target]);
  assert.deepEqual(r.asked, []);
  assert.match(r.out, /others can change/);
  assert.doesNotMatch(r.out, /chmod go-w --/);
  assert.equal(mode(), 0o770);
  // Agreed, but asked again the service no longer names it (it changed meanwhile): not changed.
  r = await run(conf, [target, { ok: true, dir: join(conf, 'uploads') }]);
  assert.equal(r.asked.length, 1);
  assert.equal(mode(), 0o770, 'left alone');
  assert.match(r.out, /upload_file can use its folder/);
  // Agreed, but meanwhile the folder was moved away and another put at its path (the service, or
  // something posing as it, still names the old one): the path no longer leads to it, nothing changed.
  r = await run(conf, [target, target], {
    ask: async () => { renameSync(here, `${here}.moved`); mkdirSync(here); chmodSync(here, 0o770); return true; },
  });
  assert.match(r.out, /Couldn’t change .* \(couldn’t confirm it’s still the same folder\)\.\n?.*If it’s yours/s);
  assert.equal(statSync(`${here}.moved`).mode & 0o777, 0o770, 'the moved folder is left alone');
  assert.equal(statSync(here).mode & 0o777, 0o770, 'and so is the one put in its place');
  rmSync(here, { recursive: true });
  renameSync(`${here}.moved`, here);
  // Agreed, still the same: changed through a handle opened afresh; asked once more afterwards.
  r = await run(conf, [target, target, { ok: true, dir: join(conf, 'uploads') }]);
  assert.equal(mode(), 0o750);
  assert.match(r.out, /Done\. upload_file can use its folder now/);
  // Paths that can't be shown as a command; other reasons: explained, never changed.
  const nl = { ...target, path: `${here}\nx` };
  assert.match((await run(conf, [nl])).out, /upload_file is off: m/);
  assert.match((await run(conf, [{ ok: false, code: 'above_unknown', level: 3, path: '/home', message: 'm' }])).out, /sandbox can’t tell who owns \/home/);
  assert.match((await run(conf, [{ ok: false, code: 'above_owner', level: 3, path: '/srv', message: 'm' }])).out, /\/srv can be changed by other users, and it isn’t yours/);
  assert.match((await run('/tmp/x', [{ ok: false, code: 'not_private', message: 'm' }])).out, /\/tmp\/x\/uploads should be a plain folder only you can use/);
  // Not usable: the command only for the very directory the service checked.
  assert.match((await run('/tmp/x', [{ ok: false, code: 'not_usable', message: 'm' }])).out, /upload_file is off: m/);
  const up = join(conf, 'uploads');
  mkdirSync(up, { recursive: true, mode: 0o700 });
  chmodSync(up, 0o600);
  const ust = statSync(up, { bigint: true });
  const nu = { ok: false, code: 'not_usable', path: up, dev: String(ust.dev), ino: String(ust.ino), message: 'm' };
  assert.match((await run(conf, [nu])).out, new RegExp(`mode should be 700\\)\\. To fix it, run:\\n\\s+chmod 700 -- ${up}`));
  assert.match((await run(conf, [{ ...nu, ino: '1' }])).out, /upload_file is off: m/);
  chmodSync(up, 0o700);
  assert.match((await run(conf, [{ ok: false, code: 'cant_bind', message: 'The exact words.' }])).out, /upload_file is off: The exact words\./);
  // An answer of the wrong shape is no answer.
  assert.deepEqual(await run(conf, [{ ok: false, code: 'cant_bind', message: { toString: 1 } }]), { out: '', asked: [] });
  assert.deepEqual(await run(conf, [{ ok: true, dir: 5 }]), { out: '', asked: [] });
});

test('the uploads report: what upload_file and save_as share is told once, the rest one by one', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root');
  if (process.platform !== 'linux') return t.skip('the fix is offered on Linux only');
  const { createText, MESSAGES } = await import('../src/text.js');
  const { createStyle } = await import('../src/setup.js');
  const style = createStyle(false);
  const run = async (dir, answers, { ask = null, left = true, lang = 'en' } = {}) => {
    const lines = [];
    await uploadsReport({ t: createText(lang, style), style, dir, out: { line: (l) => lines.push(l) }, ask, left, query: async () => answers.shift() ?? null });
    for (const l of lines) assert.doesNotMatch(l, /\{\w+\}|undefined|NaN/, l);
    return lines;
  };
  const here = mkdtempSync(join(tmpdir(), 'cct-rep2-'));
  t.after(() => rmSync(here, { recursive: true, force: true }));
  const conf = join(here, 'conf');
  const ok = (name, more) => ({ ok: true, dir: join(conf, name), ...more });
  const fine = { uploads: ok('uploads'), saved: ok('saved', { files: 0, oldest: null }) };
  const own = { ok: false, code: 'not_private', message: 'm' };
  const both = `✓ upload_file and save_as can use their folders in ${conf}: uploads, saved`;
  assert.deepEqual(await run(conf, [fine]), [both]);
  // Each its own: one line for each.
  assert.deepEqual(await run(conf, [{ ...fine, saved: own }]), [
    `✓ upload_file can use its folder: ${conf}/uploads`,
    `! save_as is off: ${conf}/saved should be a plain folder only you can use (mode 700). Look at what’s in it, move it away, and restart the service: it makes a new one.`,
  ]);
  assert.deepEqual((await run(conf, [{ uploads: { ...own, code: 'missing' }, saved: { ...own, code: 'missing' } }])).map((l) => l.split(':')[0]), ['! upload_file’s folder isn’t there', '! save_as’s folder isn’t there']);
  assert.deepEqual(await run(conf, [{ saved: { ok: true, dir: 5 }, uploads: ok('uploads') }]), [`✓ upload_file can use its folder: ${conf}/uploads`], 'an answer that makes no sense is none');
  // The same thing above: once, whichever it is.
  for (const [code, re] of [['above_owner', /^! upload_file and save_as are off: \/srv can be changed/], ['above_unknown', /^! upload_file and save_as are off in the background service: its sandbox/], ['cant_bind', /^! upload_file and save_as are off: m$/]]) {
    const u = { ok: false, code, message: 'm', ...(code !== 'cant_bind' && { path: '/srv' }) };
    const lines = await run(conf, [{ uploads: u, saved: { ...u } }]);
    assert.equal(lines.length, 1);
    assert.match(lines[0], re);
  }
  // Above, and one's own: both are told at once, also without asking.
  chmodSync(here, 0o770);
  const st = statSync(here, { bigint: true });
  const above = { ok: false, code: 'above_writable', level: 2, path: here, dev: String(st.dev), ino: String(st.ino), message: 'm' };
  for (const [answer, first, second] of [[{ uploads: above, saved: own }, 'upload_file', 'save_as'], [{ uploads: own, saved: above }, 'save_as', 'upload_file']]) {
    for (const ask of [null, async () => false]) {
      const lines = await run(conf, [answer], { ask });
      assert.ok(lines[0].startsWith(`! ${first} is off: others can change ${here} too`), lines[0]);
      assert.match(lines.at(-2), /chmod go-w -- /);
      assert.ok(lines.at(-1).startsWith(`! ${second} is off: ${conf}/`), lines.at(-1));
    }
  }
  // Repaired for the one, and the other has its own trouble.
  assert.deepEqual((await run(conf, [{ uploads: above, saved: own }, { uploads: above, saved: own }, { uploads: ok('uploads'), saved: own }], { ask: async () => true })).slice(-2).map((l) => l.split(': ').slice(0, 2).join(': ')), [
    '✓ Done. upload_file can use its folder now: ' + join(conf, 'uploads'), `! save_as is off: ${conf}/saved should be a plain folder only you can use (mode 700). Look at what’s in it, move it away, and restart the service`]);
  assert.equal(statSync(here).mode & 0o777, 0o750);
  // What is still there: how much and since when, only for check, only with a proper number.
  const oldest = new Date(2026, 0, 2, 23, 59).getTime();
  const left = (files, o = oldest) => [{ ...fine, saved: ok('saved', { files, oldest: o }) }];
  assert.deepEqual(await run(conf, left(3)), [both, `· 3 files saved with save_as are still in ${conf}/saved, the oldest from 2026-01-02. They may hold secrets: delete the ones nobody needs any more.`]);
  assert.deepEqual(await run(conf, left(1)), [both, `· A file saved with save_as is still in ${conf}/saved, from 2026-01-02. It may hold a secret: delete it if nobody needs it any more.`]);
  assert.deepEqual(await run(conf, left(3), { lang: 'zh' }), [
    `✓ upload_file（上传文件）和 save_as（把值存成文件）都能用自己的文件夹：${conf} 里的 uploads 和 saved`,
    `· 用 save_as 存下的文件还有 3 个在 ${conf}/saved，最早的是 2026-01-02 存的。里面可能有密钥，用不着的请删掉。`,
  ]);
  for (const answers of [left(0), left('3'), left(-1), left(3, null), left(3, 'x')]) assert.deepEqual(await run(conf, answers), [both]);
  assert.deepEqual(await run(conf, left(3), { left: false }), [both]);
  // The same texts in both languages, with the same blanks.
  const blanks = (s) => (s.match(/\{\w+\}/g) ?? []).sort();
  assert.deepEqual(Object.keys(MESSAGES.zh).sort(), Object.keys(MESSAGES.en).sort());
  for (const k of Object.keys(MESSAGES.en).filter((x) => /^(uploads|saved|off|tool)\./.test(x))) assert.deepEqual(blanks(MESSAGES.zh[k]), blanks(MESSAGES.en[k]), k);
});

test('setup: answers that make no sense to the uploads question count as no, and setup goes on', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root');
  if (process.platform !== 'linux') return t.skip('the question is asked on Linux only');
  const sb = await sandbox(t, { systemd: false, claude: false });
  await sb.setup({ yes: true, mode: 'local' });
  chmodSync(sb.root, 0o770);
  const r = await sb.setup({ mode: 'local' }, Array(10).fill('maybe'));
  assert.equal(r.code, 0, r.out);
  assert.equal(r.prompts.length, 10, 'asked, ten times');
  assert.match(r.out, /Left as it is/);
  assert.equal(statSync(sb.root).mode & 0o777, 0o770);
  assert.match(r.out, /\(connection code\)/, 'the connection code is still printed');
  // The input ending at that question (Ctrl+D) is a no too.
  const d = await sb.setup({ mode: 'local' }, []);
  assert.equal(d.code, 0, d.out);
  assert.equal(d.prompts.length, 1);
  assert.match(d.out, /Left as it is/);
  assert.match(d.out, /\(connection code\)/);
});

test('setup: the input ending (Ctrl+D) at a question stops cleanly, keeping what is done', async (t) => {
  const sb = await sandbox(t, { systemd: false, claude: false });
  const lines = [];
  const code = await runSetup({
    dir: sb.dir, version: VERSION, cliPath: CLI, opts: { port: sb.port }, env: sb.env, platform: 'linux', runFn: () => ({ status: 1, stdout: '', stderr: '' }),
    write: (l) => lines.push(l), interactive: true,
    ask: async () => { throw Object.assign(new Error('The input ended.'), { code: 'input_ended' }); },
    self: { kind: 'installed', binPath: join(sb.root, 'global', 'bin', 'cctether'), cliPath: CLI, onPath: true },
  });
  assert.equal(code, 2);
  assert.match(lines.join('\n'), /Stopped: the input ended\./);
  assert.ok(existsSync(join(sb.dir, 'config.json')), 'the key made before the question is kept');
});
