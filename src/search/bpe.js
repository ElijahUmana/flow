'use strict';
// BPE tokenizers as Hugging Face's tokenizers library runs them from a tokenizer.json, for the models Ask measures
// that are not BERT's WordPiece: ModernBERT's (NFC, GPT-2 byte-level BPE; LateOn, mxbai-edge-colbert) and Gemma's
// (spaces to "▁", one BPE over the whole text with byte fallback; EmbeddingGemma). Same ids as the Rust library;
// test/search-tokenizers-test.js checks that. Only the pieces these files use are implemented, and anything else in
// a tokenizer.json is refused rather than silently tokenized another way.

const fs = require('fs');

// GPT-2's split, as the ByteLevel pre-tokenizer runs it.
const BYTE_LEVEL_SPLIT = /'s|'t|'re|'ve|'m|'ll|'d| ?\p{L}+| ?\p{N}+| ?[^\s\p{L}\p{N}]+|\s+(?!\S)|\s+/gu;
const CACHE = 50000;

function byteLevelAlphabet() {
  const bs = [];
  for (let b = 33; b <= 126; b++) bs.push(b);
  for (let b = 161; b <= 172; b++) bs.push(b);
  for (let b = 174; b <= 255; b++) bs.push(b);
  const cs = bs.slice();
  let n = 0;
  for (let b = 0; b < 256; b++) {
    if (!bs.includes(b)) {
      bs.push(b);
      cs.push(256 + n++);
    }
  }
  const map = new Array(256);
  bs.forEach((b, i) => { map[b] = String.fromCodePoint(cs[i]); });
  return map;
}

function normalizer(n) {
  if (!n) return (s) => s;
  switch (n.type) {
    case 'NFC': return (s) => s.normalize('NFC');
    case 'Replace': {
      if (!n.pattern || typeof n.pattern.String !== 'string') throw new Error(`bpe: Replace with ${JSON.stringify(n.pattern)} is not supported`);
      const from = n.pattern.String;
      const to = n.content;
      return (s) => s.split(from).join(to);
    }
    case 'Sequence': {
      const fs_ = n.normalizers.map(normalizer);
      return (s) => fs_.reduce((x, f) => f(x), s);
    }
    default: throw new Error(`bpe: normalizer ${n.type} is not supported`);
  }
}

function preTokenizer(p, alphabet) {
  if (!p) return (s) => [s];
  switch (p.type) {
    case 'ByteLevel': {
      if (p.add_prefix_space || p.use_regex === false) throw new Error('bpe: ByteLevel with add_prefix_space or without its regex is not supported');
      return (s) => {
        const out = [];
        BYTE_LEVEL_SPLIT.lastIndex = 0;
        let m;
        while ((m = BYTE_LEVEL_SPLIT.exec(s))) {
          let w = '';
          for (const b of Buffer.from(m[0], 'utf8')) w += alphabet[b];
          out.push(w);
        }
        return out;
      };
    }
    case 'Split': {
      if (!p.pattern || typeof p.pattern.String !== 'string' || p.behavior !== 'MergedWithPrevious' || p.invert) throw new Error(`bpe: Split ${JSON.stringify(p)} is not supported`);
      const d = p.pattern.String;
      return (s) => {
        const out = [];
        let from = 0;
        let at;
        while ((at = s.indexOf(d, from)) >= 0) {
          out.push(s.slice(from, at + d.length));
          from = at + d.length;
        }
        if (from < s.length) out.push(s.slice(from));
        return out;
      };
    }
    default: throw new Error(`bpe: pre-tokenizer ${p.type} is not supported`);
  }
}

/* Added tokens matched leftmost-longest, as the library's Aho-Corasick does: a trie walked from each position. */
class Matcher {
  constructor(tokens) {
    this.root = new Map();
    this.first = new Set();
    for (const t of tokens) {
      if (t.single_word) throw new Error(`bpe: single_word added tokens are not supported (${t.content})`);
      let node = this.root;
      for (const c of t.content) {
        if (!node.has(c)) node.set(c, new Map());
        node = node.get(c);
      }
      node.set('', t);
      this.first.add(t.content[0]);
    }
  }

