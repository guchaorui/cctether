// Careful mode in the tools (SPEC §5.2): what it refuses, the one place where answers are filtered,
// and the tool that turns it on. Which tabs it is on for is in ../careful.js, the words in ../words.js.

import { ToolError } from './errors.js';
import { withoutCheckTokens } from './util.js';
import { say, own, join, carefully } from '../said.js';
import { HIDDEN } from '../words.js';
import { isCareful, makeCareful, setShow, showFor, stayOf, othersThere, checkSaved } from '../careful.js';
import { existingSession, quietDialogSince } from '../debugger.js';
import { resolveTab, sharedTabs } from '../tabs.js';
import { stillAllowed } from './browser.js';
import { savedText, NONE_SAVED } from './save.js';

const NOTE = 'Careful mode: text from the page is filtered. Secrets may still be visible.';
export const SKETCH_NOTE = "Careful mode: this is a sketch drawn from the page's text and boxes, not a screenshot. Secrets may still be readable.";

// ---- what is not to be had there ---------------------------------------------------------------

const POINT = [say`points (x, y) can't be used: cctether can't show you what is there`, say`Use \`ref\`, \`selector\` or \`text\`.`];
const point = (a) => (a.x != null || a.y != null || a.screenshot != null) && POINT;
/** By tool: [why not, what to do instead], or false. */
const REFUSED = {
  drag: () => [say`dragging is not available`, say`Ask the user to do it.`],
  upload_file: () => [say`uploading is not available`, say`Ask the user to do it.`],
  console_messages: () => [say`console messages are not handed over`, say`Use evaluate with a script that returns a short text about what you need.`],
  network_requests: () => [say`network requests are not handed over`, say`Use evaluate with a script that returns a short text about what you need.`],
  click: point,
  hover: point,
  scroll: point,
  read_page: (a) => (a.mode === 'html' && [say`a page's HTML is not handed over`, say`Use mode "text" or "interactive".`])
    || (a.links && [say`the addresses of links are not handed over`, say`Leave out \`links\`; to follow one, click it.`]),
  screenshot: (a) => (a.full_page || a.ref != null || a.selector != null)
    && [say`there is only a sketch of what the window shows`, say`Take it without \`full_page\`, \`ref\` and \`selector\`; scroll to see more.`],
  evaluate: (a) => a.world === 'isolated' && [say`cctether's own world can't be used`, say`Leave out \`world\`.`],
};

/** Throws if this call can't be made on a careful tab. */
export function refuseCareful(name, args, tabId) {
  if (!isCareful(tabId)) return;
  checkSaved(tabId);
  const no = REFUSED[name]?.(args);
  if (no) throw new ToolError('careful', say`Not done: tab ${tabId} is in careful mode, where ${no[0]}. ${no[1]}`);
}

/** The marker is no value: whoever passes it on would write it into the page. */
export function refuseMarker(value) {
  if (typeof value === 'string') {
    if (value.includes(HIDDEN)) throw new ToolError('bad_args', say`${own(HIDDEN)} is what cctether writes where it left something out, not a value. Use \`ref\`, or ask the user.`);
  } else if (value && typeof value === 'object') Object.values(value).forEach(refuseMarker);
}

// ---- handing over ------------------------------------------------------------------------------

/** What these say is what they did. The answers of all others are from the page. */
const TELLS = new Set(['click', 'hover', 'type', 'press_key', 'scroll', 'select_option', 'navigate', 'handle_dialog', 'open_tab', 'close_tab',
  'mute_tab', 'careful_mode', 'resize_viewport', 'set_color_scheme']);
const MAY_HAVE = new Set(['evaluate', 'drag', 'upload_file']);

/** Careful mode was turned on while the call ran, and what it had got by then was not made for that. */
function withheld(name, args) {
  if (MAY_HAVE.has(name)) return say`Careful mode was turned on for this tab meanwhile, so the result is not handed over. What was running may already have taken effect: look at the page before you repeat it.`;
  return say`Careful mode was turned on for this tab meanwhile, so the result is not handed over. ${args?.clear ? say`The records may already have been cleared.` : say`Ask again.`}`;
}

