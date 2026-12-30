// For saved.test.js: saving in another process.
//   <dir> <name> <step to die at, or none> <text> [home]
//   --full <dir>           <dir> is a small file system: full before the script, or while it runs
//   --go-on <dir> <who>    save under n0, n1, ... (all processes the same) until killed, and print what was reported as saved
import { prepareSave, ensureSavedDir } from '../../src/saved.js';
import { closeSync, openSync, readFileSync, readdirSync, rmSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

const [what, ...rest] = process.argv.slice(2);
if (what === '--full') {
  const [root] = rest;
  const dir = join(root, 'saved');
  ensureSavedDir(dir);
  const fill = () => { const fd = openSync(join(root, 'filler'), 'a'); try { for (;;) writeSync(fd, Buffer.alloc(4096)); } catch { closeSync(fd); } };
  const text = '中'.repeat(100_000);
  const out = {};
  fill();
  try { await prepareSave('t', dir, { homeDir: root }); out.before = 'prepared'; } catch (e) { out.before = e.message; }
  out.leftBefore = readdirSync(dir);
  rmSync(join(root, 'filler'));
  const s = await prepareSave('t', dir, { homeDir: root });
  fill();
  try { await s.save(text); out.meanwhile = readFileSync(join(dir, 't'), 'utf8') === text ? 'the whole text' : 'something else'; } catch (e) { out.meanwhile = e.message; }
  await s.drop();
  out.leftMeanwhile = readdirSync(dir);
  console.log(JSON.stringify(out));
} else if (what === '--go-on') {
  const [dir, who] = rest;
  for (let i = 0; ; i++) {
    const id = `${who}-${i}`;
    try {
      const s = await prepareSave(`n${i}`, dir, { homeDir: dirname(dir) });
      const r = await s.save(`BEGIN ${id} ${'z'.repeat(20_000)} END ${id}`);
      await s.drop();
      writeSync(1, `${r.name} ${id}\n`);
    } catch (e) {
      if (!/already/.test(e.message)) writeSync(2, `${e.message}\n`);
    }
  }
} else {
  const [name, at, text, homeDir] = rest;
  const s = await prepareSave(name, what, { step: (x) => { if (x === at) process.kill(process.pid, 'SIGKILL'); }, ...(homeDir && { homeDir }) });
  await s.save(text);
  await s.drop();
}