  /* [{ start, end, token }] in s, by UTF-16 index. */
  find(s) {
    const out = [];
    if (!this.first.size) return out;
    let i = 0;
    while (i < s.length) {
      if (!this.first.has(s[i])) {
        i++;
        continue;
      }
      let node = this.root;
      let j = i;
      let best = null;
      while (j < s.length) {
        const cp = s.codePointAt(j);
        const c = String.fromCodePoint(cp);
        node = node.get(c);
        if (!node) break;
        j += c.length;
        if (node.has('')) best = { end: j, token: node.get('') };
      }
      if (!best) {
        i++;
        continue;
      }
      let start = i;
      let end = best.end;
      if (best.token.lstrip) while (start > 0 && /\s/u.test(s[start - 1]) && (!out.length || start > out[out.length - 1].end)) start--;
      if (best.token.rstrip) while (end < s.length && /\s/u.test(s[end])) end++;
      out.push({ start, end, token: best.token });
      i = end;
    }
    return out;
  }
}

class BPE {
  /* tokenizerJson: the model's tokenizer.json (a path or the parsed object). */
  constructor(tokenizerJson) {
    const t = typeof tokenizerJson === 'string' ? JSON.parse(fs.readFileSync(tokenizerJson, 'utf8')) : tokenizerJson;
    const m = t && t.model;
    if (!m || m.type !== 'BPE') throw new Error(`bpe: expected a BPE model, got ${m && m.type}`);
    if (m.dropout || m.continuing_subword_prefix || m.end_of_word_suffix || m.ignore_merges) throw new Error('bpe: dropout, subword prefixes, suffixes and ignore_merges are not supported');
    this.vocab = new Map(Object.entries(m.vocab));
    for (const a of t.added_tokens || []) if (!this.vocab.has(a.content)) this.vocab.set(a.content, a.id);
    this.byteFallback = !!m.byte_fallback;
    this.fuseUnk = !!m.fuse_unk;
    this.unk = m.unk_token == null ? -1 : this.vocab.get(m.unk_token);
    if (this.unk === undefined) throw new Error(`bpe: unk token ${m.unk_token} is not in the vocabulary`);
    this.bytes = new Int32Array(256).fill(-1);
    if (this.byteFallback) for (let b = 0; b < 256; b++) this.bytes[b] = this.vocab.get(`<0x${b.toString(16).toUpperCase().padStart(2, '0')}>`) ?? -1;
    // merges: (left id, right id) -> rank and merged id, keyed by left * size + right.
    this.size = 0;
    for (const id of this.vocab.values()) if (id >= this.size) this.size = id + 1;
    this.rank = new Map();
    this.merged = new Map();
    m.merges.forEach((x, rank) => {
      const [a, b] = typeof x === 'string' ? x.split(' ') : x;
      const ia = this.vocab.get(a);
      const ib = this.vocab.get(b);
      const im = this.vocab.get(a + b);
      if (ia === undefined || ib === undefined || im === undefined) throw new Error(`bpe: merge ${a} ${b} names a token outside the vocabulary`);
      // The library collects merges into a map, so a pair listed twice keeps its later rank.
      const key = ia * this.size + ib;
      this.rank.set(key, rank);
      this.merged.set(key, im);
    });
    const added = t.added_tokens || [];
    this.raw = new Matcher(added.filter((a) => !a.normalized));
    this.normed = new Matcher(added.filter((a) => a.normalized));
    this.normalize = normalizer(t.normalizer);
    this.preTokenize = preTokenizer(t.pre_tokenizer, byteLevelAlphabet());
    this.cache = new Map();
  }

