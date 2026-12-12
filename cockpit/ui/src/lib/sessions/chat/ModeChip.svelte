<script lang="ts">
  // The permission mode, as a chip. It shows what the channel reports: a choice shows once it does.
  import type { PermissionMode } from '../chat-types';

  interface Props {
    mode: PermissionMode;
    disabled?: boolean;
    onchange: (mode: PermissionMode) => void;
  }
  let { mode, disabled = false, onchange }: Props = $props();

  const MODES: [PermissionMode, string][] = [
    ['auto', 'Auto'],
    ['plan', 'Plan'],
    ['default', 'Ask'],
    ['acceptEdits', 'Accept edits'],
  ];

  function choose(select: HTMLSelectElement) {
    const chosen = select.value as PermissionMode;
    select.value = mode;
    onchange(chosen);
  }
</script>

<select class="ui-select chip" aria-label="Permission mode" value={mode} {disabled} onchange={(e) => choose(e.currentTarget)}>
  {#each MODES as [value, label] (value)}
    <option {value}>{label}</option>
  {/each}
</select>

<style>
  .chip {
    flex: none;
    height: var(--control-sm-h);
    padding: 0 8px;
    border-color: transparent;
    border-radius: var(--radius-sm);
    background: transparent;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
    cursor: pointer;
  }
  .chip:hover:not(:disabled) {
    background: var(--surface-3);
    color: var(--fg);
  }
  .chip:focus-visible {
    border-color: var(--accent);
  }
  .chip:disabled {
    color: var(--fg-faint);
    cursor: default;
  }
</style>
