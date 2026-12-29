// Which tabs are in careful mode (extension/background/careful.js, SPEC §5.2 小心模式 六), with a Chrome made of
// plain objects: what happens while its worker starts can't be timed in a real one.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const A = 'https://a.example/keys';
const B = 'https://b.example/';
let runs = 0;
let last = null;

/** The module as a new worker has it, before it has read anything; start() lets it read. */
async function worker({ local, session, open }) {
  await last?.carefulKnown(); // (the one before still writes, and there is only one `chrome`)
  const on = {};
  const event = (name) => ({ addListener: (f) => { on[name] = f; } });
  let start;
  const ready = new Promise((r) => { start = r; });
  const state = { local: { ...local }, session: { ...session }, open, fails: false };
  const get = async (id) => state.open.find((t) => t.id === id) ?? Promise.reject(new Error('no such tab'));
  const area = (name) => ({
    get: async (key) => { await ready; return structuredClone({ [key]: state[name][key] }); },
    set: async (v) => { if (state.fails && name === 'local') throw new Error('full'); Object.assign(state[name], structuredClone(v)); },
  });
  globalThis.chrome = {
    storage: { local: area('local'), session: area('session') },
    tabs: { get, query: async () => { await ready; return state.open; }, onCreated: event('created'), onUpdated: event('updated'), onRemoved: event('removed'), onReplaced: event('replaced') },
  };
  const m = await import(`../../extension/background/careful.js?${++runs}`);
  last = m;
  return { ...m, on, state, start: async () => { start(); await m.carefulKnown(); } };
}
const saved = (id, url) => ({ local: { carefulTabs: [[id, [new URL(url).host]]] }, session: { carefulState: { tabs: [[id, { hosts: [new URL(url).host], url, here: new URL(url).host, why: 'asked' }]], closed: [], restored: [], shows: [], gone: [] } } });

test('what happened while the worker started is looked at as it was then', async () => {
  // The tab got another id.
  let w = await worker({ ...saved(1, A), open: [{ id: 2, url: A }] });
  w.on.replaced(2, 1);
  await w.start();
  assert.ok(w.isCareful(2), 'replaced');
  assert.equal(w.siteOf(2), 'a.example');

  // It was duplicated, and then it went on to another address.
  w = await worker({ ...saved(1, A), open: [{ id: 1, url: B }, { id: 2, url: A }] });
  w.on.created({ id: 2, pendingUrl: A });
  w.on.updated(1, { url: B });
  await w.start();
  assert.ok(w.isCareful(2), 'a copy');
  assert.equal(w.siteOf(1), 'b.example');

  // It opened a window, and Chrome doesn't say that it did.
  w = await worker({ ...saved(1, A), open: [{ id: 1, url: A }, { id: 2, url: B }, { id: 3, url: B }] });
  w.on.created({ id: 3, pendingUrl: B });
  w.opensWindow(1);
  w.on.created({ id: 2, pendingUrl: B });
  await w.start();
  assert.ok(w.isCareful(2), 'a window of its own');
  assert.ok(!w.isCareful(3), 'one from before');

  // It was closed, and another one was opened at its address.
  w = await worker({ ...saved(1, A), open: [{ id: 2, url: A }, { id: 3, url: B }] });
  w.on.removed(1);
  w.on.created({ id: 2, pendingUrl: A });
  w.on.created({ id: 3, pendingUrl: B });
  await w.start();
  assert.ok(w.isCareful(1) && w.isCareful(2) && !w.isCareful(3));
});

