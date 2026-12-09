<script lang="ts">
  // Pick a folder and a launch profile, then start. The folder field has the keyboard, with the
  // folder of what is in front chosen: Enter starts there, and typing searches.
  import { invoke } from '@tauri-apps/api/core';
  import Folder from '@lucide/svelte/icons/folder';
  import FolderPlus from '@lucide/svelte/icons/folder-plus';
  import { onDestroy, onMount, tick } from 'svelte';
  import { inTauri } from '../config.svelte';
  import {
    antigravityProfileTemplate,
    discoverProviders,
    fetchProviderModels,
    modelFromProfile,
    providerMeta,
    type ModelOption,
  } from '../model-catalog';
  import { badgeFor } from './badges';
  import { displayText } from './display';
  import { errorText, folderName, normalizePath, projectKey } from './format';
  import Modal from './Modal.svelte';
  import { discoveryRoots, folderOptions, type FolderOption } from './new-session';
  import ProfileBadge from './ProfileBadge.svelte';
  import type { SessionsStore } from './store.svelte';
  import { intoView } from './switcher-go';

  interface Props {
    store: SessionsStore;
    /** A folder to start with, when the dialog was opened from a project row. */
    folder?: string;
    /** A launch profile source (e.g. `'antigravity'`) to ensure and preselect. */
    profileSource?: string;
    /** The dialog is done with. Not called once it is gone, when another may be open. */
    onclose: () => void;
    /** A session asked for here did not start, and by then the dialog was gone. */
    onlatefailure?: (message: string) => void;
  }
  let { store, folder: initialFolder, profileSource, onclose, onlatefailure }: Props = $props();

  const uid = $props.id();
  /** Folders drawn; more are found by typing. */
  const SHOWN = 60;
  const PAGE = 6;

  /** Folders picked with Browse in this dialog, which the project list does not know yet. */
  let browsed = $state<string[]>([]);
  /** Unseen local folders discovered under the configured and known parent roots (N1). */
  let discovered = $state<string[]>([]);
  const known = $derived(store.groups.filter((g) => g.path && !g.hidden).map((g) => ({ path: g.path, name: g.name })));

  /**
   * Where the operator is: in the folder of what is in front. With nothing open, the default folder
   * from Settings, else the most recent one.
   */
  function startingFolder(): string {
    const { selected } = store;
    const here = selected?.pty?.cwd || (selected?.kind === 'session' ? store.folderOf(selected.sessionId) : '');
    return normalizePath(initialFolder || here || store.prefs.defaultFolder || known[0]?.path || '');
  }
  /** The folder that is chosen. */
  let folder = $state(startingFolder());
  /** The one that leads the list while nothing is typed. */
  // svelte-ignore state_referenced_locally
  let lead = $state(folder);
  /** What is typed to search by; null while the field shows the chosen folder. */
  let typed = $state<string | null>(null);

  const source = $derived({ known, extra: [...browsed, initialFolder ?? '', lead], discovered });
  const all = $derived(folderOptions(typed, source));
  const options = $derived.by(() => {
    if (typed !== null) return all.slice(0, SHOWN);
    const key = projectKey(lead);
    return [...all.filter((o) => o.key === key), ...all.filter((o) => o.key !== key)].slice(0, SHOWN);
  });
  const more = $derived(all.length - options.length);
  const at = $derived(folder ? options.findIndex((o) => o.key === projectKey(folder)) : -1);

  // svelte-ignore state_referenced_locally
  let profileId = $state(
    (profileSource ? store.profiles.find((p) => p.source === profileSource)?.id : undefined) ??
      store.profile(store.config.defaultProfileId)?.id ??
      store.profiles[0]?.id ??
      '',
  );
  let selectedModel = $state('');
  let liveModels = $state.raw<ModelOption[] | null>(null);
  let agyAvailable = $state(false);
  let useWorktree = $state(false);
  let worktreeName = $state('');
  let starting = $state(false);
  let error = $state<string | null>(null);
  let input: HTMLInputElement;

  let gone = false;
  onMount(() => {
    input.select();
    if (profileSource === 'antigravity' && !store.profiles.some((p) => p.source === 'antigravity')) {
      profileId = store.ensureProfile(antigravityProfileTemplate());
    }
    void discoverProviders().then((list) => {
      if (gone) return;
      agyAvailable = list.some((p) => p.id === 'antigravity' && p.available);
    });
    if (inTauri()) {
      const roots = discoveryRoots(store.prefs.defaultFolder, [
        ...known.map((g) => g.path),
        ...store.workspaces.map((w) => w.path),
      ]);
      if (roots.length > 0) {
        void invoke<string[]>('folders_discover', { roots })
          .then((list) => {
            if (!gone && Array.isArray(list)) discovered = list;
          })
          .catch(() => {
            // Discovery is best-effort: keep working with known and browsed folders.
          });
      }
    }
  });
  onDestroy(() => (gone = true));

  const chosenProfile = $derived(store.profile(profileId));
  const chosenSource = $derived(chosenProfile?.source ?? null);
  const modelOptions = $derived<readonly ModelOption[]>(
    liveModels ?? providerMeta(chosenSource)?.fallbackModels ?? [],
  );
  const hasAntigravity = $derived(store.profiles.some((p) => p.source === 'antigravity'));
  const shownName = $derived(typed ?? (folder ? (options[at]?.name ?? folderName(folder)) : ''));

  $effect(() => {
    const src = chosenSource;
    selectedModel = modelFromProfile(chosenProfile) ?? '';
    liveModels = null;
    if (!src || !providerMeta(src)) return;
    let active = true;
    void fetchProviderModels(src).then((list) => {
      if (active && list.length > 0) liveModels = list;
    });
    return () => {
      active = false;
    };
  });

  function enableAntigravity() {
    profileId = store.ensureProfile(antigravityProfileTemplate());
  }

  function oninput(event: Event & { currentTarget: HTMLInputElement }) {
    typed = event.currentTarget.value;
    folder = folderOptions(typed, source)[0]?.path ?? '';
    toTop();
  }

  function toTop() {
    document.getElementById(`${uid}-list`)?.scrollTo?.(0, 0);
  }

  async function move(to: number) {
    const option = options[Math.max(0, Math.min(to, options.length - 1))];
    if (!option) return;
    folder = option.path;
    await tick();
    intoView(`${uid}-option-${at}`);
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (event.key === 'ArrowDown') void move(at + 1);
    else if (event.key === 'ArrowUp') void move(at - 1);
    else if (event.key === 'PageDown') void move(at + PAGE);
    else if (event.key === 'PageUp') void move(at - PAGE);
    // Enter held down since before this opened does not start anything.
    else if (event.key !== 'Enter' || !event.repeat) return;
    event.preventDefault();
  }

  /** Chosen: the field shows it, and the next thing typed searches again. */
  function pick(option: FolderOption) {
    folder = lead = option.path;
    typed = null;
    void tick().then(() => {
      toTop();
      input.focus();
      input.select();
    });
  }

  async function browse() {
    error = null;
    try {
      const picked = await store.api.pickFolder(store.prefs.defaultFolder || undefined);
      if (!picked) return;
      const path = normalizePath(picked);
      if (!browsed.includes(path)) browsed = [path, ...browsed];
      folder = lead = path;
      typed = null;
      toTop();
    } catch (err) {
      error = `Could not open the folder picker: ${errorText(err)}`;
    }
  }

  async function launch(side = false) {
    if (!folder || !profileId || starting) return;
    starting = true;
    error = null;
    let cwd = folder;
    let picked = browsed.includes(cwd);
    const model = selectedModel.trim() || undefined;
    try {
      if (useWorktree && store.api.createWorktree) {
        const wt = await store.api.createWorktree(cwd, worktreeName);
        cwd = normalizePath(wt.path);
        picked = true;
      }
      await store.startSession({
        cwd,
        profileId,
        picked,
        ...(model ? { model } : {}),
        ...(side ? { side: true } : {}),
      });
      if (!gone) onclose();
    } catch (err) {
      if (gone) onlatefailure?.(`Could not start a session in ${displayText(cwd)}: ${displayText(errorText(err))}`);
      else error = errorText(err);
    } finally {
      starting = false;
    }
  }

  async function start(event: SubmitEvent) {
    event.preventDefault();
    await launch(false);
  }
