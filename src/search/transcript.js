'use strict';
// Reading Claude Code's and Codex's transcripts for the search index: which lines say something (prompts, the
// assistant's text, compaction summaries, titles; never tool output) and what each says, with where it is (the line's
// byte offset), when, its uuid and which prompt of the conversation it follows. sessions-index.js reads the
// transcripts on this machine with it; a machine that sends another's transcripts to the index (ASK.md Addendum D)
// reads them with the same code and sends only these items.

const fs = require('fs');

const HEAD = 4096;
const MAX_TEXT = 50000;
const CHUNK = 16 * 1024 * 1024;
const META_TEXT = /^(<command-name>|<command-message>|<command-args>|<local-command-stdout>|<local-command-stderr>|<system-reminder>|<bash-input>|<bash-stdout>|<bash-stderr>|Caveat: |\[Request interrupted)/;
// what Codex puts in a user message that the owner did not type: its context and instructions, each one tagged block
const CODEX_META = /^\s*<([A-Za-z_][\w-]*)\b[^>]*>[\s\S]*<\/\1>\s*$|^# AGENTS\.md instructions/;
const B = (s) => Buffer.from(s);
const ROLE_USER = B('"role":"user"');
const ROLE_ASSISTANT = B('"role":"assistant"');
const TOOL_RESULT = B('"tool_use_id"');
const TEXT_BLOCK = B('"type":"text"');
const OTHER_TYPES = [B('"type":"summary"'), B('"type":"custom-title"'), B('"type":"ai-title"')];
const CODEX_TYPES = [B('"type":"message"'), B('"type":"session_meta"'), B('"type":"compacted"'), B('"type":"turn_context"')];

function clean(raw) {
  let text = String(raw || '').trim();
  if (!text || META_TEXT.test(text)) return '';
  const mate = text.match(/^<teammate-message\b[^>]*>([\s\S]*?)(<\/teammate-message>|$)/);
  if (mate) text = mate[1];
  return text;
}

function texts(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text);
}

/* A text with each run of white space made one space, and where its lines started in that (breaks), so a sentence can
   still end at a line's end. */
function collapse(raw) {
  const t = String(raw || '').trim();
  let text = '';
  const breaks = [];
  let last = 0;
  for (const m of t.matchAll(/\s+/g)) {
    text += `${t.slice(last, m.index)} `;
    if (m[0].includes('\n')) breaks.push(text.length);
    last = m.index + m[0].length;
  }
  return { text: text + t.slice(last), breaks };
}

/* One message for the pack, with where it came from: src the byte offset of its line in the transcript. notice: a user
   line nobody typed (a background task's notice); mate: one a teammate wrote, a prompt of the conversation but not
   the owner's words. */
function push(out, f, kind, raw, src, at, uuid, notice, mate) {
  let { text, breaks } = collapse(raw);
  if (!text) return;
  if (text.length > MAX_TEXT) {
    text = text.slice(0, MAX_TEXT);
    breaks = breaks.filter((b) => b < MAX_TEXT);
  }
  if (kind === 'u' && !f.first && !notice) f.first = text.slice(0, 200);
  out.push({ kind, text, src, at, uuid, turn: f.turns || 0, ...(breaks.length ? { breaks } : {}), ...(notice ? { notice: true } : {}), ...(mate ? { mate: true } : {}) });
}

// a teammate's message, as Claude Code writes it into the lead's conversation
const MATE = /^\s*(?:<teammate-message\b|Another Claude session sent a message:)/;

const timeOf = (o) => {
  const t = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : Number(o.timestamp);
  return Number.isFinite(t) ? t : 0;
};

function take(o, f, out, src) {
  if (!f.cwd && typeof o.cwd === 'string') f.cwd = o.cwd;
  const at = timeOf(o);
  if (o.type === 'summary') return push(out, f, 's', o.summary, src, at, o.leafUuid);
  if (o.type === 'custom-title') {
    f.ctitle = String(o.customTitle || '').slice(0, 200);
    return push(out, f, 't', o.customTitle, src, at, null);
  }
  if (o.type === 'ai-title') {
    f.atitle = String(o.aiTitle || '').slice(0, 200);
    return push(out, f, 't', o.aiTitle, src, at, null);
  }
  const m = o.message;
  if (!m) return;
  if (o.type === 'user') {
    if (o.isCompactSummary) return push(out, f, 's', texts(m.content).join(' '), src, at, o.uuid);
    if (o.isMeta || o.toolUseResult !== undefined) return;
    const raw = texts(m.content);
    const said = raw.map(clean).filter((t) => t.trim());
    if (!said.length) return;
    // a background task's notice comes as a user line but is nobody's prompt: it stays in the turn it interrupts
    const notice = said.every((t) => /^\s*<task-notification>/.test(t));
    const mate = raw.some((t) => MATE.test(t));
    if (!notice) f.turns = (f.turns || 0) + 1;
    for (const t of said) push(out, f, 'u', t, src, at, o.uuid, notice, mate);
  } else if (o.type === 'assistant') {
    for (const t of texts(m.content)) push(out, f, 'a', t, src, at, o.uuid);
  }
}

