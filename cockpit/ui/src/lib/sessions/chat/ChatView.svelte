<script lang="ts">
  // A session as a chat: its conversation, with what the channel has heard that the transcript does
  // not hold yet; under it what failed, the cards that wait, the composer and the status line. It
  // opens no channel: `onsend` does, where there is none.
  import X from '@lucide/svelte/icons/x';
  import { agentDisplayName, isLocalProfile, localEndpointUrl } from '../../model-catalog';
  import { remoteDesk } from '../../remote/state.svelte';
  import { workbench } from '../../shell/workbench.svelte';
  import { Button } from '../../ui';
  import { mergeLive, runningTool, type ChatChannel } from '../chat.svelte';
  import type { Delivery, PendingRequest, PermissionMode, PermissionResult } from '../chat-types';
  import Conversation from '../Conversation.svelte';
  import type { SessionsStore } from '../store.svelte';
  import { reason, taskAgents } from '../talk';
  import type { TranscriptPlace } from '../transcript-place';
  import type { SessionSummary, TranscriptEntry } from '../types';
  import Composer from './Composer.svelte';
  import FailureBand from './FailureBand.svelte';
  import PermissionCard from './PermissionCard.svelte';
  import PlanCard from './PlanCard.svelte';
  import QuestionCard from './QuestionCard.svelte';
  import StatusLine from './StatusLine.svelte';
  import { sessionFriction, type SessionFriction } from './wrap';
  import WrapModal from './WrapModal.svelte';

  interface Props {
    store: SessionsStore;
    summary: SessionSummary;
    place?: TranscriptPlace;
    channel: ChatChannel | null;
    /** Its tab. */
    key?: string;
    /** Why it could not be opened or resumed, if it could not. */
    error?: string | null;
    /** Sends a message; rejects if it was not sent. Needed while there is no channel. */
    onsend?: (text: string) => Promise<void>;
    startMode?: PermissionMode;
    /** What is written and not sent. */
    text?: string;
  }
  let { store, summary, place, channel, key, error = null, onsend, startMode, text = $bindable('') }: Props = $props();

  let composer = $state<ReturnType<typeof Composer> | null>(null);
  let problem = $state<string | null>(null);
  $effect(() => {
    void channel;
    problem = null;
  });

  const profile = $derived(store.profileOf(summary.id));
  const providerSource = $derived(profile?.source ?? summary.source ?? null);
  const localBaseUrl = $derived(isLocalProfile(profile) ? localEndpointUrl(profile) : null);
  const agentName = $derived(agentDisplayName(profile, providerSource));
  const activeModel = $derived(store.activeModelOf(summary.id));
  const lastRemoteAction = $derived(channel ? remoteDesk.lastActionByChannel.get(channel.channelId) ?? null : null);

  const extra = $derived.by(() => {
    const from = channel;
    if (!from) return undefined;
    return {
      live: () => from.live,
      partials: from.partials,
      tasks: () => taskAgents(from.tasks, from.subagents),
      status: () => from.status,
      liveSinceMs: () => from.liveSinceMs,
      onSettledRead: (list: readonly TranscriptEntry[]) => from.trimSettled(list),
    };
  });

  // ── Wrap & Roll ────────────────────────────────────────────────────────────
  /** What the conversation has read of the transcript, and of which session. */
  let transcript: { id: string; entries: readonly TranscriptEntry[] } | null = null;
  function onread(entries: readonly TranscriptEntry[]) {
    transcript = { id: summary.id, entries };
  }
  let wrapping = $state.raw<{ focus: string; cwd: string; friction: SessionFriction | null } | null>(null);

  function openWrap(focus = '') {
    wrapping = { focus, cwd: summary.projectDir ?? '', friction: frictionNow() };
  }

  /** Counts over what this chat has loaded, which of a long session is its end. Null: nothing is loaded. */
  function frictionNow(): SessionFriction | null {
    const read = transcript?.id === summary.id ? transcript.entries : null;
    if (!read && !channel) return null;
    return sessionFriction(mergeLive(read ?? [], channel?.live ?? [], { liveSinceMs: channel?.liveSinceMs }), {
      model: channel?.activeModel ?? activeModel,
      provider: providerSource,
      usage: channel?.usage ?? null,
    });
  }

  async function send(value: string, delivery?: Delivery) {
    // A queued message goes to the running channel itself: only one that is not running needs `onsend`.
    if (delivery && channel && !channel.closed) await channel.send(value, delivery);
    else if (onsend) await onsend(value);
    else if (channel) await channel.send(value, delivery);
    else throw new Error('There is no chat to send it to.');
  }

  function retry(from: ChatChannel) {
    const before = from.failure;
    // Sending takes the failure away, so one that does not go through is put back.
    from.retry().catch((err) => {
      from.failure = { text: `Not sent: ${reason(err)}`, subtype: before?.subtype ?? 'error' };
    });
  }

  /** The card gets the promise itself: it goes on only if the answer did. */
  function answer(from: ChatChannel, request: PendingRequest, result: PermissionResult) {
    problem = null;
    const sent = from.answer(request.requestId, result);
    sent.catch((err) => (problem = `Not answered: ${reason(err)}`));
    return sent;
  }

  function attempt(work: Promise<void>, what: string) {
    work.catch((err) => (problem = `${what}: ${reason(err)}`));
    return work;
  }
