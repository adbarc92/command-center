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
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const WIDGET_SCHEMA = 'vantage.widget.v1';
const DEFAULT_STALE_AFTER_SEC = 86_400;
const DOCTOR_TIMEOUT_MS = 10_000;
const MAX_DOCTOR_STDOUT = 512 * 1024;
const MAX_SCAN_ENTRIES = 512;
const APPROVAL_FILE_RE = /^[a-f0-9]{64}\.approval\.json$/;
const SECRET_PATTERN_RE =
  /\b(?:sk_(?:live|test)_[A-Za-z0-9]{12,}|rk_(?:live|test)_[A-Za-z0-9]{12,}|re_[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{35}|AKIA[0-9A-Z]{16})\b/;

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

function assertNotSymlinkIfPresent(path, label) {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) {
      throw new Error(`${label} must not be a symlink: ${path}`);
    }
    return st;
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function scrubbedEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => ALLOWED_CHILD_ENV.has(k) && !/^CASEMATE_|^BULKHEAD_/i.test(k)
    )
  );
}

function sanitizeText(raw, maxLen = 160) {
  const clean = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const redacted = clean.replace(new RegExp(SECRET_PATTERN_RE.source, 'g'), '[REDACTED]');
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen - 1).trimEnd()}…` : redacted;
}

export function scanApprovalsDir(dirPath) {
  const safeDir = assertSafeLocalPath(dirPath, 'approvalsDir');
  const st = assertNotSymlinkIfPresent(safeDir, 'approvalsDir');
  if (!st || !st.isDirectory()) return { exists: false, pending: 0 };
  let pending = 0;
  for (const entry of readdirSync(safeDir, { withFileTypes: true }).slice(0, MAX_SCAN_ENTRIES)) {
    if (entry.isFile() && !entry.isSymbolicLink() && APPROVAL_FILE_RE.test(entry.name)) {
      pending += 1;
    }
  }
  return { exists: true, pending };
}

export function scanReceiptsDir(dirPath) {
  const safeDir = assertSafeLocalPath(dirPath, 'receiptsDir');
  const st = assertNotSymlinkIfPresent(safeDir, 'receiptsDir');
  if (!st || !st.isDirectory()) return { exists: false, journals: 0, entries: 0 };
  let journals = 0;
  let entries = 0;
  for (const entry of readdirSync(safeDir, { withFileTypes: true }).slice(0, MAX_SCAN_ENTRIES)) {
    if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.jsonl')) continue;
    const full = join(safeDir, entry.name);
    const fst = assertNotSymlinkIfPresent(full, entry.name);
    if (!fst || !fst.isFile() || fst.size > 4 * 1024 * 1024) continue;
    journals += 1;
    const lines = readFileSync(full, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim() !== '');
    entries += lines.length;
  }
  return { exists: true, journals, entries };
}

/** Run `casemate doctor` read-only and parse its structured JSON report (even on non-zero exit). */
export function runCasemateDoctor({ casemateBin, dbPath, keysDir }) {
  const bin = assertSafeLocalPath(casemateBin, 'casemateBin');
  const db = assertSafeLocalPath(dbPath, 'dbPath');
  const keys = assertSafeLocalPath(keysDir, 'keysDir');
  assertNotSymlinkIfPresent(bin, 'casemateBin');
  if (!existsSync(bin)) {
    return {
      executed: false,
      exitCode: -1,
      error: 'casemate executable not found',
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
      error: null,
      report: JSON.parse(stdout),
    };
  } catch (err) {
    const stdout = typeof err?.stdout === 'string' ? err.stdout.trim() : '';
    if (stdout.startsWith('{')) {
      try {
        return {
          executed: true,
          exitCode: typeof err.status === 'number' ? err.status : 1,
          error: null,
          report: JSON.parse(stdout),
        };
      } catch {
        // Fall through to generic failure.
      }
    }
    return {
      executed: false,
      exitCode: typeof err?.status === 'number' ? err.status : 1,
      error: sanitizeText(err?.message || 'casemate doctor failed'),
      report: null,
    };
  }
}

/** Build a schema-valid `vantage.widget.v1` card from a Casemate doctor result and optional folder scans. */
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
    return {
      schema: WIDGET_SCHEMA,
      id: 'casemate',
      source: 'casemate',
      title: 'Casemate Custody',
      generatedAtMs: nowMs,
      staleAfterSec,
      status: 'error',
      summary: sanitizeText(doctorResult?.error || 'Vault doctor check could not run'),
      primary: {
        label: 'Custody',
        title: 'Casemate doctor unavailable',
        detail: sanitizeText(doctorResult?.error || 'Verify casemate binary, vault DB, and keys directory.'),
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
    ksCheck && ksCheck.detail && typeof ksCheck.detail.effective_level === 'number'
      ? ksCheck.detail.effective_level
      : null;
  const auditCheck = checks.find((c) => c.name === 'vault_audit_chain');
  const auditEntries =
    auditCheck && auditCheck.detail && typeof auditCheck.detail.entries_checked === 'number'
      ? auditCheck.detail.entries_checked
      : null;
  const assurance =
    report.platform && typeof report.platform.active_assurance === 'string'
      ? sanitizeText(report.platform.active_assurance, 40)
      : 'Unknown';

  const onlyKillSwitchElevated =
    failed.length > 0 &&
    failed.every((c) => c.name === 'vault_killswitch') &&
    ksLevel !== null &&
    ksLevel > 0;
  const nonKillSwitchFailures = failed.filter((c) => !(c.name === 'vault_killswitch' && ksLevel !== null && ksLevel > 0));

  const status =
    nonKillSwitchFailures.length > 0 || (report.ok !== true && !onlyKillSwitchElevated)
      ? 'error'
      : ksLevel !== null && ksLevel > 0
        ? 'warn'
        : 'ok';

  const summaryParts = [
    `${passed}/${checks.length} doctor checks green`,
    ksLevel !== null ? `kill switch L${ksLevel}` : 'kill switch unknown',
    auditEntries !== null ? `${auditEntries} audit entries` : null,
    approvals?.exists ? `${approvals.pending} step-up pending` : null,
  ].filter(Boolean);

  const metrics = [
    { label: 'Doctor', value: `${passed}/${checks.length}` },
    { label: 'Kill Switch', value: ksLevel !== null ? `L${ksLevel}` : '?' },
    { label: 'Audit Chain', value: auditEntries !== null ? String(auditEntries) : '?' },
    { label: 'Assurance', value: assurance },
  ];
  if (approvals?.exists) {
    metrics.push({ label: 'Step-Up Queue', value: String(approvals.pending) });
  }
  if (receipts?.exists) {
    metrics.push({ label: 'Receipts', value: String(receipts.entries) });
  }

  const items = [];
  for (const f of failed.slice(0, 6)) {
    items.push({
      title: sanitizeText(`Check failed: ${f.name || 'unknown'}`),
      tag: 'fail',
      detail: f.detail?.error ? sanitizeText(f.detail.error) : null,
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

  const card = {
    schema: WIDGET_SCHEMA,
    id: 'casemate',
    source: 'casemate',
    title: 'Casemate Custody',
    generatedAtMs: nowMs,
    staleAfterSec,
    status,
    summary: sanitizeText(summaryParts.join(' · '), 200),
    primary: {
      label: status === 'ok' ? 'Vault Healthy' : status === 'warn' ? 'Kill Switch Active' : 'Custody Attention',
      title:
        status === 'ok'
          ? `${passed}/${checks.length} custody invariants verified (L0)`
          : status === 'warn'
            ? `Kill switch elevated to L${ksLevel} (${passed}/${checks.length} checks ok)`
            : `${failed.length} of ${checks.length} doctor checks failed`,
      detail: sanitizeText(`Assurance: ${assurance}`, 120),
    },
    metrics: metrics.slice(0, 8),
    items: items.slice(0, 10),
  };

  const serialized = JSON.stringify(card);
  if (SECRET_PATTERN_RE.test(serialized)) {
    throw new Error('Refused to emit widget card containing a secret pattern');
  }
  return card;
}

/** Atomically write a `vantage.widget.v1` JSON file without overwriting non-widget files or symlinks. */
export function writeWidgetFeedAtomic(outPath, card) {
  const safeOut = assertSafeLocalPath(outPath, 'outPath');
  if (card?.schema !== WIDGET_SCHEMA) {
    throw new Error(`Expected card.schema === "${WIDGET_SCHEMA}"`);
  }
  const existingStat = assertNotSymlinkIfPresent(safeOut, 'outPath');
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
  mkdirSync(dir, { recursive: true });
  const dirStat = assertNotSymlinkIfPresent(dir, 'outDir');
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
