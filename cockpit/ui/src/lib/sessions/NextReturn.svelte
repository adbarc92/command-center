<script lang="ts">
  // Next and Return, in the status bar. Each always names where it goes; Next also says its place
  // among all that wait. Where they went is said to screen readers, whichever way they were run.
  import Undo from '@lucide/svelte/icons/undo-2';
  import { workbench } from '../shell/workbench.svelte';
  import { cacheWords, glyphOf, stateWords } from './attention';
  import { byPointer } from './guard';
  import StateGlyph from './StateGlyph.svelte';
  import { sessionTab, type NextSession, type ReturnPlace, type SessionsStore } from './store.svelte';
  import { goTo } from './switcher-go';

  interface Props {
    store: SessionsStore;
  }
  let { store }: Props = $props();

  /** Behind another view, the only session that waits can be the one that was in front. */
  const behind = $derived.by((): NextSession | null => {
    const standing = workbench.view === 'sessions' ? undefined : store.sections.waiting.find((s) => sessionTab(s.id) === store.inFront);
    return standing ? { key: sessionTab(standing.id), title: store.titleOf(standing.id), standing, place: 1, total: 1 } : null;
  });
  const next = $derived(store.next ?? behind);  const back = $derived(store.returnPlace);
  /** The session that goes cold next, when nothing else on screen says so. */
  const last = $derived(store.solid?.where === 'status' ? store.standing(store.solid.id) : null);
  const solid = $derived(next !== null && last?.id === next.standing.id);
  const none = $derived(store.sections.waiting.length ? 'Nothing else is waiting on you' : 'Nothing is waiting on you');

  function onnext(event: MouseEvent) {
    const pointer = byPointer(event);
    if (store.next || !behind) return void workbench.run('next', { pointer });
    const { key } = behind;
    void goTo(store, () => store.selectTab(key, { pointer }));
  }

  function onlast(event: MouseEvent, id: string) {
    const pointer = byPointer(event);
    void goTo(store, () => store.openSession(id, { preview: true, pointer }));
  }

  // What each would do before the last change tells what the change was: Next went to the session it
  // named, and Return can lead back from there; Return went to its place, and leads nowhere now.
  let said = $state('');
  let before: { next: NextSession | null; back: ReturnPlace | null; front: string | null; covered: boolean } | null = null;
  $effect(() => {
    const now = { next: store.next, back, front: store.inFront, covered: store.history !== null };
    const was = before;
    before = now;
    if (!was || (was.front === now.front && was.covered === now.covered)) return;
    if (was.next && now.front === was.next.key && now.back) {
      const { title, standing, place, total } = was.next;
      said = `${title}. ${stateWords(standing)}. ${place} of ${total} waiting on you.`;
    } else if (was.back && !now.back && (was.back.history ? now.covered : now.front === was.back.key)) {
      said = `Returned to ${was.back.title}.`;
    } else {
      said = '';
    }
  });
</script>

{#if next}
  <button
    type="button"
    class="item next"
    class:ui-solid={solid}
    data-testid="next"
    aria-keyshortcuts={store.prefs.binding('next').aria || undefined}
    title={`${next.title}\n${stateWords(next.standing)}\nNext session waiting on you (${store.prefs.chord('next')})`}
    onclick={onnext}
  >
    <StateGlyph glyph={glyphOf(next.standing)} urgent={next.standing.phase === 'last'} />
    <span class="name ui-truncate">Next: {next.title}</span>
    <span class="ui-sr">, {stateWords(next.standing)},</span>
    <span class="ui-count" data-phase={solid ? undefined : next.standing.phase}>{cacheWords(next.standing, store.now)}</span>
    <span class="place ui-num" data-testid="next-place">{next.place} of {next.total}</span>
    <kbd class="ui-kbd">{store.prefs.chord('next')}</kbd>
  </button>
{:else}
  <span class="item" data-testid="next-none">{none}</span>
{/if}
{#if last && !solid}
  <button
    type="button"
    class="item last ui-solid"
    data-testid="last-stretch"
    title={`${store.titleOf(last.id)}\n${stateWords(last)}\nIts cache goes cold next (an estimate). Click to open it.`}
    onclick={(e) => onlast(e, last.id)}

  >
    <StateGlyph glyph={glyphOf(last)} urgent />
    <span class="name ui-truncate">{store.titleOf(last.id)}</span>
    <span class="ui-sr">, {stateWords(last)},</span>
    <span class="ui-count">{cacheWords(last, store.now)}</span>
  </button>
{/if}
{#if back}
  <button
    type="button"
    class="item back"
    data-testid="return"
    aria-keyshortcuts={store.prefs.binding('return').aria || undefined}
    title={`${back.title}\nReturn to where you were (${store.prefs.chord('return')})`}
    onclick={(e) => workbench.run('return', { pointer: byPointer(e) })}
  >
    <Undo size={14} aria-hidden="true" />
    <span class="name ui-truncate">Return to {back.title}</span>
    <kbd class="ui-kbd">{store.prefs.chord('return')}</kbd>
  </button>
{/if}
<span class="ui-sr" role="status" data-testid="went">{said}</span>

<style>
  .item {
    flex: 0 1 auto;
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    max-width: 460px;
    padding: 0 var(--sp-2);
    border: 0;
    border-radius: 0;
    white-space: nowrap;
  }
  .item:not(.ui-solid) {
    background: transparent;
  }
  /* Return gives way first: Next is what is urgent. */
  .back {
    flex-shrink: 3;
    max-width: 340px;
    border-left: 1px solid var(--border);
  }
  .last {
    flex-shrink: 2;
    max-width: 320px;
  }
  .next .name,
  .last .name,
  .back .name {
    min-width: 6ch;
  }
  .next:not(.ui-solid) .name {
    color: var(--fg);
  }
  .place,
  .ui-kbd,
  .back > :global(svg) {
    flex: none;
  }
  button.item {
    cursor: pointer;
  }
  button.item:hover:not(.ui-solid) {
    background: var(--surface-3);
    color: var(--fg);
  }
  /* The fill is the colour of an urgent mark, and all of its text is in the ink for it. */
  .ui-solid .ui-kbd,
  .ui-solid .ui-count,
  .ui-solid :global(.ui-state) {
    color: inherit;
  }
  .ui-solid:focus-visible {
    outline-color: currentColor;
  }
  @container status (max-width: 1240px) {
    .ui-kbd {
      display: none;
    }
  }
</style>
