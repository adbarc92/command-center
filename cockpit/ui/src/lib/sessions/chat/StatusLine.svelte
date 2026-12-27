<script lang="ts">
  import { Button } from '../../ui';
  // What the turn under way is doing and for how long, the chat's model, which leads to the panel
  // that changes it, how full its context is, and the local server it runs on, if it runs on one.
  import type { LiveTurn } from '../chat.svelte';
  import type { ChatUsage } from '../chat-types';
  import { displayText } from '../display';
  import { formatTokens } from '../format';
  import { contextWarning, HEALTH_EVERY_MS, localEndpointHealth, servedModel, tokensOf, type EndpointHealth } from './local-health';

  interface Props {
    usage: ChatUsage | null;
    /** The turn under way. Null: none, or it waits on the operator. */
    turn?: LiveTurn | null;
    /** How long the first token of this turn, or of the last one, took. */
    ttftMs?: number | null;
    /** The local server's address, for a chat that runs on one. */
    localBaseUrl?: string | null;
    /** The model the chat asks for. */
    model?: string | null;
    /** What is written and not sent: it has to fit too. */
    draft?: string;
    /** Absent while there is no channel to change the model of. */
    onmodel?: () => void;
  }
  let { usage, turn = null, ttftMs = null, localBaseUrl = null, model = null, draft = '', onmodel }: Props = $props();

  const context = $derived.by(() => {
    if (usage?.contextUsed == null) return null;
    const of = usage.contextMax == null ? '' : ` of ${formatTokens(usage.contextMax)}`;
    return `${formatTokens(usage.contextUsed)}${of} context used`;
  });

  // ── the turn ───────────────────────────────────────────────────────────────
  const phase = $derived.by(() => {
    switch (turn?.phase) {
      case 'starting':
        return 'Starting';
      case 'reading':
        return 'Reading prompt';
      case 'thinking':
        return 'Thinking';
      case 'tool':
        return `Running ${displayText(turn.tool ?? '') || 'a tool'}`;
      default:
        return null;
    }
  });
  const startedMs = $derived(turn?.startedMs ?? null);
  let nowMs = $state(Date.now());
  $effect(() => {
    if (startedMs === null) return;
    nowMs = Date.now();
    const timer = setInterval(() => (nowMs = Date.now()), 1000);
    return () => clearInterval(timer);
  });
  const elapsed = $derived(startedMs === null ? null : clock(Math.max(0, Math.floor((nowMs - startedMs) / 1000))));
  const firstToken = $derived(ttftMs === null ? null : ttftMs < 1000 ? `${Math.round(ttftMs)} ms` : `${(ttftMs / 1000).toFixed(1)} s`);

  function clock(seconds: number): string {
    return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
  }

  // ── the local server ───────────────────────────────────────────────────────
  const baseUrl = $derived(localBaseUrl?.trim() || null);
  let health = $state.raw<EndpointHealth | null>(null);
  $effect(() => {
    const asked = baseUrl;
    health = null;
    if (!asked) return;
    let gone = false;
    const check = async () => {
      if (document.visibilityState === 'hidden') return;
      const answer = await localEndpointHealth(asked);
      if (!gone) health = answer;
    };
    void check();
    const timer = setInterval(() => void check(), HEALTH_EVERY_MS);
    return () => {
      gone = true;
      clearInterval(timer);
    };
  });
  const served = $derived(health ? servedModel(health, model) : null);
  const serving = $derived.by(() => {
    if (!health?.online) return null;
    if (served) return displayText(served.id);
    if (health.models.length > 1) return `${health.models.length} models${health.reportsLoaded ? ' loaded' : ''}`;
    return health.reportsLoaded ? 'no model loaded' : null;
  });
  const warning = $derived(served ? contextWarning((usage?.contextUsed ?? 0) + tokensOf(draft), served.nCtx) : null);
</script>

<div class="status" data-testid="status-line">
  {#if phase}
    <span class="turn" data-testid="turn-phase" data-phase={turn?.phase}>
      <span>{phase}</span>
      {#if elapsed}<span class="ui-num" data-testid="turn-elapsed">{elapsed}</span>{/if}
    </span>
  {/if}
  {#if firstToken}
    <span class="ui-num" data-testid="ttft" title="Time to first token">First token {firstToken}</span>
  {/if}
  {#if onmodel}
    <Button variant="ghost" small title="Change the model" onclick={onmodel}>
      {displayText(usage?.model ?? '') || 'Model'}
    </Button>
  {/if}
  {#if context}<span class="ui-num">{context}</span>{/if}
  {#if health}
    <span
      class="server"
      data-testid="local-health"
      data-online={health.online}
      title={displayText([baseUrl, health.detail].filter(Boolean).join(' · '))}
    >
      <span class="dot" aria-hidden="true"></span>
      <span>{health.online ? 'Server online' : 'Server offline'}</span>
      {#if serving}<span class="ui-truncate model">{serving}</span>{/if}
      {#if served?.nCtx}<span class="ui-num">{formatTokens(served.nCtx)} context</span>{/if}
    </span>
  {/if}
  {#if warning}<span class="warning" role="status" data-testid="context-fit">{warning}</span>{/if}
</div>

<style>
  .status {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .turn,
  .server {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1);
    min-width: 0;
  }
  .turn {
    color: var(--st-working);
  }
  .model {
    max-width: 28ch;
  }
  .dot {
    flex: none;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--st-ok);
  }
  .server[data-online='false'] {
    color: var(--st-error);
  }
  .server[data-online='false'] .dot {
    background: var(--st-error);
  }
  .warning {
    color: var(--st-error);
  }
</style>
