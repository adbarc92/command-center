<script lang="ts">
  import type { HTMLButtonAttributes } from 'svelte/elements';

  type Props = HTMLButtonAttributes & {
    variant?: 'primary' | 'danger' | 'ghost' | 'secondary';
    small?: boolean;
    element?: HTMLButtonElement | null;
  };
  let { element = $bindable(), children, class: classes, variant, small, type = 'button', ...attrs }: Props = $props();
</script>

<button bind:this={element} {...attrs} {type} class={['ui-btn', variant, { small }, classes]}>
  {@render children?.()}
</button>
