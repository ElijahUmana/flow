'use strict';
// What of a Claude Code transcript or a Codex rollout line goes to the search service on the VM (ASK.md Addendum D):
// the same line with what is said kept (prompts, the assistant's text, titles, summaries), the tool calls with their
// names and the inputs that are facts (files, commands, links, searches), and every field that ties lines together
// (uuid, parentUuid, logicalParentUuid, forkedFrom, sessionId, timestamps, isMeta, isCompactSummary, isSidechain).
// Tool output never goes: a tool result keeps only its id, whether it failed and, for a failure or a watched git or
// gh call, the facts s-digest reads from it (search/segments.js resultFacts: the error line, the commit, the push,
// the pull requests), as `facts` beside an empty output. Thinking and image data never go.
// The VM writes each reduced line at its own byte offset of a sparse copy of the Mac file (askvm/mirror.js), so
// every reader there (index, records, fork tree) reads it like the transcript and names the Mac's exact places.

const TEXT_MAX = 60000;     // the index keeps 50000 characters of a message
const FIELD_MAX = 2000;
const SUMMARY_MAX = 10000;
const COMMAND_MAX = 4000;   // records read hosts, links and commit messages from the command; past this it is a heredoc's text
const OBJECT_MAX = 1024;    // a small object field (forkedFrom, compactMetadata) goes whole
const CALLS = 512;
const FAST_FROM = Number(process.env.FLOW_ASKVM_FAST_FROM) || 2048;   // shorter lines parse as fast as they are read

// Inputs of a tool call that are facts; the rest (file contents, edits) stay on the Mac.
const INPUT_KEYS = new Set(['file_path', 'notebook_path', 'path', 'command', 'cmd', 'url', 'pattern', 'query', 'q', 'description',
  'skill', 'subagent_type', 'workdir', 'input', 'patch']);
// The fields of a line that the readers on the VM use (sessions-index.js, search/segments.js, the fork tree); the
// rest (versions, request ids, settings, hook output) stays on the Mac.
const KEEP_TOP = new Set(['type', 'subtype', 'uuid', 'parentUuid', 'logicalParentUuid', 'isSidechain', 'timestamp', 'sessionId',
  'cwd', 'gitBranch', 'isMeta', 'isCompactSummary', 'isVisibleInTranscriptOnly', 'forkedFrom', 'leafUuid', 'summary',
  'customTitle', 'aiTitle', 'prNumber', 'prRepository', 'prUrl', 'content', 'level', 'compactMetadata', 'agentName', 'teamName']);
// Lines with no uuid that the readers use: titles, summaries, pull request links.
const KEEP_LOOSE = new Set(['summary', 'custom-title', 'ai-title', 'pr-link', 'agent-name']);
const KEEP_MESSAGE = new Set(['role', 'content']);
const SKIP_CODEX = new Set(['event_msg', 'token_count']);
const CODEX_META_KEYS = new Set(['id', 'timestamp', 'cwd', 'originator', 'cli_version', 'source', 'git', 'model', 'model_provider']);

const cap = (s, n) => (s.length > n ? s.slice(0, n) : s);

function small(v) {
  try {
    return JSON.stringify(v).length <= OBJECT_MAX;
  } catch (e) {
    return false;
  }
}

/* A scalar or small field as it goes; undefined when it stays. */
function field(k, v, max = FIELD_MAX) {
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return cap(v, k === 'summary' ? SUMMARY_MAX : max);
  if (typeof v === 'object' && small(v)) return v;
  return undefined;
}

/* Only the patch's own header lines (*** Begin Patch, *** Update File: x, ...): the files it touched, not its text. */
const patchHeads = (s) => String(s).split('\n').filter((l) => l.startsWith('*** ')).join('\n');

