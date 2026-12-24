// Logins in web addresses are hidden before results reach Claude (SPEC §5.2, "网址里的账号密码一律不给").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hideUrlLogins as hide, hideAndLimit, LOGIN_HIDDEN, CUT_HIDDEN } from '../src/logins.js';

const L = LOGIN_HIDDEN;

test('logins in addresses are hidden; host, port, path, query and fragment stay', () => {
  const cases = [
    ['http://tu:tp@127.0.0.1:8080/top?x=1#y', `http://${L}@127.0.0.1:8080/top?x=1#y`],
    ['#1 GET 200 xhr http://xu:xp@127.0.0.1:38331/xhr-args (2 ms)', `#1 GET 200 xhr http://${L}@127.0.0.1:38331/xhr-args (2 ms)`],
    ['Error: boom\n    at http://tu:tp@127.0.0.1:38331/top:1:94', `Error: boom\n    at http://${L}@127.0.0.1:38331/top:1:94`],
    ['HTTPS://U:P@Example.COM', `HTTPS://${L}@Example.COM`],
    ['ws://wu:wp@127.0.0.1:1/ws and wss://a:b@x', `ws://${L}@127.0.0.1:1/ws and wss://${L}@x`],
    ['blob:http://bu:bp@h/uuid', `blob:http://${L}@h/uuid`],
    ['ftp://fu:fp@files.example.org/a', `ftp://${L}@files.example.org/a`],
    ['http://iu:ip@[::1]:80/', `http://${L}@[::1]:80/`],
    // Only a user name: tokens often sit there (https://<token>@github.com/...).
    ['https://ghp_tok3n@github.com/o/r.git', `https://${L}@github.com/o/r.git`],
    // Several "@": everything before the last one.
    ['http://a@b@c/', `http://${L}@c/`],
    // Percent-encoded and sub-delims, as Chrome writes them.
    ["http://us%40er:p%3As$w&o'r(d)*+,;=@h/", `http://${L}@h/`],
    // A raw Location header is not canonical: [ ] ^ { } | ` can be in it.
    ['  location: https://alice:p[1]^w{|}`@example.com/', `  location: https://${L}@example.com/`],
    // Scheme-relative, at the start of a token.
    ['  location: //ru:rp@example.com/next', `  location: //${L}@example.com/next`],
    ['//su:sp@x/y', `//${L}@x/y`],
    ['src="//cu:cp@cdn.example.com/x.js"', `src="//${L}@cdn.example.com/x.js"`],
    ["url(//cu:cp@x/y) href='//cu:cp@x/' a=//cu:cp@x/,//cu:cp@x/ [//cu:cp@x/]", `url(//${L}@x/y) href='//${L}@x/' a=//${L}@x/,//${L}@x/ [//${L}@x/]`],
    ['<//cu:cp@x/>', `<//${L}@x/>`],
    // Extra slashes, backslashes, or none: URL parsers read all of these as a login.
    ['  location: http:///alice:secret@h/path', `  location: http:///${L}@h/path`],
    ['  location: ///alice:secret@h/path', `  location: ///${L}@h/path`],
    ['  location: http:\\\\alice:secret@h/', `  location: http:\\\\${L}@h/`],
    ['  location: http:/\\/alice:secret@h/', `  location: http:/\\/${L}@h/`],
    ['  location: \\\\alice:secret@h/', `  location: \\\\${L}@h/`],
    ['  location: https:alice:secret@h/', `  location: https:${L}@h/`],
    ['  location: HTTP:/alice:secret@h/', `  location: HTTP:/${L}@h/`],
    ['ws:alice@h wss:/bob@h ftp:carol@h', `ws:${L}@h wss:/${L}@h ftp:${L}@h`],
    // One address right after another: each is found.
    ['://a@://b@://c@h', `://${L}@://${L}@://${L}@h`],
    ['http://x:https://u:pw@h/', `http://x:https://${L}@h/`],
    ['http://x:http:/alice@h/', `http://x:http:/${L}@h/`],
    ['http://x:https:alice@h/', `http://${L}@h/`],
    // Escaped in JSON.
    ['{"url":"http:\\/\\/ju:jp@h\\/x"}', `{"url":"http:\\/\\/${L}@h\\/x"}`],
    // In JSON and markdown.
    ['{"u":"http://ju:jp@h/x","v":1}', `{"u":"http://${L}@h/x","v":1}`],
    ['[link](https://mu:mp@h/p)', `[link](https://${L}@h/p)`],
  ];
  for (const [input, want] of cases) assert.equal(hide(input), want, input);
});

test('everything else is left alone', () => {
  for (const s of [
    'http://@host/', // nothing before "@"
    'http://host/@user?mail=a@b.com#c@d', // after / ? #
    'http://host?x=a@b', 'http://host#a@b',
    'mailto:a@b.com', 'git@github.com:o/r.git', 'user@example.com',
    '["http://a.com","b@c.com"]',
    'see https://example.com, alice@example.org',
    '访问 https://example.com，联系alice@example.org', // Chinese and full-width punctuation end it
    'https://例子.com@x', // non-ASCII ends it
    '// eslint-disable-next-line @typescript-eslint/x', '//@ts-ignore', '//#sourceMappingURL=a@b',
    'a//b@c', 'x:// @y', 'http://"a@b"',
    'http://host\\a@b', // backslash ends it
    'sftp:user@host', 'xhttp:a@b', 'mailto:http@x', "if (p === 'http:' && a) b@c", '{"scheme":"http:","u":"a@b"}',
    'C:\\Users\\a\\b@c',
    '', 'no addresses here', '@@@', '://', '//',
  ]) assert.equal(hide(s), s, s);
  assert.equal(hide(undefined), undefined);
});

