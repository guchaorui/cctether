// What Claude Code and systemd are told to start (SPEC §8.1 step 5, §8.2): which node and which
// cctether, how an existing entry is replaced, and what `cctether check` says of a stale one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { until } from './helpers.js';
import { sandbox, freePort, CLI, VERSION } from './sandbox.js';
import { checkCommand, findPair, locateSelf, mcpCommand, renderUnit, serviceCommand, setupCommand, setupsOwn, unitCommand, unitConfigDir, unitServes, UNIT_HEADER } from '../src/system.js';
import { adminRequest } from '../src/control.js';
import { initConfig, paths } from '../src/config.js';

const PACKAGE = dirname(dirname(CLI));

/** Files of an imitated computer, under a temporary root. */
function layout(t) {
  const root = mkdtempSync(join(tmpdir(), 'cct-reg-'));
  t.after(async () => {
    // A service that a test started in c/ is asked to stop through its socket, so before that goes.
    const { socket } = paths(join(root, 'c'), {});
    await adminRequest(socket, { cmd: 'stop' });
    await until(async () => !(await adminRequest(socket, { cmd: 'status' }))?.ok, 10_000);
    rmSync(root, { recursive: true, force: true });
  });
  const at = (p) => join(root, p);
  const link = (p, target) => { mkdirSync(dirname(at(p)), { recursive: true }); symlinkSync(target, at(p)); return at(p); };
  const script = (p, text) => { mkdirSync(dirname(at(p)), { recursive: true }); writeFileSync(at(p), text, { mode: 0o755 }); return at(p); };
  return {
    root, at, link, script,
    /** A node: this very one, or a stand-in that only knows its version. */
    node: (p, version) => (version ? script(p, `#!/bin/sh\necho ${version}\n`) : link(p, process.execPath)),
    /** `npm install -g cctether` with this prefix: this package, linked into place. */
    npmInstall(prefix) {
      link(`${prefix}/lib/node_modules/cctether`, PACKAGE);
      link(`${prefix}/bin/cctether`, '../lib/node_modules/cctether/bin/cctether.js');
    },
    /** What setup would register, and what its service unit would start, when that `node` runs it with that PATH and that npm prefix. */
    registers({ node, path = [], prefix = null, cliPath = CLI }) {
      const asked = [];
      const runFn = (cmd, args) => {
        asked.push([cmd, ...args].join(' '));
        if (cmd === 'npm') return prefix ? { status: 0, stdout: `${at(prefix)}\n`, stderr: '' } : { status: 1, stdout: '', stderr: '' };
        return spawnSync(cmd, args, { encoding: 'utf8' });
      };
      const env = { PATH: path.map(at).join(':') };
      const self = locateSelf({ cliPath, nodePath: node, env, runFn });
      return { self, asked, cmd: mcpCommand(self, node), unit: serviceCommand(self, { env, nodePath: node }) };
    },
  };
}

/** Run a registered command the way a Claude Code would that has no PATH of a shell. */
const bare = (cmd, env = {}) => spawnSync(cmd[0], cmd.slice(1), { env: { PATH: '/usr/bin:/bin', ...env }, encoding: 'utf8', timeout: 60_000 });

test('the node and the cctether of one folder: nvm, fnm, Volta, a tarball, /usr/bin, Homebrew', (t) => {
  const v = 'v24.1.0';
  const cases = {
    nvm(l) {
      const dir = `.nvm/versions/node/${v}`;
      const node = l.node(`${dir}/bin/node`);
      l.npmInstall(dir);
      return { on: { node, path: [`${dir}/bin`] }, dir: `${dir}/bin` };
    },
    'fnm: never the folder of the shell'(l) {
      const dir = `fnm/node-versions/${v}/installation`;
      const node = l.node(`${dir}/bin/node`);
      l.npmInstall(dir);
      l.link('run/fnm_multishells/12_34', l.at(dir));
      return { on: { node, path: ['run/fnm_multishells/12_34/bin'], prefix: 'run/fnm_multishells/12_34' }, dir: `${dir}/bin` };
    },
    'Volta, installed through npx: next to its node'(l) {
      const dir = `.volta/tools/image/node/${v.slice(1)}`;
      const node = l.node(`${dir}/bin/node`);
      l.npmInstall(dir);
      l.script('.volta/bin/node', '#!/bin/sh\n');
      return { on: { node, path: ['.volta/bin'], prefix: dir }, dir: `${dir}/bin` };
    },
    'a tarball, with links to it on the PATH'(l) {
      const node = l.node('share/node/bin/node');
      l.npmInstall('share/node');
      l.link('.local/bin/node', '../../share/node/bin/node');
      l.link('.local/bin/cctether', '../../share/node/bin/cctether');
      return { on: { node, path: ['.local/bin'], prefix: 'share/node' }, dir: '.local/bin' };
    },
    'a tarball, and an older node with a link on the PATH'(l) {
      const node = l.node('share/node-v24/bin/node');
      l.npmInstall('share/node-v24');
      l.node('share/node-v22/bin/node', 'v22.0.0');
      l.link('.local/bin/node', '../../share/node-v22/bin/node');
      l.link('.local/bin/cctether', '../../share/node-v24/bin/cctether');
      return { on: { node, path: ['.local/bin'], prefix: 'share/node-v24' }, dir: 'share/node-v24/bin' };
    },
    '/usr/bin'(l) {
      const node = l.node('usr/bin/node');
      l.npmInstall('usr');
      return { on: { node, path: ['usr/local/bin', 'usr/bin'], prefix: 'usr' }, dir: 'usr/bin' };
    },
    'Homebrew: not the folder that goes with the next update'(l) {
      const node = l.node('opt/homebrew/Cellar/node/24.1.0/bin/node');
      l.link('opt/homebrew/bin/node', '../Cellar/node/24.1.0/bin/node');
      l.npmInstall('opt/homebrew');
      return { on: { node, path: ['opt/homebrew/bin'], prefix: 'opt/homebrew' }, dir: 'opt/homebrew/bin' };
    },
    'npm doesn’t answer: the folder of the cctether on PATH'(l) {
      const node = l.node('cellar/bin/node');
      l.link('brew/bin/node', '../../cellar/bin/node');
      l.npmInstall('brew');
      return { on: { node, path: ['brew/bin'] }, dir: 'brew/bin' };
    },
    'another node there, new enough'(l) {
      const node = l.node('a/bin/node');
      l.node('b/bin/node', 'v22.0.0');
      l.npmInstall('b');
      return { on: { node, path: ['b/bin'], prefix: 'b' }, dir: 'b/bin', runs: false };
    },
  };
  for (const [name, make] of Object.entries(cases)) {
    const l = layout(t);
    const { on, dir, runs = true } = make(l);
    const { self, cmd, asked, unit } = l.registers(on);
    assert.deepEqual(cmd, [l.at(`${dir}/node`), l.at(`${dir}/cctether`), 'mcp'], name);
    assert.deepEqual(unit, cmd.slice(0, -1), `${name}: the service starts the same`);
    assert.equal(self.kind, 'installed', name);
    assert.equal(self.binPath, l.at(`${dir}/cctether`), name);
    if (dirname(on.node) === l.at(dir) || dir === '.local/bin') assert.deepEqual(asked, [], `${name}: npm isn’t asked for nothing`);
    if (runs) {
      const r = bare([...cmd.slice(0, -1), 'version']);
      assert.equal(r.stdout, `${VERSION}\n`, `${name}: starts without the PATH of a shell (${r.stderr})`);
    }
  }
});

