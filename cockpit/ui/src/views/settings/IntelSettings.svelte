<script lang="ts">
  // Where the Strategy & Intel view reads from. Each field is saved when it is left.
  import { intelView } from '../../lib/intel/store.svelte';
  import type { IntelViewPrefs } from '../../lib/intel/types';

  type TextField = 'charterPath' | 'scorecardsDir' | 'digestsDir' | 'driftRulesPath' | 'triggerHeadingPattern';

  const uid = $props.id();
  const prefs = $derived(intelView.prefs);

  function save(field: TextField, value: string): void {
    const patch: Partial<IntelViewPrefs> = {};
    patch[field] = value.trim() || undefined;
    void intelView.savePrefs(patch);
  }

  function saveWatchPaths(value: string): void {
    const paths = value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    void intelView.savePrefs({ driftWatchPaths: paths.length ? paths : undefined });
  }
</script>

{#snippet field(id: TextField, label: string, placeholder: string, hint: string)}
  <div>
    <label class="ui-label" for="{uid}-{id}">{label}</label>
    <input
      id="{uid}-{id}"
      class="ui-input mono"
      type="text"
      data-testid="intel-{id}"
      {placeholder}
      spellcheck="false"
      autocomplete="off"
      aria-describedby="{uid}-{id}-hint"
      value={prefs[id] ?? ''}
      onchange={(e) => save(id, e.currentTarget.value)}
    />
    <p id="{uid}-{id}-hint" class="hint">{hint}</p>
  </div>
{/snippet}

<section aria-labelledby="set-intel" data-testid="settings-intel">
  <h2 id="set-intel" tabindex="-1">Strategy &amp; Intel Paths</h2>
  <p class="desc">
    The files the Strategy &amp; Intel view shows. They are read on this computer only, and never sent to a model. Leave
    out what you do not have: its part of the view is hidden.
  </p>
  {@render field('charterPath', 'Charter file', '/path/to/charter.md', 'A Markdown file with your strategy, its freeze date and its triggers.')}
  {@render field('scorecardsDir', 'Scorecards folder', '/path/to/scorecards', 'Intel cards, as JSON or Markdown files.')}
  {@render field('digestsDir', 'Digests folder', '/path/to/digests', 'Markdown files, the newest shown first.')}
  {@render field('driftRulesPath', 'Drift rules file', '/path/to/drift-rules.json', 'A JSON file with what your documents have to agree on.')}
  <div>
    <label class="ui-label" for="{uid}-watch">Other files drift rules may read</label>
    <textarea
      id="{uid}-watch"
      class="ui-input mono"
      rows="3"
      data-testid="intel-driftWatchPaths"
      placeholder="/path/to/status.md"
      spellcheck="false"
      autocomplete="off"
      aria-describedby="{uid}-watch-hint"
      value={(prefs.driftWatchPaths ?? []).join('\n')}
      onchange={(e) => saveWatchPaths(e.currentTarget.value)}
    ></textarea>
    <p id="{uid}-watch-hint" class="hint">
      One path per line. A rule may already read the charter, the scorecards and digests folders, and the paths set in
      Launch Radar. A rule about any other file is reported as indeterminate.
    </p>
  </div>
  {@render field(
    'triggerHeadingPattern',
    'Trigger heading pattern',
    '(?i)^falsification\\s+triggers\\b',
    'Finds the charter heading whose section is shown as triggers. Empty uses the default.',
  )}
</section>

<style>
  .ui-input {
    width: 100%;
  }
  textarea.ui-input {
    display: block;
    height: auto;
    padding: var(--sp-2) 10px;
    resize: vertical;
  }
  .mono {
    font-family: var(--font-mono);
  }
  .hint {
    margin: var(--sp-1) 0 0;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
</style>
