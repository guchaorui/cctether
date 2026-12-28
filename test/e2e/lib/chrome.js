// Launch Chrome for Testing with unpacked extensions and a CDP connection.

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { existsSync, readlinkSync, rmSync } from 'node:fs';
import { constants, tmpdir, homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CDP } from './cdp.js';

export async function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const mac = process.platform === 'darwin';
  const base = mac ? join(homedir(), 'Library', 'Caches', 'ms-playwright') : join(homedir(), '.cache', 'ms-playwright');
  const inside = mac ? [`chrome-mac-${process.arch === 'arm64' ? 'arm64' : 'x64'}`, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing']
    : ['chrome-linux64', 'chrome'];
  if (existsSync(base)) {
    const dirs = (await readdir(base)).filter((d) => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
    for (const d of dirs) {
      const p = join(base, d, ...inside);
      if (existsSync(p)) return p;
    }
  }
  throw new Error('Chrome for Testing not found. Set CHROME_PATH.');
}

// Chrome is a group of processes, and the last ones (the network service, for one) still write to
// the profile after the main one has gone: the folder can be removed once the whole group is.

/** Browsers not closed yet, { pid, userDataDir }: ended when this process ends, whatever happens in it. */
const running = new Set();

function kill({ pid }) {
  try { process.kill(-pid, 'SIGKILL'); } catch { /* none left */ }
}

function alive({ pid }) {
  try { process.kill(-pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function removeProfile({ userDataDir }) {
  const dirs = [userDataDir];
  // Chrome keeps its lock's socket in a folder of its own in the temp folder.
  try {
    const dir = dirname(readlinkSync(join(userDataDir, 'SingletonSocket')));
    if (/^\.?(org\.chromium|com\.google)\./.test(basename(dir))) dirs.push(dir);
  } catch { /* it had none yet */ }
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
}

process.on('exit', () => {
  for (const b of running) {
    kill(b);
    try { removeProfile(b); } catch (e) { console.error(`could not remove ${b.userDataDir}: ${e.message}`); }
  }
});
// Being told to stop (Ctrl-C, a time limit) runs no 'exit' handlers by itself.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => process.exit(128 + constants.signals[sig]));

/**
 * @param {object} opts
 * @param {string[]} [opts.extensions] absolute paths of unpacked extensions
 * @param {boolean} [opts.headless=true]
 * @param {string[]} [opts.args]
 * @param {object} [opts.env]
 * @param {object} [opts.prefs] settings of the profile, as in Chrome's Preferences file
 */
export async function launchChrome({ extensions = [], headless = true, args = [], env = {}, prefs = null } = {}) {
  const exe = await findChrome();
  const userDataDir = await mkdtemp(join(tmpdir(), 'cctether-chrome-'));
  if (prefs) {
    await mkdir(join(userDataDir, 'Default'));
    await writeFile(join(userDataDir, 'Default', 'Preferences'), JSON.stringify(prefs));
  }
  const flags = [
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-pipe',
    '--enable-unsafe-extension-debugging',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-search-engine-choice-screen',
    '--password-store=basic',
    '--use-mock-keychain',
    ...(headless ? ['--headless'] : []),
    ...args,
    'about:blank',
  ];
  // detached: in a process group of its own.
  const proc = spawn(exe, flags, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], env: { ...process.env, ...env }, detached: true });
  const me = { pid: proc.pid, userDataDir };
  running.add(me);
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d; if (stderr.length > 100000) stderr = stderr.slice(-50000); });
  const cdp = CDP.fromPipe(proc.stdio[3], proc.stdio[4]);
  const close = async () => {
    cdp.close();
    kill(me);
    // (Not for ever: where nobody collects ended processes, as in a plain container, the group stays.)
    for (const end = Date.now() + 5000; alive(me) && Date.now() < end;) await sleep(20);
    removeProfile(me);
    running.delete(me);
  };
  const extensionIdsByPath = {};
  try {
    await cdp.send('Browser.getVersion').catch((e) => {
      throw new Error(`Chrome did not answer over the debugging pipe: ${e.message}\n${stderr}`);
    });
    for (const path of extensions) {
      // Same code path as "Load unpacked" on chrome://extensions.
      const { id } = await cdp.send('Extensions.loadUnpacked', { path });
      extensionIdsByPath[path] = id;
    }
  } catch (e) {
    await close();
    throw e;
  }

  return {
    cdp,
    proc,
    extensionIdsByPath,
    userDataDir,
    stderr: () => stderr,
    /** Wait for an extension service worker target and return its CDP session. */
    async extensionWorker(extensionId, timeoutMs = 10000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const { targetInfos } = await cdp.send('Target.getTargets');
        const t = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${extensionId}/`));
        if (t) {
          // A freshly started worker can briefly expose a context without extension bindings.
          const s = await cdp.attach(t.targetId);
          const ok = await s.evaluate('typeof chrome === "object" && typeof chrome.runtime?.id === "string"').catch(() => false);
          if (ok) return s;
          await s.detach();
        }
        await sleep(100);
      }
      throw new Error(`Service worker for ${extensionId} not found`);
    },
    async extensionIds() {
      const { targetInfos } = await cdp.send('Target.getTargets');
      return [...new Set(targetInfos.filter((t) => t.url.startsWith('chrome-extension://'))
        .map((t) => new URL(t.url).host))];
    },
    /** End Chrome and remove its profile folder. */
    close,
  };
}
