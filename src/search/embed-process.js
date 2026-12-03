'use strict';
// A process that runs Ask's embedding model for the vector store (vectors.js), as Node, by Flow's own binary
// (ELECTRON_RUN_AS_NODE=1). Three roles, from FLOW_SEARCH_ROLE:
//   query  embeds questions, at normal priority, nothing else
//   fresh  embeds units written in the last minutes, at normal priority, a few at a time
//   bulk   embeds the first build's backlog, started at background priority and only while there is one
// Models run in processes, never in a thread of Flow's: an ONNX Runtime call cut off by a thread's termination aborts
// the whole process. This one exits with its parent. Messages: { id, texts, query } -> { id, vecs } or { id, error }.

const models = require('./models');

const role = ['bulk', 'fresh'].includes(process.env.FLOW_SEARCH_ROLE) ? process.env.FLOW_SEARCH_ROLE : 'query';
const threads = Number(process.env.FLOW_SEARCH_THREADS) || 2;
const MAX_TOKENS = role === 'bulk' ? 1024 : 8192;

process.on('disconnect', () => process.exit(0));
// a parent gone while a run was in flight: the reply has nowhere to go, so the process just ends
const send = (m) => (process.connected ? process.send(m, (e) => e && process.exit(0)) : process.exit(0));
models.load(process.env.FLOW_SEARCH_MODEL, {
  threads,
  // query: a few texts at a time, so no arena and memory stays near the weights. bulk: batches under 1,024 tokens
  // keep the arena (a third less CPU) small. Memory patterns off for both: with texts of every length they cost
  // memory and, measured, two thirds of the speed.
  sessionOptions: { enableCpuMemArena: role === 'bulk', enableMemPattern: false, extra: { session: { intra_op: { allow_spinning: '0' } } } },
}).then((m) => {
  send({ ready: true, model: m.id, role, threads, pid: process.pid });
  process.on('message', async ({ id, texts, query }) => {
    try {
      send({ id, vecs: await m.embed(texts, { query: !!query, maxTokens: MAX_TOKENS }) });
    } catch (e) {
      send({ id, error: e.stack || String(e) });
    }
  });
}, (e) => {
  if (process.connected) process.send({ ready: false, error: e.stack || String(e) }, () => process.exit(1));
  else process.exit(1);
});
