import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import Fleet from './Fleet.svelte';
import * as api from '../lib/api';
import { fleet } from '../lib/store.svelte';
import { fleetControl } from '../lib/shell/fleetControl.svelte';
import { newUnit } from '../lib/fleet';
import type { Phase } from '../lib/types';

// The Fleet view on its own, against the shared `fleet` store with the network stubbed.
// The mission form, unit list and unit detail used to live inline in App.svelte; what they
// did there is pinned here.

const HEALTH = { docker: true, anthropic_key: false, version: '0.1.0' };

function seed(id: string, phase: Phase, task = 'add sum') {
  const u = newUnit(id, task, 'T1');
  u.phase = phase;
  fleet.units[id] = u;
  fleet.order = [...fleet.order, id];
  return u;
}

/** The store as it is once the daemon has been started and has answered. */
function running() {
  fleet.started = true;
  fleet.daemon = HEALTH;
}

beforeEach(() => {
  vi.spyOn(api, 'health').mockRejectedValue(new Error('no daemon in test'));
  vi.spyOn(api, 'listUnits').mockResolvedValue([]);
  vi.spyOn(api, 'sendCommand').mockResolvedValue(200);
  vi.spyOn(api, 'openStream').mockReturnValue({ close() {} } as unknown as WebSocket);
  fleet.units = {};
  fleet.order = [];
  fleet.selectedId = null;
  fleet.pendingLaunch = null;
  fleet.daemon = null;
  fleet.started = false;
  fleetControl.startError = null;
  fleetControl.launchError = null;
});

afterEach(() => {
  cleanup();
  fleet.dispose();
  vi.restoreAllMocks();
});

