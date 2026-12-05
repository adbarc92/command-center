import { openSession, scratchFolder, isResult, sleep, type CaseFn } from '../lib.js';
import { addProjectConfig } from '../scratch-config.js';
import { spawn } from 'node:child_process';
import { resolveClaude } from '../../claude-path.js';

function cliInit(claude: string, cwd: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const p = spawn(claude, ['-p', 'Reply with the single word ok.', '--output-format', 'stream-json', '--verbose'], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    let init: any = null;
    p.stdout.on('data', (d) => {
      buf += d;
      for (const line of buf.split('\n')) {
        try {
          const m = JSON.parse(line);
          if (m.type === 'system' && m.subtype === 'init') init = m;
        } catch {}
      }
    });
    p.on('close', () => (init ? resolve(init) : reject(new Error('no init from CLI'))));
    setTimeout(() => p.kill(), 120_000);
  });
}

const names = (xs: any[]) => (xs ?? []).map((x) => (typeof x === 'string' ? x : x.name)).sort();
const diff = (a: string[], b: string[]) => ({ onlyInSdk: a.filter((x) => !b.includes(x)), onlyInCli: b.filter((x) => !a.includes(x)) });

export const run: CaseFn = async ({ rec }) => {
  const cwd = await scratchFolder('p05');
  await addProjectConfig(cwd);
  const claude = await resolveClaude();
  const s = await openSession({ cwd, rec, permissionMode: 'default' });
  s.send('Reply with the single word ok.');
  const sdkInit = (await s.waitFor((m) => m.type === 'system' && m.subtype === 'init')) as any;
  await s.waitFor(isResult, 120_000);
  await sleep(3000);
  const mcpLater = await s.q.mcpServerStatus().catch((e: unknown) => String(e));
  rec.rec('out', { __mcpServerStatus_after_turn: mcpLater });
  s.close();
  await s.pump;
  const cli = await cliInit(claude, cwd);
  const fields = ['tools', 'mcp_servers', 'slash_commands', 'skills', 'plugins', 'agents'];
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const a = names(sdkInit[f]);
    const b = names(cli[f]);
    out[f] = { sdk: a.length, cli: b.length, ...diff(a, b) };
  }
  rec.rec('out', { __cli_init: cli });
  const mcpSdk = sdkInit.mcp_servers;
  const mcpCli = cli.mcp_servers;
  const same = fields.every((f) => (out[f] as any).onlyInSdk.length === 0 && (out[f] as any).onlyInCli.length === 0);
  return {
    answer: `${same ? 'IDENTICAL' : 'DIFFERENCES'} init lists vs CLI; probestub mcp sdk=${JSON.stringify(mcpSdk)} cli=${JSON.stringify(mcpCli)}; probe-skill sdk=${names(sdkInit.skills).includes('probe-skill')} cli=${names(cli.skills).includes('probe-skill')}`,
    details: { diff: out, sdkPlugins: sdkInit.plugins, cliPlugins: cli.plugins, sdkMcp: mcpSdk, sdkMcpAfterTurn: Array.isArray(mcpLater) ? mcpLater.map((x: any) => `${x.name}=${x.status}`) : mcpLater, cliMcp: mcpCli, sdkModel: sdkInit.model, cliModel: cli.model, sdkVer: sdkInit.claude_code_version, cliVer: cli.claude_code_version, sdkPerm: sdkInit.permissionMode, cliPerm: cli.permissionMode },
  };
};
