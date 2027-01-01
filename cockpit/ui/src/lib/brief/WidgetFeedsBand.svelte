<script lang="ts">
  // Oikos Feeds — the cards that programs outside Vantage leave in `state/vantage-feeds`.
  // Read-only, from local files: nothing in a feed can be pressed. Without feeds there is no band.
  import { displayText } from '../sessions/format';
  import type { WidgetFeedCard } from './types';

  let { feeds }: { feeds: WidgetFeedCard[] } = $props();
</script>

{#if feeds.length > 0}
  <section class="band" data-testid="brief-widget-feeds" aria-label="Oikos Feeds">
    <header class="band-head">
      <h2>Oikos Feeds</h2>
    </header>

    <div class="cards">
      <!-- Without keys: the ids are not ours, and two alike would take the whole brief down. -->
      {#each feeds as feed}
        <article
          class="card"
          data-testid="widget-feed-card"
          data-widget-id={feed.id}
          data-stale={feed.stale ? 'true' : 'false'}
        >
          <header class="card-head">
            <h3 title={displayText(feed.sourceFile)}>{displayText(feed.title)}</h3>
            {#if feed.stale}<span class="badge">Stale</span>{/if}
            {#if feed.status && feed.status !== 'ok'}<span class="badge">{displayText(feed.status)}</span>{/if}
            {#if feed.source}<span class="source">{displayText(feed.source)}</span>{/if}
          </header>

          {#if feed.summary}<p class="quiet">{displayText(feed.summary)}</p>{/if}

          {#if feed.primary}
            <p class="primary">
              {#if feed.primary.label}<span class="quiet">{displayText(feed.primary.label)}:</span>{/if}
              <span class="name">{displayText(feed.primary.title)}</span>
              {#if feed.primary.detail}<span class="quiet">{displayText(feed.primary.detail)}</span>{/if}
            </p>
          {/if}

          {#if feed.metrics.length > 0}
            <ul class="metrics">
              {#each feed.metrics as metric}
                <li>
                  <span class="quiet">{displayText(metric.label)}</span>
                  <span class="name ui-num">{displayText(metric.value)}</span>
                </li>
              {/each}
            </ul>
          {/if}

          {#if feed.items.length > 0}
            <ul class="items">
              {#each feed.items as item}
                <li>
                  <span class="item-title">{displayText(item.title)}</span>
                  {#if item.tag}<span class="badge">{displayText(item.tag)}</span>{/if}
                  {#if item.detail}<span class="quiet">{displayText(item.detail)}</span>{/if}
                </li>
              {/each}
            </ul>
          {/if}
        </article>
      {/each}
    </div>
  </section>
{/if}

<style>
  .band {
    padding: var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-2);
    min-width: 0;
  }
  .band-head {
    margin-bottom: var(--sp-2);
  }
  h2,
  h3 {
    margin: 0;
    font-weight: 600;
    color: var(--fg);
  }
  h2 {
    font-size: var(--fs-md);
  }
  h3 {
    min-width: 0;
    font-size: var(--fs-sm);
  }
  .cards {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(280px, 100%), 1fr));
    gap: var(--sp-3);
    align-items: start;
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    min-width: 0;
    padding: var(--sp-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    overflow-wrap: anywhere;
  }
  .card[data-stale='true'] {
    border-style: dashed;
  }
  .card-head,
  .primary,
  .metrics,
  .items li {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 2px var(--sp-2);
    min-width: 0;
  }
  .badge {
    padding: 1px 6px;
    border: 1px solid var(--border);
    border-radius: var(--radius-xs, 3px);
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .source {
    margin-left: auto;
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  p,
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .items {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
  }
  .name,
  .item-title {
    min-width: 0;
    font-size: var(--fs-sm);
    color: var(--fg);
  }
  .name {
    font-weight: 500;
  }
  .quiet {
    min-width: 0;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
</style>
