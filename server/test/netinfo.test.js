// The extension's network redaction and ExtraInfo matching (extension/background/netinfo.js):
// cookie values and credentials must never survive, and one hop's headers must never land on
// another hop.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  redactHeaders, redactSetCookieLine, redactAuthorization, redactCookieHeader, safeHeaders,
  cookieLists, fmtExpiry, ExtraInfoMatcher, COOKIES_KEPT, cookieDate, shortUrl, readableBody,
} from '../../extension/background/netinfo.js';

const SECRETS = ['SECRET1', 'S3CR3T', 'hunter2', 'tok_live_42', 'XSRFVAL', 'abc123def'];
function noSecrets(value, where = '') {
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  for (const x of SECRETS) assert.ok(!s.includes(x), `${where} leaks ${x}: ${s}`);
}

test('Cookie request header: only its size, never names or values', () => {
  assert.equal(redactCookieHeader('sid=SECRET1; pref=dark'), '[values hidden by cctether, 22 characters]');
  // A nameless cookie whose value has "=" is sent as "a=b": no way to tell a name from a value.
  const h = redactHeaders({ Cookie: 'S3CR3T=hunter2; abc123def' });
  assert.equal(h.Cookie, '[values hidden by cctether, 25 characters]');
  noSecrets(h, 'cookie header');
  for (const k of ['cookie', 'COOKIE', 'CoOkIe']) assert.match(redactHeaders({ [k]: 'a=SECRET1' })[k], /^\[values hidden/);
});

test('Set-Cookie: names and checked attributes, never values', () => {
  assert.equal(
    redactSetCookieLine('sid=SECRET1; HttpOnly; Path=/; Max-Age=3600'),
    'sid=[value hidden by cctether, 7 characters]; HttpOnly; Path=/; Max-Age=3600',
  );
  assert.equal(
    redactSetCookieLine('cf_clearance="S3CR3T"; path=/; expires=Wed, 01 Jan 2031 00:00:00 GMT; secure; SameSite=none; Partitioned; Priority=HIGH'),
    'cf_clearance=[value hidden by cctether, 8 characters]; Path=/; Expires=Wed, 01 Jan 2031 00:00:00 GMT; Secure; SameSite=None; Partitioned; Priority=High',
  );
  // Nameless cookies: the whole pair is the value.
  assert.equal(redactSetCookieLine('hunter2'), '(nameless)=[value hidden by cctether, 7 characters]');
  assert.equal(redactSetCookieLine('=hunter2; Path=/'), '(nameless)=[value hidden by cctether, 7 characters]; Path=/');
  assert.equal(redactSetCookieLine('empty=; Secure'), 'empty=[value hidden by cctether, 0 characters]; Secure');
  // Unknown attributes are only counted; attribute values are re-written or hidden, never echoed.
  assert.equal(redactSetCookieLine('a=1; Foo=SECRET1; bar'), 'a=[value hidden by cctether, 1 character]; +2 other attributes');
  for (const line of [
    'a=1; Path=/, b=SECRET1; Path=/', // two headers run together
    'a=1; Domain=SECRET1 example.com',
    'a=1; SameSite=SECRET1',
    'a=1; Max-Age=SECRET1',
    'a=1; Priority=SECRET1',
    'a=1; Expires=Wed, 01 Jan 2031 00:00:00 GMT, b=SECRET1',
    'a=1; Expires=SECRET1',
  ]) noSecrets(redactSetCookieLine(line), line);
  assert.match(redactSetCookieLine('a=1; Path=/, b=SECRET1'), /Path=\(not shown\)/);
  // A name that looks like several cookies run together hides the whole line.
  for (const line of ['a b=SECRET1', '"q"=SECRET1', 'y, S3CR3T=hunter2']) {
    const r = redactSetCookieLine(line);
    noSecrets(r, line);
    assert.match(r, /^\[set-cookie hidden by cctether: unclear/, line);
  }
  // Run together after the value: the rest is part of the hidden value.
  assert.equal(redactSetCookieLine('x=1, S3CR3T=hunter2'), 'x=[value hidden by cctether, 17 characters]');
});

test('Set-Cookie headers: one line each, blocked and exempted lines marked, duplicates listed apart', () => {
  const raw = 'sid=SECRET1; HttpOnly\nx=hunter2; SameSite=None\nbad=S3CR3T; Domain=other.com\ndup=1\ndup=1';
  const h = redactHeaders({ 'set-cookie': raw, 'content-type': 'text/html' }, {
    blocked: [
      { blockedReasons: ['SameSiteNoneInsecure'], cookieLine: 'x=hunter2; SameSite=None', cookie: { name: 'x', value: 'hunter2' } },
      { blockedReasons: ['InvalidDomain'], cookieLine: 'bad=S3CR3T; Domain=other.com' },
      { blockedReasons: ['Overwrite'], cookieLine: 'dup=1' },
      { blockedReasons: ['Odd'], cookieLine: 'ghost=tok_live_42' },
    ],
    exempted: [{ exemptionReason: 'TPCDMetadata', cookieLine: 'sid=SECRET1; HttpOnly', cookie: { value: 'SECRET1' } }],
  });
  noSecrets(h, 'set-cookie');
  const lines = h['set-cookie'].split('\n');
  assert.equal(lines.length, 5);
  assert.equal(lines[0], 'sid=[value hidden by cctether, 7 characters]; HttpOnly  (allowed by exemption: TPCDMetadata)');
  assert.equal(lines[1], 'x=[value hidden by cctether, 7 characters]; SameSite=None  (blocked by Chrome: SameSiteNoneInsecure)');
  assert.equal(lines[2], 'bad=[value hidden by cctether, 6 characters]; Domain=other.com  (blocked by Chrome: InvalidDomain)');
  assert.equal(lines[3], 'dup=[value hidden by cctether, 1 character]');
  const apart = h['(set-cookie lines Chrome reported separately)'].split('\n');
  assert.deepEqual(apart, [
    'dup=[value hidden by cctether, 1 character]  (blocked by Chrome: Overwrite)',
    'ghost=[value hidden by cctether, 11 characters]  (blocked by Chrome: Odd)',
  ]);
  assert.equal(h['content-type'], 'text/html');
  assert.match(redactHeaders({ 'Set-Cookie2': 'a=SECRET1' })['Set-Cookie2'], /^\[hidden by cctether, 9 characters\]$/);
});

test('Authorization: a known scheme by its canonical name, everything else hidden', () => {
  assert.equal(redactAuthorization('Bearer tok_live_42'), 'Bearer [hidden by cctether, 11 characters]');
  assert.equal(redactAuthorization('bAsIc aHVudGVyMg=='), 'Basic [hidden by cctether, 12 characters]');
  assert.equal(redactAuthorization('Digest username="bob", response="S3CR3T"').startsWith('Digest [hidden'), true);
  // A bare token, an unknown scheme or a scheme without credentials shows nothing of it.
  for (const v of ['abc123def', 'tok_live_42 more', 'Bearer', 'Bearer ', ' S3CR3T ', 'BASİC hunter2']) {
    const r = redactAuthorization(v);
    assert.match(r, /^\[hidden by cctether, \d+ characters?\]$/, v);
    noSecrets(r, v);
  }
  const h = redactHeaders({ authorization: 'Bearer tok_live_42', 'Proxy-Authorization': 'Basic aHVudGVyMg==\nabc123def' });
  noSecrets(h);
  assert.equal(h['Proxy-Authorization'], 'Basic [hidden by cctether, 12 characters]\n[hidden by cctether, 9 characters]');
});

test('token headers are hidden; other headers kept, one line each, control characters replaced', () => {
  const h = redactHeaders({
    'X-XSRF-TOKEN': 'XSRFVAL', 'x-api-key': 'abc123def', 'X-Auth-Token': 'tok_live_42', 'x-csrf-token': 'S3CR3T',
    Link: '<a>; rel=preload\n<b>; rel=preload', 'X-Odd\u0001': 'a\u0007b', Long: 'x'.repeat(3000),
  });
  noSecrets(h);
  assert.equal(h['X-XSRF-TOKEN'], '[hidden by cctether, 7 characters]');
  assert.equal(h.Link, '<a>; rel=preload\n<b>; rel=preload');
  assert.equal(h['X-Odd?'], 'a?b');
  assert.equal(h.Long.length, 2000);
  assert.equal(Object.keys(redactHeaders(undefined)).length, 0);
});

const isHidden = (name) => {
  const v = redactHeaders({ [name]: 'tok_live_42' })[name];
  if (v === '[hidden by cctether, 11 characters]') return true;
  assert.equal(v, 'tok_live_42', name);
  return false;
};

test('headers named like a secret are hidden', () => {
  for (const name of [
    // Seen in the API documentation of real services.
    'apikey', 'X-ApiKey', 'X-Shopify-Access-Token', 'Private-Token', 'Ocp-Apim-Subscription-Key', 'X-RapidAPI-Key',
    'x-hasura-admin-secret', 'x-session-token', 'RequestVerificationToken', 'X-Auth', 'Token', 'Access-Token',
    'x-functions-key', 'X-Client-Secret', 'Cf-Access-Jwt-Assertion', 'X-Vault-Token', 'X-Figma-Token',
    'X-Parse-Session-Token', 'X-Algolia-API-Key', 'X-JWT', 'X-Password', 'X-Passwd', 'X-CSRF', 'x-xsrf', 'X-Api-Key-Id',
    'x_api_key', 'API_KEY', 'x-amz-server-side-encryption-customer-key', 'x-goog-iam-authorization-token', 'Key',
    // Near the exceptions, but not them: those are full names, and a rate limit's own words.
    'x-surrogate-key', 'my-cache-key', 'sec-websocket-key2-key', 'x-ratelimit-token', 'x-ratelimit-api-key', 'ratelimited-token-limit',
    'X-Session-Token-RateLimit-Remaining', 'X-Secret-RateLimit-Policy', 'X-Api-Key-RateLimit-Reset',
    'X-Key-RateLimit-Remaining', 'X-Auth-RateLimit-Reset', 'X-Nonce-RateLimit-Limit', 'my-ticket-ratelimit-used', 'pin-rate-limit-policy',
    // A login's session, proof, signature or one-time code.
    'Authentication', 'X-Authentication', 'Session-Id', 'X-Session-Id', 'X-SessionId', 'X-Session', 'X-SID', 'Mcp-Session-Id', 'X-Wp-Nonce', 'DPoP',
    'DPoP-Nonce', 'Signature', 'X-Signature', 'X-Hub-Signature-256', 'X-Credential', 'X-Credentials', 'X-Bearer', 'X-Ticket', 'X-Pass', 'X-Pin', 'X-Otp',
  ]) assert.ok(isHidden(name), name);
  // Several values: each hidden.
  const h = redactHeaders({ 'X-Vault-Token': 'S3CR3T\nhunter2' });
  assert.equal(h['X-Vault-Token'], '[hidden by cctether, 6 characters]\n[hidden by cctether, 7 characters]');
  noSecrets(h);
});

test('ordinary headers stay visible, also those with "key", "auth" or a rate limit in their name', () => {
  for (const name of [
    // Seen on public pages of 22 sites: news, shops, forums, documentation, code hosting.
    ':authority', 'accept', 'origin', 'referer', 'user-agent', 'sec-fetch-site', 'priority', 'content-type', 'content-length',
    'content-encoding', 'cache-control', 'vary', 'etag', 'if-none-match', 'last-modified', 'age', 'via', 'location', 'link',
    'server-timing', 'strict-transport-security', 'content-security-policy', 'access-control-allow-headers', 'access-control-max-age',
    'cross-origin-opener-policy', 'report-to', 'cf-ray', 'cf-cache-status', 'x-cache', 'x-cache-hits', 'x-served-by', 'x-request-id',
    'x-github-request-id', 'x-github-api-version-selected', 'x-amz-cf-id', 'x-amz-server-side-encryption', 'x-amzn-trace-id',
    'x-goog-hash', 'x-vercel-id', 'x-nextjs-stale-time', 'x-shopid', 'cache-tag', 'x-consumer-name', 'x-correlation-id',
    'ratelimit-limit', 'ratelimit-remaining', 'x-ratelimit-limit', 'x-ratelimit-used', 'x-ratelimit-reset', 'x-ratelimit-resource',
    // Words that only look alike.
    'www-authenticate', 'authentication-info', 'x-author', 'x-keyboard', 'x-monkey', 'x-secretary', 'x-api-version', 'x-passwordless', 'sec-websocket-accept',
    // The exceptions, by their full names.
    'Sec-WebSocket-Key', 'Surrogate-Key', 'Cache-Key', 'X-Cache-Key', 'Idempotency-Key', 'X-Idempotency-Key',
    'RateLimit-Policy', 'X-RateLimit-Token-Remaining', 'x-ratelimit-tokens-limit', 'ratelimit-tokens-reset', 'X_RateLimit_Token_Used',
    'x-ratelimit-remaining-tokens', 'anthropic-ratelimit-input-tokens-remaining', 'my-ratelimit-token-limit', 'Rate-Limit-Remaining',
    'access-control-allow-credentials', 'signature-input', 'proxy-authenticate', 'proxy-authentication-info', 'x-bypass-cache', 'x-pinned', 'x-passenger', 'x-pass-count',
  ]) assert.ok(!isHidden(name), name);
});

test('an Authorization header under another name keeps the scheme only', () => {
  const h = redactHeaders({ 'X-Forwarded-Authorization': 'Bearer S3CR3T', 'X-Authorization': 'tok_live_42' });
  noSecrets(h);
  assert.deepEqual(Object.values(h), ['Bearer [hidden by cctether, 6 characters]', '[hidden by cctether, 11 characters]']);
});

test('WebSocket subprotocols: names are shown, what may be a token is not', () => {
  const shown = (v) => redactHeaders({ 'Sec-WebSocket-Protocol': v })['Sec-WebSocket-Protocol'];
  for (const v of ['graphql-transport-ws', 'actioncable-v1-json, actioncable-unsupported', 'v4.channel.k8s.io', 'json.reliable.webpubsub.azure.v1', 'mqtt']) assert.equal(shown(v), v);
  // A word for a secret: the token stands behind it or in the next name, so nothing is shown.
  for (const v of ['realtime, openai-insecure-api-key.S3CR3T', 'access_token, S3CR3T', 'Authorization,S3CR3T', 'base64url.bearer.authorization.k8s.io.S3CR3T, v4.channel.k8s.io']) {
    assert.equal(shown(v), `[hidden by cctether, ${v.length} characters]`);
  }
  // Bare tokens: long, or with digits all over.
  assert.equal(shown('0a1b2c3d-1111-4222-8333-444455556666'), '[hidden by cctether, 36 characters]');
  assert.equal(shown('chat, 7f9c24e8a1b2c3d4'), 'chat, [hidden by cctether, 16 characters]');
  assert.equal(shown('aQxZ'.repeat(12)), '[hidden by cctether, 48 characters]');
});

test('safeHeaders redacts anything that was not redacted yet, and only once', () => {
  const raw = { Cookie: 'sid=SECRET1', Authorization: 'Bearer S3CR3T' };
  noSecrets(safeHeaders(raw));
  const once = redactHeaders({ 'set-cookie': 'a=SECRET1' });
  assert.equal(safeHeaders(once), once);
  assert.equal(safeHeaders(null) && Object.keys(safeHeaders(null)).length, 0);
});

test('data: addresses are kept as their start and length, others whole unless they are huge', () => {
  const long = `data:image/png;base64,${'A'.repeat(1000)}`;
  assert.equal(shortUrl(long), `${long.slice(0, 200)}… (1022 characters)`);
  assert.equal(shortUrl(shortUrl(long)), shortUrl(long));
  for (const u of ['data:,short', `https://example.com/?${'q'.repeat(5000)}`, 'blob:https://example.com/x']) assert.equal(shortUrl(u), u);
  const huge = `https://example.com/?${'q'.repeat(1e6)}`;
  assert.equal(shortUrl(huge), `${huge.slice(0, 8000)}… (1000021 characters)`);
  assert.equal(shortUrl(shortUrl(huge)), shortUrl(huge));
});

test('request bodies: text stays, multipart keeps its layout with binary parts named', () => {
  const b64 = (...parts) => Buffer.concat(parts.map((p) => Buffer.from(p))).toString('base64');
  const png = Uint8Array.from({ length: 1000 }, (_, i) => i % 256);
  const type = 'multipart/form-data; boundary=XyZ';
  const part = (head, ...body) => [`--XyZ\r\nContent-Disposition: form-data; ${head}\r\n\r\n`, ...body, '\r\n'];
  // Text, however it comes.
  assert.deepEqual(readableBody('{"a":"é"}', false), { text: '{"a":"é"}', bytes: 10, binary: 0, files: 0 });
  assert.equal(readableBody(b64('ünd 你好'), true).text, 'ünd 你好');
  assert.equal(readableBody('', false).text, '');
  for (const t of ['{"type":6}\u001e', '{"type":6}\u001e'.repeat(9)]) assert.equal(readableBody(t, false).text, t, 'a few control characters do not make it binary');
  // Not text.
  assert.deepEqual(readableBody(b64(png), true, 'image/png'), { text: null, bytes: 1000, binary: 0, files: 0 });
  assert.equal(readableBody('PK\u0003\u0004\0\0', false).text, null);
  assert.equal(readableBody('\n\u0005hello\u0010\u0001', false).text, null, 'a small protobuf message');
  assert.equal(readableBody(b64([0xb1, 0xb1, 0xbe, 0xa9]), true).text, null, 'another encoding than UTF-8');
  // Multipart with a file, as base64 and as text.
  let r = readableBody(b64(...part('name="who"', 'Ann 你好'), ...part('name="pic"; filename="p.png"', png), ...part('name="n"; filename="n.txt"', 'text é'), '--XyZ--\r\n'), true, type);
  assert.equal(r.text, [...part('name="who"', 'Ann 你好'), ...part('name="pic"; filename="p.png"', '[binary, 1000 bytes]'), ...part('name="n"; filename="n.txt"', 'text é'), '--XyZ--\r\n'].join(''));
  assert.deepEqual([r.binary, r.files, r.bytes], [1, 0, 1000 + Buffer.byteLength(r.text) - '[binary, 1000 bytes]'.length]);
  r = readableBody([...part('name="z"; filename="z"', '\0'.repeat(50)), ...part('name="last"', 'end'), '--XyZ--'].join(''), false, 'Multipart/Related; type="a/b"; boundary="XyZ"');
  assert.equal(r.text, [...part('name="z"; filename="z"', '[binary, 50 bytes]'), ...part('name="last"', 'end'), '--XyZ--'].join(''));
  // Only text: byte for byte the same, also without the header.
  const plain = [...part('name="a"', 'x\r\n\r\ny'), ...part('name="empty"', ''), ...part('name="none"; filename=""', ''), '--XyZ--\r\n'].join('');
  for (const t of [type, undefined, 'text/plain']) assert.deepEqual(readableBody(plain, false, t), { text: plain, bytes: plain.length, binary: 0, files: 0 });
  // A file Chrome left out looks empty: say so.
  r = readableBody([...part('name="doc"; filename="cv.pdf"\r\nContent-Type: application/pdf', ''), '--XyZ--'].join(''), false, type);
  assert.match(r.text, /application\/pdf\r\n\r\n\[empty here: Chrome doesn't report the contents of files from the disk\]\r\n--XyZ--$/);
  assert.equal(r.files, 1);
  // Cut short, or nothing like it: no error.
  assert.equal(readableBody('--XyZ\r\nContent-Disposition: form-data; name="a"', false, type).text, '--XyZ\r\nContent-Disposition: form-data; name="a"');
  assert.equal(readableBody('nothing like it', false, type).text, 'nothing like it');
});

test('cookie lists from associatedCookies: metadata only, sent and not sent, capped, shared', () => {
  const now = Date.UTC(2026, 11, 10) / 1000;
  const assoc = [
    { blockedReasons: [], exemptionReason: 'None', cookie: { name: 'sid', value: 'SECRET1', domain: '127.0.0.1', path: '/', expires: now + 3600, session: false, httpOnly: true, secure: false, sameSite: 'Lax' } },
    { blockedReasons: [], cookie: { name: '', value: 'hunter2', domain: '.example.com', path: '/', expires: -1, session: true, partitionKey: { topLevelSite: 'https://example.com' } } },
    { blockedReasons: ['NotOnPath', 'SameSiteLax'], cookie: { name: 'jsc', value: 'S3CR3T', domain: 'example.com', path: '/sub', expires: -1, session: true, secure: true, sameSite: 'Strict' } },
    { blockedReasons: [], exemptionReason: 'TPCDHeuristics', cookie: { name: 'tp', value: 'tok_live_42', domain: 'x.com', path: '/', session: true } },
    { blockedReasons: [], cookie: null },
  ];
  const l = cookieLists(assoc);
  noSecrets(l);
  assert.deepEqual(l.total, { sent: 3, notSent: 1 });
  assert.deepEqual(l.sent.map((c) => c.line), ['sid · 127.0.0.1/ · HttpOnly SameSite=Lax', '(nameless) · .example.com/ · Partitioned', 'tp · x.com/']);
  assert.equal(l.sent[0].expires, now + 3600);
  assert.equal(l.sent[1].expires, -1);
  assert.equal(l.sent[2].why, 'sent by exemption: TPCDHeuristics');
  assert.equal(l.notSent[0].line, 'jsc · example.com/sub · Secure SameSite=Strict');
  assert.equal(l.notSent[0].why, 'not sent: NotOnPath, SameSiteLax');
  assert.equal(cookieLists(undefined), null);
  assert.deepEqual(cookieLists([]), { sent: [], notSent: [], total: { sent: 0, notSent: 0 } });
  // Identical descriptions are shared between requests.
  assert.equal(cookieLists(assoc).sent[0], l.sent[0]);
  const many = Array.from({ length: COOKIES_KEPT + 5 }, (_, i) => ({ blockedReasons: [], cookie: { name: `c${i}`, value: 'SECRET1', domain: 'a', path: '/' } }));
  const big = cookieLists(many);
  assert.equal(big.sent.length, COOKIES_KEPT);
  assert.equal(big.total.sent, COOKIES_KEPT + 5);
});

test('Expires is read the way Chrome reads it, and only shown if Chrome would use it', () => {
  assert.equal(cookieDate('Wed, 01 Jan 2031 00:00:00 GMT'), Date.UTC(2031, 0, 1));
  assert.equal(cookieDate('Sat, 15-Apr-17 21:01:22 GMT'), Date.UTC(2017, 3, 15, 21, 1, 22));
  assert.equal(cookieDate('"Wed, 01 Jan 2031 00:00:00 GMT"'), Date.UTC(2031, 0, 1));
  assert.equal(cookieDate('Jan 2 2030 1:2:3'), Date.UTC(2030, 0, 2, 1, 2, 3));
  for (const v of ['2031-01-01', 'Wed, 01 Jan 2031', 'Thu, 31 Feb 2030 10:00:00 GMT', '01 Foo 2031 00:00:00', '', 'Wed, 01 Jan 2031 25:00:00 GMT']) {
    assert.equal(cookieDate(v), null, v);
  }
  assert.equal(redactSetCookieLine('a=1; Expires=2031-01-01'), 'a=[value hidden by cctether, 1 character]; Expires=(not understood by Chrome: ignored)');
  // Shown only when the whole value is a standard date. Two headers run together after a date
  // without a year: Chrome would read the next cookie's digits as the year; they must not show.
  for (const line of ['a=1; Expires=Wed, 01 Jan 00:00:00 GMT, b=54321', 'a=1; Expires=Wed, 01 Jan 2031 00:00:00 GMT, 54321', 'a=1; Expires=01 Jan 00:00:00 54321']) {
    const r = redactSetCookieLine(line);
    assert.ok(!r.includes('54321'), r);
    assert.match(r, /Expires=\(unusual format, not shown\)/, line);
  }
  for (const v of ['Wed, 01 Jan 2031 00:00:00 GMT', 'Wednesday, 01-Jan-2031 00:00:00 GMT', 'Wed, 01-Jan-31 00:00:00 GMT', 'Wed Jan  1 00:00:00 2031']) {
    assert.equal(redactSetCookieLine(`a=1; Expires=${v}`), 'a=[value hidden by cctether, 1 character]; Expires=Wed, 01 Jan 2031 00:00:00 GMT', v);
  }
  // Chrome ignores Max-Age with a leading "+".
  assert.match(redactSetCookieLine('a=1; Max-Age=+3600'), /Max-Age=\(not understood by Chrome: ignored\)$/);
  assert.match(redactSetCookieLine('a=1; Max-Age=-1'), /Max-Age=-1$/);
});

test('expiry is shown in UTC with how long is left', () => {
  const now = Date.UTC(2026, 11, 10, 12, 0);
  assert.equal(fmtExpiry(-1, now), 'session');
  assert.equal(fmtExpiry(now / 1000 + 1800, now), 'expires 2026-12-10 12:30 UTC (in 30 min)');
  assert.equal(fmtExpiry(now / 1000 + 86400 * 3, now), 'expires 2026-12-13 12:00 UTC (in 3.0 days)');
  assert.equal(fmtExpiry(now / 1000 - 60, now), 'expired 2026-12-10 11:59 UTC');
});

// ---- ExtraInfo matching ---------------------------------------------------------------------

function matcher(opts = {}) {
  const m = new ExtraInfoMatcher({
    applyRequest: (e, info) => { e.req = info.n; },
    applyResponse: (e, info) => { e.resp = info.n; },
    ...opts,
  });
  return m;
}
const hop = (url) => ({ url });

test('matching: infos before or after the request, and after the request ended', () => {
  const m = matcher();
  const a = hop('a');
  m.addRequestInfo('1', { n: 'reqA' }); // before requestWillBeSent
  m.request('1', a, null);
  assert.equal(a.req, undefined, 'not applied before the hop is known to have infos');
  m.addResponseInfo('1', { n: 'respA' });
  m.response('1', true);
  assert.deepEqual([a.req, a.resp], ['reqA', 'respA']);
  assert.equal(m.chains.has('1'), true, 'kept until the request ends');
  m.ended('1');
  assert.equal(m.chains.has('1'), false, 'done once everything arrived and the request ended');
  // The response info arriving after loadingFinished (seen with a favicon).
  const b = hop('b');
  m.request('2', b, null);
  m.addRequestInfo('2', { n: 'reqB' });
  m.response('2', true);
  m.ended('2');
  assert.equal(m.chains.has('2'), true, 'kept: the response info is still to come');
  m.addResponseInfo('2', { n: 'respB' });
  assert.deepEqual([b.req, b.resp], ['reqB', 'respB']);
  assert.equal(m.chains.has('2'), false);
});

test('matching: redirects with infos per hop, and a hop without infos (internal redirect)', () => {
  const m = matcher();
  const [h0, h1, h2] = [hop('http'), hop('https'), hop('final')];
  m.request('r', h0, null);
  // h0 is an internal (HSTS-like) redirect: no infos. h1's infos arrive before we know that.
  m.addRequestInfo('r', { n: 'req1' });
  m.request('r', h1, { hasExtraInfo: false });
  assert.equal(h0.extraNone, true);
  m.addResponseInfo('r', { n: 'resp1' });
  m.request('r', h2, { hasExtraInfo: true });
  assert.deepEqual([h0.req, h0.resp], [undefined, undefined]);
  assert.deepEqual([h1.req, h1.resp], ['req1', 'resp1']);
  m.addRequestInfo('r', { n: 'req2' });
  m.addResponseInfo('r', { n: 'resp2' });
  m.response('r', true);
  assert.deepEqual([h2.req, h2.resp], ['req2', 'resp2']);
});

test('matching: cache hits and failures', () => {
  const m = matcher();
  const c = hop('cached');
  m.request('c', c, null);
  m.response('c', false);
  m.ended('c');
  assert.equal(c.extraNone, true);
  assert.equal(m.chains.has('c'), false);
  // A CORS failure: infos, no responseReceived, loadingFailed. The infos still apply.
  const f = hop('cors');
  m.request('f', f, null);
  m.addRequestInfo('f', { n: 'reqF' });
  m.addResponseInfo('f', { n: 'respF' });
  m.ended('f');
  assert.deepEqual([f.req, f.resp], ['reqF', 'respF']);
});

test('matching: a redirect whose start was not seen is never matched', () => {
  const m = matcher();
  const late = hop('late');
  m.addRequestInfo('x', { n: 'reqOfAnEarlierHop' });
  m.addResponseInfo('x', { n: 'respOfAnEarlierHop' });
  m.request('x', late, { hasExtraInfo: true });
  assert.equal(late.extraLost, true);
  m.addRequestInfo('x', { n: 'reqLate' });
  m.response('x', true);
  assert.equal(late.req, undefined);
  const next = hop('next');
  m.request('x', next, { hasExtraInfo: true });
  assert.equal(next.extraLost, true);
});

test('matching: a clear in the middle of a redirect keeps the next hop lined up', () => {
  const m = matcher();
  const [a0, a1] = [hop('a0'), hop('a1')];
  m.request('a', a0, null);
  m.addRequestInfo('a', { n: 'cookiesOfA0' });
  m.response('a', true); // not used for a redirect hop, but harmless
  const done = hop('done');
  m.request('d', done, null);
  m.response('d', false);
  m.ended('d');
  m.clear(); // the list is cleared while 'a' is running
  m.addResponseInfo('a', { n: 'redirectRespOfA0' });
  m.request('a', a1, { hasExtraInfo: true });
  m.addRequestInfo('a', { n: 'cookiesOfA1' });
  m.addResponseInfo('a', { n: 'respOfA1' });
  m.response('a', true);
  assert.deepEqual([a1.req, a1.resp], ['cookiesOfA1', 'respOfA1']);
  // a0 left the list with the clear: it keeps what it had and is not held any more.
  assert.deepEqual([a0.req, a0.resp], ['cookiesOfA0', undefined]);
  assert.ok(m.chains.get('a').hops.every((h) => h.entry !== a0));
});

test('matching: entries that leave the list are let go, their places kept', () => {
  const m = matcher();
  const [b0, b1] = [hop('b0'), hop('b1')];
  m.request('b', b0, null);
  m.forget('b', b0); // pushed out by the 500 cap while the request runs
  m.addRequestInfo('b', { n: 'reqB0' });
  m.addResponseInfo('b', { n: 'respB0' });
  m.request('b', b1, { hasExtraInfo: true });
  m.addRequestInfo('b', { n: 'reqB1' });
  m.addResponseInfo('b', { n: 'respB1' });
  m.response('b', true);
  assert.equal(b0.req, undefined);
  assert.deepEqual([b1.req, b1.resp], ['reqB1', 'respB1']);
  assert.equal(m.chains.get('b').hops[0].entry, null);
  // A failed request that never gets its response info: once forgotten, nothing of it is held.
  const f = hop('f');
  m.request('f', f, null);
  m.ended('f');
  m.forget('f', f);
  assert.ok(m.chains.get('f').hops.every((h) => h.entry === null));
  // A repeated start of a running request is recognized even after a clear.
  const r = hop('r');
  m.request('r', r, null);
  m.clear();
  assert.equal(m.running('r'), true);
  m.ended('r');
  assert.equal(m.running('r'), false);
});

test('matching: a repeated start, too many hops or queued infos, or a dropped chain break the chain', () => {
  const m = matcher({ maxChains: 2, maxHops: 3, maxQueued: 2 });
  const [d0, d1] = [hop('d0'), hop('d1')];
  m.request('d', d0, null);
  m.request('d', d1, null); // a new start for a chain we have
  assert.equal(d0.extraLost, true);
  assert.equal(d1.extraLost, true);
  m.addRequestInfo('d', { n: 'x' });
  m.response('d', true);
  assert.equal(d1.req, undefined);

  const hops = [hop('h0'), hop('h1'), hop('h2'), hop('h3')];
  m.request('h', hops[0], null);
  for (const h of hops.slice(1)) m.request('h', h, { hasExtraInfo: true });
  assert.equal(hops[3].extraLost, true);

  const q = hop('q');
  m.request('q', q, null);
  for (let i = 0; i < 3; i++) m.addRequestInfo('q', { n: `r${i}` });
  m.response('q', true);
  assert.equal(q.extraLost, true);
  assert.equal(q.req, undefined);

  // Only maxChains chains are kept: the oldest goes, and its next hop can't be matched.
  const old = hop('old');
  const m2 = matcher({ maxChains: 2 });
  m2.request('o', old, null);
  m2.request('p', hop('p'), null);
  m2.request('s', hop('s'), null);
  const after = hop('after');
  m2.request('o', after, { hasExtraInfo: true });
  assert.equal(old.extraLost, true, 'a running request that lost its chain says so');
  assert.equal(after.extraLost, true);
  m2.addRequestInfo('o', { n: 'stray' });
  assert.equal(after.req, undefined);
});

test('matching: an abandoned request (signed exchange) gets no infos', () => {
  const m = matcher();
  const s = hop('sxg');
  m.request('s', s, null);
  m.abandon('s');
  m.addRequestInfo('s', { n: 'x' });
  m.response('s', true);
  assert.equal(s.req, undefined);
  assert.equal(s.extraLost, true);
  // A prefetch comes without a requestId: every running request to that URL is given up, also
  // after a clear; finished ones and other URLs are left alone.
  const m2 = matcher();
  const [p1, p2, other, done] = [hop('https://x/sxg'), hop('https://x/sxg'), hop('https://x/other'), hop('https://x/sxg')];
  m2.request('d', done, null);
  m2.addRequestInfo('d', { n: 'reqD' });
  m2.ended('d');
  m2.request('p1', p1, null);
  m2.request('p2', p2, null);
  m2.request('o', other, null);
  m2.clear();
  m2.abandonUrl('https://x/sxg');
  assert.equal(m2.chains.get('p1').broken, true);
  assert.equal(m2.chains.get('p2').broken, true);
  assert.equal(m2.chains.get('o').broken, false);
  m2.addResponseInfo('d', { n: 'respD' });
  assert.deepEqual([done.req, done.resp], ['reqD', undefined], 'a finished request is not touched (and was let go by the clear)');
});

test('matching: giving up keeps "didn\'t go to the network", and given-up requests stay known until they end', () => {
  const m = matcher({ maxHops: 2 });
  const [h0, h1, h2] = [hop('hsts'), hop('https'), hop('third')];
  m.request('c', h0, null);
  m.request('c', h1, { hasExtraInfo: false }); // h0: internal redirect
  m.request('c', h2, { hasExtraInfo: true }); // over maxHops: given up
  assert.equal(h0.extraNone, true);
  assert.equal(h0.extraLost, undefined, 'h0 keeps its own reason');
  assert.equal(h1.extraLost, true);
  assert.equal(h2.extraLost, true);
  m.clear();
  assert.equal(m.running('c'), true, 'still known after a clear: a repeated start is ignored');
  m.ended('c');
  assert.equal(m.chains.has('c'), false);
  assert.equal(m.running('c'), false);
});

test('matching: after a clear, late infos of an ended request are used up by its chain', () => {
  const m = matcher();
  const f = hop('favicon');
  m.request('f', f, null);
  m.addRequestInfo('f', { n: 'reqF' });
  m.response('f', true);
  m.ended('f');
  m.clear();
  m.addResponseInfo('f', { n: 'respF' }); // after loadingFinished, as seen with a favicon
  assert.equal(m.chains.has('f'), false, 'consumed, and the chain is done');
  assert.equal(f.resp, undefined, 'the entry was let go by the clear');
});

test('matching: over the limit, ended chains and infos without hops go first', () => {
  const m = matcher({ maxChains: 3 });
  const running = hop('running');
  m.request('run', running, null);
  m.request('end', hop('ended'), null);
  m.response('end', true);
  m.ended('end'); // still waiting for its infos
  m.addRequestInfo('stray', { n: 'nobody' });
  m.request('new1', hop('new1'), null);
  assert.deepEqual([...m.chains.keys()], ['run', 'stray', 'new1']);
  m.request('new2', hop('new2'), null);
  assert.deepEqual([...m.chains.keys()], ['run', 'new1', 'new2']);
  assert.equal(running.extraLost, undefined);
  m.request('new3', hop('new3'), null);
  assert.deepEqual([...m.chains.keys()], ['new1', 'new2', 'new3']);
  assert.equal(running.extraLost, true);
});
