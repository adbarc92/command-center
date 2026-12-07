<script lang="ts">
  // An external item's details: every field, the operator's label for its source, the feed's own
  // name for itself, and where the feed is. Its buttons are the app's own paths: open a session the
  // scan found, start a session in a folder the operator added (the dialog asks first), open a web link.
  import Modal from '../sessions/Modal.svelte';
  import { displayLink, displayText, relativeTime } from '../sessions/format';
  import { statusWords } from './ItemMark.svelte';
  import type { ItemRow, ShownFeed } from './logic';

  interface Props {
    row: ItemRow;
    feed: ShownFeed | undefined;
    nowMs: number;
    sessionStatus: string | null;
    /** The item's folder is one the operator added. */
    canStartHere: boolean;
    onsession: () => void;
    onnew: () => void;
    onlink: () => void;
    onclose: () => void;
  }
  let { row, feed, nowMs, sessionStatus, canStartHere, onsession, onnew, onlink, onclose }: Props = $props();
  const item = $derived(row.item);
  const fields = $derived(
    [
      ['Status', `${statusWords(item.status)}${sessionStatus ? ` · session ${sessionStatus}` : ''}`],
      ['Detail', item.detail],
      ['Kind', item.kind],
      ['Updated', `${row.ahead ? 'time ahead' : relativeTime(item.updatedMs, nowMs)} (${item.updatedAt})`],
      ['Folder', item.project],
      ['Session', item.session ? `${item.session.source} ${item.session.id}${sessionStatus ? '' : ' (not listed here)'}` : undefined],
      ['Graph node', item.graph ? `${item.graph.node} in ${item.graph.repo}` : undefined],
      ['Link', item.link ? displayLink(item.link).href : undefined],
      ['Item id', item.id],
      ['Source', row.label],
      ['Feed says', feed?.feed ? `${feed.feed.sourceName} (${feed.feed.sourceId})` : undefined],
      ['Feed', feed?.path],
    ].filter((f): f is [string, string] => !!f[1]),
  );
</script>

<Modal title={displayText(item.title)} {onclose} wide>
  <dl class="fields" data-testid="external-details">
    {#each fields as [name, value] (name)}
      <dt>{name}</dt>
      <dd class="ui-truncate" title={displayText(value)} dir="auto">{displayText(value)}</dd>
    {/each}
  </dl>
  <div class="actions">
    {#if sessionStatus !== null}
      <button type="button" class="ui-btn" data-testid="external-open-session" onclick={onsession}>Open session</button>
    {/if}
    {#if canStartHere}
      <button type="button" class="ui-btn" data-testid="external-new-here" onclick={onnew}>New session here…</button>
    {/if}
    {#if item.link}
      <button type="button" class="ui-btn" data-testid="external-open-link" onclick={onlink}>Open link</button>
    {/if}
    <span class="ui-spacer"></span>
    <button type="button" class="ui-btn" data-autofocus onclick={onclose}>Close</button>
  </div>
</Modal>

<style>
  .fields {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: var(--sp-1) var(--sp-3);
    margin: 0 0 var(--sp-3);
    font-size: var(--fs-sm);
  }
  dt {
    color: var(--fg-subtle);
  }
  dd {
    margin: 0;
  }
  .actions {
    display: flex;
    gap: var(--sp-2);
  }
</style>
