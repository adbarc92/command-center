<script lang="ts">
  // Category 2 — Cross-Project Workspace Status across pinned repos.
  // Active repos render ultra-briefly; quiet repos collapse under a single expandable line.
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import GitCommitHorizontal from '@lucide/svelte/icons/git-commit-horizontal';
  import GitPullRequest from '@lucide/svelte/icons/git-pull-request';
  import { displayText } from '../sessions/format';
  import type { ProjectStatusSummary, RemoteRepoStatus } from './types';

  interface Props {
    activeProjects: readonly ProjectStatusSummary[];
    quietProjects: readonly ProjectStatusSummary[];
    remoteByRepo: ReadonlyMap<string, RemoteRepoStatus>;
    loadingRemote: boolean;
    remoteStatus: string | null;
  }
  let { activeProjects, quietProjects, remoteByRepo, loadingRemote, remoteStatus }: Props = $props();

  let showQuiet = $state(false);
  /** The repos whose PRs and CI could not be read. Nothing said about them would look like none open. */
  const unread = $derived(
    [...activeProjects, ...quietProjects].filter((p) => remoteByRepo.get(p.repoKey.toLowerCase())?.error),
  );
</script>

<section class="band" data-testid="brief-projects-band" aria-label="Workspace status">
  <header class="band-head">
    <h2>Workspace status</h2>
    <span class="meta">
      {#if loadingRemote}
        Checking PRs…
      {:else if remoteStatus === 'gh_unavailable'}
        Local only (gh unavailable)
      {:else if remoteStatus === 'partial'}
        <span data-testid="projects-pr-unread" title={unread.map((p) => displayText(p.name)).join(', ')}>
          {unread.length > 0 ? `PRs not read for ${unread.length} ${unread.length === 1 ? 'repo' : 'repos'}` : 'PRs could not be read'}
        </span>
      {/if}
    </span>
  </header>

  {#if activeProjects.length === 0 && quietProjects.length === 0}
    <p class="empty" data-testid="projects-empty">Pin repositories in the Explorer to track them here.</p>
  {:else}
    {#if activeProjects.length === 0}
      <p class="empty">No active repo changes in this window.</p>
    {:else}
      <ul class="list" data-testid="active-projects-list">
        {#each activeProjects as repo (repo.repoKey)}
          {@const remote = remoteByRepo.get(repo.repoKey.toLowerCase())}
          {@const failingPrs = (remote?.prs ?? []).filter((p) => p.checksState === 'failing')}
          <li class="repo-row" data-testid="project-status-row" data-repo={repo.repoKey}>
            <div class="row-top">
              <span class="name">{displayText(repo.name)}</span>
              {#if repo.branch}<span class="branch">{displayText(repo.branch)}</span>{/if}
              <div class="chips ui-num">
                {#if repo.commits.length > 0}
                  <span class="chip" title={repo.commits.map((c) => `${c.hash} ${displayText(c.subject)}`).join('\n')}>
                    <GitCommitHorizontal size={12} aria-hidden="true" />
                    {repo.commits.length} {repo.commits.length === 1 ? 'commit' : 'commits'}
                  </span>
                {/if}
                {#if remote && remote.prs.length > 0}
                  <span class="chip" class:fail={failingPrs.length > 0} data-testid="project-pr-chip">
                    <GitPullRequest size={12} aria-hidden="true" />
                    {remote.prs.length} PR{remote.prs.length === 1 ? '' : 's'}
                    {#if failingPrs.length > 0}· {failingPrs.length} red CI{/if}
                  </span>
                {/if}
                {#if repo.workGraph && repo.workGraph.openGateCount > 0}
                  <span class="chip gate">
                    {repo.workGraph.openGateCount} {repo.workGraph.openGateCount === 1 ? 'gate' : 'gates'}
                  </span>
                {/if}
                {#if repo.openSpinoffCount > 0}
                  <span class="chip">
                    {repo.openSpinoffCount} {repo.openSpinoffCount === 1 ? 'spinoff' : 'spinoffs'}
                  </span>
                {/if}
              </div>
            </div>

            {#if repo.commits.length > 0}
              <p class="sub ui-truncate">
                Latest: {displayText(repo.commits[0].subject)}
              </p>
            {/if}
            {#if repo.workGraph && repo.workGraph.topReady.length > 0}
              <p class="sub ui-truncate">
                Next ready ({repo.workGraph.readyCount}):
                {repo.workGraph.topReady.map((n) => `${displayText(n.id)} ${displayText(n.title)}`).join(' · ')}
              </p>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}

    {#if quietProjects.length > 0}
      <div class="quiet-wrap">
        <button
          type="button"
          class="quiet-toggle"
          data-testid="quiet-projects-toggle"
          aria-expanded={showQuiet}
          onclick={() => (showQuiet = !showQuiet)}
        >
          <ChevronRight size={13} class="chev {showQuiet ? 'open' : ''}" aria-hidden="true" />
          <span class="ui-num">{quietProjects.length}</span>
          <span>{quietProjects.length === 1 ? 'repo' : 'repos'} quiet</span>
        </button>

        {#if showQuiet}
          <ul class="quiet-list" data-testid="quiet-projects-list">
            {#each quietProjects as repo (repo.repoKey)}
              <li class="quiet-row" data-testid="quiet-project-row">
                <span class="name">{displayText(repo.name)}</span>
                {#if repo.branch}<span class="branch">{displayText(repo.branch)}</span>{/if}
                {#if repo.workGraph && repo.workGraph.readyCount > 0}
                  <span class="ready ui-num">{repo.workGraph.readyCount} ready</span>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {/if}
  {/if}
</section>

<style>
  .band {
    padding: var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-2);
    min-width: 0;
  }
  .band-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--sp-2);
    margin-bottom: var(--sp-2);
  }
  h2 {
    margin: 0;
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--fg);
  }
  .meta {
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .empty {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .repo-row {
    padding-bottom: var(--sp-2);
    border-bottom: 1px solid var(--border);
  }
  .repo-row:last-child {
    padding-bottom: 0;
    border-bottom: 0;
  }
  .row-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px var(--sp-2);
  }
  .name {
    font-size: var(--fs-sm);
    font-weight: 500;
    color: var(--fg);
  }
  .branch {
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-left: auto;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 1px 6px;
    border: 1px solid var(--border);
    border-radius: var(--radius-xs, 3px);
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .chip.fail {
    border-color: var(--st-error);
    color: var(--st-error);
  }
  .chip.gate {
    border-color: var(--accent);
    color: var(--accent);
  }
  .sub {
    margin: 3px 0 0;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .quiet-wrap {
    margin-top: var(--sp-2);
    padding-top: var(--sp-2);
    border-top: 1px solid var(--border);
  }
  .quiet-toggle {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 6px 2px 2px;
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    font: inherit;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
    cursor: pointer;
  }
  .quiet-toggle:hover {
    color: var(--fg);
    background: var(--surface-3);
  }
  .quiet-toggle :global(.chev) {
    transition: transform 120ms ease;
  }
  .quiet-toggle :global(.chev.open) {
    transform: rotate(90deg);
  }
  .quiet-list {
    list-style: none;
    margin: var(--sp-1) 0 0;
    padding: 0 0 0 var(--sp-3);
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .quiet-row {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .quiet-row .ready {
    margin-left: auto;
  }
</style>
