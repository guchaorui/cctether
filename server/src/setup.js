// `cctether setup` (SPEC §8.1): install, key, how the browser connects, background service,
// Claude Code registration, a self-check, and the connection code. Safe to run again: finished steps
// are reported and skipped, the key is never replaced (that's `cctether rotate`), and a service unit
// or Claude Code entry that setup didn't write is only replaced when the user says so.

import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, constants as fsc } from 'node:fs';
import { open, statfs } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  DEFAULT_PORT, WS_PATH, configDir, paths, loadConfig, initConfig, saveConfig, serverUrl, localUrl, isValidServerUrl,
} from './config.js';
import { encodePairingCode, keyFingerprint } from './pairing.js';
import { adminRequest } from './control.js';
import { spawnDaemon } from './shim.js';
import { checkAddress, explainCheck } from './check.js';
import { createText, pickLanguage } from './text.js';
import { uploadsDir } from './uploads.js';
import { savedDir } from './saved.js';
import * as sys from './system.js';

const MODES = ['local', 'ssh', 'https'];

/** ANSI styling, only when writing to a terminal that wants colour. */
export function createStyle(enabled) {
  const wrap = (code) => (s) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  const bold = wrap('1'), dim = wrap('2'), green = wrap('32'), red = wrap('31'), yellow = wrap('33'), cyan = wrap('36');
  return { bold, dim, green, red, yellow, cyan, ok: green('✓'), bad: red('✗'), warn: yellow('!'), dot: dim('·') };
}

/** The left margin of what setup and check print. */
const BODY = '     ';

/** Text shared by setup and check: prints lines with a fixed left margin. */
export function createPrinter(write, style) {
  return {
    blank: () => write(''),
    title: (s, sub) => { write(''); write(`  ${style.bold(s)}`); if (sub) write(`  ${style.dim(sub)}`); },
    step: (n, s) => { write(''); write(`  ${style.cyan(String(n))}  ${style.bold(s)}`); },
    line: (s) => { for (const l of String(s).split('\n')) write(l ? BODY + l : ''); },
    code: (s) => { for (const l of String(s).split('\n')) write(l ? BODY + '  ' + style.dim(l) : ''); },
    raw: write,
  };
}

/** The config folder cctether uses when nothing is set (what a service or Claude Code would get). */
const defaultConfigDir = () => join(homedir(), '.config', 'cctether');
/** What setup sets for cctether in Claude Code's entry: the settings in `dir`, unless they are the default ones. */
const entryEnvOf = (dir) => (dir === defaultConfigDir() ? {} : { CCTETHER_HOME: dir });

/**
 * @param {object} c
 * @param {string} c.dir           config directory
 * @param {string} c.version
 * @param {string} c.cliPath       bin/cctether.js of this copy
 * @param {object} c.opts          parsed flags: yes, mode, url, port, lang, install, service, mcp
 * @param {(line: string) => void} c.write
 * @param {(prompt: string) => Promise<string>} c.ask   reads one answer (not used with --yes)
 * @param {boolean} c.interactive  stdin and stdout are a terminal
 * @param {boolean} [c.showCode]   print the connection code (only when the output is a terminal)
 * @param {boolean} [c.color]
 * @param {object} [c.env]
 * @param {string} [c.platform]
 * @param {Function} [c.runFn]     sys.run replacement (tests)
 * @param {object} [c.self]        locateSelf() result (tests)
 * @param {Function} [c.startDaemon] (P, cliPath, env) => void
 * @returns {Promise<number>} exit code: 0 done, 1 something failed, 2 bad input
 */
