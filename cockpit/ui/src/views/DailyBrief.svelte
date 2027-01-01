<script lang="ts">
  import { Button } from '../lib/ui';
  // Daily Brief (O24 — Work-Day Start Summary viewer).
  // Primary purpose: morning acceleration (< 2 minutes to orient across all pinned projects,
  // answer consolidated decisions up front, and loose agents immediately).
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import CheckCheck from '@lucide/svelte/icons/check-check';
  import Gauge from '@lucide/svelte/icons/gauge';
  import Play from '@lucide/svelte/icons/play';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import { onDestroy, untrack } from 'svelte';
  import LearningPulseBand from '../lib/brief/LearningPulseBand.svelte';
  import OvernightBand from '../lib/brief/OvernightBand.svelte';
  import ProjectStatusBand from '../lib/brief/ProjectStatusBand.svelte';
  import SpinoffDecisionCard from '../lib/brief/SpinoffDecisionCard.svelte';
  import WidgetFeedsBand from '../lib/brief/WidgetFeedsBand.svelte';
  import {
    dailyBrief as defaultBriefStore,
    folderOfLane,
    LAUNCH_ALL_CAP,
    type BriefSessionHost,
    type DailyBriefStore,
  } from '../lib/brief/store.svelte';
  import type { OvernightLane, ProvisionalDecision, SpinoffDecisionCard as CardData, WindowPreset } from '../lib/brief/types';
  import { byPointer } from '../lib/sessions/guard';
  import { workbench } from '../lib/shell/workbench.svelte';
  import { planUsage as defaultUsageStore, type PlanUsageStore } from '../lib/usage/store.svelte';

  interface Props {
    brief?: DailyBriefStore;
    host?: BriefSessionHost | null;
    usage?: Pick<PlanUsageStore, 'running' | 'reading' | 'loading' | 'rows' | 'refresh'>;
  }
  let {
    brief = defaultBriefStore,
    host: hostProp,
    usage = defaultUsageStore,
  }: Props = $props();

  const host = $derived(hostProp !== undefined ? hostProp : workbench.store);
  const profiles = $derived(host?.profiles ?? []);
  const defaultProfileId = $derived(
    host?.config?.defaultProfileId ?? profiles[0]?.id ?? '',
  );
  const nowMs = $derived(brief.local?.generatedAtMs ?? Date.now());
  const cards = $derived(brief.cardsFor(host));
  const readyCount = $derived(brief.diskReadyCardsFor(host).length);
  const launchAllCount = $derived(Math.min(readyCount, LAUNCH_ALL_CAP));
  const launchAllHeld = $derived(
    launchAllCount > 0 ? brief.launchAllHold(host, defaultProfileId || undefined, usage) : null,
  );
  const needsDecisionCount = $derived(
    cards.filter((c) => c.status === 'open' && !c.claimedBy && c.unansweredCount > 0).length,
  );

  /** What is said of the plan usage while there is no figure to show. It is only ever Claude's. */
  const usageSays = $derived.by(() => {
    switch (usage.reading?.state) {
      case undefined:
        return 'Reading Claude plan usage…';
      case 'noPlanLimits':
        return 'No Claude plan limits';
      case 'windows':
        return 'No Claude plan window in use';
      default:
        return 'Claude plan usage unavailable';
    }
  });

  let batchMessage = $state<string | null>(null);
  let markedCaughtUp = $state(false);
  let cardList = $state<HTMLElement | null>(null);
  let loadedHost: BriefSessionHost | null | undefined = undefined;

  $effect(() => {
    const currentHost = host;
    if (!currentHost) return;
    if (loadedHost === currentHost) return;
    loadedHost = currentHost;
    untrack(() => {
      void brief.load(currentHost, { preserveWindow: brief.activeWindowStartMs !== null });
    });
  });

  onDestroy(() => {
    if (brief.local) {
      void brief.markViewed();
    }
  });

  function formatWindowStart(ms: number): string {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return 'Recent';
    const now = new Date(nowMs);
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (sameDay) return `Today ${time}`;
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const isYesterday =
      d.getFullYear() === yesterday.getFullYear() &&
      d.getMonth() === yesterday.getMonth() &&
      d.getDate() === yesterday.getDate();
    if (isYesterday) return `Yesterday ${time}`;
    const day = d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    return `${day} ${time}`;
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape' || workbench.blocked) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('input, textarea, select')) return;
    event.preventDefault();
    workbench.show('sessions');
  }

  /** Opens the Spinoff dialog, which is over the sessions, with `what` to do about `item` filled in. */
  function spinOff(
    item: Pick<OvernightLane, 'repo' | 'folder' | 'pr' | 'summary'>,
    what: string,
    { why, body }: { why?: string | null; body?: string } = {},
  ) {
    const prTag = item.pr ? ` (PR #${item.pr})` : '';
    const folder = folderOfLane(item, brief.local?.projects ?? []);
    workbench.show('sessions');
    workbench.spinoff = {
      ...(folder ? { folder } : { repo: item.repo }),
      goal: `${what}${prTag}: ${item.summary}${why ? ` — ${why}` : ''}`,
      ...(body ? { body } : {}),
    };
  }

  /**
   * The most a run log may put in a brief, in UTF-8 bytes. A brief over 64 KiB is refused
   * (`MAX_BODY_BYTES` in handoffs.rs); these leave over 3 KiB of it for what the operator adds.
   */
  const MAX_REPO_BYTES = 512;
  const MAX_SUMMARY_BYTES = 12 * 1024;
  const MAX_RATIONALE_BYTES = 48 * 1024;
  const CUT_MARK = '… (cut here: too long for a brief)';

  /** `text` in at most `maxBytes` of UTF-8, cut between two characters and marked when it was longer. */
  function clip(text: string, maxBytes: number): string {
    const utf8 = new TextEncoder();
    const bytes = utf8.encode(text);
    if (bytes.length <= maxBytes) return text;
    let end = maxBytes - utf8.encode(CUT_MARK).length;
    while ((bytes[end] & 0xc0) === 0x80) end--;
    return new TextDecoder().decode(bytes.subarray(0, end)) + CUT_MARK;
  }

  /** What the agent that is to undo it has to know: it sees the brief, and not the run it came from. */
  function reversalBrief(item: ProvisionalDecision): string {
    // On one line each: a line of its own could be a heading of the brief. And each cut by itself,
    // so that however long they are, what is requested is still there.
    const line = (text: string, maxBytes: number) => clip(text.replace(/\s+/g, ' ').trim(), maxBytes);
    return [
      `Made overnight without the operator, in ${line(item.repo, MAX_REPO_BYTES)}${item.pr ? ` PR #${item.pr}` : ''}.`,
      '',
      `- Decision: ${line(item.summary, MAX_SUMMARY_BYTES)}`,
      ...(item.rationale ? [`- Rationale then: ${line(item.rationale, MAX_RATIONALE_BYTES)}`] : []),
      '',
      'Requested: reverse this decision, and leave the rest of that work as it is.',
    ].join('\n');
  }

  const onspinoffProvisional = (item: ProvisionalDecision) =>
    spinOff(item, 'Revisit provisional decision', { body: reversalBrief(item) });
  const onretryLane = (lane: OvernightLane) => spinOff(lane, 'Retry overnight lane', { why: lane.blocker });

  /**
   * To the brief that a lane left: its first question without an answer, or else the card. Not its
   * launch button, which the key that brought the operator here would press if it is still held down.
   */
  function onopenBrief(card: CardData) {
    const shown = [...(cardList?.querySelectorAll<HTMLElement>('[data-testid="spinoff-decision-card"]') ?? [])];
    const el = shown.find((c) => c.dataset.handoffId === card.handoffId);
    const inputs = [...(el?.querySelectorAll<HTMLInputElement>('[data-testid="decision-input"]') ?? [])];
    el?.scrollIntoView?.({ block: 'nearest' });
    (inputs.find((i) => !i.value.trim()) ?? el)?.focus();
  }

  async function onsaveCard(card: CardData) {
    await brief.saveDecisions(card);
  }

  async function onlaunchCard(card: CardData, profileId?: string) {
    if (!host) return;
    await brief.applyAndLaunch(card, host, profileId);
  }

  async function onlaunchAll() {
    if (!host) return;
    batchMessage = null;
    const { launched, failed } = await brief.launchAllReady(host, defaultProfileId || undefined, usage);
    if (launched === 0 && failed === 0) return;
    batchMessage =
      failed > 0
        ? `Launched ${launched} ready spinoff${launched === 1 ? '' : 's'} (${failed} failed).`
        : `Launched ${launched} ready spinoff${launched === 1 ? '' : 's'} in background tabs.`;
  }

  async function oncaughtUp() {
    await brief.markViewed();
    markedCaughtUp = true;
  }
