<script lang="ts">
  import type { HTMLAttributes } from 'svelte/elements';

  type Props = HTMLAttributes<HTMLSpanElement> & {
    tone?: 'working' | 'waiting' | 'ok' | 'error' | 'info';
  };
  let { children, class: classes, tone, ...attrs }: Props = $props();
</script>

<span data-tone={tone} {...attrs} class={['ui-badge', classes]}>{@render children?.()}</span>
