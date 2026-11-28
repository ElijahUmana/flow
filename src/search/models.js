'use strict';
// Ask's local models, all run by the ONNX Runtime vendored in src/vendor/onnxruntime: no Python, no network. One
// loader for the three kinds Ask measures (ASK.md Addendum B 1):
//   embed(texts, { query })       one unit-length vector per text (single-vector retrieval)
//   tokens(texts, { query })      one unit-length vector per token (late interaction, scored with maxSim)
//   score(query, texts)           a cross-encoder's logit per (query, text) pair (rerankers)
// SPECS says how each model wants its text: tokenizer, prompts or prefix tokens, pooling, lengths. Files live in
// <dir>/<id>/: tokenizer.json and the ONNX file named by `file`.

const fs = require('fs');
const path = require('path');
const { WordPiece } = require('./wordpiece');
const { BPE } = require('./bpe');

const MODEL_DIR = path.join(__dirname, 'models');
const RETRIEVE = 'Represent this sentence for searching relevant passages: ';
const PUNCT = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'.split('');
const SPECS = {
  'minilm-l6': { kind: 'embed', dims: 384, file: 'onnx/model_quantized.onnx', pool: 'mean', max: 256 },
  'arctic-xs': { kind: 'embed', dims: 384, file: 'onnx/model_quantized.onnx', pool: 'cls', max: 512, query: RETRIEVE },
  'arctic-s': { kind: 'embed', dims: 384, file: 'onnx/model_quantized.onnx', pool: 'cls', max: 512, query: RETRIEVE },
  'bge-small': { kind: 'embed', dims: 384, file: 'onnx/model_quantized.onnx', pool: 'cls', max: 512, query: RETRIEVE },
  'e5-small': { kind: 'embed', dims: 384, file: 'onnx/model_quantized.onnx', pool: 'mean', max: 512, query: 'query: ', doc: 'passage: ' },
  'gte-small': { kind: 'embed', dims: 384, file: 'onnx/model_quantized.onnx', pool: 'mean', max: 512 },
  'mxbai-xs': { kind: 'embed', dims: 384, file: 'onnx/model_quantized.onnx', pool: 'mean', max: 512 },
  // EmbeddingGemma: the graph pools, projects and normalizes (sentence_embedding); Matryoshka dims are its prefixes.
  gemma2: { kind: 'embed', dims: 768, file: 'onnx/model_q4.onnx', pool: 'graph', max: 2048, query: 'task: search result | query: ', doc: 'title: none | text: ', media: true },
  gemma300: { kind: 'embed', dims: 768, file: 'onnx/model_q4.onnx', pool: 'graph', max: 2048, query: 'task: search result | query: ', doc: 'title: none | text: ' },
  // ColBERT-style: a prefix token after the first special token, queries cut at qLen, documents at dLen, and a
  // document's punctuation tokens dropped before scoring (PyLate's skiplist). expand: a query is padded to qLen with
  // that [MASK] id, not attended to but scored, as PyLate's query expansion does.
  'answerai-colbert': { kind: 'late', file: 'model_int8.onnx', qPrefix: 1, dPrefix: 2, qLen: 32, dLen: 300, expand: 103 },
  'mxbai-colbert-17m': { kind: 'late', file: 'model_int8.onnx', qPrefix: 50368, dPrefix: 50369, qLen: 48, dLen: 512, lower: true },
  'mxbai-colbert-32m': { kind: 'late', file: 'model_int8.onnx', qPrefix: 50368, dPrefix: 50369, qLen: 48, dLen: 512, lower: true },
  'lateon-code-edge': { kind: 'late', file: 'model_int8.onnx', qPrefix: 50368, dPrefix: 50369, qLen: 256, dLen: 2048, lower: true },
  lateon: { kind: 'late', file: 'model_int8.onnx', qPrefix: 50368, dPrefix: 50369, qLen: 32, dLen: 300 },
};

let ortModule = null;
function ort() {
  // Without it ONNX Runtime posts telemetry to mobile.events.data.microsoft.com. In a worker thread this assignment does
  // not reach the library; Flow's main.js sets it for those.
  process.env.ORT_DISABLE_TELEMETRY = '1';
  if (!ortModule) ortModule = require('../vendor/onnxruntime/node/dist/index.js');
  return ortModule;
}

