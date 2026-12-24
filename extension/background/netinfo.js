// Network headers and cookies as cctether keeps them (SPEC §5.2, "网络请求：只看头，cookie 给名字和过期时间").
//
// Secrets are dropped the moment an event arrives, so they never sit in memory or reach a tool
// result: cookie values (Cookie, Set-Cookie, Chrome's cookie lists), the credentials in
// Authorization / Proxy-Authorization and the values of headers named like a token or key.
// Cookie names, validated attributes and expiry are kept. Anything that can't be parsed with
// confidence is hidden whole.
//
// Also matches Chrome's *ExtraInfo events (the headers actually sent and received, and the
// cookies involved) to the hops of a request, the way DevTools does it.
//
// No chrome.* here: the server's unit tests import this file.

const HEADER_MAX = 2000;
const NAME_MAX = 100;
/** Cookies kept per request and kind (sent / not sent); the totals are kept too. */
export const COOKIES_KEPT = 200;

/** Marks header objects that went through redactHeaders (not enumerable by Object.entries). */
const REDACTED = Symbol('redacted');

const lowerAscii = (s) => String(s).replace(/[A-Z]/g, (c) => c.toLowerCase());
const CONTROL = /[\u0000-\u001f\u007f]/g;
const clipTo = (s, max) => (s.length > max ? ownCopy(`${s.slice(0, max - 1)}…`) : s);
/** Text safe to show on one line. */
const tidy = (s, max) => clipTo(String(s ?? '').replace(CONTROL, '?'), max);
const chars = (n) => `${n} character${n === 1 ? '' : 's'}`;
const hidden = (v) => `[hidden by cctether, ${chars(String(v ?? '').length)}]`;

/** Headers whose whole value is a credential or mirrors a cookie value (e.g. Angular's XSRF). */
const TOKEN_HEADERS = new Set([
  'x-xsrf-token', 'x-csrf-token', 'x-csrftoken', 'csrf-token', 'xsrf-token', 'x-api-key', 'api-key',
  'x-auth-token', 'x-access-token', 'x-amz-security-token', 'x-goog-api-key', 'set-cookie2',
]);
/** Shown although a word in them says otherwise: not credentials, and wanted when looking at caching or a login. Full names only. */
const PLAIN_NAMES = new Set([
  'sec-websocket-key', 'surrogate-key', 'cache-key', 'x-cache-key', 'idempotency-key', 'x-idempotency-key',
  'authentication-info', 'proxy-authentication-info', 'signature-input', 'signature-agent',
]);
/** Shown too: the numbers of a rate limit ("x-ratelimit-remaining-tokens"). After "ratelimit" only these words; what is before it must not say secret. */
const RATE_LIMIT = /(^|[-_])rate[-_]?limit([-_](limit|remaining|reset|used|policy|tokens?|requests?|input|output|month|day|hour|minute|second))+$/;
const RATE_NUMBER = /[-_](limit|remaining|reset|used|policy)([-_]|$)/;
const SECRET_WORDS = new Set([
  'secret', 'apikey', 'jwt', 'password', 'passwd', 'csrf', 'xsrf', 'authorization', 'authentication', 'bearer', 'dpop',
  'credential', 'credentials', 'signature', 'session', 'sessionid', 'sid', 'otp',
]);
/** These only at the end: "x-wp-nonce", but not "x-pass-count". */
const SECRET_ENDS = new Set(['key', 'auth', 'nonce', 'ticket', 'pin', 'pass']);

const secretWords = (words) => SECRET_ENDS.has(words[words.length - 1])
  || words.some((w, i) => w.includes('token') || SECRET_WORDS.has(w) || (w === 'api' && words[i + 1] === 'key'));

/** Is a header's value a secret, going by its name (in lower case)? The rule is in SPEC §5.2. */
function secretHeader(name) {
  if (TOKEN_HEADERS.has(name)) return true;
  if (PLAIN_NAMES.has(name) || name.startsWith('access-control-')) return false;
  const rate = RATE_LIMIT.exec(name);
  const numbers = rate && RATE_NUMBER.test(name.replace(/^.*?rate[-_]?limit/, ''));
  return secretWords((numbers ? name.slice(0, rate.index) : name).split(/[-_]/));
}

