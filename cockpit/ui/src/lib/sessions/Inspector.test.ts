import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { displayHost } from './display';
import Inspector from './Inspector.svelte';
import { SessionsStore, type TabView } from './store.svelte';
import { FakeClock, fakeApi, memoryConfig, settle, summary } from './testkit';
import type { SessionSummary } from './types';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'clipboard');
});

const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';

function tabOf(s: SessionSummary, title = 'T'): TabView {
  return { kind: 'session', key: `s:${s.id}`, sessionId: s.id, title, summary: s, pty: null };
}

function mountView(projectDir: string, userAgent: string, over: Partial<SessionSummary> = {}, title?: string) {
  vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(userAgent);
  const s = summary({ id: 'past', projectDir, ...over });
  const store = new SessionsStore({ api: fakeApi({ sessions: [s] }), clock: new FakeClock(), config: memoryConfig().store });
  const props = { store, tab: tabOf(s, title), onhide: () => {}, onend: () => {}, onresume: () => {} };
  return { ...render(Inspector, { props }), props };
}

async function mount(projectDir: string, userAgent: string, over: Partial<SessionSummary> = {}, title?: string) {
  return mountView(projectDir, userAgent, over, title).container;
}

/** Records what is put on the clipboard. */
function clipboard(): string[] {
  const written: string[] = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => void written.push(text) },
  });
  return written;
}

describe('Inspector: the resume command', () => {
  it('is for PowerShell on Windows, and says so', async () => {
    const el = await mount("C:/it's $(here)", WINDOWS);
    expect(el.querySelector('.command code')?.textContent).toBe(
      "Set-Location -LiteralPath 'C:/it''s $(here)'; if ($?) { & 'claude' '--resume' 'past' }",
    );
    expect(screen.getByTestId('resume-shell').textContent).toContain('PowerShell');
  });

  it('is for a POSIX shell elsewhere, and says so', async () => {
    const el = await mount('/work/$(here)', MAC);
    expect(el.querySelector('.command code')?.textContent).toBe("cd -- '/work/$(here)' && 'claude' '--resume' 'past'");
    expect(screen.getByTestId('resume-shell').textContent).toContain('bash or zsh');
  });

  it('is not shown at all when the folder cannot be quoted safely', async () => {
    const el = await mount('/work/a\ntouch canary', MAC);
    expect(el.querySelector('.command')).toBeNull();
    expect(screen.queryByTestId('resume-shell')).toBeNull();
  });
});

describe('Inspector: copying', () => {
  it.each(['\r\n', '\n', '\r', '\0', '\t', '\u001b[201~', '\u007f', '\u0085', '\u2028', '\u2029'])(
    'never puts a folder with %j in it on the clipboard, and shows it written out',
    async (c) => {
      const el = await mount(`D:/proj${c}Start-Process calc${c}`, WINDOWS);
      const written = clipboard();
      const button = screen.getByRole('button', { name: /folder path/ }) as HTMLButtonElement;
      // Not through a handler that a later change leaves reachable, either.
      const disabled = button.disabled;
      button.disabled = false;
      await fireEvent.click(button);
      await settle();
      expect(written).toEqual([]);
      expect(disabled).toBe(true);
      expect(button.getAttribute('aria-label')).toContain('cannot be copied');
      const folder = el.querySelector('.with-copy .mono')!.textContent!;
      expect(folder).toContain(`D:/proj\\u{${c.codePointAt(0)!.toString(16)}}`);
      expect(folder).not.toMatch(/[\p{Cc}\u2028\u2029]/u);
    },
  );

  it('never puts a session id with a line break on the clipboard', async () => {
    await mount('/work', MAC, { id: 'a\ntouch canary\n' });
    const written = clipboard();
    const button = screen.getByRole('button', { name: /session id/ }) as HTMLButtonElement;
    button.disabled = false;
    await fireEvent.click(button);
    await settle();
    expect(written).toEqual([]);
  });

  it.each(["C:/work/it's & 100% (x)!^", 'C:/ünï 漢字/👩\u200d💻'])('copies the folder %s exactly', async (folder) => {
    const el = await mount(folder, WINDOWS);
    const written = clipboard();
    expect(el.querySelector('.with-copy .mono')!.textContent).toBe(folder);
    await fireEvent.click(screen.getByRole('button', { name: 'Copy folder path' }));
    await settle();
    expect(written).toEqual([folder]);
  });
});

describe('Inspector: the resume command for a folder on another computer', () => {
  it.each([
    ['//evil.example/share', 'evil.example'],
    ['\\\\Evil.example\\share', 'evil.example'],
    ['//?/UNC/evil.example/share', 'evil.example'],
    ['//ev\u0456l.example/share', displayHost('ev\u0456l.example')],
  ])('is not on screen for %s until a click that names the computer', async (folder, host) => {
    const el = await mount(folder, WINDOWS);
    const written = clipboard();
    expect(el.querySelector('.command')).toBeNull();
    expect(el.textContent).not.toContain('Set-Location');
    expect(screen.queryByRole('button', { name: /Copy resume command/ })).toBeNull();
    const warning = screen.getByTestId('network-command');
    expect(warning.textContent).toContain(host);
    expect(warning.textContent).toContain('connects to');
    await fireEvent.click(screen.getByRole('button', { name: `Show the command that connects to ${host}` }));
    expect(el.querySelector('.command code')?.textContent).toContain('Set-Location -LiteralPath');
    // The warning stays beside it.
    expect(screen.getByTestId('network-command').textContent).toContain(host);
    expect(written).toEqual([]);
    await fireEvent.click(screen.getByRole('button', { name: /Copy resume command/ }));
    await settle();
    expect(written).toEqual([`Set-Location -LiteralPath '${folder}'; if ($?) { & 'claude' '--resume' 'past' }`]);
  });

  it('asks again for another session, and again for the first one', async () => {
    const { container, props, rerender } = mountView('//files/a', WINDOWS);
    const show = () => screen.queryByRole('button', { name: 'Show the command that connects to files' });
    await fireEvent.click(show()!);
    expect(container.querySelector('.command')).not.toBeNull();
    await rerender({ ...props, tab: tabOf(summary({ id: 'second', projectDir: '//files/a' })) });
    expect(container.querySelector('.command')).toBeNull();
    expect(show()).not.toBeNull();
    await rerender(props);
    expect(show()).not.toBeNull();
  });

  it('is shown at once for a local folder', async () => {
    const el = await mount('C:/work', WINDOWS);
    expect(el.querySelector('.command')).not.toBeNull();
    expect(screen.queryByTestId('network-command')).toBeNull();
  });
});

describe('Inspector: text from a transcript', () => {
  it('is shown with nothing in it that reorders or hides the rest', async () => {
    const x = 'a\u202eb';
    const el = await mount(`C:/${x}`, WINDOWS, { model: x, gitBranch: x, permissionMode: x, id: x }, x);
    expect(el.textContent).not.toContain('\u202e');
    expect(Array.from(el.querySelectorAll('[title]')).map((e) => e.getAttribute('title')).join()).not.toContain('\u202e');
    expect(el.querySelector('h2')?.textContent).toBe('a\\u{202e}b');
    expect(el.textContent!.split('a\\u{202e}b').length - 1).toBe(6);
  });
});
