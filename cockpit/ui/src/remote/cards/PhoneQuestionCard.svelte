<script lang="ts">
  // Phone question card: offered options as buttons, optional "Other" plain text (triggers passkey
  // re-check in acceptEdits/auto). Desk only on keyed sessions.
  import { needsRecheckForText, validatePlainReply } from '../plain-text';
  import type { PendingCard, PermissionMode } from '../types';

  interface Props {
    card: PendingCard;
    mode: PermissionMode;
    keyed: boolean;
    busy?: boolean;
    onAnswer: (answers: Record<string, string | string[]>, hasFreeText: boolean, freeTextJoined: string) => Promise<void>;
  }
  let { card, mode, keyed, busy = false, onAnswer }: Props = $props();

  const questions = $derived(card.questions ?? []);
  let selected = $state<Record<string, string[]>>({});
  let otherText = $state<Record<string, string>>({});
  let error = $state<string | null>(null);

  function toggleOption(qText: string, label: string, multi: boolean) {
    const current = selected[qText] ?? [];
    if (multi) {
      selected[qText] = current.includes(label) ? current.filter((x) => x !== label) : [...current, label];
    } else {
      selected[qText] = [label];
      otherText[qText] = '';
    }
  }

  const hasAnyFreeText = $derived(
    questions.some((q) => (otherText[q.question] ?? '').trim().length > 0),
  );
  const requiresPasskey = $derived(hasAnyFreeText && needsRecheckForText(mode));

  async function submit() {
    error = null;
    const answers: Record<string, string | string[]> = {};
    let freeTextJoined = '';
    let hasFreeText = false;

    for (const q of questions) {
      const free = (otherText[q.question] ?? '').trim();
      const chosen = selected[q.question] ?? [];
      if (free) {
        const problem = validatePlainReply(free);
        if (problem) {
          error = problem;
          return;
        }
        hasFreeText = true;
        freeTextJoined += `${q.question}=${free}\n`;
      }
      if (q.multiSelect) {
        const all = free ? [...chosen, free] : [...chosen];
        if (all.length === 0) {
          error = `Choose at least one answer for: ${q.question}`;
          return;
        }
        answers[q.question] = all;
      } else {
        const val = free || chosen[0] || '';
        if (!val) {
          error = `Choose an answer for: ${q.question}`;
          return;
        }
        answers[q.question] = val;
      }
    }

    try {
      await onAnswer(answers, hasFreeText, freeTextJoined);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }
</script>

<div class="rc-card" role="group" aria-label="Agent question" data-testid="phone-question-card">
  <div class="rc-card-kicker">Agent asks</div>

  {#if card.answeredElsewhere}
    <p class="rc-note" role="status">Answered elsewhere</p>
  {:else if keyed}
    <p class="rc-note" data-testid="desk-only-question">Keyed session: answer questions at your desk.</p>
  {:else}
    {#each questions as q (q.question)}
      <div class="rc-question">
        {#if q.header}<div class="rc-q-header">{q.header}</div>{/if}
        <p class="rc-q-text">{q.question}</p>
        <div class="rc-options">
          {#each q.options ?? [] as opt (opt.label)}
            {@const active = (selected[q.question] ?? []).includes(opt.label)}
            <button
              type="button"
              class="rc-option"
              class:selected={active}
              disabled={busy}
              onclick={() => toggleOption(q.question, opt.label, Boolean(q.multiSelect))}
            >
              <span class="rc-opt-label">{opt.label}</span>
              {#if opt.description}<span class="rc-opt-desc">{opt.description}</span>{/if}
            </button>
          {/each}
        </div>
        {#if q.allowOther !== false}
          <input
            type="text"
            class="rc-input"
            placeholder="Or type another answer…"
            disabled={busy}
            value={otherText[q.question] ?? ''}
            oninput={(e) => {
              const v = (e.currentTarget as HTMLInputElement).value;
              otherText[q.question] = v;
              if (!q.multiSelect && v.trim()) selected[q.question] = [];
            }}
          />
        {/if}
      </div>
    {/each}

    <div class="rc-actions">
      <button type="button" class="rc-btn primary" data-testid="phone-answer-question" disabled={busy} onclick={submit}>
        {requiresPasskey ? 'Send answer (passkey)' : 'Send answer'}
      </button>
    </div>
  {/if}

  {#if error}
    <p class="rc-error" role="alert">{error}</p>
  {/if}
</div>
