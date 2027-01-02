#!/usr/bin/env node
// Memguard Widget Feed publisher (`vantage.widget.v1`).
// Runs `memguard status --json` read-only with a scrubbed environment and emits a
// zero-secret `vantage.widget.v1` JSON card for Vantage's Daily Brief
// (`state/vantage-feeds/memguard.json`).
// Usage:
//   node tools/memguard-widget-feed.mjs --out <file.json> [--memguard-bin <path>]
//     [--top <n>] [--vram-warn-mib <n>] [--ram-warn-pct <n>] [--stale-after-sec <n>] [--print]

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const WIDGET_SCHEMA = 'vantage.widget.v1';
const DEFAULT_STALE_AFTER_SEC = 900;
const DEFAULT_TOP = 8;
const DEFAULT_VRAM_WARN_MIB = 1500;
const DEFAULT_RAM_WARN_PCT = 85;
const EXEC_TIMEOUT_MS = 25_000;
const MAX_STDOUT_BYTES = 512 * 1024;
const MAX_EXISTING_FEED_BYTES = 128 * 1024;

const KNOWN_PROCESS_NAMES = new Map([
  ['antigravity.exe', 'Antigravity.exe'],
  ['appflowy.exe', 'AppFlowy.exe'],
  ['brave.exe', 'brave.exe'],
  ['bun.exe', 'bun.exe'],
  ['cargo.exe', 'cargo.exe'],
  ['chatgpt.exe', 'ChatGPT.exe'],
  ['chrome.exe', 'chrome.exe'],
  ['code.exe', 'Code.exe'],
  ['command-center.exe', 'command-center.exe'],
  ['deno.exe', 'deno.exe'],
  ['discord.exe', 'Discord.exe'],
  ['docker.exe', 'docker.exe'],
  ['dotnet.exe', 'dotnet.exe'],
  ['dwm.exe', 'dwm.exe'],
  ['explorer.exe', 'explorer.exe'],
  ['firefox.exe', 'firefox.exe'],
  ['git.exe', 'git.exe'],
  ['go.exe', 'go.exe'],
  ['java.exe', 'java.exe'],
  ['javaw.exe', 'javaw.exe'],
  ['koboldcpp.exe', 'koboldcpp.exe'],
  ['llama-server.exe', 'llama-server.exe'],
  ['llamadeck.exe', 'LlamaDeck.exe'],
  ['lm studio.exe', 'LM Studio.exe'],
  ['memguard.exe', 'memguard.exe'],
  ['moly.exe', 'Moly.exe'],
  ['ms-teams.exe', 'ms-teams.exe'],
  ['msedge.exe', 'msedge.exe'],
  ['msmpeng.exe', 'MsMpEng.exe'],
  ['node.exe', 'node.exe'],
  ['notion.exe', 'Notion.exe'],
  ['nvidia overlay.exe', 'NVIDIA Overlay.exe'],
  ['obsidian.exe', 'Obsidian.exe'],
  ['ollama.exe', 'ollama.exe'],
  ['postgres.exe', 'postgres.exe'],
  ['protonvpn.client.exe', 'ProtonVPN.Client.exe'],
  ['pwsh.exe', 'pwsh.exe'],
  ['python.exe', 'python.exe'],
  ['rust-analyzer.exe', 'rust-analyzer.exe'],
  ['rustc.exe', 'rustc.exe'],
  ['scoria.exe', 'scoria.exe'],
  ['slack.exe', 'slack.exe'],
  ['spotify.exe', 'Spotify.exe'],
  ['svchost.exe', 'svchost.exe'],
  ['teams.exe', 'Teams.exe'],
  ['undercurrent.exe', 'Undercurrent.exe'],
  ['vantage.exe', 'vantage.exe'],
  ['vmmem', 'vmmem'],
  ['vmmemwsl', 'vmmemWSL'],
  ['windowsterminal.exe', 'WindowsTerminal.exe'],
  ['wt.exe', 'wt.exe'],
  ['zed.exe', 'Zed.exe'],
]);

