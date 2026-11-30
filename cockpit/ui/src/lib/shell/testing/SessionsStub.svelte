<script lang="ts">
  // Test double for views/Sessions.svelte. The shell's tests mount App with this in place of
  // the real view, so they pin the shell's side of the contract (the view is always mounted
  // and is told whether it is in front) without depending on terminals or Tauri commands.
  interface Props {
    active?: boolean;
  }
  let { active = true }: Props = $props();
</script>

<div data-testid="sessions-view" data-active={active}>Sessions stub</div>
