<script lang="ts">
  // Go to a session, a terminal, a folder or a command. It never offers the place you are in, and
  // with nothing typed it preselects the most urgent session that waits.
  import Folder from '@lucide/svelte/icons/folder';
  import FolderPlus from '@lucide/svelte/icons/folder-plus';
  import Search from '@lucide/svelte/icons/search';
  import { onMount, tick, untrack } from 'svelte';
  import { workbench } from '../shell/workbench.svelte';
  import { displayText } from './format';
  import { byPointer } from './guard';
  import { putInFront } from './in-front';
  import { commandFor, controlCode } from './keys';
  import type { SessionsStore } from './store.svelte';
  import { buildSwitcher, type SwitcherItem } from './switcher';
  import { goTo, intoView, onBeside } from './switcher-go';
  import SwitcherPlace from './SwitcherPlace.svelte';

  interface Props {
    store: SessionsStore;
    /** What is typed when it opens; '>' lists commands. */
    query: string;
    /** It was opened from inside this terminal: a second press of its key goes there. */
    terminal: string | null;
    onclose: () => void;
  }
  let { store, query, terminal, onclose }: Props = $props();

  const PAGE = 8;
  const TEST_IDS = {
    place: 'switcher-item',
    command: 'switcher-item',
    folder: 'switcher-folder',
    folders: 'switcher-folder',
    history: 'switcher-history',
  } as const;

  // svelte-ignore state_referenced_locally
  let text = $state(query);
  let at = $state(0);
  let scrim: HTMLDivElement;
  let input: HTMLInputElement;

  const groups = $derived.by(() => {
    const typed = text;
    void store.ready; // there is more to list once it has been read
    return untrack(() => {
      const inSessions = workbench.view === 'sessions';
      return buildSwitcher(typed, store, {
        current: inSessions ? store.inFront : null,
        inSessions,
        can: (id) => workbench.can(id),
      });
    });
  });
  const items = $derived(groups.flatMap((g) => g.items));
  const item = $derived<SwitcherItem | undefined>(items[at]);
  /** Where each group starts among the items. */
  const starts = $derived(groups.map((_, n) => groups.slice(0, n).reduce((sum, g) => sum + g.items.length, 0)));

  const alt = $derived(store.prefs.platform === 'mac' ? 'Option' : 'Alt');
  const toSide = $derived(store.maxGroups > 1 || store.layout.groups.length > 1);
  const binding = $derived(store.prefs.binding('switcher'));
  /** What the switcher's key would have sent to a terminal; null when it stands for nothing there. */
  const sends = $derived(controlCode(binding.parsed));
  const enterDoes = $derived.by(() => {
    switch (item?.kind) {
      case undefined:
        return '';
      case 'command':
        return 'Enter to run';
      case 'history':
        return 'Enter to search';
      case 'place':
        return 'Enter to open';
      default:
        return 'Enter to choose a profile';
    }
  });

  // It opens over whatever is in front, also over Settings, and gives the keyboard back.
  onMount(() => {
    const previous = document.activeElement as HTMLElement | null;
    const back = putInFront(scrim);
    input.focus();
    input.setSelectionRange(text.length, text.length);
    return () => {
      back();
      previous?.focus?.();
    };
  });

  async function move(to: number) {
    at = Math.max(0, Math.min(to, items.length - 1));
    await tick();
    intoView(`switcher-${at}`);
  }

  async function choose(chosen: SwitcherItem | undefined, { pointer, side = false }: { pointer: boolean; side?: boolean }) {
    if (!chosen) return;
    const beside = side && toSide;
    onclose();
    await tick(); // the keyboard is back where it was
    switch (chosen.kind) {
      case 'place': {
        const { key } = chosen;
        if (!store.viewOf(key)) return; // gone meanwhile
        const id = key.slice(2);
        return goTo(store, { pointer }, () => {
          if (beside) store.openToSide(key, { pointer });
          else if (key.startsWith('s:')) store.openSession(id, { preview: true, pointer });
          else store.openTerminal(id, { pointer });
        });
      }
      case 'command':
        workbench.run(chosen.command, { pointer });
        return;
      case 'history':
        workbench.show('sessions', { pointer });
        store.openHistory({ query: chosen.query });
        return;
      default:
        workbench.show('sessions', { pointer });
        workbench.newSession = chosen.kind === 'folder' ? { folder: chosen.path } : {};
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.isComposing) return;
    const command = commandFor(store.prefs.keys, event, false);
    if (command === 'switcher') {
      // Held down, it is still the press that opened it.
      if (!event.repeat) {
        onclose();
        if (terminal !== null && sends !== null) store.write(terminal, sends);
      }
    } else if (command === 'commands') {
      text = '>';
      at = 0;
    } else if (event.key === 'Escape') onclose();
    else if (event.key === 'ArrowDown') void move(at + 1 < items.length ? at + 1 : 0);
    else if (event.key === 'ArrowUp') void move(at > 0 ? at - 1 : items.length - 1);
    else if (event.key === 'PageDown') void move(at + PAGE);
    else if (event.key === 'PageUp') void move(at - PAGE);
    else if (event.key === 'Enter') {
      if (!event.repeat) void choose(item, { pointer: false, side: event.altKey });
    } else if (event.key !== 'Tab') return; // Tab has nowhere else to go
    event.preventDefault();
    event.stopPropagation();
  }

  function oninput() {
    at = 0;
    document.getElementById('switcher-list')?.scrollTo?.(0, 0);
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="scrim" bind:this={scrim} onmousedown={(e) => onBeside(e, onclose)}>
  <div class="ui-pop sheet" role="dialog" aria-modal="true" aria-label="Go to" data-testid="switcher">
    <div class="field">
      <Search size={16} aria-hidden="true" />
      <input
        role="combobox"
        aria-expanded="true"
        aria-autocomplete="list"
        aria-controls="switcher-list"
        aria-activedescendant={item ? `switcher-${at}` : undefined}
        aria-label="Go to a session, folder or command"
        placeholder="Go to a session or folder. Type > for commands"
        spellcheck="false"
        autocomplete="off"
        bind:this={input}
        bind:value={text}
        {oninput}
        {onkeydown}
      />
    </div>
    <!-- A click does not take the keyboard from the field. -->
    <!-- svelte-ignore a11y_interactive_supports_focus -->
    <div id="switcher-list" class="list" role="listbox" aria-label="Results" onmousedown={(e) => e.preventDefault()}>
      {#each groups as group, g (group.label)}
        <div role="group" aria-labelledby="switcher-group-{g}">
          <div class="heading" id="switcher-group-{g}" role="presentation">{group.label}</div>
          {#each group.items as i, n (i.id)}
            {@const index = starts[g] + n}
            <!-- svelte-ignore a11y_click_events_have_key_events -->
            <div
              id="switcher-{index}"
              class="ui-row"
              role="option"
              tabindex="-1"
              aria-selected={index === at}
              data-testid={TEST_IDS[i.kind]}
              data-tab-key={i.kind === 'place' ? i.key : undefined}
              onclick={(e) => void choose(i, { pointer: byPointer(e), side: e.altKey })}
            >
              {#if i.kind === 'place'}
                <SwitcherPlace {store} tab={i.key} />
              {:else if i.kind === 'folder'}
                <span class="mark"><FolderPlus size={14} aria-hidden="true" /></span>
                <span class="ui-truncate name">New session in {i.name}</span>
                <span class="ui-truncate path mono">{displayText(i.path)}</span>
              {:else if i.kind === 'folders'}
                <span class="mark"><Folder size={14} aria-hidden="true" /></span>
                <span class="ui-truncate name">New session in another folder</span>
                <span class="ui-num">{i.count.toLocaleString()} folders</span>
              {:else if i.kind === 'history'}
                <span class="mark"><Search size={14} aria-hidden="true" /></span>
                <span class="ui-truncate name">Search all history for “{displayText(i.query)}”</span>
                <span class="ui-num">{i.count.toLocaleString()} {i.count === 1 ? 'session' : 'sessions'}</span>
              {:else}
                <span class="ui-truncate name">{i.label}</span>
                <kbd class="ui-kbd">{i.chord}</kbd>
              {/if}
            </div>
          {/each}
        </div>
      {/each}
    </div>
    {#if items.length === 0}
      <p class="none">{store.ready ? 'Nothing matches. Try fewer words.' : 'Reading sessions…'}</p>
    {/if}
    <div class="foot">
      {#if item}<span>{enterDoes}</span>{/if}
      {#if item?.kind === 'place' && toSide}<span>{alt}+Enter to open to the side</span>{/if}
      <span>Esc to close</span>
      {#if terminal !== null && sends !== null}<span>{binding.label} again sends it to the terminal</span>{/if}
    </div>
    <span class="ui-sr" role="status">{text.trim() ? `${items.length} ${items.length === 1 ? 'result' : 'results'}` : ''}</span>
  </div>
</div>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    z-index: var(--z-dialog);
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: var(--sp-2) var(--sp-3) var(--sp-5);
    background: var(--scrim);
  }
  .sheet {
    display: flex;
    flex-direction: column;
    width: min(720px, 100%);
    max-height: min(640px, 100%);
    overflow: hidden;
  }
  .field {
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    height: calc(var(--control-h) + var(--sp-3));
    padding: 0 var(--sp-4);
    border-bottom: 1px solid var(--border);
    color: var(--fg-muted);
  }
  /* The only place the keyboard can be: its line says so, and no ring is cut by the corners. */
  .field:focus-within {
    box-shadow: inset 0 -2px 0 var(--accent);
  }
  input {
    flex: 1;
    min-width: 0;
    height: 100%;
    padding: 0;
    border: 0;
    outline: none;
    background: transparent;
    font-size: var(--fs-count);
    color: var(--fg);
  }
  input::placeholder {
    color: var(--fg-subtle);
  }
  .list {
    min-height: 0;
    padding: 0 var(--sp-2) var(--sp-2);
    overflow: auto;
  }
  .list:empty {
    display: none;
  }
  .heading {
    padding: var(--sp-3) var(--sp-3) var(--sp-1);
    font-size: var(--fs-sm);
    font-weight: 600;
    color: var(--fg-subtle);
  }
  .ui-row {
    font-size: var(--fs-sm);
    scroll-margin: var(--sp-5) 0 var(--sp-1);
  }
  .name {
    flex: 1 1 auto;
    font-size: var(--fs-row);
    color: var(--fg);
  }
  .mark {
    flex: none;
    display: inline-flex;
    width: var(--glyph);
  }
  .path {
    flex: 0 2 auto;
    max-width: 44ch;
    color: var(--fg-subtle);
  }
  .none {
    margin: 0;
    padding: var(--sp-3);
    color: var(--fg-muted);
  }
  .foot {
    flex: none;
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-1) var(--sp-4);
    padding: var(--sp-2) var(--sp-4);
    border-top: 1px solid var(--border);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
</style>
