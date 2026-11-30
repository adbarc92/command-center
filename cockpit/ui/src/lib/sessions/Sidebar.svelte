<script lang="ts">
  // The left column: every session, grouped by project folder. It renders only the slice
  // the store's tree hands it, so its cost follows what is on screen, not what is known.
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import EyeOff from '@lucide/svelte/icons/eye-off';
  import FolderPlus from '@lucide/svelte/icons/folder-plus';
  import Pin from '@lucide/svelte/icons/pin';
  import PinOff from '@lucide/svelte/icons/pin-off';
  import Plus from '@lucide/svelte/icons/plus';
  import SquareTerminal from '@lucide/svelte/icons/square-terminal';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
  import { displayText, relativeTime, terminalTitle } from './format';
  import SessionRow from './SessionRow.svelte';
  import { sessionTab, terminalTab, type SessionsStore } from './store.svelte';
  import { SHOW_MORE_STEP } from './tree';

  interface Props {
    store: SessionsStore;
    /** Open the new-session dialog, optionally with a folder already chosen. */
    onnew: (folder?: string) => void;
    onaddfolder: () => void;
  }
  let { store, onnew, onaddfolder }: Props = $props();

  const tree = $derived(store.tree);

  /** Arrow keys walk the rows; Left and Right fold and unfold a project. */
  function onkeydown(event: KeyboardEvent) {
    const body = event.currentTarget as HTMLElement;
    const target = event.target as HTMLElement;
    if (!target.matches('[data-nav]')) return;
    const rows = Array.from(body.querySelectorAll<HTMLElement>('[data-nav]'));
    const at = rows.indexOf(target);
    let next: HTMLElement | undefined;
    if (event.key === 'ArrowDown') next = rows[at + 1];
    else if (event.key === 'ArrowUp') next = rows[at - 1];
    else if (event.key === 'Home') next = rows[0];
    else if (event.key === 'End') next = rows[rows.length - 1];
    else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      const expanded = target.getAttribute('aria-expanded');
      if (expanded === null) return;
      if ((event.key === 'ArrowRight') === (expanded === 'false')) target.click();
      event.preventDefault();
      return;
    } else return;
    event.preventDefault();
    next?.focus();
  }
</script>

