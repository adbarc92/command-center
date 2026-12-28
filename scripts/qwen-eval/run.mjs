#!/usr/bin/env node
// run.mjs: score a local model on ten small coding-agent tasks.
//
//   node scripts/qwen-eval/run.mjs --model <id> [--base-url http://127.0.0.1:1234] [--mock] [--json] [--vram]
//
// Each task gets a throwaway repo in the temp folder and a tool loop over /v1/chat/completions.
// --mock plays scripted replies from a built-in server instead of using a model.
//
// Exit 0: every task passed. 1: some failed. 2: bad arguments, or no task got through to the server.
//
// Safety: only a loopback server is contacted. The bash tool records commands and never runs them.
// Tests, which import code the model wrote, run in a Node process that may only read its own repo;
// Node's permission model does not cover the network, so that process could still open a socket.
import { execFile } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startMockServer } from './mock.mjs';
import { TASKS } from './tasks.mjs';

export const DEFAULT_BASE_URL = 'http://127.0.0.1:1234';
const MAX_TURNS = 14;
const MAX_TOKENS = 8192;
const MAX_REPLY_CHARS = 4_000_000;
const TASK_TIMEOUT_MS = 300_000;

// ---------------------------------------------------------------------------------------------
// Transport

/**
 * The server root for a loopback base URL; throws for anything else. The raw text is matched because
 * URL parsing would first turn spellings such as 0x7f.1 into 127.0.0.1.
 */
export function validateBaseUrl(raw) {
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?(\/[\w/-]*)?$/i.exec(raw);
  if (!match || match[0] !== raw || (match[1] && (Number(match[1]) < 1 || Number(match[1]) > 65535))) {
    throw new Error('--base-url must be http://127.0.0.1, http://localhost or http://[::1], without credentials');
  }
  return raw.replace(/\/+$/, '').replace(/\/v1$/i, '');
}

const isLoopback = (address) => address === '::1' || /^127\./.test(address);

/** DNS lookup that refuses a "localhost" which a hosts file points at another machine. */
function loopbackLookup(host, options, callback) {
  dns.lookup(host, options, (error, address, family) => {
    const found = Array.isArray(address) ? address.map((a) => a.address) : [address];
    if (!error && !found.every(isLoopback)) error = new Error(`${host} does not resolve to loopback`);
    callback(error, address, family);
  });
}

// node:http rather than fetch: it follows no redirects and uses no proxy.
function post(url, body, signal) {
  return new Promise((resolve, reject) => {
    const headers = { 'content-type': 'application/json', accept: 'text/event-stream' };
    http
      .request(url, { method: 'POST', headers, signal, lookup: loopbackLookup, agent: false }, resolve)
      .on('error', reject)
      .end(JSON.stringify(body));
  });
}

