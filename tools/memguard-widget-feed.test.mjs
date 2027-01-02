import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  WIDGET_SCHEMA,
  assertSafeLocalPath,
  buildMemguardWidgetCard,
  runMemguardStatus,
  writeWidgetFeedAtomic,
} from './memguard-widget-feed.mjs';

function findMemguardBin() {
  const exe = process.platform === 'win32' ? 'memguard.exe' : 'memguard';
  const candidates = [
    process.env.MEMGUARD_BIN,
    join(homedir(), '.local', 'bin', exe),
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) ?? null;
}

function sampleStatus(overrides = {}) {
  return {
    executed: true,
    exitCode: 0,
    errorCode: null,
    report: {
      memory: {
        total_mib: 65536.0,
        used_mib: 32768.0,
        available_mib: 32768.0,
        used_pct: 50.0,
      },
      gpus: [
        {
          index: 0,
          name: 'NVIDIA GeForce RTX 3080',
          vram_used_mib: 3000,
          vram_free_mib: 9000,
          vram_total_mib: 12288,
          utilization_pct: 4,
        },
      ],
      gpu_error: null,
      per_process_vram_sum_mib: 14000.0,
      vpn: { service_running: true, adapter_up: 'ProtonVPN' },
      process_count: 240,
      groups: [
        {
          name: 'brave.exe',
          count: 14,
          working_set_mib: 1850.5,
          private_mib: 1620.0,
          vram_mib: 410.0,
          flags: [],
        },
      ],
      findings: [],
      ...overrides,
    },
  };
}

