import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  WIDGET_SCHEMA,
  assertSafeLocalPath,
  buildCasemateWidgetCard,
  runCasemateDoctor,
  scanApprovalsDir,
  scanReceiptsDir,
  writeWidgetFeedAtomic,
} from './casemate-widget-feed.mjs';

function findCasemateBin() {
  const exe = process.platform === 'win32' ? 'casemate.exe' : 'casemate';
  const candidates = [
    process.env.CASEMATE_BIN,
    join(homedir(), '.local', 'bin', exe),
    'E:\\temp\\casemate-target\\release\\casemate.exe',
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) ?? null;
}

describe('casemate-widget-feed (vantage.widget.v1)', () => {
  it('rejects UNC paths, device paths, control chars, and non-widget overwrites', () => {
    assert.throws(() => assertSafeLocalPath('\\\\evil\\share\\casemate.json', 'out'), /UNC|device/i);
    assert.throws(() => assertSafeLocalPath('//evil/share/casemate.json', 'out'), /UNC|device/i);
    assert.throws(() => assertSafeLocalPath('C:\\tmp\\bad\nfile.json', 'out'), /control/i);

    const dir = mkdtempSync(join(tmpdir(), 'vantage-cm-guard-'));
    try {
      const victim = join(dir, 'not-a-widget.json');
      writeFileSync(victim, JSON.stringify({ important: true }), 'utf8');
      const card = buildCasemateWidgetCard({
        doctorResult: { executed: false, exitCode: 1, error: 'missing', report: null },
        nowMs: 1_798_824_000_000,
      });
      assert.throws(() => writeWidgetFeedAtomic(victim, card), /not a vantage\.widget\.v1/i);
      assert.equal(JSON.parse(readFileSync(victim, 'utf8')).important, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('maps healthy, kill-switched, and failing doctor reports to vantage.widget.v1 cards with zero secret leakage', () => {
    const okCard = buildCasemateWidgetCard({
      doctorResult: {
        executed: true,
        exitCode: 0,
        error: null,
        report: {
          ok: true,
          platform: { active_assurance: 'SameUidFallback' },
          checks: [
            { name: 'key:master.key', ok: true, detail: {} },
            { name: 'vault_audit_chain', ok: true, detail: { entries_checked: 4 } },
            { name: 'vault_killswitch', ok: true, detail: { effective_level: 0 } },
          ],
        },
      },
      approvals: { exists: true, pending: 1 },
      receipts: { exists: true, journals: 2, entries: 12 },
      nowMs: 1_798_824_000_000,
    });
    assert.equal(okCard.schema, WIDGET_SCHEMA);
    assert.equal(okCard.id, 'casemate');
    assert.equal(okCard.status, 'ok');
    assert.match(okCard.summary, /3\/3 doctor checks green/);
    assert.match(okCard.summary, /1 step-up pending/);

    const warnCard = buildCasemateWidgetCard({
      doctorResult: {
        executed: true,
        exitCode: 0,
        error: null,
        report: {
          ok: true,
          platform: { active_assurance: 'SameUidFallback' },
          checks: [
            { name: 'vault_killswitch', ok: true, detail: { effective_level: 2 } },
          ],
        },
      },
      nowMs: 1_798_824_000_000,
    });
    assert.equal(warnCard.status, 'warn');
    assert.match(warnCard.primary.title, /L2/);

    const errCard = buildCasemateWidgetCard({
      doctorResult: {
        executed: true,
        exitCode: 1,
        errorCode: null,
        report: {
          ok: false,
          platform: { active_assurance: 'SameUidFallback' },
          checks: [
            {
              name: 'key:master.key',
              ok: false,
              detail: { error: 'permissive ACL leaked sk-proj-9876543210abcdef and sk_live_1234567890abcdef' },
            },
            {
              name: 'sk_live_1234567890abcdef',
              ok: false,
              detail: {},
            },
            { name: 'vault_killswitch', ok: true, detail: { effective_level: 0 } },
          ],
        },
      },
      nowMs: 1_798_824_000_000,
    });
    assert.equal(errCard.status, 'error');
    assert.doesNotMatch(JSON.stringify(errCard), /sk_live_|sk-proj-/);
    assert.ok(errCard.items.some((it) => it.title === 'Check failed: unrecognized_check'));

    // Missing kill-switch evidence or empty checks MUST fail closed as `status: "error"`, never `ok`.
    const emptyCard = buildCasemateWidgetCard({
      doctorResult: {
        executed: true,
        exitCode: 0,
        errorCode: null,
        report: { ok: true, platform: { active_assurance: 'SameUidFallback' }, checks: [] },
      },
      nowMs: 1_798_824_000_000,
    });
    assert.equal(emptyCard.status, 'error');
    assert.match(emptyCard.primary.title, /missing kill-switch evidence/i);

    // Truncated receipt/approval scans surface lower-bound/truncated indicators rather than exact zeros.
    const truncCard = buildCasemateWidgetCard({
      doctorResult: {
        executed: true,
        exitCode: 0,
        errorCode: null,
        report: {
          ok: true,
          platform: { active_assurance: 'SameUidFallback' },
          checks: [{ name: 'vault_killswitch', ok: true, detail: { effective_level: 0 } }],
        },
      },
      approvals: { exists: true, pending: 12, truncated: true },
      receipts: { exists: true, journals: 1, entries: 0, truncated: true },
      nowMs: 1_798_824_000_000,
    });
    assert.equal(truncCard.metrics.find((m) => m.label === 'Step-Up Queue')?.value, '12+');
    assert.equal(truncCard.metrics.find((m) => m.label === 'Receipts')?.value, 'TRUNCATED');
  });

  const casemateBin = findCasemateBin();

  it(
    'runs live casemate.exe v2.6.0 doctor against a fresh offline vault and writes a valid vantage.widget.v1 card',
    { skip: casemateBin === null ? 'casemate binary not installed' : false },
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'vantage-cm-live-'));
      try {
        const dbPath = join(dir, 'casemate.db');
        const keysDir = join(dir, 'keys');
        const approvalsDir = join(dir, 'approvals');
        const receiptsDir = join(dir, 'receipts');
        const outPath = join(dir, 'feeds', 'casemate.json');
        mkdirSync(approvalsDir, { recursive: true });
        mkdirSync(receiptsDir, { recursive: true });

        execFileSync(casemateBin, ['init', '--db', dbPath, '--out-dir', keysDir], { windowsHide: true });
        writeFileSync(join(approvalsDir, `${'a'.repeat(64)}.approval.json`), '{}', 'utf8');
        writeFileSync(join(receiptsDir, 'demo.jsonl'), '{"seq":1}\n{"seq":2}\n', 'utf8');

        // Freshly initialized vault with no DB yet fails doctor fail-closed (`status: "error"`).
        const preDoc = runCasemateDoctor({ casemateBin, dbPath, keysDir });
        assert.equal(preDoc.executed, true);
        assert.equal(preDoc.exitCode, 1);
        assert.equal(buildCasemateWidgetCard({ doctorResult: preDoc }).status, 'error');

        // Applying initial signed kill-switch level 0 creates the verified SQLite vault -> `status: "ok"`.
        execFileSync(
          casemateBin,
          [
            '--db', dbPath,
            '--keys-dir', keysDir,
            'killswitch', 'set',
            '--level', '0',
            '--seq', '1',
            '--reason', 'initial',
            '--key', join(keysDir, 'killswitch.ed25519'),
          ],
          { windowsHide: true }
        );

        const doc = runCasemateDoctor({ casemateBin, dbPath, keysDir });
        assert.equal(doc.executed, true);
        assert.equal(doc.exitCode, 0, JSON.stringify(doc.report));
        assert.equal(doc.report.ok, true);

        const card = buildCasemateWidgetCard({
          doctorResult: doc,
          approvals: scanApprovalsDir(approvalsDir),
          receipts: scanReceiptsDir(receiptsDir),
        });
        assert.equal(card.status, 'ok');
        writeWidgetFeedAtomic(outPath, card);

        // Second overwrite of valid vantage.widget.v1 succeeds atomically.
        const saved = JSON.parse(readFileSync(outPath, 'utf8'));
        assert.equal(saved.schema, WIDGET_SCHEMA);
        assert.equal(saved.metrics.find((m) => m.label === 'Step-Up Queue')?.value, '1');
        assert.equal(saved.metrics.find((m) => m.label === 'Receipts')?.value, '2');
        writeWidgetFeedAtomic(outPath, card);

        // Elevating kill switch to Level 1 maps cleanly to `status: "warn"`.
        execFileSync(
          casemateBin,
          [
            '--db', dbPath,
            '--keys-dir', keysDir,
            'killswitch', 'set',
            '--level', '1',
            '--seq', '2',
            '--reason', 'test-pause',
            '--key', join(keysDir, 'killswitch.ed25519'),
          ],
          { windowsHide: true }
        );
        const l1Doc = runCasemateDoctor({ casemateBin, dbPath, keysDir });
        assert.equal(l1Doc.executed, true);
        assert.equal(buildCasemateWidgetCard({ doctorResult: l1Doc }).status, 'warn');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );
});