test('no folder has both: registered as before, by a path that lasts', (t) => {
  const cases = {
    'Debian: node from apt, cctether in /usr/local'(l) {
      const node = l.node('usr/bin/node');
      l.npmInstall('usr/local');
      return { on: { node, path: ['usr/local/bin', 'usr/bin'], prefix: 'usr/local' }, cmd: [l.at('usr/local/bin/cctether'), 'mcp'] };
    },
    'npm’s folder isn’t on the PATH'(l) {
      const node = l.node('usr/bin/node');
      l.npmInstall('.local');
      return { on: { node, path: ['usr/bin'], prefix: '.local' }, cmd: [l.at('.local/bin/cctether'), 'mcp'] };
    },
    'Homebrew’s node@22, and another node too old for cctether'(l) {
      const node = l.node('opt/homebrew/Cellar/node@22/22.9.0/bin/node');
      l.node('opt/homebrew/bin/node', 'v20.11.0');
      l.npmInstall('opt/homebrew');
      return { on: { node, path: ['opt/homebrew/bin'], prefix: 'opt/homebrew' }, cmd: [l.at('opt/homebrew/bin/cctether'), 'mcp'] };
    },
    'Volta after npm install -g: its launcher isn’t cctether'(l) {
      const node = l.node('.volta/tools/image/node/24.1.0/bin/node');
      l.script('.volta/bin/volta-shim', '#!/bin/sh\n');
      l.link('.volta/bin/node', 'volta-shim');
      l.link('.volta/bin/cctether', 'volta-shim');
      return { on: { node, path: ['.volta/bin'], prefix: '.volta/tools/image/node/24.1.0' }, cmd: [node, CLI, 'mcp'] };
    },
    'in the node_modules of a project, with what npx puts on the PATH'(l) {
      const node = l.node('usr/bin/node');
      l.link('project/node_modules/cctether', PACKAGE);
      l.link('project/node_modules/.bin/cctether', '../cctether/bin/cctether.js');
      return { on: { node, path: ['project/node_modules/.bin', 'usr/bin'], prefix: 'usr' }, cmd: [node, CLI, 'mcp'] };
    },
    'only fnm’s folder of the shell has it'(l) {
      const node = l.node('other/bin/node');
      l.node('real/bin/node');
      l.npmInstall('real');
      l.link('run/fnm_multishells/12_34', l.at('real'));
      return { on: { node, path: ['run/fnm_multishells/12_34/bin'] }, cmd: [node, CLI, 'mcp'] };
    },
  };
  for (const [name, make] of Object.entries(cases)) {
    const l = layout(t);
    const { on, cmd } = make(l);
    const r = l.registers(on);
    assert.deepEqual(r.cmd, cmd, name);
    assert.equal(r.self.pair ?? null, null, name);
    assert.deepEqual(r.unit, [on.node, CLI], name);
  }
  // Another copy next to the node is not this one.
  const l = layout(t);
  const node = l.node('n/bin/node');
  l.script('n/bin/cctether', '#!/bin/sh\n');
  assert.equal(findPair({ cliPath: CLI, nodePath: node, env: { PATH: '' }, prefix: () => null }), null);
});

test('the service unit without such a folder: by a link to the running node on the PATH, if there is one that lasts', (t) => {
  const l = layout(t);
  const node = l.node('share/node-v24.1.0/bin/node');
  l.npmInstall('.npm-global');
  l.link('.local/bin/node', l.at('share/node-v24.1.0/bin/node'));
  const on = { node, prefix: '.npm-global' };
  const starts = (path) => l.registers({ ...on, path: [...path, '.npm-global/bin'] }).unit;
  assert.deepEqual(starts(['.local/bin']), [l.at('.local/bin/node'), CLI]);
  // Not by one that goes with a shell or a project, nor by another node.
  l.link('run/fnm_multishells/12_34', l.at('share/node-v24.1.0'));
  l.link('project/node_modules/.bin/node', node);
  l.node('old/bin/node', 'v20.11.0');
  for (const path of ['run/fnm_multishells/12_34/bin', 'project/node_modules/.bin', 'old/bin']) assert.deepEqual(starts([path]), [node, CLI], path);
  const relativePath = { PATH: relative(process.cwd(), l.at('.local/bin')) };
  assert.deepEqual(serviceCommand({ kind: 'checkout', cliPath: CLI }, { env: relativePath, nodePath: node }), [node, CLI]);
});

test('a relative folder on the PATH: Claude Code starts in another one, so only full paths are registered', (t) => {
  const l = layout(t);
  l.node('tool/bin/node');
  l.npmInstall('tool');
  const env = { PATH: relative(process.cwd(), l.at('tool/bin')) };
  const runFn = () => ({ status: 1, stdout: '', stderr: '' }); // npm doesn't say where its folder is
  const o = { cliPath: CLI, env, runFn, nodePath: l.node('other/bin/node') };
  assert.equal(findPair(o), null);
  const cmd = mcpCommand(locateSelf(o));
  assert.ok(cmd.slice(0, -1).every((p) => isAbsolute(p)), cmd.join(' '));
});

test('the registered command serves an MCP client that has no PATH but /usr/bin:/bin', async (t) => {
  const l = layout(t);
  const node = l.node('.nvm/versions/node/v24.1.0/bin/node');
  l.npmInstall('.nvm/versions/node/v24.1.0');
  const { cmd } = l.registers({ node, path: ['.nvm/versions/node/v24.1.0/bin'] });
  const env = { HOME: l.root, CCTETHER_HOME: l.at('c') };
  assert.equal(bare([...cmd.slice(0, -1), 'init', '--port', String(await freePort())], env).status, 0);
  const c = spawn(cmd[0], cmd.slice(1), { env: { PATH: '/usr/bin:/bin', ...env } });
  let said = '';
  c.stdout.on('data', (d) => { said += d; });
  c.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}\n');
  c.stdin.write('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_tabs","arguments":{}}}\n');
  await until(() => /"id":2/.test(said) || c.exitCode !== null, 30_000);
  assert.match(said, /No browser is connected/, 'the service runs, too: it was started with that node');
  c.stdin.end();
  await new Promise((r) => c.once('exit', r));
});

// --- replacing an entry ---------------------------------------------------------------------

/** A sandbox whose cctether has a node next to it, as with nvm. */
async function withPair(t, o) {
  const sb = await sandbox(t, { systemd: false, ...o });
  const dir = join(sb.root, 'node', 'bin');
  mkdirSync(dir, { recursive: true });
  symlinkSync(process.execPath, join(dir, 'node'));
  symlinkSync(CLI, join(dir, 'cctether'));
  const pair = { node: join(dir, 'node'), cctether: join(dir, 'cctether') };
  const self = { kind: 'installed', binPath: pair.cctether, pair, cliPath: CLI, onPath: true };
  return {
    sb, pair, own: { CCTETHER_HOME: sb.dir },
    set: (entry) => writeFileSync(sb.claudeJson, JSON.stringify({ theme: 'dark', mcpServers: { other: { type: 'http', url: 'https://x.example' }, ...(entry ? { cctether: entry } : {}) } })),
    entry: () => sb.readClaude().mcpServers.cctether,
    run: (opts = {}, answers = []) => sb.setup({ mode: 'local', claudeMd: false, ...opts }, answers, { self }),
  };
}

