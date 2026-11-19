'use strict';
/* The key of a page's address, the same in Flow's windows (notes.js) and in main's search index (sessions-index.js).
   A classic script in a window (window.FlowPageKey), a module in main. */
(function (root) {
  /* ---------- the page: its address, the same for every way of writing it (checked on real sites by browse) ----------
     https; no "www." or mobile host; no trailing "/"; path escapes written one way; no fragment or :~:text=; no tracking
     keys; the rest of the query sorted. Sites that name a page by an id key by that id: Notion and Medium by the id at
     the end, YouTube by v, Google Docs by d, Wikipedia's index.php by its title, GitHub's owner and repo in any case.
     A fragment is dropped (an anchor in the page) unless it is a route ("#/…", "#!…") or the page itself lives in it
     (Gmail's thread, an Excalidraw drawing). Always key the address a page landed on. A file shown as a page
     (flow-file://mac/<signature>/<path>, flow-file://vm/<signature>/<host>/<path>) is keyed by where it is and its path,
     never by the signature in its address. */
  const TRACK = /^(?:utm_[a-z0-9_]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|si|ref|ref_src|source|cmp)$/i;
  const SITE_DROP = { 'x.com': /^(?:s|t)$/, 'notion.so': /^(?:pvs|__dm_a)$/ };
  const IN_HASH = /^(?:mail\.google\.com|excalidraw\.com)$/;
  /* One way of writing a path segment; a segment whose escapes do not decode stays as it was written. */
  function segment(x) {
    if (!/%[0-9a-f]{2}/i.test(x)) return encodeURIComponent(x);
    let d = x;
    try { d = decodeURIComponent(x); } catch (err) { return x; }
    return encodeURIComponent(d);
  }
  function key(url) {
    const s = String(url || '').trim();
    if (!URL.canParse(s)) return '';
    const u = new URL(s);
    if (u.protocol === 'flow-file:') {
      const parts = u.pathname.split('/').filter(Boolean);
      if (/^[A-Za-z0-9_-]{22}$/.test(parts[0] || '')) parts.shift();
      const where = u.hostname === 'vm' && parts.length ? `vm/${segment(parts.shift())}` : 'mac';
      return parts.length ? `flow-file://${where}/${parts.map(segment).join('/')}` : '';
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    let host = u.hostname.toLowerCase().replace(/^(?:www|m|mobile)\./, '').replace(/\.m\.wikipedia\.org$/, '.wikipedia.org');
    if (host === 'twitter.com') host = 'x.com';
    let parts = u.pathname.split('/').filter(Boolean);
    const q = u.searchParams;
    if (host === 'youtu.be' && parts[0]) return `https://youtube.com/watch?v=${encodeURIComponent(parts[0])}`;
    if (host === 'youtube.com') {
      const v = q.get('v') || (/^(?:shorts|embed|live)$/.test(parts[0] || '') ? parts[1] : '');
      if (v) return `https://youtube.com/watch?v=${encodeURIComponent(v)}`;
    }
    if (/(?:^|\.)notion\.(?:so|site)$/.test(host) || host === 'app.notion.com') {
      const m = /([0-9a-f]{32})$/i.exec(parts[parts.length - 1] || '');
      if (m) return `https://notion.so/${m[1].toLowerCase()}`;
      host = 'notion.so';
    }
    if (host === 'medium.com' || host.endsWith('.medium.com')) {
      const last = parts[parts.length - 1] || '';
      const m = parts[0] === 'p' ? /^([0-9a-f]{8,16})$/i.exec(last) : /-([0-9a-f]{8,16})$/i.exec(last);
      if (m) return `https://medium.com/p/${m[1].toLowerCase()}`;
    }
    if (host === 'docs.google.com') {
      const i = parts.indexOf('d');
      if (i > 0 && parts[i + 1]) return `https://docs.google.com/${parts[0]}/d/${parts[i + 1]}`;
    }
    if (host.endsWith('.wikipedia.org') && u.pathname === '/w/index.php' && q.get('title')) {
      parts = ['wiki', ...q.get('title').replace(/ /g, '_').split('/')];
      q.delete('title');
    }
    if (host === 'github.com') parts = parts.map((x, i) => (i < 2 ? x.toLowerCase() : x));
    const drop = SITE_DROP[host];
    const kept = [...q].filter(([k]) => !TRACK.test(k) && !(drop && drop.test(k))).sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
    const qs = kept.length ? `?${kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}` : '';
    const port = u.port && u.port !== '80' && u.port !== '443' ? `:${u.port}` : '';
    const frag = u.hash.split(':~:')[0];
    const hash = frag.length > 1 && (IN_HASH.test(host) || /^#[/!]/.test(frag)) ? frag : '';
    return `https://${host}${port}${parts.length ? `/${parts.map(segment).join('/')}` : ''}${qs}${hash}`;
  }
  const api = { key };
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else root.FlowPageKey = api;
})(this);
