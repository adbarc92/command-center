<script lang="ts" module>
  export interface MenuItem {
    label: string;
    onselect: (event: MouseEvent) => void;
    danger?: boolean;
    disabled?: boolean;
  }
</script>

<script lang="ts">
  // A context menu at a point on screen. Arrow keys move, Enter chooses, Escape or a click
  // elsewhere closes it.
  import { onMount } from 'svelte';
  import { workbench } from '../shell/workbench.svelte';

  interface Props {
    x: number;
    y: number;
    label: string;
    items: MenuItem[];
    onclose: () => void;
  }
  let { x, y, label, items, onclose }: Props = $props();

  let menu: HTMLDivElement;
  let left = $state(0);
  let top = $state(0);

  const buttons = () => Array.from(menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));

  onMount(() => {
    const previous = document.activeElement as HTMLElement | null;
    // Keep the menu inside the window.
    left = Math.max(0, Math.min(x, window.innerWidth - menu.offsetWidth - 4));
    top = Math.max(0, Math.min(y, window.innerHeight - menu.offsetHeight - 4));
    buttons()[0]?.focus();
    const outside = (event: Event) => {
      if (!menu.contains(event.target as Node)) onclose();
    };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('blur', onclose);
    const closed = workbench.menuOpened(onclose);
    return () => {
      closed();
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('blur', onclose);
      // Unless it has gone somewhere else by itself.
      const at = document.activeElement;
      if (at === null || at === document.body || menu.contains(at)) previous?.focus?.();
    };
  });

  function onkeydown(event: KeyboardEvent) {
    const list = buttons();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'Tab') {
      event.preventDefault();
      onclose();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      list[(at + 1) % list.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      list[(at - 1 + list.length) % list.length]?.focus();
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      list.at(event.key === 'Home' ? 0 : -1)?.focus();
    }
  }
  /** Wherever the keyboard is: it must not go to a program instead. */
  function onwindowkey(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    onclose();
  }
</script>

<svelte:window onkeydowncapture={onwindowkey} />

<div
  class="menu"
  role="menu"
  aria-label={label}
  tabindex="-1"
  bind:this={menu}
  style:left={`${left}px`}
  style:top={`${top}px`}
  {onkeydown}
>
  {#each items as item (item.label)}
    <button
      type="button"
      role="menuitem"
      class="ui-row"
      class:danger={item.danger}
      disabled={item.disabled}
      onclick={(event) => {
        onclose();
        item.onselect(event);
      }}
    >
      {item.label}
    </button>
  {/each}
</div>

<style>
  .menu {
    position: fixed;
    z-index: var(--z-menu);
    min-width: 180px;
    padding: var(--sp-1) 0;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--surface-2);
    box-shadow: var(--shadow-pop);
  }
  .ui-row {
    font-size: var(--fs-sm);
    color: var(--fg);
  }
  .ui-row:disabled {
    color: var(--fg-faint);
    cursor: default;
    background: transparent;
  }
  .danger:not(:disabled) {
    color: var(--st-error);
  }
</style>
