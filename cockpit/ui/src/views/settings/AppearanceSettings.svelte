<script lang="ts">
  // The theme: the system's, or one of the two whatever the system says.
  import { THEME_CHOICES, type Preferences, type ThemeChoice } from '../../lib/preferences.svelte';

  interface Props {
    prefs: Preferences;
  }
  let { prefs }: Props = $props();

  const LABELS: Record<ThemeChoice, string> = { system: 'Same as the system', dark: 'Dark', light: 'Light' };
</script>

<section aria-labelledby="set-appearance" data-testid="settings-appearance">
  <h2 id="set-appearance">Appearance</h2>
  <label class="ui-label" for="set-theme">Theme</label>
  <select
    id="set-theme"
    class="ui-select"
    data-testid="theme"
    value={prefs.theme}
    onchange={(e) => prefs.setTheme(e.currentTarget.value as ThemeChoice)}
  >
    {#each THEME_CHOICES as choice (choice)}<option value={choice}>{LABELS[choice]}</option>{/each}
  </select>
</section>
