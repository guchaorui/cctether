// What `cctether setup` needs to know about this computer (SPEC §8.1): where cctether is installed,
// npm, systemd user services, and Claude Code's MCP registration. Every outside command goes through
// `run` so tests can fake it.

import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { configDir } from './config.js';

/**
 * Run a program. Never throws.
 * @returns {{ status: number|null, stdout: string, stderr: string, error?: Error }}
 */
export function run(cmd, args = [], { timeoutMs = 60_000, inherit = false, env } = {}) {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    env: env ?? process.env,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
}

/** True for folders npx puts on PATH (its temporary cache, or a project's node_modules/.bin). */
export function isNpxDir(d) {
  const parts = d.split(sep);
  return parts.includes('_npx') || (parts.at(-1) === '.bin' && parts.at(-2) === 'node_modules');
}

/** Find a program on PATH. With skipNpx, folders that npx added are ignored. */
export function findOnPath(name, env = process.env, { skipNpx = false } = {}) {
  for (const d of (env.PATH ?? '').split(delimiter)) {
    if (!d || (skipNpx && isNpxDir(d))) continue;
    const p = join(d, name);
    try {
      if (statSync(p).isFile()) {
        accessSync(p, constants.X_OK);
        return p;
      }
    } catch {}
  }
  return null;
}

function realpath(p) {
  try { return realpathSync(p); } catch { return null; }
}

/** The version of the cctether package that a bin path or cli path belongs to. */
export function versionAt(path) {
  const real = realpath(path);
  if (!real) return null;
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(dirname(real)), 'package.json'), 'utf8'));
    return pkg.name === 'cctether' ? pkg.version : null;
  } catch {
    return null;
  }
}

export function npmGlobalPrefix(runFn = run) {
  const r = runFn('npm', ['prefix', '-g'], { timeoutMs: 30_000 });
  const p = r.status === 0 ? r.stdout.trim() : '';
  return p || null;
}

/**
 * Can this user install into npm's global folder? npm makes missing folders itself (after
 * `npm config set prefix ~/.local`, ~/.local may not exist yet), so for the package folder and
 * the bin folder, the nearest one that exists must be a folder this user can write to. Something
 * on the way that is a file, a dangling link or can't be looked at means no.
 */
export function npmPrefixWritable(prefix) {
  const ok = (target) => {
    for (let p = target; ; p = dirname(p)) {
      let st;
      try {
        st = statSync(p);
      } catch (e) {
        if (e.code !== 'ENOENT') return false;
        try { lstatSync(p); return false; } catch (e2) { if (e2.code !== 'ENOENT') return false; } // a dangling link
        if (p === dirname(p)) return false;
        continue;
      }
      if (!st.isDirectory()) return false;
      try {
        accessSync(p, constants.W_OK | constants.X_OK);
        return true;
      } catch {
        return false;
      }
    }
  };
  return ok(join(prefix, 'lib', 'node_modules')) && ok(join(prefix, 'bin'));
}

/** fnm makes a folder for every shell (.../fnm_multishells/<shell>/bin) that is gone after a restart. */
const isPerShell = (dir) => dir.split(sep).includes('fnm_multishells');

/** True if the file isn't there (or a link to it leads nowhere). "Can't look" is not "gone". */
export function isGone(path) {
  try {
    statSync(path);
    return false;
  } catch (e) {
    return e.code === 'ENOENT';
  }
}

export const sameFile = (a, b) => realpath(a) !== null && realpath(a) === realpath(b);

/** A `node` that can run cctether: the one running now, or another that is new enough. */
function usableNode(node, nodePath, runFn) {
  try { accessSync(node, constants.X_OK); } catch { return false; }
  if (sameFile(node, nodePath)) return true;
  const r = runFn(node, ['--version'], { timeoutMs: 10_000 });
  return r.status === 0 && Number(/^v(\d+)\./.exec(r.stdout)?.[1]) >= 22;
}

