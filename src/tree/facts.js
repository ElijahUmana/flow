'use strict';
// What the fork tree needs from a Claude Code transcript, read from its bytes: every turn's uuid, byte offset, time and
// kind (your prompts, background notices, the assistant's text, compaction summaries), the titles, and the marks a
// branch carries (a forkedFrom record, lines stamped with another conversation's sessionId). Tool calls and their
// output are never parsed: a byte test skips them, so a 100 MB transcript of tool output costs a scan, not a parse.
// The same facts can come from elsewhere (the Mac's sender, ASK.md Addendum D) through tree.feed in the same shape.

const fs = require('fs');

const B = (s) => Buffer.from(s);
const NL = 0x0a;
const T_USER = B('"type":"user"');
const T_ASSISTANT = B('"type":"assistant"');
const TEXT_BLOCK = B('"type":"text"');
const TOOL_RESULT = B('"tool_use_id"');
const FORKED = B('"forkedFrom":{');
const UUID_KEY = B('"uuid":"');
const TITLES = [B('"type":"custom-title"'), B('"type":"ai-title"'), B('"type":"continued-in"')];
const TS_KEY = B('"timestamp":"');
const UUID_AT = /"uuid":"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})","timestamp":"([^"]+)"/;
const FORKED_AT = /"forkedFrom":\{"sessionId":"([0-9a-f-]{36})","messageUuid":"([0-9a-f-]{36})"\}/;
const SESSION = /"sessionId":"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/;
const META_TEXT = /^(<command-name>|<command-message>|<command-args>|<local-command-stdout>|<local-command-stderr>|<system-reminder>|<bash-input>|<bash-stdout>|<bash-stderr>|Caveat: |\[Request interrupted)/;
const NOTICE = /^\s*<task-notification>/;
const READ_CHUNK = 1024 * 1024;
const LONG_HEAD = 256 * 1024;
const LONG_TAIL = 64 * 1024;

// Turn kinds, one byte each in core.js's arrays.
const KIND = { prompt: 1, notice: 2, text: 3, summary: 4 };

function textOf(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text);
}

function timeOf(t) {
  const v = typeof t === 'string' ? Date.parse(t) : Number(t);
  return Number.isFinite(v) ? v : 0;
}

/* The kind of turn a parsed line is, or 0 when it is none: tool results, meta lines and lines with no text. */
function kindOf(o) {
  if (!o || typeof o.uuid !== 'string' || !o.message) return 0;
  if (o.type === 'assistant') return textOf(o.message.content).some((t) => t.trim()) ? KIND.text : 0;
  if (o.type !== 'user' || o.toolUseResult !== undefined) return 0;
  if (o.isCompactSummary) return KIND.summary;
  if (o.isMeta) return 0;
  const said = textOf(o.message.content).map((t) => t.trim()).filter((t) => t && !META_TEXT.test(t));
  if (!said.length) return 0;
  return said.every((t) => NOTICE.test(t)) ? KIND.notice : KIND.prompt;
}

function promptText(o) {
  for (const t of textOf(o.message && o.message.content)) {
    let s = t.trim();
    if (!s || META_TEXT.test(s) || NOTICE.test(s)) continue;
    const mate = s.match(/^<teammate-message\b[^>]*>([\s\S]*?)(<\/teammate-message>|$)/);
    if (mate) s = mate[1];
    s = s.replace(/\s+/g, ' ').trim();
    if (s && !s.startsWith('/')) return s.slice(0, 200);
  }
  return '';
}

/* Facts of one conversation as they are read, in the shape tree.feed takes:
   { turns: [{ uuid, offset, at, kind, stamp? }], head?, title?, aiTitle?, first?, stamp?, forked?, continued?, lastAt? }
   where a turn's stamp is the other conversation's sessionId it carries (a /branch copies its parent's lines as they
   are), stamp the one on its first line, forked { sessionId, uuid, offset } the forkedFrom record on a line of its
   own, continued the sessions a continued-in record names, lastAt its latest line's time. */
class Facts {
  constructor(id) {
    this.id = id;
    this.turns = [];
    this.title = undefined;
    this.aiTitle = undefined;
    this.first = undefined;
    this.stamp = undefined;
    this.forked = undefined;
    this.head = undefined;
    this.headSeen = false;
    this.lastAt = 0;
    this.continued = undefined;
    this.firstTurnSeen = false;
    this.firstSeen = false;
    this.forkedSeen = false;
    this.forkedParent = '';
    this.forkedTo = undefined;
  }

