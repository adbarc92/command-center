<script lang="ts">
  import { Button } from '../../ui';
  // AskUserQuestion: each question takes one of its options, or several, or the operator's own words.
  import type { PendingRequest, PermissionResult } from '../chat-types';
  import { displayText } from '../display';
  import { answerQuestions, deny } from './answers';
  import CardFrame from './CardFrame.svelte';

  interface Props {
    request: PendingRequest;
    onanswer: (result: PermissionResult) => unknown;
    oninterrupt: () => void;
  }
  let { request, onanswer, oninterrupt }: Props = $props();

  interface Question {
    question: string;
    header?: string;
    options?: { label: string; description?: string }[];
    multiSelect?: boolean;
  }
  const stale = $derived(request.answeredElsewhere === true);
  const questions = $derived((request.questions ?? []) as Question[]);

  /** By question: the labels picked, whether "Other" is, and its text. */
  let picks = $state<Record<number, { labels: string[]; other: boolean; text: string }>>({});
  const pick = (i: number) => picks[i] ?? { labels: [], other: false, text: '' };

  function choose(i: number, label: string, on: boolean) {
    const was = pick(i);
    if (!questions[i].multiSelect) picks[i] = { ...was, labels: [label], other: false };
    else picks[i] = { ...was, labels: on ? [...was.labels, label] : was.labels.filter((l) => l !== label) };
  }

  function other(i: number, on: boolean, text = pick(i).text) {
    picks[i] = { labels: on && !questions[i].multiSelect ? [] : pick(i).labels, other: on, text };
  }

  /** Null while the question has no answer. Several picks go as one text, as the SDK takes them. */
  function answerTo(i: number): string | null {
    const { labels, other, text } = pick(i);
    const own = other ? text.trim() : '';
    if (other && own === '') return null;
    const all = own ? [...labels, own] : labels;
    if (all.length === 0) return null;
    return questions[i].multiSelect ? all.join(', ') : all[0];
  }

  const complete = $derived(questions.every((_, i) => answerTo(i) !== null));

  function submit() {
    if (!complete) return;
    onanswer(answerQuestions(request, Object.fromEntries(questions.map((q, i) => [q.question, answerTo(i)!]))));
  }
</script>

<CardFrame label="Question from the agent" {stale} ondeny={() => onanswer(deny(request))} {oninterrupt}>
  {#each questions as q, i (i)}
    {@const kind = q.multiSelect ? 'checkbox' : 'radio'}
    <fieldset disabled={stale}>
      <legend>{displayText(q.question)}</legend>
      {#each q.options ?? [] as option, o (o)}
        <label>
          <input type={kind} name={`${request.requestId}-${i}`} checked={pick(i).labels.includes(option.label)} onchange={(e) => choose(i, option.label, e.currentTarget.checked)} />
          <span>{displayText(option.label)}{#if option.description}<small>{displayText(option.description)}</small>{/if}</span>
        </label>
      {/each}
      <div class="other">
        <label>
          <input type={kind} name={`${request.requestId}-${i}`} checked={pick(i).other} onchange={(e) => other(i, e.currentTarget.checked)} />
          <span>Other</span>
        </label>
        <input class="ui-input" type="text" aria-label={`Other answer: ${displayText(q.question)}`} value={pick(i).text} oninput={(e) => other(i, e.currentTarget.value !== '', e.currentTarget.value)} />
      </div>
    </fieldset>
  {/each}
  <div class="actions">
    <Button variant="primary" disabled={stale || !complete} onclick={submit}>Answer</Button>
  </div>
</CardFrame>

<style>
  fieldset {
    display: grid;
    gap: var(--sp-1);
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
  }
  legend {
    margin-bottom: var(--sp-1);
    padding: 0;
    font-weight: 600;
    white-space: pre-wrap;
  }
  label {
    display: flex;
    align-items: baseline;
    gap: var(--sp-2);
  }
  small {
    display: block;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .other {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }
  .other .ui-input {
    flex: 1;
  }
</style>
