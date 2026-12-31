import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent, within } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import { workbench } from '../lib/shell/workbench.svelte';
import Settings from './Settings.svelte';
import { AppConfigStore, appConfig, defaultConfig } from '../lib/config.svelte';
import { COMMANDS } from '../lib/sessions/keys';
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

/** Click a Settings category tab on the left nav. */
async function openTab(getByTestId: (id: string) => HTMLElement, label: string) {
  await fireEvent.click(within(getByTestId('settings-nav')).getByRole('button', { name: label }));
}

beforeEach(() => {
  localStorage.clear();
  workbench.settingsTab = 'providers';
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

  // The reason and Retry are the shell's, above every view (App.shell.test.ts).
  it('says once that changes save by themselves, or else that they do not', async () => {
    const { getByTestId, queryByTestId, queryByText } = render(Settings);
    expect(getByTestId('settings-saved').textContent).toBe('Changes are saved automatically.');
    expect(queryByTestId('settings-error')).toBeNull();

    appConfig.error = 'Could not save settings: disk full';
    flushSync();
    expect(getByTestId('settings-error').textContent).toContain('The last change was not saved.');
    expect(queryByText('Changes are saved automatically.')).toBeNull();

    appConfig.readFailed = true;
    flushSync();
    expect(getByTestId('settings-error').textContent).toContain('Changes are not being saved.');
    appConfig.readFailed = false;
  });

  it('groups settings into five focused tabs', async () => {
    const { getAllByRole, getByTestId } = render(Settings);
    expect(getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['Providers', 'Plan usage']);

    await openTab(getByTestId, 'Sessions');
    expect(getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Opening sessions',
      'Opening files',
      'Notifications',
      'Holding keys',
    ]);

    await openTab(getByTestId, 'Appearance');
    expect(getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['Appearance']);

    await openTab(getByTestId, 'Keyboard');
    expect(getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['Keyboard']);

    await openTab(getByTestId, 'Advanced');
    expect(getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Remote Control',
      'External sources',
      'Claude session hooks',
      'Strategy & Intel Paths',
    ]);
    expect(getByTestId('settings-hooks-health')).toBeTruthy();
  });

  it('saves the Strategy & Intel paths as each field is left', async () => {
    const { getByTestId } = render(Settings);
    await openTab(getByTestId, 'Advanced');
    const section = within(getByTestId('settings-intel'));
    await type(section.getByLabelText('Charter file'), ' /local/charter.md ');
    await type(section.getByLabelText('Scorecards folder'), '/local/cards');
    await type(section.getByLabelText('Other files drift rules may read'), '/local/a.md\n\n  /local/b.md\n');
    expect(appConfig.value.ui.intelView).toEqual({
      charterPath: '/local/charter.md',
      scorecardsDir: '/local/cards',
      driftWatchPaths: ['/local/a.md', '/local/b.md'],
    });

    await type(section.getByLabelText('Scorecards folder'), '');
    expect(appConfig.value.ui.intelView).toEqual({
      charterPath: '/local/charter.md',
      driftWatchPaths: ['/local/a.md', '/local/b.md'],
    });
  });
});

