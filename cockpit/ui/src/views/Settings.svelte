<script lang="ts">
  // The Settings view: a plain form over the persisted app config.
  //
  // It reads `appConfig.value` and changes it only through `appConfig.update`, which saves
  // shortly after each change, so there is no Save button. Text fields commit when the
  // operator leaves them (the `change` event), not on every keystroke: an argument line is
  // stored as an array, and re-rendering it from a half-typed line would fight the typing.
  import { invoke } from '@tauri-apps/api/core';
  import Pencil from '@lucide/svelte/icons/pencil';
  import Plus from '@lucide/svelte/icons/plus';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import X from '@lucide/svelte/icons/x';
  import { appConfig, inTauri } from '../lib/config.svelte';
  import { reason } from '../lib/shell/fleetControl.svelte';
  import {
    addProfile,
    addScanRoot,
    applyDraft,
    draftOf,
    emptyDraft,
    joinArgs,
    normalizeFolder,
    removeProfile,
    sameFolder,
    type ProfileDraft,
  } from '../lib/shell/settings';

  const config = $derived(appConfig.value);
  // The folder picker is a native dialog, so it exists only in the desktop shell.
  const shell = inTauri();

  // ── project folders ──────────────────────────────────────────────────────
  let folderInput = $state('');
  let folderError = $state<string | null>(null);

  function addFolder(input: string): void {
    const path = normalizeFolder(input);
    if (!path) return;
    if (config.scanRoots.some((r) => sameFolder(r, path))) {
      folderError = `${path} is already in the list.`;
      return;
    }
    appConfig.update((d) => void addScanRoot(d, path));
    folderInput = '';
    folderError = null;
  }

  function removeFolder(path: string): void {
    appConfig.update((d) => {
      d.scanRoots = d.scanRoots.filter((r) => r !== path);
    });
  }

  async function browse(): Promise<void> {
    folderError = null;
    try {
      const picked = await invoke<string | null>('pick_folder');
      if (picked) addFolder(picked);
    } catch (err) {
      folderError = `The folder picker could not be opened: ${reason(err)}. Type the path instead.`;
    }
  }

  // ── launch profiles ──────────────────────────────────────────────────────
  // One form is open at a time: the profile being edited, or the one being added.
  let editingId = $state<string | null>(null);
  let adding = $state(false);
  let confirmingDelete = $state<string | null>(null);
  let draft = $state<ProfileDraft>(emptyDraft());

  function edit(id: string): void {
    const profile = config.profiles.find((p) => p.id === id);
    if (!profile) return;
    adding = false;
    confirmingDelete = null;
    if (editingId === id) {
      editingId = null;
      return;
    }
    draft = draftOf(profile);
    editingId = id;
  }

  /** Saves the open form's fields onto the profile being edited. */
  function commitEdit(): void {
    const id = editingId;
    if (!id) return;
    const next = $state.snapshot(draft);
    appConfig.update((d) => {
      const profile = d.profiles.find((p) => p.id === id);
      if (profile) applyDraft(profile, next);
    });
    // A blank name is not saved; put the stored one back in the field.
    const saved = appConfig.value.profiles.find((p) => p.id === id);
    if (saved && !draft.label.trim()) draft.label = saved.label;
  }

  function startAdd(): void {
    editingId = null;
    confirmingDelete = null;
    draft = emptyDraft();
    adding = true;
  }

  function finishAdd(): void {
    if (!draft.label.trim()) return;
    const next = $state.snapshot(draft);
    appConfig.update((d) => void addProfile(d, next));
    adding = false;
  }

  function setDefault(id: string): void {
    appConfig.update((d) => {
      if (d.profiles.some((p) => p.id === id)) d.defaultProfileId = id;
    });
  }

  function deleteProfile(id: string): void {
    appConfig.update((d) => void removeProfile(d, id));
    confirmingDelete = null;
    if (editingId === id) editingId = null;
  }

  // ── fleet engine ─────────────────────────────────────────────────────────
  function setAutostart(on: boolean): void {
    appConfig.update((d) => {
      d.fleetAutostart = on;
    });
  }
</script>

