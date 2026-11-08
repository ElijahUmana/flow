'use strict';
// flow-ports: lease a port from Flow's port manager, see who holds one, list them all, or run a command on a leased port.
// bin/flow-ports runs this with Flow's own binary as Node.

const { spawn } = require('child_process');
const net = require('net');
const os = require('os');
const path = require('path');
const client = require('./client');
const sys = require('./system');

const USAGE = `usage:
  flow-ports get [--name NAME] [--port PORT] [--pid PID] [--json]
      lease a free port (PORT when it is free) for PID, by default the program that ran flow-ports, and print it;
      the lease ends when PID exits
  flow-ports run [--name NAME] [--port PORT] [--] COMMAND [ARGS...]
      run COMMAND with a leased port in $PORT; the lease ends with it
  flow-ports who PORT [--json]     which program holds PORT
  flow-ports list [--json]         every listening TCP port, the leases and the sign-ins waiting
  flow-ports release LEASE         end a lease now
  flow-ports status                whether the port manager runs, and on which socket
`;

class Usage extends Error {}

function parse(argv) {
  const opt = { rest: [] };
  const args = argv.slice();
  opt.cmd = args.shift();
  while (args.length) {
    const a = args.shift();
    if (a === '--') {
      opt.rest.push(...args);
      break;
    }
    if (a === '--json') opt.json = true;
    else if (a === '--name' || a === '--port' || a === '--pid') {
      if (!args.length) throw new Usage(`${a} needs a value`);
      opt[a.slice(2)] = args.shift();
    } else if (a === '-h' || a === '--help') opt.help = true;
    else if (a.startsWith('--') && opt.cmd !== 'run') throw new Usage(`unknown option ${a}`);
    else if (opt.cmd === 'run') {
      opt.rest.push(a, ...args);
      break;
    } else opt.rest.push(a);
  }
  for (const k of ['port', 'pid']) {
    if (opt[k] == null) continue;
    const n = Number(opt[k]);
    if (!Number.isInteger(n) || n <= 0 || (k === 'port' && n > 65535)) throw new Usage(`--${k} must be a number`);
    opt[k] = n;
  }
  return opt;
}

const say = (s) => process.stdout.write(`${s}\n`);
const warn = (s) => process.stderr.write(`flow-ports: ${s}\n`);
const noManager = (e) => e && e.code === 'no-manager';

function bindable(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(null));
    s.listen({ host: '127.0.0.1', port }, () => {
      const got = s.address().port;
      s.close(() => resolve(got));
    });
  });
}

// Without a manager the port is still free when chosen, but nothing holds it for the caller.
async function unleasedPort(preferred) {
  const port = (preferred && (await bindable(preferred))) || (await bindable(0));
  warn(`the port manager is not running (${client.socketPath()}), so port ${port} is free now but not leased`);
  return port;
}

async function get(opt) {
  const pid = opt.pid || process.ppid;
  try {
    const r = await client.lease({ pid, name: opt.name || 'flow-ports', port: opt.port });
    say(opt.json ? JSON.stringify({ port: r.port, lease: r.lease, pid }) : String(r.port));
  } catch (e) {
    if (!noManager(e)) throw e;
    const port = await unleasedPort(opt.port);
    say(opt.json ? JSON.stringify({ port, lease: null, pid }) : String(port));
  }
  return 0;
}

function holderLine(port, h) {
  if (!h) return `${port}: free`;
  const who = h.pid == null ? 'a process this user cannot see' : `pid ${h.pid}${h.command ? ` ${h.command}` : ''}`;
  return `${port}: ${who}${h.lease ? ` (lease ${h.lease})` : ''}`;
}

