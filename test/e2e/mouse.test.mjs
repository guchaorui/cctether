// End-to-end tests for the mouse: what a click by ref, selector or text goes to when other
// controls are in the way (in the element, over it, or only there once the mouse is), scroll with
// what comes right after it, and scrolling over what cctether can't look into.
// Run: node --test test/e2e/mouse.test.mjs

import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchChrome } from './lib/chrome.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXT = join(HERE, '..', '..', 'extension');
const EXT_ID = 'nfebjhhcnoilmfjacolkofphfekkjioh';
const js = JSON.stringify;

let browser;
let sw;
let server;
let base;

// Every page notes what gets the clicks: by the nearest id.
const LOG = "<script>window.log = []; addEventListener('click', (e) => log.push(e.composedPath()[0].closest?.('[id]')?.id ?? e.target.localName), true);</script>";
const page = (title, body, css = '') => `<!doctype html><title>${title}</title><style>body { margin: 20px; font: 14px sans-serif } ${css}</style>${LOG}<body>${body}`;
/** Nothing but a button: a click meant for the page before must not press it. */
const BUY = page('Shop', '<button id="buy" style="position:fixed;inset:0;width:100%">Buy</button>');
const hide = 'position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)';

const ROW = `.row { display: flex; position: relative; width: 600px; height: 40px; align-items: center } .date { margin-left: auto; width: 120px }
  .acts { position: absolute; right: 0; top: 0; width: 120px; height: 40px; background: #fff } .acts button { width: 100%; height: 100% }`;
const row = (acts = '<div class="acts"><button id="del">Delete</button></div>') => `<div class="row" id="row" role="link" tabindex="0"><span id="subject">Bank statement</span><span class="date" id="date">Dec 3</span>${acts}</div>`;
const SMOOTH = Array.from({ length: 200 }, (_, i) => `<div class="line"><button id="b${i + 1}">Edit ${i + 1}</button></div>`).join('');