export async function runSetup(c) {
  const env = c.env ?? process.env;
  const platform = c.platform ?? process.platform;
  const baseRun = c.runFn ?? sys.run;
  const runFn = (cmd, args, o = {}) => baseRun(cmd, args, { env, ...o });
  const opts = c.opts ?? {};
  const style = createStyle(!!c.color);
  const t = createText(pickLanguage(opts.lang, env), style);
  const out = createPrinter(c.write, style);
  const startDaemon = c.startDaemon ?? spawnDaemon;
  const P = paths(c.dir, env);
  const setupHow = sys.setupCommand(c.cliPath, env);

  if (platform === 'win32') {
    c.write(t('setup.windows'));
    return 1;
  }
  if (!opts.yes && !c.interactive) {
    c.write(t('setup.needTty'));
    return 2;
  }

  // Check the flags before changing anything.
  let mode = opts.mode ?? (opts.url ? (isLocalUrl(opts.url) ? 'local' : 'https') : null);
  let flagUrl = null;
  if (opts.url !== undefined) {
    if (mode === 'https') {
      flagUrl = normalizePublicUrl(opts.url);
      if (!flagUrl || !isValidServerUrl(flagUrl.url)) {
        c.write(t('mode.https.invalid'));
        return 2;
      }
    } else if (isLocalUrl(opts.url) && isValidServerUrl(opts.url)) flagUrl = { url: opts.url };
  }
  if (opts.yes && mode === 'https' && !flagUrl) {
    const prev = safeLoadConfig(c.dir)?.publicUrl;
    if (!prev || isLocalUrl(prev)) {
      c.write(t('setup.needUrl'));
      return 2;
    }
  }

  /** Ask yes/no. With --yes, answer `yesAnswer` (default: the same as the default). */
  const yn = async (question, def, yesAnswer = def) => {
    if (opts.yes) return yesAnswer;
    for (let tries = 0; ; tries++) {
      if (tries >= MAX_TRIES) throw new TooManyTries();
      const a = (await c.ask(`${BODY_PROMPT(style)}${question.replace(/\n/g, `\n${BODY}`)} ${style.dim(`[${def ? t('setup.yes') : t('setup.no')}]`)} `)).trim().toLowerCase();
      if (!a) return def;
      if (['y', 'yes', '是', '好', '要'].includes(a)) return true;
      if (['n', 'no', '否', '不', '不要'].includes(a)) return false;
    }
  };
  try {
    return await steps();
  } catch (e) {
    if (e?.code === 'input_ended') {
      out.line(t('setup.inputEnded'));
      return 2;
    }
    if (!(e instanceof TooManyTries)) throw e;
    out.line(t('setup.tooManyTries'));
    return 2;
  }

  async function steps() {
    let problems = false;

    out.title(t('setup.title'), t('setup.tagline'));

    // 1. Install ------------------------------------------------------------------------------
    out.step(1, t('step.install'));
    let self = c.self ?? sys.locateSelf({ cliPath: c.cliPath, env, runFn });
    if (self.kind === 'npx') {
      if (opts.install === false) {
        out.line(t('install.noInstall'));
        return 1;
      }
      self = await installFromNpx({ c, t, out, yn, runFn, env });
      if (!self) return 1;
    } else if (self.kind === 'installed') {
      out.line(t('install.ok', { version: c.version, path: self.binPath }));
      if (!self.onPath) out.line(t('install.notOnPath', { dir: dirname(self.binPath) }));
    } else {
      out.line(t('install.checkout', { path: dirname(dirname(self.cliPath)) }));
    }

    // 2. Key ----------------------------------------------------------------------------------
    out.step(2, t('step.key'));
    // Before anything is saved or asked: a service that runs well stays as it is.
    const before = loadConfig(c.dir);
    const wantedPort = opts.port ?? before?.port ?? DEFAULT_PORT;
    if (await portTaken(P, wantedPort) && !(await step4MayHelp({ P, env, runFn, opts }))) {
      out.line(await portTakenText(t, { P, cfg: before, port: wantedPort, env, runFn, how: setupHow }));
      return 1;
    }
    let { cfg, created } = initConfig(c.dir, { port: opts.port });
    if (opts.port !== undefined && opts.port !== cfg.port) {
      cfg.port = opts.port;
      saveConfig(c.dir, cfg);
    }
    out.line(t(created ? 'key.created' : 'key.exists', { fp: keyFingerprint(cfg.key), path: P.config }));

    // 3. How the browser connects -------------------------------------------------------------
    out.step(3, t('step.mode'));
    const unitPath = sys.unitFile(env);
    const hadUnit = existsSync(unitPath);
    let asked = false;
    if (!mode) {
      const current = cfg.publicUrl && !isLocalUrl(cfg.publicUrl) ? 'https' : hadUnit ? 'ssh' : 'local';
      if (opts.yes) mode = current;
      else {
        asked = true;
        MODES.forEach((m, i) => out.line(`${style.cyan(`${i + 1})`)} ${t(`mode.${m}`)}`));
        const def = MODES.indexOf(current) + 1;
        for (let tries = 0; ; tries++) {
          if (tries >= MAX_TRIES) throw new TooManyTries();
          const a = (await c.ask(`${BODY_PROMPT(style)}${t('mode.choose')} ${style.dim(`[${def}]`)}: `)).trim();
          const n = a ? Number(a) : def;
          if (n >= 1 && n <= 3) { mode = MODES[n - 1]; break; }
          out.line(t('mode.invalid'));
        }
      }
    }
    if (!asked) out.line(`${style.cyan('→')} ${t(`mode.${mode}`)}`);

    let publicUrl;
    if (mode === 'https') {
      const previous = cfg.publicUrl && !isLocalUrl(cfg.publicUrl) ? cfg.publicUrl : null;
      let fixed = flagUrl;
      for (let tries = 0; !fixed; tries++) {
        if (tries >= MAX_TRIES) throw new TooManyTries();
        const a = opts.yes ? previous : (await c.ask(`${BODY_PROMPT(style)}${t('mode.https.ask')}${previous ? ' ' + style.dim(`[${previous}]`) : ''}: `)).trim() || previous;
        if (!a) continue;
        fixed = normalizePublicUrl(a);
        if (!fixed || !isValidServerUrl(fixed.url)) {
          out.line(t('mode.https.invalid'));
          fixed = null;
        }
      }
      publicUrl = fixed.url;
      if (fixed.addedPath) out.line(t('mode.https.addedPath', { url: publicUrl }));
      else if (fixed.path !== WS_PATH) out.line(t('mode.https.otherPath', { path: fixed.path }));
    } else {
      // Same computer or SSH tunnel: the local address, or a local one given by hand (another port).
      publicUrl = flagUrl?.url ?? (cfg.publicUrl && isLocalUrl(cfg.publicUrl) ? cfg.publicUrl : null);
      if (publicUrl === localUrl(cfg)) publicUrl = null; // the usual one: not saved, so it follows a new --port
    }

    if (cfg.publicUrl !== publicUrl) {
      cfg.publicUrl = publicUrl;
      saveConfig(c.dir, cfg);
    }
    await adminRequest(P.socket, { cmd: 'reload' }); // a running service picks up the address
    const url = serverUrl(cfg);
    if (mode === 'local') out.line(t('mode.local.note', { url }));
    if (mode === 'local' && localPort(cfg) !== cfg.port) out.line(t('mode.local.otherPort', { port: cfg.port, cmd: localCommand(cfg, setupHow) }));
    if (mode === 'ssh') out.line(t('mode.ssh.note', { url, local: localPort(cfg), port: cfg.port }));
    if (mode === 'https') {
      const u = new URL(publicUrl);
      out.line(t('mode.https.proxy', { url: publicUrl, port: cfg.port }));
      out.blank();
      out.code(caddySnippet(u.host, u.pathname, cfg.port));
      out.blank();
      out.line(t('mode.https.more'));
    }

    // 4. Background service -------------------------------------------------------------------
    out.step(4, t('step.service'));
    let managed = false; // systemd runs our service
    if (platform === 'darwin') out.line(t('service.mac'));
    else if (platform !== 'linux' || !sys.systemdUserAvailable(runFn)) out.line(t('service.noSystemd'));
    else {
      const remote = mode !== 'local';
      const want = opts.service === false ? false
        : await yn(t(remote || hadUnit ? 'service.ask.remote' : 'service.ask.local'), remote || hadUnit);
      if (!want) out.line(hadUnit ? t('service.stays', { path: unitPath, rm: shellJoin(['rm', unitPath]) }) : t('service.skipped'));
      else {
        const r = await installService({ c, t, out, yn, runFn, env, P, self, unitPath, cfg, setupHow });
        managed = r.managed;
        if (!r.ok) problems = true;
      }
    }

    // 5. Claude Code --------------------------------------------------------------------------
    out.step(5, t('step.claude'));
    const cmd = sys.mcpCommand(self);
    const entryEnv = entryEnvOf(c.dir);
    const shown = shellJoin(cmd);
    const addLine = `claude mcp add -s user cctether${entryEnv.CCTETHER_HOME ? ` -e ${shellJoin([`CCTETHER_HOME=${c.dir}`])}` : ''} -- ${shown}`;
    if (opts.mcp === false) out.line(t('claude.skipped', { cmd: addLine }));
    else if (!sys.findOnPath('claude', env)) {
      const json = JSON.stringify({ command: cmd[0], args: cmd.slice(1), ...(entryEnv.CCTETHER_HOME ? { env: entryEnv } : {}) });
      out.line(t('claude.missing', { cmd: addLine, json }));
    } else if (!(await registerWithClaude({ t, out, yn, runFn, env, self, cmd, dir: c.dir, yes: !!opts.yes }))) {
      problems = true;
    } else {
      // Only once Claude Code has the tools: the note tells Claude to use them.
      await claudeMdStep({ t, out, yn, env, opts });
    }

    // 6. Check --------------------------------------------------------------------------------
    out.step(6, t('step.check'));
    const up = await ensureRunning({ t, out, runFn, env, P, cfg, version: c.version, self, managed, startDaemon, setupHow });
    if (!up) problems = true;
    else {
      const results = await checkUrls({ t, out, cfg, publicUrl: mode === 'https' ? publicUrl : null });
      if (!results.localOk) problems = true;
      if (mode === 'https' && !results.publicOk) {
        if (HAIRPIN_REASONS.has(results.publicReason)) out.line(style.dim(t('check.hairpin')));
        out.line(t('check.later'));
      }
      // Only a person at a terminal is asked; --yes never changes the folders.
      // An optional question: answers that make no sense, or the input ending (Ctrl+D), count as no.
      const ask = (q) => yn(q, true).catch(() => false);
      await uploadsReport({ t, out, style, P, dir: c.dir, ask: opts.yes ? null : ask });
    }

    // Connection code ------------------------------------------------------------------------
    cfg = loadConfig(c.dir) ?? cfg;
    out.blank();
    out.raw(`  ${style.bold(t(problems ? 'final.titleProblem' : 'final.title'))}`);
    out.line(`1. ${t('final.step1')}`);
    if (c.showCode) {
      out.line(`2. ${t('final.step2')}`);
      out.blank();
      out.raw(encodePairingCode(serverUrl(cfg), cfg.key));
      out.blank();
      out.line(t('final.secret'));
      out.line(style.dim(t('final.again')));
    } else {
      // Not a terminal (a script, a log, another program): the code is a secret, so it isn't printed.
      out.line(`2. ${t('final.step2.hidden')}`);
    }
    out.line(t('final.restart'));
    out.blank();
    return problems ? 1 : 0;
  }
}