</script>

<Modal title="New session" wide {onclose}>
  <form onsubmit={start} data-testid="new-session-form">
    <label class="ui-label" for="{uid}-folder">Folder</label>
    <div class="line">
      <input
        id="{uid}-folder"
        class="ui-input"
        role="combobox"
        aria-expanded="true"
        aria-autocomplete="list"
        aria-controls="{uid}-list"
        aria-activedescendant={at >= 0 ? `${uid}-option-${at}` : undefined}
        aria-describedby="{uid}-where"
        placeholder="Search folders, or paste a full path"
        spellcheck="false"
        autocomplete="off"
        data-autofocus
        value={shownName}
        {oninput}
        {onkeydown}
        bind:this={input}
      />
      <button type="button" class="ui-btn" onclick={browse}>Browse…</button>
    </div>
    <!-- A click does not take the keyboard from the field. -->
    <!-- svelte-ignore a11y_interactive_supports_focus -->
    <div id="{uid}-list" class="folders" role="listbox" aria-label="Folders, most recent first" onmousedown={(e) => e.preventDefault()}>
      {#each options as o, n (o.key)}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <div
          id="{uid}-option-{n}"
          class="ui-row"
          role="option"
          tabindex="-1"
          aria-selected={n === at}
          data-testid="folder-option"
          data-path={o.path}
          title={displayText(o.path)}
          onclick={() => pick(o)}
        >
          {#if o.unused}<FolderPlus size={14} aria-hidden="true" />{:else}<Folder size={14} aria-hidden="true" />{/if}
          <span class="ui-truncate name">{displayText(o.name)}</span>
          <span class="ui-truncate where mono">{displayText(o.path)}</span>
          {#if o.unused}<span class="unused">not used yet</span>{/if}
        </div>
      {/each}
    </div>
    {#if options.length === 0}
      <p class="hint" role="status">
        {known.length === 0 && typed === null ? 'No folders yet. Browse for one, or paste a full path.' : 'No folder matches. Browse for one, or paste a full path.'}
      </p>
    {:else if more > 0}
      <p class="hint ui-num">{more.toLocaleString()} more. Type to find one.</p>
    {/if}
    <p id="{uid}-where" class="path mono ui-truncate" title={displayText(folder)}>
      {displayText(folder) || 'Choose where the session should run.'}
    </p>

    <fieldset>
      <legend class="ui-label">Start with</legend>
      <div class="profiles">
        {#each store.profiles as p (p.id)}
          {@const badge = badgeFor(p, store.config.defaultProfileId)}
          <label class="profile">
            <input type="radio" name="{uid}-profile" value={p.id} bind:group={profileId} />
            <span class="ui-truncate">{displayText(p.label)}</span>
            {#if badge}<span aria-hidden="true"><ProfileBadge {badge} name={p.label} /></span>{/if}
          </label>
        {/each}
        {#if agyAvailable && !hasAntigravity}
          <button type="button" class="profile quick-add" data-testid="add-antigravity" onclick={enableAntigravity}>
            + Antigravity (Neon)
          </button>
        {/if}
      </div>
    </fieldset>
    {#if modelOptions.length > 0}
      <div class="model-row">
        <label class="ui-label" for="{uid}-model">Model</label>
        <select id="{uid}-model" class="ui-select" data-testid="new-session-model" bind:value={selectedModel}>
          <option value="">Profile default</option>
          {#each modelOptions as m (m.value)}
            <option value={m.value}>{m.displayName}</option>
          {/each}
        </select>
      </div>
    {/if}
    {#if store.api.createWorktree}
      <div class="worktree-row">
        <label class="worktree-opt">
          <input type="checkbox" data-testid="new-session-worktree" bind:checked={useWorktree} />
          Start in a new sibling git worktree
        </label>
        {#if useWorktree}
          <input
            type="text"
            class="ui-input"
            data-testid="new-session-worktree-name"
            placeholder="Branch / lane name (optional, e.g. neon-audit)"
            spellcheck="false"
            autocomplete="off"
            bind:value={worktreeName}
          />
          <p class="hint">Creates a sibling folder outside this repo on a new <span class="mono">feat/</span> branch.</p>
        {/if}
      </div>
    {/if}
    <p class="note">
      {#if chosenProfile && !chosenProfile.source}
        A plain terminal: no session is recorded, so there is no cache or status to show.
      {:else if chosenProfile}
        Runs <span class="mono">{displayText(chosenProfile.program)}</span> in the folder as a new session.
      {/if}
    </p>

    {#if error}
      <p class="problem" role="alert">
        Could not start: {displayText(error)}
      </p>
    {/if}

    <div class="buttons">
      <button type="button" class="ui-btn ghost" onclick={onclose}>Cancel</button>
      {#if store.tabs.length > 0}
        <button
          type="button"
          class="ui-btn"
          data-testid="start-to-side"
          disabled={!folder || !profileId || starting}
          onclick={() => void launch(true)}
        >
          Start to the side
        </button>
      {/if}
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
  .line .ui-input {
    flex: 1;
  }
  .folders {
    max-height: calc(var(--row-h) * 5.5);
    margin-top: var(--sp-1);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-0);
    overflow: auto;
  }
  .folders:empty {
    display: none;
  }
  .folders .ui-row {
    font-size: var(--fs-sm);
  }
  .folders .ui-row > :global(svg) {
    flex: none;
  }
  .name {
    flex: 0 0 40%;
    font-size: var(--fs-md);
    color: var(--fg);
  }
  /* Each starts where the ones above do. */
  .where {
    flex: 1;
    color: var(--fg-subtle);
  }
  .unused {
    flex: none;
    color: var(--fg-muted);
  }
  .hint,
  .path,
  .note {
    margin: var(--sp-1) 0 0;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  .path {
    margin-bottom: var(--sp-3);
    color: var(--fg-muted);
  }
  .note {
    margin-bottom: var(--sp-3);
  }
  fieldset {
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
  }
  legend {
    padding: 0;
  }
  .profiles {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-1) var(--sp-2);
    max-height: calc(var(--row-h) * 4);
    overflow: auto;
  }
  .profile {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-2);
    height: var(--control-h);
    max-width: 100%;
    padding: 0 var(--sp-2);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
    cursor: pointer;
  }
  .profile:hover {
    background: var(--surface-3);
  }
  .profile:has(:checked) {
    background: var(--surface-4);
    color: var(--fg);
  }
  .profile:has(:focus-visible) {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .profile input {
    margin: 0;
    accent-color: var(--accent);
  }
  .quick-add {
    border-style: dashed;
    background: transparent;
    font: inherit;
    font-size: var(--fs-sm);
  }
  .model-row {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    margin-top: var(--sp-2);
  }
  .model-row .ui-select {
    max-width: 100%;
  }
  .worktree-row {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    margin-top: var(--sp-2);
  }
  .worktree-opt {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-2);
    font-size: var(--fs-sm);
    color: var(--fg);
    cursor: pointer;
  }
  .worktree-opt input {
    margin: 0;
    accent-color: var(--accent);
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