{#snippet profileFields(prefix: string, oncommit: (() => void) | undefined)}
  <div class="field">
    <label class="ui-label" for="{prefix}-name">Name</label>
    <input id="{prefix}-name" class="ui-input" data-testid="profile-name" bind:value={draft.label} onchange={oncommit} />
  </div>
  <div class="field">
    <label class="ui-label" for="{prefix}-program">Program</label>
    <input
      id="{prefix}-program"
      class="ui-input mono"
      data-testid="profile-program"
      placeholder="Default shell"
      spellcheck="false"
      bind:value={draft.program}
      onchange={oncommit}
    />
    <p class="hint">Leave blank to open your default shell.</p>
  </div>
  <div class="field">
    <label class="ui-label" for="{prefix}-new">Arguments for a new session</label>
    <input
      id="{prefix}-new"
      class="ui-input mono"
      data-testid="profile-new-args"
      spellcheck="false"
      bind:value={draft.newArgs}
      onchange={oncommit}
    />
  </div>
  <div class="field">
    <label class="ui-label" for="{prefix}-resume">Arguments to resume a session</label>
    <input
      id="{prefix}-resume"
      class="ui-input mono"
      data-testid="profile-resume-args"
      spellcheck="false"
      bind:value={draft.resumeArgs}
      onchange={oncommit}
    />
    <p class="hint">Leave blank if this program cannot resume a session.</p>
  </div>
  <div class="field">
    <label class="ui-label" for="{prefix}-source">Session source</label>
    <select id="{prefix}-source" class="ui-select" data-testid="profile-source" bind:value={draft.source} onchange={oncommit}>
      <option value="">None</option>
      <option value="claude-code">Claude Code</option>
      {#if draft.source && draft.source !== 'claude-code'}
        <option value={draft.source}>{draft.source}</option>
      {/if}
    </select>
    <p class="hint">Whose saved sessions this profile can resume.</p>
  </div>
{/snippet}

<section class="settings" data-testid="settings-view" aria-label="Settings">
  <header class="ui-pane-header bar">
    <h1 class="title">Settings</h1>
  </header>

  <div class="scroll">
    <div class="page">
      <p class="saved">Changes are saved automatically.</p>

      {#if appConfig.error}
        <div class="ui-notice" data-tone="error" role="alert" data-testid="settings-error">{appConfig.error}</div>
      {/if}

      {#if !appConfig.loaded}
        <p class="ui-muted" data-testid="settings-loading">Reading your settings…</p>
      {:else}
        <!-- ── Project folders ── -->
        <section class="group" aria-labelledby="set-folders">
          <h2 id="set-folders">Project folders to scan</h2>
          <p class="desc">
            The Projects board lists every project under these folders that keeps a
            <span class="mono">docs/STATUS.md</span>.
          </p>

          {#if config.scanRoots.length}
            <ul class="rows" data-testid="scan-roots">
              {#each config.scanRoots as root (root)}
                <li class="row" data-testid="scan-root">
                  <span class="mono ui-truncate" title={root}>{root}</span>
                  <span class="ui-spacer"></span>
                  <button
                    type="button"
                    class="ui-icon-btn"
                    aria-label="Stop scanning {root}"
                    title="Stop scanning {root}"
                    onclick={() => removeFolder(root)}
                  >
                    <X size={16} strokeWidth={1.5} />
                  </button>
                </li>
              {/each}
            </ul>
          {:else}
            <p class="none" data-testid="scan-roots-empty">No folders yet. Add one to fill the Projects board.</p>
          {/if}

          <form
            class="add"
            onsubmit={(e) => {
              e.preventDefault();
              addFolder(folderInput);
            }}
          >
            <input
              class="ui-input mono grow"
              aria-label="Folder path"
              placeholder="Path to a folder, for example D:/code"
              spellcheck="false"
              data-testid="scan-root-input"
              bind:value={folderInput}
            />
            <button type="submit" class="ui-btn" data-testid="scan-root-add" disabled={!folderInput.trim()}>Add folder</button>
            {#if shell}
              <button type="button" class="ui-btn" data-testid="scan-root-browse" onclick={() => void browse()}>Browse…</button>
            {/if}
          </form>
          {#if folderError}
            <div class="ui-notice" data-tone="error" role="alert" data-testid="scan-root-error">{folderError}</div>
          {/if}
        </section>

        <!-- ── Launch profiles ── -->
        <section class="group" aria-labelledby="set-profiles">
          <h2 id="set-profiles">Launch profiles</h2>
          <p class="desc">
            A profile is a program to run in a session's terminal. In its arguments,
            <span class="mono">{'{sessionId}'}</span> is replaced with the session's id and
            <span class="mono">{'{cwd}'}</span> with its working folder.
          </p>

          <ul class="rows" data-testid="profiles">
            {#each config.profiles as p (p.id)}
              {@const isDefault = p.id === config.defaultProfileId}
              <li data-testid="profile" data-profile-id={p.id}>
                <div class="row">
                  <input
                    type="radio"
                    name="default-profile"
                    class="radio"
                    aria-label="Start new sessions with {p.label}"
                    title="Start new sessions with {p.label}"
                    data-testid="profile-default"
                    checked={isDefault}
                    onchange={() => setDefault(p.id)}
                  />
                  <span class="pname ui-truncate">{p.label}</span>
                  {#if isDefault}<span class="ui-badge" data-testid="profile-default-badge">Default</span>{/if}
                  <span class="pcmd mono ui-truncate" title="{p.program || 'default shell'} {joinArgs(p.newArgs)}">
                    {p.program || 'default shell'}
                    {joinArgs(p.newArgs)}
                  </span>
                  <button
                    type="button"
                    class="ui-icon-btn"
                    aria-label="Edit {p.label}"
                    title="Edit {p.label}"
                    aria-expanded={editingId === p.id}
                    data-testid="profile-edit"
                    onclick={() => edit(p.id)}
                  >
                    <Pencil size={16} strokeWidth={1.5} />
                  </button>
                  <button
                    type="button"
                    class="ui-icon-btn"
                    aria-label="Delete {p.label}"
                    title={isDefault ? 'The default profile cannot be deleted. Choose another default first.' : `Delete ${p.label}`}
                    disabled={isDefault}
                    data-testid="profile-delete"
                    onclick={() => (confirmingDelete = p.id)}
                  >
                    <Trash2 size={16} strokeWidth={1.5} />
                  </button>
                </div>

                {#if confirmingDelete === p.id}
                  <div class="confirm" data-testid="profile-delete-confirm">
                    <span>Delete the profile “{p.label}”?</span>
                    <span class="ui-spacer"></span>
                    <button type="button" class="ui-btn" onclick={() => (confirmingDelete = null)}>Keep it</button>
                    <button type="button" class="ui-btn danger" data-testid="profile-delete-yes" onclick={() => deleteProfile(p.id)}>
                      Delete profile
                    </button>
                  </div>
                {/if}

                {#if editingId === p.id}
                  <div class="form" data-testid="profile-form">
                    {@render profileFields(`profile-${p.id}`, commitEdit)}
                    <div class="form-actions">
                      <button type="button" class="ui-btn" data-testid="profile-done" onclick={() => (editingId = null)}>Done</button>
                    </div>
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
          <p class="hint">
            The selected profile starts new sessions. To delete it, choose another default first.
          </p>

          {#if adding}
            <form
              class="form"
              data-testid="profile-add-form"
              onsubmit={(e) => {
                e.preventDefault();
                finishAdd();
              }}
            >
              {@render profileFields('profile-new', undefined)}
              <div class="form-actions">
                <button type="button" class="ui-btn" onclick={() => (adding = false)}>Cancel</button>
                <button type="submit" class="ui-btn primary" data-testid="profile-add-save" disabled={!draft.label.trim()}>
                  Add profile
                </button>
              </div>
            </form>
          {:else}
            <button type="button" class="ui-btn start" data-testid="profile-add" onclick={startAdd}>
              <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
              Add profile
            </button>
          {/if}
        </section>

        <!-- ── Fleet engine ── -->
        <section class="group" aria-labelledby="set-fleet">
          <h2 id="set-fleet">Fleet engine</h2>
          <p class="desc">
            An optional job runner that drives Claude Code in disposable Docker containers under
            spend caps. It stays off unless you turn this on or start it from the Fleet view.
          </p>
          <label class="check">
            <input
              type="checkbox"
              data-testid="fleet-autostart"
              checked={config.fleetAutostart}
              onchange={(e) => setAutostart(e.currentTarget.checked)}
            />
            Start with the app
          </label>
        </section>
      {/if}
    </div>
  </div>
</section>

<style>
  .settings {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    background: var(--surface-0);
  }
  .bar {
    background: var(--surface-1);
  }
  .title {
    margin: 0;
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--fg);
  }
  .scroll {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
  .page {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    max-width: 72ch;
    padding: var(--sp-4) var(--sp-5) var(--sp-5);
  }
  .saved {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }

  .group {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding-top: var(--sp-4);
    border-top: 1px solid var(--border);
  }
  h2 {
    margin: 0;
    font-size: var(--fs-lg);
    font-weight: 600;
    color: var(--fg);
  }
  .desc,
  .hint,
  .none {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .hint,
  .none {
    color: var(--fg-subtle);
  }

  .rows {
    margin: 0;
    padding: 0;
    list-style: none;
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }
  .rows > li + li {
    border-top: 1px solid var(--border);
  }
  .row {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-height: var(--row-h);
    padding: 0 var(--sp-1) 0 var(--sp-2);
    font-size: var(--fs-sm);
  }
  .radio,
  .check input {
    flex: none;
    margin: 0;
    accent-color: var(--accent);
  }
  .pname {
    flex: none;
    max-width: 40%;
    font-size: var(--fs-md);
    color: var(--fg);
  }
  .pcmd {
    flex: 1;
    color: var(--fg-subtle);
  }

  .add {
    display: flex;
    gap: var(--sp-2);
  }
  .grow {
    flex: 1;
  }
  .start {
    align-self: flex-start;
  }

  .confirm {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: var(--sp-2);
    border-top: 1px solid var(--border);
    background: var(--surface-1);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .form {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    padding: var(--sp-3);
    border-top: 1px solid var(--border);
    background: var(--surface-1);
  }
  form.form {
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }
  .field {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .field .hint {
    margin-top: var(--sp-1);
  }
  .form-actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--sp-2);
  }

  .check {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    align-self: flex-start;
    min-height: var(--row-h);
    cursor: pointer;
  }
</style>
