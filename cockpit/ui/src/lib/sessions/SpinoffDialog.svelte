<script lang="ts">
  import { Button, Modal } from '../ui';
  // Provider-agnostic Spinoff dialog (O17b / O21, Decision 0010): split a separate task off into its
  // own disk-backed brief (`docs/handoffs/spinoff-<slug>.md`) — queued for later (default, with an
  // optional Overnight tag) or started immediately in a background tab beside the current one.
  import { untrack } from 'svelte';
  import { displayText, errorText } from './format';
  import { supportsPromptPickup } from './handoffs';
  import type { SessionsStore } from './store.svelte';
  import type { HandoffPriority } from './types';

  interface Props {
    store: SessionsStore;
    /** Folder to write the spinoff brief into (defaults to active tab's folder or first workspace). */
    folder?: string;
    /** The repo that the task is in, when no folder of it is known: the operator then has to choose one. */
    repo?: string;
    /** Optional pre-filled title/goal (e.g. from `/spinoff fix the race`). */
    goal?: string;
    /** Optional pre-filled context, for the operator to edit before it is written. */
    body?: string;
    /** Informational provenance only — spinoffs are decoupled from the parent session. */
    parentSession?: string | null;
    /** Pre-selected profile when starting now. */
    profileId?: string;
    onclose: () => void;
  }
  let { store, folder: initialFolder, repo, goal: initialGoal = '', body: initialBody = '', parentSession = null, profileId: initialProfile, onclose }: Props = $props();

  /** Any folder chosen for the operator would be another repo's, and the brief would be written there. */
  const mustChoose = $derived(!initialFolder && repo !== undefined);

  const knownFolders = $derived.by(() => {
    const seen = new Map<string, string>();
    const add = (p: string | undefined) => {
      if (!p) return;
      const key = p.replace(/\\/g, '/').toLowerCase();
      if (!seen.has(key)) seen.set(key, p);
    };
    add(initialFolder);
    for (const w of store.workspaces) add(w.path);
    for (const s of store.sessions) add(s.projectDir);
    return [...seen.values()];
  });

  let folder = $state(
    untrack(() => (mustChoose ? '' : initialFolder || store.workspaces[0]?.path || store.sessions[0]?.projectDir || '')),
  );
  let goal = $state(untrack(() => initialGoal));
  let body = $state(untrack(() => initialBody));
  let mode = $state<'later' | 'now'>('later');
  let overnight = $state(false);
  let priority = $state<HandoffPriority | ''>('');
  let profileId = $state(
    untrack(() => {
      if (initialProfile && store.profiles.some((p) => p.id === initialProfile)) return initialProfile;
      return store.profile(store.config.defaultProfileId)?.id ?? store.profiles[0]?.id ?? '';
    }),
  );
  let savedBrief = $state.raw<import('./types').Handoff | null>(null);
  let busy = $state(false);
  let error = $state<string | null>(null);

  const selectedProfile = $derived(store.profiles.find((p) => p.id === profileId) ?? store.profiles[0]);
  const tellsPrompt = $derived(!!selectedProfile && supportsPromptPickup(selectedProfile));
  const canSubmit = $derived(
    !busy && goal.trim().length > 0 && folder.trim().length > 0 && (mode !== 'now' || store.profiles.length > 0),
  );

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    busy = true;
    error = null;
    try {
      const brief =
        savedBrief ??
        (await store.createSpinoff({
          folder: folder.trim(),
          goal: goal.trim(),
          body: body.trim(),
          parentSession,
          queue: mode === 'later' && overnight ? 'overnight' : null,
          priority: priority || null,
          startNow: false,
        }));
      savedBrief = brief;
      if (mode === 'now') {
        try {
          await store.pickUp(brief.id, { profileId, afterTab: store.selectedTab });
        } catch (err) {
          error = `Brief saved to Ready to resume, but could not start it: ${errorText(err)}`;
          busy = false;
          return;
        }
      }
      onclose();
    } catch (err) {
      error = `Could not create spinoff: ${errorText(err)}`;
      busy = false;
    }
  }
</script>

