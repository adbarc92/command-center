<script lang="ts">
  import { Button, Card, Pill } from '../ui';
  // Decision-consolidated Spinoff card ("Ready to Loose"): inline open questions with explicit
  // "Use rec" chips (never auto-committed), Save decisions (partial allowed), and Apply & Launch.
  import Check from '@lucide/svelte/icons/check';
  import Play from '@lucide/svelte/icons/play';
  import Save from '@lucide/svelte/icons/save';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import { untrack } from 'svelte';
  import { displayText, relativeTime } from '../sessions/format';
  import type { LaunchProfile } from '../sessions/types';
  import type { DailyBriefStore } from './store.svelte';
  import type { SpinoffDecisionCard } from './types';

  interface Props {
    card: SpinoffDecisionCard;
    brief: DailyBriefStore;
    profiles: readonly LaunchProfile[];
    defaultProfileId: string;
    nowMs: number;
    onsave: (card: SpinoffDecisionCard) => void;
    onlaunch: (card: SpinoffDecisionCard, profileId?: string) => void;
  }
  let { card, brief, profiles, defaultProfileId, nowMs, onsave, onlaunch }: Props = $props();

  let profileId = $state(untrack(() => defaultProfileId || profiles[0]?.id || ''));
  $effect(() => {
    if (!profileId && (defaultProfileId || profiles[0]?.id)) {
      profileId = defaultProfileId || profiles[0]?.id || '';
    }
  });
  const saving = $derived(!!brief.savingCard[card.handoffId]);
  const launching = $derived(!!brief.launchingCard[card.handoffId]);
  const busy = $derived(saving || launching || brief.launchingAll);
  const error = $derived(brief.cardErrors[card.handoffId] ?? null);
  const notice = $derived(brief.cardNotices[card.handoffId] ?? null);
  const isActive = $derived(card.status === 'active');
  const hasQuestions = $derived(card.questions.length > 0);
  const hasAnyRec = $derived(card.questions.some((q) => !!q.recommended));
  const allAnswered = $derived(brief.allAnsweredInDraft(card));
  const hasAnyAnswer = $derived(brief.hasAnyDraftAnswer(card));
  const canLaunch = $derived(!busy && profiles.length > 0 && (!hasQuestions || allAnswered));
</script>

<Card as="article" class={["spinoff-card", { active: isActive }]}
  data-testid="spinoff-decision-card"
  data-handoff-id={card.handoffId}
  data-unanswered={card.unansweredCount}
  tabindex={-1}
  aria-label={displayText(card.goal)}
