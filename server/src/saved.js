// evaluate's `save_as` (SPEC §5.2): the text a script gives is written to a private file here,
// <config dir>/saved/<name>, and the answer only says so. A value shown on a page can then be handed to
// another program without ever being in the conversation.
//
// Two halves, because the script may show a secret that is shown only once: prepareSave() comes before
// it and does everything that can fail (the name, the directory, the room on the disk, whether links
// work here); save() comes after it. The text is written under a hidden name, and that file is then
// linked to its own name: a link never replaces anything, and whoever waits for the file never sees half
// of it. The link is the boundary: before it, a call that was cancelled leaves nothing; from then on the
// file is the user's, and nothing here writes to it, empties it or removes it, whatever is found out later.

import { constants } from 'node:fs';
import { open, link, lstat, readdir, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ensurePrivateDir } from './evalfile.js';
import { DirError, dirStatus, openDir, ownerKind, uid } from './privatedir.js';

export { DirError as SaveError };

export const SAVE_MAX_CHARS = 100_000; // the same limit as type's `text`
const ROOM = 3 * SAVE_MAX_CHARS; // no character takes more than 3 bytes per UTF-16 unit
const MAX_NUMBER = 100; // the last "-<number>" tried when a name is taken

const fail = (m, info) => { throw new DirError(m, info); };

const WORDS = {
  dir: 'saved directory', wont: 'cctether saves nothing in it', none: 'cctether saves nothing in the saved directory',
  risk: 'what is saved there could be swapped', make: 'It could not be made just now, either.', open: 'write the file',
  look: 'Look at what is in it', owner: 'files can\'t be made in it or found again', list: true,
};

export const savedDir = (configDir) => join(configDir, 'saved');
export const ensureSavedDir = ensurePrivateDir;
/** Whether save_as can use the directory now (see dirStatus). */
export const savedDirStatus = (dir, opts) => dirStatus(dir, WORDS, opts);

/**
 * The one rule for names. Nothing it allows needs quoting in a shell, looks like an option, a hidden
 * file or a path, or can be written in two ways (Unicode).
 */
export const SAVE_NAME = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';
export const isSaveName = (name) => typeof name === 'string' && new RegExp(SAVE_NAME).test(name);
const BAD_NAME = 'can\'t be the name of a saved file: use 1 to 64 letters (a-z, A-Z), digits, ".", "_" and "-", and begin with a letter or a digit, as in "tunnel-token".';

const HIDDEN = /^\.saving-[0-9a-f]{16}$/;
const hiddenName = () => `.saving-${randomBytes(8).toString('hex')}`;

const busyNames = new Set(); // being saved to now, by directory: a second call must not run its script
const busyFiles = new Set(); // this process's own hidden files, for sweepSaved

const lookAt = (p) => lstat(p, { bigint: true }).catch((e) => { if (e.code !== 'ENOENT') throw e; return null; });

/** The same file or directory? (While a file is open here, no other one can get its inode number.) */
const same = (a, b) => !!a && !!b && a.dev === b.dev && a.ino === b.ino;

/** Remove the hidden name `path`, but only if it still leads to `mine`: anything else there is not cctether's. */
async function removeHidden(path, mine) {
  if (same(await lookAt(path).catch(() => null), mine)) await unlink(path).catch(() => {});
}

async function writeAll(fh, buf) {
  for (let n = 0; n < buf.length;) n += (await fh.write(buf, n, buf.length - n, n)).bytesWritten;
}

/** Work that has to do with the file system, its errors told without paths. */
async function onDisk(f) {
  try {
    return await f();
  } catch (e) {
    if (e instanceof DirError) throw e;
    return fail(`Can't write to the saved directory (${e.code || 'error'}).`, { code: e.code || 'error' });
  }
}

/**
 * The directory (made if it is missing), checked, and in it a hidden file that has all the room a text
 * can take: { d, file, at, fh, mine (its lstat), linked, end() }. end() takes the hidden name away, and
 * unless the file has its own name by then (`linked`), what is in it.
 */
