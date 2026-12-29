// evaluate's `save_as`, the half that has to do with the file system (saved.js): what is where, and
// what becomes of it when something happens in between.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, realpathSync, statSync, lstatSync, chmodSync, readFileSync, readdirSync, renameSync, existsSync, linkSync } from 'node:fs';
import { link } from 'node:fs/promises';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import * as S from '../src/saved.js';

const { ensureSavedDir, savedDir, SaveError, SAVE_MAX_CHARS } = S;

const SECRET = 'sk_test_FAKE_0123456789';
const base = realpathSync(mkdtempSync(join(tmpdir(), 'cct-saved-')));
chmodSync(base, 0o700);
test.after(() => rmSync(base, { recursive: true, force: true }));
const linux = process.platform === 'linux'; // files are opened through the directory; elsewhere by path
const root = process.getuid() === 0;
// As if `base` were this user's home: then these tests also pass inside the service's sandbox, where the
// owner of / and /tmp can't be seen (outside of one it changes nothing).
const H = { homeDir: base };
const prepareSave = (name, dir, o) => S.prepareSave(name, dir, { ...H, ...o });
const sweepSaved = (dir) => S.sweepSaved(dir, H);
const savedLeft = (dir) => S.savedLeft(dir, H);
const savedDirStatus = (dir) => S.savedDirStatus(dir, H);
let n = 0;
/** A fresh configuration directory with its saved directory. */
const fresh = () => { const c = join(base, `c${++n}`); mkdirSync(c, { mode: 0o700 }); const d = savedDir(c); ensureSavedDir(d); return d; };
/** What the service does: prepare, run, save, drop. `run` gives the text. */
async function saveAs(name, dir, run = () => SECRET, { cancelled, ...opts } = {}) {
  const s = await prepareSave(name, dir, opts);
  try { return await s.save(await run(), cancelled); } finally { await s.drop(); }
}
/** `step` for prepareSave: does `f` the first time that `name` is reached. */
const at = (name, f) => { let done = false; return async (s) => { if (s === name && !done) { done = true; await f(); } }; };
const refused = (p, re) => assert.rejects(p, (e) => {
  assert.ok(e instanceof SaveError, e.stack);
  assert.match(e.message, re);
  assert.doesNotMatch(e.message, /FAKE|cct-saved-/, 'neither the text nor a path');
  return true;
});
const text = (...p) => readFileSync(join(...p), 'utf8');
/**
 * A directory that was moved away before the link: on Linux nothing stays in it; elsewhere the hidden
 * file can't be reached any more and is left there, empty.
 */
const nothingIn = (dir) => {
  if (linux) return assert.deepEqual(readdirSync(dir), []);
  for (const f of readdirSync(dir)) assert.deepEqual([f.startsWith('.saving-'), text(dir, f)], [true, '']);
};
const never = () => { throw new Error('the script was run'); };

test('saved: the text as it is, in a private file, and nothing else', async () => {
  const dir = fresh();
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const r = await saveAs('tunnel-token', dir);
  assert.deepEqual(r, { name: 'tunnel-token', path: join(dir, 'tunnel-token'), renamed: false, moved: false });
  const st = lstatSync(r.path);
  assert.equal(st.mode & 0o7777, 0o600);
  assert.equal(st.nlink, 1);
  assert.deepEqual(readdirSync(dir), ['tunnel-token']);
  for (const [i, t] of ['a', 'two\nlines\n', '  spaces  ', '\ufeff中文 😀\0', '中'.repeat(SAVE_MAX_CHARS)].entries()) {
    await saveAs(`t${i}`, dir, () => t);
    assert.ok(readFileSync(join(dir, `t${i}`)).equals(Buffer.from(t)), `exactly the bytes, no line break added: ${i}`);
  }
});

