<script lang="ts">
  // A section per external source in the explorer, under Ready to resume and above the folders:
  // titled with the operator's label for it, its items grouped by folder, newest first, and `done`
  // items older than a day folded under Older. Order and membership are `sourceSections` in logic.ts.
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import type { ExplorerNav } from '../sessions/explorer-nav.svelte';
  import { displayText, relativeTime } from '../sessions/format';
  import ExternalItemRow from './ExternalItemRow.svelte';
  import { olderId, olderKey, sourceHeadKey, sourceSectionId, type ItemRow, type SourceSection } from './logic';
  import { PROBLEM_WORDS } from './types';

  interface Props {
    sections: SourceSection[];
    nav: ExplorerNav;
    nowMs: number;
    toggle: (id: string) => void;
    /** A folder's name, as the sidebar says it. */
    nameOf: (folder: string) => string;
    sessionStatus: (row: ItemRow) => string | null;
    onopen: (row: ItemRow) => void;
    onsession: (row: ItemRow) => void;
    onlink: (row: ItemRow) => void;
  }
  let { sections, nav, nowMs, toggle, nameOf, sessionStatus, onopen, onsession, onlink }: Props = $props();
</script>

{#snippet rows(list: ItemRow[])}
  {#each list as row (row.key)}
    <ExternalItemRow {row} {nav} {nowMs} sessionStatus={sessionStatus(row)} {onopen} {onsession} {onlink} />
  {/each}
{/snippet}

{#each sections as section (section.key)}
  {@const head = sourceHeadKey(section.key)}
  <section data-testid="section" data-section="external" data-source-key={section.key} aria-label={displayText(section.label)}>
    <h2 data-row={head}>
      <button
        type="button"
        class="head"
        data-nav={head}
        tabindex={nav.stop === head ? 0 : -1}
        aria-expanded={section.open}
        title={`${displayText(section.label)}: an external source\nUpdated ${relativeTime(section.updatedMs, nowMs)}${section.problem ? `\n${PROBLEM_WORDS[section.problem]} Showing the last items read.` : ''}`}
        onclick={() => toggle(sourceSectionId(section.key))}
      >
        <ChevronRight class="chev" size={14} aria-hidden="true" />
        <span class="ui-truncate label">{displayText(section.label)}</span>
        <span class="updated">{relativeTime(section.updatedMs, nowMs)}</span>
        <span class="ui-num count">{section.count}</span>
      </button>
    </h2>
    {#if section.open}
      <ul>
        {#each section.groups as group (group.key)}
          {#if section.groups.length > 1 || group.folder}
            <li class="folder ui-truncate" title={group.folder ? displayText(group.folder) : undefined}>
              {group.folder ? nameOf(group.folder) : 'No folder'}
            </li>
          {/if}
          {@render rows(group.rows)}
        {/each}
        {#if section.older}
          {@const key = olderKey(section.key)}
          <li data-row={key}>
            <button type="button" class="head sub" data-nav={key} tabindex={nav.stop === key ? 0 : -1} aria-expanded={section.older.open} onclick={() => toggle(olderId(section.key))}>
              <ChevronRight class="chev" size={14} aria-hidden="true" />
              <span class="ui-truncate label">Older</span>
              <span class="ui-num count">{section.older.rows.length}</span>
            </button>
          </li>
          {#if section.older.open}{@render rows(section.older.rows)}{/if}
        {/if}
      </ul>
    {/if}
  </section>
{/each}

<style>
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  h2 {
    position: sticky;
    top: 0;
    z-index: 1;
    margin: 0;
    background: var(--surface-1);
    font-size: var(--fs-sm);
    font-weight: 400;
  }
  .head {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    width: 100%;
    height: var(--section-h);
    padding: 0 calc(var(--row-inset) + var(--row-pad));
    border: 0;
    background: transparent;
    text-align: left;
    font-size: var(--fs-sm);
    font-weight: inherit;
    color: var(--fg-subtle);
    cursor: pointer;
  }
  .head:hover {
    color: var(--fg);
  }
  .head :global(.chev) {
    flex: none;
  }
  .head[aria-expanded='true'] :global(.chev) {
    transform: rotate(90deg);
  }
  .label {
    flex: 1;
  }
  .updated {
    flex: none;
    font-size: var(--fs-row-sm);
  }
  .folder {
    padding: var(--sp-1) calc(var(--row-inset) + var(--row-pad)) 0;
    font-size: var(--fs-row-sm);
    color: var(--fg-subtle);
  }
</style>