/* A line of a Codex rollout: what the owner typed and what the agent said (its response items), compactions. */
function takeCodex(o, f, out, src) {
  const p = o.payload && typeof o.payload === 'object' ? o.payload : {};
  if (o.type === 'session_meta' || o.type === 'turn_context') {
    if (!f.cwd && typeof p.cwd === 'string') f.cwd = p.cwd;
    return;
  }
  const at = timeOf(o);
  if (o.type === 'compacted') return push(out, f, 's', p.message, src, at, null);
  if (o.type !== 'response_item' || p.type !== 'message' || !Array.isArray(p.content)) return;
  const said = p.content.filter((b) => b && typeof b.text === 'string' && (b.type === 'input_text' || b.type === 'output_text' || b.type === 'text')).map((b) => b.text);
  if (p.role === 'user') {
    const typed = said.filter((t) => t.trim() && !CODEX_META.test(t));
    if (!typed.length) return;
    f.turns = (f.turns || 0) + 1;
    for (const t of typed) push(out, f, 'u', t, src, at, null);
  } else if (p.role === 'assistant') {
    for (const t of said) push(out, f, 'a', t, src, at, null);
  }
}

/* Most of a transcript is tool output. Cheap byte tests skip those lines before JSON.parse ever sees them. */
function wanted(line) {
  const head = line.subarray(0, HEAD);
  if (head.indexOf(ROLE_USER) >= 0) return head.indexOf(TOOL_RESULT) < 0;
  if (head.indexOf(ROLE_ASSISTANT) >= 0) return line.indexOf(TEXT_BLOCK) >= 0;
  return OTHER_TYPES.some((t) => head.indexOf(t) >= 0);
}
function wantedCodex(line) {
  const head = line.subarray(0, HEAD);
  return CODEX_TYPES.some((t) => head.indexOf(t) >= 0);
}

/* Each complete line of data[0, end) (data starts at byte base of the file). A line may start after a run of NUL
   bytes: a copy of a transcript that keeps only these lines, each at its own offset, has holes between them. */
function lines(data, end, f, out, bad, base) {
  const want = f.codex ? wantedCodex : wanted;
  const read = f.codex ? takeCodex : take;
  let s = 0;
  while (s < end) {
    let e = data.indexOf(10, s);
    if (e < 0 || e > end) e = end;
    while (s < e && data[s] === 0) s++;
    if (e - s > 2 && data[s] === 0x7b) {
      const line = data.subarray(s, e);
      if (want(line)) {
        let o = null;
        try {
          o = JSON.parse(line.toString('utf8'));
        } catch (err) {
          bad.n += 1;
        }
        if (o) read(o, f, out, base + s);
      }
    }
    s = e + 1;
  }
}

/* What is new in a transcript from f.offset to its end (complete lines only): the items, and f moved on (offset, cwd,
   titles, prompts counted). f: the reader's record of the file ({ offset, codex, ... }), kept between reads. */
async function readNew(file, f) {
  const out = [];
  const fh = await fs.promises.open(file, 'r');
  try {
    const st = await fh.stat();
    if (st.size < (f.offset || 0)) throw Object.assign(new Error(`${file} is shorter than what was read of it`), { code: 'ESHRUNK' });
    const buf = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(64 * 1024, st.size - (f.offset || 0))));
    let readAt = f.offset || 0;
    let carry = null;
    const bad = { n: 0 };
    while (readAt < st.size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, st.size - readAt), readAt);
      if (!bytesRead) break;
      const data = carry ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      const start = readAt - (carry ? carry.length : 0);
      readAt += bytesRead;
      const end = data.lastIndexOf(10);
      if (end < 0) {
        carry = Buffer.from(data);
        continue;
      }
      lines(data, end, f, out, bad, start);
      f.offset = start + end + 1;
      carry = end + 1 < data.length ? Buffer.from(data.subarray(end + 1)) : null;
    }
    f.size = st.size;
    f.mtimeMs = st.mtimeMs;
    f.ino = st.ino;
  } finally {
    await fh.close();
  }
  return out;
}

module.exports = { lines, readNew, MAX_TEXT };
