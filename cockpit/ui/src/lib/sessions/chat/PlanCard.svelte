<script lang="ts">
  // ExitPlanMode: the plan, and whether to carry it out, in which mode.
  import type { PendingRequest, PermissionResult } from '../chat-types';
  import MarkdownBlock from '../MarkdownBlock.svelte';
  import { approvePlan, deny, keepPlanning } from './answers';
  import CardFrame from './CardFrame.svelte';

  interface Props {
    request: PendingRequest;
    onanswer: (result: PermissionResult) => unknown;
    oninterrupt: () => void;
    onmode: (mode: 'auto' | 'default') => unknown;
  }
  let { request, onanswer, oninterrupt, onmode }: Props = $props();

  const stale = $derived(request.answeredElsewhere === true);
  const plan = $derived(String((request.input as { plan?: unknown } | undefined)?.plan ?? ''));
  let note = $state('');

  /** The card is in sight and short-lived: render at once. */
  const now = (_: Element, callback: () => void) => {
    callback();
    return () => {};
  };
  const change = (_: Element, apply: () => void) => apply();

  async function approve(mode: 'auto' | 'default') {
    await onanswer(approvePlan(request, mode));
    // Not if the answer went nowhere.
    if (!request.answeredElsewhere) await onmode(mode);
  }
</script>

<CardFrame label="Plan approval" {stale} ondeny={() => onanswer(deny(request))} {oninterrupt}>
  <h3>Carry out this plan?</h3>
  <div class="plan md"><MarkdownBlock text={plan} whenNear={now} keepPlace={change} /></div>
  <input class="ui-input" type="text" aria-label="Note for keeping on planning" placeholder="Note, if you keep planning (optional)" bind:value={note} disabled={stale} />
  <div class="actions">
    <button class="ui-btn primary" disabled={stale} onclick={() => approve('auto')}>Yes, and use auto mode</button>
    <button class="ui-btn" disabled={stale} onclick={() => approve('default')}>Yes, and approve edits myself</button>
    <button class="ui-btn" disabled={stale} onclick={() => onanswer(keepPlanning(request, note.trim()))}>Keep planning</button>
  </div>
</CardFrame>

<style>
  /* The cards get 60vh at most: the plan scrolls so that the buttons under it stay in sight. */
  .plan {
    max-height: 30vh;
    overflow: auto;
  }
</style>