const KNOWN_FINDING_KINDS = new Map([
  ['git_fsmonitor', { label: 'Git fsmonitor leak', tag: 'leak' }],
  ['duplicate_mcp', { label: 'Duplicate or orphaned MCP server', tag: 'leak' }],
  ['headless_browser', { label: 'Headless browser leak', tag: 'leak' }],
  ['headed_agent_browser', { label: 'Headed agent browser', tag: 'info' }],
  ['vpn_gui_vram', { label: 'VPN GUI VRAM bloat', tag: 'vram' }],
]);

const ALLOWED_CHILD_ENV_LOWER = new Set([
  'path',
  'systemroot',
  'systemdrive',
  'windir',
  'comspec',
  'programfiles',
  'programdata',
  'temp',
  'tmp',
  'home',
  'userprofile',
]);

export function assertSafeLocalPath(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RangeError(`${label} must be a non-empty local path`);
  }
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new RangeError(`${label} must not contain control characters`);
  }
  if (/^\s*(?:[\\/]{2}|\\\\\?\\|\\\\\.\\)/.test(value)) {
    throw new RangeError(`${label} must not be a UNC or device path`);
  }
  if (/[*?<>|"]/.test(value)) {
    throw new RangeError(`${label} contains disallowed path characters`);
  }
  const full = resolve(value);
  if (!isAbsolute(full) || /^\s*[\\/]{2}/.test(full)) {
    throw new RangeError(`${label} resolved to a non-local path`);
  }
  return full;
}

/** Verify no existing component along `targetPath` (from volume root to target) is a symlink. */
export function assertNoSymlinkAncestors(targetPath, label) {
  const full = assertSafeLocalPath(targetPath, label);
  const { root } = parse(full);
  const rel = full.slice(root.length);
  const parts = rel.split(sep).filter(Boolean);
  let cur = root;
  let leafStat = null;
  for (let i = 0; i < parts.length; i += 1) {
    cur = join(cur, parts[i]);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return null;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`${label} traverses a symlink at ${cur}`);
    }
    if (i === parts.length - 1) {
      leafStat = st;
    }
  }
  return leafStat;
}

function scrubbedEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([k]) => ALLOWED_CHILD_ENV_LOWER.has(k.toLowerCase()))
  );
}

