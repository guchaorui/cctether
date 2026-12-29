// The private directories that cctether reads files from (uploads.js) and writes them to (saved.js), in
// its configuration directory: can anybody else change one, or anything above it? And a handle on the very
// directory that was checked. The rules are the same for both; what is said names the directory and
// what cctether doesn't do then (`w`).

import { constants } from 'node:fs';
import { open, lstat, stat, statfs, realpath, readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, relative, sep } from 'node:path';

/** `info`, when the directory itself is the problem: { code, level?, path?, dev?, ino? } for setup and check. */
export class DirError extends Error {
  constructor(message, info = null) {
    super(message);
    this.info = info;
  }
}

const fail = (m, info) => { throw new DirError(m, info); };

export const uid = () => (process.getuid ? process.getuid() : null);

// Who owns a file, as far as this process can tell. A systemd user service with ProtectSystem= or
// PrivateTmp= (cctether setup writes one) runs in a user namespace that maps only its own user:
// there every other owner, root included, shows as the overflow id ("nobody", usually 65534).

/** Parse /proc/self/uid_map into [{ inside, count }], or null if it doesn't look like one. */
export function parseUidMap(text) {
  const map = [];
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    const f = line.trim().split(/\s+/);
    if (f.length !== 3 || !f.every((x) => /^\d+$/.test(x))) return null;
    map.push({ inside: Number(f[0]), count: Number(f[2]) });
  }
  return map.length ? map : null;
}

const mapsId = (map, id) => map.some((r) => id >= r.inside && id < r.inside + r.count);
const ALL_IDS = 4294967295; // 0 … 2^32-2; outside any user namespace, uid_map is "0 0 4294967295"

/**
 * { partial, rootMapped, overflow } from the texts of /proc/self/uid_map and
 * /proc/sys/kernel/overflowuid (null when unreadable). partial: some ids are not mapped, so files
 * of those owners show as `overflow`. overflow is null when it can't be read; then no owner counts
 * as unknown. Without a uid_map (macOS, or unreadable): everything is mapped, as before.
 */
export function idView({ uidMap, overflow }) {
  const map = uidMap == null ? null : parseUidMap(uidMap);
  if (!map) return { partial: false, rootMapped: true, overflow: null };
  const covered = map.reduce((n, r) => n + r.count, 0);
  const o = overflow != null && /^\d+$/.test(String(overflow).trim()) ? Number(String(overflow).trim()) : null;
  return { partial: covered < ALL_IDS, rootMapped: mapsId(map, 0), overflow: o };
}

export async function readIdView() {
  if (process.platform !== 'linux') return idView({ uidMap: null, overflow: null });
  const read = (p) => readFile(p, 'utf8').catch(() => null);
  const [uidMap, overflow] = await Promise.all([read('/proc/self/uid_map'), read('/proc/sys/kernel/overflowuid')]);
  return idView({ uidMap, overflow });
}

/**
 * 'me', 'root', 'unknown' (an owner this namespace doesn't map: root or another user, can't tell
 * which; also the overflow id when it is mapped too, as that is ambiguous) or 'other'. Uid 0
 * only counts as root when root is mapped here.
 */
export function ownerKind(fileUid, me, view) {
  if (view.partial && view.overflow !== null && fileUid === view.overflow) return 'unknown';
  if (me !== null && fileUid === me) return 'me';
  if (fileUid === 0 && view.rootMapped) return 'root';
  return 'other';
}

/**
 * The directories above this user's home directory (from the password database, resolved), when
 * the resolved directory `real` is inside that home and the home is this user's: an
 * unknown owner of one of these can be trusted, because whoever owns a directory above your home
 * can replace the whole home (shell profile, Claude Code's settings, cctether's key) anyway.
 * Empty when owners can't be unknown here, or anything about the home can't be established.
 */
async function aboveHome(real, view, homeDir) {
  const none = new Set();
  if (!view.partial || view.overflow === null) return none;
  let home = homeDir;
  if (home === undefined) {
    try { home = userInfo().homedir; } catch { return none; }
  }
  if (typeof home !== 'string' || !isAbsolute(home)) return none;
  let realHome;
  try {
    realHome = await realpath(home);
    const st = await lstat(realHome);
    if (!st.isDirectory() || ownerKind(st.uid, uid(), view) !== 'me') return none;
  } catch {
    return none;
  }
  const rel = relative(realHome, real);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return none;
  const above = new Set();
  for (let d = realHome; d !== dirname(d);) {
    d = dirname(d);
    above.add(d);
  }
  return above;
}

