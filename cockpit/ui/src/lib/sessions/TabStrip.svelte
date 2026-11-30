<script lang="ts">
  // The tabs of one group. Closing a tab never ends a running session.
  import Columns2 from '@lucide/svelte/icons/columns-2';
  import Square from '@lucide/svelte/icons/square';
  import SquareTerminal from '@lucide/svelte/icons/square-terminal';
  import X from '@lucide/svelte/icons/x';
  import ContextMenu, { type MenuItem } from './ContextMenu.svelte';
  import { displayText } from './format';
  import { byPointer } from './guard';
  import { STATUS_WORDS } from './status';
  import type { SessionsStore, TabGroupView, TabView } from './store.svelte';
  import { VIEW_SHORTCUTS_HINT } from './terminal';

  interface Props {
    store: SessionsStore;
    group: TabGroupView;
    /** Ask to end a running terminal; the view confirms first. */
    onend: (tab: TabView) => void;
    onresume: (sessionId: string) => void;
  }
  let { store, group, onend, onresume }: Props = $props();

  const many = $derived(store.layout.groups.length > 1);
  const waits = (tab: TabView) => tab.kind === 'session' && store.standing(tab.sessionId).section === 'waiting';

  let menu = $state.raw<{ x: number; y: number; tab: TabView } | null>(null);

  function tooltip(tab: TabView): string {
    if (tab.kind === 'terminal') return `${tab.title}\n${displayText(tab.pty.cwd)}`;
    const status = store.statusOf(tab.sessionId);
    const words = STATUS_WORDS[status.status];
    return `${tab.title}\n${status.reason ? `${words}: ${status.reason}` : words}`;
  }

  function menuItems(tab: TabView): MenuItem[] {
    const items: MenuItem[] = [{ label: 'Close tab', onselect: () => store.closeTab(tab.key) }];
    if (store.previewTab === tab.key) items.push({ label: 'Keep open', onselect: () => store.keepTab(tab.key) });
    items.push({ label: 'Open to the side', disabled: group.tabs.length < 2, onselect: () => store.openToSide(tab.key) });
    if (tab.kind === 'session' && !tab.pty?.alive && tab.summary && store.resumeProfile(tab.summary)) {
      items.push({ label: 'Resume', onselect: () => onresume(tab.sessionId) });
    }
    items.push({
      label: tab.kind === 'session' ? 'End session…' : 'End terminal…',
      danger: true,
      disabled: !tab.pty?.alive,
      onselect: () => onend(tab),
    });
    return items;
  }

  function oncontextmenu(event: MouseEvent, tab: TabView) {
    event.preventDefault();
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    // A keyboard-opened menu has no pointer position; hang it under the tab.
    const fromKeyboard = event.clientX === 0 && event.clientY === 0;
    menu = { x: fromKeyboard ? box.left : event.clientX, y: fromKeyboard ? box.bottom : event.clientY, tab };
  }

  function onkeydown(event: KeyboardEvent) {
    const { tabs } = group;
    const at = tabs.findIndex((t) => t.key === group.selected?.key);
    let next: TabView | undefined;
    if (event.key === 'ArrowRight') next = tabs[(at + 1) % tabs.length];
    else if (event.key === 'ArrowLeft') next = tabs[(at - 1 + tabs.length) % tabs.length];
    else if (event.key === 'Home') next = tabs[0];
    else if (event.key === 'End') next = tabs[tabs.length - 1];
    else return;
    if (!next) return;
    event.preventDefault();
    store.selectTab(next.key);
    const strip = event.currentTarget as HTMLElement;
    queueMicrotask(() => strip.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus());
  }
</script>