describe('Fleet view, engine off', () => {
  it('explains what the fleet engine is, that it is off by default, and offers to start it', async () => {
    const { getByTestId, queryByTestId } = render(Fleet);
    const text = getByTestId('fleet-empty').textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('optional job runner');
    expect(text).toContain('drives Claude Code in disposable Docker containers under spend caps');
    expect(text).toContain('opens a pull request');
    expect(text).toContain('off by default');
    expect(getByTestId('fleet-start').textContent).toContain('Start fleet daemon');
    expect(queryByTestId('fleet-launch')).toBeNull(); // no form until it runs
  });

  it('looks for a hand-run daemon once when first opened, and never polls', async () => {
    render(Fleet);
    await waitFor(() => expect(api.health).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(api.health).toHaveBeenCalledTimes(1);
    expect(fleet.started).toBe(false);
  });

  it('connects without the button when a daemon is already reachable', async () => {
    vi.mocked(api.health).mockResolvedValue(HEALTH);
    const { getByTestId } = render(Fleet);
    await waitFor(() => expect(getByTestId('fleet-launch')).not.toBeNull());
    expect(fleet.started).toBe(true);
  });

  it('shows why starting failed, next to the button, and lets the operator try again', async () => {
    const { getByTestId } = render(Fleet);
    await fireEvent.click(getByTestId('fleet-start'));
    const error = await waitFor(() => getByTestId('fleet-start-error'));
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toContain('No fleet daemon is answering');
    expect(getByTestId('fleet-start').hasAttribute('disabled')).toBe(false);

    vi.mocked(api.health).mockResolvedValue(HEALTH);
    await fireEvent.click(getByTestId('fleet-start'));
    await waitFor(() => expect(getByTestId('fleet-launch')).not.toBeNull());
  });

  it('does not look for a daemon while it is mounted but not in front', async () => {
    render(Fleet, { props: { active: false } });
    await new Promise((r) => setTimeout(r, 20));
    expect(api.health).not.toHaveBeenCalled();
  });
});

describe('Fleet view, engine running', () => {
  it('shows the stats and the health badges in its header', () => {
    running();
    seed('u1', 'building');
    seed('u2', 'needs_human');
    seed('u3', 'done');
    fleet.units['u1'].cost = 1.5;
    const { getByTestId } = render(Fleet);

    const stats = getByTestId('fleet-stats').textContent ?? '';
    expect(stats).toContain('1 running');
    expect(stats).toContain('1 needs you');
    expect(stats).toContain('3 units');
    expect(stats).toContain('$1.50 spent');

    expect(getByTestId('health-docker').textContent).toContain('Docker ready');
    expect(getByTestId('health-docker').getAttribute('data-tone')).toBe('ok');
    expect(getByTestId('health-key').textContent).toContain('API key missing');
    expect(getByTestId('health-key').getAttribute('data-tone')).toBe('error');
    expect(getByTestId('health-daemon').getAttribute('data-tone')).toBe('ok');
  });

  it('says the daemon is unreachable, calmly, when a started fleet has no health', () => {
    fleet.started = true;
    const { getByTestId, getByLabelText } = render(Fleet);
    expect(getByTestId('health-daemon').textContent).toContain('Daemon unreachable');
    expect(getByTestId('health-docker').hasAttribute('data-tone')).toBe(false); // unknown, not an error
    expect(getByLabelText('Retry the connection to the fleet daemon')).not.toBeNull();
  });

  it('lists units with a plain-word phase and selects one on click', async () => {
    running();
    seed('u1', 'building', 'first task');
    seed('u2', 'needs_human', 'second task');
    const { getAllByTestId, getByTestId } = render(Fleet);

    const rows = getAllByTestId('unit-row');
    expect(rows.map((r) => r.getAttribute('data-unit-id'))).toEqual(['u1', 'u2']);
    expect(rows[0].textContent).toContain('Building');
    expect(rows[1].textContent).toContain('Needs you');
    expect(rows[0].querySelector('.ui-dot')?.getAttribute('data-tone')).toBe('working');
    expect(rows[1].querySelector('.ui-dot')?.getAttribute('data-tone')).toBe('waiting');

    await fireEvent.click(rows[1]);
    expect(fleet.selectedId).toBe('u2');
    expect(rows[1].getAttribute('aria-current')).toBe('true');
    expect(rows[0].hasAttribute('aria-current')).toBe(false);
    expect(getByTestId('unit-phase').textContent).toContain('Needs you');
  });

  it('marks a unit that is waiting for a slot or rate limited', () => {
    running();
    seed('u1', 'queued').awaitingSlot = true;
    seed('u2', 'building').rateLimited = true;
    const { getAllByTestId } = render(Fleet);
    const [a, b] = getAllByTestId('unit-row');
    expect(a.textContent).toContain('Waiting for a slot');
    expect(b.textContent).toContain('Rate limited');
  });

  // The enable rules of the four commands, exactly as they were in App.svelte.
  const RULES: Array<[Phase, { Resume: boolean; 'Ship PR': boolean; Halt: boolean; Abandon: boolean }]> = [
    ['building', { Resume: false, 'Ship PR': false, Halt: true, Abandon: true }],
    ['needs_human', { Resume: true, 'Ship PR': true, Halt: false, Abandon: true }],
    ['halted', { Resume: true, 'Ship PR': false, Halt: false, Abandon: true }],
    ['awaiting_oracle_approval', { Resume: false, 'Ship PR': false, Halt: false, Abandon: true }],
    ['done', { Resume: false, 'Ship PR': false, Halt: false, Abandon: false }],
    ['failed', { Resume: false, 'Ship PR': false, Halt: false, Abandon: false }],
  ];
  for (const [phase, rule] of RULES) {
    it(`enables the right commands for a unit that is ${phase}`, () => {
      running();
      seed('u1', phase);
      fleet.selectedId = 'u1';
      const { getByRole } = render(Fleet);
      for (const [name, enabled] of Object.entries(rule)) {
        const button = getByRole('button', { name }) as HTMLButtonElement;
        expect(button.disabled, `${name} while ${phase}`).toBe(!enabled);
      }
    });
  }

  it('sends a command for the selected unit', async () => {
    running();
    seed('u9', 'building');
    fleet.selectedId = 'u9';
    const { getByRole } = render(Fleet);
    await fireEvent.click(getByRole('button', { name: 'Halt' }));
    expect(api.sendCommand).toHaveBeenCalledWith('u9', 'halt');
  });

  it('shows a waiting-for-approval note but no approve or reject button of its own', () => {
    running();
    seed('u1', 'awaiting_oracle_approval');
    fleet.selectedId = 'u1';
    const { getByTestId, queryByRole } = render(Fleet);
    expect(getByTestId('awaiting-approval-indicator').textContent).toContain('approve the tests');
    // Approval is a host-authority action: its buttons live in the shell's overlay only.
    expect(queryByRole('button', { name: /approve/i })).toBeNull();
    expect(queryByRole('button', { name: /reject/i })).toBeNull();
  });

  it('shows the unit’s block reason, error, frozen tests, findings and pull request', () => {
    running();
    const u = seed('u1', 'needs_human');
    u.blocked = 'cost cap reached';
    u.error = 'build: exit 1';
    u.oracleFiles = ['test/sum.test.js'];
    u.findings = [{ round: 2, title: 'missing null check', severity: 'minor', resolved: false }];
    u.pr = 'https://example.test/pr/1';
    fleet.selectedId = 'u1';
    const { getByTestId, getByText } = render(Fleet);

    expect(getByTestId('unit-blocked').textContent).toContain('cost cap reached');
    expect(getByTestId('unit-error').textContent).toContain('build: exit 1');
    expect(getByText('test/sum.test.js')).not.toBeNull();
    expect(getByText(/missing null check/)).not.toBeNull();
    const link = getByText('Open pull request').closest('a')!;
    expect(link.getAttribute('href')).toBe('https://example.test/pr/1');
    expect(link.getAttribute('target')).toBe('_blank');
  });

  it('keeps the newest log line in view as lines arrive', async () => {
    running();
    seed('u1', 'building');
    fleet.selectedId = 'u1';
    const { getByTestId } = render(Fleet);
    const log = getByTestId('unit-log');
    Object.defineProperty(log, 'scrollHeight', { configurable: true, get: () => 480 });

    fleet.onEvt('u1', { unit_id: 'u1', seq: 1, event: { type: 'log', stream: 'agent', line: 'hello' } });
    flushSync();
    expect(log.textContent).toContain('hello');
    expect(log.scrollTop).toBe(480);
  });

  it('starts a demo unit straight away', async () => {
    running();
    const create = vi.spyOn(api, 'createMission').mockResolvedValue('new1');
    const { getByTestId, getByLabelText } = render(Fleet);
    await fireEvent.input(getByLabelText('Task'), { target: { value: 'do the thing' } });
    expect(getByTestId('fleet-launch').textContent).toContain('Start demo unit');
    await fireEvent.click(getByTestId('fleet-launch'));

    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create).toHaveBeenCalledWith({ task: 'do the thing', tier: 't1', mode: 'demo', min_review_rounds: 2 });
    expect(fleet.pendingLaunch).toBeNull();
    await waitFor(() => expect(fleet.selectedId).toBe('new1'));
  });

  it('only stages a real unit for the approval overlay; nothing is sent', async () => {
    running();
    const create = vi.spyOn(api, 'createMission').mockResolvedValue('new2');
    const { getByTestId, getByLabelText } = render(Fleet);
    await fireEvent.click(getByLabelText('Real'));
    await fireEvent.click(getByLabelText('T3'));
    expect(getByTestId('real-mode-note').textContent).toContain('spends real money');
    expect(getByTestId('fleet-launch').textContent).toContain('Start real unit');
    await fireEvent.click(getByTestId('fleet-launch'));

    expect(create).not.toHaveBeenCalled();
    expect(fleet.pendingLaunch).toMatchObject({ mode: 'real', tier: 't3', min_review_rounds: 2 });
  });

  it('will not start a unit with a blank task', async () => {
    running();
    const { getByTestId, getByLabelText } = render(Fleet);
    await fireEvent.input(getByLabelText('Task'), { target: { value: '   ' } });
    expect((getByTestId('fleet-launch') as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows a failed launch on the form', async () => {
    running();
    vi.spyOn(api, 'createMission').mockRejectedValue(new Error('create mission failed: 500 boom'));
    const { getByTestId } = render(Fleet);
    await fireEvent.click(getByTestId('fleet-launch'));
    const error = await waitFor(() => getByTestId('fleet-launch-error'));
    expect(error.textContent).toContain('The unit was not started: create mission failed: 500 boom.');
  });

  it('offers a way forward when there are no units and none is selected', () => {
    running();
    const { getByTestId } = render(Fleet);
    expect(getByTestId('fleet-no-units').textContent).toContain('start a demo unit');
    expect(getByTestId('fleet-no-selection').textContent).toContain('Select a unit');
  });

  it('refreshes health and units when it comes back to the front, but not on first show', async () => {
    running();
    const { rerender } = render(Fleet, { props: { active: true } });
    await new Promise((r) => setTimeout(r, 10));
    expect(api.health).not.toHaveBeenCalled(); // already running: nothing to probe

    await rerender({ active: false });
    await rerender({ active: true });
    await waitFor(() => expect(api.health).toHaveBeenCalledTimes(1));
    expect(api.listUnits).toHaveBeenCalledTimes(1);
  });
});
