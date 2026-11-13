'use strict';
// Cuts a Claude Code transcript or a Codex rollout into segments for the "what happened" records (digest.js). A
// segment is one prompt and everything up to the next one. While the lines go by it keeps the prompt, the assistant's
// first and last words, and what can be read exactly from the transcript: files read and edited, commands run, hosts
// reached, errors seen, links, commits, branches, pull requests and the names used. Only the segment being read is
// held in memory; each one is handed to onSegment when the next prompt starts.
//
// A prompt is something someone typed: your message, or a teammate's in an agent team. Claude Code's own notices
// (<task-notification>: a background task ended, a monitor fired) are not prompts; the work they wake up belongs to
// the prompt before them. Offsets are byte offsets of lines in the file, so a record names the exact turn it covers.

const fs = require('fs');
const os = require('os');

const CHUNK = 1024 * 1024;
const HEAD = 4096;
// A line longer than the read buffer (a big tool output, a pasted log) is never held whole: its start and its end
// are kept, which is where everything read from it is.
const LONG_HEAD = 256 * 1024;
const LONG_TAIL = 64 * 1024;
const KEEP_PROMPT = 4000;
const KEEP_TEXT = 3000;
const LIST = 12;
const ERRORS = 5;
const NAMES = 40;
// A tool's result comes right after its call: the calls of a segment kept to match results to are the latest ones.
const CALLS = 512;
const B = (s) => Buffer.from(s);
// The same test as sessions-index.js clean(), so a segment starts where the index counts a turn.
const META_TEXT = /^(<command-name>|<command-message>|<command-args>|<local-command-stdout>|<local-command-stderr>|<system-reminder>|<bash-input>|<bash-stdout>|<bash-stderr>|Caveat: |\[Request interrupted)/;
// The same test as sessions-index.js CODEX_META: what Codex puts in a user message that the owner did not type.
const CODEX_META = /^\s*<([A-Za-z_][\w-]*)\b[^>]*>[\s\S]*<\/\1>\s*$|^# AGENTS\.md instructions/;
const NOTICE = /^<task-notification>/;
const TEAMMATE = /^<teammate-message\b([^>]*)>([\s\S]*?)(<\/teammate-message>|$)/;
const C_USER = B('"role":"user"');
const C_ASSISTANT = B('"role":"assistant"');
const C_TOOL_RESULT = B('"tool_use_id"');
const C_IS_ERROR = B('"is_error":true');
const C_OTHER = [B('"type":"ai-title"'), B('"type":"custom-title"'), B('"type":"summary"'), B('"type":"pr-link"')];
const X_OUTPUT = B('"type":"function_call_output"');
const X_CUSTOM_OUTPUT = B('"type":"custom_tool_call_output"');
const X_SKIP = [B('"type":"reasoning"'), B('"type":"token_count"'), B('"type":"turn_context"'), B('"type":"event_msg"')];
const X_EXIT = B('exit_code\\":');
const X_FACTS = B('"facts":');
const HOME = os.homedir();
const READ_TOOLS = new Set(['Read', 'NotebookRead', 'view_image']);
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'apply_patch']);
const SEARCH_TOOLS = new Set(['Grep', 'Glob', 'WebSearch', 'web_search', 'ToolSearch']);
// git and gh calls whose output names a commit, a branch or a pull request.
const WATCH_CMD = /\bgit\s+(?:-C\s+\S+\s+)?(?:commit|push|checkout\s+-b|switch\s+-c|merge|cherry-pick|revert|tag)\b|\bgh\s+pr\s+(?:create|merge)\b/;
const COMMIT_LINE = /^\[([^\]\s]+)(?: \([^)]*\))? ([0-9a-f]{7,40})\] (.+)$/m;
const PUSH_LINE = /^\s*(?:\*\s*\[new branch\]|[0-9a-f]{7,}\.\.[0-9a-f]{7,}|\+\s*[0-9a-f]{7,}\.\.\.[0-9a-f]{7,})\s+(\S+)\s+->\s+(\S+)/m;
const PR_URL = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g;
const URL_RE = /\bhttps?:\/\/[^\s<>"'`)\]}|]+/g;
const TICKET = /\b([A-Z][A-Z0-9]{1,9})-(\d{1,6})\b/g;
const NOT_TICKETS = new Set(['UTF', 'SHA', 'ISO', 'RFC', 'GPT', 'HTTP', 'TLS', 'SSL', 'AES', 'RSA', 'MD', 'ES', 'ECMA', 'X', 'ARM', 'X86', 'IPV', 'CP', 'WIN', 'MS', 'DDR', 'PCI', 'USB', 'HDMI', 'LATIN', 'ASCII', 'COVID', 'P', 'H', 'TOP', 'EST', 'PST', 'PDT', 'UTC', 'GMT', 'CET', 'Q', 'V', 'T', 'R', 'MP', 'AV', 'BF', 'FP', 'INT', 'UINT', 'F', 'E', 'PHASE', 'STEP', 'ROUND', 'PART', 'GATE', 'BASE', 'S', 'C', 'A', 'B', 'D', 'G', 'K', 'L', 'M', 'N', 'O', 'U', 'W', 'Y', 'Z']);
const EMAIL = /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/gi;
// A word that names something: CamelCase, an acronym, or a capitalized word that does not start a sentence.
const NAME = /\b(?:[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+|[a-z]+[A-Z][A-Za-z0-9]*|[A-Z]{2,}[a-z]?[0-9]*|[A-Z][a-z]{2,})\b/g;
const COMMON = new Set(('I The This That These Those It Its If In On At To For From With Without And But Or Not No Yes Now Then Here There ' +
  'When Where What Which Who Why How All Any Both Each Every Some One Two Three Four Five First Second Third Next Last Done Let ' +
  'Lets We You Your My Our They Their He She His Her OK Okay Note Also So Because Since After Before While Once Still Just Only ' +
  'Either Neither Good Great Fixed Found Added Removed Updated Changed Run Ran Read Edit Write Bash Grep Glob Task Tool Tools ' +
  'Error Errors Warning True False None Null TODO API URL URLs UI CLI JSON HTML CSS JS ID IDs OS PR PRs CI CD EOF Exit Code ' +
  'Yes Sure Thanks Thank Please Should Could Would Will Can May Might Must Need Needs Make Made Use Used Using Check Checked ' +
  'Look Looks Looking See Seen Get Got Set New Old Same Other Another Most More Less Many Much Few Very Really Actually ' +
  'Summary Result Results Status Test Tests Testing Fix Fixes Build Built Step Steps Plan Root Cause Why What Key Main Final ' +
  'Before After Both Neither Everything Nothing Something Anything Already Again Even Though However Instead Otherwise ' +
  'Monday Tuesday Wednesday Thursday Friday Saturday Sunday January February March April June July August September October ' +
  'November December Today Tomorrow Yesterday Tonight AM PM Is Are Was Were Be Been Has Have Had Do Does Did Into Onto Over ' +
  'Under About Above Below Between Through During Until Within Per Via Like Than As By Of Up Out Off Down Back Yet Never ' +
  'Always Sometimes Often Usually Maybe Perhaps Probably Wait Ready Start Started Stop Stopped End Ended Open Opened Close ' +
  'Closed Works Working Worked Failed Fails Passed Pass Passing Line Lines File Files Folder Path Name Names Value Values Type ' +
  'Types String Number Object Array Function Class Method Field Fields Option Options Mode Default Example Examples Hello Hi ' +
  'PID PIDs CPU TTY ETA FYI TBD WIP NB IIRC IMO TLDR TL DR').split(' '));

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
// Long runs of key-like characters with many digits (tokens, hashes, ids) say nothing a person remembers and may be
// secrets; paths and long names (few digits, split by slashes) stay.
const masked = (s) => s.replace(/[A-Za-z0-9_+=-]{32,}/g, (m) => ((m.match(/[0-9]/g) || []).length >= 6 ? '…' : m));
const timeOf = (o) => {
  const t = Date.parse(o && o.timestamp);
  return Number.isFinite(t) ? t : 0;
};
const add = (list, v, cap = LIST) => {
  if (v && list.length < cap && !list.includes(v)) list.push(v);
};

function shortPath(p) {
  let s = String(p).trim();
  if (s.startsWith(HOME + '/')) s = `~${s.slice(HOME.length)}`;
  const parts = s.split('/');
  return parts.length > 5 ? `…/${parts.slice(-3).join('/')}` : s;
}

/* The first line of a shell command, without a leading `cd somewhere &&`, short. */
function commandHead(cmd) {
  let s = String(cmd).split('\n').find((l) => l.trim()) || '';
  s = s.replace(/^\s*cd\s+\S+\s*(?:&&|;)\s*/, '').replace(/\s*"?\$\(cat\s*<<.*$|\s*<<-?\s*'?"?EOF.*$/, '').trim();
  return clip(masked(s), 80);
}

function shellOf(cmd) {
  if (Array.isArray(cmd)) return /^(ba|z)?sh$/.test(cmd[0]) && /^-l?c$/.test(cmd[1]) ? cmd.slice(2).join(' ') : cmd.join(' ');
  return typeof cmd === 'string' ? cmd : '';
}

const GCLOUD_VALUE = /^--(zone|project|ssh-key-file|command|ssh-flag|container|strict-host-key-checking|region|account|configuration|impersonate-service-account|verbosity)$/;

/* Hosts a command reaches: ssh, mosh, scp and rsync targets, gcloud compute ssh. */
function hostsOf(cmd) {
  const out = [];
  for (const part of String(cmd).split(/&&|\|\||;|\||\n/)) {
    const w = part.trim().split(/\s+/);
    let i = w[0] === 'gcloud' ? -1 : w.findIndex((x) => /^(ssh|mosh|autossh)$/.test(x.replace(/^.*\//, '')));
    if (i >= 0) {
      for (i += 1; i < w.length; i++) {
        if (/^-[bcDEeFIiJLlmOoPpQRSWw]$/.test(w[i])) i += 1;
        else if (!w[i].startsWith('-')) break;
      }
      if (w[i] && /^[\w.@-]+$/.test(w[i])) add(out, w[i].replace(/^[^@]*@/, ''));
    }
    if (/^(scp|rsync)$/.test(w[0])) {
      for (const x of w.slice(1)) {
        const m = /^(?:[\w.-]+@)?([\w.-]+):/.exec(x);
        if (m && !/^[A-Za-z]$/.test(m[1])) add(out, m[1]);
      }
    }
    const g = w.indexOf('ssh', w.indexOf('compute'));
    if (w[0] === 'gcloud' && w.includes('compute') && g > 0) {
      for (let k = g + 1; k < w.length; k++) {
        if (GCLOUD_VALUE.test(w[k])) k += 1;
        else if (!w[k].startsWith('-')) {
          if (/^[\w.@-]+$/.test(w[k])) add(out, w[k].replace(/^[^@]*@/, ''));
          break;
        }
      }
    }
  }
  return out;
}

function commitMessage(cmd) {
  const here = /<<-?\s*'?"?EOF'?"?\s*\n([\s\S]*?)\n\s*EOF/.exec(cmd);
  if (here) return oneLine(here[1].split('\n').find((l) => l.trim()) || '');
  const m = /\s-[a-zA-Z]*m\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+))/.exec(cmd);
  return m ? oneLine((m[1] || m[2] || m[3] || '').split('\\n')[0]) : '';
}

function patchFiles(text) {
  const out = [];
  const re = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;
  let m;
  while ((m = re.exec(String(text)))) add(out, shortPath(m[1]));
  return out;
}

/* What went wrong in a failed call's output: its most error-like line, else its exit code. Claude Code's own
   complaints to the model (<tool_use_error>: a file not read first, a blocked sleep) are not errors the owner saw. */
function errorLine(text) {
  const t = String(text);
  if (/^\s*<tool_use_error>/.test(t)) return '';
  const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);
  const hit = lines.find((l) => !/^Exit code \d+$/.test(l) && /\b(error|fail(ed|ure)?|fatal|panic|exception|traceback|denied|refused|not found|no such|cannot|can't|unable|invalid|timed? ?out|E[A-Z]{4,})\b/i.test(l));
  if (hit) return clip(masked(oneLine(hit)), 160);
  const code = /^Exit code (\d+)/.exec(lines[0] || '');
  return code ? `exit ${code[1]}` : '';
}

const LOOKING = new Set(['ls', 'cat', 'sed', 'head', 'tail', 'wc', 'date', 'echo', 'grep', 'rg', 'find', 'pwd', 'cd', 'sleep',
  'true', 'printf', 'stat', 'file', 'which', 'command', 'type', 'du', 'df', 'ps', 'less', 'more', 'tree', 'realpath', 'readlink',
  'basename', 'dirname', 'env', 'id', 'whoami', 'hostname', 'uptime', 'free', 'nl', 'sort', 'uniq', 'cut', 'tr', 'diff', 'cmp',
  'md5sum', 'sha256sum', 'shasum', 'xxd', 'od', 'test', '[', 'jq', 'awk', 'column', 'fold', 'tee', 'set', 'export', 'mkdir',
  'chmod', 'touch', 'ln', 'until', 'while', 'for', 'if', '{', '(', '…', 'source', '.']);

/* A command worth naming in a record: one that does something, not one that only looks. */
function doing(cmd) {
  const w = String(cmd).trim().split(/\s+/);
  let i = 0;
  while (i < w.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[i]) || /^(sudo|nohup|setsid|time|timeout|nice|env|exec|stdbuf)$/.test(w[i]) || /^-|^\d+[smh]?$/.test(w[i]))) i += 1;
  const first = (w[i] || '').replace(/^.*\//, '');
  if (!first || LOOKING.has(first)) return false;
  if (first === 'git') return !/^(status|log|diff|show|branch|rev-parse|ls-files|remote|config|blame|grep|describe|reflog)$/.test(w[i + 1] || '') || /^-C$/.test(w[i + 1] || '');
  return true;
}

/* Whether a tool call's result is read for what it made: a git or gh call that commits, pushes, branches, merges,
   tags or opens or merges a pull request. */
function watched(name, input) {
  const o = input && typeof input === 'object' ? input : {};
  const cmd = shellOf(o.command != null ? o.command : o.cmd);
  return !!cmd && !/\*\*\* Begin Patch/.test(cmd) && WATCH_CMD.test(cmd);
}

/* What a tool result gives a record, and all it gives: { error } when the call failed (errorLine's pick), and for a
   watched call { commit: [branch, hash7, message], push: branch, prs: ['owner/repo#n'] }; null when nothing. The
   Segmenter reads every result through this, and a transcript mirror (ASK.md Addendum D) carries exactly this in
   place of the output, so the records built from either are the same. */
function resultFacts(text, failed, watch) {
  const out = String(text);
  const f = {};
  if (failed) {
    const line = errorLine(out);
    if (line) f.error = line;
  }
  if (watch) {
    const m = COMMIT_LINE.exec(out);
    if (m) f.commit = [m[1], m[2].slice(0, 7), oneLine(m[3])];
    const p = PUSH_LINE.exec(out);
    if (p) f.push = p[2].replace(/^refs\/heads\//, '');
    const prs = [...out.matchAll(PR_URL)].map((u) => `${u[1]}#${u[2]}`);
    if (prs.length) f.prs = prs;
  }
  return Object.keys(f).length ? f : null;
}

function textOfResult(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

/* The JSON string that starts right after an opening quote at `from` in `text`, decoded, even when `text` ends
   before the string does. */
function jsonString(text, from) {
  let i = from;
  while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
  let raw = text.slice(from, Math.min(i, text.length));
  raw = raw.replace(/\\(u[0-9a-fA-F]{0,3})?$/, '');
  try {
    return JSON.parse(`"${raw}"`);
  } catch (e) {
    return raw.replace(/\\n/g, '\n').replace(/\\(.)/g, '$1');
  }
}

/* The string value of `key` in a cut JSON text, or ''. */
function field(text, key) {
  const k = `"${key}":"`;
  const at = text.indexOf(k);
  return at < 0 ? '' : jsonString(text, at + k.length);
}

class Long {
  constructor(first, offset) {
    this.offset = offset;
    this.head = Buffer.from(first.subarray(0, LONG_HEAD));
    this.tail = Buffer.from(first.subarray(Math.max(0, first.length - LONG_TAIL)));
    this.error = first.indexOf(C_IS_ERROR) >= 0;
    this.length = first.length;
  }

  add(piece) {
    if (!this.error) {
      const joint = Buffer.concat([this.tail.subarray(-C_IS_ERROR.length), piece.subarray(0, C_IS_ERROR.length)]);
      this.error = joint.indexOf(C_IS_ERROR) >= 0 || piece.indexOf(C_IS_ERROR) >= 0;
    }
    this.tail = piece.length >= LONG_TAIL
      ? Buffer.from(piece.subarray(piece.length - LONG_TAIL))
      : Buffer.from(Buffer.concat([this.tail, piece]).subarray(-LONG_TAIL));
    this.length += piece.length;
  }
}

class Segment {
  constructor(offset, uuid, at, who, prompt, branch) {
    this.fromOffset = offset;
    this.toOffset = offset;
    this.fromUuid = uuid || null;
    this.toUuid = uuid || null;
    this.at = at;
    this.endAt = at;
    this.who = who;
    this.prompt = prompt.length > KEEP_PROMPT ? `${prompt.slice(0, KEEP_PROMPT - 1000)} […] ${prompt.slice(-1000)}` : prompt;
    this.first = '';
    this.last = '';
    this.before = '';
    this.settled = '';
    this.lastAt = null;
    this.settledAt = null;
    this.texts = 0;
    this.tools = {};
    this.reads = [];
    this.edits = [];
    this.commands = [];
    this.searches = [];
    this.agents = [];
    this.hosts = [];
    this.urls = [];
    this.errors = [];
    this.commits = [];
    this.prs = [];
    this.branches = [];
    this.tickets = [];
    this.emails = [];
    this.names = new Map();
    this.notes = 0;
    this.open = true;
    if (branch) add(this.branches, branch);
    this.scan(prompt);
  }

  /* What the turn came to, in the assistant's own words, and where they are ({ uuid, offset } of their line): its
     last words, or, when a notice woke it after it had summed up and what came after is shorter, the words before
     the notice (`later` is then what came after). */
  outcome() {
    if (this.settled && this.settled !== this.last && this.settled.length > this.last.length) {
      return { text: this.settled, later: this.last, at: this.settledAt };
    }
    return { text: this.last, later: '', at: this.lastAt };
  }

  /* Links, tickets, addresses and names in something said. */
  scan(text) {
    const t = String(text);
    for (const m of t.matchAll(URL_RE)) add(this.urls, clip(m[0].replace(/[.,;:!?]+$/, ''), 120));
    for (const m of t.matchAll(PR_URL)) add(this.prs, `${m[1]}#${m[2]}`);
    for (const m of t.matchAll(TICKET)) if (!NOT_TICKETS.has(m[1]) && !/^\d+$/.test(m[1])) add(this.tickets, m[0]);
    for (const m of t.matchAll(EMAIL)) add(this.emails, m[0].toLowerCase(), 6);
    for (const m of t.matchAll(NAME)) {
      const w = m[0];
      if (COMMON.has(w) || w.length > 40 || /^-\d/.test(t.slice(m.index + w.length, m.index + w.length + 2))) continue;
      const before = t.slice(Math.max(0, m.index - 3), m.index);
      if (/^[A-Z][a-z]+$/.test(w) && (m.index === 0 || /(^|[.!?:\n]\s*|[-*#>|(["'`]\s*|\*\*|\n\s*)$/.test(before))) continue;
      if (this.names.has(w) || this.names.size < NAMES * 4) this.names.set(w, (this.names.get(w) || 0) + 1);
    }
  }
}

class Segmenter {
  /* format: 'claude' or 'codex'. meta carries what the file says about itself across reads (title, cwd, branch,
     sessionId). onSegment(seg) gets each segment once the next prompt has started. */
  constructor(format, meta, onSegment) {
    this.format = format;
    this.meta = { title: '', cwd: '', branch: '', sessionId: '', ...(meta || {}) };
    this.onSegment = onSegment;
    this.cur = null;
    this.calls = new Map();
    this.bad = 0;
  }

  begin(offset, uuid, at, who, prompt) {
    if (this.cur) {
      this.cur.toOffset = offset;
      this.cur.open = false;
      this.onSegment(this.cur);
    }
    this.cur = new Segment(offset, uuid, at, who, prompt, this.meta.branch);
    this.calls.clear();
  }

  said(text, uuid, at, offset) {
    const c = this.cur;
    const t = String(text).trim();
    if (!c || !t) return;
    c.texts += 1;
    if (!c.first) c.first = clip(t, KEEP_TEXT);
    c.before = c.last;
    c.last = clip(t, KEEP_TEXT);
    c.lastAt = { uuid: uuid || null, offset };
    c.scan(t);
    this.touch(uuid, at);
  }

  used(id, name, input, uuid, at) {
    const c = this.cur;
    if (!c || !name) return;
    c.tools[name] = (c.tools[name] || 0) + 1;
    const o = input && typeof input === 'object' ? input : {};
    const call = { name, head: '', watch: false };
    const p = o.file_path || o.notebook_path || (READ_TOOLS.has(name) || EDIT_TOOLS.has(name) ? o.path : '');
    if (name === 'apply_patch' || (typeof o.input === 'string' && /\*\*\* Begin Patch/.test(o.input))) {
      for (const f of patchFiles(typeof input === 'string' ? input : o.input || o.patch)) add(c.edits, f);
    } else if (typeof p === 'string' && p) {
      call.head = shortPath(p);
      add(EDIT_TOOLS.has(name) ? c.edits : c.reads, call.head);
    }
    const cmd = shellOf(o.command != null ? o.command : o.cmd);
    if (cmd) {
      if (/\*\*\* Begin Patch/.test(cmd)) {
        for (const f of patchFiles(cmd)) add(c.edits, f);
      } else {
        call.head = commandHead(cmd);
        call.watch = watched(name, o);
        if (doing(call.head)) add(c.commands, call.head, 8);
        for (const h of hostsOf(cmd)) add(c.hosts, h);
        for (const m of cmd.matchAll(URL_RE)) add(c.urls, clip(m[0].replace(/[.,;:!?]+$/, ''), 120));
        if (call.watch) {
          const b = /\b(?:checkout\s+-b|switch\s+-c)\s+(\S+)/.exec(cmd);
          if (b) add(c.branches, b[1]);
          if (/\bgit\s+(?:-C\s+\S+\s+)?commit\b/.test(cmd)) {
            const msg = commitMessage(cmd);
            if (msg) add(c.commits, clip(`"${msg}"`, 120), 6);
          }
        }
      }
    }
    if (typeof o.url === 'string') add(c.urls, clip(o.url, 120));
    if (SEARCH_TOOLS.has(name)) {
      const q = o.pattern || o.query || o.q;
      if (typeof q === 'string' && q.trim()) add(c.searches, clip(masked(oneLine(q)), 60), 8);
    }
    if ((name === 'Task' || name === 'Agent') && typeof o.description === 'string') add(c.agents, clip(oneLine(o.description), 80), 6);
    if (name === 'Skill' && typeof o.skill === 'string') add(c.agents, `skill ${o.skill}`, 6);
    if (id) {
      if (this.calls.size >= CALLS) this.calls.delete(this.calls.keys().next().value);
      this.calls.set(id, call);
    }
    this.touch(uuid, at);
  }

  /* A tool's result: only failures and the output of watched git and gh calls are read. */
  /* A tool's result: only failures and the output of watched git and gh calls are read (resultFacts). `given` is
     those facts already taken out (a transcript mirror carries them in place of the output). */
  result(id, text, failed, at, given) {
    const c = this.cur;
    if (!c) return;
    const call = this.calls.get(id);
    const f = given !== undefined ? given : resultFacts(text, failed, !!(call && call.watch));
    if (f && f.error && call && c.errors.length < ERRORS && !(/^exit \d+$/.test(f.error) && !(call.head && doing(call.head)))) {
      add(c.errors, `${clip(call.head || call.name, 60)}: ${f.error}`, ERRORS);
    }
    // Facts carry a commit, a push or PRs only for a watched call (resultFacts); a mirror's are taken as given, since
    // its copy of the call may be cut before the git or gh part.
    if (f) {
      if (f.commit) {
        add(c.branches, f.commit[0]);
        const msg = clip(`"${f.commit[2]}"`, 120);
        const at = c.commits.indexOf(msg);
        if (at >= 0) c.commits.splice(at, 1);
        add(c.commits, `${f.commit[1]} ${msg}`, 6);
      }
      if (f.push) add(c.branches, f.push);
      for (const pr of f.prs || []) add(c.prs, pr);
    }
    if (at > c.endAt) c.endAt = at;
  }

  note(at) {
    if (!this.cur) return;
    // Work woken by a notice often ends with a short word about the notice: what the turn came to may be what was
    // said before it (digest.js picks the longer).
    if (this.cur.last) {
      this.cur.settled = this.cur.last;
      this.cur.settledAt = this.cur.lastAt;
    }
    this.cur.notes += 1;
    if (at > this.cur.endAt) this.cur.endAt = at;
  }

  touch(uuid, at) {
    if (uuid) this.cur.toUuid = uuid;
    if (at > this.cur.endAt) this.cur.endAt = at;
  }

  claude(o, offset) {
    if (o.type === 'ai-title' && o.aiTitle) this.meta.title = oneLine(o.aiTitle);
    else if (o.type === 'custom-title' && o.customTitle) this.meta.title = oneLine(o.customTitle);
    else if (o.type === 'summary' && o.summary && !this.meta.title) this.meta.title = oneLine(o.summary);
    else if (o.type === 'pr-link' && this.cur && o.prRepository && o.prNumber) add(this.cur.prs, `${o.prRepository}#${o.prNumber}`);
    if (!this.meta.cwd && typeof o.cwd === 'string') this.meta.cwd = o.cwd;
    if (!this.meta.sessionId && typeof o.sessionId === 'string') this.meta.sessionId = o.sessionId;
    if (typeof o.gitBranch === 'string' && o.gitBranch && o.gitBranch !== 'HEAD') {
      this.meta.branch = o.gitBranch;
      if (this.cur) add(this.cur.branches, o.gitBranch);
    }
    const m = o.message;
    if (!m || o.isSidechain) return;
    const at = timeOf(o);
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content : [];
    if (o.type === 'user') {
      if (o.isMeta || o.isCompactSummary) return;
      if (o.toolUseResult !== undefined) {
        for (const b of blocks) {
          if (b && b.type === 'tool_result') this.result(b.tool_use_id, textOfResult(b.content), b.is_error === true, at, b.facts);
        }
        return;
      }
      for (const b of blocks) {
        if (!b || b.type !== 'text' || typeof b.text !== 'string') continue;
        const raw = b.text.trim();
        if (!raw || META_TEXT.test(raw)) continue;
        if (NOTICE.test(raw)) {
          this.note(at);
          continue;
        }
        const mate = TEAMMATE.exec(raw);
        if (mate) {
          const id = /teammate_id="([^"]*)"/.exec(mate[1]);
          this.begin(offset, o.uuid, at, id ? `teammate ${id[1]}` : 'a teammate', mate[2].trim());
        } else if (this.cur && this.cur.fromOffset === offset) {
          this.cur.prompt = clip(`${this.cur.prompt}\n${raw}`, KEEP_PROMPT);
          this.cur.scan(raw);
        } else {
          this.begin(offset, o.uuid, at, 'you', raw);
        }
      }
    } else if (o.type === 'assistant') {
      for (const b of blocks) {
        if (!b) continue;
        if (b.type === 'text' && typeof b.text === 'string') this.said(b.text, o.uuid, at, offset);
        else if (b.type === 'tool_use') this.used(b.id, b.name, b.input, o.uuid, at);
      }
    }
  }

  codex(o, offset) {
    const p = o.payload && typeof o.payload === 'object' ? o.payload : {};
    const at = timeOf(o);
    if (o.type === 'session_meta') {
      if (p.id) this.meta.sessionId = String(p.id);
      if (p.cwd) this.meta.cwd = String(p.cwd);
      if (p.git && p.git.branch) this.meta.branch = String(p.git.branch);
      return;
    }
    if (o.type !== 'response_item') return;
    if (p.type === 'message') {
      const said = (Array.isArray(p.content) ? p.content : [])
        .filter((b) => b && typeof b.text === 'string' && (b.type === 'input_text' || b.type === 'output_text' || b.type === 'text'))
        .map((b) => b.text);
      if (p.role === 'user') {
        const typed = said.filter((t) => t.trim() && !CODEX_META.test(t));
        if (typed.length) this.begin(offset, null, at, 'you', typed.join('\n').trim());
      } else if (p.role === 'assistant') {
        for (const t of said) this.said(t, null, at, offset);
      }
    } else if (p.type === 'function_call') {
      let args = p.arguments;
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch (e) {
          args = { command: args };
        }
      }
      this.used(p.call_id, p.name, args, null, at);
    } else if (p.type === 'custom_tool_call') {
      this.used(p.call_id, p.name, typeof p.input === 'string' ? { input: p.input } : p.input, null, at);
    } else if (p.type === 'local_shell_call') {
      this.used(p.call_id, 'shell', p.action || {}, null, at);
    } else if (p.type === 'web_search_call') {
      this.used(p.id, 'web_search', p.action || {}, null, at);
    } else if ((p.type === 'function_call_output' || p.type === 'custom_tool_call_output') && p.facts !== undefined) {
      this.result(p.call_id, '', !!(p.facts && p.facts.error), at, p.facts);
    } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      let out = p.output;
      let failed = false;
      if (typeof out === 'string') {
        try {
          const j = JSON.parse(out);
          if (j && typeof j === 'object') {
            failed = Number(j.metadata && j.metadata.exit_code) > 0;
            out = typeof j.output === 'string' ? j.output : out;
          }
        } catch (e) {
          // plain text output
        }
      } else if (out && typeof out === 'object') {
        failed = out.success === false;
        out = out.content || '';
      }
      this.result(p.call_id, out, failed, at);
    }
  }

  /* A line too long to hold (Long): what can be read from its start and end. A mirror's shortened line with its
     padding is a whole line followed by NULs. */
  longLine(l) {
    const z = l.head.indexOf(0);
    if (z > 0) {
      this.line(l.head.subarray(0, z), l.offset);
      return;
    }
    const head = l.head.toString('utf8');
    const tail = l.tail.toString('utf8');
    const lastOf = (re) => {
      let m;
      let v = '';
      while ((m = re.exec(tail))) v = m[1];
      return v;
    };
    const at = (() => {
      const t = Date.parse(lastOf(/"timestamp":"([^"]+)"/g) || field(head, 'timestamp'));
      return Number.isFinite(t) ? t : 0;
    })();
    const h = l.head.subarray(0, HEAD);
    if (this.format === 'codex') {
      if (h.indexOf(X_OUTPUT) >= 0 || h.indexOf(X_CUSTOM_OUTPUT) >= 0) {
        const id = field(head, 'call_id');
        const call = this.calls.get(id);
        const failed = /exit_code\\":\s*[1-9]/.test(tail);
        if (!failed && !(call && call.watch)) return;
        let out = field(head, 'output');
        if (out.startsWith('{"output":"')) out = jsonString(out, 11);
        this.result(id, `${out}\n${tail.replace(/\\n/g, '\n')}`, failed, at);
      } else if (h.indexOf(B('"type":"function_call"')) >= 0) {
        const args = field(head, 'arguments');
        this.used(field(head, 'call_id'), field(head, 'name'), { command: field(args, 'command') || args, file_path: field(args, 'file_path') }, null, at);
      } else if (h.indexOf(B('"type":"message"')) >= 0) {
        const text = field(head, 'text');
        if (/"role":"user"/.test(head.slice(0, HEAD))) {
          if (text.trim() && !CODEX_META.test(text)) this.begin(l.offset, null, at, 'you', text.trim());
        } else if (/"role":"assistant"/.test(head.slice(0, HEAD))) {
          this.said(text, null, at, l.offset);
        }
      }
      return;
    }
    const uuid = lastOf(/"uuid":"([^"]+)"/g) || null;
    if (/"isSidechain":true/.test(head.slice(0, HEAD))) return;
    if (h.indexOf(C_USER) >= 0) {
      if (h.indexOf(C_TOOL_RESULT) >= 0) {
        const id = field(head, 'tool_use_id');
        const call = this.calls.get(id);
        if (!l.error && !(call && call.watch)) return;
        const content = field(head, 'content') || field(head, 'text');
        this.result(id, `${content}\n${tail.replace(/\\n/g, '\n')}`, l.error, at);
        return;
      }
      if (/"(isMeta|isCompactSummary)":true/.test(tail) || /"toolUseResult":/.test(tail)) return;
      const text = (field(head, 'content') || field(head, 'text')).trim();
      if (!text || META_TEXT.test(text) || NOTICE.test(text)) return;
      const mate = TEAMMATE.exec(text);
      if (mate) {
        const id = /teammate_id="([^"]*)"/.exec(mate[1]);
        this.begin(l.offset, uuid, at, id ? `teammate ${id[1]}` : 'a teammate', mate[2].trim());
      } else {
        this.begin(l.offset, uuid, at, 'you', text);
      }
    } else if (h.indexOf(C_ASSISTANT) >= 0) {
      const tool = /"type":"tool_use","id":"([^"]+)","name":"([^"]+)"/.exec(head);
      if (tool) {
        const input = {};
        for (const k of ['file_path', 'notebook_path', 'path', 'command', 'url', 'pattern', 'query', 'description']) {
          const v = field(head, k);
          if (v) input[k] = v;
        }
        this.used(tool[1], tool[2], input, uuid, at);
      } else if (/"type":"text","text":"/.test(head)) {
        this.said(field(head, 'text'), uuid, at, l.offset);
      }
    }
  }

  wanted(line) {
    const head = line.subarray(0, HEAD);
    if (this.format === 'codex') {
      if (X_SKIP.some((t) => head.indexOf(t) >= 0)) return false;
      if (head.indexOf(X_OUTPUT) >= 0 || head.indexOf(X_CUSTOM_OUTPUT) >= 0) {
        if (line.indexOf(X_FACTS) >= 0) return true;
        const id = /"call_id":"([^"]+)"/.exec(head.toString('latin1'));
        if (id && this.calls.has(id[1]) && this.calls.get(id[1]).watch) return true;
        const e = line.indexOf(X_EXIT);
        return e >= 0 && line[e + X_EXIT.length] > 0x30 && line[e + X_EXIT.length] <= 0x39;
      }
      return true;
    }
    if (head.indexOf(C_USER) >= 0) {
      if (head.indexOf(C_TOOL_RESULT) < 0) return true;
      if (line.indexOf(C_IS_ERROR) >= 0 || line.indexOf(X_FACTS) >= 0) return true;
      const id = /"tool_use_id":"([^"]+)"/.exec(head.toString('latin1'));
      return !!(id && this.calls.has(id[1]) && this.calls.get(id[1]).watch);
    }
    if (head.indexOf(C_ASSISTANT) >= 0) return true;
    return C_OTHER.some((t) => head.indexOf(t) >= 0);
  }

  /* One complete line (without its newline) that starts at byte offset `offset` of the file. A transcript line never
     holds a raw NUL (JSON escapes it), so one marks the padding a transcript mirror (Addendum D) puts after a line it
     shortened: the line ends there. */
  line(buf, offset) {
    if (buf.length < 3 || buf[0] !== 0x7b) return;
    if (buf[buf.length - 1] === 0) buf = buf.subarray(0, buf.indexOf(0));
    if (!this.wanted(buf)) return;
    let o;
    try {
      o = JSON.parse(buf.toString('utf8'));
    } catch (e) {
      this.bad += 1;
      return;
    }
    if (this.format === 'codex') this.codex(o, offset);
    else this.claude(o, offset);
  }

  /* The segment still open at `end`: more may yet be written to it. */
  finish(end) {
    if (this.cur) this.cur.toOffset = Math.max(this.cur.toOffset, end);
    return this.cur;
  }
}

