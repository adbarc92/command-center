<script lang="ts">
  import { Button, Modal } from '../ui';
  // Keep the list and file on the same completed turn until the operator refreshes.
  import DiffLines from './DiffLines.svelte';
  import GitBranch from '@lucide/svelte/icons/git-branch';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import { onDestroy, tick, untrack } from 'svelte';
  import { nothingToShow, parseDiff, splitPath, statusLetter, statusWords, totals } from './changes';
  import { displayText, errorText, projectKey } from './format';
  import { sessionTab } from './store.svelte';
  import type { ChangesTarget, SessionsStore } from './store.svelte';
  import type { ChangedFile, DiffScope, FileDiff, GitChanges } from './types';

  interface Props {
    store: SessionsStore;
    target: ChangesTarget;
    onclose: () => void;
    /** When true, renders as a sleek side-pane beside the session instead of a modal overlay. */
    docked?: boolean;
    /** Toggle docked side-pane mode when provided. */
    ondock?: (docked: boolean) => void;
    /** Inserts a bounded markdown diff quote into the active chat composer when provided. */
    onquote?: (snippet: string) => void;
  }
  let { store, target, onclose, docked = false, ondock, onquote }: Props = $props();

  type Shown = { diff: FileDiff | null; error: string | null };

  let changes = $state.raw<GitChanges | null>(null);
  let error = $state<string | null>(null);
  let reading = $state(false);
  let kind = $state<'worktree' | DiffScope['kind']>('worktree');
  let scope = $state.raw<DiffScope | undefined>();
  const sessionId = $derived.by(() => {
    const tab = store.viewOf(target.key);
    return tab?.kind === 'session' ? tab.sessionId : null;
  });
  /** The turns that still count: those undone before another ran are not listed, so numbers can be missing. */
  let turns = $state.raw<number[]>([]);
  const latest = $derived(turns.at(-1) ?? 0);
  /** A turn is compared with the checkpoint listed before it, and the session with its start. */
  const canShow = $derived({ turn: turns.length > 1, session: latest > 0 && turns.includes(0) });
  let restoreTo = $state(0);
  let reverting = $state(false);
  let notice = $state('');
  let problem = $state('');
  let chosen = $state<string | null>(null);
  let diffs = $state.raw<ReadonlyMap<string, Shown>>(new Map());
  let list = $state<HTMLElement | null>(null);
  /** What to tell the operator about the last file opened from here, when it did not open as they chose. */
  let openNote = $state<string | null>(null);
  /** Counts the reads, so that an answer to one that was overtaken is dropped. */
  let round = 0;
  /** A file come to by the arrow keys is read after this pause: a held key starts one git, not one per file. */
  const KEY_PAUSE_MS = 100;
  let waiting: ReturnType<typeof setTimeout> | null = null;

  const files = $derived(changes?.files ?? []);
  const file = $derived(files.find((f) => f.path === chosen) ?? null);
  const shown = $derived(chosen === null ? undefined : diffs.get(chosen));
  const rows = $derived(shown?.diff ? parseDiff(shown.diff.text) : []);
  const sum = $derived(totals(files));
  /** Git lists the whole repository the folder is in; its top, when that is not the folder itself. */
  const repoTop = $derived(changes?.repo && changes.root && projectKey(changes.root) !== projectKey(target.folder) ? changes.root : null);
  const name = $derived(store.nameOfFolder(repoTop ?? target.folder));
  /** The session that waits for the operator longest, other than the one these changes are of. Nothing else tells them while this is open. */
  const waiter = $derived(store.sections.waiting.find((s) => sessionTab(s.id) !== target.key) ?? null);
  const alsoWaiting = $derived(store.sections.waiting.filter((s) => sessionTab(s.id) !== target.key).length - 1);

  function goToWaiter(id: string) {
    onclose();
    store.openSession(id, { pointer: true });
  }

  function stopWaiting() {
    if (waiting !== null) clearTimeout(waiting);
    waiting = null;
  }

  async function revert() {
    if (!sessionId || reverting || reading) return;
    const at = ++round;
    reverting = true;
    problem = notice = '';
    try {
      await store.revertCheckpoint(target.folder, sessionId, restoreTo, latest);
      if (at !== round) return;
      notice = restoreTo ? `Reverted to turn ${restoreTo}.` : 'Reverted to session start.';
      kind = 'worktree';
      await read();
    } catch (err) {
      if (at === round) problem = `Could not revert: ${errorText(err)}`;
    } finally {
      reverting = false;
    }
  }

  async function read() {
    stopWaiting();
    const at = ++round;
    reading = true;
    error = null;
    problem = '';
    try {
      if (sessionId) {
        const checkpoints = await store.checkpoints(target.folder, sessionId).catch((err) => {
          if (at === round) problem = `Could not list checkpoints: ${errorText(err)}`;
          return [];
        });
        if (at !== round) return;
        turns = checkpoints;
        restoreTo = checkpoints.at(-2) ?? 0;
      }
      if ((kind === 'turn' || kind === 'session') && !canShow[kind]) kind = 'worktree';
      scope = kind === 'base' ? { kind } : kind !== 'worktree' && sessionId ? { kind, sessionId, turn: latest } : undefined;
      const found = await store.readChanges(target.folder, scope);
      if (at !== round) return;
      if (kind === 'base' && found.trees) scope = { kind, trees: found.trees };
      changes = found;
      diffs = new Map();
      const keep = found.files.find((f) => f.path === chosen) ?? found.files[0] ?? null;
      chosen = keep?.path ?? null;
      if (keep) void readDiff(keep);
    } catch (err) {
      if (at === round) error = `Could not look for changes: ${errorText(err)}`;
    } finally {
      if (at === round) reading = false;
    }
  }

  async function readDiff(f: ChangedFile) {
    const at = round;
    try {
      const diff = await store.readDiff(target.folder, f, scope);
      if (at === round) diffs = new Map(diffs).set(f.path, { diff, error: null });
    } catch (err) {
      if (at === round) diffs = new Map(diffs).set(f.path, { diff: null, error: `Could not show this file's changes: ${errorText(err)}` });
    }
  }

  function choose(f: ChangedFile, { soon = false } = {}) {
    if (reading || reverting) return;
    if (chosen !== f.path) openNote = null;
    chosen = f.path;
    stopWaiting();
    if (diffs.has(f.path)) return;
    if (!soon) return void readDiff(f);
    waiting = setTimeout(() => {
      waiting = null;
      if (chosen === f.path && !diffs.has(f.path)) void readDiff(f);
    }, KEY_PAUSE_MS);
  }

  /** Opens a file in the operator's editor. Git lists it from the top of the repository. */
  async function openInEditor(f: ChangedFile) {
    const at = f.path;
    openNote = null;
    const note = await store.openFile({ path: f.path }, changes?.root || target.folder);
    if (chosen === at) openNote = note;
  }

  onDestroy(stopWaiting);

  $effect(() => {
    void target.folder;
    void sessionId;
    untrack(() => {
      kind = 'worktree';
      turns = [];
      changes = null;
      notice = problem = '';
      void read();
    });
  });

  /** The arrow keys move through the files, as in a list. */
  async function onlistkey(event: KeyboardEvent) {
    const at = files.findIndex((f) => f.path === chosen);
    const to =
      event.key === 'ArrowDown' ? at + 1 : event.key === 'ArrowUp' ? at - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? files.length - 1 : null;
    if (to === null || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    const next = files[Math.max(0, Math.min(to, files.length - 1))];
    if (!next) return;
    choose(next, { soon: true });
    await tick();
    list?.querySelector<HTMLElement>('[aria-current="true"]')?.focus();
  }

  const count = (n: number) => n.toLocaleString();
  const QUOTE_MAX_LINES = 40;

  function quoteDiff(f: ChangedFile, diff: FileDiff): string {
    const raw = diff.text.replace(/\r\n/g, '\n').trimEnd();
    if (!raw) return `\`${f.path}\``;
    const allLines = raw.split('\n');
    const kept = allLines.slice(0, QUOTE_MAX_LINES);
    const suffix = allLines.length > QUOTE_MAX_LINES ? `\n… (${allLines.length - QUOTE_MAX_LINES} more lines)` : '';
    const fence = raw.includes('```') ? '````' : '```';
    return `\`${f.path}\`\n${fence}diff\n${kept.join('\n')}${suffix}\n${fence}`;
  }
</script>

{#snippet content()}
  <div class="bar" data-testid="changes-bar">
    <span class="meta">
      {#if changes?.repo}
        <span class="branch" title="The branch that is checked out">
          <GitBranch size={13} aria-hidden="true" />
          <span class="ui-truncate">{changes.branch ? displayText(changes.branch) : 'No branch (detached)'}</span>
        </span>
        {#if files.length > 0}
          <span data-testid="changes-summary">
            {count(files.length)}{changes.more ? '+' : ''}
            {files.length === 1 ? 'file' : 'files'}
            <span class="plus ui-num">+{count(sum.added)}</span>
            <span class="minus ui-num">−{count(sum.removed)}</span>
          </span>
        {/if}
      {/if}
      {#if repoTop}
        <span class="ui-truncate folder" title={`The repository that ${displayText(target.folder)} is in`}>{displayText(repoTop)}</span>
      {:else}
        <span class="ui-truncate folder" title={displayText(target.folder)}>{displayText(target.folder)}</span>
      {/if}
    </span>
    {#if waiter && !docked}
      <Button small class="waiting" data-testid="changes-waiting" onclick={() => goToWaiter(waiter.id)}>
        {displayText(store.titleOf(waiter.id))} is waiting for you{alsoWaiting > 0 ? `, and ${alsoWaiting} more` : ''}
      </Button>
    {/if}
    <Button variant="ghost" small disabled={reading || reverting} onclick={() => { notice = ''; void read(); }}>
      <RefreshCw size={14} aria-hidden="true" />
      {reading && changes ? 'Refreshing…' : 'Refresh'}
    </Button>
    {#if ondock}
      <Button variant="ghost" small data-testid="changes-dock" onclick={() => ondock(!docked)}>
        {docked ? 'Expand' : 'Dock beside chat'}
      </Button>
    {/if}
    <Button small data-autofocus onclick={onclose}>Close</Button>
  </div>

  {#if changes?.repo}
    <div class="scopes">
      <select class="ui-input" aria-label="Diff scope" bind:value={kind} disabled={reading || reverting}
        onchange={() => { notice = problem = ''; void tick().then(read); }}>
        <option value="worktree">Since last commit</option>
        <option value="turn" disabled={!canShow.turn}>This turn</option>
        <option value="session" disabled={!canShow.session}>This session</option>
        <option value="base">Vs base</option>
      </select>
      {#if turns.length > 1}
        <span>{kind === 'turn' || kind === 'session' ? 'Through turn' : 'Last turn'} {latest}</span>
        <select class="ui-input" aria-label="Revert to" bind:value={restoreTo} disabled={reading || reverting}>
          {#each turns.slice(0, -1).reverse() as turn (turn)}
            <option value={turn}>{turn === 0 ? 'Session start' : `After turn ${turn}`}</option>
          {/each}
        </select>
        <Button small disabled={reading || reverting} onclick={revert}
          title="Restore worktree changes since the selected checkpoint, keeping the index and branch">
          {reverting ? 'Reverting…' : 'Revert'}
        </Button>
      {/if}
    </div>
  {/if}
  {#if problem}<p role="alert" class="ui-notice" data-tone="error">{problem}</p>{/if}
  {#if notice}<p role="status" class="ui-notice" data-tone="info">{notice}</p>{/if}

  <div class="body" aria-busy={reading}>
    {#if error}
      <div class="ui-empty">
        <p class="ui-notice" data-tone="error" role="alert">{error}</p>
        <Button onclick={() => void read()}>Try again</Button>
      </div>
    {:else if !changes}
      <p class="quiet" role="status">Looking for changes…</p>
    {:else if !changes.repo}
      <div class="ui-empty" data-testid="changes-empty">
        <h2>Not a git repository</h2>
        <p>This folder isn't tracked by git, so there are no changes to show.</p>
      </div>
    {:else if files.length === 0}
      <div class="ui-empty" data-testid="changes-empty">
        {#if scope}
          <h2>No changes in this comparison</h2>
        {:else}
          <h2>No changes since the last commit</h2>
          <p>Everything here matches what was last committed{changes.branch ? ` on ${displayText(changes.branch)}` : ''}.</p>
        {/if}
      </div>
    {:else}
      <div class="split">
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <ul class="files" aria-label="Changed files" bind:this={list} onkeydown={onlistkey} data-testid="changes-files">
          {#each files as f (f.path)}
            {@const parts = splitPath(f.path)}
            <li>
              <button
                type="button"
                class="ui-row file"
                aria-current={f.path === chosen ? 'true' : undefined}
                class:selected={f.path === chosen}
                title={`${displayText(f.path)}\n${statusWords(f.status)}`}
                data-path={f.path}
                onclick={() => choose(f)}
              >
                <span class="letter" data-status={f.status} aria-hidden="true">{statusLetter(f.status)}</span>
                <span class="names">
                  <span class="ui-truncate name">{displayText(parts.name)}</span>
                  {#if parts.folder}<span class="ui-truncate where">{displayText(parts.folder)}</span>{/if}
                </span>
                <span class="ui-sr">{statusWords(f.status)}</span>
                {#if f.binary}
                  <span class="counts quiet">binary</span>
                {:else if f.added !== null}
                  <span class="counts ui-num">
                    {#if f.added}<span class="plus">+{count(f.added)}</span>{/if}
                    {#if f.removed}<span class="minus">−{count(f.removed)}</span>{/if}
                  </span>
                {/if}
              </button>
            </li>
          {/each}
          {#if changes.more}
            <li class="quiet more">There are more files than can be listed here.</li>
          {/if}
        </ul>

        <section class="diff" aria-label={file ? `Changes in ${displayText(file.path)}` : 'Changes'} data-testid="changes-diff">
          {#if file}
            {@const f = file}
            <header class="file-head">
              <span class="ui-truncate path" title={displayText(f.path)}>{displayText(f.path)}</span>
              <span class="status" data-status={f.status}>{statusWords(f.status)}</span>
              <span class="head-actions">
                {#if onquote && shown?.diff && !shown.diff.binary && !shown.error}
                  <Button
                    variant="ghost" small
                    data-testid="changes-quote"
                    title="Quote this file's diff into the chat composer"
                    onclick={() => onquote(quoteDiff(f, shown.diff!))}
                  >
                    Quote to composer
                  </Button>
                {/if}
                {#if f.status !== 'deleted'}
                  <Button
                    variant="ghost" small
                    aria-label={`Open ${displayText(f.path)} in your editor`}
                    title="Open this file in your editor"
                    onclick={() => void openInEditor(f)}
                  >
                    Open
                  </Button>
                {/if}
              </span>
            </header>
            {#if openNote}
              <p class="ui-notice" data-tone="info" role="status" data-testid="changes-open-note">{openNote}</p>
            {/if}
            {#if !shown}
              <p class="quiet" role="status">Reading the changes…</p>
            {:else if shown.error}
              <p class="ui-notice" data-tone="error" role="alert">{shown.error}</p>
            {:else if shown.diff?.binary}
              <p class="quiet" data-testid="changes-note">This is a binary file, so its changes can't be shown line by line.</p>
            {:else if rows.length === 0}
              <p class="quiet" data-testid="changes-note">{nothingToShow(f.status, shown.diff?.text ?? '')}</p>
            {:else}
              {#if shown.diff?.truncated}
                <p class="ui-notice" data-tone="info" data-testid="changes-note">
                  This file has a lot of changes, so only the first part is shown here.
                </p>
              {/if}
              <DiffLines {rows} />
            {/if}
          {/if}
        </section>
      </div>
    {/if}
  </div>
{/snippet}

{#if docked}
  <aside class="changes-dock ui-pane" aria-label={`Changes in ${name}`} data-testid="changes-dock-pane">
    <header class="dock-head">
      <h2 class="dock-title ui-truncate">Changes in {name}</h2>
    </header>
    {@render content()}
  </aside>
{:else}
  <Modal title={`Changes in ${name}`} large {onclose}>
    {@render content()}
  </Modal>
{/if}

<style>
  .changes-dock {
    flex: 0 1 460px;
    min-width: 300px;
    max-width: 50%;
    height: 100%;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    padding: var(--sp-3);
    margin-left: var(--sp-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sheet);
    background: var(--surface-0);
    overflow: hidden;
  }
  .dock-head {
    flex: none;
    margin-bottom: var(--sp-2);
  }
  .dock-title {
    margin: 0;
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--fg);
  }
  .changes-dock .bar {
    flex-wrap: wrap;
    margin: 0 0 var(--sp-2);
  }
  .changes-dock .split {
    grid-template-columns: 1fr;
    grid-template-rows: minmax(120px, 32%) 1fr;
  }
  .changes-dock .files {
    border-right: 0;
    border-bottom: 1px solid var(--border);
  }
  .bar {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    margin: calc(-1 * var(--sp-2)) 0 var(--sp-3);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .scopes {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-2);
    align-items: center;
    color: var(--fg-muted);
    font-size: var(--fs-sm);
    margin-bottom: var(--sp-2);
  }
  .scopes select {
    width: auto;
    font-size: inherit;
  }
  .meta {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: var(--sp-3);
  }
  .branch {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    max-width: 30ch;
  }
  .folder {
    min-width: 0;
    color: var(--fg-subtle);
  }
  .plus {
    color: var(--st-ok);
  }
  :global(.ui-btn.waiting) {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--st-waiting);
  }
  .minus {
    color: var(--st-error);
  }
  .body {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .quiet {
    margin: 0;
    padding: var(--sp-3);
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  .split {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(200px, 30%) 1fr;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .files {
    margin: 0;
    padding: var(--sp-1);
    list-style: none;
    overflow: auto;
    border-right: 1px solid var(--border);
    background: var(--surface-1);
  }
  .file {
    font-size: var(--fs-sm);
  }
  .letter {
    flex: none;
    width: 1.5ch;
    font-family: var(--font-mono);
    font-weight: 600;
    text-align: center;
    color: var(--st-working);
  }
  .letter[data-status='added'],
  .letter[data-status='untracked'] {
    color: var(--st-ok);
  }
  .letter[data-status='deleted'],
  .letter[data-status='conflicted'] {
    color: var(--st-error);
  }
  .names {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: baseline;
    gap: var(--sp-2);
  }
  .name {
    flex: none;
    max-width: 100%;
    color: var(--fg);
  }
  .where {
    min-width: 0;
    font-size: var(--fs-xs);
    color: var(--fg-subtle);
  }
  .counts {
    flex: none;
    display: inline-flex;
    gap: var(--sp-1);
    padding: 0;
    font-size: var(--fs-xs);
  }
  .more {
    padding: var(--sp-2) var(--sp-3);
  }
  .diff {
    min-width: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: var(--surface-0);
  }
  .file-head {
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: var(--sp-2) var(--sp-3);
    border-bottom: 1px solid var(--border);
    font-size: var(--fs-sm);
  }
  .path {
    min-width: 0;
    font-family: var(--font-mono);
    color: var(--fg);
  }
  .status {
    flex: none;
    color: var(--fg-subtle);
  }
  .head-actions {
    flex: none;
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1);
  }
  .diff .ui-notice {
    margin: var(--sp-2) var(--sp-3) 0;
  }
</style>