function inputOf(input) {
  if (typeof input === 'string') return /\*\*\* Begin Patch/.test(input) ? patchHeads(input) : cap(input, FIELD_MAX);
  if (!input || typeof input !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (!INPUT_KEYS.has(k)) continue;
    const max = k === 'command' || k === 'cmd' ? COMMAND_MAX : FIELD_MAX;
    if (typeof v === 'string') out[k] = (k === 'input' || k === 'patch') && /\*\*\* Begin Patch/.test(v) ? patchHeads(v) : cap(v, max);
    else if (Array.isArray(v) && v.every((x) => typeof x === 'string')) out[k] = v.map((x) => cap(x, max));
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  return out;
}

function remember(calls, id, watch) {
  if (!id) return;
  if (calls.size >= CALLS) calls.delete(calls.keys().next().value);
  calls.set(id, watch);
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

function claudeBlocks(content, role, calls, facts) {
  if (typeof content === 'string') return cap(content, TEXT_MAX);
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text') out.push({ type: 'text', text: cap(String(b.text == null ? '' : b.text), TEXT_MAX) });
    else if (b.type === 'tool_use') {
      remember(calls, b.id, facts.watched(b.name, b.input));
      out.push({ type: 'tool_use', id: b.id, name: b.name, input: inputOf(b.input) });
    } else if (b.type === 'tool_result') {
      const failed = b.is_error === true;
      const watch = calls.get(b.tool_use_id) === true;
      const r = { type: 'tool_result', tool_use_id: b.tool_use_id, content: '' };
      if (failed) r.is_error = true;
      const f = failed || watch ? facts.resultFacts(resultText(b.content), failed, watch) : null;
      if (f) r.facts = f;
      out.push(r);
    } else if (role === 'user' && (b.type === 'image' || b.type === 'document')) out.push({ type: b.type });
    // thinking, redacted thinking and anything else stay on the Mac
  }
  return out;
}

function claudeMessage(m, calls, facts) {
  const out = {};
  for (const [k, v] of Object.entries(m)) {
    if (k === 'content') out.content = claudeBlocks(v, m.role, calls, facts);
    else if (KEEP_MESSAGE.has(k)) {
      const x = field(k, v);
      if (x !== undefined) out[k] = x;
    }
  }
  return out;
}

/* A tool result line that neither failed nor answers a watched call: no reader on the VM takes more from it than what
   ties it to the others, so this is all of it that goes. v: the line's fields (parsed, or read from its bytes). */
function resultSkeleton(v) {
  const out = {};
  if (v.parentUuid !== undefined) out.parentUuid = v.parentUuid;
  if (v.logicalParentUuid !== undefined) out.logicalParentUuid = v.logicalParentUuid;
  if (v.isSidechain !== undefined) out.isSidechain = v.isSidechain;
  out.type = 'user';
  out.message = { role: 'user', content: v.ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: '' })) };
  if (v.uuid !== undefined) out.uuid = v.uuid;
  if (v.timestamp !== undefined) out.timestamp = v.timestamp;
  out.toolUseResult = {};
  if (v.sessionId !== undefined) out.sessionId = v.sessionId;
  if (v.forkedFrom !== undefined) out.forkedFrom = v.forkedFrom;
  return out;
}

const SKELETON_KEYS = ['parentUuid', 'logicalParentUuid', 'isSidechain', 'uuid', 'timestamp', 'sessionId', 'forkedFrom'];
const read = (calls) => (b) => b.is_error === true || calls.get(b.tool_use_id) === true;

/* A Claude Code line, parsed: the line that goes, or null when nothing of it goes. Tool results nobody reads,
   assistant lines with only thinking, and lines of other kinds (hook output, attachments, progress) stay on the Mac,
   except a transcript's first line with a uuid and any line with forkedFrom: the fork tree links branches by those. */
function reduceClaude(o, file, facts) {
  const calls = file.calls;
  const hasUuid = typeof o.uuid === 'string';
  const tied = (hasUuid && !file.uuid) || o.forkedFrom !== undefined;
  if (hasUuid) file.uuid = true;
  const m = o.message && typeof o.message === 'object' ? o.message : null;
  if (o.type === 'user' && o.toolUseResult !== undefined && m && Array.isArray(m.content)) {
    const blocks = m.content.filter((b) => b && b.type === 'tool_result');
    if (blocks.length && !blocks.some(read(calls))) {
      if (!tied) return null;
      const v = { ids: blocks.map((b) => b.tool_use_id) };
      for (const k of SKELETON_KEYS) if (o[k] !== undefined) v[k] = field(k, o[k]);
      return resultSkeleton(v);
    }
  } else if (o.type === 'assistant') {
    const blocks = m && Array.isArray(m.content) ? m.content : [];
    if (!blocks.some((b) => b && (b.type === 'text' || b.type === 'tool_use')) && !tied) return null;
  } else if (o.type !== 'user' && o.type !== 'system' && !KEEP_LOOSE.has(o.type) && !tied) return null;
  if (!hasUuid && !KEEP_LOOSE.has(o.type)) return null;
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (k === 'message') {
      if (v && typeof v === 'object') out.message = claudeMessage(v, calls, facts);
    } else if (k === 'toolUseResult') {
      out.toolUseResult = {};
    } else if (KEEP_TOP.has(k)) {
      const x = field(k, v);
      if (x !== undefined) out[k] = x;
    }
  }
  return out;
}

function codexArgs(args) {
  if (typeof args !== 'string') return JSON.stringify(inputOf(args));
  try {
    return JSON.stringify(inputOf(JSON.parse(args)));
  } catch (e) {
    return JSON.stringify({ command: cap(args, COMMAND_MAX) });
  }
}

