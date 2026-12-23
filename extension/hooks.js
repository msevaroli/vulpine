'use strict';
// Vulpine - page hooks for Claude's own tabs.
// Registered by background.js as a document_start content script for all
// frames while Claude has tabs open, so it runs before the page's own scripts.
// It starts passive (dialogs go to Firefox as usual, console calls are only
// buffered), asks background.js whether this tab is one of Claude's, and then
// either switches on or removes itself and drops what it buffered: the user's
// own tabs keep their own alert/confirm/prompt and console. background.js also
// injects it on a tool call if it is missing. Lives in the content-script
// sandbox like content.js, which reads it as window.__fcbHooks.
//
// * Dialogs: alert/confirm/prompt are answered at once by a policy instead of
//   opening a modal dialog. A real modal would block the page (and every tool
//   call into it) until someone closes it. Default: alert closed, confirm and
//   prompt dismissed. A click/key with dialog: "accept" | "dismiss" | "<text>"
//   sets the answer for dialogs that action opens. Each dialog is recorded
//   and reported with the next tool reply.
// * Console: console.log/info/warn/error/debug, uncaught errors and unhandled
//   promise rejections go into a ring buffer, read by the read_console tool.

(() => {
  if (window.__fcbHooks) return;
  const MAX_ENTRIES = 300;
  const MAX_TEXT = 1000;
  const H = {
    active: false,    // true once background.js confirmed this is Claude's tab
    dialogs: [],      // { type, message, answer, reported }
    once: null,       // answer for dialogs during the current action
    entries: [],      // { t, level, text }
    dropped: 0,
    errors: 0,        // error-level entries ever recorded in this document
    lastError: '',
  };
  window.__fcbHooks = H;
  let P;
  try { P = window.wrappedJSObject; } catch (e) { return; }
  if (!P) return;

  const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

  // ------------------------------------------------------------ dialogs
  function answer(type, message, def) {
    const want = H.once;
    let result, said;
    if (type === 'alert') {
      result = undefined;
      said = 'closed';
    } else if (want === 'accept' || (type === 'prompt' && want != null && want !== 'dismiss')) {
      if (type === 'confirm') { result = true; said = 'accepted'; }
      else {
        result = want === 'accept' ? String(def == null ? '' : def) : String(want);
        said = `answered ${JSON.stringify(result)}`;
      }
    } else {
      result = type === 'confirm' ? false : null;
      said = 'dismissed';
    }
    H.dialogs.push({ type, message: cut(String(message == null ? '' : message), 300), answer: said, reported: false });
    if (H.dialogs.length > 20) H.dialogs.shift();
    return result;
  }

  // Originals, to call while passive and to put back when this isn't Claude's tab.
  const saved = [];
  function hook(obj, name, make) {
    try {
      const orig = obj[name];
      if (typeof orig !== 'function') return;
      exportFunction(make(orig), obj, { defineAs: name });
      saved.push([obj, name, orig]);
    } catch (e) { /* locked down */ }
  }

  for (const type of ['alert', 'confirm', 'prompt']) {
    hook(P, type, orig => function (message, def) {
      if (!H.active) return orig.call(P, message, def);
      return answer(type, message, def);
    });
  }

  // ------------------------------------------------------------ console
  function fmtOne(a) {
    try {
      if (typeof a === 'string') return a;
      if (a === null || a === undefined || (typeof a !== 'object' && typeof a !== 'function')) return String(a);
      if (typeof a === 'function') return `function ${a.name || ''}()`;
      const tag = Object.prototype.toString.call(a);
      if (tag === '[object Error]' || (typeof a.message === 'string' && typeof a.stack === 'string')) {
        return `${a.name || 'Error'}: ${a.message}`;
      }
      if (a.nodeType === 1) return `<${a.localName}${a.id ? '#' + a.id : ''}>`;
      const j = JSON.stringify(a);
      return j === undefined ? tag : cut(j, 400);
    } catch (e) {
      try { return String(a); } catch (e2) { return '[object]'; }
    }
  }

  // console.log("a %s b %d", x, y) style substitutions; %c (CSS) is dropped.
  function fmtArgs(args) {
    const list = [...args];
    let head = '';
    if (typeof list[0] === 'string' && /%[sdifoOc]/.test(list[0])) {
      const first = list.shift();
      head = first.replace(/%([sdifoOc%])/g, (m, k) => {
        if (k === '%') return '%';
        if (!list.length) return m;
        const v = list.shift();
        if (k === 'c') return '';
        if (k === 'd' || k === 'i') return String(parseInt(v, 10));
        if (k === 'f') return String(parseFloat(v));
        return fmtOne(v);
      });
    }
    return [head, ...list.map(fmtOne)].filter(s => s !== '').join(' ');
  }

  // Where page code called console.error/warn: the first stack line outside the add-on.
  function caller() {
    try {
      const lines = String(new Error().stack || '').split('\n');
      const l = lines.find(x => x && !/moz-extension:|^\s*$/.test(x));
      const m = l && /@(.+?):(\d+):\d+$/.exec(l);
      return m ? ` (${cut(m[1], 120)}:${m[2]})` : '';
    } catch (e) { return ''; }
  }

  function record(level, text) {
    const t = cut(String(text), MAX_TEXT);
    H.entries.push({ t: Date.now(), level, text: t });
    if (H.entries.length > MAX_ENTRIES) { H.entries.shift(); H.dropped++; }
    if (level === 'error') { H.errors++; H.lastError = cut(t, 200); }
  }

  let C = null;
  try { C = P.console; } catch (e) { /* no console */ }
  if (C) {
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      hook(C, level, orig => function (...args) {
        try { record(level, fmtArgs(args) + (level === 'error' || level === 'warn' ? caller() : '')); } catch (e) { /* never break the page */ }
        // Spread, not apply(C, args): the page may not read an array made here.
        return orig.call(C, ...args);
      });
    }
  }

  const onError = e => {
    try {
      if (!e || typeof e.message !== 'string') return; // resource load errors don't reach window
      const where = e.filename ? ` (${cut(String(e.filename), 120)}:${e.lineno})` : '';
      record('error', `Uncaught ${e.message}${where}`);
    } catch (err) { /* ignore */ }
  };
  const onRejection = e => {
    try {
      let r;
      try { r = e.reason; } catch (err) { r = e.wrappedJSObject && e.wrappedJSObject.reason; }
      record('error', `Unhandled promise rejection: ${fmtOne(r)}`);
    } catch (err) { /* ignore */ }
  };
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);

  // ------------------------------------------------------------ pointer capture
  // Canvas charts call setPointerCapture(e.pointerId) on pointerdown. Firefox
  // throws "Invalid pointer id" for the synthetic pointer content.js uses (it
  // never saw that pointer), the chart's handler stops, and the click does
  // nothing. For that id only, capture is recorded here instead; content.js
  // then sends the following pointermove/pointerup to the capturing element
  // and ends the capture on pointerup. Real pointers are left to Firefox.
  const SYNTH_POINTER = 1; // content.js SYNTH_POINTER
  H.captured = null;
  let EP = null;
  try { EP = P.Element.prototype; } catch (e) { /* no DOM */ }
  if (EP) {
    hook(EP, 'setPointerCapture', orig => function (id) {
      try {
        return orig.call(this, id);
      } catch (e) {
        if (!H.active || Number(id) !== SYNTH_POINTER) throw e;
        H.captured = this;
        return undefined;
      }
    });
    hook(EP, 'releasePointerCapture', orig => function (id) {
      try {
        return orig.call(this, id);
      } catch (e) {
        if (!H.active || Number(id) !== SYNTH_POINTER) throw e;
        if (H.captured === this) H.captured = null;
        return undefined;
      }
    });
    hook(EP, 'hasPointerCapture', orig => function (id) {
      if (H.active && Number(id) === SYNTH_POINTER && H.captured) return H.captured === this;
      return orig.call(this, id);
    });
  }

  // ------------------------------------------------------------ focus moves made by the page
  // Claude's window is usually not the active one, and Firefox then fires no
  // focus/blur events at all. content.js emulates them for focus moves the
  // bridge makes; this covers the page's own el.focus()/el.blur() (VS Code
  // opens its palette and focuses the input itself, and its focus tracker,
  // which decides what Enter and the arrows do, never saw it move).
  const deepActive = () => {
    let a = document.activeElement;
    for (let g = 0; a && g < 20; g++) {
      const sr = a.openOrClosedShadowRoot || a.shadowRoot;
      if (sr && sr.activeElement) { a = sr.activeElement; continue; }
      break;
    }
    return a;
  };
  const isReal = x => x && x !== document.body && x !== document.documentElement;
  function withFocusEvents(run) {
    if (!H.active || document.hasFocus()) return run();
    const prev = deepActive();
    const seen = { blur: false, focus: false };
    const onBlur = () => { seen.blur = true; };
    const onFocus = () => { seen.focus = true; };
    window.addEventListener('blur', onBlur, true);
    window.addEventListener('focus', onFocus, true);
    let r;
    try {
      r = run();
    } finally {
      window.removeEventListener('blur', onBlur, true);
      window.removeEventListener('focus', onFocus, true);
    }
    const next = deepActive();
    if (next === prev) return r;
    try {
      if (isReal(prev) && !seen.blur) {
        prev.dispatchEvent(new FocusEvent('blur', { relatedTarget: isReal(next) ? next : null }));
        prev.dispatchEvent(new FocusEvent('focusout', { bubbles: true, composed: true, relatedTarget: isReal(next) ? next : null }));
      }
      if (isReal(next) && !seen.focus) {
        next.dispatchEvent(new FocusEvent('focus', { relatedTarget: isReal(prev) ? prev : null }));
        next.dispatchEvent(new FocusEvent('focusin', { bubbles: true, composed: true, relatedTarget: isReal(prev) ? prev : null }));
      }
    } catch (e) { /* never break the page */ }
    return r;
  }
  let HE = null;
  try { HE = P.HTMLElement.prototype; } catch (e) { /* no DOM */ }
  if (HE) {
    hook(HE, 'focus', orig => function (opts) { return withFocusEvents(() => orig.call(this, opts)); });
    hook(HE, 'blur', orig => function () { return withFocusEvents(() => orig.call(this)); });
  }

  // ------------------------------------------------------------ downloads the page starts
  // An "Export" button usually builds a Blob, makes an <a download href=blob:…>
  // and clicks it. Firefox would hand that to its download manager, which in
  // a profile set to "always ask where to save" opens a native Save-As dialog
  // on the user's desktop (and in any profile opens the downloads panel in
  // the user's window). In Claude's tabs the file is taken here instead: read
  // in the page and saved by the bridge, like the download tool (Mark of the
  // Web, programs refused). The next action's reply says where it went.
  H.files = [];           // { name, href, dataUrl?, error? }
  const blobs = new Map(); // blob: URL -> its Blob (pages often revoke the URL right after the click)
  let U = null;
  try { U = P.URL; } catch (e) { /* none */ }
  if (U) {
    // URL is a constructor: exportFunction's defineAs does not take there
    // (it left the page with no createObjectURL), so the wrapper is assigned
    // through the page's own (waived) view of URL.
    try {
      const orig = U.createObjectURL;
      if (typeof orig === 'function') {
        U.createObjectURL = exportFunction(function (obj) {
          const u = orig.call(U, obj);
          if (H.active) {
            try {
              blobs.set(String(u), obj);
              if (blobs.size > 30) blobs.delete(blobs.keys().next().value);
            } catch (e) { /* ignore */ }
          }
          return u;
        }, P);
        if (typeof U.createObjectURL === 'function') saved.push([U, 'createObjectURL', orig]);
        else U.createObjectURL = orig; // never leave the page without it
      }
    } catch (e) { /* locked down */ }
  }
  const readBlob = b => new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result));
    fr.onerror = () => reject(new Error('could not read the file the page made'));
    fr.readAsDataURL(b);
  });
  // Takes the download a link would start; false when it is not one.
  function takeDownload(a) {
    let href = '';
    try { href = String(a.href || ''); } catch (e) { return false; }
    if (!href || !a.hasAttribute('download')) return false;
    const entry = { name: String(a.getAttribute('download') || ''), href };
    H.files.push(entry);
    if (H.files.length > 10) H.files.shift();
    // A file made after the action's reply (built from a slow fetch): the
    // next command on this tab saves it, whatever that command is.
    // From a frame too: background.js keeps a frame's file only when Claude
    // acted in that frame, or it is of the page's own site (noteFrameFile).
    try { browser.runtime.sendMessage({ type: 'fcb-file', origin: String(window.origin || '') }).catch(() => {}); } catch (e) { /* ignore */ }
    if (/^(blob|data):/i.test(href)) {
      entry.pending = (async () => {
        try {
          const b = blobs.get(href);
          if (b) entry.dataUrl = await readBlob(b);
          else if (/^data:/i.test(href)) entry.dataUrl = href;
          else {
            const r = await P.fetch(href);
            entry.dataUrl = await readBlob(await r.blob());
          }
        } catch (e) { entry.error = String(e && e.message || e); }
      })();
    }
    // http(s) links: background.js fetches them (the add-on's cookies and host permission).
    return true;
  }
  let AP = null;
  try { AP = P.HTMLAnchorElement.prototype; } catch (e) { /* none */ }
  if (AP) {
    // a.click() from page code (the anchor is often not even in the document).
    hook(AP, 'click', orig => function () {
      if (H.active && takeDownload(this)) return undefined;
      return orig.call(this);
    });
  }
  // Clicks that reach a download link in the document (the bridge's own, or the page's).
  window.addEventListener('click', e => {
    if (!H.active || e.defaultPrevented) return;
    let a = null;
    try { a = e.target && e.target.closest && e.target.closest('a[download]'); } catch (err) { /* ignore */ }
    if (a && takeDownload(a)) e.preventDefault();
  });
  // Files taken so far, once their bytes are read (waits up to 3 s).
  H.drainFiles = async () => {
    const list = H.files;
    H.files = [];
    await Promise.race([Promise.all(list.map(f => f.pending).filter(Boolean)), new Promise(r => setTimeout(r, 3000))]);
    return list.map(f => ({ name: f.name, href: /^(blob|data):/i.test(f.href) ? '' : f.href, dataUrl: f.dataUrl || '', error: f.error || (f.pending && !f.dataUrl && !f.error ? 'still being read' : '') }));
  };

  // ------------------------------------------------------------ blocked media
  // A synthetic click is not a user gesture, so Firefox refuses play() with
  // sound (NotAllowedError) and the page just stays paused. Recorded here so
  // the action's reply says so (as a console error, which the reply lists).
  let ME = null;
  try { ME = P.HTMLMediaElement.prototype; } catch (e) { /* no media */ }
  if (ME) {
    hook(ME, 'play', orig => function () {
      const p = orig.call(this);
      if (H.active && p && typeof p.then === 'function') {
        const el = this;
        try {
          p.then(null, exportFunction(err => {
            try {
              if (!err || err.name !== 'NotAllowedError') return;
              const what = `<${el.localName}${el.muted ? ' muted' : ''}>`;
              record('error', `Media playback blocked (NotAllowedError) for ${what}: Firefox needs a real user gesture to play sound`);
            } catch (e) { /* ignore */ }
          }, P));
        } catch (e) { /* ignore */ }
      }
      return p;
    });
  }

  // ------------------------------------------------------------ writes in flight
  // The page's own non-GET fetch/XHR calls still running (a Send, a Save), so
  // navigate and tabs_close can wait instead of cutting them off. The tab's
  // network log alone missed them: in a tab opened a moment before, a request
  // reaches the add-on's listener up to ~300 ms late (0.1.44 live check). The
  // page sees the same functions behave the same; keepalive fetches and
  // beacons survive a load, so they are not counted.
  H.writes = 0;
  const isWrite = m => !!m && !/^(GET|HEAD|OPTIONS)$/i.test(String(m));
  const writeDone = exportFunction(() => { H.writes = Math.max(0, H.writes - 1); }, P);
  hook(P, 'fetch', orig => function (input, init) {
    const p = arguments.length > 1 ? orig.call(P, input, init) : orig.call(P, input);
    if (!H.active) return p;
    try {
      const m = (init && init.method) || (input && typeof input === 'object' && input.method) || 'GET';
      const keep = !!((init && init.keepalive) || (input && typeof input === 'object' && input.keepalive));
      if (isWrite(m) && !keep && p && typeof p.then === 'function') { H.writes++; p.then(writeDone, writeDone); }
    } catch (e) { /* an odd argument: not counted */ }
    return p;
  });
  let XP = null;
  try { XP = P.XMLHttpRequest.prototype; } catch (e) { /* no XHR */ }
  if (XP) {
    const methodOf = new WeakMap();
    hook(XP, 'open', orig => function (method, url, async, user, password) {
      try { methodOf.set(this, String(method)); } catch (e) { /* ignore */ }
      return arguments.length > 2 ? orig.call(this, method, url, async, user, password) : orig.call(this, method, url);
    });
    hook(XP, 'send', orig => function (body) {
      let counted = false;
      if (H.active && isWrite(methodOf.get(this))) {
        try { this.addEventListener('loadend', writeDone, { once: true }); H.writes++; counted = true; } catch (e) { /* ignore */ }
      }
      try {
        return arguments.length ? orig.call(this, body) : orig.call(this);
      } catch (e) {
        if (counted) H.writes = Math.max(0, H.writes - 1);
        throw e;
      }
    });
  }

  // ------------------------------------------------------------ rendering
  // When the DOM last changed, from the first parsed node on: after a load,
  // background.js waits for a single-page app that is still drawing its view.
  H.lastMutation = performance.now();
  let mo = null;
  try {
    mo = new MutationObserver(() => { H.lastMutation = performance.now(); });
    mo.observe(document, { childList: true, subtree: true, characterData: true });
  } catch (e) { /* no DOM yet */ }

  // Not Claude's tab: put everything back and forget what was buffered.
  function remove() {
    if (mo) { mo.disconnect(); mo = null; }
    for (const [obj, name, orig] of saved) {
      try { obj[name] = orig; } catch (e) { /* page replaced it */ }
    }
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
    H.entries = [];
    H.dialogs = [];
    if (window.__fcbHooks === H) delete window.__fcbHooks;
  }

  H.activate = () => { H.active = true; return true; };
  browser.runtime.sendMessage({ type: 'fcb-hooks' }).then(
    r => { if (r && r.claude) H.activate(); else if (!H.active) remove(); },
    () => { if (!H.active) remove(); });

  // ------------------------------------------------------------ for content.js / background.js
  // Dialogs not yet reported, marked as reported.
  H.drainDialogs = () => {
    const out = H.dialogs.filter(d => !d.reported).map(d => ({ type: d.type, message: d.message, answer: d.answer }));
    for (const d of H.dialogs) d.reported = true;
    return out;
  };

  // read_console: entries of this frame, filtered.
  H.read = ({ pattern, only_errors, limit, clear } = {}) => {
    let re = null;
    if (pattern) re = new RegExp(String(pattern), 'i');
    const n = Math.max(1, Math.min(Number(limit) || 50, MAX_ENTRIES));
    let list = H.entries;
    if (only_errors === true || only_errors === 'true') list = list.filter(x => x.level === 'error');
    if (re) list = list.filter(x => re.test(x.text));
    const out = { url: location.href, total: H.entries.length, dropped: H.dropped, matched: list.length, entries: list.slice(-n) };
    if (clear === true || clear === 'true') { H.entries = []; H.dropped = 0; }
    return out;
  };
})();