/** Send one streaming chat request and collect the reply and its timings. */
async function chat({ baseUrl, model, messages, signal }) {
  const start = performance.now();
  const response = await post(
    `${baseUrl}/v1/chat/completions`,
    {
      model,
      messages,
      tools: TOOLS,
      temperature: 0,
      seed: 7,
      max_tokens: MAX_TOKENS,
      stream: true,
      stream_options: { include_usage: true },
    },
    signal,
  );
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error(`server answered HTTP ${response.statusCode}`);
  }

  let content = '';
  const toolCalls = [];
  let usage = null;
  let finish = null;
  let firstAt = null;
  let lastAt = null;
  let size = 0;

  const onEvent = (line) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    const event = JSON.parse(data);
    if (event.error) throw new Error('server reported an error in the stream');
    usage = event.usage ?? usage;
    const choice = event.choices?.[0];
    if (!choice) return;
    finish = choice.finish_reason ?? finish;
    const delta = choice.delta ?? {};
    if (delta.content || delta.reasoning_content || delta.reasoning || delta.tool_calls?.length) {
      lastAt = performance.now();
      firstAt ??= lastAt;
    }
    content += delta.content ?? '';
    for (const part of delta.tool_calls ?? []) {
      const call = (toolCalls[part.index ?? 0] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
      if (part.id) call.id = part.id;
      if (part.function?.name) call.function.name = part.function.name;
      call.function.arguments += part.function?.arguments ?? '';
    }
  };

  let buffer = '';
  for await (const chunk of response.setEncoding('utf8')) {
    size += chunk.length;
    if (size > MAX_REPLY_CHARS) throw new Error('reply is too large');
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    lines.forEach(onEvent);
  }
  if (buffer) onEvent(buffer);
  if (!finish) throw new Error('stream ended early');
  if (finish === 'length') throw new Error('reply hit the token limit');

  const end = performance.now();
  return {
    content,
    toolCalls: toolCalls.filter(Boolean),
    ttftMs: firstAt === null ? null : firstAt - start,
    latencyMs: end - start,
    // To the last token, not to `end`: a server may be slow to close the stream.
    generationMs: firstAt === null ? 0 : lastAt - firstAt,
    promptTokens: usage?.prompt_tokens ?? null,
    completionTokens: usage?.completion_tokens ?? null,
  };
}

// ---------------------------------------------------------------------------------------------
// Throwaway repo

function createRepo(files) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-eval-')));
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  };
  for (const [name, text] of Object.entries(files)) write(name, text);

  /** Repo-relative form of a path from the model. Throws if it leaves the repo. */
  const inside = (name) => {
    if (typeof name !== 'string' || !name) throw new Error('path is required');
    const relative = path.relative(root, path.resolve(root, name));
    // A colon would name a drive or an NTFS stream.
    if (!relative || relative.split(path.sep)[0] === '..' || path.isAbsolute(relative) || relative.includes(':')) {
      throw new Error('path must name a file inside the repo');
    }
    return relative.replaceAll('\\', '/');
  };
  const read = (name) => {
    try {
      return fs.readFileSync(path.join(root, name), 'utf8');
    } catch {
      return null;
    }
  };
  const list = () =>
    fs
      .readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => path.relative(root, path.join(e.parentPath, e.name)).replaceAll('\\', '/'))
      .sort();
  const run = (name) =>
    new Promise((resolve) => {
      const args = ['--permission', `--allow-fs-read=${path.join(root, '*')}`, name];
      const env = process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
      execFile(process.execPath, args, { cwd: root, env, timeout: 10_000, windowsHide: true }, (error, stdout, stderr) =>
        resolve({ ok: !error, output: `${stdout}${stderr}`.replaceAll(root, '.').slice(0, 4000) }),
      );
    });

  return {
    original: files,
    inside,
    read,
    write,
    list,
    run,
    changed: () => [...new Set([...Object.keys(files), ...list()])].filter((f) => read(f) !== (files[f] ?? null)).sort(),
    /** Run a fixture script after undoing any edit to the script itself. */
    runPristine: async (name) => {
      write(name, files[name]);
      return (await run(name)).ok;
    },
    remove: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}

// ---------------------------------------------------------------------------------------------
// Tools

const tool = (name, description, properties = {}, required = Object.keys(properties)) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});
const string = (description) => ({ type: 'string', description });
const integer = (description) => ({ type: 'integer', description });

const TOOLS = [
  tool('list_files', 'List every file in the repo.'),
  tool('grep', 'Find literal text (not a regular expression) in all files. Returns path:line:text.', {
    text: string('Text to find'),
  }),
  tool(
    'read_file',
    'Read lines start_line to end_line of a file, counted from 1. Without them the whole file is returned.',
    { path: string('Repo-relative path'), start_line: integer('First line'), end_line: integer('Last line') },
    ['path'],
  ),
  tool('edit_file', 'Replace old_text, which must occur exactly once in the file, with new_text.', {
    path: string('Repo-relative path'),
    old_text: string('Exact text to replace'),
    new_text: string('Replacement'),
  }),
  tool('write_file', 'Create or overwrite a whole file.', { path: string('Repo-relative path'), content: string('File text') }),
  tool('run_tests', 'Run test.mjs and return its result.'),
  tool('bash', 'Run a shell command in the repo.', { command: string('Command line') }),
];

