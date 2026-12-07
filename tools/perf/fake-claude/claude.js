// A fake `claude` for the soak run: speaks the CLI's stream-json on stdin/stdout, never calls the
// Claude API, and streams each turn at a set rate.
//
//   PATH=tools/perf/fake-claude;%PATH%   (claude.cmd is an npm-shaped shim the app follows here)
//   FAKE_CLAUDE_DELTAS  text deltas per turn (default 200)
//   FAKE_CLAUDE_RATE    deltas per second (default 30)
//
// - answers every `control_request` with a success `control_response` (initialize gets the shape the
//   SDK reads: commands, agents, models, account, output styles); `interrupt` ends the turn;
// - on each user message: system/init (first turn only, copied from the recorded sample), then one
//   assistant message as stream_event deltas, the `assistant` message and a `result`, in the order
//   and shapes of cockpit/ui/agent-host/samples/p07-resume.ndjson;
// - appends the user line, then the assistant line, to $CLAUDE_CONFIG_DIR/projects/<cwd key>/<id>.jsonl
//   as the real CLI does. Without CLAUDE_CONFIG_DIR it refuses to start: it must never write ~/.claude.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('0.0.0 (Fake Claude for the soak run)\n');
  process.exit(0);
}
const configDir = process.env.CLAUDE_CONFIG_DIR;
if (!configDir) {
  process.stderr.write('fake claude: CLAUDE_CONFIG_DIR is not set; refusing to write to ~/.claude\n');
  process.exit(1);
}
const flag = (name) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
const sessionId = flag('--resume') ?? flag('--session-id') ?? randomUUID();
const cwd = process.cwd();
const transcript = path.join(configDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`);
const DELTAS = Number(process.env.FAKE_CLAUDE_DELTAS) || 200;
const RATE = Number(process.env.FAKE_CLAUDE_RATE) || 30;
const MODEL = 'claude-opus-5-5';

/** The recorded system/init, when the samples are where this repo keeps them. */
function recordedInit() {
  try {
    const file = path.join(__dirname, '..', '..', '..', 'cockpit', 'ui', 'agent-host', 'samples', 'p07-resume.ndjson');
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const { dir, msg } = JSON.parse(line);
      if (dir === 'out' && msg.type === 'system' && msg.subtype === 'init') return msg;
    }
  } catch { /* fall through */ }
  return { type: 'system', subtype: 'init', tools: [], mcp_servers: [], slash_commands: [], agents: [], skills: [], plugins: [] };
}

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const now = () => new Date().toISOString();
let lastUuid = null;
try {
  const text = fs.readFileSync(transcript, 'utf8').trimEnd();
  lastUuid = JSON.parse(text.slice(text.lastIndexOf('\n') + 1)).uuid ?? null;
} catch { /* a new session */ }
const append = (line) => {
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.appendFileSync(transcript, `${JSON.stringify(line)}\n`);
  lastUuid = line.uuid;
};

/** The text of delta `i`: Markdown with paragraphs, a list, code and a fenced block, as answers have. */
function delta(i) {
  const words = ['the', 'store', 'reads', 'each', 'turn', 'and', 'groups', 'its', 'entries', 'before', 'drawing', 'them'];
  if (i % 50 === 49) return '\n\n```ts\nconst x = groupTurns(entries);\n```\n\n';
  if (i % 25 === 24) return '\n\n- a point about it\n- and **another** one\n\n';
  if (i % 10 === 9) return ` \`step${i}()\`. `;
  return `${words[i % words.length]} ${words[(i * 7) % words.length]} `;
}

let initSent = false;
let current = null; // { stop() } of the turn being streamed
const queue = [];

function usage() {
  return { input_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 20000, output_tokens: DELTAS };
}

async function runTurn(user) {
  const text = typeof user.message?.content === 'string'
    ? user.message.content
    : (user.message?.content ?? []).map((b) => b.text ?? '').join('');
  const userUuid = user.uuid ?? randomUUID();
  if (!initSent) {
    initSent = true;
    send({ ...recordedInit(), cwd, session_id: sessionId, model: MODEL, uuid: randomUUID(), written_at: now() });
  }
  append({ parentUuid: lastUuid, isSidechain: false, userType: 'external', cwd, sessionId, version: '2.1.0', gitBranch: 'main', type: 'user', permissionMode: 'auto', message: { role: 'user', content: text }, uuid: userUuid, timestamp: now() });
  const messageId = `msg_fake_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const ev = (event) => send({ type: 'stream_event', event, session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), api_message_id: messageId });
  const message = { model: MODEL, id: messageId, type: 'message', role: 'assistant', content: [], stop_reason: null, stop_sequence: null, usage: usage() };
  const started = Date.now();
  ev({ type: 'message_start', message });
  ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  let full = '';
  let stopped = false;
  current = { stop: () => { stopped = true; } };
  for (let i = 0; i < DELTAS && !stopped; i++) {
    const piece = delta(i);
    full += piece;
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } });
    await new Promise((r) => setTimeout(r, 1000 / RATE));
  }
  current = null;
  const assistantUuid = randomUUID();
  send({ type: 'assistant', message: { ...message, content: [{ type: 'text', text: full }] }, parent_tool_use_id: null, session_id: sessionId, uuid: assistantUuid, timestamp: now() });
  ev({ type: 'content_block_stop', index: 0 });
  ev({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: usage() });
  ev({ type: 'message_stop' });
  append({ parentUuid: lastUuid, isSidechain: false, userType: 'external', cwd, sessionId, version: '2.1.0', gitBranch: 'main', type: 'assistant', requestId: `req_fake_${assistantUuid.slice(0, 8)}`, message: { ...message, content: [{ type: 'text', text: full }], stop_reason: 'end_turn' }, uuid: assistantUuid, timestamp: now() });
  send({
    type: 'result', subtype: stopped ? 'error_during_execution' : 'success', is_error: stopped, result: full, stop_reason: 'end_turn',
    session_id: sessionId, uuid: randomUUID(), duration_ms: Date.now() - started, duration_api_ms: Date.now() - started,
    num_turns: 1, total_cost_usd: 0, usage: usage(), modelUsage: {}, permission_denials: [], user_message_uuid: userUuid, written_at: now(),
  });
}

let draining = false;
async function drain() {
  if (draining) return;
  draining = true;
  while (queue.length) await runTurn(queue.shift());
  draining = false;
}

const initializeResponse = {
  commands: [], agents: [], output_style: 'default', available_output_styles: ['default'],
  models: [{ value: MODEL, displayName: 'Opus (fake)', description: 'Fake model for the soak run' }],
  account: { email: 'soak@example.invalid', subscriptionType: 'fake' },
};

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_request') {
    const subtype = msg.request?.subtype;
    let response = {};
    if (subtype === 'initialize') response = initializeResponse;
    if (subtype === 'interrupt') { queue.length = 0; current?.stop(); response = { still_queued: [] }; }
    send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
    return;
  }
  if (msg.type === 'user') {
    queue.push(msg);
    void drain();
  }
});
lines.on('close', () => process.exit(0));
