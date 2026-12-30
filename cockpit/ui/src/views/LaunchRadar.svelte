<script lang="ts">
  import { onMount } from 'svelte';
  import {
    filterProjects,
    filterQueue,
    folderForItem,
    formatBlockerLabel,
    formatDistance,
    formatElapsed,
    isRedCi,
    spinoffPayloadForItem,
    spinoffPayloadForProject,
  } from '../lib/radar/logic';
  import { launchRadar, type LaunchRadarStore } from '../lib/radar/store.svelte';
  import type { RadarProject } from '../lib/radar/types';
  import { workbench } from '../lib/shell/workbench.svelte';

  let { radar = launchRadar }: { radar?: LaunchRadarStore } = $props();

  let query = $state('');
  let pillarClass = $state('');
  let source = $state('');
  // Null until edited, so saved or detected paths show through.
  let pillarsDraft = $state<string | null>(null);
  let docsDraft = $state<string | null>(null);

  const snapshot = $derived(radar.snapshot);
  const allProjects = $derived(snapshot?.projects ?? []);
  const allItems = $derived(snapshot?.queue ?? []);
  const hideQuarantined = $derived(radar.hideQuarantined);
  const projects = $derived(filterProjects(allProjects, { query, pillarClass, hideQuarantined }));
  const queue = $derived(filterQueue(allItems, { query, pillarClass, source, hideQuarantined }));
  const pillars = $derived(
    [...new Set([...allProjects, ...allItems].map((entry) => entry.pillarClass))].sort(),
  );
  const sources = $derived([...new Set(allItems.map((item) => item.source))].sort());
  const pillarsValue = $derived(
    pillarsDraft ?? radar.prefs.pillarsPath ?? snapshot?.pillarsPath ?? '',
  );
  const docsValue = $derived(docsDraft ?? radar.prefs.docsHubDir ?? snapshot?.docsHubDir ?? '');

  onMount(() => {
    void radar.load();
  });

  function back() {
    workbench.show('sessions');
  }

  function onKeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.defaultPrevented || workbench.blocked) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('input, textarea, select')) return;
    event.preventDefault();
    back();
  }

  function saveConfig(event: SubmitEvent) {
    event.preventDefault();
    void radar.savePaths(pillarsValue, docsValue);
  }

  function formatBurn(usd: number | null | undefined = 0, tokens: number | null | undefined = 0): string {
    const safeUsd = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
    const safeTokens = typeof tokens === 'number' && Number.isFinite(tokens) ? tokens : 0;
    return `$${safeUsd.toFixed(2)} · ${safeTokens.toLocaleString('en-US')} tokens`;
  }

  function gitChips(project: RadarProject): string[] {
    const chips: string[] = [];
    if (project.branch) chips.push(project.branch);
    if (project.ahead > 0) chips.push(`↑${project.ahead}`);
    if (project.behind > 0) chips.push(`↓${project.behind}`);
    if (project.stagedCount > 0) chips.push(`${project.stagedCount} staged`);
    if (project.dirtyCount > 0) chips.push(`${project.dirtyCount} dirty`);
    if (project.untrackedCount > 0) chips.push(`${project.untrackedCount} untracked`);
    return chips;
  }

  function webUrl(url: string | null): string | undefined {
    return url && /^https?:\/\//i.test(url) ? url : undefined;
  }
</script>

<svelte:window onkeydown={onKeydown} />

