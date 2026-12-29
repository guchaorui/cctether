// upload_file, and type's `file` (SPEC §5.2): the service reads the files from cctether's own uploads
// directory and sends their contents to the extension, which gives them to a file input on the page,
// or types them into a field. Only that directory: taking any path would let Claude push any file on
// this computer (keys, configs, files Claude Code's own permissions keep it from reading) to a
// website. Claude copies a file in first, which Claude Code's permissions do govern.
//
// Stricter than evaluate's `file` (evalfile.js): a name, not a path; no links, no hard links;
// the directories above must not be changeable by other users (so nothing can be swapped
// between the checks and the open); the opened file is checked again, and read to its size.

import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { ensurePrivateDir } from './evalfile.js';
import { DirError, dirStatus, idView, openDir, ownerKind, parseUidMap, uid } from './privatedir.js';

export const UPLOAD_MAX_BYTES = 20 * 1024 * 1024; // all files of one call together
export const UPLOAD_MAX_FILES = 10;
export const TEXT_MAX_CHARS = 100_000; // the same limit as type's `text`
const NAME_MAX_BYTES = 255;

export { DirError as UploadError, parseUidMap, idView, ownerKind };

const fail = (m, info) => { throw new DirError(m, info); };

export const uploadsDir = (configDir) => join(configDir, 'uploads');
export const ensureUploadsDir = ensurePrivateDir;

/** MIME types by extension; anything else is application/octet-stream. */
const MIME = {
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.tsv': 'text/tab-separated-values',
  '.json': 'application/json', '.xml': 'application/xml', '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.yaml': 'application/yaml', '.yml': 'application/yaml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.avif': 'image/avif', '.heic': 'image/heic', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
  '.tif': 'image/tiff', '.tiff': 'image/tiff',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.flac': 'audio/flac',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.zip': 'application/zip', '.gz': 'application/gzip', '.tgz': 'application/gzip', '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.doc': 'application/msword', '.xls': 'application/vnd.ms-excel', '.ppt': 'application/vnd.ms-powerpoint',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text', '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.epub': 'application/epub+zip', '.rtf': 'application/rtf',
};

export function mimeType(name) {
  return MIME[extname(name).toLowerCase()] ?? 'application/octet-stream';
}

/** Why `name` is not a plain file name in the uploads directory, or null. */
export function badName(name) {
  if (typeof name !== 'string' || name === '') return 'is empty';
  if (!name.isWellFormed()) return 'is not valid text';
  if (/[\u0000-\u001f\u007f-\u009f]/.test(name)) return 'contains a control character';
  if (/[/\\]/.test(name)) return 'is a path: pass just the file name (files are read from the uploads directory only)';
  if (name.startsWith('.')) return 'starts with "." (hidden files are not read)';
  if (Buffer.byteLength(name) > NAME_MAX_BYTES) return 'is too long';
  return null;
}

// Which directory, and who can change it, is privatedir.js's business.
const WORDS = {
  dir: 'uploads directory', wont: 'cctether reads no files from it', none: 'cctether reads no files from the uploads directory',
  risk: 'they could be swapped while being read', make: 'Create it, copy the files into it, then try again.', open: 'open the files',
  look: 'Others may have put files there: look at what is in it', owner: 'files can\'t be copied into it or opened',
};
/** Whether upload_file can use the uploads directory now (see dirStatus). */
export const uploadsDirStatus = (dir, opts) => dirStatus(dir, WORDS, opts);

const TOO_BIG = `The files are larger than ${UPLOAD_MAX_BYTES / 1048576} MiB in all, the most upload_file takes at a time.`;

/**
 * Read the files `names` from the uploads directory `dir`, all checked before any is returned.
 * Returns [{ name, type, bytes }]. Throws UploadError with a message for Claude, never with file
 * contents. tooBig: what to say about more than maxBytes. `homeDir`, `view` and `afterCheck` are for
 * tests (default: the password database, /proc).
 */
export async function readUploads(names, dir, { maxBytes = UPLOAD_MAX_BYTES, tooBig = TOO_BIG, homeDir, view, afterCheck } = {}) {
  if (!Array.isArray(names) || !names.length) fail('Pass at least one file name in `files`.');
  if (names.length > UPLOAD_MAX_FILES) fail(`At most ${UPLOAD_MAX_FILES} files at a time.`);
  const seen = new Set();
  for (const n of names) {
    const why = badName(n);
    if (why) fail(`The file name ${JSON.stringify(String(n).slice(0, 100))} ${why}.`);
    if (seen.has(n)) fail(`${JSON.stringify(n)} is in \`files\` twice.`);
    seen.add(n);
  }
  const d = await openDir(dir, WORDS, { homeDir, view });
  try {
    await afterCheck?.();
    return await readAll(names, d.at, d.ids, maxBytes, tooBig);
  } finally {
    await d.close();
  }
}

