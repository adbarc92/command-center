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
  import { displayText, relativeTime, terminalTitle } from './format';
  import { byPointer } from './guard';
  import StateGlyph from './StateGlyph.svelte';
  import { terminalTab, type SessionsStore } from './store.svelte';
  import type { PtyInfo } from './types';

  interface Props {
    store: SessionsStore;
    nav: ExplorerNav;
    sections: LiveSection[];
    /** A folder's name, as shown. */
    placeOf: (path: string) => string;
    /** Open a row's menu under one of its buttons. */
    onmenu: (key: string, under: HTMLElement) => void;
  }
  let { store, nav, sections, placeOf, onmenu }: Props = $props();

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
    <ExplorerLiveRow {store} {nav} {standing} place={placeOf(store.folderOf(standing.id))} {onmenu} />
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
                  <span class="ui-truncate">{placeOf(pty.cwd)}</span>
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
    font-size: var(--fs-md);
    font-weight: 600;
  }
  .head {
    display: flex;
    align-items: center;
    gap: var(--sp-1);
    width: 100%;
    height: var(--control-h);
    padding: 0 var(--sp-2) 0 var(--sp-1);
    border: 0;
    background: transparent;
    text-align: left;
    font-weight: inherit;
    color: var(--fg-muted);
    cursor: pointer;
  }
  .head:hover {
    color: var(--fg);
  }
  [data-section='waiting'] h2 .head {
    color: var(--st-waiting);
  }
  .head :global(.chev) {
    flex: none;
  }
  .head[aria-expanded='true'] :global(.chev) {
    transform: rotate(90deg);
  }
  .count {
    font-weight: 400;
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
  }
  .main {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-2);
    width: 100%;
    height: var(--row-live-h);
    padding: 2px var(--sp-2) 0;
    border: 0;
    background: transparent;
    text-align: left;
    cursor: pointer;
  }
  .terminal:hover .main {
    background: var(--surface-3);
  }
  .selected .main,
  .selected:hover .main {
    background: var(--surface-4);
  }
  .selected .main::before {
    content: '';
    position: absolute;
    inset: 0 auto 0 0;
    width: 3px;
    background: var(--fg);
  }
  .mark {
    flex: none;
    display: inline-flex;
    align-items: center;
    height: 18px;
  }
  .lines {
    flex: 1;
    min-width: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 1px;
  }
  .title {
    line-height: 18px;
    color: var(--fg);
  }
  .second {
    display: flex;
    gap: var(--sp-2);
    min-width: 0;
    line-height: 18px;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .selected .second {
    color: var(--fg);
  }
  .end {
    flex: none;
  }
</style>
