#!/usr/bin/env node
// Casemate Custody Widget Feed publisher (`vantage.widget.v1`).
// Runs `casemate doctor` read-only with scrubbed environment and emits a zero-secret
// `vantage.widget.v1` JSON card for Vantage's Daily Brief (`state/vantage-feeds/casemate.json`).
// Usage:
//   node tools/casemate-widget-feed.mjs --out <file.json> [--db <path>] [--keys-dir <path>]
//     [--casemate-bin <path>] [--approvals-dir <path>] [--receipts-dir <path>] [--stale-after-sec <n>] [--print]

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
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
const DEFAULT_STALE_AFTER_SEC = 86_400;
const DOCTOR_TIMEOUT_MS = 10_000;
const MAX_DOCTOR_STDOUT = 512 * 1024;
const MAX_SCAN_ENTRIES = 512;
const MAX_RECEIPT_FILE_BYTES = 4 * 1024 * 1024;
const APPROVAL_FILE_RE = /^[a-f0-9]{64}\.approval\.json$/;
const KNOWN_DOCTOR_CHECKS = new Map([
  ['key:master.key', 'key:master.key'],
  ['key:token_pepper.key', 'key:token_pepper.key'],
  ['key:approver.ed25519', 'key:approver.ed25519'],
  ['key:killswitch.ed25519', 'key:killswitch.ed25519'],
  ['pubkey:approver.pub', 'pubkey:approver.pub'],
  ['pubkey:killswitch.pub', 'pubkey:killswitch.pub'],
  ['runtime_vault_keyring', 'runtime_vault_keyring'],
  ['runtime_token_pepper_ring', 'runtime_token_pepper_ring'],
  ['runtime_approver_ring', 'runtime_approver_ring'],
  ['vault_db', 'vault_db'],
  ['vault_audit_chain', 'vault_audit_chain'],
  ['vault_killswitch', 'vault_killswitch'],
  ['lease', 'lease'],
  ['receipts', 'receipts'],
]);
const ALLOWED_ASSURANCE = new Set(['SameUidFallback', 'WindowsService', 'UnixDedicatedUser', 'DedicatedUser']);

const ALLOWED_CHILD_ENV = new Set([
  'PATH',
  'Path',
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'ComSpec',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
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
    Object.entries(process.env).filter(
      ([k]) => ALLOWED_CHILD_ENV.has(k) && !/^CASEMATE_|^BULKHEAD_/i.test(k)
    )
  );
}

function safeCheckName(raw) {
  if (typeof raw !== 'string') return 'unrecognized_check';
  const exact = KNOWN_DOCTOR_CHECKS.get(raw);
  if (exact) return exact;
  if (raw.startsWith('pack:')) return 'pack_validation';
  if (raw.startsWith('secret_meta:')) return 'secret_metadata';
  if (raw.startsWith('secret_origin_pin:')) return 'secret_origin_pin';
  return 'unrecognized_check';
}

function safeAssurance(raw) {
  return typeof raw === 'string' && ALLOWED_ASSURANCE.has(raw) ? raw : 'Unknown';
}

export function scanApprovalsDir(dirPath) {
  const safeDir = assertSafeLocalPath(dirPath, 'approvalsDir');
  const st = assertNoSymlinkAncestors(safeDir, 'approvalsDir');
  if (!st || !st.isDirectory()) return { exists: false, pending: 0, truncated: false };
  const allEntries = readdirSync(safeDir, { withFileTypes: true });
  const truncated = allEntries.length > MAX_SCAN_ENTRIES;
  let pending = 0;
  for (const entry of allEntries.slice(0, MAX_SCAN_ENTRIES)) {
    if (entry.isFile() && !entry.isSymbolicLink() && APPROVAL_FILE_RE.test(entry.name)) {
      pending += 1;
    }
  }
  return { exists: true, pending, truncated };
}

export function scanReceiptsDir(dirPath) {
  const safeDir = assertSafeLocalPath(dirPath, 'receiptsDir');
  const st = assertNoSymlinkAncestors(safeDir, 'receiptsDir');
  if (!st || !st.isDirectory()) return { exists: false, journals: 0, entries: 0, truncated: false };
  const allEntries = readdirSync(safeDir, { withFileTypes: true });
  let truncated = allEntries.length > MAX_SCAN_ENTRIES;
  let journals = 0;
  let entries = 0;
  for (const entry of allEntries.slice(0, MAX_SCAN_ENTRIES)) {
    if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.jsonl')) continue;
    const full = join(safeDir, entry.name);
    const fst = assertNoSymlinkAncestors(full, entry.name);
    if (!fst || !fst.isFile()) continue;
    if (fst.size > MAX_RECEIPT_FILE_BYTES) {
      truncated = true;
      journals += 1;
      continue;
    }
    journals += 1;
    const lines = readFileSync(full, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim() !== '');
    entries += lines.length;
  }
  return { exists: true, journals, entries, truncated };
}

