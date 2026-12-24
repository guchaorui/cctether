// Toolbar popup: connection state, the current tab, pause, recent activity.

import {
  h, rich, icon, setChildren, afterPress, applyStatic, statusView, retryText, stateBadge,
  loadState, onStateChange, send, setPaused, languageFor, setDocumentLanguage, MSG, REPO_URL,
} from '../shared/ui.js';
import { formatClock } from '../shared/i18n.js';

const ACTIVITY_SHOWN = 8;
const app = document.getElementById('app');
const settingsBtn = document.getElementById('open-settings');

let state = null;      // { settings, pairing, status, activity }
let tab = null;        // chrome.tabs.Tab for the tab the popup was opened on
let tabInfo = null;    // { shared, restricted } from the service worker
let asked = 0;         // questions about the tab so far, and the latest of them that is answered
let answered = 0;
let tabBusy = false;
let tabFailed = null;  // the tab (its id) that could not be shared or taken back
let busyAction = null;
let zoom = 1;          // Chrome's default page zoom, which popups follow

// The popup normally acts on the active tab. `?tabId=` lets tests render it for a specific tab.
const forcedTabId = Number(new URLSearchParams(location.search).get('tabId')) || null;

async function main() {
  settingsBtn.append(icon('settings', { size: 18 }));
  settingsBtn.addEventListener('click', openSettings);
  const shown = firstRender();
  // Listening from the start, as a change during the first render would never be shown; but what
  // is shown first has to be complete.
  onStateChange(async (keys) => {
    await shown;
    state = await loadState();
    if (keys.has('status')) await refreshTab();
    render();
  });
  // The page may still be loading, or Claude opens another one in the tab.
  chrome.tabs.onUpdated.addListener(async (id) => {
    await shown;
    if (id !== tab?.id) return;
    await refreshTab();
    render();
  });
  await shown;
  setInterval(tick, 500);
}

async function firstRender() {
  state = await loadState();
  const first = refreshTab();
  // Not for ever: without a picture there is no Pause either.
  await Promise.all([Promise.race([first, new Promise((r) => { setTimeout(r, 1000); })]), readZoom()]);
  // Asking about the tab has started the service worker if it wasn't running (the browser has just
  // been opened): only now is there a status.
  state = await loadState();
  render();
  if (!tabInfo) first.then(render);
}

async function readZoom() {
  try { zoom = (await chrome.tabs.getZoomSettings()).defaultZoomFactor || 1; } catch { /* 1, then */ }
}

async function refreshTab() {
  const mine = ++asked;
  let now = null;
  try {
    now = forcedTabId
      ? await chrome.tabs.get(forcedTabId)
      : (await chrome.tabs.query({ active: true, currentWindow: true }))[0] ?? null;
  } catch { /* it is gone */ }
  if (!tabInfo && mine > answered) tab = now; // else both together, below: the address and what is allowed on it
  const r = now && state.pairing ? await send(MSG.tabInfo, { tabId: now.id }) : {};
  if (mine < answered) return; // a page that changes asks often, and an older answer can come last
  answered = mine;
  tab = now;
  tabInfo = r.ok ? { shared: !!r.shared, restricted: !!r.restricted } : null;
}

function tick() {
  const retry = app.querySelector('.retry');
  if (retry) setChildren(retry, retryText(Number(retry.dataset.at), languageFor(state.settings).t));
}

// ---------------------------------------------------------------------------------------------

const render = afterPress(draw);

function draw() {
  const { lang, t } = languageFor(state.settings);
  setDocumentLanguage(lang, t);
  applyStatic(document, t);

  const view = statusView(state.status, state.settings, state.pairing, t, chrome.runtime.id);
  const paired = view.kind !== 'unpaired';
  const showDebugNote = view.kind === 'connected' && state.status.attachedTabs > 0;

  setChildren(app,
    renderStatus(view, t, showDebugNote),
    paired && renderTab(t),
    paired && renderActivity(t, lang),
  );
  document.body.dataset.state = view.kind;
  fitHeight();
}

/**
 * Chrome cuts a popup off at 600 px and at whole pixels (both in its own pixels, whatever the
 * default page zoom) and makes the rest scroll. Rather than that, the oldest activity goes, at a
 * high zoom all of it, and the page ends on a whole pixel.
 */
const MAX_HEIGHT = 600;
function fitHeight() {
  const height = () => Math.ceil((app.getBoundingClientRect().bottom + scrollY) * zoom - 0.01);
  const rows = [...app.querySelectorAll('.log-row')];
  for (const part of [...rows.slice(1).reverse(), app.querySelector('.activity')]) {
    if (height() <= MAX_HEIGHT) break;
    part?.remove();
  }
  document.body.style.minHeight = `${(height() + 0.02) / zoom}px`; // (+ 0.02: never a hair short of the pixel)
}