<Modal title="Spinoff task" onclose={() => { if (!busy) onclose(); }}>
  <form class="form" data-testid="spinoff-dialog" onsubmit={submit}>
    <p class="desc">
      Split a task into its own context (<span class="mono">docs/handoffs/spinoff-*.md</span>) for separate attention.
      The current session won't track or wait on it.
    </p>

    <div class="field">
      <label class="ui-label" for="spinoff-goal">Task title</label>
      <input
        id="spinoff-goal"
        class="ui-input"
        data-testid="spinoff-goal"
        data-autofocus
        placeholder="e.g. Fix flaky watcher test on Windows"
        bind:value={goal}
        disabled={busy}
      />
    </div>

    <div class="field">
      <label class="ui-label" for="spinoff-body">Context &amp; brief (optional)</label>
      <textarea
        id="spinoff-body"
        class="ui-input area"
        data-testid="spinoff-body"
        rows="4"
        placeholder="Key files, constraints, decisions, or done-when criteria for the separate session…"
        bind:value={body}
        disabled={busy}
      ></textarea>
    </div>

    <div class="field">
      <label class="ui-label" for="spinoff-folder">Folder</label>
      {#if knownFolders.length > 0}
        <select id="spinoff-folder" class="ui-select" data-testid="spinoff-folder" bind:value={folder} disabled={busy}>
          {#if mustChoose}<option value="" disabled>Choose the folder of {displayText(repo ?? '')}…</option>{/if}
          {#each knownFolders as f (f)}
            <option value={f}>{displayText(store.nameOfFolder(f))} — {displayText(f)}</option>
          {/each}
        </select>
      {:else}
        <input
          id="spinoff-folder"
          class="ui-input mono"
          data-testid="spinoff-folder"
          placeholder="Path to repository folder"
          bind:value={folder}
          disabled={busy}
        />
      {/if}
    </div>

    <div class="field">
      <label class="ui-label" for="spinoff-priority">Priority (optional)</label>
      <select id="spinoff-priority" class="ui-select" data-testid="spinoff-priority" bind:value={priority} disabled={busy}>
        <option value="">None</option>
        <option value="P0">P0 — Urgent</option>
        <option value="P1">P1 — High</option>
        <option value="P2">P2 — Medium</option>
        <option value="P3">P3 — Low</option>
      </select>
    </div>

    <fieldset class="mode" data-testid="spinoff-mode">
      <legend class="ui-label">When to start</legend>
      <label class="choice">
        <input type="radio" name="spinoff-mode" value="later" bind:group={mode} disabled={busy} />
        <span>
          <strong>Queue for later</strong>
          <span class="sub">Saves to Ready to resume until you pick it up.</span>
        </span>
      </label>
      <label class="choice">
        <input
          type="radio"
          name="spinoff-mode"
          value="now"
          bind:group={mode}
          disabled={busy || store.profiles.length === 0}
        />
        <span>
          <strong>Start now (background tab)</strong>
          <span class="sub">
            {store.profiles.length === 0
              ? 'Add a launch profile in Settings to start sessions now.'
              : 'Opens beside this tab without taking focus.'}
          </span>
        </span>
      </label>
    </fieldset>

    {#if mode === 'later'}
      <label class="check">
        <input type="checkbox" data-testid="spinoff-overnight" bind:checked={overnight} disabled={busy} />
        <span>Tag for overnight queue (<span class="mono">queue: overnight</span>)</span>
      </label>
    {:else if store.profiles.length > 0}
      <div class="field">
        <label class="ui-label" for="spinoff-profile">Launch with</label>
        <select id="spinoff-profile" class="ui-select" data-testid="spinoff-profile" bind:value={profileId} disabled={busy}>
          {#each store.profiles as p (p.id)}
            <option value={p.id}>{displayText(p.label)}</option>
          {/each}
        </select>
        {#if !tellsPrompt}
          <p class="hint" data-testid="spinoff-untold">
            This profile doesn't accept an automatic initial prompt; it will open in the folder so you can point it at the
            brief.
          </p>
        {/if}
      </div>
    {/if}

    {#if error}<p class="error" role="alert" data-testid="spinoff-error">{error}</p>{/if}

    <div class="row end">
      <Button variant="ghost" onclick={onclose} disabled={busy}>Cancel</Button>
      <Button type="submit" variant="primary" data-testid="spinoff-submit" disabled={!canSubmit}>
        {mode === 'now' ? 'Start in background' : 'Queue spinoff'}
      </Button>
    </div>
  </form>
</Modal>

<style>
  .form {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  .desc {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
  }
  .area {
    resize: vertical;
    min-height: 76px;
    font-family: inherit;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .mode {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    margin: 0;
    padding: 0;
    border: 0;
  }
  .choice {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-2);
    cursor: pointer;
    font-size: var(--fs-sm);
  }
  .choice input {
    margin-top: 3px;
  }
  .choice .sub {
    display: block;
    color: var(--fg-muted);
  }
  .check {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    font-size: var(--fs-sm);
    cursor: pointer;
  }
  .hint {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .error {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--st-error);
  }
  .row {
    display: flex;
    gap: var(--sp-2);
    margin-top: var(--sp-1);
  }
  .end {
    justify-content: flex-end;
  }
</style>