/** Run `casemate doctor` read-only and parse its structured JSON report (never echoes raw exception/stderr strings). */
export function runCasemateDoctor({ casemateBin, dbPath, keysDir }) {
  const bin = assertSafeLocalPath(casemateBin, 'casemateBin');
  const db = assertSafeLocalPath(dbPath, 'dbPath');
  const keys = assertSafeLocalPath(keysDir, 'keysDir');
  assertNoSymlinkAncestors(bin, 'casemateBin');
  assertNoSymlinkAncestors(db, 'dbPath');
  assertNoSymlinkAncestors(keys, 'keysDir');
  if (!existsSync(bin)) {
    return {
      executed: false,
      exitCode: -1,
      errorCode: 'binary_not_found',
      report: null,
    };
  }
  try {
    const stdout = execFileSync(bin, ['--db', db, '--keys-dir', keys, 'doctor'], {
      env: scrubbedEnv(),
      encoding: 'utf8',
      timeout: DOCTOR_TIMEOUT_MS,
      maxBuffer: MAX_DOCTOR_STDOUT,
      windowsHide: true,
    });
    return {
      executed: true,
      exitCode: 0,
      errorCode: null,
      report: JSON.parse(stdout),
    };
  } catch (err) {
    const stdout = typeof err?.stdout === 'string' ? err.stdout.trim() : '';
    if (stdout.startsWith('{')) {
      try {
        return {
          executed: true,
          exitCode: typeof err.status === 'number' ? err.status : 1,
          errorCode: null,
          report: JSON.parse(stdout),
        };
      } catch {
        // Fall through to allowlisted error code.
      }
    }
    const errorCode = err?.code === 'ETIMEDOUT' ? 'doctor_timeout' : 'doctor_failed';
    return {
      executed: false,
      exitCode: typeof err?.status === 'number' ? err.status : 1,
      errorCode,
      report: null,
    };
  }
}

const ERROR_CODE_SUMMARY = {
  binary_not_found: 'Casemate executable not found',
  doctor_timeout: 'Casemate doctor timed out',
  doctor_failed: 'Casemate doctor could not run',
};

