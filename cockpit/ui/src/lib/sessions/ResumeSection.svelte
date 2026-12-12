<script lang="ts">
  // Under what is running in the explorer: handoff briefs that agents left with work still to do. Choosing one shows
  // its text; its Pick up button starts a session that carries on from it. Order and words are
  // `resumeSection` in explorer.ts. Not shown at all when there are none.
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import FileText from '@lucide/svelte/icons/file-text';
  import Play from '@lucide/svelte/icons/play';
  import { HANDOFFS_KEY, HANDOFFS_SECTION, type ResumeRow, type ResumeSection } from './explorer';
  import type { ExplorerNav } from './explorer-nav.svelte';
  import ExplorerActions from './ExplorerActions.svelte';
  import { displayText } from './format';
  import { isHandoffSort } from './handoffs';
  import type { SessionsStore } from './store.svelte';
  import type { Handoff } from './types';

  interface Props {
    store: SessionsStore;
    nav: ExplorerNav;
    section: ResumeSection;
    /** Show a brief's text. */
    onopen: (h: Handoff) => void;
    /** Start a session that carries on from it. */
    onpickup: (h: Handoff) => void;
  }
  let { store, nav, section, onopen, onpickup }: Props = $props();

  function tooltip(row: ResumeRow): string {
    const h = row.handoff;
    return [
      displayText(row.goal),
      ...(row.priority ? [`Priority: ${row.priority}`] : []),
      row.active ? row.claim : 'Nobody has picked this up yet',
      `Folder: ${displayText(h.folder)}`,
      ...(h.branch ? [`Branch: ${displayText(h.branch)}`] : []),
      `Brief: ${displayText(h.file)}`,
      `Written: ${row.age}`,
    ].join('\n');
  }

  function onSortChange(event: Event) {
    const value = (event.currentTarget as HTMLSelectElement).value;
    if (isHandoffSort(value)) store.setHandoffSort(value);
  }
</script>

<section data-testid="section" data-section="handoffs" aria-label={section.label}>
  <div class="head-bar">
    <h2 data-row={HANDOFFS_KEY}>
      <button
        type="button"
        class="head"
        data-nav={HANDOFFS_KEY}
        tabindex={nav.stop === HANDOFFS_KEY ? 0 : -1}
        aria-expanded={section.open}
        onclick={() => store.toggleSection(HANDOFFS_SECTION)}
      >
        <ChevronRight class="chev" size={14} aria-hidden="true" />
        <span class="ui-truncate label">{section.label}</span>
        <span class="ui-num count">{section.count}</span>
      </button>
    </h2>
    <select
      class="sort"
      data-testid="handoff-sort"
      aria-label="Sort ready to resume"
      title="Sort Ready to resume"
      value={section.sort}
      onchange={onSortChange}
    >
      <option value="priority">Priority</option>
      <option value="project">Project</option>
      <option value="recent">Recent</option>
    </select>
  </div>
  {#if section.open}
    <ul>
      {#each section.rows as row (row.key)}
        <li
          class="brief"
          class:active={row.active}
          data-row={row.key}
          data-testid="handoff-row"
          data-handoff-id={row.handoff.id}
          data-status={row.handoff.status}
          data-claimant={row.claimant ?? undefined}
        >
          <button
            type="button"
            class="main"
            data-nav={row.key}
            tabindex={nav.stop === row.key ? 0 : -1}
            title={tooltip(row)}
            onclick={() => onopen(row.handoff)}
          >
            <span class="mark"><FileText size={14} aria-hidden="true" /></span>
            <span class="lines">
              <span class="ui-truncate title" dir="auto">{displayText(row.goal)}</span>
              <span class="second">
                {#if row.priority}<span class="tag priority" data-testid="handoff-priority-tag" data-priority={row.priority}>{row.priority}</span>{/if}
                <span class="ui-truncate place" dir="auto">{row.project}</span>
                {#if row.isSpinoff}<span class="tag" data-testid="handoff-spinoff-tag">Spinoff</span>{/if}
                {#if row.queue === 'overnight'}<span class="tag overnight" data-testid="handoff-overnight-tag">Overnight</span>{/if}
                <span class="age">{row.age}</span>
              </span>
              {#if row.active}
                <span class="ui-truncate claim" data-testid="handoff-claim" data-claimant={row.claimant}>{row.claim}</span>
              {/if}
            </span>
          </button>
          <ExplorerActions
            stop={nav.stop === row.key}
            actions={[
              {
                label: `${row.pickLabel}: ${row.goal}`,
                title: row.active ? 'Pick up anyway: start a new session on this brief' : 'Pick up: start a new session on this brief',
                icon: Play,
                onclick: () => onpickup(row.handoff),
              },
            ]}
          />
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .head-bar {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: var(--sp-1);
    padding-right: calc(var(--row-inset) + var(--row-pad));
    background: var(--surface-1);
  }
  h2 {
    flex: 1;
    min-width: 0;
    margin: 0;
    font-size: var(--fs-sm);
    font-weight: 400;
  }
  .head {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    width: 100%;
    height: var(--section-h);
    padding: 0 0 0 calc(var(--row-inset) + var(--row-pad));
    border: 0;
    background: transparent;
    text-align: left;
    font-weight: inherit;
    color: var(--fg-subtle);
    cursor: pointer;
  }
  .sort {
    flex: none;
    height: 20px;
    padding: 0 4px;
    border: 1px solid transparent;
    border-radius: var(--radius-xs, 3px);
    background: transparent;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
    cursor: pointer;
  }
  .sort:hover,
  .sort:focus-visible {
    border-color: var(--border);
    background: var(--surface-2);
    color: var(--fg);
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
  .brief {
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
  .brief:hover .main {
    background: var(--row-hover);
  }
  .mark {
    flex: none;
    align-self: flex-start;
    display: inline-flex;
    align-items: center;
    height: var(--lh-row);
    color: var(--accent);
  }
  .active .mark {
    color: var(--fg-subtle);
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
  .active .title {
    color: var(--fg-muted);
  }
  .second {
    display: flex;
    gap: var(--sp-2);
    min-width: 0;
    line-height: var(--lh-row-sm);
    font-size: var(--fs-row-sm);
    color: var(--fg-muted);
  }
  .age {
    flex: none;
  }
  .tag {
    flex: none;
    padding: 0 4px;
    border: 1px solid var(--border);
    border-radius: var(--radius-xs, 3px);
    font-size: 10px;
    line-height: 1.4;
    color: var(--fg-muted);
  }
  .tag.overnight {
    border-color: var(--accent);
    color: var(--accent);
  }
  .tag.priority {
    font-weight: 600;
  }
  .tag.priority[data-priority='P0'] {
    border-color: var(--st-error, var(--accent));
    color: var(--st-error, var(--accent));
  }
  .tag.priority[data-priority='P1'] {
    border-color: var(--accent);
    color: var(--accent);
  }
  .tag.priority[data-priority='P2'] {
    border-color: var(--border-strong, var(--border));
    color: var(--fg);
  }
  .claim {
    line-height: var(--lh-row-sm);
    font-size: var(--fs-row-sm);
    color: var(--fg-subtle);
  }
</style>
