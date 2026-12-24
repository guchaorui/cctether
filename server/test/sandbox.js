// A sandbox for `cctether setup` and `cctether check`: everything outside is temporary or a stand-in.

import { createServer } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep, until } from './helpers.js';
import { runSetup, runCheck } from '../src/setup.js';
import { paths } from '../src/config.js';
import { adminRequest } from '../src/control.js';
import { spawnDaemon } from '../src/shim.js';

export const CLI = fileURLToPath(new URL('../bin/cctether.js', import.meta.url));
export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

/**
 * A sandbox: temp config dir, temp XDG_CONFIG_HOME for the unit file, temp Claude config, and a
 * fake `run` that records calls. systemctl start/restart really starts a daemon (from this source
 * tree), so the check step has something to talk to.
 * @param {(args: string[]) => boolean} [o.claudeFails]  makes that call of `claude mcp` fail
 */
export async function sandbox(t, { claude = true, systemd = true, linger = false, failSandbox = false, failStart = false, claudeFails = () => false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cct-setup-'));
  const dir = join(root, 'h');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  if (claude) { writeFileSync(join(bin, 'claude'), '#!/bin/sh\n', { mode: 0o755 }); }
  const env = {
    PATH: bin, CCTETHER_HOME: dir, XDG_CONFIG_HOME: join(root, 'xdg'), CLAUDE_CONFIG_DIR: join(root, 'claude'), LANG: 'C.UTF-8',
  };
  mkdirSync(env.CLAUDE_CONFIG_DIR);
  // The installed command, in a folder without a `node` of its own.
  const binPath = join(root, 'global', 'bin', 'cctether');
  mkdirSync(join(root, 'global', 'bin'), { recursive: true });
  symlinkSync(CLI, binPath);
  const port = await freePort();
  const calls = [];
  const P = paths(dir, env);
  let active = false;
  let mainPid = null;
  let looping = false; // systemd tries to start it again and again
  let sandboxRejected = failSandbox;
  let lastStatus = 0;
  const unitPath = join(env.XDG_CONFIG_HOME, 'systemd', 'user', 'cctether.service');
  const claudeJson = join(env.CLAUDE_CONFIG_DIR, '.claude.json');
  const readClaude = () => { try { return JSON.parse(readFileSync(claudeJson, 'utf8')); } catch { return { mcpServers: {} }; } };

  const startService = () => {
    const unit = readFileSync(unitPath, 'utf8');
    if (failStart) return { status: 1, stdout: '', stderr: 'Job for cctether.service failed.' };
    if (sandboxRejected && unit.includes('ProtectSystem')) { lastStatus = 226; return { status: 1, stdout: '', stderr: 'Job failed.' }; }
    // Like the unit setup writes: --takeover, so it replaces a copy started elsewhere.
    mainPid = spawnDaemon(P, CLI, { ...process.env, ...env }, ['--takeover']);
    active = true;
    lastStatus = 0;
    return { status: 0, stdout: '', stderr: '' };
  };

  const runFn = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
    if (cmd === 'systemctl') {
      if (!systemd) return { status: 1, stdout: '', stderr: 'Failed to connect to bus' };
      const a = args.slice(1);
      if (a[0] === 'show-environment' || a[0] === 'daemon-reload' || a[0] === 'reset-failed') return ok();
      if (a[0] === 'is-active') return ok(active ? 'active\n' : looping ? 'activating\n' : 'inactive\n');
      if (a[0] === 'show') return ok(a.includes('MainPID') ? `${active ? mainPid : 0}\n` : `${lastStatus}\n`);
      if (a[0] === 'enable') return ok();
      if (a[0] === 'start') return active || looping ? ok() : startService();
      if (a[0] === 'restart') {
        if (active) try { process.kill(mainPid); } catch {} // like systemd: also if its control socket is gone
        looping = false;
        return startService();
      }
    }
    if (cmd === 'loginctl') return args[0] === 'show-user' ? ok(linger ? 'yes\n' : 'no\n') : { status: 1, stdout: '', stderr: 'denied' };
    if (cmd === 'claude') {
      if (claudeFails(args.slice(1))) return { status: 1, stdout: '', stderr: `claude ${args[1]} broke\nmore of it` };
      const cfg = readClaude();
      if (args[1] === 'add-json') {
        if (cfg.mcpServers.cctether) return { status: 1, stdout: '', stderr: 'MCP server cctether already exists in user config' };
        cfg.mcpServers.cctether = JSON.parse(args.at(-1));
        writeFileSync(claudeJson, JSON.stringify(cfg));
        return ok('Added');
      }
      if (args[1] === 'add') {
        if (cfg.mcpServers.cctether) return { status: 1, stdout: '', stderr: 'MCP server cctether already exists in user config' };
        const dd = args.indexOf('--');
        const e = args.indexOf('-e');
        cfg.mcpServers.cctether = { type: 'stdio', command: args[dd + 1], args: args.slice(dd + 2), env: e > 0 ? Object.fromEntries([args[e + 1].split('=')]) : {} };
        writeFileSync(claudeJson, JSON.stringify(cfg));
        return ok('Added');
      }
      if (args[1] === 'remove' && !cfg.mcpServers.cctether) return { status: 1, stdout: '', stderr: 'No MCP server named "cctether" in user scope' };
      if (args[1] === 'remove') { delete cfg.mcpServers.cctether; writeFileSync(claudeJson, JSON.stringify(cfg)); return ok(); }
    }
    if (cmd === 'npm') return { status: 1, stdout: '', stderr: 'no npm in tests' };
    return { status: 127, stdout: '', stderr: `${cmd}: not found` };
  };

  t.after(async () => {
    await adminRequest(P.socket, { cmd: 'stop' });
    await sleep(200);
    rmSync(root, { recursive: true, force: true });
  });

  return {
    root, dir, env, port, calls, P, unitPath, claudeJson, readClaude,
    get active() { return active; },
    get mainPid() { return mainPid; },
    /** The service went away, and systemd can't get it to run again. */
    async crashLoop() {
      active = false;
      looping = true;
      await adminRequest(P.socket, { cmd: 'stop' });
      await until(async () => !(await adminRequest(P.socket, { cmd: 'status' }, 500))?.ok);
    },
    async setup(opts = {}, answers = [], extra = {}) {
      const lines = [];
      const prompts = [];
      const code = await runSetup({
        dir, version: VERSION, cliPath: CLI, opts: { port, ...opts }, env, platform: 'linux', runFn,
        write: (l) => lines.push(l), interactive: true, showCode: true,
        ask: async (p) => { prompts.push(p); if (!answers.length) throw new Error(`unexpected question: ${p}`); const a = answers.shift(); return typeof a === 'function' ? a() : a; },
        self: { kind: 'installed', binPath, cliPath: CLI, onPath: true },
        ...extra,
      });
      // A failed test prints `out`: the connection code (of the sandbox) isn't in it, only in `lines`.
      return { code, out: hideCode(lines), lines, prompts };
    },
    async check(o = {}) {
      const lines = [];
      const code = await runCheck({ dir, version: VERSION, cliPath: CLI, write: (l) => lines.push(l), env, runFn, ...o });
      return { code, out: hideCode(lines) };
    },
  };
}

const hideCode = (lines) => lines.map((l) => l.replace(/cctether1:\S+/, '(connection code)')).join('\n');