test('a copy is recognised by where the tab is now, too, and a blank tab is not taken for a restored one', async () => {
  // It got another id and went elsewhere, and no event tells the address.
  let w = await worker({ ...saved(1, A), open: [{ id: 2, url: B }] });
  w.on.replaced(2, 1);
  await w.start();
  assert.equal(w.siteOf(2), 'b.example');
  w.on.created({ id: 3, pendingUrl: B });
  assert.ok(w.isCareful(3));

  // It went elsewhere, no event told that, and it was duplicated there.
  w = await worker({ ...saved(1, A), open: [{ id: 1, url: B }, { id: 2, url: B }, { id: 4, url: 'https://c.example/' }] });
  w.on.created({ id: 2, pendingUrl: B });
  w.on.created({ id: 3, pendingUrl: B });
  w.on.removed(3);
  w.on.created({ id: 4, pendingUrl: 'https://c.example/' });
  await w.start();
  assert.ok(w.isCareful(2) && !w.isCareful(4));
  assert.deepEqual(w.state.local.carefulTabs.map(([id]) => id), [1, 2], 'not one that is gone');
  // What happened to such a copy meanwhile counts as well.
  w = await worker({ ...saved(1, A), open: [{ id: 1, url: B }, { id: 2, url: 'https://c.example/' }, { id: 3, url: 'https://d.example/' }] });
  w.on.created({ id: 2, pendingUrl: B });
  w.on.created({ id: 3, pendingUrl: 'https://d.example/', openerTabId: 2 });
  w.on.updated(2, { url: 'https://c.example/' });
  await w.start();
  assert.ok(w.isCareful(2) && w.isCareful(3));
  assert.equal(w.siteOf(2), 'c.example');
  w = await worker({ ...saved(1, A), open: [{ id: 1, url: B }] }); // (asked for before the copy was made)
  w.on.created({ id: 2, pendingUrl: B });
  w.on.replaced(3, 2);
  w.on.created({ id: 4, pendingUrl: B });
  w.on.removed(4);
  await w.start();
  assert.ok(w.isCareful(3));
  assert.deepEqual(w.state.local.carefulTabs.map(([id]) => id), [1, 3]);

  // The browser was started anew, and somebody goes to a site where a careful tab was.
  w = await worker({ local: saved(1, A).local, open: [{ id: 12, url: A }, { id: 13, url: A }] });
  w.on.created({ id: 12, url: 'about:blank' });
  w.on.updated(12, { url: A });
  await w.start();
  assert.ok(!w.isCareful(12) && w.isCareful(13));
});