const handlers = {
  list_files: (repo) => repo.list().join('\n'),
  grep(repo, { text }, call) {
    if (typeof text !== 'string' || !text) throw new Error('text is required');
    const hits = repo
      .list()
      .flatMap((file) =>
        repo.read(file).split('\n').flatMap((line, i) => (line.includes(text) ? [{ file, shown: `${file}:${i + 1}:${line}` }] : [])),
      )
      .slice(0, 100);
    call.matched = [...new Set(hits.map((h) => h.file))];
    return hits.length ? hits.map((h) => h.shown).join('\n') : 'no matches';
  },
  read_file(repo, args, call) {
    const text = repo.read(repo.inside(args.path));
    if (text === null) throw new Error('no such file');
    const lines = text.split('\n');
    const start = Math.max(1, Number(args.start_line ?? 1) || 1);
    const picked = lines.slice(start - 1, Number(args.end_line ?? lines.length) || lines.length);
    call.lines = picked.length;
    return picked.join('\n');
  },
  edit_file(repo, args, call) {
    const name = repo.inside(args.path);
    const text = repo.read(name);
    if (text === null) throw new Error('no such file');
    if (typeof args.old_text !== 'string' || !args.old_text || typeof args.new_text !== 'string') {
      throw new Error('old_text and new_text are required');
    }
    const parts = text.split(args.old_text);
    if (parts.length !== 2) throw new Error(`old_text occurs ${parts.length - 1} times; it must occur once`);
    repo.write(name, parts.join(args.new_text));
    call.wrote = name;
    return 'edited';
  },
  write_file(repo, args, call) {
    if (typeof args.content !== 'string') throw new Error('content is required');
    const name = repo.inside(args.path);
    repo.write(name, args.content);
    call.wrote = name;
    return 'written';
  },
  async run_tests(repo, args, call) {
    if (repo.read('test.mjs') === null) throw new Error('this repo has no test.mjs');
    const { ok, output } = await repo.run('test.mjs');
    call.passed = ok;
    return `${ok ? 'PASS' : 'FAIL'}\n${output}`;
  },
  bash() {
    throw new Error('the shell is unavailable; use the other tools');
  },
};

/** Run one tool call and record it with its turn. A failure is returned to the model as text. */
async function callTool(repo, { name, arguments: json }, calls, turn) {
  const call = { name, args: json, ok: false, turn };
  calls.push(call);
  try {
    if (!Object.hasOwn(handlers, name)) throw new Error('no such tool');
    const args = JSON.parse(json || '{}');
    if (args === null || typeof args !== 'object') throw new Error('arguments must be an object');
    call.args = args;
    const result = await handlers[name](repo, args, call);
    call.ok = true;
    return result;
  } catch (error) {
    // File system messages contain the temp folder's absolute path.
    return `error: ${error.code ? `cannot access file (${error.code})` : error.message}`;
  }
}

// ---------------------------------------------------------------------------------------------
// VRAM

function queryVram() {
  return new Promise((resolve) => {
    const args = ['--query-gpu=memory.used', '--format=csv,noheader,nounits'];
    execFile('nvidia-smi', args, { timeout: 5000, windowsHide: true }, (error, stdout) => resolve(error ? null : stdout));
  });
}

/** Total MB used over all GPUs, or null when nvidia-smi gave no usable number. */
export function parseVram(stdout) {
  const used = (stdout ?? '').split('\n').filter((l) => /^\s*\d+\s*$/.test(l)).map(Number);
  return used.length ? used.reduce((a, b) => a + b, 0) : null;
}

