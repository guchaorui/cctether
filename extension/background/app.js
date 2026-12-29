// Service-worker application: owns the connection, settings, status and activity log, and routes
// tool calls from the server and commands from the UI pages (see shared/contract.js).

import { KEYS, DEFAULT_SETTINGS, DEFAULT_STATUS, ACTIVITY_MAX, MSG } from '../shared/contract.js';
import { parsePairingCode, keyFingerprint, displayServer, base64urlToBytes, bytesToBase64url } from '../shared/pairing.js';
import { Connection } from './connection.js';
import { runTool, ToolError, TOOL_NAMES } from './tools/index.js';
import { shareTab, unshareTab, tabInfo, countSharedTabs, onSharedTabsChanged } from './tabs.js';
import { detachAll, releaseLeftovers, setDebuggerHooks, pendingEmulations, existingSession } from './debugger.js';
import { withTimeout } from './tools/util.js';
import { anyCareful, isCareful } from './careful.js';
import { isQuiet } from './said.js';
import { updateActionIcon } from './badge.js';

const ALARM = 'cctether-check';
/** After the connection drops, keep debugger sessions this long in case it comes right back. */
const DETACH_GRACE_MS = 30_000;
/** How long a pause may take to let go of every tab before the user can resume all the same. */
const RELEASE_MS = 5000;

const RESUME = 'If you need the browser, ask the user to resume it (cctether toolbar icon → Resume).';
const PAUSED_MESSAGES = {
  user: `The user has paused cctether in the browser, so it will not act on any page. ${RESUME}`,
  debugger_canceled: `The user stopped cctether by clicking "Cancel" on Chrome's debugging bar, which pauses cctether. ${RESUME}`,
};

let status = { ...DEFAULT_STATUS };
let settings = { ...DEFAULT_SETTINGS };
/** Whether `settings` and `status` have been read from storage (init). */
let settingsLoaded = false;
/** Counts pauses: a call that was running at one never goes on, also if the user resumes at once. */
let pauses = 0;
/** Done once every tab is let go of after a pause: resuming waits for it. */
let pausing = Promise.resolve();
let activity = [];
let detachTimer = null;

const log = (...a) => console.log('[cctether]', ...a);

const connection = new Connection({
  onStatus: (patch) => setStatus(patch),
  onCall,
  getInfo,
  onConnectedChange,
  log,
});

// MV3: listeners must be registered synchronously when the worker starts.
chrome.runtime.onMessage.addListener(onMessage);
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === ALARM) ready.then(() => connection.tick());
});
chrome.storage.onChanged.addListener(onStorageChanged);
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') chrome.runtime.openOptionsPage();
});
// Chrome doesn't close a WebSocket when the network goes away; react to the network events
// directly instead of waiting for the heartbeat to time out.
self.addEventListener('offline', () => { ready.then(() => connection.networkLost()); });
self.addEventListener('online', () => { ready.then(() => connection.networkBack()); });
setDebuggerHooks({ onUserCanceled: () => { pause('debugger_canceled'); } });

const ready = init().catch((e) => log('init failed', e));

async function init() {
  const [local, session] = await Promise.all([
    chrome.storage.local.get([KEYS.pairing, KEYS.settings]),
    chrome.storage.session.get([KEYS.status, KEYS.activity]),
  ]);
  // A pause clicked while this was being read counts, whatever was stored before it.
  const early = pauses ? { paused: true, pausedReason: settings.pausedReason } : {};
  settings = { ...DEFAULT_SETTINGS, ...(local[KEYS.settings] ?? {}), ...early };
  settingsLoaded = true;
  activity = Array.isArray(session[KEYS.activity]) ? session[KEYS.activity] : [];
  const saved = session[KEYS.status] ?? null;
  status = { ...DEFAULT_STATUS, ...(saved ?? {}), attachedTabs: 0 };

  if (!(await chrome.alarms.get(ALARM))) chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
  setDebuggerHooks({ onAttachedCountChanged: (n) => setStatus({ attachedTabs: n }) });
  await releaseLeftovers().catch((e) => log('could not look for tabs left attached', e));
  onSharedTabsChanged(refreshSharedCount);
  await refreshSharedCount();

  updateActionIcon(status, settings).catch(() => {});
  const pairing = local[KEYS.pairing];
  if (!pairing) {
    setStatus({ conn: 'unpaired', server: null, error: null, retryAt: null, serverVersion: null });
    return;
  }
  connection.start(
    { url: pairing.url, key: base64urlToBytes(pairing.key) },
    {
      retryAt: saved?.conn === 'disconnected' ? saved.retryAt : null,
      replaced: saved?.conn === 'replaced',
    },
  );
}

