<script lang="ts">
  // External sources (O5): feed files that programs outside Vantage write about their own sessions
  // and work. Only the operator adds one, through the file picker; each has its own switches. The
  // whole feature is one setting, on by default. The list itself lives in `external-sources.json`,
  // written by Rust alone; this view changes it only through those commands.
  import { onMount } from 'svelte';
  import { displayText, relativeTime } from '../../lib/sessions/format';
  import type { Preferences } from '../../lib/preferences.svelte';
  import { externalSources, type ExternalSources } from '../../lib/external/store.svelte';
  import { PROBLEM_WORDS, type SourceEntry } from '../../lib/external/types';

  interface Props {
    prefs: Preferences;
    external?: ExternalSources;
  }
  let { prefs, external = externalSources }: Props = $props();

  const uid = $props.id();
  let adding = $state(false);
  let now = $state(Date.now());

  onMount(() => {
    void external.loadEntries();
    const timer = setInterval(() => (now = Date.now()), 5_000);
    return () => clearInterval(timer);
  });

  async function add() {
    adding = true;
    await external.add();
    adding = false;
  }

  function rename(entry: SourceEntry, input: HTMLInputElement) {
    const label = input.value.trim();
    if (label && label !== entry.label) void external.set(entry.key, { label });
    else input.value = entry.label;
  }

  function stateOf(entry: SourceEntry): string {
    if (!entry.enabled) return 'Off.';
    const shown = external.feeds.find((f) => f.key === entry.key);
    if (!shown) return external.running ? 'Reading…' : 'Not read while external sources are off.';
    const parts: string[] = [];
    if (shown.problem) parts.push(PROBLEM_WORDS[shown.problem] + (shown.feed ? ' Showing the last items read.' : ''));
    const feed = shown.feed;
    if (feed) {
      parts.push(`${feed.items.length.toLocaleString()} item${feed.items.length === 1 ? '' : 's'}, updated ${relativeTime(feed.updatedMs, now)}.`);
      if (feed.skipped) parts.push(`${feed.skipped.toLocaleString()} left out for breaking the contract.`);
      if (feed.overLimit) parts.push(`${feed.overLimit.toLocaleString()} past the first 500 not read.`);
      parts.push(`Calls itself ${displayText(feed.sourceName)}.`);
    }
    return parts.join(' ');
  }
</script>

<section aria-labelledby="set-external" data-testid="settings-external">
  <h2 id="set-external" tabindex="-1">External sources</h2>
  <p class="desc">
    A program outside Vantage, such as an orchestrator, can show its sessions and work in the sidebar by writing a feed
    file. Vantage only reads the feed: it never runs anything from it, never goes online for it, and acts on an item only
    through what it already does (open a session it lists, start one in a folder you added, open a web link).
  </p>
  <div class="option">
    <input
      type="checkbox"
      id="{uid}-on"
      data-testid="external-on"
      checked={prefs.externalSources}
      onchange={(e) => prefs.setExternalSources(e.currentTarget.checked)}
    />
    <label for="{uid}-on">Show external sources</label>
  </div>

  <ul class="sources" data-testid="external-sources">
    {#each external.entries as entry (entry.key)}
      <li class="source" data-testid="external-source" data-source-key={entry.key}>
        <div class="line">
          <input
            class="ui-input label"
            aria-label="Label"
            value={entry.label}
            maxlength="60"
            disabled={!prefs.externalSources}
            onchange={(e) => rename(entry, e.currentTarget)}
          />
          <label class="switch">
            <input
              type="checkbox"
              data-testid="external-enabled"
              checked={entry.enabled}
              disabled={!prefs.externalSources}
              onchange={(e) => void external.set(entry.key, { enabled: e.currentTarget.checked })}
            />
            On
          </label>
          <label class="switch" title="Its waiting items show under Waiting on you and count in the tray, at most 5 rows and 1 in the count">
            <input
              type="checkbox"
              data-testid="external-attention"
              checked={entry.attention}
              disabled={!prefs.externalSources || !entry.enabled}
              onchange={(e) => void external.set(entry.key, { attention: e.currentTarget.checked })}
            />
            Ask for my attention
          </label>
          <button type="button" class="ui-btn small" data-testid="external-remove" onclick={() => void external.remove(entry.key)}>Remove</button>
        </div>
        <p class="note ui-truncate" title={displayText(entry.path)}>{displayText(entry.path)}</p>
        <p class="note" data-testid="external-state">{stateOf(entry)}</p>
      </li>
    {:else}
      <li class="note">No sources added.</li>
    {/each}
  </ul>
  <div>
    <button type="button" class="ui-btn" data-testid="external-add" disabled={!prefs.externalSources || adding} onclick={add}>
      Add source…
    </button>
  </div>
  {#if external.error || external.readError}
    <p class="error" role="alert" data-testid="external-error">{displayText((external.error ?? external.readError)!)}</p>
  {/if}
</section>

<style>
  .option,
  .line,
  .switch {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
  }
  .sources {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }
  .label {
    flex: 1;
    min-width: 0;
  }
  .switch {
    flex: none;
    gap: var(--sp-1);
  }
  .note {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  .error {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--st-error);
  }
</style>