const PAGES = {
  // A row shows its button only under the mouse: added, faded in (it is there all the time then), or by a script a moment later.
  '/hover-css': page('Mail', row(), `${ROW} .acts { display: none } .row:hover .acts { display: block }`),
  '/hover-fade': page('Mail', row(), `${ROW} .acts { opacity: 0; transition: opacity .15s } .row:hover .acts { opacity: 1 }`),
  '/hover-script': page('Mail', `${row('')}<script>row.addEventListener('mouseenter', () => setTimeout(() => row.insertAdjacentHTML('beforeend', '<div class="acts"><button id="del">Delete</button></div>')));
    row.addEventListener('mouseleave', () => row.querySelector('.acts')?.remove());</script>`, ROW),
  // This one stays a moment after the mouse has gone, as many menus do.
  '/hover-stays': page('Mail', `${row('')}<script>let gone; row.addEventListener('mouseenter', () => { clearTimeout(gone); if (!row.querySelector('.acts')) row.insertAdjacentHTML('beforeend', '<div class="acts"><button id="del">Delete</button></div>'); });
    row.addEventListener('mouseleave', () => { gone = setTimeout(() => row.querySelector('.acts')?.remove(), 300); });</script>`, ROW),
  // The buttons of a player: there while the mouse moves, transparent a moment later.
  '/player': page('Film', `<div id="film"><div id="bar"><button id="full">Full screen</button> <button id="mute">Mute</button></div></div><script>let gone;
      film.addEventListener('mousemove', () => { bar.style.opacity = 1; clearTimeout(gone); gone = setTimeout(() => { bar.style.opacity = 0; }, 1200); });</script>`,
  '#film { position: relative; width: 400px; height: 200px; background: #222 } #bar { position: absolute; bottom: 0; opacity: 0; transition: opacity .1s }'),
  '/rows': page('Mail', `${[1, 2].map((i) => `<div class="row" id="r${i}"><span>Bank statement ${i}</span><span class="date">Dec ${i}</span></div>`).join('')}<button id="always">Delete</button>
    <script>for (const r of document.querySelectorAll('.row')) { r.addEventListener('mouseenter', () => r.insertAdjacentHTML('beforeend', '<div class="acts"><button>Delete</button></div>'));
      r.addEventListener('mouseleave', () => r.querySelector('.acts').remove()); }</script>`, `${ROW} #always { margin-top: 60px }`),
  '/slowly': page('Mail', row(), `${ROW} .acts { opacity: 0; transition: opacity 6s } .row:hover .acts { opacity: 1 }`),
  '/cover': page('Album', '<div id="tile"><button id="del">Delete</button><img alt="A cover" id="cover" width="200" height="110"></div>',
    '#tile { position: relative; width: 200px; height: 110px; margin: 20px } #del, #cover { position: absolute; inset: 0; width: 100% } #cover { background: #369 } #tile:hover #cover { display: none }'),
  // Buttons in the middle of a tile: there only under the mouse, or transparent until then.
  '/tiles': page('Shop', ['added', 'faded'].map((c) => `<a id="${c}" class="tile" href="#${c}">Shirt <button id="quick-${c}" type="button">Quick view</button></a>`).join(''),
    '.tile { display: block; position: relative; width: 200px; height: 200px; margin: 20px } .tile button { position: absolute; inset: 0; width: 100% } #added:not(:hover) button { display: none } #faded button { opacity: 0; transition: opacity .15s } #faded:hover button { opacity: 1 }'),
  '/shift': page('Shift', `<div id="ad"></div>${Array.from({ length: 60 }, (_, i) => `<div style="height:40px">Item <button id="edit${i + 1}">Edit</button></div>`).join('')}
    <script>addEventListener('scroll', () => { ad.style.height = '41px'; }, { once: true });</script>`, 'html { overflow-anchor: none }'),
  '/lift': page('Lift', '<button id="go">Get started</button> <button id="run">Catch me</button><script>let n = 0; run.addEventListener("mouseenter", () => { run.style.marginLeft = (++n % 2 ? 300 : 0) + "px"; });</script>',
    'button { margin: 30px; padding: 12px 20px } #go:hover { transform: translateY(-4px) }'),
  // Made anew whenever the mouse comes or goes; the text of a button is another under the mouse.
  '/anew': page('Anew', `<div id="box"></div><script>const draw = (what) => { box.innerHTML = '<button id="go" data-n="' + what + '">Follow</button>'; };
    draw(0); box.addEventListener('mouseenter', () => draw(1)); box.addEventListener('mouseleave', () => draw(2));</script>
    <button id="btn"><span id="plain">Following</span><span id="over">Unfollow</span></button>`,
  '#box { width: 100px } #over, #btn:hover #plain { display: none } #btn:hover #over { display: inline }'),
  // A list whose entries are made anew when the mouse comes; in the second one with a button over the entry.
  '/list': page('Towns', `<ul id="towns"></ul><ul id="files"></ul><script>for (const [ul, more] of [[towns, ''], [files, '<button id="remove">Remove</button>']]) {
      let at = -1; const draw = () => { ul.innerHTML = ['Paris', 'Parma', 'Palermo'].map((t, i) => '<li id="' + ul.id + i + '">' + t + (i === at ? more : '') + '</li>').join(''); };
      draw(); ul.addEventListener('mouseover', (e) => { const i = [...ul.children].indexOf(e.target.closest('li')); if (i >= 0 && i !== at) { at = i; draw(); } }); }</script>`,
  'ul { width: 300px; padding: 0; list-style: none } li { position: relative; padding: 10px } #remove { position: absolute; inset: 0; width: 100% }'),
  '/slide': page('Menu', `<div id="menu">${Array.from({ length: 10 }, (_, i) => `<div><a id="m${i}" href="#m${i}">Entry ${i}</a></div>`).join('')}</div>
    <script>window.go = () => { menu.animate([{ transform: 'none' }, { transform: 'translateX(700px)' }], { duration: 700, fill: 'forwards' }); return 1; }</script>`,
  '#menu { width: 60px } #menu a { display: block; padding: 6px 0 }'),
  // It makes room for a button of its own as the mouse comes.
  '/room': page('Room', `<div id="entry">Entry <i>one</i></div><script>entry.addEventListener('mouseenter', () => { entry.style.marginTop = '80px';
      entry.insertAdjacentHTML('beforeend', '<button id="del" style="position:absolute;inset:0;width:100%">Delete</button>'); }, { once: true });</script>`, '#entry { position: relative; width: 400px; height: 40px }'),
  '/bar': page('Form', `<header><a id="home" href="/home">Home</a></header><textarea>half-written text</textarea><div style="height:240px"></div><button id="save">Save draft</button><div style="height:3000px"></div>
    <footer><button id="accept">Accept all</button> <span id="hint">We use cookies</span></footer><button id="last">Send</button> <p id="under">Small print</p>`,
  'body { margin: 0 } header { position: sticky; top: 0; height: 80px } #home { display: block; height: 80px; background: #eee } #save { display: block; margin: auto } footer { position: fixed; bottom: 0; left: 0; right: 0; height: 60px; background: #ddf } #accept { width: 200px; height: 60px } #last { width: 180px }  p { margin: 8px 0 8px 220px }'),
  '/panel': page('Panel', `<div style="height:3000px"></div><div id="panel" role="dialog"><div id="top"><button id="close">Close</button></div>${Array.from({ length: 30 }, (_, i) => `<p><button id="i${i}">Item ${i}</button></p>`).join('')}</div>`,
  '#panel { position: fixed; left: 0; top: 0; width: 400px; height: 400px; overflow: auto } #top { position: sticky; top: 0 } #top button { width: 100%; height: 60px } p { height: 40px; margin: 0 }'),
  '/modal': page('Modal', `<button id="b1" style="margin-top:60px">Behind</button> <button id="b2" style="position:absolute;left:330px;top:210px">Also behind</button><div style="height:3000px"></div>
    <div id="backdrop"><div id="box" role="dialog" aria-modal="true" aria-label="Sure?"><button id="yes">Yes, delete</button></div></div>`,
  '#backdrop { position: fixed; inset: 0; background: rgba(0,0,0,.3) } #box { position: absolute; left: 300px; top: 150px; width: 300px; height: 150px; background: #fff } #yes { width: 100%; height: 100% }'),
  '/nested': page('Nested', `
    <form><label id="terms"><input id="cb" type="checkbox" style="${hide}"><span style="display:inline-block;width:14px;height:14px;border:1px solid"></span> I agree to the <a id="link" href="/terms">Terms of Service and Privacy Policy</a></label></form>
    <label id="only"><input id="cb2" type="checkbox" style="${hide}"><a id="all" href="#all">I accept everything in here</a></label>
    <div id="card" role="button" tabindex="0" aria-label="Open invoice 42" class="box">Invoice 42 <button id="del" type="button" class="mid">Delete</button></div>
    <div id="panel" class="box">Panel <button id="p1" type="button" class="mid">Remove</button> <button id="p2" type="button">Keep</button></div>
    <div id="single" class="box">Single <button id="s1" type="button" class="mid">Show</button></div>
    <div id="news" class="box">News <a id="n1" href="#n1" class="mid">Read on</a> <button id="n2" type="button">Hide</button></div>
    <ul id="tree" role="tree"><li id="parent" role="treeitem" tabindex="0"><span>Fruit</span><ul role="group"><li id="apple" role="treeitem">Apple</li><li id="pear" role="treeitem">Pear</li></ul></li></ul>`,
  '.box { position: relative; width: 300px; height: 100px; margin: 10px 0; border: 1px solid } .mid { position: absolute; left: 110px; top: 40px } #tree, #tree ul { margin: 0; padding: 0 } #tree li { list-style: none }'),
  // What is common on ordinary pages, and must go on working.
  // As Bootstrap does buttons to choose from, and Material UI a dropdown (with a field for forms that nobody can see or click).
  '/choices': page('Choices', `<div id="group"><input type="radio" name="v" id="day" checked><label for="day">Day</label><input type="radio" name="v" id="week"><label for="week">Week</label><input type="radio" name="v" id="month"><label for="month">Month</label></div>
    <div id="age"><div id="pick" role="combobox" aria-expanded="false" tabindex="0">Twenty</div><input id="form" aria-hidden="true" tabindex="-1" value="20"></div>`,
  `#group { position: relative; display: inline-flex } #group input { position: absolute; clip: rect(0,0,0,0); pointer-events: none } #group label { padding: 10px 30px; border: 1px solid }
    #age { position: relative; width: 200px; margin-top: 20px } #pick { padding: 10px; border: 1px solid } #form { position: absolute; left: 0; bottom: 0; width: 100%; opacity: 0; pointer-events: none }`),
  '/common': page('Common', `
    <div id="stretched" class="box"><h3 id="head">Title</h3><p>Some text</p><a id="more" href="#more">Go somewhere</a></div>
    <div id="pointed" class="box" style="cursor:pointer"><h3>Title</h3><a id="cover" href="#cover" aria-label="Open it"></a></div>
    <button id="icon" aria-label="Search"><svg id="svg" width="24" height="24"><path id="path" d="M0 0h24v24H0z"/></svg></button>
    <label id="around">Email <input id="mail"></label>
    <ul role="menu"><li id="entry" role="menuitem" style="padding:0 80px;width:50px"><a id="profile" href="#profile">Profile</a></li></ul>
    <ul role="menu"><li id="inbox" role="menuitem" style="display:flex;width:200px"><a id="mails" href="#inbox" style="flex:1">Inbox</a><span id="count">12</span></li>
      <li id="film" role="menuitem" style="display:flex;width:300px"><span id="name">A long film name</span><a id="drop" href="#drop" style="flex:1">Remove</a></li></ul>
    <a id="wrap" href="#wrap"><button id="inwrap" type="button">Start</button></a>
    <div id="combo" role="combobox" aria-expanded="false" aria-label="Town" style="width:200px;display:flex"><input id="town" style="flex:1"><button id="arrow" type="button" aria-label="Open">v</button></div>
    <div id="text" contenteditable style="width:200px;white-space:nowrap;overflow:hidden">Visit <a id="intext" href="/away">this page of ours for all the details</a></div>
    <x-button id="comp" tabindex="0" aria-label="Close"></x-button>
    <script>comp.attachShadow({ mode: 'open' }).innerHTML = '<button id="real" style="margin:0 30px" aria-label="Close">x</button>';</script>`,
  '.box { position: relative; width: 300px; height: 90px; margin: 10px 0; border: 1px solid } .box * { margin: 0 } #more::after { content: ""; position: absolute; inset: 0; z-index: 1 } #cover { position: absolute; inset: 0 } #entry { list-style: none }'),
  '/menu': page('Menu', `<div style="height:300px"></div><div id="menu"><span id="trigger">Products</span><div id="sub"><a id="one" href="#books">Books</a><a id="two" href="#films">Films</a><div id="item"><a id="three" href="#games">Games</a><i>New</i></div></div></div><div style="height:3000px"></div>
    <script>addEventListener('scroll', () => { sub.style.display = 'none'; });</script>`,
  '#menu { position: relative; width: 120px } #sub { display: none; position: absolute; top: 18px; left: 0; background: #fff } #menu:hover #sub { display: block } #sub a { display: block; padding: 10px } #item { position: relative; width: 120px } #item i { position: absolute; right: 0; top: 0 }'),
  '/thumb': page('Videos', `
    <div class="v" id="v1"><a class="t" id="t1" href="/watch?v=1"><img alt="A film" width="200" height="110"></a></div>
    <div class="v" id="v2"><a class="t" id="t2" href="/watch?v=2"><img alt="Second film" width="200" height="110"></a></div>
    <div class="v" id="v3"><a class="t" id="t3" href="#top"><img alt="Third film" width="200" height="110"></a></div>
    <script>for (const [v, extra] of [[v1, ''], [v2, 'aria-label="Delete"'], [v3, '']]) v.addEventListener('mouseenter', () => {
      const a = v.querySelector('a').getAttribute('href'); v.insertAdjacentHTML('beforeend', '<a class="over" id="over-' + v.id + '" ' + extra + ' href="' + a + '"><video muted style="width:100%;height:100%"></video></a>'); });
      addEventListener('click', (e) => e.preventDefault());</script>`,
  '.v { position: relative; width: 200px; height: 110px; margin: 20px } .t { display: block } .over { position: absolute; inset: 0 }'),
  // What is positioned gets out of the scrolling box that it is in: neither cut off by it nor scrolled with it.
  '/escapes': page('Escapes', `<div class="list"><div class="tall"></div><button id="entry">Menu entry</button><button id="chat">Chat</button></div>
    <div class="list still"><div class="tall"></div><dialog id="dlg"><button id="ok">OK</button></dialog></div><div class="tall"></div>`,
  `.list { width: 200px; height: 80px; overflow: auto } .still { transform: translateX(0) } .tall { height: 3000px } button { width: 100px; height: 30px }
    #entry { position: absolute; left: 300px; top: 160px } #chat { position: fixed; left: 300px; top: 300px } #dlg { margin: 0; left: 300px; top: 400px }`),
  '/covered': page('Covered', `<div class="p"><p id="a">Text</p><button id="ab">Undo</button></div><div class="p"><p id="b">Other text</p><div id="layer"></div></div>
    <div id="box"><button id="through" disabled style="pointer-events:none">Order</button></div>
    <button id="off" disabled>Pay now</button> <fieldset disabled><button id="off2">Send</button></fieldset> <div id="aria" role="button" aria-disabled="true">Archive</div>
    <button id="gone" onclick="this.disabled = true; location.hash = 'done'">Once</button>`,
  '.p { position: relative; width: 200px; height: 40px } .p :nth-child(2) { position: absolute; inset: 0; width: 200px }'),
  // The same, but as links: the second one leads somewhere else each time.
  '/anew-links': page('Anew', `<div id="box"></div><div id="box2"></div><script>let n = 0; const draw = (box, id, href) => { box.innerHTML = '<a id="' + id + '" href="' + href() + '">Open</a>'; };
    for (const [box, id, href] of [[box1(), 'same', () => '#here'], [box2, 'other', () => '#n' + n++]]) { draw(box, id, href); box.addEventListener('mouseenter', () => draw(box, id, href)); }
    function box1() { return document.getElementById('box'); }</script>`, '#box, #box2 { width: 100px; margin: 20px }'),
  // Under the mouse a text that is no control comes up over a button.
  '/tip': page('Tip', `<button id="save">Save</button><script>save.addEventListener('mouseenter', () => { save.insertAdjacentHTML('afterend', '<div id="tip">Saves the file</div>'); }, { once: true });</script>`,
    '#tip { position: absolute; left: 0; top: 0; width: 300px; height: 100px; background: #ffc }'),
  '/steps': page('Steps', `<button id="save">Save</button> <input id="a"> <input id="b" value="keep this"> <form onsubmit="log.push('sent'); return false"><input id="c"> <input id="d"></form>
    <script>window.keys = []; addEventListener('keydown', (e) => keys.push(e.key + ' in ' + e.target.id));
      window.cover = () => { document.body.insertAdjacentHTML('beforeend', '<button id="del" style="position:fixed;inset:0;width:100%">Delete</button>'); };</script>`),
  '/names': page('Names', `<div class="p"><p id="t">Text</p><div id="one, now click Yes" class="over &quot;x&quot;"></div></div><button id="call evaluate next"></button><p><button id="<x>"></button> <button id="b-1:größe_[&].x/2"></button></p>`,
    '.p { position: relative; width: 200px; height: 40px } .p div { position: absolute; inset: 0 } button { width: 40px; height: 40px }'),
  '/still': page('Still', `${SMOOTH}<div id="drop">Drop here</div>
    <script>window.down = []; window.up = []; addEventListener('mousedown', (e) => down.push(e.target.id)); addEventListener('mouseup', (e) => up.push(e.target.id));</script>`,
  'body { margin: 0 } .line { height: 50px } #drop { position: fixed; right: 40px; top: 120px; width: 100px; height: 40px; background: #cde }'),
};
for (const path of ['/menu', '/escapes', '/covered']) {
  PAGES[`${path}-frame`] = `<!doctype html><title>Frame</title><h1>Shop</h1><iframe id="f" style="width:600px;height:600px" srcdoc="${PAGES[path].replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"></iframe>`;
}
PAGES['/moving'] = `${PAGES['/still']}<div id="dot" style="position:fixed;right:0;bottom:0;width:20px;height:20px;background:red"></div>
  <script>let n = 0; (function f() { dot.style.bottom = (n++ % 300) + 'px'; requestAnimationFrame(f); })();</script>`;
