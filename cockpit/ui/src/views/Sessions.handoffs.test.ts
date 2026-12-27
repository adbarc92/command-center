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

describe('the folder of a spinoff', () => {
  const folderSelect = (dialog: HTMLElement) => within(dialog).getByTestId('spinoff-folder') as HTMLSelectElement;
  const submit = (dialog: HTMLElement) => within(dialog).getByTestId('spinoff-submit') as HTMLButtonElement;

  it('is the first known one for a new task, which may be of any repo', async () => {
    await mountView();
    workbench.spinoff = { goal: 'Tidy up', body: 'Requested: reverse this decision.' };
    const dialog = await screen.findByTestId('spinoff-dialog');
    expect((within(dialog).getByTestId('spinoff-body') as HTMLTextAreaElement).value).toBe('Requested: reverse this decision.');
    expect(folderSelect(dialog).value).toBe('C:/work/alpha');
    expect(submit(dialog).disabled).toBe(false);
  });

  it('has to be chosen for a task of a repo that no folder is known of, and nothing is written before that', async () => {
    const { api } = await mountView();
    workbench.spinoff = { repo: 'owner/elsewhere', goal: 'Retry overnight lane: Importer' };
    const dialog = await screen.findByTestId('spinoff-dialog');
    expect(folderSelect(dialog).value).toBe('');
    expect(folderSelect(dialog).selectedOptions[0].textContent).toBe('Choose the folder of owner/elsewhere…');
    expect(submit(dialog).disabled).toBe(true);
    // As Enter in a field does, whatever the button says.
    await fireEvent.submit(dialog);
    await settle();
    expect(api.callsTo('handoffCreate')).toEqual([]);

    await fireEvent.change(folderSelect(dialog), { target: { value: 'C:/work/beta' } });
    expect(submit(dialog).disabled).toBe(false);
    await fireEvent.click(submit(dialog));
    await waitFor(() => expect(screen.queryByTestId('spinoff-dialog')).toBeNull());
    expect(api.callsTo('handoffCreate')).toEqual([[expect.objectContaining({ folder: 'C:/work/beta', goal: 'Retry overnight lane: Importer' })]]);
  });
});