/* A Codex tool output: nothing of its text, only the facts read from a failure or a watched call (or null). */
function codexFacts(out, watch, facts) {
  let text = '';
  let failed = false;
  if (typeof out === 'string') {
    text = out;
    try {
      const j = JSON.parse(out);
      if (j && typeof j === 'object') {
        failed = Number(j.metadata && j.metadata.exit_code) > 0;
        text = typeof j.output === 'string' ? j.output : '';
      }
    } catch (e) {
      // plain text output
    }
  } else if (out && typeof out === 'object') {
    failed = out.success === false;
    text = resultText(out.content);
  }
  return failed || watch ? facts.resultFacts(text, failed, watch) : null;
}

function codexPayload(p, calls, facts) {
  const t = p.type;
  if (t === 'reasoning') return null;
  if (t === 'message') {
    const content = (Array.isArray(p.content) ? p.content : []).map((b) => (b && typeof b.text === 'string' ? { type: b.type, text: cap(b.text, TEXT_MAX) } : { type: b && b.type }));
    return { type: t, ...(p.id ? { id: p.id } : {}), role: p.role, content };
  }
  if (t === 'function_call') {
    let full = p.arguments;
    if (typeof full === 'string') {
      try {
        full = JSON.parse(full);
      } catch (e) {
        full = { command: full };
      }
    }
    remember(calls, p.call_id, facts.watched(p.name, full));
    return { type: t, name: p.name, arguments: codexArgs(p.arguments), call_id: p.call_id };
  }
  if (t === 'custom_tool_call') {
    remember(calls, p.call_id, facts.watched(p.name, typeof p.input === 'string' ? { input: p.input } : p.input));
    return { type: t, name: p.name, call_id: p.call_id, input: inputOf(p.input), ...(p.status ? { status: p.status } : {}) };
  }
  if (t === 'local_shell_call' || t === 'web_search_call') {
    const action = inputOf(p.action);
    if (t === 'local_shell_call') remember(calls, p.call_id, facts.watched('shell', p.action));
    return { type: t, ...(p.id ? { id: p.id } : {}), ...(p.call_id ? { call_id: p.call_id } : {}), ...(p.status ? { status: p.status } : {}), action: { ...(p.action && p.action.type ? { type: p.action.type } : {}), ...action } };
  }
  if (t === 'function_call_output' || t === 'custom_tool_call_output') {
    const f = codexFacts(p.output, calls.get(p.call_id) === true, facts);
    return { type: t, call_id: p.call_id, output: '', ...(f ? { facts: f } : {}) };
  }
  return { type: t };
}

function reduceCodex(o, file, facts) {
  const calls = file.calls;
  if (SKIP_CODEX.has(o.type)) return null;
  const p = o.payload && typeof o.payload === 'object' ? o.payload : null;
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (k !== 'payload') {
      const x = field(k, v);
      if (x !== undefined) out[k] = x;
      continue;
    }
    if (!p) continue;
    if (o.type === 'response_item') {
      const r = codexPayload(p, calls, facts);
      if (!r) return null;
      out.payload = r;
    } else if (o.type === 'compacted') {
      out.payload = { message: cap(String(p.message || ''), TEXT_MAX) };
    } else {
      // session_meta, turn_context: id, cwd, git and the like; instructions stay
      const q = {};
      for (const [pk, pv] of Object.entries(p)) {
        if (!CODEX_META_KEYS.has(pk)) continue;
        const x = field(pk, pv);
        if (x !== undefined) q[pk] = x;
      }
      out.payload = q;
    }
  }
  return out;
}

// Most of a transcript's bytes are tool results nobody on the VM reads. Their few fields are read from the bytes, without
// decoding or parsing the output: a quote inside a JSON string is always escaped, so "key":" with bare quotes is
// structure, never output. Anything not exactly as expected goes the parsed way, which gives the same line.
const B = (s) => Buffer.from(s);
const K_USER = B('"role":"user"');
const K_ID = B('"tool_use_id":"');
const K_ERROR = B('"is_error":true');
const K_RESULT = B('"toolUseResult":');
const K_MESSAGE = B('"message":');
const K_TYPE_USER = B('"type":"user"');
const STR_KEYS = ['uuid', 'timestamp', 'sessionId'].map((k) => [k, B(`"${k}":"`)]);
const NULLABLE_KEYS = ['parentUuid', 'logicalParentUuid'].map((k) => [k, B(`"${k}":"`), B(`"${k}":null`)]);
const K_SIDE = [B('"isSidechain":true'), B('"isSidechain":false')];
const K_FORK = B('"forkedFrom":{');
const HEAD = 4096;