/* The tokenizer.json's template, as the library's TemplateProcessing applies it. */
function template(tj, tok) {
  const p = tj.post_processor;
  if (!p || p.type !== 'TemplateProcessing') throw new Error(`models: post-processor ${p && p.type} is not supported`);
  const special = (name) => {
    const s = p.special_tokens[name];
    if (!s || s.ids.length !== 1) throw new Error(`models: special token ${name} is not one id`);
    return s.ids[0];
  };
  const build = (parts) => (seqs) => {
    const ids = [];
    const types = [];
    for (const x of parts) {
      if (x.SpecialToken) {
        ids.push(special(x.SpecialToken.id));
        types.push(x.SpecialToken.type_id);
      } else {
        const s = seqs[x.Sequence.id === 'A' ? 0 : 1];
        for (const id of s) {
          ids.push(id);
          types.push(x.Sequence.type_id);
        }
      }
    }
    return { ids, types };
  };
  const firstSpecials = (parts) => parts.findIndex((x) => x.Sequence);
  return {
    single: build(p.single),
    pair: build(p.pair),
    // how many ids the template adds around one sequence, and around a pair
    singleExtra: p.single.filter((x) => x.SpecialToken).length,
    pairExtra: p.pair.filter((x) => x.SpecialToken).length,
    lead: firstSpecials(p.single),
    tok,
  };
}

class Model {
  constructor(id, spec, session, tj, tok, threads) {
    this.id = id;
    this.spec = spec;
    this.session = session;
    this.tok = tok;
    this.tpl = template(tj, tok);
    this.threads = threads;
    this.inputs = new Set(session.inputNames);
    this.output = spec.pool === 'graph' ? 'sentence_embedding' : session.outputNames[0];
    if (!session.outputNames.includes(this.output)) throw new Error(`models: ${id} has no output ${this.output}`);
    const pad = tj.padding && tj.padding.pad_id;
    this.pad = Number.isInteger(pad) ? pad : 0;
    if (spec.kind === 'late') {
      this.skip = new Set();
      for (const w of PUNCT) {
        const ids = tok.encode(w);
        if (ids.length === 1) this.skip.add(ids[0]);
      }
    }
  }

  /* Runs batches of id sequences (already templated), longest-first sorted so a batch pads little; at most
     maxTokens padded tokens a batch so one run stays short. each(i, data, row, len, dim) gets every sequence's
     output: the pooled vector (dim floats at row) or, for token outputs, len rows of dim floats. */
  async run(seqs, each, maxTokens = 8192) {
    const ortm = ort();
    const order = seqs.map((_, i) => i).sort((a, b) => seqs[b].ids.length - seqs[a].ids.length);
    for (let s = 0; s < order.length;) {
      const L = seqs[order[s]].ids.length;
      const n = Math.max(1, Math.min(64, Math.floor(maxTokens / L), order.length - s));
      const batch = order.slice(s, s + n);
      s += n;
      const ids = new BigInt64Array(n * L).fill(BigInt(this.pad));
      const mask = new BigInt64Array(n * L);
      const types = this.inputs.has('token_type_ids') ? new BigInt64Array(n * L) : null;
      batch.forEach((k, r) => {
        const q = seqs[k];
        for (let j = 0; j < q.ids.length; j++) {
          ids[r * L + j] = BigInt(q.ids[j]);
          mask[r * L + j] = q.att ? BigInt(q.att[j]) : 1n;
          if (types) types[r * L + j] = BigInt(q.types[j]);
        }
      });
      const feeds = { input_ids: new ortm.Tensor('int64', ids, [n, L]), attention_mask: new ortm.Tensor('int64', mask, [n, L]) };
      if (types) feeds.token_type_ids = new ortm.Tensor('int64', types, [n, L]);
      if (this.spec.media) for (const m of ['image_features', 'video_features', 'audio_features']) feeds[m] = new ortm.Tensor('float32', new Float32Array(0), [0, 512]);
      const out = (await this.session.run(feeds, [this.output]))[this.output];
      const dim = out.dims[out.dims.length - 1];
      const data = out.data;
      batch.forEach((k, r) => each(k, data, out.dims.length === 2 ? r * dim : r * L * dim, seqs[k].ids.length, dim, L));
    }
  }

  prompt(text, query) {
    const p = query ? this.spec.query : this.spec.doc;
    return p ? p + text : text;
  }

  /* Unit-length vectors, one per text. dims cuts a Matryoshka model's vectors to their first dims. */
  async embed(texts, { query = false, dims = 0, maxTokens = 8192 } = {}) {
    if (this.spec.kind !== 'embed') throw new Error(`models: ${this.id} does not embed`);
    const room = this.spec.max - this.tpl.singleExtra;
    const seqs = texts.map((t) => this.tpl.single([this.tok.encode(this.prompt(t, query)).slice(0, room)]));
    const out = new Array(texts.length);
    await this.run(seqs, (k, data, at, len, dim, L) => {
      const d = dims && dims < dim ? dims : dim;
      const v = new Float32Array(d);
      if (this.spec.pool === 'mean') {
        for (let j = 0; j < len; j++) for (let x = 0; x < d; x++) v[x] += data[at + j * dim + x];
      } else {
        for (let x = 0; x < d; x++) v[x] = data[at + x];
      }
      out[k] = unit(v);
    }, maxTokens);
    return out;
  }