/**
 * Messages name the directory ("the uploads directory"; its path is in the tool's description), not
 * the path. The words that differ:
 * @typedef {object} Words
 * @property {string} dir     "uploads directory"
 * @property {string} wont    "cctether reads no files from it"
 * @property {string} none    the same with the name: "cctether reads no files from the uploads directory"
 * @property {string} risk    "they could be swapped while being read"
 * @property {string} make    what to do when it is missing
 * @property {string} open    "open the files"
 * @property {string} look    what to do with one that isn't private: "Others may have put files there: look at …"
 * @property {string} owner   what its own user can't do: "files can't be copied into it or opened"
 */
const missingText = (w) => `The ${w.dir} does not exist (cctether makes it when it starts, mode 700). ${w.make}`;
const notPrivate = (w) => `The ${w.dir} is not a private directory of this user (it is a link, or others can use it), so ${w.wont}. ${w.look}, move it away, and make a plain directory with mode 700 in its place.`;

/**
 * lstat of a directory of this user that nobody else can use (not a link); fails otherwise.
 * BigInt, so that device and inode numbers compare exactly (inodes can be above 2^53).
 */
async function privateStat(dir, view, w) {
  let st;
  try {
    st = await lstat(dir, { bigint: true });
  } catch (e) {
    missing(e, w);
  }
  const me = uid();
  if (!st.isDirectory() || (me !== null && ownerKind(Number(st.uid), me, view) !== 'me') || (Number(st.mode) & 0o077) !== 0) fail(notPrivate(w), { code: 'not_private' });
  return st;
}

/** The directory couldn't be looked at: missing, or something else (no permission, say). */
function missing(e, w) {
  if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') fail(missingText(w), { code: 'missing' });
  fail(`Can't check the ${w.dir} (${e?.code || 'error'}).`, { code: 'cant_check' });
}

const sameDir = (a, b) => a.dev === b.dev && a.ino === b.ino; // both BigInt stats

/**
 * { real, st, relaxed }: the real path of the directory, its lstat, and whether a directory
 * above passed only as an unknown owner above the home (then the files must be opened through
 * the checked directory, see bindDir), after checking that it is a private directory of this
 * user, that no directory above the resolved path can be changed by another user (root's and
 * this user's own are fine, and so are sticky ones like /tmp, where others can't rename what
 * isn't theirs), and that the resolved path is that very directory (same device and inode: a
 * directory above may have been swapped meanwhile). Then nobody else can swap anything on the
 * path the files are opened by. In a sandbox where root's directories show an unknown owner (see
 * ownerKind), those above this user's home directory count as root's (see aboveHome).
 */
async function checkedDir(dir, view, homeDir, w) {
  const first = await privateStat(dir, view, w);
  let real;
  try {
    real = await realpath(dir);
  } catch (e) {
    missing(e, w);
  }
  // From the root down: each directory above must be root's or this user's, and not open to
  // others' changes. Then the directory itself must still be the one checked first.
  const above = [];
  for (let d = dirname(real); ; d = dirname(d)) {
    above.unshift(d);
    if (d === dirname(d)) break;
  }
  const me = uid();
  const trusted = await aboveHome(real, view, homeDir);
  let relaxed = false;
  for (const d of above) {
    let st;
    try {
      st = await lstat(d, { bigint: true });
    } catch (e) {
      fail(`Can't check a directory above the ${w.dir} (${e.code || 'error'}).`, { code: 'cant_check' });
    }
    const n = relative(d, real).split(sep).length;
    const where = `The directory ${n} level${n === 1 ? '' : 's'} above the ${w.dir}`;
    const info = (code) => ({ code, level: n, path: d, dev: String(st.dev), ino: String(st.ino) });
    const mode = Number(st.mode);
    const kind = ownerKind(Number(st.uid), me, view);
    const owner = me === null || kind === 'me' || kind === 'root' || (kind === 'unknown' && trusted.has(d));
    // Writable by the group is refused too, even when the group is this user's own (Debian and
    // Ubuntu's umask 002 makes ~/.config so): who else can write can't be told reliably (ACLs,
    // LDAP, supplementary groups a process kept). The message says which directory, to fix it.
    const othersWrite = (mode & 0o022) !== 0 && (mode & 0o1000) === 0;
    if (st.isDirectory() && !othersWrite && kind === 'unknown' && !owner) {
      fail(`${where} belongs to an owner this service can't see (it runs in a sandbox, such as the background service's, that only knows its own user), so ${w.wont}: ${w.risk}. Keep cctether's configuration directory inside your home directory.`, info('above_unknown'));
    }
    if (!st.isDirectory() || !owner || othersWrite) {
      fail(`${where} can be changed by another user (or is not a directory of this user or root), so ${w.wont}: ${w.risk}. If it is yours, make it writable only by you (chmod go-w).`,
        info(!st.isDirectory() ? 'above_not_dir' : !owner ? 'above_owner' : 'above_writable'));
    }
    if (me !== null && kind === 'unknown') relaxed = true;
  }
  const resolved = await privateStat(real, view, w);
  if (!sameDir(resolved, first)) fail(changedText(w), { code: 'changed' });
  return { real, st: resolved, relaxed };
}

