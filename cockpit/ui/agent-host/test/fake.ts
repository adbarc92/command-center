import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));

/** The first `n` SDK messages (direction "out") recorded in a sample. */
export function sampleMessages(file: string, n: number): any[] {
  const text = readFileSync(path.join(here, '..', 'samples', file), 'utf8');
  const out: any[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    const rec = JSON.parse(line);
    if (rec.dir === 'out' && rec.msg && typeof rec.msg.type === 'string' && !rec.msg.__interrupt_return) {
      out.push(rec.msg);
      if (out.length >= n) break;
    }
  }
  return out;
}

export interface FakeCall { params: any; query: FakeQuery }

export class FakeQuery {
  received: any[] = [];
  interruptArgs: any[] = [];
  interruptResult: any = { still_queued: [], cancelled: [] };
  cancelArgs: string[] = [];
  /** A boolean, as the SDK's is. */
  cancelResult: any = true;
  /** One per `setPermissionMode` call; with none left, the mode asked for. */
  modeResults: any[] = [];
  methods: Record<string, (...a: any[]) => Promise<any>> = {};
  private gate!: () => void;
  private gated = new Promise<void>((r) => (this.gate = r));
  constructor(public params: any, private replay: any[]) {
    // Drain the host's input queue so `send` is observable.
    void (async () => {
      for await (const m of params.prompt) this.received.push(m);
    })();
  }
  end() { this.gate(); }
  async *[Symbol.asyncIterator]() {
    for (const m of this.replay) yield m;
    await this.gated;
  }
  async interrupt(opts?: any) { this.interruptArgs.push(opts); return this.interruptResult; }
  async cancelAsyncMessage(uuid: string) { this.cancelArgs.push(uuid); return this.cancelResult; }
  async setPermissionMode(m: string): Promise<any> {
    return this.modeResults.length > 0 ? this.modeResults.shift() : { mode: m };
  }
  async setModel(_m?: string) {}
  async supportedCommands() { return [{ name: 'clear' }]; }
  async supportedModels() { return []; }
  async supportedAgents() { return []; }
  async getContextUsage() { return { totalTokens: 1, maxTokens: 2 }; }
  async mcpServerStatus() { return []; }
  async reconnectMcpServer(_n: string) {}
  async toggleMcpServer(_n: string, _e: boolean) {}
}

export function makeFake(replay: any[] = []) {
  const calls: FakeCall[] = [];
  const queryFn: any = (params: any) => {
    const q = new FakeQuery(params, replay);
    calls.push({ params, query: q });
    return q;
  };
  return { queryFn, calls };
}

export const openCmd = (over: Record<string, unknown> = {}): any => ({
  type: 'open', channelId: 'c1', sessionId: 's1', resume: false, cwd: 'C:/x',
  permissionMode: 'auto', claudePath: 'C:/claude.exe', env: { A: '1' }, ...over,
});
