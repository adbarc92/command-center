<script lang="ts">
  // The agents that the session's own agent started, and what they reported. Beside the
  // conversation where there is room; under it, behind a button, where there is not.
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import { displayText } from './display';
  import MarkdownBlock from './MarkdownBlock.svelte';
  import { agentState, reportPreview, type TalkView } from './talk';
  import type { SessionAgent } from './types';

  interface Props {
    /** Of the current turn, newest first, each followed by its own; and any other that still works. */
    current: readonly SessionAgent[];
    earlier: readonly SessionAgent[];
    session: { running: boolean; sinceMs: number | null; nowMs: number };
    view: TalkView;
  }
  let { current, earlier, session, view }: Props = $props();

  const open = $derived(view.open('agents'));
  const earlierOpen = $derived(view.open('agents-earlier'));
  const { whenNear } = $derived(view);
  // Beside the conversation it scrolls by itself, and moves nothing there.
  const keepPlace = (_el: Element, change: () => void) => change();

  const all = $derived(current.length + earlier.length);
  const going = $derived(current.map((agent) => agentState(agent, session)).filter((state) => state.going));
  const silent = $derived(going.filter((state) => state.silent).length);
  const working = $derived(going.length - silent);

  /** With keys, as ids may be there more than once. */
  function rows(list: readonly SessionAgent[]): { key: string; agent: SessionAgent; nested: boolean }[] {
    const seen = new Map<string, number>();
    const ids = new Set(list.map(({ id }) => id));
    return list.map((agent) => {
      const count = seen.get(agent.id) ?? 0;
      seen.set(agent.id, count + 1);
      const nested = agent.parentId !== agent.id && typeof agent.parentId === 'string' && ids.has(agent.parentId);
      return { key: `${count}:${agent.id}`, agent, nested };
    });
  }
  const string = (value: unknown) => (typeof value === 'string' ? value : '');
  const nameOf = (agent: SessionAgent) =>
    displayText((string(agent.description) || string(agent.type)).replace(/\s+/g, ' ').trim()) || 'Agent';
</script>

{#snippet list(agents: readonly SessionAgent[])}
  <ul>
    {#each rows(agents) as { key, agent, nested } (key)}
      {@const state = agentState(agent, session)}
      {@const report = string(agent.report)}
      {@const fold = `a:${agent.id}`}
      {@const expanded = report !== '' && view.open(fold)}
      {#snippet top()}
        <span class="name">{nameOf(agent)}</span>
        {#if state.words}<span class="state" class:working={state.going && !state.silent}>{state.words}</span>{/if}
        {#if report && !expanded}<span class="say">{displayText(reportPreview(report))}</span>{/if}
      {/snippet}
      <li class="agent" class:nested data-testid="agent" data-nested={nested} data-agent-id={agent.id}>
        {#if report}
          <button type="button" class="top" aria-expanded={expanded} onclick={() => view.toggle(fold)}>{@render top()}</button>
        {:else}
          <div class="top" tabindex="-1">{@render top()}</div>
        {/if}
        {#if expanded}
          <div class="report md" data-testid="report"><MarkdownBlock text={report} {whenNear} {keepPlace} /></div>
          {#if agent.reportCut === true}<p class="cut">The report is longer than what is shown here.</p>{/if}
          {#if string(agent.type) && string(agent.description)}<p class="cut">{displayText(string(agent.type))}</p>{/if}
        {/if}
      </li>
    {/each}
  </ul>
{/snippet}

<aside class="agents" aria-label="Agents" data-testid="agents" data-open={open}>
  <!-- One of the two, by the room there is. -->
  <h3 class="beside">Agents</h3>
  <button type="button" class="line under" aria-expanded={open} onclick={() => view.toggle('agents')}>
    <span class="chevron" class:open><ChevronRight size={14} aria-hidden="true" /></span>
    Agents <span class="count ui-num">{all}</span>
    {#if working > 0}<span class="count">{working} working</span>{/if}
    {#if silent > 0}<span class="count">{silent} silent</span>{/if}
  </button>
  <div class="lists">
    {#if current.length > 0}{@render list(current)}{/if}
    {#if earlier.length > 0}
      <button type="button" class="line" aria-expanded={earlierOpen} onclick={() => view.toggle('agents-earlier')}>
        <span class="chevron" class:open={earlierOpen}><ChevronRight size={14} aria-hidden="true" /></span>
        Earlier turns <span class="count ui-num">{earlier.length}</span>
      </button>
      {#if earlierOpen}{@render list(earlier)}{/if}
    {/if}
  </div>
</aside>

<style>
  .agents {
    min-width: 0;
  }
  .beside {
    display: none;
    margin: 0 0 var(--sp-3);
    font-size: var(--fs-md);
    font-weight: 500;
  }
  .lists {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--sp-3);
  }
  .agents[data-open='true'] .lists {
    margin-top: var(--sp-2);
  }
  .agents[data-open='false'] .lists {
    display: none;
  }
  .line {
    display: inline-flex;
    justify-self: start;
    align-items: center;
    gap: 6px;
    margin-left: -6px;
    padding: 3px 10px 3px 6px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    font-size: var(--fs-row);
    color: var(--fg-muted);
    cursor: pointer;
  }
  .line:hover {
    background: var(--surface-3);
    color: var(--fg);
  }
  .under {
    font-weight: 500;
    color: var(--fg);
  }
  .count {
    font-weight: 400;
    color: var(--fg-subtle);
  }
  .chevron {
    flex: none;
    display: inline-flex;
    transition: transform 0.12s;
  }
  .chevron.open {
    transform: rotate(90deg);
  }
  ul {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--sp-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .agent {
    border: 1px solid var(--agent-border);
    border-radius: var(--agent-radius);
    background: var(--agent-bg);
    font-size: var(--fs-agent);
    line-height: var(--lh-agent);
    overflow-wrap: anywhere;
  }
  .nested {
    margin-left: var(--sp-4);
  }
  .top {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: baseline;
    gap: 2px 10px;
    width: 100%;
    padding: var(--agent-pad);
    border: 0;
    border-radius: inherit;
    background: none;
    font-size: inherit;
    line-height: inherit;
    text-align: left;
    color: var(--fg);
  }
  button.top {
    cursor: pointer;
  }
  button.top:hover {
    background: var(--surface-2);
  }
  .name {
    font-weight: 500;
  }
  .state {
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  .state.working {
    color: var(--st-working);
  }
  .say {
    grid-column: 1 / -1;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 4;
    line-clamp: 4;
    overflow: hidden;
    color: var(--fg-muted);
  }
  .report,
  .cut {
    margin: 0;
    padding: var(--agent-pad);
    padding-top: 0;
    color: var(--fg-muted);
  }
  .cut {
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  @container talk (min-width: 1000px) {
    .beside {
      display: block;
    }
    .under {
      display: none;
    }
    .agents[data-open] .lists {
      display: grid;
      margin-top: 0;
    }
  }
</style>
