// While the user holds a tab with the mouse, Chrome refuses every change to tabs (SPEC §5.2 用户正按着标签页的时候).
// With a Chrome made of plain objects, whose time goes 20 times as fast: what the user does in between can't be
// timed in a real one.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const FASTER = 20;
const { setTimeout: later, Date: { now } } = globalThis;
const began = now();
globalThis.setTimeout = (fn, ms, ...args) => later(fn, ms / FASTER, ...args);
Date.now = () => began + (now() - began) * FASTER;

const REFUSED = 'Tabs cannot be edited right now (user may be dragging a tab).';
let c; // the browser, see chromeWith
let next = 100; // the id of the next tab, group or window

/** windows: { id: [tab, …] }, a tab: { id, url, group }; groups: { id: title }. */
function chromeWith(windows, groups = {}) {
  c = { tabs: new Map(), windows: new Set(Object.keys(windows).map(Number)), groups: new Map(), last: null, edits: [], refuse: () => false };
  for (const [id, title] of Object.entries(groups)) c.groups.set(Number(id), title);
  for (const [w, tabs] of Object.entries(windows)) for (const t of tabs) c.tabs.set(t.id, { url: 'https://user.example/', pinned: false, groupId: t.group ?? -1, ...t, windowId: Number(w) });
  c.last = Number(Object.keys(windows)[0]);
}
/** The user (or Chrome) puts a tab into a group, or out of one (-1): with the events that go with it. */
function put(id, groupId) {
  const t = c.tabs.get(id);
  if (t.groupId === groupId) return;
  t.groupId = groupId;
  on['tabs.onUpdated']?.forEach((f) => f(id, { groupId }, { ...t }));
  for (const g of c.groups.keys()) if (![...c.tabs.values()].some((x) => x.groupId === g)) c.groups.delete(g);
}
function closes(id) {
  c.tabs.delete(id);
  on['tabs.onRemoved']?.forEach((f) => f(id));
}
/** How many are open, not counting those from the beginning. */
const opened = () => [...c.tabs.values()].filter((t) => t.id >= 100);

const on = {};
/** An API method that changes tabs: refused as long as c.refuse(name, how often it was asked) says so. */
const edit = (name, change) => async (...args) => {
  const n = c.edits.filter((e) => e === name).length + 1;
  c.edits.push(name);
  if (await c.refuse(name, n)) throw new Error(REFUSED);
  return change(...args);
};
const real = {
  tabs: {
    get: async (id) => { if (!c.tabs.has(id)) throw new Error(`No tab with id: ${id}.`); return { ...c.tabs.get(id) }; },
    query: async ({ groupId }) => [...c.tabs.values()].filter((t) => groupId === undefined || t.groupId === groupId).map((t) => ({ ...t })),
    create: edit('create', ({ windowId, url }) => {
      if (!c.windows.has(windowId)) throw new Error(`No window with id: ${windowId}.`);
      const t = { id: next++, windowId, url: '', pendingUrl: url, pinned: false, groupId: -1 };
      c.tabs.set(t.id, t);
      return { ...t };
    }),
    group: edit('group', ({ groupId, tabIds: [id], createProperties }) => {
      if (groupId !== undefined && !c.groups.has(groupId)) throw new Error(`No group with id: ${groupId}.`);
      if (createProperties && !c.windows.has(createProperties.windowId)) throw new Error(`No window with id: ${createProperties.windowId}.`);
      if (groupId === undefined) c.groups.set(groupId = next++, '');
      const w = [...c.tabs.values()].find((t) => t.groupId === groupId)?.windowId;
      if (w !== undefined) c.tabs.get(id).windowId = w;
      put(id, groupId);
      return groupId;
    }),
    ungroup: edit('ungroup', (id) => put(id, -1)),
    remove: edit('remove', (id) => { if (!c.tabs.has(id)) throw new Error(`No tab with id: ${id}.`); closes(id); }),
    update: edit('update', (id, p) => { Object.assign(c.tabs.get(id), p); }),
  },
  tabGroups: {
    query: async () => [...c.groups].map(([id, title]) => ({ id, title, windowId: [...c.tabs.values()].find((t) => t.groupId === id)?.windowId })),
    get: async (id) => { if (!c.groups.has(id)) throw new Error(`No group with id: ${id}.`); return { id, title: c.groups.get(id) }; },
    update: edit('name', (id, { title }) => { if (!c.groups.has(id)) throw new Error(`No group with id: ${id}.`); c.groups.set(id, title); }),
  },
  debugger: { getTargets: async () => [] },
  windows: {
    getLastFocused: async () => { if (!c.windows.has(c.last)) throw new Error('No last-focused window'); return { id: c.last, type: 'normal' }; },
    create: async () => { c.edits.push('window'); const id = next++; c.windows.add(id); return { tabs: [await real.tabs.create({ windowId: id, url: 'about:blank' })] }; },
    update: async (id) => { c.edits.push(`focus ${id}`); },
  },
};
/** The rest of `chrome`: everything is there, and nothing happens. */
const nothing = (path) => new Proxy(() => {}, {
  get: (_t, key) => {
    if (key === 'then' || typeof key === 'symbol') return undefined;
    if (key === 'addListener') return (f) => { (on[path] ??= []).push(f); };
    return real[path]?.[key] ?? nothing(path ? `${path}.${key}` : key);
  },
  apply: async () => ({}),
});
globalThis.chrome = nothing('');
chromeWith({ 1: [] });

