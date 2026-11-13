'use strict';
// BERT's uncased WordPiece tokenizer, as Hugging Face's tokenizers runs it for the embedding model (BertNormalizer with
// clean_text, handle_chinese_chars and lowercase, so accents are stripped too; BertPreTokenizer; WordPiece with "##"
// and 100 characters a word at most). Same ids as the Rust library; test/embed-tokenizer-test.js checks that on the
// corpus. Text that is all ASCII, nearly all of it here, takes a path with no Unicode work.

const fs = require('fs');

const NON_ASCII = /[^\x00-\x7f]/;
const ASCII_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const ASCII_WORDS = /[a-z0-9]+|[!-/:-@[-`{-~]/g;
// The Rust library's is_control: categories Cc, Cf, Cn, Co and Cs, but never tab, newline or carriage return.
const CONTROL = /(?![\t\n\r])[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Cs}\u0000\ufffd]/gu;
const SPACE = /[\t\n\r\p{White_Space}]/gu;
const MARK = /\p{Mn}/gu;
const PUNCT = /[!-/:-@[-`{-~]|\p{P}/u;
const CJK = /([\u{4e00}-\u{9fff}\u{3400}-\u{4dbf}\u{20000}-\u{2a6df}\u{2a700}-\u{2b73f}\u{2b740}-\u{2b81f}\u{2b820}-\u{2ceaf}\u{f900}-\u{faff}\u{2f800}-\u{2fa1f}])/gu;
const MAX_WORD = 100;
const CACHE = 50000;

class WordPiece {
  /* tokenizerJson: the model's tokenizer.json (a path or the parsed object). */
  constructor(tokenizerJson) {
    const t = typeof tokenizerJson === 'string' ? JSON.parse(fs.readFileSync(tokenizerJson, 'utf8')) : tokenizerJson;
    const m = t && t.model;
    if (!m || m.type !== 'WordPiece') throw new Error(`embed tokenizer: expected a WordPiece model, got ${m && m.type}`);
    const n = t.normalizer || {};
    if (n.type !== 'BertNormalizer' || n.lowercase !== true || n.clean_text === false || n.handle_chinese_chars === false || n.strip_accents === false) {
      throw new Error(`embed tokenizer: expected BERT's uncased normalizer, got ${JSON.stringify(n)}`);
    }
    if (!t.pre_tokenizer || t.pre_tokenizer.type !== 'BertPreTokenizer') throw new Error('embed tokenizer: expected BertPreTokenizer');
    if ((m.continuing_subword_prefix || '##') !== '##' || (m.max_input_chars_per_word || MAX_WORD) !== MAX_WORD) throw new Error('embed tokenizer: unexpected WordPiece settings');
    this.vocab = new Map(Object.entries(m.vocab));
    const id = (tok) => {
      const v = this.vocab.get(tok);
      if (v === undefined) throw new Error(`embed tokenizer: ${tok} is not in the vocabulary`);
      return v;
    };
    this.unk = id(m.unk_token || '[UNK]');
    this.cls = id('[CLS]');
    this.sep = id('[SEP]');
    this.pad = id('[PAD]');
    this.cache = new Map();
  }

  /* The ids of text without [CLS] and [SEP]. */
  encode(text) {
    const out = [];
    let s = String(text == null ? '' : text);
    if (!NON_ASCII.test(s)) {
      s = s.replace(ASCII_CONTROL, '').toLowerCase();
      ASCII_WORDS.lastIndex = 0;
      let m;
      while ((m = ASCII_WORDS.exec(s))) this.word(m[0], out);
      return out;
    }
    s = s.replace(CONTROL, '').replace(SPACE, ' ').replace(CJK, ' $1 ').normalize('NFD').replace(MARK, '');
    // One character at a time, as the Rust library lowercases: a final sigma stays σ.
    let lc = '';
    for (const c of s) lc += c.toLowerCase();
    for (const chunk of lc.split(' ')) {
      if (!chunk) continue;
      let start = 0;
      const cs = Array.from(chunk);
      for (let i = 0; i < cs.length; i++) {
        if (!PUNCT.test(cs[i])) continue;
        if (i > start) this.word(cs.slice(start, i).join(''), out);
        this.word(cs[i], out);
        start = i + 1;
      }
      if (start < cs.length) this.word(start ? cs.slice(start).join('') : chunk, out);
    }
    return out;
  }

  word(w, out) {
    const hit = this.cache.get(w);
    if (hit !== undefined) {
      if (typeof hit === 'number') out.push(hit);
      else for (const x of hit) out.push(x);
      return;
    }
    const ids = this.pieces(w);
    if (this.cache.size >= CACHE) this.cache.clear();
    this.cache.set(w, ids.length === 1 ? ids[0] : ids);
    for (const x of ids) out.push(x);
  }

  /* Greedy longest match first, as the Rust library: a word with no split into known pieces is one [UNK]. */
  pieces(w) {
    const cs = NON_ASCII.test(w) ? Array.from(w) : null;
    const len = cs ? cs.length : w.length;
    if (len > MAX_WORD) return [this.unk];
    const sub = cs ? (a, b) => cs.slice(a, b).join('') : (a, b) => w.slice(a, b);
    const ids = [];
    let start = 0;
    while (start < len) {
      let end = len;
      let found;
      while (start < end) {
        const piece = start ? `##${sub(start, end)}` : sub(start, end);
        found = this.vocab.get(piece);
        if (found !== undefined) break;
        end -= 1;
      }
      if (found === undefined) return [this.unk];
      ids.push(found);
      start = end;
    }
    return ids;
  }
}

module.exports = { WordPiece };