test('saved: names', async () => {
  const dir = fresh();
  for (const ok of ['a', 'CF_ACCESS_CLIENT_SECRET', '1.env', 'a..b', 'con', 'x'.repeat(64)]) await saveAs(ok, dir);
  for (const bad of ['', '.', '..', '.env', '-rf', '_x', '~', '~x', 'a b', 'a/b', '../config.json', '/etc/passwd', 'a\\b', '$HOME', '`id`', '"a"', "it's", 'a*', 'a;b', 'a\nb', 'a\n', 'a\0', 'é', '令牌', 'ａ', 'K\u212a', 'x'.repeat(65), 'a%', undefined, 5]) {
    await refused(prepareSave(bad, dir), /can't be the name of a saved file/);
  }
  assert.equal(readdirSync(dir).length, 6);
});

test('saved: a name that is taken, by whatever, stops it before the script runs', async () => {
  const dir = fresh();
  writeFileSync(join(dir, 'file'), 'mine');
  mkdirSync(join(dir, 'dir'));
  symlinkSync(join(dir, '..', 'nowhere'), join(dir, 'dangling'));
  for (const name of ['file', 'dir', 'dangling']) await refused(saveAs(name, dir, never), /already, and cctether replaces nothing/);
  assert.equal(text(dir, 'file'), 'mine');
  assert.deepEqual(readdirSync(dir).sort(), ['dangling', 'dir', 'file']);
  assert.ok(!existsSync(join(dir, '..', 'nowhere')));
});

test('saved: two calls at once: the second one is refused and its script not run, also if only the case differs', async () => {
  for (const other of ['token', 'TOKEN', 'Token']) {
    const dir = fresh();
    const runs = [];
    const go = (name, v) => saveAs(name, dir, async () => { runs.push(v); await new Promise((r) => setTimeout(r, 20)); return v; }).then(() => 'saved', (e) => e.message);
    const r = await Promise.all([go('token', 'one'), go(other, 'two')]);
    assert.equal(r[0], 'saved');
    assert.match(r[1], new RegExp(`Another call is about to save "${other}"`));
    assert.deepEqual(runs, ['one']);
    assert.deepEqual(readdirSync(dir), ['token']);
  }
  // Free again afterwards, also when the script failed; and a late drop() of an old one frees nothing.
  const dir = fresh();
  const a = await prepareSave('u', dir);
  await a.drop();
  const b = await prepareSave('u', dir);
  await a.drop();
  await refused(prepareSave('U', dir), /Another call/);
  await b.drop();
  assert.deepEqual(readdirSync(dir), []);
  // The same name in another directory is another file.
  const [c, d] = await Promise.all([prepareSave('u', dir), prepareSave('u', fresh())]);
  await c.drop();
  await d.drop();
});

test('saved: a name taken while the script ran: the text gets a name with a number, nothing is replaced', async () => {
  const dir = fresh();
  const r = await saveAs('t', dir, () => { writeFileSync(join(dir, 't'), 'theirs'); symlinkSync('/nonexistent', join(dir, 't-2')); return SECRET; });
  assert.deepEqual(r, { name: 't-3', path: join(dir, 't-3'), renamed: true, moved: false });
  assert.equal(text(dir, 't'), 'theirs');
  assert.equal(text(r.path), SECRET);
  assert.deepEqual(readdirSync(dir).sort(), ['t', 't-2', 't-3']);
});

test('saved: a value that is no text, empty, too long or not Unicode is not saved, and nothing is left', async () => {
  const dir = fresh();
  for (const [v, re] of [[5, /not a text/], [null, /not a text/], [undefined, /not a text/], [{ toString: () => SECRET }, /not a text/], ['', /empty/], ['x'.repeat(SAVE_MAX_CHARS + 1), /longer than 100000/], ['a\ud800', /not valid Unicode/]]) {
    await refused(saveAs('t', dir, () => v), re);
    assert.deepEqual(readdirSync(dir), []);
  }
  await assert.rejects(saveAs('t', dir, () => { throw new Error('the script failed'); }), /the script failed/);
  assert.deepEqual(readdirSync(dir), []);
});

test('saved: the directory (a link, open to others, somebody else\'s, under a writable one, missing)', async () => {
  const elsewhere = join(base, 'elsewhere');
  mkdirSync(elsewhere, { mode: 0o700 });
  const c = join(base, 'linked');
  mkdirSync(c, { mode: 0o700 });
  symlinkSync(elsewhere, savedDir(c));
  await refused(saveAs('t', savedDir(c), never), /not a private directory.*so cctether saves nothing in it\. Look at what is in it, move it away/);
  assert.deepEqual(readdirSync(elsewhere), []);
  const dir = fresh();
  for (const m of [0o770, 0o750, 0o701, 0o777]) {
    chmodSync(dir, m);
    await refused(saveAs('t', dir, never), /not a private directory/);
  }
  chmodSync(dir, 0o500); // can't write in it
  if (!root) await refused(saveAs('t', dir, never), /can't be used by its owner: files can't be made in it/);
  chmodSync(dir, 0o700);
  for (const m of [0o770, 0o720, 0o702]) {
    chmodSync(join(dir, '..'), m);
    await refused(saveAs('t', dir, never), /^The directory 1 level above the saved directory can be changed by another user.*saves nothing in it: what is saved there could be swapped\..*chmod go-w/);
  }
  assert.equal((await savedDirStatus(dir)).code, 'above_writable');
  chmodSync(join(dir, '..'), 0o700);
  if (!root) await refused(saveAs('t', process.platform === 'darwin' ? '/var/root' : '/root', never), /not a private directory/);
  assert.deepEqual(readdirSync(dir), []);
  // Deleted: made again, before the script. Not if that can't be done.
  rmSync(dir, { recursive: true });
  assert.equal((await savedDirStatus(dir)).code, 'missing');
  await saveAs('t', dir);
  assert.deepEqual([statSync(dir).mode & 0o777, readdirSync(dir)], [0o700, ['t']]);
  assert.deepEqual(await savedDirStatus(dir), { ok: true, dir });
  writeFileSync(join(base, 'file'), '');
  await refused(saveAs('t', join(base, 'file', 'saved'), never), /does not exist .*could not be made just now/);
});

test('saved: a directory that its owner can\'t list is refused, as what is left there could not be found', { skip: root && 'root may list everything' }, async () => {
  const dir = fresh();
  chmodSync(dir, 0o300);
  await refused(prepareSave('t', dir), /can't be made in it or found again \(its mode should be 700\)/);
  assert.deepEqual([(await savedDirStatus(dir)).ok, (await savedDirStatus(dir)).code], [false, 'not_usable']);
  chmodSync(dir, 0o700);
  assert.deepEqual(readdirSync(dir), []);
  assert.equal((await savedDirStatus(dir)).ok, true);
});

test('saved: the directory replaced by a link between the check and the first write: nothing goes where that leads', async () => {
  const dir = fresh();
  const evil = join(dir, '..', 'evil');
  mkdirSync(evil, { mode: 0o700 });
  const swap = () => { renameSync(dir, `${dir}-moved`); symlinkSync(evil, dir); };
  // (On Linux what was prepared is still in the directory that was checked; it is refused once there is a text.)
  await refused(saveAs('t', dir, () => SECRET, { step: at('made', swap) }), /Can't write to the saved directory \(ENOENT\)|not a private directory/);
  assert.deepEqual(readdirSync(evil), []);
  nothingIn(`${dir}-moved`);
});

test('saved: the directory deleted, moved, or replaced while the script runs: checked before the text is written, and saved where it belongs', async () => {
  for (const how of ['deleted', 'moved', 'moved, new one there', 'moved, link to it there']) {
    const dir = fresh();
    const away = `${dir}-moved`;
    let steps = [];
    const p = saveAs('t', dir, () => {
      if (how === 'deleted') rmSync(dir, { recursive: true });
      else renameSync(dir, away);
      if (how.includes('new')) mkdirSync(dir, { mode: 0o700 });
      if (how.includes('link')) symlinkSync(away, dir);
      steps = [];
      return SECRET;
    }, { step: (s) => { steps.push(s); if (s === 'written' && existsSync(away)) nothingIn(away); } });
    if (how.includes('link')) {
      await refused(p, /not a private directory/);
    } else {
      assert.deepEqual(await p, { name: 't', path: join(dir, 't'), renamed: false, moved: false });
      assert.deepEqual(steps, ['made', 'ready', 'written', 'linked'], `${how}: prepared once more, and only then written`);
      assert.equal(text(dir, 't'), SECRET, how);
      assert.equal(statSync(dir).mode & 0o777, 0o700);
      assert.deepEqual(readdirSync(dir), ['t']);
    }
    if (how !== 'deleted') nothingIn(away);
  }
  // The path can't be followed any more: not saved, said so without the text, and nothing with the name.
  if (!root) {
    const d = fresh();
    await refused(saveAs('t', d, () => { chmodSync(join(d, '..'), 0o000); return SECRET; }), /Can't check the saved directory \(EACCES\)/);
    chmodSync(join(d, '..'), 0o700);
    nothingIn(d);
  }
});

test('saved: only the hidden file deleted, or another one put in its place: saved, and the other one is left alone', async () => {
  for (const other of [false, true]) {
    const dir = fresh();
    let hidden;
    const r = await saveAs('t', dir, () => {
      [hidden] = readdirSync(dir);
      rmSync(join(dir, hidden));
      if (other) writeFileSync(join(dir, hidden), 'theirs');
      return SECRET;
    });
    assert.equal(text(r.path), SECRET);
    assert.deepEqual(readdirSync(dir).sort(), other ? [hidden, 't'] : ['t']);
    if (other) assert.equal(text(dir, hidden), 'theirs');
  }
  // The same when nothing is saved in the end.
  const dir = fresh();
  const s = await prepareSave('t', dir);
  const [hidden] = readdirSync(dir);
  renameSync(join(dir, hidden), join(dir, 'kept'));
  writeFileSync(join(dir, hidden), 'theirs');
  await s.drop();
  assert.equal(text(dir, hidden), 'theirs');
  assert.equal(text(dir, 'kept'), '', 'ours, moved: emptied');
});

test('saved: the directory moved in the last moment, after the text was written', async () => {
  const dir = fresh();
  const away = `${dir}-moved`;
  const r = await saveAs('t', dir, undefined, { step: at('written', () => renameSync(dir, away)) });
  if (linux) {
    // The link was made in the directory that was checked: there it stays, whole, and that is said.
    assert.deepEqual(r, { name: 't', path: join(dir, 't'), renamed: false, moved: true });
    assert.deepEqual(readdirSync(away), ['t']);
    assert.equal(text(away, 't'), SECRET);
    assert.ok(!existsSync(dir), 'no second copy');
  } else {
    assert.deepEqual(r, { name: 't', path: join(dir, 't'), renamed: false, moved: false });
    assert.equal(text(dir, 't'), SECRET);
    nothingIn(away);
  }
});

test('saved: once the file has its name, nothing here writes to it, removes it, or makes a second one', async () => {
  const cases = {
    'the file is moved away': (dir) => renameSync(join(dir, 't'), join(dir, 'mine')),
    'and another one put in its place': (dir) => { renameSync(join(dir, 't'), join(dir, 'mine')); writeFileSync(join(dir, 't'), 'theirs'); },
    'the file is deleted': (dir) => rmSync(join(dir, 't')),
    'the directory is moved': (dir) => renameSync(dir, `${dir}-moved`),
    'the directory is moved, and there is a new one': (dir) => { renameSync(dir, `${dir}-moved`); mkdirSync(dir, { mode: 0o700 }); writeFileSync(join(dir, 't'), 'theirs'); },
    'the directory can\'t be entered': (dir) => chmodSync(dir, 0o000),
    'the hidden name leads to another file': (dir) => { const f = readdirSync(dir).find((x) => x.startsWith('.')); rmSync(join(dir, f)); writeFileSync(join(dir, f), 'hidden theirs'); },
  };
  for (const [what, f] of Object.entries(cases)) {
    if (root && what.includes('entered')) continue;
    const dir = fresh();
    let links = 0;
    const r = await saveAs('t', dir, undefined, { step: (s) => { if (s === 'linked') { links++; f(dir); } } });
    assert.equal(links, 1, `${what}: no second try`);
    chmodSync(existsSync(dir) ? dir : `${dir}-moved`, 0o700);
    assert.equal(r.name, 't', what);
    assert.equal(r.moved, !what.startsWith('the hidden'), what);
    const all = [dir, `${dir}-moved`].filter(existsSync).flatMap((d) => readdirSync(d).map((x) => text(d, x))).sort();
    const theirs = { 'and another one put in its place': ['theirs'], 'the directory is moved, and there is a new one': ['theirs'], 'the hidden name leads to another file': ['hidden theirs'] }[what] ?? [];
    // The hidden name (of the same file) can't be taken away where the directory can't be entered, or, other
    // than on Linux, where it was moved: the next start does it, if it can.
    const stuck = what.includes('entered') || (!linux && what.startsWith('the directory is moved'));
    const ours = what === 'the file is deleted' ? [] : Array(stuck ? 2 : 1).fill(SECRET);
    assert.deepEqual(all, [...ours, ...theirs].sort(), what);
  }
});

test('saved: a link that was made although the file system said that it failed counts', async () => {
  for (const code of ['EIO', 'EEXIST']) {
    const dir = fresh();
    const lost = async (a, b) => { await link(a, b); throw Object.assign(new Error(code), { code }); };
    assert.deepEqual(await saveAs('t', dir, undefined, { link: lost }), { name: 't', path: join(dir, 't'), renamed: false, moved: false });
    assert.equal(text(dir, 't'), SECRET);
    assert.deepEqual(readdirSync(dir), ['t']);
  }
  // One that really failed is tried once more, from the start; then it is an error.
  let tries = 0;
  const fails = (times) => async (a, b) => { if (++tries <= times) throw Object.assign(new Error('x'), { code: 'EIO' }); await link(a, b); };
  const dir = fresh();
  await saveAs('t', dir, undefined, { link: fails(1) });
  assert.deepEqual([tries, text(dir, 't'), readdirSync(dir)], [2, SECRET, ['t']]);
  tries = 0;
  await refused(saveAs('u', dir, undefined, { link: fails(9) }), /Can't write to the saved directory \(EIO\)/);
  assert.deepEqual([tries, readdirSync(dir)], [2, ['t']]);
});

test('saved: cancelled: looked at before every attempt to link, and not after one that succeeded', async () => {
  const cancelledFrom = (when) => { const c = { now: false }; return { cancelled: () => c.now, step: at(when, () => { c.now = true; }) }; };
  for (const when of ['made', 'ready', 'written']) {
    const dir = fresh();
    await refused(saveAs('t', dir, undefined, cancelledFrom(when)), /It was cancelled/);
    assert.deepEqual(readdirSync(dir), [], when);
  }
  const dir = fresh();
  assert.equal((await saveAs('t', dir, undefined, cancelledFrom('linked'))).moved, false);
  assert.equal(text(dir, 't'), SECRET);
  // While the link is being made: the system has it, and it counts.
  let gone = false;
  const slow = async (a, b) => { gone = true; await link(a, b); };
  assert.equal((await saveAs('u', dir, undefined, { link: slow, cancelled: () => gone })).name, 'u');
  // The name is taken, and it is cancelled before "-2" is tried.
  gone = false;
  const taken = async (a, b) => { gone = true; await link(a, b); };
  await refused(saveAs('v', dir, () => { writeFileSync(join(dir, 'v'), 'theirs'); return SECRET; }, { link: taken, cancelled: () => gone }), /It was cancelled/);
  // It failed, and it is cancelled before it is prepared once more.
  gone = false;
  const steps = [];
  const broken = async () => { gone = true; steps.length = 0; throw Object.assign(new Error('x'), { code: 'EIO' }); };
  await refused(saveAs('w', dir, undefined, { link: broken, cancelled: () => gone, step: (s) => { steps.push(s); } }), /It was cancelled/);
  assert.deepEqual(steps, []);
  assert.deepEqual(readdirSync(dir).sort(), ['t', 'u', 'v']);
  assert.equal(text(dir, 'v'), 'theirs');
});

test('saved: the text is written nowhere before all is looked at once more: a cancelled one is not even in the hidden file', async () => {
  const dir = fresh();
  const s = await prepareSave('t', dir);
  const [hidden] = readdirSync(dir);
  await refused(s.save(SECRET, () => true), /cancelled/);
  assert.doesNotMatch(text(dir, hidden), /FAKE/);
  // A second link to the hidden file that cctether knows nothing of: that file isn't emptied.
  linkSync(join(dir, hidden), join(dir, 'theirs'));
  await s.drop();
  assert.deepEqual(readdirSync(dir), ['theirs']);
  assert.equal(statSync(join(dir, 'theirs')).size, 300_000);
});

test('saved: private from the first moment, whatever the umask', async () => {
  const old = process.umask();
  try {
    for (const u of [0o000, 0o002, 0o022, 0o077, 0o177, 0o777]) {
      process.umask(old);
      const c = join(base, `u${u}`);
      mkdirSync(c, { mode: 0o700 });
      process.umask(u);
      const dir = savedDir(c);
      ensureSavedDir(dir);
      const modes = new Set([statSync(dir).mode & 0o077]);
      if (u & 0o100) { // such a umask makes a directory its own user can't enter: refused, and check says chmod 700
        await assert.rejects(saveAs('t', dir, never), SaveError);
        chmodSync(dir, 0o700);
      }
      const look = () => { for (const f of readdirSync(dir)) modes.add(statSync(join(dir, f)).mode & 0o077); };
      const r = await saveAs('t', dir, undefined, { step: look });
      assert.deepEqual([...modes], [0], `nobody else, ever (umask ${u.toString(8)})`);
      assert.equal(statSync(r.path).mode & 0o777, 0o600);
    }
  } finally { process.umask(old); }
});

const child = fileURLToPath(new URL('./fixtures/save-child.mjs', import.meta.url));

test('saved: kill -9 at every step: the name leads to the whole text or to nothing; the start sweeps the rest', async () => {
  for (const [step, name] of [['made', false], ['ready', false], ['written', false], ['linked', true]]) {
    const dir = fresh();
    const r = spawnSync(process.execPath, [child, dir, 't', step, SECRET, base]);
    assert.equal(r.signal, 'SIGKILL', String(r.stderr));
    const files = readdirSync(dir);
    assert.equal(files.includes('t'), name, step);
    if (name) assert.equal(text(dir, 't'), SECRET);
    assert.equal(files.filter((f) => f.startsWith('.saving-')).length, 1, step);
    // Not ours, however similar: stays.
    for (const f of ['.saving-note', '.saving-0123456789abcdef.txt', 'saving-0123456789abcdef']) writeFileSync(join(dir, f), 'theirs');
    mkdirSync(join(dir, '.saving-0123456789abcdef'));
    symlinkSync(join(dir, 'saving-0123456789abcdef'), join(dir, '.saving-fedcba9876543210'));
    assert.equal(await sweepSaved(dir), 1);
    assert.deepEqual(readdirSync(dir).filter((f) => f !== 't').sort(), ['.saving-0123456789abcdef', '.saving-0123456789abcdef.txt', '.saving-fedcba9876543210', '.saving-note', 'saving-0123456789abcdef']);
    if (name) assert.deepEqual([text(dir, 't'), statSync(join(dir, 't')).nlink], [SECRET, 1]);
  }
});

test('saved: kill -9 at any moment, several processes on the same names: no broken file, and all that was reported is there', async () => {
  const dir = fresh();
  let out = '';
  let err = '';
  for (let round = 0; round < 4; round++) {
    await Promise.all([0, 1, 2].map((i) => new Promise((done) => {
      const p = spawn(process.execPath, [child, '--go-on', dir, `${round}.${i}`]);
      let mine = '';
      const giveUp = setTimeout(() => p.kill('SIGKILL'), 20_000);
      // At work once it has reported something, however long a busy machine takes to start it.
      p.stdout.once('data', () => setTimeout(() => p.kill('SIGKILL'), Math.random() * 150));
      p.stdout.on('data', (d) => { mine += d; });
      p.stderr.on('data', (d) => { err += d; });
      p.on('close', () => { clearTimeout(giveUp); out += mine; done(); });
    })));
    const told = out.split('\n').filter((l) => /^\S+ \S+$/.test(l)).map((l) => l.split(' '));
    out = '';
    const whole = (f) => /^BEGIN (\S+) z{20000} END \1$/.exec(text(dir, f))?.[1];
    for (const f of readdirSync(dir).filter((x) => !x.startsWith('.'))) assert.ok(whole(f), `${f} is whole`);
    for (const [f, id] of told) assert.equal(whole(f), id, 'reported, so it is there');
    for (const i of [0, 1, 2]) assert.ok(told.some(([, id]) => id.startsWith(`${round}.${i}-`)), `each saved something ${err}`);
    await sweepSaved(dir);
    assert.deepEqual(readdirSync(dir).filter((x) => x.startsWith('.')), []);
    rmSync(dir, { recursive: true });
    ensureSavedDir(dir);
  }
  assert.equal(err, '');
});

test('saved: nobody can tell whether the link was made: said so, and no second try', { skip: root && 'root may look everywhere' }, async () => {
  for (const made of [true, false]) {
    const dir = fresh();
    let tries = 0;
    // (Nothing in the directory can be looked at from then on: no right to go in.)
    const lost = async (a, b) => { tries++; if (made) await link(a, b); chmodSync(dir, 0o000); throw Object.assign(new Error('x'), { code: 'EIO' }); };
    const s = await prepareSave('t', dir, { link: lost });
    await assert.rejects(s.save(SECRET), (e) => e instanceof SaveError && e.info.code === 'unclear' && /doesn't say whether there is a file: look whether "t" is in the saved directory/.test(e.message));
    chmodSync(dir, 0o700);
    await s.drop();
    assert.equal(tries, 1);
    if (made) assert.equal(text(dir, 't'), SECRET);
    else assert.ok(!existsSync(join(dir, 't')));
  }
});

test('saved: with every name taken it is not all done a second time', async () => {
  const dir = fresh();
  let tries = 0;
  let made = 0;
  const taken = async () => { tries++; throw Object.assign(new Error('x'), { code: 'EEXIST' }); };
  const step = (x) => { if (x === 'made') made++; };
  await refused(saveAs('t', dir, undefined, { link: taken, step }), /Can't write to the saved directory \(EEXIST\)/);
  assert.deepEqual([tries, made, readdirSync(dir)], [100, 1, []]);
});

test('saved: the sweep at the start leaves this process\'s own work alone', async () => {
  const dir = fresh();
  const s = await prepareSave('t', dir, { step: at('made', async () => assert.equal(await sweepSaved(dir), 0)) });
  assert.equal(await sweepSaved(dir), 0);
  await s.save(SECRET);
  assert.equal(await sweepSaved(dir), 0);
  await s.drop();
  assert.deepEqual([text(dir, 't'), readdirSync(dir)], [SECRET, ['t']]);
  assert.equal(await sweepSaved(join(base, 'nowhere')), 0);
});

test('saved: a full disk stops it before the script; one that fills up meanwhile doesn\'t', async (t) => {
  if (!linux) return t.skip('Linux only');
  const small = join(base, 'small');
  mkdirSync(small, { mode: 0o700 });
  const r = spawnSync('unshare', ['-Urm', 'sh', '-c', 'mount -t tmpfs -o size=1m,mode=700 t "$1" && exec "$2" "$3" --full "$1"', 'sh', small, process.execPath, child], { encoding: 'utf8' });
  if (r.error || /Operation not permitted|Permission denied/.test(r.stderr)) return t.skip(`no user namespaces here: ${r.stderr}`);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { before: "Can't write to the saved directory (ENOSPC).", leftBefore: [], meanwhile: 'the whole text', leftMeanwhile: ['t'] });
});

test('saved: in a user namespace that maps only this user (like the systemd service)', async (t) => {
  if (!linux) return t.skip('Linux only');
  const dir = fresh();
  const r = spawnSync('unshare', ['--user', '--map-current-user', process.execPath, child, dir, 't', 'none', SECRET, join(dir, '..')], { encoding: 'utf8' });
  if (r.error || /Operation not permitted|Permission denied|unrecognized option/.test(r.stderr)) return t.skip(`no user namespaces here: ${r.stderr}`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(text(dir, 't'), SECRET);
  assert.deepEqual(readdirSync(dir), ['t']);
});

test('saved: how much lies there', async () => {
  const dir = fresh();
  assert.deepEqual(await savedLeft(dir), { files: 0, oldest: null });
  await saveAs('a', dir);
  await saveAs('b', dir);
  mkdirSync(join(dir, 'c'));
  writeFileSync(join(dir, '.d'), '');
  execFileSync('touch', ['-t', '202601020304', join(dir, 'a')]);
  const l = await savedLeft(dir);
  assert.equal(l.files, 2);
  assert.deepEqual([new Date(l.oldest).getFullYear(), new Date(l.oldest).getMonth()], [2026, 0]);
  assert.deepEqual(await savedLeft(join(base, 'nope')), {});
});