test('setup registers node and cctether, and brings an entry of its own up to that without asking', async (t) => {
  const w = await withPair(t);
  const now = { type: 'stdio', command: w.pair.node, args: [w.pair.cctether, 'mcp'], env: w.own };
  const first = await w.run({ yes: true });
  assert.equal(first.code, 0, first.out);
  assert.deepEqual(w.entry(), now);

  // What 0.10.2 registered: the same cctether, here even by another path to it.
  const other = join(w.sb.root, 'global', 'bin', 'cctether');
  for (const [command, opts, answers] of [[w.pair.cctether, { yes: true }], [other, { yes: true }], [w.pair.cctether, {}, []]]) {
    w.set({ type: 'stdio', command, args: ['mcp'], env: w.own });
    const r = await w.run(opts, answers);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(w.entry(), now);
    assert.match(r.out, /✓ Updated the “cctether” server in Claude Code: it now has the full path of Node too/);
    assert.ok(w.sb.readClaude().mcpServers.other, 'other servers stay');
  }
  assert.match((await w.run({ yes: true })).out, /Already added to Claude Code/);
});

test('the service starts the same node and cctether as Claude Code, by the paths that last', async (t) => {
  const w = await withPair(t, { systemd: true, linger: true });
  const unit = (nodePath, cliPath) => renderUnit({ nodePath, cliPath, configDir: w.sb.dir, socketPath: w.sb.P.socket });
  const now = unit(w.pair.node, w.pair.cctether);
  const first = await w.run({ yes: true, mode: 'ssh' });
  assert.equal(first.code, 0, first.out);
  assert.equal(readFileSync(w.sb.unitPath, 'utf8'), now);
  const checked = await w.sb.check();
  assert.deepEqual([checked.code, /[!✗]/.test(checked.out)], [0, false], `the links count as this copy\n${checked.out}`);

  // Again: nothing to do. (No answers are given: a question would fail the test.)
  w.sb.calls.length = 0;
  assert.equal((await w.run({ yes: true })).code, 0);
  assert.equal(readFileSync(w.sb.unitPath, 'utf8'), now);
  assert.ok(!w.sb.calls.some((c) => / (start|restart) cctether$/.test(c)), w.sb.calls.join('\n'));

  // What 0.10.2 wrote names the folders behind the links. The only question is whether to have a service.
  writeFileSync(w.sb.unitPath, unit(process.execPath, CLI));
  const again = await w.run({ mode: 'ssh' }, ['']);
  assert.equal(again.code, 0, again.out);
  assert.match(again.prompts[0], /Install a background service/);
  assert.equal(readFileSync(w.sb.unitPath, 'utf8'), now);
  assert.ok(w.sb.calls.includes('systemctl --user restart cctether'));
});

test('setup leaves every other entry alone with --yes, and asks without', async (t) => {
  const w = await withPair(t);
  const there = join(w.sb.root, 'global', 'bin', 'cctether');
  const copy = join(w.sb.root, 'copy', 'bin', 'cctether.js');
  mkdirSync(dirname(copy), { recursive: true });
  writeFileSync(copy, '');
  const kept = {
    'an environment of its own': { type: 'stdio', command: there, args: ['mcp'], env: { ...w.own, HTTPS_PROXY: 'http://p' } },
    'other settings': { type: 'stdio', command: there, args: ['mcp'], env: { CCTETHER_HOME: '/else' } },
    'more arguments': { type: 'stdio', command: there, args: ['mcp', '--x'], env: w.own },
    'another field': { type: 'stdio', command: there, args: ['mcp'], env: w.own, timeout: 5000 },
    'another copy that is there': { type: 'stdio', command: process.execPath, args: [copy, 'mcp'], env: w.own },
    'an argument that is no file yet': { type: 'stdio', command: process.execPath, args: ['/no/such/output.log', 'mcp'], env: w.own },
    npx: { type: 'stdio', command: 'npx', args: ['cctether', 'mcp'], env: w.own },
  };
  for (const [name, entry] of Object.entries(kept)) {
    w.set(entry);
    const r = await w.run({ yes: true });
    assert.equal(r.code, 0, `${name}\n${r.out}`);
    assert.deepEqual(w.entry(), entry, name);
    assert.match(r.out, /Kept it: --yes doesn’t replace it/, name);
    const no = await w.run({}, ['n']);
    assert.match(no.prompts[0], /Replace it with/, name);
    assert.deepEqual(w.entry(), entry, name);
  }
  w.set({ type: 'http', url: 'https://mcp.example/' });
  const r = await w.run({}, ['']);
  assert.match(r.prompts[0], /runs:\n\s+https:\/\/mcp\.example\/\n/);
  assert.equal(w.entry().command, w.pair.node, 'Enter replaces it');
});

test('an old Claude Code’s settings file, which newer ones go on using, is read where it is', async (t) => {
  const w = await withPair(t);
  assert.equal((await w.run({ yes: true, mcp: false })).code, 0);
  const older = join(w.sb.env.CLAUDE_CONFIG_DIR, '.config.json');
  writeFileSync(older, JSON.stringify({ mcpServers: { cctether: { type: 'stdio', command: '/gone/cctether', args: ['mcp'], env: w.own } } }));
  w.set(null); // the usual file knows nothing of it
  assert.match((await w.sb.check()).out, /Claude Code can’t start cctether: \/gone\/cctether/);
  rmSync(older);
  assert.doesNotMatch((await w.sb.check()).out, /Claude Code/);
});

test('setup --yes replaces an entry whose file is gone only if setup itself made it; else it says so and fails', async (t) => {
  const w = await withPair(t);
  const gone = join(w.sb.root, 'v20', 'bin');
  const made = {
    'as before 0.11.0': [join(gone, 'cctether'), 'mcp'],
    'with its node': [join(gone, 'node'), join(gone, 'cctether'), 'mcp'],
    'only the node is gone': [join(gone, 'node'), w.pair.cctether, 'mcp'],
    'from a source folder': [process.execPath, join(gone, 'cctether.js'), 'mcp'],
  };
  for (const [name, [command, ...args]] of Object.entries(made)) {
    w.set({ type: 'stdio', command, args, env: w.own });
    const r = await w.run({ yes: true });
    assert.equal(r.code, 0, `${name}\n${r.out}`);
    assert.equal(w.entry().command, w.pair.node, name);
    assert.match(r.out, new RegExp(`Replaced the “cctether” server in Claude Code: ${gone}/\\S+ doesn’t exist any more`), name);
  }

  const mine = { type: 'stdio', command: join(gone, 'my-wrapper'), args: ['mcp'], env: w.own };
  w.set(mine);
  const r = await w.run({ yes: true });
  assert.equal(r.code, 1, 'not "ready": Claude Code can’t start it');
  assert.deepEqual(w.entry(), mine);
  assert.match(r.out, /✗ Claude Code has a different “cctether” server, and that one can’t start: \S+my-wrapper doesn’t exist/);
  assert.match(r.out, /Something above needs fixing/);

  const asked = await w.run({}, ['']);
  assert.match(asked.out, /! Claude Code can’t start the “cctether” it has now/);
  assert.equal(w.entry().command, w.pair.node);
});