/**
 * Sec-WebSocket-Protocol: the names in it are wanted ("graphql-transport-ws"). But a page can't send any other header
 * with a WebSocket, so some put their token there, bare or after a word like "bearer": what is long or looks random is
 * hidden, and everything when one of the names has a word for a secret in it.
 */
function redactSubprotocols(value) {
  const names = String(value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (names.some((s) => secretWords(lowerAscii(s).split(/[-_.]/)))) return hidden(value);
  const random = (s) => s.length > 40 || (s.length >= 16 && s.replace(/\D/g, '').length > 2);
  return names.map((s) => (random(s) ? hidden(s) : tidy(s, NAME_MAX))).join(', ');
}

/** Authorization schemes shown by name (canonical spelling); anything else is hidden whole. */
const AUTH_SCHEMES = new Map([
  'Basic', 'Bearer', 'Digest', 'Negotiate', 'NTLM', 'DPoP', 'Token', 'OAuth', 'HOBA', 'Mutual',
  'AWS4-HMAC-SHA256', 'SAPISIDHASH', 'SAPISID1PHASH', 'SAPISID3PHASH', 'ApiKey', 'JWT',
].map((s) => [lowerAscii(s), s]));
const SAME_SITE = new Map([['strict', 'Strict'], ['lax', 'Lax'], ['none', 'None']]);
const PRIORITY = new Map([['low', 'Low'], ['medium', 'Medium'], ['high', 'High']]);

/** "Bearer abc" → "Bearer [hidden by cctether, 3 characters]"; unknown schemes hide everything. */
export function redactAuthorization(value) {
  const v = String(value ?? '');
  const m = /^[ \t]*(\S+)[ \t]+(\S[\s\S]*)$/.exec(v);
  const scheme = m && AUTH_SCHEMES.get(lowerAscii(m[1]));
  return scheme ? `${scheme} ${hidden(m[2])}` : hidden(v);
}

/**
 * The Cookie request header: only its size. Names aren't parsed from it: a nameless cookie whose
 * value contains "=" is sent as "a=b", so a name can't be told from a value. The names come
 * from Chrome's own cookie list instead (cookieLists).
 */
export const redactCookieHeader = (value) => `[values hidden by cctether, ${chars(String(value ?? '').length)}]`;

/** One attribute of a Set-Cookie line, checked and re-written; null for unknown attributes. */
function setCookieAttr(part) {
  const i = part.indexOf('=');
  const key = lowerAscii((i < 0 ? part : part.slice(0, i)).trim());
  const v = i < 0 ? '' : part.slice(i + 1).trim();
  switch (key) {
    case 'secure': return 'Secure';
    case 'httponly': return 'HttpOnly';
    case 'partitioned': return 'Partitioned';
    case 'samesite': return `SameSite=${SAME_SITE.get(lowerAscii(v)) ?? '(unrecognized)'}`;
    case 'priority': return `Priority=${PRIORITY.get(lowerAscii(v)) ?? '(unrecognized)'}`;
    case 'max-age':
      if (/^-?\d{1,20}$/.test(v)) return `Max-Age=${v}`;
      // Chrome ignores a leading "+" (kCookieIgnoreMaxAgeWithLeadingPlus).
      return `Max-Age=${/^\+\d{1,20}$/.test(v) ? '(not understood by Chrome: ignored)' : '(unrecognized)'}`;
    case 'expires': {
      // Shown re-formatted, and only when the whole value is a standard date: Chrome's lenient
      // parser would also take digits from a cookie run in after a broken date as the year.
      const t = cookieDate(v);
      if (t == null) return 'Expires=(not understood by Chrome: ignored)';
      return `Expires=${STANDARD_DATE.some((re) => re.test(v)) ? new Date(t).toUTCString() : '(unusual format, not shown)'}`;
    }
    case 'domain':
      return `Domain=${v.length <= 253 && /^\.?[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.?$/.test(v) ? v : '(not shown)'}`;
    case 'path':
      return `Path=${/^\/[A-Za-z0-9\-._~%!$&'()*+=:@/]{0,199}$/.test(v) ? v : '(not shown)'}`;
    default: return null;
  }
}

const WDY = '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]{0,6}';
const MON = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)';
const HMS = '\\d{2}:\\d{2}:\\d{2}';
/** The usual Expires formats (RFC 1123, RFC 850 with dashes, asctime), whole value only. */
const STANDARD_DATE = [
  new RegExp(`^${WDY}, \\d{1,2}[ -]${MON}[ -]\\d{4} ${HMS} GMT$`, 'i'),
  new RegExp(`^${WDY}, \\d{2}-${MON}-\\d{2} ${HMS} GMT$`, 'i'),
  new RegExp(`^${WDY} ${MON} [ \\d]\\d ${HMS} \\d{4}$`, 'i'),
];