const { openSharedTab, shareTab, unshareTab, cameBackSince, returnsSoFar } = await import('../../extension/background/tabs.js');
const { closeTab, closingTab } = await import('../../extension/background/tools/browser.js');
const { session } = await import('../../extension/background/debugger.js');
const { carefulKnown } = await import('../../extension/background/careful.js');
await carefulKnown();

const HELD = /the user has been holding a tab of the browser with the mouse, perhaps to drag it, and Chrome lets nothing change its tabs meanwhile\. Try again in a moment\./;
/** Refuse `name` the first `times` times; then(n) runs with each, as what the user does meanwhile. */
const refuse = (name, times, then = () => {}) => { c.refuse = async (what, n) => { if (what !== name || n > times) return false; await then(n); return true; }; };
const open = (how) => openSharedTab(false, how);
const failed = async (promise, code, text) => {
  const e = await promise.then((r) => assert.fail(`it worked: ${JSON.stringify(r)}`), (x) => x);
  assert.equal(e.code, code, e.message);
  assert.match(e.message, text);
  return e;
};
const names = () => [...c.groups.values()].filter((t) => t === 'cctether').length;

beforeEach(() => chromeWith({ 1: [{ id: 1 }, { id: 2, group: 50 }], 2: [{ id: 3 }] }, { 50: 'cctether' }));

test('open_tab waits until the user lets go, whatever Chrome refused', async () => {
  for (const [name, groups] of [['create', { 50: 'cctether' }], ['group', { 50: 'cctether' }], ['group', {}], ['name', {}]]) {
    chromeWith({ 1: [{ id: 1 }, { id: 2, group: groups[50] ? 50 : -1 }] }, groups);
    refuse(name, 4);
    const before = returnsSoFar();
    const t = await open();
    assert.equal(c.groups.get(t.groupId), 'cctether', name);
    assert.deepEqual([opened().length, names(), c.edits.includes('window'), c.edits.includes('remove')], [1, 1, false, false], name);
    assert.equal(c.edits.filter((e) => e === name).length, 5, name);
    // Not taken for a tab that the user has taken out and put back.
    assert.equal(cameBackSince(t.id, before), false, name);
  }
});

