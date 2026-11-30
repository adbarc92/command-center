<script lang="ts">
  // One line over a terminal or transcript: what it wants, the time its cache has left, where it
  // is, and what can be done with it. Static facts are behind Details. Its height never changes.
  // With less room it gives way in order: the branch, what explains the countdown, the facts from the
  // last one on, the words on the buttons, the folder, the words of the state. The countdown and the
  // buttons always stay. A fact is there whole or not at all, by whether there is room for it.
  import Archive from '@lucide/svelte/icons/archive';
  import ArchiveRestore from '@lucide/svelte/icons/archive-restore';
  import CircleStop from '@lucide/svelte/icons/circle-stop';
  import Info from '@lucide/svelte/icons/info';
  import Play from '@lucide/svelte/icons/play';
  import Snowflake from '@lucide/svelte/icons/snowflake';
  import { cacheWords, glyphOf, stateWords } from './attention';
  import { lifetimeLabel } from './cache';
  import { displayText, formatCost, formatTokens } from './format';
  import ProfileBadge from './ProfileBadge.svelte';
  import StateGlyph from './StateGlyph.svelte';
  import type { SessionsStore, TabView } from './store.svelte';

  interface Props {
    store: SessionsStore;
    tab: TabView;
    /** Ask to end a running terminal; the view confirms first. */
    onend: (tab: TabView) => void;
    onresume: (sessionId: string) => void;
  }
  let { store, tab, onend, onresume }: Props = $props();

  const standing = $derived(tab.kind === 'session' ? store.standing(tab.sessionId) : null);
  const summary = $derived(tab.kind === 'session' ? tab.summary : null);
  const folder = $derived(tab.kind === 'session' ? store.folderOf(tab.sessionId) : tab.pty.cwd);
  const name = $derived(store.nameOfFolder(folder));
  const profile = $derived(tab.kind === 'session' ? store.profileOf(tab.sessionId) : null);
  const badge = $derived(tab.kind === 'session' ? store.badgeOf(tab.sessionId) : null);
  const canResume = $derived(!tab.pty?.alive && summary !== null && store.resumeProfile(summary) !== null);
  const solid = $derived(standing !== null && store.solid?.id === standing.id && store.solid.where === 'strip');
  const detailsOpen = $derived(store.detailsFor === tab.key);

  const words = $derived(standing ? stateWords(standing) : tab.pty?.alive ? 'Plain terminal' : 'Plain terminal, ended');
  const urgent = $derived(standing !== null && standing.phase === 'last' && standing.burning);
  const ended = $derived(standing === null ? !tab.pty?.alive : false);
  /** Only a session that has stopped is counted down in colour. */
  const quiet = $derived(standing !== null && !standing.burning && standing.phase !== 'cold');
  const cold = $derived(standing !== null && standing.phase === 'cold' && standing.section !== null);
  const resends = $derived(standing?.atStake == null ? 'everything' : `${formatTokens(standing.atStake)} tokens`);
  const ttl = $derived(standing?.ttlSeconds ? lifetimeLabel(standing.ttlSeconds) : null);
</script>

