'use strict';
// Flow Ask's answer box (ASK.md Addendum B 4): no generated prose, nothing leaves the machine. For the ranked list Ask
// has at the moment, the places it names, best first and one per place (a conversation, a note, a page, a file, a
// window or workspace, a terminal's scrollback), each with the exact lines quoted from it and the character ranges of
// the words that matched. The panel (s-ui) asks again for every list the ranker sends, so each call after the first
// takes its texts and quotes from a cache.
//
//   places({ question, thread: [{ question }], results, terms? }, { passages, embed? }) -> { places, terms, ms }
//   place: { id, kind, title, where, at, score, why?, lines: [{ id, text, where, at, who, hits: [[start, end]] }], more }
//
// passages(ids) is the index's (sessions.js): [{ id, text, where, title, kind, at, who, before? } | null]. A result
// whose text cannot be read is quoted from its own excerpt. embed(texts) -> Float32Array[] is the index's embedding
// model: a unit found by meaning alone, sharing no word with the question, quotes the line closest to it in meaning.

const LINES_PER_PLACE = 3;
const LINES_PER_UNIT = 2;
const LINE_CHARS = 240;
const CACHE = 3000;
const VEC_CACHE = 2000;
// How long a call waits for line vectors; what is not ready by then is quoted by words now and by meaning next time.
// The model runs in the index's worker, which also answers the searches: only the best few units found by meaning
// alone, and only their first lines, are embedded.
const EMBED_WAIT_MS = 40;
const EMBED_UNITS = 3;
const EMBED_LINES = 8;

// ---------- the words to look for ----------

// Words that carry no subject: question frames, pronouns, time and kind words (the ranker reads those as filters).
const STOP = new Set(`a an the and or but if of to in on at by for with from into onto over under about after before
between through during without within than then so as is are was were be been being am do does did done doing have has
had having can could should would will shall may might must i me my mine we us our ours you your yours he him his she
her hers it its they them their theirs this that these those there here what which who whom whose where when why how
any some all each every no not nor only own same too very just also again once more most other such both few many much
s t don didn doesn isn wasn weren wouldn couldn shouldn ve ll re d m o y
whats thats dont didnt doesnt isnt wasnt werent wont cant couldnt shouldnt wouldnt ive youre theyre im id lets
heres theres none nothing nobody out up down off back away around still actually really maybe even ever yet already
finally exactly basically probably
find show tell remind give list explain look looking search searched remember recall know knew think thought get got
thing things stuff something anything everything someone somebody one ones way kind sort bit lot lots
yesterday today tonight tomorrow night nights morning mornings evening afternoon noon midnight week weeks weekend
month months year years day days hour hours minute minutes ago last past recent recently earlier later lately
monday tuesday wednesday thursday friday saturday sunday mon tue tues wed thu thur thurs fri sat sun
page pages note notes file files conversation conversations session sessions chat chats window windows terminal
terminals workspace workspaces tab tabs place`.split(/\s+/));
// Words that frame what is sought more than they name it: marked, but they weigh little.
const FRAME = new Set(`decide decided decision decisions fix fixed fixes fixing broke broken break breaks error errors
said say says wrote write written talked talk discussed discuss mentioned mention asked ask made make work worked
working happened happen problem problems issue issues use used using tried try trying change changed figure figured
realize realized found find learn learned see saw notice noticed want wanted need needed told tell`.split(/\s+/));

const WORD = /[\p{L}\p{N}]+/gu;

/* The pieces of a word as they are matched: lower case, and camelCase or letter-digit runs apart too. */
function pieces(token) {
  const out = [token.toLowerCase()];
  const parts = token.split(/(?<=\p{Ll})(?=\p{Lu})|(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/u);
  if (parts.length > 1) for (const p of parts) if (p.length >= 3) out.push(p.toLowerCase());
  return out;
}

/* A light English stem, enough that "resizing", "resized" and "resizes" meet "resize". */
function stem(w) {
  if (w.length <= 4 || /\d/.test(w)) return w;
  for (const [suf, rep] of [['ies', 'y'], ['ied', 'y'], ['ings', ''], ['ing', ''], ['edly', ''], ['ed', ''], ['es', ''], ['s', ''], ['ly', ''], ['ment', ''], ['ness', ''], ['ation', 'ate'], ['ion', '']]) {
    if (w.endsWith(suf) && w.length - suf.length + rep.length >= 4) {
      const s = w.slice(0, w.length - suf.length) + rep;
      return s.replace(/(.)\1$/, '$1').replace(/e$/, '');
    }
  }
  return w.replace(/e$/, '');
}

/* At most `max` edits (Damerau-Levenshtein, adjacent swaps count once) between a and b, else max + 1. */
function within(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2 = null;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur.push(v);
      if (v < best) best = v;
    }
    if (best > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length];
}

/* The terms of the question, its thread and any extra words: [{ word, stem, weight }]. The question counts most; an
   earlier question of the thread adds its subject at half weight, so "and the fix?" still marks what it is about. */