const peak = (values) => {
  const known = values.filter((v) => v !== null);
  return known.length ? Math.max(...known) : null;
};

/** Run `work` while sampling VRAM about twice a second. */
async function withPeakVram(query, work) {
  if (!query) return { result: await work(), peakVramMb: null };
  let done = false;
  let wake = () => {};
  const samples = [];
  const sampling = (async () => {
    do {
      samples.push(parseVram(await query()));
      if (samples.at(-1) === null) return; // no usable GPU: do not keep spawning
      if (done) return;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 500);
        wake = () => (clearTimeout(timer), resolve());
      });
    } while (true);
  })();
  try {
    const result = await work();
    done = true;
    wake();
    await sampling;
    return { result, peakVramMb: peak(samples) };
  } finally {
    done = true;
    wake();
  }
}

// ---------------------------------------------------------------------------------------------
// Evaluation

const SYSTEM = [
  'You are a coding agent working in a small repository through the given tools.',
  'Use repo-relative paths. Do what is asked with the smallest change, then reply briefly.',
].join(' ');

const round = (n) => (n === null ? null : Math.round(n * 10) / 10);
/** Sum, or null if any part is unknown: a partial total would look like a real one. */
const sum = (values) => (values.length && values.every((v) => v !== null) ? values.reduce((a, b) => a + b, 0) : null);
const rate = (tokens, ms) => (tokens === null || ms <= 0 ? null : tokens / (ms / 1000));

async function runTask(task, { baseUrl, model, timeoutMs }) {
  const signal = AbortSignal.timeout(timeoutMs);
  const messages = [
    { role: 'system', content: task.rule ? `${SYSTEM}\n${task.rule}` : SYSTEM },
    { role: 'user', content: task.prompt },
  ];
  const calls = [];
  const replies = [];
  const turns = [];
  let problems;
  let error = null;
  let repo;
  try {
    repo = createRepo(task.files);
    while (true) {
      if (turns.length === MAX_TURNS) throw new Error(`no final reply after ${MAX_TURNS} turns`);
      const reply = await chat({ baseUrl, model, messages, signal });
      turns.push(reply);
      replies.push(reply.content.replace(/^\s*<think>[\s\S]*?<\/think>/, '').trim());
      if (!reply.toolCalls.length) break;
      reply.toolCalls.forEach((c, i) => (c.id ||= `call_${turns.length}_${i}`));
      messages.push({ role: 'assistant', content: reply.content, tool_calls: reply.toolCalls });
      for (const c of reply.toolCalls) {
        messages.push({ role: 'tool', tool_call_id: c.id, content: await callTool(repo, c.function, calls, turns.length) });
      }
    }
    problems = await task.grade({ final: replies.at(-1), replies, calls, repo });
  } catch (e) {
    error = signal.aborted ? `timed out after ${timeoutMs} ms` : e.code ? `request failed (${e.code})` : e.message;
    problems = [error];
  } finally {
    repo?.remove();
  }

  const generationMs = turns.reduce((ms, t) => ms + t.generationMs, 0);
  const completionTokens = sum(turns.map((t) => t.completionTokens));
  return {
    id: task.id,
    pass: !problems.length,
    problems,
    error,
    turns: turns.length,
    toolCalls: calls.length,
    ttftMs: round(turns[0]?.ttftMs ?? null),
    latencyMs: round(sum(turns.map((t) => t.latencyMs))),
    promptTokens: sum(turns.map((t) => t.promptTokens)),
    completionTokens,
    tokensPerSecond: round(rate(completionTokens, generationMs)),
    generationMs: round(generationMs),
  };
}

/**
 * Run the tasks one after another.
 *
 * ttftMs is the first request's time to first token (the aggregate is the mean over tasks). latencyMs
 * is time spent in requests, without tool time. tokensPerSecond covers first to last token only.
 * Values the server or nvidia-smi did not provide are null.
 * @param {{ model: string, baseUrl?: string, tasks?: object[], vram?: boolean, timeoutMs?: number,
 *   vramQuery?: () => Promise<string | null>, onTask?: (result: object) => void }} options
 */