/**
 * The `node` and the `cctether` of one folder, both with their full path, for Claude Code and the
 * service unit to start (SPEC §8.1 steps 5 and 4). `cctether` alone begins with `#!/usr/bin/env node`,
 * and a Claude Code started from a desktop icon or by a system service doesn't have the PATH of a
 * shell with nvm or fnm.
 * Which folder, the first that has both, with a cctether that is this copy:
 *   1. the one of the `cctether` on PATH, if its node is the one that runs now. Links there are made
 *      to last (~/.local/bin, Homebrew), and the folder they lead to may go with the next Node.
 *   2. the one of the Node that runs now: nvm, fnm, a tarball, /usr/bin, Volta through npx
 *   3. npm's global one
 *   4. the one of the `cctether` on PATH, with another node
 * @param {() => string|null} prefix  npm's global prefix; asked only if it is needed
 * @returns {{ node: string, cctether: string } | null}
 */
export function findPair({ cliPath, env = process.env, runFn = run, nodePath = process.execPath, prefix = () => npmGlobalPrefix(runFn) }) {
  const found = findOnPath('cctether', env, { skipNpx: true });
  const onPath = found && dirname(found);
  const folders = [
    () => onPath && sameFile(join(onPath, 'node'), nodePath) && onPath,
    () => dirname(nodePath),
    () => { const p = prefix(); return p && join(p, 'bin'); },
    () => onPath,
  ];
  for (const folder of folders) {
    const dir = folder();
    if (!dir || !isAbsolute(dir) || isPerShell(dir)) continue;
    const node = join(dir, 'node');
    const cctether = join(dir, 'cctether');
    if (sameFile(cctether, cliPath) && usableNode(node, nodePath, runFn)) return { node, cctether };
  }
  return null;
}

/**
 * Where is the running cctether?
 * - installed: a normal npm install; `binPath` is the `cctether` command (onPath: whether PATH finds
 *   it), `pair` is what findPair() says
 * - npx: inside npm's temporary npx cache, which may be cleaned up at any time
 * - checkout: some other folder, e.g. a git checkout run with `node server/bin/cctether.js`
 */
export function locateSelf({ cliPath, env = process.env, runFn = run, nodePath = process.execPath }) {
  const real = realpath(cliPath) ?? cliPath;
  if (isNpxCopy(real)) return { kind: 'npx', cliPath: real };
  let asked;
  const prefix = () => (asked === undefined ? (asked = npmGlobalPrefix(runFn)) : asked);
  const found = findOnPath('cctether', env, { skipNpx: true });
  const onPath = found !== null && realpath(found) === real;
  const pair = findPair({ cliPath: real, env, runFn, nodePath, prefix });
  if (pair) return { kind: 'installed', binPath: pair.cctether, pair, cliPath: real, onPath };
  if (onPath && isAbsolute(found) && !isPerShell(dirname(found))) return { kind: 'installed', binPath: found, pair, cliPath: real, onPath };
  if (prefix()) {
    const bin = join(prefix(), 'bin', 'cctether');
    if (realpath(bin) === real) return { kind: 'installed', binPath: bin, pair, cliPath: real, onPath };
  }
  return { kind: 'checkout', cliPath: real };
}

const isNpxCopy = (path) => path.split(sep).includes('_npx');

/** The command line MCP clients should run: [command, ...args]. */
export function mcpCommand(self, nodePath = process.execPath) {
  if (self.pair) return [self.pair.node, self.pair.cctether, 'mcp'];
  return self.kind === 'installed' ? [self.binPath, 'mcp'] : [nodePath, self.cliPath, 'mcp'];
}

/**
 * The [node, cctether] for the service unit: the same, or without a pair the ones that run now.
 * process.execPath has no links left in it, so it can name a folder that goes with the next Node
 * (Homebrew's Cellar, a tarball, Nix): a link to that node on PATH is better, if it is one to stay.
 */
export function serviceCommand(self, { env = process.env, nodePath = process.execPath } = {}) {
  if (self.pair) return [self.pair.node, self.pair.cctether];
  const node = findOnPath('node', env, { skipNpx: true });
  const lasts = node && isAbsolute(node) && !isPerShell(dirname(node)) && sameFile(node, nodePath);
  return [lasts ? node : nodePath, self.cliPath];
}

/**
 * Must this user go through npx to set up the newest cctether? Where typing `cctether` may find
 * nothing or another copy: run by npx, or a Node from Volta (it keeps `npm install -g` apart from
 * what setup installed).
 */