{#snippet configForm()}
  <form class="config" onsubmit={saveConfig}>
    <label>
      Pillars file
      <input
        type="text"
        data-testid="radar-pillars-path"
        placeholder="/path/to/pillars.json"
        value={pillarsValue}
        oninput={(event) => (pillarsDraft = event.currentTarget.value)}
      />
    </label>
    <label>
      Docs hub folder
      <input
        type="text"
        data-testid="radar-docs-hub-dir"
        placeholder="/path/to/docs"
        value={docsValue}
        oninput={(event) => (docsDraft = event.currentTarget.value)}
      />
    </label>
    <button type="submit" data-testid="radar-config-save">Save</button>
  </form>
{/snippet}

<section class="radar" data-testid="launch-radar" aria-label="Launch Radar">
  <header>
    <button type="button" data-testid="radar-back" onclick={back}>Back</button>
    <h1>Launch Radar</h1>
    <span class="chip good">Zero-token</span>
    <button
      type="button"
      data-testid="radar-regime-toggle"
      title="Switch to {radar.regime === 'runway' ? 'Sovereign' : 'Runway'} ranking"
      disabled={radar.activity !== null}
      onclick={() => void radar.toggleRegime()}
    >
      {radar.regime === 'runway' ? 'Runway' : 'Sovereign'}
    </button>
    <span class="muted" data-testid="radar-elapsed">
      {#if snapshot}
        {formatElapsed(snapshot.elapsedMs)} · cache {snapshot.cacheStats.hits} hit / {snapshot
          .cacheStats.misses} miss · git {snapshot.cacheStats.gitRan} ran / {snapshot.cacheStats
          .gitSkipped} skipped
      {:else}
        —
      {/if}
    </span>
    <span class="spacer"></span>
    <button
      type="button"
      data-testid="radar-refresh"
      title="Rescan local files and git"
      disabled={radar.activity !== null}
      onclick={() => void radar.load(true)}
    >
      {radar.activity === 'scan' ? 'Scanning…' : 'Refresh'}
    </button>
    <button
      type="button"
      data-testid="radar-refresh-prs"
      title="Fetch pull requests from GitHub (uses the network)"
      disabled={radar.activity !== null || !snapshot?.configured}
      onclick={() => void radar.refreshPrs()}
    >
      {radar.activity === 'prs' ? 'Fetching PRs…' : 'Refresh PRs'}
    </button>
  </header>

  {#if radar.error}
    <p class="notice bad" role="alert" data-testid="radar-error">{radar.error}</p>
  {/if}

  {#if !snapshot}
    {#if !radar.error}
      <p class="muted">Scanning local projects…</p>
    {/if}
  {:else if !snapshot.configured}
    <div class="card" data-testid="radar-unconfigured">
      <h2>Set up Launch Radar</h2>
      <p class="muted">Choose your pillars file and docs hub folder. Scans stay on this machine.</p>
      {@render configForm()}
    </div>
  {:else}
    <div class="strip" data-testid="radar-burn-framing">
      <strong>
        {(snapshot.regime ?? radar.regime) === 'runway'
          ? 'Burn -> Launch Readiness / Cash Gate'
          : 'Burn -> Shipped Milestones'}
      </strong>
      <span class="chip">{formatBurn(snapshot.totalBurnUsd, snapshot.totalBurnTokens)}</span>
    </div>
    <div class="strip" data-testid="radar-backpressure">
      <strong>
        Desk P1: {snapshot.backpressure.openDeskP1} / {snapshot.backpressure.maxOpenDeskP1}
      </strong>
      {#if snapshot.backpressure.throttled}
        <span class="chip bad" data-testid="radar-throttled">THROTTLED</span>
      {/if}
      <button
        type="button"
        data-testid="radar-quarantine-toggle"
        aria-pressed={!hideQuarantined}
        title="{snapshot.backpressure.quarantinedRepos} repos and {snapshot.backpressure
          .quarantinedItems} items are quarantined"
        onclick={() => void radar.setHideQuarantined(!hideQuarantined)}
      >
        POST-10K: {hideQuarantined ? 'hidden' : 'shown'}
      </button>
      <input
        type="search"
        data-testid="radar-search"
        aria-label="Search projects and queue"
        placeholder="Search"
        bind:value={query}
      />
      <select data-testid="radar-pillar-filter" aria-label="Pillar" bind:value={pillarClass}>
        <option value="">All pillars</option>
        {#each pillars as pillar (pillar)}
          <option value={pillar}>{pillar}</option>
        {/each}
      </select>
      <select data-testid="radar-source-filter" aria-label="Queue source" bind:value={source}>
        <option value="">All sources</option>
        {#each sources as name (name)}
          <option value={name}>{name}</option>
        {/each}
      </select>
      <span class="muted">
        {snapshot.prCacheUpdatedAtMs === null
          ? 'PRs not fetched yet'
          : `PRs cached ${new Date(snapshot.prCacheUpdatedAtMs).toLocaleString()}`}
      </span>
      <details>
        <summary>Paths</summary>
        {@render configForm()}
      </details>
    </div>

    {#if snapshot.warnings.length > 0}
      <ul class="notice" data-testid="radar-warnings">
        {#each snapshot.warnings as warning, i (i)}
          <li>{warning}</li>
        {/each}
      </ul>
    {/if}

    <h2>Projects <span class="muted">{projects.length}</span></h2>
    {#if projects.length === 0}
      <p class="muted">No projects match these filters.</p>
    {/if}
    <ul class="rows">
      {#each projects as project (project.repoKey)}
        <li class="card" class:dim={project.quarantined} data-testid="radar-project-row">
          <div class="line">
            <span class="chip">{project.pillarClass} ×{project.weight}</span>
            <strong title={project.repoKey}>{project.name}</strong>
            {#if (project.burnRuns ?? 0) > 0 || (project.burnUsd ?? 0) > 0}
              <span class="chip" data-testid="radar-project-burn">
                {formatBurn(project.burnUsd, project.burnTokens)}
              </span>
            {/if}
            {#if project.quarantined}<span class="chip">POST-10K</span>{/if}
            {#if project.freeze}<span class="chip">Freeze: {project.freeze}</span>{/if}
            {#if project.launchReadinessPct === null}
              <span class="muted" data-testid="radar-readiness">—</span>
            {:else}
              <progress
                max="100"
                value={project.launchReadinessPct}
                aria-label="{project.name} launch readiness"
              ></progress>
              <span data-testid="radar-readiness">{Math.round(project.launchReadinessPct)}%</span>
              <span class="muted">{formatDistance(project)}</span>
            {/if}
            <span class="spacer"></span>
            <button
              type="button"
              data-testid="radar-jump-btn"
              disabled={!project.exists}
              onclick={() => radar.openRepo(project.path, project.repoKey)}
            >
              Jump
            </button>
            <button
              type="button"
              data-testid="radar-spinoff-btn"
              disabled={!project.exists}
              onclick={() => radar.openSpinoff(spinoffPayloadForProject(project))}
            >
              Spinoff
            </button>
          </div>
          <div class="line" title={project.nextBlocker.sourcePath}>
            <span class="muted">Next</span>
            <span data-testid="radar-blocker">{formatBlockerLabel(project.nextBlocker)}</span>
            {#if project.openGates > 0}
              <span class="chip warn">{project.openGates} open gates</span>
            {/if}
          </div>
          <div class="line">
            {#if !project.exists}
              <span class="chip bad">Folder missing</span>
            {:else if project.gitError}
              <span class="chip bad" title={project.gitError}>Git error</span>
            {:else}
              {#each gitChips(project) as chip, chipIndex (chipIndex)}
                <span class="chip">{chip}</span>
              {/each}
            {/if}
            {#each project.openPrs as pr, prIndex (prIndex)}
              <a
                class="chip"
                class:bad={isRedCi(pr)}
                data-testid="radar-pr-chip"
                href={webUrl(pr.url)}
                target="_blank"
                rel="noreferrer"
                title="{pr.title} ({pr.checksState || 'no checks'})"
              >
                #{pr.number}{pr.isDraft ? ' draft' : ''}{isRedCi(pr) ? ' CI red' : ''}
              </a>
            {/each}
            {#if project.prError}
              <span class="chip bad" title={project.prError}>PR error</span>
            {/if}
            {#if project.openDeskCount > 0}
              <span class="chip">{project.openDeskCount} desk</span>
            {/if}
            {#if project.openRemoteCount > 0}
              <span class="chip">{project.openRemoteCount} remote</span>
            {/if}
            {#if project.openOvernightCount > 0}
              <span class="chip">{project.openOvernightCount} overnight</span>
            {/if}
          </div>
        </li>
      {/each}
    </ul>

    <h2>Highest-leverage queue <span class="muted">{queue.length}</span></h2>
    {#if queue.length === 0}
      <p class="muted">No queue items match these filters.</p>
    {/if}
    <ul class="rows">
      {#each queue as item, i (`${item.source}:${item.id}:${i}`)}
        {@const folder = folderForItem(item, allProjects)}
        {@const payload = spinoffPayloadForItem(item, allProjects)}
        {@const href = webUrl(item.url)}
        <li class="card" class:dim={item.quarantined} data-testid="radar-queue-row">
          <div class="line">
            <strong class="score" title="Leverage score">
              {Number(item.leverageScore.toFixed(1))}
            </strong>
            <span class="chip">{item.source}</span>
            <span class="chip">{item.pillarClass} ×{item.weight}</span>
            {#if item.priority}<span class="chip">{item.priority}</span>{/if}
            {#if item.quarantined}<span class="chip">POST-10K</span>{/if}
            {#if item.repoKey}<span class="muted">{item.repoKey}</span>{/if}
            {#if href}
              <a {href} target="_blank" rel="noreferrer" title={item.summary}>{item.title}</a>
            {:else}
              <span title={item.summary}>{item.title}</span>
            {/if}
            {#each item.gates as gate, gateIndex (gateIndex)}
              <span class="chip warn">{gate}</span>
            {/each}
            {#if item.estMin !== null}<span class="muted">{item.estMin} min</span>{/if}
            <span class="spacer"></span>
            <button
              type="button"
              data-testid="radar-jump-btn"
              disabled={!folder}
              onclick={() => folder && radar.openRepo(folder, item.repoKey)}
            >
              Jump
            </button>
            <button
              type="button"
              data-testid="radar-spinoff-btn"
              disabled={!payload}
              onclick={() => payload && radar.openSpinoff(payload)}
            >
              Spinoff
            </button>
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  /* Tints derive from currentColor so the view follows the active theme. */
  .radar {
    --line: color-mix(in srgb, currentColor 18%, transparent);
    --tint: color-mix(in srgb, currentColor 6%, transparent);
    box-sizing: border-box;
    height: 100%;
    overflow: auto;
    padding: 16px 20px;
    font-size: 13px;
  }

  h1,
  h2 {
    margin: 0;
    font-size: 16px;
  }

  h2 {
    margin: 18px 0 8px;
    font-size: 14px;
  }

  header,
  .strip,
  .line,
  .config {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .strip {
    margin-top: 12px;
    padding: 8px 10px;
    border: 1px solid var(--line);
    border-radius: 8px;
  }

  .card {
    padding: 8px 10px;
    border: 1px solid var(--line);
    border-radius: 8px;
    background: var(--tint);
  }

  div.card {
    margin-top: 16px;
  }

  div.card h2 {
    margin-top: 0;
  }

  .rows {
    display: grid;
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .line + .line {
    margin-top: 6px;
  }

  .config {
    align-items: end;
    margin-top: 8px;
  }

  .config label {
    display: grid;
    flex: 1 1 260px;
    gap: 4px;
  }

  .spacer {
    flex: 1;
  }

  .muted {
    opacity: 0.65;
  }

  .dim {
    opacity: 0.6;
  }

  .score {
    min-width: 3em;
    font-variant-numeric: tabular-nums;
  }

  .chip {
    padding: 1px 7px;
    border: 1px solid var(--line);
    border-radius: 999px;
    color: inherit;
    font-size: 11px;
    text-decoration: none;
  }

  .good {
    border-color: #2f9e62;
  }

  .warn {
    border-color: #c98a1b;
  }

  .bad {
    border-color: #d64545;
    background: color-mix(in srgb, #d64545 18%, transparent);
  }

  .notice {
    margin: 12px 0 0;
    padding: 8px 10px 8px 24px;
    border: 1px solid var(--line);
    border-radius: 8px;
  }

  p.notice {
    padding-left: 10px;
  }

  p.notice.bad {
    border-color: #d64545;
  }

  progress {
    width: 120px;
  }

  button,
  input,
  select {
    padding: 4px 9px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--tint);
    color: inherit;
    font: inherit;
  }

  button:not(:disabled) {
    cursor: pointer;
  }

  button:disabled {
    opacity: 0.45;
  }

  button[aria-pressed='true'] {
    border-color: currentColor;
  }
</style>