describe('priority badges, sorting, and editing', () => {
  const rowIds = () => Array.from(document.querySelectorAll<HTMLElement>('[data-testid="handoff-row"]')).map((el) => el.dataset.handoffId);

  it('sorts by priority by default, switches to project and recent without folding, and renders priority tags', async () => {
    await mountView({
      ...world(),
      handoffs: [
        handoff({ id: 'a-none', folder: 'C:/work/Alpha', goal: 'Alpha untagged', updated: '2026-12-12', priority: null }),
        handoff({ id: 'b-p2', folder: 'C:/work/beta', goal: 'Beta med', updated: '2026-12-11', priority: 'P2' }),
        handoff({ id: 'z-p0', folder: 'C:/work/Zeta', goal: 'Zeta urgent', updated: '2026-12-09', priority: 'P0' }),
        handoff({ id: 'b-p1', folder: 'C:/work/Beta', goal: 'Beta high', updated: '2026-12-10', priority: 'P1' }),
      ],
    });

    // Priority order disagrees with project order.
    expect(rowIds()).toEqual(['z-p0', 'b-p1', 'b-p2', 'a-none']);
    expect(within(briefRow('z-p0')).getByTestId('handoff-priority-tag').textContent).toBe('P0');
    expect(within(briefRow('a-none')).queryByTestId('handoff-priority-tag')).toBeNull();

    const sort = screen.getByTestId('handoff-sort') as HTMLSelectElement;
    expect(sort.value).toBe('priority');
    // Sort control lives outside h2/[data-row] so ExplorerNav does not hijack ArrowDown on it.
    expect(sort.closest('h2')).toBeNull();
    expect(sort.closest('[data-row]')).toBeNull();
    sort.focus();
    const arrow = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
    sort.dispatchEvent(arrow);
    expect(arrow.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(sort);

    await fireEvent.change(sort, { target: { value: 'project' } });
    await settle();
    expect(rowIds()).toEqual(['a-none', 'b-p1', 'b-p2', 'z-p0']);
    expect(document.querySelectorAll('[data-testid="handoff-row"]')).toHaveLength(4);

    await fireEvent.change(sort, { target: { value: 'recent' } });
    await settle();
    expect(rowIds()).toEqual(['a-none', 'b-p2', 'b-p1', 'z-p0']);
  });

  it('updates priority from HandoffDialog and surfaces errors on failure', async () => {
    const { api } = await mountView({
      ...world(),
      handoffs: [handoff({ id: 'a', priority: 'P2' })],
      briefs: { 'docs/handoffs/a.md': BRIEF },
    });

    await fireEvent.click(within(briefRow('a')).getAllByRole('button')[0]);
    const dialog = await screen.findByRole('dialog');
    const select = within(dialog).getByTestId('handoff-priority') as HTMLSelectElement;
    expect(select.value).toBe('P2');

    await fireEvent.change(select, { target: { value: 'P0' } });
    await waitFor(() => expect(api.callsTo('handoffSetPriority')).toEqual([['C:/work/alpha', 'docs/handoffs/a.md', 'P0']]));
    expect(within(briefRow('a')).getByTestId('handoff-priority-tag').textContent).toBe('P0');

    api.handoffSetPriorityImpl = async () => {
      throw new Error('permission denied');
    };
    await fireEvent.change(select, { target: { value: 'P3' } });
    await waitFor(() => expect(within(dialog).getAllByRole('alert')[0].textContent).toMatch('Could not update priority: permission denied'));
    expect(select.value).toBe('P0');
    expect(within(briefRow('a')).getByTestId('handoff-priority-tag').textContent).toBe('P0');
  });

  it('sets priority from row context menu and passes priority from SpinoffDialog', async () => {
    const { api } = await mountView({
      ...world(),
      handoffs: [handoff({ id: 'a', priority: null })],
    });

    await fireEvent.contextMenu(briefRow('a'));
    const menu = await screen.findByRole('menu');
    // No unconfirmed Dismiss action in the right-click menu.
    expect(within(menu).queryByRole('menuitem', { name: /Dismiss/i })).toBeNull();
    await fireEvent.click(within(menu).getByRole('menuitem', { name: /Priority: P1/ }));
    await waitFor(() => expect(api.callsTo('handoffSetPriority')).toEqual([['C:/work/alpha', 'docs/handoffs/a.md', 'P1']]));
    expect(within(briefRow('a')).getByTestId('handoff-priority-tag').textContent).toBe('P1');

    // Context menu errors surface visibly rather than failing silently.
    api.handoffSetPriorityImpl = async () => {
      throw new Error('read-only fs');
    };
    await fireEvent.contextMenu(briefRow('a'));
    const menu2 = await screen.findByRole('menu');
    await fireEvent.click(within(menu2).getByRole('menuitem', { name: /Priority: P2/ }));
    await waitFor(() =>
      expect(screen.getAllByRole('alert').some((el) => /Could not update priority: read-only fs/.test(el.textContent ?? ''))).toBe(true),
    );

    workbench.spinoff = { folder: 'C:/work/alpha', goal: 'High leverage fix' };
    const spinoffDialog = await screen.findByTestId('spinoff-dialog');
    await fireEvent.change(within(spinoffDialog).getByTestId('spinoff-priority'), { target: { value: 'P0' } });
    await fireEvent.click(within(spinoffDialog).getByTestId('spinoff-submit'));
    await waitFor(() => expect(screen.queryByTestId('spinoff-dialog')).toBeNull());
    expect(api.callsTo('handoffCreate')[0][0]).toMatchObject({ goal: 'High leverage fix', priority: 'P0' });
  });
});