async function readAll(names, at, ids, maxBytes, tooBig) {
  const me = uid();
  const out = [];
  let left = maxBytes;
  for (const name of names) {
    const p = join(at, name);
    let fh;
    try {
      // O_NOFOLLOW: no link (also one put there after the checks); O_NONBLOCK: a FIFO doesn't
      // block the open (fstat then refuses it).
      fh = await open(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0));
    } catch (e) {
      if (e.code === 'ENOENT') fail(`There is no file ${JSON.stringify(name)} in the uploads directory. Copy it there first.`);
      if (e.code === 'ELOOP' || e.code === 'EMLINK') fail(`${JSON.stringify(name)} in the uploads directory is a link, which cctether doesn't follow. Copy the file itself there.`);
      fail(`Can't open ${JSON.stringify(name)} in the uploads directory (${e.code || 'error'}).`);
    }
    try {
      const st = await fh.stat();
      if (!st.isFile()) fail(`${JSON.stringify(name)} in the uploads directory is not a regular file.`);
      if (me !== null && ownerKind(st.uid, me, ids) !== 'me') fail(`${JSON.stringify(name)} in the uploads directory belongs to another user.`);
      if (st.nlink !== 1) fail(`${JSON.stringify(name)} in the uploads directory has other hard links, so cctether doesn't read it. Copy the file there instead of linking it.`);
      if (st.size > left) fail(tooBig);
      // From the opened file, at most one byte more than is left (it may grow meanwhile).
      const buf = Buffer.alloc(Math.min(left, st.size) + 1);
      let n = 0;
      while (n < buf.length) {
        const { bytesRead } = await fh.read(buf, n, buf.length - n, n);
        if (!bytesRead) break;
        n += bytesRead;
      }
      if (n > left) fail(tooBig);
      if (n !== st.size) fail(`${JSON.stringify(name)} changed while it was being read. Try again once it is complete.`);
      left -= n;
      out.push({ name, type: mimeType(name), bytes: buf.subarray(0, n) });
    } finally {
      await fh.close().catch(() => {});
    }
  }
  return out;
}

/**
 * The text of the file `name` in the uploads directory `dir`, for type. One line break at its end is
 * left out: editors put one there, and typed into a terminal it would run the last line. Throws
 * UploadError like readUploads. `opts` as there, for tests.
 */
export async function readUploadText(name, dir, opts = {}) {
  const file = JSON.stringify(name);
  const tooLong = `${file} is too long: \`file\` takes at most ${TEXT_MAX_CHARS} characters. Split it into several files.`;
  // No character takes more than 3 bytes per UTF-16 unit; then a byte order mark, and the line break.
  const [{ bytes }] = await readUploads([name], dir, { ...opts, maxBytes: 3 * TEXT_MAX_CHARS + 5, tooBig: tooLong });
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); // drops a byte order mark
  } catch {
    fail(`${file} is not UTF-8 text.`);
  }
  text = text.replace(/(?:\r\n?|\n)$/, '');
  if (!text) fail(`${file} is empty.`);
  if (text.includes('\0')) fail(`${file} is not a text file (it has NUL characters in it).`);
  if (text.length > TEXT_MAX_CHARS) fail(tooLong);
  return text;
}

/** type's arguments with `file` replaced by `text`, or { error } (a message for Claude). */
export async function expandTypeFile(args, dir) {
  if (!('file' in args)) return 'text' in args ? { args } : { error: `Pass \`text\` (what to type)${dir ? ' or `file`' : ''}.` };
  const { file, ...rest } = args;
  if ('text' in rest) return { error: 'Pass either `text` or `file`, not both.' };
  if (!dir) return { error: '`file` is not available here (no uploads directory).' };
  try {
    return { args: { ...rest, text: await readUploadText(file, dir) } };
  } catch (e) {
    return { error: `Nothing was typed: ${e instanceof DirError ? e.message : `the file couldn't be read (${e.code || 'error'}).`}` };
  }
}
