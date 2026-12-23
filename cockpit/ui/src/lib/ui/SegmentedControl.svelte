<script lang="ts" generics="T extends string">
  let { label, testid, options, value, onchoose }: {
    label: string;
    testid?: string;
    options: { id: T; label: string; count?: number }[];
    value: T;
    onchoose: (id: T) => void;
  } = $props();
</script>

<div class="pill-group" role="group" aria-label={label} data-testid={testid}>
  {#each options as option (option.id)}
    <button type="button" class="pill" aria-pressed={value === option.id} onclick={() => onchoose(option.id)}>
      {option.label}{#if option.count}<span class="pill-count ui-num">{option.count}</span>{/if}
    </button>
  {/each}
</div>

<style>
  .pill-group {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 22px;
    padding: 0 9px;
    border: 1px solid var(--border-subtle);
    border-radius: 99px;
    background: transparent;
    font-size: var(--fs-xs);
    font-weight: 500;
    color: var(--fg-muted);
    cursor: pointer;
    white-space: nowrap;
    transition:
      background var(--dur-fast) var(--ease-out),
      border-color var(--dur-fast) var(--ease-out),
      color var(--dur-fast) var(--ease-out);
  }
  .pill:hover {
    background: var(--row-hover);
    border-color: var(--border);
    color: var(--fg);
  }
  .pill[aria-pressed='true'] {
    border-color: var(--border-strong);
    background: var(--surface-4);
    box-shadow: inset 0 1px 0 var(--surface-sheen);
    color: var(--fg);
  }
  @media (forced-colors: active) {
    .pill[aria-pressed='true']:not(:focus-visible) {
      outline: 1px solid Highlight;
      outline-offset: -1px;
    }
  }
  .pill-count {
    color: var(--fg-subtle);
  }
  .pill[aria-pressed='true'] .pill-count {
    color: var(--fg-muted);
  }
</style>
