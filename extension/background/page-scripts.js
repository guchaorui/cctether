// Code that runs inside web pages, in cctether's own isolated world ("cctether", created with
// Page.createIsolatedWorld). It is static code shipped with the extension: its source text is
// sent with Runtime.callFunctionOn. The page's scripts can't see this world's variables, but
// the DOM is shared.
//
// Rules for this file: cctetherPageLib must be self-contained (no references to anything outside
// the function: it is serialised with toString()). Library functions take one plain-object
// argument and return plain JSON values; expected failures are returned as
// { __error: { code, message } } and turned into ToolError by the caller.

export function cctetherPageLib() {
  'use strict';

  // ---- element refs: numbers that stay valid for the life of this document -------------------
  // Elements of same-origin frames get numbers from the same map. Each number remembers the
  // document its element was in: when the frame navigates, or the element is moved to another
  // document, the number is stale (an element of an old document can still be "connected").
  const refs = new Map(); // number -> { el: WeakRef<Element>, doc: WeakRef<Document> }
  const refOf = new WeakMap(); // Element -> number
  let nextRef = 1;

  function ref(el) {
    const n = refOf.get(el);
    if (n && refs.get(n)?.el.deref() === el && refs.get(n).doc.deref() === el.ownerDocument) return n;
    const m = nextRef++;
    refs.set(m, { el: new WeakRef(el), doc: new WeakRef(el.ownerDocument) });
    refOf.set(el, m);
    return m;
  }

  /** The element number n stands for, if it is still where it was (else null). */
  function refEl(n) {
    const e = refs.get(n);
    const el = e?.el.deref();
    if (!el || !el.isConnected || el.ownerDocument !== e.doc.deref() || !docLive(el.ownerDocument)) return null;
    return el;
  }

  /**
   * Expected failure. `list`: lines of page-derived text (candidates), which the caller appends to
   * the message marked as untrusted page content.
   */
  const ERR = (code, message, list) => ({ __error: list ? { code, message, list } : { code, message } });
  const AGAIN = { toString: () => say`Call read_page (mode "interactive") or find again to get fresh numbers.` };
  /** Identifies this document: the library is set up again in every new document. */
  const docToken = `${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}`;

  /**
   * The element a tool means. A selector picks the first visible match (pages often keep hidden
   * copies: mobile menus, templates), else the first match; with { firstMatch: true }, the first
   * match in document order (for reading HTML, and for native selects that custom dropdowns hide).
   * Text (optionally within a selector) picks the one visible element with exactly that text or
   * name, and refuses when there is none or more than one (see byText).
   */
  function resolve(t, opts) {
    const el = findTarget(t, opts);
    if (!el.__error) boxOf(el); // so that what is asked about its size next is answered right
    return el;
  }

  function findTarget(t, { firstMatch = false } = {}) {
    // Numbers start again at 1 in every document: a caller that got a number from an earlier
    // call passes that document's token, so a navigation in between can't redirect it.
    if (t && t.doc != null && t.doc !== docToken) {
      return ERR('stale_ref', say`The page navigated or reloaded in the meantime, so cctether stopped. Check the page and try again.`);
    }
    if (t && t.ref != null) {
      if (retired.has(t.ref)) {
        const was = retired.get(t.ref);
        return ERR('stale_ref', say`What stands ${isRow(was) ? say`in the row of` : say`in`} element ${t.ref} has changed since you got that number (${itWas(was)}), so nothing was done: the page may use the element for another row now. ${AGAIN}`);
      }
      if (!refs.get(t.ref)?.el.deref()) {
        return ERR('stale_ref', say`Element ${t.ref} is not known on the current page (numbers are reset when the page navigates or reloads). ${AGAIN}`);
      }
      const el = refEl(t.ref);
      if (!el) return ERR('stale_ref', say`Element ${t.ref} has been removed from the page (or the frame it was in has navigated). ${AGAIN}`);
      if (t.doc == null && otherRow(told.get(t.ref), el)) {
        // The old number is gone for good, so that the same call once more doesn't get through.
        const was = told.get(t.ref).says;
        retire(t.ref);
        return ERR('stale_ref', say`What stands ${isRow(was) ? say`in the row of` : say`in`} element ${t.ref} has changed since you got that number (${itWas(was)}), so nothing was done: the page may use the element for another row now. If it is still the one you mean, use its new number:`, [candidate(el, 0)]);
      }
      if (t.query?.held != null && otherRow(held.get(t.query.held), el)) {
        return ERR('no_element', say`Nothing was done: the page changed in the meantime, and something else stands in the row of this element now. Look at the page again.`);
      }
      if (t.query?.row != null) { // chosen by its row a moment ago: is it still the one?
        const again = byRow(t.query);
        if (again.__error) return ERR(again.__error.code, say`The page changed in the meantime. ${again.__error.message}`, again.__error.list);
        if (again !== el) return ERR('no_element', say`Nothing was done: the page changed in the meantime, and another element is in that row now. Look at the page again.`);
      }
      return el;
    }
    if (t && t.row != null) return byRow(t);
    if (t && t.text != null) return byText(t.text, t.selector, t.act);
    if (t && t.selector != null) return bySelector(t.selector, firstMatch);
    return ERR('bad_args', say`Pass ref or selector to say which element.`);
  }

  function queryAll(root, selector) {
    try { return root.querySelectorAll(selector); } catch (e) {
      return ERR('bad_args', say`Invalid CSS selector ${given(selector)}: ${e.message}`);
    }
  }

  /**
   * The element a selector means: in the page itself if anything there matches (as always);
   * otherwise in the one same-origin frame where something matches. Matches in several frames:
   * refused, with candidates (two forms side by side may both have #create).
   */
  function bySelector(selector, firstMatch) {
    const pick = (list) => {
      if (!firstMatch) for (const el of list) if (rendered(el)) return el;
      return list[0];
    };
    const top = queryAll(document, selector);
    if (top.__error) return top;
    if (top.length) return pick(top);
    const hits = [];
    for (const d of frameDocs()) {
      const l = queryAll(d, selector);
      if (l.length) hits.push(l);
    }
    if (hits.length === 1) return pick(hits[0]);
    if (hits.length > 1) {
      return ERR('ambiguous', say`Nothing in the page itself matches the selector ${given(selector)}, but elements in ${hits.length} of its frames (iframes) do, so cctether did not pick one. Pass the ref of the right one:`,
        hits.slice(0, 10).map((l) => candidate(pick(l), 0)));
    }
    return ERR('no_element', say`No element matches the selector ${given(selector)}. Check it with find, or use wait_for if it appears later.${blindNote()}`);
  }

  /** The element itself, or for a frame cctether can reach, its document's body. */
  function frameRoot(el) {
    if (isFrameEl(el)) {
      const d = frameDoc(el);
      if (d) return d.body || d.documentElement;
    }
    return el;
  }

  function rootOf(selector) {
    if (!selector) return document.body || document.documentElement;
    const el = resolve({ selector });
    return el.__error ? el : frameRoot(el);
  }

  // ---- careful mode (SPEC §5.2) -----------------------------------------------------------------
  // There the extension hands over only some of the page's words. So that it can tell them from
  // cctether's own, those are marked: say`…` is a sentence of cctether's, and what is put into it is
  // the page's, unless it is a number. The marks are random, so that no page can write them.
  // Without careful mode there are none, and say`…` is just the text.
  let mark = null;
  /** What a row or an element was (rowFacts): is it a row? And as a sentence of its own. */
  const isRow = (says) => /^(?:\uE000[^<]*<)?in the/.test(says);
  const itWas = (says) => says.replace(/^(\uE000[^<]*<)?in the/, '$1it was in the');
  function careful(m) {
    if (m === mark) return;
    const before = mark;
    mark = m;
    // What was noted without marks may have been cut within a word: it isn't told any more.
    const anew = (says) => (before ? says.replaceAll(before, m) : own('what it was is not told in careful mode'));
    for (const t of told.values()) if (t?.says) t.says = anew(t.says);
    for (const [n, says] of retired) retired.set(n, anew(says));
  }
  /**
   * For a quiet call (said.js), fn with cctether's words marked in a page that is not careful. Only for what is done at once:
   * after an await there are no marks, so that others get none, and such words count as the page's. All else is as always.
   */
  let forNow = false;
  function marked(m, fn) {
    const was = mark; // (undefined, if Chrome passes it on like that: careful() must find it as it was)
    mark = m;
    forNow = true;
    try { return fn(); } finally {
      mark = was;
      forNow = false;
    }
  }
  /** fn without those marks: what is kept for later calls has none, and is no other than if an ordinary call had made it. */
  function plainly(fn) {
    if (!forNow) return fn();
    const m = mark;
    mark = null;
    forNow = false;
    try { return fn(); } finally {
      mark = m;
      forNow = true;
    }
  }
  const own = (t) => (mark && t !== '' ? `${mark}<${t}${mark}>` : t);
  function say(strings, ...values) {
    let out = '';
    strings.forEach((t, i) => {
      out += own(t);
      if (i < values.length) out += typeof values[i] === 'number' ? own(String(values[i])) : String(values[i]);
    });
    return out;
  }

  /** A text of the page's in quotes. The quotes are cctether's, so that they stay if the text is left out. */
  const quote = (t) => (mark ? own('"') + JSON.stringify(t).slice(1, -1) + own('"') : JSON.stringify(t));

  /** The same of what Claude has written, which it knows. */
  const given = (t) => own(JSON.stringify(t));

  // ---- small helpers ---------------------------------------------------------------------------
  // (U+FEFF is not drawn, but counts as white space in a RegExp: in careful mode it must not make words of a key.)
  const norm = (s) => (mark && !forNow ? String(s ?? '').replaceAll('\uFEFF', '\u2060') : String(s ?? '')).replace(/\s+/g, ' ').trim();
  function clip(s, n) {
    if (s.length <= n) return s;
    let t = s.slice(0, n - 1);
    // In careful mode only whole words are left: a key cut in two can begin with one. (Scripts without spaces are cut anywhere.)
    // Nor do short ones (of one or two letters) stay at the end: how many of them come in a row is part of the rule (words.js).
    // And no numerals: of three in a row, which are left out, two would be let through.
    if (mark) {
      const nothing = /[^\S\uFEFF]/; // (white space, but see norm)
      if (!nothing.test(s[n - 1])) {
        const run = /[\S\uFEFF]*$/.exec(t)[0];
        const address = /@|:\/\//.test(run + /^[\S\uFEFF]*/.exec(s.slice(n - 1))[0]); // (left out whole)
        t = address ? t.slice(0, t.length - run.length) : t.replace(/(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}])[\S\uFEFF])*$/u, '')
          .replace(/[零〇一二三四五六七八九十百千万亿两幺廿卅壹贰叁肆伍陆柒捌玖拾佰仟貳貮參叄陸兩萬億弌弍弎]+$/, '');
      }
      const parts = t.split(/([^\S\uFEFF]+)/); // words, and what is between them
      // (Signs can stand between short ones, too: "IN—ON". A letter of another script ends such a row.)
      while (parts.length && !/(?:[\p{Script=Latin}\p{N}]{3}|(?!\p{Script=Latin})\p{L})[^\p{L}\p{N}]*$/u.test(parts.at(-1))) parts.pop();
      t = parts.join('');
    }
    return `${t}…`;
  }
  const vw = () => window.innerWidth || document.documentElement.clientWidth;
  const vh = () => window.innerHeight || document.documentElement.clientHeight;

  /**
   * el's box, asked for again if it seems to have no size. In parts of the page that Chrome has not
   * laid out (content-visibility: auto; see notLaidOut) the first answer can be wrong: when the
   * styles in several of them were read, the next question about a size, whatever it is about, lays
   * out one part and forgets that the others still need it. A second question in such a part is
   * answered right.
   */
  function boxOf(el) {
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0 ? r : el.getBoundingClientRect();
  }

  function rendered(el) {
    if (typeof el.checkVisibility === 'function'
        && !el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true })) return false;
    const r = boxOf(el);
    return r.width > 0 || r.height > 0;
  }

  /** Turned off by itself, or by the <fieldset> or option group it is in (aria-disabled is only a claim). */
  const disabled = (el) => el.matches(':disabled');

  // ---- same-origin frames (SPEC §5.2) -----------------------------------------------------------
  // Frames whose document can be reached from here (same origin, srcdoc, about:blank...) are
  // searched and listed like the page itself; the others are described as such, never guessed at.
  // Positions given to Claude and points pressed are always in the top viewport's CSS px.
  const MAX_FRAMES = 20;
  const MAX_DEPTH = 5;
  const INF = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };
  let cache = {}; // for one library call (cleared after each, see the end)

  const isFrameEl = (el) => !!el && el.nodeType === 1 && (el.localName === 'iframe' || el.localName === 'frame');

  /** Is this document a PDF? All there is to see of it is drawn by Chrome's viewer. */
  const pdfDoc = (d) => d?.contentType === 'application/pdf';

  /** Does its address (path .pdf, or data:) or its type say that this <iframe>, <embed> or <object> is a PDF? */
  function namedPdf(el) {
    if (!isFrameEl(el) && /^\s*application\/pdf\s*(;|$)/i.test(el.getAttribute('type') ?? '')) return true;
    if (el.hasAttribute('srcdoc')) return false;
    const raw = el.getAttribute(el.localName === 'object' ? 'data' : 'src');
    if (!raw) return false;
    if (/^\s*data:/i.test(raw)) return /^\s*data:application\/pdf[;,]/i.test(raw);
    try { return /\.pdf$/i.test(new URL(raw, el.ownerDocument.baseURI).pathname); } catch { return false; }
  }
  /** Is d, in el, only what a frame has before anything has loaded in it, and a PDF is to come? (Of another site's, too.) */
  const awaitsPdf = (el, d) => d.URL === 'about:blank' && !d.body?.firstChild && namedPdf(el);

  /** The document shown in a frame element, if cctether can reach it and it isn't a PDF (or about to be one); else null. */
  function frameDoc(fe) {
    try {
      const d = fe.contentDocument;
      return d && d.documentElement && !pdfDoc(d) && !awaitsPdf(fe, d) ? d : null;
    } catch { return null; }
  }

  /**
   * Does this <iframe>, <embed> or <object> show a PDF? 'yes'; 'seems' if only its address or type
   * says so (of another site's, or an <embed>, nothing else can be known); 'later' if that says so,
   * but nothing has loaded yet; or ''.
   */
  function showsPdf(el) {
    const tag = el?.localName;
    if (!isFrameEl(el) && tag !== 'embed' && tag !== 'object') return '';
    let d = null;
    try { d = el.contentDocument; } catch { /* another site's */ }
    if (d) return pdfDoc(d) ? 'yes' : awaitsPdf(el, d) ? 'later' : '';
    // An <object> that couldn't load shows what is inside it instead.
    if (tag === 'object' && el.firstChild) {
      const inside = el.ownerDocument.createRange();
      inside.selectNodeContents(el);
      if (inside.getClientRects().length) return '';
    }
    return namedPdf(el) ? 'seems' : '';
  }

  /** The frame element a document other than the page's is shown in, else null. */
  function hostFrame(d) {
    if (!d || d === document) return null;
    try { return d.defaultView?.frameElement || null; } catch { return null; }
  }

  /** The page's document, or the current document of a frame that is itself still live. */
  function docLive(d) {
    for (let i = 0; d !== document; i++) {
      const fe = hostFrame(d);
      if (!fe || i > MAX_DEPTH || !fe.isConnected || frameDoc(fe) !== d) return false;
      d = fe.ownerDocument;
    }
    return true;
  }

  /** Frame elements, and other elements that show a PDF, inside root (a document, shadow root or element), open shadow roots too. */
  function frameEls(root) {
    const out = [];
    let n = 0;
    const walk = (r) => {
      for (const el of r.querySelectorAll('*')) {
        if (++n > 50000) return;
        const tag = el.localName; // (asked of every element: the cheap question first)
        if (isFrameEl(el) || ((tag === 'embed' || tag === 'object') && showsPdf(el))) out.push(el);
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(root);
    return out;
  }

  /**
   * Rendered frames (at least 4×4 px) in document order, each followed by those inside it:
   * [{ el, doc (null: cctether can't reach it), pdf (see showsPdf; an <embed> or <object> is only
   * here if it is one) }]. At most MAX_FRAMES (those that are not frame elements don't count), MAX_DEPTH deep.
   */
  function frames() {
    if (cache.frames) return cache.frames;
    const out = [];
    let n = 0;
    const walk = (root, depth) => {
      for (const fe of frameEls(root)) {
        if (isFrameEl(fe) && n >= MAX_FRAMES) { cache.capped = true; continue; }
        if (!rendered(fe)) continue;
        const r = fe.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) continue;
        if (isFrameEl(fe)) n++;
        const doc = frameDoc(fe);
        out.push({ el: fe, doc, pdf: doc ? '' : showsPdf(fe) });
        if (doc && depth < MAX_DEPTH) walk(doc, depth + 1);
      }
    };
    walk(document, 1);
    cache.frames = out;
    return out;
  }
  const frameDocs = () => frames().filter((f) => f.doc).map((f) => f.doc);
  const allDocs = () => [document, ...frameDocs()];
  const reachable = (fe) => frames().some((f) => f.el === fe && f.doc);

  /**
   * How many frames cctether can't look into: { blind, pdfs, guess } (those that show a PDF are only
   * in the second; guess: of some of them only the address or the type says so).
   */
  function unseen(within = null) {
    const list = frames().filter((f) => !f.doc && (!within || composedContains(within, f.el)));
    const pdfs = list.filter((f) => f.pdf);
    return { blind: list.length - pdfs.length, pdfs: pdfs.length, guess: pdfs.some((f) => f.pdf !== 'yes') };
  }

  /** ' (N frames … can't be searched)' when the page has frames cctether can't look into. */
  function blindNote() {
    const { blind, pdfs, guess } = unseen();
    return (blind ? say` (${blind === 1 ? say`One frame` : say`${blind} frames`} on the page can't be searched: another site's, or sandboxed.)` : '')
      + (pdfs ? say` (${guess ? say`What seems to be ` : ''}${pdfs > 1 ? say`${pdfs} PDFs` : guess ? say`a PDF` : say`A PDF`} on the page can't be searched: take a screenshot to see ${pdfs === 1 ? say`it` : say`them`}.)` : '');
  }

  /** 'frame "Workload"' (or 'a frame'): how results name a frame. */
  function frameName(fe) {
    const n = clip(norm(fe.title || fe.name || fe.getAttribute('aria-label') || ''), 60);
    return n ? say`frame ${quote(n)}` : own('a frame');
  }
  /** ' in frame "Workload"' for an element in a frame, else ''. */
  const inFrame = (el) => {
    const fe = el && hostFrame(el.ownerDocument);
    return fe ? say` in ${frameName(fe)}` : '';
  };

  /**
   * The address a frame declares, shortened: http(s) as origin and path (query, fragment and
   * credentials dropped: they may hold tokens), other kinds by name only. { text, open: the
   * address to suggest for open_tab, or null }.
   */
  function frameSrc(fe) {
    if (fe.hasAttribute('srcdoc')) return { text: 'inline content (srcdoc)', open: null };
    const raw = (fe.getAttribute(fe.localName === 'object' ? 'data' : 'src') || '').trim();
    if (!raw) return { text: '', open: null };
    let u;
    try { u = new URL(raw, fe.ownerDocument.baseURI); } catch { return { text: 'an invalid address', open: null }; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { text: `a ${u.protocol.slice(0, -1).slice(0, 20)}: address`, open: null };
    const open = clip(u.origin + u.pathname, 150);
    const more = u.search || u.hash ? '?…' : '';
    return { text: (u.origin === location.origin ? clip(u.pathname, 120) : open) + more, open };
  }

  /** 'frame "Workload" → /app/form (1200×800)' */
  function frameLine(fe) {
    const src = mark ? '' : frameSrc(fe).text;
    const b = contentBox(fe);
    return say`${frameName(fe)}${src ? ` → ${src}` : ''} (${Math.round(b.right - b.left)}×${Math.round(b.bottom - b.top)})`;
  }

  /** Does el, or an element it is rendered in within its document, rotate, scale, flip or zoom it? */
  function transformed(el) {
    for (let p = el, i = 0; p && i < 300; p = flatParent(p), i++) {
      const cs = getComputedStyle(p);
      if ((cs.rotate && cs.rotate !== 'none') || (cs.scale && cs.scale !== 'none')) return true;
      if (cs.zoom && cs.zoom !== '1' && cs.zoom !== 'normal') return true;
      const t = cs.transform;
      if (t && t !== 'none') {
        const m = /^matrix\(([^)]*)\)$/.exec(t);
        if (!m) return true; // matrix3d
        const [a, b, c, d] = m[1].split(',').map(Number);
        if (Math.abs(a - 1) > 1e-6 || Math.abs(b) > 1e-6 || Math.abs(c) > 1e-6 || Math.abs(d - 1) > 1e-6) return true;
      }
    }
    return false;
  }

  /** Can positions in document d be turned into page positions (nothing but moves on the way)? */
  function plainDoc(d) {
    if (d === document) return true;
    cache.plain ??= new Map();
    if (!cache.plain.has(d)) {
      let ok = true;
      for (let cur = d, i = 0; cur !== document; i++) {
        const fe = hostFrame(cur);
        if (!fe || i > MAX_DEPTH || transformed(fe)) { ok = false; break; }
        cur = fe.ownerDocument;
      }
      cache.plain.set(d, ok);
    }
    return cache.plain.get(d);
  }

  const transformedError = (el) => ERR('no_element', say`${labelIn(el)} is in a frame that is rotated, scaled or zoomed (CSS), so cctether can't tell where it is on the screen. Use evaluate to work with it.`);

  /** Where a frame element shows its document (its content box), in its own document's px. */
  function contentBox(fe) {
    const r = fe.getBoundingClientRect();
    const cs = getComputedStyle(fe);
    const pl = parseFloat(cs.paddingLeft) || 0;
    const pt = parseFloat(cs.paddingTop) || 0;
    const left = r.left + fe.clientLeft + pl;
    const top = r.top + fe.clientTop + pt;
    const w = fe.clientWidth - pl - (parseFloat(cs.paddingRight) || 0);
    const h = fe.clientHeight - pt - (parseFloat(cs.paddingBottom) || 0);
    return { left, top, right: left + Math.max(0, w), bottom: top + Math.max(0, h) };
  }

  const shift = (r, o) => ({ left: r.left + o.x, top: r.top + o.y, right: r.right + o.x, bottom: r.bottom + o.y, width: r.right - r.left, height: r.bottom - r.top });
  const meet = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
  const viewport = () => ({ left: 0, top: 0, right: vw(), bottom: vh() });

  /** Where document d's viewport is in the page's viewport: { x, y }. */
  function docOffset(d) {
    if (d === document) return { x: 0, y: 0 };
    cache.offsets ??= new Map();
    if (!cache.offsets.has(d)) {
      let x = 0;
      let y = 0;
      for (let cur = d, i = 0; cur !== document && i <= MAX_DEPTH; i++) {
        const fe = hostFrame(cur);
        if (!fe) break;
        const b = contentBox(fe);
        x += b.left;
        y += b.top;
        cur = fe.ownerDocument;
      }
      cache.offsets.set(d, { x, y });
    }
    return cache.offsets.get(d);
  }

  /** el's bounding box in the page's viewport. */
  const topRect = (el) => shift(boxOf(el), docOffset(el.ownerDocument));

  /**
   * The part of the page's viewport where document d can be seen: inside every frame it is in,
   * and inside the scrolling boxes around those frames.
   */
  function docClip(d) {
    let c = viewport();
    for (let cur = d, i = 0; cur !== document && i <= MAX_DEPTH; i++) {
      const fe = hostFrame(cur);
      if (!fe) break;
      const o = docOffset(fe.ownerDocument);
      c = meet(c, shift(contentBox(fe), o));
      c = meet(c, shift(clipBy(scrollers(fe), INF), o));
      cur = fe.ownerDocument;
    }
    return c;
  }

  /** '' if (part of) el is where its document can be seen, else an arrow saying where it is. */
  function where(el) {
    const r = topRect(el);
    const c = el.ownerDocument === document ? viewport() : docClip(el.ownerDocument);
    if (r.bottom <= c.top) return '↑';
    if (r.top >= c.bottom) return '↓';
    if (r.right <= c.left) return '←';
    if (r.left >= c.right) return '→';
    return '';
  }

  function fullyVisible(el) {
    const r = topRect(el);
    const c = el.ownerDocument === document ? viewport() : docClip(el.ownerDocument);
    return r.top >= c.top && r.left >= c.left && r.bottom <= c.bottom && r.right <= c.right;
  }

  /**
   * Scroll el into view (block: 'center' or 'start'). For an element in a frame, the documents
   * around the frame (and the boxes around the frame in them) are put back where they were if el
   * can be seen as well that way: scrollIntoView moves them too, even a page the user can't
   * scroll (on a console shell whose frame was a few px too tall, its header moved up 6 px).
   */
  function scrollIntoViewCentered(el, block = 'center') {
    const outer = []; // [window, x, y, [[box, left, top]...]] for each document around el's frames
    for (let d = el.ownerDocument, i = 0; d !== document && i <= MAX_DEPTH; i++) {
      const fe = hostFrame(d);
      if (!fe) break;
      const w = fe.ownerDocument.defaultView;
      outer.push([w, w.scrollX, w.scrollY, scrollers(fe).map((b) => [b.el, b.el.scrollLeft, b.el.scrollTop])]);
      d = fe.ownerDocument;
    }
    try {
      el.scrollIntoView({ block, inline: block, behavior: 'instant' });
    } catch {
      el.scrollIntoView({ block, inline: block });
    }
    cache.offsets = null; // positions worked out before this are out of date now
    if (!outer.length) return;
    const now = outer.map(([w, , , boxes]) => [w, w.scrollX, w.scrollY, boxes.map(([b]) => [b, b.scrollLeft, b.scrollTop])]);
    const put = (list) => {
      for (const [w, x, y, boxes] of list) {
        for (const [b, left, top] of boxes) { b.scrollLeft = left; b.scrollTop = top; }
        try { w.scrollTo({ left: x, top: y, behavior: 'instant' }); } catch { w.scrollTo(x, y); }
      }
      cache.offsets = null;
    };
    const seen = () => {
      const m = meet(topRect(el), docClip(el.ownerDocument));
      return Math.max(0, m.right - m.left) * Math.max(0, m.bottom - m.top);
    };
    const moved = seen();
    put(outer);
    if (seen() + 1 < moved) put(now); // the frame itself had to move for el to be seen
  }

  /** The node above n: its parent, a shadow root's host, or the frame element a document is in. */
  const upNode = (n) => (n.nodeType === 9 ? hostFrame(n) : n.parentNode || n.host || null);

  /** Is node inside ancestor, counting shadow roots and frames? */
  function composedContains(ancestor, node) {
    for (let n = node, i = 0; n && i < 5000; n = upNode(n), i++) if (n === ancestor) return true;
    return false;
  }

  /** Parent element, stepping out of a shadow root to its host. */
  const parentOf = (el) => el.parentElement || (el.parentNode && el.parentNode.host) || null;
  /** parentOf, also stepping out of a frame's document to the frame element. */
  const parentX = (el) => parentOf(el) || (el === el.ownerDocument.documentElement ? hostFrame(el.ownerDocument) : null);
  const isRootEl = (el) => el === el.ownerDocument.body || el === el.ownerDocument.documentElement;

  /** Element children, including those of an open shadow root. */
  function kidsOf(node) {
    return node.shadowRoot ? [...node.shadowRoot.children, ...node.children] : [...node.children];
  }

  /** In the browser's top layer: over everything, and held by nothing around it. */
  const ON_TOP = ':modal, :popover-open, :fullscreen';

  /** Does an element with style cs hold everything in it, also what is position: fixed? */
  const holdsAll = (cs) => [cs.transform, cs.translate, cs.scale, cs.rotate, cs.perspective, cs.filter, cs.backdropFilter].some((v) => v && v !== 'none')
    || /transform|translate|scale|rotate|perspective|filter/.test(cs.willChange) || /paint|layout|strict|content/.test(cs.contain) || cs.contentVisibility === 'auto';

  /**
   * The boxes that hold el as the page is laid out, innermost first, each with its style: only these can cut
   * it off, or move it when they scroll. Something positioned (a menu, a floating button) gets out of others.
   */
  function* holders(el) {
    let { position } = getComputedStyle(el);
    for (let p = el, i = 0; i < 500 && !p.matches(ON_TOP); i++) {
      p = flatParent(p);
      if (!p || isRootEl(p)) return;
      const cs = getComputedStyle(p);
      if (cs.display === 'contents') continue; // (it has no box)
      if (/fixed|absolute/.test(position) && !(position === 'absolute' && cs.position !== 'static') && !holdsAll(cs)) continue;
      ({ position } = cs);
      yield [p, cs];
    }
  }

  const SCROLLS = /(auto|scroll|overlay|hidden)/;

  /** The boxes around el that scroll it (or clip it and can be scrolled by script) in either direction. */
  function scrollers(el) {
    const out = [];
    for (const [p, cs] of holders(el)) {
      const y = SCROLLS.test(cs.overflowY) && p.scrollHeight > p.clientHeight + 1;
      const x = SCROLLS.test(cs.overflowX) && p.scrollWidth > p.clientWidth + 1;
      if (x || y) out.push({ el: p, x, y });
    }
    return out;
  }

  /**
   * The box in el that its content is seen through, in the viewport of its document. Its own measures don't
   * know how big it is shown: a page zoomed by its styles, or a dashboard scaled to fit the window, is
   * bigger or smaller than it is laid out.
   */
  function innerBox(el) {
    const r = el.getBoundingClientRect();
    const scale = (shown, own) => (own > 0 && Math.abs(shown - own) > 1 ? shown / own : 1); // (own is rounded)
    const [kx, ky] = [scale(r.width, el.offsetWidth), scale(r.height, el.offsetHeight)];
    const left = r.left + el.clientLeft * kx;
    const top = r.top + el.clientTop * ky;
    return { left, top, right: left + el.clientWidth * kx, bottom: top + el.clientHeight * ky };
  }

  /** The part of rect r that the scrolling ancestors leave visible (may be empty). */
  function clipBy(list, r) {
    let { left, top, right, bottom } = r;
    for (const { el, x, y } of list) {
      const b = innerBox(el);
      if (x) { left = Math.max(left, b.left); right = Math.min(right, b.right); }
      if (y) { top = Math.max(top, b.top); bottom = Math.min(bottom, b.bottom); }
    }
    return { left, top, right, bottom };
  }

  const cutOff = (c, r) => c.left > r.left + 1 || c.top > r.top + 1 || c.right < r.right - 1 || c.bottom < r.bottom - 1;

  /**
   * The element on top at a viewport point, inside open shadow roots and inside the frames
   * cctether can reach (only within a frame's content box: on its border it is the frame
   * element). { el, frames: the frame elements entered, outermost first }.
   */
  function deepHit(x, y) {
    let root = document;
    let lx = x;
    let ly = y;
    const entered = [];
    for (;;) {
      let h = root.elementFromPoint(lx, ly);
      while (h && h.shadowRoot) {
        const inner = h.shadowRoot.elementFromPoint(lx, ly);
        if (!inner || inner === h) break;
        h = inner;
      }
      if (!isFrameEl(h) || entered.length >= MAX_DEPTH) return { el: h, frames: entered };
      const d = frameDoc(h);
      if (!d || transformed(h)) return { el: h, frames: entered };
      const b = contentBox(h);
      if (lx < b.left || ly < b.top || lx >= b.right || ly >= b.bottom) return { el: h, frames: entered };
      entered.push(h);
      lx -= b.left;
      ly -= b.top;
      root = d;
    }
  }
  const deepElementFromPoint = (x, y) => deepHit(x, y).el;
  /** The element on top at a viewport point in the page itself (inside shadow roots, not frames). */
  function pageElementFromPoint(x, y) {
    let h = document.elementFromPoint(x, y);
    while (h && h.shadowRoot) {
      const inner = h.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === h) break;
      h = inner;
    }
    return h;
  }

  /** The focused element, inside shadow roots and frames cctether can reach. */
  function deepActive() {
    let a = document.activeElement;
    for (let i = 0; a && i < 50; i++) {
      if (a.shadowRoot && a.shadowRoot.activeElement) { a = a.shadowRoot.activeElement; continue; }
      if (isFrameEl(a)) {
        const d = frameDoc(a);
        if (d && d.activeElement) { a = d.activeElement; continue; }
      }
      break;
    }
    return a;
  }

  function editingHost(el) {
    if (!el || !el.isContentEditable) return null;
    let h = el;
    while (h.parentElement && h.parentElement.isContentEditable) h = h.parentElement;
    return h;
  }

  /** Letters, digits and signs, without spaces (nor what looks like one or like nothing), quotes and < >. */
  const ONE_WORD = /^(?:(?!\p{DI})[\p{L}\p{N}\p{M}!#-&(-;=?-_a-~…])*$/u;
  /** An id or a class, as the page wrote it. What could be read as words of cctether's own is quoted, like all text of a page. */
  function idText(v) {
    const t = clip(norm(v), 30);
    return ONE_WORD.test(t) ? t : JSON.stringify(t);
  }
  /** An element's tag. It is only cctether's word, and the page's own, if HTML has such a tag. */
  function tagName(el) {
    const n = el.localName || '#node';
    return mark && (n.includes('-') || !/^\[object HTML(?!Unknown)/.test(Object.prototype.toString.call(el))) && !/^(svg|#node)$/.test(n) ? n : own(n);
  }
  /** "div#pane.main" */
  const tagOf = (el) => [
    tagName(el),
    ...(el.id && !mark ? [`#${idText(el.id)}`] : []),
    ...[...(mark ? [] : el.classList || [])].slice(0, 2).map((c) => `.${idText(c)}`),
  ].join('');

  /** An element without its text: for big ones, whose text says nothing in particular. */
  function tagDesc(el) {
    const name = norm(el.getAttribute('aria-label') || '');
    return tagOf(el) + (name ? say` ${quote(clip(name, 40))}` : '');
  }

  function shortDesc(el) {
    if (!el) return own('nothing');
    const t = clip(norm(textOf(el) || el.textContent || ''), 40);
    return tagOf(el) + (t ? say` ${quote(t)}` : '');
  }

  // ---- visible text, shadow DOM included (SPEC §5.2) ---------------------------------------------
  // innerText reads an element's own children: not its shadow root, nor what a <slot> shows.
  // Elements with neither inside keep using it. The others are put together from the flat tree
  // (what is rendered: a host's shadow tree, a slot's assigned nodes) by innerText's own rules,
  // handing every part without shadow DOM back to innerText.

  /** The elements of document d whose innerText isn't all they show: around open shadow roots and their slots. */
  function patchwork(d) {
    cache.patchwork ??= new Map();
    let set = cache.patchwork.get(d);
    if (set) return set;
    set = new Set();
    const mark = (n) => { for (; n && !set.has(n); n = n.parentNode || n.host) set.add(n); };
    const scan = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) { mark(el); scan(el.shadowRoot); }
        else if (root !== d && el.localName === 'slot') mark(el);
      }
    };
    scan(d);
    cache.patchwork.set(d, set);
    return set;
  }

  // The most common elements, not asked when there is only text in them: nobody puts off drawing a few words.
  const INLINE = new Set(['a', 'b', 'cite', 'code', 'em', 'i', 'label', 'option', 'small', 'span', 'strong', 'sub', 'sup']);

  /**
   * The elements in and around the parts of el that Chrome has not laid out because they are far
   * off screen (content-visibility: auto): for those innerText gives nothing, though the user only
   * has to scroll to see them. (It also has those that earlier questions found elsewhere.)
   * `out`: these parts and what is in them; `around`: what they are in.
   */
  function notLaidOut(el) {
    const later = cache.later ??= { asked: new Set(), out: new Set(), around: new Set(), has: (n) => later.out.has(n) || later.around.has(n) };
    const { asked, out, around } = later;
    for (let p = el; p; p = flatParent(p)) if (asked.has(p)) return later;
    asked.add(el);
    const laidOut = (k) => k.checkVisibility({ contentVisibilityAuto: true });
    // Everything in a box is left out, or nothing: the first element shown in it answers for all.
    const leavesOut = (box) => {
      if (OWN_RULES.has(box.localName)) return false;
      let shown;
      for (let k = (box.shadowRoot || box).firstElementChild; k; k = k.nextElementSibling) {
        if (laidOut(k)) return false;
        if (k.checkVisibility()) return true;
        if (!(shown ??= box.checkVisibility())) return false;
      }
      return !!box.firstChild && !INLINE.has(box.localName) && getComputedStyle(box).contentVisibility === 'auto' && !box.innerText;
    };
    const add = (part) => {
      for (const k of [part, ...allInside(part)]) out.add(k);
      for (let n = flatParent(part); n && !around.has(n); n = flatParent(n)) around.add(n);
    };
    if (!laidOut(el) && el.checkVisibility()) add(el);
    else for (const box of [el, ...allInside(el)]) if (!out.has(box) && leavesOut(box)) add(box);
    return later;
  }
  /**
   * Is el, or a frame it is in, in such a part? Then it can still move once it has been scrolled in
   * and drawn (see bringIn in tools/page.js).
   */
  function isLate(el) {
    for (let e = el; e; e = hostFrame(e.ownerDocument)) if (notLaidOut(e).out.has(e)) return true;
    return false;
  }
  /** innerText, with what is not laid out yet. */
  const ownText = (el) => (notLaidOut(el).has(el) ? textOf(el) : el.innerText) ?? '';

  /** The nodes rendered as node's children. */
  function flatKids(node) {
    if (node.shadowRoot) return node.shadowRoot.childNodes;
    if (node.localName === 'slot') {
      const given = node.assignedNodes();
      if (given.length) return given;
    }
    if (node.localName === 'details' && !node.open) return [...node.children].filter((k) => k.localName === 'summary').slice(0, 1);
    return node.childNodes;
  }
  /** The element node is rendered in: its slot, its parent, or its shadow root's host. */
  const flatParent = (el) => el.assignedSlot || parentOf(el);
  /** Is node rendered in box, or box itself? (As composedContains(), but what a slot shows is in the box around that slot.) */
  function showsIn(box, node) {
    for (let p = node; p; p = flatParent(p)) if (p === box) return true;
    return false;
  }

  /** t in capitals, as the browser writes them in the language that node is in for it: Greek loses its accents, Turkish i keeps its dot. */
  function capitals(t, node) {
    const own = /^["']?(el|tr|az|lt)\b/i.exec(getComputedStyle(parentOf(node)).webkitLocale ?? '')?.[1];
    return own ? t.toLocaleUpperCase(own) : t.toUpperCase();
  }

  // Their children are not rendered, or not as ordinary ones: innerText knows what to do.
  const OWN_RULES = new Set(['select', 'textarea', 'input', 'img', 'canvas', 'video', 'audio', 'object', 'embed', 'iframe', 'frame', 'meter', 'progress']);

  /** Has el an innerText (SVG has none)? Not by asking for its value: that works out all the text in it. */
  const isHtml = (el) => 'innerText' in el;

  /** Is el in the rendered tree (it may be empty, or have no box of its own: display: contents)? */
  function inRendering(el) {
    for (let p = el; p; p = flatParent(p)) {
      const display = getComputedStyle(p).display;
      if (!display || display === 'none') return false;
      if (display !== 'contents') return p.checkVisibility();
    }
    return false;
  }

  /**
   * Does the user see nothing of el, wherever they scroll: hidden itself, by what is around it, or
   * with its frame? (Not if it is only empty or see-through, or something in it is shown.)
   */
  function isHidden(el) {
    if (el.localName === 'area') return false; // a place on a picture, never drawn itself
    if (!inRendering(el.closest('select') || el)) return true; // options aren't drawn while the dropdown is closed
    for (let d = el.ownerDocument, i = 0; d !== document && i <= MAX_DEPTH; i++) {
      const fe = hostFrame(d);
      if (!fe) break;
      if (!rendered(fe)) return true;
      d = fe.ownerDocument;
    }
    return getComputedStyle(el).visibility !== 'visible' && ![...allInside(el)].some(rendered);
  }

  /** 2 if a <p> begins (or, with atEnd, ends) the block, so that a blank line is due there, else 1. */
  function edge(block, atEnd) {
    const next = atEnd ? 'previousSibling' : 'nextSibling';
    for (let n = block; n;) {
      if (n.localName === 'p') return 2;
      let k = atEnd ? n.lastChild : n.firstChild;
      while (k && !(k.nodeType === 1 ? k.checkVisibility() : k.nodeType === 3 && k.data.trim())) k = k[next];
      if (!k || k.nodeType === 3) return 1;
      n = k;
    }
    return 1;
  }

  /** Does another row follow this one in its table? */
  function rowFollows(row) {
    const shown = (el) => getComputedStyle(el).display;
    for (let p = row, i = 0; p && i < 3; p = flatParent(p), i++) {
      for (let n = p.nextElementSibling; n; n = n.nextElementSibling) {
        if (shown(n) === 'table-row' || (/^table-.*group$/.test(shown(n)) && n.firstElementChild)) return true;
      }
      const up = flatParent(p);
      if (!up || /table$/.test(shown(up))) return false;
    }
    return false;
  }

  /**
   * The text el shows, as innerText gives it ('' for SVG), with what is in open shadow roots or not laid out yet.
   * around (see linksIn): elements to walk through like those with shadow DOM. Then the result is a list: the
   * text in pieces, and each link before and after what is in it.
   */
  function textOf(el, around = null) {
    // Not rendered, an element's innerText is all the text in it, scripts too. That is good for a name
    // taken from something hidden, not for what a page shows that hides its body until it is ready.
    // (In a hidden frame no body is rendered; it is read only when asked for by name.)
    if (el === el.ownerDocument.body && !inRendering(el)) {
      const fe = hostFrame(el.ownerDocument);
      if (!fe || rendered(fe)) return '';
    }
    const shadows = patchwork(el.ownerDocument);
    const later = notLaidOut(el);
    const mixed = (n) => shadows.has(n) || around?.has(n) || (later.has(n) && isHtml(n) && !OWN_RULES.has(n.localName));
    const native = (n) => (n.localName === 'select' && later.has(n) ? [...n.options].map((o) => o.text).join('\n') : n.innerText);
    if (!mixed(el)) return native(el) ?? '';
    cache.texts ??= new Map();
    if (!around && cache.texts.has(el)) return cache.texts.get(el);
    const out = [];
    let last = '\n'; // what a text follows: a collapsible space after white space is dropped
    let breaks = 0; // line breaks due before the next text
    let space = false; // a space due before the next text, unless the line ends first
    const put = (t) => {
      if (!t) return;
      if (breaks && out.length) out.push('\n'.repeat(breaks));
      else if (space) out.push(' ');
      breaks = 0;
      space = false;
      out.push(t);
      last = t[t.length - 1];
    };
    const endLine = () => { space = false; last = '\n'; };
    const line = (n) => { endLine(); if (out.length) breaks = Math.max(breaks, n); };
    const putText = (node, cs, foreign) => {
      if (cs.visibility !== 'visible') return;
      let t = node.data;
      if (foreign && t.trim()) { // SVG: a <title> or <defs> has no box
        const r = node.ownerDocument.createRange();
        r.selectNodeContents(node);
        if (!r.getClientRects().length && !r.getClientRects().length) return; // twice: see boxOf
      }
      const keep = cs.whiteSpaceCollapse;
      if (keep === 'collapse' || keep === 'preserve-breaks') {
        t = keep === 'collapse' ? t.replace(/[ \t\n\r\f]+/g, ' ') : t.replace(/[ \t\r\f]*\n[ \t\r\f]*/g, '\n').replace(/[ \t\r\f]+/g, ' ');
        if (t[0] === ' ' && /[ \t\n]/.test(last)) t = t.slice(1);
      }
      const tail = (keep === 'collapse' || keep === 'preserve-breaks') && t.endsWith(' ');
      if (tail) t = t.slice(0, -1);
      const hide = cs.webkitTextSecurity;
      if (hide && hide !== 'none') t = t.replace(/[^\n]/gu, '•');
      else if (cs.textTransform.includes('uppercase')) t = around ? capitals(t, node) : t.toUpperCase();
      else if (cs.textTransform.includes('lowercase')) t = t.toLowerCase();
      else if (cs.textTransform.includes('capitalize')) t = t.replace(/(^|[^\p{L}\p{N}\p{M}'’])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
      put(t);
      if (tail) { space = true; last = ' '; }
    };
    const kids = (node, cs) => {
      const foreign = !isHtml(node);
      let style = null; // read once for all texts in node: each read takes a while
      for (const k of flatKids(node)) {
        if (k.nodeType === 3) {
          style ??= { visibility: cs.visibility, whiteSpaceCollapse: cs.whiteSpaceCollapse, webkitTextSecurity: cs.webkitTextSecurity, textTransform: cs.textTransform };
          putText(k, style, foreign);
        } else if (k.nodeType === 1) walk(k);
      }
    };
    const walk = (node) => {
      const cs = getComputedStyle(node);
      const display = cs.display;
      // Not rendered (hidden, a <noscript>, inside a canvas...): innerText would give all its text.
      if (display !== 'contents' && !node.checkVisibility()) return;
      if (node.localName === 'br') { endLine(); put('\n'); return; }
      const link = around && isLink(node);
      if (link) out.push(node);
      const own = OWN_RULES.has(node.localName) && !around?.has(node); // (a link in an <object> that shows what is inside it)
      const inline = /^(inline|contents|ruby|table-cell|table-column)/.test(display);
      // Boxes in a line that have lines of their own inside; what comes after one follows a box.
      const box = inline && (own || node.localName === 'svg' || /^(inline-|table-cell)/.test(display));
      // An inline element with elements inside is walked too: on its own, innerText drops the line
      // breaks a block in it makes at its edges.
      const whole = isHtml(node) && (own || (!mixed(node) && (!inline || !node.childElementCount)));
      // innerText breaks no line around a table's head or body. (In shadow DOM this gives a blank line, as before.)
      const group = later.has(node) && /^table-(row|header|footer)-group$/.test(display);
      const gap = node.localName === 'p' ? 2 : group || (inline && node.localName !== 'select') ? 0 : 1;
      const row = display === 'table-row';
      if (gap && !row) line(whole ? edge(node, false) : gap);
      if (box) {
        if (space) { out.push(' '); space = false; }
        last = '\n';
      }
      if (whole) put(native(node));
      else if (cs.contentVisibility !== 'hidden') kids(node, cs);
      if (box) { space = false; last = '\ufffc'; }
      if (row && rowFollows(node)) { endLine(); put('\n'); }
      if (display === 'table-cell') {
        let next = node.nextElementSibling;
        while (next && getComputedStyle(next).display !== 'table-cell') next = next.nextElementSibling;
        if (next) put('\t');
      }
      if (gap && !row) line(whole ? edge(node, true) : gap);
      if (link) out.push(node);
    };
    const cs = getComputedStyle(el);
    if (inRendering(el) && cs.contentVisibility !== 'hidden') kids(el, cs);
    if (around) return out;
    const text = out.join('');
    cache.texts.set(el, text);
    return text;
  }
  /** textOf, or for an element without innerText (SVG) all the text in it. */
  const textIn = (el) => textOf(el) || (el.innerText === undefined ? el.textContent || '' : '');
  const isSvgText = (el) => ['text', 'tspan', 'textPath'].includes(el.localName) && !isHtml(el);
  /**
   * The text an SVG element draws: its pieces joined as they are and, if that makes a difference,
   * with spaces (a label broken into lines). Not a <title>, which has no box, nor what is only
   * defined in it (<defs>), which has no size.
   */
  function drawnText(el) {
    const parts = [];
    const texts = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (texts.nextNode()) if (rendered(texts.currentNode.parentElement)) parts.push(texts.currentNode.data);
    return [...new Set([norm(parts.join('')), norm(parts.join(' '))])].filter(Boolean);
  }
  /** Does el show exactly this (normalised) text, with or without what is in shadow DOM? */
  const shows = (el, text) => shownBy(el).includes(text);
  function shownBy(el) {
    cache.shown ??= new Map();
    if (!cache.shown.has(el)) cache.shown.set(el, [norm(el.innerText || ''), norm(textOf(el))]);
    return cache.shown.get(el);
  }

  // ---- roles and accessible names --------------------------------------------------------------
  const ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'option', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'treeitem']);

  function inputKind(type) {
    switch (type) {
      case 'button': case 'submit': case 'reset': case 'image': return 'button';
      case 'checkbox': return 'checkbox';
      case 'radio': return 'radio';
      case 'range': return 'slider';
      case 'number': return 'spinbutton';
      case 'search': return 'searchbox';
      case 'file': return 'file';
      case 'color': return 'color';
      case 'date': case 'datetime-local': case 'month': case 'time': case 'week': return type;
      default: return 'textbox';
    }
  }

  /** Interactive kind of an element, or null. */
  function kindOf(el) {
    const tag = el.localName;
    const role = (el.getAttribute('role') || '').trim().split(/\s+/)[0].toLowerCase();
    const explicit = ROLES.has(role) ? role : null;
    switch (tag) {
      case 'a': case 'area': return el.hasAttribute('href') ? (explicit || 'link') : explicit;
      case 'button': return explicit || 'button';
      case 'input': {
        if (el.type === 'hidden') return null;
        const kind = inputKind(el.type);
        // One to type in that offers choices: declared (select_option can use it), or a <datalist>.
        const text = kind === 'textbox' || kind === 'searchbox';
        return text && (declaresList(el) || el.list) ? 'combobox' : kind;
      }
      case 'select': return 'select';
      case 'textarea': return 'textbox';
      case 'summary': return 'summary';
      case 'iframe': case 'frame': return 'iframe';
      case 'video': case 'audio': return el.controls ? tag : explicit;
      default: break;
    }
    if (explicit) return explicit;
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return 'textbox';
    if (el.hasAttribute('onclick')) return 'clickable';
    if (el.hasAttribute('tabindex') && el.tabIndex >= 0) return 'focusable';
    return null;
  }

  function textOfIds(el, ids) {
    const root = el.getRootNode();
    return ids.split(/\s+/).map((id) => {
      const n = (root.getElementById ? root.getElementById(id) : null) || el.ownerDocument.getElementById(id);
      return n ? norm(textOf(n) || n.textContent) : '';
    }).filter(Boolean).join(' ');
  }

  function labelText(label, control) {
    let t = textOf(label) || label.textContent || '';
    if (label.contains(control)) {
      const own = textOf(control);
      if (own) t = t.replace(own, '');
    }
    return norm(t);
  }

  /** The name of el; `own`: the text it shows, which names it if nothing before that does; `inside`: also by labelsInside. */
  function accName(el, own = textOf(el), inside = true) {
    const lb = el.getAttribute('aria-labelledby');
    if (lb) { const t = textOfIds(el, lb); if (t) return t; }
    const al = el.getAttribute('aria-label');
    if (al && al.trim()) return norm(al);
    const tag = el.localName;
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      if (tag === 'input' && (el.type === 'button' || el.type === 'submit' || el.type === 'reset')) {
        return norm(el.value || (el.type === 'submit' ? 'Submit' : el.type === 'reset' ? 'Reset' : ''));
      }
      if (tag === 'input' && el.type === 'image') return norm(el.alt || el.value || 'Submit');
      if (el.labels && el.labels.length) {
        const t = [...el.labels].map((l) => labelText(l, el)).filter(Boolean).join(' ');
        if (t) return t;
      }
      const ph = el.getAttribute('placeholder');
      if (ph && ph.trim()) return norm(ph);
      return norm(el.getAttribute('title') || '');
    }
    if (tag === 'img' || tag === 'area') return norm(el.alt || el.title || '');
    if (tag === 'iframe' || tag === 'frame') return norm(el.title || el.name || '');
    if (el.isContentEditable) return norm(el.getAttribute('aria-placeholder') || el.getAttribute('data-placeholder') || '');
    let t = norm(own) || pictureName(el) || norm(el.getAttribute('title'));
    if (!t && inside && iconOnly(el)) t = labelsInside(el);
    return t;
  }

  /** What the picture in a control says: names it, if it shows no text, before its own title does. */
  const pictureName = (el) => norm(el.querySelector('img[alt]')?.alt) || norm(el.querySelector('svg title')?.textContent);

  /** The controls ARIA names by what is in them. Not text boxes, dropdowns, or boxes that only take focus or clicks. */
  const NAMED_BY_CONTENT = new Set(['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'option', 'treeitem', 'summary']);

  /** Such a control, showing no text but with something labelled in it? (Most have none: a quick look first.) */
  const iconOnly = (el) => NAMED_BY_CONTENT.has(kindOf(el))
    && (patchwork(el.ownerDocument).has(el) || !!el.querySelector('[aria-label],[aria-labelledby],[title]')) && !norm(textOf(el));

  /**
   * The labels of what a control shows: <button><svg aria-label="Search">, or the title of a box
   * drawn as an arrow. The label of a control inside it is that control's own, and says nothing
   * about this one.
   */
  function labelsInside(el) {
    const out = [];
    let n = 0;
    const look = (node) => {
      for (const k of flatKids(node)) {
        if (k.nodeType !== 1 || ++n > 300) continue;
        if (k.getAttribute('aria-hidden') === 'true' || kindOf(k)) continue;
        if (getComputedStyle(k).display !== 'contents' && !k.checkVisibility({ visibilityProperty: true })) continue;
        const own = textOfIds(k, k.getAttribute('aria-labelledby') || '') || norm(k.getAttribute('aria-label'));
        if (own) { out.push(own); continue; }
        const had = out.length;
        look(k);
        const title = norm(k.getAttribute('title'));
        if (title && out.length === had) out.push(title);
      }
    };
    look(el);
    return out.join(' ');
  }

  function shortHref(el, hide) {
    const raw = hide(el.getAttribute('href') ?? '');
    if (!el.hasAttribute('href')) return '';
    if (/^\s*javascript:/i.test(raw)) return 'javascript:…';
    let u;
    try { u = new URL(raw, el.baseURI); } catch { return clip(raw, 100); }
    if (u.origin === location.origin) return clip(u.pathname + u.search + u.hash, 100);
    return clip(u.href, 100);
  }

  function selectedLabels(sel) {
    return [...sel.selectedOptions].map((o) => norm(o.label || o.text));
  }

  /** "button "Sign in"" etc. — used in tool results. */
  function label(el) {
    const kind = kindOf(el) ? own(kindOf(el)) : tagName(el);
    const hide = hiding(el);
    const name = clip(hide((isSvgText(el) && drawnText(el)[0]) || accName(el)), 60);
    return name ? say`${kind} ${quote(name)}` : (el.id && !mark ? `${kind}#${idText(hide(el.id))}` : kind);
  }
  /** label(), saying which frame the element is in, if it is in one. */
  const labelIn = (el) => label(el) + inFrame(el);

  // ---- what a control says, line by line (SPEC §5.2) -------------------------------------------
  // "Delete" is not the name of a button "Delete snapshot", whatever elements its words are in. But
  // a button may show a title and, set apart from it, a description or a count: its title names it.

  /**
   * Why nobody sees text in el, in root: 'reader' (for screen readers only: in a box of a pixel, or clipped to
   * nothing), 'shut' (in a box folded up to no height or no width), or ''.
   */
  function unseenIn(el, root) {
    for (let p = el; p && p !== root; p = flatParent(p)) {
      const cs = getComputedStyle(p);
      if (/^(inline|contents)$/.test(cs.display)) continue;
      const r = p.getBoundingClientRect();
      const [thin, flat] = [r.width <= 2, r.height <= 2];
      if ((thin && flat && cs.overflow !== 'visible') || /^rect\((0|1)/.test(cs.clip) || /inset\(\s*(50|100)%/.test(cs.clipPath)) return 'reader';
      if ((thin || flat) && cs.overflow !== 'visible') return 'shut';
    }
    return '';
  }

  const WORDS = /[\p{L}\p{N}]/u;
  /** Only a number: "12", "(3)", "1.2k", "99+", "-20%", "$12.00", "12:31". */
  const isCount = (t) => /^[\s(]*[+\-−–~≈]?\s*[$€£¥₩₹]?\s*\d[\d.,]*((:\d\d)+|\s*[kKmM万亿])?\+?\s*[%$€£¥₩₹]?[\s)]*$/u.test(t);
  /** A word that an icon font draws as a picture ("delete" in Material Icons). (Many lists of fonts for text end in "Segoe UI Symbol".) */
  const isIcon = (t, cs) => /^\s*[a-z\d_]{3,}\s*$/.test(t) && /icon|symbol/i.test(cs.fontFamily.split(',')[0]);

  /**
   * The lines of text that root shows: a line ends where a box or a <br> does, however wide it is
   * drawn: [{ text, full, parts: [{ node, t, r, cs }], all }]. text: only the parts with a word in them (parts);
   * full: signs too ("→" beside the words, "$" in an element of its own); never the names of icons. In
   * `out.unseen`: is there more for screen readers only? null: too much. leave: whose text to leave
   * out; keys: leave out keyboard shortcuts; fields: what is filled in in a text field is a line.
   */
  function linesIn(root, { leave = () => false, keys = false, fields = false, max = 1500 } = {}) {
    const lines = [];
    let line = null;
    let unseen = false;
    let n = 0;
    const walk = (node) => {
      for (const k of flatKids(node)) {
        if (++n > max) return;
        if (k.nodeType === 3) {
          const cs = getComputedStyle(parentOf(k) ?? root);
          if (!k.data.trim()) { if (line && k.data) line.parts.push({ node: k, t: ' ' }); continue; }
          let box = parentOf(k); // (one with display: contents is no box, but what is in it is drawn)
          while (box && box !== root && getComputedStyle(box).display === 'contents') box = flatParent(box);
          if (cs.visibility !== 'visible' || (box && !box.checkVisibility({ opacityProperty: true, checkOpacity: true }))) continue;
          const range = k.ownerDocument.createRange();
          range.selectNodeContents(k);
          const r = [...range.getClientRects()].filter((x) => x.width > 0 && x.height > 0);
          if (!r.length) continue;
          const why = unseenIn(parentOf(k), root);
          if (why) {
            unseen ||= why === 'reader' && WORDS.test(k.data) && !isCount(k.data); // (a count is often said twice)
            continue;
          }
          if (!line) lines.push(line = { parts: [] });
          const up = cs.textTransform;
          line.parts.push({ node: k, t: up.includes('uppercase') ? k.data.toUpperCase() : up.includes('lowercase') ? k.data.toLowerCase() : k.data, r, cs });
        } else if (k.nodeType === 1) {
          if (fields && (isField(k) || k.localName === 'select')) {
            line = null;
            const t = fieldText(k);
            if (t && rendered(k)) lines.push({ parts: [{ node: k, t, r: [k.getBoundingClientRect()], cs: getComputedStyle(k) }] });
          }
          if (SKIP_TAGS.has(k.localName) || !isHtml(k) || OWN_RULES.has(k.localName)) continue;
          if (k.localName === 'br') { line = null; continue; }
          if (keys && isShortcut(k)) continue;
          if (leave(k)) { if (line) line.parts.push({ node: k, t: ' ' }); continue; }
          const { display } = getComputedStyle(k);
          if (display === 'none') continue;
          const inline = /^(inline|contents|ruby)/.test(display);
          if (!inline) line = null;
          walk(k);
          if (!inline) line = null;
        }
      }
    };
    walk(root);
    if (n > max) return null;
    const out = [];
    for (const { parts } of lines) { const l = lineOf(parts.filter((x) => !x.r || !isIcon(x.t, x.cs))); if (l) out.push(l); }
    out.unseen = unseen;
    return out;
  }
  /** The line that these pieces make, or null if there is no word in them. */
  function lineOf(all) {
    const parts = all.filter((x) => x.r && WORDS.test(x.t));
    const joined = (list) => norm(list.map((x) => x.t).join(''));
    return parts.length ? { text: joined(all.filter((x) => !x.r || parts.includes(x))), full: joined(all), parts, all } : null;
  }
  /** A keyboard shortcut beside what it is for: "⌘C", "Ctrl+D", "F2". In a <kbd> any key, but not a word that is none. */
  const MOD = '(?:[⌘⇧⌥⌃]|ctrl|strg|control|alt|altgr|shift|umschalt|maj|cmd|command|meta|win|super|opt|option|fn)';
  const KEY = '(?:.|f\\d{1,2}|del|delete|entf|suppr|esc|escape|enter|return|tab|space|backspace|home|end|pgup|pgdn|page ?up|page ?down|up|down|left|right|ins|insert|plus|minus)';
  const SHORTCUT = new RegExp(`^(?:[⌘⇧⌥⌃][⌘⇧⌥⌃+\\s]*${KEY}|(?:${MOD}\\s*\\+\\s*)+${KEY}|(?:ctrl|strg|cmd)\\s*[a-z\\d/]|f\\d{1,2}|del|esc)$`, 'iu');
  const KEYS_ONLY = new RegExp(`^(?:${MOD}|${KEY})(?:[\\s+]+(?:${MOD}|${KEY}))*$`, 'iu');
  const isShortcut = (el) => {
    const t = el.childElementCount > 6 ? '' : norm(el.textContent);
    return !!t && t.length <= 20 && (SHORTCUT.test(t) || (el.localName === 'kbd' && KEYS_ONLY.test(t)));
  };
  /** What a field for text, a number or a date shows, unless it is for a password; or a list of choices. */
  function fieldText(el) {
    if (el.localName === 'select') return norm(selectedLabels(el).join(', '));
    if (holdsPassword(el)) return ''; // (asked first: it is remembered, also once the page shows the password)
    return /^(checkbox|radio|button|submit|reset|image|file|hidden|range|color)$/.test(el.type) ? '' : norm(el.value);
  }
  /** Does a field or a list of choices show just this (lower case)? Of several choices, one of them. */
  const fieldSays = (el, low) => fieldText(el).toLowerCase() === low || (el.localName === 'select' && selectedLabels(el).some((t) => norm(t).toLowerCase() === low));
  /** Is this text (lower case) all of the line l? */
  const isLine = (l, low) => l.text.toLowerCase() === low || l.full.toLowerCase() === low;

  /**
   * What gets a press on el, as far as can be told: the control around it (or el itself), or the label of
   * one; else the outermost box that looks clickable, by the hand cursor or onclick, but no further than
   * its row or list entry (unless that is a line of a bigger clickable card). null: nothing known, or it is in a text field.
   */
  function pressable(el) {
    let guess = null;
    let past = null; // the row or entry that el is in
    let hand = true; // (a box around one with another cursor says nothing about what is in that one)
    for (let p = el, i = 0; p && i < 5000 && !isRootEl(p); p = flatParent(p), i++) {
      if (p.isContentEditable || /^(input|textarea|select|iframe|frame|video|audio)$/.test(p.localName)) return p === el ? el : null;
      if (isControl(p) || (p.localName === 'label' && labelled(p))) return p;
      hand &&= getComputedStyle(p).cursor === 'pointer';
      if (!past) {
        // A script on a box around many controls mostly only closes a menu.
        if (hand || ((p.hasAttribute('onclick') || (!guess && smallStop(p))) && (p === el || !holdsControl(p)))) guess = p;
        if (p.matches(ROW)) past = p;
      } else if (p.matches(ROW)) break; // (an entry in an entry)
      else if (past.matches('li,[role="listitem"]') && p !== past.parentElement && (hand || (p.hasAttribute('onclick') && !holdsControl(p)))
        && linesIn(p, { leave: (k) => k === past.parentElement })?.length !== 0) return p;
    }
    return guess;
  }
  /** Does it take the focus, and say no more than a button may? (Boxes that scroll take it too.) */
  const smallStop = (box) => kindOf(box) === 'focusable' && !isSection(box) && (linesIn(box, { max: 60 })?.length ?? 9) < 4;
  const holdsControl = (box) => { for (const k of allInside(box)) if (isControl(k)) return true; return false; };

  const beside = (a, b) => Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.3 * Math.min(a.height, b.height);
  /** How far apart two lines are drawn on the same height, in px: Infinity if one is above the other. */
  function gapOf(a, b) {
    let gap = Infinity;
    for (const x of a.parts) for (const y of b.parts) for (const r of x.r) for (const q of y.r) if (beside(r, q)) gap = Math.min(gap, Math.max(q.left - r.right, r.left - q.right));
    return gap;
  }
  /** How a line looks: by the longest piece of it. */
  const looks = (l) => {
    const { cs } = l.parts.reduce((a, b) => (b.t.trim().length > a.t.trim().length ? b : a));
    return { size: parseFloat(cs.fontSize), weight: Number(cs.fontWeight), color: cs.color };
  };

  // Kinds that go somewhere or choose something. All others may do something to what their next words name.
  const HARMLESS = new Set(['link', 'tab', 'option', 'radio', 'checkbox', 'switch', 'treeitem', 'menuitemradio', 'menuitemcheckbox']);
  /** Does a press on c only go somewhere or choose something? (A link to nowhere is a button.) */
  const isHarmless = (c) => c.localName === 'label' || (HARMLESS.has(kindOf(c))
    && !(kindOf(c) === 'link' && (/^\s*(#?\s*$|javascript:)/i.test(hrefIn(c) ?? 'x') || c.matches('[data-method],[data-turbo-method],[data-confirm],[data-turbo-confirm]'))));
  /**
   * Two words or more? Chinese and Japanese have no spaces: four letters; with kana, two words of Han or Katakana
   * and six letters ("削除する" and "キャンセル" are one word).
   */
  function isPhrase(t) {
    if (t.split(' ').filter((w) => WORDS.test(w)).length > 1) return true;
    const letters = (t.match(/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}ー]/gu) ?? []).length;
    if (!/[\p{sc=Hiragana}\p{sc=Katakana}]/u.test(t)) return letters > 3;
    return letters > 5 && (t.match(/\p{sc=Han}+|[\p{sc=Katakana}ー]+/gu) ?? []).length > 1;
  }

  /** The lines of the control c itself, not those of the controls in it: { lines (null: too much), inner: those controls that show words }. */
  function linesOfControl(c) {
    const known = cache.linesOfControl ??= new Map();
    if (!known.has(c)) {
      const inner = [];
      const own = c.matches(ROW); // (an entry with more entries in it)
      const leave = (k) => {
        const other = isControl(k) || (k.localName === 'label' && !!labelled(k));
        if (other && WORDS.test(shownBy(k)[0]) && !isShortcut(k)) inner.push(k);
        return other || (own && k.matches(ROW));
      };
      known.set(c, { lines: linesIn(c, { leave, keys: true }), inner });
    }
    return known.get(c);
  }
  /** The line l in pieces, where there is a gap in it or a sign that separates ("Inbox  12", "Ann · 2 days ago"). */
  function piecesOfLine(l) {
    const out = [];
    let last = null;
    for (const x of l.all) {
      if (!x.r) { out.at(-1)?.push(x); continue; }
      const gap = last && Math.min(...x.r.flatMap((q) => last.r.filter((r) => beside(q, r)).map((r) => q.left - r.right)), Infinity);
      // ("2" may go on with "Page", but "-20%" and "$5" are numbers of their own.)
      if (!last || (parentOf(x.node) !== parentOf(last.node) && ((gap < Infinity && gap >= 0.32 * parseFloat(last.cs.fontSize)) || /^\s*[·•|/]/.test(x.t) || (isCount(x.t) && /[%$€£¥₩₹+\-−–]/.test(x.t))))) out.push([]);
      out.at(-1).push(x);
      last = x;
    }
    return out.map(lineOf).filter(Boolean);
  }

  /**
   * Is this text (lower case) the title of the control c? In what may do something: the first line with a word in it,
   * with nothing beside it, and no other line that looks the same or stronger ("Delete" over "snapshot" is one
   * phrase); and one word is no title: "Delete", over "all snapshots". In what is harmless: its first line (after
   * numbers and initials), its heading or its strongest line, with nothing beside it but a number or what stands
   * well apart. Or is it all that c shows, but for icons, a shortcut, and the controls in it?
   */
  function isTitle(c, low) {
    const harmless = isHarmless(c);
    const { lines: whole, inner } = linesOfControl(c);
    if (!whole || (whole.unseen && !harmless)) return false;
    let lines = whole;
    let i = lines.findIndex((l) => isLine(l, low));
    if (i < 0 && harmless) {
      lines = whole.flatMap(piecesOfLine);
      i = lines.findIndex((l) => isLine(l, low));
    }
    if (i < 0) return false;
    const me = looks(lines[i]);
    // "Delete [all snapshots]": a control in it whose words go on with these.
    if (inner.some((k) => { const l = { parts: [{ r: [...k.getClientRects()] }] }; return !shows(k, lines[i].text) && gapOf(l, lines[i]) < me.size; })) return false;
    if (lines.every((l) => isLine(l, low))) return true;
    const initials = low.split(' ').map((w) => [...w][0]).join('');
    const short = (l) => l.text.length < 4 && isPhrase(low) && initials.startsWith(l.text.toLowerCase()); // ("AB", in a circle, beside "Anna Berg")
    if (!harmless) {
      const plain = getComputedStyle(c).color;
      return isPhrase(low) && lines.slice(0, i).every(short) && lines.every((l) => {
        if (l === lines[i] || short(l)) return true;
        const gap = gapOf(l, lines[i]);
        if (gap < Infinity) return c.matches(ROW) && isCount(l.full) && gap >= me.size; // (an entry with a time or a number at its end)
        const it = looks(l);
        // (Of two that differ only in color, the title has that of the control itself: "Continue as", in grey, over a name is none.)
        return it.size < me.size || (it.size === me.size && (it.weight < me.weight || (it.weight === me.weight && it.color !== me.color && me.color === plain)));
      });
    }
    const minor = (l) => isCount(l.full) || short(l);
    const heads = lines[i].parts.every((x) => closestTo(parentOf(x.node), HEADING, true));
    const stronger = (l) => { const it = looks(l); return it.size < me.size || (it.size === me.size && it.weight < me.weight); };
    if (!heads && !lines.slice(0, i).every(minor) && !lines.every((l) => l === lines[i] || minor(l) || stronger(l))) return false;
    // An entry of a list may be a command ("Delete", beside "Acme project").
    const alone = kindOf(c) === 'option' && !isPhrase(low);
    return lines.every((l) => {
      const gap = l === lines[i] ? Infinity : gapOf(l, lines[i]);
      if (gap === Infinity || minor(l)) return true; // (as a piece of the same line, a number stands apart: piecesOfLine)
      return !alone && (gap >= me.size || /^[·•|/]/.test(l.full));
    });
  }

  /** Do other words in root run on in the line that el's text is in, or stand right beside it (closer than half a letter's height)? */
  function runsOn(el, root = null) {
    const own = shownBy(el)[0];
    let box = root ?? el;
    while (!root && box && !isRootEl(box) && shownBy(box)[0] === own) box = flatParent(box);
    if (!box || isRootEl(box)) return false;
    const known = cache.linesOfBox ??= new Map();
    if (!known.has(box)) {
      const lines = linesIn(box, { leave: isButton });
      known.set(box, lines && { lines, at: new Map(lines.flatMap((l) => l.parts.map((x) => [x.node, l]))) });
    }
    if (!known.get(box)) return !breaksLine(el);
    const { lines, at } = known.get(box);
    const its = new Map(); // a line -> how many of its pieces are el's
    const texts = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (texts.nextNode()) { const l = at.get(texts.currentNode); if (l) its.set(l, (its.get(l) ?? 0) + 1); }
    for (const [l, n] of its) if (n < l.parts.length) return true;
    return [...its.keys()].some((m) => lines.some((l) => !its.has(l) && gapOf(l, m) < looks(m).size / 2));
  }

  const CELL = 'td,th,[role="gridcell"],[role="cell"],[role="rowheader"],[role="columnheader"]';
  /**
   * el shows exactly the text (lower case) looked for. Does that say what a press on it does? null, or
   * the element that says more, of which it is only a part.
   */
  function partOf(el, low) {
    if (el.isContentEditable) return null;
    const c = pressable(el);
    if (isSvgText(el)) return partOfDrawing(el, c, low);
    if (c && !isControl(c) && !WORDS.test(low)) return null; // ("×", in something with a script)
    if (kindOf(el) && !c) return null;
    if (kindOf(el) === 'clickable' && !(c !== el && isControl(c))) return null; // (its own script)
    if (c === el || (c && (!isHtml(c) || shownBy(c).some((t) => t.toLowerCase() === low)))) return null;
    const cell = isHtml(el) ? el.closest(CELL) : null;
    if (cell && (!c || (c !== cell && showsIn(c, cell)))) {
      // Each cell says something of its own. When the row takes the press, its first words name it.
      if (runsOn(el, cell)) return cell;
      const row = c && closestTo(cell, ROW);
      return row && firstCell(row) !== cell ? c : null;
    }
    if (c) return isTitle(c, low) ? null : c;
    return isHtml(el) && runsOn(el) ? linesOf(el) : null;
  }

  /** The first cell of a row that has a word in it: not only a number, a control or an icon. */
  function firstCell(row) {
    const known = cache.firstCell ??= new Map();
    if (!known.has(row)) known.set(row, [...row.querySelectorAll(CELL)].find((x) => WORDS.test(shownBy(x)[0]) && linesOfControl(x).lines?.some((l) => !isCount(l.full))) ?? null);
    return known.get(row);
  }
  /** The same for a text drawn in an SVG: in a bigger text, or a group that takes the press; or in the HTML control c. */
  function partOfDrawing(el, c, low) {
    const is = (texts) => texts.some((t) => t.toLowerCase() === low);
    for (let p = flatParent(el); p && !isHtml(p) && p.localName !== 'svg'; p = flatParent(p)) {
      if ((p.localName === 'text' || p.localName === 'a' || kindOf(p) || p.hasAttribute('onclick')) && !is(drawnText(p))) return p;
    }
    return !c || !isHtml(c) || is(shownBy(c)) || isTitle(c, low) ? null : c;
  }

  // ---- rows (SPEC §5.2) --------------------------------------------------------------------------
  const ROW = 'tr,li,article,[role="row"],[role="listitem"],[role="article"]';
  /** The nearest element around el, as drawn, that matches (self: or el itself). */
  function closestTo(el, sel, self = false) {
    for (let p = self ? el : flatParent(el); p && !isRootEl(p); p = flatParent(p)) if (p.matches(sel)) return p;
    return null;
  }
  /** A button or the like, whose words are not what the row says. (Links may be: a name often is one.) */
  const isButton = (el) => isControl(el) && !['link', 'textbox', 'searchbox', 'combobox', 'select'].includes(kindOf(el));
  /**
   * Does box show a picture that may name something, besides `but`: not an icon, and none of a control that is left out? A
   * thumbnail in a link names what the buttons beside it are for.
   */
  function hasPicture(box, but, leave = () => false) {
    for (const p of [box, ...allInside(box)]) {
      const drawn = /^(img|svg|canvas|picture|video|iframe|frame|audio|embed|object)$/.test(p.localName);
      if (p.localName === 'svg' && !showsIn(but, p) && !p.closest('button,[role="button"]') && drawnText(p).some((t) => WORDS.test(t)) && rendered(p)) return true;
      if (!drawn && ((p.childElementCount && !showsIn(p, but)) || !isHtml(p) || !/url\(/.test(getComputedStyle(p).backgroundImage))) continue;
      const r = p.getBoundingClientRect();
      const icon = r.width <= 40 && r.height <= 40;
      if (r.width < 16 || r.height < 16 || !rendered(p) || showsIn(but, p) || (icon && p.closest('[aria-hidden="true"]'))) continue;
      let q = p;
      while (q !== box && !(isControl(q) && (icon || (leave(q) && accName(q))))) q = flatParent(q) ?? box;
      if (q === box) return true;
    }
    return false;
  }

  /**
   * Is this entry one of a row of actions (or tags): a list in which each has a single control with nothing beside it but
   * a number, all named differently? Of two or more; or of one in a table row, or that the rows beside it have too.
   */
  function isAction(li) {
    const list = li.parentElement;
    if (!list || !li.matches('li,[role="listitem"]')) return false;
    const known = cache.actions ??= new Map();
    if (!known.has(list)) known.set(list, areActions(list));
    return known.get(list);
  }
  function areActions(list) {
    if (list.childElementCount > 30) return false;
    const all = [...list.children].filter((x) => x.matches('li,[role="listitem"]') && rendered(x));
    if (!all.length || all.length > 12 ) return false;
    const outer = all.length < 2 ? closestTo(list, ROW) : null;
    if (all.length < 2 && !outer) return false;
    const names = all.map((x) => {
      const inside = [...allInside(x)].filter((e) => isControl(e) && rendered(e));
      const [c] = inside;
      if (inside.length !== 1 || hasPicture(x, c) || !linesIn(x, { leave: (k) => k === c })?.every((l) => isCount(l.full))) return '';
      if (outer && !outer.matches('tr,[role="row"]') && !isUsual(c, outer)) return '';
      return norm(accName(c)).toLowerCase();
    });
    return names.every(Boolean) && new Set(names).size === names.length;
  }

  /** The table row, list entry or article that el is in (self: or is). A row of actions is no list of its own. */
  function rowAround(el, self = false) {
    let r = closestTo(el, ROW, self);
    for (let i = 0; r && i < 3 && isAction(r); i++) r = closestTo(r, ROW);
    return r && isRecord(r) ? r : null;
  }
  /**
   * A whole page may be in an <article> or a list entry: that is no row. (The headings of what pops up from an entry, open or
   * not, don't count; those in a part of it that is folded up do: it may be about several things.)
   */
  function isRecord(r) {
    if (r.matches('tr,[role="row"]')) return true;
    const known = cache.records ??= new Map();
    if (!known.has(r)) {
      const popsUp = (h) => { const p = h.closest('dialog,[popover],[role="dialog"],[role="alertdialog"],[role="menu"]'); return !!p && p !== r && r.contains(p); };
      known.set(r, r.getElementsByTagName('*').length <= 400 && [...r.querySelectorAll(HEADING)].filter((h) => !popsUp(h)).length < 4);
    }
    return known.get(r);
  }

  const KEYS = ['row-id', 'data-row-key', 'data-row-id', 'data-rowid', 'data-key', 'data-id'];
  const PLACES = ['aria-rowindex', 'row-index', 'data-row-index', 'data-rowindex', 'data-index'];
  /** r, and the other parts of the same row of its grid: columns that stay in place are drawn as rows of their own. */
  function partsOfRow(r) {
    const grid = r.closest('[role="grid"],[role="treegrid"]');
    const key = grid && KEYS.find((k) => r.getAttribute(k));
    if (!key) return [r];
    const known = cache.partsOfRow ??= new Map();
    if (known.has(r)) return known.get(r);
    const grids = cache.grids ??= new Map(); // grid -> key -> its value -> the elements that have it
    if (!grids.has(grid)) grids.set(grid, new Map());
    if (!grids.get(grid).has(key)) {
      const by = new Map();
      for (const x of grid.querySelectorAll(`[${key}]`)) { const v = x.getAttribute(key); if (by.has(v)) by.get(v).push(x); else by.set(v, [x]); }
      grids.get(grid).set(key, by);
    }
    const at = r.getBoundingClientRect();
    known.set(r, [r, ...(grids.get(grid).get(key).get(r.getAttribute(key)) ?? []).filter((x) => {
      if (x === r || !x.matches(ROW) || x.closest('[role="grid"],[role="treegrid"]') !== grid || composedContains(r, x) || composedContains(x, r)) return false;
      const b = x.getBoundingClientRect();
      return Math.abs(b.top - at.top) <= 1.5 && Math.abs(b.height - at.height) <= 1.5
        && [...KEYS, ...PLACES].every((k) => !r.hasAttribute(k) || !x.hasAttribute(k) || r.getAttribute(k) === x.getAttribute(k));
    })]);
    return known.get(r);
  }

  /** The rows before and after r: beside it, or in the boxes beside the one it is alone in (a grid of cards). */
  function rowsBeside(r) {
    const known = cache.beside ??= new Map();
    if (!known.has(r)) {
      const like = r.matches('tr,[role="row"]') ? 'tr,[role="row"]' : ROW;
      const next = (step) => {
        for (let p = r, i = 0; p && i < 4 && !isRootEl(p); p = p.parentElement, i++) {
          const x = p[step];
          if (x) return x.matches(like) ? x : i ? x.querySelector(like) : null;
        }
        return null;
      };
      // (The heads of the columns are no row of data.)
      const isHead = (x) => !!x.closest('thead') || (x.matches('tr,[role="row"]') && !x.querySelector('td,[role="gridcell"],[role="cell"]') && !!x.querySelector('th,[role="columnheader"]'));
      known.set(r, [next('previousElementSibling'), next('nextElementSibling')].filter((x) => x && !isHead(x)));
    }
    return known.get(r);
  }
  /** The names of the buttons and links in x. */
  function namesIn(x) {
    const known = cache.namesIn ??= new Map();
    if (!known.has(x)) known.set(x, new Set([...allInside(x)].filter((k) => isButton(k) || kindOf(k) === 'link').map((k) => accName(k))));
    return known.get(x);
  }
  /**
   * Is k a button or link that a row beside r has too, or without any name? Then its words say nothing about r. (A name that is
   * a button, or the button of an attachment, only this row has.)
   */
  function isUsual(k, r) {
    if (!isButton(k) && kindOf(k) !== 'link') return false;
    const known = cache.usual ??= new Map();
    if (!known.has(k)) { const name = accName(k); known.set(k, !name ? isButton(k) : rowsBeside(r).some((x) => namesIn(x).has(name))); }
    return known.get(k);
  }
  /** All lines that the row r says, but for the buttons and links that the rows beside it have too: [{ full, all, cell }]. */
  function linesOfRow(r) {
    const known = cache.linesOfRow ??= new Map();
    if (known.has(r)) return known.get(r);
    const leave = (k) => isUsual(k, r);
    // (Cells with nothing but text in them are read the quick way.)
    const plain = (c) => !patchwork(c.ownerDocument).has(c) && !c.querySelector('a,button,input,select,textarea,summary,[role],[onclick],[contenteditable]');
    const read = (x) => (x.matches('tr,[role="row"]') ? [...x.children].flatMap((c) => (plain(c) ? ownText(c).split(/[\n\t]/).map((t) => ({ full: norm(t), cell: c })) : linesIn(c, { leave, fields: true }) ?? []))
      : linesIn(x, { leave, fields: true }) ?? []);
    const parts = [...partsOfRow(r)];
    if (parts.length > 1) parts.sort((x, y) => x.getBoundingClientRect().left - y.getBoundingClientRect().left);
    known.set(r, parts.flatMap(read).filter((l) => WORDS.test(l.full)));
    return known.get(r);
  }
  /** What the row that el is in says besides el: its lines (the first of them, up to max letters), or null. */
  function rowSays(el, max = Infinity) {
    const r = rowAround(el);
    if (!r) return null;
    const out = [];
    let n = 0;
    const its = new Set([el, ...(el.labels ?? [])]);
    const own = (node) => { for (let p = node; p && p !== r; p = flatParent(p)) if (its.has(p)) return true; return false; };
    for (const l of linesOfRow(r)) {
      if (n > max) break;
      let t = l.full;
      if (l.cell) {
        if (its.has(l.cell)) continue;
        if (showsIn(l.cell, el)) t = linesIn(l.cell, { leave: (k) => its.has(k) })?.some((x) => x.full === t) ? t : ''; // (a word in it)
      } else {
        const rest = l.all.filter((x) => !own(x.node));
        if (rest.length < l.all.length) t = lineOf(rest)?.full ?? '';
      }
      if (t) { out.push(t); n += t.length; }
    }
    return out.length ? out : null;
  }
  /** ` in the row "disk-1 | ready"`, or ''. */
  function inRow(el) {
    const says = rowSays(el, 200);
    if (!says) return '';
    const parts = partsOfRow(rowAround(el));
    const logins = parts.map(loginsOfRow);
    if (logins.includes(null)) return '';
    const hide = logins.some((l) => l.length) ? hidingParts(logins.flat()) : (t) => t;
    return say`in the row ${quote(clip(parts.reduce((t, r) => hiding(r)(t), hide(says.join(' | '))), 70))}`;
  }
  /** The parts of logins in web addresses that r shows: what is left of a line without a link in it, the service might not know for one. null: can't tell. */
  function loginsOfRow(r) {
    const known = cache.loginsOfRow ??= new Map();
    if (!known.has(r)) known.set(r, look());
    return known.get(r);
    function look() {
      if (!r.textContent.includes('@') && ![r, ...r.querySelectorAll('*')].some((x) => x.shadowRoot)) return [];
      const lines = linesIn(r, { max: 5000 });
      if (!lines) return null;
      const parts = new Set();
      for (const { all } of lines) {
        const logins = loginsIn(all.map((x) => x.t).join(''));
        let at = 0;
        let next = 0; // the first login that isn't over yet
        for (const { t } of all) {
          const end = at + t.length;
          while (next < logins.length && logins[next][1] <= at) next++;
          for (let i = next; i < logins.length && logins[i][0] < end; i++) {
            const part = t.slice(Math.max(0, logins[i][0] - at), Math.max(0, logins[i][1] - at)).trim();
            if (part) parts.add(part);
          }
          at = end;
        }
      }
      return [...parts];
    }
  }

  const inWords = (list) => list.join(' ').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2');
  /** What the page calls a field, in words. */
  const namesOf = (n) => inWords([accName(n), n.placeholder, n.name, n.id]);
  /** Is it a field for how many? */
  const isAmount = (n) => n.type === 'number' || /(?<!\p{L})(qty|quantity)(?!\p{L})|[数數]量/iu.test(`${namesOf(n)} ${inWords([n.getAttribute('class')])}`);

  /**
   * Where the page shows this text (lower case) as all of a line, or as all that a button or a field says:
   * [{ node, nodes, row }] (nodes: all that say it, node is the first). null: that can't be told. roots: look only in these.
   */
  function placesOf(low, targets, roots = allDocs().map((d) => d.body)) {
    const out = [];
    const done = new Set();
    const add = (node, nodes = [node]) => out.push({ node, nodes, row: rowAround(node.nodeType === 1 ? node : parentOf(node), true) });
    // ("Post 1 Edit Delete": links that the rows beside it have too are no words of it either.)
    const usualLink = (k) => { const r = kindOf(k) === 'link' && rowAround(k); return !!r && isUsual(k, r); };
    const leave = (k) => targets.has(k) || isButton(k) || usualLink(k);
    let sure = true;
    const walk = (el) => {
      if (SKIP_TAGS.has(el.localName) || targets.has(el) || el.getAttribute('role') === 'tooltip') return;
      if (OWN_RULES.has(el.localName)) {
        if (rendered(el) && (el.localName === 'select' || isField(el)) && fieldSays(el, low)) add(el);
        return;
      }
      if ((isButton(el) || kindOf(el) === 'link') && squash(el.textContent) === squash(low) && (isButton(el) || usualLink(el)) && shownBy(el)[0].toLowerCase() === low && rendered(el)) { add(el); return; }
      for (const k of flatKids(el)) {
        if (k.nodeType === 1) walk(k);
        else if (k.nodeType === 3) {
          const t = norm(k.data).toLowerCase();
          if (!t || !low.includes(t) || !isShown(k)) continue;
          const block = linesOf(k) ?? el;
          if (done.has(block)) continue;
          done.add(block);
          const lines = linesIn(block, { leave, max: 5000 });
          if (!lines) sure = false;
          else for (const l of lines) if (isLine(l, low)) add(l.parts[0].node, l.parts.map((x) => x.node));
        }
      }
    };
    for (const x of roots) if (x) walk(x);
    // (A block is looked at once for itself and once for each block in it.)
    if (!sure) return null;
    const seen = new Set();
    const all = out.filter((x) => !seen.has(x.node) && seen.add(x.node));
    // (What was typed in a search box to find the row is no second place.)
    const isSearch = ({ row, node: n }) => !row && n.nodeType === 1 && isField(n)
      && (kindOf(n) === 'searchbox' || !!n.closest('search,[role="search"]') || /(?<!\p{L})((search|filter)(e[sd]|s|ing|box|input|field|bar|text|term|query)?|find)(?!\p{L})|搜索|查找|筛选|检索/iu.test(namesOf(n)));
    return all.some((x) => !isSearch(x)) ? all.filter((x) => !isSearch(x)) : all;
  }

  /** Does the row of this place belong to el, and to nothing nearer? null, or why that can't be told. */
  function notOfRow(el, place, low, targets) {
    const row = rowAround(el);
    const own = place.node.nodeType === 1 ? place.node : parentOf(place.node);
    if (showsIn(el, own)) return null; // (its own name)
    const table = row.matches('tr,[role="row"]');
    const cell = closestTo(el, CELL, true);
    const theirCell = closestTo(own, CELL, true);
    // The actions that the rows beside it have too say nothing. Without any, in a table all buttons are taken for such.
    const lone = table && !rowsBeside(row).length;
    const mineToo = new Set([el, ...(el.labels ?? []), ...targets]);
    const leave = (k) => {
      if (mineToo.has(k)) return true;
      const c = k.localName === 'label' ? labelled(k) : k;
      return !!c && c !== own && (isUsual(c, row) || (lone && isButton(c)));
    };
    if ([cell, theirCell].some((c) => (c?.rowSpan ?? 1) !== 1 || Number(c?.getAttribute('aria-rowspan') ?? 1) !== 1)) return say`a cell of it spans several rows`;
    // The first box around el that has something of its own to say must have the text in it.
    let part = el; // what el is in, in that box
    for (let p = flatParent(el); p && !(table && cell ? !showsIn(cell, p) : p === flatParent(row)); part = p, p = flatParent(p)) {
      if (targets.has(p)) continue; // (its own label)
      if (showsIn(p, own)) {
        // Both are in it. If other words are on the height of el, and the text isn't, el is for those.
        const mine = { parts: [{ r: [el.getBoundingClientRect()] }] };
        const range = own.ownerDocument.createRange();
        range.selectNodeContents(place.node);
        if (gapOf({ parts: [{ r: [...range.getClientRects()] }] }, mine) < Infinity) break;
        const near = (linesIn(p, { leave, fields: true }) ?? []).flatMap((l) => l.parts).filter((x) => gapOf({ parts: [x] }, mine) < Infinity);
        if (near.some((x) => { let q = x.node; while (q && flatParent(q) !== p) q = flatParent(q); return q && q !== part && !(q.nodeType === 1 && showsIn(q, own)); })) return say`other words of it stand beside it`;
        break;
      }
      const lines = linesIn(p, { leave, fields: true });
      // (A price or a number beside the button of a card says nothing against it. In a table it may be a day, or a place, unless it is in a field for numbers: how many.)
      const minor = (l) => isCount(l.full) && (l.parts[0].node.nodeType === 1 ? isAmount(l.parts[0].node) : !table);
      if (!lines || !lines.every(minor) || hasPicture(p, el, leave)) return say`what stands nearer to it says something else`;
      if (p === row) break;
    }
    // Is the text really all, or does more stand right beside it?
    const all = partsOfRow(place.row).map((x) => linesIn(x, { leave: (k) => k === el || targets.has(k), fields: true }));
    if (all.includes(null)) return say`the row is too big`;
    const pieces = all.flat().flatMap((l) => l.parts).filter((x) => !theirCell || showsIn(theirCell, x.node.nodeType === 1 ? x.node : parentOf(x.node)));
    const mine = place.node.nodeType === 1 ? pieces.filter((x) => showsIn(place.node, parentOf(x.node)) || x.node === place.node)
      : (linesIn(linesOf(place.node) ?? own, { leave, max: 5000 }) ?? []).find((l) => isLine(l, low) && l.parts.some((x) => x.node === place.node))?.parts;
    if (!mine?.length) return say`the text is no line of it`;
    const nodes = new Set(mine.map((x) => x.node));
    // (A badge, which looks different, may stand closer than the other half of a name.)
    const me = looks({ parts: mine });
    const more = (x) => { const it = looks({ parts: [x] }); return gapOf({ parts: mine }, { parts: [x] }) < me.size * (it.size === me.size && it.weight === me.weight && it.color === me.color ? 1 : 0.5); };
    if (pieces.some((x) => !nodes.has(x.node) && more(x))) return say`more stands right beside the text`;
    if (table && cell && cell !== theirCell && isDataColumn(cell, row)) return say`other rows have text of their own in its column`;
    // A row of a table is named by any of its cells; an entry, a card, or a cell with both in it by its first line
    // or its heading. What is under another heading is that one's.
    const box = !table ? row : cell && cell === theirCell ? cell : null;
    if (!box) return null;
    const heads = [...allInside(box)].filter((h) => h.matches('h1,h2,h3,h4,h5,h6,[role="heading"]') && rendered(h));
    const level = (h) => Number(h.localName[1]) || Number(h.getAttribute('aria-level')) || 2;
    if (heads.length > 1 && level(heads[1]) <= level(heads[0])) return say`there are several headings in it`;
    if (!table && [...box.querySelectorAll(ROW)].some((r) => rendered(r) && !isAction(r))) return say`there are other rows in it`;
    const first = linesIn(box, { leave, fields: true })?.find((l) => !isCount(l.full));
    if (!first?.parts.some((x) => nodes.has(x.node)) && !(heads.length && showsIn(heads[0], own))) return say`the text is neither its first line nor its heading`;
    const follows = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    if (heads.some((h) => !showsIn(h, own) && follows(own, h) && follows(h, el))) return say`another heading stands between them`;
    return null;
  }

  /** Do other rows have words in the column of this cell, besides controls? Then one row holds several things (a timetable). */
  function isDataColumn(cell, row) {
    const all = [...row.parentNode.children];
    const at = all.indexOf(row);
    const wide = (c) => Math.max(1, c.colSpan ?? (Number(c.getAttribute('aria-colspan')) || 1));
    let from = 0; // the columns that the cell is in
    for (const c of row.children) { if (c === cell) break; from += wide(c); }
    const to = from + wide(cell);
    const inColumn = (r) => { let i = 0; return [...r.children].filter((c) => { const at = i; i += wide(c); return at < to && i > from; }); };
    const own = (k) => isControl(k) || (k.localName === 'label' && !!labelled(k));
    return all.slice(Math.max(0, at - 50), at + 51).some((r) => {
      if (r === row || !r.matches(ROW) || r.childElementCount < 2) return false;
      return inColumn(r).some((c) => c.localName !== 'th' && (linesIn(c, { leave: own }) ?? []).some((l) => !isCount(l.full)));
    });
  }
  const noSuchInRow = (want, what) => say`The row with ${want} shows no ${what}. Some show only while the mouse is over the row: hover its text first (hover with text ${want}), then repeat this call.`;

  /** The single element that `text` and/or `selector` mean in the row that has `row` as all of a cell or line. */
  function byRow(o) {
    const low = norm(o.row).toLowerCase();
    if (!low) return ERR('bad_args', say`\`row\` is empty.`);
    const want = given(clip(norm(o.row), 100));
    let all = [];
    if (o.text != null) {
      all = textMatches(o.text, o.selector, null, { act: 'row' });
      if (all.__error) return all;
    } else {
      for (const d of allDocs()) {
        const list = queryAll(d, o.selector);
        if (list.__error) return list;
        for (const el of list) if (rendered(el)) all.push({ el, tier: 0 });
      }
    }
    const what = say`${o.text != null ? say`${given(clip(norm(o.text), 100))}${o.selector != null ? say` in what ${given(o.selector)} finds` : ''}` : say`element matching ${given(o.selector)}`}`;
      const TELL = say`Pass the ref of the right one:`;
    if (all.cut || all.length > 5000) return ERR('ambiguous', say`There is too much on the page to be sure which ${what} is meant. Use a narrower selector.`);
    const ms = all.filter((m) => m.tier <= 1);
    if (!ms.length) {
      const [place, ...more] = placesOf(low, new Set()) ?? [];
      if (place?.row && more.every((p) => p.row === place.row) && !all.some((m) => partsOfRow(place.row).some((x) => showsIn(x, m.el)))) return ERR('no_element', noSuchInRow(want, what));
      const said = o.text != null ? byText(o.text, o.selector, 'click') : null;
      return said?.__error ? said : ERR('no_element', say`No visible element ${o.text != null ? say`has the text ${what}` : say`matches ${given(o.selector)}`}.`);
    }
    // (With a selector alone, what else it finds may well be where the text stands.)
    const targets = new Set(o.text != null ? ms.flatMap((m) => [m.el, ...(m.el.labels ?? [])]) : []);
    const places = placesOf(low, targets);
    const own = new Map(); // a part of a row -> all its parts
    const partsOf = (r) => { if (!own.has(r)) own.set(r, partsOfRow(r)); return own.get(r); };
    if (!places) return ERR('ambiguous', say`Not sure where ${want} stands on the page: a part of it is too big. ${TELL}`, candidates(ms));
    if (!places.length) {
      if (low.includes(' | ')) return ERR('no_element', say`No cell or line says ${want}: \`row\` takes one of them, such as ${quote(clip(norm(o.row).split(' | ')[0], 100))}. Nothing was done.`);
      if (low === norm(o.text ?? '').toLowerCase()) return ERR('no_element', say`Only ${what} itself says ${want}, so nothing was done: \`row\` is for another text in the same row. Leave it out, or pass the ref of the right one:`, candidates(ms));
      const near = ms.filter((m) => rowSays(m.el)?.join(' ').toLowerCase().includes(low));
      return near.length
        ? ERR('no_element', say`${want} is only a part of what a row says, so nothing was done: \`row\` takes all of a cell or line. Pass that, or the ref of the right one:`, candidates(near))
        : ERR('no_element', say`The page shows no line or cell that says exactly ${want}, so nothing was done. (Text of buttons and links beside it counts too.) What says ${what}:`, candidates(ms));
    }
    const rows = [];
    const numberOf = new Map(); // a row, or a part of one -> its number in rows
    for (const { row } of places) {
      if (row && numberOf.has(row)) continue;
      if (rows.length === 50) break;
      if (row) for (const x of partsOf(row)) numberOf.set(x, rows.length);
      rows.push(row);
    }
    const inRows = ms.filter((m) => numberOf.has(rowAround(m.el)));
    if (rows.length > 1) return ERR('ambiguous', say`${want} stands in ${rows.length === 50 ? say`50 or more` : rows.length} places on the page, so cctether did not pick one. ${TELL}`, candidates(inRows.length ? inRows : ms));
    if (!rows[0]) return ERR('no_element', say`${want} is not in a table row, list entry or article: cctether can't tell what belongs to it. ${TELL}`, candidates(ms));
    if (!inRows.length) {
      const deeper = ms.filter((m) => partsOf(rows[0]).some((x) => showsIn(x, m.el)));
      return deeper.length
        ? ERR('no_element', say`In the row with ${want}, ${what} is in an entry of its own, so cctether can't tell whether it belongs to ${want}. ${TELL}`, candidates(deeper))
        : ERR('no_element', noSuchInRow(want, what));
    }
    const pick = preferred(inRows, all.filter((m) => m.part && partsOf(rows[0]).includes(rowAround(m.el))));
    if (pick.length > 1) return ERR('ambiguous', say`The row with ${want} has ${pick.length} of ${what}, so cctether did not pick one. ${TELL}`, candidates(pick));
    const { el } = pick[0];
    const whys = places.map((p) => notOfRow(el, p, low, targets));
    const why = whys.every(Boolean) ? whys.at(-1) : null;
    cache.saidAt = places.filter((p, i) => !whys[i]).map((p) => p.nodes.map((n) => ({ n, was: sayingOf(n) })));
    return why ? ERR('no_element', say`Not sure that it belongs to ${want} (${why}), so nothing was done. If it is the right one, pass its ref:`, candidates(pick)) : el;
  }

  // Pages use the same elements again for other records (long lists that scroll). So when Claude is told the
  // number of an element in a row, what tells that row from the others is remembered, and compared when
  // the number comes back.
  const told = new Map(); // number -> what rowFacts() said then
  // What changes in a row while it stays the same one: amounts, times, sizes ...
  const COUNTS = /[$€£¥]\s?\d[\d.,]*|\d{1,2}(:\d{2})+(\s?[ap]m\b)?|(?<![\p{L}\d.-])\d[\d.,]*\s?((%|°[cf]?|[kmgtp]?i?b(ps|\/s)?|ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|weeks?|months?|y|years?)(?![\p{L}\d-])|秒|分钟?|小时|天|周|个?月|年)/giu;
  // ... and "just now", "a minute ago", "3 comments".
  const AGO = /\b(just now|right now|now|today|yesterday|(an?|a few|several|less than an?) (moment|second|minute|hour|day|week|month|year)s?( ago)?)\b|刚刚|刚才|今天|昨天|前天/giu;
  const HOW_MANY = /^\d[\d.,]*[km]?\+? (\p{Ll}+)$/iu;
  /** The texts in the row r (hidden ones too, so that nothing changes under the mouse), not those in buttons: [{ el, raw, t, at }], at: its column. */
  function piecesIn(r) {
    const all = cache.pieces ??= new Map();
    if (!all.has(r)) {
      const list = [];
      const table = r.matches('tr,[role="row"]');
      const walk = (n, at) => {
        if (list.length > 80 || SKIP_TAGS.has(n.localName) || isButton(n)) return;
        const raw = norm([...flatKids(n)].filter((k) => k.nodeType === 3).map((k) => k.data).join(' '));
        if (raw) list.push({ el: n, raw, t: raw.replace(HOW_MANY, '# $1').replace(COUNTS, '#').replace(AGO, '#'), at: at || `${n.localName}.${n.getAttribute('class') ?? ''}` });
        for (const [i, k] of [...flatKids(n)].entries()) if (k.nodeType === 1) walk(k, at || (table && n === r ? `cell ${i}` : ''));
      };
      walk(r, '');
      all.set(r, list);
    }
    return all.get(r);
  }
  const piecesOf = (r, but) => piecesIn(r).filter((x) => !but || !showsIn(but, x.el));
  /** The key that the page gives the row r, unless that is only its place in the list. */
  function keyOf(r) {
    const k = KEYS.find((x) => r.getAttribute(x));
    if (!k) return null;
    const key = r.getAttribute(k);
    if (!/^\d+$/.test(key)) return `${k}=${key}`;
    const known = cache.childNo ??= new Map(); // a list -> its children, numbered
    if (!known.has(r.parentNode)) known.set(r.parentNode, new Map([...(r.parentNode?.children ?? [])].map((x, i) => [x, i])));
    const at = known.get(r.parentNode).get(r);
    return (Number(key) === at || Number(key) === at + 1 || PLACES.some((x) => r.getAttribute(x) === key)) ? null : `${k}=${key}`;
  }
  /** The list that r is in: { box, rows } (300 at most). Each may be in a box of its own: a list that scrolls, a grid of cards. */
  function listOf(r) {
    const known = cache.lists ??= [new Map(), new Map()]; // rows that are children of the box; rows in its children
    const like = r.matches('tr,[role="row"]') ? 'tr,[role="row"]' : ROW;
    for (let p = r, i = 0; p && i < 4 && !isRootEl(p); p = p.parentElement, i++) {
      const box = p.parentNode;
      const all = known[i ? 1 : 0];
      if (box && !all.has(box)) {
        const rows = [];
        for (const k of box.children) {
          const x = k.matches(ROW) ? k : i ? k.querySelector(like) : null;
          if (x && rows.push(x) >= 300) break;
        }
        all.set(box, rows);
      }
      if (box && all.get(box).length > 1) return { box, rows: all.get(box) };
    }
    return { box: r, rows: [r] };
  }
  /** The rows of that list, looked at together: count (text -> how many rows say it), states (columns in which rows say the same). */
  function othersOf(r) {
    const known = cache.others ??= new Map();
    const { box, rows } = listOf(r);
    if (!known.has(box)) {
      const count = new Map();
      const columns = new Map();
      const states = new Set();
      for (const x of rows) {
        const once = new Set();
        for (const { t, at } of piecesIn(x)) {
          if (once.has(t)) continue;
          once.add(t);
          count.set(t, (count.get(t) ?? 0) + 1);
          if (!columns.has(at)) columns.set(at, new Set());
          if (columns.get(at).has(t) && /\p{L}/u.test(t)) states.add(at);
          columns.get(at).add(t);
        }
      }
      known.set(box, { count, states });
    }
    return known.get(box);
  }
  /**
   * What tells the row that el is in from the others: { key, names, says, own }. names: texts that no other row says, but not in a
   * column in which others say the same (a state); own: what el itself is, if there is nothing else.
   */
  const rowFacts = (el) => plainly(() => factsOf(el));
  function factsOf(el) {
    const r = ownRow(el);
    if (!r) return null;
    const but = r === el ? null : el;
    const key = keyOf(r);
    const { count, states } = othersOf(r);
    // (What looks like a state comes last: it changes, and the first name counts most.)
    const isState = (x) => { for (let n = x.el; n && n !== r; n = parentX(n)) if (/(?<!\p{L})(status|state|badge|chip|progress(bar)?)(?!\p{L})/iu.test(`${n.getAttribute?.('class') ?? ''} ${n.getAttribute?.('role') ?? ''}`.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2'))) return true; return false; };
    const pieces = piecesOf(r, but).map((x) => ({ x, last: isState(x) })).sort((a, b) => a.last - b.last).map(({ x }) => x);
    const mine = pieces.filter((x) => (count.get(x.t) ?? 0) < 2);
    const lettered = mine.filter((x) => /\p{L}/u.test(x.t));
    let names = lettered.filter((x) => !states.has(x.at)).map((x) => x.t);
    if (!names.length) names = lettered.map((x) => x.t);
    // A number of its own (#1234, a date) or an amount ($20) may be all that a row has.
    if (!names.length) names = mine.filter((x) => /[#№]\s?\d|\d{4}|\d[-/.]\d/.test(x.t)).map((x) => x.t);
    if (!names.length && !pieces.some((x) => /\p{L}/u.test(x.t))) names = pieces.filter((x) => /[$€£¥]\s?\d|^\d+ ?[kmgtp]i?b$/i.test(x.raw)).map((x) => x.raw);
    // (A card or an entry on its own is the only one there is: a page section with tabs, a list with one entry.)
    if (!rowsBeside(r).length && !r.matches('tr,[role="row"]')) names = [];
    return { key, names, says: inRow(el) || say`it was ${labelIn(el)}`, own: key || names.length ? null : ownFacts(el) };
  }
  /** The row that el is in, or that it is itself, or its entry in a list of links. */
  function ownRow(el) {
    const r = rowAround(el) ?? closestTo(el, ROW, true);
    return r && isRecord(r) ? r : null;
  }
  /** What an entry that is a link or an option itself is about: its name without a number after it, and where it leads. */
  const ownFacts = (el) => plainly(() => (['link', 'option', 'treeitem'].includes(kindOf(el)) ? { name: accName(el).replace(/\s+\(?\d[\d.,]*\+?\)?$/, ''), href: hrefOf(el) } : null));
  /** The number of el, to be told to Claude. */
  function tell(el) {
    // Someone may still have the number from when this was another row: it doesn't get to mean this one.
    const had = refOf.get(el);
    const was = told.get(had);
    if (had && otherRow(was, el)) retire(had);
    const n = ref(el);
    const now = rowFacts(el);
    if (n === had && now && isKnown(was)) { // still the same: what told it from others then still does, also if the others are gone by now
      const r = ownRow(el);
      const there = new Set(piecesOf(r, r === el ? null : el).flatMap((x) => [x.t, x.raw]));
      now.names = [...new Set([...was.names.filter((t) => there.has(t)), ...now.names])];
      now.key ??= was.key;
      if (was.own) now.own = was.own; // (the first one: its address and its name may change one after the other)
    }
    told.set(n, now);
    return n;
  }
  /** Do these facts (rowFacts) tell a row from others at all? */
  const isKnown = (facts) => !!facts && !!(facts.key || facts.names.length || facts.own);
  const retired = new Map(); // number -> what it was
  function retire(n) {
    const el = refs.get(n)?.el.deref();
    if (el) refOf.delete(el);
    retired.set(n, told.get(n)?.says ?? plainly(() => say`in its row`));
    if (retired.size > 2000) retired.delete(retired.keys().next().value);
    refs.delete(n);
    told.delete(n);
  }
  // An element clicked by its number is held to its row until the press: number of the call -> its facts. (They stay in the page.)
  const held = new Map();
  function hold(n) {
    const facts = told.get(n);
    if (!isKnown(facts)) return null;
    const no = (held.size ? Math.max(...held.keys()) : 0) + 1;
    held.set(no, facts);
    if (held.size > 20) held.delete(Math.min(...held.keys()));
    return no;
  }
  /** Is el in the row of another record now, as far as can be told, than when this (from rowFacts) was so? */
  function otherRow(was, el) {
    if (!isKnown(was)) return false;
    const r = ownRow(el);
    if (!r) return true;
    const key = keyOf(r);
    if (was.key && key) return was.key !== key;
    if (was.own) {
      const now = ownFacts(el);
      if (now && now.name !== was.own.name && (now.href !== was.own.href || kindOf(el) !== 'link')) return true;
      if (!was.names.length) return false;
    }
    const mine = piecesOf(r, r === el ? null : el);
    const now = new Set(mine.flatMap((x) => [x.t, x.raw]));
    const lost = was.names.filter((t) => !now.has(t));
    // Its first name is gone, or most of them, or one of them is in another row now.
    return lost.includes(was.names[0]) || lost.length * 2 > was.names.length || lost.some((t) => othersOf(r).count.has(t));
  }

  // ---- finding elements by their text --------------------------------------------------------
  /** The best (lowest) of several tiers, or -1 if none matched. */
  function bestTier(tiers) {
    const ok = tiers.filter((t) => t >= 0);
    return ok.length ? Math.min(...ok) : -1;
  }

  /** How well `hay` matches: 0 exactly, 1 exactly but for case, 2 contains it, -1 not at all. */
  function tierOf(hay, needle, low) {
    if (!hay) return -1;
    if (hay === needle) return 0;
    const h = hay.toLowerCase();
    if (h === low) return 1;
    return h.includes(low) ? 2 : -1;
  }

  /** Names an interactive element carries in attributes rather than in its text. */
  function attrNames(el) {
    const out = [];
    const lb = el.getAttribute('aria-labelledby');
    if (lb) out.push(textOfIds(el, lb));
    const al = el.getAttribute('aria-label');
    if (al) out.push(norm(al));
    if (el.localName === 'input') {
      if (el.type === 'button' || el.type === 'submit' || el.type === 'reset') out.push(norm(el.value));
      if (el.type === 'image') out.push(norm(el.alt || ''));
    }
    const ph = el.getAttribute('placeholder');
    if (ph) out.push(norm(ph));
    // Icon-only controls: the name comes from an image's alt, an SVG title, a title, or a label inside.
    if (!norm(el.textContent) || iconOnly(el) || (isControl(el) && el.querySelector('svg title') && !norm(textOf(el)))) out.push(accName(el, ''));
    return out.filter(Boolean);
  }

  /** Is the text (lower case) in el itself in one piece, not in or across the elements in it? */
  function holdsText(el, low) {
    let piece = '';
    for (const n of [...el.childNodes, null]) {
      if (n?.nodeType === 3) piece += n.data;
      else if (!n || n.nodeType === 1) {
        if (norm(piece).toLowerCase().includes(low)) return true;
        piece = '';
      }
    }
    return false;
  }

  const squash = (s) => String(s).replace(/\s+/g, '').toLowerCase();
  const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'head']);

  /**
   * Visible elements whose text or name matches `text`, best first: [{ el, tier, viaSlot, weak, title, part }]
   * (see tierOf; viaSlot: a control inside a component that matches by the text a slot shows; weak:
   * only a label in a picture says it; title: it is the title of a control that says more; part: { of,
   * tier }: it has the text, but is only a part of what `of` says, a phrase or a control, so its tier is 2).
   * Without a selector: the innermost elements whose visible text holds it, each replaced by the
   * nearest link/button/option around it that has the same text; and interactive elements whose
   * name (aria-label, alt, placeholder...) matches. Goes through the flat tree, so open shadow
   * roots are searched too, and a control inside a component whose text comes through a slot is
   * found (only by its whole text). SVG: the texts drawn in it. With a selector: of the visible
   * elements matching it, those whose text or name matches. But with act ('click', 'row', 'hover', 'find'):
   * a control it finds counts by its own text or name, and in all others the text is looked for as in
   * the page (around: it only contains it; far: it is in one of several places the selector finds).
   * With act 'click' or 'row', a text that is only a part of what a control says is no match (part).
   */
  function textMatches(text, selector, docs = null, { act = null } = {}) {
    const LOOKED_AT = 5000; // elements that a selector finds, at most
    const needle = norm(text);
    if (!needle) return ERR('bad_args', say`\`text\` is empty.`);
    const picks = act === 'click' || act === 'row'; // a part of what a control says doesn't name it
    const low = needle.toLowerCase();
    const found = new Map(); // Element -> best tier, in the order found
    const viaSlot = new Set();
    const titles = new Set();
    const unsure = new Set(); // not looked at closely
    const parts = new Map(); // Element -> { of, tier }
    const scopes = []; // what the selector finds to look in
    const around = new Set(); // those of them that contain the text
    const far = new Set(); // what is in one of several of them
    const hits = new Set(); // all that the selector finds
    let exact = 0;
    let fresh = []; // what has been found since the last scope
    const add = (el, tier) => {
      if (tier < 0 || isRootEl(el)) return;
      const had = found.get(el);
      if (had === undefined || tier < had) found.set(el, tier);
      if (had === undefined) fresh.push(el);
    };
    // el shows exactly the text. If that is only a part of what it stands in, it doesn't name it.
    const addExact = (el, tier) => {
      // (Of so many that say the same, none is picked by its text anyway.)
      const looked = act === 'row' || (/^(click|find)$/.test(act) && ++exact <= 300);
      const of = looked ? partOf(el, low) : null;
      if (act === 'click' && !looked) unsure.add(el);
      if (of) parts.set(el, { of, tier });
      else if (picks && !kindOf(el) && (pressable(el) ?? el) !== el) titles.add(el);
      const t = of && picks ? 2 : tier;
      add(el, t);
      return t;
    };
    // By a name that isn't written: a picture in a control may be only a part of it too.
    const addName = (el, tier) => (tier >= 0 && tier < 2 && !isControl(el) ? addExact(el, tier) : add(el, tier));
    // <button>Title<div>Description</div></button>: the title is no element of its own.
    const addTitle = (el) => {
      if (!picks || !isHtml(el) || !rendered(el) || pressable(el) !== el || el.isContentEditable || !isTitle(el, low)) return -1;
      const tier = linesOfControl(el).lines.flatMap((l) => [l, ...piecesOfLine(l)]).some((l) => l.text === needle || l.full === needle) ? 0 : 1;
      titles.add(el);
      add(el, tier);
      return tier;
    };
    let n = 0;
    if (selector != null) {
      for (const d of docs || allDocs()) {
        const list = queryAll(d, selector);
        if (list.__error) return list;
        for (const el of list) {
          if (++n > LOOKED_AT) break;
          if (!rendered(el)) continue;
          hits.add(el);
          const names = () => bestTier([accName(el), accName(el, el.innerText || ''), ...attrNames(el)].map((x) => tierOf(x, needle, low)));
          const whole = bestTier([el.innerText || '', textOf(el)].map((x) => tierOf(norm(x), needle, low)));
          // A control counts by its own text or name. Anything else is where to look for it, as in the page:
          // "Delete" in a dialog that is itself labelled "Delete" is the button.
          const own = !isHtml(el) || isFrameEl(el) || OWN_RULES.has(el.localName) || controlBy(el);
          if (!act || own) {
            add(el, whole);
            addName(el, names());
            if (!isHtml(el)) addName(el, bestTier(drawnText(el).map((x) => tierOf(x, needle, low))));
            else if (!(found.get(el) < 2)) addTitle(el);
          }
          if (!act || !isHtml(el) || OWN_RULES.has(el.localName) || (own && ![...allInside(el)].some(isControl))) continue;
          if (!scopes.length || !composedContains(scopes.at(-1).el, el)) scopes.push({ el, whole });
          if (!own && whole === 2) around.add(el);
          else if (!own && whole < 0 && !isSection(el) && ![...allInside(el)].some(kindOf)) addName(el, names());
        }
      }
    }
    if (selector == null || scopes.length) {
      // Cheap necessary condition first: rendered text is a rearrangement of the text content
      // (line breaks for <br> and blocks, CSS case changes), so compare without spaces and case.
      const sq = squash(needle);
      const boxTexts = new Map(); // what the box around an SVG picture shows; for all the texts in it
      // Returns whether el or something inside it was added: 2 if by exactly that text or name, 1
      // if by one containing it, else 0.
      const walk = (el) => {
        if (SKIP_TAGS.has(el.localName)) return 0;
        let inner = 0;
        for (const k of flatKids(el)) if (k.nodeType === 1) inner = Math.max(inner, walk(k));
        let hit = 0;
        const got = (t) => { hit = Math.max(hit, t < 2 ? 2 : 1); };
        const kind = kindOf(el);
        if (kind && !(picks && kind === 'focusable' && isSection(el) && !oneControl(el))) {
          const t = bestTier(attrNames(el).map((x) => tierOf(x, needle, low)));
          if (t >= 0 && rendered(el)) got(t < 2 && kind === 'focusable' ? addExact(el, t) : (add(el, t), t));
        }
        // Around shadow DOM, a part that only contains the text (an icon named "Save draft") does
        // not keep the component from being found by exactly its text.
        const mixed = patchwork(el.ownerDocument).has(el);
        // Only the innermost holder of the text. In big containers only what is right in them
        // counts (a log, a text file): text spread over a whole section names nothing in
        // particular (and reading it all is slow).
        if (!inner || (mixed && inner < 2)) {
          const tc = el.textContent || '';
          if (!isHtml(el)) {
            if (isSvgText(el) && squash(tc).includes(sq) && rendered(el)) {
              let box = el;
              while (box && !isHtml(box)) box = flatParent(box);
              if (box && !isRootEl(box) && !boxTexts.has(box)) boxTexts.set(box, norm(textOf(box)));
              for (const own of drawnText(el)) {
                const t = tierOf(own, needle, low);
                // A box that shows nothing else is found by its own text.
                if (t >= 0 && boxTexts.get(box) !== own) got(t < 2 ? addExact(el, t) : (add(el, t), t));
              }
            }
          } else if ((tc.length <= 3000 ? squash(tc).includes(sq) : holdsText(el, low)) && rendered(el)) {
            const own = norm(ownText(el));
            const t = tierOf(own, needle, low);
            if (t >= 0 && !(inner && t === 2)) {
              const up = lift(el, own);
              if (up.getRootNode() !== el.getRootNode()) viaSlot.add(up);
              if (t < 2 && (kindOf(up) ? !isControl(up) : up === el)) got(addExact(up, t));
              else {
                add(up, t);
                got(t);
              }
            }
          }
        }
        if (inner < 2 && hit < 2 && (inner || hit)) {
          const t = addTitle(el);
          if (t >= 0) got(t);
        }
        // <x-button>Save</x-button> with <button><slot></slot></button> in its shadow root.
        if (kind && mixed && inner < 2 && hit < 2) {
          const own = textOf(el);
          const t = own.length <= 3000 ? tierOf(norm(own), needle, low) : -1;
          if ((t === 0 || t === 1) && rendered(el)) { add(el, t); viaSlot.add(el); got(t); }
        }
        return Math.max(inner, hit);
      };
      // The page first, then the frames cctether can reach.
      for (const d of docs || allDocs()) {
        const top = d.body || d.documentElement;
        if (top && selector == null) walk(top);
      }
      for (const { el, whole } of scopes) {
        fresh = [];
        const hit = walk(el);
        if (hit < 2 && whole >= 0 && whole < 2) addExact(el, whole);
        // Three rows, and only one shows a "Delete": that doesn't say that this row is meant. But one
        // that says nothing else is what the selector and the text describe.
        else if (scopes.length > 1 && !(whole >= 0 && whole < 2)) {
          for (const k of fresh) {
            if (k === el || !composedContains(el, k)) continue;
            // (Unless the selector finds it itself too, or a box around it that says no more: "li", for an entry in an entry.)
            let own = k;
            while (own !== el && !hits.has(own)) own = flatParent(own) ?? el;
            if (own === el || !shownBy(own).some((x) => x.toLowerCase() === low)) far.add(k);
          }
        }
      }
      for (const el of around) if (!found.has(el)) found.set(el, 2);
    }
    // The weak ones last, labels in a picture and icon buttons named by such a label: what else says
    // the same is more likely what was meant, also when only they have the same upper and lower case.
    const ownName = (el) => textOfIds(el, el.getAttribute('aria-labelledby') || '') || norm(el.getAttribute('aria-label'))
      || (!pictureName(el) && norm(el.getAttribute('title')));
    const byLabelInside = (el) => iconOnly(el) && !ownName(el) && (!!norm(el.textContent) || !accName(el, '', false));
    const out = [...found].map(([el, tier]) => ({
      el, tier, viaSlot: viaSlot.has(el), title: titles.has(el), unsure: unsure.has(el), part: tier === 2 || act === 'find' ? parts.get(el) : undefined,
      around: tier === 2 && around.has(el), far: far.has(el), weak: isSvgText(el) || byLabelInside(el),
    }));
    const others = (tier) => out.some((m) => !m.weak && m.tier === tier);
    if (!others(0) && others(1)) for (const m of out) if (m.weak && m.tier === 0) m.tier = 1;
    out.sort((a, b) => a.tier - b.tier || a.weak - b.weak || a.around - b.around || !!a.part - !!b.part);
    if (n > LOOKED_AT) out.cut = LOOKED_AT;
    if (exact >= 300) out.many = true; // (not all of them were looked at closely)
    return out;
  }

  /** Is el an entry (of a list, a pager) with no more than one control in it? */
  function oneControl(el) {
    let n = 0;
    if (el.matches(ROW)) for (const k of allInside(el)) if (isControl(k) && ++n > 1) return false;
    return el.matches(ROW);
  }
  /** A part of the page that holds other things: its own label (aria-label) is no name of something to click. */
  const isSection = (el) => /^(dialog|main|form|nav|section|article|aside|header|footer|fieldset|ul|ol|li|table|thead|tbody|tr)$/.test(el.localName)
    || /^(dialog|alertdialog|main|form|region|navigation|banner|contentinfo|complementary|search|list|listitem|table|grid|treegrid|rowgroup|row|article|tabpanel|menu|menubar|tablist|toolbar|group|feed)$/.test(el.getAttribute('role') ?? '');

  /** The nearest link, button, option... (or label of a control) around el with the same visible text, else el. */
  function lift(el, own) {
    if (kindOf(el) || (el.localName === 'label' && labelled(el))) return el;
    let p = flatParent(el);
    // Six levels; those inside a component (its shadow tree, slots) don't count, up to 30.
    for (let i = 0, j = 0; p && i < 6 && j < 30; j++, p = flatParent(p)) {
      if (isRootEl(p)) break;
      if (!shows(p, own)) break;
      if (kindOf(p) || (p.localName === 'label' && labelled(p))) return p;
      if (p.getRootNode() === p.ownerDocument) i++;
    }
    return el;
  }

  /**
   * A control and its own <label> name the same thing: keep one, the control if it can be
   * clicked, else the label (hidden radios and checkboxes).
   */
  function oneOfLabelled(ms) {
    const els = new Set(ms.map((m) => m.el));
    return ms.filter((m) => {
      const c = m.el.localName === 'label' ? labelled(m.el) : null;
      if (c && els.has(c) && usable(c)) return false;
      if (m.el.labels && m.el.labels.length && !usable(m.el) && [...m.el.labels].some((l) => els.has(l))) return false;
      return true;
    });
  }

  /**
   * <x-button tabindex="0" aria-label="Save">Save</x-button> with a <button> in its shadow root:
   * both match, and they are one thing: keep the button. Only a component and the
   * single such control in its own shadow tree; any other box with that name (a component further
   * out too) may do something else, so both are kept.
   */
  function oneOfNested(ms) {
    const inner = ms.filter((m) => m.viaSlot).map((m) => m.el);
    if (!inner.length) return ms;
    return ms.filter((m) => m.viaSlot || !m.el.shadowRoot || inner.filter((el) => el.getRootNode() === m.el.shadowRoot).length !== 1);
  }

  /** A line about a candidate element, with where it is, for "which one?" lists. */
  function candidate(el, tier) {
    const r = topRect(el);
    let s = say`[${tell(el)}] ${labelIn(el)} at (${Math.round(r.left + r.width / 2)}, ${Math.round(r.top + r.height / 2)})`;
    const w = where(el);
    if (w) s += say` ${w}`;
    // What takes the press, if that is more than el says; and the row it is in.
    const c = pressable(el);
    const more = !!c && c !== el && isControl(c) && !shownBy(c).includes(shownBy(el)[0]);
    if (more) s += say` in ${label(c)}`;
    const row = inRow(el);
    if (row) return say`${s} ${row}${tier === 2 && !more ? say` (contains it)` : ''}`;
    // Some context to tell look-alikes apart, e.g. the table row an "Edit" button is in.
    const own = norm(textOf(el) || accName(el));
    for (let p = parentOf(el), i = 0; p && i < 4 && !more; p = parentOf(p), i++) {
      if (p === el.ownerDocument.body) break;
      const t = norm(textOf(p));
      if (t.length > own.length + 2) {
        const hide = hiding(p);
        s += say` in ${hide(tagDesc(p))} ${quote(clip(hide(t), 70))}`;
        break;
      }
    }
    if (tier === 2 && !more) s += say` (contains it)`;
    return s;
  }

  function candidates(ms) {
    const lines = ms.slice(0, 20).map((m) => candidate(m.el, m.tier));
    if (ms.length > 20) lines.push(say`… and ${ms.length - 20} more`);
    return lines;
  }

  const acts = (m) => !m.title && (!!kindOf(m.el) || (m.el.localName === 'label' && !!labelled(m.el)));
  /** Those of the exact matches ms that can be meant. like: what has the text only as a part of what it says. */
  function preferred(ms, like) {
    const upTo = (tier) => oneOfNested(oneOfLabelled(ms.filter((m) => m.tier <= tier)));
    let pick = upTo(0);
    // (A button may be written in capitals by its style. That is no reason to take a title instead.)
    if (!pick.some(acts) && (!pick.length || pick.some((m) => m.title) || upTo(1).some((m) => acts(m) || pressable(m.el)))) pick = upTo(1);
    // A page title and a button often say the same ("Create snapshot"): when exactly one of the
    // exact matches is a link, button, option... that is the one meant.
    if (pick.length > 1) {
      const acting = pick.filter(acts);
      if (acting.length === 1 && (!acting[0].weak || pick.every((m) => m.weak))) pick = acting;
    }
    // The same words twice in one control (one takes the place of the other under the mouse).
    const c = pick.length > 1 && pressable(pick[0].el);
    if (c && (isControl(c) || c.localName === 'label') && pick.every((m) => m.title && pressable(m.el) === c)) pick = [pick[0]];
    // A heading, or the title of a bigger control, next to a control that has these words too, in an
    // element of their own: either may be meant. (Only a control's whole name is plain.)
    const pressed = (el) => !isHtml(el) || pressable(el) === el; // (words in a sentence are no rivals)
    if (pick.length === 1) pick = [...pick, ...like.filter((m) => pressed(m.part.of) && (acts(pick[0]) ? m.part.tier < pick[0].tier : m.part.tier <= pick[0].tier))];
    return pick;
  }

  /** The single element a tool should act on, for `text` (and an optional selector). */
  function byText(text, selector, act = null) {
    let all = textMatches(text, selector, null, { act });
    if (all.__error) return all;
    const { cut, many } = all;
    const some = cut ? say` Only the first ${cut} elements that the selector finds were looked at.` : '';
    // Weak matches are no rivals to something to click that says the same, in another frame neither
    // (a menu's entry is often a <div> with a script, to be told only by the mouse pointer).
    if (all.some((m) => !m.weak && m.tier <= 1 && (acts(m) || (!m.title && getComputedStyle(m.el).cursor === 'pointer')))) all = all.filter((m) => !m.weak);
    if (all.some((m) => !m.around)) all = all.filter((m) => !m.around); // what holds the text says less than what has it
    const want = given(clip(norm(text), 100));
    const scope = selector != null ? say` among elements matching ${given(selector)}` : '';
    // Exact matches in more than one document (the page and a frame, or two frames): which one is
    // meant can't be told by the usual preferences (exact case, a button over a heading), which
    // only compare elements of one document.
    const exact = oneOfLabelled(all.filter((m) => m.tier <= 1));
    const docs = new Set(exact.map((m) => m.el.ownerDocument));
    if (docs.size > 1) {
      const places = docs.has(document) ? say`the page and ${docs.size - 1} of its frames (iframes)` : say`${docs.size} frames (iframes)`;
      return ERR('ambiguous', say`Elements${scope} in ${places} have the text ${want}, so cctether did not pick one. Pass the ref of the right one:`, candidates(exact));
    }
    const pick = preferred(all, act === 'click' ? all.filter((m) => m.part) : []);
    if (pick.length === 1) {
      const [{ el, far, unsure }] = pick;
      if (unsure) return ERR('ambiguous', say`Hundreds of elements${scope} have the text ${want}, so cctether can't be sure which one is meant. Use a narrower selector, or pass the ref if this is the right one:`, candidates(pick));
      if (cut && act) return ERR('ambiguous', say`There may be more${scope} with the text ${want}.${some} Use a narrower selector, or pass the ref if this is the right one:`, candidates(pick));
      if (far) return ERR('ambiguous', say`${given(selector)} finds several places on the page, and one of them has the text ${want} in it, so cctether can't tell whether that one is meant. Pass its ref, a selector for the one place, or \`row\`:`, candidates(pick));
      return el;
    }
    if (pick.length > 1) {
      const byRow = (act === 'click' || act === 'hover') && pick.slice(0, 20).some((m) => inRow(m.el)); // (those that are listed)
      return ERR('ambiguous', say`${many ? say`More than 300` : pick.length} visible elements${scope} have the text ${want}, so cctether did not pick one. Pass the ref of the right one, or narrow it down with selector${byRow ? say` or \`row\`` : ''}:`, candidates(pick));
    }
    const pieces = all.filter((m) => m.part);
    if (act === 'click' && pieces.length) {
      return ERR('no_element', say`${want} is only a part of what ${pieces.length === 1 ? say`this element says` : say`these elements say`}${scope && say` (${scope.trim()})`}, so cctether did not click.${some} Pass the ref of the right one, or all of its text:`, candidates([...pieces, ...all.filter((m) => !m.part)]));
    }
    if (all.length) {
      return ERR('no_element', say`No visible element${scope} has exactly the text ${want}; ${all.length === 1 ? say`one contains` : say`${all.length} contain`} it.${some} Pass the ref of the right one, or its full text:`, candidates(all));
    }
    return ERR('no_element', say`No visible element${scope} has the text ${want}.${some} Check the page with read_page or screenshot, or use wait_for if it appears later.${blindNote()}`);
  }

  const isField = (el) => el.localName === 'input' || el.localName === 'textarea';

  /**
   * Is it for a password: by its type, by what the browser is to fill in, or by being drawn as dots? Or was it so
   * when cctether looked at it before? (A "show password" button makes an ordinary field of it.)
   */
  const secrets = new WeakSet();
  function holdsPassword(el) {
    if (/^password$/i.test(el.getAttribute('type') ?? '') || /\b(current|new)-password\b/i.test(el.getAttribute('autocomplete') ?? '')
      || (isField(el) && !['', 'none'].includes(getComputedStyle(el).webkitTextSecurity ?? ''))) secrets.add(el);
    return secrets.has(el);
  }

  function valueText(el) {
    if (isField(el) && holdsPassword(el)) return !el.value ? '' : mark ? '(hidden)' : `(${el.value.length} characters, hidden)`;
    if (isField(el)) return el.value;
    const host = editingHost(el);
    if (host) return host.innerText;
    return null;
  }

  /**
   * One line of the interactive list. `at`: the element the number and position belong to, when
   * it stands in for el (a visible <label> for a hidden radio or checkbox). twin: there are others of
   * this kind and name, so say which row it is in.
   */
  function line(el, kind, at = el, twin = false) {
    const hide = hiding(el);
    const quoted = (t, max) => theirs(quote(clip(hide(t), max)));
    const parts = [say`[${tell(at)}] ${own(kind)}`];
    const name = accName(el);
    if (name) parts.push(quoted(name, 80));
    const tag = el.localName;
    if (kind === 'combobox' && tag !== 'input' && tag !== 'select' && tag !== 'textarea') {
      // What it displays, which may be a placeholder: hence "shows", not "=".
      const shown = norm(textOf(el));
      if (shown && shown !== norm(name)) parts.push(say`shows ${quoted(shown, 80)}`);
    }
    if (tag === 'input' && (kind === 'textbox' || kind === 'combobox') && el.type !== 'text') parts.push(own(`type=${el.type}`)); // (one of the browser's words)
    if (!mark && (kind === 'link' || (tag === 'a' && el.hasAttribute('href')))) {
      const h = shortHref(el, hidingOn(el));
      if (h) parts.push(`→ ${theirs(h)}`);
    }
    if (tag === 'select') {
      const s = selectedLabels(el);
      if (el.multiple) parts.push(say`multiple = ${theirs(mark ? s.map((x) => quote(clip(x, 40))).join(own(', ')) : JSON.stringify(s.map((x) => clip(x, 40))))}`);
      else if (s.length) parts.push(say`= ${quoted(s[0], 60)}`);
    } else if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) {
      if (el.indeterminate) parts.push(own('mixed'));
      else if (el.checked) parts.push(own('checked'));
    } else if (tag === 'input' || tag === 'textarea') {
      if (holdsPassword(el)) {
        if (el.value) parts.push(say`value=${said(mark ? '(hidden)' : `(${el.value.length} characters, hidden)`)}`);
      } else if (el.type !== 'button' && el.type !== 'submit' && el.type !== 'reset' && el.type !== 'image' && el.value) {
        parts.push(say`value=${quoted(el.value, 80)}`);
      }
    } else if (kind === 'textbox' && el.isContentEditable) {
      const v = norm(ownText(el));
      parts.push(v ? say`editable value=${quoted(v, 80)}` : own('editable'));
    } else if (kind === 'iframe') {
      // Only frames cctether can't look into are listed (the others are entered).
      const { text: src, open } = frameSrc(el);
      if (src && !mark) parts.push(`→ ${open ? theirs(src) : said(src)}`);
      const pdf = showsPdf(el);
      parts.push(said(frameDoc(el) ? '(not searched: too many frames)'
        : pdf === 'later' ? '(seems to be a PDF that hasn\'t loaded yet)'
          : pdf ? `(${pdf === 'yes' ? 'a PDF' : 'seems to be a PDF'}: cctether can't read its text, take a screenshot)`
            : "(cctether can't see inside: another site's, or sandboxed)"));
    }
    const ac = el.getAttribute('aria-checked');
    if (ac === 'true' && !(tag === 'input')) parts.push(own('checked'));
    else if (ac === 'mixed') parts.push(own('mixed'));
    if (el.getAttribute('aria-selected') === 'true') parts.push(own('selected'));
    if (el.getAttribute('aria-pressed') === 'true') parts.push(own('pressed'));
    const ex = el.getAttribute('aria-expanded');
    if (ex === 'true') parts.push(own('expanded'));
    else if (ex === 'false') parts.push(own('collapsed'));
    if (tag === 'details' || (tag === 'summary' && el.parentElement?.localName === 'details')) {
      parts.push((tag === 'details' ? el : el.parentElement).open ? own('expanded') : own('collapsed'));
    }
    if (disabled(el) || el.getAttribute('aria-disabled') === 'true') parts.push(own('disabled'));
    if (el.readOnly) parts.push(own('readonly'));
    const w = where(at);
    if (w) parts.push(w);
    const row = twin && inRow(at);
    if (row) parts.push(theirs(row));
    return parts.join(' ');
  }

  // ---- read_page -------------------------------------------------------------------------------
  /** Where a link is said to lead, as written, or null if el is none. (In an SVG also the older way.) */
  const hrefIn = (el) => (el.localName !== 'a' ? null : el.getAttribute('href') ?? el.getAttributeNS('http://www.w3.org/1999/xlink', 'href'));
  const isLink = (el) => hrefIn(el) != null;
  const HEADING = 'h1, h2, h3, h4, h5, h6, [role="heading"]';

  /**
   * The web address that link a leads to: { to }, or { why } it isn't given: 'place' (in this page),
   * 'other' (no web address), 'long' (on this site: mostly its own menus; not in a heading, as search
   * results are) or 'huge'. It is given whole or not at all: this is for opening it.
   * here: the addresses of the page itself, without what follows a #.
   */
  function addressOf(a, here) {
    let u;
    try { u = new URL(hrefIn(a), a.baseURI); } catch { return { why: 'other' }; }
    if (!/^https?:$/.test(u.protocol)) return { why: 'other' };
    let to = u.href;
    const hash = to.indexOf('#');
    if (here.has(hash < 0 ? to : to.slice(0, hash)) && !/^#!?\//.test(u.hash)) return { why: 'place' };
    const words = hash < 0 ? -1 : to.indexOf(':~:', hash); // (to highlight there)
    if (words > 0) to = to.slice(0, words === hash + 1 ? hash : words);
    if (to.length > 2000) return { why: 'huge' };
    if (to.length > 200 && u.host === location.host && !a.closest(HEADING) && !a.querySelector(HEADING)) return { why: 'long', to };
    return { to };
  }

  /**
   * The links in root that show something: { from, to, address, why } each, from and to where their
   * words are in `text` (its textOf, tidied; base is added). address: see addressOf; why: also 'bare'
   * (no words, only a picture) or 'lost' (it can't be told where in the text they are).
   *
   * Going by what textOf puts together when it walks through all that the links are in: that has other
   * white space than innerText here and there, but the same characters otherwise, and so they are
   * counted. If the two differ after all, all of them are lost: to go by what is alike before or after
   * the difference, or by words that are there only once, can end up at another place with the same words.
   */
  function linksIn(root, text, base = 0) {
    const around = new Set([root]);
    let any = isLink(root);
    for (const a of allInside(root)) {
      if (!isLink(a)) continue;
      any = true;
      for (let p = flatParent(a); p && !around.has(p); p = flatParent(p)) around.add(p);
    }
    let outer = root;
    while (outer && !isLink(outer)) outer = flatParent(outer);
    if (!any && !outer) return [];
    const pieces = [textOf(root, around)].flat();
    if (outer) { pieces.unshift(outer); pieces.push(outer); }
    // White space left out, and capitals and the dot of an i (textOf makes them a little differently).
    const solid = (t) => t.replace(/\s+/g, '');
    const fold = (words) => { const t = words.replace(/[\u0130\u0131]/g, 'i'); const l = t.toLowerCase(); return l.length === t.length ? l : t.replace(/./gsu, (c) => (c.toLowerCase().length === c.length ? c.toLowerCase() : c)); };
    const walked = fold(solid(pieces.filter((p) => typeof p === 'string').join('')));
    const shown = fold(solid(text));
    const at = []; // where each of its characters is in `text`
    for (let i = 0; i < text.length; i++) if (/\S/.test(text[i])) at.push(i);
    const same = walked === shown;
    const here = new Set([root.ownerDocument.URL, location.href].map((url) => new URL(url).href.split('#')[0]));
    const out = [];
    const begun = new Map();
    let n = 0;
    for (const p of pieces) {
      if (typeof p === 'string') n += solid(p).length;
      else if (!begun.has(p)) begun.set(p, n);
      else {
        const from = begun.get(p);
        if (from === n && !rendered(p)) continue;
        const { to: address, why } = addressOf(p, here);
        if (why || from === n) out.push({ address, why: why ?? 'bare' });
        else if (!same) out.push({ address, why: 'lost' });
        else out.push({ from: base + at[from], to: base + at[n - 1] + 1, address });
      }
    }
    return out;
  }

  // ---- logins in web addresses -----------------------------------------------------------------
  // The service hides them wherever it sees such an address whole (server/src/logins.js, whose rule
  // this is). An element can hold a part of one: pages make a link of "password@host" where the text
  // says postgres://user:password@host. By itself that is not known for one.
  const LOGIN_PART = /((?<![a-z0-9+.-])(?:https?|wss?|ftp):|:[\\/]+|(?:^|(?<=[\s"'(<=,[]))[\\/]{2,})(?=((?:[!$-.0-9;=@-[\]-~]|:(?![\\/]))+))\2/gi;
  const LOGIN_HIDDEN = '[login hidden by cctether]';

  /** Does el begin a line of its own (or a table cell), so that what is before it isn't joined to its text? */
  const breaksLine = (el) => el.localName === 'br' || !/^(inline|contents|ruby|none)/.test(getComputedStyle(el).display);
  /** The same, if it is shown (or with all). */
  const breaksHere = (el, all) => breaksLine(el) && (all || el.checkVisibility());
  /** The element whose lines node is in. */
  function linesOf(node) {
    let p = parentOf(node);
    while (p && !breaksLine(p)) p = parentOf(p);
    return p;
  }
  /** Is this text, or element, shown at all? */
  function isShown(node) {
    let p = node.nodeType === 1 ? node : parentOf(node);
    if (!p || getComputedStyle(p).visibility !== 'visible') return !p;
    while (p && getComputedStyle(p).display === 'contents') p = parentOf(p);
    return !p || p.checkVisibility();
  }

  // Beside an element no more is needed: before it, the beginning of an address; after it, the end of its login.
  const ENOUGH = /[^\\/][\\/]|[?#"<>]/;
  const ENOUGH_AFTER = /[\\/?#"<>]/;
  /**
   * The text shown joined to one end of el, up to white space or the end of the line: { t, whole }. Beside
   * it (before it or, with after, after it), as far as that can matter to a login; or inside, from its
   * beginning on (with after) or back from its end: whole, if that is all there is in it.
   * all: also what is hidden.
   */
  function joinedTo(el, { after = false, inside = false, all = false } = {}) {
    const lines = linesOf(el);
    const nodes = el.ownerDocument.createTreeWalker(inside ? el : el.getRootNode(), NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    nodes.currentNode = el;
    if (after !== inside) for (let last = el; last; last = last.lastChild) nodes.currentNode = last;
    const step = () => (after ? nodes.nextNode() : nodes.previousNode());
    let t = '';
    let node = inside && !after ? nodes.currentNode : step();
    for (let i = 0; i < 100 && t.length < 2000; i++, node = step()) {
      if (!node || (inside && node === el)) return { t, whole: true };
      if (node.nodeType === 1) {
        if (breaksHere(node, all)) break;
        continue;
      }
      if (node.nodeType !== 3 || (!all && !isShown(node))) continue; // (a comment can be the last in it)
      if (linesOf(node) !== lines) break;
      const piece = (after ? /^\S*/ : /\S*$/).exec(after ? node.data.slice(0, 2000) : node.data.slice(-2000))[0];
      t = after ? t + piece : piece + t;
      if (piece.length < node.data.length || (!inside && (after ? ENOUGH_AFTER : ENOUGH).test(t))) break;
    }
    return { t, whole: false };
  }

  /** Where the logins of web addresses are in t: [from, to, start] each, start being where the address begins. */
  function loginsIn(t) {
    const found = [];
    for (const m of t.matchAll(LOGIN_PART)) {
      const from = m.index + m[0].length - m[2].length;
      const login = m[2].lastIndexOf('@');
      if (login > 0) found.push([from, from + login, m.index]);
    }
    return found;
  }

  /** The password in a login, if it is long enough to look for it elsewhere. */
  const passwordIn = (login) => /^[^:]*:(.{4,})$/s.exec(login)?.[1];

  /** The parts of logins that el shows, where the address begins before el or its login ends after it. */
  function partLogins(el) {
    if (breaksLine(el) || !parentOf(el)) return [];
    const all = !isShown(el);
    const before = joinedTo(el, { all }).t;
    const lead = joinedTo(el, { after: true, inside: true, all });
    const trail = lead.whole ? lead : joinedTo(el, { inside: true, all });
    if (!/:|[\\/]{2}/.test(`${before}${lead.t} ${trail.t}`)) return []; // (no address begins there)
    const after = joinedTo(el, { after: true, all }).t;
    const parts = new Set();
    const look = (a, own, b) => {
      for (const [from, to, start] of loginsIn(a + own + b)) {
        if (start >= a.length && to < a.length + own.length) continue; // (whole in it)
        const part = own.slice(Math.max(0, from - a.length), Math.max(0, to - a.length));
        if (part) parts.add(part);
      }
    };
    if (lead.whole) look(before, lead.t, after);
    else { look(before, lead.t, ''); look('', trail.t, after); }
    return [...parts];
  }

  /** t with these places ([from, to) each) hidden. */
  function without(t, places) {
    let out = '';
    let end = 0;
    for (const [from, to] of places.sort((a, b) => a[0] - b[0])) {
      if (from > end || !out) out += t.slice(end, from) + LOGIN_HIDDEN;
      end = Math.max(end, to);
    }
    return out + t.slice(end);
  }
  /** As an address has it. */
  const encoded = (p) => [encodeURI(p.toWellFormed()), encodeURIComponent(p.toWellFormed())];

  /**
   * A function that hides these parts of logins in a text, wherever they are in it, and the logins that are
   * whole in it: with a part of one left out, the service might not know another any more.
   */
  function hidingParts(parts) {
    const any = new Set(parts.flatMap((p) => [p, ...encoded(p)]));
    const wanted = new RegExp([...any].sort((a, b) => b.length - a.length).map((p) => p.replace(/[^\p{L}\p{N}\s]/gu, '\\$&')).join('|'), 'gi'); // (it may be shown in capitals)
    return (t) => without(String(t), [...loginsIn(String(t)), ...[...String(t).matchAll(wanted)].map((m) => [m.index, m.index + m[0].length])]);
  }
  /** The same for what is said about el: nothing is hidden if it shows no such part. */
  function hiding(el) {
    const parts = partLogins(el);
    return parts.length ? hidingParts(parts) : (t) => t;
  }

  /** The same for el's attributes: what a link shows may be whole there, but its address can have the password alone (mailto:password@host). */
  function hidingOn(el) {
    const own = isLink(el) ? el.textContent.slice(0, 5000) : '';
    const whole = own.includes('@') ? loginsIn(own).map(([from, to]) => passwordIn(own.slice(from, to))).filter(Boolean) : [];
    return whole.length ? hidingParts([...partLogins(el), ...whole]) : hiding(el);
  }

  /** Hide the logins in clone, a copy of root, that tags divide: the service doesn't know them for one then. */
  function hideDivided(root, clone) {
    const alone = breaksLine(root) || !parentOf(root);
    const beside = (after, all) => (alone ? '' : joinedTo(root, { after, all }).t);
    if (![root.textContent, beside(true, true), beside(true, false)].some((t) => t.includes('@'))) return;
    const kinds = NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT;
    const [real, copy] = [root, clone].map((r) => r.ownerDocument.createTreeWalker(r, kinds));
    const copies = new Map([[root, clone]]);
    const nodes = []; // the texts, and what breaks the line between them
    while (real.nextNode() && copy.nextNode()) {
      const node = real.currentNode;
      if (node.nodeType === 1) {
        copies.set(node, copy.currentNode);
        if (breaksLine(node)) nodes.push({ shown: breaksHere(node) });
      } else if (!/^(script|style)$/.test(node.parentNode.localName ?? '')) {
        nodes.push({ node, copy: copy.currentNode, lines: linesOf(node), shown: isShown(node), cuts: [] });
      }
    }
    const named = new Map(); // element that shows some of one -> the parts of each of those logins, which its attributes may repeat
    const wordsOf = (parts) => [...new Set(parts)].map((p) => ({ p, as: [...new Set([p, ...encoded(p)].map((x) => x.toLowerCase()))] }));
    /** e shows some of the login of these words. False if that was known. */
    const add = (e, words) => {
      if (!named.has(e)) named.set(e, { logins: [], count: 0 }); // (counted here: many may ask for it)
      const has = named.get(e);
      if (has.logins.at(-1) === words) return false;
      has.logins.push(words);
      has.count += words.length;
      return true;
    };
    const links = new Map(); // element -> the link that it is, or is in
    const linkOver = (e) => {
      const way = [];
      let p = e;
      while (p && !links.has(p) && !isLink(p)) { way.push(p); p = p === root ? null : parentOf(p); }
      const link = !p ? null : links.has(p) ? links.get(p) : p;
      for (const x of way) links.set(x, link);
      return link;
    };
    // As it is shown, and with what is hidden (that is in the HTML, too).
    for (const all of [false, true]) {
      let joined = beside(false, all);
      const own = alone ? root : linesOf(root);
      let [lines, apart] = [own, false];
      const used = [];
      for (const t of nodes) {
        if (!all && !t.shown) continue;
        if (!t.node) { apart = true; continue; }
        if (apart || t.lines !== lines) joined += '\n';
        [lines, apart] = [t.lines, false];
        used.push({ t, from: joined.length, to: joined.length + t.node.data.length });
        joined += t.node.data;
      }
      if (apart || lines !== own) joined += '\n';
      joined += beside(true, all);
      let k = 0;
      for (const [from, to, start] of loginsIn(joined)) {
        while (k < used.length && used[k].to <= from) k++;
        const whole = k < used.length && start >= used[k].from && to < used[k].to;
        if (whole) {
          const link = linkOver(parentOf(used[k].t.node));
          const password = link && passwordIn(joined.slice(from, to));
          if (password) add(link, wordsOf([password]));
          if (!/[\\/]/.test(joined[start])) continue; // (the service knows it; not one that begins with // right after a tag)
        }
        const [parts, touched] = [[], []];
        for (let i = k; i < used.length && used[i].from < to; i++) {
          const { t, from: at } = used[i];
          const cut = [Math.max(from, at) - at, Math.min(to, used[i].to) - at];
          if (cut[0] >= cut[1]) continue;
          t.cuts.push(cut);
          parts.push(t.node.data.slice(...cut));
          touched.push(t);
        }
        if (whole) continue;
        const words = wordsOf(parts);
        for (const t of touched) {
          for (let e = parentOf(t.node); e && e !== t.lines; e = e === root ? null : parentOf(e)) {
            if (!add(e, words)) break; // (so have those around it)
          }
          // Also a link that is a block, or around one.
          const link = linkOver(parentOf(t.node));
          if (link) add(link, words);
        }
      }
    }
    for (const { node, copy: to, cuts } of nodes) if (cuts?.length) to.data = without(node.data, cuts);
    // What is in a link may repeat them, too: a picture's description.
    const may = new Map(); // element -> such lists, its own and those of the links around it
    for (const [e, list] of named) {
      for (const d of isLink(e) ? [e, ...e.querySelectorAll('*')] : [e]) {
        if (!d.attributes.length) continue;
        if (may.has(d)) may.get(d).push(list);
        else may.set(d, [list]);
      }
    }
    // Each attribute once, with all the parts it may have: a second time would bring back what the first hid.
    let work = 0;
    for (const [d, lists] of may) {
      const many = lists.reduce((n, list) => n + list.count, 0);
      for (const a of d.attributes) {
        const v = a.value.toLowerCase();
        const cost = many * (100 + v.length);
        // (Nothing that a page has takes that long. If one does, the attribute is hidden whole.)
        let hidden = work + cost > 5e7 ? LOGIN_HIDDEN : null;
        if (!hidden) {
          work += cost;
          const some = new Set();
          for (const list of lists) for (const words of list.logins) for (const { p, as } of words) if (as.some((x) => v.includes(x))) some.add(p);
          if (!some.size) continue;
          hidden = some.size * v.length > 1e6 ? LOGIN_HIDDEN : hidingParts([...some])(a.value);
        }
        copies.get(d)?.setAttribute(a.name, hidden);
      }
    }
  }

  function tidy(t) {
    return String(t).replace(/\r\n?/g, '\n').replace(/[ \t ]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  }

  // In a text made of the page's words and cctether's, marks tell them apart until it is complete
  // (random, so that no page can have them in it). unmark() takes them out and says where they were:
  // own, what cctether says; rest, what is marked neither as that nor as the page's.
  const MARK = `\uE000${Math.random().toString(36).slice(2)}`;
  // (Careful mode has marks of its own, for the extension.)
  const said = (t) => (mark ? own(t) : `${MARK}a${t}${MARK}z`);
  const theirs = (t) => (mark ? t : `${MARK}b${t}${MARK}z`);
  function unmark(marked) {
    const [first, ...pieces] = marked.split(MARK);
    const [own, rest] = [[], []];
    const out = [first];
    let at = first.length;
    if (at) rest.push([0, at]);
    for (const p of pieces) {
      const to = at + p.length - 1;
      if (to > at && p[0] !== 'b') (p[0] === 'a' ? own : rest).push([at, to]);
      out.push(p.slice(1));
      at = to;
    }
    return { text: out.join(''), own, rest };
  }

  /**
   * What the page shows, then each frame inside it, in order: its text, or why it can't be read.
   * For read_page's from_text, [from, to) each: own, where in `text` cctether itself speaks; heads,
   * the lines that name a frame (some of that is the page's, some cctether's).
   */
  function readText(o) {
    const root = rootOf(o.selector);
    if (root.__error) return root;
    const plain = tidy(textIn(root));
    let text = root === document.body ? plain : hiding(root)(plain);
    const links = !o.links ? undefined : text === plain ? linksIn(root, text) : linksIn(root, plain).map((l) => ({ address: l.address, why: l.why ?? 'lost' }));
    const ours = [];
    const heads = [];
    const tell = (t) => { ours.push([text.length, text.length + t.length]); text += own(t); };
    let n = 0;
    for (const f of frames()) {
      if (!composedContains(root, f.el)) continue;
      if (!text) tell('(no visible text in the page itself)');
      const line = isFrameEl(f.el) ? frameLine(f.el) : frameLine(f.el).replace(/(a )?frame/, `<${f.el.localName}>`);
      text += say`\n\n── ${line}`;
      heads.push([text.length - line.length - 3, text.length]);
      if (f.doc) {
        n++;
        const body = f.doc.body || f.doc.documentElement;
        text += own(' ──\n');
        const inner = tidy(textIn(body));
        if (links) links.push(...linksIn(body, inner, text.length));
        if (inner) text += inner;
        else tell(isHidden(body) ? '(no visible text: its <body> is hidden)' : '(no visible text)');
      } else if (f.pdf === 'later') {
        tell(": nothing has loaded in it yet; it seems to be a PDF, whose text cctether can't read. Scroll to it (it may load only then), and take a screenshot to see it. ──");
      } else if (f.pdf) {
        const alone = f.pdf === 'yes' ? ', also not in a tab of its own' : '';
        const page = f.pdf !== 'yes' && frameSrc(f.el).open ? ' If that shows an ordinary page after all, open_tab can open its address.' : '';
        tell(`: it ${alone ? 'shows' : 'seems to be'} a PDF, whose text cctether can't read${alone}. Take a screenshot to see it; to see more of it, scroll with a point (x, y) on it.${page} ──`);
      } else {
        const { open } = frameSrc(f.el);
        tell(`: cctether can't read inside it (another site's, or sandboxed).${open ? ' Its declared address can be opened on its own with open_tab, but it may not work the same there.' : ''} ──`);
      }
    }
    return { title: document.title, url: location.href, text, links, own: ours, heads, frames: n, ...unseen(root), capped: !!cache.capped, hidden: isHidden(root) };
  }

  /**
   * Can a user (and a click at its centre) reach this control? Not when it is hidden, a pixel or
   * two in size (the "visually hidden" pattern), clipped away, or moved off the page.
   */
  function usable(el) {
    if (!rendered(el)) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    const w = el.ownerDocument.defaultView || window;
    if (r.right + w.scrollX <= 0 || r.bottom + w.scrollY <= 0) return false;
    const cp = getComputedStyle(el).clipPath || '';
    return !/inset\(\s*50%/.test(cp);
  }

  /** The control a <label> is for, if it is another element. */
  function labelled(lab) {
    return lab.control && lab.control !== lab ? lab.control : null;
  }

  /** The elements inside node, in document order; if there is shadow DOM in it, as rendered. */
  function* allInside(node) {
    if (!patchwork(node.ownerDocument).has(node)) { yield* node.querySelectorAll('*'); return; }
    for (const k of flatKids(node)) if (k.nodeType === 1) { yield k; yield* allInside(k); }
  }

  /**
   * The only interactive element inside `node`, if there is exactly one and it has node's text:
   * then a wrapper that is listed only for its pointer cursor or onclick adds nothing.
   */
  function soleControl(node) {
    const text = norm(textOf(node));
    if (!text || text.length > 200) return null;
    let found = null;
    let n = 0;
    for (const d of allInside(node)) {
      if (++n > 300) return null;
      if (kindOf(d) && rendered(d)) {
        if (found) return null;
        found = d;
      }
    }
    if (!found) return null;
    return shows(found, text) || accName(found) === text ? found : null;
  }

  function isDialog(el) {
    const r = roleOf(el);
    return (el.localName === 'dialog' && el.open) || r === 'dialog' || r === 'alertdialog' || el.getAttribute('aria-modal') === 'true';
  }

  /** The dialog an element is in (the element), or 'main' / 'nav' (nearest landmark), or 'rest'. */
  function sectionOf(el) {
    let nearest = null;
    for (let p = el, i = 0; p && i < 300; p = parentX(p), i++) {
      if (isDialog(p)) return p;
      if (!nearest) {
        const r = roleOf(p);
        if (p.localName === 'main' || r === 'main') nearest = 'main';
        else if (p.localName === 'nav' || r === 'navigation') nearest = 'nav';
      }
    }
    return nearest || 'rest';
  }

  function interactive(o) {
    const root = rootOf(o.selector);
    if (root.__error) return root;
    const max = o.max || 3000;
    const items = []; // { el, kind, at }
    const represented = new WeakSet(); // controls a <label> stands in for
    const reachableLabel = (c) => [...(c.labels || [])].some((l) => rendered(l) && composedContains(root, l));
    // Iterative DFS in the order rendered, open shadow roots included. `inside` = an ancestor is
    // already listed (then cursor:pointer alone doesn't make a descendant interesting).
    const stack = [[root, false]];
    let entered = 0;
    while (stack.length) {
      const [node, inside] = stack.pop();
      let listed = false;
      // A frame cctether can reach: its elements are listed where it is, instead of the frame.
      if (isFrameEl(node) && reachable(node)) {
        const d = frameDoc(node);
        const top = d.body || d.documentElement;
        if (top) stack.push([top, false]);
        entered++;
        continue;
      }
      if (node.nodeType === 1) {
        const control = node.localName === 'label' ? labelled(node) : null;
        if (control) {
          // A label is listed only to stand in for a control that can't be clicked itself
          // (hidden radios and checkboxes); otherwise the control's own line is enough.
          const kind = kindOf(control);
          if (kind && !represented.has(control) && !usable(control) && rendered(node)) {
            represented.add(control);
            items.push({ el: control, kind, at: node });
            listed = true;
          }
        } else {
          let kind = kindOf(node);
          let heuristic = kind === 'clickable' || kind === 'focusable';
          if (!kind && !inside && !isRootEl(node)) {
            const cs = getComputedStyle(node);
            const up = flatParent(node);
            if (cs.cursor === 'pointer' && (!up || getComputedStyle(up).cursor !== 'pointer')) {
              kind = 'clickable';
              heuristic = true;
            }
          }
          if (kind && rendered(node) && !represented.has(node)
              && !(heuristic && soleControl(node))
              && !(!usable(node) && reachableLabel(node))) {
            items.push({ el: node, kind, at: node });
            listed = true;
          }
        }
        if (node.localName === 'select' || node.localName === 'iframe') continue;
      }
      const kids = flatKids(node);
      for (let i = kids.length - 1; i >= 0; i--) if (kids[i].nodeType === 1) stack.push([kids[i], inside || listed]);
    }
    // Without a selector: open dialogs first, then the main content, then the rest, navigation
    // last, so that a long sidebar doesn't push the content out of the first page of output.
    let order = items;
    const heads = new Map(); // index in order -> heading line
    if (o.selector == null) {
      const dialogs = new Map();
      const main = [];
      const rest = [];
      const nav = [];
      for (const it of items) {
        const sec = sectionOf(it.at);
        if (sec === 'main') main.push(it);
        else if (sec === 'nav') nav.push(it);
        else if (sec === 'rest') rest.push(it);
        else { if (!dialogs.has(sec)) dialogs.set(sec, []); dialogs.get(sec).push(it); }
      }
      if (dialogs.size || main.length || nav.length) {
        order = [];
        const section = (title, list) => {
          if (!list.length) return;
          heads.set(order.length, say`## ${title} (${list.length})`);
          order.push(...list);
        };
        // The dialog opened last is usually the one on top.
        for (const [d, list] of [...dialogs].reverse()) {
          const name = norm(d.getAttribute('aria-label') || (d.getAttribute('aria-labelledby') ? textOfIds(d, d.getAttribute('aria-labelledby')) : ''));
          section(say`Dialog${name ? say` ${quote(clip(name, 60))}` : ''}`, list);
        }
        section(own('Main content'), main);
        section(own(dialogs.size || main.length ? 'Rest of the page' : 'Page'), rest);
        section(own('Navigation'), nav);
      }
    }
    const lines = [];
    const shown = Math.min(max, order.length);
    const like = ({ el, kind }) => `${kind} ${norm(accName(el))}`;
    const many = new Map();
    for (const it of order) many.set(like(it), (many.get(like(it)) ?? 0) + 1);
    // A line wherever the listed elements go into a frame, or back out of one.
    let prev = root.ownerDocument;
    for (let i = 0; i < shown; i++) {
      if (heads.has(i)) {
        lines.push(heads.get(i));
        prev = document;
      }
      const d = order[i].at.ownerDocument;
      if (d !== prev) {
        lines.push(d === document ? said('── back in the page ──') : say`── in ${frameName(hostFrame(d))} ──`);
        prev = d;
      }
      lines.push(line(order[i].el, order[i].kind, order[i].at, many.get(like(order[i])) > 1 || !!mark));
    }
    const { text, own: ours, rest } = unmark(lines.join('\n'));
    return {
      title: document.title, url: location.href, lines: text ? text.split('\n') : [], own: ours, heads: rest, total: items.length, shown, grouped: heads.size > 0, vw: vw(), vh: vh(),
      frames: entered, ...unseen(root), capped: !!cache.capped, hidden: !items.length && isHidden(root),
    };
  }

  function html(o) {
    const found = o.selector ? resolve({ selector: o.selector }, { firstMatch: true }) : (document.body || document.documentElement);
    if (found.__error) return found;
    const root = frameRoot(found);
    // Work on a copy inside an inert document: nothing in it loads or runs.
    const doc = document.implementation.createHTMLDocument('');
    const clone = doc.importNode(root, true);
    hideDivided(root, clone);
    let scripts = 0;
    let styles = 0;
    let attrs = 0;
    // What a <template> holds stands beside the document, but is in its HTML.
    const everything = (from) => [...from].flatMap((e) => (e.localName === 'template' && e.content ? [e, ...everything(e.content.querySelectorAll('*'))] : [e]));
    const real = everything([root, ...root.querySelectorAll('*')]); // the same ones in the page
    for (const [i, e] of everything([clone, ...clone.querySelectorAll('*')]).entries()) {
      if ((e.localName === 'script' || e.localName === 'style') && e.textContent.length) {
        const n = e.textContent.length;
        e.textContent = said(`/* ${n} chars removed */`);
        if (e.localName === 'script') scripts++; else styles++;
      }
      // React and others copy what is typed into the value attribute, passwords too (also of a
      // component: <md-outlined-text-field type="password">).
      const secret = !!real[i] && holdsPassword(real[i]); // (asked of every one, so that it is known later)
      if (e.getAttribute('value') && secret) {
        const n = e.getAttribute('value').length;
        e.setAttribute('value', said(`[hidden by cctether, ${n} character${n === 1 ? '' : 's'}]`));
      }
      if (e.localName === 'textarea' && e.textContent && secret) e.textContent = said('[hidden by cctether]');
      for (const a of [...(e.attributes || [])]) {
        if (a.value.length > 300) {
          e.setAttribute(a.name, `${a.value.slice(0, 200)}${said(`…(${a.value.length} chars)`)}`);
          attrs++;
        }
      }
    }
    // Frames' documents are not in it: say so (a selector naming the frame shows its HTML).
    const inner = frames().filter((f) => f.doc && composedContains(root, f.el)).length;
    // Nor are shadow trees.
    const shadows = [root, ...root.querySelectorAll('*')].filter((e) => e.shadowRoot).length;
    const { text, own } = unmark(clone.outerHTML);
    return { title: document.title, url: location.href, html: text, own, scripts, styles, attrs, frames: inner, shadows, ...unseen(root), capped: !!cache.capped };
  }

  // ---- find ------------------------------------------------------------------------------------
  const FIND_ATTRS = ['name', 'type', 'href', 'role', 'aria-label', 'placeholder', 'title', 'alt', 'for', 'src'];

  /** Is this site (page.js siteSought) in the address of a link only as a parameter, and not where it leads? */
  function onlyMentions(el, site) {
    const href = el.getAttribute('href') ?? '';
    if (href.split(/[?#]/)[0].toLowerCase().includes(site)) return false;
    let to;
    try { to = new URL(href, el.baseURI).hostname; } catch { return false; }
    const [name] = site.split(':'); // whatever the port
    return to !== name && !to.endsWith(`.${name}`);
  }

  function find(o) {
    let list;
    let tiers = null;
    let part = null; // of an element that has the text, but only as a part of what a press on it is for
    if (o.row != null) {
      const el = byRow(o);
      if (el.__error) return el;
      list = [el];
    } else if (o.text != null) {
      const ms = textMatches(o.text, o.selector, null, { act: 'find' });
      if (ms.__error) return ms;
      part = ms.map((m) => m.part?.of);
      list = ms.map((m) => m.el);
      list.cut = ms.cut;
      tiers = ms.map((m) => m.tier);
    } else {
      // The page first, then the frames cctether can reach.
      list = [];
      for (const d of allDocs()) {
        const l = queryAll(d, o.selector);
        if (l.__error) return l;
        for (const el of l) list.push(el);
      }
    }
    const items = [];
    const n = Math.min(list.length, o.limit || 20);
    const like = (el) => `${kindOf(el) ?? el.localName} ${norm(accName(el))}`;
    const many = new Map();
    for (const el of list.slice(0, 2000)) many.set(like(el), (many.get(like(el)) ?? 0) + 1);
    for (let i = 0; i < n; i++) {
      const el = list[i];
      const r = topRect(el);
      const [hide, hideOn] = [hiding(el), hidingOn(el)];
      const attrs = [];
      for (const a of mark ? ['type', 'role', 'aria-label', 'placeholder', 'title', 'alt'] : FIND_ATTRS) {
        let v = el.getAttribute(a);
        if (a === 'src' && v != null && (isFrameEl(el) || showsPdf(el))) v = frameSrc(el).text;
        if (v != null && v !== '') attrs.push(say`${own(a)}=${quote(clip(hideOn(v), a === 'href' || a === 'src' ? 120 : 60))}`);
      }
      const pdf = showsPdf(el);
      if (pdf) attrs.push(own(`${pdf === 'yes' ? 'shows a PDF' : 'seems to be a PDF'} (${pdf === 'later' ? 'not loaded yet' : "can't be searched"})`));
      else if (isFrameEl(el)) attrs.push(own(frameDoc(el) ? 'same-origin (searched too)' : "cross-origin or sandboxed (can't be searched)"));
      const v = valueText(el);
      if ((el.localName === 'input' || el.localName === 'textarea') && v) attrs.push(say`value=${quote(clip(v, 80))}`);
      if (el.localName === 'select') attrs.push(say`value=${quote(clip(selectedLabels(el).join(', '), 80))}`);
      if (el.checked) attrs.push(own('checked'));
      if (disabled(el)) attrs.push(own('disabled'));
      const vis = own(rendered(el) ? (where(el) ? `offscreen ${where(el)}` : 'visible') : 'hidden');
      let text = '';
      if (el.localName !== 'select' && el.localName !== 'input' && el.localName !== 'textarea') {
        text = clip(hide(norm(textIn(el))), 100);
      }
      let tag = tagName(el);
      if (el.id && !mark) tag += `#${clip(hideOn(el.id), 40)}`;
      const cls = [...el.classList].slice(0, 3).map((c) => clip(hideOn(c), 30));
      if (cls.length && !mark) tag += `.${cls.join('.')}`;
      items.push({
        ref: tell(el), tag, attrs, text, vis, frame: inFrame(el),
        row: many.get(like(el)) > 1 || o.row != null || mark ? inRow(el) : '',
        part: part?.[i] ? label(part[i]) : '',
        rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
        contains: tiers ? tiers[i] === 2 : false,
        aside: !!o.site && onlyMentions(el, o.site),
      });
    }
    return { count: list.length, cut: list.cut ?? 0, exact: tiers ? tiers.filter((t) => t < 2).length : null, items, blind: blindNote() };
  }

  // ---- pointer targets -------------------------------------------------------------------------
  /** May a ::before or ::after of el lie over it at (x, y), in its document's viewport? */
  function drawnOver(el, x, y) {
    const r = el.getBoundingClientRect();
    return ['::before', '::after'].some((pseudo) => {
      const cs = getComputedStyle(el, pseudo);
      if (cs.content === 'none' || cs.display === 'none' || cs.pointerEvents === 'none' || !/absolute|fixed/.test(cs.position) || Number(cs.zIndex) < 0) return false;
      const px = (...names) => names.reduce((sum, name) => sum + parseFloat(cs[name]), 0);
      const left = r.left + el.clientLeft + px('left', 'marginLeft');
      const top = r.top + el.clientTop + px('top', 'marginTop');
      const w = px('width', 'paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth');
      const h = px('height', 'paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth');
      // Where it is can't be told: it may be.
      if (cs.position === 'fixed' || getComputedStyle(el).position === 'static' || !Number.isFinite(left + top + w + h)
        || [cs.transform, cs.translate, cs.scale, cs.rotate].some((v) => v && v !== 'none') || transformed(el)) return true;
      return x >= left && x <= left + w && y >= top && y <= top + h;
    });
  }

  /**
   * Does a press at viewport point (x, y), where `hit` is on top, land in el? Also when el is
   * inside a component and what is on top is shown in it by a <slot>, unless that is (or is in) a
   * control of its own, or a blank layer over it (which may be one, by a listener).
   */
  function landsIn(el, hit, x, y) {
    if (!hit) return false;
    if (hit === el || composedContains(el, hit)) return true;
    const shownIn = (n) => {
      for (let i = 0; n && i < 5000; n = n.assignedSlot || upNode(n), i++) {
        if (n === el) return true;
        if (n.nodeType !== 1) continue;
        if (kindOf(n) || n.localName === 'label') return false;
        if (/absolute|fixed/.test(getComputedStyle(n).position) && !norm(textOf(n))) return false;
      }
      return false;
    };
    if (shownIn(hit)) return true;
    // Bare text in a slot: the element on top is then the component the text was given to.
    if (!hit.shadowRoot || !composedContains(hit, el)) return false;
    // (Or something the component draws over itself.)
    const o = docOffset(hit.ownerDocument);
    if (drawnOver(hit, x - o.x, y - o.y)) return false;
    const range = hit.ownerDocument.createRange();
    for (const t of hit.childNodes) {
      if (t.nodeType !== 3 || !t.assignedSlot || !shownIn(t.assignedSlot)) continue;
      range.selectNodeContents(t);
      for (const r of range.getClientRects()) {
        if (x - o.x >= r.left && x - o.x <= r.right && y - o.y >= r.top && y - o.y <= r.bottom) return true;
      }
    }
    return false;
  }

  /** Scroll el in, also when a scrolling box around it cuts it off (an option far down a list) while the viewport doesn't. */
  function scrollIn(el) {
    const r0 = el.getBoundingClientRect();
    if (!fullyVisible(el) || cutOff(clipBy(scrollers(el), r0), r0)) scrollIntoViewCentered(el);
  }

  /** Scroll the element into view and pick the point a user would click. late: see isLate. */
  function point(o) {
    const el = resolve(o);
    if (el.__error) return el;
    if (!plainDoc(el.ownerDocument)) return transformedError(el);
    const late = isLate(el);
    scrollIn(el);
    return { ...pointOf(el), row: o.act ? inRow(el) : '', late };
  }

  /** The point to press on el as things are now (no scrolling), in the page's viewport. */
  function pointOf(el) {
    const { hit, box, ...p } = measure(el);
    return { ...p, own: !!p.covered && !!hit && isPartOf(el, hit), foreign: foreignFrame(hit) };
  }

  const PRESSED = ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend'].map((e) => `on${e}`);
  /** Is there something on el itself by which it takes a press, although it is no control? */
  const takesPress = (el) => NO_CONTROL.has(kindOf(el)) || PRESSED.some((a) => el.hasAttribute(a));

  /** What would take a press on the dropdown el, at the point of pointOf(), before it does, as far as that can be told; or null. */
  function firstToTake(el) {
    const { hit } = measure(el);
    for (let n = hit, i = 0; n && n !== el && i < 5000; n = outward(n), i++) {
      const c = n.nodeType === 1 && (controlBy(n) ?? (takesPress(n) ? n : null));
      if (c) return c === el ? null : c;
    }
    const hand = (x) => getComputedStyle(x).cursor === 'pointer';
    return hit && hit !== el && hand(hit) && !hand(el) ? hit : null;
  }

  /**
   * Where to press a dropdown to open it (the mouse is not over it yet), and then, once it is, what has come up
   * there meanwhile that would take the press (came), like a button that clears it. (One that is there from the
   * start can be what opens it. But what came up once is remembered, also by its name and place, as pages make
   * such things anew: the mouse may be over it still.)
   */
  const firsts = new WeakMap(); // the dropdown → what was first to take a press there
  const cameUp = new WeakSet();
  const comers = []; // the same as [the dropdown's name, its name, left, top, width, height], the place from the dropdown's corner
  const comer = (el, x) => {
    const [a, b] = [el, x].map((e) => e.getBoundingClientRect());
    return [labelIn(el), labelIn(x), b.left - a.left, b.top - a.top, b.width, b.height];
  };
  const sameComer = (c) => (d) => c.every((v, i) => (i < 2 ? v === d[i] : Math.abs(v - d[i]) <= 2));
  function openPoint(o) {
    const p = point(o);
    if (!p.__error) firsts.set(resolve(o), firstToTake(resolve(o)));
    return p;
  }
  function openCheck(o) {
    const p = pointNow(o);
    if (p.__error) return p;
    const el = resolve(o);
    const first = firstToTake(el);
    const c = first && comer(el, first);
    const known = !!first && comers.some(sameComer(c));
    const came = !!first && (first !== firsts.get(el) || cameUp.has(first) || known);
    if (came) cameUp.add(first);
    if (came && !known) comers.push(c);
    return { ...p, came: p.covered && !p.own ? p.covered : came ? labelIn(first) : null };
  }

  /**
   * Does hit, which lies over the dropdown el, belong to it, like the value that Ant Design's shows? It is no
   * control, nor anything else that can be clicked by itself, and in a box with el that is hardly higher than el
   * and has no other. (Else it may be what covers a card.)
   */
  function isPartOf(el, hit) {
    if (controlAt(hit)) return false;
    let box = hit;
    let own = false; // is there something to click by itself on the way to the box?
    for (let i = 0; box && !composedContains(box, el); i++) {
      own ||= takesPress(box);
      box = i < 5 ? flatParent(box) : null;
    }
    if (own || !box || (getComputedStyle(hit).cursor === 'pointer' && ![box, el].some((x) => getComputedStyle(x).cursor === 'pointer'))) return false;
    const height = (x) => x.getBoundingClientRect().height;
    return !isRootEl(box) && height(box) <= 2 * Math.max(height(el), 20) && !hasOthers(box, el);
  }

  /** pointOf(), with what is on top there (hit) and the part of el that can be seen (box). */
  function measure(el) {
    const rects = [...el.getClientRects()].filter((x) => x.width > 0 && x.height > 0);
    if (!rects.length || !rendered(el)) {
      return ERR('no_element', say`${labelIn(el)} is not visible (hidden or zero size). Check it with find, or wait_for it to appear.`);
    }
    const d = el.ownerDocument;
    const framed = d !== document;
    const o = docOffset(d);
    const view = framed ? docClip(d) : viewport();
    const tr = rects.map((x) => shift(x, o));
    const rr = tr.find((x) => x.bottom > view.top && x.right > view.left && x.top < view.bottom && x.left < view.right) || tr[0];
    let box = meet(rr, view);
    // Aim at the part the scrolling boxes leave visible. If the calculation finds none (e.g. a
    // positioned element that escapes its box), keep the viewport part; but in a frame, the
    // frame's edge really does cut it off.
    const c = meet(box, shift(clipBy(scrollers(el), INF), o));
    if ((c.right > c.left && c.bottom > c.top) || framed) box = c;
    if (box.right <= box.left || box.bottom <= box.top) {
      return ERR('no_element', framed
        ? say`${labelIn(el)} could not be scrolled into view: its frame cuts it off.`
        : say`${label(el)} could not be scrolled into the viewport.`);
    }
    const x = (box.left + box.right) / 2;
    const y = (box.top + box.bottom) / 2;
    const hit = deepElementFromPoint(x, y);
    let covered = null;
    if (hit && !landsIn(el, hit, x, y)) {
      const viaLabel = el.labels && [...el.labels].some((l) => composedContains(l, hit));
      if (!viaLabel) covered = shortDesc(hit) + inFrame(hit);
    } else if (!hit && framed) covered = say`nothing that cctether can see`;
    const p = { x, y, desc: labelIn(el), covered, ref: ref(el), doc: docToken, framed, hit, box };
    return { ...p, ...(covered && onItsLabel(el)) };
  }

  /**
   * For a checkbox or a radio button with something else where it is: the place on its label, if that
   * is free. (Bootstrap's buttons to choose from: the real ones, unseen, all lie under the first label.)
   */
  function onItsLabel(el) {
    if (!el.labels || !TO_TICK.has(kindOf(el)) || isOff(el)) return null;
    for (const l of el.labels) {
      const m = measure(l);
      if (!m.__error && !m.covered && controlAt(m.hit) === el) return { x: m.x, y: m.y, hit: m.hit, box: m.box, covered: null };
    }
    return null;
  }

  /**
   * Right before pressing at (x, y), with no scrolling: is o.ref's element still the one on top
   * at that very point, and unchanged? (It may have moved a little under the mouse.)
   * { why: null } if so, else why not.
   */
  function pressCheck(o) {
    const el = resolve({ ref: o.ref, doc: o.doc });
    if (el.__error) return el;
    const p = pointOf(el);
    if (p.__error) return { why: say`it is no longer visible` };
    if (p.desc !== o.desc) return { why: say`it changed (now ${p.desc})` };
    const hit = deepElementFromPoint(o.x, o.y);
    if (hit && (landsIn(el, hit, o.x, o.y) || (!!el.labels && [...el.labels].some((l) => composedContains(l, hit))))) return { why: null };
    if (Math.abs(p.x - o.x) > 2 || Math.abs(p.y - o.y) > 2) return { why: say`it moved` };
    return { why: say`${hit ? shortDesc(hit) + inFrame(hit) : say`something cctether can't see`} came on top of it` };
  }

  /** Like point(), without scrolling: where the element is now (drag measures its end with it). */
  function pointNow(o) {
    const el = resolve(o);
    if (el.__error) return el;
    if (!plainDoc(el.ownerDocument)) return transformedError(el);
    return pointOf(el);
  }

  // ---- clicks on an element (SPEC §5.2) --------------------------------------------------------
  // A press belongs to the first control from what is on top at the point outwards. That one must be
  // the one that is meant, and not a link in a label, a button in the middle of a card, something
  // that shows up over a row under the mouse, or a bar that stays while the page scrolls.

  /** Kinds that kindOf only guesses, or that are no control to press. */
  const NO_CONTROL = new Set(['clickable', 'focusable', 'iframe', 'video', 'audio']);
  /** Is el certainly a control of its own? (A link in a text that can be edited is a part of the text.) */
  function isControl(el) {
    const kind = kindOf(el);
    return !!kind && !NO_CONTROL.has(kind) && !(el.isContentEditable && el.parentElement?.isContentEditable);
  }

  /** The node around n as things are shown: what is in a slot is in the component. */
  const outward = (n) => n.assignedSlot || upNode(n);
  /** The control that el is, or that it is the label of. */
  const controlBy = (el) => (isControl(el) ? el : el.localName === 'label' ? labelled(el) : null);

  /** The control a press on hit goes to, or null. */
  function controlAt(hit) {
    for (let n = hit, i = 0; n && i < 5000; n = outward(n), i++) {
      const c = n.nodeType === 1 && controlBy(n);
      if (c) return c;
    }
    return null;
  }

  /**
   * What a press at (x, y), where `hit` is on top, goes through on its way to el or to a label of
   * it: these elements, innermost first. null: it doesn't come to el.
   */
  function wayTo(el, hit, x, y) {
    const from = (to) => {
      const way = [];
      for (let n = hit, i = 0; n && i < 5000; n = outward(n), i++) {
        if (n === to) return way;
        if (n.nodeType === 1) way.push(n);
      }
      return null;
    };
    if (landsIn(el, hit, x, y)) return from(el) ?? [];
    for (const l of (hit && el.labels) || []) {
      const way = from(l);
      if (way) return way;
    }
    return null;
  }

  /** The other control in el (or in its label) that would take a press which goes this way, or null. */
  function takenBy(el, way) {
    for (const n of way) {
      const c = controlBy(n);
      if (c) return c === el || c === labelled(el) ? null : c;
    }
    return null;
  }

  const TO_FILL = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'select']);
  const TO_TICK = new Set(['checkbox', 'radio', 'switch', 'option', 'menuitemcheckbox', 'menuitemradio']);
  const BIG_PICTURE = 48;

  /** Can nobody see or click el? Such a field holds the value of a dropdown for its form (Material UI). */
  const outOfReach = (el) => getComputedStyle(el).pointerEvents === 'none' && !el.checkVisibility({ opacityProperty: true, checkOpacity: true });

  /** Is there another control in el than c (and what is in it, or around it)? */
  function hasOthers(el, c) {
    let n = 0;
    const inner = c.ownerDocument === el.ownerDocument ? [] : [c.ownerDocument.documentElement];
    for (const root of [el, ...inner]) {
      for (const d of allInside(root)) {
        if (++n > 5000) return true;
        if (isControl(d) && !composedContains(c, d) && !composedContains(d, c) && rendered(d) && !outOfReach(d)) return true;
      }
    }
    return false;
  }

  /**
   * Is c the only thing in el that text goes into? A click there only puts the cursor in it, whatever small buttons
   * are next to it (to clear a search box, to count a number up).
   */
  function onlyField(el, c) {
    const takes = (x) => ['field', 'date', 'rich'].includes(typingKind(x).kind);
    if (!takes(c) || c.ownerDocument !== el.ownerDocument) return false;
    let n = 0;
    for (const d of allInside(el)) {
      if (++n > 5000 || (isControl(d) && !composedContains(c, d) && takes(d) && rendered(d))) return false;
    }
    return true;
  }

  /**
   * Are el and the control c in it one thing to whoever clicks: a box and the field in it, or a
   * wrapper (a menu entry, a component) around the one control that says all that it says?
   */
  function oneThing(el, c) {
    const kinds = [kindOf(el), kindOf(c)];
    if ([TO_FILL, TO_TICK].some((set) => kinds.every((k) => set.has(k)))) return true;
    if (el.localName === 'label' && labelled(el)) return false;
    const name = accName(c);
    const given = textOfIds(el, el.getAttribute('aria-labelledby') || '') || norm(el.getAttribute('aria-label'));
    if (given && given !== name) return false;
    const text = norm(textOf(el));
    if (text && text !== name && !shows(c, text)) return false;
    const picture = (x) => { const r = x.getBoundingClientRect(); return r.width >= BIG_PICTURE && r.height >= BIG_PICTURE && !composedContains(c, x); };
    return ![...el.querySelectorAll('img,svg,canvas,video')].some(picture) && !hasOthers(el, c);
  }

  const ENTRIES = new Set(['menuitem', 'tab', 'treeitem', 'option']);
  /**
   * Is c the link that the entry el of a menu, a row of tabs or a tree is there for? The only
   * control in it, with most of its words: next to it is a number or a mark, and nothing happens there.
   */
  const leadsTo = (el, c) => ENTRIES.has(kindOf(el)) && kindOf(c) === 'link'
    && accName(c).length * 2 >= norm(textOf(el)).length && !hasOthers(el, c);

  /**
   * Where else in the part of el that can be seen a press goes to el itself, not to a control in it
   * like c, which has its middle: { x, y }, or { all }: whether c is everywhere that el is.
   */
  function freeSpot(el, box, c) {
    const [w, h] = [box.right - box.left, box.bottom - box.top];
    const at = (fx, fy) => [
      Math.max(box.left + Math.min(8, w / 4), Math.min(box.right - Math.min(8, w / 4), box.left + w * fx)),
      Math.max(box.top + Math.min(8, h / 4), Math.min(box.bottom - Math.min(8, h / 4), box.top + h * fy)),
    ];
    const spots = [[0, 0.5], [1, 0.5], [0.5, 0], [0.5, 1], [0, 0], [1, 0], [0, 1], [1, 1], [0.25, 0.5], [0.75, 0.5]];
    // An entry of a tree holds the entries under it: the part that is its own is at the top.
    if (kindOf(c) === kindOf(el)) spots.unshift([0.5, 0], [0.25, 0]);
    let maybe = null; // free, but on something that may be a control (a star with a script)
    let all = true;
    for (const [fx, fy] of spots) {
      const [x, y] = at(fx, fy);
      const way = wayTo(el, deepElementFromPoint(x, y), x, y);
      if (!way) continue;
      const taken = takenBy(el, way);
      if (taken !== c) all = false;
      if (taken) continue;
      if (!way.some(kindOf)) return { x, y };
      maybe ??= { x, y };
    }
    return maybe ?? { all };
  }

  /**
   * What lies over el at `hit` and doesn't scroll with the page: a fixed or sticky bar, a dialog,
   * something in the browser's top layer. { bar, mayClear }: whether scrolling can bring el out from
   * under it. null: something else.
   */
  function barOver(el, hit, x) {
    let bar = null;
    let mayClear = true;
    for (let n = hit, i = 0; n && i < 5000; n = outward(n), i++) {
      if (n.nodeType !== 1) continue;
      if (composedContains(n, el)) break;
      const onTop = n.matches(ON_TOP);
      if (onTop || n.getAttribute('aria-modal') === 'true') mayClear = false;
      if (onTop || isDialog(n) || /fixed|sticky/.test(getComputedStyle(n).position)) bar = n;
    }
    if (!bar) return null;
    // In something fixed only what scrolls in there can move el (the body of a dialog, under its own buttons).
    const boxed = scrollers(el).length > 0;
    for (let p = el; p && mayClear; p = parentX(p)) if (getComputedStyle(p).position === 'fixed' && (p === el || !boxed)) mayClear = false;
    if (mayClear) { // Is it also where el would come to?
      const c = meet(viewport(), shift(clipBy(scrollers(el), INF), docOffset(el.ownerDocument)));
      const there = deepElementFromPoint(x, (c.top + c.bottom) / 2);
      if (there && composedContains(bar, there)) mayClear = false;
    }
    return { bar, mayClear };
  }

  /**
   * Is the link c only a preview of what the link `from` leads to: it lies over all of `box`, leads
   * to the same web page, and says nothing that el doesn't? Sites lay one over a thumbnail under
   * the mouse. (The address alone doesn't tell: "Delete" may have the one of the entry.) led: where
   * `from` led to before the mouse came: a page can change that at the same time.
   */
  function previews(c, from, el, box, hit, led = from?.href) {
    if (c.localName !== 'a' || from?.localName !== 'a' || c.href !== led || !/^https?:/.test(c.href)) return false;
    const page = (url) => url.split('#')[0];
    if (page(c.href) === page(c.ownerDocument.URL)) return false;
    const says = (n) => [norm(textOf(n)), accName(n)];
    const known = [...says(el), ...says(from)].join(' ').toLowerCase();
    if (!says(c).every((t) => known.includes(t.toLowerCase()))) return false;
    return [c, hit].some((n) => {
      const r = topRect(n);
      return r.left <= box.left + 2 && r.top <= box.top + 2 && r.right >= box.right - 2 && r.bottom >= box.bottom - 2;
    });
  }

  /** The link el is in or is, or null. */
  function linkAround(el) {
    let n = el;
    while (n && !(n.localName === 'a' && n.hasAttribute('href'))) n = parentOf(n);
    return n;
  }
  const hrefOf = (el) => linkAround(el)?.href ?? null;

  /** el and what is around it (as shown), up to something that takes up half of the viewport. */
  function* nearby(el) {
    for (let n = el, i = 0; n && i < 5000; n = outward(n), i++) {
      if (n.nodeType !== 1) continue;
      const r = n.getBoundingClientRect();
      if (isRootEl(n) || r.width * r.height > (vw() * vh()) / 2) return;
      yield n;
    }
  }

  /** Can c be seen, or is it just being faded in? (Buttons that a row shows under the mouse are often there all the time, transparent.) */
  function shownNow(c) {
    return c.checkVisibility({ opacityProperty: true, checkOpacity: true }) || fades(c);
  }
  const fades = (c) => [...nearby(c)].some((n) => n.getAnimations().some((a) => a.transitionProperty === 'opacity' || a.animationName));

  /**
   * Wait until the frames o.frames of other sites are drawn where they are. A tab in the background has
   * to begin drawing first: until then Chrome doesn't know what is where in it, and what the mouse does
   * there gets lost. (Measured with a window: right after loading all of it is lost with 0.15 s, none
   * with 0.35 s.) If the page moves one meanwhile, that much longer again, but no more than 1.5 s in all.
   */
  async function foreignDrawn(o) {
    const places = () => o.frames.map((n) => refEl(n)?.getBoundingClientRect()).map((r) => r && [r.x, r.y, r.width, r.height]).join('|');
    const end = performance.now() + 1500;
    let was = null;
    for (let i = 0, since = 0; (i < 5 || performance.now() - since < 400) && performance.now() < end; i++) {
      const now = places();
      if (now !== was) [was, i, since] = [now, 0, performance.now()];
      await nextFrame();
    }
    return true;
  }
  /** For foreignDrawn: the number of the frame (or PDF) that el is, if cctether can't look into it (else el would be something in it). */
  const foreignFrame = (el) => (isFrameEl(el) || showsPdf(el) ? ref(el) : 0);

  /** The next frame, or 200 ms without one. By then a page's scripts have done what they do when the mouse arrives. */
  const nextFrame = () => new Promise((r) => {
    requestAnimationFrame(r);
    setTimeout(r, 200);
  });

  /**
   * After the mouse left: wait until the control o.ctl can't be seen any more. If it is still there
   * after a while, it is there without the mouse, too. (Many menus stay 0.3 s after the mouse has gone.)
   */
  async function clickAway(o) {
    for (const until = performance.now() + 700; performance.now() < until;) {
      await nextFrame();
      const c = o.doc === docToken ? refEl(o.ctl) : null;
      if (!c || !c.checkVisibility({ opacityProperty: true, checkOpacity: true, visibilityProperty: true })) break;
    }
    return true;
  }

  /** After the mouse came back: wait until the element o.ref can be seen again, if it does. */
  async function clickBack(o) {
    for (const until = performance.now() + 500; performance.now() < until;) {
      await nextFrame();
      const el = o.doc === docToken ? refEl(o.ref) : null;
      if (!el || rendered(el)) break;
    }
    return true;
  }

  /** A point on what the mouse is on now ({ x, y }), or null. */
  function mouseSpot() {
    let on = null;
    for (let d = document; d;) {
      const n = [...d.querySelectorAll(':hover')].at(-1);
      on = n ?? on;
      d = n && (isFrameEl(n) ? frameDoc(n) : n.shadowRoot);
    }
    if (!on) return null;
    const r = topRect(on);
    const [x, y] = [(r.left + r.right) / 2, (r.top + r.bottom) / 2];
    const hit = deepElementFromPoint(x, y);
    return hit && composedContains(on, hit) ? { x, y } : null;
  }

  /** How a message names a control that Claude may want instead. */
  const named = (c) => say`${labelIn(c)} (ref ${tell(c)})`;
  const ifMeant = () => say`If you mean that one, click it by its ref.`;

  const isOff = (el) => disabled(el) || el.getAttribute('aria-disabled') === 'true';
  /** Is el disabled, and what is around it gets the clicks (pointer-events: none, as many sites do for that)? */
  const letsThrough = (el, hit) => isOff(el) && !!hit && composedContains(hit, el);

  /**
   * Where to click el: like point(), and so that el itself gets the click. A bar that lies over it
   * is avoided by scrolling once more; if another control has its middle, another spot of it is
   * taken. Further fields of the answer:
   * - refuse: why there is no such place (then nothing may be pressed);
   * - ctl: the control a press there goes to (its number), and rival: its name if that is another
   *   one than el (it lies over el, or is the one in a container);
   * - other: what is known of that other one: { seen, near, back }: whether it
   *   can be seen, whether the mouse is there already (so it may be there only because of that), and
   *   where to put the mouse to have things as they are now;
   * - cx, cy: el's middle, to tell whether it has moved; href: where a link there leads;
   * - note: what the result has to add;
   * - off: covered only names what is around it, as it is disabled and lets clicks through.
   */
  function clickPoint(o) {
    const el = resolve(o);
    if (el.__error) return el;
    if (!plainDoc(el.ownerDocument)) return transformedError(el);
    const late = isLate(el);
    scrollIn(el);
    let m = measure(el);
    if (m.__error) return m;
    let over = m.covered ? barOver(el, m.hit, m.x) : null;
    const scrolled = !!over?.mayClear;
    if (scrolled) {
      scrollIntoViewCentered(el);
      m = measure(el);
      if (m.__error) return m;
      over = m.covered ? barOver(el, m.hit, m.x) : null;
    }
    const { hit, box, ...p } = m;
    const ctl = controlAt(hit);
    const whole = o.text != null || o.query?.text != null ? pressable(el) : null;
    const within = whole && whole !== el && isControl(whole) && !shownBy(whole).includes(shownBy(el)[0]) ? label(whole) : '';
    const holds = o.ref != null && o.doc == null ? hold(o.ref) : null;
    const out = { ...p, within, held: holds, late, ctl: ctl && ref(ctl), leads: ctl?.href, rival: null, other: null, cx: p.x, cy: p.y, href: hrefOf(el), refuse: null, note: '', off: false, foreign: foreignFrame(hit) };
    const other = () => ({ seen: shownNow(ctl), near: [el, ctl].some((n) => [...nearby(n)].some((x) => x.matches(':hover'))), back: mouseSpot() });
    if (p.covered) {
      out.off = letsThrough(el, hit);
      if (over && (isFrameEl(hit) || (ctl && composedContains(over.bar, ctl)))) {
        const what = isFrameEl(hit) ? say`and what gets the click in there can't be told` : say`and ${named(ctl)} in it would get the click`;
        out.refuse = say`Did not click ${p.desc}: ${tagDesc(over.bar)} lies over it${scrolled ? say`, also after scrolling` : ''}, ${what}. `
          + say`Close or move what covers it first (look at a screenshot).${isFrameEl(hit) ? '' : say` ${ifMeant()}`}`;
      } else if (ctl && !composedContains(ctl, el) && !previews(ctl, linkAround(el), el, box, hit)) {
        out.rival = named(ctl);
        out.other = other();
      }
      return out;
    }
    const taken = takenBy(el, wayTo(el, hit, p.x, p.y) ?? []);
    if (!taken || oneThing(el, taken)) return out;
    const field = labelled(el);
    if (!leadsTo(el, taken) && (field || (kindOf(el) && !isFrameEl(el)) || getComputedStyle(el).cursor === 'pointer')) { // something to click itself
      const spot = freeSpot(el, box, taken);
      if (spot.x != null) {
        const at = controlAt(deepElementFromPoint(spot.x, spot.y));
        return { ...out, x: spot.x, y: spot.y, ctl: at && ref(at), leads: at?.href, note: say`Not in its middle, as ${labelIn(taken)} is there.` };
      }
      // A link stretched over all of a card is what any click on the card gets.
      if (field || !spot.all || kindOf(taken) !== 'link') {
        out.refuse = say`Did not click ${p.desc}: ${named(taken)} in it would get the click, and there is no free spot next to that. ${ifMeant()}`;
        return out;
      }
    } else if (kindOf(taken) !== 'link' && hasOthers(el, taken) && !onlyField(el, taken)) {
      out.refuse = say`Did not click ${p.desc}: it holds several controls, and ${named(taken)} in its middle would get the click. ${ifMeant()} Else pass the ref of the right one (read_page with mode "interactive" lists them).`;
      return out;
    }
    out.note = say`${labelIn(taken)} in it got the click.`;
    out.rival = named(taken);
    out.other = other();
    return out;
  }

  /**
   * The element at hit that el, which has gone, was made anew as: at the same place, described the
   * same, and if it is a link, to the same address (o.cx, o.cy, o.desc, o.href). Some pages make a
   * button or a list anew when the mouse arrives.
   */
  function madeAnew(o, hit) {
    for (let n = hit, i = 0; n && i < 50 && !isRootEl(n); n = parentX(n), i++) {
      const r = topRect(n);
      if (Math.abs((r.left + r.right) / 2 - o.cx) > 2 && Math.abs((r.top + r.bottom) / 2 - o.cy) > 2) continue; // (a quick look first)
      const now = labelIn(n) === o.desc ? measure(n) : null;
      if (now && !now.__error && Math.abs(now.x - o.cx) <= 2 && Math.abs(now.y - o.cy) <= 2 && hrefOf(n) === (o.href ?? null)) return n;
    }
    return null;
  }

  /**
   * After the mouse went to o.x, o.y and right before the press, with no scrolling: does the click
   * still go where clickPoint (whose answer o is) said it would? { why } if not. { moved: true }: the element
   * isn't there any more, measure again. Else covered (what gets the click if something is over it)
   * and off (it is disabled). o.strict: nothing may be over it. o.query: what the element was chosen by,
   * if by its row: that must still lead to it. row: the row it is in, for the result.
   */
  async function clickCheck(o) {
    await nextFrame();
    // Something on its way (a menu that slides in) would be elsewhere by the time of the press: let it arrive.
    for (let was = o.cx != null && [o.cx, o.cy], until = performance.now() + 500; was && performance.now() < until;) {
      const el = o.doc === docToken ? refEl(o.ref) : null;
      const m = el && rendered(el) ? measure(el) : null;
      if (!m || m.__error || (Math.abs(m.x - was[0]) <= 2 && Math.abs(m.y - was[1]) <= 2)) break;
      was = [m.x, m.y];
      await nextFrame();
      cache = {};
    }
    const el = resolve({ ref: o.ref, doc: o.doc, query: o.query });
    const facts = held.get(o.query?.held);
    /** All is well: look once more as the press on this one comes (guardPress), and say so. */
    const go = (on, more) => {
      if (o.query) {
        chosen = { op: o.op, el: on, ctl, hit, face: faceOf(on, ctl), over: !!more.covered, off: isOffHere(on, ctl), first: o.first, raw: rawOf(on), row: o.query.row, byText: o.query.text != null, saidAt: cache.saidAt ?? [], facts: facts ?? rowFacts(on), end: null };
        guardPress(1, o);
      }
      return { covered: null, ...more };
    };
    if (el.__error && o.query?.row != null && o.doc === docToken && !refEl(o.ref)) return { why: say`the page made it anew` };
    if (el.__error && (o.doc !== docToken || o.query?.row != null || refEl(o.ref))) return el;
    const hit = deepElementFromPoint(o.x, o.y);
    const ctl = controlAt(hit);
    const same = !!ctl && ref(ctl) === o.ctl;
    const what = hit ? shortDesc(hit) + inFrame(hit) : own('something cctether can\'t see');
    if (el.__error || !rendered(el)) {
      if (!o.strict) {
        const now = madeAnew(o, hit);
        if (now && otherRow(facts, now)) return { why: say`the page put something else there` };
        if (now && !takenBy(now, wayTo(now, hit, o.x, o.y) ?? [])) return go(now, { off: isOff(now) });
        // (Still the same control: e.g. one text of a button takes the place of another.)
        if (same && !(facts && otherRow(facts, ctl))) return go(ctl, { covered: what, off: isOff(ctl) });
      }
      return { why: say`it went away (${what} is there now)` };
    }
    const m = measure(el);
    const way = wayTo(el, hit, o.x, o.y);
    const from = refEl(o.ctl);
    const led = from ? o.leads : o.href;
    const newOne = (c) => (ref(c) !== o.ctl || (o.other?.seen === false && shownNow(c))) && !(m.box && previews(c, from ?? linkAround(el), el, m.box, hit, led));
    const would = (c, how) => ({ why: say`${named(c)} ${how}`, meant: ifMeant() });
    if (way) {
      const taken = takenBy(el, way);
      if (taken && newOne(taken)) return would(taken, say`showed up in it`);
      const desc = labelIn(el);
      if ((o.strict && desc !== o.desc) || (o.query?.row != null && desc !== o.first.desc)) return { why: say`it changed (now ${desc})` };
      if (o.query?.row != null && hrefOf(el) !== (o.first.href ?? null)) return { why: say`it leads somewhere else now` };
      return go(el, { row: inRow(el), off: isOffHere(el, ctl) });
    }
    if (m.__error || Math.abs(m.x - o.cx) > 2 || Math.abs(m.y - o.cy) > 2) return { moved: true };
    if (o.strict) return { why: say`${what} came on top of it` };
    if (ctl && !composedContains(ctl, el) && newOne(ctl)) return would(ctl, say`came on top of it`);
    return go(el, { covered: what, off: letsThrough(el, hit) });
  }

  // Between that last look and the press the page can still change (some 10 ms). So for an element chosen by
  // its row, or by its number in one, this looks once more as the press arrives: a listener on the window, in the
  // capture phase, comes before all of the page's except those of the same kind. Is the element not the one
  // any more, the page gets nothing of the press. Once the page has got the first of it, it may change the row
  // itself (mark it, open a menu); then only another record in that row keeps the rest from the page.
  // One guard is for one press (of two or three, each has its own: pressAgain).
  const PRESS = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'auxclick', 'contextmenu', 'dblclick'];
  let guard = null;
  /**
   * What the clicks of this call are for, as it was at the last look before the first of them: op (the number of the call), el, ctl (the control
   * that gets a press on it), hit (what is on top there), over (that may be something else than el), off (el is disabled), first (its name and
   * address when it was chosen), raw (all its texts), face (what it and ctl say and show), row (what it was chosen by, or null: by its number), byText (and by a text), saidAt (the nodes that
   * say row, and all that each says), facts (what tells its row from others), end (why no more clicks may come).
   */
  let chosen = null;

  /** All that el says, shown or not: a button may show another of its texts while it is pressed. */
  const rawOf = (el) => JSON.stringify([el.textContent.slice(0, 5000), el.value, ...['aria-label', 'title', 'alt', 'aria-labelledby'].map((a) => el.getAttribute(a))]);

  /** What el, and the control ctl that gets a press on it, say and show now. */
  const faceOf = (el, ctl) => JSON.stringify([el, ctl].map((n) => n && [labelIn(n), hrefOf(n),
    n.localName === 'input' && /^(button|submit|reset)$/.test(n.type) ? norm(n.value) : shownBy(n)[0]]));
  /** Does a press on el, where ctl gets it, do nothing? */
  const isOffHere = (el, ctl) => isOff(el) || (!!ctl && isOff(ctl));

  /** Why a press that lands on `hit` now (path: what it goes through; down: it has begun) isn't for what was chosen, or null. */
  function notChosen(c, hit, path, { x, y }, down) {
    const OTHER = say`something else came to that place`;
    const isIt = (n) => labelIn(n) === c.first.desc && hrefOf(n) === (c.first.href ?? null);
    // (Where the text of a component stands in a slot, a point finds only the component, but an event the button in it.)
    const top = deepElementFromPoint(x, y);
    const ctl = controlAt(path.includes(top) ? top : hit);
    if (!c.el.isConnected) { // made anew, just so? (Chosen by its row, it has to be found again.)
      const now = c.row == null && path.find((n) => n.nodeType === 1 && isIt(n));
      return now && !otherRow(c.facts, now) && (!ctl || ctl === now || composedContains(ctl, now)) ? null : OTHER;
    }
    if (ctl !== c.ctl) return OTHER;
    if (!path.includes(c.el) && !wayTo(c.el, hit, x, y) && !(c.over && path.includes(c.hit))) return OTHER;
    if (otherRow(c.facts, c.el)) return say`the page put another row there`;
    const ANOTHER = say`the page put something else there`;
    // Before a further click, all has to be as it was: "Confirm" may have taken the place of "Delete" with the first one.
    if (!down && faceOf(c.el, c.ctl) !== c.face) return ANOTHER;
    if (c.row == null) return null;
    if (down && !isIt(c.el) && (rawOf(c.el) !== c.raw || hrefOf(c.el) !== (c.first.href ?? null))) return ANOTHER;
    const said = stillSaid(c);
    // (Words may have come right beside it, too. While the page hides it, as in a row that has the focus, something else may be in its place.)
    const inSight = ({ n }) => (n.nodeType === 3 ? isShown(n) : n.isConnected && rendered(n));
    const instead = ([{ n }]) => {
      let box = n.nodeType === 1 ? n : parentOf(n);
      while (box && !rendered(box) && !box.matches(ROW)) box = flatParent(box);
      return !!box && !box.matches(ROW) && !!linesIn(box, { leave: (k) => k === c.el || isButton(k) })?.length;
    };
    const ok = said === null || (said && !down && c.saidAt.some((l) => l.every(inSight))) ? saysRow(c) : said && (down || !c.saidAt.some(instead));
    return ok ? null : ANOTHER;
  }
  /** All that a node says by itself. */
  const sayingOf = (n) => (n.nodeType === 3 ? norm(n.data) : n.localName === 'select' || isField(n) ? fieldText(n) : rawOf(n));
  /** Does what said c.row still say it, in the row of c.el? null: it is gone, or empty. loose: words may have come to it ("disk-1 selected"). */
  function stillSaid(c, loose) {
    const low = norm(c.row).toLowerCase();
    const r = rowAround(c.el);
    const parts = r ? partsOfRow(r) : [];
    let any = null;
    for (const said of c.saidAt) {
      if (!said.every(({ n }) => n.isConnected && parts.some((x) => showsIn(x, n.nodeType === 1 ? n : parentOf(n))))) continue;
      const now = said.map(({ n }) => sayingOf(n));
      if (!now.some(Boolean)) continue;
      const { n } = said[0];
      if (said.every((x, i) => now[i] === x.was)) return true;
      if (n.nodeType === 1) any = n.localName === 'select' || isField(n) ? fieldSays(n, low) : shownBy(n)[0]?.toLowerCase() === low;
      else any = !!loose && said.length === 1 && now[0].toLowerCase().startsWith(`${low} `);
      if (any) return true;
    }
    return any;
  }
  /** The same, looked for anew in that row: does the row that c.el is in say c.row, as all of a cell or line? */
  function saysRow(c) {
    const low = norm(c.row).toLowerCase();
    const r = rowAround(c.el);
    const parts = r ? partsOfRow(r) : [];
    const targets = new Set(c.byText ? [c.el, ...(c.el.labels ?? [])] : []);
    return !!placesOf(low, targets, parts)?.some((p) => parts.includes(p.row) && !notOfRow(c.el, p, low, targets));
  }

  /** Watch the nth press on what is chosen, at o.x, o.y with o.button (0, 1 or 2). */
  function guardPress(nth, o) {
    const c = chosen;
    unguard();
    // (What goes into a frame of another site, or a plug-in, isn't seen here.)
    const blind = [c.el, c.hit].some((n) => n && /^(iframe|frame|object|embed)$/.test(n.localName));
    const g = guard = { op: c.op, nth, blind, stopped: null, late: false, begun: false, expired: false, off: null, timer: 0 };
    const changed = () => c.el.isConnected && (otherRow(c.facts, c.el) || (c.row != null && stillSaid(c, true) === false));
    const last = o.button !== 0 ? 'auxclick' : nth === 2 ? 'dblclick' : 'click';
    const hear = (e) => {
      if (!e.isTrusted) return;
      // Somewhere else, or with another button, it is no part of this press but a click of the user's own.
      if (e.type === 'contextmenu' ? o.button !== 2 && !(o.button === 0 && o.control) : e.button !== o.button) return; // (Control + click opens a menu on a Mac)
      cache = {};
      const d = e.view?.document;
      const at = d && plainDoc(d) ? docOffset(d) : null;
      if (at && (Math.abs(e.clientX + at.x - o.x) > 2 || Math.abs(e.clientY + at.y - o.y) > 2)) return;
      if (!g.begun) {
        if (!/down$/.test(e.type)) return;
        g.begun = true;
        const path = e.composedPath();
        g.stopped = notChosen(c, path[0]?.nodeType === 1 ? path[0] : null, path, o, true);
        clearTimeout(g.timer);
        g.timer = setTimeout(g.off, 1000); // (a dialog may come before the rest)
      } else if (e.type === 'pointerdown') { // the next one already
        g.off();
        return;
      } else if (!g.stopped && !/up$/.test(e.type) && changed()) {
        g.late = true;
        g.stopped = say`the page put another row there`;
      }
      cache = {};
      if (g.stopped) { e.stopImmediatePropagation(); e.preventDefault(); }
      if (e.type === last && !g.stopped) g.off(); // (after a right click, a menu may be still to come: pressed() is called soon)
    };
    // In all frames, those that don't show yet too: one may come over el.
    const wins = new Set([window, ...allDocs().map((d) => d.defaultView).filter(Boolean)]);
    for (const w of wins) for (let i = 0; i < w.length && wins.size < 200; i++) try { if (w[i].document) wins.add(w[i]); } catch { /* another site's */ }
    const each = (how) => { for (const w of wins) for (const t of PRESS) try { w[how](t, hear, true); } catch { /* another site's by now */ } };
    g.off = () => { each('removeEventListener'); wins.clear(); clearTimeout(g.timer); };
    each('addEventListener');
    g.timer = setTimeout(() => { g.expired = true; g.off(); }, 2000);
  }
  /**
   * After the presses of the call op, and to take the guard away: { why, late } if it kept the press, or (late) the rest
   * of it, from the page; { unseen } if it saw nothing of it; { ok }; null: it can't tell.
   */
  function pressed(op) {
    if (chosen?.op === op) chosen = null; // (nothing of the page is kept)
    return guard?.op === op ? unguard() : null;
  }
  function unguard() {
    if (!guard) return null;
    const { off, stopped, late, begun, blind, expired } = guard;
    off();
    guard = null;
    if (stopped) return { why: stopped, late };
    if (begun || blind) return { ok: true };
    return expired ? null : { unseen: true };
  }
  /**
   * Before the nth click of several: { why } if it would not go where the first one went (none: the page has got nothing yet), { gone } if the page
   * has gone, else {}. It may be asked twice: a no stays a no. o: { op, doc, nth, x, y, button }.
   */
  function pressAgain(o) {
    const c = chosen;
    if (o.doc !== docToken || c?.op !== o.op) return { gone: true };
    const why = () => {
      if (guard?.nth !== o.nth) {
        const was = unguard();
        if (was?.why) return { why: was.why, none: !was.late && o.nth === 2 };
        if (!was?.ok) return { why: say`as far as cctether can see, the click before did not get there` };
      }
      const hit = deepElementFromPoint(o.x, o.y);
      if (c.off && !isOffHere(c.el, c.ctl)) return { why: say`it was disabled before, and isn't now` }; // (this would be the first click it gets)
      const path = [];
      for (let n = hit, i = 0; n && i < 5000; n = outward(n), i++) path.push(n);
      if (!rendered(c.el)) return { why: say`it went away` };
      const other = notChosen(c, hit, path, o);
      return other && { why: other };
    };
    c.end ??= why();
    if (c.end) { unguard(); return c.end; }
    guardPress(o.nth, o);
    return {};
  }

  // ---- drag ------------------------------------------------------------------------------------
  // drag (tools/input.js) moves the real mouse; when the page turns that into HTML drag and drop,
  // these note what happened, for the result. Only trusted events count.
  let dragSeen = null;
  const nodeEl = (t) => (t && t.nodeType === 1 ? t : t?.parentElement ?? null);

  function dragWatch() {
    dragUnwatch();
    const st = { start: null, drop: null, ended: false, effect: null, offs: [] };
    for (const d of allDocs()) {
      const w = d.defaultView;
      if (!w) continue;
      const on = (type, fn) => {
        const h = (e) => { if (e.isTrusted) fn(e); };
        w.addEventListener(type, h, true);
        st.offs.push(() => w.removeEventListener(type, h, true));
      };
      on('dragstart', (e) => { const el = nodeEl(e.target); if (el && !st.start) st.start = labelIn(el); });
      on('drop', (e) => { const el = nodeEl(e.target); if (el) st.drop = labelIn(el); });
      on('dragend', (e) => { st.ended = true; st.effect = e.dataTransfer?.dropEffect ?? null; });
    }
    dragSeen = st;
    return true;
  }

  function dragUnwatch() {
    for (const off of dragSeen?.offs ?? []) { try { off(); } catch { /* frame gone */ } }
    dragSeen = null;
  }

  /** What the page did with the drag (null if not watching), and stop watching. */
  function dragResult() {
    const st = dragSeen;
    dragUnwatch();
    return st && { start: st.start, drop: st.drop, ended: st.ended, effect: st.effect };
  }

  /** What is at a viewport point. was: what atCheck has to know of the control that a press there goes to. */
  function at(o) {
    const W = vw();
    const H = vh();
    if (o.x < 0 || o.y < 0 || o.x >= W || o.y >= H) {
      return ERR('bad_args', say`(${o.x}, ${o.y}) is outside the viewport, which is ${W}×${H} CSS pixels. Scroll first, or use ref/selector.`);
    }
    const hit = deepElementFromPoint(o.x, o.y);
    const ctl = controlAt(hit);
    const was = { doc: docToken };
    if (ctl) {
      const { x: cx, y: cy } = measure(ctl);
      Object.assign(was, { ctl: ref(ctl), seen: shownNow(ctl), desc: labelIn(ctl), cx, cy, href: hrefOf(ctl) });
    }
    return { desc: hit ? labelIn(hit) : own('nothing'), vw: W, vh: H, off: !!ctl && isOff(ctl), foreign: foreignFrame(hit), was };
  }

  /**
   * After the mouse went to the point o.x, o.y and right before a press there: is that still for what
   * at() found (o.was)? { why, new } if a control has come up there with the mouse, as a row's "Delete" does:
   * nobody can have meant that one, unless a picture has shown it. That is: the point is one of a picture
   * that shows it there (o.shot, its record: the buttons of a player hide again after a moment), or this
   * was said of it before, and a picture since then shows it where it is now (o.meant, see pictureTaken).
   * o.not: one that this was said of and that no picture has shown since, { ref, desc, x, y (the point), at
   * (its place) }. Either may have been made anew by the page: then it is one described the same in the same
   * place; the "Delete" of another row is not. Else what is there now, as from at(), and note: which control
   * has given way to something that is none.
   */
  async function atCheck(o) {
    await nextFrame();
    const { was } = o;
    if (was.doc !== docToken) return ERR('stale_ref', say`The page navigated or reloaded in the meantime, so cctether did not click. Take a screenshot first.`);
    const now = at(o);
    if (now.__error) return now;
    const hit = deepElementFromPoint(o.x, o.y);
    const ctl = controlAt(hit);
    if (!ctl) return { ...now, note: was.ctl ? say`Before the mouse arrived, ${was.desc} was there.` : '' };
    const old = refEl(was.ctl);
    const pictured = shotMarks.get(o.shot)?.shown.get(ctl);
    const place = pageRect(ctl);
    const anew = (c) => !refEl(c.ref) && labelIn(ctl) === c.desc;
    const isNot = (c) => ref(ctl) === c.ref || (anew(c) && (sameRect(place, c.at) || (Math.abs(o.x - c.x) <= 2 && Math.abs(o.y - c.y) <= 2)));
    const isMeant = (c) => (ref(ctl) === c.ref || anew(c)) && sameRect(place, c.at) && shownNow(ctl);
    const same = () => {
      if (pictured && shownNow(ctl) && sameRect(place, pictured)) return true;
      if (o.not && isNot(o.not)) return false;
      if (o.meant && isMeant(o.meant)) return true;
      if (ctl === old) return was.seen || !shownNow(ctl);
      if (!old || !rendered(old)) return madeAnew(was, hit) === ctl;
      const m = measure(old);
      return !m.__error && previews(ctl, linkAround(old), old, m.box, hit, was.href);
    };
    return same() ? { ...now, note: '' } : { why: say`${named(ctl)} came up there with the mouse`, meant: ifMeant(), new: { ref: ref(ctl), desc: labelIn(ctl), at: place } };
  }

  /**
   * The boxes around el that nothing of el is drawn outside of, innermost first, for clipBy: x and y say in
   * which direction. scrolls: whether the user can scroll it there, too. (Unlike scrollers() this is about
   * what can be seen: also boxes that never scroll.)
   */
  function cutters(el) {
    const out = [];
    for (const [p, cs] of holders(el)) {
      if (/^(inline|table-(row|column|\w+-group))$/.test(cs.display)) continue;
      const all = /paint|strict|content/.test(cs.contain) || cs.contentVisibility === 'auto';
      const [x, y] = [all || cs.overflowX !== 'visible', all || cs.overflowY !== 'visible'];
      if (!x && !y) continue;
      const scrolls = (overflow, inner, room) => SCROLLS_AUTO.test(overflow) && inner > room + 1;
      out.push({ el: p, x, y, scrolls: { x: scrolls(cs.overflowX, p.scrollWidth, p.clientWidth), y: scrolls(cs.overflowY, p.scrollHeight, p.clientHeight) } });
    }
    return out;
  }
  /** Does the part c of rect r have anything to see in it? */
  const visiblePart = (c, r) => c.right - c.left >= Math.min(1, r.right - r.left) && c.bottom - c.top >= Math.min(1, r.bottom - r.top);

  /**
   * The box that el scrolls in, if that hides a part of el: { ref, desc, y: whether of its height, x: of
   * its width, frame: whether it is in a frame }, or null. (Not a box that only a script can scroll: such
   * a part is usually hidden on purpose.)
   */
  function cutByBox(el) {
    const r = el.getBoundingClientRect();
    let best = null;
    for (const b of cutters(el)) {
      const c = clipBy([{ el: b.el, ...b.scrolls }], r);
      const x = c.left > r.left + 8 || c.right < r.right - 8;
      const y = c.top > r.top + 8 || c.bottom < r.bottom - 8;
      if (y || (x && !best)) best = { el: b.el, x, y };
      if (y) break;
    }
    return best && { ref: ref(best.el), desc: tagDesc(best.el), x: best.x, y: best.y, frame: el.ownerDocument !== document };
  }

  /**
   * Scroll el to where a picture can show all of it. If the box that it scrolls in has no room for
   * that: what can be seen of it there now, if that is a good part, else its beginning.
   */
  function intoPicture(el) {
    const r = el.getBoundingClientRect();
    const boxes = cutters(el).map((b) => ({ el: b.el, ...b.scrolls }));
    const room = (b) => { const { left, top, right, bottom } = innerBox(b.el); return [right - left, bottom - top]; };
    const small = boxes.find((b) => { const [w, h] = room(b); return (b.x && r.width > w + 1) || (b.y && r.height > h + 1); });
    if (small) {
      const c = clipBy([small], r);
      const [w, h] = room(small);
      const most = Math.min(r.width, w) * Math.min(r.height, h);
      if (!visiblePart(c, r) || (c.right - c.left) * (c.bottom - c.top) < most / 2) scrollIntoViewCentered(el, 'start');
      intoPicture(small.el);
    } else if (!fullyVisible(el) || cutOff(clipBy(boxes, r), r)) {
      const v = el.ownerDocument === document ? viewport() : docClip(el.ownerDocument);
      scrollIntoViewCentered(el, r.height > v.bottom - v.top || r.width > v.right - v.left ? 'start' : 'center');
    }
  }

  function elementRect(o) {
    const el = resolve(o);
    if (el.__error) return el;
    const d = el.ownerDocument;
    if (!plainDoc(d)) return transformedError(el);
    const late = isLate(el);
    intoPicture(el);
    let r = topRect(el);
    if (!(r.width > 0 && r.height > 0)) {
      return ERR('no_element', say`${labelIn(el)} has no size (it is hidden or empty), so there is nothing to screenshot.`);
    }
    // In a frame, only what can be seen through the frame is drawn.
    let cut = false;
    if (d !== document) {
      const m = meet(r, docClip(d));
      if (!(m.right > m.left && m.bottom > m.top)) return ERR('no_element', say`${labelIn(el)} can't be seen through its frame (scrolled away or cut off), so there is nothing to screenshot.`);
      cut = m.left > r.left + 0.5 || m.top > r.top + 0.5 || m.right < r.right - 0.5 || m.bottom < r.bottom - 0.5;
      r = m;
    }
    // Where the boxes around it cut it off, the page shows something else.
    const boxes = cutters(el);
    const part = (list) => meet(r, shift(clipBy(list, INF), docOffset(d)));
    const shown = part(boxes);
    let hidden = null; // the box that hides all of it
    if (visiblePart(shown, r)) r = shown;
    else {
      const hit = deepElementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
      if (hit && !composedContains(el, hit)) hidden = tagDesc((boxes.find((b) => !visiblePart(part([b]), r)) ?? boxes[0]).el);
    }
    return { x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top, desc: labelIn(el), vw: vw(), vh: vh(), cut, box: cutByBox(el), hidden, ...(late && { late, ref: ref(el), doc: docToken }) };
  }

  /**
   * The room beside the page's scrollbars, if it has any and would look the same in a window of that
   * size with none: { width, height } or null. It wouldn't if it keeps that strip free itself, or if a
   * width or height that an @media rule asks for lies in between. (Null also if a style sheet can't be
   * read: one from another site. What scripts do at which width can't be told.)
   */
  function roomBesideBars() {
    const se = document.scrollingElement; // (its client size is that of the window without the bars)
    if (!se) return null;
    const [w, h, cw, ch] = [vw(), vh(), se.clientWidth, se.clientHeight];
    if ((cw >= w && ch >= h) || !(cw > 0 && ch > 0)) return null;
    if (/stable/.test(getComputedStyle(document.documentElement).scrollbarGutter)) return null;
    const between = (n) => (n >= cw && n <= w && cw < w) || (n >= ch && n <= h && ch < h);
    const hit = (cond) => /aspect-ratio/i.test(cond) || (/orientation/i.test(cond) && w > h !== cw > ch)
      || (/width|height/i.test(cond) && [...cond.matchAll(/([\d.]+)(px|r?em)/gi)].some(([, n, unit]) => between(n * (/px/i.test(unit) ? 1 : 16))));
    let left = 100000;
    const inRules = (rules) => {
      for (const r of rules) {
        if (--left < 0 || (r.media && hit(r.media.mediaText)) || (r.styleSheet && inSheet(r.styleSheet)) || (r.cssRules?.length && inRules(r.cssRules))) return true;
      }
      return false;
    };
    const inSheet = (sheet) => !sheet.disabled && (hit(sheet.media.mediaText) || inRules(sheet.cssRules));
    const inTree = (root) => [...root.styleSheets, ...root.adoptedStyleSheets].some(inSheet)
      || [...root.querySelectorAll('*')].some((el) => (el.shadowRoot && inTree(el.shadowRoot)) || (el.localName === 'source' && hit(el.media ?? '')));
    try { return inTree(document) ? null : { width: cw, height: ch }; } catch { return null; }
  }

  /**
   * Before Chrome takes a picture of more than the window, it makes the page 1×1 px for a moment. Laid
   * out in that width a long page is hundreds of thousands of px tall: that takes long, and with some
   * (articles of Wikipedia) it never comes to an end, while their process takes more and more memory.
   * So for that moment (no window is that narrow) the page and its body keep their sizes, and with
   * them the places that they and what is in them are scrolled to. What is taller all the same (parts
   * as wide as the window) is cut off. Not by a <style>: the page would see that. It is taken away again
   * once the picture is over, or here if that call never comes (the debugger has been let go of).
   */
  let sizeKept = null;
  let pictureFor = 0;
  function keepSize(on) {
    if (!on && !sizeKept) return;
    const others = document.adoptedStyleSheets.filter((sheet) => sheet !== sizeKept);
    if (on) {
      const se = document.scrollingElement || document.documentElement;
      const least = (w, h) => `min-width:${w}!important;min-height:${h}!important;`;
      const { width: w, height: h } = document.body ? getComputedStyle(document.body) : {};
      const body = /px$/.test(w) ? `body{${least(w, h)}max-width:${w}!important;max-height:${h}!important;contain:paint!important}` : '';
      sizeKept ??= new CSSStyleSheet();
      sizeKept.replaceSync(`@media (max-width:8px){html{${least(`${se.scrollWidth}px`, `${se.scrollHeight}px`)}}${body}}`);
      others.push(sizeKept);
      clearTimeout(pictureFor);
      pictureFor = setTimeout(pictureEnd, 30_000); // (longer than a picture may take: PICTURE_MS)
    }
    document.adoptedStyleSheets = others;
    if (on) noteBars();
  }

  /**
   * There are no scrollbars while Chrome takes such a picture, and those that take up room in a box
   * don't come back by themselves if the box was laid out anew meanwhile (with keepSize every one
   * with position: absolute or fixed is). keepSize notes which boxes have some; barsBack, once the
   * page has its size again, lays out those anew that have lost one. If that call never comes,
   * pictureEnd does it, by the time or with the next session.
   */
  let hadBars = []; // [element, bars (barsOf), scrollLeft, scrollTop]
  const lostBars = (list) => list.filter(([el, bars]) => el.isConnected && barsOf(el).some((bar, i) => !bar && bars[i]));
  function noteBars() {
    hadBars = lostBars(hadBars); // (since a picture before)
    const end = performance.now() + 200;
    for (const el of allInside(document.documentElement)) {
      const bars = barsOf(el);
      if (bars.some(Boolean)) hadBars.push([el, bars, el.scrollLeft, el.scrollTop]);
      if (performance.now() > end) break;
    }
  }
  function pictureEnd() {
    keepSize(false);
    barsBack();
  }
  async function barsBack() {
    clearTimeout(pictureFor);
    let lost = hadBars;
    hadBars = [];
    // Chrome says that the picture is over a moment before it shows scrollbars again.
    for (let tries = 0; tries < 20; tries++) {
      lost = lostBars(lost);
      if (!lost.length) return;
      if (tries) await new Promise((r) => { setTimeout(r, 25); });
      for (const [el, , left, top] of lost) {
        // (Not by its style: the page would see that.)
        const more = `${(parseFloat(getComputedStyle(el).paddingBottom) || 0) + 1}px`;
        const a = el.animate({ paddingBottom: [more, more] }, 1e6);
        a.pause();
        void el.offsetHeight;
        a.cancel();
        void el.offsetHeight;
        // Without the bar it may have been scrolled by the width of it. (By more: that was someone else.)
        if (Math.abs(el.scrollLeft - left) <= 20 && Math.abs(el.scrollTop - top) <= 20) el.scrollTo({ left, top, behavior: 'instant' });
      }
    }
  }

  /** Has el a scrollbar that takes up room, [at its side, below]? (Not the page itself: roomBesideBars.) */
  function barsOf(el) {
    const [w, h] = [el.offsetWidth - el.clientWidth, el.offsetHeight - el.clientHeight];
    if (!(w > 0 || h > 0) || el === document.scrollingElement || el === document.documentElement) return [false, false];
    const cs = getComputedStyle(el);
    if (!SCROLLS.test(cs.overflowY) && !SCROLLS.test(cs.overflowX)) return [false, false];
    const px = (...sides) => sides.reduce((sum, side) => sum + parseFloat(cs[`border${side}Width`]), 0);
    return [w - px('Left', 'Right') >= 1, h - px('Top', 'Bottom') >= 1];
  }

  function metrics(o) {
    const se = document.scrollingElement || document.documentElement;
    return {
      ...(o && o.shot ? shotState(!!o.page) : {}),
      dpr: window.devicePixelRatio || 1,
      vw: vw(), vh: vh(),
      cw: se.clientWidth, // without the scrollbar
      room: o && o.room ? roomBesideBars() : null,
      scrollX: window.scrollX, scrollY: window.scrollY,
      docW: Math.max(se.scrollWidth, document.documentElement.clientWidth),
      docH: Math.max(se.scrollHeight, document.documentElement.clientHeight),
      dark: matchMedia('(prefers-color-scheme: dark)').matches,
      // The page hides its own scrollbar (overflow: hidden): its user can't scroll it.
      locked: getComputedStyle(document.documentElement).overflowY === 'hidden'
        || (!!document.body && getComputedStyle(document.documentElement).overflowY === 'visible' && getComputedStyle(document.body).overflowY === 'hidden'),
      doc: docToken,
      // When this document's navigation started (ms since 1970).
      t0: performance.timeOrigin,
    };
  }

  // ---- what a screenshot showed (SPEC §5.2) ------------------------------------------------------
  // To check, before pressing at a point of a screenshot, that what is there now is what the
  // screenshot showed: the frames (position, document, scroll) and the scrolled areas.
  const shotMarks = new Map(); // key -> { marks: WeakMap<Element, [scrollTop, scrollLeft]> (non-zero only), bars (barsShown) }
  let nextMark = 1;
  const tokens = new WeakMap(); // frame element or document -> token
  function tokenOf(x) {
    if (x === document) return docToken;
    let t = tokens.get(x);
    if (!t) { t = `${nextMark++}.${Math.random().toString(36).slice(2, 8)}`; tokens.set(x, t); }
    return t;
  }

  /**
   * A frame as recorded: its content box in page px, whether it is drawn plainly (no rotation or
   * scaling), and its document and scroll if reachable.
   */
  function frameRecord(f) {
    const b = shift(contentBox(f.el), docOffset(f.el.ownerDocument));
    const w = f.doc ? f.doc.defaultView : null;
    return {
      t: tokenOf(f.el), d: f.doc ? tokenOf(f.doc) : null, p: !transformed(f.el) && plainDoc(f.el.ownerDocument),
      x: b.left + window.scrollX, y: b.top + window.scrollY, w: b.right - b.left, h: b.bottom - b.top,
      sx: w ? w.scrollX : null, sy: w ? w.scrollY : null,
    };
  }

  /** The frame elements a point goes to now: those entered, and the frame element hit itself. */
  function framesAt(x, y) {
    const h = deepHit(x, y);
    return { h, list: isFrameEl(h.el) ? [...h.frames, h.el] : h.frames };
  }

  /** Is the frame on top all over the part of it that can be seen (sampled on a 3×3 grid)? */
  function onTop(fe) {
    const c = meet(shift(contentBox(fe), docOffset(fe.ownerDocument)), fe.ownerDocument === document ? viewport() : docClip(fe.ownerDocument));
    if (!(c.right - c.left >= 3 && c.bottom - c.top >= 3)) return false;
    for (const fx of [0.1, 0.5, 0.9]) {
      for (const fy of [0.1, 0.5, 0.9]) {
        if (!framesAt(c.left + (c.right - c.left) * fx, c.top + (c.bottom - c.top) * fy).list.includes(fe)) return false;
      }
    }
    return true;
  }

  /** Does this element keep its place in the window, or some distance of it, while the page scrolls? */
  function stays(el) {
    const cs = getComputedStyle(el);
    return cs.position === 'fixed' || (cs.position === 'sticky' && !(cs.top === 'auto' && cs.bottom === 'auto' && cs.left === 'auto' && cs.right === 'auto'));
  }
  const pageRect = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + window.scrollX, y: r.top + window.scrollY, w: r.width, h: r.height };
  };
  const sameRect = (a, b) => Math.abs(a.x - b.x) <= 2 && Math.abs(a.y - b.y) <= 2 && Math.abs(a.w - b.w) <= 2 && Math.abs(a.h - b.h) <= 2;

  /** As many of the things that stick out of one fixed or sticky box are recorded. */
  const OUTSIDE_MAX = 50;
  const NOWHERE = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  const ANYWHERE = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };
  /**
   * What can be seen of a fixed or sticky element beside it: a box of no size often holds the button of a
   * chat, or a bar its open menu. Only the outermost of such things, each with its own place. If they are too
   * many or too slow to find, out.more is the part of the page that the others are in (all of it, if even
   * that takes too long).
   */
  function outside(bar, end) {
    const out = [];
    if (!bar.checkVisibility()) return out;
    const known = [bar.getBoundingClientRect()];
    const isKnown = (a) => known.some((b) => a.left >= b.left - 1 && a.top >= b.top - 1 && a.right <= b.right + 1 && a.bottom <= b.bottom + 1);
    let n = 0;
    for (const el of allInside(bar)) {
      if (++n % 50 === 0 && performance.now() > end) {
        out.more ??= { ...NOWHERE };
        if (performance.now() > end + 50) { out.more = ANYWHERE; break; }
      }
      const r = el.getBoundingClientRect();
      if (out.more && r.width >= 1 && r.height >= 1) {
        const [m, x, y] = [out.more, window.scrollX, window.scrollY];
        out.more = { left: Math.min(m.left, r.left + x), top: Math.min(m.top, r.top + y), right: Math.max(m.right, r.right + x), bottom: Math.max(m.bottom, r.bottom + y) };
      }
      if (out.more) continue;
      if (!(r.width >= 1 && r.height >= 1) || isKnown(r) || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const seen = clipBy(cutters(el), r); // (not what is only scrolled away in it)
      if (!visiblePart(seen, r) || isKnown(seen)) continue;
      known.push(seen);
      if (out.push(el) === OUTSIDE_MAX) out.more = { ...NOWHERE };
    }
    return out;
  }

  /** As big as the window, or nearly so? */
  const pageWide = (r) => r.w * r.h >= vw() * vh() * 0.9;

  /**
   * The fixed and sticky elements as a full-page screenshot shows them: a picture of the whole page
   * has each of them once, where it is at the current scroll position. For each: where on the page,
   * and which parts of it are on top (`seen`, a grid of points): one can lie behind the content, or be
   * a big box that shows only something in a corner (`parts`: the places of what was met in it).
   * What is outside the window can't be looked up: it counts as on top. So do the biggest ones if
   * looking takes long: on a page with very many of them, one point alone can take milliseconds.
   * What sticks out of one of them is listed by itself (more: the bars where that is not all, each with the
   * part of the page that the rest is in).
   */
  function barsShown(bars) {
    const end = performance.now() + 200;
    const els = new Set(bars);
    const [sx, sy, W, H] = [window.scrollX, window.scrollY, vw(), vh()];
    const more = [];
    for (const bar of bars) {
      const out = outside(bar, end - 100);
      if (out.more) more.push({ desc: tagDesc(bar), r: out.more });
      for (const el of out) els.add(el);
    }
    let looking = true;
    const list = [...els].map((el) => ({ el: new WeakRef(el), r: pageRect(el) }))
      .sort((a, b) => a.r.w * a.r.h - b.r.w * b.r.h)
      .map(({ el, r }) => {
        // Nothing of it itself to see: only noted where it was.
        if (!(r.w >= 1 && r.h >= 1)) return { el, r, step: 8, cols: 1, rows: 1, seen: [false], parts: [] };
        const step = Math.max(8, Math.sqrt((r.w * r.h) / 500));
        const cols = Math.ceil(r.w / step) + 1;
        const rows = Math.ceil(r.h / step) + 1;
        const seen = [];
        const parts = new Set();
        for (let k = 0; k < rows * cols; k++) {
          const x = Math.min(r.x + (k % cols) * step, r.x + r.w - 1) - sx;
          const y = Math.min(r.y + Math.floor(k / cols) * step, r.y + r.h - 1) - sy;
          const hit = looking && x >= 0 && y >= 0 && x < W && y < H ? pageElementFromPoint(x, y) : null;
          if (hit) looking = performance.now() < end;
          seen.push(!hit || composedContains(el.deref(), hit));
          if (hit && seen.at(-1)) parts.add(hit);
        }
        // The grid of a big one is coarse, and can miss a small button in it.
        for (const inner of step > 8 ? el.deref().querySelectorAll('*') : []) {
          if (!looking) break;
          const c = inner.getBoundingClientRect();
          const hit = c.width >= 1 && c.height >= 1 ? pageElementFromPoint(c.left + c.width / 2, c.top + c.height / 2) : null;
          looking = performance.now() < end;
          if (hit && composedContains(inner, hit)) parts.add(inner);
        }
        return { el, r, step, cols, rows, seen, parts: [...parts].map(pageRect).filter((p) => !pageWide(p)) };
      });
    return Object.assign(list, { more });
  }

  /** Did the screenshot show bar b (barsShown) at page point (px, py)? 'maybe': not looked at so closely there. */
  function shownAt(b, px, py) {
    const { r, step, cols, rows, seen, parts } = b;
    const within = (a) => px >= a.x && py >= a.y && px < a.x + a.w && py < a.y + a.h;
    if (!within(r)) return false;
    const u = (px - r.x) / step;
    const v = (py - r.y) / step;
    const at = (i, j) => seen[Math.min(j, rows - 1) * cols + Math.min(i, cols - 1)];
    if (step <= 8) return at(Math.round(u), Math.round(v));
    // Of a big one: only between points of the grid that all show it, or on something in it.
    if (parts.some(within)) return true;
    const [i, j] = [Math.floor(u), Math.floor(v)];
    return at(i, j) && at(i + 1, j) && at(i, j + 1) && at(i + 1, j + 1) && 'maybe';
  }

  /** Does something else lie on el at viewport point (x, y)? Then it does so wherever the page is scrolled to. */
  function isUnder(el, x, y) {
    const r = el.getBoundingClientRect();
    const top = pageElementFromPoint(x, y);
    return x >= r.left && y >= r.top && x < r.right && y < r.bottom && getComputedStyle(el).pointerEvents !== 'none' && !!top && !composedContains(el, top);
  }

  /** Is n, at viewport point (x, y), only the background of the page: as big as the window, with nothing behind it? */
  function onlyBackground(n, x, y) {
    if (!pageWide(pageRect(n)) || pageElementFromPoint(x, y) !== n) return false;
    return document.elementsFromPoint(x, y).every((e) => composedContains(e, n));
  }

  /**
   * For a point of full-page screenshot o.key, once the page is at another scroll position: is
   * something else there now because an element stays in the window? o: page point px, py, which
   * is viewport point x, y now. { was: the element the screenshot shows there, which has moved on },
   * { maybe: the same, where not each of very many was noted }
   * or { over: the one that covers the point now and is not there in the screenshot }, or {}.
   */
  function shotBars(o) {
    const { bars } = shotMarks.get(o.key) ?? {};
    if (!bars) return {};
    for (const b of bars) {
      const shown = shownAt(b, o.px, o.py);
      if (!shown) continue;
      const el = b.el.deref();
      if (!el || !el.isConnected) return { was: 'something that is gone now' };
      if (shown === 'maybe' && isUnder(el, o.x, o.y)) continue; // (a small thing on a big background)
      if (!sameRect(pageRect(el), b.r) && !onlyBackground(el, o.x, o.y)) return { was: say`${tagDesc(el)}, which does not scroll with the page, and the page has scrolled since` };
    }
    const near = bars.more.find(({ r }) => o.px >= r.left && o.py >= r.top && o.px < r.right && o.py < r.bottom);
    if (near) return { maybe: `something that belongs to ${near.desc}, which does not scroll with the page, and the page has scrolled since` };
    for (let n = pageElementFromPoint(o.x, o.y); n && !isRootEl(n); n = parentOf(n)) {
      if (!stays(n)) continue;
      const b = bars.find((x) => x.el.deref() === n);
      if ((!b || !sameRect(pageRect(n), b.r)) && !onlyBackground(n, o.x, o.y)) return { over: tagDesc(n) };
    }
    return {};
  }

  /** What isControl() may be true of. */
  const MAYBE_CONTROL = 'a[href],area[href],button,input,select,textarea,summary,[role],[contenteditable]';

  /** drawnNow()(el): is el neither hidden nor transparent, nor just being faded in or out? */
  function drawnNow() {
    const fading = new Set(allDocs().flatMap((d) => d.getAnimations()).filter((a) => a.transitionProperty === 'opacity').map((a) => a.effect?.target));
    return (el) => {
      if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
      for (let n = fading.size ? el : null; n; n = parentX(n)) if (fading.has(n)) return false;
      return true;
    };
  }

  /**
   * The picture o.key of the part o.clip (page px) has been taken. It shows only those controls that could be
   * seen before (shotState) and still can. Is o.asked among them, the control that a click at a point was
   * refused for (atCheck, `new`, with the point x, y and the page's token doc)? Then its place, else null.
   */
  function pictureTaken(o) {
    const { shown, controls } = shotMarks.get(o.key) ?? {};
    if (!shown) return null;
    const drawn = drawnNow();
    for (const w of controls.splice(0)) {
      const el = w.deref();
      if (el && !drawn(el)) shown.delete(el);
    }
    const c = o.asked;
    if (!c || c.doc !== docToken) return null;
    let el = refEl(c.ref);
    if (!el) { // made anew?
      const now = controlAt(deepElementFromPoint(c.x, c.y));
      if (now && labelIn(now) === c.desc) el = now;
    }
    if (!el || !shown.has(el)) return null;
    const r = topRect(el);
    const [x, y] = [(r.left + r.right) / 2 + window.scrollX - o.clip.x, (r.top + r.bottom) / 2 + window.scrollY - o.clip.y];
    return x >= 0 && y >= 0 && x < o.clip.width && y < o.clip.height ? shown.get(el) : null;
  }

  function shotState(page) {
    const fixed = [];
    const marks = new WeakMap();
    // The controls that a picture taken now shows, each with its place (for atCheck). Looked at one by one,
    // so only those in the window: is it on top there, too? (What hides it may go away under the mouse.)
    const shown = new WeakMap();
    const controls = [];
    const drawn = drawnNow();
    const isShown = (el) => {
      const c = meet(topRect(el), viewport());
      return c.right > c.left && c.bottom > c.top && drawn(el) && controls.length < 2000
        && controlAt(deepElementFromPoint((c.left + c.right) / 2, (c.top + c.bottom) / 2)) === el;
    };
    let n = 0;
    const scan = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (++n > 60000) return;
        if (el.scrollTop || el.scrollLeft) marks.set(el, [el.scrollTop, el.scrollLeft]);
        if (el.matches(MAYBE_CONTROL) && isShown(el)) {
          shown.set(el, pageRect(el));
          controls.push(new WeakRef(el));
        }
        if (page && el.ownerDocument === document && !isRootEl(el) && stays(el)) fixed.push(el);
        if (el.shadowRoot) scan(el.shadowRoot);
      }
    };
    for (const d of allDocs()) scan(d);
    const key = nextMark++;
    shotMarks.set(key, { marks, shown, controls, bars: page ? barsShown(fixed) : null });
    while (shotMarks.size > 25) shotMarks.delete(shotMarks.keys().next().value);
    return { key, frames: frames().filter((f) => isFrameEl(f.el)).map((f) => ({ ...frameRecord(f), top: onTop(f.el) })) };
  }

  /**
   * Is viewport point (x, y) still as screenshot o.key showed it? { changed: [reasons] }.
   * - Each frame the point goes to now must have been there, unchanged (document, place, scroll,
   *   drawn plainly).
   * - A frame that was at the point but is not what the point goes to now: if it is gone, the
   *   point shows something else; if it was on top all over then (the screenshot showed it
   *   there) and has changed since, too. Unchanged, or partly covered then (it may have been
   *   covered right there), it doesn't matter: what is on top now gets the click, and the
   *   result says what that was, as for the page's own elements.
   * - The areas that scroll around the point must not have scrolled.
   */
  function shotCheck(o) {
    const out = [];
    const near = (a, b) => Math.abs((a ?? 0) - (b ?? 0)) <= 1;
    const rec = new Map((o.frames || []).map((r) => [r.t, r]));
    const now = new Map(frames().map((f) => [tokenOf(f.el), f]));
    const same = (r, fe) => {
      const c = frameRecord({ el: fe, doc: frameDoc(fe) });
      return (c.d ?? null) === (r.d ?? null) && c.p === !!r.p && near(c.x, r.x) && near(c.y, r.y) && near(c.w, r.w) && near(c.h, r.h)
        && near(c.sx, r.sx) && near(c.sy, r.sy);
    };
    const { h, list } = framesAt(o.x, o.y);
    const at = new Set(list.map((fe) => tokenOf(fe)));
    // Reasons a new screenshot wouldn't help: say so instead of "take a new screenshot".
    for (const fe of list) {
      if (!now.has(tokenOf(fe))) {
        return { refuse: say`that point is in a frame cctether does not keep track of (it follows at most 20 frames, 5 deep)`, instead: say`Use ref or text (from read_page or find) instead` };
      }
      if (transformed(fe) || !plainDoc(fe.ownerDocument)) {
        return { refuse: say`that point is on a frame that is rotated, scaled or zoomed (CSS)`, instead: 'Its elements can be read: use evaluate to work with them' };
      }
    }
    for (const fe of list) {
      const r = rec.get(tokenOf(fe));
      if (!r || !same(r, fe) || !r.p) {
        out.push('the frame at that point has navigated, scrolled, moved or changed');
        break;
      }
    }
    const px = o.x + window.scrollX;
    const py = o.y + window.scrollY;
    for (const r of o.frames || []) {
      if (at.has(r.t) || px < r.x || py < r.y || px >= r.x + r.w || py >= r.y + r.h) continue;
      const f = now.get(r.t);
      if (!f) { out.push('the frame that was at that point is gone'); break; }
      if (r.top && !same(r, f.el)) { out.push('the frame that was at that point has changed'); break; }
    }
    const { marks } = shotMarks.get(o.key) ?? {};
    if (!marks) out.push('cctether no longer has its record of that screenshot');
    else {
      for (let n = h.el, i = 0; n && i < 5000; n = upNode(n), i++) {
        if (n.nodeType !== 1 || n === n.ownerDocument.scrollingElement) continue;
        const [t, l] = marks.get(n) ?? [0, 0];
        if (Math.abs(n.scrollTop - t) > 1 || Math.abs(n.scrollLeft - l) > 1) {
          out.push('an area that scrolls at that point was scrolled');
          break;
        }
      }
    }
    return { changed: out };
  }

  /** Scroll the page so that page point (x, y) is in the middle of the viewport, or at `part` of its height. */
  function scrollPageTo(o) {
    const se = document.scrollingElement || document.documentElement;
    const top = o.y - vh() * (o.part ?? 0.5);
    try {
      se.scrollTo({ left: o.x - vw() / 2, top, behavior: 'instant' });
    } catch {
      se.scrollTo(o.x - vw() / 2, top);
    }
    return { scrollX: window.scrollX, scrollY: window.scrollY, doc: docToken };
  }

  // ---- typing ----------------------------------------------------------------------------------
  /** Controls that take neither text nor a date (by type, or by tag), and what to do with them instead. */
  const NO_TEXT = {
    select: 'use select_option',
    checkbox: 'click it instead', radio: 'click it instead', button: 'click it instead', submit: 'click it instead',
    reset: 'click it instead', image: 'click it instead', file: 'use upload_file',
    range: 'use press_key (ArrowRight, ArrowLeft, Home, End) or drag', color: 'set its value with evaluate', hidden: 'set its value with evaluate',
  };
  /** Date and time inputs, and what a page writes into them. */
  const DATES = {
    date: 'YYYY-MM-DD, like 2026-12-24', time: 'HH:MM on the 24-hour clock, like 18:30',
    'datetime-local': 'YYYY-MM-DDTHH:MM, like 2026-12-24T18:30', month: 'YYYY-MM, like 2026-12', week: 'YYYY-Www, like 2026-W52',
  };
  /** Characters that show nothing: editors keep some of them in empty lines. */
  const UNSEEN = '\\s\\u200b-\\u200d\\u2060\\ufeff';
  const SEEN_RE = new RegExp(`[^${UNSEEN}]`);
  const LAST_SEEN_RE = new RegExp(`[^${UNSEEN}](?=[${UNSEEN}]*$)`);

  /**
   * The code editor that el is the hidden input of, or null: { name, root, line } (line: the
   * selector of the lines it draws). Such an input holds little or nothing of the text. Other
   * fields inside an editor (its search box, a widget between the lines) are fields like any other.
   */
  function codeEditor(el) {
    const inside = (sel) => el.closest(sel);
    if (el.matches('.monaco-editor textarea.inputarea, .monaco-editor .native-edit-context')) {
      return { name: 'Monaco', box: '.monaco-editor', root: inside('.monaco-editor'), line: '.view-lines .view-line' };
    }
    if (el.matches('.ace_editor textarea.ace_text-input')) {
      return { name: 'Ace', box: '.ace_editor', root: inside('.ace_editor'), line: '.ace_text-layer .ace_line' };
    }
    if (el.matches('.CodeMirror > div:not([class]) > textarea, .CodeMirror .CodeMirror-code[contenteditable=true]')) { // versions up to 5
      return { name: 'CodeMirror', box: '.CodeMirror', root: inside('.CodeMirror'), line: '.CodeMirror-line' };
    }
    // The browser API for editors that draw their text themselves.
    return el.editContext ? { name: null, box: null, root: el, line: null } : null;
  }

  /**
   * What gets the typing while `a` has the focus. This is the one place that decides it, for
   * every way `type` gets there: a target, the click that gave it the focus, or whatever had the
   * focus already; and it is asked again right before each step (ready()). Clearing in the way
   * that is right for one kind wipes something else in another: select-all and Backspace empty a
   * whole spreadsheet.
   *   blind     a frame cctether can't look into
   *   code      the hidden input of a code editor (`code`), or an element with an EditContext
   *   locked    can't be written; `why` says what it is and what to do (always: whatever happens)
   *   terminal  the hidden input of a terminal (xterm.js), which wants key presses
   *   date      a date or time input: takes a whole value, in one format
   *   field     an input or textarea, which holds its own text
   *   rich      an editable area (`host`)
   *   other     anything else: a table cell, a list, a box that listens for keys
   */
  function typingKind(a) {
    if (blindFocus(a)) return { kind: 'blind' };
    const code = codeEditor(a);
    if (code && (a.readOnly || disabled(a))) return { kind: 'locked', why: say`belongs to a code editor that is read-only now` };
    if (code) return { kind: 'code', code };
    const type = a.localName === 'input' ? a.type : a.localName;
    if (Object.hasOwn(NO_TEXT, type) && 'value' in a) return { kind: 'locked', always: true, why: say`takes no text: ${own(NO_TEXT[type])}` };
    if (a.localName === 'input' || a.localName === 'textarea') {
      if (disabled(a)) return { kind: 'locked', why: say`is disabled` };
      const terminal = a.matches('textarea.xterm-helper-textarea');
      if (a.readOnly) {
        return { kind: 'locked', why: terminal ? say`belongs to a terminal that takes no input` : say`is read-only (if it opens a list or a calendar, click it and choose there)` };
      }
      if (terminal) return { kind: 'terminal' };
      return { kind: Object.hasOwn(DATES, type) ? 'date' : 'field' };
    }
    const host = editingHost(a);
    return host ? { kind: 'rich', host } : { kind: 'other' };
  }

  const lockedError = (el, why) => ERR('no_element', say`${labelIn(el)} ${why}. Nothing was cleared or typed.`);

  /** Does focus on a mean typing goes where el says: el itself, inside it, or label el's control? */
  function owns(el, a) {
    if (!a) return false;
    if (a === el || composedContains(el, a)) return true;
    return el.localName === 'label' && !!el.control && el.control === a;
  }

  /** The focused element is a frame cctether can't look into (e.g. another site's card field). */
  const blindFocus = (a) => (isFrameEl(a) && !frameDoc(a)) || !!showsPdf(a);
  /** Nothing has the focus. (The body can be what is edited: many editors are such a page in a frame.) */
  const nowhere = (a) => !a || (isRootEl(a) && !a.isContentEditable);

  /** Focus an element for typing. o.write: something is to be cleared or typed. */
  function focus(o) {
    const el = resolve(o);
    if (el.__error) return el;
    // Before it gets the focus, which can open things. (Whether it is read-only shows afterwards:
    // some pages keep a field read-only until then, against the browser's autofill.)
    const no = typingKind(el);
    if (o.write && no.always) return lockedError(el, no.why);
    // Clicking a label, or something in it, is a click on its checkbox or button.
    const its = no.kind === 'other' ? el.closest('label')?.control : null;
    const itsNo = its && typingKind(its);
    if (o.write && itsNo?.always) return lockedError(its, itsNo.why);
    if (!fullyVisible(el)) scrollIntoViewCentered(el);
    if (disabled(el)) return ERR('no_element', say`${labelIn(el)} is disabled, so it can't be typed into.`);
    if (blindFocus(el)) {
      return ERR('no_element', say`${labelIn(el)} is a frame cctether can't see into (another site's, sandboxed, or a PDF), so it can't check where the text would go. Click the field inside it (e.g. at a point of a screenshot), then call type without ref or selector (and without clear or submit).`);
    }
    try { el.focus({ preventScroll: true }); } catch { /* not focusable */ }
    const a = deepActive();
    const focused = owns(el, a);
    return { focused, desc: labelIn(el), ref: focused ? ref(a) : null, doc: docToken, target: ref(el), blind: focused && blindFocus(a) };
  }

  /** After clicking el to focus it: did focus go to it? Then the focused element, as from active(). */
  function focusedOn(o) {
    const el = resolve(o);
    if (el.__error) return el;
    const a = deepActive();
    if (!owns(el, a)) return { ok: false, now: nowhere(a) ? own('nothing') : labelIn(a) };
    return { ok: true, ...active() };
  }

  /** The focused element. */
  function active() {
    const a = deepActive();
    if (nowhere(a)) return { none: true };
    return { none: false, desc: labelIn(a), ref: ref(a), doc: docToken, blind: blindFocus(a) };
  }

  /**
   * The element typing was pinned to (o.pin: { ref, doc }) if it still has the focus, else an
   * error saying where the focus went: the page may move it (a key handler, autocomplete), and
   * then clearing or typing would hit another field.
   */
  function pinned(o) {
    const el = resolve(o.pin);
    if (el.__error) return el;
    const a = deepActive();
    if (a !== el) {
      return ERR('no_element', say`Stopped ${own(o.when || 'typing')}: the focus moved from ${labelIn(el)} to ${nowhere(a) ? say`nothing` : labelIn(a)}. Check the page (read_page or screenshot) before trying again.`);
    }
    return el;
  }

  /**
   * What the pinned element is (typingKind), asked once it has the focus, as getting it can change
   * that: a text box turns into a date field, one that was read-only can be written. Refuses what
   * can't be written if o.write. desc: itself, not the box around it that may have been the target.
   */
  function pinnedKind(o) {
    const el = pinned(o);
    if (el.__error) return el;
    const { kind, code, why } = typingKind(el);
    if (o.write && kind === 'locked') return lockedError(el, why);
    holdsPassword(el); // remembered for valueOf
    return { kind, monaco: code?.name === 'Monaco', desc: labelIn(el) + own(kind === 'terminal' ? ' (terminal)' : code?.name ? ` (${code.name} code editor)` : '') };
  }

  const checkFocus = (o) => {
    const el = pinned(o);
    return el.__error ? el : { ok: true };
  };

  /** pinned(), and it is still what it was (o.kind): right before anything is cleared or typed. */
  function ready(o) {
    const el = pinned(o);
    if (el.__error) return el;
    const now = typingKind(el);
    if (now.kind !== o.kind) {
      return ERR('no_element', say`Stopped ${own(o.when || 'typing')}: ${labelIn(el)} ${now.why ?? say`is something else now than when it got the focus`}. Check the page (read_page or screenshot) before trying again.`);
    }
    return { el, ...now };
  }

  const checkReady = (o) => {
    const t = ready(o);
    return t.__error ? t : { ok: true };
  };

  /**
   * The first and last visible character of an editable area's own text, as points for a Range, or
   * null if it has none. Parts of it that can't be edited don't count: a placeholder, a button.
   */
  function textEnds(host) {
    const nodes = [];
    const w = host.ownerDocument.createTreeWalker(host, 4 /* NodeFilter.SHOW_TEXT */);
    for (let n = w.nextNode(); n; n = w.nextNode()) if (SEEN_RE.test(n.data)) nodes.push(n);
    const counts = ({ parentElement: p }) => p.isContentEditable && inRendering(p) && getComputedStyle(p).visibility === 'visible';
    const first = nodes.find(counts);
    if (!first) return null;
    const last = nodes.findLast(counts);
    return { first: [first, first.data.search(SEEN_RE)], last: [last, last.data.search(LAST_SEEN_RE) + 1] };
  }

  /** The selection in the document or shadow root that el is in. */
  function selectionAt(el) {
    const root = el.getRootNode();
    return (root.getSelection ? root : el.ownerDocument).getSelection();
  }

  /**
   * Is el only there to take the keys, with nothing of it to be seen: beside the page, hardly
   * there or see-through (also by what is around it, or its frame)? Then the page draws what it
   * shows somewhere else (Google Docs, spreadsheets), and the text in el is not that.
   */
  function outOfSight(el) {
    let right;
    let bottom;
    for (let n = el; n; n = parentX(n)) {
      const { opacity, display } = getComputedStyle(n);
      if (opacity === '0') return true;
      if (n === el || isFrameEl(n)) {
        const r = n.getBoundingClientRect();
        // (An empty inline element has no box, and gets one with its first character.)
        if (n === el ? display !== 'inline' && r.width <= 2 && r.height <= 2 : r.width <= 2 || r.height <= 2) return true;
        ({ right, bottom } = r);
        continue;
      }
      right += n.scrollLeft; // only scrolled away, by whatever is around it?
      bottom += n.scrollTop;
      if (n !== n.ownerDocument.documentElement) continue;
      if (bottom <= 0 || (right <= 0 && getComputedStyle(n).direction === 'ltr')) return true; // (else it can go on to the left)
    }
    return false;
  }

  const SOMETHING = 'img, svg, picture, video, audio, canvas, iframe, object, table, hr, input, button, [contenteditable=false]';

  /** The lines a code editor shows now (only those in view exist), or null if it can't be read. */
  function shownLines({ box, root, line }) {
    if (line) {
      const lines = [...root.querySelectorAll(line)].filter((l) => l.closest(box) === root).map((l) => l.textContent.replace(/\u00a0/g, ' '));
      return lines.length ? lines : null; // none: not drawn yet, or not shown
    }
    const own = root.innerText || root.editContext.text;
    return own || !(root.localName === 'canvas' || root.querySelector('canvas')) ? own.split('\n') : null;
  }

  /**
   * Before clearing: { len: 0 } if there is nothing to clear, { unread: true } for an editor whose
   * text can't be read, unseen: whether that goes for what a field holds, too. A field's text is
   * selected here; everywhere else real keys do it (its own script knows what "everything" is,
   * also what isn't drawn). So nothing may be selected before them: a sheet can keep the text of
   * its helper selected, and take the keys for all its cells (clearReady). selected: it was.
   */
  function clearStart(o) {
    const t = ready(o);
    if (t.__error) return t;
    if (t.kind === 'field') {
      try { t.el.select(); } catch { /* some input types can't be selected */ }
      return { len: fieldLeft(t.el), unseen: outOfSight(t.el) };
    }
    if (t.kind === 'code') {
      const lines = shownLines(t.code);
      // One that draws its lines may show empty ones only because of where it is scrolled to.
      return lines ? { len: t.code.line ? 1 : lines.join('').length } : { unread: true };
    }
    if (outOfSight(t.host)) return { unread: true };
    const sel = selectionAt(t.host);
    const selected = !!sel?.rangeCount && !sel.isCollapsed;
    if (selected) sel.collapseToStart();
    const shown = t.host.innerText ?? '';
    return { selected, len: /[^\n\u200b-\u200d\u2060\ufeff]/.test(shown) || /\n./s.test(shown) || t.host.querySelector(SOMETHING) ? 1 : 0 };
  }

  /** What an editable area without any text held when all of it was selected. */
  let drawings = [];

  /** How much a field holds. Half a number or date in it counts, too: its value is empty then, but it shows that. */
  const fieldLeft = (el) => el.value.length || (el.validity.badInput ? 1 : 0);

  /**
   * Right before Backspace: may it be pressed? In an editable area only if all of its text is
   * selected and nothing outside it: a page can take the select-all keys for something else, for
   * all its cells or cards, and Backspace would delete those. The same for the text an unknown
   * editor keeps in its EditContext, if it does. { nothing: true }: it has no text.
   */
  function clearReady(o) {
    const t = ready(o);
    if (t.__error) return t;
    // (Backspace in an empty box can go on to what is before it, such as the last tag.)
    if (t.kind === 'field' && !fieldLeft(t.el)) return { nothing: true };
    const missed = () => ERR('no_element', say`Could not clear ${labelIn(t.el)}: the select-all keys did not select its text (the page may use them for something else). Nothing was deleted or typed. Select the text another way (e.g. click with click_count 3 for a paragraph), then type without clear.`);
    if (t.kind === 'code' && !t.code.line) {
      const { text, selectionStart: a, selectionEnd: b } = t.el.editContext;
      return SEEN_RE.test(text.slice(0, Math.min(a, b)) + text.slice(Math.max(a, b))) ? missed() : { ok: true };
    }
    if (t.kind !== 'rich') return { ok: true };
    const { host } = t;
    const sel = selectionAt(host);
    const ends = textEnds(host);
    if (!ends && (!sel?.rangeCount || sel.isCollapsed)) return { nothing: true };
    // (Only pictures and the like. Editors have some of their own that can't be seen or edited.)
    drawings = ends ? [] : [...host.querySelectorAll(SOMETHING)].filter((e) => e.parentElement.isContentEditable && !e.matches('[contenteditable=false]') && e.getBoundingClientRect().width > 2);
    const range = sel?.rangeCount ? sel.getRangeAt(0) : null;
    const all = range && !range.collapsed && host.contains(range.startContainer) && host.contains(range.endContainer)
      && (!ends || (range.comparePoint(...ends.first) === 0 && range.comparePoint(...ends.last) === 0));
    return all ? { ok: true } : missed();
  }

  /** After Backspace: how much text is left (1: some). */
  function clearLeft(o) {
    const t = ready(o);
    if (t.__error) return t;
    if (t.kind === 'field') return { left: fieldLeft(t.el) };
    if (t.kind === 'rich') return { left: textEnds(t.host) || drawings.some((e) => t.host.contains(e)) ? 1 : 0 };
    // (One without lines was read before, from its EditContext or what it shows: nothing there now is an answer, too.)
    const lines = shownLines(t.code) ?? (t.code.line ? null : ['']);
    return { left: lines && lines.length === 1 && !SEEN_RE.test(lines[0].replace(/[¶¤·]/g, '')) ? 0 : 1 };
  }

  /** Set a field's value as its page would see it done by the user. The setter of the element's own window: a page may hook the element's own one. */
  function setValue(el, value, inputType) {
    const w = el.ownerDocument.defaultView || window;
    const proto = el.localName === 'input' ? w.HTMLInputElement.prototype : w.HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /** Last resort for clearing a field: set the value directly and fire an input event. */
  function forceClear(o) {
    const t = ready(o);
    if (t.__error) return t;
    setValue(t.el, '', 'deleteContentBackward');
    return { left: fieldLeft(t.el) };
  }

  /** Set a date or time field. The browser drops a value in another format: try it on a spare one first. */
  function setDate(o) {
    const t = ready(o);
    if (t.__error) return t;
    const spare = t.el.ownerDocument.createElement('input');
    spare.type = t.el.type;
    spare.value = o.text;
    if (o.text !== '' && spare.value === '') {
      return ERR('bad_args', say`${labelIn(t.el)} was left as it was: it takes ${own(DATES[t.el.type])}, whatever format it shows.`);
    }
    setValue(t.el, spare.value, 'insertReplacementText');
    return { value: t.el.value };
  }

  /** What a code editor showed before text went in: { ref, lines }. */
  let shownBefore = null;
  function codeBefore(o) {
    const t = ready(o);
    if (t.__error) return t;
    shownBefore = { ref: ref(t.el), lines: shownLines(t.code) };
    return { read: shownBefore.lines !== null };
  }

  /**
   * Hand text over as one paste, without the user's clipboard. { taken }: whether the editor took
   * it (it may still have changed nothing: codeAfter). What it showed before is noted first.
   */
  function pasteInto(o) {
    const before = codeBefore(o);
    if (before.__error) return before;
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', o.text);
    const e = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true, composed: true });
    return { taken: !deepActive().dispatchEvent(e) };
  }

  /** What a code editor shows now, wherever the focus is: { changed, last } (last: a line with o.last is in view), or { unread }. */
  function codeAfter(o) {
    const el = resolve(o.pin);
    if (el.__error) return el;
    const code = codeEditor(el);
    const lines = code && shownLines(code);
    if (!lines || !shownBefore?.lines || shownBefore.ref !== o.pin.ref) return { unread: true };
    return { changed: lines.join('\n') !== shownBefore.lines.join('\n'), last: !!o.last && lines.some((l) => l.includes(o.last)) };
  }

  /** Wait until the page has drawn itself: true, or false after a second without that. (Uses nothing kept for one call: see api.) */
  const drawn = () => new Promise((r) => {
    requestAnimationFrame(() => requestAnimationFrame(() => r(true)));
    setTimeout(() => r(false), 1000);
  });

  /**
   * What el holds now, compared with a text that was typed into it and that is not to be told: 'same' (exactly, but for
   * the kind of line break), 'space' (only white space is different), 'more' (that text and something else), 'cut' (only the
   * beginning of it), 'other', 'empty', or 'unknown'. (For a password, too: that is no more than Claude had done itself.)
   */
  function heldNow(el, text) {
    const lines = (t) => t.replace(/\r\n/g, '\n');
    const bare = (t) => t.replace(/[\s\u200b-\u200d\u2060\ufeff]+/g, '');
    const want = lines(text);
    const host = isField(el) ? null : editingHost(el);
    if (!isField(el) && !host) return 'unknown';
    // Half a number or date: the field shows something, but tells nobody what.
    if (!host && !el.value && el.validity.badInput) return 'unknown';
    const has = lines(host ? host.innerText : el.value);
    if (host) {
      // Only the text of the nodes has the letters as they are (CSS can show them in another case), and only what is
      // shown has the lines. So both have to agree. (With something hidden in it, too, it is not the same.)
      const run = (t) => t.replace(/\n/g, '');
      const [is, wants] = [run(lines(host.textContent)), run(want)];
      const alike = (f) => f(has).toLowerCase() === f(want).toLowerCase();
      if (is === wants && alike(String)) return 'same';
      if (bare(is) === bare(wants)) return !bare(wants) ? 'other' : alike(bare) ? 'space' : 'unknown';
      if (!bare(has)) return 'empty';
      if (wants && is.includes(wants)) return 'more';
      return wants.startsWith(is) ? 'cut' : 'other';
    }
    if (has === want) return 'same';
    if (!has) return 'empty';
    if (bare(has) === bare(want)) return 'space';
    if (want && has.includes(want)) return 'more';
    return want.startsWith(has) ? 'cut' : 'other';
  }

  /** The value of the pinned element (wherever the focus is now). o.text: only how it compares with that ({ held }). */
  function valueOf(o) {
    const el = resolve(o.pin);
    if (el.__error) return el;
    if (o.text != null) return { held: heldNow(el, o.text) };
    const v = valueText(el);
    return holdsPassword(el) ? { empty: !el.value } : { value: v == null ? null : clip(v, 300), empty: v != null && !v.trim() };
  }

  // ---- select_option ---------------------------------------------------------------------------
  function selectOption(o) {
    const el = resolve(o, { firstMatch: true });
    if (el.__error) return el;
    if (el.localName !== 'select') {
      return ERR('bad_args', say`${labelIn(el)} is a <${tagName(el)}>, not a <select>. For a custom dropdown, click it to open it, then click the option (read_page mode "interactive" lists them).`);
    }
    if (disabled(el)) return ERR('bad_args', say`${labelIn(el)} is disabled.`);
    const opts = [...el.options];
    const chosen = [];
    const unmatched = [];
    for (const v of o.values) {
      const nv = norm(v);
      const opt = opts.find((x) => x.value === v)
        || opts.find((x) => norm(x.label || x.text) === nv)
        || opts.find((x) => norm(x.label || x.text).toLowerCase() === nv.toLowerCase());
      if (opt && !disabled(opt)) { if (!chosen.includes(opt)) chosen.push(opt); } else unmatched.push(v);
    }
    if (!chosen.length) {
      return {
        matched: false,
        desc: labelIn(el),
        options: opts.slice(0, 30).map((x) => ({ value: x.value, label: norm(x.label || x.text), disabled: disabled(x) })),
        total: opts.length,
      };
    }
    if (el.multiple) {
      for (const x of opts) x.selected = chosen.includes(x);
    } else {
      chosen.length = 1;
      el.value = chosen[0].value;
      chosen[0].selected = true;
    }
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { matched: true, desc: labelIn(el), chosen: selectedLabels(el), unmatched, multiple: el.multiple };
  }

  // ---- ARIA dropdowns (select_option on something that is not a <select>) ----------------------
  const OPTION_ROLES = new Set(['option', 'menuitem', 'menuitemradio', 'menuitemcheckbox', 'treeitem']);
  function roleOf(el) {
    return (el.getAttribute('role') || '').trim().split(/\s+/)[0].toLowerCase();
  }

  /** Does it say it is a dropdown (or a list of options)? Menus of commands don't count. */
  function declaresList(el) {
    const r = roleOf(el);
    return r === 'combobox' || r === 'listbox' || (el.getAttribute('aria-haspopup') || '').trim().toLowerCase() === 'listbox';
  }

  /** The declared dropdown el is, is inside, or contains exactly one of; else null. */
  function dropdownOf(el) {
    if (declaresList(el)) return el;
    for (let p = parentOf(el), i = 0; p && i < 5; p = parentOf(p), i++) {
      if (p === el.ownerDocument.body) break;
      if (declaresList(p)) return p;
    }
    const inner = [...el.querySelectorAll('[role],[aria-haspopup]')].filter((x) => declaresList(x) && rendered(x));
    return inner.length === 1 ? inner[0] : null;
  }

  function byIds(el, attr) {
    const ids = (el.getAttribute(attr) || '').trim();
    if (!ids) return [];
    const root = el.getRootNode();
    return ids.split(/\s+/).map((id) => (root.getElementById ? root.getElementById(id) : null) || el.ownerDocument.getElementById(id)).filter(Boolean);
  }

  /** Rendered option-like elements under root (open shadow roots too), in document order. */
  function optionsIn(root, out) {
    const stack = [root];
    while (stack.length) {
      const n = stack.pop();
      if (n.nodeType === 1 && OPTION_ROLES.has(roleOf(n)) && rendered(n) && !out.includes(n)) out.push(n);
      const kids = kidsOf(n);
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return out;
  }

  /**
   * Those that take up room. (Ant Design names a list of no size, for screen readers, with a few of the options;
   * the ones to be seen are elsewhere, and don't say what they are.)
   */
  const toBeSeen = (opts) => opts.filter((x) => [...x.getClientRects()].some((r) => r.width > 0 && r.height > 0));

  const optionLabel = (el) => norm(textOf(el)) || norm(el.getAttribute('aria-label') || '');
  const isOn = (el) => el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-checked') === 'true';

  /**
   * What a dropdown displays as its choice now. Some widgets keep their open list inside the
   * dropdown element (e.g. Angular Material in a popover): its options are not part of it.
   */
  function shownValue(el) {
    // Zero-width characters (MUI's placeholder for "nothing chosen") count as nothing here.
    const norm = (t) => String(t ?? '').replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();
    if (roleOf(el) === 'listbox') return optionsIn(el, []).filter(isOn).map(optionLabel).join(', ');
    if (isField(el)) return norm(valueText(el));
    const isList = (n) => n.nodeType === 1 && (OPTION_ROLES.has(roleOf(n)) || ['listbox', 'menu', 'tree', 'dialog'].includes(roleOf(n)));
    if (!el.querySelector('[role]') || ![...el.querySelectorAll('[role]')].some(isList)) return norm(textOf(el));
    const text = (n) => {
      if (n.nodeType === 3) return n.data;
      if (n.nodeType !== 1 || isList(n) || !rendered(n)) return '';
      if (![...n.querySelectorAll('[role]')].some(isList)) return ` ${textOf(n)} `;
      return [...n.childNodes].map(text).join(' ');
    };
    return norm([...el.childNodes].map(text).join(' '));
  }

  /**
   * Milliseconds until the animations and transitions that move or fade the option (on it or
   * on a box around it, e.g. a menu growing open) are done; 0 if none. Endless ones don't count.
   * Widgets often ignore a click while their list is still opening.
   */
  function ddSettling(o) {
    const el = resolve({ ref: o.ref, doc: o.doc });
    if (el.__error) return el;
    let left = 0;
    for (const a of el.ownerDocument.getAnimations()) {
      const t = a.effect && a.effect.target;
      if (!t || !(a.playState === 'running' || a.pending) || !composedContains(t, el)) continue;
      const timing = a.effect.getComputedTiming();
      if (!Number.isFinite(timing.endTime) || a.currentTime == null) continue;
      left = Math.max(left, timing.endTime - a.currentTime);
    }
    return { left: Math.max(0, Math.ceil(left)) };
  }

  function ddTarget(o) {
    const el = resolve(o, { firstMatch: true });
    if (el.__error) return el;
    // The native select is named by its number from here on: resolved once (SPEC §5.2).
    if (el.localName === 'select') return { native: true, ref: ref(el), doc: docToken, desc: labelIn(el) };
    const d = dropdownOf(el);
    if (!d && el.localName === 'input' && el.list) {
      const all = [...el.list.options];
      const lines = all.slice(0, 30).map((x) => quote(clip(x.value, 100)) + (x.label && x.label !== x.value ? say` (${clip(norm(x.label), 100)})` : ''));
      if (all.length > 30) lines.push(say`… and ${all.length - 30} more`);
      return ERR('bad_args', say`${labelIn(el)} is a text box with suggestions that only the browser shows (<datalist>). Use type with the whole text instead.${all.length ? say` The suggestions:` : ''}`, all.length ? lines : null);
    }
    if (!d) {
      return ERR('bad_args', say`${labelIn(el)} is a <${tagName(el)}>: not a <select>, and it doesn't say it is a dropdown (role "combobox" or "listbox", or aria-haspopup="listbox"), so cctether won't guess how to use it. Click it to open it, then click the option (click with text, or a ref from read_page mode "interactive").`);
    }
    if (disabled(d) || d.getAttribute('aria-disabled') === 'true') return ERR('bad_args', say`${label(d)} is disabled.`);
    const name = clip(hiding(d)(accName(d)), 60);
    // (A role that is none is the page's word: only if it is just as the page wrote it, so that careful mode judges that.)
    const kind = kindOf(d) ? own(kindOf(d)) : roleOf(d) && roleOf(d) === d.getAttribute('role') ? roleOf(d) : tagName(d);
    return {
      native: false, ref: ref(d), doc: docToken, desc: (name ? say`${kind} ${quote(name)}` : kind) + inFrame(d), list: roleOf(d) === 'listbox',
      expanded: d.getAttribute('aria-expanded') === 'true', shown: shownValue(d),
    };
  }

  /**
   * The options of a dropdown: in the list(s) it names with aria-controls / aria-owns (read now:
   * many widgets set them only while open), else inside it. Never "options that appeared".
   */
  function ddList(o) {
    const d = resolve({ ref: o.ref, doc: o.doc });
    if (d.__error) return d;
    let lists = roleOf(d) === 'listbox' ? [d] : [...byIds(d, 'aria-controls'), ...byIds(d, 'aria-owns')];
    if (!lists.length) lists = [d];
    const opts = [];
    for (const l of lists) optionsIn(l, opts);
    const multi = lists.some((l) => l.getAttribute('aria-multiselectable') === 'true');
    return { named: lists[0] !== d, expanded: d.getAttribute('aria-expanded') === 'true', multi, opts: toBeSeen(opts) };
  }

  const optionInfo = (x) => ({
    ref: ref(x), label: optionLabel(x), value: x.getAttribute('data-value') ?? x.getAttribute('value'),
    disabled: x.getAttribute('aria-disabled') === 'true' || disabled(x), selected: isOn(x),
  });

  /** How many options the dropdown has now, and the first few. */
  function ddOptions(o) {
    const r = ddList(o);
    if (r.__error) return r;
    return { named: r.named, expanded: r.expanded, multi: r.multi, total: r.opts.length, options: r.opts.slice(0, 30).map(optionInfo) };
  }

  /**
   * The option for o.value, matched over all of the dropdown's options: by value (data-value /
   * value), label exactly, label ignoring case, else a label containing it. The first of these
   * that matches anything decides, and it must match exactly one. Returns { option } or
   * { many, how } (the first 30 of them) or { none: true, options (the first 30), total }.
   */
  function ddPick(o) {
    const r = ddList(o);
    if (r.__error) return r;
    const all = r.opts.map((x) => ({ el: x, label: optionLabel(x), value: x.getAttribute('data-value') ?? x.getAttribute('value') }));
    const nv = norm(o.value);
    const lv = nv.toLowerCase();
    const tiers = [
      [say`have that value`, (x) => x.value != null && x.value === o.value],
      [say`have that label`, (x) => x.label === nv],
      [say`have that label (ignoring case)`, (x) => x.label.toLowerCase() === lv],
      [say`contain it`, (x) => lv !== '' && x.label.toLowerCase().includes(lv)],
    ];
    for (const [how, f] of tiers) {
      const hits = all.filter(f);
      if (hits.length === 1) return { option: optionInfo(hits[0].el), multi: r.multi };
      if (hits.length > 1) return { many: hits.slice(0, 30).map((h) => optionInfo(h.el)), count: hits.length, how };
    }
    return { none: true, options: r.opts.slice(0, 30).map(optionInfo), total: r.opts.length };
  }

  /**
   * Last check before pressing at (x, y): the value still picks the same option (same value and
   * label, enabled), and the element on top at that point is that option.
   */
  function ddFinal(o) {
    const r = ddPick({ ref: o.ref, doc: o.doc, value: o.value });
    if (r.__error) return r;
    const opt = r.option;
    // (A null in the arguments arrives as a missing field: compare "no value" as one.)
    const same = !!opt && opt.ref === o.opt.ref && (opt.value ?? null) === (o.opt.value ?? null) && opt.label === o.opt.label && !opt.disabled;
    const el = refEl(o.opt.ref);
    const hit = deepElementFromPoint(o.x, o.y);
    const onTop = !!el && landsIn(el, hit, o.x, o.y);
    return { same, now: opt || null, selected: !!opt?.selected, multi: !!r.multi, onTop, hit: hit ? shortDesc(hit) : own('nothing') };
  }

  /**
   * What the dropdown shows now, whether it is still open, and whether something (its closing
   * list, a backdrop) still lies over its middle. { gone: true } if it is no longer there.
   */
  function ddShown(o) {
    const d = o.doc === docToken ? refEl(o.ref) : null;
    if (!d) return { gone: true };
    const r = topRect(d);
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    let covered = false;
    if (x >= 0 && y >= 0 && x < vw() && y < vh()) {
      const hit = deepElementFromPoint(x, y);
      covered = !!hit && !landsIn(d, hit, x, y) && !composedContains(hit, d);
    }
    return { shown: shownValue(d), expanded: d.getAttribute('aria-expanded') === 'true', covered };
  }

  /** Option-like elements visible anywhere now (for "click the right one yourself"). */
  function visibleOptions(o) {
    const opts = [];
    for (const d of allDocs()) optionsIn(d.body || d.documentElement, opts);
    const seen = toBeSeen(opts);
    return { total: seen.length, lines: seen.slice(0, o.limit || 30).map((x) => candidate(x, 0)) };
  }

  // ---- full capture of a scrolling element ------------------------------------------------------
  /** Is a computed colour not transparent? */
  function opaque(color) {
    const m = color.match(/rgba?\(([^)]+)\)/);
    if (!m) return color !== 'transparent';
    const parts = m[1].split(/[\s,/]+/).filter(Boolean);
    return parts.length < 4 || parseFloat(parts[3]) > 0;
  }
  /** Does the element paint a background of its own (a colour that isn't transparent, or an image)? */
  function paints(el, cs = getComputedStyle(el)) {
    return (!!cs.backgroundImage && cs.backgroundImage !== 'none') || opaque(cs.backgroundColor);
  }

  /** All that is at a viewport point in the page itself, the topmost first, also inside shadow roots. */
  function stackAt(x, y) {
    const out = [];
    const add = (root) => {
      for (const h of root.elementsFromPoint(x, y)) {
        if (h.shadowRoot && h.shadowRoot !== root && !out.includes(h)) add(h.shadowRoot);
        if (!out.includes(h)) out.push(h);
      }
    };
    add(document);
    return out;
  }

  // What stays in place while an element scrolls would be in every part of its picture: a cookie bar, the button
  // of a chat, a heading that sticks near the edge. So while the parts are taken, what floats is put out of sight
  // (but for one part), and what sticks is put where it belongs among the rest. This is done by animations that
  // stand still: they change only what is drawn, no attribute and no style of the page, which would notice that.
  // el -> { where: 'flow' (sticks), 'first' or 'last' (the part that it is shown in) or 'out' (not of the element
  // that scrolls), anims: what keeps it away now, or null; late: only began to stay in place after the first part
  // (a header that is an ordinary one until then, or a bar that comes up); fails: can't be put aside }
  const aside = new Map();
  let notAside = new WeakSet(); // stays in place too, but behind the content, or as no more than a pattern over it
  const frameworks = new Map(); // those of them that draw nothing themselves -> own (liesOver): small things in them may lie over the content
  let asideFor = 0;
  const ASIDE = 'cctether: put aside for a picture'; // the id of these animations

  /**
   * Draw these elements with other values of some properties until the animations are cancelled. For each: its
   * animation, or null if the page's own values win (!important). All at once: to look at one after changing the
   * one before would lay out the page again for every one.
   */
  function drawAs(els, style, pseudoElement) {
    const frames = Object.fromEntries(Object.entries(style).map(([k, v]) => [k, [v, v]]));
    const all = els.map((el) => {
      const a = el.animate(frames, { id: ASIDE, duration: 1e9, ...(pseudoElement && { pseudoElement }) });
      a.pause();
      return a;
    });
    const works = els.map((el) => { const cs = getComputedStyle(el, pseudoElement); return Object.entries(style).every(([k, v]) => cs[k] === v); });
    return all.map((a, i) => { if (works[i]) return a; a.cancel(); return null; });
  }

  /** Put elements out of sight: element -> its animations (not there: impossible). */
  function hide(els) {
    const done = new Map();
    for (const style of [{ opacity: '0' }, { clipPath: 'inset(100%)' }]) {
      const rest = els.filter((el) => !done.has(el));
      if (rest.length) drawAs(rest, style).forEach((a, i) => a && done.set(rest[i], [a]));
    }
    for (const [el, anims] of done) {
      if (el.matches(ON_TOP)) try { anims.push(...drawAs([el], { opacity: '0' }, '::backdrop').filter(Boolean)); } catch { /* it has none */ }
    }
    return done;
  }

  /** Put everything back as the page has it, also what another world of cctether's has left. */
  function asideOver() {
    clearTimeout(asideFor);
    for (const { anims } of aside.values()) anims?.forEach((a) => a.cancel());
    for (const a of document.getAnimations()) if (a.id === ASIDE) a.cancel();
    aside.clear();
    notAside = new WeakSet();
    frameworks.clear();
  }

  /** Is h put aside now, or in something that is? */
  function isAside(h) {
    for (const [c, { anims }] of aside) if (anims && showsIn(c, h)) return true;
    return false;
  }

  const DRAWN = new Set(['img', 'svg', 'canvas', 'video', 'iframe', 'object', 'embed', 'input', 'button', 'select', 'textarea', 'meter', 'progress']);
  /** Does el itself draw anything, apart from what is in it? */
  function draws(el) {
    const cs = getComputedStyle(el);
    const box = (st, own) => paints(own, st) || st.boxShadow !== 'none' || (st.backdropFilter ?? 'none') !== 'none'
      || ['Top', 'Right', 'Bottom', 'Left'].some((k) => parseFloat(st[`border${k}Width`]) > 0 && opaque(st[`border${k}Color`]));
    return DRAWN.has(el.localName) || box(cs, el) || [...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim())
      || ['::before', '::after'].some((p) => {
        const st = getComputedStyle(el, p);
        return !/^(none|normal)$/.test(st.content) && (!/^(""|'')$/.test(st.content) || box(st, el));
      });
  }
  /** What draws something in el, the outermost of each. */
  function* drawers(el, end) {
    for (const k of flatKids(el)) {
      if (performance.now() > end) return;
      if (k.nodeType !== 1 || !inRendering(k)) continue;
      if (draws(k)) yield k; else yield* drawers(k, end);
    }
  }

  /** The part of `box` in which something of el or in it can be seen, or null. (Many a box of the size of the window has only a button in a corner.) */
  function drawnPart(el, box, end) {
    let out = null;
    let n = 0;
    const look = (e) => {
      const r = meet(e.getBoundingClientRect(), box);
      if (!(r.right - r.left >= 1 && r.bottom - r.top >= 1) || !draws(e) || !e.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
      out = around(out, r);
    };
    look(el);
    for (const e of allInside(el)) {
      if (++n > 500 || performance.now() > end) break;
      look(e);
    }
    return out;
  }

  /**
   * Does c lie over what scrolls in el, or behind it (a background that stays in place)? Looked up at points of
   * `part`, the part of the box that c is in. own: c is in el: then el itself is always behind it. floats: all that
   * may lie over it. reached(): can el be found at any point at all? (What is put aside in it doesn't count.)
   */
  function liesOver(c, el, { own, part }, floats, reached) {
    const seeThrough = getComputedStyle(c).pointerEvents === 'none' ? drawAs([c], { pointerEvents: 'auto' })[0] : null;
    let [over, under, met] = [0, 0, 0];
    const content = (h) => (own ? h !== el : true) && showsIn(el, h) && !showsIn(c, h) && !floats.some((f) => showsIn(f.e, h)) && !isAside(h);
    for (const fx of [0.1, 0.5, 0.9]) {
      for (const fy of [0.1, 0.5, 0.9]) {
        const hits = stackAt(part.left + (part.right - part.left) * fx, part.top + (part.bottom - part.top) * fy);
        const i = hits.findIndex((h) => showsIn(c, h));
        if (i < 0) continue;
        met++;
        if (hits.slice(0, i).some(content)) under++;
        else if (hits.slice(i).some(content)) over++;
      }
    }
    seeThrough?.cancel();
    const size = ((part.right - part.left) * (part.bottom - part.top)) / (el.clientWidth * el.clientHeight);
    // Around an open dialog nothing can be found by points: then what may lie over el is taken to do so.
    // Else what is found at no point can't be seen (it is cut off, or under the dialog that el is in).
    if (!reached()) return c.matches(ON_TOP) || size <= 0.5;
    if (!met) return false;
    // Something big that the mouse goes through is no more than a pattern or a shade; and something big with
    // nothing under it is the background.
    if (size > 0.5 && (seeThrough || !over)) return false;
    return over > 0 || !under;
  }

  /** The smallest box around both. */
  const around = (a, b) => (a ? { left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) } : b);

  /**
   * Put aside what stays in place while el scrolls, and has not been so far. at: { first, last }: is this the
   * first part of the picture, the last? Returns whether anything has changed, and where in the box those things
   * are that only are in the last part (foot, if this is it).
   */
  function putAside(el, box, at) {
    clearTimeout(asideFor);
    asideFor = setTimeout(scrollerRestore, 30_000); // (longer than a picture may take; the debugger may have been let go of)
    const end = performance.now() + 300;
    const area = { left: box.left, top: box.top, right: box.left + box.width, bottom: box.top + box.height };
    const cs = getComputedStyle(el);
    const getsOut = cs.position === 'static' && !holdsAll(cs); // what is position: absolute in it
    const stuck = [];
    const floats = []; // { e, own, part: where it can be seen }
    let changed = false;
    let within = null;
    let n = 0;
    for (const e of allInside(document.documentElement)) {
      if ((++n % 64 === 0 && performance.now() > end) || floats.length >= 100) break; // (the next look finds more)
      if (within) {
        if (showsIn(within, e)) continue;
        within = null;
      }
      const { position, top, bottom } = getComputedStyle(e);
      if (!/sticky|fixed|absolute/.test(position)) continue;
      const known = aside.get(e);
      if (known || notAside.has(e)) {
        if (known ? known.where !== 'flow' : !frameworks.has(e)) within = e;
        continue;
      }
      const own = e !== el && showsIn(el, e);
      if (position === 'sticky' && own) {
        if (top === 'auto' && bottom === 'auto') continue;
        let p = flatParent(e);
        while (p && p !== el && !SCROLLS.test(getComputedStyle(p).overflowX + getComputedStyle(p).overflowY)) p = flatParent(p);
        if (p === el) stuck.push(e); // (else it sticks in a box of its own, which stays as it is)
        continue;
      }
      if (own ? (position === 'absolute' && !getsOut) || [...holders(e)].some(([p]) => p === el) : showsIn(e, el)) continue;
      const part = drawnPart(e, area, end);
      if (!part) continue;
      floats.push({ e, own, part });
      within = e;
    }
    drawAs(stuck, { top: 'auto', bottom: 'auto' }).forEach((a, i) => {
      aside.set(stuck[i], { where: 'flow', anims: a && [a], fails: !a, desc: tagDesc(stuck[i]) });
      changed ||= !!a;
    });
    const last = performance.now() + 500;
    let found = null;
    // (Around an open dialog nothing is. Chrome 159, when it is busy, now and then finds something there all the same.)
    const shut = () => {
      const open = [...allInside(document.documentElement)].filter((d) => d.localName === 'dialog' && d.matches(':modal'));
      return open.length > 0 && !open.some((d) => showsIn(d, el));
    };
    const reached = () => (found ??= !shut() && [0.1, 0.5, 0.9].some((x) => [0.1, 0.5, 0.9].some((y) => stackAt(box.left + box.width * x, box.top + box.height * y).some((h) => showsIn(el, h) && !isAside(h)))));
    const add = ({ e, own, part }) => {
      const upper = (part.top + part.bottom) / 2 <= (area.top + area.bottom) / 2;
      aside.set(e, { where: own ? (upper ? 'first' : 'last') : 'out', anims: null, late: own && upper && !at.first, desc: tagDesc(e) });
    };
    for (const f of floats) {
      if (performance.now() > last) break;
      if (liesOver(f.e, el, f, floats, reached)) { add(f); continue; }
      notAside.add(f.e);
      if (!draws(f.e)) frameworks.set(f.e, f.own);
    }
    // A box over all of it that draws nothing itself: often it holds several small things, and new ones come up in it.
    for (const [box, own] of frameworks) {
      let left = 30;
      for (const e of drawers(box, last)) {
        if (notAside.has(e) || [...aside.keys()].some((k) => showsIn(k, e))) continue;
        if (--left < 0 || performance.now() > last) break;
        const part = drawnPart(e, area, last);
        if (!part) continue;
        if (liesOver(e, el, { own, part }, floats, reached)) add({ e, own, part }); else notAside.add(e);
      }
    }
    const foot = [];
    const away = [];
    for (const [e, v] of aside) {
      v.showing = false;
      if (v.where === 'flow' || v.fails) continue;
      if ((v.where === 'first' && at.first) || (v.where === 'last' && at.last)) {
        changed ||= !!v.anims;
        v.anims?.forEach((a) => a.cancel());
        v.anims = null;
        const part = drawnPart(e, area, performance.now() + 100);
        v.showing = !!part;
        if (part && v.where === 'last') foot.push(part);
      } else if (!v.anims) {
        away.push(e);
      }
    }
    const hidden = hide(away);
    for (const e of away) {
      const v = aside.get(e);
      v.anims = hidden.get(e) ?? null;
      v.fails = !v.anims;
      changed ||= !v.fails;
    }
    if (foot.length > 6) foot.splice(0, Infinity, foot.reduce(around)); // (each is a capture)
    return {
      changed,
      foot: foot.map((f) => { // relative to the box, and with room for shadows
        const c = meet({ left: f.left - 24, top: f.top - 24, right: f.right + 24, bottom: f.bottom + 24 }, area);
        return { left: c.left - area.left, top: c.top - area.top, right: c.right - area.left, bottom: c.bottom - area.top };
      }),
    };
  }

  /**
   * What hides part of the box at a scroll step, in px from its top and bottom edges, apart from what has been put aside:
   * - top / bottom: sticky or fixed bars inside the element, stuck to its edge, that could not be put
   *   aside (part of the content: shown once, at the top / bottom of the stitched image);
   * - topOut / bottomOut: things outside it floating over it, e.g. a cookie banner (not part of
   *   it: the rows under them are taken from another step, or reported as not captured);
   * - over: descriptions of those outside things.
   */
  function edgeBars(el, box) {
    const res = { top: 0, bottom: 0, topOut: 0, bottomOut: 0, over: [] };
    const bottomEdge = box.top + box.height;
    // Inside: stuck to an edge.
    for (const [e, v] of aside) {
      if (!v.fails || v.where === 'out') continue;
      const r = e.getBoundingClientRect();
      if (r.top <= box.top + 1 && r.bottom > box.top) res.top = Math.max(res.top, r.bottom - box.top);
      if (!box.cut && r.bottom >= bottomEdge - 1 && r.top < bottomEdge) res.bottom = Math.max(res.bottom, bottomEdge - r.top);
    }
    // Outside: whatever is on top anywhere in the top and bottom 40% of the box. Columns closer
    // than a third of the width apart, so that anything across a third of it is seen.
    // (Nearly all of that has been put aside. On a page with very many positioned things one point can take ms.)
    const band = box.height * 0.4;
    const over = new Map();
    const end = performance.now() + 300;
    const cols = [0.05, 0.2, 0.35, 0.5, 0.65, 0.8, 0.95].map((f) => box.left + box.width * f);
    for (let dy = 1; dy <= band && performance.now() < end; dy += 8) {
      for (const [y, atTop] of [[box.top + dy, true], [bottomEdge - 1 - dy, false]]) {
        if (!atTop && box.cut) continue;
        for (const x of cols) {
          // A frame floating over it counts as one thing (positions inside it are its own).
          const hit = stackAt(x, y).find((h) => !isAside(h));
          if (!hit || showsIn(el, hit) || showsIn(hit, el)) continue;
          // Something as big as the page (a backdrop, a transparent layer) can't be avoided by
          // scrolling: name it only.
          if (hit.getBoundingClientRect().height > band) { over.set(hit, tagDesc(hit)); continue; }
          // The floating thing that covers this point: the hit element, or an ancestor around it
          // that is still band-sized and visibly paints (a transparent wrapper hides nothing).
          let bar = hit;
          for (let p = flatParent(hit); p && !showsIn(p, el); p = flatParent(p)) {
            const pr = p.getBoundingClientRect();
            if (pr.height > band || pr.width > box.width * 1.5 + 40) break;
            if (paints(p)) bar = p;
          }
          over.set(bar, tagDesc(bar));
          // Only something across a good part of its width costs whole rows; a small widget in a
          // corner is just mentioned (it may show up in more than one part of the image).
          const r = bar.getBoundingClientRect();
          const wide = Math.min(r.right, box.left + box.width) - Math.max(r.left, box.left) >= box.width / 3;
          if (!wide) continue;
          if (atTop) res.topOut = Math.max(res.topOut, r.bottom - box.top);
          else res.bottomOut = Math.max(res.bottomOut, bottomEdge - r.top);
        }
      }
    }
    res.over = [...over.values()].slice(0, 3);
    // Floating things usually cast a shadow beyond their box.
    if (res.topOut) res.topOut += 8;
    if (res.bottomOut) res.bottomOut += 8;
    // A bar taller than 40% of the box is not a bar.
    for (const k of ['top', 'bottom', 'topOut', 'bottomOut']) res[k] = Math.min(Math.max(0, Math.ceil(res[k])), Math.floor(band));
    return res;
  }

  /**
   * The element's scrollport in viewport px, cut to the viewport (only what is on screen can be
   * captured without changing the layout). cut: its bottom is below the viewport.
   */
  function scrollBox(el) {
    const r = el.getBoundingClientRect();
    const left = Math.max(0, r.left + el.clientLeft);
    const top = Math.max(0, r.top + el.clientTop);
    const right = Math.min(vw(), r.left + el.clientLeft + el.clientWidth);
    const bottom = Math.min(vh(), r.top + el.clientTop + el.clientHeight);
    return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top), cut: bottom < r.top + el.clientTop + el.clientHeight - 1 };
  }

  /**
   * The long picture being taken, or null: { n: which one, el: what is scrolled for it, was: its scrollTop before,
   * now: where it was scrolled to last, around: what was scrolled to bring it into the window, { el, was, now },
   * each [left, top] }.
   */
  let taking = null;
  let pictures = 0;

  function scrollerInfo(o) {
    scrollerRestore(); // after one that could not (the user paused in the middle of it)
    const el = resolve(o);
    if (el.__error) return el;
    const se = document.scrollingElement || document.documentElement;
    if (el === se || el === document.body || el === document.documentElement) {
      return ERR('bad_args', 'That is the page itself: use screenshot with full_page: true and no element.');
    }
    if (isFrameEl(el) || el.ownerDocument !== document) {
      return ERR('bad_args', `${labelIn(el)} is ${isFrameEl(el) ? 'a frame' : 'in a frame'} (iframe): capturing all of what scrolls inside a frame in one image isn't supported yet. Scroll it with scroll (direction "down") and take more screenshots.`);
    }
    const cs = getComputedStyle(el);
    if (!(SCROLLS.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1)) {
      return ERR('bad_args', `${label(el)} does not scroll vertically (its content fits). Screenshot it without full_page, or pass the element that scrolls.`);
    }
    if (!(el.clientWidth > 0 && el.clientHeight > 0)) return ERR('no_element', `${label(el)} has no visible area.`);
    if (transformed(el)) {
      return ERR('bad_args', `${label(el)} is shown scaled, zoomed or rotated (CSS): capturing all of what scrolls in it in one image isn't supported then. Scroll it with scroll (direction "down") and take more screenshots.`);
    }
    // Its top edge must be on screen: rows above the viewport could never be captured. And enough of
    // it: with a few rows at the window's edge it would take a capture for each of those few. In the
    // middle, if it fits, where a bar that stays at the top of the page doesn't hide its first rows.
    const r = el.getBoundingClientRect();
    const fits = r.height <= vh();
    const little = r.bottom > vh() + 1 && (fits || vh() - r.top < vh() / 2);
    let around = [];
    if (r.top < 0 || r.top >= vh() || r.left < 0 || r.left >= vw() || little) {
      for (let p = flatParent(el); p; p = flatParent(p)) around.push({ el: p, was: [p.scrollLeft, p.scrollTop] });
      try { el.scrollIntoView({ block: fits ? 'center' : 'start', inline: 'start', behavior: 'instant' }); } catch { el.scrollIntoView(true); }
      around = around.map((p) => ({ ...p, now: [p.el.scrollLeft, p.el.scrollTop] })).filter(({ was, now }) => was.join() !== now.join());
    }
    const box = scrollBox(el);
    asideFor = setTimeout(scrollerRestore, 30_000);
    taking = { n: ++pictures, el, was: el.scrollTop, now: el.scrollTop, around };
    if (box.width < 1 || box.height < 1) {
      scrollerRestore();
      return ERR('no_element', `${tagDesc(el)} could not be scrolled into the viewport.`);
    }
    return { ref: ref(el), desc: tagDesc(el), height: el.scrollHeight, doc: docToken, n: taking.n };
  }

  /**
   * Scroll the element to o.top (if given), put aside what stays in place (first: for the first part of the
   * picture) and report where it really is, its box, and its edge bars. changed: something was put aside or back
   * now; foot: where in the box the things are that are only in the last part, if this is it (atEnd); bars: only
   * without o.top (right after scrolling, the page has not reacted to it yet). Names of what stays in place:
   * showing: in this part; floats: all of it, with late: that which began to only after the first part; again:
   * can't be put aside, and may be in more than one part.
   */
  function scrollerStep(o) {
    const el = resolve({ ref: o.ref, doc: o.doc });
    if (el.__error) return el;
    // (Without that, nothing would be put back afterwards.)
    if (taking?.n !== o.n) return ERR('busy', 'Not done: something else began to work in this page while the picture was being taken, so it was put back as it was. Take the screenshot again.');
    if (o.top != null) {
      try { el.scrollTo({ top: o.top, behavior: 'instant' }); } catch { el.scrollTop = o.top; }
    }
    taking.now = el.scrollTop;
    const box = scrollBox(el);
    const atEnd = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
    const { changed, foot } = putAside(el, box, { first: o.first, last: atEnd });
    const bars = o.top == null ? edgeBars(el, box) : null;
    // What can't be put aside, and has moved among the rest since the last look. (Bars at the edge are kept out of the
    // other parts, see edgeBars(), which finds what comes from outside in the upper and lower 40%.)
    const band = box.height * 0.4;
    for (const [e, v] of aside) {
      if (!v.fails) continue;
      const r = e.getBoundingClientRect();
      const [above, below] = [r.top - box.top, box.top + box.height - r.bottom];
      const y = above + el.scrollTop;
      const under = box.cut ? Infinity : below; // (then its lower part is not looked at)
      const kept = v.where === 'out' ? above <= band || under <= band : (above <= 1 || under <= 1) && r.height <= band;
      if (Math.abs(y - (v.y ?? y)) > 2 && !kept) v.again = true;
      v.y = y;
    }
    const names = (f) => [...new Set([...aside.values()].filter(f).map((v) => v.desc))].slice(0, 20);
    return {
      top: el.scrollTop, height: el.scrollHeight, atEnd, box, bars, changed, foot,
      showing: names((v) => v.showing),
      floats: names((v) => v.where !== 'flow' && !v.fails && !v.late),
      late: names((v) => v.late && !v.fails),
      again: names((v) => v.again),
      scrollX: window.scrollX, scrollY: window.scrollY, doc: docToken,
    };
  }

  /**
   * Put everything that was put aside back, and the scroll positions, unless someone else has moved them meanwhile.
   * n: after this picture, so not if another one is being taken by now.
   */
  function scrollerRestore(n) {
    if (n != null && n !== taking?.n) return;
    asideOver();
    if (!taking) return;
    const { el, was, now, around } = taking;
    taking = null;
    for (const p of [...around, { el, was: [el.scrollLeft, was], now: [el.scrollLeft, now] }]) {
      if (Math.abs(p.el.scrollLeft - p.now[0]) > 2 || Math.abs(p.el.scrollTop - p.now[1]) > 2) continue;
      try { p.el.scrollTo({ left: p.was[0], top: p.was[1], behavior: 'instant' }); } catch { [p.el.scrollLeft, p.el.scrollTop] = p.was; }
    }
  }

  /** Does a frame's document scroll vertically (as a whole)? */
  function docScrollsY(d) {
    const se = d.scrollingElement || d.documentElement;
    if (!(se.scrollHeight > se.clientHeight + 1)) return false;
    if (getComputedStyle(d.documentElement).overflowY === 'hidden') return false;
    return !(d.body && getComputedStyle(d.documentElement).overflowY === 'visible' && getComputedStyle(d.body).overflowY === 'hidden');
  }

  /**
   * The element the page's content scrolls in, when the page itself doesn't scroll. It may be a
   * frame (its document scrolls) or inside one: then frame is true (it can't be stitched yet).
   */
  function mainScroller() {
    const best = { el: null, area: 0, frame: null };
    const seen = new Set();
    for (const [fx, fy] of [[0.5, 0.5], [0.3, 0.6], [0.7, 0.6], [0.5, 0.8]]) {
      const h = deepHit(vw() * fx, vh() * fy);
      for (let p = h.el; p && !isRootEl(p); p = flatParent(p)) {
        if (seen.has(p)) continue;
        seen.add(p);
        const cs = getComputedStyle(p);
        if (!(SCROLLS.test(cs.overflowY) && cs.overflowY !== 'hidden' && p.scrollHeight > p.clientHeight + 1)) continue;
        const area = p.clientWidth * p.clientHeight;
        if (area > best.area) Object.assign(best, { el: p, area, frame: null });
      }
      for (const fe of h.frames) {
        if (seen.has(fe)) continue;
        seen.add(fe);
        const d = frameDoc(fe);
        if (!d || !docScrollsY(d)) continue;
        const b = contentBox(fe);
        const area = (b.right - b.left) * (b.bottom - b.top);
        if (area > best.area) Object.assign(best, { el: fe, area, frame: d });
      }
    }
    if (!best.el || best.area < vw() * vh() * 0.3) return null;
    if (best.frame) {
      const se = best.frame.scrollingElement || best.frame.documentElement;
      return { ref: ref(best.el), desc: frameName(best.el), height: se.scrollHeight, frame: true };
    }
    const framed = best.el.ownerDocument !== document;
    return { ref: ref(best.el), desc: tagDesc(best.el) + inFrame(best.el), height: best.el.scrollHeight, frame: framed };
  }

  // ---- wait_for --------------------------------------------------------------------------------
  /**
   * One check of a wait_for condition, in the page and the frames cctether can reach. With
   * o.locate, a text found is also located (in this same check, so it names where it was found).
   */
  function waitCheck(o) {
    let found = false;
    let desc = '';
    // As for find, any white space is like any other: a no-break space, a line break, the tab
    // between the cells of a table. (Text that is nothing else is looked for as it is.)
    const want = norm(o.text);
    // (A word has no white space in it, so it tells quickly that a long page doesn't have the text.)
    const word = want.split(' ').reduce((a, b) => (b.length > a.length ? b : a));
    const holds = (t) => t.includes(o.text) || (want !== '' && t.includes(word) && norm(t).includes(want));
    if (o.selector) {
      outer: for (const d of allDocs()) {
        const list = queryAll(d, o.selector);
        if (list.__error) return list;
        for (const el of list) {
          // Visible text only: a hidden "Ready" inside a visible box doesn't count.
          if (rendered(el) && (!o.text || holds(textOf(el)) || (!isHtml(el) && drawnText(el).some(holds)))) {
            found = true;
            desc = say`[${tell(el)}] ${labelIn(el)}`;
            break outer;
          }
        }
      }
    } else {
      let where = null;
      for (const d of allDocs()) {
        if (holds(d.body ? textOf(d.body) : d.documentElement.textContent || '')) { found = true; where = d; break; }
      }
      // Located in the document the text was found in, not wherever something else matches.
      if (found && o.locate) {
        const ms = textMatches(o.text, null, [where]);
        if (!ms.__error && ms.length) {
          const more = ms.length > 1 ? say` (and ${ms.length - 1} more ${ms.length > 2 ? say`places` : say`place`})` : '';
          desc = say`[${tell(ms[0].el)}] ${labelIn(ms[0].el)}${more}`;
        }
      }
    }
    return { found, desc, pdf: isPdf(), t0: performance.timeOrigin, ...unseen() };
  }

  /** Does the tab show a PDF? */
  const isPdf = () => pdfDoc(document);

  // ---- scrolling -------------------------------------------------------------------------------
  const SCROLLS_AUTO = /(auto|scroll|overlay)/;

  /** Does element n scroll by itself (not counting a document's own scrolling)? */
  function scrollsBox(n) {
    const cs = getComputedStyle(n);
    return (SCROLLS_AUTO.test(cs.overflowY) && n.scrollHeight > n.clientHeight + 1)
      || (SCROLLS_AUTO.test(cs.overflowX) && n.scrollWidth > n.clientWidth + 1);
  }

  /**
   * The areas that scroll around viewport point (x, y), innermost first: elements, and the
   * documents of frames cctether can reach (as their scrollingElement). The page itself is not
   * in it (it is reported separately).
   */
  function scrollChainAt(x, y) {
    const out = [];
    for (let n = deepElementFromPoint(x, y), i = 0; n && i < 5000 && out.length < 12; n = upNode(n), i++) {
      if (n.nodeType === 9) {
        if (n === document) break;
        const se = n.scrollingElement || n.documentElement;
        if (se.scrollHeight > se.clientHeight + 1 || se.scrollWidth > se.clientWidth + 1) out.push(se);
        continue;
      }
      if (n.nodeType !== 1 || n === n.ownerDocument.scrollingElement || n === n.ownerDocument.body) continue;
      if (scrollsBox(n)) out.push(n);
    }
    return out;
  }

  /** How a scrolling area is named: a frame's document as the frame. */
  function scrollDesc(sc) {
    const d = sc.ownerDocument;
    if (d !== document && sc === (d.scrollingElement || d.documentElement)) return frameName(hostFrame(d));
    return tagOf(sc) + inFrame(sc);
  }

  /** The scrolling areas o.chain (their numbers) of the document o.doc, or null if that or one of them is gone. */
  function watched(o) {
    const els = o.doc === docToken ? o.chain.map(refEl) : [null];
    return els.every(Boolean) ? els : null;
  }

  /**
   * The page's scroll position, and those of the areas around a point: with x, y, found there
   * now; with chain (their numbers, from an earlier call), the same areas again (lost: one of
   * them is gone, or the page is another).
   */
  function scrollState(o) {
    const se = document.scrollingElement || document.documentElement;
    const out = {
      page: {
        x: Math.round(window.scrollX), y: Math.round(window.scrollY),
        maxX: Math.max(0, se.scrollWidth - se.clientWidth), maxY: Math.max(0, se.scrollHeight - se.clientHeight),
        vw: vw(), vh: vh(),
      },
      chain: [],
      doc: docToken,
    };
    let els = [];
    if (o && o.chain) {
      els = watched(o);
      if (!els) return { ...out, lost: true };
    } else if (o && o.x != null) els = scrollChainAt(o.x, o.y);
    out.from = positions(els);
    out.chain = els.map((sc) => ({
      ref: ref(sc), desc: scrollDesc(sc), top: Math.round(sc.scrollTop), left: Math.round(sc.scrollLeft),
      maxTop: sc.scrollHeight - sc.clientHeight, maxLeft: sc.scrollWidth - sc.clientWidth,
    }));
    return out;
  }

  /**
   * What there is at (x, y) that may use the wheel for itself without cctether seeing it (a map
   * zooms, another site's frame scrolls), or null. (A page that is a PDF: see wheelRest.)
   */
  function wheelUser(x, y) {
    const hit = deepElementFromPoint(x, y);
    if (isFrameEl(hit)) return say`${frameName(hit)}, which cctether can't look into`;
    if (hit?.localName === 'canvas') return say`a drawn area (canvas), like a map or a chart`;
    return ['embed', 'object'].includes(hit?.localName) ? say`an embedded document (<${hit.localName}>)` : null;
  }

  /** The wheel events since wheelWatch, and how to stop looking. */
  let wheel = null;

  /** scrollState() at (x, y) before the wheel turns there; from now on note what the page does with the event. */
  function wheelWatch(o) {
    wheelUnwatch();
    const st = { events: [], user: wheelUser(o.x, o.y), offs: [], timer: 0 };
    for (const d of allDocs()) {
      const w = d.defaultView;
      if (!w) continue;
      const on = (e) => { if (e.isTrusted) st.events.push(e); };
      w.addEventListener('wheel', on, { capture: true, passive: true });
      st.offs.push(() => w.removeEventListener('wheel', on, { capture: true }));
    }
    st.timer = setTimeout(() => { if (wheel === st) wheelUnwatch(); }, 20_000); // nobody came to ask
    wheel = st;
    return { ...scrollState(o), foreign: foreignFrame(deepElementFromPoint(o.x, o.y)) };
  }

  function wheelUnwatch() {
    if (!wheel) return;
    clearTimeout(wheel.timer);
    for (const off of wheel.offs) { try { off(); } catch { /* frame gone */ } }
    wheel = null;
  }

  /** Where the areas are, to the fraction of a px: slow movements begin and end with less than one. */
  const positions = (els) => [window.scrollX, window.scrollY, ...els.flatMap((el) => [el.scrollLeft, el.scrollTop])].join();

  /**
   * Wait until nothing moves any more, for some frames and some time (a tab in the background may
   * draw few), at most o.ms. from: the positions before; if nothing has moved from there, the wait is
   * longer, as the movement may only be about to begin. Returns whether it stands still.
   */
  async function standstill(where, from, ms) {
    let last = from ?? where();
    let since = performance.now();
    let frames = 0;
    for (const until = since + ms; performance.now() < until;) {
      await nextFrame();
      frames++;
      const now = where();
      if (now !== last) {
        last = now;
        since = performance.now();
        frames = 0;
      } else if (frames >= 4 && performance.now() - since > (now === from ? 300 : 100)) return true;
    }
    return false;
  }

  /**
   * After the wheel turned: scrollState() of the areas o.chain once everything stands still.
   * still: whether it does; user: what may have used the wheel (see wheelUser), if anything; pdf:
   * the page is one, and shows no position at all.
   */
  async function wheelRest(o) {
    const still = await standstill(() => positions(watched(o) ?? []), o.from, o.ms);
    const taken = wheel?.events.some((e) => e.defaultPrevented) ? say`something in the page that uses the wheel itself, as maps do to zoom` : null;
    const user = wheel?.user ?? taken;
    wheelUnwatch();
    return { ...scrollState(o), still, user, pdf: isPdf() };
  }

  /**
   * Where the middle of the element o.ref is once the page stands still (at most o.ms; at: null if
   * the page took it out meanwhile), whether it can be seen there, hidden: whether it has no place
   * in the page at all, and scrollState().
   */
  async function scrolledTo(o) {
    const el = resolve(o);
    if (el.__error && o.doc !== docToken) return el;
    if (!el.__error) await standstill(() => { const r = el.getBoundingClientRect(); return [positions([]), r.left, r.top].join(); }, null, o.ms);
    cache = {};
    const st = scrollState({});
    if (el.__error || !el.isConnected) return { ...st, at: null, seen: false };
    const r = topRect(el);
    const hidden = !el.checkVisibility();
    return { ...st, at: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }, seen: !hidden && !where(el), hidden };
  }

  function scrollTo(o) {
    const el = resolve(o);
    if (el.__error) return el;
    const late = isLate(el);
    scrollIntoViewCentered(el);
    const r = topRect(el);
    return { desc: labelIn(el), x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), ref: ref(el), doc: docToken, late };
  }

  /**
   * Fallback when a synthetic wheel event did not scroll anything: scroll the first of the areas
   * (o.chain, from scrollState) that can still move that way, else the page. Not done (false) if
   * one of them is gone, or the page: then cctether can't tell what the wheel would have moved.
   */
  function scrollByJs(o) {
    const els = watched(o);
    if (!els) return false;
    const can = (sc) => (o.dy > 0 ? sc.scrollTop < sc.scrollHeight - sc.clientHeight - 1 : o.dy < 0 ? sc.scrollTop > 0
      : o.dx > 0 ? sc.scrollLeft < sc.scrollWidth - sc.clientWidth - 1 : sc.scrollLeft > 0);
    const target = els.find(can) || document.scrollingElement || document.documentElement;
    try { target.scrollBy({ left: o.dx, top: o.dy, behavior: 'instant' }); } catch { target.scrollBy(o.dx, o.dy); }
    return true;
  }

  // ---- upload_file (SPEC §5.2) -----------------------------------------------------------------
  // tools/upload.js names the target once (uploadTarget), passes the files' bytes in, in pieces
  // (uploadChunk), has the files made and set, or a drop made ready (uploadAssign), then fires the
  // events (uploadDispatch). The page can't see this world, so nothing reaches it before
  // uploadAssign. The bytes are kept for that one upload only (uploadDrop, or the next upload).
  const UPLOAD_MAX = 20 * 1024 * 1024;
  const isFileInput = (el) => !!el && el.nodeType === 1 && el.localName === 'input' && String(el.type).toLowerCase() === 'file';
  let upload = null; // { id, sizes, parts: Uint8Array[][], got: number[], dt, timer }
  /** The bytes are dropped after this even if nobody says so (the cleanup call can fail, e.g. under a dialog). */
  const UPLOAD_KEEP_MS = 60_000;
  function setUpload(u) {
    if (upload) clearTimeout(upload.timer);
    upload = u;
    if (u) u.timer = setTimeout(() => { if (upload === u) upload = null; }, UPLOAD_KEEP_MS);
  }
  const GONE = 'The page navigated or reloaded during the upload, so nothing was given to it.';

  function fileInputs() {
    const out = [];
    for (const d of allDocs()) for (const el of d.querySelectorAll('input[type=file i]')) out.push(el);
    return out;
  }

  function fileInputLine(el) {
    const bits = [];
    const acc = el.getAttribute('accept');
    if (acc) bits.push(`accept=${JSON.stringify(clip(acc, 80))}`);
    if (el.multiple) bits.push('multiple');
    if (disabled(el)) bits.push('disabled');
    if (el.webkitdirectory) bits.push('folders');
    bits.push(rendered(el) ? 'visible' : 'hidden');
    const lab = el.labels && [...el.labels].map((l) => norm(textOf(l))).find(Boolean);
    if (lab) bits.push(`label ${JSON.stringify(clip(lab, 60))}`);
    return `[${tell(el)}] ${labelIn(el)}: ${bits.join(', ')}`;
  }

  /** File inputs inside el (drop zones usually have one, often hidden). */
  const innerFileInputs = (el) => [...el.querySelectorAll('input[type=file i]')];

  function fileInputList() {
    const all = fileInputs();
    const lines = all.slice(0, 20).map(fileInputLine);
    if (all.length > 20) lines.push(say`… and ${all.length - 20} more`);
    return lines;
  }

  /** The origin of a document's realm ('null' if opaque): srcdoc and about:blank frames share their parent's. */
  const realmOrigin = (d) => { try { return String(d.defaultView.origin); } catch { return 'null'; } };

  /** Why a file input can't take `count` files, or null. */
  function inputRefusal(el, count) {
    if (disabled(el)) return say`${labelIn(el)} is disabled`;
    if (el.webkitdirectory) return say`${labelIn(el)} is for choosing a folder, which upload_file doesn't do`;
    if (count > 1 && !el.multiple) return say`${labelIn(el)} takes one file (it has no "multiple"), and ${count} were given`;
    return null;
  }

  /** The element the files go to: a file input (or the one a label is for), or with drop, a drop zone. */
  function uploadTarget(o) {
    let el;
    if (o.ref == null && o.selector == null && o.text == null) {
      if (o.drop) return ERR('bad_args', 'Say which element to drop the files on: `ref`, `selector` or `text`.');
      const all = fileInputs();
      if (!all.length) {
        return ERR('no_element', `There is no file input on the page that cctether can reach.${blindNote()} `
          + 'Pages that open a file chooser from a button usually have a hidden one; if it is in another site\'s frame or a closed shadow root, or the page makes it only when clicked, ask the user to choose the file.');
      }
      if (all.length > 1) return ERR('ambiguous', `The page has ${all.length} file inputs, so cctether did not pick one. Pass the ref of the right one:`, fileInputList());
      el = all[0];
    } else {
      el = resolve(o);
      if (el.__error) return el;
    }
    let t = el;
    if (o.drop) {
      if (isFileInput(t)) return ERR('bad_args', `${labelIn(t)} is a file input: pass it without drop (drop is for drop zones).`);
      if (!rendered(t)) return ERR('no_element', `${labelIn(t)} is not visible (hidden or zero size), so it is not a drop zone the user could drop on.`);
    } else {
      if (!isFileInput(t) && t.localName === 'label' && isFileInput(t.control)) t = t.control;
      if (!isFileInput(t)) {
        const inner = innerFileInputs(el);
        if (inner.length === 1) {
          return ERR('no_element', `${labelIn(el)} is not a file input, but it contains one: pass its ref (without drop) to set the files on it:`, [fileInputLine(inner[0])]);
        }
        const list = fileInputList();
        return ERR('no_element', `${labelIn(el)} is not a file input (<input type=file>) or the label of one, so upload_file can't set files on it. `
          + (list.length ? 'These are the file inputs cctether can reach; pass the ref of the right one (or pass drop: true to drop the files on the element instead):' : `The page has no file input cctether can reach.${blindNote()} To drop the files on the element instead, pass drop: true.`),
        list.length ? list : undefined);
      }
      const why = inputRefusal(t, o.count);
      if (why) return ERR('bad_args', `Not done: ${why}.`);
    }
    const inner = o.drop ? innerFileInputs(t) : [];
    return {
      ref: ref(t), doc: docToken, desc: labelIn(t), input: isFileInput(t),
      inner: inner.length === 1 ? ref(inner[0]) : null,
      origin: realmOrigin(t.ownerDocument), top: realmOrigin(document),
      accept: isFileInput(t) ? t.getAttribute('accept') || '' : '',
    };
  }

  function fromBase64(b64) {
    if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(b64);
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /** Start an upload ({ begin, sizes }) or add a piece of file `file` ({ b64 }). */
  function uploadChunk(o) {
    if (o.doc !== docToken) return ERR('navigated', GONE);
    if (o.begin) {
      setUpload(null);
      const total = o.sizes.reduce((a, b) => a + b, 0);
      if (!(total <= UPLOAD_MAX)) return ERR('bad_args', 'The files are too large.');
      setUpload({ id: o.id, sizes: o.sizes, parts: o.sizes.map(() => []), got: o.sizes.map(() => 0), dt: null });
      return true;
    }
    const u = upload;
    if (!u || u.id !== o.id || !u.parts) return ERR('navigated', GONE);
    const bytes = fromBase64(o.b64);
    if (!(o.file >= 0 && o.file < u.sizes.length) || u.got[o.file] + bytes.length > u.sizes[o.file]) {
      setUpload(null);
      return ERR('internal', 'cctether passed a file into the page wrongly, so nothing was given to it.');
    }
    u.parts[o.file].push(bytes);
    u.got[o.file] += bytes.length;
    return true;
  }

  /**
   * Make the files (in the target's own frame) and set them on the file input, or keep them for
   * the drop. Checks first that it is still the same element, page and site. Fires no events.
   */
  function uploadAssign(o) {
    const u = upload;
    if (!u || u.id !== o.id || !u.parts || o.doc !== docToken) return ERR('navigated', GONE);
    if (u.got.some((g, i) => g !== u.sizes[i])) { setUpload(null); return ERR('internal', 'Part of a file did not reach the page, so nothing was given to it.'); }
    const el = resolve({ ref: o.ref, doc: o.doc });
    if (el.__error) { setUpload(null); return ERR('stale_ref', 'The element was removed (or its frame navigated) during the upload, so nothing was given to the page. Find it again, then retry.'); }
    const d = el.ownerDocument;
    if (realmOrigin(d) !== o.origin || realmOrigin(document) !== o.origin) { setUpload(null); return ERR('navigated', `The page is no longer on ${o.origin}, so nothing was given to it.`); }
    if (isFileInput(el) !== !o.drop) { setUpload(null); return ERR('stale_ref', 'The element changed during the upload, so nothing was given to the page. Find it again, then retry.'); }
    if (!o.drop) {
      const why = inputRefusal(el, o.files.length);
      if (why) { setUpload(null); return ERR('bad_args', `Not done: ${why}.`); }
    }
    const W = d.defaultView;
    const dt = new W.DataTransfer();
    const now = Date.now();
    o.files.forEach((f, i) => dt.items.add(new W.File(u.parts[i], f.name, { type: f.type, lastModified: now })));
    u.parts = null; // the files hold the bytes now
    const list = (fl) => [...fl].map((f) => ({ name: f.name, size: f.size, type: f.type }));
    if (o.drop) {
      u.dt = dt;
      return { before: 0, got: list(dt.files) };
    }
    const before = el.files ? el.files.length : 0;
    el.files = dt.files;
    return { before, got: list(el.files || []) };
  }

  /** Fire input and change on the file input, or dragenter, dragover and drop on the drop zone. */
  function uploadDispatch(o) {
    const u = upload;
    setUpload(null);
    if (!u || u.id !== o.id || o.doc !== docToken) return ERR('navigated', 'the page navigated or reloaded before the events were fired');
    const el = resolve({ ref: o.ref, doc: o.doc });
    if (el.__error) return ERR('stale_ref', 'the element was removed before the events were fired');
    if (realmOrigin(el.ownerDocument) !== o.origin || realmOrigin(document) !== o.origin) return ERR('navigated', `the page is no longer on ${o.origin}`);
    if (o.drop && !u.dt) return ERR('internal', 'the files for the drop were not ready');
    const W = el.ownerDocument.defaultView;
    if (!o.drop) {
      el.dispatchEvent(new W.Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new W.Event('change', { bubbles: true }));
      return { after: el.files ? el.files.length : 0, connected: el.isConnected };
    }
    const r = el.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, composed: true, dataTransfer: u.dt, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    el.dispatchEvent(new W.DragEvent('dragenter', init));
    const over = el.dispatchEvent(new W.DragEvent('dragover', init));
    const drop = el.dispatchEvent(new W.DragEvent('drop', init));
    // dispatchEvent is false when a listener called preventDefault: the page took part.
    return { accepted: !over, handled: !drop };
  }

  /** Forget the bytes of upload o.id (it stopped). */
  function uploadDrop(o) {
    if (upload && upload.id === o.id) setUpload(null);
    return true;
  }

  // ---- a sketch of what the window shows (careful mode, SPEC §5.2) -------------------------------
  const SKETCH_CONTROLS = 'button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="textbox"], [role="searchbox"], [role="combobox"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [role="menuitem"], [contenteditable=""], [contenteditable="true"]';
  const SKETCH_PIECES = 8000;
  const SKETCH_BOXES = 1500;
  const SKETCH_TEXT = 200000;

  /**
   * What a sketch is drawn from; nothing here is a picture. { w, h, y, blocks, boxes, more }:
   * blocks: { text, at: [[from, to, x, y, w, h, size, look, how, edge]...] }. A block's text is whole, also where
   *   elements divide a word or a part is out of sight: the extension judges it before it draws any of it.
   *   at: the words in sight (those that go on in the next line, in parts). look: 1 bold, 2 of letters all
   *   as wide, 3 both. how: 1 in the middle of the box, 2 as a hint, 3 no text to draw (more than one line,
   *   after all). edge: how far to the right it is in sight.
   * boxes: [x, y, w, h, kind]: control, round (a radio button), check, picture, frame, dialog.
   */
  function sketch() {
    const blocks = [];
    const boxes = [];
    let block = { text: '', at: [] };
    let [pieces, more] = [0, false];
    const endBlock = () => {
      const { text, at } = block;
      if (at.length) {
        // (Lines are judged one by one: those out of sight aren't needed.)
        const from = text.lastIndexOf('\n', at[0][0]) + 1;
        const end = text.indexOf('\n', at.at(-1)[1]);
        const cut = text.slice(from, end < 0 ? undefined : end);
        const whole = cut.length <= SKETCH_TEXT;
        if (!whole) more = true;
        blocks.push({ text: whole ? cut : '', at: at.map(([a, b, ...r]) => (whole ? [a - from, b - from, ...r] : [0, 0, ...r])) });
      }
      block = { text: '', at: [] };
    };
    const clips = new Map();
    const clipOf = (e) => {
      if (!clips.has(e)) clips.set(e, meet(docClip(e.ownerDocument), shift(clipBy(scrollers(e), INF), docOffset(e.ownerDocument))));
      return clips.get(e);
    };
    /** The same for what is in e: it can cut that off itself. */
    const insides = new Map();
    const insideOf = (e, cs) => {
      if (!insides.has(e)) {
        const cuts = (v) => /auto|scroll|hidden|clip/.test(v) && !/^(inline|contents)$/.test(cs.display) && !isRootEl(e);
        const own = clipBy([{ el: e, x: cuts(cs.overflowX), y: cuts(cs.overflowY) }], INF);
        insides.set(e, meet(clipOf(e), shift(own, docOffset(e.ownerDocument))));
      }
      return insides.get(e);
    };
    /** The part of r (in the page's viewport) within c that shows, if it is not under something else; else null. */
    const inSight = (r, e, cs, within) => {
      const c = meet(r, within);
      if (c.right - c.left < 2 || c.bottom - c.top < 2) return null;
      if (cs.pointerEvents === 'none') return c;
      const y = (c.top + c.bottom) / 2;
      const seen = [0.5, 0.1, 0.9].some((k) => {
        const hit = deepElementFromPoint(c.left + (c.right - c.left) * k, y);
        return hit && (hit === e || composedContains(e, hit) || (cs.display === 'contents' && composedContains(hit, e)));
      });
      return seen ? c : null;
    };
    const put = (from, to, r, cs, how = 0, edge = r.right) => {
      if (r.left >= edge) return;
      if (++pieces > SKETCH_PIECES) { more = true; return; }
      block.at.push([from, to, r.left, r.top, r.right - r.left, r.bottom - r.top, parseFloat(cs.fontSize) || 14,
        (parseInt(cs.fontWeight, 10) >= 600) + 2 * /mono|courier|consolas|menlo/i.test(cs.fontFamily), how, edge].map((v) => Math.round(v * 100) / 100));
    };
    const putText = (node, e, cs) => {
      const data = node.data;
      const start = block.text.length;
      const keep = cs.whiteSpaceCollapse;
      const masked = cs.webkitTextSecurity && cs.webkitTextSecurity !== 'none';
      block.text += masked ? '\uFFFD' : keep === 'collapse' ? data.replace(/[\n\r\t\f]/g, ' ') : data;
      if (!/\S/.test(data) || pieces > SKETCH_PIECES) return;
      const range = node.ownerDocument.createRange();
      const o = docOffset(node.ownerDocument);
      const rectOf = (a, b) => { range.setStart(node, a); range.setEnd(node, b); return range.getBoundingClientRect(); };
      const all = rectOf(0, data.length);
      const c = insideOf(e, cs);
      const beside = (r) => r.right + o.x <= c.left || r.left + o.x >= c.right || r.bottom + o.y <= c.top || r.top + o.y >= c.bottom;
      if (!all.width || beside(all)) return;
      const next = (i) => { while (i < data.length && /\s/.test(data[i])) i++; return i; };
      const charAt = (i) => rectOf(i, Math.min(data.length, i + (data.codePointAt(i) > 0xffff ? 2 : 1)));
      const add = (a, b) => {
        while (b > a && /\s/.test(data[b - 1])) b--;
        const r = rectOf(a, b);
        if (beside(r)) return;
        const lines = new Set([...range.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top)));
        const shown = inSight(shift(r, o), e, cs, c);
        if (!shown) return;
        if (masked) put(start, start + 1, shown, cs);
        else if (lines.size > 1) put(start + a, start + b, shown, cs, 3);
        else for (const m of data.slice(a, b).matchAll(/\S+/g)) put(start + a + m.index, start + a + m.index + m[0].length, shift(rectOf(a + m.index, a + m.index + m[0].length), o), cs, 0, shown.right);
      };
      const first = next(0);
      if (range.getClientRects().length === 1) return add(first, data.length);
      // Where the lines begin: a character is in the line of the first one if it stands as high.
      for (let a = first; a < data.length && pieces <= SKETCH_PIECES;) {
        const { top, bottom } = charAt(a);
        if (top + o.y >= c.bottom) break;
        const sameLine = (i) => { const r = charAt(i); return r.top < bottom - 1 && r.bottom > top + 1; };
        const above = bottom + o.y <= c.top; // (quickly past what has been scrolled away)
        const goesOn = above ? (i) => charAt(i).bottom + o.y <= c.top : sameLine;
        let [lo, hi] = [a, data.length]; // lo is in it, hi is not
        for (let step = 32; lo + step < data.length; step *= 2) {
          const i = next(lo + step);
          if (i >= data.length || !goesOn(i)) { hi = Math.min(hi, lo + step); break; }
          lo = i;
        }
        while (hi - lo > 1) {
          const mid = (lo + hi) >> 1;
          const i = next(mid);
          if (i < hi && goesOn(i)) lo = i;
          else hi = mid;
        }
        const to = Math.min(data.length, lo + (data.codePointAt(lo) > 0xffff ? 2 : 1));
        if (!above) add(a, to);
        a = Math.max(a + 1, next(to));
      }
    };
    const box = (e, cs, kind, least = 6) => {
      const r = topRect(e);
      if (r.width < least || r.height < least) return null;
      const c = inSight(r, e, cs, clipOf(e));
      if (!c) return null;
      if (boxes.length < SKETCH_BOXES) boxes.push([c.left, c.top, c.right - c.left, c.bottom - c.top].map(Math.round).concat(kind));
      else more = true;
      return c;
    };
    /** What a field says of itself. What it holds is not drawn: see the list of elements for that. */
    const field = (e, cs) => {
      const type = e.localName === 'input' ? e.type : '';
      const c = box(e, cs, type === 'radio' ? 'round' : type === 'checkbox' ? 'check' : type === 'image' ? 'picture' : 'control');
      if (!c) return;
      const button = ['button', 'submit', 'reset'].includes(type);
      const says = button ? e.value || { submit: 'Submit', reset: 'Reset' }[type] || '' : e.localName !== 'select' && !e.value ? e.placeholder || '' : '';
      if (!says.trim()) return;
      endBlock();
      // (Like the text of an element, see putText.)
      const dots = getComputedStyle(e, button ? null : '::placeholder').webkitTextSecurity;
      block.text = dots && dots !== 'none' ? '\uFFFD' : says.replace(/[^\S\uFEFF]/g, ' ');
      put(0, block.text.length, topRect(e), cs, button ? 1 : 2);
      endBlock();
    };
    const kids = (node, e, cs) => {
      for (const k of flatKids(node)) {
        if (k.nodeType === 3) { if (e && cs.visibility === 'visible' && !faint(e)) putText(k, e, cs); } else if (k.nodeType === 1) walk(k);
      }
    };
    const seen = new Map();
    const faint = (e) => {
      if (!seen.has(e)) seen.set(e, getComputedStyle(e).display !== 'contents' && !e.checkVisibility({ opacityProperty: true, checkOpacity: true }));
      return seen.get(e);
    };
    const walk = (e) => {
      if (/^(script|style|noscript|template|title|defs)$/.test(e.localName)) return;
      const cs = getComputedStyle(e);
      if (cs.display !== 'contents' && !e.checkVisibility()) return;
      if (e.localName === 'br') { block.text += '\n'; return; }
      const control = e.matches(SKETCH_CONTROLS);
      const apart = control || breaksLine(e) || e.localName === 'text'; // (the names of buttons side by side are no word)
      if (apart) endBlock();
      const visible = cs.visibility === 'visible' && !faint(e);
      if (isFrameEl(e)) {
        const d = frameDoc(e);
        const inside = d && plainDoc(d);
        if (visible) box(e, cs, inside ? 'frame' : 'picture', 10);
        if (inside && visible) { endBlock(); walk(d.body || d.documentElement); endBlock(); }
      } else if (/^(input|select|textarea)$/.test(e.localName)) {
        if (visible) field(e, cs);
        block.text += ' ';
      } else if (OWN_RULES.has(e.localName) || e.localName === 'svg') {
        if (visible) box(e, cs, 'picture', 10);
        if (e.localName === 'svg') { endBlock(); kids(e, e, cs); endBlock(); } else block.text += ' ';
      } else {
        if (visible && control) box(e, cs, e.getAttribute('role') === 'radio' ? 'round' : e.getAttribute('role') === 'checkbox' ? 'check' : 'control');
        else if (visible && e.matches('dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]')) box(e, cs, 'dialog', 40);
        if (cs.contentVisibility !== 'hidden') kids(e, e, cs);
      }
      if (apart) endBlock();
    };
    const root = document.body || document.documentElement;
    if (root) walk(root);
    endBlock();
    return { w: vw(), h: vh(), y: Math.round(scrollY), url: location.href, title: document.title, blocks, boxes, more };
  }

  const api = {
    sketch, readText, interactive, html, find, point, pointNow, openPoint, openCheck, pressCheck, clickPoint, clickAway, clickBack, clickCheck, pressAgain, pressed, foreignDrawn, at, atCheck, pictureTaken, keepSize, barsBack, pictureEnd,
    elementRect, metrics, shotCheck, shotBars, scrollPageTo,
    dragWatch, dragResult,
    uploadTarget, uploadChunk, uploadAssign, uploadDispatch, uploadDrop,
    focus, focusedOn, active, pinnedKind, checkFocus, checkReady, valueOf, selectOption,
    clearStart, clearReady, clearLeft, forceClear, setDate, codeBefore, pasteInto, codeAfter, drawn,
    ddTarget, ddOptions, ddPick, ddFinal, ddShown, ddSettling, visibleOptions,
    scrollerInfo, scrollerStep, scrollerRestore, mainScroller,
    waitCheck, isPdf, careful,
    scrollState, scrollTo, scrolledTo, wheelWatch, wheelRest, scrollByJs,
  };
  // What one call worked out about frames and positions is kept for that call only.
  for (const k of Object.keys(api)) {
    const f = api[k];
    api[k] = (...a) => {
      let r;
      // Whatever else is asked meanwhile is about the page as it really is, not as it is drawn for a long picture.
      const away = k.startsWith('scroller') ? [] : [...aside.values()].flatMap((v) => v.anims ?? []);
      away.forEach((x) => x.cancel());
      try { r = f(...a); } finally { cache = {}; away.forEach((x) => x.pause()); }
      return r instanceof Promise ? r.finally(() => { cache = {}; }) : r;
    };
  }
  return { ...api, marked };
}

/**
 * Function declaration for Runtime.callFunctionOn(executionContextId = the cctether world).
 * Installs the library on first use (per document) and calls one of its functions. isNew: the first call of a session.
 * mark: what cctether's own words are marked with in careful mode, else null. (A library from before an
 * update is still there in the pages that were open then, and knows nothing of it.)
 * quiet: the same for this one call only, else null (TabSession.quietly).
 */
export const LIB_CALL = `function (name, args, isNew, mark, quiet) {
  let lib = globalThis.__cctether;
  if (!lib) {
    lib = (${cctetherPageLib.toString()})();
    Object.defineProperty(globalThis, '__cctether', { value: lib, enumerable: false });
  }
  if (isNew) { // what was under way when the debugger was let go of
    lib.scrollerRestore();
    lib.pictureEnd();
  }
  if (mark && !lib.careful) return { __error: { code: 'careful', message: 'old library' } };
  if (quiet && !lib.marked) return { __error: { code: 'old_page', message: 'old library' } };
  if (lib.careful) lib.careful(mark);
  return quiet && !mark ? lib.marked(quiet, () => lib[name](...args)) : lib[name](...args);
}`;

/**
 * Turns the result of the evaluate tool into JSON text. Called with Runtime.callFunctionOn on the
 * result object (so it runs in that object's world). `this` is the value. max: about how many
 * characters to write out; the rest is only counted ("… N more"). Returns { json, cut }: cut says
 * that there was more than max.
 */
export const SERIALIZE_FN = `function (max) {
  let room = max;
  const LIST_MAX = 1000;
  const KEYS_MAX = 500;
  // The objects this one is in. Only one of these is circular; one that just appears twice isn't.
  const inside = new Set();
  // Nodes of a frame's document come from another realm, where instanceof Node fails: ask Node's
  // own nodeType getter, which only works on real nodes (of any realm of this page).
  const nodeTypeOf = typeof Node === 'function' ? Object.getOwnPropertyDescriptor(Node.prototype, 'nodeType')?.get : null;
  const isNode = (v) => {
    if (typeof Node === 'function' && v instanceof Node) return true;
    if (!nodeTypeOf || v === null || typeof v !== 'object' || !('nodeType' in v)) return false; // (throwing for each object is slow)
    try { nodeTypeOf.call(v); return true; } catch (e) { return false; }
  };
  function nodeDesc(n) {
    if (n.nodeType === 9) return '#document';
    if (n.nodeType === 3) return '#text ' + JSON.stringify(String(n.data).slice(0, 80));
    if (n.nodeType !== 1) return n.nodeName;
    let s = '<' + n.localName;
    if (n.id) s += '#' + n.id;
    if (n.classList && n.classList.length) s += '.' + [...n.classList].slice(0, 3).join('.');
    return s + '>';
  }
  // The first n of a list, and how many more there are.
  function some(items, length, n, one) {
    const out = [];
    let i = 0;
    if (length) {
      for (const x of items) {
        if (i === n || room <= 0) break;
        const y = one(x);
        out.push(y === undefined ? null : y);
        i++;
      }
    }
    if (i < length) out.push('… ' + (length - i) + ' more');
    return out;
  }
  function* each(list) { for (let i = 0; i < list.length; i++) yield list[i]; }
  function ser(v, depth) {
    room -= 4;
    if (v === null) return null;
    const t = typeof v;
    if (t === 'string') {
      const s = v.length > room && v.length > 100 ? v.slice(0, Math.max(room, 100)) + '… (' + v.length + ' characters)' : v;
      room -= v.length;
      return s;
    }
    if (t === 'boolean') return v;
    if (t === 'number') return Number.isFinite(v) ? v : String(v);
    if (t === 'bigint') return v.toString() + 'n';
    if (t === 'undefined') return undefined;
    if (t === 'symbol') return v.toString();
    if (t === 'function') return '[Function ' + (v.name || 'anonymous') + ']';
    if (inside.has(v)) return '[Circular]';
    room -= 6;
    try {
      if (isNode(v)) return nodeDesc(v);
      if (typeof Window === 'function' && v instanceof Window) return '[Window]';
      if (v instanceof Date) return isNaN(v) ? 'Invalid Date' : v.toISOString();
      if (v instanceof RegExp) return String(v);
      if (v instanceof Error) return { name: v.name, message: v.message, stack: String(v.stack || '').split('\\n').slice(0, 6).join('\\n') };
      if (typeof Promise === 'function' && v instanceof Promise) return '[Promise]';
      if (depth > 8) return Array.isArray(v) ? '[Array(' + v.length + ')]' : '[Object]';
      inside.add(v);
      const inner = (x) => ser(x, depth + 1);
      if (v instanceof Map) return { '[Map]': some(v, v.size, KEYS_MAX, ([k, x]) => [inner(k) ?? null, inner(x) ?? null]) };
      if (v instanceof Set) return { '[Set]': some(v, v.size, KEYS_MAX, inner) };
      if (ArrayBuffer.isView(v)) return some(each(v), v.length || 0, LIST_MAX, inner);
      if (Array.isArray(v) || (typeof NodeList === 'function' && v instanceof NodeList) || (typeof HTMLCollection === 'function' && v instanceof HTMLCollection)) {
        return some(each(v), v.length, LIST_MAX, inner);
      }
      if (typeof v.toJSON === 'function') { try { return inner(v.toJSON()); } catch (e) { /* fall through */ } }
      const out = {};
      const keys = Object.keys(v);
      let n = 0;
      for (const k of keys) {
        if (n === KEYS_MAX || room <= 0) break;
        n++;
        let x;
        try { x = inner(v[k]); } catch (e) { x = '[Threw: ' + (e && e.message) + ']'; }
        if (x !== undefined) { out[k] = x; room -= k.length; }
      }
      if (n < keys.length) out['…'] = (keys.length - n) + ' more keys';
      return out;
    } catch (e) {
      return '[Unserializable: ' + (e && e.message) + ']';
    } finally {
      inside.delete(v);
    }
  }
  const r = ser(this, 0);
  return { json: r === undefined ? 'undefined' : JSON.stringify(r), cut: room <= 0 };
}`;