</script>

{#snippet dock()}
  <div class="chat">
    {#if channel}
      {@const from = channel}
      {#if from.failure}
        <FailureBand text={from.failure.text} onretry={() => retry(from)} />
      {/if}
      {#if from.pending.length > 0}
        <div class="cards">
          {#each from.pending as request (request.requestId)}
            {@const onanswer = (result: PermissionResult) => answer(from, request, result)}
            {@const oninterrupt = () => void attempt(from.interrupt(), 'Not interrupted')}
            {#if request.kind === 'question'}
              <QuestionCard {request} {onanswer} {oninterrupt} />
            {:else if request.toolName === 'ExitPlanMode'}
              <PlanCard {request} {onanswer} {oninterrupt} onmode={(mode) => attempt(from.setMode(mode), 'The mode was not changed')} />
            {:else}
              <PermissionCard {request} {onanswer} {oninterrupt} />
            {/if}
          {/each}
        </div>
      {/if}
      {#if problem}<p class="problem" role="alert">{problem}</p>{/if}
      {#if lastRemoteAction}
        <p class="remote-attribution" data-testid="remote-attribution">
          Last remote action ({lastRemoteAction.action}) from {lastRemoteAction.device}
        </p>
      {/if}
      {#if from.unread.length > 0}
        {@const tool = runningTool(from.live)}
        <ul class="unread" aria-label="Sent, not read yet">
          {#each from.unread as message (message.uuid)}
            <li data-testid="unread" data-delivery={message.delivery}>
              <span class="ui-truncate">{message.text}</span>
              <span class="tag">
                {message.delivery === 'queue' || from.adapter === 'acp'
                  ? 'Queued · runs after this turn'
                  : tool
                    ? `Steer · waiting for ${tool} to finish`
                    : `Steer · waiting for ${agentName}'s next step`}
              </span>
              <button
                type="button"
                class="ui-icon-btn cancel"
                aria-label="Cancel message"
                title="Cancel message"
                data-testid="cancel-unread"
                onclick={() => {
                  problem = null;
                  void attempt(from.cancel(message.uuid), 'Not cancelled');
                }}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
    <Composer
      bind:this={composer}
      bind:text
      {channel}
      cwd={summary.projectDir ?? ''}
      onsend={send}
      {startMode}
      steering={store.prefs.steering}
      {agentName}
      {providerSource}
      {localBaseUrl}
      model={activeModel}
      onselectmodel={(chosen) => store.setPendingModel(summary.id, chosen)}
      onspinoff={(goal) =>
        (workbench.spinoff = {
          folder: summary.projectDir || undefined,
          goal,
          parentSession: summary.id,
          profileId: profile?.id,
        })}
      onwrap={openWrap}
    />
    <div class="foot">
      {#if channel || localBaseUrl}
        <StatusLine
          usage={channel?.usage ?? null}
          turn={channel?.status === 'waiting' ? null : channel?.turn}
          ttftMs={channel?.ttftMs}
          {localBaseUrl}
          model={channel?.activeModel ?? activeModel}
          draft={text}
          onmodel={channel ? () => composer?.openPanel('/model') : undefined}
        />
      {/if}
      <Button
        variant="ghost"
        small
        class="wrap-open"
        data-testid="wrap-open"
        title="Close out this session: STATUS.md, the work graph and an optional handoff (/wrap)"
        onclick={() => openWrap()}>Wrap</Button>
    </div>
  </div>
{/snippet}

<Conversation {store} {summary} {key} {place} {error} pty={null} {extra} {onread} composer={dock} />
{#if wrapping}
  <WrapModal cwd={wrapping.cwd} focus={wrapping.focus} friction={wrapping.friction} onclose={() => (wrapping = null)} />
{/if}

<style>
  .chat {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    min-width: 0;
    padding-block: var(--sp-2);
  }
  .cards {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    max-height: 60vh;
    overflow: auto;
  }
  .unread {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
    margin: 0 auto;
    padding: 0 var(--gutter);
    box-sizing: border-box;
    width: 100%;
    max-width: var(--talk-w);
    list-style: none;
    font-size: var(--fs-sm);
  }
  .unread li {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
    padding: var(--sp-1) var(--sp-2);
    border: 1px dashed var(--border-strong);
    border-radius: var(--radius);
  }
  .unread .ui-truncate {
    flex: 1;
    min-width: 0;
  }
  .tag {
    flex: none;
    color: var(--fg-muted);
  }
  .cancel {
    flex: none;
    width: 20px;
    height: 20px;
    padding: 0;
  }
  .foot {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
  }
  .foot :global(.wrap-open) {
    flex: none;
    margin-left: auto;
  }
  .problem {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--st-error);
  }
  .remote-attribution {
    margin: 0 auto;
    padding: 0 var(--gutter);
    width: 100%;
    max-width: var(--talk-w);
    box-sizing: border-box;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
</style>
