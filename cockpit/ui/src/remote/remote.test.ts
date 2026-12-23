// Remote Control phone PWA security & rendering tests (spec "Tests" -> UI):
// 1. Isolation: the remote bundle imports nothing from @tauri-apps, answers.ts, or markdown
//    renderers, and never uses {@html, innerHTML, localStorage, or sessionStorage.
// 2. Plain text: agent text and plans render strictly as text (no HTML, no Markdown headings, no
//    clickable javascript: links).
// 3. Phone cards enforce desk-only rules for defaultToNo and keyed sessions, never offer "Always
//    allow", and plan approvals target `default` mode only.

import fs from 'node:fs';
import path from 'node:path';
import { cleanup, render, screen } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import PlainText from './PlainText.svelte';
import PhonePermissionCard from './cards/PhonePermissionCard.svelte';
import PhonePlanCard from './cards/PhonePlanCard.svelte';
import { lowerModes, splitPlainText, validatePlainReply } from './plain-text';
import type { PendingCard } from './types';

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (/\.(ts|js|svelte)$/.test(entry.name) && !entry.name.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

describe('remote PWA isolation', () => {
  it('imports nothing from @tauri-apps, answers.ts, or markdown renderers, and stores nothing on disk', () => {
    const files = listFiles(path.resolve(__dirname));
    expect(files.length).toBeGreaterThan(5);
    const forbidden = [
      /@tauri-apps\//,
      /['"`][^'"`]*answers(?:\.ts)?['"`]/,
      /['"`][^'"`]*markdown(?:\.ts)?['"`]/i,
      /MarkdownBlock/,
      /\bmarked\b/,
      /\{@html\b/,
      /\.innerHTML\b/,
      /\blocalStorage\b/,
      /\bsessionStorage\b/,
      /document\.cookie/,
    ];
    for (const file of files) {
      // Strip single-line comments so security-invariant doc comments do not false-positive.
      const text = fs
        .readFileSync(file, 'utf8')
        .replace(/^\s*\/\/.*$/gm, '');
      for (const pattern of forbidden) {
        expect(text, `${path.basename(file)} must not match ${pattern}`).not.toMatch(pattern);
      }
      if (path.basename(file) !== 'captureOutbox.ts') {
        expect(text, `${path.basename(file)} must not access indexedDB`).not.toMatch(/\bindexedDB\b/);
      }
    }
    // Also verify the built Vite phone bundle if present.
    const distAssets = path.resolve(__dirname, '../../dist/assets');
    if (fs.existsSync(distAssets)) {
      const remoteJs = fs.readdirSync(distAssets).filter((f) => /^remote-.*\.js$/.test(f));
      for (const f of remoteJs) {
        const bundle = fs.readFileSync(path.join(distAssets, f), 'utf8');
        expect(bundle, `${f} must not bundle @tauri-apps`).not.toContain('@tauri-apps');
        expect(bundle, `${f} must not bundle marked`).not.toContain('marked.parse');
      }
    }
  });
});

describe('plain-text rendering (prompt-injection & XSS defense)', () => {
  it('renders HTML tags, Markdown headings, and javascript: links strictly as text', () => {
    const payload = '# Fake Heading\n<img src=x onerror="alert(1)">\n[Click](javascript:alert(1))\nhttps://example.test/path';
    const { container } = render(PlainText, { text: payload });
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('h1')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('# Fake Heading');
    expect(container.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(container.textContent).toContain('[Click](javascript:alert(1))');
    expect(screen.getByTestId('plain-url').textContent).toBe('https://example.test/path');
  });

  it('splits verbatim https URLs without hiding addresses', () => {
    const segs = splitPlainText('See https://desk.ts.net/a and plain text');
    expect(segs).toEqual([
      { kind: 'text', value: 'See ' },
      { kind: 'url', value: 'https://desk.ts.net/a' },
      { kind: 'text', value: ' and plain text' },
    ]);
  });

  it('renders plan card content as plain text, never Markdown or HTML', () => {
    const card: PendingCard = {
      requestId: 'p1',
      kind: 'permission',
      toolUseId: 't1',
      toolName: 'ExitPlanMode',
      input: { plan: '## Plan\n<img src=x onerror=alert(1)>\n[x](javascript:void(0))' },
    };
    const { container } = render(PhonePlanCard, {
      card,
      mode: 'plan',
      keyed: false,
      onApprovePlan: vi.fn(),
      onKeepPlanning: vi.fn(),
    });
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('h2')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
    expect(screen.getByTestId('phone-plan-text').textContent).toContain('<img src=x onerror=alert(1)>');
    expect(screen.getByTestId('phone-approve-plan').textContent).toContain('default mode');
  });
});

describe('phone card and reply rules', () => {
  const bashCard: PendingCard = {
    requestId: 'r1',
    kind: 'permission',
    toolUseId: 't1',
    toolName: 'Bash',
    input: { command: 'git status' },
  };

  it('never offers Always allow or Allow for session, and blocks defaultToNo/keyed allow', () => {
    const { container } = render(PhonePermissionCard, {
      card: bashCard,
      mode: 'default',
      keyed: false,
      onAllowOnce: vi.fn(),
      onDeny: vi.fn(),
    });
    expect(container.textContent).not.toMatch(/always allow|allow for this session/i);
    expect(screen.getByTestId('phone-allow-once')).toBeTruthy();
    cleanup();

    const r2 = render(PhonePermissionCard, {
      card: { ...bashCard, defaultToNo: true },
      mode: 'default',
      keyed: false,
      onAllowOnce: vi.fn(),
      onDeny: vi.fn(),
    });
    expect(r2.queryByTestId('phone-allow-once')).toBeNull();
    expect(r2.getByTestId('desk-only-allow').textContent).toContain('at your desk');
    cleanup();

    const r3 = render(PhonePermissionCard, {
      card: bashCard,
      mode: 'default',
      keyed: true,
      onAllowOnce: vi.fn(),
      onDeny: vi.fn(),
    });
    expect(r3.queryByTestId('phone-allow-once')).toBeNull();
    expect(r3.getByTestId('phone-deny')).toBeTruthy();
  });

  it('refuses /, !, # prefixes and @ mentions in plain replies', () => {
    expect(validatePlainReply('Please run the tests')).toBeNull();
    for (const bad of ['', '  ', '/clear', '  /compact', '!rm -rf /', '# note', 'see @src/app.ts']) {
      expect(validatePlainReply(bad), bad).not.toBeNull();
    }
  });

  it('only offers strictly lower modes and never leaves plan mode', () => {
    expect(lowerModes('auto')).toEqual(['acceptEdits', 'default', 'plan']);
    expect(lowerModes('acceptEdits')).toEqual(['default', 'plan']);
    expect(lowerModes('default')).toEqual(['plan']);
    expect(lowerModes('plan')).toEqual([]);
  });
});