function termsOf(question, thread, extra) {
  const byWord = new Map();
  const add = (text, weight) => {
    for (const m of String(text || '').matchAll(WORD)) {
      for (const w of pieces(m[0])) {
        if (w.length < 2 || STOP.has(w) || (w.length < 3 && !/\d/.test(w))) continue;
        const wt = weight * (FRAME.has(w) ? 0.35 : 1);
        const t = byWord.get(w);
        if (!t || t.weight < wt) byWord.set(w, { word: w, stem: stem(w), weight: wt });
      }
    }
  };
  add(question, 1);
  const earlier = (Array.isArray(thread) ? thread : []).map((t) => (t && typeof t === 'object' ? t.question : t)).filter(Boolean);
  earlier.slice(-3).forEach((q, i, a) => add(q, i === a.length - 1 ? 0.5 : 0.3));
  for (const w of Array.isArray(extra) ? extra : []) add(w, 0.6);
  return [...byWord.values()].slice(0, 40);
}

/* Which term a word of the text is, if any: the same word or the same stem; or, for a question word that `spelled`
   says appears nowhere as typed (a misspelling), a word that starts the same and is one letter off (two for 8
   letters and more; a 4-letter word only by a dropped letter, "slak" for "slack"). A word spelled right never marks
   its look-alikes ("slack" never marks "stack"), and the words that frame a question ("talk", "fix") never mark
   look-alikes at all. */
const dropped = (short, long) => {
  if (long.length !== short.length + 1) return false;
  let i = 0;
  for (const c of long) if (c === short[i]) i++;
  return i === short.length;
};
function matcher(terms, spelled) {
  const memo = new Map();
  const loose = terms.filter((t) => t.word.length >= 4 && !/\d/.test(t.word) && !spelled.has(t.word) && !FRAME.has(t.word));
  return (w) => {
    let r = memo.get(w);
    if (r !== undefined) return r;
    r = null;
    const s = stem(w);
    for (const t of terms) {
      if (w === t.word || s === t.stem) {
        r = { t, exact: true };
        break;
      }
    }
    if (!r && w.length >= 4 && !/\d/.test(w)) {
      for (const t of loose) {
        if (w[0] !== t.word[0]) continue;
        if (t.word.length === 4 ? dropped(t.word, w) : within(w, t.word, t.word.length >= 8 ? 2 : 1) <= (t.word.length >= 8 ? 2 : 1)) {
          r = { t, exact: false };
          break;
        }
      }
    }
    memo.set(w, r);
    return r;
  };
}

/* The question words that appear, as typed or as a form of the same word, somewhere in these texts. */
function spelledIn(terms, textsOf) {
  const out = new Set();
  const want = new Map(terms.map((t) => [t.stem, t.word]));
  for (const text of textsOf) {
    for (const m of text.matchAll(WORD)) {
      for (const w of pieces(m[0])) {
        const hit = want.get(stem(w));
        if (hit && !out.has(hit)) out.add(hit);
      }
    }
    if (out.size === want.size) break;
  }
  return out;
}

// ---------- lines of a text ----------

/* The quotable lines of a unit's text: [{ start, end, line }], line the 0-based line of the text it is on. Notes,
   files and scrollback quote whole lines; prose (turns, pages, windows, digests) quotes sentences of long lines. */