/**
 * An Expires date as Chrome reads it (ParseCookieExpirationTime in net/cookies/cookie_util.cc):
 * needs a month name, a day of month, hh:mm:ss and a year, in a lenient order. Milliseconds, or
 * null where Chrome would ignore the attribute.
 */
export function cookieDate(str) {
  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  let day; let month; let time; let year;
  for (const token of String(str).split(/[\t !"#$%&'()*+,\-./;<=>?@[\\\]^_`{|}~]+/)) {
    if (!token) continue;
    if (!/^[0-9]/.test(token)) {
      if (month === undefined) {
        const i = MONTHS.findIndex((m) => lowerAscii(token).startsWith(m));
        if (i >= 0) month = i;
      }
    } else if (token.includes(':')) {
      const m = /^(\d+):(\d+):(\d+)$/.exec(token);
      if (time === undefined && m) time = m.slice(1).map(Number);
    } else if (day === undefined && token.length <= 2) {
      if (/^\d+$/.test(token)) day = Number(token);
    } else if (year === undefined && token.length <= 5) {
      if (/^\d+$/.test(token)) year = Number(token);
    }
  }
  if (day === undefined || month === undefined || time === undefined || year === undefined) return null;
  if (year >= 70 && year <= 99) year += 1900;
  else if (year <= 69) year += 2000;
  const [h, mi, sec] = time;
  if (day < 1 || day > 31 || h > 23 || mi > 59 || sec > 59) return null;
  const t = Date.UTC(year, month, day, h, mi, sec);
  return new Date(t).getUTCDate() === day ? t : null; // no 31 February
}

/**
 * One Set-Cookie line without its value: "sid=[value hidden by cctether, 7 characters]; Path=/;
 * HttpOnly". Attributes are checked and re-written; others are only counted. A line whose name
 * looks wrong (spaces, commas, quotes: maybe several headers run together) is hidden whole.
 */
export function redactSetCookieLine(line) {
  const raw = String(line ?? '');
  const parts = raw.split(';');
  const pair = parts.shift().trim();
  const eq = pair.indexOf('=');
  const name = eq < 0 ? '' : pair.slice(0, eq).trim();
  const value = eq < 0 ? pair : pair.slice(eq + 1).trim();
  if (name.length > 256 || /[\s,;"\u0000-\u001f\u007f]/.test(name)) return `[set-cookie hidden by cctether: unclear, ${chars(raw.length)}]`;
  const out = [`${name ? tidy(name, NAME_MAX) : '(nameless)'}=[value hidden by cctether, ${chars(value.length)}]`];
  let other = 0;
  for (const p of parts) {
    const t = p.trim();
    if (!t) continue;
    const a = setCookieAttr(t);
    if (a) out.push(a);
    else other++;
  }
  if (other) out.push(`+${other} other attribute${other === 1 ? '' : 's'}`);
  return ownCopy(out.join('; '));
}

/**
 * A copy of a CDP headers object with secrets removed, safe to keep and show. Multiple values of
 * one header are joined with "\n" (as Chrome does). For a response, Chrome's blockedCookies and
 * exemptedCookies mark the Set-Cookie lines they are about; matching is by the exact line, and
 * only when that line occurs once: otherwise they are listed separately.
 */
export function redactHeaders(headers, { blocked, exempted } = {}) {
  const out = { [REDACTED]: true };
  const notes = new Map(); // raw line → notes
  const note = (line, text) => {
    if (typeof line !== 'string') return;
    if (!notes.has(line)) notes.set(line, []);
    notes.get(line).push(text);
  };
  for (const b of Array.isArray(blocked) ? blocked : []) {
    note(b?.cookieLine, `blocked by Chrome: ${(Array.isArray(b?.blockedReasons) ? b.blockedReasons : []).map((r) => tidy(r, 60)).join(', ')}`);
  }
  for (const x of Array.isArray(exempted) ? exempted : []) note(x?.cookieLine, `allowed by exemption: ${tidy(x?.exemptionReason, 60)}`);
  const entries = Object.entries(headers ?? {});
  const counts = new Map();
  for (const [k, raw] of entries) {
    if (lowerAscii(k) !== 'set-cookie') continue;
    for (const l of String(raw ?? '').split('\n')) counts.set(l, (counts.get(l) ?? 0) + 1);
  }
  const used = new Set();
  for (const [k, raw] of entries) {
    const key = tidy(k, NAME_MAX);
    const name = lowerAscii(k);
    const values = String(raw ?? '').split('\n');
    if (name === 'cookie') out[key] = values.map(redactCookieHeader).join('\n');
    else if (name === 'set-cookie') {
      out[key] = values.filter((l) => l.trim()).map((l) => {
        const n = notes.get(l);
        if (n?.length === 1 && counts.get(l) === 1) {
          used.add(l);
          return `${redactSetCookieLine(l)}  (${n[0]})`;
        }
        return redactSetCookieLine(l);
      }).join('\n');
    } else if (/(^|[-_])authorization$/.test(name)) out[key] = values.map(redactAuthorization).join('\n');
    else if (name === 'sec-websocket-protocol') out[key] = values.map(redactSubprotocols).join('\n');
    else if (secretHeader(name)) out[key] = values.map(hidden).join('\n');
    else out[key] = values.map((l) => tidy(l, HEADER_MAX)).join('\n');
  }
  const rest = [];
  for (const [l, n] of notes) {
    if (!used.has(l)) for (const t of n) rest.push(`${redactSetCookieLine(l)}  (${t})`);
  }
  if (rest.length) out['(set-cookie lines Chrome reported separately)'] = rest.join('\n');
  return out;
}

/** Headers safe to show: already redacted, or redacted now (a safety net for any path that forgot). */
export const safeHeaders = (h) => (h?.[REDACTED] ? h : redactHeaders(h));

// ---- addresses and request bodies -------------------------------------------------------------

/** The same text as a string of its own: a piece cut from a long string keeps all of that in memory. */
export const ownCopy = (t) => JSON.parse(JSON.stringify(t));

const URL_MAX = 8000; // Chrome allows 2 MB, and 500 requests are kept

/** An address as kept: a very long one, and a data: one, which is its whole content, as its start and its length. */
export function shortUrl(url) {
  const [max, start] = /^data:/i.test(url) ? [300, 200] : [URL_MAX + 100, URL_MAX];
  return url.length > max ? ownCopy(`${url.slice(0, start)}… (${url.length} characters)`) : url;
}

/** A NUL, or many control characters: not text. (Some text has a few: SignalR ends its messages with one.) */
const looksBinary = (t) => t.includes('\0') || (t.match(/[\u0001-\u0008\u000e-\u001f\u007f-\u009f]/g)?.length ?? 0) > 1 + t.length / 10;

/**
 * A request body as Chrome gives it (Network.getRequestPostData), made readable: { text, bytes,
 * binary, files }. text is null when the body isn't text. A multipart body keeps its layout, with
 * "[binary, N bytes]" for the parts that are not text (binary: how many), and a remark in the
 * files whose contents Chrome leaves out (files: how many).
 */
export function readableBody(postData, base64Encoded, contentType = '') {
  const raw = base64Encoded ? atob(postData) : postData; // one character per byte if it was base64
  const size = (s) => (base64Encoded ? s.length : new TextEncoder().encode(s).length);
  const asText = (s) => {
    let t = s;
    if (base64Encoded) {
      try { t = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(s, (c) => c.charCodeAt(0))); } catch { return null; }
    }
    return looksBinary(t) ? null : t;
  };
  const out = { text: null, bytes: size(raw), binary: 0, files: 0 };
  const said = /^\s*multipart\/.*\bboundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType);
  const boundary = said ? said[1] ?? said[2] : /^--([^\r\n]{1,70})\r\nContent-Disposition:/i.exec(raw)?.[1];
  if (!boundary) {
    out.text = asText(raw);
    return out;
  }
  out.text = raw.split(`--${boundary}`).map((part) => {
    const at = part.indexOf('\r\n\r\n');
    if (at < 0) return asText(part) ?? `[binary, ${size(part)} bytes]`; // around the parts
    const head = asText(part.slice(0, at + 4)) ?? part.slice(0, at + 4);
    const end = part.endsWith('\r\n') ? part.length - 2 : part.length;
    const content = part.slice(at + 4, end);
    let shown = asText(content);
    if (shown == null) {
      out.binary++;
      shown = `[binary, ${size(content)} bytes]`;
    } else if (!content && /\bfilename\*?="?[^"\s]/i.test(head)) {
      out.files++;
      shown = "[empty here: Chrome doesn't report the contents of files from the disk]";
    }
    return head + shown + part.slice(end);
  }).join(`--${boundary}`);
  return out;
}

// ---- cookie lists ---------------------------------------------------------------------------

/** Identical cookie descriptions are shared between requests (most requests send the same ones). */
const canon = new Map();
function intern(c) {
  const key = `${c.line}\u0000${c.expires}\u0000${c.why}`;
  const hit = canon.get(key);
  if (hit) return hit;
  if (canon.size >= 5000) canon.clear();
  canon.set(key, c);
  return c;
}

/**
 * Chrome's associatedCookies (Network.requestWillBeSentExtraInfo) without values:
 * { sent: [...], notSent: [...], total: { sent, notSent } }, each item { line, expires, why };
 * null when Chrome gave no list (older versions).
 */
export function cookieLists(associated) {
  if (!Array.isArray(associated)) return null;
  const sent = [];
  const notSent = [];
  const total = { sent: 0, notSent: 0 };
  for (const a of associated) {
    const c = a?.cookie;
    if (!c || typeof c !== 'object') continue;
    const reasons = Array.isArray(a.blockedReasons) ? a.blockedReasons.map((r) => tidy(r, 60)) : [];
    const list = reasons.length ? notSent : sent;
    total[reasons.length ? 'notSent' : 'sent']++;
    if (list.length >= COOKIES_KEPT) continue;
    const flags = [];
    if (c.httpOnly) flags.push('HttpOnly');
    if (c.secure) flags.push('Secure');
    const ss = SAME_SITE.get(lowerAscii(c.sameSite ?? ''));
    if (ss) flags.push(`SameSite=${ss}`);
    if (c.partitionKey || c.partitionKeyOpaque) flags.push('Partitioned');
    const name = typeof c.name === 'string' && c.name ? tidy(c.name, NAME_MAX) : '(nameless)';
    const where = `${tidy(c.domain, 253)}${tidy(c.path, 200)}`;
    const line = [name, where, ...(flags.length ? [flags.join(' ')] : [])].join(' · ');
    const expires = c.session || !(Number(c.expires) > 0) ? -1 : Number(c.expires);
    let why = '';
    if (reasons.length) why = `not sent: ${reasons.join(', ')}`;
    else if (a.exemptionReason && a.exemptionReason !== 'None') why = `sent by exemption: ${tidy(a.exemptionReason, 60)}`;
    list.push(intern({ line, expires, why }));
  }
  return { sent, notSent, total };
}

/** "expires 2031-01-01 00:00 UTC (in 4.1 years)", or "session". */
export function fmtExpiry(expires, nowMs = Date.now()) {
  if (!(expires > 0)) return 'session';
  const d = new Date(expires * 1000);
  const p = (n) => String(n).padStart(2, '0');
  const abs = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
  const s = expires - nowMs / 1000;
  if (s <= 0) return `expired ${abs}`;
  const rel = s < 3600 ? `${Math.max(1, Math.round(s / 60))} min`
    : s < 86400 ? `${(s / 3600).toFixed(1)} hours`
      : s < 86400 * 365 ? `${(s / 86400).toFixed(1)} days`
        : `${(s / (86400 * 365)).toFixed(1)} years`;
  return `expires ${abs} (in ${rel})`;
}

// ---- matching ExtraInfo events to hops ------------------------------------------------------

/**
 * Chrome sends Network.requestWillBeSentExtraInfo / responseReceivedExtraInfo separately from
 * the request and response events, in either order (even after loadingFinished), once per hop
 * that really went to the network. Hops that didn't (an internal redirect such as HSTS, the
 * cache, a service worker) say so with hasExtraInfo / redirectHasExtraInfo: false. As in
 * DevTools (ExtraInfoBuilder in front_end/core/sdk/NetworkManager.ts), the k-th ExtraInfo of each
 * kind belongs to the k-th hop that has them, and is applied once that hop is known to have them.
 *
 * The chains live apart from the list of requests shown (which is capped and can be cleared),
 * so a request still running keeps its place; entries that leave the list are let go (forget,
 * clear), only their places stay. When a chain can't be followed for sure (cctether
 * saw a redirect but not the start, or a limit was hit), its infos are dropped rather than risk
 * putting one hop's headers on another: those hops get `extraLost`.
 *
 * The infos passed in must already be redacted.
 */
export class ExtraInfoMatcher {
  constructor({ applyRequest, applyResponse, maxChains = 500, maxHops = 32, maxQueued = 32 }) {
    this.applyRequest = applyRequest;
    this.applyResponse = applyResponse;
    this.maxChains = maxChains;
    this.maxHops = maxHops;
    this.maxQueued = maxQueued;
    /** requestId → { hops: [{ entry, flag: true|false|undefined, req, resp }], req: [], resp: [], ended, broken } */
    this.chains = new Map();
  }

  create(id) {
    const c = { hops: [], req: [], resp: [], ended: false, broken: false };
    this.chains.delete(id);
    this.chains.set(id, c);
    while (this.chains.size > this.maxChains) this.evictOne(c);
    return c;
  }

  /** Over the limit: drop an ended chain, else one with infos but no hops, else the oldest. */
  evictOne(keep) {
    let victim;
    for (const [id, v] of this.chains) if (v !== keep && v.ended) { victim = id; break; }
    if (victim === undefined) for (const [id, v] of this.chains) if (v !== keep && !v.broken && !v.hops.length) { victim = id; break; }
    if (victim === undefined) victim = this.chains.keys().next().value;
    const v = this.chains.get(victim);
    // A running request loses its matching: say so on what it still lists.
    if (!v.ended) for (const h of v.hops) if (h.entry && h.flag !== false && (!h.req || !h.resp)) h.entry.extraLost = true;
    this.chains.delete(victim);
  }

  breakChain(id, c, entry) {
    const b = c ?? this.create(id);
    b.broken = true;
    // Hops Chrome said didn't go to the network keep that reason.
    for (const h of b.hops) if (h.entry && h.flag !== false && (!h.req || !h.resp)) h.entry.extraLost = true;
    b.hops = [];
    b.req = [];
    b.resp = [];
    if (entry) entry.extraLost = true;
  }

  /**
   * A new hop (requestWillBeSent). `redirect`: { hasExtraInfo } when it follows a redirect of
   * the previous hop, else null.
   */
  request(id, entry, redirect) {
    let c = this.chains.get(id);
    if (c?.broken) {
      entry.extraLost = true;
      return;
    }
    if (redirect) {
      const last = c?.hops.at(-1);
      if (!last) return this.breakChain(id, c, entry); // we didn't see where it started
      this.setFlag(last, redirect.hasExtraInfo);
    } else if (c?.hops.length) {
      return this.breakChain(id, c, entry); // a new start for a chain we already have
    }
    c ??= this.create(id);
    if (c.hops.length >= this.maxHops) return this.breakChain(id, c, entry);
    c.hops.push({ entry, url: entry.url, flag: undefined, req: false, resp: false });
    this.sync(id, c);
  }

  /** responseReceived: whether the latest hop went to the network. */
  response(id, hasExtraInfo) {
    const c = this.chains.get(id);
    const last = c?.hops.at(-1);
    if (!last || c.broken) return;
    this.setFlag(last, hasExtraInfo);
    this.sync(id, c);
  }

  /** loadingFinished / loadingFailed: an unanswered last hop counts as "may have" (late infos still fit). */
  ended(id) {
    const c = this.chains.get(id);
    if (!c) return;
    if (c.broken) {
      this.chains.delete(id);
      return;
    }
    c.ended = true;
    const last = c.hops.at(-1);
    if (last && last.flag === undefined) last.flag = true;
    this.sync(id, c);
  }

  addRequestInfo(id, info) {
    this.queue(id, 'req', info);
  }

  addResponseInfo(id, info) {
    this.queue(id, 'resp', info);
  }

  queue(id, kind, info) {
    const c = this.chains.get(id) ?? this.create(id);
    if (c.broken) return;
    if (c[kind].length >= this.maxQueued) return this.breakChain(id, c);
    c[kind].push(info);
    this.sync(id, c);
  }

  /** Stop matching this request (a signed exchange): later infos are dropped. */
  abandon(id) {
    this.breakChain(id, this.chains.get(id));
  }

  /** Stop matching every running request to `url` (a signed exchange prefetch, which comes without a requestId). */
  abandonUrl(url) {
    for (const [id, c] of [...this.chains]) {
      if (!c.ended && !c.broken && c.hops.some((h) => h.url === url)) this.breakChain(id, c);
    }
  }

  /** Whether request `id` is still running (also if given up on): a repeated start of it is ignored. */
  running(id) {
    const c = this.chains.get(id);
    return !!c && !c.ended && (c.broken || c.hops.length > 0);
  }

  /** The entry left the list (the 500 cap): keep only its place in the chain. */
  forget(id, entry) {
    const hop = this.chains.get(id)?.hops.find((h) => h.entry === entry);
    if (hop) hop.entry = null;
  }

  /**
   * The list was cleared. The chains stay, without their entries: the next hops of requests
   * still running must line up, and late infos of ended ones must not start a chain of their own.
   */
  clear() {
    for (const c of this.chains.values()) for (const h of c.hops) h.entry = null;
  }

  setFlag(hop, flag) {
    if (hop.flag !== undefined) return;
    hop.flag = flag !== false; // missing (older Chrome) counts as "may have"
    if (!hop.flag && hop.entry) hop.entry.extraNone = true;
  }

  sync(id, c) {
    let k = 0;
    let open = false;
    for (const hop of c.hops) {
      if (hop.flag === false) continue;
      if (hop.flag === true) {
        if (!hop.req && c.req[k]) {
          hop.req = true;
          if (hop.entry) this.applyRequest(hop.entry, c.req[k]);
          c.req[k] = null;
        }
        if (!hop.resp && c.resp[k]) {
          hop.resp = true;
          if (hop.entry) this.applyResponse(hop.entry, c.resp[k]);
          c.resp[k] = null;
        }
      }
      if (hop.flag !== true || !hop.req || !hop.resp) open = true;
      k++;
    }
    // Everything arrived for a request that ended: nothing more to match.
    if (c.ended && !open) this.chains.delete(id);
  }
}
