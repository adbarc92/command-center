<script lang="ts">
  // The theme: the system's, or one of the two whatever the system says.
  import { THEME_CHOICES, type Preferences, type ThemeChoice } from '../../lib/preferences.svelte';
  import { theme } from '../../lib/shell/theme.svelte';
  import Choices from './Choices.svelte';

  interface Props {
    prefs: Preferences;
  }
  let { prefs }: Props = $props();

  const LABELS: Record<ThemeChoice, string> = { system: 'Same as the system', dark: 'Dark', light: 'Light' };
  const options = $derived(
    THEME_CHOICES.map((id) => ({
      id,
      label: LABELS[id],
      note: id === 'system' ? `The system asks for ${theme.system} now.` : undefined,
    })),
  );
</script>

<section aria-labelledby="set-appearance" data-testid="settings-appearance">
  <h2 id="set-appearance" tabindex="-1">Appearance</h2>
  <Choices legend="Theme, also of the terminals" testid="theme" value={prefs.theme} {options} onchoose={(id) => prefs.setTheme(id)} />
</section>
