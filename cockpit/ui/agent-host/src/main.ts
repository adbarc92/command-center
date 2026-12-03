import { execFile } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { Channel } from './channel.js';
import { resolveClaude } from './claude-path.js';
import type { HostCommand, HostEvent } from './protocol.js';

export interface Versions { sdkVersion: string; claudeVersion: string | null }

export interface MainDeps {
  stdin?: Readable;
  stdout?: Writable;
  queryFn?: typeof query;
  versions?: () => Promise<Versions>;
}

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
  const queryFn = deps.queryFn ?? query;
  const versions = deps.versions ?? defaultVersions;

  // Stdout carries only NDJSON: every console method goes to stderr.
  const toErr = (...a: unknown[]) => { process.stderr.write(a.map(String).join(' ') + '\n'); };
  console.log = console.info = console.debug = toErr;

  const emit = (e: HostEvent) => { stdout.write(JSON.stringify(e) + '\n'); };
  const channels = new Map<string, Channel>();
  let went = false;

  const handle = async (cmd: HostCommand): Promise<void> => {
    if (cmd.type === 'go') {
      if (went) return;
      went = true;
      const v = await versions();
      emit({ type: 'ready', sdkVersion: v.sdkVersion, claudeVersion: v.claudeVersion });
      return;
    }
    if (!went) return;
    if (cmd.type === 'open') {
      if (channels.has(cmd.channelId)) { emit({ type: 'error', channelId: cmd.channelId, message: 'channel already open' }); return; }
      const ch = new Channel(cmd, (e) => {
        emit(e);
        if (e.type === 'closed') channels.delete(cmd.channelId);
      }, queryFn);
      channels.set(cmd.channelId, ch);
      ch.start();
      return;
    }
    const ch = channels.get(cmd.channelId);
    if (!ch) { emit({ type: 'error', channelId: cmd.channelId, message: `no such channel for ${cmd.type}` }); return; }
    switch (cmd.type) {
      case 'send': ch.send(cmd.uuid, cmd.text); break;
      case 'interrupt': await ch.interrupt(); break;
      case 'setMode': await ch.setMode(cmd.mode); break;
      case 'setModel': await ch.setModel(cmd.model); break;
      case 'answer': ch.answer(cmd.requestId, cmd.result); break;
      case 'query': await ch.runQuery(cmd.callId, cmd.method, cmd.args ?? []); break;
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
      if (went) emit({ type: 'error', message: 'unparseable command line' });
      return;
    }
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
  await Promise.allSettled([...inflight]);
  await Promise.allSettled([...channels.values()].map((c) => c.close()));
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry === fileURLToPath(import.meta.url)) {
  main().then(() => process.exit(0), (err) => { process.stderr.write(String(err) + '\n'); process.exit(1); });
}