function renderStatus(view, t, debugNote = false) {
  const head = h('div', { class: 'status-head' },
    stateBadge(view),
    h('div', { class: 'status-text' },
      h('h1', { class: 'status-title' }, view.title),
      view.server && h('p', { class: 'status-server', title: view.server }, view.server),
      view.link && h('p', { class: 'status-link' },
        h('span', { class: `dot ${view.link.up ? 'tone-ok' : 'tone-neutral'}` }), h('span', {}, view.link.text)),
    ),
    ...view.actions.filter((a) => a.kind === 'ghost').map((a) => actionButton(a, 'btn-sm')),
  );

  const footActions = view.actions.filter((a) => a.kind !== 'ghost');
  const retry = view.retryAt
    && h('span', { class: 'retry', 'data-at': view.retryAt, 'aria-live': 'off' }, retryText(view.retryAt, t));

  return h('section', { class: `status tone-${view.tone}`, 'data-kind': view.kind },
    head,
    view.body && h('p', { class: 'status-body' }, rich(view.body)),
    view.kind === 'unpaired' && h('ol', { class: 'steps' },
      ['state.unpaired.step1', 'state.unpaired.step2', 'state.unpaired.step3'].map((k, i) =>
        h('li', {}, h('span', { class: 'step-n' }, String(i + 1)), h('span', {}, rich(t(k)))))),
    view.detail && h('p', { class: 'status-detail' }, view.detail),
    (footActions.length || retry) && h('div', { class: 'status-foot' },
      footActions.map((a) => actionButton(a)),
      retry && h('span', { class: 'retry-wrap' }, icon('clock', { size: 13 }), retry),
    ),
    debugNote && h('p', { class: 'status-note' }, icon('info', { size: 14 }), h('span', {}, t('debugbar.note'))),
  );
}

function actionButton(a, extra = '') {
  return h('button', {
    type: 'button',
    class: `btn btn-${a.kind} ${extra}`.trim(),
    disabled: busyAction === a.id,
    onclick: () => runAction(a.id),
  }, a.icon && icon(a.icon, { size: 14 }), a.label);
}

async function runAction(id) {
  switch (id) {
    case 'setup':
    case 'pairAgain':
      return openSettings();
    case 'getUpdate':
      await chrome.tabs.create({ url: REPO_URL });
      return window.close();
  }
  busyAction = id;
  render();
  if (id === 'pause' || id === 'resume') await setPaused(id === 'pause');
  else if (id === 'reconnect') await send(MSG.reconnect);
  busyAction = null;
  state = await loadState();
  render();
}

async function openSettings() {
  await chrome.runtime.openOptionsPage();
  window.close();
}

// ---------------------------------------------------------------------------------------------

function renderTab(t) {
  const count = state.status.sharedTabs ?? 0;
  const headRow = h('div', { class: 'section-head' },
    h('h2', {}, t('tabs.heading')),
    h('span', { class: 'section-aside' }, t('tabs.count', { n: count })));

  if (!tab) return h('section', { class: 'tab-section' }, headRow);

  const restricted = tabInfo?.restricted ?? isRestrictedUrl(tab.url);
  const shared = !!tabInfo?.shared && !restricted;
  const host = hostOf(tab.url);
  const title = tab.title || host || t('tabs.untitled');
  const where = tab.url?.startsWith('file:') ? fileOf(tab.url, title) : host;

  // The tab is in an attribute: setChildren keeps a button that is equal to the new one, together
  // with its handler, which would still be about the tab before.
  const button = restricted
    ? h('button', { type: 'button', class: 'btn btn-sm btn-secondary', disabled: true }, t('tabs.share'))
    : shared
      ? h('button', { type: 'button', class: 'btn btn-sm btn-secondary', disabled: tabBusy || !tabInfo, 'data-tab': tab.id, 'aria-label': t('tabs.unshareLabel'), onclick: (e) => toggleShare(false, e) }, t('tabs.unshare'))
      : h('button', { type: 'button', class: 'btn btn-sm btn-primary', disabled: tabBusy || !tabInfo, 'data-tab': tab.id, 'aria-label': t('tabs.shareLabel'), onclick: (e) => toggleShare(true, e) }, t('tabs.share'));

  const card = h('div', { class: `tab-card${shared ? ' is-shared' : ''}${restricted ? ' is-restricted' : ''}` },
    avatar(host, restricted),
    h('div', { class: 'tab-text' },
      h('div', { class: 'tab-title', title }, title),
      h('div', { class: 'tab-sub' },
        shared
          ? h('span', { class: 'shared-flag' }, icon('check', { size: 12 }), t('tabs.shared'))
          : h('span', { class: 'tab-host', title: tab.url ?? '' }, where || tab.url || ''),
      ),
    ),
    button,
  );

  // The tab-group hint is first-run help: shown until something has been shared.
  let foot = null;
  if (tabFailed === tab.id) foot = h('p', { class: 'msg tone-danger tab-msg' }, icon('alert', { size: 14 }), h('span', {}, t('tabs.failed')));
  else if (restricted) foot = h('p', { class: 'note tab-msg' }, icon('lock', { size: 14 }), h('span', {}, rich(t(isFile(tab) ? 'tabs.restrictedFile' : 'tabs.restricted'))));
  else if (!shared && count === 0) foot = h('p', { class: 'note tab-msg' }, icon('info', { size: 14 }), h('span', {}, t('tabs.hint')));

  return h('section', { class: 'tab-section' }, headRow, card, foot);
}