test('an address that is only learnt at the start is no closed tab, and the last 200 of those are kept', async () => {
  const old = Array.from({ length: 200 }, (_, i) => `https://old.example/${i}`);
  const state = saved(1, A);
  state.session.carefulState.closed = old;
  let w = await worker({ ...state, open: [{ id: 1, url: B }] });
  await w.start();
  w.on.updated(1, { url: 'https://c.example/' });
  w.on.removed(1);
  await w.carefulKnown();
  assert.deepEqual(w.state.session.carefulState.closed, [...old.slice(1), 'https://c.example/']);
  w.on.created({ id: 3, pendingUrl: old[1] });
  w.on.created({ id: 4, pendingUrl: B });
  w.on.created({ id: 5, pendingUrl: old[0] });
  assert.ok(w.isCareful(3) && !w.isCareful(4) && !w.isCareful(5));
  // One that was closed while there was no worker counts like any other.
  w = await worker({ ...state, open: [] });
  await w.start();
  assert.deepEqual(w.state.session.carefulState.closed, [...old.slice(1), A]);

  // It was duplicated where it had gone without an event, and has gone on since.
  w = await worker({ ...saved(1, A), open: [{ id: 1, url: B }, { id: 2, url: B }] });
  w.on.created({ id: 2, pendingUrl: B });
  w.on.updated(1, { url: 'https://c.example/' });
  await w.start();
  assert.ok(w.isCareful(2));
  assert.equal(w.siteOf(1), 'c.example');
  // Or was closed, or got another id, once or twice. That address counts for it afterwards, too.
  for (const [ids, ...events] of [[[], ['removed', 1]], [[3], ['replaced', 3, 1]], [[5], ['replaced', 3, 1], ['replaced', 5, 3]], [[], ['replaced', 3, 1], ['removed', 3]]]) {
    for (const at of [1, ...ids]) { // (how the tabs are was asked before that, or after)
      w = await worker({ ...saved(1, A), open: [{ id: at, url: B }, { id: 2, url: B }] });
      w.on.created({ id: 2, pendingUrl: B });
      for (const [name, ...args] of events) w.on[name](...args);
      await w.start();
      const what = JSON.stringify([events, at]);
      assert.ok(w.isCareful(2), what);
      assert.deepEqual(w.state.local.carefulTabs.map(([id]) => id).sort(), [2, ...ids], what);
      w.on.removed(2);
      w.on.created({ id: 9, pendingUrl: B });
      assert.ok(w.isCareful(9), what);
    }
  }
  // The same for one that came while the worker started: a child, or a copy.
  for (const [from, openerTabId] of [['https://c.example/', 1], [A, undefined]]) {
    for (const [now2, ...events] of [[2, ['updated', 7, {}]], [2, ['removed', 2]], [5, ['replaced', 5, 2]]]) {
      w = await worker({ ...saved(1, A), open: [{ id: 1, url: A }, { id: now2, url: B }, { id: 3, url: B }] });
      w.on.created({ id: 2, pendingUrl: from, openerTabId });
      w.on.created({ id: 3, pendingUrl: B });
      for (const [name, ...args] of events) w.on[name](...args);
      await w.start();
      const what = JSON.stringify([from, events]);
      assert.ok(w.isCareful(3), what);
      w.on.removed(3);
      w.on.created({ id: 9, pendingUrl: B });
      assert.ok(w.isCareful(9), what);
    }
  }
  // While the worker starts, one at the same address is taken for a copy whichever came first. Not one at another.
  w = await worker({ ...saved(1, A), open: [{ id: 1, url: B }, { id: 2, url: B }] });
  w.on.created({ id: 2, pendingUrl: B });
  w.on.created({ id: 3, pendingUrl: 'https://b.example/other' });
  w.on.updated(1, { url: B });
  await w.start();
  assert.ok(w.isCareful(2) && !w.isCareful(3));
  w.on.created({ id: 4, pendingUrl: A });
  assert.ok(!w.isCareful(4), 'only while it starts');
});

test('whatever happens while the worker starts, copies and children of a careful tab are careful', async () => {
  const urls = [A, 'https://a.example/more', B, 'https://c.example/'];
  let seed = 41;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let round = 0; round < 500; round++) {
    const lasting = random(3) === 0; // only storage.local is left
    const real = new Map([[1, { url: urls[random(4)], careful: true }], [2, { url: urls[random(4)], careful: false }]]);
    const state = saved(1, real.get(1).url);
    const story = [`at ${real.get(1).url}`];
    const w = await worker({ ...(lasting ? { local: state.local } : state), open: [] });
    const unheard = random(3) === 0; // it went elsewhere, and no event told
    if (unheard) story.push(`at ${real.get(1).url = urls[random(4)]}`);
    const look = () => { w.state.open = [...real].map(([id, { url }]) => ({ id, url })); story.push('asked'); };
    const count = 1 + random(6);
    const asked = unheard || lasting ? 0 : random(count + 1); // (where it was must show somewhere)
    let next = 10;
    for (let i = 0; i < count && real.size; i++) {
      if (i === asked) look();
      const id = [...real.keys()][random(real.size)];
      const t = real.get(id);
      const url = urls[random(4)];
      const kind = random(5);
      const other = next++;
      story.push(`${['goes', 'copied', 'opens', 'replaced', 'closed'][kind]} ${id} ${other} ${url}`);
      if (kind === 0) w.on.updated(id, { url: t.url = url });
      else if (kind === 1) { real.set(other, { ...t }); w.on.created({ id: other, pendingUrl: t.url }); }
      else if (kind === 2) { real.set(other, { url, careful: t.careful }); w.on.created({ id: other, pendingUrl: url, openerTabId: id }); }
      else { real.delete(id); if (kind === 3) { real.set(other, t); w.on.replaced(other, id); } else w.on.removed(id); }
    }
    if (story.at(-1) !== 'asked' && !w.state.open.length) look();
    await w.start();
    for (const [id, t] of real) {
      if (!t.careful) continue;
      assert.ok(w.isCareful(id), `${id}: ${story.join('; ')}`);
      assert.equal(w.siteOf(id), new URL(t.url).host, `${id}: ${story.join('; ')}`);
    }
  }
});

