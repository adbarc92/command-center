<script lang="ts">
  // One external item's row: its own status, title and detail, and for an item that links a session
  // the app lists, that session's status beside it. Choosing it shows its details. It acts only
  // through the app's own paths: opening a session the scan found, or a web link.
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import SquareArrowOutUpRight from '@lucide/svelte/icons/square-arrow-out-up-right';
  import ExplorerActions, { type RowAction } from '../sessions/ExplorerActions.svelte';
  import type { ExplorerNav } from '../sessions/explorer-nav.svelte';
  import { displayText, relativeTime } from '../sessions/format';
  import ItemMark, { statusWords } from './ItemMark.svelte';
  import type { ItemRow } from './logic';

  interface Props {
    row: ItemRow;
    nav: ExplorerNav;
    nowMs: number;
    /** In Waiting on you: the source's label is said on the row. */
    marked?: boolean;
    /** The linked session's status, when the app lists it. */
    sessionStatus?: string | null;
    /** The folder's name, as the sidebar says it. */
    place?: string;
    onopen: (row: ItemRow) => void;
    onsession?: (row: ItemRow) => void;
    onlink?: (row: ItemRow) => void;
  }
  let { row, nav, nowMs, marked = false, sessionStatus = null, place, onopen, onsession, onlink }: Props = $props();

  const item = $derived(row.item);
  const age = $derived(row.ahead ? 'time ahead' : relativeTime(item.updatedMs, nowMs));
  const actions = $derived.by(() => {
    const out: RowAction[] = [];
    if (sessionStatus !== null && onsession)
      out.push({ label: `Open session: ${item.title}`, title: 'Open the linked session', icon: SquareArrowOutUpRight, onclick: () => onsession(row) });
    if (item.link && onlink) out.push({ label: `Open link: ${item.title}`, title: `Open ${displayText(item.link)}`, icon: ExternalLink, onclick: () => onlink(row) });
    return out;
  });
  const tip = $derived(
    [
      displayText(item.title),
      `${displayText(row.label)}: ${displayText(statusWords(item.status))}${sessionStatus ? ` · session ${sessionStatus}` : ''}`,
      ...(item.detail ? [displayText(item.detail)] : []),
      ...(item.project ? [`Folder: ${displayText(item.project)}`] : []),
      `Updated: ${age}`,
    ].join('\n'),
  );
</script>

<li class="item" data-row={row.key} data-testid="external-row" data-item-id={item.id} data-status={item.status}>
  <button type="button" class="main" data-nav={row.key} tabindex={nav.stop === row.key ? 0 : -1} title={tip} onclick={() => onopen(row)}>
    <span class="mark"><ItemMark status={item.status} /></span>
    <span class="lines">
      <span class="ui-truncate title" dir="auto">{displayText(item.title)}</span>
      <span class="second">
        {#if marked}<span class="ui-truncate source">{displayText(row.label)}</span>{/if}
        <span class="ui-truncate detail" dir="auto">{displayText(item.detail ?? place ?? statusWords(item.status))}</span>
        {#if sessionStatus}<span class="session" data-testid="external-session-status">session {sessionStatus}</span>{/if}
        <span class="age">{age}</span>
      </span>
    </span>
  </button>
  {#if actions.length}
    <ExplorerActions stop={nav.stop === row.key} {actions} />
  {/if}
</li>

<style>
  .item {
    position: relative;
    margin: 0 var(--row-inset);
  }
  .main {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    width: 100%;
    min-height: var(--row-live-h);
    padding: var(--sp-1) var(--row-pad);
    border: 0;
    border-radius: var(--radius-row);
    background: transparent;
    text-align: left;
    cursor: pointer;
  }
  .item:hover .main {
    background: var(--row-hover);
  }
  .mark {
    flex: none;
    align-self: flex-start;
    display: inline-flex;
    align-items: center;
    height: var(--lh-row);
  }
  .lines {
    flex: 1;
    min-width: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
  }
  .title {
    line-height: var(--lh-row);
    font-size: var(--fs-row);
    color: var(--fg);
  }
  .second {
    display: flex;
    gap: var(--sp-2);
    min-width: 0;
    line-height: var(--lh-row-sm);
    font-size: var(--fs-row-sm);
    color: var(--fg-muted);
  }
  .source {
    flex: none;
    max-width: 40%;
    color: var(--fg-subtle);
  }
  .detail {
    flex: 1;
  }
  .session,
  .age {
    flex: none;
  }
</style>