describe('Settings: getting around', () => {
  it('switches tabs from the list on the left and focuses the active heading', async () => {
    const { getByTestId, getByRole } = render(Settings);
    const nav = within(getByTestId('settings-nav'));
    expect(nav.getAllByRole('button').map((b) => b.textContent!.trim())).toEqual([
      'Providers',
      'Sessions',
      'Appearance',
      'Keyboard',
      'Advanced',
    ]);
    await fireEvent.click(nav.getByText('Keyboard'));
    expect(nav.getByText('Keyboard').getAttribute('aria-current')).toBe('true');
    expect(getByTestId('settings-nav').querySelectorAll('[aria-current]')).toHaveLength(1);
    expect(document.activeElement).toBe(getByRole('heading', { name: 'Keyboard' }));
  });

  it('is left with Escape, but not from a field that has a use for it', async () => {
    const { getByTestId, getAllByTestId } = render(Settings);
    workbench.show('settings');
    await fireEvent.click(getAllByTestId('profile-edit')[0]);
    await fireEvent.keyDown(getByTestId('profile-name'), { key: 'Escape' });
    expect(workbench.view).toBe('settings');
    await fireEvent.keyDown(getByTestId('settings-nav').querySelector('button')!, { key: 'Escape' });
    expect(workbench.view).toBe('sessions');
  });

  it('says which version this is', () => {
    const { getByTestId } = render(Settings);
    expect(getByTestId('settings-version').textContent).toMatch(/^\s*Version \d+\.\d+\.\d+\s*$/);
  });

  it('takes the keyboard when what had it is gone, and not otherwise', async () => {
    const hidden = document.body.appendChild(document.createElement('div'));
    const field = hidden.appendChild(document.createElement('input'));
    field.focus();
    const first = render(Settings);
    await settle();
    expect(document.activeElement).toBe(field);
    first.unmount();

    hidden.hidden = true; // as the Sessions view is when Settings is opened by a key in a terminal
    const { getByRole } = render(Settings);
    await vi.waitFor(() => expect(document.activeElement).toBe(getByRole('heading', { level: 1 })));
    hidden.remove();
  });
});