const changedText = (w) => `The ${w.dir} changed while it was being checked. Try again.`;

const PROC_SUPER_MAGIC = 0x9fa0;
const cantBind = (w) => `${w.none}: this service runs in a sandbox where it can't tell who owns the directories above your home, and it can't ${w.open} through the directory it checked (/proc/self/fd isn't usable here, or the ${w.dir} isn't readable: it should be mode 700).`;

/**
 * On Linux, a handle on the directory just checked (same device and inode), through which the files
 * are opened: /proc/self/fd/<n>/<name> resolves from that very directory, like openat, so nothing
 * done to the path after the checks can redirect the opens. Where that isn't available (macOS;
 * Linux without procfs; a directory this user may enter but not read), null: the files are
 * opened by the checked path, as in 0.8.0. But not after a relaxed check (see checkedDir): then
 * the binding is what makes it safe, so no binding means the directory isn't used.
 */
async function bindDir(real, checked, relaxed, w) {
  const without = () => (relaxed ? fail(cantBind(w), { code: 'cant_bind' }) : null);
  if (process.platform !== 'linux' || constants.O_DIRECTORY === undefined) return without();
  let fh;
  try {
    fh = await open(real, constants.O_RDONLY | constants.O_DIRECTORY | (constants.O_NOFOLLOW ?? 0));
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ELOOP' || e.code === 'ENOTDIR') fail(changedText(w), { code: 'changed' });
    return without();
  }
  try {
    const st = await fh.stat({ bigint: true });
    if (!sameDir(st, checked)) fail(changedText(w), { code: 'changed' });
    const path = `/proc/self/fd/${fh.fd}`;
    // The fd folder itself is procfs (statfs of the link would report the directory's).
    const fs = await statfs('/proc/self/fd').catch(() => null);
    const via = fs?.type === PROC_SUPER_MAGIC ? await stat(path, { bigint: true }).catch(() => null) : null;
    if (!via || !sameDir(via, checked)) {
      await fh.close();
      return without();
    }
    return fh;
  } catch (e) {
    await fh.close().catch(() => {});
    if (e instanceof DirError) throw e;
    fail(`Can't check the ${w.dir} (${e.code || 'error'}).`, { code: 'cant_check' });
  }
}

/**
 * May its owner do all that is needed? In uploads/ Claude copies files (write) and the service opens them by
 * name (search). saved/ has to be listed, too (w.list): or what a killed service left there would never be found.
 */
const usable = (st, w) => { const needs = w.list ? 0o700 : 0o300; return (Number(st.mode) & needs) === needs; };
const notUsable = (w) => `The ${w.dir} can't be used by its owner: ${w.owner} (its mode should be 700).`;

/**
 * Whether the directory can be used now, by the same checks, as this process sees
 * it (the service may run in a sandbox): { ok: true, dir } with the resolved path, or { ok: false,
 * code, level?, path?, dev?, ino?, message } (dev and ino as strings). For setup and check
 * (SPEC §8.2). `homeDir` and `view` are for tests.
 */
export async function dirStatus(dir, w, { homeDir, view } = {}) {
  try {
    const ids = view ?? await readIdView();
    const { real, st, relaxed } = await checkedDir(dir, ids, homeDir, w);
    const fh = await bindDir(real, st, relaxed, w);
    await fh?.close().catch(() => {});
    if (!usable(st, w)) {
      return { ok: false, code: 'not_usable', path: real, dev: String(st.dev), ino: String(st.ino), message: notUsable(w) };
    }
    return { ok: true, dir: real };
  } catch (e) {
    if (e instanceof DirError) return { ok: false, code: e.info?.code ?? 'cant_check', ...e.info, message: e.message };
    return { ok: false, code: 'cant_check', message: `Can't check the ${w.dir} (${e.code || 'error'}).` };
  }
}

/**
 * The directory checked and, on Linux, bound: { at, real, st, ids, fh, close() }. `at` is what to join file
 * names to. Throws DirError.
 */
export async function openDir(dir, w, { homeDir, view } = {}) {
  const ids = view ?? await readIdView();
  const { real, st, relaxed } = await checkedDir(dir, ids, homeDir, w);
  if (w.list && !usable(st, w)) fail(notUsable(w), { code: 'not_usable' });
  const fh = await bindDir(real, st, relaxed, w);
  return { at: fh ? `/proc/self/fd/${fh.fd}` : real, real, st, ids, fh, close: async () => { await fh?.close().catch(() => {}); } };
}
