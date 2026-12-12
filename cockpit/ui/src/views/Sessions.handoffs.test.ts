import { describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { pickUpPrompt } from '../lib/sessions/handoffs';
import { handoff, settle } from '../lib/sessions/testkit';
import type { PtySpawnRequest } from '../lib/sessions/types';
import { workbench } from '../lib/shell/workbench.svelte';
import { mountView, setupSessionsTests, tabs, world } from './testing/sessions-world';

// Ready to resume, in the view: the briefs agents left, what their rows say, reading one, picking it up.
setupSessionsTests();

const BRIEF = '---\ntype: handoff\nstatus: open\n---\n\n# Handoff — finish the login page\n\n## Successor next action\n\n- Run the tests.\n';

const sections = () => Array.from(document.querySelectorAll<HTMLElement>('[data-testid="section"]')).map((s) => s.dataset.section);
const briefRow = (id: string) => document.querySelector<HTMLElement>(`[data-testid="handoff-row"][data-handoff-id="${id}"]`)!;
const spawned = (api: Awaited<ReturnType<typeof mountView>>['api']) => api.callsTo('ptySpawn').map(([req]) => req as PtySpawnRequest);

describe('Ready to resume', () => {
  it('is not there when no brief is waiting', async () => {
    await mountView(world());
    expect(sections()).not.toContain('handoffs');
  });

  it('lists each brief under what is running, with its project, goal and age', async () => {
    await mountView({ ...world(), handoffs: [handoff()] });
    expect(sections().indexOf('handoffs')).toBeGreaterThan(sections().indexOf('waiting'));
    expect(sections().indexOf('handoffs')).toBeGreaterThan(sections().indexOf('running'));
    const r = briefRow('owner/alpha|a.md');
    expect(r.textContent).toMatch('Finish the login page');
    expect(r.textContent).toMatch('alpha');
    expect(r.textContent).toMatch('2 h ago');
    expect(within(r).getByRole('button', { name: 'Pick up: Finish the login page' })).toBeTruthy();
  });

  it('leaves out a brief a session still works on, and says when its session has stopped', async () => {
    await mountView({
      ...world(),
      handoffs: [
        handoff({ id: 'busy', status: 'active', claimedBy: 'other' }),
        handoff({ id: 'stopped', status: 'active', claimedBy: 'past' }),
        handoff({ id: 'unknown', status: 'active', claimedBy: 'nobody-here' }),
      ],
    });
    expect(document.querySelector('[data-handoff-id="busy"]')).toBeNull();
    expect(within(briefRow('stopped')).getByTestId('handoff-claim').textContent).toMatch('Picked up, but that session has stopped');
    expect(briefRow('unknown').dataset.claimant).toBe('gone');
    expect(within(briefRow('stopped')).getByRole('button', { name: /^Pick up anyway/ })).toBeTruthy();
  });

  it('is filtered like everything else', async () => {
    await mountView({ ...world(), handoffs: [handoff(), handoff({ id: 'b', goal: 'Port the importer' })] });
    await fireEvent.input(screen.getByLabelText('Filter sessions and folders'), { target: { value: 'importer' } });
    await settle();
    expect(document.querySelectorAll('[data-testid="handoff-row"]')).toHaveLength(1);
    expect(briefRow('b')).toBeTruthy();
  });

  it('folds away', async () => {
    await mountView({ ...world(), handoffs: [handoff()] });
    await fireEvent.click(screen.getByRole('button', { name: /Ready to resume/ }));
    expect(document.querySelector('[data-testid="handoff-row"]')).toBeNull();
    expect(sections()).toContain('handoffs');
  });
});

describe('reading a brief', () => {
  it('shows its text with Pick up as the main action', async () => {
    const { api } = await mountView({ ...world(), handoffs: [handoff()], briefs: { 'docs/handoffs/a.md': BRIEF } });
    await fireEvent.click(within(briefRow('owner/alpha|a.md')).getAllByRole('button')[0]);
    const dialog = await screen.findByRole('dialog', { name: 'Finish the login page' });
    await waitFor(() => expect(within(dialog).getByTestId('handoff-text').textContent).toMatch('Run the tests.'));
    expect(within(dialog).getByRole('heading', { name: /finish the login page/ })).toBeTruthy();
    expect(api.callsTo('handoffRead')).toEqual([['C:/work/alpha', 'docs/handoffs/a.md']]);
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Pick up' }));
  });

  it('has no warning when the default profile is Claude Code', async () => {
    await mountView({ ...world(), handoffs: [handoff()], briefs: { 'docs/handoffs/a.md': BRIEF } });
    await fireEvent.click(within(briefRow('owner/alpha|a.md')).getAllByRole('button')[0]);
    expect(within(await screen.findByRole('dialog')).queryByTestId('handoff-untold')).toBeNull();
  });

  it('warns that a profile that does not support automatic prompts is not told about the brief', async () => {
    await mountView({ ...world(), handoffs: [handoff()], briefs: { 'docs/handoffs/a.md': BRIEF }, config: { defaultProfileId: 'shell' } });
    await fireEvent.click(within(briefRow('owner/alpha|a.md')).getAllByRole('button')[0]);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('handoff-untold').textContent).toMatch(/doesn't accept a handoff prompt automatically/);
  });

  it('has no warning when the default profile is Antigravity', async () => {
    await mountView({
      ...world(),
      handoffs: [handoff()],
      briefs: { 'docs/handoffs/a.md': BRIEF },
      config: {
        defaultProfileId: 'antigravity',
        profiles: [
          {
            id: 'antigravity',
            label: 'Antigravity (Neon)',
            program: 'agy',
            newArgs: ['--model', 'gemini-4-neon-high'],
            resumeArgs: ['--conversation', '{sessionId}'],
            source: 'antigravity',
          },
        ],
      },
    });
    await fireEvent.click(within(briefRow('owner/alpha|a.md')).getAllByRole('button')[0]);
    expect(within(await screen.findByRole('dialog')).queryByTestId('handoff-untold')).toBeNull();
  });

  it('opens a file its text links to in the editor, from the brief\'s folder, and never navigates the app', async () => {
    const text = BRIEF + '\nSee [STATUS](docs/STATUS.md).\n';
    const { api } = await mountView({ ...world(), handoffs: [handoff()], briefs: { 'docs/handoffs/a.md': text } });
    await fireEvent.click(within(briefRow('owner/alpha|a.md')).getAllByRole('button')[0]);
    const dialog = await screen.findByRole('dialog');
    const link = await within(dialog).findByRole('link', { name: 'STATUS' });
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    await settle();
    expect(click.defaultPrevented).toBe(true);
    expect(api.callsTo('openInEditor')).toEqual([['docs/STATUS.md', undefined, undefined, 'C:/work/alpha']]);
  });

  it('opens a web link in its text outside the app', async () => {
    const opened: unknown[][] = [];
    const spy = vi.spyOn(window, 'open').mockImplementation(((...args: unknown[]) => (opened.push(args), null)) as typeof window.open);
    try {
      const text = BRIEF + '\nSee [the plan](https://example.com/plan).\n';
      await mountView({ ...world(), handoffs: [handoff()], briefs: { 'docs/handoffs/a.md': text } });
      await fireEvent.click(within(briefRow('owner/alpha|a.md')).getAllByRole('button')[0]);
      const link = await within(await screen.findByRole('dialog')).findByRole('link', { name: 'the plan' });
      const click = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 });
      link.dispatchEvent(click);
      await settle();
      expect(click.defaultPrevented).toBe(true);
      expect(opened).toEqual([['https://example.com/plan', '_blank', 'noopener,noreferrer']]);
    } finally {
      spy.mockRestore();
    }
  });

  it('says so when the text cannot be read', async () => {
    await mountView({ ...world(), handoffs: [handoff()] });
    await fireEvent.click(within(briefRow('owner/alpha|a.md')).getAllByRole('button')[0]);
    const dialog = await screen.findByRole('dialog');
    expect((await within(dialog).findByRole('alert')).textContent).toMatch(/Could not read the brief/);
  });
});

