'use strict';
// Flow's state document travels to the VM as what changed since the last copy the VM has (ASK.md Addendum D 3): a
// note being typed sends that note, not every workspace. The Mac keeps only hashes of what it sent (shapeOf), the VM
// keeps the document and applies each delta (applyDelta). Objects are compared key by key and arrays of objects with
// an id (workspaces, windows, notes) id by id, down to DEPTH levels; anything else goes whole when it changed.

const crypto = require('crypto');

const DEPTH = 4;
const hash = (s) => crypto.createHash('sha1').update(s).digest('base64');
const plain = (v) => v && typeof v === 'object' && !Array.isArray(v);
const keyed = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => plain(x) && (typeof x.id === 'string' || typeof x.id === 'number'));

/* { h, obj?: Map(key -> shape), arr?: Map(id -> shape), order? }: what the delta compares against. */
function shapeOf(v, depth = 0) {
  if (depth < DEPTH && plain(v)) {
    const obj = new Map(Object.keys(v).map((k) => [k, shapeOf(v[k], depth + 1)]));
    return { h: hash(JSON.stringify([...obj].map(([k, s]) => [k, s.h]))), obj };
  }
  if (depth < DEPTH && keyed(v)) {
    const arr = new Map(v.map((x) => [String(x.id), shapeOf(x, depth + 1)]));
    const order = v.map((x) => x.id);
    return { h: hash(JSON.stringify(['[', ...[...arr].map(([k, s]) => [k, s.h])])), arr, order };
  }
  return { h: hash(JSON.stringify(v === undefined ? null : v)) };
}

/* What turns the value `prev` describes into `v`: undefined when nothing changed, else { set } (whole), { obj: { key:
   delta | { del: true } } } or { arr: { order, items: { id: delta } } }. */
function diff(prev, v, next) {
  if (prev && prev.h === next.h) return undefined;
  if (prev && prev.obj && next.obj) {
    const obj = {};
    for (const [k, s] of next.obj) {
      const d = diff(prev.obj.get(k), v[k], s);
      if (d !== undefined) obj[k] = d;
    }
    for (const k of prev.obj.keys()) if (!next.obj.has(k)) obj[k] = { del: true };
    return { obj };
  }
  if (prev && prev.arr && next.arr) {
    const items = {};
    for (const x of v) {
      const id = String(x.id);
      const d = diff(prev.arr.get(id), x, next.arr.get(id));
      if (d !== undefined) items[id] = d;
    }
    return { arr: { order: next.order, items } };
  }
  return { set: v === undefined ? null : v };
}

/* The delta from what was sent (prevShape, or null for nothing yet) to doc, and doc's shape for next time. */
function deltaOf(prevShape, doc) {
  const shape = shapeOf(doc);
  return { delta: diff(prevShape, doc, shape), shape };
}

function apply(cur, d) {
  if (d.set !== undefined) return d.set;
  if (d.obj) {
    const out = plain(cur) ? { ...cur } : {};
    for (const [k, x] of Object.entries(d.obj)) {
      if (x.del) delete out[k];
      else out[k] = apply(out[k], x);
    }
    return out;
  }
  if (d.arr) {
    const old = new Map((Array.isArray(cur) ? cur : []).filter(plain).map((x) => [String(x.id), x]));
    return d.arr.order.map((id) => {
      const x = d.arr.items[String(id)];
      return x ? apply(old.get(String(id)), x) : old.get(String(id));
    }).filter((x) => x !== undefined);
  }
  throw new Error('flow-ask: a state delta of an unknown form');
}

/* The VM's side: the document after a delta (a new object; parts that did not change are shared). */
function applyDelta(doc, delta) {
  return delta === undefined ? doc : apply(doc, delta);
}

/* The Flow window each conversation runs or ran in, and its workspace: { [sessionId]: { title, ws } } (s-answer). */
function windowsOf(doc) {
  const out = {};
  for (const ws of Array.isArray(doc && doc.ws) ? doc.ws : []) {
    for (const w of [...(Array.isArray(ws && ws.windows) ? ws.windows : []), ...(Array.isArray(ws && ws.closed) ? ws.closed : [])]) {
      if (w && w.sessionId) out[String(w.sessionId).toLowerCase()] = { title: String(w.title || w.label || ''), ws: String(ws.name || ws.id || '') };
    }
  }
  return out;
}

module.exports = { shapeOf, deltaOf, applyDelta, windowsOf };