<div class="strip">
  <div
    class="ui-tabs"
    role="tablist"
    aria-label={many ? `Open sessions, group ${group.index + 1}` : 'Open sessions'}
    tabindex="-1"
    {onkeydown}
  >
    {#each group.tabs as tab (tab.key)}
      {@const selected = tab.key === group.selected?.key}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="ui-tab"
        class:active={selected}
        class:focused={group.focused}
        class:preview={store.previewTab === tab.key}
        data-preview={store.previewTab === tab.key}
        data-testid="tab"
        data-tab-key={tab.key}
        onmousedown={(e) => e.button === 1 && e.preventDefault()}
        onauxclick={(e) => e.button === 1 && store.closeTab(tab.key, { pointer: true })}
        ondblclick={() => store.keepTab(tab.key)}
        oncontextmenu={(e) => oncontextmenu(e, tab)}
      >
        <button
          type="button"
          role="tab"
          class="tab-main"
          aria-selected={selected}
          tabindex={selected ? 0 : -1}
          title={`${tooltip(tab)}\n\n${VIEW_SHORTCUTS_HINT}`}
          aria-keyshortcuts="Control+Shift+L Control+Shift+PageDown Control+Shift+PageUp"
          onclick={(e) => store.selectTab(tab.key, { pointer: byPointer(e) })}
        >
          {#if tab.kind === 'terminal'}
            <SquareTerminal size={13} aria-hidden="true" />
          {:else}
            <span class="ui-dot" data-tone={store.statusOf(tab.sessionId).status}></span>
          {/if}
          <span class="ui-truncate">{tab.title}</span>
          {#if waits(tab) && !selected}
            <span class="ui-wait-dot" title="Waiting on you" data-testid="tab-waiting"></span>
            <span class="ui-sr">, waiting on you</span>
          {/if}
          {#if tab.pty && !tab.pty.alive}
            <span class="ui-badge ui-num" data-tone={tab.pty.exitCode ? 'error' : undefined} data-testid="tab-exit">
              {tab.pty.exitCode === null ? 'ended' : `exit ${tab.pty.exitCode}`}
            </span>
          {/if}
        </button>
        <button
          type="button"
          class="ui-icon-btn close"
          aria-label={`Close ${tab.title}`}
          title={tab.pty?.alive ? 'Close tab (the session keeps running)' : 'Close tab'}
          tabindex={selected ? 0 : -1}
          onclick={(e) => store.closeTab(tab.key, { pointer: byPointer(e) })}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
    {/each}
  </div>
  <div class="strip-actions">
    {#if many}
      <button
        type="button"
        class="ui-icon-btn"
        aria-label="Join this group into its neighbour"
        title="Join this group into its neighbour"
        onclick={() => store.join(group.index)}
      >
        <Square size={15} aria-hidden="true" />
      </button>
    {/if}
    {#if store.layout.groups.length < store.maxGroups}
      <button
        type="button"
        class="ui-icon-btn"
        aria-label="Split, show another terminal"
        title={`Split, show another terminal (${store.prefs.chord('split')})`}
        disabled={!group.focused || store.selectedTab === null || store.splitCandidate === null}
        onclick={() => store.split()}
      >
        <Columns2 size={15} aria-hidden="true" />
      </button>
    {/if}
  </div>
</div>

{#if menu}
  <ContextMenu
    x={menu.x}
    y={menu.y}
    label={`Actions for ${menu.tab.title}`}
    items={menuItems(menu.tab)}
    onclose={() => (menu = null)}
  />
{/if}

<style>
  .strip {
    flex: none;
    display: flex;
    min-width: 0;
    background: var(--surface-2);
  }
  .ui-tabs {
    flex: 1;
    min-width: 0;
  }
  .ui-tab {
    flex: 0 1 auto;
    min-width: 96px;
    padding-right: var(--sp-1);
    gap: var(--sp-1);
  }
  .tab-main {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    align-self: stretch;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    cursor: pointer;
  }
  .close {
    flex: none;
  }
  .strip-actions {
    flex: none;
    display: flex;
    align-items: center;
    height: var(--tab-h);
    padding: 0 var(--sp-2);
    border-bottom: 1px solid var(--border);
  }
</style>