describe('picking up a brief', () => {
  it('from the brief: starts Claude in its folder, told to claim it, and opens the new session', async () => {
    const { api } = await mountView({ ...world(), handoffs: [handoff({ folder: 'C:/work/alpha-wt' })], briefs: { 'docs/handoffs/a.md': BRIEF } });
    await fireEvent.click(within(briefRow('owner/alpha|a.md')).getAllByRole('button')[0]);
    const dialog = await screen.findByRole('dialog');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Pick up' }));
    await settle();
    const [req] = spawned(api);
    expect(req.cwd).toBe('C:/work/alpha-wt');
    expect(req.args).toEqual(['--session-id', req.sessionId, pickUpPrompt('docs/handoffs/a.md', req.sessionId ?? null)]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(tabs().some((t) => t.dataset.tabKey === `s:${req.sessionId}`)).toBe(true);
    // Until it claims the brief, the new session counts as having it: the brief is not ready to
    // resume while that session is listed with the others.
    expect(workbench.store!.resumable[0]).toMatchObject({ status: 'active', claimedBy: req.sessionId });
    expect(document.querySelector('[data-testid="handoff-row"]')).toBeNull();
  });

  it('straight from the row', async () => {
    const { api } = await mountView({ ...world(), handoffs: [handoff()] });
    await fireEvent.click(within(briefRow('owner/alpha|a.md')).getByRole('button', { name: /^Pick up:/ }));
    await settle();
    expect(spawned(api)).toHaveLength(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows the brief with what went wrong when it cannot start', async () => {
    const { api } = await mountView({ ...world(), handoffs: [handoff()] });
    api.spawnImpl = async () => {
      throw 'claude was not found on PATH';
    };
    await fireEvent.click(within(briefRow('owner/alpha|a.md')).getByRole('button', { name: /^Pick up:/ }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(within(dialog).getAllByRole('alert')[0].textContent).toMatch('Could not pick it up: claude was not found on PATH'));
  });
});
