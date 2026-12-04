<script lang="ts" module>
  interface Model {
    value: string;
    resolvedModel?: string;
    displayName: string;
    description: string;
  }
  interface Context {
    totalTokens: number;
    maxTokens: number;
    categories: { name: string; tokens: number; kind?: string }[];
  }
  interface Server {
    name: string;
    status: string;
    error?: string;
  }
  interface Agent {
    name: string;
    description: string;
    model?: string;
  }
</script>

<script lang="ts">
  // The built-ins drawn here instead of in a terminal: /model, /context, /mcp and /agents. Each asks
  // the channel when it opens. Give it a new key to show another one.
  import { onMount } from 'svelte';
  import type { ChatChannel } from '../chat.svelte';
  import type { QueryMethod } from '../chat-types';
  import type { PanelName } from './slash';

  interface Props {
    panel: PanelName;
    channel: ChatChannel;
    onclose: () => void;
  }
  let { panel, channel, onclose }: Props = $props();

  const ASKS: Record<PanelName, QueryMethod> = {
    model: 'supportedModels',
    context: 'getContextUsage',
    mcp: 'mcpServerStatus',
    agents: 'supportedAgents',
  };

  let answer = $state.raw<unknown>(null);
  let error = $state<string | null>(null);
  let busy = $state(false);

  const models = $derived(panel === 'model' ? (answer as Model[] | null) : null);
  const context = $derived(panel === 'context' ? (answer as Context | null) : null);
  const servers = $derived(panel === 'mcp' ? (answer as Server[] | null) : null);
  const agents = $derived(panel === 'agents' ? (answer as Agent[] | null) : null);

  const count = (n: number) => n.toLocaleString('en');
  const inUse = (model: Model) => !!channel.usage?.model && [model.value, model.resolvedModel].includes(channel.usage.model);

  async function attempt(work: () => Promise<void>) {
    busy = true;
    error = null;
    try {
      await work();
    } catch (failed) {
      error = failed instanceof Error ? failed.message : String(failed);
    } finally {
      busy = false;
    }
  }
  const load = async () => void (answer = await channel.query(ASKS[panel]));

  const pick = (model: string) =>
    attempt(async () => {
      await channel.setModel(model);
      onclose();
    });
  const change = (method: QueryMethod, ...args: unknown[]) =>
    attempt(async () => {
      await channel.query(method, ...args);
      await load();
    });

  onMount(() => void attempt(load));

  function onkeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    onclose();
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div class="panel" role="group" aria-label="/{panel}" data-testid="slash-panel" {onkeydown}>
  <div class="head">
    <strong>/{panel}</strong>
    <button type="button" class="ui-btn ghost small" onclick={onclose}>Close</button>
  </div>
  {#if error}
    <p class="error" role="alert">{error}</p>
  {/if}
  {#if answer === null}
    {#if !error}<p class="muted">{busy ? 'Loading…' : 'Nothing to show.'}</p>{/if}
  {:else if models}
    <ul>
      {#each models as model (model.value)}
        <li>
          <button type="button" class="pick" aria-current={inUse(model)} disabled={busy} onclick={() => pick(model.value)}>
            <span>{model.displayName}</span>
            <span class="muted">{model.description}</span>
          </button>
        </li>
      {/each}
    </ul>
  {:else if context}
    <p>{count(context.totalTokens)} of {count(context.maxTokens)} tokens in context</p>
    <ul>
      {#each context.categories.filter((c) => c.kind !== 'deferred') as category (category.name)}
        <li class="row"><span class="grow">{category.name}</span><span class="muted">{count(category.tokens)}</span></li>
      {/each}
    </ul>
  {:else if servers}
    <ul>
      {#each servers as server (server.name)}
        {@const off = server.status === 'disabled'}
        <li class="row">
          <span class="grow">{server.name} <span class="muted">{server.status}{server.error ? `: ${server.error}` : ''}</span></span>
          <button
            type="button"
            class="ui-btn ghost small"
            aria-label="Reconnect {server.name}"
            disabled={busy || off}
            onclick={() => change('reconnectMcpServer', server.name)}>Reconnect</button
          >
          <button
            type="button"
            class="ui-btn small"
            aria-label="Turn {off ? 'on' : 'off'} {server.name}"
            disabled={busy}
            onclick={() => change('toggleMcpServer', server.name, off)}>Turn {off ? 'on' : 'off'}</button
          >
        </li>
      {:else}
        <li class="muted">No MCP servers.</li>
      {/each}
    </ul>
  {:else if agents}
    <ul>
      {#each agents as agent (agent.name)}
        <li>
          <span>{agent.name}{agent.model ? ` (${agent.model})` : ''}</span>
          <span class="muted clip">{agent.description}</span>
        </li>
      {:else}
        <li class="muted">No subagents.</li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .panel {
    max-height: min(40vh, 24em);
    overflow-y: auto;
    margin-bottom: var(--sp-2);
    padding: var(--sp-2);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--surface-0);
    font-size: var(--fs-sm);
  }
  .head,
  .row {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }
  .head {
    justify-content: space-between;
  }
  ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  li {
    padding: var(--sp-1) 0;
    overflow-wrap: anywhere;
  }
  p {
    margin: var(--sp-1) 0;
  }
  .grow {
    flex: 1;
    min-width: 0;
  }
  .muted {
    color: var(--fg-muted);
  }
  .clip,
  .pick span {
    display: block;
  }
  .clip {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .pick {
    width: 100%;
    padding: var(--sp-1) var(--sp-2);
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    background: transparent;
    font: inherit;
    text-align: left;
    color: var(--fg);
    cursor: pointer;
  }
  .pick:hover:not(:disabled) {
    background: var(--surface-3);
  }
  .pick[aria-current='true'] {
    border-color: var(--accent);
  }
  .error {
    color: var(--st-error);
  }
</style>