test('each stay on a site is another one', async () => {
  const w = await worker({ ...saved(1, A), open: [{ id: 1, url: A }] });
  await w.start();
  const first = w.stayOf(1);
  w.on.updated(1, { url: 'https://a.example/more' });
  assert.equal(w.stayOf(1), first);
  w.on.updated(1, { url: 'about:blank' });
  assert.equal(w.stayOf(1), '');
  w.on.updated(1, { url: A });
  assert.ok(w.stayOf(1) && w.stayOf(1) !== first);
  assert.equal(w.stayOf(2), '');
});

test('what no event told is seen in how the tabs are now', async () => {
  // Closed, or gone elsewhere, while there was no worker.
  let w = await worker({ ...saved(1, A), open: [{ id: 5, url: B }] });
  await w.start();
  assert.ok(w.isCareful(1), 'a call may still be about it');
  assert.deepEqual(w.state.local.carefulTabs, []);
  w.on.created({ id: 6, pendingUrl: A });
  assert.ok(w.isCareful(6), 'opened again');
  w = await worker({ ...saved(1, A), open: [{ id: 1, url: B }] });
  await w.start();
  assert.equal(w.siteOf(1), 'b.example');

  // The extension was updated: only storage.local is left, and the ids are the same.
  w = await worker({ local: saved(1, A).local, open: [{ id: 1, url: A }, { id: 2, url: 'https://a.example/other' }] });
  w.on.created({ id: 3, pendingUrl: A });
  await w.start();
  assert.ok(w.isCareful(1) && !w.isCareful(2) && w.isCareful(3));

  // Then it is only known on which site it was, for one that has gone on or was closed meanwhile.
  for (const [name, ...args] of [['updated', 1, { url: B }], ['removed', 1]]) {
    w = await worker({ local: saved(1, A).local, open: name === 'removed' ? [] : [{ id: 1, url: B }] });
    w.on.created({ id: 3, pendingUrl: 'https://a.example/more' });
    w.on.created({ id: 4, pendingUrl: 'https://c.example/' });
    w.on[name](...args);
    await w.start();
    assert.ok(w.isCareful(3) && !w.isCareful(4), name);
  }

  // It is where it is, not where it is going.
  for (const event of [['removed', 1], ['replaced', 5, 1], ['updated', 1, {}]]) {
    w = await worker({ local: saved(1, A).local, open: [{ id: 1, url: A, pendingUrl: B }, { id: 8, url: B }] });
    w.on[event[0]](...event.slice(1));
    await w.start();
    w.on.created({ id: 9, pendingUrl: A });
    assert.ok(w.isCareful(9) && !w.isCareful(8), event[0]);
  }
  w = await worker({ local: saved(1, A).local, open: [{ id: 11, url: A, pendingUrl: B }, { id: 12, url: B, pendingUrl: A }, { id: 13, url: B }] });
  await w.start();
  assert.ok(w.isCareful(11) && w.isCareful(12) && !w.isCareful(13));
  assert.equal(w.siteOf(11), 'a.example');
  w = await worker({ local: saved(1, A).local, open: [{ id: 11, url: 'about:blank', pendingUrl: A }] });
  w.on.created({ id: 12, url: A, pendingUrl: B });
  w.on.created({ id: 13, url: 'about:blank' });
  await w.start();
  assert.ok(w.isCareful(11) && w.isCareful(12) && !w.isCareful(13));
  w.on.removed(11);
  await w.carefulKnown();
  assert.deepEqual(w.state.session.carefulState.closed, [], 'no blank page among the addresses');

  // The browser was started anew, and another tab has the id now.
  w = await worker({ local: saved(1, A).local, open: [{ id: 1, url: B }, { id: 6, url: 'https://a.example/tokens' }] });
  await w.start();
  assert.ok(w.isCareful(6));
  w.on.created({ id: 7, pendingUrl: 'https://a.example/later' });
  assert.ok(w.isCareful(7));

  // The browser was started anew: other ids, and some of the tabs come later.
  w = await worker({ local: saved(1, A).local, open: [{ id: 11, url: A }, { id: 12, url: B }] });
  w.on.created({ id: 13, pendingUrl: 'https://a.example/more' });
  w.on.created({ id: 14, pendingUrl: B });
  await w.start();
  assert.ok(w.isCareful(11) && !w.isCareful(12) && w.isCareful(13) && !w.isCareful(14));
});