async function begin(dir, opts) {
  ensureSavedDir(dir);
  const d = await openDir(dir, WORDS, opts);
  const file = hiddenName();
  const probe = hiddenName();
  const slot = { d, file, at: join(d.at, file), fh: null, mine: null, linked: false, end };
  let ended = false;
  async function end() {
    if (ended) return;
    ended = true;
    if (slot.mine) {
      // Emptied first: a hidden file that was moved away with its directory can't be removed. (A second
      // link that cctether doesn't know of: it may be the user's file already, so that one stays.)
      if (!slot.linked && await slot.fh.stat().then((st) => st.nlink <= 1, () => false)) await slot.fh.truncate(0).catch(() => {});
      for (const f of [file, probe]) await removeHidden(join(d.at, f), slot.mine);
    }
    await slot.fh?.close().catch(() => {});
    busyFiles.delete(file);
    busyFiles.delete(probe);
    await d.close();
  }
  busyFiles.add(file).add(probe);
  try {
    // 600 from the first moment; the umask only takes bits away, and chmod gives those back.
    slot.fh = await open(slot.at, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    slot.mine = await slot.fh.stat({ bigint: true });
    await opts.step?.('made');
    await slot.fh.chmod(0o600);
    await writeAll(slot.fh, Buffer.alloc(ROOM));
    await slot.fh.sync();
    // Some file systems have no links.
    await link(slot.at, join(d.at, probe));
    await removeHidden(join(d.at, probe), slot.mine);
    await opts.step?.('ready');
    return slot;
  } catch (e) {
    await end();
    throw e;
  }
}

/** Does the path still lead to the directory and to the hidden file that were prepared? */
async function inPlace({ d, file, mine }, dir) {
  try {
    return same(await lookAt(dir), d.st) && same(await lookAt(join(dir, file)), mine);
  } catch {
    return false;
  }
}

/**
 * The text into the hidden file, and that file to its name, or to one with a number if somebody took it.
 * Throws only if the file has not got its name; a call that is cancelled by then doesn't get to it.
 */
async function put(slot, { name, dir, buf, stopIfCancelled, step, makeLink }) {
  const { d, fh, at, mine } = slot;
  await writeAll(fh, buf);
  await fh.truncate(buf.length);
  await fh.sync();
  await step?.('written');
  for (let n = 1; ; n++) {
    const as = n === 1 ? name : `${name}-${n}`;
    const to = join(d.at, as);
    stopIfCancelled();
    try {
      await makeLink(at, to);
    } catch (e) {
      // (A network file system may have made the link and lost the answer.)
      const there = await lookAt(to).catch(() => undefined);
      if (there === undefined) {
        // Nobody can tell: no second try, which could make two files of it.
        slot.linked = true;
        fail(`The file system gave an error (${e.code || 'error'}) and doesn't say whether there is a file: look whether ${JSON.stringify(as)} is in the saved directory, without printing it.`, { code: 'unclear' });
      }
      if (!same(there, mine)) {
        if (e.code === 'EEXIST' && n < MAX_NUMBER) continue;
        throw e;
      }
    }
    slot.linked = true;
    await step?.('linked');
    await d.fh?.sync().catch(() => {});
    // Somebody may have moved the directory, or the file itself, just now: then say so, and no more.
    const seen = await lookAt(join(dir, as)).catch(() => null);
    return { name: as, path: join(dir, as), renamed: n > 1, moved: !same(seen, mine) };
  }
}

/**
 * Before the script. Throws SaveError: then it must not be run. Else { save(text, cancelled), drop() };
 * call drop() at the end in any case, and before the answer goes out: it takes the hidden file away.
 * `opts`, for tests: homeDir and view (see openDir), step (called with the name of each step), link (in
 * place of fs.link, for the name of the file).
 */
export async function prepareSave(name, dir, opts = {}) {
  if (!isSaveName(name)) fail(`${JSON.stringify(String(name).slice(0, 100))} ${BAD_NAME}`);
  const key = join(dir, name.toLowerCase()); // "token" and "TOKEN" are one file on a Mac
  if (busyNames.has(key)) fail(`Another call is about to save ${JSON.stringify(name)}. Choose another name.`);
  busyNames.add(key);
  let slot = null;
  let dropped = false;
  const drop = async () => {
    if (dropped) return;
    dropped = true;
    await slot?.end();
    busyNames.delete(key);
  };
  try {
    slot = await onDisk(() => begin(dir, opts));
    if (await onDisk(() => lookAt(join(slot.d.at, name)))) {
      fail(`There is a ${JSON.stringify(name)} in the saved directory already, and cctether replaces nothing there. Choose another name, or delete that one first if nobody needs it.`);
    }
  } catch (e) {
    await drop();
    throw e;
  }

  /**
   * After the script: { name, path, renamed, moved }; moved: the file was saved, but its path doesn't lead
   * to it any more. Throws SaveError if it was not saved. What was prepared may be no good by now (the
   * directory was deleted or moved, say): then it is prepared once more, as there may be no second
   * chance to get the text. cancelled(): looked at up to the link that gives the file its name.
   */
  async function save(text, cancelled = () => false) {
    if (typeof text !== 'string') fail('The value is not a text.');
    if (!text) fail('The value is an empty text.');
    if (text.length > SAVE_MAX_CHARS) fail(`The value is longer than ${SAVE_MAX_CHARS} characters.`);
    if (!text.isWellFormed()) fail('The value is not valid Unicode text, so the file would be different from it.');
    const stopIfCancelled = () => { if (cancelled()) fail('It was cancelled.', { code: 'cancelled' }); };
    const what = { name, dir, buf: Buffer.from(text), stopIfCancelled, step: opts.step, makeLink: opts.link ?? link };
    return onDisk(async () => {
      for (let again = false; ; again = true) {
        stopIfCancelled();
        if (again || !await inPlace(slot, dir)) {
          await slot.end();
          slot = await begin(dir, opts);
          stopIfCancelled();
        }
        try {
          return await put(slot, what);
        } catch (e) {
          // (Once more if the disk had a bad moment, not if it was cancelled or every name is taken.)
          if (again || slot.linked || e.code === 'EEXIST' || e.info?.code === 'cancelled') throw e;
        }
      }
    });
  }

  return { save, drop };
}

/**
 * Remove the hidden files that a service left behind when it was killed at work: there may be a secret in
 * one, and nobody sees it. Once, when the service starts and has the control socket: then no other one works
 * in this directory. Never anything else. Returns how many.
 */
export async function sweepSaved(dir, opts = {}) {
  let d;
  let n = 0;
  try {
    d = await openDir(dir, WORDS, opts);
    for (const f of await readdir(d.at)) {
      if (!HIDDEN.test(f) || busyFiles.has(f)) continue;
      try {
        const st = await lookAt(join(d.at, f));
        if (!st?.isFile() || (uid() !== null && ownerKind(Number(st.uid), uid(), d.ids) !== 'me')) continue;
        await unlink(join(d.at, f));
        n++;
      } catch { /* the others all the same */ }
    }
  } catch { /* a directory that can't be used: check says so */ }
  await d?.close();
  return n;
}

/** Resolves once no hidden file of this process is left, or after `ms`: for a service that is about to end. */
export async function savesOver(ms) {
  for (const end = Date.now() + ms; busyFiles.size && Date.now() < end;) await sleep(20);
}

/** How many files lie in the directory, and since when (ms): { files, oldest }; for `cctether check`. {} if it can't be used. */
export async function savedLeft(dir, opts = {}) {
  let d;
  try {
    d = await openDir(dir, WORDS, opts);
    let files = 0;
    let oldest = null;
    for (const f of await readdir(d.at)) {
      const st = f.startsWith('.') ? null : await lookAt(join(d.at, f));
      if (!st?.isFile()) continue;
      files++;
      oldest = Math.min(oldest ?? Infinity, Number(st.mtimeMs));
    }
    return { files, oldest };
  } catch {
    return {};
  } finally {
    await d?.close();
  }
}