  /* The ids of text, without the template's special tokens. */
  encode(text) {
    const out = [];
    const s = String(text == null ? '' : text);
    const split = (str, matcher, then) => {
      let at = 0;
      for (const x of matcher.find(str)) {
        if (x.start > at) then(str.slice(at, x.start));
        out.push(x.token.id);
        at = x.end;
      }
      if (at < str.length) then(str.slice(at));
    };
    split(s, this.raw, (piece) => split(this.normalize(piece), this.normed, (p) => {
      for (const w of this.preTokenize(p)) this.word(w, out);
    }));
    return out;
  }

  word(w, out) {
    const hit = w.length <= 64 ? this.cache.get(w) : undefined;
    if (hit !== undefined) {
      for (const x of hit) out.push(x);
      return;
    }
    const ids = this.merge(w);
    if (w.length <= 64) {
      if (this.cache.size >= CACHE) this.cache.clear();
      this.cache.set(w, ids);
    }
    for (const x of ids) out.push(x);
  }

  /* The library's Word::merge_all: a heap of candidate pairs by rank then position; a popped pair that no longer
     holds (a side already merged away) is skipped. */
  merge(w) {
    const ids = [];
    for (const c of w) {
      const id = this.vocab.get(c);
      if (id !== undefined) {
        ids.push(id);
        continue;
      }
      if (this.byteFallback) {
        const bs = Buffer.from(c, 'utf8');
        const by = [...bs].map((b) => this.bytes[b]);
        if (by.every((x) => x >= 0)) {
          ids.push(...by);
          continue;
        }
      }
      if (this.unk < 0) throw new Error(`bpe: ${JSON.stringify(c)} has no token and the model has no unknown token`);
      if (this.fuseUnk && ids.length && ids[ids.length - 1] === this.unk) continue;
      ids.push(this.unk);
    }
    const n = ids.length;
    if (n < 2) return ids;
    const sym = Int32Array.from(ids);
    const prev = new Int32Array(n);
    const next = new Int32Array(n);
    const alive = new Uint8Array(n).fill(1);
    for (let i = 0; i < n; i++) {
      prev[i] = i - 1;
      next[i] = i + 1 < n ? i + 1 : -1;
    }
    const heap = [];
    const less = (a, b) => (a.rank !== b.rank ? a.rank < b.rank : a.pos < b.pos);
    const push = (x) => {
      heap.push(x);
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (!less(heap[i], heap[p])) break;
        [heap[i], heap[p]] = [heap[p], heap[i]];
        i = p;
      }
    };
    const pop = () => {
      const top = heap[0];
      const last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1;
          const r = l + 1;
          let k = i;
          if (l < heap.length && less(heap[l], heap[k])) k = l;
          if (r < heap.length && less(heap[r], heap[k])) k = r;
          if (k === i) break;
          [heap[i], heap[k]] = [heap[k], heap[i]];
          i = k;
        }
      }
      return top;
    };
    const consider = (i) => {
      const j = next[i];
      if (j < 0) return;
      const key = sym[i] * this.size + sym[j];
      const rank = this.rank.get(key);
      if (rank !== undefined) push({ rank, pos: i, id: this.merged.get(key) });
    };
    for (let i = 0; i < n - 1; i++) consider(i);
    while (heap.length) {
      const top = pop();
      const i = top.pos;
      if (!alive[i]) continue;
      const j = next[i];
      if (j < 0) continue;
      if (this.merged.get(sym[i] * this.size + sym[j]) !== top.id) continue;
      sym[i] = top.id;
      alive[j] = 0;
      next[i] = next[j];
      if (next[j] >= 0) prev[next[j]] = i;
      if (prev[i] >= 0) consider(prev[i]);
      consider(i);
    }
    const res = [];
    for (let i = 0; i >= 0; i = next[i]) res.push(sym[i]);
    return res;
  }
}

module.exports = { BPE };