<aside class="ui-pane sidebar" aria-label="Sessions">
  <div class="ui-pane-header">
    <span>Sessions</span>
    {#if store.scanError}
      <span class="scan-error ui-truncate" role="status" title={`${store.scanError}\nShowing the last result. Trying again every few seconds.`}>
        <TriangleAlert size={12} aria-hidden="true" />
        <span class="ui-truncate">Can't read sessions, retrying</span>
      </span>
    {/if}
    <span class="ui-spacer"></span>
    <button type="button" class="ui-icon-btn" aria-label="New session" title="New session" onclick={() => onnew()}>
      <Plus size={15} aria-hidden="true" />
    </button>
    <button type="button" class="ui-icon-btn" aria-label="Add folder" title="Add folder" onclick={onaddfolder}>
      <FolderPlus size={15} aria-hidden="true" />
    </button>
  </div>

  <div class="filter">
    <input
      class="ui-input"
      type="search"
      placeholder="Filter sessions and folders"
      aria-label="Filter sessions and folders"
      bind:value={store.filter}
    />
  </div>

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="ui-pane-body" {onkeydown}>
    {#if !store.ready}
      <p class="note">Reading sessions…</p>
    {:else if tree.projects.length === 0 && tree.filtering}
      <p class="note">Nothing matches “{store.filter.trim()}”. The filter looks at session titles and folder names.</p>
    {:else if tree.projects.length === 0 && tree.olderCount === 0}
      <p class="note">No sessions yet. Start one with New session, or add a folder to keep it here.</p>
    {/if}

    <ul class="tree">
      {#each tree.projects as project (project.key)}
        <li data-testid="project" data-project-key={project.key}>
          <div class="ui-row project">
            <button
              type="button"
              class="toggle"
              data-nav
              aria-expanded={!project.collapsed}
              title={displayText(project.path) || 'Sessions whose transcript does not record a folder'}
              onclick={() => store.toggleCollapsed(project.key, project.collapsed)}
            >
              {#if project.collapsed}
                <ChevronRight size={14} aria-hidden="true" />
              {:else}
                <ChevronDown size={14} aria-hidden="true" />
              {/if}
              <span class="ui-truncate name">{project.name}</span>
              {#if project.hidden}
                <span class="ui-subtle ended" title="A hidden folder, listed while something is running in it">hidden</span>
              {/if}
              {#if project.pinned}
                <span class="pin-mark" title="Pinned"><Pin size={11} aria-hidden="true" /></span>
              {/if}
            </button>
            <span class="count ui-num" aria-label={`${project.count} sessions`}>{project.count}</span>
            {#if project.path}
              <span class="actions">
                <button
                  type="button"
                  class="ui-icon-btn"
                  aria-label={`New session in ${project.name}`}
                  title="New session here"
                  onclick={() => onnew(project.path)}
                >
                  <Plus size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  class="ui-icon-btn"
                  aria-label={project.pinned ? `Unpin ${project.name}` : `Pin ${project.name}`}
                  title={project.pinned ? 'Unpin folder' : 'Pin folder to the top'}
                  onclick={() => store.setPinned(project.path, !project.pinned)}
                >
                  {#if project.pinned}
                    <PinOff size={14} aria-hidden="true" />
                  {:else}
                    <Pin size={14} aria-hidden="true" />
                  {/if}
                </button>
                {#if !project.hidden}
                  <button
                    type="button"
                    class="ui-icon-btn"
                    aria-label={`Hide ${project.name}`}
                    title="Hide folder from this list (Add folder brings it back). What is running in it stays listed."
                    onclick={() => store.hideFolder(project.path)}
                  >
                    <EyeOff size={14} aria-hidden="true" />
                  </button>
                {/if}
              </span>
            {/if}
          </div>

          {#if !project.collapsed}
            <ul>
              {#each project.terminals as pty (pty.ptyId)}
                <li class="terminal" data-testid="terminal-row">
                  <button
                    type="button"
                    class="ui-row"
                    class:selected={store.selectedTab === terminalTab(pty.ptyId)}
                    data-nav
                    aria-current={store.selectedTab === terminalTab(pty.ptyId) ? 'true' : undefined}
                    title={`${terminalTitle(pty)}\n${pty.alive ? 'Running in this window' : 'Ended'}\nFolder: ${displayText(pty.cwd)}\nStarted: ${relativeTime(pty.startedAtMs, store.now)}`}
                    onclick={() => store.openTerminal(pty.ptyId)}
                  >
                    <SquareTerminal size={13} aria-hidden="true" />
                    <span class="ui-truncate grow">{terminalTitle(pty)}</span>
                    {#if !pty.alive}<span class="ui-subtle ended">ended</span>{/if}
                  </button>
                </li>
              {/each}
              {#each project.sessions as summary (summary.id)}
                <SessionRow
                  {store}
                  {summary}
                  selected={store.selectedTab === sessionTab(summary.id)}
                  onopen={() => store.openSession(summary.id)}
                />
              {/each}
              {#if project.moreCount > 0}
                <li>
                  <button type="button" class="ui-row more" data-nav onclick={() => store.showMore(project.key)}>
                    <span class="ui-num">
                      {project.moreCount > SHOW_MORE_STEP
                        ? `Show ${SHOW_MORE_STEP} more of ${project.moreCount}`
                        : `Show ${project.moreCount} more`}
                    </span>
                  </button>
                </li>
              {:else if project.sessions.length === 0 && project.terminals.length === 0}
                <li class="none">No sessions here yet.</li>
              {/if}
            </ul>
          {/if}
        </li>
      {/each}
    </ul>

    {#if tree.truncatedCount > 0}
      <p class="note">
        <span class="ui-num">{tree.truncatedCount}</span> more matches are not shown. Type more to narrow the filter.
      </p>
    {/if}
    {#if tree.olderCount > 0}
      <button type="button" class="ui-row older" data-nav aria-expanded="false" onclick={() => (store.showOlder = true)}>
        <ChevronRight size={14} aria-hidden="true" />
        <span class="grow">Older projects</span>
        <span class="count ui-num">{tree.olderCount}</span>
      </button>
    {:else if store.showOlder && !tree.filtering && tree.projects.some((p) => p.older)}
      <button type="button" class="ui-row older" data-nav onclick={() => (store.showOlder = false)}>
        <ChevronDown size={14} aria-hidden="true" />
        <span class="grow">Hide older projects</span>
      </button>
    {/if}
  </div>
</aside>

<style>
  .sidebar {
    height: 100%;
  }
  .scan-error {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1);
    font-weight: 400;
    font-size: var(--fs-xs);
    color: var(--st-error);
  }
  .filter {
    flex: none;
    display: flex;
    padding: var(--sp-2);
    border-bottom: 1px solid var(--border);
  }
  .filter .ui-input {
    flex: 1;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .tree {
    padding-bottom: var(--sp-2);
  }
  .project {
    padding-left: var(--sp-1);
    gap: var(--sp-1);
    cursor: default;
  }
  .toggle {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: var(--sp-1);
    align-self: stretch;
    padding: 0;
    border: 0;
    background: transparent;
    text-align: left;
    font-weight: 500;
    color: var(--fg);
    cursor: pointer;
  }
  .pin-mark {
    flex: none;
    display: inline-flex;
    color: var(--fg-subtle);
  }
  .count {
    flex: none;
    min-width: 16px;
    padding-right: var(--sp-1);
    text-align: right;
    font-size: var(--fs-xs);
    color: var(--fg-subtle);
  }
  .actions {
    display: none;
    flex: none;
  }
  .project:hover .actions,
  .project:focus-within .actions {
    display: inline-flex;
  }
  .project:hover .count,
  .project:focus-within .count {
    display: none;
  }
  .terminal .ui-row,
  .more {
    padding-left: var(--sp-5);
  }
  .more,
  .older {
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  .older {
    padding-left: var(--sp-1);
    gap: var(--sp-1);
  }
  .grow {
    flex: 1;
  }
  .ended {
    flex: none;
    font-size: var(--fs-xs);
  }
  .none,
  .note {
    margin: 0;
    padding: var(--sp-1) var(--sp-3) var(--sp-1) var(--sp-5);
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  .note {
    padding: var(--sp-3);
  }
</style>
