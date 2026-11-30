import { cleanup, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Inspector from './Inspector.svelte';
import { SessionsStore, type TabView } from './store.svelte';
import { FakeClock, fakeApi, memoryConfig, summary } from './testkit';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';

async function mount(projectDir: string, userAgent: string) {
  vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(userAgent);
  const s = summary({ id: 'past', projectDir });
  const store = new SessionsStore({ api: fakeApi({ sessions: [s] }), clock: new FakeClock(), config: memoryConfig().store });
  const tab: TabView = { kind: 'session', key: 's:past', sessionId: 'past', title: 'T', summary: s, pty: null };
  return render(Inspector, { props: { store, tab, onhide: () => {}, onend: () => {}, onresume: () => {} } }).container;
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