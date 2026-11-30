import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, within } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import Settings from './Settings.svelte';
import { AppConfigStore, appConfig, defaultConfig } from '../lib/config.svelte';
import { settle } from '../lib/sessions/testkit';
import type { AppConfig } from '../lib/sessions/types';

// The app has one config store, which is read from once; a test of a failed read brings its own.
const stand = vi.hoisted(() => ({ config: null as unknown }));
vi.mock('../lib/config.svelte', async (original) => {
  const real = await original<typeof import('../lib/config.svelte')>();
  return { ...real, get appConfig() { return stand.config ?? real.appConfig; } };
});

// Settings is a form over the shared `appConfig` store: every change goes through
// `appConfig.update`, so these tests act on the form and read `appConfig.value`.

/** Type into a field and leave it, as an operator would (fields commit on `change`). */
async function type(el: HTMLElement, value: string) {
  await fireEvent.input(el, { target: { value } });
  await fireEvent.change(el);
}

beforeEach(() => {
  localStorage.clear();
  appConfig.value = defaultConfig();
  appConfig.loaded = true;
  appConfig.error = null;
});

afterEach(async () => {
  cleanup();
  await appConfig.flush(); // settle the debounced save so it cannot land in the next test
});

describe('Settings: loading and errors', () => {
  it('shows no form until the saved config has been read', () => {
    appConfig.loaded = false;
    const { getByTestId, queryByTestId } = render(Settings);
    expect(getByTestId('settings-loading')).not.toBeNull();
    expect(queryByTestId('profiles')).toBeNull();
  });

  it('shows the config store’s error, and says once that changes save by themselves', () => {
    appConfig.error = 'Could not save settings: disk full';
    const { getByTestId, getAllByText } = render(Settings);
    const error = getByTestId('settings-error');
    expect(error.textContent).toContain('Could not save settings: disk full');
    expect(error.getAttribute('role')).toBe('alert');
    expect(getAllByText('Changes are saved automatically.')).toHaveLength(1);
  });

  it('groups the form under sentence-case headings', () => {
    const { getAllByRole } = render(Settings);
    expect(getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['Launch profiles', 'Appearance', 'Holding keys', 'Keyboard']);
  });
});