async function toggleShare(share, click) {
  // The second click of a double-click: "Stop sharing" has taken the place of "Share" by then, or
  // the other way round.
  if (click.detail > 1) return;
  // Always the tab of the button, whichever one the popup is about by now: it is the one the user
  // has read about, and taking it back must not be lost.
  const tabId = Number(click.currentTarget.dataset.tab);
  tabBusy = true;
  tabFailed = null;
  render();
  const r = await send(share ? MSG.shareTab : MSG.unshareTab, { tabId });
  tabBusy = false;
  if (!r.ok && r.error !== 'restricted_url') tabFailed = tabId; // (closed to extensions: refreshTab finds out)
  await refreshTab();
  state = await loadState(); // the number of shared tabs, together with the card
  render();
}

function avatar(host, restricted) {
  if (restricted || !host) return h('span', { class: 'avatar is-generic' }, icon(restricted ? 'lock' : 'globe', { size: 16 }));
  const name = host.replace(/^www\./, '');
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  const el = h('span', { class: 'avatar' }, name[0].toUpperCase());
  el.style.setProperty('--h', String(hash % 360));
  return el;
}

function hostOf(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.host.replace(/^www\./, '') : (u.protocol === 'file:' ? 'file' : u.protocol.replace(':', '') + '://' + u.host);
  } catch {
    return '';
  }
}

/**
 * Which local file it is: its name. A path is cut off at its end, where the name is, so it is only
 * shown when the title is the name (a page without a title of its own).
 */
function fileOf(url, title) {
  try {
    const path = decodeURIComponent(new URL(url).pathname).replace(/^\/(?=[A-Za-z]:)/, '');
    const name = path.split('/').pop();
    return name && name !== title ? name : path;
  } catch {
    return '';
  }
}

/** Local files are closed to extensions until the user turns on a switch. */
function isFile({ url, pendingUrl }) {
  return (pendingUrl || url || '').startsWith('file:');
}

function isRestrictedUrl(url) {
  return !/^(https?|file):/.test(url ?? '');
}

// ---------------------------------------------------------------------------------------------

function renderActivity(t, lang) {
  const items = state.activity.slice(0, ACTIVITY_SHOWN);
  const body = items.length
    ? h('ol', { class: 'log' }, items.map((e) => activityRow(e, t, lang)))
    : h('p', { class: 'empty' }, t('activity.empty'));
  return h('section', { class: 'activity' },
    h('div', { class: 'section-head' }, h('h2', {}, t('activity.heading'))),
    body);
}

function activityRow(e, t, lang) {
  const key = `tool.${e.tool}`;
  const label = t(key) === key ? e.tool : t(key);
  const where = e.tab ? (e.tab.host || e.tab.title || '') : '';
  const tip = [e.tab?.title, e.tab?.host, e.ok ? null : `${t('activity.failed')}${e.error ? `: ${e.error}` : ''}`]
    .filter(Boolean).join(' · ');
  return h('li', { class: `log-row${e.ok ? '' : ' is-failed'}`, title: tip || null },
    h('span', { class: 'log-icon' }, icon(e.ok ? 'check' : 'x', { size: 12 })),
    h('span', { class: 'log-tool' }, label),
    !e.ok && h('span', { class: 'log-failed' }, t('activity.failed')),
    h('span', { class: 'log-where' }, where),
    h('time', { class: 'log-time', datetime: new Date(e.t).toISOString() }, formatClock(e.t, lang)),
  );
}

main();
