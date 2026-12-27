<script lang="ts">
  import { Badge, Button } from '../ui';
  // Plan usage (C7b): one row per plan window in use, with how much is used, when it resets and how
  // fast it is going. Opened from the status bar. While the setting is off it says how to turn it on,
  // and nothing has been asked.
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import { onMount } from 'svelte';
  import { WARN_AT_PERCENT } from './logic';
  import type { PlanUsageStore } from './store.svelte';

  interface Props {
    usage: Pick<PlanUsageStore, 'running' | 'reading' | 'loading' | 'rows' | 'refresh'>;
    onclose: () => void;
    /** Goes to Settings, where the setting is. */
    onsettings: () => void;
  }
  let { usage, onclose, onsettings }: Props = $props();

  let box: HTMLDivElement;

  onMount(() => {
    const previous = document.activeElement as HTMLElement | null;
    box.focus({ preventScroll: true });
    const outside = (event: Event) => {
      const at = event.target as Element;
      // The button in the status bar closes it itself.
      if (!box.contains(at) && !at.closest?.('[data-plan-usage-button]')) onclose();
    };
    // Escape closes it wherever the focus is: nothing keeps the focus in the panel, and with it
    // open over Settings an Escape left to that view would go back to Sessions under it.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onclose();
    };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('keydown', escape, true);
      const lost = document.activeElement === null || document.activeElement === document.body;
      if (lost && previous?.isConnected) previous.focus({ preventScroll: true });
    };
  });
</script>

<div class="panel ui-pop" role="dialog" aria-label="Plan usage" tabindex="-1" data-testid="plan-usage-panel" bind:this={box}>
  <div class="head">
    <h2>Plan usage</h2>
    {#if usage.running}
      <button
        type="button"
        class="ui-icon-btn"
        data-testid="plan-usage-refresh"
        aria-label="Read the plan usage again"
        title="Read again"
        disabled={usage.loading}
        onclick={() => void usage.refresh()}
      >
        <RefreshCw size={14} aria-hidden="true" />
      </button>
    {/if}
  </div>

  {#if !usage.running}
    <div class="state" data-testid="plan-usage-off">
      <p>Plan usage is off, so nothing has been asked.</p>
      <p class="note">
        Turn on “Show plan usage” in Settings to see how much of your Claude plan's 5-hour and weekly limits is used.
        While it is on, the claude program asks claude.ai on your account every few minutes.
      </p>
      <Button small data-testid="plan-usage-open-settings" onclick={onsettings}>Open Settings</Button>
    </div>
  {:else if usage.reading === null}
    <p class="state" role="status" data-testid="plan-usage-reading">Reading plan usage…</p>
  {:else if usage.reading.state === 'noPlanLimits'}
    <p class="state" data-testid="plan-usage-none">No plan limits for this login</p>
  {:else if usage.reading.state === 'unavailable'}
    <div class="state" data-testid="plan-usage-unavailable">
      <p>Usage unavailable</p>
      <p class="note">{usage.reading.reason}</p>
    </div>
  {:else if usage.rows.length === 0}
    <p class="state" data-testid="plan-usage-idle">No plan window is in use right now.</p>
  {:else}
    <ul class="rows">
      {#each usage.rows as row (row.id)}
        <li data-testid="plan-usage-row" data-window={row.id} data-level={row.level} title={row.title}>
          <div class="line">
            <span class="name">{row.label}</span>
            {#if row.level === 'warning'}
              <Badge data-tone="waiting" data-testid="plan-usage-warning">{WARN_AT_PERCENT}%+</Badge>
            {/if}
            <span class="pct ui-num">{row.percentText}</span>
          </div>
          <div
            class="track"
            role="progressbar"
            aria-label="{row.label} window used"
            aria-valuemin="0"
            aria-valuemax="100"
            aria-valuenow={row.fill}
            aria-valuetext="{row.percentText} used"
          >
            <div class="fill" style:width="{row.fill}%"></div>
          </div>
          {#if row.note || row.burn}
            <p class="note"><span class="when">{row.note}</span>{#if row.note && row.burn}<span aria-hidden="true"> · </span>{/if}{row.burn}</p>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .panel {
    position: fixed;
    right: var(--sp-3);
    bottom: calc(var(--statusbar-h) + 4px);
    z-index: var(--z-pop);
    width: min(320px, calc(100vw - 2 * var(--sp-3)));
    padding: var(--sp-3);
    font-size: var(--fs-sm);
    color: var(--fg);
    outline: none;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: 24px;
    margin-bottom: var(--sp-2);
  }
  h2 {
    margin: 0;
    font-size: var(--fs-sm);
    font-weight: 600;
  }
  .state,
  .state p {
    margin: 0;
  }
  .state > * + * {
    margin-top: var(--sp-2);
  }
  .rows {
    display: grid;
    gap: var(--sp-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .line {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }
  .pct {
    margin-left: auto;
  }
  .track {
    height: 6px;
    margin-top: 5px;
    border-radius: 3px;
    background: var(--surface-3);
    overflow: hidden;
  }
  .fill {
    height: 100%;
    border-radius: 3px;
    background: var(--fg-muted);
  }
  .note {
    margin: 4px 0 0;
    color: var(--fg-subtle);
  }
  /* A warning is the plain text colour, as a session waiting is: amber is the cache's alone. */
  li[data-level='warning'] .fill {
    background: var(--st-waiting);
  }
  li[data-level='limit'] .fill {
    background: var(--st-error);
  }
  li[data-level='limit'] .pct,
  li[data-level='limit'] .when {
    color: var(--st-error);
  }
</style>
