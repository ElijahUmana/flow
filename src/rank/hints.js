'use strict';
// What a question says besides its topic, read locally at once (no model): when ("the other night", "last tuesday",
// "dec 15"), what kind of place ("the page about", "my note"), who said it ("where I told claude"), and which project,
// workspace or machine it names. Ask applies these to the first list it shows; the planner's model can add to them.

const ZONE_FALLBACK = 'America/Los_Angeles';
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

/* The owner's zone: the system's, unless the system says UTC, which on a server (the Linux VM) is the machine's
   default and not where the owner is. */
function ownerZone() {
  if (process.env.FLOW_TZ) return process.env.FLOW_TZ;
  let z = '';
  try {
    z = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch (e) {
    z = '';
  }
  return !z || /^(UTC|Etc\/|GMT$|Universal$|Zulu$)/.test(z) ? ZONE_FALLBACK : z;
}

const fmts = new Map();
function partsOf(ms, zone) {
  let f = fmts.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    fmts.set(zone, f);
  }
  const p = {};
  for (const x of f.formatToParts(new Date(ms))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  const wd = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
  return { y: p.year, m: p.month, d: p.day, h: p.hour % 24, mi: p.minute, s: p.second, wd };
}

/* Epoch ms of a wall-clock time in zone. Day, month and hour may overflow (day 0 is the last day of the month before). */
function wall(zone, y, m, d, h = 0, mi = 0) {
  const guess = Date.UTC(y, m - 1, d, h, mi);
  const offset = (ms) => {
    const p = partsOf(ms, zone);
    return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
  };
  let t = guess - offset(guess);
  const again = guess - offset(t);
  if (again !== t) t = again;
  return t;
}

/* Midnight that starts the day n days after the day of ms (n may be negative). */
function dayStart(zone, ms, n = 0) {
  const p = partsOf(ms, zone);
  return wall(zone, p.y, p.m, p.d + n);
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
// A weekday as people type it: "tuesday", "tues", "thurs", "weds", "wensday", "thrusday". Short forms alone ("sat",
// "wed", "sun") are everyday words, so they need the "day".
const WD_RE = '((?:su|mo|tu|we|th|fr|sa)[a-z]{0,5}day|tues|thurs|weds)';
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const NUM_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, couple: 2, few: 3, several: 4 };
const wdIndex = (s) => WEEKDAYS.findIndex((w) => w.startsWith(s.slice(0, 2)));
const monIndex = (s) => MONTHS.indexOf(s.slice(0, 3));

/* Hours of a part of the day, [from, to) local, to may pass midnight (night runs into the next morning). */
const PARTS = { morning: [5, 12], noon: [11, 14], afternoon: [12, 18], evening: [17, 23], night: [18, 29], late: [21, 29] };

function partOfDay(q) {
  if (/\b(late at night|late (?:last )?night|late-night|middle of the night|(?:at )?[1-4]\s?am)\b/.test(q)) return 'late';
  if (/\b(night|tonight|overnight|midnight)\b/.test(q)) return 'night';
  if (/\bevening\b/.test(q)) return 'evening';
  if (/\bafternoon\b/.test(q)) return 'afternoon';
  if (/\b(morning|this am)\b/.test(q)) return 'morning';
  if (/\b(lunch|noon|midday)\b/.test(q)) return 'noon';
  return '';
}

/* A range of days [first, last] back from today (0 today, 1 yesterday), narrowed to a part of the day when one is named. */
function daysBack(zone, now, first, last, part, label) {
  const hours = part ? PARTS[part] : null;
  const from = dayStart(zone, now, -last) + (hours ? hours[0] * HOUR : 0);
  let to = hours ? dayStart(zone, now, -first) + hours[1] * HOUR : dayStart(zone, now, -first + 1);
  if (to > now) to = now;
  return { from, to, hours, label };
}

/* "before the restart", "since I rebooted": the latest such event before now (events: [{ name, at }], name 'restart'
   for a Flow launch, 'boot' for the machine's start), or null. Before it: the three days up to it; after it: since. */
function eventTime(q, now, events) {
  const m = /\b(before|until|till|after|since)\s+(?:the |my |i |we )?(restart(?:ed|ing)?|re-?launch(?:ed)?|reboot(?:ed|ing)?|update(?:d)?|crash(?:ed)?)\b/.exec(q);
  if (!m || !events || !events.length) return null;
  const boot = /reboot/.test(m[2]);
  const ev = events.filter((e) => e.at < now - 60000 && (boot ? e.name === 'boot' : true)).sort((a, b) => b.at - a.at)[0];
  if (!ev) return null;
  const before = /before|until|till/.test(m[1]);
  return before ? { from: ev.at - 3 * DAY, to: ev.at, label: `before the ${boot ? 'reboot' : 'restart'}` } : { from: ev.at, to: now, label: `since the ${boot ? 'reboot' : 'restart'}` };
}

/* When the question points to, or null: { from, to, hours?, label, recent? }. A range is a likely place, not a fence:
   the fusion scores a result's time against it with soft edges. */
function timeOf(question, now, zone, events) {
  const q = ` ${question.toLowerCase().replace(/[’']/g, "'")} `;
  const part = partOfDay(q);
  const today = partsOf(now, zone);
  let m;
  const ev = eventTime(q, now, events);
  if (ev) return ev;

  if (/\b(just now|a (?:minute|moment|sec(?:ond)?) ago|minutes ago|the one i was just|right now|just (?:did|said|asked|saw|had|wrote|ran|opened))\b/.test(q)) {
    return { from: now - 2 * HOUR, to: now, label: 'just now', recent: 3 };
  }
  if ((m = /\b(an?|one|two|three|four|five|six|\d+|couple(?: of)?|few) hours? ago\b/.exec(q))) {
    const n = NUM_WORDS[m[1].replace(/ of$/, '')] || Number(m[1]) || 1;
    return { from: now - (n + 1.5) * HOUR, to: now - Math.max(0, n - 1.5) * HOUR, label: m[0].trim() };
  }
  if (/\b(earlier today|today|this (?:morning|afternoon|evening)|tonight|this am)\b/.test(q)) {
    return daysBack(zone, now, 0, 0, /tonight/.test(q) ? 'night' : part, 'today');
  }
  // Asked at 1 am, "last night" is still the evening before, which runs into the hours before now.
  if (/\blast night\b/.test(q)) return daysBack(zone, now, 1, 1, part === 'late' ? 'late' : 'night', 'last night');
  if (/\b(yesterday|yday|ystrday|yesturday)\b/.test(q)) return daysBack(zone, now, 1, 1, part, 'yesterday');
  if (/\b(day before yesterday)\b/.test(q)) return daysBack(zone, now, 2, 2, part, 'the day before yesterday');
  if (/\bthe other (?:night|day|evening|morning|afternoon)\b/.test(q)) return daysBack(zone, now, 1, 7, part, 'the other day');
  if ((m = /\b(an?|one|two|three|four|five|six|seven|\d+|couple(?: of)?|few) days? ago\b/.exec(q))) {
    const n = NUM_WORDS[m[1].replace(/ of$/, '')] || Number(m[1]) || 1;
    const spread = /couple|few/.test(m[1]) ? 1 : 0;
    return daysBack(zone, now, Math.max(1, n - 1 - spread), n + 1 + spread, part, m[0].trim());
  }
  if ((m = new RegExp(`\\b(?:(last|this|past|on)\\s+)?${WD_RE}\\b`).exec(q))) {
    const wd = wdIndex(m[2]);
    if (wd >= 0) {
      // The latest such day before today ("tuesday" asked on a tuesday is last week's); "this tuesday" may be today.
      let back = (today.wd - wd + 7) % 7;
      if (back === 0 && m[1] !== 'this') back = 7;
      if (m[1] === 'last' && back < 2) back += 7;
      // A night reaches into the next day's early hours, which daysBack keeps.
      return daysBack(zone, now, back, back, part, `${m[1] ? `${m[1]} ` : ''}${WEEKDAYS[wd]}`);
    }
  }
  if (/\bweekend\b/.test(q)) {
    // Days back to the latest saturday; on a weekend "last weekend" is the one before, "this weekend" the current one.
    const sinceSat = (today.wd + 1) % 7;
    const sat = /\bthis weekend\b/.test(q) || sinceSat > 1 ? sinceSat : sinceSat + 7;
    return daysBack(zone, now, Math.max(0, sat - 1), sat, part, /\bthis weekend\b/.test(q) ? 'this weekend' : 'last weekend');
  }
  if ((m = /\b(an?|one|two|three|four|\d+|couple(?: of)?|few) weeks? ago\b/.exec(q))) {
    const n = NUM_WORDS[m[1].replace(/ of$/, '')] || Number(m[1]) || 1;
    return daysBack(zone, now, Math.max(1, n * 7 - 4), n * 7 + 5, part, m[0].trim());
  }
  if (/\b(last week|past week|previous week|the week before)\b/.test(q)) return daysBack(zone, now, 2, 13, part, 'last week');
  if (/\bthis week\b|\bearlier this week\b/.test(q)) return daysBack(zone, now, 0, ((today.wd + 6) % 7), part, 'this week');
  if (/\b(few|couple(?: of)?|several) days\b|\bthe other week\b/.test(q)) return daysBack(zone, now, 1, /week/.test(q) ? 21 : 6, part, 'a few days ago');
  if ((m = /\b(an?|one|two|three|\d+|couple(?: of)?|few) months? ago\b/.exec(q))) {
    const n = NUM_WORDS[m[1].replace(/ of$/, '')] || Number(m[1]) || 1;
    return daysBack(zone, now, Math.max(7, n * 30 - 14), n * 30 + 21, part, m[0].trim());
  }
  if (/\blast month\b/.test(q)) {
    const from = wall(zone, today.y, today.m - 1, 1);
    return { from, to: wall(zone, today.y, today.m, 1), label: 'last month' };
  }
  if (/\b(this month|earlier this month)\b/.test(q)) return { from: wall(zone, today.y, today.m, 1), to: now, label: 'this month' };
  if ((m = new RegExp(`\\b${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`).exec(q)) || (m = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE}\\b`).exec(q))) {
    const mon = monIndex(/\d/.test(m[1]) ? m[2] : m[1]);
    const d = Number(/\d/.test(m[1]) ? m[1] : m[2]);
    if (mon >= 0 && d >= 1 && d <= 31) return dateRange(zone, now, today, mon + 1, d, part);
  }
  if ((m = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/.exec(q))) {
    const mo = Number(m[1]);
    const d = Number(m[2]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) return dateRange(zone, now, today, mo, d, part, m[3] ? Number(m[3].length === 2 ? `20${m[3]}` : m[3]) : 0);
  }
  if ((m = new RegExp(`\\b(early|mid|late|end of|beginning of|in|back in|during)\\s+${MONTH_RE}\\b`).exec(q))) {
    const mon = monIndex(m[2]) + 1;
    const y = mon > today.m ? today.y - 1 : today.y;
    let a = 1;
    let b = 32;
    if (m[1] === 'early' || m[1] === 'beginning of') b = 11;
    if (m[1] === 'mid') { a = 8; b = 23; }
    if (m[1] === 'late' || m[1] === 'end of') a = 19;
    const to = Math.min(now, b === 32 ? wall(zone, y, mon + 1, 1) : wall(zone, y, mon, b));
    return { from: wall(zone, y, mon, a), to, label: `${m[1]} ${MONTHS[mon - 1]}` };
  }
  if ((m = /\bon the (\d{1,2})(?:st|nd|rd|th)\b/.exec(q))) {
    const d = Number(m[1]);
    const mo = d <= today.d ? today.m : today.m - 1;
    return dateRange(zone, now, today, mo, d, part);
  }
  if (/\b(last year)\b/.test(q)) return { from: wall(zone, today.y - 1, 1, 1), to: wall(zone, today.y, 1, 1), label: 'last year' };
  if (/\b(recently|lately|latest|most recent|newest|the last time|last time)\b/.test(q)) {
    return { from: now - 10 * DAY, to: now, label: 'recently', recent: 2 };
  }
  if (part && /\b(that|one|the)\s+(night|evening|morning|afternoon)\b/.test(q)) {
    return { from: now - 30 * DAY, to: now, hours: PARTS[part], label: `a ${part}`, soft: true };
  }
  return null;
}

function dateRange(zone, now, today, mo, d, part, year) {
  let y = year || today.y;
  if (!year && (mo > today.m || (mo === today.m && d > today.d))) y -= 1;
  const hours = part ? PARTS[part] : null;
  const from = wall(zone, y, mo, d, hours ? hours[0] : 0);
  const to = hours ? wall(zone, y, mo, d, hours[1]) : wall(zone, y, mo, d + 1);
  return { from, to: Math.min(to, now), hours, label: `${MONTHS[mo - 1]} ${d}` };
}

/* The kinds of place a question asks for, most likely first ([] when it does not say). */
function kindsOf(question) {
  const q = ` ${question.toLowerCase()} `;
  const out = [];
  const add = (k) => { if (!out.includes(k)) out.push(k); };
  if (/\b(web ?page|page|site|website|article|blog|post|link|url|tab|docs? page|documentation|read(?:ing)? about|browsing|browser|wiki)\b/.test(q)) add('page');
  if (/\b(note|notes|jotted|wrote down|my notes|notepad|scratch ?pad|memo|todo list|to-do)\b/.test(q)) add('note');
  if (/\b(terminal|scroll ?back|shell output|in the shell|console output|tmux|printed|stack ?trace|the logs? (?:said|showed))\b/.test(q)) add('scroll');
  if (/\b(file|script|readme|\.(?:md|js|ts|rs|py|json|sh|txt|toml|yaml|yml|css|html)\b|source code|config file)\b/.test(q)) add('file');
  if (/\b(which|what) (window|workspace|sub-?workspace)\b|\b(window|workspace) (called|named|titled|for|where|with)\b|\bthe (sub-?)?workspace\b/.test(q)) add('window');
  if (/\b(session|conversation|chat|thread|agent|claude|codex|asked|told|said|decided|decision|discuss|talked|fixed|debug|where (?:did )?i|which (?:session|agent|chat))\b/.test(q)) add('turn');
  return out;
}

/* Who said it: 'user' for "where I said / told / asked / decided", 'assistant' for "where claude said / explained". */
function whoOf(question) {
  const q = ` ${question.toLowerCase()} `;
  if (/\b(claude|codex|the agent|the model|it) (said|told me|explained|suggested|proposed|recommended|found|wrote|answered)\b/.test(q)) return 'assistant';
  if (/\bwhere (?:did )?i (said|say|told|tell|asked|ask|wrote|write|decided|decide|mentioned|mention|typed|type|explained|explain)\b|\bi (told|asked) (claude|codex|the agent|it)\b/.test(q)) return 'user';
  return '';
}

/* What the question is about in the sense of a decision, a fix, a breakage: shapes the planner's searches. */
function intentOf(question) {
  const q = question.toLowerCase();
  if (/\b(decid|decision|chose|chosen|settled on|went with|agreed)/.test(q)) return 'decision';
  if (/\b(fix|fixed|solv|resolv|work ?around|patched)/.test(q)) return 'fix';
  if (/\b(broke|broken|crash|fail|error|bug|wrong|stuck|hang|kept|keeps)/.test(q)) return 'problem';
  return '';
}

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/* One insertion, deletion, substitution or swap of two neighbours ("agnet"). */
function editWithin1(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    const d = [];
    for (let i = 0; i < a.length && d.length < 3; i++) if (a[i] !== b[i]) d.push(i);
    if (d.length === 2 && d[1] === d[0] + 1 && a[d[0]] === b[d[1]] && a[d[1]] === b[d[0]]) return true;
  }
  let i = 0;
  let j = 0;
  let diff = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++diff > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  return diff + (a.length - i) + (b.length - j) <= 1;
}

/* Names from Flow the question mentions: names is [{ name, kind, key }] (workspaces, windows, project folders,
   hosts). A name matches when all its words appear in order in the question, each exactly or, for words of 5+
   letters, within one edit; a one-word name must be 4+ letters and not an everyday word. */
const COMMON = new Set(['flow', 'main', 'home', 'test', 'tests', 'work', 'notes', 'page', 'pages', 'search', 'files', 'file', 'code', 'docs', 'app', 'apps', 'data', 'tmp', 'build', 'src', 'claude', 'agent', 'agents', 'window', 'windows', 'session', 'sessions', 'project', 'projects', 'new', 'old', 'scratch', 'default', 'desktop', 'downloads', 'documents', 'users', 'user', 'local', 'server', 'client', 'router', 'the', 'and', 'portwork']);
function namesIn(question, names) {
  const words = norm(question).split(' ').filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const n of names || []) {
    const parts = norm(n.name).split(' ').filter(Boolean);
    if (!parts.length || parts.length > 6) continue;
    if (parts.length === 1 && (parts[0].length < 4 || COMMON.has(parts[0]))) continue;
    let at = 0;
    let all = true;
    for (const p of parts) {
      let found = -1;
      for (let i = at; i < words.length; i++) {
        if (words[i] === p || (p.length >= 5 && editWithin1(words[i], p))) { found = i; break; }
      }
      if (found < 0) { all = false; break; }
      at = found + 1;
    }
    const joined = parts.join('');
    if (!all && parts.length > 1 && words.some((w) => w === joined)) all = true;
    if (!all) continue;
    const key = `${n.kind}|${n.key || n.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(n);
  }
  return out;
}

/* Everything the question says locally. names: the known names to look for (see namesIn). */
function hintsOf(question, { now = Date.now(), zone = ownerZone(), names = [], events = [] } = {}) {
  const q = String(question || '');
  return { time: timeOf(q, now, zone, events), kinds: kindsOf(q), who: whoOf(q), intent: intentOf(q), names: namesIn(q, names), zone, now };
}

module.exports = { hintsOf, timeOf, kindsOf, whoOf, intentOf, namesIn, ownerZone, partsOf, wall, dayStart, PARTS, HOUR, DAY };