function count(buf, needle, from = 0, to = buf.length) {
  let n = 0;
  for (let i = buf.indexOf(needle, from); i >= 0 && i < to; i = buf.indexOf(needle, i + needle.length)) n += 1;
  return n;
}

/* The JSON string starting at byte i (just after its opening quote), or undefined if it has escapes or no end. */
function plainString(buf, i) {
  const e = buf.indexOf(0x22, i);
  if (e < 0 || e - i > FIELD_MAX) return undefined;
  if (buf.indexOf(0x5c, i) >= 0 && buf.indexOf(0x5c, i) < e) return undefined;
  return buf.toString('utf8', i, e);
}

/* A plain tool result line read from its bytes: null when it stays on the Mac, its skeleton when it goes (a fork's
   line, or the transcript's first with a uuid), undefined when the bytes are not as expected (it is parsed then). */
function fastResult(buf, file) {
  const head = buf.subarray(0, HEAD);
  if (head.indexOf(K_USER) < 0 || head.indexOf(K_ID) < 0 || buf.indexOf(K_ERROR) >= 0) return undefined;
  const msg = buf.indexOf(K_MESSAGE);
  const tur = buf.indexOf(K_RESULT);
  const typ = buf.indexOf(K_TYPE_USER);
  if (msg < 0 || tur < msg || typ < 0 || typ > msg || count(buf, K_MESSAGE) !== 1 || count(buf, K_RESULT) !== 1) return undefined;
  const ids = [];
  for (let i = buf.indexOf(K_ID, msg); i >= 0 && i < tur; i = buf.indexOf(K_ID, i + 1)) {
    const id = plainString(buf, i + K_ID.length);
    if (id === undefined || file.calls.get(id) === true) return undefined;
    ids.push(id);
  }
  if (!ids.length) return undefined;
  const forks = count(buf, K_FORK);
  const uuids = count(buf, STR_KEYS[0][1]);
  if (forks === 0 && (file.uuid || uuids === 0)) return null;
  const v = { ids };
  for (const [k, key] of STR_KEYS) {
    const n = count(buf, key);
    if (n > 1) return undefined;
    if (n === 1) {
      const x = plainString(buf, buf.indexOf(key) + key.length);
      if (x === undefined) return undefined;
      v[k] = x;
    }
  }
  for (const [k, key, isNull] of NULLABLE_KEYS) {
    const n = count(buf, key);
    const z = count(buf, isNull);
    if (n + z > 1) return undefined;
    if (z) v[k] = null;
    else if (n) {
      const x = plainString(buf, buf.indexOf(key) + key.length);
      if (x === undefined) return undefined;
      v[k] = x;
    }
  }
  const side = K_SIDE.map((k) => count(buf, k));
  if (side[0] + side[1] > 1) return undefined;
  if (side[0] + side[1] === 1) v.isSidechain = side[0] === 1;
  if (forks > 1) return undefined;
  if (forks === 1) {
    const i = buf.indexOf(K_FORK) + K_FORK.length - 1;
    const e = buf.indexOf(0x7d, i);
    if (e < 0 || e - i > OBJECT_MAX || (buf.indexOf(0x7b, i + 1) >= 0 && buf.indexOf(0x7b, i + 1) < e)) return undefined;
    try {
      v.forkedFrom = JSON.parse(buf.toString('utf8', i, e + 1));
    } catch (err) {
      return undefined;
    }
  }
  if (v.uuid !== undefined) file.uuid = true;
  return JSON.stringify(resultSkeleton(v));
}

/* The parsed way for one line: the reduced line as a string, or null. */
function reduceParsed(buf, format, file, facts) {
  let o;
  try {
    o = JSON.parse(buf.toString('utf8'));
  } catch (e) {
    return null;
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const r = format === 'codex' ? reduceCodex(o, file, facts) : reduceClaude(o, file, facts);
  return r ? JSON.stringify(r) : null;
}

/* What the reducer keeps of one transcript between its lines: its tool calls (id -> watched), so a result can be
   matched to its call, and whether a line with a uuid went by. */
const fileState = () => ({ calls: new Map(), uuid: false });

/* One line (a Buffer without its newline) of a transcript in `format` ('claude' | 'codex'): the reduced line as a
   string, or null when nothing of it goes. file: fileState() of that transcript, read in order. facts:
   search/segments.js ({ watched(name, input), resultFacts(text, failed, watch) }). */
function reduceLine(buf, format, file, facts) {
  if (buf.length < 2 || buf[0] !== 0x7b) return null;
  if (format !== 'codex' && buf.length > FAST_FROM) {
    const fast = fastResult(buf, file);
    if (fast !== undefined) return fast;
  }
  return reduceParsed(buf, format, file, facts);
}

module.exports = { reduceLine, reduceParsed, fastResult, fileState, TEXT_MAX };