describe('Settings: launch profiles', () => {
  it('lists the profiles, marks the default, and explains the placeholders', () => {
    const { getAllByTestId, getByTestId } = render(Settings);
    const rows = getAllByTestId('profile');
    expect(rows.map((r) => r.getAttribute('data-profile-id'))).toEqual(['claude', 'shell']);
    expect(within(rows[0]).getByTestId('profile-default-badge')).not.toBeNull();
    expect(within(rows[1]).queryByTestId('profile-default-badge')).toBeNull();
    expect(rows[0].textContent).toContain('claude');
    expect(rows[1].textContent).toContain('default shell');

    const section = getByTestId('profiles').closest('section')!;
    expect(section.textContent).toContain('{sessionId}');
    expect(section.textContent).toContain('{cwd}');
  });

  it('adds a profile, splitting each argument line shell-style', async () => {
    const { getByTestId } = render(Settings);
    await fireEvent.click(getByTestId('profile-add'));
    const form = within(getByTestId('profile-add-form'));
    expect((form.getByTestId('profile-add-save') as HTMLButtonElement).disabled).toBe(true); // needs a name

    await type(form.getByTestId('profile-name'), 'Codex');
    await type(form.getByTestId('profile-program'), 'codex');
    await type(form.getByTestId('profile-new-args'), '--cd "{cwd}" --title "my session"');
    await type(form.getByTestId('profile-resume-args'), 'resume {sessionId}');
    await fireEvent.click(form.getByTestId('profile-add-save'));

    const added = appConfig.value.profiles.at(-1)!;
    expect(added).toMatchObject({
      id: 'codex',
      label: 'Codex',
      program: 'codex',
      newArgs: ['--cd', '{cwd}', '--title', 'my session'],
      resumeArgs: ['resume', '{sessionId}'],
      source: null,
    });
    expect(appConfig.value.defaultProfileId).toBe('claude'); // adding does not change the default
  });

  it('never creates a duplicate id, even for a repeated name', async () => {
    const { getByTestId } = render(Settings);
    for (let i = 0; i < 2; i++) {
      await fireEvent.click(getByTestId('profile-add'));
      const form = within(getByTestId('profile-add-form'));
      await type(form.getByTestId('profile-name'), 'Claude');
      await fireEvent.click(form.getByTestId('profile-add-save'));
    }
    const ids = appConfig.value.profiles.map((p) => p.id);
    expect(ids).toEqual(['claude', 'shell', 'claude-2', 'claude-3']);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('cancels an add without changing anything', async () => {
    const { getByTestId, getByText, queryByTestId } = render(Settings);
    await fireEvent.click(getByTestId('profile-add'));
    await type(within(getByTestId('profile-add-form')).getByTestId('profile-name'), 'Nope');
    await fireEvent.click(getByText('Cancel'));
    expect(queryByTestId('profile-add-form')).toBeNull();
    expect(appConfig.value.profiles).toHaveLength(2);
  });

  it('edits a profile in place; each field saves when it is left', async () => {
    const { getAllByTestId } = render(Settings);
    const row = within(getAllByTestId('profile')[0]);
    await fireEvent.click(row.getByTestId('profile-edit'));
    expect(row.getByTestId('profile-edit').getAttribute('aria-expanded')).toBe('true');
    expect((row.getByTestId('profile-new-args') as HTMLInputElement).value).toBe('--session-id {sessionId}');
    expect((row.getByTestId('profile-source') as HTMLSelectElement).value).toBe('claude-code');

    await type(row.getByTestId('profile-new-args'), '--session-id {sessionId} --model "opus plan"');
    expect(appConfig.value.profiles[0].newArgs).toEqual(['--session-id', '{sessionId}', '--model', 'opus plan']);

    await type(row.getByTestId('profile-name'), 'Claude');
    expect(appConfig.value.profiles[0].label).toBe('Claude');
    expect(appConfig.value.profiles[0].id).toBe('claude'); // the id is fixed
  });

  it('reads a blank resume line as "cannot resume" and a blank program as the default shell', async () => {
    const { getAllByTestId } = render(Settings);
    const row = within(getAllByTestId('profile')[0]);
    await fireEvent.click(row.getByTestId('profile-edit'));
    await type(row.getByTestId('profile-resume-args'), '  ');
    await type(row.getByTestId('profile-program'), '');
    await fireEvent.change(row.getByTestId('profile-source'), { target: { value: '' } });

    expect(appConfig.value.profiles[0].resumeArgs).toBeNull();
    expect(appConfig.value.profiles[0].program).toBe('');
    expect(appConfig.value.profiles[0].source).toBeNull();
  });

  it('does not save a blank name; the stored one comes back', async () => {
    const { getAllByTestId } = render(Settings);
    const row = within(getAllByTestId('profile')[0]);
    await fireEvent.click(row.getByTestId('profile-edit'));
    const name = row.getByTestId('profile-name') as HTMLInputElement;
    await type(name, '   ');
    expect(appConfig.value.profiles[0].label).toBe('Claude Code');
    flushSync();
    expect(name.value).toBe('Claude Code');
  });

  it('chooses the default with the row’s radio', async () => {
    const { getAllByTestId } = render(Settings);
    const shell = within(getAllByTestId('profile')[1]);
    const radio = shell.getByTestId('profile-default') as HTMLInputElement;
    expect(radio.getAttribute('aria-label')).toBe('Start new sessions with Terminal');
    await fireEvent.click(radio);
    expect(appConfig.value.defaultProfileId).toBe('shell');
    flushSync();
    expect(shell.getByTestId('profile-default-badge')).not.toBeNull();
  });

  it('will not delete the default profile, and says how to', () => {
    const { getAllByTestId, getByText } = render(Settings);
    const del = within(getAllByTestId('profile')[0]).getByTestId('profile-delete') as HTMLButtonElement;
    expect(del.disabled).toBe(true);
    expect(del.getAttribute('title')).toContain('Choose another default first');
    expect(getByText(/To delete it, choose another default first/)).not.toBeNull();
  });

  it('deletes another profile only after the operator confirms', async () => {
    const { getAllByTestId, getByText, queryByTestId } = render(Settings);
    const row = within(getAllByTestId('profile')[1]);
    await fireEvent.click(row.getByTestId('profile-delete'));
    expect(appConfig.value.profiles).toHaveLength(2); // asking is not deleting

    await fireEvent.click(getByText('Keep it'));
    expect(queryByTestId('profile-delete-confirm')).toBeNull();
    expect(appConfig.value.profiles).toHaveLength(2);

    await fireEvent.click(row.getByTestId('profile-delete'));
    await fireEvent.click(row.getByTestId('profile-delete-yes'));
    expect(appConfig.value.profiles.map((p) => p.id)).toEqual(['claude']);
  });

  it('lets the old default be deleted once another is chosen', async () => {
    const { getAllByTestId } = render(Settings);
    await fireEvent.click(within(getAllByTestId('profile')[1]).getByTestId('profile-default'));
    flushSync();
    const claude = within(getAllByTestId('profile')[0]);
    expect((claude.getByTestId('profile-delete') as HTMLButtonElement).disabled).toBe(false);
    await fireEvent.click(claude.getByTestId('profile-delete'));
    await fireEvent.click(claude.getByTestId('profile-delete-yes'));
    expect(appConfig.value.profiles.map((p) => p.id)).toEqual(['shell']);
    expect(appConfig.value.defaultProfileId).toBe('shell');
  });
});

describe('Settings: saving', () => {
  it('saves through the config store shortly after a change, with no Save button', async () => {
    const { getAllByTestId, queryByRole } = render(Settings);
    expect(queryByRole('button', { name: /^save/i })).toBeNull();
    await fireEvent.click(within(getAllByTestId('profile')[1]).getByTestId('profile-default'));
    await appConfig.flush();
    expect(JSON.parse(localStorage.getItem('command-center.config')!).defaultProfileId).toBe('shell');
  });
});

describe('Settings: a config that is read after all, after a failure', () => {
  afterEach(() => {
    stand.config = null;
  });

  const claude = {
    id: 'claude',
    label: 'Agent',
    program: 'C:/tools/agent.cmd',
    newArgs: ['--model', 'x', '--session-id', '{sessionId}'],
    resumeArgs: ['--model', 'x', '--resume', '{sessionId}'],
    source: 'claude-code',
  };
  const shell = { id: 'shell', label: 'My shell', program: 'C:/tools/shell.exe', newArgs: ['-l'], resumeArgs: null, source: null };
  const real: AppConfig = { ...defaultConfig(), profiles: [claude, shell] };

  async function unread(route: 'retry' | 'automatic') {
    let fail = true;
    const sets: AppConfig[] = [];
    const store = new AppConfigStore(
      {
        get: async () => {
          if (fail) throw new Error('half-written');
          return structuredClone(real);
        },
        set: async (config) => void sets.push(structuredClone(config)),
      },
      0,
      route === 'automatic' ? [30] : [],
    );
    stand.config = store;
    await store.load();
    expect(store.readFailed).toBe(true);
    const recover = async () => {
      fail = false;
      if (route === 'retry') await store.retry();
      else await vi.waitFor(() => expect(store.readFailed).toBe(false));
    };
    return { store, sets, recover };
  }

  for (const route of ['retry', 'automatic'] as const) {
    it(`closes a form filled from the defaults, which then saves nothing (${route})`, async () => {
      const { store, sets, recover } = await unread(route);
      const { getAllByTestId, queryByTestId } = render(Settings);
      const row = within(getAllByTestId('profile')[0]);
      await fireEvent.click(row.getByTestId('profile-edit'));
      const program = row.getByTestId('profile-program') as HTMLInputElement;
      expect(program.value).toBe('claude');
      // Half typed when it happens; a browser may still report the change as the field goes.
      await fireEvent.input(program, { target: { value: 'claude-2' } });
      await recover();
      await fireEvent.change(program);
      await settle();
      expect(queryByTestId('profile-form')).toBeNull();
      expect(store.value.profiles).toEqual(real.profiles);
      for (const saved of sets) expect(saved.profiles).toEqual(real.profiles);

      // Opened again, it is the saved profile that is edited.
      await fireEvent.click(row.getByTestId('profile-edit'));
      expect((row.getByTestId('profile-program') as HTMLInputElement).value).toBe('C:/tools/agent.cmd');
      await type(row.getByTestId('profile-name'), 'Renamed');
      await store.flush();
      expect(sets.at(-1)!.profiles).toEqual([{ ...claude, label: 'Renamed' }, shell]);
    });

    it(`withdraws the question whether to delete a profile (${route})`, async () => {
      const { store, sets, recover } = await unread(route);
      const { getAllByTestId, queryByTestId } = render(Settings);
      const row = within(getAllByTestId('profile')[1]);
      await fireEvent.click(row.getByTestId('profile-delete'));
      expect(row.getByTestId('profile-delete-confirm').textContent).toContain('Terminal');
      await recover();
      await settle();
      expect(queryByTestId('profile-delete-confirm')).toBeNull();
      expect(store.value.profiles).toEqual(real.profiles);
      for (const saved of sets) expect(saved.profiles).toEqual(real.profiles);
    });

    it(`keeps a half-filled new profile, which is the operator's own, and adds it to what was read (${route})`, async () => {
      const { store, sets, recover } = await unread(route);
      const { getByTestId } = render(Settings);
      await fireEvent.click(getByTestId('profile-add'));
      await type(getByTestId('profile-name'), 'Claude'); // its id would be taken
      await recover();
      await settle();
      expect((getByTestId('profile-name') as HTMLInputElement).value).toBe('Claude');
      await type(getByTestId('profile-program'), 'mine');
      await fireEvent.click(getByTestId('profile-add-save'));
      await store.flush();
      const added = { id: 'claude-2', label: 'Claude', program: 'mine', newArgs: [], resumeArgs: null, source: null };
      expect(sets.at(-1)).toEqual({ ...real, profiles: [claude, shell, added] });
    });
  }
});