/* Reads `file` from byte `from` to its last complete line, into `seg` (a Segmenter that has read the file up to
   `from`) or a new one (from 0, or from where an open segment started). Each segment that ends before the end goes to
   onSegment; a promise it returns holds the reading. `buffer` (CHUNK bytes or more) is reused across reads when given.
   Resolves { seg, open, end }: the segment still open (or null) and one past the last complete line read. */
async function read(file, { seg, format = 'claude', from = 0, meta = null, onSegment = () => {}, signal = null, pace = null, buffer = null } = {}) {
  const done = [];
  const s = seg || new Segmenter(format, meta, null);
  s.onSegment = (x) => done.push(x);
  const fh = await fs.promises.open(file, 'r');
  let end = from;
  try {
    const { size } = await fh.stat();
    const buf = buffer || Buffer.allocUnsafe(Math.min(CHUNK, Math.max(size - from, 1)));
    let readAt = from;
    let keep = 0;          // bytes of an unfinished line at the start of buf
    let base = from;       // the file offset of buf[0]
    let long = null;       // a line longer than buf, read so far
    while (readAt < size) {
      if (signal && signal.aborted) throw Object.assign(new Error('stopped'), { code: 'aborted' });
      const { bytesRead } = await fh.read(buf, keep, Math.min(buf.length - keep, size - readAt), readAt);
      if (!bytesRead) break;
      readAt += bytesRead;
      const data = buf.subarray(0, keep + bytesRead);
      let i = 0;
      if (long) {
        const e = data.indexOf(10);
        long.add(data.subarray(0, e < 0 ? data.length : e));
        if (e < 0) {
          base += data.length;
          keep = 0;
          if (pace) await pace(bytesRead);
          continue;
        }
        s.longLine(long);
        long = null;
        i = e + 1;
        end = base + i;
      }
      for (let e = data.indexOf(10, i); e >= 0; e = data.indexOf(10, i)) {
        s.line(data.subarray(i, e), base + i);
        i = e + 1;
      }
      if (i > 0) end = base + i;
      if (i === 0 && data.length === buf.length) {
        long = new Long(data, base);
        base += data.length;
        keep = 0;
      } else {
        data.copy(buf, 0, i);
        keep = data.length - i;
        base += i;
      }
      while (done.length) await onSegment(done.shift());
      if (pace) await pace(bytesRead);
    }
  } finally {
    await fh.close();
  }
  while (done.length) await onSegment(done.shift());
  return { seg: s, open: s.finish(end), end };
}

module.exports = { read, Segmenter, Segment, CHUNK, jsonString, watched, resultFacts, hostsOf, commandHead, commitMessage, errorLine, doing, shortPath, masked };