test('a folder that can’t be looked into isn’t taken for a missing file', { skip: process.getuid?.() === 0 && 'root can look everywhere' }, async (t) => {
  const w = await withPair(t);
  const shut = join(w.sb.root, 'shut');
  mkdirSync(shut);
  const entry = { type: 'stdio', command: join(shut, 'cctether'), args: ['mcp'], env: w.own };
  w.set(entry);
  chmodSync(shut, 0);
  const r = await w.run({ yes: true }).finally(() => chmodSync(shut, 0o700));
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(w.entry(), entry);
});

test('an entry is never lost: whatever step of replacing it fails, it is back afterwards, or in a file', async (t) => {
  const failing = new Map(); // a step of `claude mcp` → how often it still fails
  const w = await withPair(t, {
    claudeFails: ([step]) => {
      const n = failing.get(step) ?? 0;
      if (n) failing.set(step, n - 1);
      return n > 0;
    },
  });
  const old = { type: 'stdio', command: 'npx', args: ['cctether', 'mcp'], env: { TOKEN: 'secret-value', ...w.own }, timeout: 5000 };
  const cases = [
    { fails: { remove: 9 }, same: true },
    { fails: { add: 9 }, same: true },
    { fails: { remove: 9, add: 9, 'add-json': 9 }, same: true },
    { fails: { add: 9, 'add-json': 2 }, same: true },
    { fails: { add: 9, 'add-json': 9 }, same: false },
  ];
  for (const { fails, same } of cases) {
    const name = JSON.stringify(fails);
    w.set(old);
    failing.clear();
    for (const [k, n] of Object.entries(fails)) failing.set(k, n);
    const r = await w.run({}, ['y']);
    assert.equal(r.code, 1, `${name}\n${r.out}`);
    assert.doesNotMatch(r.out, /secret-value/, 'what is in its environment isn’t shown');
    assert.match(r.out, /✗ Claude Code didn’t take the new “cctether” server/, name);
    const saved = join(w.sb.dir, 'claude-code-entry.json');
    if (same) {
      assert.deepEqual(w.entry(), old, name);
      assert.match(r.out, /It still has the one from before:\n\s+npx cctether mcp/, name);
      assert.ok(!existsSync(saved));
    } else {
      assert.equal(w.entry(), undefined);
      assert.deepEqual(JSON.parse(readFileSync(saved, 'utf8')), old);
      assert.equal(statSync(saved).mode & 0o777, 0o600);
      assert.ok(r.out.includes(`claude mcp add-json -s user cctether "$(cat ${saved})"`), r.out);
    }
  }
  assert.equal(process.listenerCount('SIGINT'), 0);

  // The file from then is still there: the next one goes beside it.
  w.set({ ...old, timeout: 6000 });
  failing.set('add', 9).set('add-json', 9);
  const second = await w.run({}, ['y']);
  assert.match(second.out, /saved in \S+claude-code-entry-2\.json/);
  assert.equal(JSON.parse(readFileSync(join(w.sb.dir, 'claude-code-entry-2.json'), 'utf8')).timeout, 6000);
  assert.deepEqual(JSON.parse(readFileSync(join(w.sb.dir, 'claude-code-entry.json'), 'utf8')), old);

  // The same when setup replaces its own entry without asking.
  failing.clear();
  failing.set('add', 9);
  const mine = { type: 'stdio', command: w.pair.cctether, args: ['mcp'], env: w.own };
  w.set(mine);
  const r = await w.run({ yes: true });
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(w.entry(), mine);
});