function setStatus(patch) {
  const next = { ...status, ...patch };
  if (patch.conn && patch.conn !== status.conn) next.since = Date.now();
  status = next;
  chrome.storage.session.set({ [KEYS.status]: status }).catch(() => {});
  updateActionIcon(status, settings).catch(() => {});
}

async function refreshSharedCount() {
  try {
    const n = await countSharedTabs();
    if (n !== status.sharedTabs) setStatus({ sharedTabs: n });
  } catch {}
}

function getInfo() {
  const ua = navigator.userAgentData;
  const brands = ua?.brands ?? [];
  const brand = brands.find((b) => !/Not.?A.?Brand|Chromium/i.test(b.brand)) ?? brands.find((b) => /Chromium/i.test(b.brand));
  return {
    extension: chrome.runtime.getManifest().version,
    browser: brand ? `${brand.brand} ${brand.version}` : (navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] ?? 'unknown'),
    platform: ua?.platform ?? navigator.platform ?? 'unknown',
  };
}

function onConnectedChange(connected) {
  clearTimeout(detachTimer);
  detachTimer = null;
  if (!connected) {
    detachTimer = setTimeout(() => {
      if (!connection.connected) detachAll('idle').catch(() => {});
    }, DETACH_GRACE_MS);
  }
}

// --- tool calls from the server ----------------------------------------------------------

async function onCall(tool, args, { live = () => true, cancelled = () => false, session = null, fromFile = false } = {}) {
  // Both from before anything is awaited: the service's time runs since the call arrived, and a
  // pause from now on ends this call for good.
  const startedAt = Date.now();
  const before = pauses;
  const paused = () => settings.paused || pauses !== before;
  await ready;
  if (!TOOL_NAMES.includes(tool)) {
    return { ok: false, error: { code: 'bad_args', message: `Unknown tool "${String(tool).slice(0, 50)}". Update the cctether extension?` } };
  }
  if (settings.paused) {
    recordActivity(tool, null, false, 'paused');
    return { ok: false, error: { code: 'paused', message: PAUSED_MESSAGES[settings.pausedReason] ?? PAUSED_MESSAGES.user } };
  }
  try {
    const r = await runTool(tool, args, { paused, live, cancelled, sessionId: session, startedAt, fromFile });
    recordActivity(tool, r?.tab ?? null, true, null, args, r.quiet);
    // (value: the text that evaluate's `save` is about, and in nothing else. See tools/index.js.)
    return { ok: true, data: { content: r.content, ...(r.value !== undefined && { value: r.value }) } };
  } catch (e) {
    const known = e instanceof ToolError;
    const quiet = e?.quiet || isQuiet(tool, args, fromFile);
    recordActivity(tool, e?.tab ?? null, false, known ? e.code : 'internal', args, quiet);
    if (!known) log(`tool ${tool} failed`, quiet ? e?.constructor?.name : e);
    if (known && e.code === 'paused') e.add(settings.paused ? ` ${RESUME}` : ' The user has resumed it since.');
    return {
      ok: false,
      error: known
        ? { code: e.code, message: e.message }
        : { code: 'internal', message: `Unexpected error in the cctether extension${quiet || anyCareful() ? '' : `: ${e?.message ?? e}`}` },
    };
  }
}

/** quiet: only what was done and in which tab, as the page can have put the text of such a call into its title or address (said.js). */
function recordActivity(tool, tab, ok, error, args = null, quiet = false) {
  let host = '';
  // An upload's entry keeps only the site Claude named (and cctether checked): a page that got
  // the files could put them in its title or address.
  const upload = tool === 'upload_file';
  try { host = quiet ? '' : upload ? new URL(args?.origin).host : tab?.url ? new URL(tab.url).host : ''; } catch {}
  const title = quiet || upload || isCareful(tab?.id) ? '' : String(tab?.title ?? '').slice(0, 200);
  const entry = { t: Date.now(), tool, tab: tab ? { id: tab.id, title, host } : null, ok };
  if (error) entry.error = error;
  activity = [entry, ...activity].slice(0, ACTIVITY_MAX);
  chrome.storage.session.set({ [KEYS.activity]: activity }).catch(() => {});
}

// --- settings ----------------------------------------------------------------------------

let settingsQueue = Promise.resolve();
/**
 * Change stored settings: read, merge, write, one change after another, so that two at the same
 * time don't undo each other.
 */
function updateSettings(patch) {
  const run = settingsQueue.then(async () => {
    const stored = (await chrome.storage.local.get(KEYS.settings))[KEYS.settings] ?? {};
    await chrome.storage.local.set({ [KEYS.settings]: { ...DEFAULT_SETTINGS, ...stored, ...patch } });
  });
  settingsQueue = run.catch(() => {});
  return run;
}