</script>

<svelte:window {onkeydown} />

<div class="brief-page" data-testid="daily-brief-page">
  <div class="sheet">
    <header class="header">
      <div class="title-row">
        <button
          type="button"
          class="ui-icon-btn back-btn"
          aria-label="Back to sessions"
          title="Back to sessions (Escape)"
          onclick={(e) => workbench.show('sessions', { pointer: byPointer(e) })}
        >
          <ArrowLeft size={16} aria-hidden="true" />
        </button>
        <div>
          <h1>Daily Brief</h1>
          {#if brief.local}
            <p class="subtitle" data-testid="brief-window-label">
              Since {formatWindowStart(brief.local.windowStartMs)}
            </p>
          {/if}
        </div>
      </div>

      <div class="controls">
        <div class="usage-chips" role="group" aria-label="Claude plan usage" data-testid="brief-usage-chips">
          {#if usage.running}
            {#each usage.rows as row (row.id)}
              <span class="usage-chip ui-num" data-testid="brief-usage-chip" data-level={row.level} title={row.note}>
                <Gauge size={12} aria-hidden="true" />
                <span>Claude {row.label} {row.percentText}</span>
              </span>
            {:else}
              <span
                class="usage-chip"
                data-testid="brief-usage-state"
                title={usage.reading?.state === 'unavailable' ? usage.reading.reason : undefined}
              >
                <Gauge size={12} aria-hidden="true" />
                <span>{usageSays}</span>
              </span>
            {/each}
            <!-- Only while the setting is on: while it is off, nothing is asked, not even once. -->
            <Button
              variant="ghost" small
              data-testid="brief-usage-check"
              title="Read the Claude plan usage again"
              disabled={usage.loading}
              onclick={() => void usage.refresh()}
            >
              {usage.loading ? 'Checking…' : 'Check now'}
            </Button>
          {:else}
            <button
              type="button"
              class="usage-off"
              data-testid="brief-usage-off"
              title="Claude plan usage is off. Turn it on in Settings."
              onclick={(e) => workbench.show('settings', { pointer: byPointer(e), tab: 'providers' })}
            >
              <Gauge size={12} aria-hidden="true" />
              <span>Plan usage off</span>
            </button>
          {/if}
        </div>

        <label class="window-wrap">
          <span class="sr-only">Time window</span>
          <select
            class="ui-select window-select"
            data-testid="brief-window-select"
            aria-label="Time window"
            value={brief.windowPreset}
            disabled={brief.loadingLocal}
            onchange={(e) => void brief.setWindowPreset(e.currentTarget.value as WindowPreset, host)}
          >
            <option value="since_last">Since last visit</option>
            <option value="24h">Last 24 hours</option>
            <option value="48h">Last 48 hours</option>
            <option value="7d">Last 7 days</option>
          </select>
        </label>

        <Button
          variant="ghost" small
          data-testid="brief-mark-caught-up"
          disabled={!brief.local || brief.loadingLocal}
          onclick={() => void oncaughtUp()}
        >
          <CheckCheck size={13} aria-hidden="true" />
          <span>{markedCaughtUp ? 'Caught up' : 'Mark caught up'}</span>
        </Button>

        <Button
          small
          data-testid="brief-refresh"
          disabled={brief.loadingLocal}
          onclick={() => {
            markedCaughtUp = false;
            void brief.refresh(host);
          }}
        >
          <RefreshCw size={13} class={brief.loadingLocal ? 'spin' : ''} aria-hidden="true" />
          <span>{brief.loadingLocal ? 'Refreshing…' : 'Refresh'}</span>
        </Button>
      </div>
    </header>

    {#if brief.narrative}
      <section class="narrative" data-testid="brief-narrative" aria-label="Brief summary">
        <p>{brief.narrative}</p>
      </section>
    {/if}

    {#if brief.error}
      <div class="banner error" role="alert" data-testid="brief-error">
        <span>Could not load Daily Brief: {brief.error}</span>
        <Button small onclick={() => void brief.refresh(host)}>Retry</Button>
      </div>
    {/if}

    {#if brief.loadingLocal && !brief.local}
      <p class="loading" data-testid="brief-loading">Scanning local repositories and spinoff briefs…</p>
    {:else if brief.local}
      <div class="digest-grid">
        <OvernightBand
          runs={brief.local.overnightRuns}
          provisionals={brief.unackedProvisionals}
          {cards}
          {nowMs}
          onacceptProvisional={(runId, id) => brief.ackProvisional(runId, id)}
          {onspinoffProvisional}
          {onopenBrief}
          {onretryLane}
        />

        <ProjectStatusBand
          activeProjects={brief.activeProjects}
          quietProjects={brief.quietProjects}
          remoteByRepo={brief.remoteByRepo}
          loadingRemote={brief.loadingRemote}
          remoteStatus={brief.remote?.status ?? null}
        />
      </div>

      <LearningPulseBand pulse={brief.local.learningPulse} />

      <WidgetFeedsBand feeds={brief.local.widgetFeeds ?? []} />

      <section class="ready-section" data-testid="brief-ready-section" aria-label="Ready to loose">
        <header class="section-head">
          <div class="section-title">
            <h2>Ready to loose</h2>
            <span class="counts ui-num">
              {cards.length} {cards.length === 1 ? 'brief' : 'briefs'}
              {#if needsDecisionCount > 0}· {needsDecisionCount} need decisions{/if}
              {#if readyCount > 0}· {readyCount} ready{/if}
            </span>
          </div>

          <Button
            variant="primary" small
            data-testid="launch-all-ready"
            disabled={launchAllCount === 0 || launchAllHeld !== null || brief.launchingAll || profiles.length === 0}
            title={readyCount > LAUNCH_ALL_CAP ? `Launches up to ${LAUNCH_ALL_CAP} disk-ready briefs at once` : 'Launch all disk-ready briefs without unanswered questions'}
            onclick={() => void onlaunchAll()}
          >
            <Play size={13} aria-hidden="true" />
            <span>
              {#if brief.launchingAll}
                Launching…
              {:else if launchAllCount > 0}
                Launch all ready ({launchAllCount})
              {:else}
                Launch all ready
              {/if}
            </span>
          </Button>
        </header>

        {#if launchAllHeld}
          <p class="batch-note" role="status" data-testid="launch-all-held">
            Launch all ready is on hold. {launchAllHeld}. Each brief can still be launched by itself.
          </p>
        {/if}

        {#if batchMessage}
          <p class="batch-note" role="status" data-testid="launch-all-status">{batchMessage}</p>
        {/if}

        {#if cards.length === 0}
          <div class="empty-cards" data-testid="spinoffs-empty">
            <p>No open spinoff or handoff briefs waiting across your repositories.</p>
          </div>
        {:else}
          <div class="cards" bind:this={cardList}>
            {#each cards as card (card.handoffId)}
              <SpinoffDecisionCard
                {card}
                {brief}
                {profiles}
                {defaultProfileId}
                {nowMs}
                onsave={(c) => void onsaveCard(c)}
                onlaunch={(c, profileId) => void onlaunchCard(c, profileId)}
              />
            {/each}
          </div>
        {/if}
      </section>
    {/if}
  </div>
</div>

<style>
  .brief-page {
    height: 100%;
    overflow: auto;
    background: var(--surface-0);
    color: var(--fg);
  }
  .sheet {
    max-width: 1120px;
    margin: 0 auto;
    padding: var(--sp-4) var(--sp-5) var(--sp-5);
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
  }
  .header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-3);
    padding-bottom: var(--sp-3);
    border-bottom: 1px solid var(--border);
  }
  .title-row {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }
  h1 {
    margin: 0;
    font-size: var(--fs-lg, 1.15rem);
    font-weight: 600;
    line-height: 1.2;
  }
  .subtitle {
    margin: 2px 0 0;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }
  .usage-chips {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .usage-chip[data-level='warning'] {
    color: var(--fg);
  }
  .usage-chip[data-level='limit'] {
    color: var(--st-error);
  }
  .usage-chip,
  .usage-off {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: var(--control-sm-h);
    padding: 0 var(--sp-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    font: inherit;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .usage-off {
    cursor: pointer;
    background: transparent;
  }
  .usage-off:hover {
    background: var(--surface-3);
    color: var(--fg);
  }
  .window-select {
    height: var(--control-sm-h);
    font-size: var(--fs-xs);
  }
  .narrative {
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--border);
    border-left: 3px solid var(--accent);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    font-size: var(--fs-sm);
  }
  .narrative p {
    margin: 0;
  }
  .banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-3);
    border-radius: var(--radius-sm);
    font-size: var(--fs-sm);
  }
  .banner.error {
    background: var(--st-error-wash);
    color: var(--st-error);
  }
  .loading {
    margin: var(--sp-4) 0;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .digest-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--sp-3);
    align-items: start;
  }
  @media (max-width: 820px) {
    .digest-grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .ready-section {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .section-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
  }
  .section-title {
    display: flex;
    align-items: baseline;
    gap: var(--sp-2);
  }
  .section-title h2 {
    margin: 0;
    font-size: var(--fs-md);
    font-weight: 600;
  }
  .counts {
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .batch-note {
    margin: 0;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .empty-cards {
    padding: var(--sp-4);
    border: 1px dashed var(--border);
    border-radius: var(--radius);
    text-align: center;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .empty-cards p {
    margin: 0;
  }
  .cards {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  :global(.spin) {
    animation: brief-spin 900ms linear infinite;
  }
  @keyframes brief-spin {
    to {
      transform: rotate(360deg);
    }
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
  }
</style>
