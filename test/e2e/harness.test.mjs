// The test harness itself: nothing of a launched Chrome is left behind, also when the test file
// that launched it fails, forgets to close it or is stopped. (Each profile folder takes 30 MB.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const LIB = new URL('./lib/chrome.js', import.meta.url).href;

/** Run a script that launches Chrome as `b` and prints its process id and profile folder, then does `rest`. */
async function run(rest, { signal = null } = {}) {
  const script = `const { launchChrome } = await import(${JSON.stringify(LIB)});
    const { existsSync } = await import('node:fs');
    const b = await launchChrome();
    console.log(JSON.stringify({ pid: b.proc.pid, dir: b.userDataDir, used: existsSync(b.userDataDir) }));
    ${rest}`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const deadline = Date.now() + 20_000;
  while (!out.includes('\n') && Date.now() < deadline) await sleep(50);
  const { pid, dir, used } = JSON.parse(out);
  assert.ok(used);
  if (signal) child.kill(signal);
  const code = await exited;
  // Chrome is in a process group of its own: signal 0 to the group fails once nobody is left in it.
  // (The group can take a moment to end after a script that could not wait for it.)
  let alive = true;
  for (let i = 0; alive && i < 100; i++) {
    try { process.kill(-pid, 0); await sleep(20); } catch { alive = false; }
  }
  return { code, left: existsSync(dir), alive };
}

test('nothing is left of a Chrome that was closed, forgotten, or whose test file failed or was stopped', async () => {
  assert.deepEqual(await run('await b.close();'), { code: 0, left: false, alive: false }, 'closed');
  assert.deepEqual(await run('process.exit(3);'), { code: 3, left: false, alive: false }, 'the file ends early');
  assert.deepEqual(await run('throw new Error("fails");'), { code: 1, left: false, alive: false }, 'the file fails');
  assert.deepEqual(await run('await new Promise(() => {});', { signal: 'SIGTERM' }), { code: 143, left: false, alive: false }, 'the file is stopped');
});