  /* Late interaction: per text, { n, dim, data } with n unit-length token vectors (a document's punctuation left out). */
  async tokens(texts, { query = false, maxTokens = 16384 } = {}) {
    if (this.spec.kind !== 'late') throw new Error(`models: ${this.id} is not a late-interaction model`);
    const cap = (query ? this.spec.qLen : this.spec.dLen) - this.tpl.singleExtra - 1;
    const seqs = texts.map((t) => {
      const s = this.tpl.single([this.tok.encode(this.spec.lower ? t.toLowerCase() : t).slice(0, cap)]);
      // the prefix token goes right after the first special token, as PyLate inserts it
      s.ids.splice(1, 0, query ? this.spec.qPrefix : this.spec.dPrefix);
      s.types.splice(1, 0, 0);
      if (query && this.spec.expand) {
        s.att = s.ids.map(() => 1);
        while (s.ids.length < this.spec.qLen) {
          s.ids.push(this.spec.expand);
          s.types.push(0);
          s.att.push(0);
        }
      }
      return s;
    });
    const out = new Array(texts.length);
    await this.run(seqs, (k, data, at, len, dim) => {
      const keep = [];
      for (let j = 0; j < len; j++) if (query || !this.skip.has(seqs[k].ids[j])) keep.push(j);
      const v = new Float32Array(keep.length * dim);
      keep.forEach((j, r) => {
        let n = 0;
        for (let x = 0; x < dim; x++) n += data[at + j * dim + x] ** 2;
        n = Math.sqrt(n) || 1;
        for (let x = 0; x < dim; x++) v[r * dim + x] = data[at + j * dim + x] / n;
      });
      out[k] = { n: keep.length, dim, data: v };
    }, maxTokens);
    return out;
  }

  /* Late interaction as a reranker: MaxSim of the query's token vectors with each text's. */
  async lateScore(query, texts, { maxTokens = 16384 } = {}) {
    const [q] = await this.tokens([query], { query: true });
    const d = await this.tokens(texts, { maxTokens });
    return Float32Array.from(d, (x) => maxSim(q, x));
  }

  /* Cross-encoder logits for (query, text) pairs, with the template's pair encoding cut to maxLength. */
  async score(query, texts, { maxLength = 512, maxTokens = 8192 } = {}) {
    const q = this.tok.encode(query);
    const seqs = texts.map((t) => {
      const room = maxLength - this.tpl.pairExtra;
      const a = q.slice(0, Math.min(q.length, Math.floor(room / 2)));
      return this.tpl.pair([a, this.tok.encode(t).slice(0, room - a.length)]);
    });
    const out = new Float32Array(texts.length);
    await this.run(seqs, (k, data, at) => { out[k] = data[at]; }, maxTokens);
    return out;
  }
}

function unit(v) {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

/* Sum over the query's tokens of its best dot product with any document token (ColBERT's MaxSim). */
function maxSim(q, d) {
  let total = 0;
  const dim = q.dim;
  for (let i = 0; i < q.n; i++) {
    let best = -Infinity;
    for (let j = 0; j < d.n; j++) {
      let s = 0;
      for (let x = 0; x < dim; x++) s += q.data[i * dim + x] * d.data[j * dim + x];
      if (s > best) best = s;
    }
    total += best;
  }
  return total;
}

/* Loads model id from <dir>/<id> (MODEL_DIR when dir is not given). spec may override SPECS (an unlisted
   cross-encoder: { kind: 'score', file }); sessionOptions go to ONNX Runtime as they are (enableCpuMemArena: false
   keeps a model's resident memory near its weights). */
async function load(id, { dir = MODEL_DIR, threads = 1, spec, providers, sessionOptions } = {}) {
  const s = { ...(SPECS[id] || {}), ...(spec || {}) };
  if (!s.kind || !s.file) throw new Error(`models: no spec for ${id}`);
  const root = path.join(dir, id);
  const tj = JSON.parse(fs.readFileSync(path.join(root, 'tokenizer.json'), 'utf8'));
  const tok = tj.model.type === 'BPE' ? new BPE(tj) : new WordPiece(tj);
  const session = await ort().InferenceSession.create(path.join(root, s.file), {
    executionProviders: providers || ['cpu'],
    intraOpNumThreads: threads,
    interOpNumThreads: 1,
    executionMode: 'sequential',
    graphOptimizationLevel: 'all',
    ...(sessionOptions || {}),
  });
  return new Model(id, s, session, tj, tok, threads);
}

module.exports = { MODEL_DIR, SPECS, load, maxSim, unit };