test('an entry is only taken away when it is safe in a file, and still the one that setup has asked about', async (t) => {
  const seen = []; // what the files beside the settings hold when `claude mcp` is called
  let meanwhile = null;
  const w = await withPair(t, {
    claudeFails: ([step]) => {
      seen.push([step, ...readdirSync(w.sb.dir).filter((f) => /^claude-code-entry/.test(f)).map((f) => JSON.parse(readFileSync(join(w.sb.dir, f), 'utf8')))]);
      return !!meanwhile?.(step);
    },
  });
  const old = { type: 'stdio', command: 'npx', args: ['cctether', 'mcp'], env: { ...w.own } };
  const other = { type: 'http', url: 'https://other.example/mcp' };
  const left = () => readdirSync(w.sb.dir).filter((f) => /^claude-code-entry/.test(f));
  w.set(old);
  const r = await w.run({}, ['y']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(seen, [['remove', old], ['add', old]]);
  assert.deepEqual(left(), []);

  // Something else changes it while setup asks.
  w.set(old);
  seen.length = 0;
  const changed = await w.run({}, [() => { w.set(other); return 'y'; }]);
  assert.equal(changed.code, 1, changed.out);
  assert.match(changed.out, /! The “cctether” server in Claude Code was changed while setup was running, so setup left it alone\./);
  assert.deepEqual([w.entry(), seen, left()], [other, [], []]);

  // Or puts one there while setup has it away.
  w.set(old);
  meanwhile = (step) => { if (step !== 'add') return false; w.set(other); return true; };
  const both = await w.run({}, ['y']);
  assert.equal(both.code, 1, both.out);
  assert.match(both.out, /something else has added another one meanwhile\. The one from before is saved in \S+claude-code-entry\.json/);
  assert.deepEqual([w.entry(), JSON.parse(readFileSync(join(w.sb.dir, 'claude-code-entry.json'), 'utf8'))], [other, old]);
  meanwhile = null;
});

test('no file can be written for the old entry: then it stays', async (t) => {
  const w = await withPair(t);
  const old = { type: 'stdio', command: 'npx', args: ['cctether', 'mcp'], env: { ...w.own } };
  w.set(old);
  // (A folder that can't be written to would stop setup before.)
  mkdirSync(w.sb.dir);
  for (let n = 1; n <= 100; n++) writeFileSync(join(w.sb.dir, `claude-code-entry${n > 1 ? `-${n}` : ''}.json`), 'kept');
  const r = await w.run({}, ['y']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /✗ Claude Code didn’t take the new “cctether” server: EEXIST/);
  assert.deepEqual(w.entry(), old);
  assert.ok(!w.sb.calls.some((c) => /mcp remove/.test(c)), w.sb.calls.join('\n'));
});

test('an entry that isn’t setup’s is shown without what may be a password, and to Claude Code only what it starts', async (t) => {
  const w = await withPair(t);
  const out = async (entry, inClaude) => {
    w.set(entry);
    if (inClaude) w.sb.env.CLAUDECODE = '1'; else delete w.sb.env.CLAUDECODE;
    const r = await w.run({ yes: true });
    assert.match(r.out, /Claude Code (already )?has a different “cctether” server/);
    assert.deepEqual(w.entry(), entry);
    return r.out;
  };
  const url = { type: 'http', url: 'https://me:hunter2@mcp.example/s/path-token/mcp?key=query-token#frag-token' };
  const mine = await out(url, false);
  assert.match(mine, /^ +https:\/\/mcp\.example\/s\/path-token\/mcp\?…$/m);
  assert.doesNotMatch(mine, /hunter2|query-token|frag-token/);
  const claudes = await out(url, true);
  assert.match(claudes, /^ +https:\/\/mcp\.example\/…$/m);
  assert.doesNotMatch(claudes, /-token|hunter2/);
  const args = { type: 'stdio', command: process.execPath, args: ['/x/wrapper.js', '--token', 'arg-token'], env: {} };
  assert.match(await out(args, false), /\/x\/wrapper\.js --token arg-token/);
  const hidden = await out(args, true);
  assert.ok(hidden.includes(`    ${process.execPath} …\n`), hidden);
  assert.doesNotMatch(hidden, /arg-token/);
  // Nor is it named as the file that is gone.
  const gone = { type: 'stdio', command: process.execPath, args: ['/x/path-token/cctether.js', 'mcp'], env: { ...w.own, CUSTOM: '1' } };
  assert.match(await out(gone, false), /that one can’t start: \/x\/path-token\/cctether\.js doesn’t exist/);
  const said = await out(gone, true);
  assert.match(said, /that one can’t start: …\/cctether\.js doesn’t exist/);
  assert.doesNotMatch(said, /path-token/);
  const checked = await w.sb.check();
  assert.match(checked.out, /Claude Code can’t start cctether: …\/cctether\.js doesn’t exist/);
  assert.doesNotMatch(checked.out, /path-token/);
  // Nor in one that would be setup's but for naming the default folder: setup leaves that out.
  const { HOME } = process.env;
  process.env.HOME = w.sb.root;
  const dir = join(w.sb.root, '.config', 'cctether');
  mkdirSync(dirname(dir));
  symlinkSync(w.sb.dir, dir);
  try {
    w.set({ ...gone, env: { CCTETHER_HOME: dir } });
    const byDefault = await w.sb.check({ dir });
    assert.match(byDefault.out, /Claude Code can’t start cctether: …\/cctether\.js doesn’t exist/);
    assert.doesNotMatch(byDefault.out, /path-token/);
  } finally {
    process.env.HOME = HOME;
  }
  // The files of one that setup itself made are named.
  w.set({ ...gone, env: { ...w.own } });
  assert.match((await w.sb.check()).out, /Claude Code can’t start cctether: \/x\/path-token\/cctether\.js doesn’t exist/);
  delete w.sb.env.CLAUDECODE;
});

test('Ctrl-C, or a terminal that is closed, while an entry is replaced: it ends setup, but only when the entry is safe', async (t) => {
  const port = String(await freePort());
  const l = layout(t);
  const file = l.script('claude/.claude.json', '');
  // Like Claude Code's, and the signal reaches it and setup, or only setup, at the step it is told.
  l.script('bin/claude', `#!${process.execPath}
    const fs = require('fs');
    const [, step, ...rest] = process.argv.slice(2);
    const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(file)}, 'utf8'));
    const save = (entry) => { cfg.mcpServers = entry ? { cctether: entry } : {}; fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify(cfg)); };
    if (process.env.AT === step) {
      process.kill(process.ppid, process.env.SIGNAL);
      if (process.env.BOTH) { process.kill(process.pid, process.env.SIGNAL); setInterval(() => {}, 1000); return; }
    }
    if (step === 'remove') save(null);
    else if (cfg.mcpServers.cctether) process.exitCode = 1;
    else if (step === 'add-json') save(JSON.parse(rest.at(-1)));
    else save({ type: 'stdio', command: rest[rest.indexOf('--') + 1], args: rest.slice(rest.indexOf('--') + 2), env: { CCTETHER_HOME: ${JSON.stringify(l.at('c'))} } });
  `);
  const old = { type: 'stdio', command: '/gone/v22/bin/cctether', args: ['mcp'], env: { CCTETHER_HOME: l.at('c') } };
  for (const SIGNAL of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    for (const [AT, BOTH, stays] of [['remove', '', false], ['add', '', false], ['add', '1', true]]) {
      const name = `${SIGNAL} at ${AT}${BOTH && ', also for claude'}`;
      writeFileSync(file, JSON.stringify({ mcpServers: { cctether: old } }));
      const r = spawnSync(process.execPath, [CLI, 'setup', '--yes', '--mode', 'local', '--port', port, '--no-service'], {
        env: { HOME: l.root, PATH: l.at('bin'), CCTETHER_HOME: l.at('c'), CLAUDE_CONFIG_DIR: l.at('claude'), LANG: 'C.UTF-8', AT, BOTH, SIGNAL }, encoding: 'utf8', timeout: 60_000,
      });
      assert.equal(r.signal, SIGNAL, `${name}\n${r.stdout}${r.stderr}`);
      const entry = JSON.parse(readFileSync(file, 'utf8')).mcpServers.cctether;
      if (stays) assert.deepEqual(entry, old, name);
      else assert.deepEqual(entry?.args.at(-2), CLI, name);
      assert.match(r.stdout, stays ? /It still has the one from before/ : /✓ Replaced the “cctether” server/, name);
      assert.doesNotMatch(r.stdout, /started|Started/, `${name}: nothing after that`);
    }
  }
});

// --- check: does the unit, does Claude Code start this copy? --------------------------------

/** Another copy of the package (its version only). */
function copyOf(root, name, version) {
  const bin = join(root, name, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(root, name, 'package.json'), JSON.stringify({ name: 'cctether', version }));
  writeFileSync(join(bin, 'cctether.js'), '');
  return join(bin, 'cctether.js');
}

test('check: a service unit that starts another copy, or nothing, gets the advice that helps', async (t) => {
  const sb = await sandbox(t, { claude: false, linger: true });
  assert.equal((await sb.setup({ yes: true, mode: 'ssh' })).code, 0);
  assert.doesNotMatch((await sb.check()).out, /[!✗]/, 'nothing to say about a good one');

  const unit = (cliPath, nodePath = process.execPath) => renderUnit({ nodePath, cliPath, configDir: sb.dir, socketPath: sb.P.socket });
  const old = copyOf(sb.root, 'v22', '0.10.1');
  // The service runs the old copy (the version it says is newer than what `check` is told to be).
  writeFileSync(sb.unitPath, unit(old));
  const other = await sb.check({ version: '99.0.0' });
  assert.equal(other.code, 0);
  assert.ok(other.out.includes(`! The background service starts another copy of cctether: ${old} (version 0.10.1). This one is version 99.0.0.`), other.out);
  assert.match(other.out, /To put it right, run: cctether setup$/m);
  assert.doesNotMatch(other.out, /Restart it to update/);

  // This copy, only not restarted since the update: a restart is right.
  writeFileSync(sb.unitPath, unit(CLI));
  assert.match((await sb.check({ version: '99.0.0' })).out, /Restart it to update: systemctl --user restart cctether/);

  // The Node it names is gone. While the service still runs, and when it doesn't.
  writeFileSync(sb.unitPath, unit(CLI, '/gone/v22/bin/node'));
  const gone = await sb.check({ version: '99.0.0' });
  assert.equal(gone.code, 1);
  assert.match(gone.out, /✗ The background service starts a file that doesn’t exist any more: \/gone\/v22\/bin\/node/);
  await sb.crashLoop();
  const down = await sb.check();
  assert.equal(down.code, 3);
  assert.match(down.out, /isn’t running\.\n[\s\S]*\/gone\/v22\/bin\/node[\s\S]*run: cctether setup/);
  assert.doesNotMatch(down.out, /systemctl/, 'starting it can’t work');

  // That advice, followed, puts it right.
  assert.equal((await sb.setup({ yes: true, mode: 'ssh' })).code, 0);
  assert.equal(readFileSync(sb.unitPath, 'utf8'), unit(CLI));
  assert.deepEqual(await sb.check().then((r) => [r.code, /[!✗]/.test(r.out)]), [0, false]);

  // A unit the user wrote: reported, with what to change. And never changed by setup --yes.
  const mine = `[Service]\nEnvironment="CCTETHER_HOME=${sb.dir}"\nExecStart=${old} daemon\n`;
  writeFileSync(sb.unitPath, mine);
  const yours = await sb.check();
  assert.ok(yours.out.includes(`You wrote ${sb.unitPath} yourself, so cctether doesn’t change it.`), yours.out);
  assert.doesNotMatch(yours.out, /cctether setup/);
  await sb.setup({ yes: true, mode: 'ssh' });
  assert.equal(readFileSync(sb.unitPath, 'utf8'), mine);

  // Another port in the settings, too: setup wouldn't restart a service of yours, that command does.
  // A restart before the path is right would only end the service, so that comes first.
  const settings = readFileSync(sb.P.config, 'utf8');
  const moved = () => writeFileSync(sb.P.config, JSON.stringify({ ...JSON.parse(settings), port: nextPort }));
  const nextPort = await freePort();
  for (const [name, starts, more] of [['another copy', old, {}], ['nothing', '/gone/cctether', {}], ['nothing, after setup', '/gone/cctether', { setup: true }]]) {
    writeFileSync(sb.unitPath, mine.replace(old, starts));
    moved();
    const { out } = more.setup ? await sb.setup({ yes: true, mode: 'ssh', port: nextPort, service: false }) : await sb.check();
    assert.match(out, new RegExp(`You wrote [\\s\\S]*systemctl --user restart cctether\\n[\\s\\S]*uses port ${sb.port}, but the settings say ${nextPort}\\. Restart it: systemctl --user restart cctether$`, 'm'), name);
    assert.doesNotMatch(out, /: cctether setup$/m, name);
  }
  // With a unit of setup's own it is setup again, which does both.
  writeFileSync(sb.unitPath, unit('/gone/cctether.js'));
  for (const r of [await sb.check(), await sb.setup({ yes: true, mode: 'ssh', port: nextPort, service: false })]) {
    assert.match(r.out, /The running service uses port \d+, but [^\n]*Restart it: cctether setup$/m);
    assert.doesNotMatch(r.out, /systemctl --user restart/);
  }
  writeFileSync(sb.P.config, settings);

  // What `systemctl --user edit` adds counts, as for systemd: here it mends the unit, here it breaks it.
  const edited = join(`${sb.unitPath}.d`, 'override.conf');
  mkdirSync(dirname(edited));
  writeFileSync(sb.unitPath, unit('/gone/cctether.js'));
  writeFileSync(edited, `[Service]\nExecStart=\nExecStart=${process.execPath} ${CLI} daemon --takeover\n`);
  assert.doesNotMatch((await sb.check()).out, /background service starts/);
  writeFileSync(sb.unitPath, unit(CLI));
  writeFileSync(edited, '[Service]\nExecStart=\nExecStart=/gone/cctether daemon\n');
  const broken = await sb.check();
  assert.match(broken.out, /doesn’t exist any more: \/gone\/cctether\./);
  assert.ok(broken.out.includes(`You wrote ${edited} yourself`), 'setup can’t put that right');
  writeFileSync(edited, '[Service]\nNice=5\n');
  assert.doesNotMatch((await sb.check()).out, /background service starts/);

  // The unit of other settings is none of its business. A folder can be written in more ways than setup's.
  const broke = (line) => writeFileSync(sb.unitPath, `[Service]\n${line}\nExecStart=/gone/cctether daemon\n`);
  writeFileSync(sb.unitPath, unit('/gone/cctether.js').replaceAll(sb.dir, '/other/settings'));
  assert.doesNotMatch((await sb.check()).out, /background service starts/);
  broke('Environment=CCTETHER_HOME=/other/settings');
  assert.doesNotMatch((await sb.check()).out, /background service starts/);
  broke(`Environment=CCTETHER_HOME=${sb.dir}`);
  assert.match((await sb.check()).out, /background service starts/);
  // Also if it is `systemctl --user edit` that says so: here it takes the unit away from these settings, here it gives it to them.
  writeFileSync(edited, '[Service]\nEnvironment=CCTETHER_HOME=/other/settings\n');
  assert.doesNotMatch((await sb.check()).out, /background service starts/);
  broke('Environment=CCTETHER_HOME=/other/settings');
  writeFileSync(edited, `[Service]\nEnvironment=\nEnvironment=CCTETHER_HOME=${sb.dir}\n`);
  assert.match((await sb.check()).out, /background service starts/);
});

test('a unit of setup’s that names no folder any more is the one for the default settings, not for these', async (t) => {
  const sb = await sandbox(t, { linger: true });
  assert.equal((await sb.setup({ yes: true, mode: 'ssh' })).code, 0);
  const unit = readFileSync(sb.unitPath, 'utf8').replace(/^Environment=.*\n/m, '').replace(CLI, '/gone/cctether.js');
  writeFileSync(sb.unitPath, unit);
  const before = sb.calls.filter((c) => / (start|restart) cctether$/.test(c)).length;
  const r = await sb.setup({ yes: true, mode: 'ssh' });
  assert.match(r.out, /cctether\.service/);
  assert.equal(readFileSync(sb.unitPath, 'utf8'), unit, r.out);
  assert.equal(sb.calls.filter((c) => / (start|restart) cctether$/.test(c)).length, before);
});

test('a service that uses other settings by a change of the user’s is left alone, and so is a unit that can’t be read', async (t) => {
  const sb = await sandbox(t, { linger: true });
  assert.equal((await sb.setup({ yes: true, mode: 'ssh' })).code, 0);
  const edited = join(`${sb.unitPath}.d`, 'override.conf');
  mkdirSync(dirname(edited));
  const was = readFileSync(sb.unitPath, 'utf8');
  const started = () => sb.calls.filter((c) => / (start|restart|enable) cctether$/.test(c)).length;
  const before = started();
  const old = was.replace(CLI, '/gone/cctether.js'); // setup's own, so that it would write it anew
  for (const [opts, change] of [[{ yes: true }, 'Environment=CCTETHER_HOME=/other/settings'], [{ yes: true }, 'Environment=CCTETHER_HOME=%t/x'], [{ yes: true }, 'Environment='],
    // (Ways to write it that systemd takes, too.)
    [{ yes: true }, '  \tEnvironment = CCTETHER_HOME=/other/settings'], [{ yes: true }, '  Environment='], [{ yes: true }, 'Environment= \\\n# where they are\n  CCTETHER_HOME=/other/settings']]) {
    writeFileSync(sb.unitPath, old);
    writeFileSync(join(`${sb.unitPath}.d`, '10-first.conf'), '[Service]\nNice=5\n');
    writeFileSync(edited, `[Service]\n${change}\n`);
    const r = await sb.setup({ mode: 'ssh', ...opts });
    assert.equal(r.code, 1, r.out);
    assert.ok(r.out.includes(`✗ The background service was left alone: by ${edited} it doesn’t use the settings in ${sb.dir}`), r.out);
    assert.equal(readFileSync(sb.unitPath, 'utf8'), old);
  }
  // The port is not taken for one that step 4 will put right.
  await adminRequest(sb.P.socket, { cmd: 'status' }).then((s) => assert.ok(s.ok));
  rmSync(sb.P.socket);
  const stuck = await sb.setup({ yes: true, mode: 'ssh' });
  assert.equal(stuck.code, 1, stuck.out);
  assert.equal(started(), before);
  // A change that names the same settings, or none, is no reason.
  for (const change of [`Environment=CCTETHER_HOME=${sb.dir}`, 'Nice=5']) {
    writeFileSync(edited, `[Service]\n${change}\n`);
    const r = await sb.setup({ yes: true, mode: 'ssh' });
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(sb.unitPath, 'utf8'), was);
  }

  if (process.getuid?.() === 0) return; // root can read everything
  writeFileSync(sb.unitPath, '[Service]\nExecStart=/my/own\n');
  chmodSync(sb.unitPath, 0o200);
  const after = started();
  const r = await sb.setup({ yes: true, mode: 'ssh' }).finally(() => chmodSync(sb.unitPath, 0o600));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /✗ There is a \S+cctether\.service, but it can’t be read \(EACCES[^\n]*\)\. setup left it alone\./);
  assert.equal(readFileSync(sb.unitPath, 'utf8'), '[Service]\nExecStart=/my/own\n');

  // Nor is it known what a change says that can't be read, or whether there is one.
  writeFileSync(sb.unitPath, old);
  for (const [path, mode] of [[edited, 0o200], [dirname(edited), 0o300]]) {
    writeFileSync(edited, '[Service]\nEnvironment=CCTETHER_HOME=/other/settings\n');
    const { mode: normal } = statSync(path);
    chmodSync(path, mode);
    const r = await sb.setup({ yes: true, mode: 'ssh' }).finally(() => chmodSync(path, normal));
    assert.equal(r.code, 1, r.out);
    assert.ok(r.out.includes(`✗ There is a ${path}, but it can’t be read (EACCES`), r.out);
    assert.equal(readFileSync(sb.unitPath, 'utf8'), old);
    assert.equal(started(), after);
    // The port, too, is not taken for one that step 4 will put right; and check says nothing of the unit.
    chmodSync(path, mode);
    const c = await sb.check().finally(() => chmodSync(path, normal));
    assert.doesNotMatch(c.out, /background service starts/);
  }
  // A link to a file that is gone sets nothing: systemd goes past it as well.
  rmSync(edited);
  symlinkSync('/gone/override.conf', edited);
  assert.equal((await sb.setup({ yes: true, mode: 'ssh' })).code, 0);
  assert.equal(readFileSync(sb.unitPath, 'utf8'), was);
});