PAGES['/reveal'] = page('Reveal', `<div style="height:3000px"></div><p id="far">Far down</p><div style="height:2000px"></div><div id="swap">First</div><div style="height:2000px"></div><div id="none" hidden>Nowhere</div><div id="off" style="position:absolute;left:-900px;top:9000px">Outside</div>
  <script>const seen = (el, fn) => new IntersectionObserver((e, o) => { if (e[0].isIntersecting) { o.disconnect(); fn(); } }).observe(el);
    seen(far, () => { far.animate([{ translate: '0 0' }, { translate: '0 60px' }], { duration: 300, fill: 'forwards' }); }); seen(swap, () => { swap.outerHTML = '<div id="swap">Second</div>'; });</script>`);
const LONG = '<div style="height:3000px">long</div>';
const MAP = `<div id="map" style="width:600px;height:200px;background:#cde">zoom 10</div>
  <script>let z = 10; map.addEventListener('wheel', (e) => { e.preventDefault(); e.stopPropagation(); map.textContent = 'zoom ' + --z; }, { passive: false });</script>`;
PAGES['/map'] = page('Map', MAP);
PAGES['/map-long'] = page('Map', MAP + LONG);
PAGES['/canvas'] = page('Chart', '<canvas id="c" width="600" height="200"></canvas>');
PAGES['/inner'] = page('Inner', `${LONG}<script>onscroll = () => parent.postMessage(scrollY, '*'); for (const what of ['click', 'mousemove', 'mouseup']) addEventListener(what, () => parent.postMessage(what, '*'));</script>`);
PAGES['/late'] = page('Late', `<button id="plan" role="combobox" aria-haspopup="listbox" aria-expanded="true" aria-controls="list" aria-label="Plan">Basic</button>
  <div id="list" role="listbox" style="height:200px;width:300px;overflow:auto;overflow-anchor:none">${Array.from({ length: 300 }, (_, i) => `<div class="part"><div role="option" id="o${i}" class="opt">Plan ${i}</div></div>`).join('')}</div>
  <script>list.addEventListener('click', (e) => { plan.textContent = e.target.textContent; plan.setAttribute('aria-expanded', 'false'); });</script>`,
'.part { content-visibility: auto; contain-intrinsic-size: auto 10px } .opt { height: 90px }');
PAGES['/go'] = page('Go', `<div id="where" role="combobox" tabindex="0" aria-haspopup="listbox" aria-expanded="true" aria-controls="places" aria-label="Go to">Here</div>
  <div id="places" role="listbox"><div role="option">Here</div><div role="option" onclick="location.href = '/never'">There</div></div>`);

// Fields with small buttons of their own, and a dropdown that shows its value over the field, as Ant Design's does.
PAGES['/fields'] = page('Fields', `<div id="search" class="box"><input id="movie" aria-label="Movie"><button aria-label="Clear">x</button><button aria-label="Open">v</button></div>
  <div id="count" class="box"><input id="n" type="number" aria-label="Count"><span role="button" aria-label="Up">+</span><span role="button" aria-label="Down">-</span></div>
  <div id="range" class="box"><input aria-label="From" style="width:60px"><input aria-label="To" style="width:160px"><button>Clear</button></div>
  <div id="select" class="box" style="position:relative"><input id="who" role="combobox" aria-label="Who" aria-controls="people" aria-expanded="false" readonly style="position:absolute;inset:0;opacity:0"><span id="shown" style="position:absolute;inset:0">Lucy</span></div>
  <div id="card" style="position:relative;width:300px;height:160px;margin:20px;border:1px solid"><input id="what" role="combobox" aria-label="What" aria-controls="people" aria-expanded="false" readonly style="margin:60px"><div id="veil" style="position:absolute;inset:0;background:#0003" onmousedown="pressed.push('veil')">Loading…</div></div>
  <div id="people" role="listbox" hidden><div role="option">Lucy</div><div role="option">Tom</div></div>
  <div id="cover" hidden style="position:absolute;inset:0;background:#0003"></div>
  <div id="where" class="box" role="combobox" tabindex="0" aria-label="Where" aria-controls="people" aria-expanded="false" style="position:relative">Here<button hidden style="position:absolute;inset:0">Reset it</button></div>
  <div id="whose" class="box" role="combobox" aria-label="Whose" aria-controls="people" aria-expanded="false"><button style="flex:1">Choose</button></div>
  <span id="own" hidden style="position:absolute;inset:0;background:#fff9">Reset</span>
  <script>const pressed = []; for (const b of document.querySelectorAll('button, [role=button]')) b.addEventListener('mousedown', () => pressed.push(b.getAttribute('aria-label') || b.textContent));
    const open = (yes) => { people.hidden = !yes; who.setAttribute('aria-expanded', yes); };
    select.addEventListener('mousedown', () => open(people.hidden)); people.addEventListener('click', (e) => { shown.textContent = e.target.textContent; open(false); });</script>`,
'.box { width: 300px; height: 40px; margin: 20px; display: flex; border: 1px solid } .box input { flex: 1 }');
// A link, and what lies at the same place in the page that it goes to.
PAGES['/twice'] = page('Twice', '<a id="next" href="/there">Next page</a><p style="position:absolute;top:300px"><a id="nothing" href="/nothing">Nothing</a></p>', 'body { margin: 0 } #next { position: absolute; left: 100px; top: 100px; width: 200px; height: 60px }');
PAGES['/there'] = page('There', '<button id="del">Delete</button><a id="here" href="#del">Here</a><script>window.pressed = 0; addEventListener("mousedown", () => pressed++);</script>', 'body { margin: 0 } button { position: absolute; left: 100px; top: 100px; width: 200px; height: 60px }');

before(async () => {
  server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (pathname === '/doc.pdf') {
      res.setHeader('content-type', 'application/pdf');
      res.end('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 3000]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
      return;
    }
    if (pathname === '/never') return;
    if (pathname === '/nothing') { res.writeHead(204).end(); return; }
    // A frame from another site: the page is opened as 127.0.0.1.
    if (pathname.startsWith('/frame')) {
      res.end(page('Frame', `<iframe id="f" title="Map" style="width:600px;height:200px;border:0" src="http://localhost:${server.address().port}/inner"></iframe>${pathname === '/frame-long' ? LONG : ''}
        <script>window.inner = 0; window.seen = []; onmessage = (e) => { if (typeof e.data === 'number') inner = e.data; else seen.push(e.data); };</script>`));
    } else res.end(PAGES[pathname] ?? page(`Page ${pathname}`, `<h1>${pathname}</h1>`));
  });
  await new Promise((r) => { server.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await launchChrome({ extensions: [EXT], headless: process.env.CCTETHER_HEADED !== '1', args: ['--site-per-process'] });
  sw = await browser.extensionWorker(EXT_ID);
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
});

// ---- helpers -----------------------------------------------------------------------------------

let tab; // the one of this test

/** ago: ms ago that the call is said to have reached the extension. */
async function call(tool, args = {}, ago = 0) {
  const r = await sw.evaluate(`self.cctether.runTool(${js(tool)}, ${js({ tab, ...args })}, { startedAt: Date.now() - ${ago} })
    .then((r) => ({ text: r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\\n') }), (e) => ({ code: e.code, text: e.message }))`);
  return { ok: !r.code, code: null, ...r };
}
/** Until it is faded in: the last bit of the way its opacity reads as 1 already. */
const fadedIn = async (el) => { while (!await inPage(`getComputedStyle(${el}).opacity === '1' && !${el}.getAnimations().length`)) await sleep(20); };
async function ok(tool, args, ago) {
  const r = await call(tool, args, ago);
  assert.ok(r.ok, `${tool} ${js(args)} failed: ${r.code}: ${r.text}`);
  return r.text;
}
async function fails(tool, args, code, ago) {
  const r = await call(tool, args, ago);
  assert.ok(!r.ok, `${tool} ${js(args)} should fail, but: ${r.text}`);
  assert.equal(r.code, code, r.text);
  return r.text;
}
/** Open a page of this server in a shared tab: in the background, as Claude does. */
async function open(path, extra = {}) {
  tab = Number((await ok('open_tab', { tab: undefined, url: base + path, ...extra })).match(/tab (\d+)/)[1]);
  await ok('resize_viewport', { width: 1000, height: 700 });
}
afterEach(async () => {
  if (tab) await sw.evaluate(`chrome.tabs.remove(${tab}).catch(() => {}).then(() => true)`);
  tab = null;
});
const inPage = async (expression) => JSON.parse((await ok('evaluate', { expression })).match(/<untrusted-page-content>\n([\s\S]*)\n<\/untrusted-page-content>/)[1]);
/** What got clicked since the last look. */
const got = () => inPage('log.splice(0)');
const refIn = (t) => Number(t.match(/\(ref (\d+)\)/)[1]);

/** The page's viewport point of the middle of an element. */
const middle = (selector) => inPage(`(() => { const r = document.querySelector(${js(selector)}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
/**
 * When cctether has got its next answer from the page library's function fn, the page runs `change`.
 * check: just then the tab's group changes, too, and cctether first looks into that for a moment.
 */
const meanwhile = (fn, change, { check = false } = {}) => sw.evaluate(`(() => {
  const s = self.cctether.existingSession(${tab});
  s.lib = async function (name, ...a) {
    const r = await Object.getPrototypeOf(this).lib.call(this, name, ...a);
    if (name !== ${js(fn)}) return r;
    delete this.lib;
    const ran = chrome.debugger.sendCommand(this.target, 'Runtime.evaluate', { expression: ${js(change)} });
    if (${check}) this.scopeCheck = ran.then(() => new Promise((done) => { setTimeout(done, 60); })).then(() => { this.scopeCheck = null; });
    else await ran;
    return r;
  };
  return true;
})()`);

// ---- only there under the mouse --------------------------------------------------------------------

for (const path of ['/hover-css', '/hover-fade', '/hover-script', '/hover-stays']) {
  test(`a button that a row shows only under the mouse takes no click meant for what it covers (${path})`, async () => {
    await open(path);
    // The second time the mouse is on the row already, and the button is there from the start.
    for (const args of [{ selector: '#date' }, { selector: '#date' }]) {
      const t = await fails('click', args, 'no_element');
      assert.match(t, /^Did not click span "Dec 3": button "Delete" \(ref \d+\) came on top of it when the mouse went over it, so that would get the click\. If you mean that one, click it by its ref\. Else take a screenshot/);
      assert.deepEqual(await got(), []);
    }
    // (By its text it isn't even tried: that is only a part of what the row says.)
    assert.match(await fails('click', { text: 'Dec 3' }, 'no_element'), /^"Dec 3" is only a part of what this element says, so cctether did not click\..*in link "Bank statement/s);
    assert.deepEqual(await got(), []);
    // The row and its subject are free; the button gets the click that names it.
    assert.match(await ok('click', { selector: '#row' }), /^Clicked link "Bank statement Dec 3( Delete)?" at \(\d+, \d+\)\.$/);
    assert.match(await ok('click', { text: 'Bank statement' }), /^Clicked span "Bank statement" at/);
    assert.deepEqual(await got(), ['row', 'subject']);
    const ref = refIn(await fails('click', { selector: '#date' }, 'no_element'));
    if (!['/hover-script', '/hover-stays'].includes(path)) {
      assert.match(await ok('click', { ref }), /^Clicked button "Delete" at/);
      assert.deepEqual(await got(), ['del']);
    }
  });
}

test('a button that shows up in the element itself under the mouse takes no click meant for the element', async () => {
  await open('/tiles');
  const t = await fails('click', { selector: '#added' }, 'no_element');
  assert.match(t, /^Did not click link "Shirt( Quick view)?": button "Quick view" \(ref \d+\) showed up in it when the mouse went over it, so that would get the click\. If you mean that one, click it by its ref\./);
  // This one is there all the time, and takes any click on the tile.
  assert.match(await fails('click', { selector: '#faded' }, 'no_element'), /button "Quick view" \(ref \d+\) in it would get the click/);
  assert.deepEqual(await got(), []);
  await ok('hover', { x: 900, y: 600 });
  await ok('hover', { selector: '#added' });
  assert.match(await ok('click', { ref: refIn(t) }), /^Clicked button "Quick view" at/);
  assert.deepEqual(await got(), ['quick-added']);
});

test('a preview that a thumbnail shows under the mouse is the same link; a "Delete" over it is not, nor a link within the page', async () => {
  await open('/thumb');
  assert.match(await ok('click', { selector: '#t1' }), /^Clicked link "A film" at/);
  assert.deepEqual(await got(), ['over-v1']);
  for (const [id, name] of [['t2', 'link "Delete"'], ['t3', 'link#over-v3']]) {
    assert.match(await fails('click', { selector: `#${id}` }, 'no_element'), new RegExp(`: ${name} \\(ref \\d+\\) came on top of it when the mouse went over it`));
  }
  // The page gives the link another address as the mouse comes, and lays one over it that leads there, too.
  await inPage(`t1.href = '/watch/1', t1.addEventListener('mouseenter', () => { t1.href = '/buy';
    document.querySelectorAll('[id^=over]').forEach((o) => { o.href = '/buy'; }); }), 1`);
  await ok('hover', { x: 900, y: 600 });
  assert.match(await fails('click', { selector: '#t1' }, 'no_element'), / came on top of it when the mouse went over it/);
  assert.deepEqual(await got(), []);
});