function setupViaNpx(cliPath, env, nodePath = process.execPath) {
  const real = realpath(cliPath) ?? cliPath;
  const volta = [real, nodePath].some((p) => (env.VOLTA_HOME ? p.startsWith(join(env.VOLTA_HOME, sep)) : p.split(sep).includes('.volta')));
  return isNpxCopy(real) || volta;
}

/** The command that sets up the newest cctether for this user. */
export const setupCommand = (cliPath, env = process.env, nodePath = process.execPath) => (
  setupViaNpx(cliPath, env, nodePath) ? 'npx cctether@latest setup' : 'cctether setup');

const isCctether = (word) => /^cctether(\.js)?$/.test(basename(word));

/**
 * Does a command that should start cctether (the service unit's, Claude Code's) start this copy?
 * @param {(string|null)[]} argv  null: a word that can't be read
 * @returns {{ gone: string } | { other: string, version: string } | null}
 *   gone: a file that doesn't exist; other: another copy of cctether; null: this one, or can't tell
 */
export function checkCommand(argv, { cliPath, version, env = process.env }) {
  const program = argv.find((w) => w && isAbsolute(w) && isCctether(w));
  const files = [argv[0], program].filter((w) => w && isAbsolute(w));
  const gone = files.find(isGone);
  if (gone) return { gone };
  const there = program && versionAt(program);
  if (!there || sameFile(program, cliPath)) return null;
  // There the copy that setup installs is never the one that runs here: the same version is as good.
  if (there === version && setupViaNpx(cliPath, env)) return null;
  return { other: program, version: there };
}

// --- the port ------------------------------------------------------------------------------

/** Does anything on this computer accept connections on 127.0.0.1:port? */
export function isListening(port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const s = createConnection({ host: '127.0.0.1', port });
    const done = (yes) => { clearTimeout(timer); s.destroy(); resolve(yes); };
    const timer = setTimeout(done, timeoutMs, false);
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

/** The command that shows which process listens on a port. */
export const whoListens = (port) => (process.platform === 'linux' ? `ss -ltnp 'sport = :${port}'` : `lsof -nP -iTCP:${port} -sTCP:LISTEN`);

/** The next port after `port` that is free now, to name in an advice. */
export async function freePortAfter(port) {
  for (let i = 1; i <= 50; i++) {
    const p = port + i <= 65535 ? port + i : 1024 + i;
    const free = await new Promise((resolve) => {
      const s = createServer();
      s.once('error', () => resolve(false));
      s.listen(p, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (free) return p;
  }
  return 27300; // as good as any: this is only a suggestion
}

// --- Claude Code ---------------------------------------------------------------------------

export function claudeConfigFile(env = process.env) {
  // Where an old Claude Code had it. Today's still uses that file if it is there.
  const older = join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), '.config.json');
  if (existsSync(older)) return older;
  return env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, '.claude.json') : join(homedir(), '.claude.json');
}

/**
 * The user-scope "cctether" MCP server Claude Code already has, read from its config file.
 * @returns {{ command?: string, args: string[], env: object, raw: object } | null | undefined}
 *   without a command: one that isn't started here (a URL); undefined = can't tell
 */
export function claudeRegistration(env = process.env) {
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(claudeConfigFile(env), 'utf8'));
  } catch (e) {
    return e.code === 'ENOENT' ? null : undefined;
  }
  const s = cfg?.mcpServers?.cctether;
  if (!s) return null;
  if (typeof s !== 'object' || Array.isArray(s)) return undefined;
  return { command: typeof s.command === 'string' ? s.command : undefined, args: Array.isArray(s.args) ? s.args.map(String) : [], env: s.env ?? {}, raw: s };
}

/**
 * Is a registration one that setup itself makes: `cctether mcp` by its full path, alone or after a
 * `node` by its full path, with nothing set but what setup sets (`ownEnv`)? Then its files, else null.
 * @returns {{ node?: string, cctether: string } | null}
 */
export function setupsOwn(raw, ownEnv) {
  const { type = 'stdio', command, args = [], env = {}, ...more } = raw;
  if (type !== 'stdio' || Object.keys(more).length || !isDeepStrictEqual(env, ownEnv) || !Array.isArray(args)) return null;
  const words = [command, ...args];
  if (!words.every((w) => typeof w === 'string') || words.pop() !== 'mcp' || !words.every((w) => isAbsolute(w))) return null;
  const [cctether, node] = words.reverse();
  if (words.length > 2 || !cctether || !isCctether(cctether) || (node && basename(node) !== 'node')) return null;
  if (!node && basename(cctether) !== 'cctether') return null; // (its .js alone is nothing that setup registers)
  return { node, cctether };
}