>
  <header class="head">
    <div class="title-block">
      <div class="meta">
        <span class="repo">{displayText(card.repo)}</span>
        {#if card.branch}<span class="branch">{displayText(card.branch)}</span>{/if}
        {#if card.queue === 'overnight'}<span class="tag overnight">Overnight</span>{/if}
        {#if isActive}<span class="tag">Active</span>{/if}
        <span class="age">{relativeTime(card.mtimeMs, nowMs)}</span>
      </div>
      <h3 class="goal">{displayText(card.goal)}</h3>
    </div>

    <div class="status-pill">
      {#if isActive}
        <Pill class="muted">Picked up</Pill>
      {:else if card.unansweredCount > 0}
        <Pill class="needs ui-num">
          {card.unansweredCount} {card.unansweredCount === 1 ? 'decision' : 'decisions'} needed
        </Pill>
      {:else}
        <Pill class="ready">
          <Check size={12} aria-hidden="true" />
          Ready to launch
        </Pill>
      {/if}
    </div>
  </header>

  {#if hasQuestions}
    <div class="questions" data-testid="card-questions">
      {#if hasAnyRec && !isActive}
        <div class="q-toolbar">
          <span class="q-hint">Record decisions before launching (nothing is committed until you save or launch).</span>
          <Button
            variant="ghost" small
            data-testid="fill-recommended"
            disabled={busy}
            onclick={() => brief.fillRecommended(card)}
          >
            <Sparkles size={12} aria-hidden="true" />
            <span>Fill recommended</span>
          </Button>
        </div>
      {/if}

      {#each card.questions as q (q.id)}
        {@const value = brief.answerOf(card, q)}
        <div class="q-row" data-testid="decision-question" data-question-id={q.id}>
          <div class="q-top">
            <label class="q-label" for={`brief-${card.handoffId}-${q.id}`}>
              {displayText(q.label)}
            </label>
            {#if q.recordedAnswer}
              <span class="saved-badge" data-testid="question-saved-badge">Saved</span>
            {/if}
            {#if q.recommended}
              {@const safeRec = displayText(q.recommended)}
              <button
                type="button"
                class="rec-chip"
                data-testid="use-recommended"
                disabled={busy}
                title={`Fill recommended: ${safeRec}`}
                onclick={() => brief.setAnswer(card.handoffId, q.label, q.recommended!)}
              >
                Use rec: {safeRec}
              </button>
            {/if}
          </div>
          <p class="q-prompt">{displayText(q.prompt)}</p>
          <input
            id={`brief-${card.handoffId}-${q.id}`}
            type="text"
            class="ui-input q-input"
            data-testid="decision-input"
            placeholder={q.recommended ? `e.g. ${displayText(q.recommended)}` : 'Enter your decision…'}
            disabled={busy}
            {value}
            oninput={(e) => brief.setAnswer(card.handoffId, q.label, e.currentTarget.value)}
          />
        </div>
      {/each}
    </div>
  {/if}

  {#if error}<p class="error" role="alert" data-testid="card-error">{error}</p>{/if}
  {#if notice}<p class="notice" role="status" data-testid="card-notice">{notice}</p>{/if}

  <footer class="foot">
    {#if profiles.length > 0}
      <label class="profile-wrap">
        <span class="sr-only">Launch profile</span>
        <select
          class="ui-select profile-select"
          data-testid="card-profile"
          aria-label="Launch profile"
          bind:value={profileId}
          disabled={busy}
        >
          {#each profiles as p (p.id)}
            <option value={p.id}>{displayText(p.label)}</option>
          {/each}
        </select>
      </label>
    {/if}

    <div class="btns">
      {#if hasQuestions}
        <Button
          variant="ghost" small
          data-testid="card-save-decisions"
          disabled={busy || !hasAnyAnswer}
          onclick={() => onsave(card)}
        >
          <Save size={13} aria-hidden="true" />
          <span>{saving ? 'Saving…' : 'Save decisions'}</span>
        </Button>
      {/if}
      <Button
        variant="primary" small
        data-testid="card-launch"
        disabled={!canLaunch}
        onclick={() => onlaunch(card, profileId || undefined)}
      >
        <Play size={13} aria-hidden="true" />
        <span>
          {#if launching}
            Launching…
          {:else if hasQuestions}
            Apply &amp; Launch
          {:else if isActive}
            Launch again
          {:else}
            Launch
          {/if}
        </span>
      </Button>
    </div>
  </footer>
</Card>

<style>
  :global(.ui-card.spinoff-card) {
    font-size: inherit;
    line-height: inherit;
    box-shadow: none;
    padding: var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-2);
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  :global(.spinoff-card.active) {
    opacity: 0.78;
  }
  /* Where Open brief leads, which has to show after a click as well. */
  :global(.ui-card.spinoff-card:focus) {
    border-color: var(--accent);
  }
  .head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--sp-3);
  }
  .title-block {
    min-width: 0;
    flex: 1;
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px var(--sp-2);
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .repo {
    font-weight: 500;
    color: var(--fg);
  }
  .branch {
    font-family: var(--font-mono);
  }
  .tag {
    padding: 0 5px;
    border: 1px solid var(--border);
    border-radius: var(--radius-xs, 3px);
  }
  .tag.overnight {
    border-color: var(--accent);
    color: var(--accent);
  }
  .goal {
    margin: 4px 0 0;
    font-size: var(--fs-md);
    font-weight: 600;
    color: var(--fg);
  }
  .status-pill {
    flex: none;
  }
  .status-pill :global(.ui-pill) {
    background: transparent;
    font-weight: inherit;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: var(--fs-xs);
    border: 1px solid var(--border);
  }
  .status-pill :global(.ui-pill.needs) {
    border-color: var(--accent);
    color: var(--accent);
    background: var(--accent-wash);
  }
  .status-pill :global(.ui-pill.ready) {
    color: var(--fg);
    background: var(--surface-3);
  }
  .status-pill :global(.ui-pill.muted) {
    color: var(--fg-muted);
  }
  .questions {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    padding-top: var(--sp-1);
    border-top: 1px solid var(--border);
  }
  .q-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
    flex-wrap: wrap;
  }
  .q-hint {
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .q-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: var(--sp-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-0);
  }
  .q-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--sp-2);
  }
  .q-label {
    font-size: var(--fs-sm);
    font-weight: 500;
    color: var(--fg);
  }
  .saved-badge {
    padding: 0 5px;
    border-radius: var(--radius-xs, 3px);
    background: var(--surface-3);
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .rec-chip {
    margin-left: auto;
    max-width: 100%;
    padding: 1px 7px;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    background: transparent;
    font: inherit;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
    cursor: pointer;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .rec-chip:hover:not(:disabled) {
    background: var(--surface-3);
    color: var(--fg);
    border-color: var(--accent);
  }
  .q-prompt {
    margin: 0;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .q-input {
    width: 100%;
  }
  .error {
    margin: 0;
    font-size: var(--fs-xs);
    color: var(--st-error);
  }
  .notice {
    margin: 0;
    font-size: var(--fs-xs);
    color: var(--fg-muted);
  }
  .foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
    flex-wrap: wrap;
    padding-top: var(--sp-1);
  }
  .profile-select {
    max-width: 220px;
    height: var(--control-sm-h);
    font-size: var(--fs-sm);
  }
  .btns {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    margin-left: auto;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
  }
</style>
