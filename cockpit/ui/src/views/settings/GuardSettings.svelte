<script lang="ts">
  // The approval guard: which keyboard jumps hold the keys of the terminal they go to.
  import type { Preferences } from '../../lib/preferences.svelte';
  import { GUARD_MODES, type GuardMode } from '../../lib/sessions/guard';

  interface Props {
    prefs: Preferences;
  }
  let { prefs }: Props = $props();

  const LABELS: Record<GuardMode, string> = {
    approval: 'Into a session that waits for an answer',
    every: 'Into any terminal',
    never: 'Never',
  };
</script>

<section aria-labelledby="set-guard" data-testid="settings-guard">
  <h2 id="set-guard">Holding keys</h2>
  <label class="ui-label" for="set-guard-mode">Hold keys after a keyboard jump</label>
  <select
    id="set-guard-mode"
    class="ui-select"
    data-testid="guard-mode"
    value={prefs.guard}
    onchange={(e) => prefs.setGuard(e.currentTarget.value as GuardMode)}
  >
    {#each GUARD_MODES as mode (mode)}<option value={mode}>{LABELS[mode]}</option>{/each}
  </select>
</section>