test('check knows a unit that names no folder, like the one in deploy/, for the default one', async (t) => {
  const sb = await sandbox(t, { claude: false });
  const dir = join(sb.env.XDG_CONFIG_HOME, 'cctether');
  mkdirSync(dirname(sb.unitPath), { recursive: true });
  writeFileSync(sb.unitPath, readFileSync(join(PACKAGE, '..', 'deploy', 'cctether.service'), 'utf8').replace(/^ExecStart=\S+/m, 'ExecStart=/gone/cctether'));
  const o = { dir, env: { ...sb.env, CCTETHER_HOME: '' } };
  initConfig(dir, { port: sb.port });
  assert.match((await sb.check(o)).out, /isn’t running\.\n[^\n]*doesn’t exist any more: \/gone\/cctether\.[\s\S]*You wrote/);
  // Settings in another folder have nothing to do with it.
  assert.equal((await sb.setup({ yes: true, mode: 'ssh', service: false })).code, 0);
  assert.doesNotMatch((await sb.check()).out, /background service starts/);
});

test('check: Claude Code starting another copy, or nothing', async (t) => {
  const sb = await sandbox(t, { systemd: false });
  const withVolta = { ...sb.env, VOLTA_HOME: dirname(dirname(process.execPath)) };
  assert.match((await sb.check()).out, /Not set up yet\. Run: cctether setup$/m);
  assert.match((await sb.check({ env: withVolta })).out, /Not set up yet\. Run: npx cctether@latest setup$/m);
  assert.equal((await sb.setup({ yes: true, mode: 'local' })).code, 0);
  const set = (command, args, env = { CCTETHER_HOME: sb.dir }) => writeFileSync(sb.claudeJson, JSON.stringify({ mcpServers: { cctether: { type: 'stdio', command, args, env } } }));
  const old = copyOf(sb.root, 'v22', '0.10.1');

  set(process.execPath, [old, 'mcp']);
  const other = await sb.check({ version: '99.0.0' });
  assert.equal(other.code, 0);
  assert.ok(other.out.includes(`! Claude Code starts another copy of cctether: ${old} (version 0.10.1). This one is version 99.0.0. To put it right, run: cctether setup`), other.out);
  assert.doesNotMatch(other.out, /cctether stop/, 'the next service would be started from the same old copy');
  assert.match((await sb.check({ version: '99.0.0', env: withVolta })).out, /run: npx cctether@latest setup/);

  set('/gone/v22/bin/cctether', ['mcp']);
  const gone = await sb.check();
  assert.equal(gone.code, 1);
  assert.match(gone.out, /✗ Claude Code can’t start cctether: \/gone\/v22\/bin\/cctether doesn’t exist any more\. To put it right, run: cctether setup/);

  for (const [command, args, env] of [
    [join(sb.root, 'global', 'bin', 'cctether'), ['mcp']], ['npx', ['cctether', 'mcp']], ['/gone/cctether', ['mcp'], { CCTETHER_HOME: '/other' }], ['/gone/cctether', ['mcp'], {}],
  ]) {
    set(command, args, env);
    assert.doesNotMatch((await sb.check()).out, /Claude Code/, `${command}: this copy, can’t tell, or for other settings`);
  }
  assert.match((await sb.check({ version: '99.0.0' })).out, /Restart it to update: cctether stop/);
});

