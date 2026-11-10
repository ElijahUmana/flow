'use strict';
// flow-mcp: the stdio side of Flow's MCP server for the workspace agent. Claude Code starts it from the MCP config Flow
// writes (src/space/mcp.js configFor); it connects to Flow's socket, says whose agent it is, then passes MCP messages
// both ways, one per line. If Flow restarts it connects again on the next message, and a request that was on its way
// when Flow went away is answered with an error instead of hanging the agent. bin/flow-mcp runs it with Flow's binary as
// Node.

const net = require('net');

const SOCKET = process.env.FLOW_SPACE_SOCKET;
const TOKEN = process.env.FLOW_SPACE_TOKEN;
const CONNECT_MS = 30000;   // how long a message waits for Flow to come back

if (!SOCKET || !TOKEN) {
  process.stderr.write('flow-mcp: FLOW_SPACE_SOCKET and FLOW_SPACE_TOKEN are not set; Flow writes them into the workspace agent\'s MCP config\n');
  process.exit(2);
}

let sock = null, ready = false, connecting = null;
const waiting = [];          // lines for Flow until the connection is ready
const inflight = new Map();  // request id (as JSON) -> true, sent to Flow and not yet answered
let inbuf = '', outbuf = '';

const out = (msg) => process.stdout.write(`${typeof msg === 'string' ? msg : JSON.stringify(msg)}\n`);
const failRequest = (rawId, message) => out({ jsonrpc: '2.0', id: JSON.parse(rawId), error: { code: -32000, message } });

function connect() {
  if (connecting) return connecting;
  connecting = new Promise((resolve, reject) => {
    const until = Date.now() + CONNECT_MS;
    const attempt = () => {
      const s = net.createConnection(SOCKET);
      let hello = false;
      s.setEncoding('utf8');
      s.once('connect', () => {
        s.write(`${JSON.stringify({ flow: 'hello', token: TOKEN, pid: process.pid, ppid: process.ppid, claudeDir: process.env.CLAUDE_CONFIG_DIR || '' })}\n`);
      });
      s.on('data', (d) => {
        outbuf += d;
        let i;
        while ((i = outbuf.indexOf('\n')) >= 0) {
          const line = outbuf.slice(0, i);
          outbuf = outbuf.slice(i + 1);
          if (!line.trim()) continue;
          if (!hello) {
            let m = null;
            try { m = JSON.parse(line); } catch (e) { if (!(e instanceof SyntaxError)) throw e; }
            if (m && m.flow === 'ok') {
              hello = true;
              sock = s;
              ready = true;
              connecting = null;
              resolve();
              continue;
            }
            connecting = null;
            reject(new Error(m && m.error ? m.error : `unexpected first line from Flow: ${line.slice(0, 200)}`));
            s.destroy();
            return;
          }
          try {
            const m = JSON.parse(line);
            if (m && m.id !== undefined && (m.result !== undefined || m.error !== undefined)) inflight.delete(JSON.stringify(m.id));
          } catch (e) {
            if (!(e instanceof SyntaxError)) throw e;
          }
          out(line);
        }
      });
      s.on('error', (e) => {
        if (hello) return;
        if ((e.code === 'ENOENT' || e.code === 'ECONNREFUSED') && Date.now() < until) { setTimeout(attempt, 500); return; }
        connecting = null;
        reject(new Error(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? 'Flow is not running' : e.message));
      });
      s.on('close', () => {
        if (sock !== s) return;
        sock = null;
        ready = false;
        outbuf = '';
        for (const id of inflight.keys()) failRequest(id, 'Flow went away while this ran; look at the workspace again before trying it again');
        inflight.clear();
      });
    };
    attempt();
  });
  return connecting;
}

function toFlow(line) {
  let m = null;
  try { m = JSON.parse(line); } catch (e) { if (!(e instanceof SyntaxError)) throw e; }
  const id = m && m.method && m.id !== undefined && m.id !== null ? JSON.stringify(m.id) : null;
  if (ready && sock) {
    if (id) inflight.set(id, true);
    sock.write(`${line}\n`);
    return;
  }
  waiting.push({ line, id });
  connect().then(() => {
    for (const w of waiting.splice(0)) {
      if (w.id) inflight.set(w.id, true);
      sock.write(`${w.line}\n`);
    }
  }, (e) => {
    for (const w of waiting.splice(0)) if (w.id) failRequest(w.id, `Flow's workspace tools are not reachable: ${e.message}`);
  });
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  inbuf += d;
  let i;
  while ((i = inbuf.indexOf('\n')) >= 0) {
    const line = inbuf.slice(0, i).trim();
    inbuf = inbuf.slice(i + 1);
    if (line) toFlow(line);
  }
});
process.stdin.on('end', () => {
  if (sock) sock.end();
  process.exit(0);
});
connect().catch((e) => process.stderr.write(`flow-mcp: ${e.message}\n`));