test('a tab with another id is where Chrome has it, and one that was closed has children, too', async () => {
  const w = await worker({ ...saved(1, A), open: [{ id: 1, url: A }] });
  await w.start();
  await w.setShow('s', 1, ['DB_1']);
  w.state.open = [{ id: 2, url: B }];
  w.on.replaced(2, 1);
  assert.equal(w.showFor('s', 2).size, 0, 'nothing is shown before it is known');
  await new Promise(setImmediate);
  assert.ok(w.isCareful(2));
  assert.equal(w.siteOf(2), 'b.example');
  assert.equal(w.showFor('s', 2).size, 0);
  w.on.replaced(3, 2); // (and is gone before it can be asked)
  await new Promise(setImmediate);
  assert.ok(w.isCareful(3) && w.siteOf(3) === '');
  w.on.removed(3);
  w.on.created({ id: 4, pendingUrl: 'https://c.example/', openerTabId: 3 });
  assert.ok(w.isCareful(4));
  await w.carefulKnown();
  assert.deepEqual(w.state.session.carefulState.closed, [B]);
});

test('words that may be shown are for one session, tab and site', async () => {
  const w = await worker({ ...saved(1, A), open: [{ id: 1, url: A }] });
  await w.start();
  assert.equal(await w.setShow('s', 1, ['DB_1']), 'a.example');
  assert.deepEqual([...w.showFor('s', 1)], ['DB_1']);
  assert.deepEqual([...w.showFor('s', 1, A)], ['DB_1']);
  for (const args of [['t', 1], [null, 1], ['s', 2], ['s', 1, B]]) assert.equal(w.showFor(...args).size, 0, String(args));
  for (const url of [B, 'about:blank', 'chrome-error://chromewebdata/', 'data:text/html,x']) {
    w.on.updated(1, { url });
    assert.equal(w.showFor('s', 1).size, 0, url);
  }
  assert.equal(await w.setShow('s', 1, ['DB_1']), '', 'on no site');
  w.on.updated(1, { url: 'https://a.example/again' });
  assert.equal(w.showFor('s', 1).size, 0);
});

test('while the storage does not take it, calls about a careful tab are not made', async () => {
  const w = await worker({ ...saved(1, A), open: [{ id: 1, url: A }, { id: 2, url: B }] });
  await w.start();
  w.state.fails = true;
  await assert.rejects(w.makeCareful({ id: 2, url: B }), /Chrome's storage doesn't take/);
  await w.carefulKnown();
  assert.throws(() => w.checkSaved(1), /Not done/);
  assert.throws(() => w.checkSaved(2), /Not done/);
  w.checkSaved(3);
  w.state.fails = false;
  await w.carefulKnown();
  w.checkSaved(1);
  assert.deepEqual(w.state.local.carefulTabs.map(([id]) => id), [1, 2]);
});