test('known false positives are marked, not silent', () => {
  // A URL with no path right next to an e-mail, with no space between: the marker shows.
  assert.equal(hide("['http://a.com','b@c.com']"), `['http://${L}@c.com']`);
  assert.equal(hide('https://a.com,bob@b.com'), `https://${L}@b.com`);
  assert.equal(hide('//TODO@bob'), `//${L}@bob`);
  // A path whose first part has an "@" right after ":\" or "file:///".
  assert.equal(hide('C:\\alice@example.com\\docs'), `C:\\${L}@example.com\\docs`);
  assert.equal(hide('file:///alice@example.com/p'), `file:///${L}@example.com/p`);
});

test('an address cut right after its start counts as cut off', () => {
  // The extension cuts long lines with "…": the "@" may be gone with the rest.
  assert.equal(hide('- tab 1: "x" https://alice:verylongsecretvalue…'), `- tab 1: "x" https://${CUT_HIDDEN}…`);
  assert.equal(hide('https://tokenonlynocolon…'), `https://${CUT_HIDDEN}…`);
  assert.equal(hide('at //alice:sec… (5000 chars)'), `at //${CUT_HIDDEN}… (5000 chars)`);
  assert.equal(hide('https://alice:pw@host…'), `https://${CUT_HIDDEN}…`, 'cut after the "@": all of it');
  assert.equal(hide('https://alice:pw@host:…'), `https://${CUT_HIDDEN}…`);
  assert.equal(hide('location: http:///alice:sec…'), `location: http:///${CUT_HIDDEN}…`);
  assert.equal(hide('location: https:alice:sec…'), `location: https:${CUT_HIDDEN}…`);
  // Cut later, in the path: only the login goes.
  assert.equal(hide('https://alice:pw@host/long/pa…'), `https://${L}@host/long/pa…`);
  assert.equal(hide('https://host/long/pa…'), 'https://host/long/pa…');
  // A host right before an ellipsis in prose is hidden too (rare; the marker shows).
  assert.equal(hide('see https://example.com…'), `see https://${CUT_HIDDEN}…`);
});

test('hiding twice changes nothing', () => {
  for (const s of ['http://u:p@h/', 'https://alice:x…', 'a //u:p@h b', '{"u":"http:\\/\\/u:p@h"}']) {
    const once = hide(s);
    assert.notEqual(once, s);
    assert.equal(hide(once), once);
  }
});

test('hideAndLimit: cut, hide, cut again; a cut never leaves half a login', () => {
  const secret = 'S3CR3TPASSWORD';
  // The cut falls inside the login: the "@" is beyond it.
  for (let pad = 0; pad < 30; pad++) {
    const text = 'x'.repeat(100 - pad) + `https://alice:${secret}@example.com/path`;
    for (const max of [100, 105, 110, 115, 120, 125, 130]) {
      const { text: out, cut } = hideAndLimit(text, max);
      assert.ok(out.length <= max, `${pad}/${max}: ${out.length}`);
      assert.equal(cut, text.length > max || out !== hide(text));
      for (let n = 3; n <= secret.length; n++) assert.ok(!out.includes(secret.slice(0, n)), `${pad}/${max}: ${out}`);
      assert.ok(!out.includes('alice:'), `${pad}/${max}: ${out}`);
    }
  }
  // Short enough: as is, apart from the login.
  assert.deepEqual(hideAndLimit('http://u:p@h/', 100), { text: `http://${L}@h/`, cut: false });
  // Hiding makes it longer than max: cut again.
  const dense = 'http://a@h/ '.repeat(10);
  const r = hideAndLimit(dense, dense.length);
  assert.equal(r.cut, true);
  assert.equal(r.text.length, dense.length);
  assert.ok(!/http:\/\/a@/.test(r.text));
});

test('long hostile input stays fast', () => {
  // Each makes a text of about n characters.
  const hostile = [
    (n) => 'a'.repeat(n),
    (n) => '://'.repeat(n / 3),
    (n) => '://' + 'a'.repeat(n),
    (n) => '://' + '@'.repeat(n),
    (n) => '://' + 'a:'.repeat(n / 2) + '…',
    (n) => '://a@'.repeat(n / 5),
    (n) => ' //a'.repeat(n / 4),
    (n) => ' //' + 'a'.repeat(n),
    (n) => '/'.repeat(n),
    (n) => ':\\/\\/'.repeat(n / 5),
    (n) => ':\\/\\/' + 'b'.repeat(n),
    (n) => '"//'.repeat(n / 3) + '@',
    (n) => ':' + '/'.repeat(n), (n) => ' ' + '\\'.repeat(n), (n) => ':/\\'.repeat(n / 3),
    (n) => 'http:'.repeat(n / 5), (n) => 'https:a'.repeat(n / 7) + '@', (n) => 'http:/' + 'a'.repeat(n),
  ];
  // The time has to grow with the length, not with its square: 8 times the length then takes about
  // 8 times as long, not 64 times. CPU time and the best of three, so that other programs on the
  // computer don't count.
  const cost = (text) => Math.min(...[1, 2, 3].map(() => {
    const before = process.cpuUsage();
    hideAndLimit(text, 2_000_000);
    const { user, system } = process.cpuUsage(before);
    return (user + system) / 1000;
  }));
  for (const make of hostile) {
    const [short, long] = [cost(make(5_000)), cost(make(40_000))];
    assert.ok(long < 24 * short + 20, `${make(12)}…: ${short} ms, but ${long} ms for 8 times the length`);
  }
  // The longest text a result can have goes through as well.
  for (const make of hostile) assert.ok(hideAndLimit(make(2_000_000), 2_000_000).text.length <= 2_000_000);
});
