<script lang="ts">
  // Cash & Conversion Radar: revenue telemetry, pipeline counts, kill-gate countdowns, and active
  // outreach threads parsed by the desk from the pipeline ledger. Read-only on the phone.
  // Ledger strings are untrusted and render through PlainText.
  import PlainText from '../PlainText.svelte';
  import { formatRelative } from '../plain-text';
  import { formatUsd, gateBadge, groupThreads, sortKillGates, urgencyLabel } from '../tasks/format';
  import type { CashRadarSnapshot, PipelineCounts } from '../tasks/types';

  interface Props {
    radar: CashRadarSnapshot;
    generatedAtMs?: number | null;
  }
  let { radar, generatedAtMs = null }: Props = $props();

  const COUNT_TILES: readonly { key: keyof PipelineCounts; label: string }[] = [
    { key: 'activeSent', label: 'Active sent' },
    { key: 'awaitingReply', label: 'Awaiting reply' },
    { key: 'optedOut', label: 'Opted out' },
    { key: 'queuedBatch', label: 'Queued batch' },
    { key: 'followUpsDueNow', label: 'Follow-ups due' },
    { key: 'draftsReady', label: 'Drafts ready' },
  ];

  const revenue = $derived(radar.revenue);
  const mrrText = $derived(
    revenue.configured && revenue.mrrCents != null ? formatUsd(revenue.mrrCents) : null,
  );
  const stripeText = $derived(
    revenue.configured && revenue.stripeLast30dCents != null ? formatUsd(revenue.stripeLast30dCents) : null,
  );
  const gates = $derived(sortKillGates(radar.killGates));
  const groups = $derived(groupThreads(radar.threads.filter((t) => !t.optedOut)));
  const activeThreadCount = $derived(groups.reduce((n, g) => n + g.threads.length, 0));
</script>

<section class="cr-card" data-testid="cash-radar-card" aria-labelledby="cr-title">
  <header class="cr-head">
    <div class="cr-kicker">Cash &amp; Conversion Radar</div>
    <h2 id="cr-title" class="cr-target" data-testid="radar-target">
      {#if radar.targetSummary}
        <PlainText text={radar.targetSummary} />
      {:else}
        Revenue target not set
      {/if}
    </h2>
    <div class="cr-updated" data-testid="radar-updated">
      Ledger updated {radar.lastUpdated ?? 'unknown'}
      {#if generatedAtMs}<span> · synced {formatRelative(generatedAtMs)}</span>{/if}
    </div>
  </header>

  <div class="cr-revenue">
    <div class="cr-metric primary" data-testid="radar-mrr">
      <div class="cr-metric-label">
        MRR
        {#if revenue.configured && revenue.stale}<span class="rc-pill ask">stale</span>{/if}
      </div>
      {#if mrrText}
        <div class="cr-metric-value">{mrrText}</div>
      {:else}
        <div class="cr-metric-off">Telemetry hook not configured</div>
      {/if}
    </div>
    <div class="cr-metric" data-testid="radar-stripe-30d">
      <div class="cr-metric-label">Stripe · last 30d</div>
      <div class="cr-metric-value small">{stripeText ?? '—'}</div>
      {#if revenue.configured && revenue.source}
        <div class="cr-metric-sub">source: <PlainText text={revenue.source} /></div>
      {/if}
    </div>
  </div>

  {#if revenue.configured && revenue.apps.length > 0}
    <div class="cr-apps" data-testid="radar-apps">
      {#each revenue.apps as app, i (i)}
        <div class="cr-app-row">
          <span class="cr-app-name"><PlainText text={app.name} /></span>
          {#if app.activeSubs != null}
            <span class="cr-app-subs">{app.activeSubs} {app.activeSubs === 1 ? 'sub' : 'subs'}</span>
          {/if}
          <span class="cr-app-mrr">{formatUsd(app.mrrCents)}</span>
        </div>
      {/each}
    </div>
  {/if}

  <div class="cr-counts" data-testid="radar-counts">
    {#each COUNT_TILES as tile (tile.key)}
      <div class="cr-count" class:alert={tile.key === 'followUpsDueNow' && radar.counts.followUpsDueNow > 0}>
        <span class="cr-count-n">{radar.counts[tile.key]}</span>
        <span class="cr-count-l">{tile.label}</span>
      </div>
    {/each}
  </div>

  <div class="cr-section">
    <h3 class="cr-section-title">Kill-gate countdown</h3>
    {#each gates as g, i (i)}
      <div class="cr-gate {g.urgency}" data-testid="kill-gate">
        <span class="cr-gate-badge">{gateBadge(g)}</span>
        <div class="cr-gate-body">
          <div class="cr-gate-label"><PlainText text={g.label} /></div>
          <div class="cr-gate-meta">
            <span>{urgencyLabel(g.urgency)}</span>
            <span>{g.targetDate}</span>
            {#if g.pillar}<span><PlainText text={g.pillar} /></span>{/if}
          </div>
        </div>
      </div>
    {:else}
      <p class="rc-empty">No kill-gate deadlines.</p>
    {/each}
  </div>

  <div class="cr-section">
    <h3 class="cr-section-title">Active threads <span class="rc-count">{activeThreadCount}</span></h3>
    {#each groups as group, gi (gi)}
      <div class="cr-thread-group" data-testid="radar-thread-group">
        <div class="cr-thread-pillar"><PlainText text={group.pillar} /></div>
        {#each group.threads as t, ti (ti)}
          <div class="cr-thread" data-testid="radar-thread">
            <div class="cr-thread-head">
              <span class="cr-thread-target"><PlainText text={t.target} /></span>
              {#if t.daysWaiting != null}<span class="rc-pill">{t.daysWaiting}d waiting</span>{/if}
            </div>
            <div class="cr-thread-stage"><PlainText text={t.stage} /></div>
            <div class="cr-thread-meta">
              {#if t.contact}<span><PlainText text={t.contact} /></span>{/if}
              {#if t.sentDate}<span>sent {t.sentDate}</span>{/if}
              {#if t.followUpDate}<span>follow-up {t.followUpDate}</span>{/if}
            </div>
          </div>
        {/each}
      </div>
    {:else}
      <p class="rc-empty">No active threads.</p>
    {/each}
  </div>
</section>
