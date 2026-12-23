'use strict';
// Vulpine - page-side helpers.
// Injected on demand by background.js into the top frame of a tab, and into
// cross-origin child frames when a tool reaches them. Lives in the extension's
// content-script sandbox, so the page cannot see or call it.
//
// Same-origin frames are walked from their parent's script. A cross-origin
// frame is opaque to its parent, so the parent only marks where it sits (a
// "\u0000<frameId>" line in outlines, or a { __forward } answer for coordinate
// and focus based actions) and background.js asks that frame's own script.

(() => {
  if (window.__fcb) return;

  // This frame's short number for refs (0 = top frame), sent by background.js
  // with every call. Refs made in a child frame carry it: ref_f<number>_<n>.
  let FRAME_ID = 0;

  // ------------------------------------------------------------ refs
  const refMap = new Map();          // 'ref_N' -> WeakRef(element)
  const elRefs = new WeakMap();      // element -> 'ref_N'
  let nextRef = 1;

  function refFor(el) {
    let r = elRefs.get(el);
    if (!r) {
      r = 'ref_' + (FRAME_ID ? 'f' + FRAME_ID + '_' : '') + nextRef++;
      elRefs.set(el, r);
    }
    refMap.set(r, new WeakRef(el));
    return r;
  }

  function byRef(ref) {
    const w = refMap.get(String(ref));
    const el = w && w.deref();
    if (!el || !el.isConnected) {
      throw new Error(`Element ${ref} is gone (the page changed or reloaded). Call read_page or find again.`);
    }
    return el;
  }

  // ------------------------------------------------------------ roles & names
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'textbox', 'searchbox', 'combobox', 'listbox',
    'option', 'slider', 'spinbutton', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'treeitem',
  ]);
  const LEAF_ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'textbox', 'searchbox', 'combobox', 'slider',
    'spinbutton', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option',
    'heading', 'img', 'progressbar', 'meter',
  ]);
  const NAME_FROM_CONTENT = new Set([
    'button', 'link', 'heading', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'checkbox', 'radio', 'switch', 'treeitem', 'legend', 'generic', 'summary',
  ]);
  const INPUT_ROLES = {
    button: 'button', submit: 'button', reset: 'button', image: 'button', file: 'button',
    checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox',
  };
  const TAG_ROLES = {
    BUTTON: 'button', TEXTAREA: 'textbox', OPTION: 'option', IMG: 'img',
    H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading',
    NAV: 'navigation', MAIN: 'main', HEADER: 'banner', FOOTER: 'contentinfo', ASIDE: 'complementary',
    FORM: 'form', DIALOG: 'dialog', UL: 'list', OL: 'list', LI: 'listitem', TABLE: 'table',
    TR: 'row', TH: 'columnheader', TD: 'cell', ARTICLE: 'article', SUMMARY: 'button',
    DETAILS: 'group', FIELDSET: 'group', LEGEND: 'legend', IFRAME: 'iframe', FRAME: 'iframe', VIDEO: 'video',
    AUDIO: 'audio', PROGRESS: 'progressbar', METER: 'meter',
  };
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'BASE', 'TITLE']);
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const BLOCKY = 'a[href],button,input,select,textarea,[role],[tabindex],[contenteditable],[onclick],img,svg,h1,h2,h3,h4,h5,h6,ul,ol,table,iframe,video,label,summary,details,form';

  const clean = (s, n = 100) => {
    s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  };
  const q = s => '"' + String(s).replace(/"/g, '\\"') + '"';
  // Text search that treats a no-break space (and runs of spaces or line
  // breaks) as one space: "US$ 10.000,00" on the page has U+00A0 in it.
  // needle: lowercase, from normNeedle. The plain includes() is the fast path.
  const normNeedle = n => String(n || '').toLowerCase().replace(/\s+/g, ' ');
  function hasText(data, needle) {
    const d = String(data || '').toLowerCase();
    if (d.includes(needle)) return true;
    // Only text with a no-break space, a line break, a tab or a double space
    // can match once collapsed.
    return /[\u00a0\n\r\t]| {2}/.test(d) && d.replace(/\s+/g, ' ').includes(needle);
  }

  function isEditableRoot(el) {
    const ce = el.getAttribute && el.getAttribute('contenteditable');
    return ce === '' || ce === 'true' || ce === 'plaintext-only';
  }

  function roleOf(el) {
    const explicit = el.getAttribute('role');
    if (explicit && explicit.trim()) {
      const r = explicit.trim().split(/\s+/)[0];
      if (r !== 'presentation' && r !== 'none') return r;
    }
    const tag = el.tagName;
    if (tag === 'A') return el.hasAttribute('href') ? 'link' : null;
    if (tag === 'INPUT') return el.type === 'hidden' ? null : (INPUT_ROLES[el.type] || 'textbox');
    if (tag === 'SELECT') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (tag === 'SECTION') return (el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby')) ? 'region' : null;
    if (TAG_ROLES[tag]) return TAG_ROLES[tag];
    if (isEditableRoot(el)) return 'textbox';
    return null;
  }

  function isVisible(el) {
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (el.checkVisibility) {
      if (el.checkVisibility({ visibilityProperty: true })) return true;
      try { return getComputedStyle(el).display === 'contents' && contentsVisible(el); } catch (e) { return false; }
    }
    return el.getClientRects().length > 0;
  }

  // A display:contents element has no box of its own: it is visible when
  // something inside it is rendered (Reddit's hidden tooltips are
  // display:contents around hidden content, and were listed as text).
  // What renders inside it is kids(el), not el.childNodes: a <slot> renders its
  // assigned nodes (its childNodes are only fallback content), and a shadow
  // host renders its shadow root. (0.1.13 read childNodes, so Reddit's
  // devvit-wrapper > slot, holding the whole page, counted as invisible.)
  function contentsVisible(el, depth = 0) {
    let n = 0;
    for (const c of kids(el)) {
      if (++n > 50) return true;
      if (c.nodeType === 3) {
        if (!c.data.trim()) continue;
        try {
          const r = document.createRange();
          r.selectNodeContents(c);
          if (r.getClientRects().length) return true;
        } catch (e) { /* ignore */ }
      } else if (c.nodeType === 1) {
        if (c.checkVisibility && c.checkVisibility({ visibilityProperty: true })) return true;
        // Nested slots and display:contents wrappers (web components nest them deeply).
        if (depth < 8 && c.tagName !== 'SCRIPT' && c.tagName !== 'STYLE') {
          try { if ((c.tagName === 'SLOT' || getComputedStyle(c).display === 'contents') && contentsVisible(c, depth + 1)) return true; } catch (e) { /* ignore */ }
        }
      }
    }
    return false;
  }

  function isInteractive(el, role) {
    if (INTERACTIVE_ROLES.has(role)) return true;
    const tag = el.tagName;
    if (tag === 'INPUT') return el.type !== 'hidden';
    if (tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'SUMMARY') return true;
    if (tag === 'A' && el.hasAttribute('href')) return true;
    if (isEditableRoot(el)) return true;
    const ti = el.getAttribute('tabindex');
    if (ti !== null && Number(ti) >= 0) return true;
    if (el.hasAttribute('onclick')) return true;
    if (el.getAttribute('draggable') === 'true') return true; // a drag source (drag tool)
    try {
      if (getComputedStyle(el).cursor === 'pointer') {
        const p = el.parentElement;
        if (!p || getComputedStyle(p).cursor !== 'pointer') return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  // The rendered text. No textContent fallback for HTML elements: when
  // innerText is empty, textContent only adds what is not shown, such as
  // inline <script> source (Reddit's faceplate-loader, CNN's image links)
  // and hidden tooltips. A detached or unrendered element's innerText is
  // its textContent anyway (so names of removed elements still work).
  function textOf(el) {
    const it = el.innerText;
    if (typeof it === 'string') return it.trim();
    return (el.textContent || '').trim(); // SVG and other non-HTML elements
  }

  function nameOf(el, role) {
    const al = el.getAttribute('aria-label');
    if (al && al.trim()) return al;
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = lb.split(/\s+/).map(id => {
        const n = el.ownerDocument.getElementById(id);
        return n ? n.textContent : '';
      }).join(' ').trim();
      if (t) return t;
    }
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      if (['submit', 'button', 'reset'].includes(el.type)) return el.value || el.type;
      if (el.type === 'image') return el.alt || 'image';
      const labels = el.labels ? [...el.labels].map(l => l.innerText).join(' ').trim() : '';
      return labels || el.getAttribute('placeholder') || el.getAttribute('title') || siblingLabel(el) || el.getAttribute('name') || '';
    }
    if (tag === 'IMG') return el.getAttribute('alt') || el.getAttribute('title') || '';
    if (NAME_FROM_CONTENT.has(role)) {
      const t = textOf(el);
      if (t) return t;
      const img = el.querySelector('img[alt]');
      if (img && img.alt) return img.alt;
      const st = el.querySelector('svg title');
      if (st) return st.textContent;
      const w = wrapperName(el);
      if (w) return w;
      // Name from content includes descendants' labels (VS Code's activity
      // bar: li[role=tab] > a[aria-label="Explorer (Ctrl+Shift+E)"]).
      if (role !== 'generic' && role !== 'legend') {
        const d = el.querySelector('[aria-label]:not([aria-label=""]), img[alt]:not([alt=""])');
        if (d) return d.getAttribute('aria-label') || d.getAttribute('alt');
      }
    }
    if (FIELD_ROLES.has(role)) {
      const s = siblingLabel(el);
      if (s) return s;
    }
    if (role === 'textbox' && isEditableRoot(el)) return el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || el.getAttribute('title') || '';
    const title = el.getAttribute('title');
    if (title) return title;
    if (ICON_ROLES.has(role)) return tooltipOrIcon(el);
    // A clickable element with no role and no text, only an icon: fxreplay's
    // session play button (a cursor:pointer div around <fxr-icon
    // icon="play-circle-fill">) was in neither the outline nor find (0.1.35
    // and 0.1.39 live checks). Not for wrappers with text: a card's first
    // chevron is not its name.
    if (role === 'generic' && !textOf(el)) return tooltipOrIcon(el);
    return '';
  }

  // Icon-only buttons with no name: fxreplay's session rows (analytics, edit,
  // copy, delete) were four bare "button" lines, though each has a tooltip
  // attribute or an icon element that says what it does (0.1.35 live check).
  const ICON_ROLES = new Set(['button', 'link', 'menuitem', 'tab']);
  const TIP_ATTRS = ['data-tooltip', 'data-tip', 'data-pc-tooltip', 'ptooltip', 'data-original-title', 'data-bs-title', 'data-title', 'mattooltip'];
  function tooltipOrIcon(el) {
    for (const a of TIP_ATTRS) {
      const v = el.getAttribute(a);
      if (v && v.trim()) return v.trim();
    }
    const ic = el.querySelector('[icon], [data-icon], i[class], span[class*="icon"], svg[class]');
    if (!ic) return '';
    let n = ic.getAttribute('icon') || ic.getAttribute('data-icon') || '';
    if (!n) {
      // pi pi-trash, fa-solid fa-trash, bi-trash, ri-delete-bin-line, mdi-delete, icon-trash
      const m = /(?:^|\s)(?:pi|fa|fas|far|bi|ri|mdi|icon|lucide|tabler|ti)-([a-z][a-z0-9-]*)/.exec(String(ic.getAttribute('class') || ''));
      if (m && !/^(solid|regular|light|brands|duotone|fw|lg|sm|xs|spin|\dx)$/.test(m[1])) n = m[1];
    }
    return n ? `${n.replace(/[-_]+/g, ' ').trim()} (icon)` : '';
  }

  // A form control labelled by text next to it in a wrapper that holds no
  // other control: <fxr-switch><button role=switch></button><span>Stop
  // loss</span></fxr-switch>. Up to two levels up; short texts only.
  const FIELD_ROLES = new Set(['switch', 'checkbox', 'radio', 'textbox', 'searchbox', 'combobox', 'spinbutton', 'slider']);
  function siblingLabel(el) {
    let p = el;
    for (let i = 0; i < 2; i++) {
      p = p.parentElement;
      if (!p || p === document.body) return '';
      if (p.querySelectorAll(CONTROLS + ',[role=switch],[role=checkbox],[role=radio],[role=slider],[role=combobox],[role=spinbutton]').length > 1) return '';
      const own = textOf(el);
      let t = textOf(p);
      if (own) t = t.replace(own, '');
      t = clean(t, 200);
      if (t) return t.length <= 80 ? t : '';
    }
    return '';
  }

  // Component libraries put the label on a wrapper element and render an
  // unnamed control inside it (PrimeNG <p-button aria-label="Previous Hour">
  // around an icon-only <button>). The wrapper's label names the control when
  // the control is the wrapper's only one, up to two levels up.
  const CONTROLS = 'button,a[href],input,select,textarea,[role=button],[role=link]';
  function wrapperName(el) {
    let p = el;
    for (let i = 0; i < 2; i++) {
      p = p.parentElement || (p.getRootNode && p.getRootNode().host) || null;
      if (!p || p === document.body) return '';
      if (!p.tagName.includes('-')) continue;
      const n = (p.getAttribute('aria-label') || p.getAttribute('title') || '').trim();
      if (!n) continue;
      const root = el.getRootNode();
      const count = p.querySelectorAll(CONTROLS).length + (root.host === p ? root.querySelectorAll(CONTROLS).length : 0);
      return count === 1 ? n : '';
    }
    return '';
  }

  // rawName: nameOf(el, role) when the caller already has it (it reads innerText,
  // which is the costly part of an outline).
  function describe(el, role, rawName) {
    const tag = el.tagName;
    let s = role;
    const nameLimit = role === 'generic' ? 60 : 100;
    const name = clean(rawName === undefined ? nameOf(el, role) : rawName, nameLimit);
    if (name) s += ' ' + q(name);
    if (role === 'heading') {
      const m = /^H(\d)$/.exec(tag);
      const lvl = m ? m[1] : el.getAttribute('aria-level');
      if (lvl) s += ' level=' + lvl;
    }
    if (tag === 'A' && el.getAttribute('href')) s += ' href=' + clean(el.getAttribute('href'), 80);
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      if (tag === 'INPUT' && !['text', 'search', 'checkbox', 'radio', 'submit', 'button'].includes(el.type)) s += ' type=' + el.type;
      if (el.type === 'password') { if (el.value) s += ' value=(hidden)'; }
      else if (el.type === 'checkbox' || el.type === 'radio') s += el.checked ? ' checked' : ' unchecked';
      else if (el.value && !['submit', 'button', 'reset'].includes(el.type)) s += ' value=' + q(clean(el.value, 80));
      if (el.readOnly) s += ' readonly';
      if (el.required) s += ' required';
    }
    if (tag === 'SELECT') {
      const sel = [...el.selectedOptions].map(o => o.text).join(', ');
      if (sel) s += ' value=' + q(clean(sel, 60));
      const opts = [...el.options];
      s += ' options=[' + opts.slice(0, 15).map(o => clean(o.text, 30)).join(' | ') + (opts.length > 15 ? ` | …+${opts.length - 15}` : '') + ']';
    }
    if (role === 'textbox' && isEditableRoot(el)) {
      const t = clean(textOf(el), 80);
      if (t) s += ' value=' + q(t);
    }
    const ac = el.getAttribute('aria-checked');
    if (ac && tag !== 'INPUT') s += ac === 'true' ? ' checked' : ac === 'mixed' ? ' mixed' : ' unchecked';
    const ae = el.getAttribute('aria-expanded');
    if (ae) s += ae === 'true' ? ' expanded' : ' collapsed';
    if (el.getAttribute('aria-selected') === 'true') s += ' selected';
    if (el.getAttribute('aria-pressed') === 'true') s += ' pressed';
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') s += ' disabled';
    s += ` [${refFor(el)}]`;
    return s;
  }

  function kids(node) {
    if (node.nodeType === 1) {
      const sr = node.openOrClosedShadowRoot || node.shadowRoot;
      if (sr) return sr.childNodes;
      if (node.tagName === 'SLOT') {
        const a = node.assignedNodes({ flatten: true });
        if (a.length) return a;
      }
      if (isFrameEl(node)) {
        try {
          const d = node.contentDocument;
          if (d && d.body) return [d.body];
        } catch (e) { /* cross-origin */ }
        return [];
      }
    }
    return node.childNodes;
  }

  // ------------------------------------------------------------ frames
  const isFrameEl = el => el.tagName === 'IFRAME' || el.tagName === 'FRAME';
  // Cross-origin frames give their parent no contentDocument.
  function isCrossFrame(el) {
    if (!isFrameEl(el)) return false;
    try { return !el.contentDocument; } catch (e) { return true; }
  }

  const frameEls = new Map(); // frameId -> WeakRef(frame element)
  // The extension frame id of a frame element, or -1 (not loaded, or not scriptable).
  function frameIdOf(el) {
    try {
      const id = browser.runtime.getFrameId(el);
      if (id > 0) { frameEls.set(id, new WeakRef(el)); return id; }
    } catch (e) { /* no browsing context yet */ }
    return -1;
  }

  // Top-left corner of a frame's content box, in its owner document's viewport.
  function contentOrigin(fe) {
    const r = fe.getBoundingClientRect();
    let pl = 0, pt = 0;
    try {
      const cs = fe.ownerDocument.defaultView.getComputedStyle(fe);
      pl = parseFloat(cs.paddingLeft) || 0;
      pt = parseFloat(cs.paddingTop) || 0;
    } catch (e) { /* no style */ }
    return { x: r.left + fe.clientLeft + pl, y: r.top + fe.clientTop + pt };
  }

  // Where a cross-origin frame's viewport starts, in this script's viewport.
  function frameOrigin(fe) {
    const o = fe.ownerDocument === document ? { x: 0, y: 0 } : frameOffset(fe);
    const c = contentOrigin(fe);
    return { x: o.x + c.x, y: o.y + c.y };
  }

  // Every cross-origin frame element in this document, including those inside
  // shadow roots and same-origin frames, in document order.
  function crossFrames(root = document, out = []) {
    for (const el of root.querySelectorAll('*')) {
      if (isFrameEl(el)) {
        let d = null;
        try { d = el.contentDocument; } catch (e) { /* cross-origin */ }
        if (d) crossFrames(d, out); else out.push(el);
      }
      const sr = el.openOrClosedShadowRoot || el.shadowRoot;
      if (sr) crossFrames(sr, out);
    }
    return out;
  }

  // ------------------------------------------------------------ shadow roots
  // querySelectorAll, innerText and a TreeWalker all stop at a shadow root and
  // at a frame's document, so text and selector lookups missed whole pages
  // built inside one (Intercom's settings pages: wait_for ran out its 15 s on
  // text read_page listed). These look inside them too.
  // The shadow roots and same-origin frame documents under root, nested ones
  // included, in document order.
  function innerRoots(root = document, out = [], depth = 0) {
    let all;
    try { all = root.querySelectorAll('*'); } catch (e) { return out; }
    for (const el of all) {
      if (out.length >= 300) break;
      let sub = el.openOrClosedShadowRoot || el.shadowRoot;
      if (!sub && isFrameEl(el)) {
        try { sub = el.contentDocument; } catch (e) { /* cross-origin */ }
      }
      if (!sub) continue;
      out.push(sub);
      if (depth < 8) innerRoots(sub, out, depth + 1);
    }
    return out;
  }
  // querySelectorAll over the light DOM first, then inside innerRoots.
  function deepQueryAll(selector, limit = 2000) {
    const out = [...document.querySelectorAll(selector)].slice(0, limit); // throws on bad CSS
    for (const r of innerRoots()) {
      if (out.length >= limit) break;
      try { for (const el of r.querySelectorAll(selector)) { out.push(el); if (out.length >= limit) break; } } catch (e) { /* ignore */ }
    }
    return out;
  }
  // The visible text nodes under a shadow root or frame document, without
  // going into nested ones (innerRoots lists those separately).
  function* rootTextNodes(r) {
    const start = r.nodeType === 9 ? (r.body || r.documentElement) : r;
    if (!start) return;
    const tw = (start.ownerDocument || document).createTreeWalker(start, NodeFilter.SHOW_TEXT);
    for (let n = tw.nextNode(), guard = 0; n && guard < 100000; n = tw.nextNode(), guard++) {
      const p = n.parentElement || (r.nodeType === 11 ? r.host : null);
      if (!p || SKIP_TAGS.has(p.tagName) || !n.data.trim()) continue;
      yield { node: n, el: p };
    }
  }
  // Rendered text of one shadow root or frame document.
  function rootText(r) {
    if (r.nodeType === 9) return r.body ? r.body.innerText || '' : '';
    return [...r.children].filter(c => !SKIP_TAGS.has(c.tagName) && isVisible(c)).map(c => c.innerText || '').join('\n');
  }
  // el.innerText plus the text inside it that innerText leaves out. Only roots
  // with a real amount of text are added: every post of a feed built from web
  // components has a shadow root holding a few button labels, which would
  // bury the page's text (they stay in read_page).
  const DEEP_TEXT_MIN = 200;
  function deepText(el) {
    let text = el.innerText || '';
    const own = el.openOrClosedShadowRoot || el.shadowRoot;
    for (const r of [...(own ? [own, ...innerRoots(own)] : []), ...innerRoots(el)]) {
      const part = rootText(r).trim();
      if (part.length >= DEEP_TEXT_MIN) text += '\n\n' + part;
    }
    return text;
  }

  // ------------------------------------------------------------ markdown
  // get_page_text {format: 'markdown'}: the same rendered text, keeping what
  // innerText drops: heading levels, link addresses, lists, tables and code.
  // Walks what renders (shadow roots, slots, same-origin frames: see kids()).
  const TRACKING = /^(utm_\w+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|_hsenc|_hsmi)$/i;
  // The same names as isSecretParam in background.js.
  const SECRET_PARAM = /token|secret|passw|credential|jwt|bearer|signature|apikey|api_key|session|(^|[_\-.])(key|code|sig|sid|auth|pwd|pass|otp)($|[_\-.])/i;
  const MD_SKIP = new Set([...SKIP_TAGS, 'OPTION', 'TEXTAREA', 'CANVAS', 'VIDEO', 'AUDIO']);
  const oneLine = s => s.replace(/\s+/g, ' ').trim();

  function mdUrl(a) {
    const raw = a.getAttribute('href') || '';
    if (!raw || raw.startsWith('#') || /^\s*(javascript|data):/i.test(raw)) return '';
    let url = typeof a.href === 'string' ? a.href : raw;
    try {
      const u = new URL(url);
      // forEach, not keys(): in a Firefox content script the page's iterators
      // are not iterable, and the throw left every tracking parameter in.
      const names = new Set();
      u.searchParams.forEach((v, k) => { names.add(k); });
      let changed = false;
      for (const k of names) {
        if (TRACKING.test(k)) { u.searchParams.delete(k); changed = true; }
        // As the network log does: a reset or invite link's secret is not for
        // the transcript. Such a link is followed by clicking it.
        else if (SECRET_PARAM.test(k)) { u.searchParams.set(k, 'REDACTED'); changed = true; }
      }
      if (u.username || u.password) { u.username = ''; u.password = ''; changed = true; }
      if (/=/.test(u.hash) && u.hash.slice(1).split('&').some(p => SECRET_PARAM.test(p.split('=')[0]))) { u.hash = 'REDACTED'; changed = true; }
      if (changed) url = u.href;
    } catch (e) { /* kept as written */ }
    return url.replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');
  }

  // out: { s }. Text never doubles a space; blocks are set apart by newlines.
  function mdInline(out, t) {
    if (!out.s || /\s$/.test(out.s)) t = t.replace(/^ /, '');
    out.s += t;
  }
  function mdBreak(out, n) {
    out.s = out.s.replace(/ +$/, '');
    if (!out.s) return;
    const have = out.s.length - out.s.replace(/\n+$/, '').length;
    if (have < n) out.s += '\n'.repeat(n - have);
  }
  function mdBlock(out, s, n = 2) {
    if (!s) return;
    mdBreak(out, n);
    out.s += s;
    mdBreak(out, n);
  }
  function mdKids(node, hidden, depth) {
    const out = { s: '' };
    for (const c of kids(node)) mdNode(c, out, hidden, depth + 1);
    return out.s.replace(/^\n+|\s+$/g, '');
  }

  // A data table as a GFM table; null for a layout table (read as blocks).
  function mdTable(el, depth) {
    if (/^(presentation|none)$/.test(el.getAttribute('role') || '') || el.querySelector('table')) return null;
    const rows = [];
    // Cells that reach down into later rows (rowspan): column -> { left, text }.
    // Their text is repeated in each row, so every value stays under its own
    // header and each row reads by itself. A span ends with its thead/tbody.
    let spans = new Map(), group = null;
    for (const tr of el.rows) {
      // Not drawn (itself or a part of the table around it). aria-hidden is no
      // reason to skip: innerText has that text too.
      const shown = getComputedStyle(tr).display;
      if (shown === 'none' || (shown !== 'contents' && tr.checkVisibility && !tr.checkVisibility())) continue;
      if (tr.parentNode !== group) { group = tr.parentNode; spans = new Map(); }
      const cells = [];
      const spanned = () => {
        for (let s; (s = spans.get(cells.length));) {
          if (--s.left <= 0) spans.delete(cells.length);
          cells.push(s.text);
        }
      };
      for (const c of tr.cells) {
        const cs = getComputedStyle(c);
        if (cs.display === 'none') continue;
        spanned();
        const t = oneLine(mdKids(c, cs.visibility !== 'visible', depth)).replace(/\|/g, '\\|');
        // rowspan="0": down to the end of the group.
        const down = c.rowSpan === 0 ? Infinity : (c.rowSpan || 1) - 1;
        for (let i = 0; i < Math.min(c.colSpan || 1, 20); i++) {
          if (down > 0) spans.set(cells.length, { left: down, text: i ? '' : t });
          cells.push(i ? '' : t);
        }
      }
      spanned();
      if (cells.some(Boolean)) rows.push(cells);
    }
    const width = Math.max(0, ...rows.map(r => r.length));
    if (width < 2 || (rows.length < 2 && !el.querySelector('th'))) return null;
    const line = r => `| ${Array.from({ length: width }, (_, i) => r[i] || '').join(' | ')} |`;
    const caption = el.caption && isVisible(el.caption) ? oneLine(el.caption.innerText || '') : '';
    return (caption ? caption + '\n\n' : '') + [line(rows[0]), line(Array(width).fill('---')), ...rows.slice(1).map(line)].join('\n');
  }

  function mdNode(node, out, hidden, depth) {
    if (node.nodeType === 3) {
      if (!hidden) mdInline(out, node.data.replace(/\s+/g, ' '));
      return;
    }
    if (node.nodeType !== 1 || depth > 200) return;
    const el = node;
    const tag = el.tagName;
    if (MD_SKIP.has(tag) || el.namespaceURI === SVG_NS) return;
    // The element's own window's style: it may sit in a same-origin frame.
    const cs = el.ownerDocument.defaultView ? el.ownerDocument.defaultView.getComputedStyle(el) : getComputedStyle(el);
    const display = cs.display;
    if (display === 'none') return;
    // Also the folded part of a closed <details>, which keeps its display.
    if (display !== 'contents' && el.checkVisibility && !el.checkVisibility()) return;
    hidden = cs.visibility !== 'visible';
    const block = !/^(inline|contents|ruby|table-cell)/.test(display);

    if (tag === 'BR') { out.s = out.s.replace(/ +$/, '') + '\n'; return; }
    if (tag === 'HR') { if (!hidden) mdBlock(out, '---'); return; }
    if (tag === 'SELECT') {
      if (!hidden) mdInline(out, ' ' + oneLine([...el.selectedOptions].map(o => o.text).join(', ')) + ' ');
      return;
    }
    if (tag === 'PRE') {
      if (hidden) return;
      const code = (el.innerText || '').replace(/\n+$/, '');
      if (!code.trim()) return;
      const cls = el.className + ' ' + ((el.querySelector('code') || {}).className || '');
      const lang = (/(?:language|lang|highlight-source)-([\w+#-]+)/.exec(cls) || [])[1] || '';
      const fence = '`'.repeat(Math.max(3, ...(code.match(/`+/g) || []).map(x => x.length + 1)));
      mdBlock(out, `${fence}${lang}\n${code}\n${fence}`);
      return;
    }
    if (tag === 'CODE' && !block) {
      const code = oneLine(el.innerText || '');
      if (hidden || !code) return;
      const tick = code.includes('`') ? '``' : '`';
      mdInline(out, tick + (tick.length > 1 ? ` ${code} ` : code) + tick);
      return;
    }
    const level = /^H[1-6]$/.test(tag) ? Number(tag[1]) : el.getAttribute('role') === 'heading' ? Number(el.getAttribute('aria-level')) || 2 : 0;
    if (level) {
      const t = oneLine(mdKids(el, hidden, depth));
      if (t) mdBlock(out, '#'.repeat(Math.min(level, 6)) + ' ' + t);
      return;
    }
    if (tag === 'A' && el.hasAttribute('href')) {
      // A card link wraps headings and blocks: its label goes on one line.
      const inner = mdKids(el, hidden, depth);
      let label = oneLine(inner.replace(/(^|\n)#{1,6} /g, '$1'));
      if (!label && !hidden) {
        const img = el.querySelector('img[alt]');
        label = oneLine(el.getAttribute('aria-label') || (img && img.alt) || '');
      }
      if (!label) return;
      const url = mdUrl(el);
      const link = url ? `[${label.replace(/(?<!\\)([[\]])(?![^[\]]*\]\()/g, '\\$1')}](${url})` : label;
      if (block || inner.includes('\n')) mdBlock(out, link, 1); else mdInline(out, link);
      return;
    }
    if (tag === 'TABLE') {
      const t = mdTable(el, depth);
      if (t != null) { mdBlock(out, t); return; }
    }
    if (tag === 'LI') {
      const body = mdKids(el, hidden, depth).replace(/\n{2,}/g, '\n');
      if (!body) return;
      let mark = '- ';
      const list = el.parentElement;
      if (list && list.tagName === 'OL') {
        let n = list.start;
        for (let p = el.previousElementSibling; p; p = p.previousElementSibling) if (p.tagName === 'LI') n++;
        mark = n + '. ';
      }
      mdBlock(out, mark + body.replace(/\n/g, '\n' + ' '.repeat(mark.length)), 1);
      return;
    }
    // Folded: only the summary shows, bare text beside it does not.
    if (tag === 'DETAILS' && !el.open) {
      const summary = el.querySelector(':scope > summary');
      if (summary) { mdBreak(out, 1); mdNode(summary, out, hidden, depth + 1); mdBreak(out, 1); }
      return;
    }
    if (tag === 'BLOCKQUOTE') {
      const body = mdKids(el, hidden, depth);
      if (body) mdBlock(out, body.replace(/^/gm, '> '));
      return;
    }
    const gap = tag === 'P' || ((tag === 'UL' || tag === 'OL') && !el.closest('li')) ? 2 : 1;
    if (block) mdBreak(out, gap);
    // A cell read outside a data table (one row of a list): kept apart.
    if (display === 'table-cell' && out.s && !out.s.endsWith('\n')) mdInline(out, ' | ');
    for (const c of kids(el)) mdNode(c, out, hidden, depth + 1);
    if (block) mdBreak(out, gap);
  }

  function toMarkdown(el) {
    // A list item read by itself needs no marker of its own.
    if (el.tagName === 'LI') return mdKids(el, false, 0);
    const out = { s: '' };
    mdNode(el, out, false, 0);
    return out.s.replace(/^\n+|\s+$/g, '');
  }
  // One part of a page in the format asked for.
  const partText = (el, format) => (format === 'markdown' ? toMarkdown(el) : deepText(el).replace(/\n{3,}/g, '\n\n').trim());

  // Lists this frame's cross-origin child frames, for background.js.
  function childFrames() {
    const out = [];
    for (const el of crossFrames()) {
      const frameId = frameIdOf(el);
      if (frameId < 0) continue;
      const r = el.getBoundingClientRect();
      out.push({ frameId, ...frameOrigin(el), visible: isVisible(el) && r.width > 2 && r.height > 2 });
    }
    return out;
  }

  function frameElement(frameId) {
    const w = frameEls.get(Number(frameId));
    const el = w && w.deref();
    if (el && el.isConnected) return el;
    return crossFrames().find(f => frameIdOf(f) === Number(frameId)) || null;
  }

  // Where child frame frameId sits in this script's viewport now.
  function revealFrame({ frameId, scroll }) {
    const el = frameElement(frameId);
    if (!el) throw new Error('frame gone');
    if (scroll) el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    return frameOrigin(el);
  }

  function hasShadowDescendant(el) {
    // cheap check for custom elements, whose content innerText may not cover
    return !!el.querySelector(':not(:defined), [is]') || [...el.querySelectorAll('*')].some(e => e.tagName.includes('-') && (e.openOrClosedShadowRoot || e.shadowRoot));
  }

  function isTextBlock(el) {
    if (el.querySelector(BLOCKY)) return false;
    if (el.childElementCount > 0 && hasShadowDescendant(el)) return false;
    return !!textOf(el);
  }

  // True when el's box lies entirely outside this frame's viewport or, in a
  // child frame, outside the top-level viewport (clip: this frame's origin in
  // the top viewport and that viewport's size). Elements without a box
  // (display:contents, zero-size wrappers) are kept, since their children may
  // still be on screen.
  function offscreen(el, clip) {
    // body/html can be 1280x0 while the page overflows them (YouTube): never
    // prune them, nor any zero-area box or a box whose content overflows it.
    if (el === document.body || el === document.documentElement) return false;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    if (el.scrollHeight > r.height + 1 || el.scrollWidth > r.width + 1) {
      try {
        const cs = getComputedStyle(el);
        if (!/hidden|clip/.test(cs.overflowX + cs.overflowY)) return false;
      } catch (e) { return false; }
    }
    const o = el.ownerDocument === document ? { x: 0, y: 0 } : frameOffset(el);
    const top = r.top + o.y, left = r.left + o.x;
    if (top >= innerHeight || top + r.height <= 0 || left >= innerWidth || left + r.width <= 0) return true;
    if (!clip) return false;
    const T = top + clip.y, L = left + clip.x;
    return T >= clip.h || T + r.height <= 0 || L >= clip.w || L + r.width <= 0;
  }

  // True when el contains a real control of its own (not counting el).
  const INNER_CONTROLS = 'button,a[href],input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=switch],[role=checkbox],[role=menuitem],[role=tab]';
  // deep: also look inside the shadow roots of up to 60 custom elements below
  // (Reddit's posts keep their buttons there).
  function hasControls(el, deep = false) {
    try {
      const vis = c => !!(c && isVisible(c));
      if (vis(el.querySelector(INNER_CONTROLS))) return true;
      const own = el.openOrClosedShadowRoot || el.shadowRoot;
      if (own && vis(own.querySelector(INNER_CONTROLS))) return true;
      if (!deep) return false;
      let n = 0;
      for (const d of el.querySelectorAll('*')) {
        if (!d.tagName.includes('-')) continue;
        const sr = d.openOrClosedShadowRoot || d.shadowRoot;
        if (sr && vis(sr.querySelector(INNER_CONTROLS))) return true;
        if (++n >= 60) break;
      }
    } catch (e) { /* ignore */ }
    return false;
  }
  // An unnamed role-less clickable box with nothing in it that shows what it
  // is (no icon, not focusable, no onclick): noise in the interactive list.
  function emptyClickable(el) {
    if (el.hasAttribute('role') || el.hasAttribute('onclick')) return false;
    const ti = el.getAttribute('tabindex');
    if (ti !== null && Number(ti) >= 0) return false;
    return !el.querySelector('svg,img,canvas,video');
  }

  // Builds an accessibility-style outline of the page. Each element line has a [ref_N].
  // A cross-origin frame becomes a "\u0000<frameId>" line at the depth its
  // content belongs; background.js replaces it with that frame's own outline.
  // skip: lines before this index are walked and counted but not returned
  // (read_page offset). query: only lines containing it (find). abortOnFrame:
  // stop at the first cross-origin frame and say so ({ aborted }), because
  // background.js must then number lines across frames itself. lines counts
  // every line walked, so without truncation it is the outline's length.
  // The parts of a page read_page / get_page_text can be narrowed to: the
  // visible elements a CSS selector matches (outermost only), or, for a text
  // query, the post, list item, row, dialog or form around each place the
  // text shows (a feed item with its buttons). Top document only.
  const MAX_ROOTS = 40;
  const MAX_QUERY_ROOTS = 10;
  const CONTAINER_SEL = 'article, [role="article"], li, [role="listitem"], tr, [role="row"], dialog, [role="dialog"], form, [role="region"], section';
  function matchRoots({ selector, match, viewportOnly = false }) {
    let found = [];
    if (selector) {
      let list;
      try { list = deepQueryAll(String(selector)); } catch (e) { throw new Error(`selector is not valid CSS: ${String(selector).slice(0, 80)}`); }
      for (const el of list) {
        if (found.length >= MAX_ROOTS) break;
        if (!isVisible(el) || (viewportOnly && offscreen(el, null))) continue;
        if (found.some(f => f.contains(el))) continue;
        found.push(el);
      }
      if (!found.length) throw new Error(`No visible element matches "${String(selector).slice(0, 80)}"${viewportOnly ? ' in the viewport' : ''}.`);
      return found;
    }
    const needle = normNeedle(match).trim();
    if (!needle) return null;
    const take = p => {
      if (!p || SKIP_TAGS.has(p.tagName) || !isVisible(p)) return;
      let c = p.closest(CONTAINER_SEL);
      if (!c) {
        // No container: climb while the block stays short (a card without roles).
        c = p;
        for (let i = 0; i < 6 && c.parentElement && c.parentElement !== document.body && c.parentElement.innerText.length < 1500; i++) c = c.parentElement;
      }
      if (viewportOnly && offscreen(c, null)) return;
      if (found.some(f => f.contains(c))) return;
      found = found.filter(f => !c.contains(f));
      found.push(c);
    };
    const tw = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    for (let n = tw.nextNode(), guard = 0; n && guard < 200000; n = tw.nextNode(), guard++) {
      if (!hasText(n.data, needle)) continue;
      take(n.parentElement);
      if (found.length >= MAX_QUERY_ROOTS) break;
    }
    // Then inside shadow roots and same-origin frames.
    if (found.length < MAX_QUERY_ROOTS) {
      scan: for (const r of innerRoots()) {
        for (const t of rootTextNodes(r)) {
          if (!hasText(t.node.data, needle)) continue;
          take(t.el);
          if (found.length >= MAX_QUERY_ROOTS) break scan;
        }
      }
    }
    if (!found.length) throw new Error(`No visible text matching "${String(match).slice(0, 80)}"${viewportOnly ? ' in the viewport' : ''}.`);
    return found;
  }

  function snapshot({ filter = 'all', ref_id, max_chars = 40000, textRefs = false, viewportOnly = false, clip = null, skip = 0, query = '', abortOnFrame = false, selector = '', match = '' } = {}) {
    const out = [];
    const frames = {}; // frameId -> its origin in this viewport
    let size = 0;
    let index = 0;
    let truncated = false;
    let aborted = false;
    const interactiveOnly = filter === 'interactive';
    const needle = String(query || '').toLowerCase();
    const root = ref_id ? byRef(ref_id) : (document.body || document.documentElement);

    const push = (depth, line) => {
      if (truncated) return;
      if (needle && !('- ' + line).toLowerCase().includes(needle)) return;
      if (index++ < skip) return;
      const s = '  '.repeat(depth) + '- ' + line;
      size += s.length + 1;
      if (size > max_chars && out.length) { truncated = true; return; } // at least one line, so paging moves on
      out.push(s);
    };

    const pushFrame = (depth, el) => {
      if (truncated) return;
      const id = frameIdOf(el);
      if (id < 0) return;
      if (abortOnFrame) { truncated = aborted = true; return; }
      frames[id] = frameOrigin(el);
      if (index++ < skip) return;
      out.push('  '.repeat(depth) + '\u0000' + id);
    };

    // pname: the name of the element line just above, when that name came from
    // its own text, so a text child repeating it is left out.
    function walk(node, depth, pname = null) {
      if (truncated) return;
      if (node.nodeType === 3) {
        if (interactiveOnly) return;
        const t = clean(node.data, 300);
        if (t && t !== pname) {
          const p = node.parentElement;
          push(depth, 'text: ' + t + (textRefs && p ? ` [${refFor(p)}]` : ''));
        }
        return;
      }
      if (node.nodeType === 11) {
        for (const c of node.childNodes) walk(c, depth, pname);
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node;
      if (SKIP_TAGS.has(el.tagName)) return;
      if (!isVisible(el)) return;
      if (viewportOnly && offscreen(el, clip)) return;

      if (el.namespaceURI === SVG_NS) {
        if (interactiveOnly) return;
        const t = el.querySelector && el.querySelector('title');
        const n = el.getAttribute('aria-label') || (t && t.textContent);
        if (n) push(depth, `img ${q(clean(n))} [${refFor(el)}]`);
        return;
      }

      // A slot only places other content: walk it without a line of its own.
      if (el.tagName === 'SLOT') {
        for (const c of kids(el)) walk(c, depth, pname);
        return;
      }

      let role = roleOf(el);
      const interactive = isInteractive(el, role);
      if (!role && interactive) role = 'generic';

      if (role) {
        let shown = !interactiveOnly || interactive;
        const name = shown ? nameOf(el, role) : '';
        // In the interactive list, an unnamed clickable wrapper around real
        // controls adds a line that says nothing (Reddit: ~40 per post).
        if (shown && interactiveOnly && !name && role === 'generic' && (emptyClickable(el) || (!el.hasAttribute('role') && hasControls(el, true)))) shown = false;
        if (shown) push(depth, describe(el, role, name));
        const tag = el.tagName;
        // A leaf (button, tab, option…) normally ends the walk, but a
        // role="button" header that holds real buttons (PrimeNG accordion:
        // Summary, edit, delete…) lists them under it.
        if (tag === 'SELECT' || tag === 'INPUT' || tag === 'TEXTAREA' || isEditableRoot(el)) return;
        if (LEAF_ROLES.has(role) && !hasControls(el)) return;
        const nd = shown ? depth + 1 : depth;
        if (isCrossFrame(el)) { pushFrame(nd, el); return; }
        const own = shown && NAME_FROM_CONTENT.has(role) && !el.getAttribute('aria-label') ? clean(name, 300) : (shown ? null : pname);
        for (const c of kids(el)) walk(c, nd, own || null);
        return;
      }

      if (!interactiveOnly && isTextBlock(el)) {
        const t = clean(textOf(el), 300);
        if (t && t !== pname) push(depth, 'text: ' + t + (textRefs ? ` [${refFor(el)}]` : ''));
        return;
      }
      for (const c of kids(el)) walk(c, depth, pname);
    }

    const roots = !ref_id && (selector || match) ? matchRoots({ selector, match, viewportOnly }) : null;
    if (roots) {
      roots.forEach((r, i) => {
        push(0, `[part ${i + 1} of ${roots.length}${roots.length >= (selector ? MAX_ROOTS : MAX_QUERY_ROOTS) ? '+' : ''}]`);
        walk(r, 1);
      });
    } else walk(root, 0);
    return { lines: out, truncated, frames, aborted, total: truncated ? null : index };
  }

  // ------------------------------------------------------------ geometry & events
  // Offset of el's (same-origin) document within this script's viewport.
  function frameOffset(el) {
    let x = 0, y = 0;
    let w = el.ownerDocument.defaultView;
    while (w && w !== window) {
      const fe = w.frameElement;
      if (!fe) break;
      const c = contentOrigin(fe);
      x += c.x;
      y += c.y;
      w = fe.ownerDocument.defaultView;
    }
    return { x, y };
  }

  // Brings el into view before acting on it, only if it is not already
  // reachable: its centre on screen and not covered by something outside it.
  // Then the smallest scroll ('nearest'). Scrolling an element that was
  // already visible moved X's photo carousel (an overflow:hidden box
  // positioned by scrollLeft) and left the viewer split between two photos.
  function reveal(el) {
    const w = el.ownerDocument.defaultView || window;
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    if (r.width && r.height && cx >= 0 && cy >= 0 && cx < w.innerWidth && cy < w.innerHeight) {
      let hit = null;
      try { hit = el.ownerDocument.elementFromPoint(cx, cy); } catch (e) { /* ignore */ }
      if (hit && (hit === el || containsDeep(el, hit) || containsDeep(hit, el))) return;
    }
    el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  }

  function centerOf(el, scroll = true) {
    if (scroll) reveal(el);
    const r = el.getBoundingClientRect();
    const o = frameOffset(el);
    return { x: Math.round(o.x + r.left + r.width / 2), y: Math.round(o.y + r.top + r.height / 2), lx: r.left + r.width / 2, ly: r.top + r.height / 2 };
  }

  // The innermost element at viewport point (x, y). When that point is inside
  // a cross-origin frame, also returns frame: the frame's id, the point in
  // that frame's own viewport, and the frame's origin in this viewport.
  function deepElementFromPoint(x, y) {
    let ox = 0, oy = 0;
    let el = document.elementFromPoint(x, y);
    for (let guard = 0; el && guard < 20; guard++) {
      const sr = el.openOrClosedShadowRoot || el.shadowRoot;
      if (sr) {
        const inner = sr.elementFromPoint(x - ox, y - oy);
        if (inner && inner !== el) { el = inner; continue; }
      }
      if (isFrameEl(el)) {
        let d = null;
        try { d = el.contentDocument; } catch (e) { /* cross-origin */ }
        const c = contentOrigin(el);
        if (d) {
          ox += c.x;
          oy += c.y;
          const inner = d.elementFromPoint(x - ox, y - oy);
          if (inner) { el = inner; continue; }
        } else {
          const frameId = frameIdOf(el);
          if (frameId > 0) {
            return { el, lx: x - ox, ly: y - oy, frame: { frameId, x: x - ox - c.x, y: y - oy - c.y, ox: ox + c.x, oy: oy + c.y } };
          }
        }
      }
      break;
    }
    return { el, lx: x - ox, ly: y - oy };
  }

  // Answer telling background.js to repeat this call in a child frame.
  function forward(frame) {
    return { __forward: { frameId: frame.frameId, coordinate: [frame.x, frame.y], ox: frame.ox, oy: frame.oy } };
  }

  function containsDeep(a, b) {
    for (let n = b; n; n = n.parentNode || n.host) {
      if (n === a) return true;
    }
    return false;
  }

  function parseMods(m) {
    const s = String(m || '').toLowerCase();
    return {
      ctrlKey: /ctrl|control/.test(s),
      shiftKey: /shift/.test(s),
      altKey: /alt|option/.test(s),
      metaKey: /meta|cmd|win|super/.test(s),
    };
  }

  // pointerId of the synthetic mouse. Firefox refuses setPointerCapture for a
  // pointer it did not see (canvas charts call it on pointerdown and then
  // ignore the click); hooks.js emulates capture for this id in Claude's tabs,
  // and moves/ups then go to the capturing element, as with real capture.
  const SYNTH_POINTER = 1;
  function mouse(el, type, x, y, o = {}) {
    if (type === 'pointermove' || type === 'pointerup') {
      const h = hooks();
      const cap = h && h.captured;
      if (cap && cap.isConnected) el = cap;
    }
    // x, y are in this script's viewport; an element in a same-origin child
    // frame gets them in its own frame's viewport, as a real event has them.
    // TipTap's demo (an editor in a same-origin frame below a 41 px bar, in a
    // cross-origin frame): ProseMirror placed the caret from clientY and it
    // went one line below the click, 3 of 3 (0.1.39 live check).
    if (el.ownerDocument && el.ownerDocument !== document) {
      const fo = frameOffset(el);
      x -= fo.x;
      y -= fo.y;
    }
    const init = {
      bubbles: !/enter|leave/.test(type),
      cancelable: true,
      composed: true,
      clientX: x,
      clientY: y,
      button: o.button || 0,
      buttons: o.buttons || 0,
      detail: o.detail || 0,
      ctrlKey: !!o.ctrlKey, shiftKey: !!o.shiftKey, altKey: !!o.altKey, metaKey: !!o.metaKey,
    };
    const ev = type.startsWith('pointer')
      ? new PointerEvent(type, { ...init, pointerId: SYNTH_POINTER, pointerType: 'mouse', isPrimary: true })
      : new MouseEvent(type, init);
    const ok = el.dispatchEvent(ev);
    if (type === 'pointerup') {
      // Capture ends with the button release, as for a real pointer.
      const h = hooks();
      if (h && h.captured) {
        const cap = h.captured;
        h.captured = null;
        try { cap.dispatchEvent(new PointerEvent('lostpointercapture', { bubbles: true, composed: true, pointerId: SYNTH_POINTER, pointerType: 'mouse', isPrimary: true })); } catch (e) { /* ignore */ }
      }
    }
    return ok;
  }

  // A ref for the visible control whose accessible name is name (role
  // optional): click/type/hover/form_input take { name, role } instead of a
  // ref, so a batch needs no find first. Exact name first (ignoring case and
  // spacing), then a name containing it; the innermost of nested matches;
  // nth (1-based) picks among several. Same-origin frames and open shadow
  // roots are searched; background.js asks each cross-origin frame's own
  // script when this page has no match (refByName).
  function namedControls({ name, role }) {
    const want = clean(name, 300).toLowerCase();
    if (!want) throw new Error('name is empty.');
    const wantRole = role ? String(role).trim().toLowerCase() : '';
    const cands = [];
    const visit = root => {
      for (const el of root.querySelectorAll('*')) {
        const sr = el.openOrClosedShadowRoot || el.shadowRoot;
        if (sr) visit(sr);
        if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
          let d = null;
          try { d = el.contentDocument; } catch (e) { /* cross-origin */ }
          if (d) visit(d);
          continue;
        }
        const r = roleOf(el);
        if (wantRole ? r !== wantRole : !isInteractive(el, r)) continue;
        if (!isVisible(el)) continue;
        const n = clean(nameOf(el, r || 'generic'), 300).toLowerCase();
        if (n) cands.push({ el, r: r || 'generic', n });
      }
    };
    visit(document);
    const innermost = list => list.filter(c => !list.some(o => o !== c && containsDeep(c.el, o.el)));
    let hits = innermost(cands.filter(c => c.n === want));
    const exact = hits.length > 0;
    if (!hits.length) {
      hits = innermost(cands.filter(c => c.n.includes(want)));
      // "Containing" also matches big clickable boxes whose text merely
      // mentions the name (on desk, a whole e-mail that says "responder" next
      // to the "Responder" button). Narrow down, keeping a tie a tie: real
      // controls over generic boxes, then names that start with it, then a
      // whole-word match.
      const narrow = keep => { const k = hits.filter(keep); if (k.length) hits = k; };
      if (hits.length > 1) narrow(c => c.r !== 'generic');
      if (hits.length > 1) narrow(c => c.n.startsWith(want));
      if (hits.length > 1) {
        const word = new RegExp(`(^|[^\\p{L}\\p{N}])${want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'u');
        narrow(c => word.test(c.n));
      }
    }
    return { hits, exact, cands, want, wantRole };
  }
  function byName({ name, role, nth }) {
    const { hits, exact, cands, want, wantRole } = namedControls({ name, role });
    const what = `${wantRole || 'control'} named ${q(name)}`;
    if (!hits.length) {
      const words = want.split(' ').filter(w => w.length > 2);
      const near = cands.filter(c => words.some(w => c.n.includes(w))).slice(0, 5).map(c => `${c.r} ${q(clean(c.n, 60))}`);
      // An option of a combobox whose list is not open yet (an admin dashboard's account
      // search opens it only after typing): say how to open it.
      const fe = deepActive();
      const closedCombo = fe && fe !== document.body && (roleOf(fe) === 'combobox' || /listbox|true/.test(fe.getAttribute('aria-haspopup') || '')) && fe.getAttribute('aria-expanded') !== 'true';
      const hint = closedCombo ? ` The focused ${roleOf(fe) || 'combobox'} ${q(clean(nameOf(fe, roleOf(fe) || 'combobox'), 60))} has no open list: type into it (or press ArrowDown) to open the list, then click the option.` : '';
      throw new Error(`No visible ${what}${near.length ? `. Similar: ${near.join(', ')}` : ''}. Use find, or a ref.${hint}`);
    }
    if (nth != null) {
      const k = Number(nth);
      if (!(k >= 1 && k <= hits.length)) throw new Error(`nth ${nth} is out of range: ${hits.length} ${what}.`);
      // nth among names that only contain the text picks by page order, which
      // may not be the control meant ("Enviar" hit "Enviar mensagem", not the
      // send button "Enviar (⌘ + ↵)"): name the others, so a wrong pick shows.
      let note = '';
      if (!exact && hits.length > 1) {
        const others = hits.filter((c, i) => i !== k - 1).slice(0, 3).map(c => describe(c.el, c.r));
        note = `\n(nth ${k} of ${hits.length} controls whose name contains ${q(name)}, none named exactly that; the other${hits.length > 2 ? 's' : ''}: ${others.join('; ')}${hits.length > 4 ? '; …' : ''}.)`;
      }
      return { ref: refFor(hits[k - 1].el), note };
    }
    if (hits.length > 1) {
      throw new Error(`${hits.length} visible ${what}: ${hits.slice(0, 5).map(c => `${describe(c.el, c.r)}`).join('; ')}. Pass nth (1 = first in page order), a role, or a ref.`);
    }
    return { ref: refFor(hits[0].el), note: '' };
  }

  // selector on click, hover, type and form_input: the first visible element a
  // CSS selector matches (shadow roots and same-origin frames included), or
  // the nth. For controls with no usable name; real sessions passed one to
  // click as other browser tools take it.
  function bySelector({ selector, nth, edit }) {
    let list;
    try { list = deepQueryAll(String(selector)); } catch (e) { throw new Error(`selector is not valid CSS: ${String(selector).slice(0, 80)}`); }
    const hits = list.filter(isVisible);
    if (!hits.length) throw new Error(`No visible element matches ${q(clean(selector, 80))}${list.length ? ` (${list.length} hidden)` : ''}. Use find, or a ref.`);
    const k = nth == null ? 1 : Number(nth);
    if (!(k >= 1 && k <= hits.length)) throw new Error(`nth ${nth} is out of range: ${hits.length} visible element(s) match ${q(clean(selector, 80))}.`);
    let el = hits[k - 1];
    let skipped = '';
    if (nth == null) {
      // Without nth: the first match a user could use. Seen live: a disabled
      // textarea was typed into, and an editor parked left of the screen in a
      // carousel was picked before the one on show.
      // Off to the side: less than half of it (or of the screen's width) is
      // in view. quilljs.com's parked editor shows 88 px of its 1,104.
      const aside = e => {
        const r = e.getBoundingClientRect();
        return Math.min(r.right, innerWidth) - Math.max(r.left, 0) < Math.min(r.width, innerWidth) / 2;
      };
      // For typing, a read-only field is no better than a disabled one.
      const off = e => !!blocked(e, edit ? 'edit' : 'point');
      const usable = hits.find(e => !off(e) && !aside(e));
      if (usable && usable !== el) { el = usable; skipped = `, after ${hits.indexOf(usable)} disabled, read-only or off to the side`; }
    }
    const note = hits.length > 1 && nth == null ? `\n(The first${skipped} of ${hits.length} visible elements matching ${q(clean(selector, 80))}; pass nth for another.)` : '';
    return { ref: refFor(el), note };
  }

  // The file an element points at, for the download tool: a link's href, an
  // image's largest srcset candidate (X serves 2048 px originals there), a
  // video/audio source, or the first such thing inside el.
  // Site rule: X's image CDN serves the original for name=orig (the timeline
  // <img> has no srcset and asks for name=small, 680 px).
  function originalOf(url) {
    try {
      const u = new URL(url);
      if (u.hostname === 'pbs.twimg.com' && u.pathname.startsWith('/media/')) {
        u.searchParams.set('name', 'orig');
        return u.href;
      }
    } catch (e) { /* keep */ }
    return url;
  }
  const FILE_PATH = /\.[A-Za-z0-9]{1,8}$/;
  function mediaUrl({ ref }) {
    const el = byRef(ref);
    const pick = e => {
      if (!e || e.nodeType !== 1) return null;
      if (e.tagName === 'A' && e.href) {
        // A link that only wraps a photo or video (X's /photo/1 pages) means
        // the media, unless it is a file link or a download link.
        let path = '';
        try { path = new URL(e.href).pathname; } catch (err) { /* keep */ }
        if (!e.hasAttribute('download') && !FILE_PATH.test(path)) {
          const media = e.querySelectorAll('img,video');
          if (media.length === 1) {
            const m = pick(media[0]);
            if (m) return m;
          }
        }
        return { url: e.href, name: e.getAttribute('download') || '' };
      }
      if (e.tagName === 'IMG') {
        let best = e.currentSrc || e.src, bestW = e.naturalWidth || 0;
        const set = e.getAttribute('srcset') || '';
        for (const part of set.split(',')) {
          const m = /^\s*(\S+)\s+(\d+)w\s*$/.exec(part);
          if (m && Number(m[2]) > bestW) { bestW = Number(m[2]); best = new URL(m[1], e.baseURI).href; }
        }
        return best ? { url: originalOf(best), name: '' } : null;
      }
      if (e.tagName === 'VIDEO' || e.tagName === 'AUDIO') {
        const s = e.currentSrc || e.src || (e.querySelector('source[src]') || {}).src;
        return s ? { url: s, name: '' } : null;
      }
      if (e.tagName === 'SOURCE' && e.src) return { url: e.src, name: '' };
      return null;
    };
    const hit = pick(el) || pick(el.closest('a[href]')) || pick(el.querySelector('a[href],img,video,audio,source[src]'));
    if (!hit) throw new Error(`${label(el)} has no link, image or media URL to download. Pass url instead.`);
    if (/^blob:/i.test(hit.url)) throw new Error(`${label(el)} points at a blob: URL that only the page can read; click its download button instead (the reply says where Firefox saved the file).`);
    return hit;
  }

  // Fetches url as the page (same origin: the page's cookies and session),
  // for the download tool when the add-on's own fetch was refused. Returns
  // base64, at most maxBytes.
  // First this script's own fetch: it has the add-on's host permissions (no
  // CORS limit) and sends the tab's cookies, private windows included. Then,
  // if refused, the page's own fetch (content.fetch) for same-origin
  // page-only credentials; its body is a page object, read through a Blob
  // and FileReader (new Uint8Array(pageArrayBuffer) throws "Permission
  // denied to access property constructor" across the Xray boundary).
  async function pageFetch({ url, maxBytes }) {
    const tooBig = n => new Error(`The file is ${Math.round(n / 1048576)} MB, over the ${Math.round(maxBytes / 1048576)} MB limit.`);
    const meta = r => ({ status: r.status, contentType: (r.headers.get('content-type') || '').split(';')[0].trim(), disposition: r.headers.get('content-disposition') || '' });
    let first = null;
    try {
      const r = await fetch(url, { credentials: 'include' });
      const buf = new Uint8Array(await r.arrayBuffer());
      if (buf.length > maxBytes) throw tooBig(buf.length);
      first = { ...meta(r), size: buf.length, data: toBase64(buf) };
      if (r.status < 400) return first;
    } catch (e) {
      if (/limit/.test(e.message)) throw e;
    }
    if (typeof content === 'undefined' || !content.fetch || new URL(url, location.href).origin !== location.origin) {
      if (first) return first;
      throw new Error('the download could not be fetched from this tab');
    }
    const r = await content.fetch(url, { credentials: 'include' });
    const blob = await r.blob();
    if (blob.size > maxBytes) throw tooBig(blob.size);
    const dataUrl = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result));
      fr.onerror = () => reject(new Error('could not read the response'));
      fr.readAsDataURL(blob);
    });
    return { ...meta(r), size: blob.size, data: dataUrl.slice(dataUrl.indexOf(',') + 1) };
  }

  // A link the page itself chose (an <a download href>, see linkFetch in
  // downloads.js): fetched with the page's own fetch, so only with the cookies
  // and CORS access the page has anyway, never this script's host permissions.
  async function pageOwnFetch({ url, maxBytes }) {
    if (typeof content === 'undefined' || !content.fetch) throw new Error('no page fetch here');
    const r = await content.fetch(url, { credentials: 'include' });
    const blob = await r.blob();
    if (blob.size > maxBytes) throw new Error(`The file is ${Math.round(blob.size / 1048576)} MB, over the ${Math.round(maxBytes / 1048576)} MB limit.`);
    const dataUrl = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result));
      fr.onerror = () => reject(new Error('could not read the response'));
      fr.readAsDataURL(blob);
    });
    return { status: r.status, contentType: (r.headers.get('content-type') || '').split(';')[0].trim(), disposition: r.headers.get('content-disposition') || '', size: blob.size, data: dataUrl.slice(dataUrl.indexOf(',') + 1) };
  }

  // Downloads the page started that hooks.js took (see takePageFiles in downloads.js).
  async function pageFiles() {
    const h = hooks();
    const list = h && h.drainFiles ? await h.drainFiles() : [];
    // Whose page made them: background.js fetches a frame's link as that frame.
    return list.map(f => ({ ...f, ...frameSite() }));
  }

  function toBase64(buf) {
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return btoa(s);
  }

  // The control a click on el operates: el itself or its interactive ancestor
  // (a click often lands on an icon or span inside the button).
  function controlOf(el) {
    const c = el.closest && el.closest('button,a[href],input,select,textarea,summary,label,[role=button],[role=link],[role=checkbox],[role=switch],[role=radio],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=treeitem]');
    if (c) return c;
    // A text next to its control in a wrapper with no other control (the
    // "Stop loss" span of fxreplay's <fxr-switch>): clicking it operates that control.
    let p = el;
    for (let i = 0; i < 2; i++) {
      p = p.parentElement;
      if (!p || p === document.body) break;
      const list = p.querySelectorAll(CONTROLS + ',[role=switch],[role=checkbox],[role=radio]');
      if (list.length === 1) return list[0];
      if (list.length > 1) break;
    }
    return el;
  }
  function isDisabled(el) {
    const c = controlOf(el);
    if (c.disabled === true) return true;
    if (c.closest && c.closest('[aria-disabled="true"]')) return true;
    const fs = c.closest && c.closest('fieldset[disabled]');
    return !!(fs && /^(BUTTON|INPUT|SELECT|TEXTAREA)$/.test(c.tagName));
  }

  // The one actionability gate, for every tool: why a user could not act on
  // el, or ''. kind 'edit' is typing (read-only counts), 'set' is form_input
  // and file_upload (read-only allowed: the way to fill a date picker's
  // field), 'point' is click, hover and drag (through the control el belongs
  // to). Before this, each tool grew its own check after a live finding.
  function blocked(el, kind) {
    if (!el || el.nodeType !== 1 || !el.closest) return '';
    if (el.closest('[inert]')) return 'inert';
    // An open modal <dialog> does the same to everything outside it, with no
    // attribute to show for it (typed into, set and clicked in 0.1.33, live).
    try {
      const modal = el.ownerDocument.querySelector('dialog:modal');
      if (modal && !modal.contains(el)) return 'inert';
    } catch (e) { /* no :modal here */ }
    if (kind === 'point') return isDisabled(el) ? 'disabled' : '';
    let off = false;
    try { off = el.matches(':disabled'); } catch (e) { off = el.disabled === true; }
    if (off || el.closest('[aria-disabled="true"]')) return 'disabled';
    if (kind === 'edit' && ((isTextField(el) && el.readOnly) || el.closest('[aria-readonly="true"]'))) return 'read-only';
    return '';
  }
  // A sleep. Firefox stretches a hidden tab's timers to 1 s (one of Claude's
  // tabs is hidden as soon as another opens in Claude's window): every type
  // into a rich editor then took about 1 s (0.1.33 live check). The background
  // page's timers are not stretched, so a hidden tab sleeps there.
  const nap = ms => {
    const here = () => new Promise(res => setTimeout(res, ms));
    if (!document.hidden) return here();
    try { return browser.runtime.sendMessage({ type: 'fcb-nap', ms }).then(() => {}, here); } catch (e) { return here(); }
  };
  // One turn of the event loop, without a timer: lets the page's queued
  // events (selectionchange) run. Not stretched in a hidden tab either.
  // In a hidden tab Firefox also holds back MessageChannel tasks (Slate, type
  // without clear: 4.3 s and 0.8 s, 0.1.34 live check), so there the turn is
  // a round trip to the background page.
  const macro = () => (document.hidden ? nap(0) : new Promise(res => { const c = new MessageChannel(); c.port1.onmessage = () => res(); c.port2.postMessage(0); }));
  // The one check after an edit: poll until test() holds, for at most ms.
  async function settle(test, ms = 300) {
    const end = performance.now() + ms;
    for (;;) {
      if (test()) return true;
      if (performance.now() >= end) return false;
      await nap(30);
    }
  }

  function focusTarget(el) {
    const f = el.closest && el.closest('a[href],button,input,select,textarea,[tabindex],[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"],summary');
    moveFocus(f && typeof f.focus === 'function' ? f : null);
  }

  // Moves focus to next (null: just blur) the way a user's focus change looks
  // to the page: change on an edited field, then blur/focusout, then
  // focus/focusin. Claude's window is usually behind the user's, and Firefox
  // does not fire focus events in a window that is not active, so apps that
  // commit a field on blur or change (Angular, PrimeNG, fxreplay) never saw
  // their field lose focus. Events Firefox does fire are not repeated.
  function moveFocus(next) {
    const prev = deepActive();
    if (prev === next) return;
    const hasPrev = prev && prev !== document.body && prev !== document.documentElement;
    if (hasPrev) commitEdited(prev);
    const seen = { blur: false, focus: false };
    const onBlur = () => { seen.blur = true; };
    const onFocus = () => { seen.focus = true; };
    if (hasPrev) prev.addEventListener('blur', onBlur, true);
    if (next) next.addEventListener('focus', onFocus, true);
    try {
      if (next) next.focus({ preventScroll: true });
      else if (hasPrev && typeof prev.blur === 'function') prev.blur();
    } finally {
      if (hasPrev) prev.removeEventListener('blur', onBlur, true);
      if (next) next.removeEventListener('focus', onFocus, true);
    }
    if (hasPrev && !seen.blur && deepActive() !== prev) {
      prev.dispatchEvent(new FocusEvent('blur', { relatedTarget: next || null }));
      prev.dispatchEvent(new FocusEvent('focusout', { bubbles: true, composed: true, relatedTarget: next || null }));
    }
    if (next && !seen.focus && deepActive() === next) {
      next.dispatchEvent(new FocusEvent('focus', { relatedTarget: hasPrev ? prev : null }));
      next.dispatchEvent(new FocusEvent('focusin', { bubbles: true, composed: true, relatedTarget: hasPrev ? prev : null }));
    }
  }

  function label(el) {
    const role = roleOf(el) || el.tagName.toLowerCase();
    const own = nameOf(el, NAME_FROM_CONTENT.has(role) ? role : 'generic');
    const n = clean(own || (el.tagName === 'SELECT' ? '' : textOf(el)), 60);
    return `<${role}${n ? ' ' + q(n) : ''}>`;
  }

  // Coordinates as reported: whole pixels. In a child frame they are local to
  // that frame; background.js turns them into top-level ones (see pos).
  const at = (x, y) => `(${Math.round(x)}, ${Math.round(y)})`;

  function hover({ ref, coordinate }) {
    let el, x, y;
    if (ref) { el = byRef(ref); ({ x, y } = centerOf(el)); }
    else if (Array.isArray(coordinate)) {
      [x, y] = coordinate.map(Number);
      const hit = deepElementFromPoint(x, y);
      if (hit.frame) return forward(hit.frame);
      el = hit.el;
    }
    else throw new Error('Pass ref or coordinate.');
    if (!el) throw new Error(`Nothing at ${at(x, y)}.`);
    watchStart();
    for (const t of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) mouse(el, t, x, y);
    const why = blocked(el, 'point');
    return { text: `Hovered ${label(el)} at ${at(x, y)}${why ? ` (note: it is ${why})` : ''}`, pos: [x, y] };
  }

  function click({ ref, coordinate, button = 'left', modifiers, dialog }) {
    let el, x, y, note = '', target = null;
    if (ref) {
      el = target = byRef(ref);
      ({ x, y } = centerOf(el));
      const hit = deepElementFromPoint(x, y).el;
      if (hit && containsDeep(el, hit)) el = hit;
      else if (hit && !containsDeep(hit, el)) note = ` (note: at that point the page shows ${label(hit)} on top; clicked the ref anyway)`;
    } else if (Array.isArray(coordinate)) {
      [x, y] = coordinate.map(Number);
      const hit = deepElementFromPoint(x, y);
      if (hit.frame) return forward(hit.frame);
      el = hit.el;
      if (!el) throw new Error(`Nothing at ${at(x, y)}; is it inside the viewport?`);
    } else {
      throw new Error('Pass ref or coordinate.');
    }
    const mods = parseMods(modifiers);
    const hasMods = mods.ctrlKey || mods.shiftKey || mods.altKey || mods.metaKey;
    const b = button === 'right' ? 2 : button === 'middle' ? 1 : 0;
    const count = button === 'double' ? 2 : button === 'triple' ? 3 : 1;
    // Popups this click asks for. Firefox blocks them because the click is
    // synthetic; background.js then opens them as Claude tabs.
    const popups = { requested: [], blocked: [], links: [] };
    const link = el.closest && el.closest('a[href]');
    if (b === 0 && link && link.target && !/^_(self|parent|top)$/i.test(link.target)) popups.links.push(link.href);
    // Behind an open modal dialog, or under inert: a user's click never gets
    // there, but a scripted one did (the button's handler ran, a link loaded:
    // 0.1.34 live check). Refused, like typing there.
    if (blocked(el, 'point') === 'inert') {
      throw new Error(`${label(el)} is inert: a dialog is open on top of it (or the page switched this part off), so a user could not click it. Act inside the dialog, or close it first.`);
    }
    const unwatch = watchWindowOpen(popups);
    watchStart(dialog);
    const why = blocked(el, 'point');
    const disabled = !!why;
    if (disabled) note += ` (note: ${label(controlOf(el))} is ${why}, so the page most likely ignored the click)`;
    // Its own before/after state goes first in the change report (a Like
    // button's "836 Likes. Like" -> "837 Likes. Liked").
    const ctl = controlOf(el);
    watch.clicked = { el: ctl, before: stateOf(ctl), wasBusy: isBusy(ctl) };
    watchRoots(el);
    try {
      dispatchClick(el, x, y, mods, hasMods, b, count);
    } finally {
      unwatch();
    }
    // Clicks on form fields (focus, check, pick) never open anything later:
    // background.js skips the extra wait for late UI for them.
    const field = isEditable(ctl) || ctl.tagName === 'SELECT' || (ctl.tagName === 'INPUT' && /^(checkbox|radio|range|color)$/.test(ctl.type));
    return {
      // The element at the click point can be one part of the control that was
      // asked for (desk's "Responder Mensagem Privada" toggle, hit on its
      // "Mensagem Privada" half): name both, so the reply matches the request.
      text: `Clicked ${label(el)}${target && el !== target ? ' in ' + label(target) : ''} at ${at(x, y)}${button !== 'left' ? ' [' + button + ']' : ''}${note}`,
      pos: [x, y],
      popups,
      late: !field && !disabled,
    };
  }

  // Wraps the page's window.open for the duration of a click, recording each URL
  // asked for and those the popup blocker refused. Returns a restore function.
  function watchWindowOpen(popups) {
    try {
      const pageWin = window.wrappedJSObject;
      const orig = pageWin.open;
      exportFunction(function (url, ...rest) {
        let abs = null;
        try { abs = new URL(String(url || 'about:blank'), location.href).href; } catch (e) { /* bad URL */ }
        const w = orig.call(pageWin, url, ...rest);
        if (abs) {
          popups.requested.push(abs);
          if (!w) popups.blocked.push(abs);
        }
        return w;
      }, pageWin, { defineAs: 'open' });
      return () => { try { pageWin.open = orig; } catch (e) { /* page replaced it */ } };
    } catch (e) {
      return () => {};
    }
  }

  // ------------------------------------------------------------ native range sliders
  // Firefox moves an <input type=range> only on real input; synthetic
  // pointer, mouse and key events reach the page but leave the value as it
  // was. So the bridge sets the value as the browser would (from the
  // pointer's position, or a step for keys) and fires input / change.
  const isRange = el => !!(el && el.tagName === 'INPUT' && el.type === 'range');
  function setRange(el, v) {
    const min = el.min === '' ? 0 : Number(el.min), max = el.max === '' ? 100 : Number(el.max);
    const step = el.step === 'any' ? 0 : (Number(el.step) || 1);
    let x = Math.max(min, Math.min(max, v));
    if (step > 0) x = Math.min(max, min + Math.round((x - min) / step) * step);
    const before = el.value;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(x));
    if (el.value === before) return false;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }
  // x, y in this frame's viewport.
  function rangeAt(el, x, y) {
    const r = el.getBoundingClientRect();
    const o = frameOffset(el);
    // Which end is the minimum, as Firefox draws it: a vertical writing mode
    // runs top to bottom (bottom to top when rtl); -moz-orient:vertical (the
    // orient attribute) bottom to top; horizontal ones right to left when rtl.
    const cs = getComputedStyle(el);
    const vwm = /^(vertical|sideways)/.test(cs.writingMode || '');
    const orient = cs.getPropertyValue('-moz-orient');
    const vertical = vwm || orient === 'vertical' || el.getAttribute('orient') === 'vertical' || (orient !== 'horizontal' && r.height > r.width * 1.5);
    const rtl = cs.direction === 'rtl';
    const along = vertical ? (y - o.y - r.top) / r.height : (x - o.x - r.left) / r.width;
    const frac = vertical ? (vwm && !rtl ? along : 1 - along) : (rtl ? 1 - along : along);
    const min = el.min === '' ? 0 : Number(el.min), max = el.max === '' ? 100 : Number(el.max);
    return setRange(el, min + Math.max(0, Math.min(1, frac)) * (max - min));
  }

  function dispatchClick(el, x, y, mods, hasMods, b, count) {
    if (isRange(el) && b === 0) {
      const start = el.value;
      dispatchClickEvents(el, x, y, mods, hasMods, b, count);
      rangeAt(el, x, y);
      if (el.value !== start) el.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    dispatchClickEvents(el, x, y, mods, hasMods, b, count);
  }

  // A real click in an editor puts the caret where it lands; a scripted one
  // moved nothing, so "click, then type" went to wherever the editor's own
  // caret was: the start of the document in Slate and CKEditor 5 (0.1.34).
  function caretAtPoint(el, x, y) {
    const host = el.closest && el.closest('[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"]');
    if (!host || !host.isContentEditable) return;
    try {
      const doc = el.ownerDocument;
      // The point in el's own frame's viewport (see mouse()).
      if (doc !== document) { const fo = frameOffset(el); x -= fo.x; y -= fo.y; }
      // An editor inside shadow roots (CKEditor 5's demo): without them named,
      // the point resolves to the outer page's node and the caret never moved
      // (0.1.35 live check). Firefox takes { shadowRoots } since 128.
      const roots = [];
      for (let r = el.getRootNode(); r && r !== doc && r.host; r = r.host.getRootNode()) roots.push(r);
      let p = null;
      if (roots.length) { try { p = doc.caretPositionFromPoint(x, y, { shadowRoots: roots }); } catch (e) { p = null; } }
      if (!p) p = doc.caretPositionFromPoint(x, y);
      if (p && p.offsetNode && host.contains(p.offsetNode)) doc.getSelection().collapse(p.offsetNode, p.offset);
    } catch (e) { /* no caret API here */ }
  }

  function dispatchClickEvents(el, x, y, mods, hasMods, b, count) {
    for (const t of ['pointerover', 'mouseover', 'pointermove', 'mousemove']) mouse(el, t, x, y, mods);
    for (let i = 1; i <= count; i++) {
      mouse(el, 'pointerdown', x, y, { ...mods, button: b, buttons: 1 << (b === 2 ? 1 : b === 1 ? 2 : 0), detail: i });
      const ok = mouse(el, 'mousedown', x, y, { ...mods, button: b, buttons: 1 << (b === 2 ? 1 : b === 1 ? 2 : 0), detail: i });
      if (ok && i === 1 && b === 0) { focusTarget(el); caretAtPoint(el, x, y); }
      mouse(el, 'pointerup', x, y, { ...mods, button: b, detail: i });
      mouse(el, 'mouseup', x, y, { ...mods, button: b, detail: i });
      if (b === 2) mouse(el, 'contextmenu', x, y, { ...mods, button: 2, detail: i });
      else if (b === 1) mouse(el, 'auxclick', x, y, { ...mods, button: 1, detail: i });
      else if (hasMods || i > 1 || typeof el.click !== 'function') mouse(el, 'click', x, y, { ...mods, detail: i });
      else el.click();
    }
    if (count >= 2) mouse(el, 'dblclick', x, y, { ...mods, detail: 2 });
    if (count === 3 && el.select) try { el.select(); } catch (e) { /* ignore */ }
  }

  // ------------------------------------------------------------ trusted (OS) input
  // background.js asks for the screen point of the target, the native host
  // clicks it with real input, then trustedReport says what the page received.
  let trustedLog = null;
  // el: the target, whose (same-origin) frame window is watched too, since
  // events don't cross into the top document.
  function watchTrusted(el) {
    if (trustedLog) trustedLog.stop();
    const log = { pointer: null, keys: 0 };
    const onPointer = e => { if (e.isTrusted && !log.pointer) log.pointer = { el: e.composedPath()[0] || e.target, x: e.clientX, y: e.clientY }; };
    const onKey = e => { if (e.isTrusted) log.keys++; };
    const wins = [window];
    const own = el && el.ownerDocument && el.ownerDocument.defaultView;
    if (own && own !== window) wins.push(own);
    for (const w of wins) { w.addEventListener('pointerdown', onPointer, true); w.addEventListener('keydown', onKey, true); }
    log.stop = () => {
      for (const w of wins) { w.removeEventListener('pointerdown', onPointer, true); w.removeEventListener('keydown', onKey, true); }
    };
    trustedLog = log;
    setTimeout(() => { if (trustedLog === log) { log.stop(); trustedLog = null; } }, 15000);
  }

  // The click target, in this frame's viewport. background.js turns it into a
  // screen point with the TOP frame's screenOrigin: a cross-origin frame's own
  // mozInnerScreenX/Y can be stale (after a load, or once the window moved).
  function screenPoint({ ref, coordinate, dialog }) {
    let el, x, y, note = '';
    if (ref) {
      el = byRef(ref);
      ({ x, y } = centerOf(el));
      const hit = deepElementFromPoint(x, y).el;
      if (hit && !containsDeep(el, hit) && !containsDeep(hit, el)) note = ` (note: ${label(hit)} is on top at that point, and a real click hits what is on top)`;
    } else if (Array.isArray(coordinate)) {
      [x, y] = coordinate.map(Number);
      const hit = deepElementFromPoint(x, y);
      if (hit.frame) return forward(hit.frame);
      el = hit.el;
      if (!el) throw new Error(`Nothing at ${at(x, y)}; is it inside the viewport?`);
    } else {
      throw new Error('Pass ref or coordinate.');
    }
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) throw new Error(`${label(el)} is outside the visible viewport at ${at(x, y)}.`);
    watchTrusted(el);
    watchStart(dialog);
    return { text: `${label(el)} at ${at(x, y)}${note}`, pos: [x, y] };
  }

  // The top viewport's position on screen (CSS px) and the CSS-to-device ratio.
  function screenOrigin() {
    if (typeof window.mozInnerScreenX !== 'number') throw new Error('This Firefox does not expose the viewport position (mozInnerScreenX).');
    return { mx: window.mozInnerScreenX, my: window.mozInnerScreenY, dpr: devicePixelRatio };
  }

  // Before trusted keys: refuses password fields, follows focus into frames.
  function focusInfo({ printable, dialog }) {
    const fw = focusedFrame();
    if (fw) return fw;
    const t = deepActive();
    if (printable && t && t.tagName === 'INPUT' && t.type === 'password') {
      throw new Error('This is a password field. Passwords are typed by the user, not by Claude.');
    }
    watchTrusted(t);
    watchStart(dialog);
    return { text: label(t) };
  }

  function trustedReport() {
    const log = trustedLog;
    if (!log) return { pointer: null, keys: 0 };
    log.stop();
    trustedLog = null;
    const p = log.pointer;
    return { pointer: p ? { text: label(p.el.nodeType === 1 ? p.el : p.el.parentElement), x: p.x, y: p.y } : null, keys: log.keys };
  }

  // ------------------------------------------------------------ what an action changed
  // An action (click, key, type, hover, form_input) calls watchStart() right
  // before it acts; settle() then returns watchReport(): notable elements that
  // appeared or went away, dialogs the page opened, and new console errors.
  // Kept small on purpose: dialogs, alerts, menus, popups, new controls and
  // live-region text, not every DOM change (a full diff costs more than a read_page).
  const NOTABLE_ROLES = new Set(['dialog', 'alertdialog', 'alert', 'status', 'menu', 'listbox', 'tooltip', 'log', 'tabpanel', 'grid', 'tree']);
  const LIVE = '[aria-live]:not([aria-live="off"]),[role=status],[role=alert],[role=log]';
  const MAX_CHANGE_LINES = 12;
  const TEXT_ROLES = new Set(['alert', 'status', 'log', 'tooltip']);
  let watch = null;

  function hooks() { return window.__fcbHooks || null; }

  function watchStart(dialog) {
    if (watch) watch.obs.disconnect();
    const h = hooks();
    if (h) { h.once = dialog == null || dialog === '' ? null : String(dialog); h.drainDialogs(); }
    const w = { added: new Set(), removed: [], attrs: new Set(), live: new Set(), errors: h ? h.errors : 0 };
    const note = muts => {
      if (muts.length) w.changed = true; // any DOM change at all (see watchReport's still)
      for (const m of muts) {
        if (m.type !== 'attributes') w.reacted = true; // content changed (see lateWanted)
        if (m.type === 'childList') {
          for (const n of m.addedNodes) if (n.nodeType === 1 && w.added.size < 300) w.added.add(n);
          for (const n of m.removedNodes) if (n.nodeType === 1 && w.removed.length < 5) noteRemoved(n, w);
        } else if (m.type === 'attributes') {
          if (w.attrs.size < 100) w.attrs.add(m.target);
        }
        const t = m.target.nodeType === 1 ? m.target : m.target.parentElement;
        const region = t && t.closest && t.closest(LIVE);
        if (region && w.live.size < 5) w.live.add(region);
      }
    };
    w.obs = new MutationObserver(note);
    w.note = note;
    w.opts = {
      subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['open', 'hidden', 'aria-hidden', 'aria-expanded', 'class', 'style'],
    };
    w.obs.observe(document, w.opts);
    watch = w;
  }

  // The document observer does not see inside shadow roots. A click usually
  // changes its own component (a combobox opening its options, Salesforce),
  // so the shadow roots around the target are watched too (cheap: a handful).
  function watchRoots(el) {
    const w = watch;
    if (!w) return;
    let n = 0;
    for (let r = el.getRootNode(); r && r !== document && r.host && n < 10; r = r.host.getRootNode(), n++) {
      try { w.obs.observe(r, w.opts); } catch (e) { /* closed or gone */ }
      // The host's own root is usually where the component renders its popup.
      const own = r.host.openOrClosedShadowRoot || r.host.shadowRoot;
      if (own && own !== r) { try { w.obs.observe(own, w.opts); } catch (e) { /* ignore */ } }
    }
    const own = el.openOrClosedShadowRoot || el.shadowRoot;
    if (own) { try { w.obs.observe(own, w.opts); } catch (e) { /* ignore */ } }
    // And the others: a help desk's Snooze button opens a palette inside a web
    // component elsewhere on the page, and the reply said "the page did not
    // react … retry" each time (12 of 12, 2026-12-23).
    for (const r of innerRoots().slice(0, 100)) { try { w.obs.observe(r, w.opts); } catch (e) { /* ignore */ } }
  }

  // A removed element Claude may hold a ref to, or a closed dialog/menu.
  function noteRemoved(n, w) {
    const cands = [n, ...[...n.querySelectorAll('*')].slice(0, 200)];
    for (const el of cands) {
      if (w.removed.length >= 5) return;
      const role = roleOf(el);
      if (!(NOTABLE_ROLES.has(role) || (elRefs.has(el) && role && INTERACTIVE_ROLES.has(role)))) continue;
      const name = clean(nameOf(el, role) || '', 60);
      const r = elRefs.get(el);
      w.removed.push(`${role}${name ? ' ' + q(name) : ''}${r ? ` [${r}] (gone)` : ''}`);
      if (NOTABLE_ROLES.has(role)) return; // its children went with it
    }
  }

  // An element's outline line (name, value and states such as checked or
  // expanded), to compare before and after an action.
  function stateOf(el) {
    return describe(el, roleOf(el) || 'generic');
  }

  // Disabled or aria-busy: a control that is working on something.
  function isBusy(el) {
    try {
      return isDisabled(el) || !!(el.closest && el.closest('[aria-busy="true"]'));
    } catch (e) { return false; }
  }
  // The control the last action left busy (see watchReport), and whether it
  // still is, with the files the page has handed over meanwhile.
  let busyEl = null;
  function busyState() {
    const h = hooks();
    const files = h && h.files ? h.files.length : 0;
    const busy = !!(busyEl && busyEl.isConnected && isBusy(busyEl));
    if (!busy) busyEl = null;
    return { files, busy };
  }

  // True once the current action's watch saw something worth reporting
  // (elements added or removed, a live region, a dialog). background.js uses
  // it to keep waiting briefly when a click seemed to change nothing yet:
  // panels that animate in or wait for the network show up a moment later.
  // Whether background.js should watch a little longer after the quiet
  // period: only when nothing notable showed up AND the page's content did
  // not react at all (a click that only changed a label or a count needs no
  // extra wait; a panel that animates in or waits for the server does).
  function lateWanted() {
    if (settling) settling.note(settling.obs.takeRecords());
    const pending = watchPending(); // also takes the watch's records, setting reacted
    return !pending && !(settling && settling.reacted) && !(watch && watch.reacted);
  }

  function watchPending() {
    const w = watch;
    if (!w) return false;
    w.note(w.obs.takeRecords());
    const h = hooks();
    if (h && h.dialogs.some(d => !d.reported)) return true;
    if (h && h.files && h.files.length) return true; // the page started a download
    if (w.removed.length || w.live.size) return true;
    if (w.clicked && w.clicked.el.isConnected && stateOf(w.clicked.el) !== w.clicked.before) return true;
    for (const n of w.added) if (n.isConnected && isVisible(n)) return true;
    return false;
  }

  function isNotableEl(el, role) {
    return NOTABLE_ROLES.has(role) || el.tagName === 'DIALOG';
  }

  // settled: the quiet-period observer saw a DOM change (any attribute too).
  function watchReport(settled = false) {
    const w = watch;
    if (!w) return null;
    watch = null;
    w.note(w.obs.takeRecords());
    w.obs.disconnect();
    const h = hooks();
    if (h) h.once = null;
    const lines = [];
    const seen = new Set();
    let more = 0;
    // The clicked control's own change first: its name or state.
    const c = w.clicked;
    let busy = false;
    busyEl = null;
    if (c && c.el.isConnected) {
      const after = stateOf(c.el);
      if (after !== c.before) {
        seen.add(c.el);
        lines.push(`~ ${after} (was: ${c.before.replace(/ \[ref_[^\]]+\]$/, '')})`);
        // "Preparing…": the control went disabled or busy, as an Export button
        // does while it builds the file (Our World in Data: ~350 ms after the
        // reply). background.js waits for the file a little longer then.
        if (isBusy(c.el) && !c.wasBusy) { busy = true; busyEl = c.el; }
      }
    }
    const add = (sign, el, role, depth = 0) => {
      if (seen.has(el)) return;
      seen.add(el);
      if (lines.length >= MAX_CHANGE_LINES) { more++; return; }
      let s = describe(el, role);
      // Messages (alert "Saved!", status "3 results") carry their text, not a name.
      if (TEXT_ROLES.has(role) && !nameOf(el, role)) {
        const t = clean(textOf(el), 150);
        if (t) s = s.replace(role, `${role} ${q(t)}`);
      }
      lines.push(`${sign} ${'  '.repeat(depth)}${s}`);
    };
    // Shows a container (dialog, menu, …) with the controls inside it.
    const addWithControls = (sign, el, role) => {
      add(sign, el, role);
      let n = 0;
      for (const c of el.querySelectorAll('*')) {
        if (n >= 6 || !isVisible(c)) continue;
        const r = roleOf(c);
        if (r && (INTERACTIVE_ROLES.has(r) || r === 'heading') && isInteractiveOrHeading(c, r)) { add(sign, c, r, 1); n++; }
      }
    };
    // Elements that appeared: skip those inside another added element.
    for (const n of w.added) {
      if (!n.isConnected) continue;
      let inner = false;
      for (let a = n.parentNode; a; a = a.parentNode || a.host) if (w.added.has(a)) { inner = true; break; }
      if (inner || !isVisible(n)) continue;
      const role = roleOf(n);
      if (isNotableEl(n, role)) { addWithControls('+', n, role || 'dialog'); continue; }
      let found = 0;
      const all = [n, ...n.querySelectorAll('*')];
      for (const c of all.slice(0, 400)) {
        if (found >= 6) break;
        const r = roleOf(c);
        if (isNotableEl(c, r)) { addWithControls('+', c, r || 'dialog'); found++; continue; }
        if (c !== n && seen.has(c)) continue;
        if (!isVisible(c) || !isInteractive(c, r)) continue;
        add('+', c, r || 'generic');
        found++;
      }
      // A short text with no controls, like a toast: "Saved".
      if (!found && isTextBlock(n)) {
        const t = clean(textOf(n), 120);
        if (t && !seen.has(n) && lines.length < MAX_CHANGE_LINES) { seen.add(n); lines.push(`+ text: ${t}`); }
      }
    }
    // Shown, opened or expanded by an attribute change (dialog open, menu shown).
    for (const el of w.attrs) {
      if (!el.isConnected || seen.has(el) || !isVisible(el)) continue;
      const role = roleOf(el);
      if (isNotableEl(el, role)) addWithControls('~', el, role || 'dialog');
      else if (el.hasAttribute('aria-expanded') && role) add('~', el, role);
    }
    for (const region of w.live) {
      if (!region.isConnected || seen.has(region) || !isVisible(region)) continue;
      const t = clean(textOf(region), 150);
      if (!t) continue;
      seen.add(region);
      if (lines.length < MAX_CHANGE_LINES) lines.push(`~ ${roleOf(region) || 'live region'}: ${t}`);
    }
    for (const r of w.removed) {
      if (lines.length < MAX_CHANGE_LINES) lines.push('- ' + r); else more++;
    }
    if (more) lines.push(`… and ${more} more (read_page to see the page)`);
    const errors = h ? h.errors - w.errors : 0;
    return {
      lines,
      busy,
      // Nothing in the document changed at all, not even a class or style:
      // the click most likely reached a page whose scripts were not ready yet.
      still: !w.changed && !settled && !lines.length && !(h && h.files && h.files.length),
      dialogs: h ? h.drainDialogs() : [],
      errors: errors > 0 ? errors : 0,
      lastError: errors > 0 ? h.lastError : '',
    };
  }

  function isInteractiveOrHeading(el, role) {
    return role === 'heading' || isInteractive(el, role);
  }

  // ------------------------------------------------------------ covered window
  // Claude's window sits behind the user's. Firefox does not paint a window
  // that is fully covered (the page sees document.hidden), and a CSS transition
  // or animation only starts on the next paint, so it stays pending at its
  // first frame: a dialog fading in stays at opacity 0 / visibility hidden,
  // unreadable and unclickable. In Claude's own tabs, while hidden, those
  // pending animations are finished at once (endless ones are left alone).
  // window.__fcbForceUnstick (tests) finishes every finite one even when visible.
  function unstick() {
    const h = hooks();
    const force = window.__fcbForceUnstick === true;
    if (!h || !h.active || (!document.hidden && !force)) return 0;
    let n = 0;
    try {
      for (const a of document.getAnimations()) { // also flushes style, creating new transitions
        if (!a.pending && !force) continue;
        try { a.finish(); n++; } catch (e) { /* infinite: leave it */ }
      }
    } catch (e) { /* no animations API */ }
    return n;
  }

  // Waiting for a quiet DOM after an action, driven by background.js: this
  // page only records when it last changed (settleStart), background.js polls
  // that (settlePoll) on its own timers and then asks for the report
  // (settleEnd). Timers here would not do: Firefox clamps them to about 1 s in
  // a tab that is not the selected one of its window, which Claude's tabs often
  // are. A node that keeps changing (a ticker, a clock, a JS animation, a live
  // feed's container) stops counting after NOISY_BATCHES mutation batches, so
  // pages that never sit still do not always cost maxMs.
  const NOISY_BATCHES = 3;
  let settling = null;
  function settleStart() {
    if (settling) settling.obs.disconnect();
    // reacted: the page changed content (nodes or text, not just classes or
    // styles) outside nodes that change all the time.
    const s = { last: performance.now(), batches: new Map(), reacted: false }; // node -> mutation batches it appeared in
    s.note = muts => {
      for (const t of new Set(muts.map(m => m.target))) {
        const n = (s.batches.get(t) || 0) + 1;
        s.batches.set(t, n);
        if (n < NOISY_BATCHES) s.last = performance.now();
      }
      if (!s.reacted) {
        for (const m of muts) {
          if (m.type !== 'attributes' && (s.batches.get(m.target) || 0) < NOISY_BATCHES) { s.reacted = true; break; }
        }
      }
    };
    s.obs = new MutationObserver(s.note);
    s.obs.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    settling = s;
    return true;
  }
  function settlePoll() {
    const s = settling;
    if (!s) return { quietMs: 1e9 };
    s.note(s.obs.takeRecords()); // changes not delivered to the observer yet
    return { quietMs: performance.now() - s.last };
  }
  function settleEnd() {
    let changed = false;
    if (settling) {
      settling.note(settling.obs.takeRecords());
      changed = settling.batches.size > 0;
      settling.obs.disconnect();
      settling = null;
    }
    unstick();
    return watchReport(changed);
  }

  // ------------------------------------------------------------ text input
  function deepActive() {
    let a = document.activeElement;
    for (let guard = 0; a && guard < 20; guard++) {
      const sr = a.openOrClosedShadowRoot || a.shadowRoot;
      if (sr && sr.activeElement) { a = sr.activeElement; continue; }
      if (a.tagName === 'IFRAME') {
        try {
          const d = a.contentDocument;
          if (d && d.activeElement && d.activeElement !== d.body) { a = d.activeElement; continue; }
        } catch (e) { /* cross-origin */ }
      }
      break;
    }
    return a || document.body;
  }

  // When focus is inside a cross-origin frame, the forward answer for it.
  function focusedFrame() {
    const a = deepActive();
    if (!a || !isCrossFrame(a)) return null;
    const frameId = frameIdOf(a);
    return frameId > 0 ? { __forward: { frameId } } : null;
  }

  const TEXT_INPUT_TYPES = new Set(['text', 'search', 'email', 'url', 'tel', 'number', 'password', '']);
  function isTextField(el) {
    return el && ((el.tagName === 'INPUT' && TEXT_INPUT_TYPES.has(el.type)) || el.tagName === 'TEXTAREA');
  }
  function isEditable(el) {
    return el && (isTextField(el) || el.isContentEditable);
  }
  function guardPassword(el) {
    if (el && el.tagName === 'INPUT' && el.type === 'password') {
      throw new Error('This is a password field. Passwords are typed by the user, not by Claude.');
    }
  }

  function insertText(el, text) {
    const doc = el.ownerDocument;
    let ok = false;
    try { ok = doc.execCommand('insertText', false, text); } catch (e) { ok = false; }
    if (ok) return;
    if (isTextField(el)) {
      const s = el.selectionStart ?? el.value.length;
      const e = el.selectionEnd ?? el.value.length;
      el.value = el.value.slice(0, s) + text + el.value.slice(e);
      try { el.setSelectionRange(s + text.length, s + text.length); } catch (err) { /* number inputs */ }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: text, inputType: 'insertText' }));
    } else {
      const sel = doc.getSelection();
      if (sel && sel.rangeCount) {
        const r = sel.getRangeAt(0);
        r.deleteContents();
        r.insertNode(doc.createTextNode(text));
        r.collapse(false);
      } else {
        el.appendChild(doc.createTextNode(text));
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: text, inputType: 'insertText' }));
    }
  }

  // Select everything in a contenteditable. Not execCommand('selectAll'): with
  // no caret in the editor yet (the first focus in Claude's background window
  // sets none) Firefox selects the whole page BODY, and the delete or typing
  // that follows is refused. Seen live on Quill: the first clear after a load
  // removed nothing and the call took 5-7 s.
  function selectAllIn(el) {
    const doc = el.ownerDocument;
    let host = el;
    while (host.parentElement && host.parentElement.isContentEditable) host = host.parentElement;
    const sel = doc.getSelection();
    try {
      const r = doc.createRange();
      r.selectNodeContents(host);
      sel.removeAllRanges();
      sel.addRange(r);
    } catch (e) {
      doc.execCommand('selectAll');
    }
  }

  // Where a caret at the end of an editor goes: the end of its last text, or
  // inside its last empty block (<p><br></p>). Not "after the last child of
  // the editor": typing there made a paragraph per character in Quill.
  function endPoint(el) {
    let n = el;
    while (n.nodeType === 1 && n.lastChild) {
      const c = n.lastChild;
      if (c.nodeName === 'BR') return [n, n.childNodes.length - 1];
      if (c.nodeType === 1 && !c.isContentEditable) return [n, n.childNodes.length];
      n = c;
    }
    return n.nodeType === 3 ? [n, n.length] : [n, 0];
  }

  // Whether the selection reaches from the editor's first text to its last.
  function coversAll(el) {
    let host = el;
    while (host.parentElement && host.parentElement.isContentEditable) host = host.parentElement;
    const w = host.ownerDocument.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    let first = null, last = null;
    for (let n = w.nextNode(); n; n = w.nextNode()) { if (n.data.trim()) { first = first || n; last = n; } }
    if (!first) return true;
    const sel = host.ownerDocument.getSelection();
    try { return !!(sel && sel.rangeCount && !sel.isCollapsed && sel.containsNode(first, true) && sel.containsNode(last, true)); } catch (e) { return true; }
  }

  // The caret inside a contenteditable, or a collapsed range at its end when the
  // document has none there (Claude's background window: getSelection() is
  // empty, so execCommand did nothing and line breaks were lost).
  function caretIn(el) {
    const doc = el.ownerDocument;
    const sel = doc.getSelection();
    if (sel && sel.rangeCount && el.contains(sel.getRangeAt(0).startContainer)) return sel.getRangeAt(0);
    const r = doc.createRange();
    r.selectNodeContents(el);
    r.collapse(false);
    if (sel) { try { sel.removeAllRanges(); sel.addRange(r); } catch (e) { /* no selection API here */ } }
    return r;
  }

  // Enter (paragraph) or shift+Enter (line break) in a contenteditable whose
  // page did not handle the key itself (editors such as desk's do).
  function lineBreak(el, paragraph) {
    const doc = el.ownerDocument;
    caretIn(el);
    let ok = false;
    try { ok = doc.execCommand(paragraph ? 'insertParagraph' : 'insertLineBreak'); } catch (e) { ok = false; }
    if (ok) return;
    const r = caretIn(el);
    r.deleteContents();
    const br = doc.createElement('br');
    r.insertNode(br);
    r.setStartAfter(br);
    r.collapse(true);
    const sel = doc.getSelection();
    if (sel) { try { sel.removeAllRanges(); sel.addRange(r); } catch (e) { /* ignore */ } }
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: paragraph ? 'insertParagraph' : 'insertLineBreak' }));
  }

  // ------------------------------------------------------------ change events
  // A browser fires "change" when a text field the user edited loses focus
  // (or on Enter in an input). It does not after synthetic or scripted edits,
  // and some apps only commit a field on "change" (fxreplay's stop loss and
  // take profit: the value showed, the order kept the old one). So fields
  // edited here get that change event when they lose focus, unless the
  // browser fired its own.
  const edited = new WeakMap(); // field -> { start, off }
  function markEdited(el) {
    if (!isTextField(el) || edited.has(el)) return;
    const rec = { start: el.value };
    const onChange = () => rec.off();
    const onBlur = () => { rec.off(); fireChange(el, rec.start); };
    rec.off = () => {
      edited.delete(el);
      el.removeEventListener('change', onChange, true);
      el.removeEventListener('blur', onBlur, true);
    };
    el.addEventListener('change', onChange, true);
    el.addEventListener('blur', onBlur, true);
    edited.set(el, rec);
  }
  function fireChange(el, start) {
    if (el.value !== start) el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  // Enter in an edited input: change now, as browsers do before submitting.
  function commitEdited(el) {
    const rec = edited.get(el);
    if (!rec) return;
    rec.off();
    fireChange(el, rec.start);
  }

  // ------------------------------------------------------------ keystrokes
  const PUNCT_CODES = { '.': 190, ',': 188, '-': 189, '=': 187, ';': 186, "'": 222, '/': 191, '\\': 220, '[': 219, ']': 221, '`': 192 };
  const SHIFTED = '~!@#$%^&*()_+{}|:"<>?';
  // The key event fields for one typed character.
  function charKey(ch) {
    if (ch === '\n') return { key: 'Enter', code: 'Enter', keyCode: 13, charCode: 13, mods: {}, printable: false };
    if (ch === ' ') return { key: ' ', code: 'Space', keyCode: 32, charCode: 32, mods: {}, printable: true };
    const up = ch.toUpperCase();
    let code = '', keyCode = 0;
    if (/^[A-Za-z]$/.test(ch)) { code = 'Key' + up; keyCode = up.charCodeAt(0); }
    else if (/^[0-9]$/.test(ch)) { code = 'Digit' + ch; keyCode = ch.charCodeAt(0); }
    else if (PUNCT_CODES[ch]) keyCode = PUNCT_CODES[ch];
    const shift = (/^[A-Z]$/.test(ch)) || SHIFTED.includes(ch);
    return { key: ch, code, keyCode, charCode: ch.codePointAt(0), mods: shift ? { shiftKey: true } : {}, printable: true };
  }

  // Types like a keyboard: keydown, keypress, then the text unless the page
  // cancelled the key (input masks and number fields such as PrimeNG's
  // InputNumber insert the character themselves on keypress), then keyup.
  // Very long text goes in as one insert, framed by a single key event pair.
  const KEYSTROKE_MAX = 300;
  // async: an editor that keeps its own document (Lexical) commits each edit
  // in a microtask. Typed in one synchronous run, every character after the
  // first was lost: 9 of 9 in 0.1.33 and 0.1.34, reproduced by hand, and gone
  // with one "await" per character (which lets the page's microtasks run).
  async function typeInto(el, text) {
    const chars = [...text];
    if (chars.length > KEYSTROKE_MAX) {
      const k = charKey(chars[chars.length - 1]);
      kb(el, 'keydown', k);
      insertText(el, text);
      kb(el, 'keyup', k);
      return el;
    }
    for (const ch of chars) {
      const k = charKey(ch);
      let go = kb(el, 'keydown', k);
      // If the keydown moved focus to another field, the rest goes there.
      const now = deepActive();
      if (now && now !== el && isEditable(now)) {
        guardPassword(now);
        el = now;
        markEdited(el);
      }
      if (go) go = kb(el, 'keypress', k);
      if (go && !(ch === '\n' && el.tagName === 'INPUT')) insertText(el, ch);
      kb(el, 'keyup', k);
      if (!isTextField(el)) await null;
    }
    return el;
  }

  // type {paste}: the text arrives as one paste event, as Ctrl+V would bring
  // it, with html as its rich version. Rich editors (ProseMirror, Slate,
  // Quill, Gmail) build paragraphs, bold and lists from a paste themselves;
  // typed key by key, or filled by script, they produced doubled blank lines
  // and literal ** marks. When the page leaves the paste alone, the text is
  // inserted here (html as HTML in a contenteditable).
  // Editors that keep their own document: HTML forced into their DOM is not in
  // that document, and broke Slate on the next key (0.1.28 live check).
  const MODEL_EDITOR = '[data-slate-editor], .ProseMirror, [data-lexical-editor], .ql-editor, .ck-editor__editable, [data-contents], .cm-content';
  const editorText = el => (isTextField(el) ? el.value : el.textContent || '');
  async function pasteInto(el, text, html) {
    const doc = el.ownerDocument;
    const win = doc.defaultView || window;
    if (!isTextField(el)) caretIn(el);
    // What editors read from a paste: getData, types, files, items. A real
    // DataTransfer filled here hides its data from the page (it belongs to the
    // add-on), so the page gets a stand-in; constructor.name is what Slate
    // checks before it reads one.
    const data = html ? { 'text/plain': text, 'text/html': html } : { 'text/plain': text };
    const standIn = () => cloneInto({
      getData(type) { const k = String(type).toLowerCase(); return data[k === 'text' ? 'text/plain' : k] || ''; },
      setData() {}, clearData() {},
      types: Object.keys(data), files: [], items: [], dropEffect: 'none', effectAllowed: 'uninitialized',
      constructor: { name: 'DataTransfer' },
    }, win, { cloneFunctions: true });
    const before = editorText(el);
    const changed = tries => settle(() => editorText(el) !== before, tries * 40);
    const model = !isTextField(el) && !!(el.closest && el.closest(MODEL_EDITOR));
    let handled = false;
    try {
      // Firefox's ClipboardEvent makes its own DataTransfer (filled from the
      // non-standard data/dataType, one type, read-only) and ignores a
      // clipboardData passed in.
      const ev = new win.ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, dataType: 'text/plain', data: text });
      if (html) {
        const cd = standIn();
        Object.defineProperty(ev.wrappedJSObject, 'clipboardData', { configurable: true, enumerable: true, get: exportFunction(() => cd, win) });
      }
      handled = !el.dispatchEvent(ev);
    } catch (e) { handled = false; }
    // Chatwoot's note box took a paste of bold text and a list as plain
    // paragraphs, and the reply said only that the page took it (0.1.35 live
    // check): name what the editor left out.
    const lost = () => {
      if (!html) return '';
      const kinds = [['strong, b', 'bold'], ['em, i', 'italic'], ['a[href]', 'links'], ['li', 'lists'], ['h1, h2, h3, h4, h5, h6', 'headings'], ['code', 'code']];
      let asked;
      // DOMParser, not innerHTML: an innerHTML assignment is an AMO linter
      // warning that sent 0.1.36 to manual review. The parsed document is inert.
      try { asked = new DOMParser().parseFromString(String(html), 'text/html'); } catch (e) { return ''; }
      const gone = kinds.filter(([sel]) => asked.querySelector(sel) && !el.querySelector(sel)).map(k => k[1]);
      return gone.length ? `; but the editor kept no ${gone.join(', ')}: it took the text only (use its own buttons or markdown for the formatting)` : '';
    };
    if (handled && await changed(8)) return 'the page took the paste' + lost();
    if (handled || model) {
      // Slate in Firefox leaves the paste event alone and takes the paste from
      // the beforeinput event a real paste causes next.
      let took = false;
      try {
        const bi = new win.InputEvent('beforeinput', { bubbles: true, cancelable: true, composed: true, inputType: 'insertFromPaste' });
        const dt = standIn();
        Object.defineProperty(bi.wrappedJSObject, 'dataTransfer', { configurable: true, enumerable: true, get: exportFunction(() => dt, win) });
        took = !el.dispatchEvent(bi);
      } catch (e) { took = false; }
      if (await changed(took ? 8 : 2)) return 'the editor took it as a paste input event' + lost();
      if (handled) {
        throw new Error(`${label(el)} handled the paste, but its text did not change: this editor does not take a scripted paste. ` +
          'Nothing was inserted. Type the text without paste (and without html), or use the editor\'s own buttons for the formatting.');
      }
    }
    if (html && !isTextField(el) && !model) {
      let ok = false;
      try { ok = doc.execCommand('insertHTML', false, html); } catch (e) { ok = false; }
      if (ok) return 'inserted as HTML';
    }
    insertText(el, text);
    if (model && html) return 'inserted as text, html left out: the editor did not take the paste';
    return html && isTextField(el) ? 'a plain text field: inserted as text, html left out' : 'inserted as text';
  }

  async function type({ text, ref, clear, paste, html }) {
    if (text == null) throw new Error('text is required');
    let el;
    if (ref) {
      el = byRef(ref);
      guardPassword(el);
      reveal(el);
      moveFocus(el);
      if (isTextField(el)) {
        try { el.setSelectionRange(el.value.length, el.value.length); } catch (e) { /* ignore */ }
      }
    } else {
      const fw = focusedFrame();
      if (fw) return fw;
      el = deepActive();
    }
    guardPassword(el);
    if (!isEditable(el)) {
      throw new Error(`The focused element ${el ? label(el) : '(none)'} is not a text field. Click a field first or pass its ref.`);
    }
    const why = blocked(el, 'edit');
    if (why) {
      throw new Error(`${label(el)} is ${why}: a user could not type there. Pick another field (find lists them)` +
        (why === 'read-only' ? '; if the page fills this one itself (a date picker), use its control, or form_input to set the value.' : ', or do what the page asks to enable it.'));
    }
    watchStart();
    markEdited(el);
    const s = String(text);
    const wipe = clear === true || clear === 'true';
    if (wipe) {
      if (isTextField(el)) {
        try { el.setSelectionRange(0, el.value.length); } catch (e) { el.select(); }
      } else {
        selectAllIn(el);
      }
      // Typing replaces the selection; with nothing to type, delete it.
      if (!s) el.ownerDocument.execCommand('delete');
    }
    // Typing needs a caret in the editor. A focus() in Claude's background
    // window sets none, and without one Firefox put each character in a new
    // paragraph (Quill), lost all but the first (Lexical), or the editor used
    // its own caret at the start (Slate, CKEditor 5): 0.1.33 live check. With
    // a ref the caret goes to the end, as in a text field; without one it
    // stays where it is. Then the editor gets a turn to take it in.
    if (!wipe && !isTextField(el) && el.isContentEditable) {
      const sel = el.ownerDocument.getSelection();
      const inside = !!(sel && sel.rangeCount && el.contains(sel.anchorNode));
      if (sel && (ref || !inside)) {
        try {
          await macro(); // an editor that sets its own caret on focus goes first
          const [n, o] = endPoint(el);
          const moved = !(sel.rangeCount && sel.isCollapsed && sel.anchorNode === n && sel.anchorOffset === o);
          sel.collapse(n, o);
          await macro();
          await macro();
          // Slate takes a caret move in a throttled selectionchange handler: a
          // page timer, which Firefox stretches to about 1 s in a hidden tab.
          // Typed before it ran, the text went to Slate's old caret (the start
          // after its autofocus, or where the last call typed): 3 of 3 in a
          // hidden tab, 0.1.39 live check; reproduced on slatejs.org, where
          // letting the page's timers run first fixed it. A page timer past
          // Slate's 100 ms window runs after its handler, visible or hidden
          // (there both are stretched to the same ~1 s tick). Slate only, and
          // only when the caret really moved: other editors took the caret
          // at once in every live check.
          if (moved && el.closest && el.closest('[data-slate-editor]')) {
            await Promise.race([new Promise(res => setTimeout(res, 120)), nap(1500)]);
            await macro();
          }
        } catch (e) { /* no selection API here */ }
      }
    }
    // The start of the old text, to say "replacing" only when it is gone.
    const oldText = wipe && !isTextField(el) ? (el.textContent || '').trim().slice(0, 40) : '';
    const keptNote = () => (oldText.length >= 4 && (el.textContent || '').includes(oldText) && !s.includes(oldText)
      ? '. Its old text is STILL there: the editor did not take the clear. Call this again, or select the text in the editor and delete it with key first.' : '');
    // An editor that keeps its own document (Lexical) redraws a moment after
    // the edit: read at once, its old text was still in the DOM and the reply
    // said STILL there with the editor already holding only the new text
    // (5 of 5, 0.1.30 live check). So a "still there" is looked at again.
    const tick = nap;
    const keptLater = async () => { await settle(() => !keptNote()); return keptNote(); };
    if (paste === true || paste === 'true' || (html != null && html !== '')) {
      const go = async cleared => {
        const how = await pasteInto(el, s, html == null ? '' : String(html));
        // Say "replacing" only when it did: Quill and CKEditor 5 kept their
        // old text on the first call and the reply claimed otherwise.
        const kept = wipe && !cleared ? await keptLater() : '';
        return `Pasted ${s.length} chars into ${label(el)}${wipe && !kept ? ', replacing its text' : ''} (${how})${kept}`;
      };
      if (!wipe || isTextField(el) || !s) return go(true);
      // An editor that keeps its own document (ProseMirror, Lexical) pastes at
      // ITS selection, which has not followed the select-all yet: the paste
      // landed after the old text (seen live, 0.1.26). So the old text is
      // deleted first, and the editor gets a moment to take that in. Quill and
      // CKEditor 5 also delete at their own selection, which right after the
      // first focus is not the select-all yet: select again, wait, delete.
      const empty = () => !(el.textContent || '').replace(/[\s\u200b\ufeff]/g, '');
      return (async () => {
        el.ownerDocument.execCommand('delete');
        await tick(60);
        for (let i = 0; i < 2 && !empty(); i++) {
          moveFocus(el);
          selectAllIn(el);
          await tick(80);
          el.ownerDocument.execCommand('delete');
          await tick(80);
        }
        return go(empty());
      })();
    }
    el = (await typeInto(el, s)) || el;
    let tail = '';
    if (isTextField(el) && s && !el.value.includes(s.replace(/\n/g, el.tagName === 'INPUT' ? '' : '\n'))) {
      tail = ` (the field now reads ${q(clean(el.value, 80))}: the page reformatted or refused part of it)`;
    }
    // Read back: an editor must show what was typed (its longest word). One
    // that swallowed the keys said "Typed" all the same.
    const word = isTextField(el) ? '' : (s.match(/[\p{L}\p{N}]{2,}/gu) || []).sort((a, b) => b.length - a.length)[0] || '';
    const shown = () => !word || !el.isConnected || (el.textContent || '').toLowerCase().includes(word.toLowerCase());
    const typed = (kept, miss) => `Typed ${s.length} chars into ${label(el)}${wipe && !kept ? ', replacing its text' : ''}${tail}${kept}${miss}`;
    // An editor that keeps its own document redraws after the keys: what it
    // shows right now is not yet its answer, so it is read one moment later.
    const model = !isTextField(el) && !!(el.closest && el.closest(MODEL_EDITOR));
    if (!model && !(wipe && keptNote()) && shown()) return typed('', '');
    return (async () => {
      if (model) await tick(40);
      const kept = wipe ? await keptLater() : '';
      const miss = await settle(shown) ? '' : `. The editor does NOT show ${q(word)} after the typing: it did not take the keys. Read the field before going on; try paste: true, or click into it first.`;
      return typed(kept, miss);
    })();
  }

  const KEYS = {
    enter: ['Enter', 'Enter', 13], return: ['Enter', 'Enter', 13], tab: ['Tab', 'Tab', 9],
    escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27],
    backspace: ['Backspace', 'Backspace', 8], delete: ['Delete', 'Delete', 46], del: ['Delete', 'Delete', 46],
    space: [' ', 'Space', 32], arrowup: ['ArrowUp', 'ArrowUp', 38], up: ['ArrowUp', 'ArrowUp', 38],
    arrowdown: ['ArrowDown', 'ArrowDown', 40], down: ['ArrowDown', 'ArrowDown', 40],
    arrowleft: ['ArrowLeft', 'ArrowLeft', 37], left: ['ArrowLeft', 'ArrowLeft', 37],
    arrowright: ['ArrowRight', 'ArrowRight', 39], right: ['ArrowRight', 'ArrowRight', 39],
    home: ['Home', 'Home', 36], end: ['End', 'End', 35], pageup: ['PageUp', 'PageUp', 33], pagedown: ['PageDown', 'PageDown', 34],
  };
  for (let i = 1; i <= 12; i++) KEYS['f' + i] = ['F' + i, 'F' + i, 111 + i];

  function parseCombo(combo) {
    const parts = combo.split('+');
    const raw = parts.pop() || '+';
    const mods = parseMods(parts.join('+'));
    const k = KEYS[raw.toLowerCase()];
    if (k) return { key: k[0], code: k[1], keyCode: k[2], mods, printable: k[0] === ' ' };
    if ([...raw].length === 1) {
      const up = raw.toUpperCase();
      const code = /[A-Z]/.test(up) ? 'Key' + up : /[0-9]/.test(raw) ? 'Digit' + raw : '';
      return { key: mods.shiftKey ? up : raw, code, keyCode: up.charCodeAt(0), mods, printable: true };
    }
    return { key: raw, code: raw, keyCode: 0, mods, printable: false };
  }

  // keyCode, charCode and which are legacy fields many widgets still read
  // (PrimeNG: event.which || event.keyCode on keypress). Firefox takes keyCode
  // and charCode from the init dictionary; if an engine ignores them for
  // synthetic events, they are set as own properties the page can read.
  function kb(target, type, k) {
    const press = type === 'keypress';
    const keyCode = press ? (k.printable ? 0 : k.keyCode) : k.keyCode;
    const charCode = press ? (k.charCode || (k.printable ? k.key.codePointAt(0) : k.keyCode === 13 ? 13 : 0)) : 0;
    const ev = new KeyboardEvent(type, {
      key: k.key, code: k.code, keyCode, charCode,
      bubbles: true, cancelable: true, composed: true, ...k.mods,
    });
    const which = press ? (charCode || keyCode) : keyCode;
    for (const [name, v] of [['keyCode', keyCode], ['charCode', charCode], ['which', which]]) {
      if (v && ev[name] !== v) {
        try { Object.defineProperty(ev.wrappedJSObject || ev, name, { value: v, configurable: true }); } catch (e) { /* ignore */ }
      }
    }
    return target.dispatchEvent(ev);
  }

  function focusables() {
    const sel = 'a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"]),[contenteditable=""],[contenteditable="true"]';
    return [...document.querySelectorAll(sel)].filter(isVisible);
  }

  function scrollPage(dy) {
    const before = window.scrollY;
    window.scrollBy({ top: dy, behavior: 'instant' });
    if (window.scrollY === before) {
      const t = scrollableAncestor(deepElementFromPoint(innerWidth / 2, innerHeight / 2).el, 'y');
      if (t) t.scrollBy({ top: dy, behavior: 'instant' });
    }
  }

  function defaultAction(t, k) {
    const ctrl = k.mods.ctrlKey || k.mods.metaKey;
    const name = k.key;
    if (ctrl && name.toLowerCase() === 'a') {
      if (isTextField(t)) t.select(); else if (t.isContentEditable) selectAllIn(t); else t.ownerDocument.execCommand('selectAll');
      return;
    }
    // The page got the key events (its own shortcuts work); only a browser
    // shortcut's effect (ctrl+t, alt+Left, …) cannot be reproduced.
    if (ctrl || k.mods.altKey) return 'sent to the page, which did not cancel it; if this is a Firefox shortcut, Firefox itself does not run it';
    if (isRange(t)) {
      // A native slider's keys: a step, a tenth (Page), or the ends.
      const min = t.min === '' ? 0 : Number(t.min), max = t.max === '' ? 100 : Number(t.max);
      const step = t.step === 'any' ? (max - min) / 100 : (Number(t.step) || 1);
      const v = Number(t.value);
      const to = { ArrowRight: v + step, ArrowUp: v + step, ArrowLeft: v - step, ArrowDown: v - step,
        PageUp: v + Math.max(step, (max - min) / 10), PageDown: v - Math.max(step, (max - min) / 10), Home: min, End: max }[name];
      if (to != null) {
        if (setRange(t, to)) t.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }
    }
    const editable = isEditable(t);
    switch (name) {
      case 'Enter':
        if (t.tagName === 'TEXTAREA') return insertText(t, '\n');
        if (t.isContentEditable) { lineBreak(t, !k.mods.shiftKey); return; }
        if (t.tagName === 'INPUT' && t.form) {
          const f = t.form;
          if (typeof f.requestSubmit === 'function') f.requestSubmit(); else f.submit();
          return;
        }
        if (t.tagName === 'A' || t.tagName === 'BUTTON' || t.tagName === 'SUMMARY' || /button|link|menuitem|tab|option/.test(t.getAttribute('role') || '')) t.click();
        return;
      case 'Tab': {
        const list = focusables();
        if (!list.length) return;
        const i = list.indexOf(t);
        const next = k.mods.shiftKey ? list[(i <= 0 ? list.length : i) - 1] : list[(i + 1) % list.length];
        moveFocus(next);
        return;
      }
      case 'Backspace':
        if (editable) t.ownerDocument.execCommand('delete');
        return;
      case 'Delete':
        if (editable) t.ownerDocument.execCommand('forwardDelete');
        return;
      case ' ':
        if (editable) return insertText(t, ' ');
        if (t.tagName === 'BUTTON' || (t.tagName === 'INPUT' && /checkbox|radio|button|submit/.test(t.type)) || /button|checkbox|switch/.test(t.getAttribute('role') || '')) { t.click(); return; }
        scrollPage(innerHeight * 0.85);
        return;
      case 'ArrowDown': case 'ArrowUp':
        if (t.tagName === 'SELECT') {
          const d = name === 'ArrowDown' ? 1 : -1;
          t.selectedIndex = Math.max(0, Math.min(t.options.length - 1, t.selectedIndex + d));
          t.dispatchEvent(new Event('input', { bubbles: true }));
          t.dispatchEvent(new Event('change', { bubbles: true }));
          return;
        }
        if (!editable) scrollPage(name === 'ArrowDown' ? 60 : -60);
        return;
      case 'PageDown': if (!editable) scrollPage(innerHeight * 0.85); return;
      case 'PageUp': if (!editable) scrollPage(-innerHeight * 0.85); return;
      case 'Home': if (!editable) window.scrollTo({ top: 0, behavior: 'instant' }); return;
      case 'End': if (!editable) window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }); return;
      default:
        if (k.printable && editable) return insertText(t, name);
    }
  }

  // keepWatch: a later step of a key repeat driven by background.js (with a
  // delay between presses), which continues the first step's change report.
  async function key({ keys, repeat = 1, dialog, keepWatch }) {
    if (!keys) throw new Error('keys is required, e.g. "Enter" or "ctrl+a Backspace"');
    const combos = String(keys).trim().split(/\s+/);
    const n = Math.max(1, Math.min(Number(repeat) || 1, 100));
    const notes = new Set();
    const fw = focusedFrame();
    if (fw) return fw;
    let t = deepActive();
    if (!(keepWatch && watch)) watchStart(dialog);
    for (let r = 0; r < n; r++) {
      for (const c of combos) {
        t = deepActive();
        if (t && t.tagName === 'INPUT' && t.type === 'password' && parseCombo(c).printable) {
          throw new Error('This is a password field. Passwords are typed by the user, not by Claude.');
        }
        const k = parseCombo(c);
        const editing = k.printable || k.key === 'Backspace' || k.key === 'Delete';
        if (editing && !(k.mods.ctrlKey || k.mods.metaKey || k.mods.altKey)) markEdited(t);
        const chord = k.mods.ctrlKey || k.mods.metaKey || k.mods.altKey;
        let go = kb(t, 'keydown', k);
        // An editor that cancels ctrl+a to select by itself: Lexical then held
        // one block of seven (3 of 3, 0.1.30 live check). Once it has had its
        // turn, what it left out is selected for it.
        if (!go && (k.mods.ctrlKey || k.mods.metaKey) && k.key.toLowerCase() === 'a' && t && t.isContentEditable) {
          await nap(40);
          if (t.isConnected && !coversAll(t)) selectAllIn(t);
        }
        // The keydown handler may have moved focus (TradingView opens its
        // interval box on "1" and focuses it): like a browser, the keypress
        // and the text go to the element focused now.
        const now = deepActive();
        if (now && now !== t) {
          if (now.tagName === 'INPUT' && now.type === 'password' && k.printable) {
            throw new Error('This is a password field. Passwords are typed by the user, not by Claude.');
          }
          t = now;
          if (editing && !chord) markEdited(t);
        }
        // Browsers send no keypress for ctrl/alt/meta chords.
        if (go && !chord && (k.printable || k.key === 'Enter')) go = kb(t, 'keypress', k);
        if (k.key === 'Enter' && t.tagName === 'INPUT') commitEdited(t);
        if (go) {
          const note = defaultAction(t, k);
          if (note) notes.add(`${c}: ${note}`);
        }
        kb(deepActive(), 'keyup', k);
      }
    }
    return `Pressed ${keys}${n > 1 ? ' x' + n : ''} on ${label(t)}` + (notes.size ? ` (${[...notes].join('; ')})` : '');
  }

  // ------------------------------------------------------------ scroll
  function scrollableAncestor(el, axis) {
    for (let e = el; e && e.nodeType === 1; e = e.parentElement || (e.getRootNode && e.getRootNode().host)) {
      if (e === document.body || e === document.documentElement) return null;
      const cs = getComputedStyle(e);
      const ov = axis === 'x' ? cs.overflowX : cs.overflowY;
      const can = axis === 'x' ? e.scrollWidth > e.clientWidth + 1 : e.scrollHeight > e.clientHeight + 1;
      if (can && /(auto|scroll|overlay)/.test(ov)) return e;
    }
    return null;
  }

  function scroll({ direction, amount = 3, coordinate, ref }) {
    if (ref && !direction) {
      const el = byRef(ref);
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      return `Scrolled ${label(el)} into view`;
    }
    const dir = String(direction || 'down').toLowerCase();
    const px = Math.max(1, Number(amount) || 3) * 100;
    const dx = dir === 'left' ? -px : dir === 'right' ? px : 0;
    const dy = dir === 'up' ? -px : dir === 'down' ? px : 0;
    const axis = dx ? 'x' : 'y';
    let target = null;
    let at0 = null, under = null;
    if (ref) {
      under = byRef(ref);
      const c = centerOf(under);
      at0 = [c.x, c.y];
      target = scrollableAncestor(under, axis) || null;
    } else if (Array.isArray(coordinate)) {
      at0 = coordinate.map(Number);
      const hit = deepElementFromPoint(at0[0], at0[1]);
      if (hit.frame) return forward(hit.frame);
      under = hit.el;
      target = scrollableAncestor(hit.el, axis);
    }
    // At a point, a mouse wheel goes to the page first: maps and charts zoom
    // or pan on it and cancel it. Only an uncancelled wheel scrolls.
    if (under) {
      const wheel = new WheelEvent('wheel', {
        deltaX: dx, deltaY: dy, deltaMode: 0, clientX: at0[0], clientY: at0[1],
        bubbles: true, cancelable: true, composed: true,
      });
      if (!under.dispatchEvent(wheel)) {
        return `Sent a wheel ${dir} (${px}px) at ${at(at0[0], at0[1])} to ${label(under)}; the page handled it (zoom, pan or carousel), so nothing was scrolled`;
      }
    }
    // Reports the distance actually moved (virtualised lists can stop short).
    const moved = (el, b) => Math.round(axis === 'x' ? el.scrollLeft - b : el.scrollTop - b);
    if (target) {
      const b = axis === 'x' ? target.scrollLeft : target.scrollTop;
      target.scrollBy({ left: dx, top: dy, behavior: 'instant' });
      const m = moved(target, b);
      return `Scrolled ${dir} ${Math.abs(m)}px${Math.abs(m) !== px ? ` (asked ${px})` : ''} inside ${label(target)} (now ${Math.round(target.scrollTop)}/${target.scrollHeight - target.clientHeight})`;
    }
    const before = [window.scrollX, window.scrollY];
    window.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    if (window.scrollX === before[0] && window.scrollY === before[1]) {
      const inner = scrollableAncestor(deepElementFromPoint(innerWidth / 2, innerHeight / 2).el, axis);
      if (inner) {
        const b = axis === 'x' ? inner.scrollLeft : inner.scrollTop;
        inner.scrollBy({ left: dx, top: dy, behavior: 'instant' });
        const m = moved(inner, b);
        return `Page itself does not scroll; scrolled ${dir} ${Math.abs(m)}px inside ${label(inner)}`;
      }
      return `Scrolled ${dir}: already at the edge (scrollY ${Math.round(window.scrollY)})`;
    }
    const m = Math.round(axis === 'x' ? window.scrollX - before[0] : window.scrollY - before[1]);
    return `Scrolled ${dir} ${Math.abs(m)}px${Math.abs(m) !== px ? ` (asked ${px})` : ''} (scrollY ${Math.round(window.scrollY)} of ${document.documentElement.scrollHeight - innerHeight})`;
  }

  // ------------------------------------------------------------ drag
  // Press at the start (ref or coordinate), move in steps, release at the end
  // (to or to_ref): sliders, chart drawing and panning, map panning, sortable
  // lists. Pointer capture is emulated (see mouse()). Elements with
  // draggable="true" also get HTML drag-and-drop events with one DataTransfer.
  function drag({ ref, coordinate, to, to_ref, steps = 10, modifiers }) {
    let el, x0, y0;
    if (ref) { el = byRef(ref); ({ x: x0, y: y0 } = centerOf(el)); }
    else if (Array.isArray(coordinate)) {
      [x0, y0] = coordinate.map(Number);
      const hit = deepElementFromPoint(x0, y0);
      if (hit.frame) throw new Error('drag inside a cross-origin frame is not supported yet; use a coordinate outside it.');
      el = hit.el;
      if (!el) throw new Error(`Nothing at ${at(x0, y0)}.`);
    } else throw new Error('Pass ref or coordinate for the start.');
    let x1, y1;
    if (to_ref) ({ x: x1, y: y1 } = centerOf(byRef(to_ref), false));
    else if (Array.isArray(to)) [x1, y1] = to.map(Number);
    else throw new Error('Pass to ([x, y]) or to_ref for the end.');
    const n = Math.max(1, Math.min(Number(steps) || 10, 100));
    const mods = parseMods(modifiers);
    watchStart();
    const ctl = controlOf(el);
    watch.clicked = { el: ctl, before: stateOf(ctl), wasBusy: isBusy(ctl) };
    const rangeStart = isRange(el) ? el.value : null;
    mouse(el, 'pointerover', x0, y0, mods);
    mouse(el, 'pointermove', x0, y0, mods);
    mouse(el, 'mousemove', x0, y0, mods);
    mouse(el, 'pointerdown', x0, y0, { ...mods, button: 0, buttons: 1, detail: 1 });
    mouse(el, 'mousedown', x0, y0, { ...mods, button: 0, buttons: 1, detail: 1 });
    const dnd = el.closest && el.closest('[draggable="true"]');
    let dt = null, started = false, over = null;
    const dragEvent = (target, type, x, y) => target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, dataTransfer: dt, ...mods }));
    if (dnd) {
      try { dt = new DataTransfer(); } catch (e) { dt = null; }
      started = dragEvent(dnd, 'dragstart', x0, y0);
    }
    let last = el;
    for (let i = 1; i <= n; i++) {
      const x = x0 + (x1 - x0) * i / n, y = y0 + (y1 - y0) * i / n;
      const t = deepElementFromPoint(x, y).el || last;
      last = t;
      mouse(t, 'pointermove', x, y, { ...mods, buttons: 1 });
      if (isRange(el)) rangeAt(el, x, y); // a native slider follows the pointer
      mouse(t, 'mousemove', x, y, { ...mods, buttons: 1 });
      if (dnd && started) {
        if (t !== over) { if (over) dragEvent(over, 'dragleave', x, y); dragEvent(t, 'dragenter', x, y); over = t; }
        dragEvent(t, 'dragover', x, y);
      }
    }
    if (dnd && started && over) dragEvent(over, 'drop', x1, y1);
    if (dnd && started) dragEvent(dnd, 'dragend', x1, y1);
    mouse(last, 'pointerup', x1, y1, { ...mods, button: 0 });
    mouse(last, 'mouseup', x1, y1, { ...mods, button: 0 });
    if (isRange(el) && el.value !== rangeStart) el.dispatchEvent(new Event('change', { bubbles: true }));
    return { text: `Dragged ${label(el)} from ${at(x0, y0)} to ${at(x1, y1)} in ${n} steps, released on ${label(last)}${dnd ? (started ? ' (HTML drag-and-drop)' : ' (the page cancelled dragstart)') : ''}`, pos: [x0, y0] };
  }

  // ------------------------------------------------------------ forms
  function truthy(v) {
    return v === true || v === 1 || /^(true|on|yes|checked|1)$/i.test(String(v));
  }

  function formInput({ ref, value }) {
    const el = byRef(ref);
    guardPassword(el);
    const why = blocked(el, 'set');
    if (why) throw new Error(`${label(el)} is ${why}: a user could not change it. Pick another field (find lists them), or do what the page asks to enable it.`);
    watchStart();
    const tag = el.tagName;
    const fire = () => {
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    };
    if (tag === 'SELECT') {
      const want = String(value);
      const opts = [...el.options];
      // Whitespace collapsed on both sides: currency formats put a no-break
      // space in "US$ 10.000,00" (2 real misses, 2026-12-11). A value ending
      // in "…" was copied from a cut label: it matches as a prefix.
      const nz = v => String(v).replace(/\s+/g, ' ').trim().toLowerCase();
      const cut = /(…|\.\.\.)$/.test(want.trim()) ? nz(want.trim().replace(/(…|\.\.\.)$/, '')) : '';
      const w = nz(want);
      // A part of the text that fits several options picks none: "Conta…"
      // took the first of two without a word (0.1.44 live check).
      const only = (list, how) => {
        if (list.length > 1) throw new Error(`${list.length} options ${how} "${want}": ${list.slice(0, 8).map(x => q(clean(x.text, 80))).join(' | ')}. Pass more of the option's text, or its exact text.`);
        return list[0];
      };
      const o = opts.find(x => x.value === want) || opts.find(x => x.text.trim() === want) || opts.find(x => nz(x.text) === w) ||
        (cut && only(opts.filter(x => nz(x.text).startsWith(cut)), 'start like')) || only(opts.filter(x => nz(x.text).includes(w)), 'contain');
      if (!o) throw new Error(`No option matching "${want}". Options: ${opts.map(x => x.text.trim()).join(' | ')}`);
      if (el.multiple) o.selected = true; else el.value = o.value;
      fire();
      return `Selected "${o.text.trim()}" in ${label(el)}`;
    }
    if (tag === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
      const want = truthy(value);
      if (el.checked !== want) el.click();
      return `${label(el)} is now ${el.checked ? 'checked' : 'unchecked'}`;
    }
    const role = el.getAttribute('role');
    if (role === 'checkbox' || role === 'switch' || role === 'radio') {
      const want = truthy(value);
      if ((el.getAttribute('aria-checked') === 'true') !== want) el.click();
      return `${label(el)} aria-checked=${el.getAttribute('aria-checked')}`;
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      moveFocus(el);
      el.value = String(value);
      fire();
      return `Set ${label(el)} to "${clean(el.value, 80)}"`;
    }
    if (el.isContentEditable) {
      moveFocus(el);
      selectAllIn(el);
      insertText(el, String(value));
      return `Set ${label(el)} text`;
    }
    throw new Error(`${label(el)} is not a form field. Use click or type instead.`);
  }

  // ------------------------------------------------------------ files
  function b64ToBytes(b64) {
    const s = atob(b64);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  // Puts files on a file input (or the file input inside ref), or drops them on
  // a drop zone, as if the user had picked or dragged them.
  function fileUpload({ ref, files }) {
    const el = byRef(ref);
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(new File([b64ToBytes(f.b64)], f.name, { type: f.type || '', lastModified: Date.now() }));
    const names = files.map(f => f.name).join(', ');
    const input = el.tagName === 'INPUT' && el.type === 'file' ? el
      : (el.tagName === 'LABEL' && el.control && el.control.type === 'file' ? el.control : el.querySelector && el.querySelector('input[type=file]'));
    if (input) {
      if (blocked(input, 'set')) throw new Error(`${label(input)} is ${blocked(input, 'set')}: a user could not attach a file there.`);
      if (files.length > 1 && !input.multiple) throw new Error(`${label(input)} takes one file; pass one path.`);
      input.files = dt.files;
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return `Attached ${names} to ${label(input)} (${input.files.length} file(s) now selected)`;
    }
    // No file input: treat ref as a drop zone. The event, its DataTransfer and the
    // files are made in the page's own context, or the page sees an empty drop.
    const { x, y } = centerOf(el);
    const P = window.wrappedJSObject;
    const pdt = new P.DataTransfer();
    for (const f of files) {
      pdt.items.add(new P.File(cloneInto([b64ToBytes(f.b64)], P), f.name, cloneInto({ type: f.type || '', lastModified: Date.now() }, P)));
    }
    for (const type of ['dragenter', 'dragover', 'drop']) {
      const init = cloneInto({ bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, dataTransfer: pdt }, P, { wrapReflectors: true });
      el.dispatchEvent(new P.DragEvent(type, init));
    }
    return `Dropped ${names} on ${label(el)} (no file input there; check that the page accepted the drop)`;
  }

  // ------------------------------------------------------------ reading
  // Dialogs the page opened since the last report (see hooks.js), as reply lines.
  function dialogLines(list) {
    return (list || []).map(d => `Dialog: ${d.type}(${q(d.message)}) was ${d.answer}.`);
  }

  // drain: also report (and mark as reported) the page's dialogs; only for
  // replies that show this header (read_page, get_page_text), not find.
  function header({ drain = false } = {}) {
    const h = hooks();
    const dl = h && drain ? dialogLines(h.drainDialogs()) : [];
    return {
      head: `Title: ${document.title}\nURL: ${location.href}\nViewport: ${innerWidth}x${innerHeight}, scrollY ${Math.round(scrollY)} of ${Math.max(0, document.documentElement.scrollHeight - innerHeight)}\n` + dl.map(l => l + '\n').join(''),
      vw: innerWidth,
      vh: innerHeight,
    };
  }

  // Raw outline for read_page and find; background.js fills in cross-origin
  // frames and formats it. clip: see offscreen().
  function outline({ filter, ref_id, max_chars, viewport_only, textRefs, clip, withHeader, skip, query, abortOnFrame, selector, match }) {
    unstick();
    const viewportOnly = viewport_only === true || viewport_only === 'true';
    const res = snapshot({
      filter, ref_id, max_chars: Number(max_chars) || 40000, viewportOnly, textRefs: !!textRefs, clip: clip || null,
      skip: Math.max(0, Math.floor(Number(skip) || 0)), query, abortOnFrame: !!abortOnFrame, selector, match,
    });
    if (withHeader) Object.assign(res, header({ drain: !textRefs }));
    return res;
  }

  // Whether a freshly loaded page is still drawing (a single-page app fills
  // its view after the load event): how much text it shows, a loading
  // indicator in the viewport, and how long its DOM has been quiet.
  // The site this frame belongs to, for the read-only list: an about:blank or
  // srcdoc frame takes its creator's origin.
  // This document's origin, 'null' (sandboxed) or ''.
  function ownOrigin() {
    try { return String(window.origin || ''); } catch (e) { return ''; }
  }
  function frameSite() {
    const origin = ownOrigin();
    try { if (origin && origin !== 'null') return { host: new URL(origin).hostname, origin }; } catch (e) { /* ignore */ }
    return { host: location.hostname, origin };
  }

  // #loading: Gmail's loading screen (hidden once the inbox is drawn); replies
  // came back with its title in 3 of 8 loads (0.1.29 live check).
  const BUSY_SEL = '[aria-busy="true"], [role="progressbar"], progress:not([value]), #loading';
  // A progress bar with a value is a loading indicator only while the value
  // moves: Intercom's idle "Upload progress" bar (0, 0 px wide) and fxreplay's
  // per-session progress bars ("0%", "33%") held every load of those pages to
  // the 4 s cap (0.1.35 live check). Values seen at the last look:
  const barValues = new WeakMap();
  function busyIndicator(el) {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const now = el.getAttribute('role') === 'progressbar' ? el.getAttribute('aria-valuenow') : null;
    if (now == null || now === '') return true; // indeterminate: a spinner or a loading bar
    const before = barValues.get(el);
    barValues.set(el, now);
    // First sight: look once more (100 ms) to see whether it moves.
    return before == null || before !== now;
  }
  function renderState() {
    const h = hooks();
    const body = document.body;
    let busy = false;
    try {
      let n = 0;
      for (const el of document.querySelectorAll(BUSY_SEL)) {
        if (++n > 30) break;
        // No break on a hit: every bar's value is noted for the next look.
        if (isVisible(el) && !offscreen(el, null) && busyIndicator(el)) busy = true;
      }
    } catch (e) { /* ignore */ }
    // The main region's text when the page has one: an app shell (Spotify's
    // nav and sidebar) has plenty of text while its main view is still empty.
    const main = document.querySelector('main, [role=main]');
    return {
      text: main && isVisible(main) ? main.innerText.trim().length : body ? body.innerText.trim().length : 0,
      mainEmpty: !!(main && isVisible(main) && main.innerText.trim().length < 50),
      busy,
      quietMs: h && h.lastMutation != null ? Math.round(performance.now() - h.lastMutation) : null,
      title: document.title,
    };
  }

  // The header of a page read. It names the markdown format, which is how the
  // MCP server tells that this add-on knows the option.
  function pageHeader(format) {
    const h = header({ drain: true });
    if (format === 'markdown') h.head += 'Format: markdown\n';
    return h;
  }

  // Page text (main/article first, else body), plus the visible cross-origin
  // frames, whose text background.js appends.
  function getText({ max_chars, selector, format }) {
    unstick();
    const limit = Number(max_chars) || 30000;
    if (selector) {
      // Only these parts (each post of a feed), separated, without the frames.
      const parts = matchRoots({ selector }).map(el => partText(el, format)).filter(Boolean);
      const text = parts.map((t, i) => `[part ${i + 1} of ${parts.length}${parts.length >= MAX_ROOTS ? '+' : ''}]\n${t}`).join('\n\n');
      return { ...pageHeader(format), text: text.slice(0, limit), total: text.length, url: location.href, frames: [] };
    }
    // deepText: with the text inside shadow roots and same-origin frames.
    const body = document.body ? deepText(document.body) : '';
    let main = document.querySelector('main, [role=main]') || document.querySelector('article');
    const mainText = main ? deepText(main) : '';
    const useMain = main && mainText.length >= body.length * 0.3;
    let text = useMain ? mainText : body;
    const root = useMain ? main : document.body;
    text = format === 'markdown' && root ? toMarkdown(root) : text.replace(/\n{3,}/g, '\n\n').trim();
    const total = text.length;
    return { ...pageHeader(format), text: text.slice(0, limit), total, url: location.href, frames: childFrames().filter(f => f.visible) };
  }

  // get_page_text {scroll_pages}: one look at a feed or list, or one scroll of
  // it. A virtualized list (X, Gmail, a long table) only keeps the rows near
  // the viewport in the DOM, so reading it all means scroll, wait, read, again
  // and again: real sessions wrote that loop by hand about 90 times.
  // background.js runs it: items here, de-duplicated there.
  const ITEM_SEL = 'article, [role="article"], [role="listitem"], [role="row"], li, tr';
  // In a hidden tab Firefox sends scroll events and animation frames ever less
  // often (19 scrolls over 27 s drew a virtualized table 5 times: 48 of 120
  // rows). While collect scrolls such a tab, the page's requestAnimationFrame
  // calls are queued here and run at once; the page gets its own functions
  // back FRAMES_MS after the last scroll or read. Nothing is replaced in a
  // visible tab.
  const FRAMES_MS = 5000;
  let frames = null;
  function driveFrames() {
    if (!document.hidden) return;
    if (!frames) {
      const win = window.wrappedJSObject;
      if (!win) return;
      const f = { queue: new Map(), next: 1e9, raf: win.requestAnimationFrame, caf: win.cancelAnimationFrame };
      try {
        f.ourRaf = exportFunction(cb => {
          if (typeof cb !== 'function') return f.raf.call(win, cb); // its own error
          f.queue.set(++f.next, cb);
          return f.next;
        }, win);
        f.ourCaf = exportFunction(id => { if (!f.queue.delete(id)) f.caf.call(win, id); }, win);
        win.requestAnimationFrame = f.ourRaf;
        win.cancelAnimationFrame = f.ourCaf;
        // As the page's window hands them back, to compare in releaseFrames.
        f.ourRaf = win.requestAnimationFrame;
        f.ourCaf = win.cancelAnimationFrame;
      } catch (e) { return; }
      frames = f;
    }
    clearTimeout(frames.timer);
    frames.timer = setTimeout(releaseFrames, FRAMES_MS);
  }
  function runFrames() {
    if (!frames) return;
    // A few rounds: a frame may ask for the next one. Endless loops stop there.
    for (let round = 0; round < 3 && frames.queue.size; round++) {
      const list = [...frames.queue];
      for (const [id, cb] of list) {
        if (!frames.queue.delete(id)) continue; // cancelled by an earlier one
        try { cb(performance.now()); } catch (e) { try { window.wrappedJSObject.reportError(e); } catch (e2) { /* ignore */ } }
      }
    }
  }
  function releaseFrames() {
    const f = frames, win = window.wrappedJSObject;
    if (!f) return;
    frames = null;
    clearTimeout(f.timer);
    try {
      // Only when the page did not put its own there meanwhile.
      if (win.requestAnimationFrame === f.ourRaf) win.requestAnimationFrame = f.raf;
      if (win.cancelAnimationFrame === f.ourCaf) win.cancelAnimationFrame = f.caf;
      for (const cb of f.queue.values()) f.raf.call(win, cb);
    } catch (e) { /* the page is going away */ }
  }

  let collectTarget = null; // the element that scrolls the list (null: the window)
  function collect({ selector, scroll, format }) {
    unstick();
    if (scroll) {
      driveFrames();
      let t = collectTarget && collectTarget.isConnected ? collectTarget : null;
      const pos = () => (t ? t.scrollTop : window.scrollY);
      const before = pos();
      const dy = Math.round((t ? t.clientHeight : innerHeight) * 0.85);
      // The scroll event waits for a repaint too, so a hidden tab gets it from
      // here; a second one later is harmless.
      const tell = el => {
        if (!document.hidden) return;
        try { (el || document).dispatchEvent(new Event('scroll', { bubbles: !el })); } catch (e) { /* ignore */ }
        runFrames();
      };
      if (t) t.scrollBy({ top: dy, behavior: 'instant' }); else window.scrollBy({ top: dy, behavior: 'instant' });
      if (!t && window.scrollY === before) {
        // The window does not scroll: the list has its own scroller.
        t = scrollableAncestor(deepElementFromPoint(innerWidth / 2, innerHeight / 2).el, 'y');
        if (t) { collectTarget = t; const b = t.scrollTop; t.scrollBy({ top: dy, behavior: 'instant' }); tell(t); return { moved: Math.round(t.scrollTop - b), hidden: document.hidden }; }
      }
      const moved = Math.round(pos() - before);
      if (moved) tell(t);
      return { moved, hidden: document.hidden };
    }
    if (frames) { driveFrames(); runFrames(); }
    let list;
    try { list = deepQueryAll(String(selector || ITEM_SEL), 1500); } catch (e) { throw new Error(`selector is not valid CSS: ${String(selector).slice(0, 80)}`); }
    const vis = list.filter(isVisible).slice(0, 600);
    const set = new Set(vis);
    // Outermost matches only: a row inside a matched article is part of it.
    const outer = vis.filter(el => { for (let p = el.parentElement; p; p = p.parentElement) if (set.has(p)) return false; return true; });
    if (outer.length && (!collectTarget || !collectTarget.isConnected)) collectTarget = scrollableAncestor(outer[Math.floor(outer.length / 2)], 'y');
    let items = outer.map(el => partText(el, format)).filter(Boolean);
    let blocks = false;
    if (!items.length && !selector) {
      // No list markup: the page's text, block by block.
      blocks = true;
      items = partText(document.body || document.documentElement, format).split(/\n{2,}/).map(t => t.trim()).filter(Boolean);
    }
    return { ...pageHeader(format), items, blocks, matched: outer.length };
  }

  function viewport() {
    unstick(); // screenshot asks for this first, so it captures the finished state
    const de = document.documentElement;
    return {
      width: innerWidth, height: innerHeight, dpr: devicePixelRatio,
      scrollX: Math.round(scrollX), scrollY: Math.round(scrollY),
      pageHeight: de.scrollHeight,
      pageWidth: Math.max(de.scrollWidth, innerWidth),
    };
  }

  // Box of element ref in this frame's viewport (same-origin frames included),
  // for screenshot { ref }. An element entirely off screen is scrolled into
  // view first (lazy content loads, and the shot matches what a user would see).
  function elementBox({ ref }) {
    const el = byRef(ref);
    let r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) throw new Error(`Element ${ref} has no visible box (hidden, collapsed or empty). Pick its container instead.`);
    if (r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) {
      el.scrollIntoView({ block: r.height > innerHeight ? 'start' : 'nearest', inline: 'nearest', behavior: 'instant' });
      r = el.getBoundingClientRect();
    }
    unstick();
    const o = frameOffset(el);
    return { x: o.x + r.left, y: o.y + r.top, w: r.width, h: r.height, label: label(el) };
  }

  // ------------------------------------------------------------ waiting for a condition
  // The wait tool (wait_for in background.js) polls waitCheck on the background
  // page's timers: this page's own are clamped to ~1 s when its tab is not the
  // selected one. The page is only searched again after its DOM changed (or
  // once a second, for changes no mutation shows, like a transition ending).
  let waitState = null;
  const WATCH_ALL = { subtree: true, childList: true, characterData: true, attributes: true };
  // The element holding visible text needle (lowercase), or null.
  function findText(needle) {
    needle = normNeedle(needle);
    const root = document.body || document.documentElement;
    if (!root) return null;
    if (hasText(root.innerText, needle)) {
      const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = tw.nextNode(); n; n = tw.nextNode()) {
        const el = n.parentElement;
        if (hasText(n.data, needle) && el && isVisible(el)) return el;
      }
      return root; // visible, but split over several text nodes
    }
    // Not in the page's own text: inside a shadow root or a same-origin frame?
    const roots = innerRoots();
    if (waitState) waitState.roots = roots;
    for (const r of roots) {
      for (const t of rootTextNodes(r)) {
        if (hasText(t.node.data, needle) && isVisible(t.el)) return t.el;
      }
    }
    for (const r of roots) {
      if (r.nodeType !== 11 || !hasText(rootText(r), needle)) continue;
      return r.host; // split over several text nodes
    }
    return null;
  }
  // Rendered, whatever aria-hidden says (see waitCheck's selector).
  const isRendered = e => (e.checkVisibility ? e.checkVisibility({ visibilityProperty: true }) : e.getClientRects().length > 0);
  function waitCheck({ text, gone_text, selector, name, role }) {
    unstick();
    let els = null;
    if (selector) {
      try { els = document.querySelectorAll(String(selector)); } catch (e) { throw new Error(`selector is not valid CSS: ${selector}`); }
    }
    const key = JSON.stringify([text, gone_text, selector, name, role]);
    let s = waitState;
    if (!s || s.key !== key) {
      if (s) s.obs.disconnect();
      s = waitState = { key, dirty: true, at: 0, last: null, roots: null, seen: new WeakSet() };
      s.obs = new MutationObserver(() => { s.dirty = true; });
      s.obs.observe(document, WATCH_ALL);
    }
    if (!s.dirty && s.last && performance.now() - s.at < 1000) return s.last;
    s.dirty = false;
    s.at = performance.now();
    const found = [], missing = [];
    if (text) {
      const needle = String(text).toLowerCase();
      const el = findText(needle);
      if (el) found.push(`text ${q(clean(text, 80))} in ${label(el)} [${refFor(el)}]`);
      else {
        // A brand name is often only in the title or a logo's alt/aria-label
        // (healthchecks.io's "Healthchecks"): 5 real waits ran out their 15-20 s.
        const lab = deepQueryAll('[aria-label], img[alt], [title]', 2000)
          .find(e => e !== document.documentElement && [e.getAttribute('aria-label'), e.getAttribute('alt'), e.getAttribute('title')].some(v => v && v.toLowerCase().includes(needle)) && isVisible(e));
        if (lab) found.push(`text ${q(clean(text, 80))} as the label of ${label(lab)} [${refFor(lab)}]`);
        else if (String(document.title || '').toLowerCase().includes(needle)) found.push(`text ${q(clean(text, 80))} in the page title`);
        else missing.push('text');
      }
    }
    // A control by name, as click finds it. text "Resolve" was met by a note
    // that said "After sending: resolve…", not by the button (2026-12-23).
    if (name) {
      const c = namedControls({ name, role }).hits[0];
      if (c) found.push(describe(c.el, c.r));
      else { missing.push('name'); s.roots = innerRoots(); }
    }
    // Where it still is: "Stop" in a Stop button, or inside "Stop Loss" in a
    // table, which never goes (25 waits of 30 s in a row on one page, 2026-12-10).
    let goneAt = '';
    if (gone_text) {
      const g = findText(String(gone_text).toLowerCase());
      if (g) {
        missing.push('gone_text');
        const own = clean(g.textContent, 300).toLowerCase();
        const w = normNeedle(gone_text).trim();
        const longer = own !== w && own.length <= 120;
        goneAt = g === document.body || g === document.documentElement ? '(in text split across elements)'
          : `in ${label(g)} [${refFor(g)}]${longer ? `, inside the longer text ${q(clean(g.textContent, 60))}: if that stays on the page, wait for something else (a narrower gone_text, or a text that shows when it is done)` : ''}`;
      }
    }
    if (selector) {
      // Rendered, whatever aria-hidden says: Monaco's .view-lines is
      // aria-hidden (its textarea is the accessible surface) but on screen.
      let el = [...els].slice(0, 200).find(isRendered);
      if (!el) {
        const roots = innerRoots();
        s.roots = roots;
        for (const r of roots) {
          try { el = [...r.querySelectorAll(String(selector))].slice(0, 200).find(isRendered); } catch (e) { /* ignore */ }
          if (el) break;
        }
      }
      if (el) found.push(`selector ${q(selector)}: ${describe(el, roleOf(el) || 'generic')}`); else missing.push('selector');
    }
    // Changes inside a shadow root or a frame do not reach the document's
    // observer: watch the ones this look went into as well.
    if (s.roots) {
      for (const r of s.roots) {
        if (s.seen.has(r)) continue;
        s.seen.add(r);
        try { s.obs.observe(r, WATCH_ALL); } catch (e) { /* ignore */ }
      }
      s.roots = null;
    }
    s.last = { found, missing, goneAt };
    return s.last;
  }
  function waitEnd() {
    if (waitState) { waitState.obs.disconnect(); waitState = null; }
    return true;
  }

  // ------------------------------------------------------------ dispatcher
  const API = { outline, header, getText, collect, bySelector, viewport, elementBox, watchPending, lateWanted, byName, drag, mediaUrl, pageFetch, pageOwnFetch, pageFiles, busyState, renderState, frameSite, click, hover, type, key, scroll, formInput, settleStart, settlePoll, settleEnd, waitCheck, waitEnd, fileUpload, childFrames, revealFrame, screenPoint, screenOrigin, focusInfo, trustedReport };

  window.__fcb = {
    call(method, params, frameId) {
      const err = e => ({ __error: String((e && e.message) || e) });
      try {
        if (frameId != null) FRAME_ID = Number(frameId) || 0;
        const fn = API[method];
        if (!fn) throw new Error('Unknown page method ' + method);
        const r = fn(params || {});
        return r && typeof r.then === 'function' ? r.catch(err) : r;
      } catch (e) {
        return err(e);
      }
    },
  };
})();
