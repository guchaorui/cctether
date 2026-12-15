// Hide the user name and password in web addresses before results reach Claude (SPEC §5.2,
// "网址里的账号密码一律不给"). Chrome keeps them in tab addresses, request URLs, console sources,
// stack traces and more once a page is opened as http://user:pass@host/, so this runs over all
// text the extension sends rather than field by field.

export const LOGIN_HIDDEN = '[login hidden by cctether]';
export const CUT_HIDDEN = '[cut off, hidden by cctether]';

// The part right after the start of an address: ":" and one or more slashes or backslashes in
// any mix ("://", "http:///", "http:\\", ":\/\/" in escaped JSON: URL parsers skip extra
// slashes, and backslashes count as slashes in http URLs); "http:", "https:", "ws:", "wss:" or
// "ftp:" with none ("https:user@host" from a page with another scheme); or two or more slashes or
// backslashes starting a token (scheme-relative, as in "Location: //user@host/").
// The part goes up to the first character that can't be in it: visible ASCII except / ? # " < > \,
// and a ":" followed by a slash or backslash (that is where the next address starts).
// Whitespace and non-ASCII end it too: Chrome percent-encodes those in the addresses it reports,
// and stopping there keeps text like "https://a.com，联系alice@b.com" intact.
// The part is taken whole and never scanned again ((?=(…))\2 can't give characters back), so the
// scan stays linear even when starts follow one another ("http:http:http:…"). A start that can
// begin inside a part ("https:" with no slash) ends where the part ends, so nothing is missed.
// Then: followed by "…", the extension cut the text there and the "@" may be gone with the rest,
// so all of it is hidden; else, with an "@" after its first character, what comes before the last
// "@" is the login.
const LOGIN_RE = /((?<![a-z0-9+.-])(?:https?|wss?|ftp):|:[\\/]+|(?:^|(?<=[\s"'(<=,[]))[\\/]{2,})(?=((?:[!$-.0-9;=@-[\]-~]|:(?![\\/]))+))\2/gi;

/** Replace the login in every web address in `text`; leave everything else as it is. */
export function hideUrlLogins(text) {
  if (typeof text !== 'string') return text;
  return text.replace(LOGIN_RE, (m, start, part, offset) => {
    if (text[offset + m.length] === '…') return `${start}${CUT_HIDDEN}`;
    const at = part.lastIndexOf('@');
    return at > 0 ? `${start}${LOGIN_HIDDEN}${part.slice(at)}` : m;
  });
}

/**
 * Hide logins in a text that may have to be cut to `max` characters: cut first (marking the cut
 * with "…", so an address cut there counts as cut off), then hide, then cut again, since the
 * markers make the text longer. Returns { text, cut }.
 */
export function hideAndLimit(text, max) {
  let cut = text.length > max;
  let t = hideUrlLogins(cut ? `${text.slice(0, max)}…` : text);
  if (t.length > max) {
    t = t.slice(0, max);
    cut = true;
  }
  return { text: t, cut };
}