function finiteNonNeg(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function safeProcessName(raw) {
  if (typeof raw !== 'string') return 'other-process';
  const normalized = raw.trim().toLowerCase();
  return KNOWN_PROCESS_NAMES.get(normalized) ?? 'other-process';
}

function formatGiB(mib) {
  return `${(mib / 1024).toFixed(1)} GiB`;
}

/** Run `memguard status --json --top <N>` read-only with a scrubbed environment. */
export function runMemguardStatus({ memguardBin, top = DEFAULT_TOP }) {
  if (!Number.isSafeInteger(top) || top < 1 || top > 64) {
    throw new RangeError('top must be an integer between 1 and 64');
  }
  const safeBin = assertSafeLocalPath(memguardBin, 'memguardBin');
  const binStat = assertNoSymlinkAncestors(safeBin, 'memguardBin');
  if (!binStat || !binStat.isFile()) {
    return {
      executed: false,
      exitCode: null,
      errorCode: 'binary_not_found',
      report: null,
    };
  }

  try {
    const stdout = execFileSync(safeBin, ['status', '--json', '--top', String(top)], {
      encoding: 'utf8',
      timeout: EXEC_TIMEOUT_MS,
      maxBuffer: MAX_STDOUT_BYTES,
      env: scrubbedEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const parsed = JSON.parse(stdout);
    if (!parsed || typeof parsed !== 'object' || !parsed.memory || typeof parsed.memory !== 'object') {
      return {
        executed: false,
        exitCode: 0,
        errorCode: 'invalid_json',
        report: null,
      };
    }
    return {
      executed: true,
      exitCode: 0,
      errorCode: null,
      report: parsed,
    };
  } catch (err) {
    if (err && err.code === 'ETIMEDOUT') {
      return {
        executed: false,
        exitCode: null,
        errorCode: 'status_timeout',
        report: null,
      };
    }
    return {
      executed: false,
      exitCode: typeof err?.status === 'number' ? err.status : 1,
      errorCode: 'status_failed',
      report: null,
    };
  }
}

const ERROR_CODE_SUMMARY = {
  binary_not_found: 'memguard executable not found',
  status_timeout: 'memguard status timed out',
  invalid_json: 'memguard status returned invalid JSON',
  status_failed: 'memguard status could not run',
};

/** Build a schema-valid, strictly zero-secret `vantage.widget.v1` card from allowlisted memguard status fields. */
export function buildMemguardWidgetCard({
  statusResult,
  vramWarnMib = DEFAULT_VRAM_WARN_MIB,
  ramWarnPct = DEFAULT_RAM_WARN_PCT,
  nowMs = Date.now(),
  staleAfterSec = DEFAULT_STALE_AFTER_SEC,
}) {
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) {
    throw new RangeError('nowMs must be a positive epoch millisecond integer');
  }
  if (!Number.isSafeInteger(staleAfterSec) || staleAfterSec < 60 || staleAfterSec > 7 * 86_400) {
    throw new RangeError('staleAfterSec must be between 60 and 604800');
  }
  if (!Number.isFinite(vramWarnMib) || vramWarnMib < 0) {
    throw new RangeError('vramWarnMib must be a non-negative number');
  }
  if (!Number.isFinite(ramWarnPct) || ramWarnPct <= 0 || ramWarnPct > 100) {
    throw new RangeError('ramWarnPct must be between 1 and 100');
  }

  const report = statusResult?.report;
  const mem = report?.memory;
  const totalMib = finiteNonNeg(mem?.total_mib);
  const usedMib = finiteNonNeg(mem?.used_mib);
  const availMib = finiteNonNeg(mem?.available_mib);
  const usedPct = finiteNonNeg(mem?.used_pct);

  if (
    !statusResult?.executed ||
    !report ||
    totalMib === null ||
    usedMib === null ||
    availMib === null ||
    usedPct === null
  ) {
    const summary = ERROR_CODE_SUMMARY[statusResult?.errorCode] ?? ERROR_CODE_SUMMARY.status_failed;
    return {
      schema: WIDGET_SCHEMA,
      id: 'memguard',
      source: 'memguard',
      title: 'Memory & VRAM',
      generatedAtMs: nowMs,
      staleAfterSec,
      status: 'error',
      summary,
      primary: {
        label: 'Memguard',
        title: 'Memory telemetry unavailable',
        detail: 'Verify local memguard.exe binary path.',
      },
      metrics: [{ label: 'Status', value: 'ERROR' }],
      items: [],
    };
  }

  // Adapter totals from nvidia-smi are ground truth; never sum WDDM per-process counters.
  const gpus = Array.isArray(report.gpus) ? report.gpus.filter((g) => g && typeof g === 'object') : [];
  let vramUsedMib = 0;
  let vramFreeMib = 0;
  let vramTotalMib = 0;
  let hasVramTotals = false;
  for (const g of gpus) {
    const u = finiteNonNeg(g.vram_used_mib);
    const f = finiteNonNeg(g.vram_free_mib);
    const t = finiteNonNeg(g.vram_total_mib);
    if (u !== null && f !== null && t !== null) {
      vramUsedMib += u;
      vramFreeMib += f;
      vramTotalMib += t;
      hasVramTotals = true;
    }
  }

  const rawFindings = Array.isArray(report.findings)
    ? report.findings.filter((f) => f && typeof f === 'object')
    : [];
  const findings = rawFindings.map((f) => {
    const meta = KNOWN_FINDING_KINDS.get(f.kind) ?? { label: 'Memory finding', tag: 'warn' };
    const pidCount = Array.isArray(f.pids) ? f.pids.length : 0;
    const privateMib = finiteNonNeg(f.private_mib) ?? 0;
    const vramMib = finiteNonNeg(f.vram_mib) ?? 0;
    return { meta, pidCount, privateMib, vramMib };
  });

  const leakFindings = findings.filter((f) => f.meta.tag === 'leak');
  const warnFindings = findings.filter((f) => f.meta.tag !== 'info');
  const vramLow = hasVramTotals && vramFreeMib < vramWarnMib;
  const ramHigh = usedPct >= ramWarnPct;
  const status = vramLow || ramHigh || warnFindings.length > 0 ? 'warn' : 'ok';

  const summaryParts = [
    `RAM ${usedPct.toFixed(1)}% (${formatGiB(availMib)} free)`,
    hasVramTotals ? `VRAM ${Math.round(vramFreeMib)} MiB free` : 'VRAM n/a',
    leakFindings.length > 0
      ? `${leakFindings.length} leak finding${leakFindings.length === 1 ? '' : 's'}`
      : warnFindings.length > 0
        ? `${warnFindings.length} memory warning${warnFindings.length === 1 ? '' : 's'}`
        : '0 leaks',
  ];

  const metrics = [
    { label: 'RAM Used', value: `${usedPct.toFixed(1)}%` },
    { label: 'RAM Free', value: formatGiB(availMib) },
    { label: 'VRAM Free', value: hasVramTotals ? `${Math.round(vramFreeMib)} MiB` : 'n/a' },
    { label: 'VRAM Used', value: hasVramTotals ? `${Math.round(vramUsedMib)} / ${Math.round(vramTotalMib)} MiB` : 'n/a' },
    { label: 'Leaks', value: String(leakFindings.length) },
  ];
  const procCount = finiteNonNeg(report.process_count);
  if (procCount !== null) {
    metrics.push({ label: 'Processes', value: String(Math.round(procCount)) });
  }

  const items = [];
  for (const f of findings.slice(0, 6)) {
    items.push({
      title: `${f.meta.label} (${f.pidCount} proc${f.pidCount === 1 ? '' : 's'})`,
      tag: f.meta.tag,
      detail: `Private ${f.privateMib.toFixed(1)} MiB · WDDM VRAM* ${f.vramMib.toFixed(1)} MiB`,
    });
  }

  const groups = Array.isArray(report.groups)
    ? report.groups.filter((g) => g && typeof g === 'object')
    : [];
  for (const g of groups.slice(0, Math.max(0, 5 - items.length))) {
    const ws = finiteNonNeg(g.working_set_mib) ?? 0;
    const priv = finiteNonNeg(g.private_mib) ?? 0;
    const count = finiteNonNeg(g.count) ?? 1;
    items.push({
      title: `${safeProcessName(g.name)} (${Math.round(count)})`,
      tag: 'top',
      detail: `Working set ${ws.toFixed(1)} MiB · Private ${priv.toFixed(1)} MiB`,
    });
  }

  let primaryLabel = 'Memory Healthy';
  let primaryTitle = `${formatGiB(availMib)} RAM free`;
  if (hasVramTotals) {
    primaryTitle += ` · ${Math.round(vramFreeMib)} MiB VRAM free`;
  }
  if (vramLow) {
    primaryLabel = 'Low VRAM';
    primaryTitle = `Free VRAM ${Math.round(vramFreeMib)} MiB (< ${Math.round(vramWarnMib)} MiB threshold)`;
  } else if (ramHigh) {
    primaryLabel = 'High RAM';
    primaryTitle = `RAM ${usedPct.toFixed(1)}% used (${formatGiB(availMib)} available)`;
  } else if (leakFindings.length > 0) {
    primaryLabel = 'Leak Detected';
    primaryTitle = `${leakFindings.length} memory leak finding${leakFindings.length === 1 ? '' : 's'} flagged`;
  } else if (warnFindings.length > 0) {
    primaryLabel = 'Memory Warning';
    primaryTitle = `${warnFindings.length} memory/VRAM warning${warnFindings.length === 1 ? '' : 's'} flagged`;
  }

  return {
    schema: WIDGET_SCHEMA,
    id: 'memguard',
    source: 'memguard',
    title: 'Memory & VRAM',
    generatedAtMs: nowMs,
    staleAfterSec,
    status,
    summary: summaryParts.join(' · '),
    primary: {
      label: primaryLabel,
      title: primaryTitle,
      detail: `Total RAM ${formatGiB(totalMib)} · Adapter VRAM from nvidia-smi (ground truth)`,
    },
    metrics: metrics.slice(0, 8),
    items: items.slice(0, 10),
  };
}

/** Atomically write a `vantage.widget.v1` JSON file without traversing symlinks or overwriting non-widget files. */
export function writeWidgetFeedAtomic(outPath, card) {
  const safeOut = assertSafeLocalPath(outPath, 'outPath');
  if (card?.schema !== WIDGET_SCHEMA) {
    throw new Error(`Expected card.schema === "${WIDGET_SCHEMA}"`);
  }
  const existingStat = assertNoSymlinkAncestors(safeOut, 'outPath');
  if (existingStat) {
    if (!existingStat.isFile()) {
      throw new Error(`Refusing to overwrite non-file destination: ${safeOut}`);
    }
    if (existingStat.size > MAX_EXISTING_FEED_BYTES) {
      throw new Error(
        `Refusing to read oversized destination (${existingStat.size} bytes > ${MAX_EXISTING_FEED_BYTES}): ${safeOut}`
      );
    }
    let existing;
    try {
      existing = JSON.parse(readFileSync(safeOut, 'utf8'));
    } catch {
      existing = null;
    }
    if (!existing || existing.schema !== WIDGET_SCHEMA) {
      throw new Error(`Refusing to overwrite file that is not a ${WIDGET_SCHEMA} feed: ${safeOut}`);
    }
  }
  const dir = dirname(safeOut);
  assertNoSymlinkAncestors(dir, 'outDir');
  mkdirSync(dir, { recursive: true });
  const dirStat = assertNoSymlinkAncestors(dir, 'outDir');
  if (!dirStat || !dirStat.isDirectory()) {
    throw new Error(`Output parent is not a real directory: ${dir}`);
  }
  const tmp = join(dir, `.${basename(safeOut)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(card, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    renameSync(tmp, safeOut);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  return safeOut;
}

function defaultMemguardBin() {
  if (process.env.MEMGUARD_BIN) return process.env.MEMGUARD_BIN;
  const exe = process.platform === 'win32' ? 'memguard.exe' : 'memguard';
  const localBin = join(homedir(), '.local', 'bin', exe);
  if (existsSync(localBin)) return localBin;
  return localBin;
}

function parseIntArg(raw, flagName) {
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n)) {
    throw new RangeError(`${flagName} must be a non-negative integer`);
  }
  return n;
}

function main() {
  const { values } = parseArgs({
    options: {
      out: { type: 'string' },
      'memguard-bin': { type: 'string', default: defaultMemguardBin() },
      top: { type: 'string', default: String(DEFAULT_TOP) },
      'vram-warn-mib': { type: 'string', default: String(DEFAULT_VRAM_WARN_MIB) },
      'ram-warn-pct': { type: 'string', default: String(DEFAULT_RAM_WARN_PCT) },
      'stale-after-sec': { type: 'string', default: String(DEFAULT_STALE_AFTER_SEC) },
      print: { type: 'boolean', default: false },
    },
  });
  const top = parseIntArg(values.top, '--top');
  const vramWarnMib = parseIntArg(values['vram-warn-mib'], '--vram-warn-mib');
  const ramWarnPct = parseIntArg(values['ram-warn-pct'], '--ram-warn-pct');
  const staleAfterSec = parseIntArg(values['stale-after-sec'], '--stale-after-sec');

  const statusResult = runMemguardStatus({
    memguardBin: values['memguard-bin'],
    top,
  });
  const card = buildMemguardWidgetCard({
    statusResult,
    vramWarnMib,
    ramWarnPct,
    staleAfterSec,
  });

  if (values.out) {
    writeWidgetFeedAtomic(values.out, card);
  }
  if (values.print || !values.out) {
    console.log(JSON.stringify(card, null, 2));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
