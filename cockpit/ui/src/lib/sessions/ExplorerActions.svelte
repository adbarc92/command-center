<script lang="ts" module>
  import type { Component } from 'svelte';

  export interface RowAction {
    /** Also says what it is done to. */
    label: string;
    title: string;
    icon: Component<{ size?: number; 'aria-hidden'?: 'true' }>;
    onclick: (event: MouseEvent) => void;
    /** It opens the row's menu. */
    menu?: boolean;
  }
</script>

<script lang="ts">
  // The buttons of a row, over its end while it is pointed at or has the keyboard.
  interface Props {
    actions: RowAction[];
    /** The row is the one in the tab order: its buttons come after it there. */
    stop: boolean;
  }
  let { actions, stop }: Props = $props();
</script>

<span class="actions">
  {#each actions as action (action.label)}
    {@const Icon = action.icon}
    <button
      type="button"
      class="ui-icon-btn"
      aria-label={action.label}
      title={action.title}
      aria-haspopup={action.menu ? 'menu' : undefined}
      tabindex={stop ? 0 : -1}
      onclick={action.onclick}
    >
      <Icon size={14} aria-hidden="true" />
    </button>
  {/each}
</span>

<style>
  .actions {
    position: absolute;
    top: 2px;
    right: var(--sp-1);
    display: flex;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    opacity: 0;
    pointer-events: none;
  }
  :global([data-row]:hover) > .actions,
  :global([data-row]:has(:focus-visible)) > .actions {
    opacity: 1;
    pointer-events: auto;
  }
  .ui-icon-btn {
    width: calc(var(--row-tree-h) - 2px);
    height: calc(var(--row-tree-h) - 6px);
  }
</style>
