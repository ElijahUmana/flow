'use strict';
// The workspace agent (SPACE.md section 3, SHELL.md section 5): one Claude Code per workspace, started through
// ~/bin/claude (the router) like every Claude, in a tmux session of Flow's own like any Flow terminal, with Flow's MCP
// server (src/space/mcp.js) and the instructions in prompt.md. The right panel shows its terminal; this module gives the
// flags its Claude runs with, wherever pty.js starts it (opened, started for a question, woken, restored).

const fs = require('fs');
const path = require('path');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROMPT = path.join(__dirname, 'prompt.md');
// It looks things up and acts on Flow through Flow's tools, whose checks keep the owner's rules. A shell or file edits
// would go around them (tmux send-keys into another agent's terminal, ending a Claude), so it has neither.
const BUILTIN = ['Read', 'Glob', 'Grep'];

let cfg = { userData: null, mcp: null };

function init(opts) {
  cfg = { ...cfg, ...opts };
}

// space: { sessionId, ws, name } as the renderer's FlowAgents sends it
function check(space) {
  const s = space && typeof space === 'object' ? space : {};
  if (!UUID.test(String(s.sessionId || ''))) throw new Error(`not a conversation id: ${String(s.sessionId).slice(0, 60)}`);
  if (!s.ws || typeof s.ws !== 'string') throw new Error('the agent needs its workspace');
  return { sessionId: String(s.sessionId).toLowerCase(), ws: s.ws, name: typeof s.name === 'string' && s.name ? s.name.slice(0, 120) : s.ws };
}

// Flow's MCP config gives --mcp-config and --allowedTools; the tools it allows join the agent's own in one list.
function allowedFrom(args) {
  const rest = [], allowed = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--allowedTools' && args[i] !== '--allowed-tools') { rest.push(args[i]); continue; }
    while (i + 1 < args.length && !args[i + 1].startsWith('--')) allowed.push(...args[++i].split(/[\s,]+/).filter(Boolean));
  }
  return { rest, allowed };
}

function mcpModule() {
  if (cfg.mcp) return cfg.mcp;
  try {
    return require('./mcp');
  } catch (e) {
    if (e.code === 'MODULE_NOT_FOUND' && /space[/\\]mcp/.test(e.message)) throw new Error('this Flow has no workspace tools (src/space/mcp.js is missing)');
    throw e;
  }
}

// The flags after Claude's own (--resume or --session-id): Flow's MCP server and the tools it may use without asking,
// the built-in tools it has, its instructions (prompt.md plus which workspace it serves, rewritten at each start so a
// renamed workspace reads right), its name and its effort.
async function terminalArgs(space) {
  const s = check(space);
  const got = await mcpModule().configFor({ ws: s.ws, zone: null });
  const { rest, allowed } = allowedFrom(Array.isArray(got && got.args) ? got.args.map(String) : []);
  if (!rest.includes('--mcp-config')) throw new Error('the workspace tools gave no MCP config');
  const dir = path.join(cfg.userData, 'space', 'prompts');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${s.sessionId}.md`);
  fs.writeFileSync(file, `${fs.readFileSync(PROMPT, 'utf8').trimEnd()}\n\nYou are the agent of the workspace "${s.name}" (id ${s.ws}).\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return [...rest, '--tools', BUILTIN.join(','), '--allowedTools', [...BUILTIN, ...allowed].join(','), '--append-system-prompt-file', file,
    '--name', `${s.name} agent`, '--effort', process.env.FLOW_AGENT_EFFORT || 'medium',
    ...(process.env.FLOW_AGENT_MODEL ? ['--model', process.env.FLOW_AGENT_MODEL] : [])];
}

module.exports = { init, terminalArgs, allowedFrom, check, BUILTIN };