  take() {
    const out = { turns: this.turns };
    for (const k of ['title', 'aiTitle', 'first', 'stamp', 'forked', 'head', 'continued']) if (this[k] !== undefined) out[k] = this[k];
    if (this.lastAt) out.lastAt = this.lastAt;
    if (this.forkedTo !== undefined) out.forkedTo = this.forkedTo;
    this.turns = [];
    this.title = this.aiTitle = this.first = this.stamp = this.forked = this.head = this.continued = this.forkedTo = undefined;
    return out;
  }

  /* The first line with a uuid, whatever it is (a command, a meta line): every copy starts with it, so it links a
     branch to a parent that has no turn of its own yet. Its stamp says whose copy a /branch is. */
  headLine(o, off) {
    this.headSeen = true;
    if (!o || typeof o.uuid !== 'string') return;
    this.head = { uuid: o.uuid, at: timeOf(o.timestamp), offset: off };
    if (typeof o.sessionId === 'string' && o.sessionId && o.sessionId !== this.id) this.stamp = o.sessionId;
  }

  turn(uuid, offset, at, kind, sessionId) {
    const stamped = !!sessionId && sessionId !== this.id;
    if (!this.firstTurnSeen) {
      this.firstTurnSeen = true;
      if (stamped && !this.headSeen) this.stamp = sessionId;
    }
    this.turns.push(stamped ? { uuid, offset, at, kind, stamp: sessionId } : { uuid, offset, at, kind });
  }

  /* One whole line, buf[s, e), at byte offset off in the file. A sparse copy of a transcript (Addendum D's mirror)
     has NUL bytes where lines were left out: they are skipped and the line keeps its own offset. */
  line(buf, s, e, off) {
    while (s < e && buf[s] === 0) {
      s++;
      off++;
    }
    if (s >= e || buf[s] !== 0x7b) return;
    const l = buf.subarray(s, e);
    if (!this.headSeen && l.indexOf(UUID_KEY) >= 0) {
      let o = null;
      try {
        o = JSON.parse(buf.toString('utf8', s, e));
      } catch {
        // not a whole line: wait for one that is
      }
      if (o && typeof o.uuid === 'string') this.headLine(o, off);
    }
    let want = l.indexOf(FORKED) >= 0 || TITLES.some((t) => l.indexOf(t) >= 0);
    if (!want && l.indexOf(T_USER) >= 0) want = l.indexOf(TOOL_RESULT) < 0;
    else if (!want && l.indexOf(T_ASSISTANT) >= 0) want = l.indexOf(TEXT_BLOCK) >= 0;
    if (!want) return;
    let o;
    try {
      o = JSON.parse(buf.toString('utf8', s, e));
    } catch {
      return;
    }
    this.parsed(o, off);
  }

  /* A line of this conversation marked forkedFrom. /branch marks the leaf it writes again; when it has no index of
     the transcript it writes every copied line again, each marked: then the last marked line ends the copy. */
  forkedLine(sessionId, uuid, off) {
    if (!this.forkedSeen) {
      this.forkedSeen = true;
      this.forkedParent = sessionId;
      this.forked = { sessionId, uuid, offset: off };
    } else if (sessionId === this.forkedParent) this.forkedTo = off;
  }

  /* The time of a line seen in passing: the latest says when the transcript was last written to. */
  seen(at) {
    if (at > this.lastAt) this.lastAt = at;
  }

  parsed(o, off) {
    if (!o || typeof o !== 'object') return;
    if (o.timestamp) this.seen(timeOf(o.timestamp));
    if (o.type === 'continued-in') {
      // Claude Code's note that this conversation went on in another session
      if (typeof o.continuedInSessionId === 'string' && o.continuedInSessionId) (this.continued || (this.continued = [])).push(o.continuedInSessionId);
      return;
    }
    if (o.type === 'custom-title') {
      if (typeof o.customTitle === 'string') this.title = o.customTitle.slice(0, 300);
      return;
    }
    if (o.type === 'ai-title') {
      if (typeof o.aiTitle === 'string') this.aiTitle = o.aiTitle.slice(0, 300);
      return;
    }
    // a branch of a branch holds its parent's own forkedFrom too: only the one on a line of this conversation counts
    if (o.forkedFrom && typeof o.forkedFrom === 'object' && o.sessionId === this.id) this.forkedLine(String(o.forkedFrom.sessionId || ''), String(o.forkedFrom.messageUuid || ''), off);
    const kind = kindOf(o);
    if (!kind) return;
    if (kind === KIND.prompt && this.first === undefined && !this.firstSeen) {
      const t = promptText(o);
      if (t) {
        this.first = t;
        this.firstSeen = true;
      }
    }
    this.turn(o.uuid, off, timeOf(o.timestamp), kind, typeof o.sessionId === 'string' ? o.sessionId : '');
  }