test('setup says that a background service stays when the answer is no', async (t) => {
  const sb = await sandbox(t, { claude: false, linger: true });
  assert.match((await sb.setup({ yes: true, mode: 'local' })).out, /✓ No background service\./);
  assert.equal((await sb.setup({ yes: true, mode: 'ssh' })).code, 0);
  const unit = readFileSync(sb.unitPath, 'utf8');
  for (const r of [await sb.setup({ mode: 'ssh' }, ['n']), await sb.setup({ yes: true, mode: 'ssh', service: false })]) {
    assert.doesNotMatch(r.out, /✓ No background service/);
    assert.ok(r.out.includes(`The one you already have stays as it is: ${sb.unitPath}`), r.out);
    assert.match(r.out, /systemctl --user disable --now cctether\n\s+rm \S+cctether\.service/);
    assert.equal(readFileSync(sb.unitPath, 'utf8'), unit);
  }
});

// --- the pieces -----------------------------------------------------------------------------

test('the command of a service unit is read as systemd reads it', () => {
  const odd = { nodePath: '/opt/node 22/bin/no"de', cliPath: '/h/100%/$x/a\\b/cctether.js', configDir: '/h/c', socketPath: '/h/c/s' };
  assert.deepEqual(unitCommand(renderUnit(odd)), [odd.nodePath, odd.cliPath, 'daemon', '--takeover']);
  const of = (line, env = {}) => unitCommand(`[Service]\n${line}\nRestart=always\n`, env);
  assert.deepEqual(of('ExecStart=%h/.local/bin/cctether daemon --takeover'), [join(homedir(), '.local/bin/cctether'), 'daemon', '--takeover']);
  assert.deepEqual(of('ExecStart=-/usr/bin/env cctether daemon'), ['/usr/bin/env', 'cctether', 'daemon']);
  assert.deepEqual(of("ExecStart = '/a b/cctether' daemon"), ['/a b/cctether', 'daemon']);
  assert.deepEqual(of('ExecStart=/a/node \\\n  /a/cctether daemon'), ['/a/node', '/a/cctether', 'daemon']);
  assert.deepEqual(of('ExecStart=/first\nExecStart=\nExecStart=/last daemon'), ['/last', 'daemon']);
  assert.deepEqual(of('ExecStart=${NODE} /a/%i/cctether "/a\\x20b"'), [null, null, null], 'what can’t be told isn’t guessed');
  assert.deepEqual(of('ExecStartPre=/bin/true'), []);
  const home = (line) => unitConfigDir(`[Service]\n${line}\nExecStart=/n /c daemon\n`);
  assert.equal(home('Environment=PATH=/usr/bin'), null);
  assert.equal(home('Environment=CCTETHER_HOME=/x/$c'), '/x/$c');
  assert.equal(home('Environment=A=1 "CCTETHER_HOME=/a \\"b\\" 5%%" B=2'), '/a "b" 5%');
  assert.equal(home('Environment=CCTETHER_HOME=/first\nEnvironment = CCTETHER_HOME=%h/c'), join(homedir(), 'c'), 'the last one counts');
  assert.equal(home('Environment=A=1 \\\n  CCTETHER_HOME=/other'), '/other');
  assert.equal(home('Environment=CCTETHER_HOME=/first\nEnvironment=CCTETHER_HOME='), null, 'set to nothing: the default one');
  assert.equal(home('Environment=CCTETHER_HOME=/first\nEnvironment=\nEnvironment=A=1'), null, 'an empty line takes back all before it');
  for (const dir of ['%t/cctether', '/a\\x20b']) {
    const unit = `[Service]\nEnvironment=CCTETHER_HOME=${dir}\nExecStart=/n /c daemon\n`;
    assert.equal(unitServes(unit, join(homedir(), '.config/cctether'), {}), false, `${dir} is not the default one`);
  }
});

