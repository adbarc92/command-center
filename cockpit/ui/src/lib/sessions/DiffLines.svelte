<script lang="ts">
  import type { DiffRow } from './changes';
  import { displayText } from './display';

  let { rows, label = 'Diff' }: { rows: DiffRow[]; label?: string } = $props();
</script>

<div class="lines" role="table" aria-label={label}>
  {#each rows as r, i (i)}
    {#if r.kind === 'hunk'}
      <div class="line hunk" role="row" data-kind="hunk"><span class="text" role="cell">{displayText(r.text)}</span></div>
    {:else if r.kind === 'note'}
      <div class="line note" role="row" data-kind="note"><span class="text" role="cell">{displayText(r.text)}</span></div>
    {:else}
      <div class="line" role="row" data-kind={r.kind}>
        <span class="num" role="cell">{r.old ?? ''}</span>
        <span class="num" role="cell">{r.new ?? ''}</span>
        <span class="sign" role="cell">
          <span aria-hidden="true">{r.kind === 'added' ? '+' : r.kind === 'removed' ? '−' : ''}</span>
          <span class="ui-sr">{r.kind === 'added' ? 'added' : r.kind === 'removed' ? 'removed' : ''}</span>
        </span>
        <span class="text" role="cell">{displayText(r.text)}</span>
      </div>
    {/if}
  {/each}
</div>

<style>
  .lines {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding-bottom: var(--sp-3);
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    line-height: 1.5;
    background: var(--code-bg);
  }
  .line {
    display: grid;
    grid-template-columns: 5ch 5ch 2ch auto;
    width: max-content;
    min-width: 100%;
    white-space: pre;
    color: var(--fg);
  }
  .num {
    padding-right: 1ch;
    text-align: right;
    color: var(--fg-faint);
    user-select: none;
  }
  .sign {
    text-align: center;
    user-select: none;
  }
  .line[data-kind='added'] {
    background: var(--st-ok-wash);
  }
  .line[data-kind='added'] .sign {
    color: var(--st-ok);
  }
  .line[data-kind='removed'] {
    background: var(--st-error-wash);
  }
  .line[data-kind='removed'] .sign {
    color: var(--st-error);
  }
  .line.hunk,
  .line.note {
    grid-template-columns: auto;
    padding: 2px var(--sp-3);
    color: var(--fg-subtle);
  }
  .line.hunk {
    margin-top: var(--sp-2);
    background: var(--accent-wash);
  }
  .line.hunk:first-child {
    margin-top: 0;
  }
  .line.note {
    font-style: italic;
  }
  @media (forced-colors: active) {
    .line[data-kind='added'] .sign,
    .line[data-kind='removed'] .sign {
      color: CanvasText;
    }
  }
</style>
