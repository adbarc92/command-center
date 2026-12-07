<script lang="ts">
  // The top of the explorer: what is running, under Waiting on you, Running and Idle. Order and
  // membership are `store.sections`; a session listed here is not listed under its folder as well.
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Ellipsis from '@lucide/svelte/icons/ellipsis';
  import Snowflake from '@lucide/svelte/icons/snowflake';
  import { COLD_KEY, COLD_OPEN, sectionKey, type LiveSection } from './explorer';
  import type { ExplorerNav } from './explorer-nav.svelte';
  import ExplorerActions from './ExplorerActions.svelte';
  import ExplorerLiveRow from './ExplorerLiveRow.svelte';
  import type { Snippet } from 'svelte';
  import { displayText, relativeTime, terminalTitle } from './format';
  import { byPointer } from './guard';
  import StateGlyph from './StateGlyph.svelte';
  import { terminalTab, type SessionsStore } from './store.svelte';
  import type { PtyInfo } from './types';

  interface Props {
    store: SessionsStore;
    nav: ExplorerNav;
    sections: LiveSection[];
    /** Open a row's menu under one of its buttons. */
    onmenu: (key: string, under: HTMLElement) => void;
    /** More rows under Waiting on you: the external sources' items (O5). */
    waitingExtra?: Snippet;
  }
  let { store, nav, sections, onmenu, waitingExtra }: Props = $props();

  function openTerminal(event: MouseEvent, pty: PtyInfo) {
    const pointer = byPointer(event);
    if (event.altKey) store.openToSide(terminalTab(pty.ptyId), { pointer });
    else store.openTerminal(pty.ptyId, { pointer });
  }
</script>

{#snippet fold(key: string, open: boolean, onclick: () => void, label: string, count: number)}
  <button type="button" class="head" data-nav={key} tabindex={nav.stop === key ? 0 : -1} aria-expanded={open} {onclick}>
    <ChevronRight class="chev" size={14} aria-hidden="true" />
    <span class="ui-truncate label">{label}</span>
    {#if key === COLD_KEY}<span class="ice"><Snowflake size={12} aria-hidden="true" /></span>{/if}
    <span class="ui-num count">{count}</span>
  </button>
{/snippet}

{#snippet rows(list: LiveSection['sessions'])}
  {#each list as standing (standing.id)}
    <ExplorerLiveRow {store} {nav} {standing} {onmenu} />
  {/each}
{/snippet}

{#each sections as section (section.id)}
  <section data-testid="section" data-section={section.id} aria-label={section.label}>
    <h2 data-row={sectionKey(section.id)}>
      {@render fold(sectionKey(section.id), section.open, () => store.toggleSection(section.id), section.label, section.count)}
    </h2>
    {#if section.open}
      <ul>
        {@render rows(section.sessions)}
        {#if section.id === 'waiting'}{@render waitingExtra?.()}{/if}
        {#if section.cold}
          <li class="cold" data-row={COLD_KEY} data-testid="cold-fold">
            {@render fold(COLD_KEY, section.cold.open, () => store.toggleSection(COLD_OPEN), 'Your turn, gone cold', section.cold.count)}
          </li>
          {@render rows(section.cold.shown)}
        {/if}
        {#each section.terminals as pty (pty.ptyId)}
          {@const key = terminalTab(pty.ptyId)}
          {@const selected = store.inFront === key}
          {@const title = terminalTitle(pty)}
          <li class="terminal" class:selected data-row={key} data-testid="terminal-row">
            <button
              type="button"
              class="main"
              data-nav={key}
              tabindex={nav.stop === key ? 0 : -1}
              aria-current={selected ? 'true' : undefined}
              title={`${title}\n${pty.alive ? 'Running in this window' : 'Ended'}\nFolder: ${displayText(pty.cwd)}\nStarted: ${relativeTime(pty.startedAtMs, store.now)}`}
              onclick={(e) => openTerminal(e, pty)}
            >
              <span class="mark"><StateGlyph glyph="terminal" /></span>
              <span class="lines">
                <span class="ui-truncate title">{title}</span>
                <span class="second">
                  <span class="ui-truncate">{store.nameOfFolder(pty.cwd)}</span>
                  {#if !pty.alive}<span class="end">ended</span>{/if}
                </span>
              </span>
            </button>
            <ExplorerActions
              stop={nav.stop === key}
              actions={[
                {
                  label: `More actions for ${title}`,
                  title: 'More actions (Shift+F10)',
                  icon: Ellipsis,
                  onclick: (e) => onmenu(key, e.currentTarget as HTMLElement),
                  menu: true,
                },
              ]}
            />
          </li>
        {/each}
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
  .cold .head {
    height: var(--row-tree-h);
    font-size: var(--fs-sm);
  }
  .cold .label {
    flex: 0 1 auto;
  }
  .ice {
    display: inline-flex;
    color: var(--cold);
  }
  .terminal {
    position: relative;
    margin: 0 var(--row-inset);
  }
  .main {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    width: 100%;
    height: var(--row-live-h);
    padding: 0 var(--row-pad);
    border: 0;
    border-radius: var(--radius-row);
    background: transparent;
    text-align: left;
    cursor: pointer;
  }
  .terminal:hover .main {
    background: var(--row-hover);
  }
  .selected .main,
  .selected:hover .main {
    background: var(--row-selected);
  }
  .mark {
    flex: none;
    align-self: flex-start;
    display: inline-flex;
    align-items: center;
    height: var(--lh-row);
    margin-top: calc((var(--row-live-h) - var(--lh-row) - var(--lh-row-sm)) / 2);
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
    color: var(--fg-muted);
  }
  .selected .title {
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
  .end {
    flex: none;
  }
</style>
