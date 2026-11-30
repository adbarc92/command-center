<script lang="ts" module>
  import type { Component } from 'svelte';
  import type { StatusTone } from './statusbar.svelte';

  /** One destination in the activity bar. */
  export interface ActivityEntry {
    id: string;
    /** The destination's name: the button's accessible name and the start of its tooltip. */
    label: string;
    /** A lucide icon component. */
    icon: Component<{ size?: number; strokeWidth?: number }>;
    /** A count that needs the operator, drawn as a badge. Omit or pass 0 for none. */
    badge?: number;
    /** What the badge counts, for the tooltip and screen readers ("need you"). */
    badgeLabel?: string;
    /** A state dot on the icon, for a destination with a lifecycle (an app plugin). */
    tone?: StatusTone;
    /** The state in words, added to the tooltip ("starting"). */
    state?: string;
  }
</script>

<script lang="ts">
  // The shell's left rail: one icon button per destination, the pinned ones (Settings) at
  // the bottom. Exactly one entry is current. It only reports a choice through `onselect`;
  // the shell decides what selecting means.
  interface Props {
    entries: ActivityEntry[];
    /** Entries pinned to the bottom of the bar. */
    pinned?: ActivityEntry[];
    /** The id of the destination in front. */
    active: string;
    onselect: (id: string) => void;
  }

  let { entries, pinned = [], active, onselect }: Props = $props();

  let navEl = $state<HTMLElement | null>(null);

  function describe(e: ActivityEntry): string {
    const parts = [e.label];
    if (e.state) parts.push(`(${e.state})`);
    if (e.badge) parts.push(`· ${e.badge} ${e.badgeLabel ?? 'waiting'}`);
    return parts.join(' ');
  }

  // Arrow keys walk the bar, as in a toolbar. Every entry also stays in the Tab order.
  function onkeydown(e: KeyboardEvent) {
    const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End'];
    if (!navEl || !keys.includes(e.key)) return;
    const buttons = [...navEl.querySelectorAll<HTMLButtonElement>('button')];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    e.preventDefault();
    const last = buttons.length - 1;
    const next =
      e.key === 'Home' ? 0 : e.key === 'End' ? last : e.key === 'ArrowDown' ? (at + 1) % buttons.length : (at + last) % buttons.length;
    buttons[next].focus();
  }
</script>

{#snippet entry(e: ActivityEntry)}
  {@const Icon = e.icon}
  {@const current = active === e.id}
  <button
    type="button"
    class="entry"
    class:current
    data-testid="activity-{e.id}"
    aria-label={describe(e)}
    aria-current={current ? 'page' : undefined}
    title={describe(e)}
    onclick={() => onselect(e.id)}
    {onkeydown}
  >
    <Icon size={16} strokeWidth={1.5} />
    {#if e.badge}
      <span class="count ui-num" data-testid="activity-badge-{e.id}" aria-hidden="true">{e.badge > 99 ? '99+' : e.badge}</span>
    {/if}
    {#if e.tone}
      <span class="state ui-dot" data-tone={e.tone} data-testid="activity-state-{e.id}" aria-hidden="true"></span>
    {/if}
  </button>
{/snippet}

<nav class="activitybar" aria-label="Views" data-testid="activity-bar" bind:this={navEl}>
  <div class="group">
    {#each entries as e (e.id)}{@render entry(e)}{/each}
  </div>
  <div class="group">
    {#each pinned as e (e.id)}{@render entry(e)}{/each}
  </div>
</nav>

<style>
  .activitybar {
    flex: none;
    width: var(--activitybar-w);
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    background: var(--surface-1);
    border-right: 1px solid var(--border);
    overflow: hidden auto;
    scrollbar-width: none;
  }
  .group {
    display: flex;
    flex-direction: column;
  }
  .entry {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 40px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--fg-subtle);
    cursor: pointer;
  }
  .entry:hover {
    color: var(--fg);
  }
  .entry.current {
    color: var(--fg);
  }
  /* The accent bar marks the destination in front. */
  .entry.current::before {
    content: '';
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    width: 2px;
    background: var(--accent);
  }
  .count {
    position: absolute;
    top: 5px;
    right: 5px;
    min-width: 14px;
    height: 14px;
    padding: 0 3px;
    border-radius: 7px;
    background: var(--st-waiting);
    color: var(--surface-0);
    font-size: 10px;
    font-weight: 600;
    line-height: 14px;
    text-align: center;
  }
  .state {
    position: absolute;
    right: 9px;
    bottom: 8px;
    width: 7px;
    height: 7px;
    outline: 2px solid var(--surface-1);
  }
</style>
