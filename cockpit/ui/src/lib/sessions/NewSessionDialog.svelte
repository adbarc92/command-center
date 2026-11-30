<script lang="ts">
  // Pick a folder and a launch profile, then start.
  import { onDestroy } from 'svelte';
  import { displayText } from './display';
  import { errorText, normalizePath, projectKey } from './format';
  import Modal from './Modal.svelte';
  import type { SessionsStore } from './store.svelte';

  interface Props {
    store: SessionsStore;
    /** A folder to start with, when the dialog was opened from a project row. */
    folder?: string;
    /** The dialog is done with. Not called once it is gone, when another may be open. */
    onclose: () => void;
    /** A session asked for here did not start, and by then the dialog was gone. */
    onlatefailure?: (message: string) => void;
  }
  let { store, folder: initialFolder, onclose, onlatefailure }: Props = $props();

  const uid = $props.id();

  /** Folders picked with Browse in this dialog, which the project list does not know yet. */
  let browsed = $state<string[]>([]);
  const folders = $derived.by(() => {
    const known = store.groups.filter((g) => g.path && !g.hidden).map((g) => ({ path: g.path, name: g.name }));
    const keys = new Set(known.map((f) => projectKey(f.path)));
    const extra = [...browsed, initialFolder ?? '']
      .filter((p) => p && !keys.has(projectKey(p)))
      .map((p) => ({ path: normalizePath(p), name: normalizePath(p) }));
    return [...extra, ...known];
  });

  // With nothing else to go on, offer the most recent project.
  // svelte-ignore state_referenced_locally
  let folder = $state(
    normalizePath(initialFolder ?? store.selected?.pty?.cwd ?? store.groups.find((g) => g.path && !g.hidden)?.path ?? ''),
  );
  // svelte-ignore state_referenced_locally
  let profileId = $state(store.profile(store.config.defaultProfileId)?.id ?? store.profiles[0]?.id ?? '');
  let starting = $state(false);
  let error = $state<string | null>(null);

  let gone = false;
  onDestroy(() => (gone = true));

  const chosenProfile = $derived(store.profile(profileId));

  async function browse() {
    error = null;
    try {
      const picked = await store.api.pickFolder();
      if (!picked) return;
      const path = normalizePath(picked);
      if (!browsed.includes(path)) browsed = [path, ...browsed];
      folder = path;
    } catch (err) {
      error = `Could not open the folder picker: ${errorText(err)}`;
    }
  }

  async function start(event: SubmitEvent) {
    event.preventDefault();
    if (!folder || !profileId || starting) return;
    starting = true;
    error = null;
    const cwd = folder;
    try {
      await store.startSession({ cwd, profileId, picked: browsed.includes(cwd) });
      if (!gone) onclose();
    } catch (err) {
      if (gone) onlatefailure?.(`Could not start a session in ${displayText(cwd)}: ${displayText(errorText(err))}`);
      else error = errorText(err);
    } finally {
      starting = false;
    }
  }
</script>

<Modal title="New session" {onclose}>
  <form onsubmit={start} data-testid="new-session-form">
    <label class="ui-label" for="{uid}-folder">Folder</label>
    <div class="line">
      <select id="{uid}-folder" class="ui-select" bind:value={folder} data-autofocus>
        {#if folders.length === 0}
          <option value="" disabled>No folders yet. Use Browse.</option>
        {/if}
        {#each folders as f (f.path)}
          <option value={f.path} title={displayText(f.path)}>{displayText(f.name)}</option>
        {/each}
      </select>
      <button type="button" class="ui-btn" onclick={browse}>Browse…</button>
    </div>
    <p class="path mono ui-truncate" title={displayText(folder)}>{displayText(folder) || 'Choose where the session should run.'}</p>

    <label class="ui-label" for="{uid}-profile">Start with</label>
    <div class="line">
      <select id="{uid}-profile" class="ui-select" bind:value={profileId}>
        {#each store.profiles as p (p.id)}
          <option value={p.id}>{p.label}</option>
        {/each}
      </select>
    </div>
    <p class="path ui-truncate">
      {#if chosenProfile && !chosenProfile.source}
        A plain terminal: no session is recorded, so there is no cache or status to show.
      {:else if chosenProfile}
        Runs <span class="mono">{chosenProfile.program}</span> in the folder as a new session.
      {/if}
    </p>

    {#if error}
      <p class="problem" role="alert">
        Could not start: {displayText(error)}
      </p>
    {/if}

    <div class="buttons">
      <button type="button" class="ui-btn ghost" onclick={onclose}>Cancel</button>
      <button type="submit" class="ui-btn primary" disabled={!folder || !profileId || starting}>
        {starting ? 'Starting…' : 'Start'}
      </button>
    </div>
  </form>
</Modal>

<style>
  .line {
    display: flex;
    gap: var(--sp-2);
  }
  .line .ui-select {
    flex: 1;
  }
  .path {
    margin: var(--sp-1) 0 var(--sp-3);
    font-size: var(--fs-xs);
    color: var(--fg-subtle);
  }
  .problem {
    margin: 0 0 var(--sp-3);
    padding: var(--sp-2);
    border-radius: var(--radius);
    background: var(--st-error-wash);
    font-size: var(--fs-sm);
    color: var(--st-error);
    overflow-wrap: anywhere;
  }
  .buttons {
    display: flex;
    justify-content: flex-end;
    gap: var(--sp-2);
    margin-top: var(--sp-2);
  }
</style>
