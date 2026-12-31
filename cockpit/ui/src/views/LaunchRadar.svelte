<script lang="ts">
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import GitPullRequest from '@lucide/svelte/icons/git-pull-request';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import { onMount } from 'svelte';
  import {
    filterProjects,
    filterQueue,
    folderForItem,
    formatBlockerLabel,
    formatDistance,
    formatElapsed,
    groupProjectsByTier,
    isRedCi,
    spinoffPayloadForItem,
    spinoffPayloadForProject,
  } from '../lib/radar/logic';
  import { launchRadar, type LaunchRadarStore } from '../lib/radar/store.svelte';
  import type { RadarProject } from '../lib/radar/types';
  import { workbench } from '../lib/shell/workbench.svelte';
  import { Badge, Button } from '../lib/ui';

  let { radar = launchRadar }: { radar?: LaunchRadarStore } = $props();

  let query = $state('');
  let pillarClass = $state('');
  let source = $state('');
  let showPaths = $state(false);
  let collapsedTiers = $state<Record<string, boolean>>({});
  // Null until edited, so saved or detected paths show through.
  let pillarsDraft = $state<string | null>(null);
  let docsDraft = $state<string | null>(null);

  const snapshot = $derived(radar.snapshot);
  const allProjects = $derived(snapshot?.projects ?? []);
  const allItems = $derived(snapshot?.queue ?? []);
  const hideQuarantined = $derived(radar.hideQuarantined);
  const activeRegime = $derived(snapshot?.regime ?? radar.regime);
  const projects = $derived(filterProjects(allProjects, { query, pillarClass, hideQuarantined }));
  const tiers = $derived(groupProjectsByTier(projects));
  const queue = $derived(filterQueue(allItems, { query, pillarClass, source, hideQuarantined }));
  const pillars = $derived(
    [...new Set([...allProjects, ...allItems].map((entry) => entry.pillarClass))].sort(),
  );
  const sources = $derived([...new Set(allItems.map((item) => item.source))].sort());
  const pillarsValue = $derived(
    pillarsDraft ?? radar.prefs.pillarsPath ?? snapshot?.pillarsPath ?? '',
  );
  const docsValue = $derived(docsDraft ?? radar.prefs.docsHubDir ?? snapshot?.docsHubDir ?? '');

  const totalOpenGates = $derived(projects.reduce((sum, p) => sum + (Number.isFinite(p.openGates) ? p.openGates : 0), 0));
  const totalRedCi = $derived(projects.reduce((sum, p) => sum + p.openPrs.filter(isRedCi).length, 0));
  const deskPct = $derived.by(() => {
    const bp = snapshot?.backpressure;
    if (!bp || !bp.maxOpenDeskP1) return 0;
    return Math.min(100, Math.max(0, (bp.openDeskP1 / bp.maxOpenDeskP1) * 100));
  });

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

  function toggleTier(id: string) {
    collapsedTiers = { ...collapsedTiers, [id]: !collapsedTiers[id] };
  }

  function safeUsd(usd: number | null | undefined): string {
    const n = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;
    return `$${n.toFixed(2)}`;
  }

  function safeTokens(tokens: number | null | undefined): string {
    const n = typeof tokens === 'number' && Number.isFinite(tokens) ? tokens : 0;
    return `${n.toLocaleString('en-US')} tokens`;
  }

  function gitCountsSummary(project: RadarProject): string {
    const parts: string[] = [];
    if (project.ahead > 0) parts.push(`↑${project.ahead}`);
    if (project.behind > 0) parts.push(`↓${project.behind}`);
    if (project.stagedCount > 0) parts.push(`${project.stagedCount} staged`);
    if (project.dirtyCount > 0) parts.push(`${project.dirtyCount} dirty`);
    if (project.untrackedCount > 0) parts.push(`${project.untrackedCount} untracked`);
    return parts.join(' · ');
  }

  function queueCountsSummary(project: RadarProject): string {
    const parts: string[] = [];
    if (project.openDeskCount > 0) parts.push(`${project.openDeskCount} desk`);
    if (project.openRemoteCount > 0) parts.push(`${project.openRemoteCount} remote`);
    if (project.openOvernightCount > 0) parts.push(`${project.openOvernightCount} overnight`);
    return parts.join(' · ');
  }

  function rowSeverity(project: RadarProject): 'error' | 'gate' | 'none' {
    if (!project.exists || project.gitError || project.prError || project.openPrs.some(isRedCi)) {
      return 'error';
    }
    if (project.openGates > 0 || project.nextBlocker.kind === 'gate') return 'gate';
    return 'none';
  }

  function webUrl(url: string | null): string | undefined {
    return url && /^https?:\/\//i.test(url) ? url : undefined;
  }