/** In a quiet call's answer, if it tells Claude to look at the page. */
const SHOWS = say`\nMind that the page may be showing the text, and a screenshot or read_page would bring it into this conversation. To check without that, use evaluate with a script that returns only true or false, or ask the user.`;
const LOOKS = /\bscreenshot|\bread_page\b|\blook at\b|\bcheck the (?:page|field|terminal)\b|\bread the field\b/i;

const LOOK_ALIKES = say`\nSome names are hidden. Don't go by the order to tell which is which: pass the names you know as \`show\` to careful_mode, use \`row\`, or ask the user.`;
const QUESTION = say`\nA part of what the dialog says is hidden. If you can't tell what it asks, let the user answer it.`;

/**
 * The only way out. touched: the tabs a call was about, each with whether it was careful by then, and its stay on the site.
 * quiet: nothing of the page's is handed over, whether a tab is careful or not (../said.js isQuiet); it can be set until then.
 * Nothing is awaited here: how things are now is what counts.
 */
export class Exit {
  constructor(name, args, sessionId, quiet = false) {
    Object.assign(this, { name, args, sessionId, quiet, touched: new Map(), used: new Map(), since: Date.now(), met: false });
  }

  /** evaluate with `save`: its text goes to a file, and is in no answer. */
  get saves() {
    return this.name === 'evaluate' && this.args?.save === true;
  }

  touch(tabId) {
    if (tabId == null || this.touched.has(tabId)) return;
    this.touched.set(tabId, { was: isCareful(tabId), stay: stayOf(tabId) });
    this.met ||= quietDialogSince(tabId, this.since); // (once the tab is closed, nothing is known of it)
  }

  /** What Claude named with `show` for this tab, if it has been on that site all the while: what the call has got is from there. */
  words(tabId, url) {
    const { stay } = this.touched.get(tabId) ?? {};
    return stay && stay === stayOf(tabId) ? showFor(this.sessionId, tabId, url) : new Set();
  }

  /** The same for a tool that filters the text at url itself, or draws it: then it can't be filtered anew here. */
  showFor(tabId, url) {
    const words = this.words(tabId, url);
    if (words.size) this.used.set(tabId, stayOf(tabId));
    return words;
  }

  /** null, or how to filter: see carefully in ../said.js */
  how(tab) {
    this.touch(tab?.id);
    const careful = [...this.touched].filter(([id]) => isCareful(id));
    if (!careful.length) return this.quiet ? { quiet: true, usual: true } : null;
    // (Of several tabs nothing says which one a word is from.)
    const [first, ...others] = careful.map(([id]) => this.words(id));
    return { show: new Set([...first].filter((w) => others.every((o) => o.has(w)))), cut: careful.some(([, { was }]) => !was), quiet: this.quiet };
  }

  /** Is a dialog open now, and a part of what it says hidden? */
  asks(how) {
    return [...this.touched.keys()].some((id) => {
      const d = existingSession(id)?.dialog;
      return !!d && carefully(join([d.message, d.defaultPrompt], '\n'), how).includes(HIDDEN);
    });
  }

  /** Is this made of what the page said before the mode was turned on? */
  isOld(how) {
    return how.cut && !how.quiet && !TELLS.has(this.name);
  }

  /**
   * Does the popup's recent activity leave out the title and the address? Also for a call that meets the dialog of a
   * quiet one, closed or not by now: the page can have the text in them.
   */
  get unnamed() {
    return this.quiet || this.met || [...this.touched.keys()].some((id) => quietDialogSince(id, this.since));
  }

  /** What to say if a tab went to another site since its text was filtered with the words for the one before; else null. */
  moved() {
    const [id] = [...this.used].find(([tab, stay]) => stay !== stayOf(tab)) ?? [];
    return id === undefined ? null : say`Tab ${id} went to another site while this was made for the one before, so it is not handed over. ${MAY_HAVE.has(this.name) ? say`What was running may already have taken effect: look at the page before you repeat it.` : say`Ask again.`}`;
  }

