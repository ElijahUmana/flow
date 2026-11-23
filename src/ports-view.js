/* FlowPorts: the Ports view (View > Ports). Every TCP port listening on this machine and the program holding it, the
   ports Flow's port manager has leased out, and the sign-ins waiting on a port, from the manager's list (src/ports,
   SPEC section 2). It asks every 2 s while it shows and never while it does not. Opened from the menu it takes the keys,
   so Esc closes it; once the owner works elsewhere Esc is theirs again. A sign-in's state is never shown. */
(() => {
'use strict';

const EVERY_MS = 2000;
let el = null;
let body = null;
let back = null;      // what had the keys before the view took them
let timer = 0;
let asking = false;

function node(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = String(text);
  return e;
}

// A program by name, its whole command line being the row's tooltip: an app's executable ("Flow Helper"), else the
// executable's file name, with the script it runs when it runs one ("node server.js", "Flow manager.js").
const INTERPRETERS = /^(?:node|nodejs|bun|deno|python[\d.]*|ruby|perl|php|bash|sh|zsh|electron)$/;
function nameOf(command) {
  const c = String(command || '').trim();
  const app = /\.app\/Contents\/MacOS\/([^/]+?)(?= \/| -|$)(.*)$/.exec(c);
  const first = c.split(/\s+/)[0];
  const [exe, rest] = app ? [app[1], app[2]] : [first.split('/').pop(), c.slice(first.length)];
  const script = rest.split(/\s+/).find((w) => w && !w.startsWith('-'));
  return script && (INTERPRETERS.test(exe) || /\.(?:[cm]?js|ts|py|rb|pl|sh)$/.test(script)) ? `${exe} ${script.split('/').pop()}` : exe;
}
const who = (pid, command) => (pid ? `${nameOf(command) || 'a program'} (pid ${pid})` : 'a program flow cannot see');

function left(expires) {
  const s = Math.max(0, Math.round((expires - Date.now()) / 1000));
  return s >= 90 ? `${Math.round(s / 60)} min left` : `${s} s left`;
}

function row(kind, port, parts, title) {
  const r = node('div', 'po-row');
  r.dataset.kind = kind;
  r.dataset.port = String(port);
  r.append(node('span', 'po-port', port));
  for (const [cls, text] of parts) if (text) r.append(node('span', cls, text));
  if (title) r.title = title;
  return r;
}

function section(title, rows, none) {
  const out = [node('div', 'po-sec', title)];
  if (rows.length) out.push(...rows);
  else out.push(node('div', 'po-none', none));
  return out;
}

function draw(r) {
  if (!r || !r.ok) {
    const msg = node('div', 'po-msg', r && r.missing ? 'the port manager is not running' : 'the port manager is not answering');
    const why = node('div', 'po-why', (r && r.error) || '');
    body.replaceChildren(msg, why);
    return;
  }
  const leases = r.leases || [];
  const waits = r.callbacks || [];
  const leaseOf = new Map(leases.map((l) => [l.lease, l]));
  const waitOn = new Set(waits.map((c) => c.port));
  // one row per port and program, with every address it listens on
  const held = new Map();
  for (const l of r.listeners || []) {
    const k = `${l.port} ${l.pid}`;
    const h = held.get(k);
    if (h) {
      if (l.address) h.addresses.push(l.address);
      h.lease = h.lease || l.lease;
    } else held.set(k, { ...l, addresses: l.address ? [l.address] : [] });
  }
  body.replaceChildren(
    ...section('waiting sign-ins', waits.map((c) => row('callback', c.port, [
      ['po-what', c.path || 'any path'],
      ['po-who', `for ${who(c.pid, c.command)}`],
      ['po-m', `to port ${c.forward}${Number.isFinite(c.expires) ? `, ${left(c.expires)}` : ''}`],
    ], c.command || '')), 'none'),
    ...section('leases', leases.map((l) => row('lease', l.port, [
      ['po-what', l.name || 'no name'],
      ['po-who', who(l.pid, l.command)],
    ], l.command || '')), 'none'),
    ...section('listening', [...held.values()].map((l) => row('listen', l.port, [
      ['po-who', who(l.pid, l.command)],
      ['po-m', [l.addresses.length && `on ${l.addresses.join(', ')}`, waitOn.has(l.port) && 'sign-in waiting', leaseOf.has(l.lease) && `leased to ${leaseOf.get(l.lease).name || 'a program'}`].filter(Boolean).join(', ')],
    ], l.command || '')), 'no program listens on a port'),
  );
}

async function refresh() {
  timer = 0;
  if (!el || asking) return;
  asking = true;
  let r;
  try {
    r = await window.flow.ports.list();
  } catch (e) {
    r = { ok: false, error: String((e && e.message) || e) };
  }
  asking = false;
  if (!el) return;
  draw(r);
  timer = setTimeout(refresh, EVERY_MS);
}

function open() {
  if (el) return;
  el = node('div', 'ports on');
  el.tabIndex = -1;
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'ports');
  const head = node('div', 'po-head');
  const x = node('button', 'po-x', '×');
  x.type = 'button';
  x.title = 'close (esc)';
  x.addEventListener('click', close);
  head.append(node('span', 'po-title', 'ports'), x);
  body = node('div', 'po-body');
  body.append(node('div', 'po-msg', 'asking the port manager'));
  el.append(head, body);
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    close();
  });
  document.body.appendChild(el);
  back = document.activeElement;
  el.focus();
  refresh();
}

function close() {
  if (!el) return;
  clearTimeout(timer);
  timer = 0;
  const had = el.contains(document.activeElement);
  el.remove();
  el = null;
  body = null;
  if (had && back && back.isConnected && typeof back.focus === 'function') back.focus();
  back = null;
}

window.FlowPorts = { open, close, toggle: () => (el ? close() : open()), isOpen: () => !!el };
})();