/**
 * The user's emergency brake. By the first await, no call can do anything more: new ones are
 * refused, running ones have lost their tab (every session is closed) and see paused().
 * Resolves once the tabs are let go of and the pause is stored.
 */
function pause(reason) {
  pauses++;
  settings = { ...settings, paused: true, pausedReason: reason };
  // After "Cancel" in Chrome's debugging bar nothing may attach again, which would bring the bar back.
  const how = { endDrag: reason !== 'debugger_canceled' };
  pausing = withTimeout(Promise.all([pausing, detachAll('paused', how)]), RELEASE_MS, null).catch(() => {});
  if (settingsLoaded) updateActionIcon(status, settings).catch(() => {}); // else init does
  return Promise.all([pausing, updateSettings({ paused: true, pausedReason: reason })]);
}

/** before: how many pauses there had been when the user clicked: a later one stands. */
async function resume(before) {
  await pausing;
  if (pauses !== before) return;
  settings = { ...settings, paused: false, pausedReason: null };
  updateActionIcon(status, settings).catch(() => {});
  await updateSettings({ paused: false, pausedReason: null });
}

function onStorageChanged(changes, area) {
  if (area !== 'local' || !changes[KEYS.settings] || !settingsLoaded) return;
  const stored = { ...DEFAULT_SETTINGS, ...(changes[KEYS.settings].newValue ?? {}) };
  // Paused or not is decided here, at the click. A write that was under way before it (a change of
  // the language) must not undo that.
  const { paused, pausedReason } = settings;
  settings = { ...stored, paused, pausedReason };
  if (stored.paused !== paused) updateSettings({ paused, pausedReason }).catch(() => {});
  updateActionIcon(status, settings).catch(() => {});
}

// --- messages from the popup / options pages ---------------------------------------------

function onMessage(msg, sender, sendResponse) {
  // Only our own extension pages may send commands.
  if (sender.id !== chrome.runtime.id || !String(sender.url ?? '').startsWith(`chrome-extension://${chrome.runtime.id}/`)) return false;
  // Pausing works right now, not after whatever handling a message waits for.
  if (msg?.type === MSG.setPaused && msg.paused === true) {
    pause('user').then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: 'internal', detail: String(e?.message ?? e) }));
    return true;
  }
  handleUiMessage(msg, pauses).then(sendResponse, (e) => sendResponse({ ok: false, error: 'internal', detail: String(e?.message ?? e) }));
  return true;
}

const validTabId = (id) => Number.isInteger(id) && id >= 0;

/** pausesThen: how many pauses there had been when the message came (the worker may only be starting). */
async function handleUiMessage(msg, pausesThen) {
  await ready;
  switch (msg?.type) {
    case MSG.pair: {
      const p = parsePairingCode(msg.code);
      if (!p.ok) return { ok: false, error: p.error };
      const fingerprint = await keyFingerprint(p.key);
      await chrome.storage.local.set({
        [KEYS.pairing]: { url: p.url, key: bytesToBase64url(p.key), fingerprint, pairedAt: Date.now() },
      });
      connection.start({ url: p.url, key: p.key });
      return { ok: true, fingerprint, server: displayServer(p.url) };
    }
    case MSG.unpair:
      connection.stop();
      await chrome.storage.local.remove(KEYS.pairing);
      await detachAll('idle').catch(() => {});
      return { ok: true };
    case MSG.setPaused: // paused: true was handled at once (onMessage)
      await resume(pausesThen);
      return { ok: true };
    case MSG.setLang:
      if (!['auto', 'zh', 'en'].includes(msg.lang)) return { ok: false, error: 'bad_lang' };
      await updateSettings({ lang: msg.lang });
      return { ok: true };
    case MSG.reconnect:
      connection.reconnectNow();
      return { ok: true };
    case MSG.shareTab:
    case MSG.unshareTab: {
      if (!validTabId(msg.tabId)) return { ok: false, error: 'no_tab' };
      try {
        await (msg.type === MSG.shareTab ? shareTab(msg.tabId) : unshareTab(msg.tabId));
      } catch (e) {
        return { ok: false, error: e?.code ?? 'internal', detail: String(e?.message ?? e) };
      }
      await refreshSharedCount();
      return { ok: true };
    }
    case MSG.tabInfo: {
      if (!validTabId(msg.tabId)) return { ok: false, error: 'no_tab' };
      try {
        return { ok: true, ...(await tabInfo(msg.tabId)) };
      } catch (e) {
        return { ok: false, error: e?.code ?? 'no_tab' };
      }
    }
    default:
      return { ok: false, error: 'unknown_message' };
  }
}

// Debug/test hook, reachable only through DevTools / CDP on this service worker.
self.cctether = { runTool, onCall, getStatus: () => status, getSettings: () => settings, pendingEmulations, existingSession };
