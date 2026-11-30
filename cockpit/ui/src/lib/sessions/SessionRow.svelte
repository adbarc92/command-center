<script lang="ts">
  // One session in the sidebar: a single line, with the cache fuse directly under it.
  import Plug from '@lucide/svelte/icons/plug';
  import { rowReadout } from './cache';
  import { displayText, relativeTime, sessionTitle } from './format';
  import { STATUS_WORDS } from './status';
  import type { SessionsStore } from './store.svelte';
  import type { SessionSummary } from './types';

  interface Props {
    store: SessionsStore;
    summary: SessionSummary;
    selected: boolean;
    onopen: (event: MouseEvent) => void;
    /** A double click. */
    onkeep?: () => void;
  }
  let { store, summary, selected, onopen, onkeep }: Props = $props();

  const title = $derived(sessionTitle(summary));
  const status = $derived(store.statusOf(summary.id));
  const hosted = $derived(store.hostBySession.get(summary.id)?.alive ?? false);
  const readout = $derived(rowReadout(summary.cache, store.now));

  const tooltip = $derived(
    [
      title,
      status.reason ? `${STATUS_WORDS[status.status]}: ${status.reason}` : STATUS_WORDS[status.status],
      summary.projectDir && `Folder: ${displayText(summary.projectDir)}`,
      summary.gitBranch && `Branch: ${displayText(summary.gitBranch)}`,
      `Last activity: ${relativeTime(summary.lastActivityMs, store.now)}`,
      readout && (readout.remainingMs > 0 ? `Cache: ${readout.label} left (estimate)` : 'Cache cold (estimate)'),
    ]
      .filter(Boolean)
      .join('\n'),
  );
</script>

<li class="session" data-testid="session-row" data-session-id={summary.id} data-status={status.status}>
  <button
    type="button"
    class="ui-row"
    class:selected
    data-nav
    aria-current={selected ? 'true' : undefined}
    title={tooltip}
    onclick={onopen}
    ondblclick={onkeep}
  >
    <span class="ui-dot" data-tone={status.status}></span>
    <span class="sr-only">{STATUS_WORDS[status.status]}.</span>
    <span class="ui-truncate title">{title}</span>
    {#if hosted}
      <span class="live" title="Running in this window" data-testid="live-mark">
        <Plug size={12} aria-hidden="true" />
        <span class="sr-only">Running in this window.</span>
      </span>
    {/if}
    {#if readout}
      <span class="ui-num readout" data-heat-text={readout.heat} data-testid="cache-readout">{readout.label}</span>
    {/if}
  </button>
  <div
    class="ui-fuse"
    data-heat={readout?.heat ?? 'cold'}
    style:--fuse={readout ? readout.fraction.toFixed(4) : '0'}
    aria-hidden="true"
  ></div>
</li>

<style>
  .session {
    list-style: none;
  }
  .ui-row {
    padding-left: var(--sp-5);
  }
  .title {
    flex: 1;
  }
  .live {
    flex: none;
    display: inline-flex;
    color: var(--fg-subtle);
  }
  .readout {
    flex: none;
    font-size: var(--fs-sm);
    font-weight: 500;
  }
  .ui-fuse {
    margin-left: var(--sp-5);
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