</script>

<svelte:window onkeydown={onKeydown} />

{#snippet configForm()}
  <form class="config" onsubmit={saveConfig}>
    <label>
      <span class="ui-label">Pillars file</span>
      <input
        class="ui-input"
        type="text"
        data-testid="radar-pillars-path"
        placeholder="/path/to/pillars.json"
        value={pillarsValue}
        oninput={(event) => (pillarsDraft = event.currentTarget.value)}
      />
    </label>
    <label>
      <span class="ui-label">Docs hub folder</span>
      <input
        class="ui-input"
        type="text"
        data-testid="radar-docs-hub-dir"
        placeholder="/path/to/docs"
        value={docsValue}
        oninput={(event) => (docsDraft = event.currentTarget.value)}
      />
    </label>
    <Button variant="primary" small type="submit" data-testid="radar-config-save">Save</Button>
  </form>
{/snippet}

<section class="radar" data-testid="launch-radar" aria-label="Launch Radar">
  <div class="sheet">
    <header class="page-head">
      <div class="title-group">
        <button
          type="button"
          class="ui-icon-btn"
          data-testid="radar-back"
          aria-label="Back to sessions"
          title="Back to sessions (Escape)"
          onclick={back}
        >
          <ArrowLeft size={16} aria-hidden="true" />
        </button>
        <div class="title-stack">
          <h1>Launch Radar</h1>
          <div class="title-meta">
            <Badge tone="ok">Zero-token</Badge>
            <span class="telemetry mono ui-num" data-testid="radar-elapsed">
              {#if snapshot}
                {formatElapsed(snapshot.elapsedMs)} · cache {snapshot.cacheStats.hits}/{snapshot.cacheStats.hits + snapshot.cacheStats.misses} hit ({snapshot.cacheStats.misses} miss) · git {snapshot.cacheStats.gitRan} ran / {snapshot.cacheStats.gitSkipped} skipped
              {:else}
                —
              {/if}
            </span>
          </div>
        </div>
      </div>

      <div class="head-controls">
        <button
          type="button"
          role="switch"
          aria-checked={activeRegime === 'sovereign'}
          class="regime-switch"
          data-testid="radar-regime-toggle"
          title="Switch to {activeRegime === 'runway' ? 'Sovereign' : 'Runway'} ranking"
          disabled={radar.activity !== null}
          onclick={() => void radar.toggleRegime()}
        >
          <span class="regime-seg" class:active={activeRegime === 'runway'}>Runway</span>
          <span class="regime-seg" class:active={activeRegime === 'sovereign'}>Sovereign</span>
        </button>

        <Button
          small
          data-testid="radar-refresh"
          title="Rescan local files and git"
          disabled={radar.activity !== null}
          onclick={() => void radar.load(true)}
        >
          <RefreshCw size={13} class={radar.activity === 'scan' ? 'radar-spin' : ''} aria-hidden="true" />
          <span>{radar.activity === 'scan' ? 'Scanning…' : 'Refresh'}</span>
        </Button>

        <Button
          variant="ghost"
          small
          data-testid="radar-refresh-prs"
          title="Fetch pull requests from GitHub (uses the network)"
          disabled={radar.activity !== null || !snapshot?.configured}
          onclick={() => void radar.refreshPrs()}
        >
          <GitPullRequest size={13} aria-hidden="true" />
          <span>{radar.activity === 'prs' ? 'Fetching PRs…' : 'Refresh PRs'}</span>
        </Button>
      </div>
    </header>

    {#if radar.error}
      <p class="ui-notice error-banner" data-tone="error" role="alert" data-testid="radar-error">
        {radar.error}
      </p>
    {/if}

    {#if !snapshot}
      {#if !radar.error}
        <p class="empty-msg">Scanning local projects…</p>
      {/if}
    {:else if !snapshot.configured}
      <div class="setup-card" data-testid="radar-unconfigured">
        <h2>Set up Launch Radar</h2>
        <p class="muted">
          Choose your pillars file and docs hub folder. Scans stay local on this machine.
        </p>
        {@render configForm()}
      </div>
    {:else}
      <section class="kpi-strip" aria-label="Portfolio summary">
        <div class="kpi-cell" data-testid="radar-burn-framing">
          <span class="eyebrow">
            Active regime · {activeRegime === 'runway' ? 'Runway' : 'Sovereign'}
          </span>
          <strong class="framing-title">
            {activeRegime === 'runway'
              ? 'Burn -> Launch Readiness / Cash Gate'
              : 'Burn -> Shipped Milestones'}
          </strong>
          <div class="burn-total">
            <span class="burn-figure mono ui-num">{safeUsd(snapshot.totalBurnUsd)}</span>
            <span class="muted mono ui-num">{safeTokens(snapshot.totalBurnTokens)}</span>
          </div>
        </div>

        <div class="kpi-cell" data-testid="radar-backpressure">
          <span class="eyebrow">Desk P1 capacity</span>
          <div class="bp-row">
            <strong class="bp-figure ui-num">
              Desk P1: {snapshot.backpressure.openDeskP1} / {snapshot.backpressure.maxOpenDeskP1}
            </strong>
            {#if snapshot.backpressure.throttled}
              <Badge tone="error" data-testid="radar-throttled">THROTTLED</Badge>
            {/if}
          </div>
          <div
            class="capacity-track"
            role="progressbar"
            aria-label="Desk P1 capacity"
            aria-valuemin="0"
            aria-valuemax={snapshot.backpressure.maxOpenDeskP1}
            aria-valuenow={Math.min(snapshot.backpressure.openDeskP1, snapshot.backpressure.maxOpenDeskP1)}
            aria-valuetext="{snapshot.backpressure.openDeskP1} of {snapshot.backpressure.maxOpenDeskP1}{snapshot.backpressure.throttled ? ' (throttled)' : ''}"
          >
            <div
              class="capacity-fill"
              class:over={snapshot.backpressure.throttled}
              style="width: {deskPct}%"
            ></div>
          </div>
        </div>

        <div class="kpi-cell kpi-health">
          <span class="eyebrow">Visible portfolio</span>
          <div class="health-grid">
            <div class="health-stat">
              <span class="health-num ui-num">{projects.length}</span>
              <span class="health-lbl">repos</span>
            </div>
            <div class="health-stat">
              <span class="health-num ui-num" class:has-gate={totalOpenGates > 0}>{totalOpenGates}</span>
              <span class="health-lbl">open gates</span>
            </div>
            <div class="health-stat">
              <span class="health-num ui-num" class:has-err={totalRedCi > 0}>{totalRedCi}</span>
              <span class="health-lbl">red CI</span>
            </div>
          </div>
        </div>
      </section>

      <div class="toolbar">
        <input
          class="ui-input toolbar-search"
          type="search"
          data-testid="radar-search"
          aria-label="Search projects and queue"
          placeholder="Search repos, blockers, gates…"
          bind:value={query}
        />
        <select
          class="ui-select toolbar-select"
          data-testid="radar-pillar-filter"
          aria-label="Pillar"
          bind:value={pillarClass}
        >
          <option value="">All pillars</option>
          {#each pillars as pillar (pillar)}
            <option value={pillar}>{pillar}</option>
          {/each}
        </select>
        <select
          class="ui-select toolbar-select"
          data-testid="radar-source-filter"
          aria-label="Queue source"
          bind:value={source}
        >
          <option value="">All sources</option>
          {#each sources as name (name)}
            <option value={name}>{name}</option>
          {/each}
        </select>
        <button
          type="button"
          class="ui-btn small ghost quarantine-toggle"
          class:shown={!hideQuarantined}
          data-testid="radar-quarantine-toggle"
          aria-pressed={!hideQuarantined}
          title="{snapshot.backpressure.quarantinedRepos} repos and {snapshot.backpressure.quarantinedItems} items are quarantined"
          onclick={() => void radar.setHideQuarantined(!hideQuarantined)}
        >
          POST-10K: {hideQuarantined ? 'hidden' : 'shown'}
        </button>

        <span class="toolbar-spacer"></span>

        <span class="pr-timestamp muted">
          {snapshot.prCacheUpdatedAtMs === null
            ? 'PRs not fetched yet'
            : `PRs cached ${new Date(snapshot.prCacheUpdatedAtMs).toLocaleString()}`}
        </span>

        <button
          type="button"
          class="ui-btn small ghost paths-toggle"
          class:shown={showPaths}
          aria-expanded={showPaths}
          onclick={() => (showPaths = !showPaths)}
        >
          Paths
        </button>
      </div>

      {#if showPaths}
        <div class="paths-panel">
          {@render configForm()}
        </div>
      {/if}

      {#if snapshot.warnings.length > 0}
        <ul class="ui-notice warnings" data-tone="waiting" data-testid="radar-warnings">
          {#each snapshot.warnings as warning, i (i)}
            <li>{warning}</li>
          {/each}
        </ul>
      {/if}

      <section class="section-block" aria-label="Projects">
        <div class="section-head">
          <h2>Projects</h2>
          <span class="section-count ui-num">{projects.length}</span>
        </div>

        {#if projects.length === 0}
          <p class="empty-msg">No projects match these filters.</p>
        {:else}
          <div class="tiers">
            {#each tiers as tier (tier.id)}
              {@const collapsed = Boolean(collapsedTiers[tier.id])}
              <section class="tier-band" class:is-p1={tier.id === 'p1'} aria-label={tier.label}>
                <button
                  type="button"
                  class="tier-head"
                  aria-expanded={!collapsed}
                  onclick={() => toggleTier(tier.id)}
                >
                  <ChevronRight
                    size={14}
                    class={collapsed ? 'tier-chev' : 'tier-chev open'}
                    aria-hidden="true"
                  />
                  <span class="tier-title">{tier.label}</span>
                  <span class="tier-meta ui-num">{tier.projects.length}</span>
                  {#if tier.openGates > 0}
                    <span class="tier-flag gate ui-num">{tier.openGates} open gates</span>
                  {/if}
                  {#if tier.redCiCount > 0}
                    <span class="tier-flag err ui-num">{tier.redCiCount} red CI</span>
                  {/if}
                  <span class="tier-spacer"></span>
                  {#if tier.burnUsd > 0}
                    <span class="tier-burn mono ui-num">{safeUsd(tier.burnUsd)}</span>
                  {/if}
                </button>

                {#if !collapsed}
                  <div class="proj-grid grid-head" aria-hidden="true">
                    <span>Project</span>
                    <span>Blocker / gate</span>
                    <span>Readiness</span>
                    <span class="align-right">Burn</span>
                    <span>Git / PR</span>
                    <span class="align-right">Actions</span>
                  </div>

                  <ul class="rows">
                    {#each tier.projects as project (project.repoKey)}
                      {@const severity = rowSeverity(project)}
                      {@const gitCounts = gitCountsSummary(project)}
                      {@const queueLine = queueCountsSummary(project)}
                      <li
                        class="proj-grid proj-row"
                        class:dim={project.quarantined}
                        data-severity={severity}
                        data-testid="radar-project-row"
                      >
                        <div class="col-project">
                          <strong class="proj-name ui-truncate" title={project.repoKey}>
                            {project.name}
                          </strong>
                          <div class="sub-line">
                            <span class="mono">{project.pillarClass} ×{project.weight}</span>
                            {#if project.quarantined}<span class="inline-flag">POST-10K</span>{/if}
                            {#if project.freeze}<span class="inline-flag">Freeze: {project.freeze}</span>{/if}
                          </div>
                        </div>

                        <div class="col-blocker" title={project.nextBlocker.sourcePath ?? undefined}>
                          <span
                            class="blocker-text"
                            class:is-quiet={project.nextBlocker.kind === 'none'}
                            class:is-err={project.nextBlocker.kind === 'pr-ci'}
                            data-testid="radar-blocker"
                          >
                            {formatBlockerLabel(project.nextBlocker)}
                          </span>
                          {#if project.openGates > 0 || queueLine}
                            <div class="sub-line">
                              {#if project.openGates > 0}
                                <span class="gate-note ui-num">{project.openGates} open gates</span>
                              {/if}
                              {#if queueLine}
                                <span class="ui-num">{queueLine}</span>
                              {/if}
                            </div>
                          {/if}
                        </div>

                        <div class="col-readiness">
                          {#if project.launchReadinessPct === null}
                            <span class="muted mono" data-testid="radar-readiness">—</span>
                          {:else}
                            <div class="readiness-top">
                              <span class="pct ui-num" data-testid="radar-readiness">{Math.round(project.launchReadinessPct)}%</span>
                              <span class="dist muted ui-num">{formatDistance(project)}</span>
                            </div>
                            <div
                              class="readiness-track"
                              role="progressbar"
                              aria-label="{project.name} launch readiness"
                              aria-valuemin="0"
                              aria-valuemax="100"
                              aria-valuenow={Math.min(100, Math.max(0, Math.round(project.launchReadinessPct)))}
                            >
                              <div
                                class="readiness-fill"
                                style="width: {Math.min(100, Math.max(0, project.launchReadinessPct))}%"
                              ></div>
                            </div>
                          {/if}
                        </div>

                        <div class="col-burn align-right">
                          {#if (project.burnRuns ?? 0) > 0 || (project.burnUsd ?? 0) > 0}
                            <div class="burn-cell" data-testid="radar-project-burn">
                              <span class="burn-usd mono ui-num">{safeUsd(project.burnUsd)}</span>
                              <span class="burn-tok mono ui-num">{safeTokens(project.burnTokens)}</span>
                            </div>
                          {:else}
                            <span class="muted mono">—</span>
                          {/if}
                        </div>

                        <div class="col-git">
                          {#if !project.exists}
                            <span class="status-err">Folder missing</span>
                          {:else if project.gitError}
                            <span class="status-err" title={project.gitError}>Git error</span>
                          {:else if project.branch}
                            <span class="git-line mono ui-truncate" title={project.branch}>{project.branch}</span>
                          {:else if !gitCounts}
                            <span class="muted mono">clean</span>
                          {/if}

                          {#if gitCounts || project.openPrs.length > 0 || project.prError}
                            <div class="pr-list">
                              {#if gitCounts && project.exists && !project.gitError}
                                <span class="git-counts mono ui-num">{gitCounts}</span>
                              {/if}
                              {#each project.openPrs as pr, prIndex (prIndex)}
                                <a
                                  class="pr-chip mono"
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
                                <span class="status-err" title={project.prError}>PR error</span>
                              {/if}
                            </div>
                          {/if}
                        </div>

                        <div class="col-actions">
                          <Button
                            variant="ghost"
                            small
                            data-testid="radar-jump-btn"
                            disabled={!project.exists}
                            onclick={() => radar.openRepo(project.path, project.repoKey)}
                          >
                            Jump
                          </Button>
                          <Button
                            small
                            data-testid="radar-spinoff-btn"
                            disabled={!project.exists}
                            onclick={() => radar.openSpinoff(spinoffPayloadForProject(project))}
                          >
                            Spinoff
                          </Button>
                        </div>
                      </li>
                    {/each}
                  </ul>
                {/if}
              </section>
            {/each}
          </div>
        {/if}
      </section>

      <section class="section-block" aria-label="Highest-leverage queue">
        <div class="section-head">
          <h2>Highest-leverage queue</h2>
          <span class="section-count ui-num">{queue.length}</span>
        </div>

        {#if queue.length === 0}
          <p class="empty-msg">No queue items match these filters.</p>
        {:else}
          <div class="queue-card">
            <div class="queue-grid grid-head" aria-hidden="true">
              <span class="align-right">Score</span>
              <span>Source</span>
              <span>Task</span>
              <span class="align-right">Est</span>
              <span class="align-right">Actions</span>
            </div>

            <ul class="rows">
              {#each queue as item, i (`${item.source}:${item.id}:${i}`)}
                {@const folder = folderForItem(item, allProjects)}
                {@const payload = spinoffPayloadForItem(item, allProjects)}
                {@const href = webUrl(item.url)}
                <li
                  class="queue-grid queue-row"
                  class:dim={item.quarantined}
                  data-testid="radar-queue-row"
                >
                  <strong class="score mono ui-num align-right" title="Leverage score">
                    {Number(item.leverageScore.toFixed(1))}
                  </strong>

                  <div class="col-source">
                    <span class="source-name mono">
                      {item.source}{#if item.priority} · {item.priority}{/if}
                    </span>
                    <div class="sub-line">
                      <span class="mono">{item.pillarClass} ×{item.weight}</span>
                      {#if item.quarantined}<span class="inline-flag">POST-10K</span>{/if}
                    </div>
                  </div>

                  <div class="col-task">
                    <div class="task-line">
                      {#if href}
                        <a class="task-link" {href} target="_blank" rel="noreferrer" title={item.summary ?? undefined}>
                          {item.title}
                        </a>
                      {:else}
                        <span class="task-title" title={item.summary ?? undefined}>{item.title}</span>
                      {/if}
                      {#each item.gates as gate, gateIndex (gateIndex)}
                        <span class="gate-tag mono">{gate}</span>
                      {/each}
                    </div>
                    {#if item.repoKey}
                      <span class="sub-line mono">{item.repoKey}</span>
                    {/if}
                  </div>

                  <div class="col-est align-right">
                    {#if item.estMin !== null}
                      <span class="muted mono ui-num">{item.estMin} min</span>
                    {:else}
                      <span class="muted mono">—</span>
                    {/if}
                  </div>

                  <div class="col-actions">
                    <Button
                      variant="ghost"
                      small
                      data-testid="radar-jump-btn"
                      disabled={!folder}
                      onclick={() => folder && radar.openRepo(folder, item.repoKey)}
                    >
                      Jump
                    </Button>
                    <Button
                      small
                      data-testid="radar-spinoff-btn"
                      disabled={!payload}
                      onclick={() => payload && radar.openSpinoff(payload)}
                    >
                      Spinoff
                    </Button>
                  </div>
                </li>
              {/each}
            </ul>
          </div>
        {/if}
      </section>
    {/if}
  </div>
</section>

<style>
  .radar {
    container-type: inline-size;
    height: 100%;
    overflow: auto;
    background: var(--surface-0);
    color: var(--fg);
  }

  .sheet {
    max-width: 1200px;
    margin: 0 auto;
    padding: var(--sp-4) var(--sp-5) var(--sp-5);
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
  }

  .page-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
    padding-bottom: var(--sp-3);
    border-bottom: 1px solid var(--border);
  }

  .title-group {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
  }

  .title-stack {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  h1 {
    margin: 0;
    font-size: var(--fs-title);
    font-weight: 600;
    line-height: 1.15;
    letter-spacing: -0.01em;
    color: var(--fg);
  }

  .title-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }

  .telemetry {
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }

  .head-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }

  .regime-switch {
    display: inline-grid;
    grid-template-columns: 1fr 1fr;
    gap: 2px;
    padding: 2px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--surface-1);
    color: var(--fg-muted);
    cursor: pointer;
    transition: border-color var(--dur-fast) var(--ease-out);
  }

  .regime-switch:hover:not(:disabled) {
    border-color: var(--accent);
  }

  .regime-switch:disabled {
    opacity: 0.5;
    cursor: default;
  }

  .regime-seg {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: calc(var(--control-sm-h) - 4px);
    padding: 0 var(--sp-3);
    border-radius: var(--radius-sm);
    font-size: var(--fs-sm);
    font-weight: 500;
    color: var(--fg-muted);
    white-space: nowrap;
    transition:
      background var(--dur-fast) var(--ease-out),
      color var(--dur-fast) var(--ease-out);
  }

  .regime-seg.active {
    background: var(--accent);
    color: var(--accent-contrast);
    font-weight: 600;
  }

  .error-banner {
    margin: 0;
  }

  .setup-card {
    padding: var(--sp-4);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-2);
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }

  .setup-card h2 {
    margin: 0;
    font-size: var(--fs-lg);
    font-weight: 600;
  }

  .setup-card p {
    margin: 0;
    font-size: var(--fs-sm);
  }

  .config {
    display: flex;
    flex-wrap: wrap;
    align-items: end;
    gap: var(--sp-3);
    margin-top: var(--sp-1);
  }

  .config label {
    display: grid;
    flex: 1 1 220px;
    gap: 2px;
  }

  .config .ui-input {
    height: var(--control-sm-h);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
  }

  .kpi-strip {
    display: grid;
    grid-template-columns: minmax(260px, 1.45fr) minmax(220px, 1fr) minmax(200px, 0.9fr);
    gap: var(--sp-3) var(--sp-5);
    align-items: start;
    padding: var(--sp-3) var(--sp-4);
    border: 1px solid var(--border);
    border-left: 3px solid var(--accent);
    border-radius: var(--radius);
    background: var(--surface-2);
    box-shadow: inset 0 1px 0 var(--surface-sheen);
  }

  .kpi-cell {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }

  .eyebrow {
    font-size: var(--fs-xs);
    font-weight: 500;
    color: var(--fg-subtle);
  }

  .framing-title {
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--fg);
    line-height: 1.25;
  }

  .burn-total {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--sp-2);
    font-size: var(--fs-xs);
  }

  .burn-figure {
    font-size: var(--fs-lg);
    font-weight: 600;
    color: var(--fg);
  }

  .bp-row {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }

  .bp-figure {
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--fg);
  }

  .capacity-track,
  .readiness-track {
    height: 5px;
    border-radius: 99px;
    background: var(--bar-track);
    overflow: hidden;
  }

  .readiness-track {
    height: 4px;
  }

  .capacity-fill,
  .readiness-fill {
    height: 100%;
    border-radius: 99px;
    background: var(--bar);
  }

  .capacity-fill.over {
    background: var(--st-error);
  }

  .health-grid {
    display: flex;
    align-items: baseline;
    gap: var(--sp-4);
  }

  .health-stat {
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .health-num {
    font-size: var(--fs-lg);
    font-weight: 600;
    line-height: 1.15;
    color: var(--fg);
  }

  .health-num.has-gate {
    color: var(--accent);
  }

  .health-num.has-err {
    color: var(--st-error);
  }

  .health-lbl {
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }

  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }

  .toolbar-search {
    height: var(--control-sm-h);
    flex: 1 1 220px;
    max-width: 320px;
    font-size: var(--fs-sm);
    border-radius: var(--radius-sm);
  }

  .toolbar-select {
    height: var(--control-sm-h);
    font-size: var(--fs-xs);
    border-radius: var(--radius-sm);
  }

  .quarantine-toggle,
  .paths-toggle {
    border-color: var(--border);
  }

  .quarantine-toggle.shown,
  .paths-toggle.shown {
    background: var(--surface-3);
    border-color: var(--border-strong);
    color: var(--fg);
  }

  .toolbar-spacer {
    flex: 1;
    min-width: 0;
  }

  .pr-timestamp {
    font-size: var(--fs-xs);
    white-space: nowrap;
  }

  .paths-panel {
    padding: var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-2);
  }

  .warnings {
    margin: 0;
    padding-left: var(--sp-5);
    display: block;
  }

  .section-block {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }

  .section-head {
    display: flex;
    align-items: baseline;
    gap: var(--sp-2);
  }

  .section-head h2 {
    margin: 0;
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--fg);
  }

  .section-count {
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }

  .tiers {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }

  .tier-band,
  .queue-card {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-2);
    overflow: hidden;
  }

  .tier-band.is-p1 {
    box-shadow: inset 3px 0 0 var(--accent);
  }

  .tier-head {
    width: 100%;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-3);
    border: 0;
    border-bottom: 1px solid var(--border-subtle);
    background: var(--surface-1);
    color: var(--fg);
    font-size: var(--fs-row);
    font-weight: 600;
    text-align: left;
    cursor: pointer;
    transition: background var(--dur-fast) var(--ease-out);
  }

  .tier-head[aria-expanded='false'] {
    border-bottom-color: transparent;
  }

  .tier-head:hover {
    background: var(--surface-3);
  }

  .tier-head :global(.tier-chev) {
    flex: none;
    color: var(--fg-muted);
    transition: transform var(--dur-fast) var(--ease-out);
  }

  .tier-head :global(.tier-chev.open) {
    transform: rotate(90deg);
  }

  .tier-meta {
    font-size: var(--fs-xs);
    font-weight: 500;
    color: var(--fg-muted);
  }

  .tier-flag {
    font-size: var(--fs-xs);
    font-weight: 500;
    padding: 1px 7px;
    border-radius: 99px;
  }

  .tier-flag.gate {
    background: var(--accent-wash);
    color: var(--fg);
  }

  .tier-flag.err {
    background: var(--st-error-wash);
    color: var(--st-error);
  }

  .tier-spacer {
    flex: 1;
    min-width: 0;
  }

  .tier-burn {
    font-size: var(--fs-xs);
    font-weight: 500;
    color: var(--fg-muted);
  }

  .proj-grid {
    display: grid;
    grid-template-columns: minmax(168px, 1.3fr) minmax(200px, 1.65fr) 148px 112px minmax(148px, 1.15fr) 132px;
    gap: var(--sp-3);
    align-items: center;
    padding: var(--sp-2) var(--sp-3);
  }

  .queue-grid {
    display: grid;
    grid-template-columns: 60px minmax(120px, 0.9fr) minmax(240px, 2.5fr) 72px 132px;
    gap: var(--sp-3);
    align-items: center;
    padding: var(--sp-2) var(--sp-3);
  }

  .grid-head {
    padding-top: 6px;
    padding-bottom: 6px;
    border-bottom: 1px solid var(--border-subtle);
    font-size: var(--fs-xs);
    font-weight: 500;
    color: var(--fg-subtle);
    background: var(--surface-2);
  }

  .rows {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .proj-row,
  .queue-row {
    border-bottom: 1px solid var(--border-subtle);
    transition: background var(--dur-fast) var(--ease-out);
  }

  .proj-row:last-child,
  .queue-row:last-child {
    border-bottom: 0;
  }

  .proj-row:hover,
  .queue-row:hover {
    background: var(--row-hover);
  }

  .proj-row[data-severity='error'] {
    box-shadow: inset 3px 0 0 var(--st-error);
  }

  .proj-row[data-severity='gate'] {
    box-shadow: inset 3px 0 0 var(--accent);
  }

  .dim {
    opacity: 0.62;
  }

  .col-project,
  .col-blocker,
  .col-readiness,
  .col-burn,
  .col-git,
  .col-source,
  .col-task {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .proj-name {
    font-size: var(--fs-row);
    font-weight: 600;
    color: var(--fg);
  }

  .sub-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }

  .inline-flag {
    color: var(--fg-subtle);
  }

  .blocker-text {
    font-size: var(--fs-sm);
    color: var(--fg);
    overflow-wrap: anywhere;
  }

  .blocker-text.is-quiet {
    color: var(--fg-muted);
  }

  .blocker-text.is-err {
    color: var(--st-error);
    font-weight: 500;
  }

  .gate-note {
    color: var(--fg);
    font-weight: 500;
  }

  .readiness-top {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 6px;
  }

  .pct {
    font-size: var(--fs-sm);
    font-weight: 600;
    color: var(--fg);
  }

  .dist {
    font-size: var(--fs-xs);
    white-space: nowrap;
  }

  .burn-cell {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 1px;
  }

  .burn-usd {
    font-size: var(--fs-sm);
    font-weight: 600;
    color: var(--fg);
  }

  .burn-tok {
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }

  .git-line {
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }

  .git-counts {
    font-size: var(--fs-xs);
    color: var(--fg-subtle);
  }

  .status-err {
    font-size: var(--fs-xs);
    font-weight: 500;
    color: var(--st-error);
  }

  .pr-list {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
  }

  .pr-chip {
    display: inline-flex;
    align-items: center;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
    text-decoration: none;
    border-radius: var(--radius-sm);
  }

  .pr-chip:hover {
    color: var(--fg);
    text-decoration: underline;
  }

  .pr-chip.bad {
    padding: 1px 6px;
    background: var(--st-error-wash);
    color: var(--st-error);
    font-weight: 600;
  }

  .col-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 4px;
  }

  .score {
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--fg);
  }

  .source-name {
    font-size: var(--fs-xs);
    font-weight: 500;
    color: var(--fg);
  }

  .task-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }

  .task-title {
    font-size: var(--fs-sm);
    color: var(--fg);
  }

  .task-link {
    font-size: var(--fs-sm);
    color: var(--accent);
    text-decoration: none;
  }

  .task-link:hover {
    text-decoration: underline;
  }

  .gate-tag {
    padding: 0 6px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }

  .align-right {
    text-align: right;
  }

  .muted {
    color: var(--fg-muted);
  }

  .empty-msg {
    margin: 0;
    padding: var(--sp-3);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }

  :global(.radar-spin) {
    animation: radar-spin 900ms linear infinite;
  }

  @keyframes radar-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @container (max-width: 1080px) {
    .sheet {
      padding: var(--sp-3);
    }

    .kpi-strip {
      grid-template-columns: minmax(0, 1fr);
    }

    .grid-head {
      display: none;
    }

    .proj-grid,
    .queue-grid {
      grid-template-columns: minmax(0, 1fr) auto;
      gap: var(--sp-2) var(--sp-3);
      align-items: start;
    }

    .col-blocker,
    .col-readiness,
    .col-git,
    .col-task {
      grid-column: 1 / -1;
    }

    .col-burn,
    .col-est {
      align-items: flex-start;
      text-align: left;
    }

    .burn-cell {
      align-items: flex-start;
    }

    .col-actions {
      grid-column: 2;
      grid-row: 1;
    }
  }
</style>