/** Claude Code's personal instructions file (its "user memory"), read by every session. */
export function claudeMdFile(env = process.env) {
  return env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, 'CLAUDE.md') : join(homedir(), '.claude', 'CLAUDE.md');
}

const MD_START_LINE = /^<!-- cctether:start\b.*-->\s*$/;
const MD_END_LINE = /^<!-- cctether:end -->\s*$/;

/**
 * Where the cctether note is in CLAUDE.md text. Markers only count as whole lines, and only one
 * start line followed by one end line is a note; anything else is left alone ('ambiguous').
 * @returns {{ state: 'absent'|'present'|'empty'|'ambiguous', lines: string[], eol: string, start?: number, end?: number }}
 */
export function findClaudeMdNote(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const starts = [];
  const ends = [];
  lines.forEach((l, i) => {
    if (MD_START_LINE.test(l)) starts.push(i);
    else if (MD_END_LINE.test(l)) ends.push(i);
  });
  if (!starts.length && !ends.length) return { state: 'absent', lines, eol };
  if (starts.length !== 1 || ends.length !== 1 || ends[0] < starts[0]) return { state: 'ambiguous', lines, eol };
  const [start] = starts;
  const [end] = ends;
  const inside = lines.slice(start + 1, end).some((l) => l.trim());
  // A block someone emptied means "no thanks": it is only filled again when asked to.
  return { state: inside ? 'present' : 'empty', lines, eol, start, end };
}

/** Read CLAUDE.md as text; '' if it doesn't exist. Throws if it isn't valid UTF-8 (we'd damage it). */
export function readClaudeMd(path) {
  let buf;
  try {
    buf = readFileSync(path);
  } catch (e) {
    if (e.code === 'ENOENT') return '';
    throw e;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(buf);
}

/**
 * Add or refresh the marked cctether note in CLAUDE.md, keeping everything else exactly as it is.
 * Written in place (not via a temporary file), so a symlink, hard links and the file's permissions
 * stay as they were, and a read-only file fails instead of being replaced.
 * @returns {'added'|'updated'|'same'|'ambiguous'|'optedOut'}
 */
export function upsertClaudeMdNote(path, body, comment, { force = false } = {}) {
  const text = readClaudeMd(path);
  const note = findClaudeMdNote(text);
  if (note.state === 'ambiguous') return 'ambiguous';
  if (note.state === 'empty' && !force) return 'optedOut';
  const block = [`<!-- cctether:start ${comment} -->`, ...body.trim().split('\n'), '<!-- cctether:end -->'];
  let lines;
  let result;
  if (note.state === 'absent') {
    lines = text ? [...note.lines] : [];
    while (lines.length && !lines.at(-1).trim()) lines.pop();
    if (lines.length) lines.push('');
    lines.push(...block, '');
    result = 'added';
  } else {
    lines = [...note.lines.slice(0, note.start), ...block, ...note.lines.slice(note.end + 1)];
    result = 'updated';
  }
  const next = lines.join(note.eol);
  if (next === text) return 'same';
  if (!text) mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, next);
  return result;
}

// --- systemd -------------------------------------------------------------------------------

export const UNIT_NAME = 'cctether';
export const UNIT_HEADER = '# Written by `cctether setup`. Run it again to update this file.';

export function systemdUserAvailable(runFn = run) {
  const r = runFn('systemctl', ['--user', 'show-environment'], { timeoutMs: 15_000 });
  return r.status === 0;
}

export function unitFile(env = process.env) {
  const base = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'systemd', 'user', `${UNIT_NAME}.service`);
}

export class UnitError extends Error {}

/**
 * Quote one word for a systemd unit file: quotes, backslashes and % specifiers everywhere, and $
 * variables only on Exec lines (elsewhere $ has no special meaning). Control characters such as a
 * newline can't be written safely, so such paths are refused.
 */
export function sdQuote(s, { exec = false } = {}) {
  s = String(s);
  if (/[\x00-\x1f\x7f]/.test(s)) throw new UnitError(`a path contains a control character: ${JSON.stringify(s)}`);
  let q = s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  if (exec) q = q.replace(/\$/g, '$$$$');
  return `"${q}"`;
}

