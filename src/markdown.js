'use strict';
// Markdown as the owner reads it in Flow (files-main.js shows a .md file through it): CommonMark's blocks and inlines,
// GitHub's tables, task lists, strikethrough and bare links, and the few inert HTML tags real READMEs use. Any other
// tag in the file shows as text, so nothing in a file can run or load what the link rules do not allow.

const BLOCK_TAGS = new Set(['details', 'summary', 'p']);
const INLINE_TAGS = new Set(['br', 'img', 'a', 'strong', 'b', 'em', 'i', 'code', 'kbd', 'sub', 'sup']);
const VOID = new Set(['br', 'img']);
// CommonMark's HTML block tags: a line starting with one is HTML up to the next blank line (its allowed tags kept).
const HTML_BLOCK = new Set(('address article aside base basefont blockquote body caption center col colgroup dd details dialog dir div dl '
  + 'dt fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hr html iframe legend li link main menu '
  + 'menuitem nav noframes ol optgroup option p param search section summary table tbody td tfoot th thead title tr track ul').split(' '));

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const isBlank = (l) => /^[ \t]*$/.test(l);
const indentOf = (l) => {
  let n = 0;
  for (const c of l) {
    if (c === ' ') n++;
    else if (c === '\t') n += 4 - (n % 4);
    else break;
  }
  return n;
};
/* A line without its first n columns of indent (tabs count to the next multiple of 4). */
function dedent(l, n) {
  let col = 0, k = 0;
  while (k < l.length && col < n) {
    if (l[k] === ' ') col++;
    else if (l[k] === '\t') col += 4 - (col % 4);
    else break;
    k++;
  }
  return (col > n ? ' '.repeat(col - n) : '') + l.slice(k);
}

const FENCE = /^( {0,3})(`{3,}|~{3,})[ \t]*([^`\n]*?)[ \t]*$/;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}>/;
const BULLET = /^( {0,3})([-+*])([ \t]+|$)(.*)$/;
const ORDERED = /^( {0,3})(\d{1,9})([.)])([ \t]+|$)(.*)$/;
const DELIM = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const DEF = /^ {0,3}\[([^\]]+)\]:[ \t]*<?([^\s>]+)>?(?:[ \t]+(?:"([^"]*)"|'([^']*)'|\(([^)]*)\)))?[ \t]*$/;
const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[a-zA-Z_:][-a-zA-Z0-9_:.]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g;

function itemStart(line) {
  let m = BULLET.exec(line);
  if (m && !HR.test(line)) {
    const gap = m[3] ? Math.min(m[3].length, 4) : 1;
    return { ordered: false, marker: m[2], start: 1, indent: m[1].length + 1 + (m[3].length > 4 ? 1 : gap), rest: m[3].length > 4 ? ' '.repeat(m[3].length - 1) + m[4] : m[4] };
  }
  m = ORDERED.exec(line);
  if (m) {
    const gap = m[4] ? Math.min(m[4].length, 4) : 1;
    return { ordered: true, marker: m[3], start: +m[2], indent: m[1].length + m[2].length + 1 + (m[4].length > 4 ? 1 : gap), rest: m[4].length > 4 ? ' '.repeat(m[4].length - 1) + m[5] : m[5] };
  }
  return null;
}
function htmlBlockStart(line) {
  if (/^ {0,3}<!--/.test(line)) return true;
  const m = /^ {0,3}<\/?([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>]|$)/.exec(line);
  if (m && HTML_BLOCK.has(m[1].toLowerCase())) return true;
  // A line that is one whole tag and nothing else (CommonMark's 7th kind) is HTML too; it cannot cut into a paragraph.
  return false;
}
const lonelyTag = (line) => /^ {0,3}<\/?[a-zA-Z][a-zA-Z0-9-]*(\s[^<>]*)?\/?>[ \t]*$/.test(line);
const tableStart = (lines, i) => lines[i].includes('|') && i + 1 < lines.length && DELIM.test(lines[i + 1]) && lines[i + 1].includes('-');

/* What interrupts a paragraph. */
function interrupts(lines, i) {
  const l = lines[i];
  return FENCE.test(l) || ATX.test(l) || HR.test(l) || QUOTE.test(l) || htmlBlockStart(l) || tableStart(lines, i) || (!!itemStart(l) && !isBlank(itemStart(l).rest));
}

function splitRow(row) {
  let s = row.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '', code = false;
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (c === '\\' && s[k + 1] === '|') { cur += '|'; k++; continue; }
    if (c === '`') code = !code;
    if (c === '|' && !code) { cells.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

/* o: { link(href) -> href | null, image(src) -> src | null }. Returns the document's HTML. */
function render(source, o) {
  const opts = o || {};
  const link = opts.link || ((h) => h);
  const image = opts.image || ((s) => s);
  let text = String(source == null ? '' : source).replace(/\r\n?/g, '\n').replace(/\u0000/g, '�');
  const out = [];

  // Front matter shows as it is, as a code block.
  const fm = /^---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(text);
  if (fm) {
    out.push(`<pre class="fm"><code>${esc(fm[1])}\n</code></pre>`);
    text = text.slice(fm[0].length);
  }
  const lines = text.split('\n');

  // Link reference definitions, outside code.
  const defs = new Map();
  const norm = (label) => label.trim().replace(/\s+/g, ' ').toLowerCase();
  {
    let fence = null;
    for (let k = 0; k < lines.length; k++) {
      const f = FENCE.exec(lines[k]);
      if (fence) { if (f && f[2][0] === fence[0] && f[2].length >= fence.length && !f[3]) fence = null; continue; }
      if (f) { fence = f[2]; continue; }
      const d = DEF.exec(lines[k]);
      if (d && (k === 0 || isBlank(lines[k - 1]) || DEF.test(lines[k - 1]))) {
        const key = norm(d[1]);
        if (!defs.has(key)) defs.set(key, { href: d[2], title: d[3] || d[4] || d[5] || '' });
        lines[k] = '\u0000def';
      }
    }
  }

  const slugs = new Map();
  function slug(html) {
    const t = html.replace(/<[^>]*>/g, '').replace(/&(amp|lt|gt|quot);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"' }[e]));
    let s = t.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
    if (!s) s = 'section';
    const n = slugs.get(s) || 0;
    slugs.set(s, n + 1);
    return n ? `${s}-${n}` : s;
  }

  /* ---------- inline ---------- */
  function attrs(name, raw) {
    const keep = name === 'a' ? ['href'] : name === 'img' ? ['src', 'alt', 'width', 'height'] : [];
    const got = {};
    const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let m;
    while ((m = re.exec(raw))) {
      const k = m[1].toLowerCase();
