import { execFile, spawn as nodeSpawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { AcpChannel } from './acp-channel.js';
import type { AgentChannel } from './adapter.js';
import { Channel } from './channel.js';
import { resolveClaude } from './claude-path.js';
import { LocalChannel } from './local-channel.js';
import type { HostCommand, HostEvent } from './protocol.js';
import { usageMain } from './usage.js';

export interface Versions { sdkVersion: string; claudeVersion: string | null }

export interface MainDeps {
  argv?: string[];
  stdin?: Readable;
  stdout?: Writable;
  queryFn?: typeof query;
  spawnFn?: typeof nodeSpawn;
  versions?: () => Promise<Versions>;
  /** How long shutdown waits for hung commands before exiting. */
  shutdownMs?: number;
}

const KNOWN = new Set(['go', 'open', 'send', 'cancel', 'interrupt', 'setMode', 'setModel', 'answer', 'query', 'checkpointed', 'close']);

const SDK_NAME = '@anthropic-ai/claude-agent-sdk';

export function readSdkVersion(): string {
  try {
    let dir = path.dirname(createRequire(import.meta.url).resolve(SDK_NAME));
    for (let i = 0; i < 6; i++, dir = path.dirname(dir)) {
      const p = path.join(dir, 'package.json');
      if (!existsSync(p)) continue;
      const j = JSON.parse(readFileSync(p, 'utf8'));
      if (j.name === SDK_NAME) return String(j.version);
    }
  } catch { /* fall through */ }
  return 'unknown';
}

async function defaultVersions(): Promise<Versions> {
  const sdkVersion = readSdkVersion();
  try {
    const exe = await resolveClaude();
    const claudeVersion = await new Promise<string | null>((resolve) => {
      const isJs = exe.toLowerCase().endsWith('.js');
      execFile(isJs ? process.execPath : exe, isJs ? [exe, '--version'] : ['--version'],
        { windowsHide: true, timeout: 15000 }, (err, out) => resolve(err ? null : String(out).trim() || null));
    });
    return { sdkVersion, claudeVersion };
  } catch {
    return { sdkVersion, claudeVersion: null };
  }
}

export async function main(deps: MainDeps = {}): Promise<void> {
  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  // The daily-copy launcher's smoke check: proves the built helper and its SDK load.
  if (deps.argv?.includes('--version')) { stdout.write(readSdkVersion() + '\n'); return; }
  const queryFn = deps.queryFn ?? query;
  const spawnFn = deps.spawnFn ?? nodeSpawn;
  const versions = deps.versions ?? defaultVersions;
  const shutdownMs = deps.shutdownMs ?? 2000;

  // Stdout carries only NDJSON: every console method goes to stderr.
  const toErr = (...a: unknown[]) => { process.stderr.write(a.map(String).join(' ') + '\n'); };
  console.log = console.info = console.debug = toErr;

  // PLAN USAGE (C7b): one reading of the plan's windows, then out. No channels, no `go`.
  if (deps.argv?.includes('--usage')) { await usageMain(stdin, stdout, queryFn, spawnFn); return; }

  const emit = (e: HostEvent) => { stdout.write(JSON.stringify(e) + '\n'); };
  const channels = new Map<string, AgentChannel>();
  let sawGo = false;

  const handle = async (cmd: HostCommand): Promise<void> => {
    if (cmd.type === 'go') {
      const v = await versions();
      emit({ type: 'ready', sdkVersion: v.sdkVersion, claudeVersion: v.claudeVersion });
      return;
    }
    if (!KNOWN.has(cmd.type)) {
      emit({ type: 'error', channelId: (cmd as any).channelId, message: `unknown command type: ${cmd.type}` });
      return;
    }
    if (cmd.type === 'open') {
      if (channels.has(cmd.channelId)) { emit({ type: 'error', channelId: cmd.channelId, message: 'channel already open' }); return; }
      const onEvent = (e: HostEvent) => {
        emit(e);
        if (e.type === 'closed') channels.delete(cmd.channelId);
      };
      const ch: AgentChannel = cmd.adapter === 'acp'
        ? new AcpChannel(cmd, onEvent, spawnFn)
        : cmd.adapter === 'local-native'
          ? new LocalChannel(cmd, onEvent, spawnFn)
          : new Channel(cmd, onEvent, queryFn, spawnFn);
      channels.set(cmd.channelId, ch);
      ch.start();
      return;
    }
    const ch = channels.get(cmd.channelId);
    if (!ch) {
      // The chat ended while its last checkpoint was being saved. Nothing waits for it.
      if (cmd.type === 'checkpointed') return;
      const message = `no such channel for ${cmd.type}`;
      // A query is answered as one: its caller waits for it, and it may have been asked by the app itself.
      if (cmd.type === 'query') emit({ type: 'queryResult', channelId: cmd.channelId, callId: cmd.callId, ok: false, error: message });
      else emit({ type: 'error', channelId: cmd.channelId, message });
      return;
    }
    switch (cmd.type) {
      case 'send': ch.send(cmd.uuid, cmd.text, cmd.delivery); break;
      case 'cancel': await ch.cancel(cmd.uuid); break;
      case 'interrupt': await ch.interrupt(); break;
      case 'setMode': await ch.setMode(cmd.mode); break;
      case 'setModel': await ch.setModel(cmd.model); break;
      case 'answer': ch.answer(cmd.requestId, cmd.result); break;
      case 'query': await ch.runQuery(cmd.callId, cmd.method, cmd.args ?? []); break;
      case 'checkpointed': ch.checkpointed(); break;
      case 'close': await ch.close(); break;
    }
  };

  // Commands run in arrival order, but one slow handler (interrupt, query) must not block the next line.
  const rl = createInterface({ input: stdin });
  const inflight = new Set<Promise<void>>();
  let goChain: Promise<void> = Promise.resolve();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let cmd: HostCommand;
    try { cmd = JSON.parse(line); } catch {
      if (sawGo) emit({ type: 'error', message: 'unparseable command line' });
      return;
    }
    if (!cmd || typeof cmd !== 'object' || typeof (cmd as any).type !== 'string') {
      if (sawGo) emit({ type: 'error', message: 'invalid command' });
      return;
    }
    // Decided here, synchronously, so one chunk holding open then go cannot let `open` through.
    if (cmd.type === 'go') {
      if (sawGo) return;
      sawGo = true;
    } else if (!sawGo) return;
    const run = async () => {
      try { await handle(cmd); } catch (err) {
        emit({ type: 'error', channelId: (cmd as any).channelId, message: err instanceof Error ? err.message : String(err) });
      }
    };
    // `go` must finish (it logs versions) before later commands are looked at.
    const p = cmd.type === 'go' ? (goChain = run()) : goChain.then(run);
    inflight.add(p);
    void p.finally(() => inflight.delete(p));
  });

  await new Promise<void>((resolve) => rl.once('close', resolve));
  await Promise.allSettled([...channels.values()].map((c) => c.close()));
  await Promise.race([Promise.allSettled([...inflight]), new Promise((r) => setTimeout(r, shutdownMs))]);
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry === fileURLToPath(import.meta.url)) {
  main({ argv: process.argv.slice(2) }).then(() => process.exit(0), (err) => { process.stderr.write(String(err) + '\n'); process.exit(1); });
}
