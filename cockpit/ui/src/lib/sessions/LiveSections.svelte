<script lang="ts">
  // The top of the explorer: what is running, under Waiting on you, Running and Idle. Order and
  // membership are `store.sections`; a session listed here is not listed under its folder as well.
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import type { SectionId } from './attention';
  import { displayText, relativeTime, terminalTitle } from './format';
  import { byPointer } from './guard';
  import SessionRow from './SessionRow.svelte';
  import StateGlyph from './StateGlyph.svelte';
  import { sessionTab, terminalTab, type SessionsStore, type TabView } from './store.svelte';

  interface Props {
    store: SessionsStore;
    onend: (tab: TabView) => void;
    onresume: (sessionId: string) => void;
  }
  let { store }: Props = $props();

  const summaries = $derived(new Map([...store.sessions, ...store.provisional].map((s) => [s.id, s])));
  const sections = $derived.by(() => {
    const ids = (id: SectionId) => store.sections[id].map((s) => s.id).filter((x) => store.matchesFilter(x));
    return [
      { id: 'waiting' as const, label: 'Waiting on you', sessions: ids('waiting'), terminals: [] },
      { id: 'running' as const, label: 'Running', sessions: ids('running'), terminals: [] },
      { id: 'idle' as const, label: 'Idle', sessions: ids('idle'), terminals: store.filter.trim() ? [] : store.sections.terminals },
    ].filter((s) => s.sessions.length + s.terminals.length > 0);
  });
</script>

{#each sections as section (section.id)}
  {@const open = !store.collapsedSections.has(section.id)}
  <section data-testid="section" data-section={section.id} aria-label={section.label}>
    <button type="button" class="ui-row head" data-nav aria-expanded={open} onclick={() => store.toggleSection(section.id)}>
      {#if open}<ChevronDown size={14} aria-hidden="true" />{:else}<ChevronRight size={14} aria-hidden="true" />{/if}
      <span>{section.label}</span>
      <span class="ui-num ui-muted">{section.sessions.length + section.terminals.length}</span>
    </button>
    {#if open}
      <ul>
        {#each section.sessions as id (id)}
          {@const summary = summaries.get(id)}
          {#if summary}
            <SessionRow
              {store}
              {summary}
              selected={store.inFront === sessionTab(id)}
              onopen={(e) => store.openSession(id, { preview: true, pointer: byPointer(e) })}
              onkeep={() => store.keepTab(sessionTab(id))}
            />
          {/if}
        {/each}
        {#each section.terminals as pty (pty.ptyId)}
          {@const key = terminalTab(pty.ptyId)}
          <li data-testid="terminal-row">
            <button
              type="button"
              class="ui-row terminal"
              class:selected={store.inFront === key}
              data-nav
              aria-current={store.inFront === key ? 'true' : undefined}
              title={`${terminalTitle(pty)}\n${pty.alive ? 'Running in this window' : 'Ended'}\nFolder: ${displayText(pty.cwd)}\nStarted: ${relativeTime(pty.startedAtMs, store.now)}`}
              onclick={(e) => store.openTerminal(pty.ptyId, { pointer: byPointer(e) })}
            >
              <StateGlyph glyph="terminal" />
              <span class="ui-truncate">{terminalTitle(pty)}</span>
              {#if !pty.alive}<span class="ui-subtle">ended</span>{/if}
            </button>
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
  .head {
    padding-left: var(--sp-1);
    gap: var(--sp-1);
    font-weight: 600;
  }
  .terminal {
    padding-left: var(--sp-5);
  }
</style>
