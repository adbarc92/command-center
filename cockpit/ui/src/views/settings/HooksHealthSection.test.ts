import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import HooksHealthSection, { type HooksHealthReport } from './HooksHealthSection.svelte';
import { settle } from '../../lib/sessions/testkit';

afterEach(cleanup);

describe('Settings → Claude session hooks (O10)', () => {
  it('shows a healthy summary when all hooks pass', async () => {
    const check = vi.fn<() => Promise<HooksHealthReport>>().mockResolvedValue({
      settingsPath: 'C:/Users/dev/.claude/settings.json',
      checkedHooks: 3,
      issues: [],
    });

    render(HooksHealthSection, { props: { check } });
    await settle();

    expect(check).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('hooks-health-status').textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'All 3 Claude session hooks look healthy.',
    );
    expect(screen.queryByTestId('hooks-health-issues')).toBeNull();
    expect(screen.getByTestId('hooks-health-path').textContent?.trim()).toBe('C:/Users/dev/.claude/settings.json');
  });

  it('lists each failing hook with its problem and fix hint, and re-checks on click', async () => {
    const broken: HooksHealthReport = {
      settingsPath: 'C:/Users/dev/.claude/settings.json',
      checkedHooks: 2,
      issues: [
        {
          event: 'Stop',
          command: 'pwsh.exe -NoProfile -File C:/Users/dev/.claude/hooks/timer.ps1',
          problem: 'Command contains spaces alongside an empty "args" array.',
          fixHint: 'Split arguments into "args" or remove "args".',
        },
        {
          event: 'SessionStart',
          command: 'C:/Users/dev/.claude/hooks/missing.ps1',
          problem: 'Hook target does not exist on disk.',
          fixHint: 'Update the path in ~/.claude/settings.json.',
        },
      ],
    };
    const healthy: HooksHealthReport = {
      settingsPath: 'C:/Users/dev/.claude/settings.json',
      checkedHooks: 2,
      issues: [],
    };
    const check = vi.fn<() => Promise<HooksHealthReport>>().mockResolvedValueOnce(broken).mockResolvedValueOnce(healthy);

    render(HooksHealthSection, { props: { check } });
    await settle();

    const rows = screen.getAllByTestId('hooks-health-issue');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByTestId('hooks-health-problem').textContent).toContain('empty "args"');
    expect(within(rows[0]).getByTestId('hooks-health-hint').textContent).toContain('Split arguments');
    expect(within(rows[1]).getByTestId('hooks-health-problem').textContent).toContain('does not exist');

    await fireEvent.click(screen.getByTestId('hooks-health-recheck'));
    await settle();

    expect(check).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('hooks-health-status').textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'All 2 Claude session hooks look healthy.',
    );
  });

  it('invokes hooks_health_check via Tauri when no custom check prop is given', async () => {
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === 'hooks_health_check') {
        return {
          settingsPath: 'C:/Users/dev/.claude/settings.json',
          checkedHooks: 1,
          issues: [],
        } satisfies HooksHealthReport;
      }
      throw new Error(`unexpected command: ${cmd}`);
    });
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke };
    try {
      render(HooksHealthSection);
      await settle();
      expect(invoke).toHaveBeenCalledWith('hooks_health_check', {}, undefined);
      expect(screen.getByTestId('hooks-health-status').textContent?.replace(/\s+/g, ' ').trim()).toBe(
        'All 1 Claude session hook looks healthy.',
      );
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    }
  });

  it('reports an error cleanly when the health check rejects', async () => {
    const check = vi.fn<() => Promise<HooksHealthReport>>().mockRejectedValue(new Error('permission denied'));
    render(HooksHealthSection, { props: { check } });
    await settle();

    expect(screen.getByTestId('hooks-health-error').textContent).toContain('permission denied');
  });
});