/**
 * The words of a line in a unit, as systemd would read them. For a word with something that isn't resolved
 * here (a variable, which only Exec lines have, an unusual specifier or escape): null if exec, else a NUL in
 * that place.
 */
function unitWords(line, env, { exec = false } = {}) {
  const specifiers = { '%': '%', h: homedir(), E: env.XDG_CONFIG_HOME || join(homedir(), '.config') };
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\S+)/g)].map(([, a, b, c]) => {
    let known = true;
    const unknown = () => { known = false; return '\0'; };
    const word = (a ?? b ?? c)
      .replace(/\\(.)/g, (_, ch) => ('\\"\''.includes(ch) ? ch : unknown()))
      .replace(/%(.?)/g, (_, ch) => specifiers[ch] ?? unknown())
      .replace(/\$\$?/g, (m) => (!exec ? m : m === '$$' ? '$' : unknown()));
    return known || !exec ? word : null;
  });
}

/** Each value that a unit's text gives to `name`, read as systemd does: lines can be indented and go on after a `\`, with comments in between. */
function unitValues(text, name) {
  const lines = text.replace(/\r\n?/g, '\n').replace(/^[ \t]*[#;].*\n?/gm, '').replace(/\\\n/g, ' ').split('\n');
  return lines.map((l) => l.match(/^\s*(\w+)\s*=\s*(.*)$/)).filter((m) => m?.[1] === name).map((m) => m[2]);
}

/** The words of a unit's ExecStart; the last one counts. */
export function unitCommand(text, env = process.env) {
  const last = unitValues(text, 'ExecStart').at(-1) ?? '';
  return unitWords(last.replace(/^[-@:+!|]*/, ''), env, { exec: true });
}

/**
 * The changes made to the unit with `systemctl --user edit`: files next to it that systemd reads after it, by
 * name. What they set counts more, and an empty value takes back what came before. Throws if there is
 * something that can't be read: then it isn't known what the service uses.
 * @returns {{ path: string, text: string }[]}
 */
function unitEdits(env) {
  const folder = `${unitFile(env)}.d`;
  const unless = (codes, read) => {
    try { return read(); } catch (e) {
      if (codes.includes(e.code)) return [];
      throw e;
    }
  };
  const names = unless(['ENOENT', 'ENOTDIR'], () => readdirSync(folder)).filter((f) => f.endsWith('.conf')).sort();
  return names.map((f) => join(folder, f)).flatMap((path) => unless(['ENOENT', 'EISDIR'], () => [{ path, text: readFileSync(path, 'utf8') }]));
}

/** The unit file with those changes, for unitServes. Throws if there is none, or it can't be read. */
export function unitText(env = process.env) {
  return [readFileSync(unitFile(env), 'utf8'), ...unitEdits(env).map((e) => e.text)].join('\n');
}

/** The file with such a change by which the service would use other settings than those in `dir`, whatever the unit itself says; or null. Throws as unitEdits does. */
export function editElsewhere(dir, env = process.env) {
  const edits = unitEdits(env);
  if (!edits.length) return null;
  const texts = [`Environment=${sdQuote(`CCTETHER_HOME=${dir}`)}`, ...edits.map((e) => e.text)];
  const own = (n) => unitServes(texts.slice(0, n + 1).join('\n'), dir, env);
  if (own(edits.length)) return null;
  return edits[edits.findLastIndex((_, i) => own(i) && !own(i + 1))].path;
}

/**
 * The service unit that uses the settings in `dir`, or null (also if that can't be read).
 * @returns {{ path: string, ours: boolean, command: (string|null)[] } | null}  path: the file with its
 *   command; ours: that is written by setup
 */
export function readUnit(dir, env = process.env) {
  const path = unitFile(env);
  let text;
  let edits;
  try { [text, edits] = [readFileSync(path, 'utf8'), unitEdits(env)]; } catch { return null; }
  if (!unitServes([text, ...edits.map((e) => e.text)].join('\n'), dir, env)) return null;
  const unit = { path, ours: text.startsWith(UNIT_HEADER), command: unitCommand(text, env) };
  for (const edit of edits) { // (the last ExecStart counts)
    const command = unitCommand(edit.text, env);
    if (command.length) Object.assign(unit, { path: edit.path, ours: false, command });
  }
  return unit;
}

/** The config folder a unit file's service uses, if it says so (CCTETHER_HOME; with a NUL in it if it can't be resolved here), else null. */
export function unitConfigDir(text, env = process.env) {
  const name = 'CCTETHER_HOME=';
  // (A line that sets nothing takes back all before it.)
  const set = unitValues(text, 'Environment').map((line) => unitWords(line, env))
    .reduce((all, words) => (words.length ? [...all, ...words] : []), []);
  return set.findLast((w) => w?.startsWith(name))?.slice(name.length) || null; // (set to nothing is as not set)
}

/** The settings that a service has whose unit names none. */
const defaultDir = (env) => configDir({ XDG_CONFIG_HOME: env.XDG_CONFIG_HOME });

/**
 * The settings that the service of this unit file uses. If it names no folder, it has the default one of
 * its systemd. That reads the units in unitFile(env) only if it has the same XDG_CONFIG_HOME, and passes it on.
 */
export const unitDir = (text, env = process.env) => unitConfigDir(text, env) ?? defaultDir(env);

export const unitServes = (text, dir, env = process.env) => resolve(unitDir(text, env)) === resolve(dir);

/**
 * The service unit. `sandbox` adds systemd's file-system protection: the system (/usr, /etc and so on)
 * read-only, and a /tmp of its own. Not the homes: ProtectSystem=strict leaves /home, /root and /run/user
 * as they are (that is what ProtectHome= is for; seen with systemd 257), so the service can still write
 * to all that is this user's. The config folder is named for when it is somewhere else. Some systems
 * don't allow any of it for user services; setup then retries without.
 */
export function renderUnit({ nodePath, cliPath, configDir, socketPath, sandbox = true }) {
  const rw = [configDir];
  if (socketPath && !socketPath.startsWith(configDir + sep)) rw.push(dirname(socketPath));
  const lines = [
    UNIT_HEADER,
    '[Unit]',
    'Description=cctether: browser tools for Claude Code',
    'After=network.target',
    '',
    '[Service]',
    'Type=exec',
    // --takeover: if Claude Code already started a copy, this one replaces it (see daemon.js).
    `ExecStart=${sdQuote(nodePath, { exec: true })} ${sdQuote(cliPath, { exec: true })} daemon --takeover`,
    // Always explicit: the service must use the same folder (and key) as this setup run.
    `Environment=${sdQuote(`CCTETHER_HOME=${configDir}`)}`,
    'Restart=always',
    'RestartSec=2',
    'NoNewPrivileges=yes',
    ...(sandbox ? ['PrivateTmp=yes', 'ProtectSystem=strict', `ReadWritePaths=${rw.map(sdQuote).join(' ')}`] : []),
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ];
  return lines.join('\n');
}

export function serviceActive(runFn = run) {
  const r = runFn('systemctl', ['--user', 'is-active', UNIT_NAME], { timeoutMs: 15_000 });
  return r.stdout.trim() === 'active';
}

/** The service's main process ID according to systemd, or null. */
export function serviceMainPid(runFn = run) {
  const r = runFn('systemctl', ['--user', 'show', UNIT_NAME, '-p', 'MainPID', '--value'], { timeoutMs: 15_000 });
  const n = Number(r.stdout.trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Exit status of the service's last start: 226 means systemd couldn't set up the sandbox. */
export function serviceExitStatus(runFn = run) {
  const r = runFn('systemctl', ['--user', 'show', UNIT_NAME, '-p', 'ExecMainStatus', '--value'], { timeoutMs: 15_000 });
  const n = Number(r.stdout.trim());
  return Number.isInteger(n) ? n : null;
}

export function lingerEnabled(runFn = run, user = userInfo().username) {
  const r = runFn('loginctl', ['show-user', user, '-p', 'Linger', '--value'], { timeoutMs: 15_000 });
  return r.status === 0 && r.stdout.trim() === 'yes';
}

/** Try to turn on linger without sudo (works where polkit allows it for yourself). */
export function tryEnableLinger(runFn = run) {
  const r = runFn('loginctl', ['--no-ask-password', 'enable-linger'], { timeoutMs: 15_000 });
  return r.status === 0;
}
