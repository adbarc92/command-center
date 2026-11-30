import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// `pick_folder` is a Tauri command; the mock must be in place before Settings imports `invoke`.
const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

import { render, cleanup, fireEvent, waitFor, within } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import Settings from './Settings.svelte';
import { appConfig, defaultConfig } from '../lib/config.svelte';

// Settings is a form over the shared `appConfig` store: every change goes through
// `appConfig.update`, so these tests act on the form and read `appConfig.value`.

function setShell(on: boolean) {
  if (on) (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  else delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
}

/** Type into a field and leave it, as an operator would (fields commit on `change`). */
async function type(el: HTMLElement, value: string) {
  await fireEvent.input(el, { target: { value } });
  await fireEvent.change(el);
}

beforeEach(() => {
  invokeMock.mockReset();
  localStorage.clear();
  appConfig.value = defaultConfig();
  appConfig.loaded = true;
  appConfig.error = null;
});

afterEach(async () => {
  cleanup();
  setShell(false);
  await appConfig.flush(); // settle the debounced save so it cannot land in the next test
});

describe('Settings: loading and errors', () => {
  it('shows no form until the saved config has been read', () => {
    appConfig.loaded = false;
    const { getByTestId, queryByTestId } = render(Settings);
    expect(getByTestId('settings-loading')).not.toBeNull();
    expect(queryByTestId('scan-root-input')).toBeNull();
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
    expect(getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Project folders to scan',
      'Launch profiles',
      'Fleet engine',
    ]);
  });
});

describe('Settings: project folders to scan', () => {
  it('adds a typed path, normalized, and clears the field', async () => {
    const { getByTestId, getAllByTestId } = render(Settings);
    expect(getByTestId('scan-roots-empty')).not.toBeNull();

    const input = getByTestId('scan-root-input') as HTMLInputElement;
    await fireEvent.input(input, { target: { value: 'D:\\code\\projects\\' } });
    await fireEvent.click(getByTestId('scan-root-add'));

    expect(appConfig.value.scanRoots).toEqual(['D:/code/projects']);
    expect(getAllByTestId('scan-root').map((li) => li.textContent?.trim())).toEqual(['D:/code/projects']);
    expect(input.value).toBe('');
  });

  it('will not add the same folder twice, and says so', async () => {
    appConfig.value = { ...defaultConfig(), scanRoots: ['D:/code'] };
    const { getByTestId } = render(Settings);
    await fireEvent.input(getByTestId('scan-root-input'), { target: { value: 'd:\\CODE\\' } });
    await fireEvent.click(getByTestId('scan-root-add'));

    expect(appConfig.value.scanRoots).toEqual(['D:/code']);
    expect(getByTestId('scan-root-error').textContent).toContain('already in the list');
  });

  it('disables Add for a blank path', () => {
    const { getByTestId } = render(Settings);
    expect((getByTestId('scan-root-add') as HTMLButtonElement).disabled).toBe(true);
  });

  it('removes a folder with its own named button', async () => {
    appConfig.value = { ...defaultConfig(), scanRoots: ['D:/a', 'D:/b'] };
    const { getByLabelText } = render(Settings);
    const remove = getByLabelText('Stop scanning D:/a');
    expect(remove.getAttribute('title')).toBe('Stop scanning D:/a');
    await fireEvent.click(remove);
    expect(appConfig.value.scanRoots).toEqual(['D:/b']);
  });

  it('offers the native folder picker only inside the desktop shell', () => {
    const { queryByTestId } = render(Settings);
    expect(queryByTestId('scan-root-browse')).toBeNull();
  });

  it('adds the folder the native picker returns, and ignores a cancelled pick', async () => {
    setShell(true);
    invokeMock.mockResolvedValueOnce('C:\\Users\\me\\code').mockResolvedValueOnce(null);
    const { getByTestId } = render(Settings);

    await fireEvent.click(getByTestId('scan-root-browse'));
    await waitFor(() => expect(appConfig.value.scanRoots).toEqual(['C:/Users/me/code']));
    expect(invokeMock).toHaveBeenCalledWith('pick_folder', undefined);

    await fireEvent.click(getByTestId('scan-root-browse'));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(2));
    expect(appConfig.value.scanRoots).toEqual(['C:/Users/me/code']);
  });

  it('says what to do when the picker cannot be opened', async () => {
    setShell(true);
    invokeMock.mockRejectedValue('command pick_folder not found');
    const { getByTestId } = render(Settings);
    await fireEvent.click(getByTestId('scan-root-browse'));
    const error = await waitFor(() => getByTestId('scan-root-error'));
    expect(error.textContent).toContain('command pick_folder not found');
    expect(error.textContent).toContain('Type the path instead');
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

describe('Settings: fleet engine', () => {
  it('toggles "Start with the app" and says what the engine is', async () => {
    const { getByTestId, getByLabelText } = render(Settings);
    const toggle = getByLabelText('Start with the app') as HTMLInputElement;
    expect(toggle).toBe(getByTestId('fleet-autostart'));
    expect(toggle.checked).toBe(false);
    expect(toggle.closest('section')!.textContent).toContain('optional job runner');

    await fireEvent.click(toggle);
    expect(appConfig.value.fleetAutostart).toBe(true);
    await fireEvent.click(toggle);
    expect(appConfig.value.fleetAutostart).toBe(false);
  });
});

describe('Settings: saving', () => {
  it('saves through the config store shortly after a change, with no Save button', async () => {
    const { getByTestId, queryByRole } = render(Settings);
    expect(queryByRole('button', { name: /^save/i })).toBeNull();
    await fireEvent.click(getByTestId('fleet-autostart'));
    await appConfig.flush();
    expect(JSON.parse(localStorage.getItem('command-center.config')!).fleetAutostart).toBe(true);
  });
});
