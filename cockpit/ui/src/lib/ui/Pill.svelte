<script lang="ts">
  import type { HTMLAttributes } from 'svelte/elements';

  type Props = HTMLAttributes<HTMLSpanElement> & { active?: boolean };
  let { children, class: classes, active = true, ...attrs }: Props = $props();
</script>

<span {...attrs} class={[active && 'ui-pill', classes]}>{@render children?.()}</span>