test('it waits for 10 s, all steps and the wait for its turn together, and says what became of the tab', async () => {
  c.refuse = () => true;
  let from = Date.now();
  const both = await Promise.all([open(), open()].map((p) => failed(p, 'busy', /^Not done, no tab was opened: the user has/)));
  assert.match(both[1].message, HELD);
  const ms = Date.now() - from;
  assert.ok(ms > 9000 && ms < 14000, `both after ${ms} ms`);
  assert.equal(opened().length, 0);

  // The call's own deadline, if that is sooner.
  from = Date.now();
  await failed(open({ deadline: from + 2000 }), 'busy', HELD);
  assert.ok(Date.now() - from < 4000);

  // It was made by then: it can't be closed either.
  c.refuse = (name) => name !== 'create';
  const e = await failed(open(), 'busy', /^Opened tab (\d+), but it is not shared with cctether, which loaded nothing in it\. Could not put the tab into the cctether group: .* The tab could not be closed again either: it is blank, and the user can close it\.$/);
  assert.deepEqual(opened().map((t) => [t.id, t.groupId]), [[e.tab.id, -1]]);
  closes(e.tab.id);

  // Or it can.
  c.refuse = (name) => name === 'group';
  assert.doesNotMatch((await failed(open(), 'busy', /^Could not put the tab into the cctether group: the user has/)).message, /Opened tab/);
  assert.equal(opened().length, 0);
});

test('another error is told at once', async () => {
  c.refuse = async (name) => { if (name === 'group') throw new Error('Tabs can only be moved to and from normal windows.'); };
  await failed(open(), 'internal', /pop-up or app windows/);
  assert.deepEqual([opened().length, c.edits.filter((e) => e === 'group').length], [0, 1]);
});

test('if the user pauses meanwhile, nothing more is changed', async () => {
  let paused = false;
  refuse('create', 99, (n) => { paused = n === 2; });
  await failed(open({ paused: () => paused }), 'paused', /paused/);
  assert.equal(c.edits.length, 2);
  for (const [name, groups] of [['group', { 50: 'cctether' }], ['name', {}]]) {
    chromeWith({ 1: [{ id: 2, group: groups[50] ? 50 : -1 }] }, groups);
    paused = false;
    refuse(name, 99, (n) => { paused = n === 2; });
    await failed(open({ paused: () => paused }), 'paused', /^Opened tab \d+, but then the user paused cctether\. cctether loaded nothing in it and left it as it is: it is not shared/);
    assert.deepEqual([opened().length, c.edits.filter((e) => e === name).length, c.edits.includes('remove')], [1, 2, false], name);
  }
  // At any other moment, once the tab is there: neither closed nor brought to the front.
  for (const broken of [true, false]) {
    for (const at of [1, 2]) {
      chromeWith({ 1: [{ id: 1 }] });
      paused = false;
      let looks = 0;
      const { get } = real.tabs;
      real.tabs.get = async (id) => { if (++looks === at) paused = true; return get(id); };
      c.refuse = async (name) => { if (broken && name === 'group') throw new Error('Broken.'); };
      try {
        await failed(openSharedTab(true, { paused: () => paused }), 'paused', /^Opened tab \d+, but then the user paused/);
      } finally { real.tabs.get = get; }
      assert.deepEqual([opened().length, c.edits.some((e) => /^remove|^focus/.test(e))], [1, false], `${broken} ${at}: ${c.edits}`);
    }
  }
});