  /** onGiven: what to do once the content is handed over as it is. value: see saves; there is none for any other call. */
  result({ onGiven, value, ...result }) {
    if (this.unnamed) result.quiet = true;
    if (this.saves) result.value = savedText(value);
    const how = this.how(result.tab);
    const content = result.content.filter((c) => c.type === 'text' || !how || c.sketch);
    if (!how) {
      onGiven?.();
      return { ...result, content: content.map((c) => (c.type === 'text' ? { ...c, text: withoutCheckTokens(String(c.text)) } : c)) };
    }
    if (this.isOld(how)) throw new ToolError('careful', withheld(this.name, this.args));
    const moved = this.moved();
    if (moved) throw new ToolError('careful', moved);
    const texts = content.filter((c) => c.type === 'text').map((c) => withoutCheckTokens(carefully(c.text, how)));
    const sketch = content.filter((c) => c.type !== 'text').map(({ sketch: _, ...c }) => c);
    if (['find', 'read_page'].includes(this.name) && this.args?.mode !== 'text' && (this.name === 'find' || this.args?.mode) && texts.some((t) => t.includes(HIDDEN))) texts[texts.length - 1] += LOOK_ALIKES;
    else if (texts.length && this.asks(how)) texts[texts.length - 1] += QUESTION;
    const said = [...(how.usual ? [] : [sketch.length ? SKETCH_NOTE : NOTE]), ...texts].join('\n');
    return { ...result, content: [...(said ? [{ type: 'text', text: this.minding(said) }] : []), ...sketch] };
  }

  /** What is said, and with it that looking at the page now can undo what a quiet call is for. */
  minding(said) {
    return this.quiet && LOOKS.test(said) ? `${said}${SHOWS}` : said;
  }

  /** The words of an error, as a string. */
  error(e) {
    const how = this.how(e.tab);
    if (!how) return withoutCheckTokens(String(e.said));
    if (e.code !== 'careful' && this.isOld(how)) return String(withheld(this.name, this.args));
    // That a text isn't there is told of the filtered one, too: here the answer is the same as if it was (see result).
    const moved = e.code === 'not_found' && this.moved();
    if (moved) Object.assign(e, { code: 'careful', said: moved });
    const text = withoutCheckTokens(carefully(e.said, how));
    if (e.code === 'careful') return text;
    const more = e.code === 'ambiguous' && text.includes(HIDDEN) ? LOOK_ALIKES : e.code === 'dialog_open' && this.asks(how) ? QUESTION : '';
    const none = this.saves && !/\bwas (?:run or )?saved\b/.test(text) ? NONE_SAVED : '';
    return this.minding(`${how.usual ? '' : `${NOTE}\n`}${text}${none}${more}`);
  }
}

// ---- careful_mode ------------------------------------------------------------------------------

export const SHOW_MAX = 20;

/** `show`: names that Claude knows and wants to tell rows by, never a way to try out what a page says. */
export function checkShow({ show }) {
  for (const w of show ?? []) {
    if (/\s|:\/\/|@/.test(w)) throw new ToolError('bad_args', say`\`show\` takes single words as they stand on the page: no white space, no addresses.`);
  }
}

export async function carefulMode(args, ctx) {
  const { sessionId } = ctx;
  if (args.show && sessionId == null) throw new ToolError('bad_args', say`\`show\` needs a newer cctether on the computer Claude Code runs on.`);
  const tab = await resolveTab(args.tab, { sessionId, looks: false });
  const had = isCareful(tab.id);
  const t = await stillAllowed(ctx, tab.id);
  await makeCareful(t);
  ctx.touch(tab.id);
  const site = args.show && await setShow(sessionId, tab.id, args.show);
  const others = othersThere(await sharedTabs(), t);
  return {
    content: [{
      type: 'text',
      text: say`Careful mode is ${had ? say`still on` : say`on`} for tab ${tab.id} until the tab is closed; it can't be turned off. `
        .and`Of the page's text only known ordinary words are handed over, the rest reads ${own(HIDDEN)}. That is a filter and no guarantee: a password made of ordinary words or a code in another script still shows, so don't read more than you need. `
        .and`${!args.show ? '' : site ? say`${args.show.length} ${args.show.length === 1 ? say`word` : say`words`} from \`show\` ${args.show.length === 1 ? say`is` : say`are`} handed over on this site as well. ` : say`The tab is on no site, so \`show\` does nothing: pass it again once the page is there. `}`
        .and`What was read before is not taken back.${others.length ? say` Not in careful mode, on the same site: ${join(others.map((o) => say`tab ${o.id}`), ', ')}.` : ''}`,
    }],
    tab: { id: tab.id, title: '', url: t.url },
  };
}
