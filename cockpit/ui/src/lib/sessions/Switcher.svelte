<script lang="ts">
  // Go to a session, a folder or a command. It never offers the session you are in, and with
  // nothing typed it preselects the most urgent one that waits. A stub of what it will be.
  import { onMount } from 'svelte';
  import { workbench } from '../shell/workbench.svelte';
  import { relativeTime } from './format';
  import { COMMANDS } from './keys';
  import { sessionTab, type SessionsStore } from './store.svelte';

  interface Props {
    store: SessionsStore;
    /** What is typed when it opens; '>' lists commands. */
    query: string;
    /** It was opened from inside this terminal: a second press of its key goes there. */
    terminal: string | null;
    onclose: () => void;
  }
  let { store, query, terminal, onclose }: Props = $props();

  const LIMIT = 30;

  // svelte-ignore state_referenced_locally
  let text = $state(query);
  let at = $state(0);
  let input: HTMLInputElement;

  interface Item {
    id: string;
    label: string;
    detail: string;
    run: () => void;
  }
  const current = $derived(store.inFront);
  const items = $derived.by((): Item[] => {
    const typed = text.trim();
    if (typed.startsWith('>')) {
      const wanted = typed.slice(1).trim().toLowerCase();
      return COMMANDS.filter((c) => workbench.can(c.id) && c.label.toLowerCase().includes(wanted)).map((c) => ({
        id: `c:${c.id}`,
        label: c.label,
        detail: store.prefs.chord(c.id),
        run: () => workbench.run(c.id),
      }));
    }
    const go = (id: string, detail: string): Item => ({
      id: sessionTab(id),
      label: store.titleOf(id),
      detail,
      run: () => store.openSession(id, { preview: true }),
    });
    const waiting = store.sections.waiting.filter((s) => store.matchesFilter(s.id) || typed).map((s) => s.id);
    const found = store.search.findSessions(typed, LIMIT).sessions.map((s) => s.id);
    const ids = typed ? found : [...new Set([...waiting, ...store.recent.flatMap((t) => (t.kind === 'session' ? [t.sessionId] : [])), ...found])];
    return ids
      .filter((id) => sessionTab(id) !== current)
      .slice(0, LIMIT)
      .map((id) => go(id, relativeTime(store.byId.get(id)?.lastActivityMs ?? store.now, store.now)));
  });

  onMount(() => {
    const previous = document.activeElement as HTMLElement | null;
    input.focus();
    return () => previous?.focus?.();
  });

  function choose(item: Item | undefined) {
    if (!item) return;
    onclose();
    item.run();
  }

  function onkeydown(event: KeyboardEvent) {
    if (terminal !== null && store.prefs.binding('switcher').parsed && event.ctrlKey && event.key.toLowerCase() === 'k') {
      onclose();
      store.write(terminal, '\x0b');
    } else if (event.key === 'Escape') onclose();
    else if (event.key === 'ArrowDown') at = Math.min(at + 1, items.length - 1);
    else if (event.key === 'ArrowUp') at = Math.max(at - 1, 0);
    else if (event.key === 'Enter') choose(items[at]);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="scrim" onpointerdown={(e) => e.target === e.currentTarget && onclose()}>
  <div class="ui-pop sheet" role="dialog" aria-modal="true" aria-label="Go to" data-testid="switcher">
    <input
      class="ui-input"
      role="combobox"
      aria-expanded="true"
      aria-controls="switcher-list"
      aria-activedescendant={items[at] ? `switcher-${at}` : undefined}
      aria-label="Go to a session, folder or command"
      placeholder="Go to a session or folder. Type > for commands"
      spellcheck="false"
      autocomplete="off"
      bind:this={input}
      bind:value={text}
      oninput={() => (at = 0)}
      {onkeydown}
    />
    <div id="switcher-list" class="list" role="listbox" aria-label="Results">
      {#each items as item, n (item.id)}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <div
          id={`switcher-${n}`}
          class="ui-row"
          role="option"
          tabindex="-1"
          aria-selected={n === at}
          data-testid="switcher-item"
          onclick={() => choose(item)}
        >
          <span class="ui-truncate">{item.label}</span>
          <span class="ui-spacer"></span>
          <span class="ui-muted">{item.detail}</span>
        </div>
      {:else}
        <p class="ui-muted">Nothing matches. Try fewer words.</p>
      {/each}
    </div>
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
    padding: var(--sp-1) var(--sp-3);
    background: var(--scrim);
  }
  .sheet {
    display: flex;
    flex-direction: column;
    width: min(640px, 100%);
    max-height: calc(100% - var(--sp-5));
    padding: var(--sp-2);
    gap: var(--sp-2);
  }
  .list {
    overflow: auto;
  }
  p {
    margin: 0;
    padding: var(--sp-2);
  }
</style>