/** Questions give up after this many answers that don't make sense (e.g. input that isn't a person). */
const MAX_TRIES = 10;
class TooManyTries extends Error {}

/** Failures that can come from a server that can't reach its own public address. */
const HAIRPIN_REASONS = new Set(['timeout', 'refused', 'closed', 'error']);

const BODY_PROMPT = (style) => `${BODY}${style.cyan('?')} `;

function isLocalUrl(u) {
  try {
    return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(u).hostname);
  } catch {
    return false;
  }
}

function safeLoadConfig(dir) {
  try { return loadConfig(dir); } catch { return null; }
}

/**
 * Accept "browser.example.com", "wss://browser.example.com" or a full URL. Adds /cctether when
 * there's no path and drops a trailing slash. Returns null for anything that isn't wss/https.
 */
export function normalizePublicUrl(input) {
  let s = String(input).trim();
  if (!s) return null;
  if (!/^[a-z]+:\/\//i.test(s)) s = `wss://${s}`;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol === 'https:') u = new URL(`wss:${s.slice(s.indexOf('//'))}`);
  if (u.protocol !== 'wss:') return null;
  let addedPath = false;
  if (u.pathname === '/' || u.pathname === '') {
    u.pathname = WS_PATH;
    addedPath = true;
  } else if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
    u.pathname = u.pathname.replace(/\/+$/, '');
  }
  return { url: u.toString(), path: u.pathname, addedPath };
}

/** A complete Caddy site block; a path other than /cctether is rewritten to it. */
export function caddySnippet(host, path, port) {
  return [
    `${host} {`,
    `\t@tether path ${path}`,
    '\thandle @tether {',
    ...(path !== WS_PATH ? [`\t\trewrite * ${WS_PATH}`] : []),
    `\t\treverse_proxy 127.0.0.1:${port}`,
    '\t}',
    '\thandle {',
    '\t\trespond 404',
    '\t}',
    '}',
  ].join('\n').replace(/\t/g, '    ');
}

/** Quote for display in a POSIX shell. */
export function shellJoin(argv) {
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
}

async function installFromNpx({ c, t, out, yn, runFn, env }) {
  // npx puts its own temporary copy first on PATH, so look in npm's global folder directly.
  const prefix = sys.npmGlobalPrefix(runFn);
  if (!prefix) {
    out.line(t('install.noNpm'));
    return null;
  }
  const binPath = join(prefix, 'bin', 'cctether');
  const describe = () => {
    const self = sys.locateSelf({ cliPath: binPath, env, runFn });
    return {
      kind: 'installed', binPath, pair: self.pair, cliPath: self.cliPath,
      onPath: sys.sameFile(sys.findOnPath('cctether', env, { skipNpx: true }) ?? '', binPath),
    };
  };
  const existingVersion = sys.versionAt(binPath);
  if (existingVersion === c.version) {
    out.line(t('install.npx.found', { version: c.version, path: binPath }));
    const found = describe();
    if (!found.onPath) out.line(t('install.notOnPath', { dir: dirname(binPath) }));
    return found;
  }
  // Before asking: a yes that can't be acted on is a wasted question.
  if (!sys.npmPrefixWritable(prefix)) {
    out.line(t('install.noWrite', { dir: prefix, version: c.version }));
    return null;
  }
  const ok = await yn(existingVersion
    ? t('install.npx.update', { old: existingVersion, path: binPath, version: c.version })
    : t('install.npx.ask', { version: c.version }), true);
  if (!ok) {
    out.line(t('install.declined'));
    return null;
  }
  out.line(t('install.running', { version: c.version }));
  const r = runFn('npm', ['install', '-g', `cctether@${c.version}`], { inherit: true, timeoutMs: 5 * 60_000 });
  if (r.status !== 0 || sys.versionAt(binPath) !== c.version) {
    out.line(t('install.failed', { code: r.status ?? '?' }));
    return null;
  }
  const installed = describe();
  out.line(t('install.done', { version: c.version, path: binPath }));
  if (!installed.onPath) out.line(t('install.notOnPath', { dir: dirname(binPath) }));
  return installed;
}

