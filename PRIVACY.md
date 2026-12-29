# cctether privacy policy

Last updated: 2026-12-30

This policy covers the cctether browser extension (Chrome Web Store and the version you load yourself) and the cctether service you run next to Claude Code.

## Who we are

cctether is an open-source project (MIT license), maintained by an individual. There is no company behind it and no cctether server. The source code is at https://github.com/guchaorui/cctether.

The short version: the developer receives no data from you. Everything the extension does goes to a service that you run yourself.

## What the extension accesses, and why

The extension lets your own AI coding agent (Claude Code, or another MCP client) read and operate browser tabs that you share with it. It does this only when your agent calls a tool, and only on tabs in the browser tab group named "cctether". Depending on the tool, it can access:

- the text, HTML and structure of the page in a shared tab
- screenshots of a shared tab
- the console messages and network requests of a shared tab, including request and response headers and bodies. These are recorded between your agent's calls too, up to 5 minutes after the last one (see [below](#what-is-stored-on-your-computer))
- clicks, typing and key presses in a shared tab
- JavaScript that your agent asks to run in a shared tab
- a text that such a script takes from the page to be saved in a file (`evaluate` with `save_as`): the extension hands it to your service, encrypted like everything else, and stores no copy
- files your agent uploads to a page in a shared tab (`upload_file`): your service reads them from its own uploads folder on your computer and sends them, encrypted, to the extension, which gives them to that page. The extension keeps them in memory only for that call and does not write them to disk (Chrome itself may move large in-memory files to a temporary file when memory is short). Once the page has them, what it does with them is up to that website.
- the title and address of your tabs. These are not sent anywhere for tabs outside the group; the extension looks at them only to tell which tabs are in the group, to show the Share button for the tab you are looking at, and, once careful mode is on for a tab, to recognise the tabs that tab opens and copies of it (a duplicate, or the tab reopened after closing), so that they are protected, too. For that, the address of each new tab is compared with those of the careful ones, on your computer.

Tabs outside the cctether tab group are not read or controlled.

Two tools are for people developing extensions: `list_extensions` and `reload_extension` use the `management` permission to list your installed extensions and reload one.

## Where the data goes

Results go only to the server address you entered when you paired the extension, which is the service you run on the computer where Claude Code runs. The extension connects to that address and nowhere else. When it connects, it also tells that service its own version, the browser's name and version, and the operating system, which `cctether status` shows.

- The connection is encrypted end to end with AES-256-GCM, using a 256-bit key from your connection code, after both sides prove they hold the key. A proxy or network provider in between cannot read or change it.
- Connections to another computer must use `wss://`. Plain `ws://` is allowed only to your own computer.
- We never receive this data. What your Claude Code does with it afterwards is covered by the terms and privacy policy of the AI service you use with it, not by this policy.

## What is stored on your computer

By the extension, in your browser:

- In `chrome.storage.local`: the connection code (server address and key), the key's short fingerprint, and your settings (language, paused or not). For each open tab that is in careful mode, also its number and the names of the last three sites it was on, so that the tab is still protected after you restart the browser. That entry is removed when the tab is closed.
- In `chrome.storage.session` (held in memory, cleared when the browser closes): the connection status, which shared tab each Claude Code session is working in, which tabs have a viewport size or color scheme set by a tool, which tabs a tool has asked Chrome to close and that are still open, a short list of recent actions (time, tool name, tab number, title and site, success or failure; no title for tabs in careful mode; and neither title nor site for `evaluate` with `save_as`, `type` from a file, and calls that meet a dialog these brought up) that the popup shows, and for careful mode the full addresses of the tabs it is on for and of the last 200 of them that were closed, the site names that such tabs were on before the browser was last restarted, and the names your agent asked to be shown there.
- Careful mode is on for the tabs your agent chose, for tabs that these opened, and for copies of them. These can be outside the group, for example when you take such a tab out. A tab that you open yourself within ten seconds after a careful one opened a window can be taken for that window. Your agent still can't use or see tabs outside the group.
- In memory only: the recent console messages and network requests of a shared tab, so that your agent can ask what happened on the page before it looked. Recording starts when your agent first uses the tab and goes on between its calls, until 5 minutes after the last one; longer only while a dialog on the page (such as "Leave site?") waits for an answer. It ends at once, and what was recorded is dropped, when you pause, close the tab or take it out of the group.

Nothing is synced to your Google account. Removing the extension removes all of it.

By the service, on the computer where it runs, in its configuration folder (`~/.config/cctether`, which only you can open):

- `config.json`: the key, the port, the address your browser connects to, and any extension IDs you added.
- `daemon.log` (and the one before it, `daemon.log.1`): when the service started and stopped, which connections were made or refused (the network address; also the site, if a web page tried to connect), the version of the browser and the extension, and the names of tools that failed in an unexpected way. It holds no page content, none of the pages you visit, and no keys. When the service runs in the background under systemd, these lines go to the system's journal instead.
- `claude-code-entry.json`: only if `cctether setup` could neither replace cctether's entry in Claude Code's settings nor put the old one back. It holds that old entry, so that you can restore it.
- `scripts/` and `uploads/`: the files that you or your agent put there for `evaluate` (scripts), `upload_file` and `type` (uploads). The service only reads them; they stay until you delete them.
- `saved/`: the values that your agent saved with `evaluate`'s `save_as`, such as a token shown on a page, one file each, as plain text. The folder (mode 700) and the files (mode 600) can be read by your user account, and so by any program you run, and by the computer's administrator. A file stays until you or your agent delete it: the service never deletes a saved file by itself, and `cctether check` says how many are left. While a value is being written it is under a hidden name; if the service is killed just then, it removes that leftover the next time it starts.

Page content, screenshots and other results only pass through the service on their way to your agent; it does not write them to disk. The one exception is a value saved with `save_as`. If you agree to it, `cctether setup` also writes the background service's unit file (`~/.config/systemd/user/cctether.service`), adds cctether to Claude Code's MCP servers, and puts a note about it in `~/.claude/CLAUDE.md`. Removing the npm package leaves all of these files; [Uninstall](README.md#uninstall) in the README says what to delete.

## What we never do

- We do not sell or share user data.
- We do not collect analytics or telemetry, and the extension has no tracking code.
- We do not show ads.
- We do not use any third-party service.
- We do not use or transfer user data to determine creditworthiness or for lending.
- We do not use or transfer user data for anything unrelated to the extension's single purpose.

## Your control

- Pause: the popup's Pause button stops every tool at once. Clicking Cancel on Chrome's "started debugging this browser" bar also pauses cctether.
- Unshare: drag a tab out of the cctether tab group, or use the popup's Stop sharing button.
- An exception for both: on some warning pages of its own, such as "Form is not secure", Chrome lets go of an extension only when you go on to another page. Until then cctether discards whatever Chrome still tells it.
- Unpair: remove the connection in the extension's settings. The stored key is deleted.
- Rotate: run `cctether rotate` on the service computer to make a new key. The old code stops working at once.
- Uninstall: removing the extension deletes everything it stored.

## Children

cctether is a developer tool. It is not directed at children, and we do not knowingly collect information from anyone.

## Changes to this policy

Changes are made in this file in the repository, and the history at https://github.com/guchaorui/cctether/commits/main/PRIVACY.md shows every version. The date at the top changes with each update.

## Contact

- Questions and bugs: https://github.com/guchaorui/cctether/issues
- Security problems: report them privately through the repository's Security tab, as described in [SECURITY.md](SECURITY.md).