test('windows and groups are looked up anew each time', async () => {
  // The window is gone: its last tab was dragged into the other one, with its group.
  refuse('create', 2, () => { c.windows.delete(1); c.last = 2; for (const t of c.tabs.values()) t.windowId = 2; });
  let t = await open();
  assert.deepEqual([t.windowId, t.groupId], [2, 50]);

  // The group went to another window, after the tab was made: the tab follows it. (Chrome's window that is focused then is that one.)
  chromeWith({ 1: [{ id: 1 }, { id: 2, group: 50 }], 2: [{ id: 3 }] }, { 50: 'cctether' });
  refuse('group', 2, () => { c.tabs.get(2).windowId = 2; });
  t = await openSharedTab(true);
  assert.deepEqual([t.windowId, t.groupId, names(), c.edits.at(-1)], [2, 50, 1, 'focus 2']);

  // The group is gone, or the user has given it another name: a new one. Not if there is one in the window by now.
  for (const change of [() => put(2, -1), () => c.groups.set(50, 'Mine')]) {
    chromeWith({ 1: [{ id: 1 }, { id: 2, group: 50 }] }, { 50: 'cctether' });
    refuse('group', 1, change);
    t = await open();
    assert.ok(t.groupId >= 100 && c.groups.get(t.groupId) === 'cctether' && names() === 1);
  }
  chromeWith({ 1: [{ id: 1 }, { id: 2, group: 50 }] }, { 50: 'cctether' });
  refuse('group', 1, () => { c.groups.set(60, 'cctether'); put(1, 60); put(2, -1); });
  assert.equal((await open()).groupId, 60);

  // Gone between the look and the change, without anything being held.
  chromeWith({ 1: [{ id: 1 }, { id: 2, group: 50 }] }, { 50: 'cctether' });
  c.refuse = (name, n) => { if (name === 'group' && n === 1) put(2, -1); };
  t = await open();
  assert.equal(c.groups.get(t.groupId), 'cctether');
});

test('a tab that the user takes for something else meanwhile is left to the user', async () => {
  const mine = () => opened()[0];
  const goes = (t) => Object.assign(t, { url: 'https://user.example/', pendingUrl: undefined });
  for (const [what, take] of Object.entries({
    page: () => goes(mine()),
    pin: () => { mine().pinned = true; },
    group: () => { c.groups.set(60, 'Mine'); put(1, 60); put(mine().id, 60); },
  })) {
    chromeWith({ 1: [{ id: 1 }, { id: 2, group: 50 }] }, { 50: 'cctether' });
    let state;
    refuse('group', 1, () => { take(); state = { ...mine() }; });
    await failed(open(), 'not_shared', /^Opened tab \d+, but it is not shared with cctether, which loaded nothing in it\. The user did something else with it, .* so it is left to the user\.$/);
    assert.deepEqual([{ ...mine() }, c.edits], [state, ['create', 'group']], what);
  }
  // While its group had no name yet.
  for (const take of [() => { goes(mine()); }, () => { goes(mine()); c.groups.set(60, 'cctether'); put(1, 60); put(mine().id, 60); }]) {
    chromeWith({ 1: [{ id: 1 }, { id: 2 }] });
    refuse('name', 1, take);
    const e = await failed(open(), 'not_shared', /left to the user/);
    assert.deepEqual([mine().id, mine().url, c.edits.filter((x) => x === 'name').length], [e.tab.id, 'https://user.example/', 1]);
  }
  // The user has put it into the cctether group with a page of their own: it isn't loaded over.
  chromeWith({ 1: [{ id: 1 }, { id: 2, group: 50 }] }, { 50: 'cctether' });
  refuse('group', 1, () => { goes(mine()); put(mine().id, 50); });
  await failed(open(), 'not_shared', /^Opened tab \d+, but cctether loaded nothing in it\. The user did something else with it/);
  // Another tab is in the group that has no name yet: naming it would share that one, too.
  // (Also before the first try, and just as it is looked at.)
  const { tabGroups: { get }, tabs: { query } } = real;
  for (const change of [(g) => put(1, g), (g) => c.groups.set(g, 'Mine'), () => put(mine().id, -1), () => goes(mine())]) {
    for (const when of ['refused', 'get', 'query']) {
      chromeWith({ 1: [{ id: 1 }, { id: 2 }] });
      const now = () => change(mine().groupId);
      if (when === 'refused') refuse('name', 1, now);
      let done = false;
      const before = (f) => async (...a) => { if (!done) { done = true; now(); } return f(...a); };
      if (when === 'get') real.tabGroups.get = before(get);
      if (when === 'query' && change.length === 0) real.tabs.query = before(query);
      else if (when === 'query') continue;
      try {
        await failed(open(), 'not_shared', /left to the user/);
      } finally { Object.assign(real.tabGroups, { get }); Object.assign(real.tabs, { query }); }
      assert.deepEqual([names(), opened().length], [0, 1], `${change} ${when}`);
    }
  }
  // Closed.
  chromeWith({ 1: [{ id: 2, group: 50 }] }, { 50: 'cctether' });
  refuse('group', 1, () => closes(opened()[0].id));
  await failed(open(), 'no_tab', /^Opened tab \d+, but it was closed before cctether loaded anything in it\.$/);
});

