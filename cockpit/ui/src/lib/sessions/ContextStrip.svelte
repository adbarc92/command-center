<script lang="ts">
  // Over a terminal or transcript: where it is and what can be done with it; what it wants, the time
  // its cache has left, and what it has used. Under tabs it starts with the title. It is two lines, or
  // one where things are compact, and its height never changes. Static facts are behind Details.
  // With less room it gives way in order: the branch, what explains the countdown, the facts from the
  // last one on, the words on the buttons, the folder, the words of the state. The countdown and the
  // buttons always stay. A fact is there whole or not at all, by whether there is room for it.
  import Archive from '@lucide/svelte/icons/archive';
  import ArchiveRestore from '@lucide/svelte/icons/archive-restore';
  import CircleStop from '@lucide/svelte/icons/circle-stop';
  import GitBranch from '@lucide/svelte/icons/git-branch';
  import Info from '@lucide/svelte/icons/info';
  import MessagesSquare from '@lucide/svelte/icons/messages-square';
  import Play from '@lucide/svelte/icons/play';
  import Snowflake from '@lucide/svelte/icons/snowflake';
  import SquareTerminal from '@lucide/svelte/icons/square-terminal';
  import X from '@lucide/svelte/icons/x';
  import { cacheWords, glyphOf, stateWords } from './attention';
  import { lifetimeLabel } from './cache';
  import { displayText, formatCost, formatTokens } from './format';
  import { byPointer } from './guard';
  import ProfileBadge from './ProfileBadge.svelte';
  import StateGlyph from './StateGlyph.svelte';
  import type { SessionsStore, TabView } from './store.svelte';
  import { goTo } from './switcher-go';

  interface Props {
    store: SessionsStore;
    tab: TabView;
    /** Its title is over it already. */
    titled?: boolean;
    /** Ask to end a running terminal; the view confirms first. */
    onend: (tab: TabView) => void;
    onresume: (sessionId: string) => void;
  }
  let { store, tab, titled = false, onend, onresume }: Props = $props();

  const standing = $derived(tab.kind === 'session' ? store.standing(tab.sessionId) : null);
  const summary = $derived(tab.kind === 'session' ? tab.summary : null);
  const folder = $derived(tab.kind === 'session' ? store.folderOf(tab.sessionId) : tab.pty.cwd);
  const name = $derived(store.nameOfFolder(folder));
  const profile = $derived(tab.kind === 'session' ? store.profileOf(tab.sessionId) : null);
  const badge = $derived(tab.kind === 'session' ? store.badgeOf(tab.sessionId) : null);
  const canResume = $derived(!tab.pty?.alive && summary !== null && store.resumeProfile(summary) !== null);
  const solid = $derived(standing !== null && store.solid?.id === standing.id && store.solid.where === 'strip');
  const detailsOpen = $derived(store.detailsFor === tab.key);

  const view = $derived(store.shownView(tab.key));
  /** It has both. */
  const switches = $derived(tab.kind === 'session' && tab.pty !== null && (view === 'conversation' || store.canConverse(tab.key)));
  const offered = $derived(store.offersConversation(tab.key));
  /** Its terminal, which says so itself, is covered. */
  const endedUnseen = $derived(view === 'conversation' && tab.pty?.alive === false);

  function switchView(event: MouseEvent) {
    const by = { pointer: byPointer(event) };
    void goTo(store, by, () => store.setView(tab.key, view === 'terminal' ? 'conversation' : 'terminal', by));
  }
  function close(event: MouseEvent) {
    const by = { pointer: byPointer(event) };
    void goTo(store, by, () => store.closeTab(tab.key, by));
  }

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
    <div class="top">
      {#if !titled}<span class="title ui-truncate" dir="auto" data-testid="strip-title">{tab.title}</span>{/if}
      <span class="crumb">
        <span class="ui-truncate folder" title={displayText(folder)}>{name}</span>
        {#if summary?.gitBranch}
          <span class="branch"><GitBranch size={13} aria-hidden="true" /><span class="ui-truncate">{displayText(summary.gitBranch)}</span></span>
        {/if}
      </span>
      <span class="actions">
        {#if switches}
          {@const label = view === 'terminal' ? 'Show conversation' : 'Show terminal'}
          <button
            type="button"
            class="ui-btn small"
            class:ghost={!offered}
            class:primary={offered}
            title={`${label} (${store.prefs.chord('toggleView')})`}
            onclick={switchView}
          >
            <span class="icon">
              {#if view === 'terminal'}<MessagesSquare size={15} aria-hidden="true" />{:else}<SquareTerminal size={15} aria-hidden="true" />{/if}
            </span>
            <span class="text">{label}</span>
          </button>
        {/if}
        {#if standing && (standing.section === 'waiting' || standing.aside)}
          {@const label = standing.aside ? 'Bring back' : 'Set aside'}
          <button
            type="button"
            class="ui-btn small ghost"
            title={`${label} (${store.prefs.chord('setAside')})`}
            onclick={() => store.setAside(standing.id, !standing.aside)}
          >
            <span class="icon">{#if standing.aside}<ArchiveRestore size={15} aria-hidden="true" />{:else}<Archive size={15} aria-hidden="true" />{/if}</span>
            <span class="text">{label}</span>
          </button>
        {/if}
        <button
          type="button"
          class="ui-btn small ghost"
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
          <button type="button" class="ui-btn small ghost" title={`End ${what}. You are asked first.`} onclick={() => onend(tab)}>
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
        {#if endedUnseen}
          <button type="button" class="ui-btn small ghost" title="Close. The process has ended, and its output goes." onclick={close}>
            <span class="icon"><X size={15} aria-hidden="true" /></span>
            <span class="text">Close</span>
          </button>
        {/if}
      </span>
    </div>
    <div class="about">
      <span class="say" class:urgent class:ui-pill={standing?.section === 'waiting'} title={standing ? `${words}. ${standing.reason}` : words}>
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

      <span class="facts">
        <span class="start"></span>
        {#if cold}
          <span class="fact cold" data-testid="strip-resends"><span class="explain">next message</span> re-sends {resends} <span class="explain">at full price</span></span>
        {:else if standing && standing.phase === 'none' && summary && standing.section !== null && summary.cache === null}
          <span class="fact">No cache data</span>
        {/if}
        {#if summary && summary.contextTokens !== null && !cold}
          <span class="fact ui-num"><b>{formatTokens(summary.contextTokens)}</b> context</span>
        {/if}
        {#if summary && summary.totalCostUsd !== null}<span class="fact ui-num"><b>{formatCost(summary.totalCostUsd)}</b></span>{/if}
        {#if summary?.model && !cold}<span class="fact ui-truncate">{displayText(summary.model)}</span>{/if}
        {#if profile}
          <span class="fact tool">
            {#if badge}<ProfileBadge {badge} name={displayText(profile.label)} />{/if}
            <span class="ui-truncate" aria-hidden={badge ? true : undefined}>{displayText(profile.label)}</span>
          </span>
        {/if}
      </span>
    </div>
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
    position: relative;
    --gap: var(--sp-4);
    height: var(--strip-h);
    padding: 0 var(--sp-2) 0 var(--gutter);
    white-space: nowrap;
    /* Never so narrow that a button is out of reach. */
    overflow: auto hidden;
    scrollbar-width: none;
  }
  .strip::-webkit-scrollbar {
    display: none;
  }
  .top,
  .about {
    display: flex;
    align-items: center;
    gap: var(--gap);
    min-width: 0;
  }
  .top {
    height: var(--strip-top-h);
  }
  .about {
    height: var(--strip-facts-h);
    /* What it says ends where the seam does. */
    padding-right: calc(var(--gutter) - var(--sp-2));
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .say,
  .cache,
  .crumb,
  .branch,
  .tool {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
  }
  .branch {
    gap: 5px;
    color: var(--fg-muted);
  }
  .branch > :global(svg) {
    flex: none;
  }

  /* The title gives way to the folder, which is there whole as long as that leaves it half the line. */
  .title {
    flex: 0 1 auto;
    font-size: var(--fs-lg);
    font-weight: 600;
    color: var(--fg);
  }
  .crumb {
    flex: 0 0 auto;
    max-width: 60%;
    display: grid;
    grid-auto-flow: column;
    grid-template-columns: minmax(0, max-content) minmax(0, 1fr);
    gap: var(--sp-3);
    font-size: var(--fs-row);
  }
  .title + .crumb {
    max-width: 50%;
    color: var(--fg-muted);
  }
  .folder {
    font-weight: 500;
  }

  .say,
  .cache {
    flex: none;
  }
  .words.stopped {
    font-weight: 600;
  }
  .say.ui-pill :global(.ui-state) {
    color: inherit;
  }
  .say.ui-pill.urgent {
    background: var(--urgent-wash);
    color: var(--urgent);
  }
  .urgent .words {
    color: var(--urgent);
  }
  .cache.cold {
    color: var(--cold);
  }
  .ui-count.ui-solid {
    padding: 0 10px;
    line-height: 22px;
  }
  .ui-count.quiet,
  .ui-count[data-phase='cold'] {
    font-weight: 400;
  }
  .ui-count.quiet {
    color: inherit;
  }
  /* Those there is no room for are on lines that are not shown. */
  .facts {
    flex: 1 1 0;
    display: flex;
    flex-wrap: wrap;
    min-width: 0;
    height: var(--strip-facts-h);
    margin-left: calc(-1 * var(--gap));
    overflow: hidden;
  }
  /* So that the first of them is no exception. */
  .start {
    width: 0;
    height: var(--strip-facts-h);
  }
  .fact {
    flex: none;
    max-width: 28ch;
    height: var(--strip-facts-h);
    margin-left: var(--gap);
    line-height: var(--strip-facts-h);
  }
  .fact b {
    font-weight: 600;
    color: var(--fg);
  }
  .fact.cold {
    max-width: none;
    color: var(--cold);
  }
  .actions {
    flex: none;
    display: flex;
    gap: 2px;
    margin-left: auto;
  }
  /* A fill ends there too; words without one do by their own padding. */
  .actions .primary {
    margin: 0 calc(var(--gutter) - var(--sp-2)) 0 var(--sp-1);
  }
  .icon {
    display: none;
  }

  /* One line, the state first. The title is on the tab. */
  :global([data-density='compact']) .strip {
    display: flex;
    align-items: center;
    gap: var(--gap);
    --gap: var(--sp-3);
    padding-right: var(--sp-1);
  }
  :global([data-density='compact']) :is(.top, .about) {
    display: contents;
  }
  :global([data-density='compact']) .title {
    display: none;
  }
  :global([data-density='compact']) .say {
    order: 1;
  }
  :global([data-density='compact']) .cache {
    order: 2;
  }
  :global([data-density='compact']) .crumb {
    order: 3;
    flex: 0 1 auto;
    max-width: none;
    padding-left: var(--sp-3);
    border-left: 1px solid var(--border);
    font-size: var(--fs-md);
    color: var(--fg);
  }
  :global([data-density='compact']) .folder {
    font-weight: 600;
  }
  :global([data-density='compact']) .facts {
    order: 4;
    color: var(--fg-muted);
  }
  :global([data-density='compact']) .actions {
    order: 5;
  }
  :global([data-density='compact']) .ui-count:not(.quiet, [data-phase='cold']) {
    font-size: var(--fs-count);
  }
  :global([data-density='compact']) .cache {
    color: var(--fg-muted);
  }
  :global([data-density='compact']) .cache.cold {
    color: var(--cold);
  }

  @container (max-width: 1060px) {
    :global([data-density='compact']) .branch {
      display: none;
    }
    :global([data-density='compact']) .crumb {
      gap: 0;
    }
  }
  @container (max-width: 860px) {
    :global([data-density='compact']) :is(.explain, .label) {
      display: none;
    }
  }
  @container (max-width: 640px) {
    .icon {
      display: inline-flex;
    }
    .actions .ui-btn {
      position: relative;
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
    .words {
      max-width: 40cqi;
    }
  }
  @container (max-width: 620px) {
    .title + .crumb .branch {
      display: none;
    }
    .title + .crumb {
      gap: 0;
    }
  }
  @container (max-width: 520px) {
    .explain,
    .label {
      display: none;
    }
    .strip {
      --gap: var(--sp-3);
    }
  }
  @container (max-width: 400px) {
    :global([data-density='compact']) .crumb,
    .title + .crumb {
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
