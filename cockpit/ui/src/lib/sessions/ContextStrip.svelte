<script lang="ts">
  // One line over a terminal or transcript: what it wants, the time its cache has left, where it
  // is, and what can be done with it. Static facts are behind Details. Its height never changes.
  import { cacheWords, glyphOf, stateWords } from './attention';
  import { displayText, folderName, formatTokens, projectKey } from './format';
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
  const name = $derived(store.groups.find((g) => g.key === projectKey(folder))?.name ?? folderName(folder));
  const canResume = $derived(!tab.pty?.alive && summary !== null && store.resumeProfile(summary) !== null);
  const solid = $derived(standing !== null && store.solid?.id === standing.id && store.solid.where === 'strip');
  const detailsOpen = $derived(store.detailsFor === tab.key);
</script>

<div class="strip" data-testid="context-strip" data-tab-key={tab.key}>
  {#if standing}
    <span class="say">
      <StateGlyph glyph={glyphOf(standing)} urgent={standing.phase === 'last' && standing.burning} />
      <span class="ui-truncate" data-testid="strip-state">{stateWords(standing)}</span>
    </span>
    {#if standing.phase !== 'none'}
      <span class="ui-count" class:ui-solid={solid} data-phase={standing.phase} data-testid="strip-cache" title="Estimate, from the transcript">
        {cacheWords(standing, store.now)}
      </span>
      {#if standing.phase === 'cold' && standing.section !== null}
        <span class="cold ui-truncate">
          Next message re-sends {standing.atStake === null ? 'the whole context' : `${formatTokens(standing.atStake)} tokens`}
        </span>
      {/if}
    {/if}
  {:else}
    <span class="say"><StateGlyph glyph="terminal" /><span>Plain terminal</span></span>
  {/if}
  <span class="crumb">
    <span class="ui-truncate" title={displayText(folder)}>{name}</span>
    {#if summary?.gitBranch}<span class="ui-truncate ui-muted">{displayText(summary.gitBranch)}</span>{/if}
  </span>
  <span class="ui-spacer"></span>
  {#if standing && (standing.section === 'waiting' || standing.aside)}
    <button type="button" class="ui-btn small" onclick={() => store.setAside(standing.id, !standing.aside)}>
      {standing.aside ? 'Bring back' : 'Set aside'}
    </button>
  {/if}
  <button
    type="button"
    class="ui-btn small"
    aria-expanded={detailsOpen}
    title={`Details (${store.prefs.chord('details')})`}
    onclick={() => store.toggleDetails(tab.key)}
  >
    Details
  </button>
  {#if tab.pty?.alive}
    <button type="button" class="ui-btn small" onclick={() => onend(tab)}>
      {tab.kind === 'session' ? 'End session' : 'End terminal'}
    </button>
  {:else if tab.kind === 'session' && canResume}
    <button type="button" class="ui-btn small primary" onclick={() => onresume(tab.sessionId)}>Resume</button>
  {/if}
</div>

<style>
  .strip {
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    height: var(--strip-h);
    padding: 0 var(--sp-1) 0 var(--sp-3);
    background: var(--surface-0);
    white-space: nowrap;
    overflow: hidden;
  }
  .say,
  .crumb {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
  }
  .crumb {
    padding-left: var(--sp-3);
    border-left: 1px solid var(--border);
  }
  .cold {
    color: var(--cold);
  }
  .ui-btn {
    flex: none;
  }
  .ui-count {
    font-size: var(--fs-count);
  }
</style>