test('a new tab is not closed when the user has put it, or its group, to use; and one that is left is told as it is', async () => {
  // Refused all the time, until cctether looks at what became of the tab.
  for (const [change, says] of [
    [(t) => c.groups.set(t.groupId, 'Mine'), /^Opened tab \d+, but it is not shared with cctether, which loaded nothing in it\. Could not put [^.]*\. Try again in a moment\.$/],
    [(t) => put(1, t.groupId), /^Opened tab \d+, but it is not shared with cctether, which loaded nothing in it\. Could not put [^.]*\. Try again in a moment\.$/],
    [(t) => c.groups.set(t.groupId, 'cctether'), /^Opened tab \d+, but cctether loaded nothing in it\. Could not put [^.]*\. Try again in a moment\.$/],
  ]) {
    chromeWith({ 1: [{ id: 1 }] });
    let tries = 0;
    const { get } = real.tabs;
    c.refuse = async (name) => name === 'name' && ++tries > 0;
    real.tabs.get = async (id) => { if (tries) change(c.tabs.get(id)); return get(id); };
    try {
      await failed(open({ deadline: Date.now() + 1000 }), 'busy', says);
    } finally { real.tabs.get = get; }
    assert.deepEqual([opened().length, c.edits.includes('remove')], [1, false], `${change}`);
  }
  // It can't be closed, and is shared by then.
  chromeWith({ 1: [{ id: 1 }] });
  c.refuse = async (name) => { if (name === 'remove') c.groups.set(opened()[0].groupId, 'cctether'); return name === 'name' || name === 'remove'; };
  await failed(open({ deadline: Date.now() + 1000 }), 'busy', /^Opened tab \d+, but cctether loaded nothing in it\. Could not put [^.]*\. Try again in a moment\.$/);

  // Taken before cctether first looks at it. Only a group it is in by then doesn't matter: some extensions sort every new tab.
  for (const [take, fails] of [[(t) => { t.pinned = true; }, true], [(t) => Object.assign(t, { url: 'https://user.example/', pendingUrl: undefined }), true], [(t) => { c.groups.set(60, 'Sorted'); put(1, 60); put(t.id, 60); }, false]]) {
    chromeWith({ 1: [{ id: 1 }, { id: 2, group: 50 }] }, { 50: 'cctether' });
    const { create } = real.tabs;
    real.tabs.create = async (o) => { const t = await create(o); take(c.tabs.get(t.id)); return t; };
    try {
      if (fails) await failed(open(), 'not_shared', /left to the user/);
      else assert.equal((await open()).groupId, 50);
    } finally { real.tabs.create = create; }
    assert.equal(opened()[0].pinned, `${take}`.includes('pinned'));
  }
});

test('sharing and taking back from the popup wait, too, and look again whether they still should', async () => {
  refuse('group', 3);
  await shareTab(1);
  assert.equal(c.tabs.get(1).groupId, 50);
  refuse('group', 9, () => { c.tabs.get(3).url = 'chrome://settings/'; });
  await failed(shareTab(3), 'restricted_url', /Chrome does not let extensions control/);
  assert.equal(c.tabs.get(3).groupId, -1);
  chromeWith({ 1: [{ id: 1 }] });
  refuse('name', 1, () => { c.tabs.get(1).url = 'chrome://settings/'; });
  await failed(shareTab(1), 'restricted_url', /./);
  assert.equal(names(), 0);

  chromeWith({ 1: [{ id: 1, group: 50 }, { id: 2, group: 50 }] }, { 50: 'cctether' });
  c.edits = [];
  refuse('ungroup', 3);
  await unshareTab(1);
  assert.equal(c.tabs.get(1).groupId, -1);
  // The user has put it into a group of their own.
  refuse('ungroup', 9, () => { c.groups.set(60, 'Mine'); put(2, 60); });
  c.edits = [];
  await unshareTab(2);
  assert.deepEqual([c.tabs.get(2).groupId, c.edits], [60, ['ungroup']]);
  await shareTab(1);
  c.refuse = () => true;
  await failed(unshareTab(1), 'busy', /^Not done, the tab is still shared with cctether: the user has been holding/);
});