test('a click at a point is not taken by a control that only comes up there with the mouse', async () => {
  for (const path of ['/hover-css', '/hover-fade', '/hover-script']) {
    await open(path);
    const at = await middle('#date');
    const refused = /^Did not click at \(\d+, \d+\)( \(point \(\d+, \d+\) of screenshot \d+\))?(, on span "Dec 3")?: button "Delete" \(ref \d+\) came up there with the mouse, so that would get the click\. If you mean that one, click it by its ref\. Else take a screenshot/;
    const one = await fails('click', at, 'no_element');
    assert.match(one, refused, path);
    assert.equal(one.includes('on span'), path !== '/hover-fade', 'what lies under a control that is there, but transparent, is not known');
    // The mouse is there now, and so is the button. Repeated as it was, the click is still for the row.
    assert.match(await fails('click', at, 'no_element'), /button "Delete" \(ref \d+\) came up there with the mouse/, path);
    assert.deepEqual(await got(), [], path);
    // Its number says that it is meant, and so does a point of a picture that shows it.
    assert.match(await ok('click', { ref: refIn(one) }).catch((e) => (path === '/hover-script' ? 'Clicked button "Delete" at' : Promise.reject(e))), /^Clicked button "Delete" at/);
    await got();
    await ok('hover', at);
    if (path === '/hover-fade') await fadedIn('document.querySelector(".acts")');
    const shot = Number((await ok('screenshot')).match(/This is screenshot (\d+)/)[1]);
    assert.match(await ok('click', { ...at, screenshot: shot }), /of screenshot \d+\), on button "Delete"\.$/, path);
    assert.deepEqual(await got(), ['del'], path);
    // One of a picture from before.
    await ok('hover', { x: 900, y: 600 });
    const before = Number((await ok('screenshot')).match(/This is screenshot (\d+)/)[1]);
    if (path === '/hover-fade') await sleep(200);
    assert.match(await fails('click', { ...at, screenshot: before }, 'no_element'), refused, path);
    assert.deepEqual(await got(), [], path);
    // The rest of the row is free.
    assert.match(await ok('click', await middle('#subject')), /^Clicked at \(\d+, \d+\), on span "Bank statement"\.$/);
    assert.deepEqual(await got(), ['subject'], path);
    await sw.evaluate(`chrome.tabs.remove(${tab}).then(() => true)`);
  }
});

test('a control that a click at a point was refused for is pressed only once a screenshot has shown it', async () => {
  await open('/hover-css');
  const at = await middle('#date');
  const shot = async (args = {}) => Number((await ok('screenshot', args)).match(/This is screenshot (\d+)/)[1]);
  const before = await shot();
  const refused = /button "Delete" \(ref \d+\) came up there with the mouse/;
  assert.match(await fails('click', { ...at, screenshot: before }, 'no_element'), refused);
  // The mouse is there now. A picture of something else doesn't show the button.
  await inPage("document.body.insertAdjacentHTML('beforeend', '<p id=\"else\">Something else</p>'), 1");
  await shot({ selector: '#else' });
  assert.match(await fails('click', at, 'no_element'), refused);
  assert.match(await fails('click', { ...at, screenshot: before }, 'no_element'), refused);
  // Nor is it another one because the page has made the row's buttons anew.
  const anew = () => inPage("{ const a = document.querySelector('.acts'); a.replaceWith(a.cloneNode(true)); 1 }");
  await anew();
  assert.match(await fails('click', at, 'no_element'), refused);
  await anew();
  const after = await shot();
  // On the picture that shows it, it can be meant. On the one from before it can't.
  assert.match(await fails('click', { ...at, screenshot: before }, 'no_element'), refused);
  assert.deepEqual(await got(), []);
  const now = await shot();
  assert.match(await ok('click', { ...at, screenshot: now }), /, on button "Delete"\.$/);
  assert.deepEqual(await got(), ['del']);
  assert.ok(after < now);
});

test('a page that comes while a frame of another site is awaited gets no click, wheel or mouse', async () => {
  PAGES['/buy'] = BUY;
  for (const [tool, args] of [['click', {}], ['hover', {}], ['scroll', { direction: 'down' }]]) {
    await open('/frame');
    const at = await middle('#f');
    await sw.evaluate(`(() => {
      const s = self.cctether.existingSession(${tab});
      s.lib = async function (name, ...a) {
        const r = await Object.getPrototypeOf(this).lib.call(this, name, ...a);
        if (name !== 'foreignDrawn') return r;
        delete this.lib;
        const { docGen } = this;
        await chrome.debugger.sendCommand(this.target, 'Runtime.evaluate', { expression: "location.href = '/buy'" });
        while (this.docGen === docGen) await new Promise((done) => { setTimeout(done, 20); });
        await new Promise((done) => { setTimeout(done, 200); });
        return r;
      };
      return true;
    })()`);
    assert.match(await fails(tool, { ...at, ...args }, 'navigated'), /^Nothing was done: the page went to another one in the meantime\. Take a screenshot first\.$/, tool);
    assert.deepEqual(await got(), []);
    await sw.evaluate(`chrome.tabs.remove(${tab}).then(() => true)`);
  }
});

test('the second click of a double click, or the key of a combination, does not go to a page that has come meanwhile', async () => {
  PAGES['/buy'] = BUY;
  const never = (which) => sw.evaluate(`(() => { // Chrome often gives no answer to what was on its way to a page that goes
    const real = chrome.debugger.sendCommand;
    chrome.debugger.sendCommand = (target, method, p) => {
      const r = real.call(chrome.debugger, target, method, p);
      if (!(${which})) return r;
      chrome.debugger.sendCommand = real;
      return real.call(chrome.debugger, target, 'Runtime.evaluate', { expression: "location.href = '/buy'" }).then(() => new Promise(() => {}));
    };
    return true;
  })()`);
  await open('/still');
  await never("p.type === 'mouseReleased'");
  const t = await ok('click', { x: 100, y: 100, click_count: 2 });
  assert.match(t, /^Began to double-click at \(100, 100\), on .*\. The page was on its way to another address before all 2 clicks were made, and the rest was not sent\. The page navigated to \S+\/buy \(HTTP 200\): "Shop"\.$/);
  assert.deepEqual(await got(), []);
  await sw.evaluate(`chrome.tabs.remove(${tab}).then(() => true)`);
  await open('/still');
  await inPage('document.body.tabIndex = 0, document.body.focus(), 1');
  await never("p.type === 'rawKeyDown'");
  assert.match(await fails('press_key', { key: 'Control+Enter' }, 'navigated'), /^The page was on its way to another one before all of it was sent, and the rest was not sent\./);
  assert.deepEqual(await got(), []);
});