  /* A line too long to hold whole (a pasted log, a long reply): its first and last bytes decide. A user line whose
     start shows no tool result is a prompt; an assistant line a reply when a text block starts in its first part. */
  long(head, tail, off) {
    while (head.length && head[0] === 0) {
      head = head.subarray(1);
      off++;
    }
    if (!this.headSeen && head.indexOf(UUID_KEY) >= 0) {
      const m = UUID_AT.exec(tail.toString('latin1'));
      const sid = SESSION.exec(head.toString('latin1'));
      if (m) this.headLine({ uuid: m[1], timestamp: m[2], sessionId: sid ? sid[1] : undefined }, off);
    }
    const f = !this.forkedSeen && FORKED_AT.exec(tail.toString('latin1'));
    const own = SESSION.exec(head.toString('latin1'));
    if (f && own && own[1] === this.id) this.forkedLine(f[1], f[2], off);
    let kind = 0;
    if (head.indexOf(T_USER) >= 0 && head.indexOf(TOOL_RESULT) < 0) kind = head.indexOf(B('"isCompactSummary":true')) >= 0 ? KIND.summary : KIND.prompt;
    else if (head.indexOf(T_ASSISTANT) >= 0 && head.indexOf(TEXT_BLOCK) >= 0) kind = KIND.text;
    if (!kind) return;
    const m = UUID_AT.exec(tail.toString('latin1'));
    if (!m) return;
    this.seen(timeOf(m[2]));
    const sid = SESSION.exec(head.toString('latin1'));
    this.turn(m[1], off, timeOf(m[2]), kind, sid ? sid[1] : '');
  }
}

/* Reads file from byte from to its current end (or to end), line by line, into facts. Only whole lines count: returns
   the offset after the last newline read, where the next read starts. One buffer is reused; a line longer than it is
   kept as its first and last bytes. */
function readInto(facts, file, from = 0, end = Infinity, buf = Buffer.allocUnsafe(READ_CHUNK)) {
  const fd = fs.openSync(file, 'r');
  let pos = from;
  let done = from;
  let long = null;
  const lines = [];
  try {
    const size = Math.min(fs.fstatSync(fd).size, end);
    let fill = 0;
    while (pos < size) {
      const n = fs.readSync(fd, buf, fill, Math.min(buf.length - fill, size - pos), pos);
      if (n <= 0) break;
      pos += n;
      const len = fill + n;
      const base = pos - len;
      let s = 0;
      lines.length = 0;
      for (;;) {
        const nl = buf.indexOf(NL, s);
        if (nl < 0 || nl >= len) break;
        lines.push(s, nl);
        if (long) {
          long.tail = Buffer.concat([long.tail, buf.subarray(s, nl)]).subarray(-LONG_TAIL);
          facts.long(long.head, long.tail, long.off);
          long = null;
        } else if (nl > s) facts.line(buf, s, nl, base + s);
        s = nl + 1;
        done = base + s;
      }
      latest(facts, buf, lines);
      if (s === 0 && len === buf.length) {
        // no newline in a full buffer: a long line
        if (!long) long = { off: base, head: Buffer.from(buf.subarray(0, LONG_HEAD)), tail: Buffer.alloc(0) };
        long.tail = Buffer.concat([long.tail, buf.subarray(0, len)]).subarray(-LONG_TAIL);
        fill = 0;
        continue;
      }
      buf.copy(buf, 0, s, len);
      fill = len - s;
    }
  } finally {
    fs.closeSync(fd);
  }
  return done;
}

/* The time of the last line of a chunk that has one (lines skipped unparsed say when they were written too). */
function latest(facts, buf, lines) {
  for (let k = lines.length - 2; k >= 0; k -= 2) {
    const l = buf.subarray(lines[k], lines[k + 1]);
    const i = l.indexOf(TS_KEY);
    if (i < 0) continue;
    const e = l.indexOf(0x22, i + TS_KEY.length);
    if (e > 0) facts.seen(timeOf(l.toString('latin1', i + TS_KEY.length, e)));
    return;
  }
}

/* The head of a transcript only, up to its first turn (its uuid and whose stamp it carries), at most limit bytes. */
function readHead(facts, file, limit = 4 * 1024 * 1024) {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(64 * 1024);
  let pos = 0;
  let carry = Buffer.alloc(0);
  try {
    while (pos < limit && !facts.firstTurnSeen) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      const chunk = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      const base = pos - carry.length;
      pos += n;
      let s = 0;
      for (;;) {
        const nl = chunk.indexOf(NL, s);
        if (nl < 0) break;
        if (nl > s) facts.line(chunk, s, nl, base + s);
        s = nl + 1;
        if (facts.firstTurnSeen) break;
      }
      carry = Buffer.from(chunk.subarray(s));
    }
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { Facts, readInto, readHead, kindOf, KIND, META_TEXT };