describe('memguard-widget-feed (vantage.widget.v1)', () => {
  it('rejects UNC paths, device paths, control chars, and non-widget overwrites', () => {
    assert.throws(() => assertSafeLocalPath('\\\\evil\\share\\memguard.json', 'out'), /UNC|device/i);
    assert.throws(() => assertSafeLocalPath('//evil/share/memguard.json', 'out'), /UNC|device/i);
    assert.throws(() => assertSafeLocalPath('C:\\tmp\\bad\nfile.json', 'out'), /control/i);

    const dir = mkdtempSync(join(tmpdir(), 'vantage-mg-guard-'));
    try {
      const victim = join(dir, 'not-a-widget.json');
      writeFileSync(victim, JSON.stringify({ important: true }), 'utf8');
      const card = buildMemguardWidgetCard({
        statusResult: { executed: false, exitCode: 1, errorCode: 'binary_not_found', report: null },
        nowMs: 1_798_824_000_000,
      });
      assert.throws(() => writeWidgetFeedAtomic(victim, card), /not a vantage\.widget\.v1/i);
      assert.equal(JSON.parse(readFileSync(victim, 'utf8')).important, true);

      const oversized = join(dir, 'oversized.json');
      writeFileSync(oversized, 'x'.repeat(130 * 1024), 'utf8');
      assert.throws(() => writeWidgetFeedAtomic(oversized, card), /oversized/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('maps healthy, low-VRAM, high-RAM, leak, and error states to vantage.widget.v1 cards', () => {
    const okCard = buildMemguardWidgetCard({
      statusResult: sampleStatus(),
      nowMs: 1_798_824_000_000,
    });
    assert.equal(okCard.schema, WIDGET_SCHEMA);
    assert.equal(okCard.id, 'memguard');
    assert.equal(okCard.status, 'ok');
    assert.match(okCard.summary, /RAM 50\.0%/);
    assert.match(okCard.summary, /VRAM 9000 MiB free/);
    assert.match(okCard.summary, /0 leaks/);

    const lowVramCard = buildMemguardWidgetCard({
      statusResult: sampleStatus({
        gpus: [
          {
            index: 0,
            name: 'RTX 3080',
            vram_used_mib: 11200,
            vram_free_mib: 900,
            vram_total_mib: 12288,
            utilization_pct: 12,
          },
        ],
      }),
      vramWarnMib: 1500,
      nowMs: 1_798_824_000_000,
    });
    assert.equal(lowVramCard.status, 'warn');
    assert.equal(lowVramCard.primary.label, 'Low VRAM');

    const highRamCard = buildMemguardWidgetCard({
      statusResult: sampleStatus({
        memory: {
          total_mib: 65536.0,
          used_mib: 58982.4,
          available_mib: 6553.6,
          used_pct: 90.0,
        },
      }),
      ramWarnPct: 85,
      nowMs: 1_798_824_000_000,
    });
    assert.equal(highRamCard.status, 'warn');
    assert.equal(highRamCard.primary.label, 'High RAM');

    const leakCard = buildMemguardWidgetCard({
      statusResult: sampleStatus({
        findings: [
          {
            kind: 'git_fsmonitor',
            message: '3 git fsmonitor--daemon with secret sk_live_1234567890abcdef',
            pids: [101, 102, 103],
            working_set_mib: 120.0,
            private_mib: 95.5,
            vram_mib: 0.0,
          },
        ],
      }),
      nowMs: 1_798_824_000_000,
    });
    assert.equal(leakCard.status, 'warn');
    assert.equal(leakCard.primary.label, 'Leak Detected');
    assert.doesNotMatch(JSON.stringify(leakCard), /sk_live_/);
    assert.ok(leakCard.items.some((it) => it.title === 'Git fsmonitor leak (3 procs)'));

    const errCard = buildMemguardWidgetCard({
      statusResult: { executed: false, exitCode: null, errorCode: 'binary_not_found', report: null },
      nowMs: 1_798_824_000_000,
    });
    assert.equal(errCard.status, 'error');
    assert.equal(errCard.summary, 'memguard executable not found');

    // Informational-only findings (headed_agent_browser) must not trigger warn or leak count,
    // and secret-bearing unknown process group names must collapse to 'other-process'.
    const infoOnlyCard = buildMemguardWidgetCard({
      statusResult: sampleStatus({
        groups: [
          {
            name: 'sk_live_1234567890abcdef.exe',
            count: 2,
            working_set_mib: 512.0,
            private_mib: 400.0,
            vram_mib: 0.0,
            flags: [],
          },
        ],
        findings: [
          {
            kind: 'headed_agent_browser',
            message: '2 BraveAgentProfile processes',
            pids: [201, 202],
            working_set_mib: 400.0,
            private_mib: 320.0,
            vram_mib: 0.0,
          },
        ],
      }),
      nowMs: 1_798_824_000_000,
    });
    assert.equal(infoOnlyCard.status, 'ok');
    assert.equal(infoOnlyCard.primary.label, 'Memory Healthy');
    assert.equal(infoOnlyCard.metrics.find((m) => m.label === 'Leaks')?.value, '0');
    assert.doesNotMatch(JSON.stringify(infoOnlyCard), /sk_live_/);
    assert.ok(infoOnlyCard.items.some((it) => it.title === 'other-process (2)'));
  });

  it('writes and atomically overwrites a valid vantage.widget.v1 file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vantage-mg-write-'));
    try {
      const out = join(dir, 'memguard.json');
      const card1 = buildMemguardWidgetCard({
        statusResult: sampleStatus(),
        nowMs: 1_798_824_000_000,
      });
      writeWidgetFeedAtomic(out, card1);
      const card2 = buildMemguardWidgetCard({
        statusResult: sampleStatus(),
        nowMs: 1_798_824_060_000,
      });
      writeWidgetFeedAtomic(out, card2);
      const saved = JSON.parse(readFileSync(out, 'utf8'));
      assert.equal(saved.schema, WIDGET_SCHEMA);
      assert.equal(saved.generatedAtMs, 1_798_824_060_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates plugins/memguard/vantage-plugin.json manifest', () => {
    const manifestPath = new URL('../plugins/memguard/vantage-plugin.json', import.meta.url);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.name, 'memguard');
    assert.equal(manifest.platform, 'windows');
    assert.equal(manifest.widget_feed.schema, WIDGET_SCHEMA);
    assert.ok(Array.isArray(manifest.commands) && manifest.commands.length >= 4);
    assert.doesNotMatch(manifest.executable, /^[A-Za-z]:\\/);
  });

  it('runs live memguard.exe status when available locally', (t) => {
    const bin = findMemguardBin();
    if (!bin) {
      t.skip('memguard binary not installed in this environment');
      return;
    }
    const res = runMemguardStatus({ memguardBin: bin, top: 5 });
    assert.equal(res.executed, true);
    const card = buildMemguardWidgetCard({ statusResult: res });
    assert.equal(card.schema, WIDGET_SCHEMA);
    assert.equal(card.id, 'memguard');
    assert.ok(['ok', 'warn'].includes(card.status));
  });
});