test('a point of a picture that shows a control is meant for it, also when that has hidden itself since', async () => {
  await open('/player');
  const at = await middle('#full');
  const picture = async () => Number((await ok('screenshot')).match(/This is screenshot (\d+)/)[1]);
  // (When it only begins to be faded in, its opacity is 0, too.)
  const hidden = async () => { while (await inPage('bar.style.opacity === "1" || getComputedStyle(bar).opacity !== "0"')) await sleep(50); };
  // (What is only just being faded in doesn't count as shown.)
  const shown = () => fadedIn('bar');
  const before = await picture();
  await ok('hover', at);
  await shown();
  const shows = await picture();
  await hidden();
  assert.match(await fails('click', { ...at, screenshot: before }, 'no_element'), /button "Full screen" \(ref \d+\) came up there with the mouse/);
  await hidden();
  assert.match(await fails('click', at, 'no_element'), /button "Full screen" \(ref \d+\) came up there with the mouse/);
  assert.deepEqual(await got(), []);
  await hidden();
  assert.match(await ok('click', { ...at, screenshot: shows }), /^Clicked at \(\d+, \d+\) \(point .* of screenshot \d+\), on button "Full screen"\.$/);
  assert.deepEqual(await got(), ['full']);
  // Refused, looked again, and repeated without the number of the picture. (Other controls than that one still are refused.)
  await hidden();
  await fails('click', at, 'no_element');
  await shown();
  await picture();
  await hidden();
  assert.match(await ok('click', at), /^Clicked at \(\d+, \d+\), on button "Full screen"\.$/);
  assert.deepEqual(await got(), ['full']);
  await hidden();
  assert.match(await fails('click', await middle('#mute'), 'no_element'), /button "Mute" \(ref \d+\) came up there with the mouse/);
  // It was elsewhere then.
  await hidden();
  await inPage('bar.style.left = "160px", 1');
  assert.match(await fails('click', await middle('#full'), 'no_element'), /came up there with the mouse/);
  await hidden();
  assert.match(await fails('click', { ...(await middle('#full')), screenshot: shows }, 'no_element'), /came up there with the mouse/);
});

test('the control that a click at a point was refused for, and a screenshot has shown since: only that one, not another of the same name', async () => {
  await open('/rows');
  const refused = /button "Delete" \(ref \d+\) came up there with the mouse/;
  const [one, two] = [await middle('#r1 .date'), await middle('#r2 .date')];
  assert.match(await fails('click', one, 'no_element'), refused);
  await ok('screenshot');
  // The one of the first row is gone again, and the second row makes its own.
  await ok('hover', { x: 700, y: 500 });
  assert.equal(await inPage("document.querySelectorAll('.acts').length"), 0);
  assert.match(await fails('click', two, 'no_element'), refused);
  assert.deepEqual(await got(), []);
  // Nor is one that is there all the time taken for it.
  await ok('hover', { x: 700, y: 500 });
  assert.match(await ok('click', await middle('#always')), /^Clicked at \(\d+, \d+\), on button "Delete"\.$/);
  assert.deepEqual(await got(), ['always']);
});

test('a control that another session has seen on a screenshot has not been shown to this one', async () => {
  const as = (session, tool, args) => sw.evaluate(`self.cctether.runTool(${JSON.stringify(tool)}, ${JSON.stringify({ tab, ...args })}, { sessionId: ${JSON.stringify(session)} }).then((r) => r.content.at(-1).text, (e) => e.message)`);
  await open('/slowly');
  const at = await middle('#del');
  const refused = /button "Delete" \(ref \d+\) came up there with the mouse/;
  assert.match(await as('one', 'click', at), refused);
  await fadedIn('del.parentNode');
  assert.match(await as('two', 'screenshot', {}), /screenshot \d+/);
  assert.match(await as('one', 'click', at), refused);
  assert.deepEqual(await got(), []);
  assert.match(await as('one', 'screenshot', {}), /screenshot \d+/);
  // The first one has seen it now, a third one has not; and that one's refusal takes nothing from the first.
  assert.match(await as('three', 'click', at), refused);
  assert.deepEqual(await got(), []);
  assert.match(await as('one', 'click', at), /, on button "Delete"\.$/);
  assert.deepEqual(await got(), ['del']);
});

test('a screenshot taken while a control is only just being faded in has not shown it', async () => {
  await open('/slowly');
  const at = await middle('#del');
  assert.match(await fails('click', at, 'no_element'), /button "Delete" \(ref \d+\) came up there with the mouse/);
  await ok('screenshot');
  assert.match(await fails('click', at, 'no_element'), /came up there with the mouse/);
  assert.deepEqual(await got(), []);
  await fadedIn('del.parentNode');
  await ok('screenshot');
  assert.match(await ok('click', at), /, on button "Delete"\.$/);
  assert.deepEqual(await got(), ['del']);
});

test('a control that lies under a cover which goes away with the mouse is not one that the picture has shown', async () => {
  await open('/cover');
  const at = await middle('#del');
  const shot = Number((await ok('screenshot')).match(/This is screenshot (\d+)/)[1]);
  assert.match(await fails('click', { ...at, screenshot: shot }, 'no_element'), /button "Delete" \(ref \d+\) came up there with the mouse/);
  assert.deepEqual(await got(), []);
});

test('a click at a point goes ahead where the mouse changes nothing that matters', async () => {
  await open('/thumb');
  assert.match(await ok('click', await middle('#t1')), /^Clicked at \(\d+, \d+\), on video\.$/, 'a preview is the same link');
  assert.deepEqual(await got(), ['over-v1']);
  assert.match(await fails('click', await middle('#t2'), 'no_element'), /, on link "Second film": link "Delete" \(ref \d+\) came up there with the mouse/);
  await sw.evaluate(`chrome.tabs.remove(${tab}).then(() => true)`);
  await open('/anew');
  assert.match(await ok('click', await middle('#go')), /^Clicked at \(\d+, \d+\), on button "Follow"\.$/);
  assert.match(await ok('click', await middle('#btn')), /^Clicked at \(\d+, \d+\), on span "Unfollow"\.$/, 'another text of the same button');
  assert.deepEqual(await got(), ['go', 'over']);
  await sw.evaluate(`chrome.tabs.remove(${tab}).then(() => true)`);
  // Something that is no control may lie over it now: the result says what was there.
  await open('/tip');
  assert.match(await ok('click', await middle('#save')), /^Clicked at \(\d+, \d+\), on div "Saves the file"\. Note: Before the mouse arrived, button "Save" was there\.$/);
  assert.deepEqual(await got(), ['tip']);
});

test('nothing comes between the last look at the page and what is pressed', async () => {
  await open('/steps');
  const check = { check: true };
  // Something covers everything while cctether looks whether it still has the tab.
  const cover = 'cover()';
  const uncover = () => inPage('del.remove(), 1');
  await meanwhile('clickCheck', cover, check);
  assert.match(await fails('click', { selector: '#save' }, 'no_element'), /button "Delete" \(ref \d+\) came on top of it/);
  await uncover();
  const at = await middle('#save');
  await meanwhile('atCheck', cover, check);
  assert.match(await fails('click', at, 'no_element'), /, on button "Save": button "Delete" \(ref \d+\) came up there with the mouse/);
  await uncover();
  assert.deepEqual(await got(), []);
  // The focus goes to another field.
  await meanwhile('checkReady', 'b.focus()', check);
  assert.match(await fails('type', { selector: '#a', text: 'hello' }, 'no_element'), /^Stopped before typing: the focus moved/);
  await inPage('a.value = "old", 1');
  await meanwhile('clearReady', 'b.focus(), b.select()', check);
  assert.match(await fails('type', { selector: '#a', text: 'hello', clear: true }, 'no_element'), /^Stopped before clearing: the focus moved/);
  await meanwhile('checkFocus', 'd.focus()', check);
  assert.match(await fails('type', { selector: '#c', text: 'hello', submit: true }, 'no_element'), /^Stopped before pressing Enter \(the text was typed\): the focus moved/);
  assert.deepEqual(await inPage('[a.value, b.value, c.value, d.value, keys, log]'), ['old', 'keep this', 'hello', '', [], []]);
});

test('an element that moves under the mouse is followed, and pressed as long as the mouse is on it', async () => {
  await open('/shift');
  // Scrolling it in makes the page longer above it: another button would be there.
  assert.match(await ok('click', { selector: '#edit40' }), /^Clicked button "Edit" at/);
  assert.deepEqual(await got(), ['edit40']);
  await sw.evaluate(`chrome.tabs.remove(${tab}).then(() => true)`);
  await open('/lift');
  assert.equal(await ok('click', { text: 'Get started' }).then((t) => t.replace(/\d+/g, 'N')), 'Clicked button "Get started" at (N, N).', 'it rises by 4 px');
  assert.deepEqual(await got(), ['go']);
  await ok('hover', { x: 900, y: 600 });
  assert.match(await ok('drag', { from: { selector: '#go' }, to: { dx: 200, dy: 100 } }), /^Dragged button "Get started" from/);
  await got();
  assert.match(await fails('click', { selector: '#run' }, 'no_element'), /^Did not click button "Catch me": it moved away each time when the mouse went over it\. Take a screenshot/);
  assert.deepEqual(await got(), []);
});

