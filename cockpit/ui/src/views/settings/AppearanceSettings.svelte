<script lang="ts">
  // The theme: the system's, or one of the two whatever the system says. The colours, and how much room
  // things take.
  import { DENSITIES, THEME_CHOICES, type Density, type Preferences, type ThemeChoice } from '../../lib/preferences.svelte';
  import { theme } from '../../lib/shell/theme.svelte';
  import Choices from './Choices.svelte';
  import PaletteChoice from './PaletteChoice.svelte';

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

  const DENSITY_LABELS: Record<Density, string> = { comfortable: 'Comfortable', compact: 'Compact' };
  const DENSITY_NOTES: Record<Density, string> = {
    comfortable: 'Larger text, with room around it.',
    compact: 'Smaller text, and more on screen at once.',
  };
  const densities = DENSITIES.map((id) => ({ id, label: DENSITY_LABELS[id], note: DENSITY_NOTES[id] }));
</script>

<section aria-labelledby="set-appearance" data-testid="settings-appearance">
  <h2 id="set-appearance" tabindex="-1">Appearance</h2>
  <Choices legend="Theme, also of the terminals" testid="theme" value={prefs.theme} {options} onchoose={(id) => prefs.setTheme(id)} />
  <PaletteChoice value={prefs.palette} onchoose={(id) => prefs.setPalette(id)} />
  <Choices legend="Text and spacing. The text in terminals stays the same size" testid="density" value={prefs.density} options={densities} onchoose={(id) => prefs.setDensity(id)} />
</section>

<style>
  section > :global(fieldset + fieldset) {
    margin-top: var(--sp-2);
  }
</style>
