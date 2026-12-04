'use strict';
// What the Mac (askvm/client.js) and the search service on the VM (askvm/service.js) share: the token check, the
// lines of a streamed answer, and how the VM's copies of the Mac's transcripts are named on each side.

const crypto = require('crypto');
const fs = require('fs');

const MAX_LINE = 64 * 1024 * 1024;

/* A token file: one line of at least 32 characters, readable by its owner only (mode 0600). */
function readToken(file) {
  const st = fs.statSync(file);
  if ((st.mode & 0o077) !== 0) throw new Error(`${file} must be readable by its owner only (chmod 600), it is ${(st.mode & 0o777).toString(8)}`);
  const t = fs.readFileSync(file, 'utf8').trim();
  if (t.length < 32 || /\s/.test(t)) throw new Error(`${file} does not hold a token`);
  return t;
}

const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();
/* Constant-time comparison of a presented token with the expected one. */
function tokenOk(given, expected) {
  return typeof given === 'string' && crypto.timingSafeEqual(digest(given), digest(expected));
}

/* Feeds newline-separated JSON from chunks to onValue; returns { push(chunk), end() }. */
function lineReader(onValue) {
  let rest = '';
  const take = (line) => {
    if (line.trim()) onValue(JSON.parse(line));
  };
  return {
    push(chunk) {
      rest += chunk;
      if (rest.length > MAX_LINE) throw new Error('a streamed line is too long');
      let i = rest.indexOf('\n');
      while (i >= 0) {
        take(rest.slice(0, i));
        rest = rest.slice(i + 1);
        i = rest.indexOf('\n');
      }
    },
    end() {
      take(rest);
      rest = '';
    },
  };
}

/* Rewrites, in place, every `file` that names a copy into what it names on the other machine, and the copies' host
   mark into the Mac's own (none): out of the VM, a Mac conversation reads as it does on the Mac, a VM one keeps its
   host. map(file) -> the other name or null. */
function rewrite(value, map, dropHost) {
  if (Array.isArray(value)) {
    for (const v of value) rewrite(v, map, dropHost);
    return value;
  }
  if (!value || typeof value !== 'object') return value;
  for (const [k, v] of Object.entries(value)) {
    if (k === 'file' && typeof v === 'string') {
      const m = map(v);
      if (m) value.file = m;
    } else if (k === 'host' && dropHost && v === dropHost) delete value.host;
    else if (v && typeof v === 'object') rewrite(v, map, dropHost);
  }
  return value;
}

module.exports = { readToken, tokenOk, lineReader, rewrite };
