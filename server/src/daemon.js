// The resident service: extension entrance + control entrance (SPEC §4.1).

import { loadConfig, initConfig, paths, trustProxy, localUrl, WS_PATH, ConfigError } from './config.js';
import { keyFingerprint } from './pairing.js';
import { Gateway } from './gateway.js';
import { startControl, adminRequest, AlreadyRunningError } from './control.js';
import { checkAddress } from './check.js';
import { createMcpSession, isSessionId, lineSplitter } from './mcp.js';
import { scriptsDir, ensureScriptsDir } from './evalfile.js';
import { uploadsDir, ensureUploadsDir, uploadsDirStatus } from './uploads.js';
import { savedDir, ensureSavedDir, savedDirStatus, savedLeft, savesOver, sweepSaved } from './saved.js';
import { freePortAfter } from './system.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * @param {object} o
 * @param {boolean} [o.takeOver]  the systemd service (`daemon --takeover`): if a copy started by Claude Code (`cctether mcp`)
 *   holds the port, stop it and take its place instead of exiting. Otherwise systemd would restart
 *   this service every few seconds until it gave up, and the stray copy would stay in charge.
 */
export async function runDaemon({ dir, version, log, port: portOverride, exitOnSignal = true, takeOver = false }) {
  const P = paths(dir);
  let { cfg, created } = initConfig(dir);
  if (created) log(`created ${P.config} with a new key`);
  const port = portOverride ?? cfg.port;

  const gateway = new Gateway({ key: cfg.key, extensionIds: cfg.extensionIds, path: WS_PATH, version, log, trustProxy: trustProxy(cfg) });
  let boundPort;
  try {
    boundPort = takeOver ? await listenTakingOver(gateway, port, P, log) : await gateway.listen(port);
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    // Either another cctether service holds the port (fine) or some other program does.
    for (let i = 0; i < 20; i++) {
      const st = await adminRequest(P.socket, { cmd: 'status' }, 1000);
      if (st?.ok) {
        log(`already running (pid ${st.pid})`);
        return { alreadyRunning: true };
      }
      await sleep(100);
    }
    // No stack trace: whoever starts this by hand to see what is wrong should see just that.
    // Our own service can have the port and only be out of reach (its control socket was deleted):
    // with another port there would be two of them, and the browser with the old one.
    if ((await checkAddress({ url: localUrl({ port }), key: cfg.key, extensionId: cfg.extensionIds[0], timeoutMs: 3000 })).ok) {
      throw new ConfigError(`The cctether service of these settings already runs on port ${port}, but it doesn’t answer commands. Run \`cctether check\`: it says how to restart it.`);
    }
    throw new ConfigError(`Port ${port} on 127.0.0.1 is used by another program, or by a cctether with other settings (another user’s, for example). Choose another port with \`cctether setup --port ${await freePortAfter(port)}\`, then paste the new connection code (\`cctether pair\`) into the extension.`);
  }

  const startedAt = Date.now();
  const scripts = scriptsDir(P.dir);
  ensureScriptsDir(scripts);
  const uploadDir = uploadsDir(P.dir);
  ensureUploadsDir(uploadDir);
  const saveDir = savedDir(P.dir);
  ensureSavedDir(saveDir);
  const uploads = { busy: false }; // one upload at a time, across all sessions
  const lastCalls = new Map(); // session id → when it last called the browser (mcp.js)
  let sessions = 0;
  let control;
  try {
    control = await startControl({
      socketPath: P.socket,
      log,
      onMcp(socket, rest, preamble) {
        sessions++;
        // A `cctether mcp` older than 0.11.0 names none: its connection counts as a session.
        const sessionId = isSessionId(preamble.session) ? preamble.session : randomUUID();
        const write = (line) => { if (!socket.destroyed) socket.write(line + '\n'); };
        ensureScriptsDir(scripts); // again here: it may have been deleted meanwhile
        ensureUploadsDir(uploadDir);
        ensureSavedDir(saveDir);
        const session = createMcpSession({ write, browser: gateway, version, log, scriptsDir: scripts, uploadsDir: uploadDir, savedDir: saveDir, uploads, sessionId, lastCalls, startedAt });
        const feed = lineSplitter((line) => {
          // Not after hanging up on an over-long line: requests that came in the same chunk
          // would run (a click, say) with nobody to get the result, and be retried.
          if (socket.destroyed) return;
          session.handleLine(line).catch((e) => log(`mcp error: ${e.message}`));
        }, { onOverflow: () => socket.destroy() });
        socket.on('data', feed);
        socket.on('close', () => { sessions--; session.close(); });
        if (rest) feed(rest);
      },
      async onAdmin(req) {
        switch (req.cmd) {
          case 'status':
            return {
              ok: true, pid: process.pid, version, port: boundPort, path: WS_PATH,
              publicUrl: cfg.publicUrl, trustProxy: gateway.trustProxy, fingerprint: keyFingerprint(cfg.key), startedAt,
              browser: gateway.status(), mcpSessions: sessions,
            };
          case 'uploads':
            // Can upload_file and save_as use their directories, as this service sees them, and
            // how much lies in the second (SPEC §8.2)? Only setup and check ask, separately from
            // `status`, so a slow file system never delays that. (Before 0.17.0: `uploads` alone.)
            return { ok: true, uploads: await uploadsDirStatus(uploadDir), saved: { ...await savedDirStatus(saveDir), ...await savedLeft(saveDir) } };
          case 'reload':
            return reload();
          case 'stop':
            setImmediate(() => shutdown('stop command'));
            return { ok: true };
          default:
            return { ok: false, error: 'unknown command' };
        }
      },
    });
  } catch (e) {
    await gateway.close();
    if (e instanceof AlreadyRunningError) {
      log(e.message);
      return { alreadyRunning: true };
    }
    throw e;
  }

  // Only now: with the control socket ours, no other service works in this directory.
  sweepSaved(saveDir).then((n) => { if (n) log(`removed ${n} unfinished file${n === 1 ? '' : 's'} from the saved directory`); });

  function reload() {
    const next = loadConfig(dir);
    if (!next) return { ok: false, error: 'config.json is missing' };
    const keyChanged = Buffer.compare(next.key, cfg.key) !== 0;
    gateway.setExtensionIds(next.extensionIds);
    gateway.trustProxy = trustProxy(next);
    gateway.setKey(next.key);
    const portChanged = next.port !== cfg.port;
    cfg = next;
    log(`config reloaded${keyChanged ? ' (new key)' : ''}${portChanged ? ' (port change needs a restart)' : ''}`);
    return { ok: true, keyChanged, portChanged };
  }

  let stopping = false;
  async function shutdown(why) {
    if (stopping) return;
    stopping = true;
    log(`stopping (${why})`);
    await control.close();
    await gateway.close();
    await savesOver(2000); // (their hidden files go away, now that no answer comes any more)
    if (exitOnSignal) process.exit(0);
  }

  if (exitOnSignal) {
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGHUP', () => { try { reload(); } catch (e) { log(`reload failed: ${e.message}`); } });
  }

  log(`cctether ${version} listening on 127.0.0.1:${boundPort}${WS_PATH} (key ${keyFingerprint(cfg.key)})`);
  return { port: boundPort, gateway, shutdown };
}

/** Listen on the port; while another cctether service holds it, ask that one to stop (up to ~10 s). */
async function listenTakingOver(gateway, port, P, log) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      return await gateway.listen(port);
    } catch (e) {
      if (e.code !== 'EADDRINUSE' || Date.now() > deadline) throw e;
    }
    const st = await adminRequest(P.socket, { cmd: 'status' }, 1000);
    if (st?.ok && st.pid !== process.pid) {
      log(`taking over from the service started outside systemd (pid ${st.pid})`);
      await adminRequest(P.socket, { cmd: 'stop' }, 1000);
    }
    await sleep(150);
  }
}
