<script lang="ts">
  import type { HTMLAttributes } from 'svelte/elements';

  type Props = HTMLAttributes<HTMLElement> & { as?: 'div' | 'section' | 'article'; flat?: boolean };
  let { as = 'div', flat = false, children, class: classes, ...attrs }: Props = $props();
</script>

<svelte:element this={as} {...attrs} class={['ui-card', { flat }, classes]}>{@render children?.()}</svelte:element>