/** Build a schema-valid, strictly zero-secret `vantage.widget.v1` card from allowlisted Casemate doctor fields only. */
export function buildCasemateWidgetCard({
  doctorResult,
  approvals = null,
  receipts = null,
  nowMs = Date.now(),
  staleAfterSec = DEFAULT_STALE_AFTER_SEC,
}) {
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) {
    throw new RangeError('nowMs must be a positive epoch millisecond integer');
  }
  if (!Number.isSafeInteger(staleAfterSec) || staleAfterSec < 60 || staleAfterSec > 7 * 86_400) {
    throw new RangeError('staleAfterSec must be between 60 and 604800');
  }

  const report = doctorResult?.report;
  if (!doctorResult?.executed || !report || typeof report !== 'object' || !Array.isArray(report.checks)) {
    const summary = ERROR_CODE_SUMMARY[doctorResult?.errorCode] ?? ERROR_CODE_SUMMARY.doctor_failed;
    return {
      schema: WIDGET_SCHEMA,
      id: 'casemate',
      source: 'casemate',
      title: 'Casemate Custody',
      generatedAtMs: nowMs,
      staleAfterSec,
      status: 'error',
      summary,
      primary: {
        label: 'Custody',
        title: 'Casemate doctor unavailable',
        detail: 'Verify local casemate binary, vault DB, and keys directory.',
      },
      metrics: [{ label: 'Doctor', value: 'ERROR' }],
      items: [],
    };
  }

  const checks = report.checks.filter((c) => c && typeof c === 'object');
  const passed = checks.filter((c) => c.ok === true).length;
  const failed = checks.filter((c) => c.ok !== true);
  const ksCheck = checks.find((c) => c.name === 'vault_killswitch');
  const ksLevel =
    ksCheck &&
    ksCheck.detail &&
    typeof ksCheck.detail.effective_level === 'number' &&
    Number.isInteger(ksCheck.detail.effective_level) &&
    ksCheck.detail.effective_level >= 0 &&
    ksCheck.detail.effective_level <= 9
      ? ksCheck.detail.effective_level
      : null;
  const auditCheck = checks.find((c) => c.name === 'vault_audit_chain');
  const auditEntries =
    auditCheck &&
    auditCheck.detail &&
    typeof auditCheck.detail.entries_checked === 'number' &&
    Number.isSafeInteger(auditCheck.detail.entries_checked) &&
    auditCheck.detail.entries_checked >= 0
      ? auditCheck.detail.entries_checked
      : null;
  const assurance = safeAssurance(report.platform?.active_assurance);

  // Fail closed when checks are empty or kill-switch evidence is absent.
  const hasKillSwitchEvidence = checks.length > 0 && ksLevel !== null;
  const onlyKillSwitchElevated =
    hasKillSwitchEvidence &&
    failed.length > 0 &&
    failed.every((c) => c.name === 'vault_killswitch') &&
    ksLevel > 0;
  const nonKillSwitchFailures = failed.filter(
    (c) => !(c.name === 'vault_killswitch' && ksLevel !== null && ksLevel > 0)
  );

  const status =
    !hasKillSwitchEvidence || nonKillSwitchFailures.length > 0 || (report.ok !== true && !onlyKillSwitchElevated)
      ? 'error'
      : ksLevel > 0
        ? 'warn'
        : 'ok';

  const approvalsLabel = approvals?.exists
    ? `${approvals.pending}${approvals.truncated ? '+' : ''} step-up pending`
    : null;
  const summaryParts = [
    `${passed}/${checks.length} doctor checks green`,
    ksLevel !== null ? `kill switch L${ksLevel}` : 'kill switch evidence missing',
    auditEntries !== null ? `${auditEntries} audit entries` : null,
    approvalsLabel,
  ].filter(Boolean);

  const metrics = [
    { label: 'Doctor', value: `${passed}/${checks.length}` },
    { label: 'Kill Switch', value: ksLevel !== null ? `L${ksLevel}` : 'MISSING' },
    { label: 'Audit Chain', value: auditEntries !== null ? String(auditEntries) : 'MISSING' },
    { label: 'Assurance', value: assurance },
  ];
  if (approvals?.exists) {
    metrics.push({
      label: 'Step-Up Queue',
      value: `${approvals.pending}${approvals.truncated ? '+' : ''}`,
    });
  }
  if (receipts?.exists) {
    metrics.push({
      label: 'Receipts',
      value: receipts.truncated && receipts.entries === 0 ? 'TRUNCATED' : `${receipts.entries}${receipts.truncated ? '+' : ''}`,
    });
  }

  const items = [];
  if (!hasKillSwitchEvidence) {
    items.push({
      title: 'Incomplete doctor report: missing vault kill-switch evidence',
      tag: 'fail',
      detail: 'Run casemate doctor locally to inspect vault initialization.',
    });
  }
  for (const f of nonKillSwitchFailures.slice(0, 6)) {
    items.push({
      title: `Check failed: ${safeCheckName(f.name)}`,
      tag: 'fail',
      detail: 'Run casemate doctor locally for full diagnostics.',
    });
  }
  if (items.length === 0) {
    items.push({
      title:
        ksLevel === 0
          ? 'Vault keys, ACLs, audit hash chain, and kill switch verified'
          : `Kill switch active at Level ${ksLevel}`,
      tag: status === 'ok' ? 'verified' : 'killswitch',
      detail: `Custody mode: ${assurance}`,
    });
  }

  return {
    schema: WIDGET_SCHEMA,
    id: 'casemate',
    source: 'casemate',
    title: 'Casemate Custody',
    generatedAtMs: nowMs,
    staleAfterSec,
    status,
    summary: summaryParts.join(' · '),
    primary: {
      label: status === 'ok' ? 'Vault Healthy' : status === 'warn' ? 'Kill Switch Active' : 'Custody Attention',
      title:
        status === 'ok'
          ? `${passed}/${checks.length} custody invariants verified (L0)`
          : status === 'warn'
            ? `Kill switch elevated to L${ksLevel} (${passed}/${checks.length} checks ok)`
            : !hasKillSwitchEvidence
              ? 'Incomplete doctor report (missing kill-switch evidence)'
              : `${nonKillSwitchFailures.length} of ${checks.length} doctor checks failed`,
      detail: `Assurance: ${assurance}`,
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

function defaultCasematePaths() {
  const home = homedir();
  const exe = process.platform === 'win32' ? 'casemate.exe' : 'casemate';
  return {
    casemateBin: join(home, '.local', 'bin', exe),
    dbPath: join(home, '.casemate', 'casemate.db'),
    keysDir: join(home, '.casemate', 'keys'),
    approvalsDir: join(home, '.casemate', 'approvals'),
  };
}

function main() {
  const defaults = defaultCasematePaths();
  const { values } = parseArgs({
    options: {
      out: { type: 'string' },
      db: { type: 'string', default: defaults.dbPath },
      'keys-dir': { type: 'string', default: defaults.keysDir },
      'casemate-bin': { type: 'string', default: defaults.casemateBin },
      'approvals-dir': { type: 'string', default: defaults.approvalsDir },
      'receipts-dir': { type: 'string' },
      'stale-after-sec': { type: 'string', default: String(DEFAULT_STALE_AFTER_SEC) },
      print: { type: 'boolean', default: false },
    },
  });
  const staleAfterSec = Number(values['stale-after-sec']);
  if (!/^\d+$/.test(values['stale-after-sec']) || !Number.isSafeInteger(staleAfterSec)) {
    throw new RangeError('--stale-after-sec must be an integer');
  }
  const doctorResult = runCasemateDoctor({
    casemateBin: values['casemate-bin'],
    dbPath: values.db,
    keysDir: values['keys-dir'],
  });
  const approvals = values['approvals-dir'] ? scanApprovalsDir(values['approvals-dir']) : null;
  const receipts = values['receipts-dir'] ? scanReceiptsDir(values['receipts-dir']) : null;
  const card = buildCasemateWidgetCard({ doctorResult, approvals, receipts, staleAfterSec });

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
