'use strict';
// The "what happened" record of one segment of a conversation (segments.js), written without a model (ASK.md
// Addendum B): the prompt, the assistant's own last words of that turn (Claude ends most turns by saying what it did,
// found, fixed or decided), and what the transcript says exactly: files edited and read, errors, commits, branches,
// pull requests, hosts, tickets, commands, names, links and the time in the owner's words (weekday, part of day).
// The index (sessions-index.js) takes it by words and vectors as kind 'digest', pointing at the segment's first turn.

const os = require('os');

const MAX = 2000;
const PROMPT = 600;
const LAST = 700;
const SHORT_LAST = 200;
const BEFORE = 300;
const NAMES = 12;

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

/* The owner says "that night" of an evening too. */
function partOfDay(h) {
  if (h < 5) return 'late at night';
  if (h < 12) return 'in the morning';
  if (h < 17) return 'in the afternoon';
  if (h < 21) return 'in the evening, at night';
  return 'at night';
}

const dayFmt = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const timeFmt = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
const hourFmt = new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23' });

/* "Thursday, December 18, 2026, 9:14 PM PST, at night", in this machine's time zone (the owner's). */
function when(at, endAt) {
  if (!at) return '';
  const d = new Date(at);
  let s = `${dayFmt.format(d)}, ${timeFmt.format(d)}, ${partOfDay(Number(hourFmt.format(d)) % 24)}`;
  if (endAt && endAt - at > 3600000) {
    const e = new Date(endAt);
    s += dayFmt.format(e) === dayFmt.format(d) ? `, until ${timeFmt.format(e)}` : `, until ${dayFmt.format(e)} ${timeFmt.format(e)}`;
  }
  return s;
}

function home(p) {
  const h = os.homedir();
  return p && p.startsWith(h + '/') ? `~${p.slice(h.length)}` : p || '';
}

/* The record's text for segment `seg` of a conversation with `meta` ({ title, cwd, branch }) by `agent`
   ('Claude' or 'Codex'). */
function record(seg, meta, agent) {
  const out = [];
  let room = MAX;
  const put = (line) => {
    if (!line || room < 40) return;
    const t = clip(line, room);
    out.push(t);
    room -= t.length + 1;
  };
  const asker = seg.who === 'you' ? 'You asked' : `${seg.who[0].toUpperCase()}${seg.who.slice(1)} asked`;
  put(`${asker}: ${clip(oneLine(seg.prompt), PROMPT)}`);
  const end = seg.outcome();
  if (end.later) {
    put(`${agent} said: ${clip(oneLine(end.text), LAST)} Later: ${clip(oneLine(end.later), SHORT_LAST)}`);
  } else if (seg.last) {
    const last = oneLine(seg.last);
    const before = last.length < SHORT_LAST && seg.before ? `${clip(oneLine(seg.before), BEFORE)} ` : '';
    put(`${agent} said: ${before}${clip(last, LAST)}`);
  }
  const where = [];
  if (meta.title) where.push(`in "${clip(oneLine(meta.title), 100)}"`);
  if (meta.cwd) where.push(`folder ${home(meta.cwd)}`);
  if (seg.branches.length) where.push(`branch ${seg.branches.slice(0, 3).join(', ')}`);
  put([when(seg.at, seg.endAt), ...where].filter(Boolean).join(', ') + '.');
  const said = `${seg.prompt}\n${seg.last}\n${seg.before}\n${seg.settled}`;
  const names = [...seg.names.entries()]
    .filter(([w]) => !said.includes(w))
    .sort((a, b) => b[1] - a[1])
    .slice(0, NAMES)
    .map(([w]) => w);
  const facts = [
    ['Edited', seg.edits],
    ['Errors', seg.errors],
    ['Commits', seg.commits],
    ['Pull requests', seg.prs],
    ['Hosts', seg.hosts],
    ['Tickets', seg.tickets],
    ['Ran', seg.commands],
    ['Names', names],
    ['Accounts', seg.emails],
    ['Links', seg.urls],
    ['Read', seg.reads],
    ['Searched for', seg.searches],
    ['Agents', seg.agents],
    ['Tools', Object.entries(seg.tools).sort((a, b) => b[1] - a[1]).map(([n, c]) => (c > 1 ? `${n} ${c}` : n))],
  ];
  for (const [label, list] of facts) if (list.length) put(`${label}: ${list.join('; ')}.`);
  return out.join('\n');
}

module.exports = { record, when, partOfDay };
