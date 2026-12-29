// Whose doing it is that a page didn't come (whoseDoing in extension/background/tools/browser.js, SPEC §5.2).
// What Chrome really shows is in test/e2e/warnings.test.mjs; here, that it is not said of another page.

import { test } from 'node:test';
import assert from 'node:assert/strict';

const inert = new Proxy(function () {}, { get: (_t, k) => (k === 'then' ? undefined : inert), apply: () => inert });
globalThis.chrome ??= inert;
const browser = await import('../../extension/background/tools/browser.js');
const whoseDoing = async (...args) => String(await browser.whoseDoing(...args));

const BLOCKED = 'net::ERR_BLOCKED_BY_CLIENT';
const page = (url) => ({ url, loaderId: 'L' });
const NOT_KNOWN = /^Chrome itself or an extension in the user's browser blocked it\./;

test('whoseDoing: only if the page that is there is about the address that failed, from the first look to the last', async () => {
  const s = (errorPage, who, meanwhile = () => {}) => ({ tabId: 7, errorPage, send: async function () { meanwhile(this); return { result: { value: who } }; } });
  const url = 'http://a.example/x';
  assert.match(await whoseDoing(s(page(url), 'extension'), BLOCKED, url), /an extension in the user's browser blocked it \(an ad blocker/);
  assert.match(await whoseDoing(s(page(url), 'question'), BLOCKED, url), /could not open a\.example over https/);
  assert.match(await whoseDoing(s(page(`${url}#part`), 'question'), BLOCKED, `${url}#part`), /could not open a\.example over https/);
  assert.match(await whoseDoing(s(page('https://a.example/x'), 'question'), BLOCKED, 'https://a.example/x'), NOT_KNOWN);
  // Another one that failed is there already; or none; or it comes while the page is asked.
  assert.match(await whoseDoing(s(page('http://b.example/'), 'extension'), BLOCKED, url), NOT_KNOWN);
  assert.match(await whoseDoing(s(null, 'extension'), BLOCKED, url), NOT_KNOWN);
  assert.match(await whoseDoing(s(page(url), 'extension', (it) => { it.errorPage = page(url); }), BLOCKED, url), NOT_KNOWN);
  // The same address has failed again since, for another reason.
  assert.match(await whoseDoing(s(page(url), 'extension'), BLOCKED, url, 'L'), /an extension in the user's browser blocked it \(an ad blocker/);
  assert.match(await whoseDoing(s(page(url), 'extension'), BLOCKED, url, 'the one before'), NOT_KNOWN);
  assert.equal(await whoseDoing(s(page(url), 'extension'), 'net::ERR_CONNECTION_REFUSED', url), '');
});