/** null: there is no such file. Throws if there is one that can't be read. */
function readText(path) {
  try { return readFileSync(path, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

/** Did setup write this unit, and for these settings? Only then may it be replaced without asking. */
const madeBySetup = (unit, dir, env) => unit.startsWith(sys.UNIT_HEADER) && sys.unitServes(unit, dir, env);

/**
 * Write and start the systemd user service. Returns { ok, managed }: managed means systemd now runs
 * this cctether; ok is false when something failed (a kept unit isn't a failure).
 */
async function installService({ c, t, out, yn, runFn, env, P, self, unitPath, cfg, setupHow }) {
  const [nodePath, cliPath] = sys.serviceCommand(self, { env });
  const unitArgs = { nodePath, cliPath, configDir: c.dir, socketPath: P.socket };
  let content;
  try {
    content = sys.renderUnit(unitArgs);
  } catch (e) {
    out.line(t('service.failed', { detail: e.message }));
    return { ok: false, managed: false };
  }
  let existing;
  try { existing = readText(unitPath); } catch (e) {
    out.line(t('service.unread', { path: unitPath, detail: e.message }));
    return { ok: false, managed: false };
  }
  // Then what is in the unit itself doesn't count, and a restart would be one of the service for the other settings.
  let elsewhere;
  try { elsewhere = sys.editElsewhere(c.dir, env); } catch (e) {
    out.line(t('service.unread', { path: e.path, detail: e.message }));
    return { ok: false, managed: false };
  }
  if (elsewhere) {
    out.line(t('service.edited', { path: elsewhere, current: c.dir }));
    return { ok: false, managed: false };
  }
  const st = await adminRequest(P.socket, { cmd: 'status' });
  const runs = sys.serviceActive(runFn) && !!st?.ok && st.version === c.version && st.pid === sys.serviceMainPid(runFn);
  // One without the sandbox was made below, where the system doesn't allow it. A service that runs
  // isn't stopped to try that again; it is tried when it has to start anyway, after an update.
  const changed = existing !== content && !(runs && existing === sys.renderUnit({ ...unitArgs, sandbox: false }));
  if (existing !== null && changed && !madeBySetup(existing, c.dir, env)) {
    const other = sys.unitDir(existing, env);
    const question = existing.startsWith(sys.UNIT_HEADER) && !other.includes('\0') // (then it can't be told which)
      ? t('service.otherDir', { path: unitPath, dir: other, current: c.dir }) : t('service.overwrite', { path: unitPath });
    if (!(await yn(question, false))) {
      out.line(t('service.kept', { path: unitPath }));
      return { ok: true, managed: false };
    }
  }
  if (changed) {
    mkdirSync(dirname(unitPath), { recursive: true });
    writeFileSync(unitPath, content);
  }
  runFn('systemctl', ['--user', 'daemon-reload']);
  runFn('systemctl', ['--user', 'enable', sys.UNIT_NAME]);

  if (changed || !runs) {
    // If Claude Code started a copy of the service, the one systemd starts takes over from it.
    // A unit that was there may be trying to start over and over (its files were gone) or have given
    // up: `start` would leave the first as it is, and be refused for the second.
    if (existing !== null) runFn('systemctl', ['--user', 'reset-failed', sys.UNIT_NAME]);
    let r = runFn('systemctl', ['--user', existing !== null ? 'restart' : 'start', sys.UNIT_NAME]);
    let up = r.status === 0 && await waitForManaged(P, cfg, runFn);
    if (!up && sys.serviceExitStatus(runFn) === 226) {
      // 226/NAMESPACE: this system doesn't allow the file-system sandbox for user services.
      writeFileSync(unitPath, sys.renderUnit({ ...unitArgs, sandbox: false }));
      runFn('systemctl', ['--user', 'daemon-reload']);
      runFn('systemctl', ['--user', 'reset-failed', sys.UNIT_NAME]);
      r = runFn('systemctl', ['--user', 'restart', sys.UNIT_NAME]);
      up = r.status === 0 && await waitForManaged(P, cfg, runFn);
    }
    if (!up) {
      const detail = (r.stderr || r.error?.message || '').trim().split('\n')[0] || `systemctl --user start ${sys.UNIT_NAME}`;
      out.line(t('service.failed', { detail }));
      if (await portTaken(P, cfg.port)) out.line(await portTakenText(t, { P, cfg, port: cfg.port, env, runFn, how: setupHow }));
      return { ok: false, managed: false };
    }
  }
  out.line(t('service.ok'));
  const user = userInfo().username;
  if (sys.lingerEnabled(runFn, user)) out.line(t('service.linger.ok'));
  else if (sys.tryEnableLinger(runFn) && sys.lingerEnabled(runFn, user)) out.line(t('service.linger.enabled'));
  else out.line(t('service.linger.need', { user }));
  return { ok: true, managed: true };
}

/** Add cctether to Claude Code. Returns false if it doesn't have a working one afterwards. */
async function registerWithClaude({ t, out, yn, runFn, env, self, cmd, dir, yes }) {
  const wantEnv = entryEnvOf(dir);
  const addArgs = ['mcp', 'add', '-s', 'user', 'cctether', ...Object.entries(wantEnv).flatMap(([k, v]) => ['-e', `${k}=${v}`]), '--', ...cmd];
  const failed = (r) => {
    out.line(t('claude.failed', { detail: firstLine(r) }));
    return false;
  };
  const current = sys.claudeRegistration(env);
  if (!current) {
    const r = runFn('claude', addArgs);
    if (r.status !== 0) return failed(r);
    out.line(t('claude.added'));
    return true;
  }
  const words = [current.command, ...current.args];
  if (isDeepStrictEqual(words, cmd) && (current.env.CCTETHER_HOME ?? null) === (wantEnv.CCTETHER_HOME ?? null)) {
    out.line(t('claude.same'));
    return true;
  }
  // The files of an entry that setup itself made, and nobody changed since.
  const own = sys.setupsOwn(current.raw, wantEnv);
  const old = shownEntry(current, own, !!env.CLAUDECODE);
  const gone = sys.checkCommand([current.command ?? null, ...current.args], { cliPath: self.cliPath, version: null })?.gone;
  const goneName = gone && shownFile(gone, current, own, !!env.CLAUDECODE);
  // The same cctether, only without its node: what setup registered before 0.11.0.
  const oldForm = own && !own.node && self.pair && sys.sameFile(own.cctether, self.cliPath);
  if (!oldForm && !(yes && own && gone)) {
    // Someone set this up differently on purpose, maybe: --yes doesn't replace it.
    if (yes) {
      out.line(gone ? t('claude.keptGone', { old, path: goneName }) : t('claude.keptYes', { old, new: shellJoin(cmd) }));
      return !gone;
    }
    if (gone) out.line(t('claude.isGone', { path: goneName }));
    if (!(await yn(t('claude.replace', { old, new: shellJoin(cmd) }), true))) {
      out.line(t('claude.kept'));
      return true;
    }
  }
  const r = await replaceRegistration({ runFn, env, addArgs, old: current.raw, dir });
  if (r.ok) out.line(oldForm ? t('claude.withNode') : own && gone ? t('claude.wasGone', { path: gone }) : t('claude.added'));
  else if (r.changed) out.line(t('claude.changed'));
  else if (r.saved) out.line(t(r.other ? 'claude.lostOther' : 'claude.lost', { detail: r.detail, path: r.saved, cmd: `claude mcp add-json -s user cctether "$(cat ${shellJoin([r.saved])})"` }));
  else out.line(t('claude.notReplaced', { detail: r.detail, old }));
  if (r.signal) process.kill(process.pid, r.signal);
  return r.ok;
}

/** What ends setup from outside: Ctrl-C, `kill`, and a terminal or SSH connection that is closed. */
const END_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

const firstLine = (r) => (r.stderr || r.stdout || r.error?.message || '').trim().split('\n')[0];

/**
 * A registration as setup shows it. An address or arguments that aren't setup's own can hold a password or a
 * token: what can be one in an address is left out, and what Claude Code would see (inClaude) is only what it starts.
 * @param {object | null} own  its files, if it is setup's own (setupsOwn)
 */
function shownEntry({ command, args, raw }, own, inClaude) {
  if (command === undefined) {
    let url;
    try { url = new URL(raw.url); } catch { return '?'; }
    return `${url.protocol}//${url.host}${inClaude ? (url.pathname === '/' ? '/' : '/…') : `${url.pathname}${url.search || url.hash ? '?…' : ''}`}`;
  }
  return inClaude && args.length && !own ? `${shellJoin([command])} …` : shellJoin([command, ...args]);
}

/** A file that a registration names, as setup and check show it by the same rule. */
const shownFile = (path, { command }, own, inClaude) => (inClaude && !own && path !== command ? `…/${basename(path)}` : path);

/** Write the old registration to a file of its own in `dir` (it can hold a token) and return its path. */
function setAside(old, dir) {
  for (let n = 1; ; n++) {
    const path = join(dir, `claude-code-entry${n > 1 ? `-${n}` : ''}.json`);
    try {
      writeFileSync(path, JSON.stringify(old) + '\n', { mode: 0o600, flag: 'wx' });
      return path;
    } catch (e) {
      if (e.code !== 'EEXIST' || n === 100) throw e; // (one that an earlier setup had to leave there stays)
    }
  }
}

/**
 * Put a new registration in the place of the old one. `claude mcp add` doesn't overwrite, so the old
 * one has to go first; if the new one can't be added then, the old one is put back. Until one of them
 * is there, a file has the old one: setup can be killed, or the disk be full.
 * @param {object} old  the old registration as it stands in Claude Code's file
 * @returns {Promise<{ ok: boolean, detail?: string, changed?: boolean, saved?: string, other?: boolean, signal?: string }>}
 *   changed: it is no longer the one that setup looked at, so nothing was done. saved: it could not be put
 *   back; this file has it. other: because there is another one by now. signal: one that came meanwhile and is
 *   still to be obeyed
 */
async function replaceRegistration({ runFn, env, addArgs, old, dir }) {
  // Nothing may end setup between taking away and putting back. (Ctrl-C and a closed terminal also
  // end the `claude` that is running: then the old one is put back.)
  let signal;
  const hold = (s) => { signal ??= s; };
  for (const s of END_SIGNALS) process.on(s, hold);
  const isOld = () => isDeepStrictEqual(sys.claudeRegistration(env)?.raw, old);
  const replace = async () => {
    let saved;
    try { saved = setAside(old, dir); } catch (e) { return { ok: false, detail: e.message }; }
    const done = (result) => {
      rmSync(saved, { force: true });
      return result;
    };
    if (!isOld()) return done({ ok: false, changed: true });
    runFn('claude', ['mcp', 'remove', '-s', 'user', 'cctether']);
    const r = runFn('claude', addArgs);
    if (r.status === 0) return done({ ok: true });
    const detail = firstLine(r);
    const back = ['mcp', 'add-json', '-s', 'user', 'cctether', JSON.stringify(old)];
    for (let i = 0; i < 3 && !sys.claudeRegistration(env); i++) {
      if (i) await sleep(500); // another Claude Code may have had the file
      runFn('claude', back);
    }
    if (isOld()) return done({ ok: false, detail });
    return { ok: false, detail, saved, other: !!sys.claudeRegistration(env) };
  };
  try {
    const result = await replace();
    // One that came while `claude` ran is told in the next turn of the event loop: this lets a whole one pass.
    for (let i = 0; i < 2; i++) await new Promise(setImmediate);
    return { ...result, signal };
  } finally {
    for (const s of END_SIGNALS) process.off(s, hold);
  }
}

/** Optionally tell Claude, in its personal CLAUDE.md, to use cctether for browser tasks by itself. */
async function claudeMdStep({ t, out, yn, env, opts }) {
  if (opts.claudeMd === false) return;
  const path = sys.claudeMdFile(env);
  let state;
  try {
    state = sys.findClaudeMdNote(sys.readClaudeMd(path)).state;
  } catch (e) {
    out.line(t('claude.mdFailed', { path, detail: e.message }));
    return;
  }
  if (state === 'ambiguous') {
    out.line(t('claude.mdAmbiguous', { path }));
    return;
  }
  // Someone emptied the note: they don't want it. Only --claude-md fills it again.
  if (state === 'empty' && opts.claudeMd !== true) return;
  // The note is cctether's own: refresh it if it's there; otherwise only add it when asked to.
  if (state === 'absent' && opts.claudeMd !== true) {
    if (opts.yes) {
      out.line(t('claude.mdHint'));
      return;
    }
    if (!(await yn(t('claude.mdAsk', { path }), true))) {
      out.line(t('claude.mdDeclined'));
      return;
    }
  }
  try {
    const r = sys.upsertClaudeMdNote(path, t('claude.mdBody'), t('claude.mdComment'), { force: opts.claudeMd === true });
    const key = { added: 'claude.mdAdded', updated: 'claude.mdUpdated', same: 'claude.mdSame', ambiguous: 'claude.mdAmbiguous' }[r];
    if (key) out.line(t(key, { path }));
  } catch (e) {
    out.line(t('claude.mdFailed', { path, detail: e.code === 'EACCES' || e.code === 'EPERM' ? t('claude.mdReadOnly') : e.message }));
  }
}

async function waitFor(pred, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await sleep(150);
  }
  return false;
}

async function waitForService(P, cfg, ms = 8000) {
  return waitFor(async () => {
    const st = await adminRequest(P.socket, { cmd: 'status' }, 1000);
    return !!st?.ok && st.port === cfg.port;
  }, ms);
}

/** Wait until the service answering is the one systemd runs (not a copy Claude Code started). */
async function waitForManaged(P, cfg, runFn, ms = 12_000) {
  return waitFor(async () => {
    const st = await adminRequest(P.socket, { cmd: 'status' }, 1000);
    return !!st?.ok && st.port === cfg.port && st.pid === sys.serviceMainPid(runFn);
  }, ms);
}

/** Make sure a service of this version runs on the configured port. Returns true when one answers. */
async function ensureRunning({ t, out, runFn, env, P, cfg, version, self, managed, startDaemon, setupHow }) {
  let st = await adminRequest(P.socket, { cmd: 'status' });
  if (st?.ok && st.version === version && st.port === cfg.port) {
    out.line(t('check.service.up', { version: st.version, pid: st.pid }));
    return true;
  }
  const restarting = !!st?.ok;
  if (restarting && managed) runFn('systemctl', ['--user', 'restart', sys.UNIT_NAME]);
  else if (restarting && sys.serviceActive(runFn)) {
    // A service unit setup didn't write (or wasn't allowed to replace) runs it: don't fight it.
    out.line(t('check.service.up', { version: st.version, pid: st.pid }));
    const wrong = unitTrouble(t, sys.readUnit(P.dir, env), { env, cliPath: self.cliPath, version, how: setupHow });
    if (wrong) out.line(wrong.text);
    else if (st.version !== version) out.line(t('check.service.old', { running: st.version, version, how: 'systemctl --user restart cctether' }));
    if (st.port !== cfg.port) out.line(t('check.service.port', { running: st.port, port: cfg.port, how: restartHow(wrong, setupHow) }));
    return true;
  } else if (restarting) {
    await adminRequest(P.socket, { cmd: 'stop' });
    await waitFor(async () => !(await adminRequest(P.socket, { cmd: 'status' }, 500))?.ok, 5000);
    startDaemon(P, self.cliPath, env);
  } else if (!managed) startDaemon(P, self.cliPath, env);
  const up = await waitForService(P, cfg);
  st = up ? await adminRequest(P.socket, { cmd: 'status' }) : null;
  if (!st?.ok) {
    out.line(await portTaken(P, cfg.port) ? await portTakenText(t, { P, cfg, port: cfg.port, env, runFn, how: setupHow }) : t('check.startFailed'));
    return false;
  }
  out.line(t(restarting ? 'check.restarted' : 'check.started', { version: st.version, port: st.port }));
  if (st.version !== version) out.line(t('check.service.old', { running: st.version, version, how: 'systemctl --user restart cctether' }));
  return true;
}

/**
 * Something has the port, and it isn't the service of these settings. Asked more than once: a
 * service that is just starting has its port a moment before it answers.
 */
async function portTaken(P, port) {
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(400);
    const st = await adminRequest(P.socket, { cmd: 'status' });
    if (st?.ok && st.port === port) return false;
    if (!(await sys.isListening(port))) return false;
  }
  return true;
}

/**
 * Is it perhaps systemd's service that has the port, and will step 4 do something about that? It
 * restarts one that doesn't answer, and can replace one with the settings of another folder. But not
 * with --no-service, and with --yes it only touches a unit that setup made for these settings.
 */
async function step4MayHelp({ P, env, runFn, opts }) {
  let unit;
  let elsewhere;
  try { [unit, elsewhere] = [readText(sys.unitFile(env)), sys.editElsewhere(P.dir, env)]; } catch { return false; }
  if (opts.service === false || unit === null || (opts.yes && !madeBySetup(unit, P.dir, env)) || elsewhere) return false;
  if (!sys.serviceActive(runFn)) return false;
  return !sys.readUnit(P.dir, env) || !(await adminRequest(P.socket, { cmd: 'status' }))?.ok;
}

/**
 * What to say and do about a taken port. The service of these settings can have it and only be out
 * of reach for commands (its control socket was deleted, it hangs): then a restart helps, and another
 * port would only mean pairing again.
 * @param {object | null} cfg  the settings, if there are any yet
 */
async function portTakenText(t, { P, cfg, port, env, runFn, how }) {
  const own = cfg && (await checkAddress({ url: localUrl({ port }), key: cfg.key, extensionId: cfg.extensionIds[0], timeoutMs: 3000 })).ok;
  if (!own) return t('port.taken', { port, cmd: `${how} --port ${await sys.freePortAfter(port)}` });
  const bySystemd = sys.readUnit(P.dir, env) && sys.serviceActive(runFn);
  return t('port.own', { port, socket: P.socket, what: t(bySystemd ? 'port.own.systemd' : 'port.own.process', { cmd: sys.whoListens(port) }) });
}

/** The port in the connection code, when that has a local address: the browser's end of an SSH tunnel can differ. */
function localPort(cfg) {
  return cfg.publicUrl?.startsWith('ws:') ? Number(new URL(cfg.publicUrl).port || 80) : cfg.port; // only a local one is ws:
}

const localCommand = (cfg, how) => `${how} --mode local --url ${localUrl(cfg)}`;

/**
 * Does the service unit start this copy of cctether? If not, a restart changes nothing.
 * @returns {{ text: string, gone: boolean, ours: boolean } | null}
 */
function unitTrouble(t, unit, { env, cliPath, version, how }) {
  const r = unit && sys.checkCommand(unit.command, { cliPath, version, env });
  if (!r) return null;
  const text = [
    r.gone ? t('check.unit.gone', { path: r.gone }) : t('check.unit.other', { path: r.other, other: r.version, version }),
    unit.ours ? t('check.unit.fix', { how }) : t('check.unit.fixYours', { unit: unit.path, path: cliPath }),
  ].join('\n');
  return { text, gone: !!r.gone, ours: unit.ours };
}

/** What restarts the service that systemd runs, given unitTrouble(): setup, if it is what puts the unit right. */
const restartHow = (trouble, how) => (trouble?.ours ? how : 'systemctl --user restart cctether');

/** The same for what Claude Code starts, if that is for these settings. */
function claudeTrouble(t, { dir, env, cliPath, version, how }) {
  const reg = sys.claudeRegistration(env);
  if (!reg || resolve(String(reg.env.CCTETHER_HOME || configDir({ ...env, CCTETHER_HOME: '' }))) !== resolve(dir)) return null;
  const r = sys.checkCommand([reg.command ?? null, ...reg.args], { cliPath, version, env });
  if (!r) return null;
  const own = sys.setupsOwn(reg.raw, entryEnvOf(dir));
  const path = shownFile(r.gone ?? r.other, reg, own, !!env.CLAUDECODE);
  return {
    text: r.gone ? t('check.claude.gone', { path, how }) : t('check.claude.other', { path, other: r.version, version, how }),
    gone: !!r.gone,
  };
}

/** Try the local address and, if there is one, the public address. */
export async function checkUrls({ t, out, cfg, publicUrl }) {
  const extensionId = cfg.extensionIds[0];
  const local = localUrl(cfg);
  const results = { localOk: false, publicOk: false, publicReason: null };
  const r1 = await checkAddress({ url: local, key: cfg.key, extensionId, timeoutMs: 5000 });
  results.localOk = r1.ok;
  out.line(r1.ok ? t('check.ok.local', { url: local })
    : t('check.fail', { url: local, why: explainCheck(t, r1, { url: local, port: cfg.port, extensionId, local: true }) }));
  if (publicUrl) {
    const r2 = await checkAddress({ url: publicUrl, key: cfg.key, extensionId, timeoutMs: 10_000 });
    results.publicOk = r2.ok;
    results.publicReason = r2.ok ? null : r2.reason;
    out.line(r2.ok ? t('check.ok.public', { url: publicUrl })
      : t('check.fail', { url: publicUrl, why: explainCheck(t, r2, { url: publicUrl, port: cfg.port, extensionId, local: false }) }));
  }
  return results;
}

/** `cctether check` on its own. Returns the exit code: 0 all good, 1 a check failed, 3 not running. */
export async function runCheck({ dir, version, cliPath, write, color, lang, env = process.env, runFn = sys.run }) {
  const style = createStyle(!!color);
  const t = createText(pickLanguage(lang, env), style);
  const out = createPrinter(write, style);
  const P = paths(dir, env);
  out.title(t('check.title'));
  out.blank();
  const how = sys.setupCommand(cliPath, env);
  const cfg = loadConfig(dir);
  if (!cfg) {
    out.line(t('check.notSetUp', { how }));
    out.blank();
    return 3;
  }
  const unit = sys.readUnit(dir, env);
  const badUnit = unitTrouble(t, unit, { env, cliPath, version, how });
  const badEntry = claudeTrouble(t, { dir, env, cliPath, version, how });
  let st = await adminRequest(P.socket, { cmd: 'status' });
  const taken = !st?.ok && await portTaken(P, cfg.port);
  if (!st?.ok && !taken) st = await adminRequest(P.socket, { cmd: 'status' }); // it was just starting, maybe
  if (!st?.ok) {
    if (taken) out.line(await portTakenText(t, { P, cfg, port: cfg.port, env, runFn, how }));
    else if (badUnit?.gone) out.line(t('check.service.downNow'));
    else out.line(t('check.service.down', { how: unit ? 'systemctl --user start cctether' : 'cctether daemon' }));
    if (badUnit) out.line(badUnit.text);
    if (badEntry) out.line(badEntry.text);
    out.blank();
    return 3;
  }
  out.line(t('check.service.up', { version: st.version, pid: st.pid }));
  const bySystemd = unit && sys.serviceActive(runFn);
  // Whoever starts the service has another copy: restarting it would only bring back the same one.
  const wrong = bySystemd ? badUnit : badEntry;
  const restart = bySystemd ? restartHow(badUnit, how) : badEntry ? how : 'cctether stop';
  if (st.version !== version && !wrong) out.line(t('check.service.old', { running: st.version, version, how: restart }));
  if (badUnit) out.line(badUnit.text); // before the restart: a unit whose file is gone wouldn't start again
  if (st.port !== cfg.port) {
    out.line(await portTaken(P, cfg.port) ? await portTakenText(t, { P, cfg, port: cfg.port, env, runFn, how }) : t('check.service.port', { running: st.port, port: cfg.port, how: restart }));
  }
  if (badEntry) out.line(badEntry.text);
  const publicUrl = cfg.publicUrl && !isLocalUrl(cfg.publicUrl) ? cfg.publicUrl : null;
  const r = await checkUrls({ t, out, cfg, publicUrl });
  if (publicUrl && !r.publicOk && r.localOk && HAIRPIN_REASONS.has(r.publicReason)) out.line(style.dim(t('check.hairpin')));
  if (localPort(cfg) !== cfg.port) {
    out.line(t('check.localPort', { url: cfg.publicUrl, local: localPort(cfg), port: cfg.port, cmd: localCommand(cfg, how) }));
  }
  await uploadsReport({ t, out, style, P, dir, ask: null, left: true });
  const b = st.browser;
  if (b?.connected) out.line(t('check.browser.connected', { browser: b.info?.browser ?? '?', extension: b.info?.extension ?? '?' }));
  else out.line(t('check.browser.none'));
  out.blank();
  return r.localOk && (!publicUrl || r.publicOk) && !badUnit?.gone && !badEntry?.gone ? 0 : 1;
}

// --- the folders of upload_file and save_as (SPEC §8.1 step 6, §8.2) ----------------------------

/**
 * A promise's value, or `fallback` after `ms`; `late` gets the value if it comes afterwards. (The
 * operation itself isn't stopped: a file system that never answers can still keep the process.)
 */
function within(promise, ms, fallback = null, late = () => {}) {
  let timer;
  let timedOut = false;
  return Promise.race([
    promise.then((v) => { if (timedOut) late(v); return v; }),
    new Promise((r) => { timer = setTimeout(() => { timedOut = true; r(fallback); }, ms); }),
  ]).finally(() => clearTimeout(timer));
}

const closeSoon = (fh) => { fh?.close().catch(() => {}); };

/** Ask the running service whether upload_file and save_as can use their folders. null: no answer (an older service, a timeout). */
async function askFolders(P) {
  const r = await adminRequest(P.socket, { cmd: 'uploads' }, 5000);
  return r?.ok ? r : null;
}

/** The service's answer if it has the expected shape (strings where strings go); else null. */
function wellFormed(u) {
  if (!u || typeof u !== 'object' || typeof u.ok !== 'boolean') return null;
  const str = (k) => u[k] === undefined || typeof u[k] === 'string';
  if (u.ok) return typeof u.dir === 'string' ? u : null;
  return typeof u.code === 'string' && ['path', 'dev', 'ino', 'message'].every(str) ? u : null;
}

/** What can be wrong with one of the two folders alone. All else is about the folders above, which they share. */
const OWN_TROUBLE = new Set(['not_private', 'not_usable', 'missing']);

/**
 * The service's answer about both: { uploads, saved, both }. Each of the two is null if it says nothing
 * usable about it (a service older than 0.17.0 has no `saved`); `both`: they have the same trouble, so
 * it is told once. null if there is neither.
 */
function readFolders(r) {
  const uploads = wellFormed(r?.uploads);
  const saved = wellFormed(r?.saved);
  if (!uploads && !saved) return null;
  const both = !!uploads && !!saved && !uploads.ok && uploads.code === saved.code && uploads.path === saved.path && !OWN_TROUBLE.has(uploads.code);
  return { uploads, saved, both };
}

/** Whom the trouble `u` is about, for the texts: 'both', 'upload' or 'save'. */
const whose = (f, u) => (f.both ? 'both' : u === f.saved ? 'save' : 'upload');

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/; // a path with these can't be shown as a command to copy

/**
 * The only directories setup may change: those above the two folders by the configured path as
 * written (no links followed). Whatever answers on the control socket, a fix can't reach anything
 * else (a socket swapped through a writable directory above could name any folder).
 */
function lexicalAbove(dir) {
  const set = new Set();
  for (let d = resolve(dir); ; d = dirname(d)) {
    set.add(d);
    if (d === dirname(d)) break;
  }
  return set;
}

const sameTarget = (a, b) => a && !a.ok && a.code === b.code && a.path === b.path && a.dev === b.dev && a.ino === b.ino;

const fixable = (st, u, me) => st.isDirectory() && String(st.dev) === u.dev && String(st.ino) === u.ino && Number(st.uid) === me
  && (Number(st.mode) & 0o022) !== 0 && (Number(st.mode) & 0o1000) === 0;

/**
 * The directory at the absolute path `path`, opened one level at a time from the root without
 * following any link (through /proc/self/fd, like openat with O_NOFOLLOW at every level): so it
 * really is the directory at that path as written. Linux only (needs procfs); else, or if any
 * level can't be opened, null.
 */
async function openNoLinks(path, stop = { now: false }) {
  if (process.platform !== 'linux' || fsc.O_DIRECTORY === undefined || !path.startsWith('/')) return null;
  if ((await statfs('/proc/self/fd').catch(() => null))?.type !== 0x9fa0 || stop.now) return null;
  const flags = fsc.O_RDONLY | fsc.O_DIRECTORY | (fsc.O_NOFOLLOW ?? 0);
  let fh = await open('/', flags).catch(() => null);
  for (const part of path.split('/').filter(Boolean)) {
    if (!fh || stop.now) { // given up on (a timeout): no more opens
      closeSoon(fh);
      return null;
    }
    const next = await open(`/proc/self/fd/${fh.fd}/${part}`, flags).catch(() => null);
    closeSoon(fh);
    fh = next;
  }
  return fh;
}

/** `openNoLinks(path)` if it is the directory `u` names (device and inode) and `ok(stat)`; else null. */
async function openNamed(path, u, ok) {
  if (typeof path !== 'string' || CONTROL_CHARS.test(path) || !u.dev || !u.ino) return null;
  const stop = { now: false };
  const fh = await within(openNoLinks(path, stop), 5000, null, closeSoon);
  stop.now = true;
  if (!fh) return null;
  const st = await within(fh.stat({ bigint: true }).catch(() => null), 5000);
  if (st && st.isDirectory() && String(st.dev) === u.dev && String(st.ino) === u.ino && ok(st)) return fh;
  closeSoon(fh);
  return null;
}

/**
 * The directory the service named (`u.path`), opened, if setup may change it (see lexicalAbove),
 * it is that very directory at that path (no links; device and inode), this user's, and writable
 * by its group or by everyone (not sticky). Else null. The change is made through this handle
 * (fchmod), so a path swapped meanwhile can't redirect it. Never as root (sudo). A command to
 * copy is only printed for a directory that passes the same checks.
 */
async function openFixTarget(u, allowed) {
  const me = process.getuid?.();
  if (me === undefined || me === 0 || !allowed.has(u.path)) return null;
  return openNamed(u.path, u, (st) => fixable(st, u, me));
}

/**
 * Say whether upload_file and save_as can use their folders, as the running service sees it. When a
 * directory above is the problem only because its group or everyone may write to it, and it is this
 * user's: with `ask` (setup, at a terminal), offer `chmod go-w` on it, one directory at a time, asking
 * the service again before and after each change; without (check, --yes), print the command. `left`
 * (check): also say how many saved files are still there. Nothing here fails setup.
 */
export async function uploadsReport({ t, out, style, P, dir, ask, left = false, query: rawQuery = () => askFolders(P) }) {
  const query = async () => readFolders(await rawQuery().catch(() => null));
  const writable = (f) => [f.uploads, f.saved].find((x) => x?.code === 'above_writable');
  let f = await query();
  if (!f) return;
  const allowed = lexicalAbove(dir);
  let explained = false;
  let fixed = false;
  const why = () => { if (!explained) out.line(style.dim(t('uploads.writableWhy'))); explained = true; };
  /** How it is with the two folders: one line for both, or one each. Not again for the one whose trouble was `told`. */
  const tell = async (told = null) => {
    const { uploads, saved } = f;
    if (uploads?.ok && saved?.ok && dirname(uploads.dir) === dirname(saved.dir)) {
      return out.line(t(fixed ? 'uploads.fixedBoth' : 'uploads.okBoth', { path: dirname(saved.dir) }));
    }
    if (f.both) return told ? undefined : explainFolder({ t, out, style, u: uploads, who: 'both', explained });
    for (const [u, who, mine] of [[uploads, 'upload', uploadsDir(dir)], [saved, 'save', savedDir(dir)]]) {
      if (!u || u === told) continue;
      if (u.ok) out.line(t(fixed ? 'uploads.fixed' : 'uploads.ok', { tool: t(`tool.${who}`), path: u.dir }));
      else await explainFolder({ t, out, style, u, who, mine, explained });
    }
  };
  for (let round = 0; round < 20; round++) {
    const u = writable(f);
    const fh = u ? await openFixTarget(u, allowed) : null;
    if (!fh) break;
    closeSoon(fh); // only told whether to offer; the change goes through a handle opened afresh
    const cmd = shellJoin(['chmod', 'go-w', '--', u.path]);
    // A command with the path only for a directory that passes the checks at that very moment.
    const later = async () => {
      const again = await openFixTarget(u, allowed);
      closeSoon(again);
      return again ? t('uploads.hint', { cmd }) : t('uploads.manual');
    };
    out.line(t('uploads.writable', { off: t(`off.${whose(f, u)}`), path: u.path }));
    why();
    if (!ask) {
      out.line(await later());
      return tell(u);
    }
    if (!(await ask(t('uploads.ask', { cmd })))) {
      const again = await openFixTarget(u, allowed);
      closeSoon(again);
      out.line(again ? t('uploads.declinedHint', { cmd }) : `${t('uploads.declined')}\n${t('uploads.manual')}`);
      return tell(u);
    }
    // Time has passed: the service must still name this directory, and the path still lead to it.
    const now = await query();
    if (!now) return;
    if (!sameTarget(writable(now), u)) {
      f = now;
      continue;
    }
    const target = await openFixTarget(u, allowed);
    if (!target) {
      out.line(t('uploads.fixFailed', { path: u.path, detail: t('uploads.changed') }));
      out.line(t('uploads.manual'));
      return;
    }
    let failed;
    try {
      // The last look before the change must pass the same checks (a sticky bit set meanwhile, say).
      const st = await within(target.stat({ bigint: true }).catch(() => null), 5000);
      failed = !st || !fixable(st, u, process.getuid()) ? t('uploads.changed')
        : await within(target.chmod(Number(st.mode) & 0o7777 & ~0o022).then(() => null, (e) => e.code || e.message), 5000, 'pending');
    } finally {
      closeSoon(target);
    }
    if (failed === 'pending') {
      // It may still happen: don't say it failed.
      out.line(t('uploads.fixPending', { path: u.path }));
      return;
    }
    if (failed) {
      out.line(t('uploads.fixFailed', { path: u.path, detail: failed }));
      out.line(t('uploads.manual'));
      return;
    }
    f = await query();
    if (!f) return;
    fixed = true;
  }
  await tell();
  const { files, oldest } = f.saved?.ok ? f.saved : {};
  if (left && Number.isSafeInteger(files) && files > 0 && Number.isFinite(oldest)) {
    out.line(t(files === 1 ? 'saved.leftOne' : 'saved.left', { n: files, path: savedDir(dir), date: day(oldest) }));
  }
}

/** 2026-01-31, in this computer's time. */
function day(ms) {
  const d = new Date(ms);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
}

/** who: see whose(); mine: the folder itself (not with 'both', which is always about one above). */
async function explainFolder({ t, out, style, u, who, mine, explained }) {
  const off = t(`off.${who}`);
  const tool = t(`tool.${who}`);
  const other = () => out.line(t('uploads.other', { off, why: u.message ?? u.code }));
  const shown = (p) => typeof p === 'string' && !CONTROL_CHARS.test(p);
  switch (u.code) {
    case 'above_writable':
      // Not offered (run as root, not on the configured path, reached through a link, not the
      // folder the service checked any more, or no answer in time). Nothing more is claimed about
      // whatever is at that path now, and no command (it could hit something else).
      if (!shown(u.path)) return other();
      out.line(t('uploads.writable', { off, path: u.path }));
      if (!explained) out.line(style.dim(t('uploads.writableWhy')));
      return out.line(t('uploads.manual'));
    case 'above_owner':
    case 'above_not_dir':
      return shown(u.path) ? out.line(t('uploads.notMine', { off, path: u.path })) : other();
    case 'above_unknown':
      return shown(u.path) ? out.line(t('uploads.unknown', { off, path: u.path })) : other();
    case 'not_private':
      return out.line(t('uploads.notPrivate', { off, path: mine }));
    case 'not_usable': {
      // Only for the very directory the service checked, at the configured path, still private.
      const me = process.getuid?.();
      const fh = me && me !== 0 && u.path === mine ? await openNamed(mine, u, (st) => Number(st.uid) === me && (Number(st.mode) & 0o077) === 0) : null;
      closeSoon(fh);
      return fh ? out.line(t('uploads.notUsable', { tool, path: mine, cmd: shellJoin(['chmod', '700', '--', mine]) })) : other();
    }
    case 'missing':
      return out.line(t('uploads.missing', { tool, path: mine }));
    default:
      return other();
  }
}