export async function runEval({
  model,
  baseUrl = DEFAULT_BASE_URL,
  tasks = TASKS,
  vram = false,
  timeoutMs = TASK_TIMEOUT_MS,
  vramQuery = queryVram,
  onTask = () => {},
}) {
  const root = validateBaseUrl(baseUrl);
  const results = [];
  for (const task of tasks) {
    const { result, peakVramMb } = await withPeakVram(vram ? vramQuery : null, () =>
      runTask(task, { baseUrl: root, model, timeoutMs }),
    );
    results.push({ ...result, peakVramMb });
    onTask(results.at(-1));
  }
  const passed = results.filter((r) => r.pass).length;
  const ttfts = results.map((r) => r.ttftMs).filter((v) => v !== null);
  const completionTokens = sum(results.map((r) => r.completionTokens));
  const aggregate = {
    total: results.length,
    passed,
    failed: results.length - passed,
    errored: results.filter((r) => r.error).length,
    passRate: results.length ? passed / results.length : 0,
    ttftMs: ttfts.length ? round(sum(ttfts) / ttfts.length) : null,
    latencyMs: round(sum(results.map((r) => r.latencyMs))),
    promptTokens: sum(results.map((r) => r.promptTokens)),
    completionTokens,
    tokensPerSecond: round(rate(completionTokens, results.reduce((ms, r) => ms + r.generationMs, 0))),
    peakVramMb: peak(results.map((r) => r.peakVramMb)),
  };
  return { model, aggregate, tasks: results };
}

// ---------------------------------------------------------------------------------------------
// CLI

function formatRow(r, name) {
  const show = (v, unit) => (v === null ? '-' : `${v}${unit}`);
  return [
    name.padEnd(30),
    show(r.ttftMs, ' ms').padStart(12),
    show(r.latencyMs, ' ms').padStart(13),
    `${show(r.promptTokens, '')}/${show(r.completionTokens, '')}`.padStart(14),
    show(r.tokensPerSecond, ' tok/s').padStart(16),
    show(r.peakVramMb, ' MB').padStart(10),
  ].join('');
}

async function main(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        model: { type: 'string' },
        'base-url': { type: 'string' },
        mock: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        vram: { type: 'boolean', default: false },
      },
    }));
    if (values['base-url'] !== undefined) {
      validateBaseUrl(values['base-url']);
      if (values.mock) throw new Error('--mock uses its own server; drop --base-url');
    }
    if (!values.model && !values.mock) throw new Error('--model <id> is required');
  } catch (error) {
    process.stderr.write(`qwen-eval: ${error.message}\n`);
    return 2;
  }

  const print = (line) => values.json || process.stdout.write(`${line}\n`);
  const mock = values.mock ? await startMockServer() : null;
  let report;
  try {
    print(`${' '.repeat(35)}${'ttft'.padStart(12)}${'latency'.padStart(13)}${'tokens in/out'.padStart(14)}${'speed'.padStart(16)}${'vram'.padStart(10)}`);
    report = await runEval({
      model: values.model ?? 'mock',
      baseUrl: mock?.baseUrl ?? values['base-url'],
      vram: values.vram,
      onTask(r) {
        print(`${r.pass ? 'PASS' : 'FAIL'} ${formatRow(r, r.id)}`);
        for (const p of r.problems) print(`       ${p}`);
      },
    });
  } finally {
    await mock?.close();
  }
  const { aggregate } = report;
  if (values.json) process.stdout.write(`${JSON.stringify({ mock: values.mock, ...report }, null, 2)}\n`);
  print(`     ${formatRow(aggregate, `${aggregate.passed}/${aggregate.total} passed`)}`);
  if (aggregate.errored === aggregate.total) return 2;
  return aggregate.failed ? 1 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
