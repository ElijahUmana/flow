'use strict';
// Pseudo-relevance feedback (ASK.md Addendum B 3): a vague question rarely has the words its answer uses, but the first
// results, when some are right, do. The words that several of them share, that the question lacks and that are rare
// in the corpus become a second search. Words of one result alone are left out: one wrong result must not steer it.

const STOP = new Set(`a about above after again against all also am an and any are aren't as at be because been before
being below between both but by can can't cannot could couldn't did didn't do does doesn't doing don't down during each
few for from further had hadn't has hasn't have haven't having he her here hers herself him himself his how i i'd i'll
i'm i've if in into is isn't it it's its itself just let let's like me more most much must my myself need no nor not now
of off on once only or other ought our ours ourselves out over own really same she should shouldn't so some such than
that that's the their theirs them themselves then there there's these they this those through to too under until up
upon us use used using very via was wasn't we we'd we'll we're we've were weren't what what's when where which while who
whom why will with won't would wouldn't yes yet you you'd you'll you're you've your yours yourself yourselves done make
made get got going one two three new see look looks looking want wanted thing things way still even well back already
sure okay ok right yeah thanks please also again first last next then now here there time times since while each every
something anything nothing everything someone anyone without within around across already though although however
instead rather whether either neither else ever never always often sometimes maybe perhaps probably actually basically
simply exactly line lines file files run runs running ran work works working worked check checked checking test tests
tested testing change changes changed fix fixes fixed add added adding update updated updating read reading write
writing wrote write show shows showed find found found try tried trying call calls called set sets setting start
started starting stop stopped keep kept give gave take took put let know think say said tell told ask asked mean means
good bad better best big small true false null undefined return returns`.split(/\s+/).filter(Boolean));

const WORD = /[a-z][a-z0-9_]*(?:[.-][a-z0-9_]+)*/g;
const HEXISH = /^[0-9a-f]{7,}$|^[a-z0-9]{24,}$/;

/* The same stemming as the index's query words (sessions-index.js queryTerms), so "resizing" and "resize" compare. */
const stem = (t) => (/^[a-z]+$/.test(t) && t.length >= 5 ? t.replace(/(?:ing|ed|es|s)$/, '') : t);

function wordsOf(text) {
  const out = [];
  for (const m of String(text || '').toLowerCase().matchAll(WORD)) {
    const t = m[0];
    if (t.length < 3 || t.length > 32 || STOP.has(t) || HEXISH.test(t) || /^(https?|www)$/.test(t)) continue;
    out.push(t);
  }
  return out;
}

/* Candidate words from passages [{ text, weight }] (best first): [{ word, weight, docs }], best first. */
function candidates(question, passages, { max = 60 } = {}) {
  const asked = new Set(wordsOf(question).map(stem));
  for (const w of String(question || '').toLowerCase().split(/[^a-z0-9]+/)) if (w) asked.add(stem(w));
  const acc = new Map();
  for (const p of passages) {
    const words = wordsOf(p.text);
    if (!words.length) continue;
    const tf = new Map();
    for (const w of words) tf.set(w, (tf.get(w) || 0) + 1);
    for (const [w, n] of tf) {
      if (asked.has(stem(w))) continue;
      let a = acc.get(w);
      if (!a) acc.set(w, (a = { word: w, weight: 0, docs: 0 }));
      a.weight += p.weight * (n / words.length);
      a.docs += 1;
    }
  }
  const need = passages.length >= 3 ? 2 : 1;
  return [...acc.values()].filter((a) => a.docs >= need).sort((a, b) => b.weight - a.weight).slice(0, max);
}

/* The expansion words: candidates weighted by how rare they are (df: { units, counts: [{ word, units, blocks }],
   blocks }), at most k, best first. A word the index holds in nearly every unit or in none says nothing. */
function pick(cands, df, k = 6) {
  if (!cands.length) return [];
  const byWord = new Map(((df && df.counts) || []).map((c) => [c.word, c]));
  const N = Math.max(1, (df && df.units) || 0);
  const NB = Math.max(1, (df && df.blocks) || 0);
  const scored = [];
  for (const c of cands) {
    const d = byWord.get(c.word);
    let idf;
    if (d && d.units > 0) idf = Math.log(1 + (N - d.units + 0.5) / (d.units + 0.5));
    else if (d && d.blocks > 0) idf = Math.log(1 + (NB - d.blocks + 0.5) / (d.blocks + 0.5));
    else continue;
    if (d.units > 0 && d.units / N > 0.05) continue;
    scored.push({ word: c.word, score: c.weight * idf, docs: c.docs });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, k);
}

module.exports = { candidates, pick, wordsOf, stem, STOP };