test('close_tab sees a question that came up while it waited, also where it could not have seen one before', async () => {
  const ctx = (sessionId) => ({ sessionId, order: 1, deadline: Date.now() + 28000, since: returnsSoFar(), paused: () => false, touch: () => {} });
  // A page closed to extensions has no debugger. The user opens another there, and another call attaches to that.
  const t = { id: 13, windowId: 1, url: 'chrome://version/', title: 'V', pinned: false, groupId: 50 };
  c.tabs.set(13, t);
  refuse('remove', 2, async (n) => {
    if (n !== 1) return;
    t.url = 'https://user.example/';
    (await session(13, ctx('other'))).handleEvent('Page.javascriptDialogOpening', { type: 'beforeunload', message: '', url: t.url });
  });
  await failed(closeTab({ tab: 13 }, ctx('s')), 'dialog_open', /"Leave site\?"/);
  assert.deepEqual(c.edits, ['remove']);
  assert.ok(c.tabs.has(13));
  assert.equal(closingTab(13), null);

  // Called off by the user, three times: nothing goes on listening.
  const s = await session(13, ctx('s'));
  s.handleEvent('Page.javascriptDialogClosed', { result: false });
  const usual = s.listeners.size;
  for (let i = 0; i < 3; i++) {
    c.refuse = async () => { later(() => s.handleEvent('Page.javascriptDialogOpening', { type: 'beforeunload', message: '', url: t.url }), 1); return new Promise(() => {}); };
    await failed(closeTab({ tab: 13 }, ctx('s')), 'dialog_open', /"Leave site\?"/);
    assert.equal(s.listeners.size, usual + 1, 'until it is answered');
    s.handleEvent('Page.javascriptDialogClosed', { result: false });
    assert.equal(s.listeners.size, usual);
  }
  closes(13);
});

test('close_tab waits, and does not close a tab that was taken back meanwhile', async () => {
  let paused = false;
  const add = (id) => { c.tabs.set(id, { id, windowId: 1, url: 'chrome://version/', title: 'V', pinned: false, groupId: 50 }); return id; };
  const ctx = (more) => ({ sessionId: 's', order: 1, deadline: Date.now() + 28000, since: returnsSoFar(), paused: () => false, touch: () => {}, ...more });
  const close = (id, more) => closeTab({ tab: id }, ctx(more));
  refuse('remove', 3);
  assert.match(String((await close(add(10))).content[0].text), /^Closed tab 10/);
  assert.ok(!c.tabs.has(10));

  // For good: nothing was asked of Chrome, so it can be tried again.
  c.refuse = () => true;
  const waiting = failed(close(add(11)), 'busy', /^Not done, tab 11 is still open: the user has been holding/);
  await new Promise((r) => later(r, 100));
  assert.equal(closingTab(11), null, 'handle_dialog need not wait for it');
  await failed(close(11), 'busy', /another close_tab for tab 11 is still under way/);
  const from = Date.now();
  await waiting;
  assert.ok(Date.now() - from < 12000);
  c.refuse = () => false;
  await close(11);

  for (const [change, code] of [[() => put(12, -1), 'not_shared'], [() => { put(12, -1); put(12, 50); }, 'not_shared'], [() => closes(12), 'no_tab'], [() => { paused = true; }, 'paused']]) {
    add(12);
    c.edits = [];
    paused = false;
    refuse('remove', 1, change);
    await failed(close(12, { paused: () => paused }), code, /./);
    assert.deepEqual(c.edits, ['remove'], code);
  }
});