<div class="room">
  <div class="strip" data-testid="context-strip" data-tab-key={tab.key}>
    <span class="say" class:urgent title={standing ? `${words}. ${standing.reason}` : words}>
      <StateGlyph glyph={standing ? glyphOf(standing) : 'terminal'} {urgent} />
      <span class="ui-truncate words" class:stopped={standing?.section === 'waiting'} data-testid="strip-state">{words}</span>
    </span>

    {#if standing && standing.phase !== 'none'}
      <span class="cache" class:cold={standing.phase === 'cold'} title={`${cold ? `The next message re-sends ${resends} at full price. ` : ''}An estimate, from the transcript. The provider does not report the cache's state.`}>
        {#if quiet}<span class="label">Cache</span>{/if}
        {#if standing.phase === 'cold'}<Snowflake size={13} aria-hidden="true" />{/if}
        <span class="ui-count" class:ui-solid={solid} class:quiet data-phase={standing.phase} data-testid="strip-cache">
          {cacheWords(standing, store.now)}
        </span>
        {#if standing.burning && ttl}
          <span class="explain">of {ttl}, estimated</span>
        {/if}
        <span class="ui-sr">(estimate)</span>
      </span>
    {/if}

    <span class="crumb">
      <span class="ui-truncate folder" title={displayText(folder)}>{name}</span>
      {#if summary?.gitBranch}<span class="ui-truncate branch">{displayText(summary.gitBranch)}</span>{/if}
    </span>

    <span class="facts">
      <span class="start"></span>
      {#if cold}
        <span class="fact cold" data-testid="strip-resends"><span class="explain">next message</span> re-sends {resends} <span class="explain">at full price</span></span>
      {:else if standing && standing.phase === 'none' && summary && standing.section !== null && summary.cache === null}
        <span class="fact">No cache data</span>
      {/if}
      {#if profile}
        <span class="fact tool">
          {#if badge}<ProfileBadge {badge} name={displayText(profile.label)} />{/if}
          <span class="ui-truncate" aria-hidden={badge ? true : undefined}>{displayText(profile.label)}</span>
        </span>
      {/if}
      {#if summary && summary.contextTokens !== null && !cold}
        <span class="fact ui-num">{formatTokens(summary.contextTokens)} context</span>
      {/if}
      {#if summary && summary.totalCostUsd !== null}<span class="fact ui-num">{formatCost(summary.totalCostUsd)}</span>{/if}
      {#if summary?.model && !cold}<span class="fact ui-truncate">{displayText(summary.model)}</span>{/if}
    </span>

    <span class="actions">
      {#if standing && (standing.section === 'waiting' || standing.aside)}
        {@const label = standing.aside ? 'Bring back' : 'Set aside'}
        <button
          type="button"
          class="ui-btn small"
          title={`${label} (${store.prefs.chord('setAside')})`}
          onclick={() => store.setAside(standing.id, !standing.aside)}
        >
          <span class="icon">{#if standing.aside}<ArchiveRestore size={15} aria-hidden="true" />{:else}<Archive size={15} aria-hidden="true" />{/if}</span>
          <span class="text">{label}</span>
        </button>
      {/if}
      <button
        type="button"
        class="ui-btn small"
        aria-expanded={detailsOpen}
        data-details-button
        title={`Details (${store.prefs.chord('details')})`}
        onclick={() => store.toggleDetails(tab.key)}
      >
        <span class="icon"><Info size={15} aria-hidden="true" /></span>
        <span class="text">Details</span>
      </button>
      {#if tab.pty?.alive}
        {@const what = tab.kind === 'session' ? 'session' : 'terminal'}
        <button type="button" class="ui-btn small" title={`End ${what}. You are asked first.`} onclick={() => onend(tab)}>
          <span class="icon"><CircleStop size={15} aria-hidden="true" /></span>
          <span class="text">End<span class="ui-sr">{` ${what}`}</span></span>
        </button>
      {:else if tab.kind === 'session' && canResume}
        <!-- Not the first thing to do with one that runs in another window. -->
        <button
          type="button"
          class="ui-btn small"
          class:primary={!standing?.elsewhere}
          title={`Resume in ${displayText(folder) || 'its folder'} (${store.prefs.chord('resume')})`}
          onclick={() => onresume(tab.sessionId)}
        >
          <span class="icon"><Play size={15} aria-hidden="true" /></span>
          <span class="text">Resume</span>
        </button>
      {/if}
    </span>
    {#if ended}<span class="ui-sr">This terminal has ended.</span>{/if}
  </div>
</div>

<style>
  /* Its own, so that what opens from the head is not contained by it. */
  .room {
    flex: none;
    min-width: 0;
    container-type: inline-size;
  }
  .strip {
    display: flex;
    align-items: center;
    --gap: var(--sp-3);
    gap: var(--gap);
    height: var(--strip-h);
    padding: 0 var(--sp-1) 0 var(--sp-3);
    background: var(--surface-0);
    white-space: nowrap;
    /* Never so narrow that a button is out of reach. */
    overflow: auto hidden;
    scrollbar-width: none;
  }
  .strip::-webkit-scrollbar {
    display: none;
  }
  .say,
  .cache,
  .crumb,
  .tool {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
  }
  /* The shares are far apart, for what is said last must not give way at all before the rest has. */
  .say {
    flex: 0 1 auto;
  }
  .words.stopped {
    font-weight: 600;
  }
  .urgent .words {
    color: var(--urgent);
  }
  .cache {
    flex: none;
    color: var(--fg-muted);
  }
  .cache.cold {
    color: var(--cold);
  }
  .ui-count {
    font-size: var(--fs-count);
  }
  .ui-count.ui-solid {
    padding: 0 var(--sp-2);
    line-height: 21px;
  }
  .ui-count.quiet,
  .ui-count[data-phase='cold'] {
    font-size: inherit;
    font-weight: 400;
  }
  .ui-count.quiet {
    color: inherit;
  }
  .crumb {
    flex: 0 10000 auto;
    padding-left: var(--sp-3);
    border-left: 1px solid var(--border);
  }
  .folder {
    font-weight: 600;
  }
  /* Gives way long before the folder. */
  .branch {
    flex: 0 9 auto;
    color: var(--fg-muted);
  }
  /* Those there is no room for are on lines that are not shown. */
  .facts {
    flex: 0 100000000 auto;
    display: flex;
    flex-wrap: wrap;
    min-width: 0;
    height: var(--strip-h);
    margin-left: calc(-1 * var(--gap));
    overflow: hidden;
    color: var(--fg-muted);
  }
  /* So that the first of them is no exception. */
  .start {
    width: 0;
    height: var(--strip-h);
  }
  .fact {
    flex: none;
    max-width: 24ch;
    height: var(--strip-h);
    margin-left: var(--gap);
    line-height: var(--strip-h);
  }
  .fact.cold {
    max-width: none;
    color: var(--cold);
  }
  .actions {
    flex: none;
    display: flex;
    gap: var(--sp-1);
    margin-left: auto;
  }
  .icon {
    display: none;
  }

  @container (max-width: 1060px) {
    .branch {
      display: none;
    }
  }
  @container (max-width: 860px) {
    .explain,
    .label {
      display: none;
    }
  }
  @container (max-width: 720px) {
    .strip {
      --gap: var(--sp-2);
    }
  }
  @container (max-width: 640px) {
    .icon {
      display: inline-flex;
    }
    .actions .ui-btn {
      width: var(--control-h);
      padding: 0;
    }
    .actions .text {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
    }
    .strip,
    .actions .ui-btn {
      position: relative;
    }
  }
  @container (max-width: 400px) {
    .crumb {
      display: none;
    }
  }
  @container (max-width: 300px) {
    .cache.cold,
    .cache.cold .ui-count {
      flex: 0 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .words {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
    }
  }
</style>
