<script lang="ts">
  // What a list shows of a session or a terminal: its name, then its mark, profile, folder, state
  // and the time left. The mark is drawn before the name, and read after it.
  import { cacheWords, glyphOf, stateWords } from './attention';
  import { absoluteTime, relativeTime } from './format';
  import ProfileBadge from './ProfileBadge.svelte';
  import StateGlyph from './StateGlyph.svelte';
  import type { SessionsStore } from './store.svelte';
  import { placeFolder } from './switcher';

  interface Props {
    store: SessionsStore;
    /** Its tab key. */
    tab: string;
  }
  let { store, tab }: Props = $props();

  const view = $derived(store.viewOf(tab));
  const id = $derived(view?.kind === 'session' ? view.sessionId : null);
  const standing = $derived(id === null ? null : store.standing(id));
  const badge = $derived(id === null ? null : store.badgeOf(id));
  const folder = $derived(placeFolder(store, tab));
  const past = $derived(standing !== null && standing.section === null);
  const glyph = $derived(standing ? glyphOf(standing) : 'terminal');
  const words = $derived.by(() => {
    if (!standing) return view?.pty?.alive === false ? 'Terminal, ended' : 'Terminal';
    return past ? '' : stateWords(standing);
  });
  // Only what has stopped runs out; while the agent works each turn renews its cache.
  const left = $derived(standing && !past && standing.phase !== 'hold' ? cacheWords(standing, store.now) : '');
  const lastMs = $derived(id === null ? null : (store.byId.get(id)?.lastActivityMs ?? null));
</script>

{#if view}
  <span class="name ui-truncate" dir="auto">{view.title}</span>
  <span class="mark"><StateGlyph {glyph} urgent={standing?.phase === 'last'} /></span>
  {#if badge && id !== null}<ProfileBadge {badge} name={store.profileOf(id)?.label ?? ''} />{/if}
  <span class="folder ui-truncate" dir="auto">{folder}</span>
  {#if words}<span class="words ui-truncate" title={standing?.reason || undefined}>{words}</span>{/if}
  {#if left}
    <span class="ui-count left" data-phase={standing?.phase} title="An estimate">{left}</span>
  {:else if past && lastMs !== null}
    <span class="ui-count left" title={absoluteTime(lastMs)}>{relativeTime(lastMs, store.now)}</span>
  {/if}
{:else}
  <span class="name ui-truncate">No longer here</span>
{/if}

<style>
  .mark {
    order: -1;
    flex: none;
    display: inline-flex;
  }
  /* The name has what the rest leaves, and never less than this; only then is a folder cut. */
  .name {
    flex: 1 0 18ch;
    width: 0;
    font-size: var(--fs-row);
    color: var(--fg);
  }
  .folder {
    flex: 0 1 auto;
    color: var(--fg-subtle);
  }
  .words {
    flex: none;
    max-width: 36ch;
  }
  .left {
    text-align: right;
  }
</style>