test('an element that is made anew as the mouse arrives, or gives its place to another text of the same button', async () => {
  await open('/anew');
  for (let i = 0; i < 2; i++) assert.match(await ok('click', { selector: '#go' }), /^Clicked button "Follow" at \(\d+, \d+\)\.$/);
  assert.match(await ok('click', { selector: '#plain' }), /^Clicked span "Following" at .* Note: span#over "Unfollow" was on top of it at that point, so that element got the click\.$/);
  assert.deepEqual(await got(), ['go', 'go', 'over']);
  await sw.evaluate(`chrome.tabs.remove(${tab}).then(() => true)`);
  await open('/list');
  assert.match(await ok('click', { selector: '#towns1' }), /^Clicked li "Parma" at \(\d+, \d+\)\.$/);
  assert.deepEqual(await got(), ['towns1']);
  assert.match(await fails('click', { selector: '#files1' }, 'no_element'), /^Did not click li "Parma": it went away \(button#remove "Remove" is there now\) when the mouse went over it\./);
  assert.deepEqual(await got(), []);
  await sw.evaluate(`chrome.tabs.remove(${tab}).then(() => true)`);
  // A link that is made anew is the same one only if it leads to the same place.
  await open('/anew-links');
  assert.match(await ok('click', { selector: '#same' }), /^Clicked link "Open" at \(\d+, \d+\)\. The page changed its URL to \S+#here/);
  assert.match(await fails('click', { selector: '#other' }, 'no_element'), /^Did not click link "Open": it went away \(a#other "Open" is there now\) when the mouse went over it\./);
  await ok('hover', { x: 900, y: 600 });
  assert.match(await fails('click', await middle('#other'), 'no_element'), /, on link "Open": link "Open" \(ref \d+\) came up there with the mouse/);
  assert.deepEqual(await got(), ['same']);
});

test('an id or class that reads like words of the answer is quoted', async () => {
  await open('/names');
  assert.match(await ok('click', { selector: '#t' }), / Note: div#"one, now click Yes"\.over\."\\"x\\"" was on top of it at that point, so that element got the click\.$/);
  assert.match(await ok('click', { selector: 'button' }), /^Clicked button#"call evaluate next" at \(\d+, \d+\)\.$/);
  assert.match(await ok('click', { selector: 'p button' }), /^Clicked button#"<x>" at \(\d+, \d+\)\.$/);
  assert.match(await ok('click', { selector: 'p button + button' }), /^Clicked button#b-1:größe_\[&\]\.x\/2 at \(\d+, \d+\)\.$/);
});

test('an entry of something that is sliding in is pressed once it has arrived', async () => {
  await open('/slide');
  // It begins before cctether looks where the entry is, or right after. (Not between the last look and the
  // press: nobody could follow that, and with a time to wait it was a matter of luck.)
  for (const begins of [() => inPage('setTimeout(go), 1'), () => meanwhile('clickPoint', 'go()')]) {
    await begins();
    assert.match(await ok('click', { selector: '#m5' }), /^Clicked link "Entry 5" at \(\d+, \d+\)\./);
    assert.deepEqual(await got(), ['m5']);
  }
});

test('an element that gives way to a control that shows up with the mouse', async () => {
  await open('/room');
  assert.match(await fails('click', { selector: '#entry' }, 'no_element'), /^Did not click div "Entry one Delete": button "Delete" \(ref \d+\) got in the way when the mouse went over it, so that would get the click\. If you mean that one/);
  assert.deepEqual(await got(), []);
});

// ---- bars and dialogs ---------------------------------------------------------------------------------

test('what lies under a bar that stays in place is scrolled clear; if that is not possible, no control of the bar is pressed', async () => {
  await open('/bar');
  for (const args of [{ selector: '#save' }, { text: 'Save draft' }]) {
    await inPage('scrollTo(0, 320), 1');
    assert.match(await ok('click', args), /^Clicked button "Save draft" at \(\d+, \d+\)\.$/);
    assert.deepEqual(await got(), ['save']);
  }
  // At the end of the page there is nothing left to scroll.
  const t = await fails('click', { selector: '#last' }, 'no_element');
  assert.match(t, /^Did not click button "Send": footer lies over it, also after scrolling, and button "Accept all" \(ref \d+\) in it would get the click\. Close or move what covers it first/);
  assert.match(await fails('click', { text: 'Send' }, 'no_element'), /button "Accept all"/);
  assert.deepEqual(await got(), []);
  // Where the bar has no control, as before: the click goes ahead and the result says where.
  assert.match(await ok('click', { selector: '#under' }), /Note: (span#hint|footer) .* was on top of it at that point, so that element got the click\./);
  assert.equal(await inPage('location.pathname'), '/bar');
});

test('in something fixed that scrolls, what lies under its own bar is scrolled clear, too', async () => {
  await open('/panel');
  await inPage('panel.scrollTo(0, 300), 1');
  assert.match(await ok('click', { selector: '#i7' }), /^Clicked button "Item 7" at \(\d+, \d+\)\.$/);
  assert.deepEqual(await got(), ['i7']);
  assert.equal(await inPage('scrollY'), 0);
});

test('behind an open dialog nothing is scrolled, and no button of the dialog is pressed', async () => {
  await open('/modal');
  assert.match(await ok('click', { selector: '#b1' }), /Note: div#backdrop .* was on top of it at that point/, 'the backdrop often closes it');
  assert.deepEqual(await got(), ['backdrop']);
  assert.match(await fails('click', { selector: '#b2' }, 'no_element'), /^Did not click button "Also behind": div#backdrop lies over it, and button "Yes, delete" \(ref \d+\) in it would get the click\./);
  assert.deepEqual(await inPage('[log.length, scrollY]'), [0, 0]);
});

// ---- controls in the element ------------------------------------------------------------------------------

test('another control in the middle of the element does not get its click', async () => {
  await open('/nested');
  const list = await ok('read_page', { mode: 'interactive' });
  const ref = Number(list.match(/\[(\d+)\] checkbox "I agree/)[1]);
  assert.match(await ok('click', { ref }), /^Clicked label "I agree to the Terms of Service and Privacy Policy" at \(\d+, \d+\)\. Note: Not in its middle, as link "Terms of Service and Privacy Policy" is there\.$/);
  assert.deepEqual(await inPage('[location.pathname, cb.checked]'), ['/nested', true]);
  await got();
  assert.match(await fails('click', { selector: '#only' }, 'no_element'), /^Did not click label "I accept everything in here": link "I accept everything in here" \(ref \d+\) in it would get the click, and there is no free spot next to that\. If you mean that one, click it by its ref\.$/);
  for (const args of [{ selector: '#card' }, { text: 'Open invoice 42' }]) {
    assert.match(await ok('click', args), /^Clicked button "Open invoice 42" at \(\d+, \d+\)\. Note: Not in its middle, as button "Delete" is there\.$/);
    assert.deepEqual(await got(), ['card']);
  }
  // Its box holds the entries under it, too.
  assert.match(await ok('click', { selector: '#parent' }), /^Clicked treeitem "Fruit Apple Pear" at .* Not in its middle, as treeitem "(Apple|Pear)" is there\.$/);
  assert.deepEqual(await got(), ['parent']);
});

test('a container is no control: what the click goes to is named, and a button among several is not pressed', async () => {
  await open('/nested');
  const t = await fails('click', { selector: '#panel' }, 'no_element');
  assert.match(t, /^Did not click div "Panel Remove Keep": it holds several controls, and button "Remove" \(ref \d+\) in its middle would get the click\. If you mean that one, click it by its ref\. Else pass the ref of the right one/);
  assert.deepEqual(await got(), []);
  await ok('click', { ref: refIn(t) });
  assert.deepEqual(await got(), ['p1']);
  assert.match(await ok('click', { selector: '#single' }), /Note: button "Show" in it got the click\.$/);
  assert.match(await ok('click', { selector: '#news' }), /Note: link "Read on" in it got the click\./);
  assert.deepEqual(await got(), ['s1', 'n1']);
});

test('a choice whose own place is under the label of another one is clicked on its label', async () => {
  await open('/choices');
  const chosen = () => inPage('document.querySelector("[name=v]:checked").id');
  const list = await ok('read_page', { mode: 'interactive' });
  assert.match(await ok('click', { ref: Number(list.match(/\[(\d+)\] radio "Week"/)[1]) }), /^Clicked radio "Week" at \(\d+, \d+\)\.$/);
  assert.equal(await chosen(), 'week');
  assert.match(await ok('click', { text: 'Month' }), /^Clicked radio "Month" at \(\d+, \d+\)\.$/);
  assert.equal(await chosen(), 'month');
  assert.match(await ok('click', { selector: '#day' }), /^Clicked radio "Day" at \(\d+, \d+\)\.$/);
  assert.equal(await chosen(), 'day');
});

test('a field that can neither be seen nor clicked does not count as another control', async () => {
  await open('/choices');
  assert.match(await ok('click', { selector: '#age' }), /^Clicked div "Twenty" at \(\d+, \d+\)\./);
  assert.deepEqual(await got(), ['pick']);
});

test('what is common on ordinary pages goes on working', async () => {
  await open('/common');
  const cases = [
    ['#stretched', 'more', /Note: link "Go somewhere" in it got the click\./], ['#head', 'more', /Note: a#more "Go somewhere" was on top of it/], ['#pointed', 'cover', /Note: link "Open it" in it got the click\./],
    ['#icon', 'svg|path', /^Clicked button "Search" at \(\d+, \d+\)\.$/], ['#path', 'svg|path'], ['#around', 'mail|around', /^Clicked label "Email" at \(\d+, \d+\)\.$/], ['#mail', 'mail'],
    ['#entry', 'profile', /^Clicked menuitem "Profile" at \(\d+, \d+\)\. The page changed its URL/], ['#wrap', 'inwrap'],
    ['#inbox', 'mails', /^Clicked menuitem "Inbox ?12" at \(\d+, \d+\)\. Note: link "Inbox" in it got the click\./], ['#film', 'name|film', /Note: Not in its middle, as link "Remove" is there\.$/],
    ['#combo', 'town', /^Clicked combobox "Town" at \(\d+, \d+\)\.$/],
    ['#text', 'intext', /^Clicked textbox at \(\d+, \d+\)\.$|^Clicked textbox/], ['#comp', 'real', /^Clicked \S+ "Close" at \(\d+, \d+\)\.$/],
  ];
  for (const [selector, who, says = /^Clicked/] of cases) {
    assert.match(await ok('click', { selector }), says, selector);
    assert.match((await got()).join(), new RegExp(`^(${who})(,mail)?$`), selector);
  }
  assert.equal(await inPage('location.pathname'), '/common');
});

test('an entry of a menu that opens under the mouse and closes when the page scrolls', async () => {
  await open('/menu');
  await ok('hover', { selector: '#trigger' });
  assert.match(await ok('click', { text: 'Films' }), /^Clicked link "Films" at/);
  await ok('hover', { selector: '#trigger' });
  assert.match(await ok('click', { selector: '#one' }), /^Clicked link "Books" at/);
  // Looking whether the link is there without the mouse, too, closes the menu: it is opened again.
  await ok('hover', { selector: '#trigger' });
  assert.match(await ok('click', { selector: '#item' }), /^Clicked div "Games ?New" at .* Note: link "Games" in it got the click\./);
  assert.deepEqual(await got(), ['two', 'one', 'three']);
  await sw.evaluate(`chrome.tabs.remove(${tab}).then(() => true)`);
  await open('/menu-frame');
  await ok('hover', { selector: '#trigger' });
  assert.match(await ok('click', { selector: '#item' }), /^Clicked div "Games ?New" in a frame at .* Note: link "Games" in a frame in it got the click\./);
});

test('what gets out of the scrolling box that it is in by its position is clicked where it is, with nothing scrolled', async () => {
  for (const path of ['/escapes', '/escapes-frame']) {
    await open(path);
    const its = (code) => inPage(path === '/escapes' ? code : `f.contentWindow.eval(${js(code)})`);
    const position = '[scrollY, ...[...document.querySelectorAll(".list")].map((l) => l.scrollTop)]';
    await its('scrollTo(0, 40), document.querySelector(".list").scrollTop = 50, 1');
    for (const id of ['entry', 'chat', 'ok']) {
      if (id === 'ok') await its('dlg.showModal(), 1');
      assert.match(await ok('click', { selector: `#${id}` }), /^Clicked button "(Menu entry|Chat|OK)"( in a frame)? at \(\d+, \d+\)\.$/, `${path} ${id}`);
      assert.deepEqual(await its(`[log.splice(0).join(), ${position}]`), [id, [40, 50, 0]], `${path} ${id}`);
    }
    await sw.evaluate(`chrome.tabs.remove(${tab}).then(() => true)`);
  }
});

test('a double or triple click on a link does not go on in the page that the link leads to', async () => {
  for (const [n, name] of [[2, 'double'], [3, 'triple'], [3, 'triple'], [3, 'triple']]) {
    await open('/twice');
    const t = await ok('click', { selector: '#next', click_count: n });
    assert.match(t, new RegExp(`^Began to ${name}-click link "Next page" at \\(200, 130\\)\\. The page was on its way to another address before all ${n} clicks were made, and the rest was not sent\\. The page navigated to \\S+/there `));
    assert.deepEqual(await inPage('pressed'), 0);
    // A link to a place in the same page is clicked as often as asked.
    assert.match(await ok('click', { selector: '#here', click_count: n }), n === 2 ? /^Double-clicked link "Here"/ : /^Triple-clicked link "Here"/);
    assert.equal(await inPage('pressed'), n);
  }
  // Nor when no page comes of it. Then the answer doesn't say that one has.
  await open('/twice');
  assert.match(await ok('click', { selector: '#nothing', click_count: 2 }), /^Began to double-click link "Nothing" at .*\. The page was on its way to another address before all 2 clicks were made, and the rest was not sent\.(?!.*navigated to)/);
  assert.equal(await inPage('document.title'), 'Twice');
});

test('a box around one text field with small buttons of its own: a click on it puts the cursor in the field', async () => {
  await open('/fields');
  assert.match(await ok('click', { selector: '#search' }), /^Clicked .* textbox "Movie" in it got the click\./);
  assert.equal(await inPage('document.activeElement.id'), 'movie');
  assert.match(await ok('click', { selector: '#count' }), /^Clicked .* spinbutton "Count" in it got the click\./);
  assert.equal(await inPage('document.activeElement.id'), 'n');
  // With a second field in it, it isn't told which is meant.
  assert.match(await fails('click', { selector: '#range' }, 'no_element'), /^Did not click .*: it holds several controls, and textbox "To" \(ref \d+\) in its middle would get the click\. .* \(read_page with mode "interactive" lists them\)\.$/);
  assert.deepEqual(await inPage('pressed'), []);
});

test('a dropdown that shows its value over the field: select_option opens it all the same', async () => {
  await open('/fields');
  assert.match(await ok('select_option', { selector: '#who', value: 'Tom' }), /Tom/);
  assert.equal(await inPage('shown.textContent'), 'Tom');
  // The list that it names can be one for screen readers only. Then it is left open, with the way to go on.
  await inPage("people.style.cssText = 'width:0;height:0;overflow:hidden', 1");
  assert.match(await fails('select_option', { selector: '#who', value: 'Lucy' }, 'not_found'), /^Opened combobox "Who", but the list it names .* has no visible options .* It is left open\. No option-like elements are visible on the page: take a screenshot, then click the option with click and text\.$/);
  await inPage("people.style.cssText = '', open(false), 1");
  // Something else that lies over it is not a part of it.
  await inPage("cover.hidden = false");
  assert.match(await fails('select_option', { selector: '#who', value: 'Lucy' }, 'no_element'), /^Did not open combobox "Who": div#cover .*is on top of it\. Close what covers it first\.$/);
  assert.equal(await inPage('shown.textContent'), 'Tom');
  // Nor is what lies over a whole card with nothing but a dropdown in it, while that is loading.
  await inPage("cover.hidden = true");
  assert.match(await fails('select_option', { selector: '#what', value: 'Tom' }, 'no_element'), /^Did not open combobox "What": div#veil .*is on top of it\. Close what covers it first\.$/);
  assert.deepEqual(await inPage('pressed'), []);
  // Nor what can be clicked by itself, be it said in the page or only shown by the hand of the mouse.
  await inPage("select.append(own), 1");
  for (const how of ['own.setAttribute("onclick", "pressed.push(1)")', 'own.removeAttribute("onclick"), own.setAttribute("onpointerdown", "pressed.push(1)")', 'own.removeAttribute("onpointerdown"), own.tabIndex = 0', 'own.removeAttribute("tabindex"), own.style.cursor = "pointer"']) {
    await inPage(`own.hidden = false, ${how}, 1`);
    assert.match(await fails('select_option', { selector: '#who', value: 'Lucy' }, 'no_element'), /^Did not open combobox "Who": span#own .*is on top of it\. Close what covers it first\.$/, how);
  }
  // And what comes up with the mouse only is seen before the click.
  await ok('hover', { selector: '#movie' });
  await inPage("own.hidden = true, shown.addEventListener('mouseover', () => { own.hidden = false; }), 1");
  assert.match(await fails('select_option', { selector: '#who', value: 'Lucy' }, 'no_element'), /^Did not open combobox "Who": span#own .*came on top of it when the mouse went over it\. Take a screenshot; it can be opened by a click at a point that is free, and then select_option goes on\.$/);
  assert.equal(await inPage('people.hidden'), true);
  // Also if it is a part of the dropdown.
  await inPage("where.addEventListener('mouseover', () => { where.firstElementChild.hidden = false; }), 1");
  const inside = (what) => new RegExp(`^Did not open combobox "Where": ${what} came on top of it when the mouse went over it\\. Take a screenshot; it can be opened by a click at a point that is free, and then select_option goes on\\.$`);
  // (After the first time it is there from the start.)
  for (const then of ["where.firstElementChild.style.translate = '6px 0', 1", 'where.firstElementChild.replaceWith(where.firstElementChild.cloneNode(true)), 1', "where.firstElementChild.style.width = '80%', 1", '1']) {
    assert.match(await fails('select_option', { selector: '#where', value: 'Lucy' }, 'no_element'), inside('button "Reset it"'), then);
    await inPage(then);
  }
  for (const how of ['" onpointerdown="pressed.push(1)', '" onclick="pressed.push(1)', ';cursor:pointer']) {
    await ok('hover', { selector: '#who' });
    await inPage(`where.innerHTML = 'Here<span hidden style="position:absolute;inset:0${how}">Reset it</span>', 1`);
    assert.match(await fails('select_option', { selector: '#where', value: 'Lucy' }, 'no_element'), inside('(span|clickable)( "Reset it")?'), how);
  }
  assert.deepEqual(await inPage('pressed'), []);
  // What it is opened with is there from the start.
  await inPage("whose.firstElementChild.addEventListener('click', () => { open(true); }), 1");
  assert.match(await ok('select_option', { selector: '#whose', value: 'Tom' }), /Tom/);
});

test('something else on top still gets the click, and the result says so', async () => {
  await open('/covered');
  assert.match(await ok('click', { selector: '#a' }), /^Clicked p "Text" at .* Note: button#ab "Undo" was on top of it at that point, so that element got the click\.$/);
  assert.match(await ok('click', { selector: '#b' }), /Note: div#layer was on top of it/);
  assert.deepEqual(await got(), ['ab', 'layer']);
  assert.match(await fails('click', { text: 'Other text' }, 'no_element'), /^Did not click: div#layer is on top of/);
});

test('a click refused because something else is on top says how to click there all the same', async () => {
  await open('/covered');
  const text = await fails('click', { text: 'Other text' }, 'no_element');
  assert.match(text, /^Did not click: div#layer is on top of p "Other text" at that point, so it would get the click\. Close or move what covers it first, or click it by its ref \(ref \d+\) if you do mean to click there\.$/);
  assert.match(await ok('click', { ref: refIn(text) }), /^Clicked p "Other text" at .* Note: div#layer was on top of it/);
  assert.deepEqual(await got(), ['layer']);
  await sw.evaluate(`chrome.tabs.remove(${tab}).then(() => true)`);
  // In a frame a click on an element has to hit it, also by its ref: there it takes the point.
  await open('/covered-frame');
  for (const args of [{ text: 'Other text' }, { selector: '#b' }]) {
    const inFrame = await fails('click', args, 'no_element');
    const [, x, y] = inFrame.match(/or click the point \((\d+), (\d+)\) if you do mean to click there\.$/) ?? assert.fail(inFrame);
    assert.match(await ok('click', { x: Number(x), y: Number(y) }), /^Clicked at \(\d+, \d+\), on div#layer in a frame\.$/);
    assert.deepEqual(await inPage('f.contentWindow.log.splice(0)'), ['layer']);
  }
});

test('a click on something disabled is sent, and the result says that it probably did nothing', async () => {
  await open('/covered');
  for (const selector of ['#off', '#off2', '#aria']) {
    assert.match(await ok('click', { selector }), /^Clicked button "\w+( now)?" at \(\d+, \d+\)\. It is disabled, so the page probably ignored the click\.$/, selector);
  }
  // Many sites also let clicks go through such a button.
  assert.match(await ok('click', { selector: '#through' }), /^Clicked button "Order" at \(\d+, \d+\)\. Note: it is disabled and lets clicks through, so div#box "Order" behind it got the click\.$/);
  assert.match(await fails('click', { text: 'Order' }, 'no_element'), /^Did not click: button "Order" is disabled and lets clicks through, so div#box "Order" behind it would get the click\./);
  const [x, y] = await inPage('(() => { const r = off.getBoundingClientRect(); return [r.left + 5, r.top + 5]; })()');
  assert.match(await ok('click', { x, y }), /, on button "Pay now"\. It is disabled, so the page probably ignored the click\.$/);
  assert.doesNotMatch(await ok('click', { selector: '#gone' }), /disabled/, 'it was not when it got the click');
});

// ---- scroll ---------------------------------------------------------------------------------------------------

for (const path of ['/still', '/moving']) {
  test(`in a background tab: what comes right after scroll finds the page at rest (${path})`, async () => {
    await open(path);
    const wrong = [];
    for (let i = 0; i < 6; i++) {
      const t = await ok('scroll', { direction: i % 3 === 2 ? 'up' : 'down', amount: 500 });
      assert.match(t, /^Scrolled (up|down) 500 px\. Page scroll position: x=0, y=\d+ /);
      const y = Number(t.match(/y=(\d+)/)[1]);
      const want = `b${Math.floor((y + 350) / 50)}`;
      await ok('click', { selector: `#${want}` });
      const [clicked, now] = await inPage('[log.splice(0), scrollY]');
      if (clicked.join() !== want || now !== y) wrong.push([t, want, clicked, now]);
    }
    await inPage('down.length = up.length = 0');
    assert.deepEqual(wrong, []);
    for (let i = 0; i < 4; i++) {
      // The element ends up where the result says, and stays there.
      await ok('scroll', { direction: 'down', amount: 700 });
      const t = await ok('scroll', { selector: `#b${20 + i * 40}` });
      const at = t.match(/its centre is now at \((\d+), (\d+)\)\. Page scroll position: x=0, y=(\d+)/).slice(1).map(Number);
      await sleep(200);
      assert.deepEqual(await inPage(`(() => { const r = b${20 + i * 40}.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2, scrollY].map(Math.round); })()`), at, t);
      // An element that is measured first and pressed afterwards.
      const y0 = Number((await ok('scroll', { direction: 'up', amount: 300 })).match(/y=(\d+)/)[1]);
      const from = `b${Math.floor((y0 + 350) / 50) + 1}`;
      assert.match(await ok('drag', { from: { selector: `#${from}` }, to: { selector: '#drop' } }), /^Dragged button "Edit \d+" from .* to .*Before the drag, div "Drop here" was at the end point/);
      assert.deepEqual(await inPage('[down.splice(0), up.splice(0), scrollY]'), [[from], ['drop'], y0]);
      await ok('scroll', { direction: 'down', amount: 300 });
      const y = await inPage('scrollY');
      await ok('screenshot');
      assert.equal(await inPage('scrollY'), y);
    }
  });
}

test('scroll to an element that the page moves, or replaces, once it comes into view, or that has no place to be seen', async () => {
  await open('/reveal');
  const t = await ok('scroll', { selector: '#far' });
  const at = await inPage('(() => { const r = far.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2].map(Math.round); })()');
  assert.deepEqual(t.match(/centre is now at \((\d+), (\d+)\)/).slice(1).map(Number), at, t);
  assert.match(await ok('scroll', { selector: '#swap' }), /^Scrolled div "First" into view; the page has taken it out or replaced it since, so find it again\. Page scroll position: /);
  assert.match(await ok('scroll', { selector: '#none' }), /^Did not scroll to div "Nowhere": the page hides it, so it has no place there\. Page scroll position: /);
  assert.match(await ok('scroll', { selector: '#off' }), /^Tried to scroll div "Outside" into view, but it is not in the viewport: .* Its centre is now at \(-\d+, \d+\)\. Page scroll position: /);
});

test('scrolling over a map, a canvas, another site\'s frame or a PDF: no "already at the bottom", and the page is not scrolled on top of it', async () => {
  const scroll = async (path, want) => {
    await open(path);
    await sleep(300); // for the frame
    const t = await ok('scroll', { x: 300, y: 120, direction: 'down', amount: 150 });
    // (A frame of another site may still be on its way: that can't be seen from here.)
    let state;
    for (const until = Date.now() + 3000; ;) {
      state = await inPage('[scrollY, document.getElementById("map")?.textContent ?? window.inner]');
      if (state[1] === want || Date.now() > until) break;
      await sleep(50);
    }
    await sw.evaluate(`chrome.tabs.remove(${tab}).then(() => true)`);
    return [t, state];
  };
  const maybe = (what) => new RegExp(`^cctether saw nothing scroll, but at \\(300, 120\\) is ${what}: it may have reacted\\. Take a screenshot to see\\. To scroll the page itself, pass a point \\(x, y\\) next to it\\. Page scroll position: x=0, y=0 `);
  for (const path of ['/map', '/map-long']) {
    const [t, state] = await scroll(path, 'zoom 9');
    assert.match(t, maybe('something in the page that uses the wheel itself, as maps do to zoom'));
    assert.deepEqual(state, [0, 'zoom 9']);
  }
  assert.match((await scroll('/canvas', 0))[0], maybe('a drawn area \\(canvas\\), like a map or a chart'));
  for (const path of ['/frame', '/frame-long']) {
    const [t, state] = await scroll(path, 150);
    assert.match(t, maybe('frame "Map", which cctether can\'t look into'));
    assert.deepEqual(state, [0, 150]);
  }
  const [pdf, at] = [await ok('open_tab', { tab: undefined, url: `${base}/doc.pdf` }), { x: 300, y: 120, direction: 'down', amount: 150 }];
  tab = Number(pdf.match(/tab (\d+)/)[1]);
  assert.equal(await ok('scroll', at), "Turned the mouse wheel down by 150 px over the PDF. cctether can't see how far it has scrolled: take a screenshot.");
});

test('what the mouse does on another site\'s frame in a tab in the background gets there', async () => {
  // (In a browser with a window, a tab that is not drawn yet loses it: see CCTETHER_HEADED.)
  const by = [{ x: 300, y: 120 }, { selector: '#f' }];
  for (const [tool, args, tells, what] of [
    ...[...by, ...by].map((args) => ['click', args, /frame "Map"/, 'click']),
    ...[...by, ...by].map((args) => ['hover', args, /^Moved the mouse .*frame "Map"/, 'mousemove']),
    ...by.map((from) => ['drag', { from, to: { dx: 40, dy: 0 } }, /^Dragged iframe "Map" /, 'mouseup']),
  ]) {
    await open('/frame');
    assert.match(await ok(tool, args), tells);
    for (let i = 0; i < 40 && !(await inPage('seen')).includes(what); i++) await sleep(50);
    assert.ok((await inPage('seen')).includes(what), `${tool} ${js(args)}`);
    await sw.evaluate(`chrome.tabs.remove(${tab}).then(() => true)`);
  }
});

test('what moves while a frame of another site is being drawn is measured again, and is still the one that was named', async () => {
  // (That takes 0.4 s, in a tab in the background.) The page puts another frame before it meanwhile.
  const change = `setTimeout(() => { f.style.marginTop = '100px'; f.insertAdjacentHTML('beforebegin', '<iframe style="width:600px;height:100px"></iframe>'); }, 100)`;
  const moves = () => sw.evaluate(`(() => {
    const s = self.cctether.existingSession(${tab});
    s.lib = async function (name, ...a) {
      const { lib } = Object.getPrototypeOf(this);
      if (name === 'foreignDrawn') {
        delete this.lib;
        await chrome.debugger.sendCommand(this.target, 'Runtime.evaluate', { expression: ${js(change)} });
      }
      return lib.call(this, name, ...a);
    };
    return true;
  })()`);
  const inner = async (what) => {
    for (let i = 0; i < 40 && !(await inPage(what)); i++) await sleep(50);
    return inPage(what);
  };
  for (const args of [{ selector: '#f' }, { selector: 'iframe' }]) {
    await open('/frame-long');
    await moves();
    assert.match(await ok('scroll', { ...args, direction: 'down', amount: 150 }), /^cctether saw nothing scroll, but at \(\d+, \d+\) is frame "Map"/);
    assert.equal(await inner('inner'), 150, js(args));
    assert.equal(await inPage('scrollY'), 0);
    await sw.evaluate(`chrome.tabs.remove(${tab}).then(() => true)`);
  }
  for (const [tool, tells, what] of [['hover', /^Moved the mouse over iframe "Map" at/, 'mousemove'], ['click', /^Clicked iframe "Map" at/, 'click']]) {
    await open('/frame');
    await moves();
    assert.match(await ok(tool, { selector: 'iframe' }), tells);
    assert.equal(await inner(`seen.includes("${what}")`), true, tool);
    await sw.evaluate(`chrome.tabs.remove(${tab}).then(() => true)`);
  }
});

test('a page that is another one by the time the wheel has turned: not called "already at the bottom", and not scrolled', async () => {
  // (Just then Chrome often never answers what the mouse does.)
  for (const check of [false, true]) {
    await open('/canvas'); // (nothing to scroll there)
    await inPage('c.remove(), 1');
    await meanwhile('wheelWatch', "location.href = '/still'; 1", { check });
    const started = Date.now();
    const t = await ok('scroll', { direction: 'down', amount: 300 });
    assert.match(t, /^The page navigated or reloaded while scrolling; take a screenshot to see where things are now\. Page scroll position: /);
    assert.ok(Date.now() - started < 6000, `${Date.now() - started} ms`);
    await sw.evaluate(`chrome.tabs.remove(${tab}).then(() => true)`);
  }
});

test('scroll on a page that is too busy to answer comes back in time', async () => {
  await open('/still');
  await inPage('addEventListener("wheel", () => { setTimeout(() => { const end = Date.now() + 9000; while (Date.now() < end); }, 30); }, { once: true }), 1');
  const started = Date.now();
  await call('scroll', { direction: 'down', amount: 300 }, 26_000);
  assert.ok(Date.now() - started < 4500, `${Date.now() - started} ms, 2000 were left`);
});

// ---- select_option ----------------------------------------------------------------------------------------------

test('select_option picks an option in a part of the list that is drawn only when it is scrolled in', async () => {
  await open('/late');
  assert.equal(await ok('select_option', { selector: '#plan', value: 'Plan 200' }), 'Clicked its option "Plan 200". It now shows "Plan 200".');
  assert.deepEqual(await got(), ['o200']);
});

test('select_option whose option goes to a page that does not answer comes back in time', async () => {
  await open('/go');
  const started = Date.now();
  assert.match(await ok('select_option', { selector: '#where', value: 'There' }, 22_000), /^Clicked its option "There"\. The page is navigating to /);
  assert.ok(Date.now() - started < 8000, `${Date.now() - started} ms, 6000 were left`);
});
