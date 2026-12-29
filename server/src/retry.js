// What to tell the client when a call went out to the browser and no answer came: the connection was
// lost, the time ran out, or the service restarted (SPEC §5.2). Nobody can say then whether it ran,
// and "try again" is only right where a second run does no harm: a second click can order twice.

import { isSaveName } from './saved.js';

export const TRY_AGAIN = 'Try again.';

/**
 * What a call may have left behind. Every tool of tools.js is in here (retry.test.js):
 *   look     nothing                    set       a value, and a second call sets the same one
 *   records  nothing, or with `clear` the entries are gone
 *   scroll, tabs, upload, act           something: look before doing it again
 */
export const RETRY_KINDS = new Map(Object.entries({
  list_tabs: 'look', read_page: 'look', find: 'look', screenshot: 'look', wait_for: 'look', list_extensions: 'look',
  console_messages: 'records', network_requests: 'records',
  resize_viewport: 'set', set_color_scheme: 'set', mute_tab: 'set', careful_mode: 'set',
  scroll: 'scroll',
  open_tab: 'tabs', close_tab: 'tabs', navigate: 'tabs',
  upload_file: 'upload',
  click: 'act', type: 'act', press_key: 'act', hover: 'act', drag: 'act', select_option: 'act',
  evaluate: 'act', handle_dialog: 'act', reload_extension: 'act',
}));

/** True for a call that changes nothing, whatever becomes of it. */
export function looksOnly(tool, args) {
  const kind = RETRY_KINDS.get(tool);
  return kind === 'look' || (kind === 'records' && args?.clear !== true);
}

/**
 * evaluate with `save_as`, and type with `file`: the text may be a secret that is to stay out of the
 * conversation (SPEC §5.2). No advice may bring it there: no picture or text of the page, and no
 * second try without `save_as`, or with `text`.
 */
export const isQuiet = (tool, args) => (tool === 'evaluate' && args?.save_as !== undefined) || (tool === 'type' && args?.file !== undefined);

/** What to do about a call that was sent and got no answer. An unknown tool gets the careful advice. */
export function retryAdvice(tool, args) {
  if (looksOnly(tool, args)) return TRY_AGAIN;
  if (isQuiet(tool, args)) {
    if (tool === 'type') {
      return 'All of the text, or part of it, may have been typed already. Don\'t look with screenshot or read_page: the page may show the text, and it would be in this conversation then. '
        + 'Ask the user what is there, or have evaluate answer with true or false only, and repeat the call only if nothing was typed.';
    }
    const file = isSaveName(args.save_as) ? `the file "${args.save_as}"` : 'the file';
    return `The script may have run, and its text may have been saved: see whether ${file} is in cctether's saved directory (don't print it) before you run it again. `
      + 'If it isn\'t there, a secret that is shown only once may have to be made anew.';
  }
  switch (RETRY_KINDS.get(tool)) {
    case 'set':
      return TRY_AGAIN;
    case 'records':
      return 'The entries may have been cleared already: try again without `clear` first.';
    case 'scroll':
      return 'It may have scrolled already. Look where the page is first (screenshot).';
    case 'tabs': {
      const samePage = tool === 'navigate' && ['reload', 'back', 'forward'].includes(args?.action);
      return `It may have happened already. Look at list_tabs${samePage ? ' and at the page (read_page or screenshot)' : ''} first, and repeat it only if nothing changed.`;
    }
    case 'upload':
      return 'The files may or may not have been given to the page: check the page (screenshot or read_page) before trying again, so that they are not given twice.';
    default:
      return 'It may already have taken effect. Look at the page first (read_page or screenshot) and repeat it only if nothing changed.';
  }
}