test('checkCommand, setupsOwn and setupCommand: when in doubt, nothing is said and nothing is replaced', (t) => {
  const l = layout(t);
  const me = { cliPath: CLI, version: VERSION };
  assert.equal(checkCommand([process.execPath, CLI, 'daemon'], me), null);
  assert.equal(checkCommand([], me), null);
  assert.equal(checkCommand([null, null], me), null);
  assert.equal(checkCommand(['cctether', 'mcp'], me), null);
  const wrapper = l.script('bin/cctether', '#!/bin/sh\n');
  assert.equal(checkCommand([wrapper, 'mcp'], me), null, 'a program of that name that isn’t the package');
  assert.deepEqual(checkCommand([l.link('dangling/cctether', 'nowhere'), 'mcp'], me), { gone: l.at('dangling/cctether') });
  const same = copyOf(l.root, 'same', VERSION);
  assert.deepEqual(checkCommand([same, 'mcp'], me), { other: same, version: VERSION });
  const npx = copyOf(l.root, '_npx/1/node_modules/cctether', VERSION);
  assert.equal(checkCommand([same, 'mcp'], { cliPath: npx, version: VERSION }), null, 'npx cctether check: the installed one is as good');
  const volta = copyOf(l.root, '.volta/tools/image/packages/cctether', VERSION);
  assert.equal(checkCommand([same, 'mcp'], { cliPath: volta, version: VERSION, env: {} }), null, 'Volta: setup never makes this copy the registered one');
  assert.equal(checkCommand([same, 'mcp'], { cliPath: volta, version: '99.0.0', env: {} }).version, VERSION);
  assert.deepEqual(checkCommand([copyOf(l.root, 'old', '0.1.0'), 'mcp'], { cliPath: npx, version: VERSION }).version, '0.1.0');

  const e = (command, args, env = {}, more = {}) => setupsOwn({ type: 'stdio', command, args, env, ...more }, {});
  assert.deepEqual(e('/a/cctether', ['mcp']), { node: undefined, cctether: '/a/cctether' });
  assert.deepEqual(e('/a/node', ['/b/cctether.js', 'mcp']), { node: '/a/node', cctether: '/b/cctether.js' });
  for (const no of [
    e('/a/cctether.js', ['mcp']),
    e('cctether', ['mcp']), e('/a/cctether', []), e('/a/cctether', ['daemon']), e('/a/bun', ['/a/cctether', 'mcp']), e('/a/node', ['--inspect', '/a/cctether', 'mcp']),
    e('/a/node', ['/a/node', '/a/cctether', 'mcp']), e('/a/node', ['mcp']), e('/a/cctether', ['mcp'], { A: '1' }), e('/a/cctether', ['mcp'], {}, { timeout: 1 }), e('/a/cctether', ['mcp'], {}, { type: 'sse' }),
    e(undefined, ['mcp']), e('/a/cctether', 'mcp'),
  ]) assert.equal(no, null);

  assert.equal(setupCommand(CLI, {}, '/usr/bin/node'), 'cctether setup');
  assert.equal(setupCommand(npx, {}, '/usr/bin/node'), 'npx cctether@latest setup');
  assert.equal(setupCommand('/home/u/.volta/tools/image/packages/cctether/lib/node_modules/cctether/bin/cctether.js', {}, '/usr/bin/node'), 'npx cctether@latest setup');
  assert.equal(setupCommand(CLI, { VOLTA_HOME: '/v' }, '/v/tools/image/node/24.0.0/bin/node'), 'npx cctether@latest setup');
  assert.equal(setupCommand(CLI, { VOLTA_HOME: '/v' }, '/vv/bin/node'), 'cctether setup');
  assert.ok(UNIT_HEADER.startsWith('#'));
});