function segments(text, kind) {
  const out = [];
  const lineWise = kind === 'note' || kind === 'file' || kind === 'scroll';
  let line = 0;
  for (let s = 0; s <= text.length; line++) {
    let e = text.indexOf('\n', s);
    if (e < 0) e = text.length;
    const body = text.slice(s, e);
    if (/[\p{L}\p{N}]/u.test(body) && !/^\s*```/.test(body) && !/^\s*<\/?[\w:-]+(\s[^<>]*)?\/?>\s*$/.test(body)) {
      if (lineWise || e - s <= LINE_CHARS) out.push({ start: s, end: e, line });
      else {
        let a = s;
        for (let i = s; i < e; i++) {
          const c = text[i];
          if ((c === '.' || c === '!' || c === '?') && (i + 1 === e || text[i + 1] === ' ') && i + 1 - a >= 40) {
            out.push({ start: a, end: i + 1, line });
            a = i + 1;
            while (a < e && text[a] === ' ') a++;
            i = a - 1;
          }
        }
        if (a < e) out.push({ start: a, end: e, line });
      }
    }
    s = e + 1;
  }
  return out;
}

/* The words of text[start, end) that match, as [{ start, end, t, exact }] in text offsets. */
function hitsIn(text, start, end, match) {
  const out = [];
  const re = new RegExp(WORD.source, 'gu');
  re.lastIndex = start;
  let m;
  while ((m = re.exec(text)) && m.index < end) {
    const token = m[0];
    const whole = match(token.toLowerCase());
    if (whole) {
      out.push({ start: m.index, end: Math.min(end, m.index + token.length), ...whole });
      continue;
    }
    const parts = token.split(/(?<=\p{Ll})(?=\p{Lu})|(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/u);
    if (parts.length < 2) continue;
    let at = m.index;
    for (const p of parts) {
      const h = p.length >= 3 && match(p.toLowerCase());
      if (h) out.push({ start: at, end: Math.min(end, at + p.length), ...h });
      at += p.length;
    }
  }
  return out;
}

/* How well a line answers: the distinct terms it has, rare ones weighing more, a little for repeats and for several
   at once; a line of a few words says less than a full one. */
function score(hits, idf, chars) {
  const seen = new Map();
  for (const h of hits) {
    const v = h.t.weight * (idf.get(h.t.word) || 1) * (h.exact ? 1 : 0.8);
    seen.set(h.t.word, Math.max(seen.get(h.t.word) || 0, v));
  }
  let s = 0;
  for (const v of seen.values()) s += v;
  s += 0.1 * (hits.length - seen.size);
  if (seen.size >= 2) s *= 1 + 0.15 * (seen.size - 1);
  return chars ? s * Math.min(1, 0.4 + chars / 80) : s;
}

/* The shown part of a line: all of it when short, else about LINE_CHARS around its densest run of hits, cut at word
   edges and marked with … at a cut. Returns { text, hits: [[start, end]] } in the shown text's offsets. */
function shown(text, seg, hits) {
  let a = seg.start;
  let b = seg.end;
  while (a < b && /\s/.test(text[a])) a++;
  while (b > a && /\s/.test(text[b - 1])) b--;
  if (b - a > LINE_CHARS) {
    let center = hits.length ? hits[0].start : a;
    let best = -1;
    for (const h of hits) {
      const n = hits.filter((x) => x.start >= h.start && x.end <= h.start + LINE_CHARS * 0.7).length;
      if (n > best) {
        best = n;
        center = h.start;
      }
    }
    let from = Math.max(a, center - Math.round(LINE_CHARS * 0.25));
    let to = Math.min(b, from + LINE_CHARS);
    from = Math.max(a, to - LINE_CHARS);
    if (from > a) {
      const sp = text.indexOf(' ', from);
      if (sp > 0 && sp < center) from = sp + 1;
    }
    if (to < b) {
      const sp = text.lastIndexOf(' ', to);
      if (sp > from + LINE_CHARS / 2) to = sp;
    }
    const pre = from > a ? '… ' : '';
    const post = to < b ? ' …' : '';
    const body = text.slice(from, to);
    const marks = hits.filter((h) => h.start >= from && h.end <= to).map((h) => [h.start - from + pre.length, h.end - from + pre.length]);
    return { text: pre + body + post, hits: marks };
  }
  return { text: text.slice(a, b), hits: hits.filter((h) => h.start >= a && h.end <= b).map((h) => [h.start - a, h.end - a]) };
}

// ---------- places ----------

/* A result's picture (s-media: a pasted image found by what it shows), passed on as the panel draws it. */
const imageOf = (res) => (res && res.image && typeof res.image === 'object' && typeof res.image.src === 'string' ? res.image : null);

function placeKey(r) {
  const w = r.where || {};
  switch (w.kind) {
    case 'turn': return `turn:${w.sessionId || r.id}`;
    case 'note': return `note:${w.noteId || r.id}`;
    case 'page': return `page:${String(w.url || '').replace(/#.*$/, '') || w.winId || r.id}`;
    case 'file': return `file:${w.path || r.id}`;
    case 'window': return `window:${w.ws || ''}:${w.winId || w.zone || ''}`;
    case 'scroll': return `scroll:${w.winId || r.id}`;
    default: return `${r.kind || 'item'}:${r.id}`;
  }
}

function whoOf(p, r) {
  const w = (p && p.where) || r.where || {};
  if (r.kind === 'digest') return 'recap';
  if (w.kind !== 'turn') return '';
  if (w.role === 'user') return 'you';
  if (w.role === 'assistant') return w.provider === 'codex' ? 'codex' : 'claude';
  return String((p && p.who) || '');
}

/* The where of one quoted line: a note, file or scrollback line is its own line; a page line is what find-in-page
   looks for; a turn is the turn. */
function lineWhere(base, text, seg, quote) {
  const w = { ...base };
  if ((w.kind === 'note' || w.kind === 'file' || w.kind === 'scroll') && Number.isInteger(base.line)) {
    w.line = base.line + (text.slice(0, seg.start).match(/\n/g) || []).length;
  }
  if (w.kind === 'page') w.text = quote.replace(/^… |\s…$/g, '').slice(0, 160);
  return w;
}

const texts = new Map();    // id -> { text, where, at, who } as the index gave it
function remember(id, v) {
  texts.delete(id);
  texts.set(id, v);
  if (texts.size > CACHE) texts.delete(texts.keys().next().value);
}

/* The texts of these results, from the cache or the index, as a Map of their own: a call that brings new texts in
   can push older ones out of the cache, never out of the call. */
async function readTexts(results, passages) {
  const got = new Map();
  for (const r of results) {
    const t = texts.get(r.id);
    if (t) {
      got.set(r.id, t);
      remember(r.id, t);
    }
  }
  const want = results.filter((r) => !got.has(r.id)).map((r) => r.id);
  if (want.length && typeof passages === 'function') {
    let read = [];
    try {
      read = await passages(want);
    } catch (e) {
      console.error(`[flow] answer: could not read ${want.length} passages: ${e.message}`);
    }
    want.forEach((id, i) => {
      const p = read && read[i];
      if (!p || typeof p.text !== 'string') return;
      const t = { text: p.text, where: p.where || null, at: p.at || null, who: p.who || '' };
      got.set(id, t);
      remember(id, t);
    });
  }
  return got;
}

// ---------- lines by meaning ----------

const vecs = new Map();     // `${id}|${start}` or `q|${question}` -> unit-length Float32Array
const embedding = new Map();  // the same keys -> the promise of a vector being made
let embedNote = '';
function keep(key, v) {
  vecs.delete(key);
  vecs.set(key, v);
  if (vecs.size > VEC_CACHE) vecs.delete(vecs.keys().next().value);
}
function unit(v) {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}
const dot = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

/* Vectors for every key, the missing ones in one embed call (shared with any call already making them). Resolves
   when all are kept; a failure is logged once and leaves them missing. */
function ensureVectors(items, embed) {
  const want = items.filter(([key]) => !vecs.has(key) && !embedding.has(key));
  if (want.length) {
    const batch = Promise.resolve().then(() => embed(want.map(([, text]) => text))).then((out) => {
      want.forEach(([key], i) => {
        if (out && out[i] && out[i].length) keep(key, unit(out[i]));
      });
    }, (e) => {
      if (embedNote !== e.message) console.error(`[flow] answer: could not embed lines, quoting by words only: ${e.message}`);
      embedNote = e.message;
    }).finally(() => {
      for (const [key] of want) embedding.delete(key);
    });
    for (const [key] of want) embedding.set(key, batch);
  }
  return Promise.all([...new Set(items.map(([key]) => embedding.get(key)).filter(Boolean))]);
}

/* For each unit that shares no question word: its segment closest to the question in meaning, once the vectors are
   there within the wait. Map unit -> segment. */
async function byMeaning(units, question, embed) {
  const picks = new Map();
  if (typeof embed !== 'function' || !question.trim()) return picks;
  const lone = units.filter((u) => u.segs.length >= 2 && !u.segs.some((s) => s.hits.some((h) => h.t.weight >= 0.5))).slice(0, EMBED_UNITS);
  if (!lone.length) return picks;
  const qKey = `q|${question}`;
  const items = [[qKey, question]];
  for (const u of lone) for (const s of u.segs.slice(0, EMBED_LINES)) items.push([`${u.res.id}|${s.start}`, u.text.slice(s.start, s.end)]);
  let timer = null;
  await Promise.race([ensureVectors(items, embed), new Promise((r) => { timer = setTimeout(r, EMBED_WAIT_MS); })]);
  clearTimeout(timer);
  const q = vecs.get(qKey);
  if (!q) return picks;
  for (const u of lone) {
    let best = null, bestV = -Infinity;
    for (const s of u.segs.slice(0, EMBED_LINES)) {
      const v = vecs.get(`${u.res.id}|${s.start}`);
      if (!v) {
        best = null;
        break;
      }
      const d = dot(q, v);
      if (d > bestV) {
        bestV = d;
        best = s;
      }
    }
    if (best) picks.set(u, best);
  }
  return picks;
}

/* What a question has learnt from its lists: how rare each of its words is (fixed once seen) and which are spelled
   right (from its first list), so the panel's lists for one question, instant then reranked, quote and mark a unit
   the same way. */
const asked = new Map();    // question key -> { idf: Map, spelled: Set }
function stateOf(key) {
  let st = asked.get(key);
  if (st) {
    asked.delete(key);
    asked.set(key, st);
    return st;
  }
  st = { idf: new Map(), spelled: null };
  asked.set(key, st);
  if (asked.size > 50) asked.delete(asked.keys().next().value);
  return st;
}

// ---------- the answer as prose (ASK.md Addendum C) ----------
//
// Sentences already said, the owner's prompts and Claude's wrap-ups, from the best conversations: by s-index's
// sentence units when it has them (deps.sentences: their words and vectors), else split from the ranked turns (their
// words only). Chosen by the question's words, the vectors, where the ranker put the sentence's turn and its place, at
// most PROSE_SAID and none under 0.6 of the best (so the first sentences in time are ones that answer), then put in
// time order and joined
// by sentences made of exact facts only: when (in the owner's time zone), which conversation, its window and
// workspace, how it relates to the others (s-tree), and who said it.

const PROSE_SAID = 8;
// How long a list waits for the index's sentences; a later answer is kept for the question's next list, and this one
// is written from the ranked turns' own sentences.
const SENTENCE_WAIT_MS = 150;
const PROSE_PLACES = 4;
const PROSE_PER_PLACE = 5;
const SENTENCE_CHARS = 320;
const zone = () => process.env.FLOW_TZ || 'America/Los_Angeles';

const ABBREV = /(?:^|[\s(])(?:e\.g|i\.e|vs|etc|approx|cf|Mr|Ms|Dr|St|No|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)$/i;

/* The prose sentences of a message: [{ start, end }]. Code blocks, tables, headings, bare tags and lines that are
   mostly symbols are not prose; a sentence has at least 4 words and at most SENTENCE_CHARS characters. */
function sentencesOf(text) {
  const out = [];
  const push = (a, b) => {
    while (a < b && /\s/.test(text[a])) a++;
    while (b > a && /\s/.test(text[b - 1])) b--;
    const s = text.slice(a, b);
    if (b - a > SENTENCE_CHARS || (s.match(/[\p{L}\p{N}]+/gu) || []).length < 4) return;
    if ((s.match(/[\p{L}\s]/gu) || []).length < s.length * 0.7 || NOT_OWNER.test(s) || (s.match(/\|/g) || []).length >= 2) return;
    out.push({ start: a, end: b });
  };
  let fence = false;
  for (let s = 0; s <= text.length;) {
    // a line ends at a line break, or at a written-out one ("\\n" in text a tool escaped)
    let e = text.indexOf('\n', s);
    if (e < 0) e = text.length;
    const lit = text.indexOf('\\n', s);
    let step = 1;
    if (lit >= 0 && lit < e) {
      e = lit;
      step = 2;
    }
    const body = text.slice(s, e);
    if (/^\s*(```|~~~)/.test(body)) fence = !fence;
    else if (!fence && !/^\s*(\||#|<\/?[\w:-]+(\s[^<>]*)?\/?>\s*$)/.test(body)) {
      let a = s;
      for (let i = s; i < e; i++) {
        const c = text[i];
        if ((c === '.' || c === '!' || c === '?') && (i + 1 === e || text[i + 1] === ' ') && !ABBREV.test(text.slice(Math.max(a, i - 8), i))) {
          push(a, i + 1);
          a = i + 1;
        }
      }
      push(a, e);
    }
    s = e + step;
  }
  return out;
}

/* A sentence as the answer shows it: the words exactly, without a list marker in front or markdown bold around. */
const display = (s) => s.replace(/^\s*(?:[-*•>]|\d+[.)])\s+/, '').replace(/\*\*/g, '').trim();
const norm = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function similar(a, b) {
  if (a === b) return true;
  const x = new Set(a.split(' ')), y = new Set(b.split(' '));
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / Math.max(1, x.size + y.size - both) >= 0.8;
}

const formats = new Map();
function parts(at) {
  let f = formats.get(zone());
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: zone(), weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
    formats.set(zone(), f);
  }
  const o = {};
  for (const p of f.formatToParts(new Date(at))) o[p.type] = p.value;
  return o;
}
function dayOf(at) {
  const p = parts(at);
  return `${p.weekday} ${p.month} ${p.day}${p.year !== parts(Date.now()).year ? `, ${p.year}` : ''}`;
}
function timeOf(at) {
  const p = parts(at);
  return `${p.hour}:${p.minute} ${String(p.dayPeriod).toLowerCase()}`;
}
const zoneName = (at) => parts(at).timeZoneName;
function later(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return m <= 1 ? 'A minute later' : `${m} minutes later`;
  const h = Math.round(m / 60);
  return h <= 1 ? 'An hour later' : `${h} hours later`;
}
/* A conversation's title as a fact sentence names it: on one line, its double quotes made single, cut at a word near
   80 characters (a title can be a whole first prompt). */
function titled(t) {
  let s = String(t || 'untitled').replace(/\s+/g, ' ').replace(/["\u201c\u201d]/g, "'").trim();
  if (s.length > 80) s = `${s.slice(0, s.lastIndexOf(' ', 80) > 40 ? s.lastIndexOf(' ', 80) : 80).replace(/[\s,;:]+$/, '')}…`;
  return `"${s}"`;
}

/* Words someone other than the owner put in a user line: a teammate's message, a task's notice, a tool's JSON. */
const NOT_OWNER = /<\/?teammate-message\b|<task-notification>|^\s*Another Claude session sent a message|\{"type":/;

/* One of s-tree's calls (relation, splitAt, family), or null without the tree or when it fails. */
function treeCall(tree, name, ...args) {
  if (!tree || typeof tree[name] !== 'function') return null;
  try {
    return tree[name](...args) || null;
  } catch (e) {
    console.error(`[flow] answer: the conversation tree failed on ${name}(${args.join(', ')}): ${e.message}`);
    return null;
  }
}
/* What b is to a: { kind: same | branch | parent | sibling | relative | none, uuid, at, madeAt }, or null. */
const relation = (tree, a, b) => treeCall(tree, 'relation', a, b);

/* Where a said sentence is, for a conversation not named just before: its title, window, machine and how it stands to
   one already named in the answer. A branch says when it was made; the original says whether this is from before or
   after the branch. A branch keeps its parent's title, so with the same title the relation names it on its own. */
function placeOf(conv, title, win, host, tree, named, at) {
  let rel = null, of = null;
  for (const m of named) {
    const r = relation(tree, m.sid, conv);
    if (r && ['branch', 'parent', 'sibling', 'relative'].includes(r.kind)) {
      rel = r;
      of = m.title;
      break;
    }
  }
  if (!rel) {
    // a branch is one whether or not its original is in the answer
    const split = treeCall(tree, 'splitAt', conv);
    const family = split && split.parent ? treeCall(tree, 'family', conv) : null;
    const parent = family && Array.isArray(family.members) ? family.members.find((m) => m.sessionId === split.parent) : null;
    if (parent && parent.title) {
      rel = { kind: 'branch', at: split.at, madeAt: split.madeAt };
      of = parent.title;
    }
  }
  const made = rel && (rel.madeAt || rel.at);
  const madeText = made ? ` made ${dayOf(made) === dayOf(at) ? 'at' : `on ${dayOf(made)} at`} ${timeOf(made)}` : '';
  const sideText = made && at ? (at >= made ? ', after the branch' : ', before the branch') : '';
  const extra = (win && win.ws ? (win.title ? `, window ${titled(win.title)} in ${win.ws}` : `, a window in ${win.ws}`) : '')
    + (host ? (host === 'claude-agents' ? ', on the VM' : `, on ${host}`) : '');
  if (rel && titled(of) === titled(title)) {
    const head = { branch: `in a branch of ${titled(of)}${madeText}`, parent: `in the original ${titled(of)}${sideText}`,
      sibling: `in another branch of ${titled(of)}`, relative: `in a related branch of ${titled(of)}` }[rel.kind];
    return head + extra;
  }
  const tail = !rel ? '' : { branch: `, a branch of ${titled(of)}${madeText}`, parent: `, the original of ${titled(of)}${sideText}`,
    sibling: `, another branch of the conversation ${titled(of)} came from`, relative: `, of the same family of branches as ${titled(of)}` }[rel.kind];
  return `in ${titled(title)}${extra}${tail}`;
}

const sentenceAsks = new WeakMap();   // the index's sentences function -> Map `${question}|${ids}` -> { done, got, error }

/* The index's sentences of these conversations for the question, if they come within SENTENCE_WAIT_MS: an array, or
   null when they are late (kept for the next list) or failed. */
async function indexSentences(deps, question, sids, timing) {
  const key = `${question}|${sids.join(',')}`;
  let asks = sentenceAsks.get(deps.sentences);
  if (!asks) {
    asks = new Map();
    sentenceAsks.set(deps.sentences, asks);
  }
  let a = asks.get(key);
  if (!a) {
    const ts = process.hrtime.bigint();
    a = { done: false, got: null, error: null };
    a.promise = Promise.resolve().then(() => deps.sentences({ text: question, kinds: ['sentence'], sessionIds: sids, k: 80 })).then((got) => {
      a.got = got;
    }, (e) => {
      a.error = e;
    }).finally(() => {
      a.done = true;
      a.ms = Number(process.hrtime.bigint() - ts) / 1e6;
    });
    asks.set(key, a);
    if (asks.size > 50) asks.delete(asks.keys().next().value);
  }
  if (!a.done) {
    let timer = null;
    await Promise.race([a.promise, new Promise((res) => { timer = setTimeout(res, SENTENCE_WAIT_MS); })]);
    clearTimeout(timer);
  }
  timing.sentencesMs = a.done ? a.ms : SENTENCE_WAIT_MS;
  if (!a.done) {
    timing.sentencesLate = true;
    return null;
  }
  if (a.error) {
    asks.delete(key);
    throw a.error;
  }
  return a.got;
}

/* The said sentences: candidates from the best conversation places, scored, and the best few of them. */
async function chooseSaid(question, convs, match, idf, deps, timing) {
  const sids = convs.map((c) => c.sid);
  let rows = null;
  if (deps && typeof deps.sentences === 'function' && sids.length) {
    try {
      const got = await indexSentences(deps, question, sids, timing);
      if (Array.isArray(got) && got.length) {
        // each unit cut again by the answer's own sentence rules (a unit can hold several sentences or lines), its
        // char range moved with it
        rows = [];
        for (const x of got) {
          if (!x || !x.where || typeof x.excerpt !== 'string' || NOT_OWNER.test(x.excerpt)) continue;
          const vec = x.signals && Number.isFinite(x.signals.vector) && x.signals.vector !== 0 ? x.signals.vector : null;
          const base = Number.isInteger(x.where.from) ? x.where.from : null;
          for (const sp of sentencesOf(x.excerpt)) {
            const lead = (/^\s*(?:[-*•>]|\d+[.)])\s+/.exec(x.excerpt.slice(sp.start, sp.end)) || [''])[0].length;
            const where = base == null ? x.where : { ...x.where, from: base + sp.start + lead, to: base + sp.end };
            rows.push({ id: `${x.id}|${sp.start}`, raw: x.excerpt.slice(sp.start, sp.end), where, at: x.at || x.where.at || null, sid: x.where.sessionId, vec });
          }
        }
        if (!rows.length) rows = null;
      }
    } catch (e) {
      console.error(`[flow] answer: the index could not give sentences, splitting the turns: ${e.message}`);
    }
  }
  if (!rows) {
    rows = [];
    for (const c of convs) {
      for (const u of c.units) {
        if (u.res.kind === 'digest' || (u.where.role !== 'user' && u.where.role !== 'assistant') || (u.where.role === 'user' && NOT_OWNER.test(u.text))) continue;
        for (const s of sentencesOf(u.text)) rows.push({ id: `${u.res.id}|${s.start}`, raw: u.text.slice(s.start, s.end), where: u.where, at: u.at, sid: c.sid, rank: u.rank, vec: null });
      }
    }
  }
  const at = new Map(convs.map((c, i) => [c.sid, i]));
  rows = rows.filter((x) => at.has(x.sid));
  for (const x of rows) {
    x.text = display(x.raw);
    x.hits = hitsIn(x.text, 0, x.text.length, match);
    x.lex = score(x.hits, idf, x.text.length);
    x.content = x.hits.some((h) => h.t.weight >= 0.5);
    x.place = at.get(x.sid);
  }
  // the ranker's word on each turn: where the first of its units stands in the list
  const turnRank = new Map();
  for (const c of convs) for (const u of c.units) if (!turnRank.has(u.where.uuid) || turnRank.get(u.where.uuid) > u.rank) turnRank.set(u.where.uuid, u.rank);
  const bestLex = Math.max(0, ...rows.map((x) => x.lex));
  const bestVec = Math.max(0, ...rows.map((x) => x.vec || 0));
  const vectors = bestVec > 0;
  for (const x of rows) {
    const lexN = bestLex > 0 ? x.lex / bestLex : 0;
    const vecN = vectors && x.vec ? Math.max(0, x.vec) / bestVec : 0;
    const prior = 1 - 0.12 * x.place;
    const turn = turnRank.has(x.where.uuid) ? 1 / (1 + turnRank.get(x.where.uuid) / 5) : 0;
    x.s = vectors ? 0.45 * lexN + 0.3 * vecN + 0.1 * prior + 0.15 * turn : 0.65 * lexN + 0.1 * prior + 0.25 * turn;
    x.ok = x.content || (vectors && vecN >= 0.9);
  }
  // One sentence once. A branch copies its parent's turns, so the same sentence can come from both: it was said in the
  // parent, which keeps it with the better score of the two. Done before the cut, so a copy never stands in for it.
  const kept = [];
  for (const x of rows.filter((y) => y.ok).sort((a, b) => b.s - a.s || a.place - b.place)) {
    x.key = norm(x.text);
    const twin = kept.findIndex((y) => similar(y.key, x.key));
    if (twin < 0) {
      kept.push(x);
      continue;
    }
    const y = kept[twin];
    const rel = y.sid !== x.sid ? relation(deps && deps.tree, y.sid, x.sid) : null;
    if (rel && rel.kind === 'parent') {
      x.s = Math.max(x.s, y.s);
      kept[twin] = x;
    }
  }
  kept.sort((a, b) => b.s - a.s || a.place - b.place);
  const top = kept.length ? kept[0].s : 0;
  const chosen = [];
  const perPlace = new Map();
  for (const x of kept) {
    if (chosen.length >= PROSE_SAID || x.s < 0.6 * top) break;
    if ((perPlace.get(x.sid) || 0) >= PROSE_PER_PLACE) continue;
    chosen.push(x);
    perPlace.set(x.sid, (perPlace.get(x.sid) || 0) + 1);
  }
  return chosen;
}

/* The prose: the chosen sentences in time order, each after a sentence of the facts that place it. */
async function proseOf(question, convs, placeNo, match, idf, deps, windows, timing) {
  const chosen = await chooseSaid(question, convs, match, idf, deps, timing);
  chosen.sort((a, b) => (a.at || 0) - (b.at || 0) || a.place - b.place || (a.where.offset || 0) - (b.where.offset || 0) || (a.where.from || 0) - (b.where.from || 0));
  const out = [];
  const named = [];
  let prev = null;
  for (const x of chosen) {
    const conv = convs.find((c) => c.sid === x.sid);
    const same = prev && prev.sid === x.sid;
    const bits = [];
    if (x.at && (!prev || !prev.at || dayOf(x.at) !== dayOf(prev.at))) bits.push(`On ${dayOf(x.at)} at ${timeOf(x.at)}${prev ? '' : ` ${zoneName(x.at)}`}`);
    else if (x.at && prev && prev.at && x.at - prev.at >= 60000) bits.push(later(x.at - prev.at));
    if (!same) {
      const win = windows && windows[x.sid] ? windows[x.sid] : deps && typeof deps.windowOf === 'function' ? deps.windowOf(x.sid) : null;
      bits.push(placeOf(x.sid, conv.title, win, x.where.host, deps && deps.tree, named, x.at));
      if (!named.some((m) => m.sid === x.sid)) named.push({ sid: x.sid, title: conv.title });
    }
    const role = x.where.role;
    const who = role === 'user' ? 'you' : x.where.provider === 'codex' ? 'codex' : 'claude';
    const verb = role === 'user' ? (/\?\s*$/.test(x.text) ? 'you asked' : 'you said') : `${who === 'codex' ? 'Codex' : 'Claude'} answered`;
    const where = { ...x.where };
    const placeN = placeNo.get(x.sid);
    if (!(same && prev.where.uuid === x.where.uuid && prev.role === role && !bits.length)) {
      const lead = bits.length ? `${bits.join(', ')}, ${verb}:` : `${verb}:`;
      out.push({ text: lead[0].toUpperCase() + lead.slice(1), said: false, where, at: x.at, place: placeN, ...(prev && !same ? { para: true } : {}) });
    }
    out.push({ text: x.text, said: true, who, where, at: x.at, place: placeN, hits: x.hits.map((h) => [h.start, h.end]) });
    prev = { sid: x.sid, at: x.at, where: x.where, role };
  }
  return out;
}

async function places(req, deps) {
  const t0 = process.hrtime.bigint();
  const r = req && typeof req === 'object' ? req : {};
  const results = (Array.isArray(r.results) ? r.results : []).filter((x) => x && typeof x.id === 'string' && x.where && typeof x.where === 'object');
  const terms = termsOf(r.question, r.thread, r.terms);
  const st = stateOf(JSON.stringify(terms.map((t) => [t.word, t.weight])));
  const tp = process.hrtime.bigint();
  const read = await readTexts(results, deps && deps.passages);
  const passagesMs = Number(process.hrtime.bigint() - tp) / 1e6;
  const textOf = (res) => {
    const cached = read.get(res.id);
    return cached ? cached.text : String(res.excerpt || '');
  };
  if (!st.spelled) st.spelled = spelledIn(terms, results.map(textOf));
  const match = matcher(terms, st.spelled);

  // Each result's text, its lines and the hits in each line.
  const units = results.map((res, rank) => {
    const cached = read.get(res.id);
    const text = textOf(res);
    const where = (cached && cached.where) || res.where;
    const kind = where.kind === 'turn' && res.kind !== 'digest' ? 'turn' : res.kind || where.kind;
    const segs = segments(text, where.kind).map((seg) => ({ ...seg, hits: hitsIn(text, seg.start, seg.end, match) }));
    return { res, rank, text, where, kind, segs, at: (cached && cached.at) || res.at || where.at || null, who: whoOf(cached, res) };
  });

  // A term that matches in many of these units says less about which line answers.
  const df = new Map();
  for (const u of units) {
    const inUnit = new Set();
    for (const s of u.segs) for (const h of s.hits) inUnit.add(h.t.word);
    for (const w of inUnit) df.set(w, (df.get(w) || 0) + 1);
  }
  const idf = st.idf;
  for (const t of terms) if (!idf.has(t.word) && df.has(t.word)) idf.set(t.word, 1 + Math.log((units.length + 1) / (df.get(t.word) + 1)));
  const meant = await byMeaning(units, String(r.question || ''), deps && deps.embed);

  const byKey = new Map();
  for (const u of units) {
    const key = placeKey(u.res);
    let p = byKey.get(key);
    if (!p) {
      p = { key, first: u, units: [], lines: [], matching: 0 };
      byKey.set(key, p);
    }
    p.units.push(u);
    const scored = u.segs.map((s) => ({ s, v: score(s.hits, idf, u.text.slice(s.start, s.end).trim().length) })).filter((x) => x.v > 0).sort((a, b) => b.v - a.v || a.s.start - b.s.start);
    p.matching += scored.length;
    let picks = scored.slice(0, LINES_PER_UNIT).map((x) => x.s);
    if (meant.has(u)) picks = [meant.get(u)];
    else if (!picks.length && u.segs.length) picks = [u.segs[0]];
    picks.forEach((s, nth) => {
      const q = shown(u.text, s, s.hits);
      p.lines.push({ id: u.res.id, text: q.text, where: lineWhere(u.where, u.text, s, q.text), at: u.at, who: u.who, hits: q.hits, rank: u.rank, nth, v: s.hits.length ? score(s.hits, idf) : 0, ...(nth === 0 && imageOf(u.res) ? { image: imageOf(u.res) } : {}) });
    });
    if (!u.segs.length && u.text.trim()) {
      const q = { text: u.text.trim().slice(0, LINE_CHARS), hits: [] };
      p.lines.push({ id: u.res.id, text: q.text, where: u.where, at: u.at, who: u.who, hits: [], rank: u.rank, nth: 0, v: 0, ...(imageOf(u.res) ? { image: imageOf(u.res) } : {}) });
    }
    if (!u.text.trim() && imageOf(u.res)) {
      p.lines.push({ id: u.res.id, text: '', where: u.where, at: u.at, who: u.who, hits: [], rank: u.rank, nth: 0, v: 0, image: imageOf(u.res) });
    }
  }

  const out = [];
  for (const p of byKey.values()) {
    // Each unit's best line in the ranker's order, then their second lines: the ranker judges a unit better than
    // words do, so its order between units stands. One quote of a line once.
    p.lines.sort((a, b) => a.nth - b.nth || a.rank - b.rank);
    const seen = new Set();
    const lines = p.lines.filter((l) => {
      const k = `${l.text}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const shownLines = lines.slice(0, LINES_PER_PLACE);
    const best = p.first;
    const head = shownLines[0];
    out.push({
      id: p.key,
      kind: best.kind,
      title: best.res.title || '',
      where: head ? head.where : best.where,
      at: Math.max(0, ...p.units.map((u) => Number(u.at) || 0)) || null,
      score: Number(best.res.score) || 0,
      ...(best.res.why ? { why: best.res.why } : {}),
      ...(shownLines.find((l) => l.image) ? { image: shownLines.find((l) => l.image).image } : {}),
      lines: shownLines.map(({ rank, nth, v, ...l }) => l),
      more: Math.max(0, p.matching - shownLines.filter((l) => l.v > 0).length),
    });
  }
  const marked = new Set();
  for (const u of units) for (const s of u.segs) for (const h of s.hits) marked.add(u.text.slice(h.start, h.end).toLowerCase());
  const convs = [];
  const placeNo = new Map();
  [...byKey.values()].forEach((p, i) => {
    if (p.first.where.kind !== 'turn' || !p.first.where.sessionId) return;
    placeNo.set(p.first.where.sessionId, i + 1);
    if (convs.length < PROSE_PLACES) convs.push({ sid: p.first.where.sessionId, title: p.first.res.title || '', units: p.units });
  });
  const windows = r.windows && typeof r.windows === 'object' ? r.windows : null;
  const timing = { sentencesMs: 0, sentencesLate: false };
  const prose = await proseOf(String(r.question || ''), convs, placeNo, match, idf, deps, windows, timing);
  return { places: out, prose, terms: [...marked].slice(0, 60), ms: Number(process.hrtime.bigint() - t0) / 1e6, passagesMs, sentencesMs: timing.sentencesMs, sentencesLate: timing.sentencesLate };
}

/* What the caches hold, for Ask's memory report. */
function stats() {
  let vectorBytes = 0;
  for (const v of vecs.values()) vectorBytes += v.byteLength;
  let textChars = 0;
  for (const t of texts.values()) textChars += t.text.length;
  return { texts: texts.size, textChars, vectors: vecs.size, vectorBytes, questions: asked.size };
}

module.exports = { places, stats, termsOf, segments, sentencesOf, stem, within, matcher, placeKey };