async function who(opt) {
  const port = Number(opt.rest[0]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Usage('who needs a port');
  let h;
  try {
    h = await client.who(port);
  } catch (e) {
    if (!noManager(e)) throw e;
    warn('the port manager is not running; asking the system directly (no leases)');
    const s = await sys.holder(port);
    h = s ? { ...s, lease: null } : null;
  }
  say(opt.json ? JSON.stringify(h) : holderLine(port, h));
  return 0;
}

function since(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
}

function table(rows, width) {
  const cols = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  return rows.map((r) => {
    const line = r.map((c, i) => (i === r.length - 1 ? String(c) : String(c).padEnd(cols[i]))).join('  ');
    return width && line.length > width ? `${line.slice(0, width - 1)}…` : line;
  }).join('\n');
}

async function list(opt) {
  let all;
  try {
    all = await client.list();
  } catch (e) {
    if (!noManager(e)) throw e;
    warn('the port manager is not running; asking the system directly (no leases or sign-ins)');
    all = { listeners: (await sys.listeners()).map((l) => ({ ...l, lease: null })), leases: [], callbacks: [] };
  }
  if (opt.json) {
    say(JSON.stringify(all));
    return 0;
  }
  const width = process.stdout.isTTY ? process.stdout.columns : 0;
  const rows = [['PORT', 'ADDRESS', 'PID', 'LEASE', 'COMMAND']];
  for (const l of all.listeners) rows.push([l.port, l.address, l.pid == null ? '-' : l.pid, l.lease || '-', l.command || '-']);
  say(table(rows, width));
  const now = Date.now();
  say(`\nleases: ${all.leases.length ? '' : 'none'}`);
  if (all.leases.length) {
    say(table([['PORT', 'PID', 'NAME', 'LEASE', 'FOR', 'COMMAND'], ...all.leases.map((l) => [l.port, l.pid, l.name || '-', l.lease, since(now - l.at), l.command || '-'])], width));
  }
  say(`\nsign-ins waiting: ${all.callbacks.length ? '' : 'none'}`);
  if (all.callbacks.length) {
    say(table([['PORT', 'PATH', 'TO PORT', 'PID', 'ENDS IN', 'COMMAND'], ...all.callbacks.map((c) => [c.port, c.path || '(any)', c.forward, c.pid, since(c.expires - now), c.command || '-'])], width));
  }
  return 0;
}

async function release(opt) {
  if (!opt.rest[0]) throw new Usage('release needs a lease id');
  await client.release(opt.rest[0]);
  return 0;
}

async function status() {
  try {
    const h = await client.hello();
    const sock = client.socketPath();
    const address = client.connectPath(sock);
    say(`the port manager runs: pid ${h.pid}, protocol ${h.version}, socket ${sock}${address !== sock ? ` (reached through ${address})` : ''}`);
    return 0;
  } catch (e) {
    if (!noManager(e)) throw e;
    say(`the port manager is not running (socket ${client.socketPath()})`);
    return 1;
  }
}

const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

async function runCommand(opt) {
  const cmd = opt.rest;
  if (!cmd.length) throw new Usage('run needs a command');
  let port;
  let lease = null;
  try {
    ({ port, lease } = await client.lease({ pid: process.pid, name: opt.name || path.basename(cmd[0]), port: opt.port }));
  } catch (e) {
    if (!noManager(e)) throw e;
    port = await unleasedPort(opt.port);
  }
  const env = { ...process.env, PORT: String(port) };
  // bin/flow-ports set ELECTRON_RUN_AS_NODE to run this file; the command gets the caller's value back
  const orig = env.FLOW_PORTS_ORIG_ERAN;
  delete env.FLOW_PORTS_ORIG_ERAN;
  if (orig !== undefined) {
    if (orig === 'unset') delete env.ELECTRON_RUN_AS_NODE;
    else env.ELECTRON_RUN_AS_NODE = orig;
  }
  return new Promise((resolve) => {
    const child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', env });
    // the terminal sends ^C to the command itself; a second copy from here would read as a double ^C
    process.on('SIGINT', () => {});
    for (const sig of ['SIGTERM', 'SIGHUP']) process.on(sig, () => child.kill(sig));
    child.on('error', (e) => {
      warn(`cannot run ${cmd[0]}: ${e.message}`);
      resolve(127);
    });
    child.on('exit', (code, signal) => {
      const status = code != null ? code : 128 + (SIGNALS[signal] || os.constants.signals[signal] || 0);
      if (!lease) return resolve(status);
      client.release(lease).then(() => resolve(status), (e) => {
        // the manager also ends it when this process exits
        if (!noManager(e) && e.code !== 'no such lease') warn(`could not release lease ${lease}: ${e.message}`);
        resolve(status);
      });
    });
  });
}

async function main(argv) {
  let opt;
  try {
    opt = parse(argv);
  } catch (e) {
    if (!(e instanceof Usage)) throw e;
    warn(e.message);
    process.stderr.write(USAGE);
    return 2;
  }
  if (!opt.cmd || opt.help || opt.cmd === 'help') {
    process.stdout.write(USAGE);
    return opt.cmd ? 0 : 2;
  }
  const cmds = { get, who, list, release, status, run: runCommand };
  if (!cmds[opt.cmd]) {
    warn(`unknown command ${opt.cmd}`);
    process.stderr.write(USAGE);
    return 2;
  }
  try {
    return await cmds[opt.cmd](opt);
  } catch (e) {
    if (e instanceof Usage) {
      warn(e.message);
      process.stderr.write(USAGE);
      return 2;
    }
    warn(e.message);
    return 1;
  }
}

main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
  warn(e.stack || e.message);
  process.exit(1);
});