describe('Settings: launch profiles', () => {
  it('lists the providers, marks the default, and keeps placeholder help in Advanced', async () => {
    const { getAllByTestId, getByTestId } = render(Settings);
    const rows = getAllByTestId('profile');
    expect(rows.map((r) => r.getAttribute('data-profile-id'))).toEqual(['claude', 'shell']);
    expect(within(rows[0]).getByTestId('profile-default-badge')).not.toBeNull();
    expect(within(rows[1]).queryByTestId('profile-default-badge')).toBeNull();
    expect(rows[0].textContent).toContain('claude');
    expect(rows[1].textContent).toContain('Default shell');

    await fireEvent.click(within(rows[0]).getByTestId('profile-edit'));
    const advanced = within(rows[0]).getByTestId('profile-advanced');
    expect(advanced.textContent).toContain('{sessionId}');
    expect(advanced.textContent).toContain('{cwd}');
  });

  it('adds Antigravity (Google) with Google sign-in info and scoped model selector', async () => {
    const { getByTestId, getAllByTestId } = render(Settings);
    await fireEvent.click(getByTestId('profile-add-antigravity'));

    const added = appConfig.value.profiles.find((p) => p.source === 'antigravity')!;
    expect(added).toMatchObject({ id: 'antigravity', program: 'agy', source: 'antigravity' });

    const row = within(getAllByTestId('profile').find((r) => r.dataset.profileId === 'antigravity')!);
    await fireEvent.click(row.getByTestId('profile-edit'));
    expect(row.getByTestId('antigravity-connection-note').textContent).toContain('agy acp --login');
    expect(row.queryByTestId('profile-provider')).toBeNull();

    const modelSelect = row.getByTestId('profile-model') as HTMLSelectElement;
    expect(modelSelect.value).toBe('gemini-4-neon-high');
    await fireEvent.change(modelSelect, { target: { value: 'gemini-4-carbon-high' } });
    expect(appConfig.value.profiles.find((p) => p.id === 'antigravity')!.newArgs).toEqual([
      '--model',
      'gemini-4-carbon-high',
    ]);
  });

  it('offers one-click quick-add buttons for local models (Ollama and LM Studio)', async () => {
    const { getByTestId } = render(Settings);
    await fireEvent.click(getByTestId('profile-add-ollama'));
    expect(appConfig.value.profiles.find((p) => p.id === 'ollama')).toMatchObject({
      provider: 'ollama',
      env: expect.objectContaining({ ANTHROPIC_BASE_URL: 'http://localhost:11434' }),
    });
    await fireEvent.click(getByTestId('profile-add-lmstudio'));
    expect(appConfig.value.profiles.find((p) => p.id === 'lmstudio')).toMatchObject({
      provider: 'lmstudio',
      env: expect.objectContaining({ ANTHROPIC_BASE_URL: 'http://localhost:1234' }),
    });
  });

  it('has a native loop toggle on local profiles, on from the start for LM Studio', async () => {
    const { getByTestId, getAllByTestId } = render(Settings);
    const saved = (id: string) => appConfig.value.profiles.find((p) => p.id === id)!;
    const rowOf = (id: string) => within(getAllByTestId('profile').find((r) => r.dataset.profileId === id)!);

    await fireEvent.click(getByTestId('profile-add-lmstudio'));
    const row = rowOf('lmstudio');
    const toggle = row.getByTestId('profile-local-native') as HTMLInputElement;
    expect(row.getByLabelText('Native local loop (skip Claude CLI, ~1k-token prompt)')).toBe(toggle);
    expect(toggle.checked).toBe(true);
    expect(saved('lmstudio').env?.VANTAGE_LOCAL_ADAPTER).toBe('local-native');
    expect((row.getByTestId('profile-vars') as HTMLTextAreaElement).value).not.toContain('VANTAGE_LOCAL_ADAPTER');

    // Another field's edit keeps it; the toggle itself takes it away and brings it back.
    await type(row.getByTestId('profile-model'), 'qwen3');
    expect(saved('lmstudio').env).toMatchObject({ ANTHROPIC_MODEL: 'qwen3', VANTAGE_LOCAL_ADAPTER: 'local-native' });
    await fireEvent.click(toggle);
    expect(saved('lmstudio').env).not.toHaveProperty('VANTAGE_LOCAL_ADAPTER');
    expect(saved('lmstudio').env).toMatchObject({ ANTHROPIC_MODEL: 'qwen3', DISABLE_TELEMETRY: '1' });
    await fireEvent.click(toggle);
    expect(saved('lmstudio').env?.VANTAGE_LOCAL_ADAPTER).toBe('local-native');

    // A provider that is not on this computer has neither the toggle nor its variable.
    await fireEvent.change(row.getByTestId('profile-provider'), { target: { value: 'anthropic-key' } });
    expect(row.queryByTestId('profile-local-native')).toBeNull();
    expect(saved('lmstudio').env ?? {}).not.toHaveProperty('VANTAGE_LOCAL_ADAPTER');

    await fireEvent.click(getByTestId('profile-add-ollama'));
    const ollama = rowOf('ollama').getByTestId('profile-local-native') as HTMLInputElement;
    expect(ollama.checked).toBe(false);
    await fireEvent.click(ollama);
    expect(saved('ollama').env?.VANTAGE_LOCAL_ADAPTER).toBe('local-native');
  });

  it('allocates a unique id when a quick-add template id collides with an unrelated custom profile', async () => {
    appConfig.value.profiles.push({
      id: 'antigravity',
      label: 'My custom tool',
      program: 'custom-bin',
      newArgs: [],
      resumeArgs: null,
      source: null,
    });
    const { getByTestId } = render(Settings);
    await fireEvent.click(getByTestId('profile-add-antigravity'));
    const added = appConfig.value.profiles.find((p) => p.source === 'antigravity');
    expect(added).toMatchObject({ id: 'antigravity-2', program: 'agy', source: 'antigravity' });
  });

  it('resets incompatible provider preset cleanly when switching a profile to Antigravity', async () => {
    const { getByTestId, getAllByTestId, queryByTestId } = render(Settings);
    await fireEvent.click(getByTestId('profile-add-ollama'));
    const row = within(getAllByTestId('profile').find((r) => r.dataset.profileId === 'ollama')!);
    await type(row.getByTestId('profile-program'), 'agy');
    await fireEvent.change(row.getByTestId('profile-source'), { target: { value: 'antigravity' } });
    expect(queryByTestId('profile-problem')).toBeNull();
    expect(appConfig.value.profiles.find((p) => p.id === 'ollama')?.provider).toBeUndefined();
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

describe('Settings: profile badges', () => {
  it('shows each profile with the badge its sessions wear; the default has none unless given one', async () => {
    appConfig.value.profiles.push({ id: 'cx', label: 'Codex', program: 'codex', newArgs: [], resumeArgs: null, source: null, badge: { text: 'CX', shape: 'filled' } });
    const { getAllByTestId } = render(Settings);
    const badges = getAllByTestId('profile').map((r) => within(r).queryByTestId('profile-badge'));
    expect(badges[0]).toBeNull();
    expect(badges[1]!.textContent).toContain('TE');
    expect([badges[2]!.dataset.shape, badges[2]!.textContent]).toEqual(['filled', expect.stringContaining('CX')]);
    expect(badges[2]!.textContent).toContain('Codex.'); // for screen readers
  });

  it('sets one in the form, shows how it will look, and takes it away again', async () => {
    const { getAllByTestId } = render(Settings);
    const row = within(getAllByTestId('profile')[0]);
    await fireEvent.click(row.getByTestId('profile-edit'));
    const text = row.getByTestId('profile-badge-text') as HTMLInputElement;
    const shape = row.getByTestId('profile-badge-shape') as HTMLSelectElement;
    const preview = row.getByTestId('profile-badge-preview');
    expect(preview.textContent).toContain('No badge');
    expect(shape.disabled).toBe(true);

    await fireEvent.input(text, { target: { value: 'CCX' } });
    expect(within(preview).getByTestId('profile-badge').textContent).toContain('CC');
    expect(shape.disabled).toBe(false);
    expect(appConfig.value.profiles[0].badge).toBeUndefined(); // not while typing
    await fireEvent.change(text);
    flushSync();
    expect(text.value).toBe('CC');
    await fireEvent.change(shape, { target: { value: 'rounded' } });
    expect(appConfig.value.profiles[0].badge).toEqual({ text: 'CC', shape: 'rounded' });

    await type(text, '');
    expect(appConfig.value.profiles[0].badge).toBeUndefined();
    expect(preview.textContent).toContain('No badge');
  });

  it('says when another profile looks the same', async () => {
    const { getAllByTestId } = render(Settings);
    const row = within(getAllByTestId('profile')[0]);
    await fireEvent.click(row.getByTestId('profile-edit'));
    expect(row.queryByTestId('profile-badge-twin')).toBeNull();
    await fireEvent.input(row.getByTestId('profile-badge-text'), { target: { value: 'TE' } });
    expect(row.getByTestId('profile-badge-twin').textContent).toContain('Terminal');
  });

  it('adds a profile with a badge', async () => {
    const { getByTestId } = render(Settings);
    await fireEvent.click(getByTestId('profile-add'));
    await type(getByTestId('profile-name'), 'Local model');
    expect(getByTestId('profile-badge-preview').textContent).toContain('LM');
    await type(getByTestId('profile-badge-text'), 'L');
    await fireEvent.change(getByTestId('profile-badge-shape'), { target: { value: 'notched' } });
    await fireEvent.click(getByTestId('profile-add-save'));
    expect(appConfig.value.profiles.at(-1)!.badge).toEqual({ text: 'L', shape: 'notched' });
  });
});

describe('Settings: the keyboard in the profiles', () => {
  const at = () => (document.activeElement as HTMLElement).dataset.testid;

  it('goes into a form that opens in place of its button, and back to what it was about', async () => {
    const { getByTestId, getByText } = render(Settings);
    getByTestId('profile-add').focus();
    await fireEvent.click(getByTestId('profile-add'));
    await settle();
    expect(at()).toBe('profile-name');
    await fireEvent.click(getByText('Cancel'));
    await settle();
    expect(at()).toBe('profile-add');

    await fireEvent.click(getByTestId('profile-add'));
    await type(getByTestId('profile-name'), 'Codex');
    await fireEvent.click(getByTestId('profile-add-save'));
    await settle();
    expect(document.activeElement).toBe(getByText('Codex').closest('li')!.querySelector('[data-testid="profile-edit"]'));
  });

  it('goes back to Edit from a form that is done', async () => {
    const { getAllByTestId } = render(Settings);
    const row = within(getAllByTestId('profile')[1]);
    await fireEvent.click(row.getByTestId('profile-edit'));
    await fireEvent.click(row.getByTestId('profile-done'));
    await settle();
    expect(document.activeElement).toBe(row.getByTestId('profile-edit'));
  });

  it('is asked before deleting with the safe answer first; Escape keeps the profile', async () => {
    const { getAllByTestId, queryByTestId } = render(Settings);
    const row = within(getAllByTestId('profile')[1]);
    await fireEvent.click(row.getByTestId('profile-delete'));
    await settle();
    expect(at()).toBe('profile-delete-no');
    workbench.show('settings');
    await fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await settle();
    expect(queryByTestId('profile-delete-confirm')).toBeNull();
    expect(workbench.view).toBe('settings');
    expect(document.activeElement).toBe(row.getByTestId('profile-delete'));

    await fireEvent.click(row.getByTestId('profile-delete'));
    await fireEvent.click(row.getByTestId('profile-delete-yes'));
    await settle();
    expect(document.activeElement).toBe(within(getAllByTestId('profile')[0]).getByTestId('profile-edit'));
  });
});

describe('Settings: appearance and holding keys', () => {
  const choice = (group: HTMLElement, value: string) => group.querySelector<HTMLInputElement>(`input[value="${value}"]`)!;

  it('follows the system unless told otherwise, and keeps the choice', async () => {
    const { getByTestId } = render(Settings);
    await openTab(getByTestId, 'Appearance');
    const group = getByTestId('theme');
    expect(within(group).getAllByRole('radio').map((r) => (r as HTMLInputElement).value)).toEqual(['system', 'dark', 'light']);
    expect(choice(group, 'system').checked).toBe(true);
    await fireEvent.click(choice(group, 'light'));
    expect(appConfig.value.ui.workbench).toMatchObject({ theme: 'light' });
    expect(choice(group, 'light').checked).toBe(true);
    expect(within(group).getByRole('radio', { name: 'Light' })).toBe(choice(group, 'light'));
  });

  it('has the colours, each with a sample of its own, and keeps the choice', async () => {
    const { getByTestId } = render(Settings);
    await openTab(getByTestId, 'Appearance');
    const group = getByTestId('palette');
    expect(group.tagName).toBe('FIELDSET');
    const radios = within(group).getAllByRole('radio') as HTMLInputElement[];
    expect(radios.map((r) => r.value)).toEqual(['ink', 'graphite', 'mono', 'midnight', 'plum', 'slate', 'teal']);
    expect(new Set(radios.map((r) => r.name)).size).toBe(1); // one choice: arrow keys go through them
    expect(choice(group, 'ink').checked).toBe(true);
    const samples = [...group.querySelectorAll<HTMLElement>('[data-palette]')];
    expect(samples.map((s) => s.dataset.palette)).toEqual(radios.map((r) => r.value));
    for (const s of samples) expect(s.getAttribute('aria-hidden')).toBe('true');
    expect(within(group).getByRole('radio', { name: 'Plum and rose' })).toBe(choice(group, 'plum'));
    expect(choice(group, 'plum').getAttribute('aria-describedby')).toBeTruthy();
    await fireEvent.click(choice(group, 'plum'));
    expect(appConfig.value.ui.workbench).toMatchObject({ palette: 'plum' });
    expect(choice(group, 'plum').checked).toBe(true);
  });

  it('is comfortable unless told otherwise, and keeps the choice', async () => {
    const { getByTestId } = render(Settings);
    await openTab(getByTestId, 'Appearance');
    const group = getByTestId('density');
    expect(within(group).getAllByRole('radio').map((r) => (r as HTMLInputElement).value)).toEqual(['comfortable', 'compact']);
    expect(choice(group, 'comfortable').checked).toBe(true);
    await fireEvent.click(choice(group, 'compact'));
    expect(appConfig.value.ui.workbench).toMatchObject({ density: 'compact' });
    expect(within(group).getByRole('radio', { name: 'Compact' })).toBe(choice(group, 'compact'));
    expect(choice(group, 'compact').checked).toBe(true);
  });

  it('says what each way of holding keys does, and keeps the choice', async () => {
    const { getByTestId } = render(Settings);
    await openTab(getByTestId, 'Sessions');
    const group = getByTestId('guard-mode');
    expect(group.tagName).toBe('FIELDSET');
    expect(choice(group, 'approval').checked).toBe(true);
    for (const radio of within(group).getAllByRole('radio')) {
      expect(document.getElementById(radio.getAttribute('aria-describedby')!)!.textContent).not.toBe('');
    }
    expect(getByTestId('settings-guard').textContent).toContain('never sent later');
    await fireEvent.click(choice(group, 'every'));
    expect(appConfig.value.ui.workbench).toMatchObject({ guard: 'every' });
    await fireEvent.click(choice(group, 'never'));
    expect(appConfig.value.ui.workbench).toMatchObject({ guard: 'never' });
  });

  it('shows agent sessions as chats in auto mode unless told otherwise, and keeps the choices', async () => {
    const { getByTestId } = render(Settings);
    await openTab(getByTestId, 'Sessions');
    const group = getByTestId('show-as');
    expect(within(group).getAllByRole('radio').map((r) => (r as HTMLInputElement).value)).toEqual(['chat', 'terminal']);
    expect(choice(group, 'chat').checked).toBe(true);
    expect(within(group).getByRole('radio', { name: 'Terminal' })).toBe(choice(group, 'terminal'));
    await fireEvent.click(choice(group, 'terminal'));
    expect(appConfig.value.ui.workbench).toMatchObject({ showAs: 'terminal' });
    expect(choice(group, 'terminal').checked).toBe(true);

    const modes = getByTestId('start-mode');
    expect(within(modes).getAllByRole('radio').map((r) => (r as HTMLInputElement).value)).toEqual(['auto', 'plan', 'default', 'acceptEdits']);
    for (const label of ['auto', 'plan', 'ask', 'accept edits']) expect(within(modes).getByRole('radio', { name: label })).toBeTruthy();
    expect(choice(modes, 'auto').checked).toBe(true);
    await fireEvent.click(choice(modes, 'default'));
    expect(appConfig.value.ui.workbench).toMatchObject({ startMode: 'default' });
  });

  it('keeps a default folder for new sessions, typed or browsed for', async () => {
    const pickFolder = vi.fn(async (_start?: string) => 'E:/Picked');
    workbench.store = { api: { pickFolder } } as never;
    try {
      const { getByTestId } = render(Settings);
      await openTab(getByTestId, 'Sessions');
      const field = getByTestId('default-folder') as HTMLInputElement;
      expect(field.value).toBe('');
      await type(field, '  E:/Projects ');
      expect(appConfig.value.ui.workbench).toMatchObject({ defaultFolder: 'E:/Projects' });
      await fireEvent.click(within(getByTestId('settings-open')).getByRole('button', { name: 'Browse…' }));
      await settle();
      expect(pickFolder).toHaveBeenCalledWith('E:/Projects');
      expect(appConfig.value.ui.workbench).toMatchObject({ defaultFolder: 'E:/Picked' });
      expect(field.value).toBe('E:/Picked');
      await type(field, '');
      expect((appConfig.value.ui.workbench as Record<string, unknown>).defaultFolder).toBeUndefined();
    } finally {
      workbench.store = null;
    }
  });
});

describe('Settings: notifications', () => {
  const box = (testid: string) => document.querySelector<HTMLInputElement>(`[data-testid="${testid}"]`)!;

  it('are on, and only for when Vantage is in the background, until chosen otherwise', async () => {
    const { getByTestId } = render(Settings);
    await openTab(getByTestId, 'Sessions');
    expect([box('notifications-on').checked, box('notifications-background').checked]).toEqual([true, true]);
    for (const id of ['notifications-on', 'notifications-background']) {
      expect(document.getElementById(box(id).getAttribute('aria-describedby')!)!.textContent).not.toBe('');
    }
  });

  it('keep what is chosen, and offer the second only while they are on', async () => {
    const { getByTestId } = render(Settings);
    await openTab(getByTestId, 'Sessions');
    await fireEvent.click(box('notifications-background'));
    expect(appConfig.value.ui.workbench).toMatchObject({ notifyOnlyInBackground: false });
    await fireEvent.click(box('notifications-on'));
    expect(appConfig.value.ui.workbench).toMatchObject({ notifications: false });
    expect(box('notifications-background').disabled).toBe(true);
    await fireEvent.click(box('notifications-on'));
    expect(appConfig.value.ui.workbench).toMatchObject({ notifications: true });
    expect(box('notifications-background').disabled).toBe(false);
  });
});

describe('Settings: opening files', () => {
  const choice = (group: HTMLElement, value: string) => group.querySelector<HTMLInputElement>(`input[value="${value}"]`)!;

  it('offers the editors, with VS Code until one is chosen, and keeps the choice in config.editor', async () => {
    const { getByTestId } = render(Settings);
    await openTab(getByTestId, 'Sessions');
    const group = getByTestId('editor-choice');
    expect(within(group).getAllByRole('radio').map((r) => (r as HTMLInputElement).value)).toEqual(['vscode', 'cursor', 'notepadpp', 'notepad', 'folder']);
    expect(within(group).getByText('Open files with')).toBeTruthy();
    expect(choice(group, 'vscode').checked).toBe(true);
    expect(appConfig.value.editor).toBeUndefined();
    await fireEvent.click(choice(group, 'notepadpp'));
    expect(appConfig.value.editor).toEqual({ preset: 'notepadpp' });
    await fireEvent.click(choice(group, 'folder'));
    expect(appConfig.value.editor).toEqual({ preset: 'folder' });
    expect(getByTestId('settings-editor').textContent).toContain('never run');
  });

  it('keeps a program of your own from the config file, and shows it', async () => {
    appConfig.value = { ...defaultConfig(), editor: { preset: 'custom', program: 'C:/Tools/zed.exe', args: ['{path}'] } };
    const { getByTestId } = render(Settings);
    await openTab(getByTestId, 'Sessions');
    const group = getByTestId('editor-choice');
    expect(choice(group, 'custom').checked).toBe(true);
    expect(group.textContent).toContain('Your own: C:/Tools/zed.exe');
    await fireEvent.click(choice(group, 'cursor'));
    expect(appConfig.value.editor).toEqual({ preset: 'cursor' });
  });
});

describe('Settings: keyboard', () => {
  const keyRow = (id: string) => document.querySelector<HTMLElement>(`[data-testid="key-row"][data-command="${id}"]`)!;
  const bind = (keys: Record<string, unknown>) => {
    appConfig.value = { ...appConfig.value, ui: { workbench: { keys } } };
  };

  it('lists every key the app takes, once', async () => {
    const { getAllByTestId, getByTestId } = render(Settings);
    await openTab(getByTestId, 'Keyboard');
    const listed = getAllByTestId('key-row').map((r) => r.dataset.command!);
    expect(listed.sort()).toEqual(COMMANDS.map((c) => c.id).sort());
    for (const { id, label } of COMMANDS) {
      expect(keyRow(id).querySelector('th')!.textContent).toContain(label);
      const none =
        id === 'recent' ||
        id === 'recentBack' ||
        id === 'newNeonSession' ||
        id === 'toggleGraph' ||
        id === 'launchRadar' ||
        id === 'intelView' ||
        id === 'dailyBrief' ||
        id === 'toggleView';
      expect(keyRow(id).querySelector('kbd')?.textContent ?? 'None', id).toMatch(none ? /^None$/ : /./);
      expect(keyRow(id).textContent!.includes('None'), id).toBe(none);
    }
  });

  it('gives a key to the terminal and takes it back', async () => {
    const { getByTestId } = render(Settings);
    await openTab(getByTestId, 'Keyboard');
    const box = () => within(keyRow('switcher')).getByRole('checkbox', { name: /^Send to terminal instead: Ctrl\+K/ }) as HTMLInputElement;
    expect(box().checked).toBe(false);
    await fireEvent.click(box());
    expect(appConfig.value.ui.workbench).toMatchObject({ keys: { switcher: { terminal: true } } });
    expect(box().checked).toBe(true);
    await fireEvent.click(box());
    expect(appConfig.value.ui.workbench).toMatchObject({ keys: { switcher: { terminal: false } } });
  });

  it('has no switch for the one key that leads out of a terminal', async () => {
    const { getByTestId } = render(Settings);
    await openTab(getByTestId, 'Keyboard');
    expect(within(keyRow('leave')).queryByRole('checkbox')).toBeNull();
    expect(keyRow('leave').textContent).toContain('Always the app');
  });

  it('says when two commands share a key, on the rows too, and puts the usual key back', async () => {
    bind({ next: { chord: 'Ctrl+Shift+P', terminal: true } });
    const { getByTestId, queryByTestId } = render(Settings);
    await openTab(getByTestId, 'Keyboard');
    expect(getByTestId('key-clash').textContent).toMatch(/Ctrl\+Shift\+P is the key for “Run a command” and “Next session/);
    expect(keyRow('next').hasAttribute('data-clash') && keyRow('commands').hasAttribute('data-clash')).toBe(true);
    expect(keyRow('split').hasAttribute('data-clash')).toBe(false);

    await fireEvent.click(within(keyRow('next')).getByTestId('key-default'));
    expect(queryByTestId('key-clash')).toBeNull();
    expect(keyRow('next').querySelector('kbd')!.textContent).toBe('Ctrl+Shift+J');
    expect(queryByTestId('key-default')).toBeNull();
    expect((within(keyRow('next')).getByRole('checkbox') as HTMLInputElement).checked).toBe(true); // that stays
  });

  it('says when a key is not the app’s to take', async () => {
    bind({ next: { chord: 'Ctrl+C' } });
    const { getByTestId } = render(Settings);
    await openTab(getByTestId, 'Keyboard');
    expect(getByTestId('key-clash').textContent).toContain('Ctrl+C belongs to the terminal or the system');
  });

  it('takes a key back from a command that usually has none', async () => {
    bind({ recent: { chord: 'Ctrl+Shift+Q' } });
    const { getByTestId, queryByTestId } = render(Settings);
    await openTab(getByTestId, 'Keyboard');
    const back = within(keyRow('recent')).getByTestId('key-default');
    expect(back.textContent!.trim()).toBe('Use no key again');
    expect(back.getAttribute('aria-label')).toBe('Use no key again: Recent sessions');
    await fireEvent.click(back);
    expect(keyRow('recent').textContent).toContain('None');
    expect(queryByTestId('key-default')).toBeNull();
  });

  it('says what Shift+Enter sends a terminal', async () => {
    const { getByTestId } = render(Settings);
    await openTab(getByTestId, 'Keyboard');
    expect(getByTestId('settings-keyboard').textContent!.replace(/\s+/g, ' ')).toContain('Shift+Enter sends a backslash and a line end');
  });

  it('shows a command without a key as that', async () => {
    bind({ details: { chord: '' } });
    const { getByTestId } = render(Settings);
    await openTab(getByTestId, 'Keyboard');
    expect(keyRow('details').textContent).toContain('None');
    expect(within(keyRow('details')).queryByRole('checkbox')).toBeNull();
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
