<script lang="ts" module>
  /** One destination in the top bar. */
  export interface NavEntry {
    id: string;
    label: string;
    /** A count that needs the operator. Omit or pass 0 for none. */
    badge?: number;
    /** What the badge counts, for the tooltip and screen readers. */
    badgeLabel?: string;
    /** The chord that goes there, for the tooltip. */
    chord?: string;
  }
</script>

<script lang="ts">
  // The top bar: the destinations, back and forward, and the go-to field. The window frame is the
  // system's. Exactly one destination is current; the bar only reports a choice through `onselect`.
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import ArrowRight from '@lucide/svelte/icons/arrow-right';
  import PanelLeft from '@lucide/svelte/icons/panel-left';
  import Search from '@lucide/svelte/icons/search';
  import { byPointer } from '../sessions/guard';
  import type { CommandId } from '../sessions/keys';
  import { workbench } from './workbench.svelte';

  interface Props {
    entries: NavEntry[];
    /** The id of the destination in front. */
    active: string;
    onselect: (id: string, by: { pointer: boolean }) => void;
  }
  let { entries, active, onselect }: Props = $props();

  let navEl = $state<HTMLElement | null>(null);
  const chord = (id: CommandId) => workbench.store?.prefs.chord(id) ?? '';
  const aria = (id: CommandId) => workbench.store?.prefs.binding(id).aria || undefined;
  const hint = (label: string, id: CommandId) => (chord(id) ? `${label} (${chord(id)})` : label);

  function describe(e: NavEntry): string {
    return e.badge ? `${e.label} · ${e.badge} ${e.badgeLabel ?? 'waiting'}` : e.label;
  }

  // Arrow keys walk the destinations, as in a toolbar. Every one also stays in the Tab order.
  function onkeydown(e: KeyboardEvent) {
    const keys = ['ArrowRight', 'ArrowLeft', 'Home', 'End'];
    if (!navEl || !keys.includes(e.key)) return;
    const buttons = [...navEl.querySelectorAll<HTMLButtonElement>('button')];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    e.preventDefault();
    const last = buttons.length - 1;
    const next =
      e.key === 'Home' ? 0 : e.key === 'End' ? last : e.key === 'ArrowRight' ? (at + 1) % buttons.length : (at + last) % buttons.length;
    buttons[next].focus();
  }
</script>

<header class="topbar" data-testid="topbar">
  <div class="side">
    <button
      type="button"
      class="ui-icon-btn"
      aria-label="Explorer"
      aria-expanded={active === 'sessions' && !!workbench.store?.explorerOpen}
      aria-keyshortcuts={aria('toggleExplorer')}
      title={hint('Show or hide the explorer', 'toggleExplorer')}
      disabled={!workbench.can('toggleExplorer') || active !== 'sessions'}
      onclick={(e) => workbench.run('toggleExplorer', { pointer: byPointer(e) })}
    >
      <PanelLeft size={16} aria-hidden="true" />
    </button>
    <nav aria-label="Views" data-testid="nav" bind:this={navEl}>
      {#each entries as e (e.id)}
        <button
          type="button"
          class="entry"
          data-testid="nav-{e.id}"
          aria-label={describe(e)}
          aria-current={active === e.id ? 'page' : undefined}
          title={e.chord ? `${describe(e)} (${e.chord})` : describe(e)}
          onclick={(event) => onselect(e.id, { pointer: byPointer(event) })}
          {onkeydown}
        >
          <span class="label" data-label={e.label}>{e.label}</span>
          {#if e.badge}
            <span class="count ui-num" data-testid="nav-badge-{e.id}" aria-hidden="true">{e.badge > 99 ? '99+' : e.badge}</span>
          {/if}
        </button>
      {/each}
    </nav>
    <span class="ui-spacer"></span>
    <button
      type="button"
      class="ui-icon-btn"
      aria-label="Back"
      aria-keyshortcuts={aria('back')}
      title={hint('Back', 'back')}
      disabled={!workbench.can('back')}
      onclick={(e) => workbench.run('back', { pointer: byPointer(e) })}
    >
      <ArrowLeft size={15} aria-hidden="true" />
    </button>
    <button
      type="button"
      class="ui-icon-btn"
      aria-label="Forward"
      aria-keyshortcuts={aria('forward')}
      title={hint('Forward', 'forward')}
      disabled={!workbench.can('forward')}
      onclick={(e) => workbench.run('forward', { pointer: byPointer(e) })}
    >
      <ArrowRight size={15} aria-hidden="true" />
    </button>
  </div>
  <button
    type="button"
    class="goto"
    data-testid="goto"
    aria-haspopup="dialog"
    aria-keyshortcuts={aria('switcher')}
    title={hint('Go to a session, folder or command', 'switcher')}
    disabled={!workbench.can('switcher')}
    onclick={(e) => workbench.run('switcher', { pointer: byPointer(e) })}
  >
    <Search size={14} aria-hidden="true" />
    <span class="ui-truncate">Go to a session, folder or command</span>
    <span class="ui-spacer"></span>
    {#if chord('switcher')}<kbd class="ui-kbd" aria-hidden="true">{chord('switcher')}</kbd>{/if}
  </button>
  <div class="side"></div>
</header>

<style>
  .topbar {
    flex: none;
    display: grid;
    grid-template-columns: minmax(max-content, 1fr) minmax(var(--goto-min-w), var(--goto-w)) minmax(0, 1fr);
    align-items: center;
    gap: var(--sp-3);
    height: var(--topbar-h);
    padding: 0 var(--sp-2);
    background: var(--surface-1);
  }
  .side,
  nav {
    display: flex;
    align-items: center;
    gap: var(--sp-1);
    min-width: 0;
  }
  .entry {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: var(--control-sm-h);
    padding: 0 var(--sp-3);
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    font-size: var(--fs-row);
    color: var(--fg-muted);
    cursor: pointer;
  }
  .entry:hover {
    background: var(--surface-3);
    color: var(--fg);
  }
  /* Bold is wider. Room is kept for it, so nothing moves when another one is current. */
  .label {
    display: inline-grid;
  }
  .label::after {
    content: attr(data-label);
    height: 0;
    overflow: hidden;
    visibility: hidden;
    font-weight: 600;
  }
  .entry[aria-current] {
    color: var(--fg);
    font-weight: 600;
  }
  .count {
    font-size: var(--fs-sm);
    color: var(--st-waiting);
  }
  .goto {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    height: calc(var(--control-h) - 2px);
    min-width: 0;
    padding: 0 var(--sp-3);
    border: 1px solid transparent;
    border-radius: var(--radius);
    background: var(--btn-soft);
    font-size: var(--fs-row);
    color: var(--fg-muted);
    cursor: pointer;
  }
  .goto:hover:not(:disabled) {
    background: var(--btn-soft-hover);
    color: var(--fg);
  }
  .goto:disabled {
    color: var(--fg-faint);
    cursor: default;
  }
</style>
