<script lang="ts">
  // The approval guard: which keyboard jumps hold the keys of the terminal they go to.
  import type { Preferences } from '../../lib/preferences.svelte';
  import { GUARD_MODES, type GuardMode } from '../../lib/sessions/guard';
  import Choices from './Choices.svelte';

  interface Props {
    prefs: Preferences;
  }
  let { prefs }: Props = $props();

  const WORDS: Record<GuardMode, { label: string; note: string }> = {
    approval: {
      label: 'Into a session that needs your answer',
      note: 'Only when the agent reports that it is waiting for an answer. Where that is a guess, keys are not held.',
    },
    every: { label: 'Into any terminal', note: 'Also when the agent does not report it, at the cost of one more Enter each time.' },
    never: { label: 'Never', note: 'What you type after a jump goes to the program at once.' },
  };
  const options = GUARD_MODES.map((id) => ({ id, ...WORDS[id] }));
</script>

<section aria-labelledby="set-guard" data-testid="settings-guard">
  <h2 id="set-guard" tabindex="-1">Holding keys</h2>
  <p class="desc">
    A key meant for the session you left could answer a question in the one you arrive at. After a jump by keyboard, keys
    can be held: they are counted and dropped, and never sent later. To let keys through, pause for a moment and press
    Enter, which is not sent either, or click the terminal. A jump by mouse holds nothing.
  </p>
  <Choices legend="Hold keys after a jump by keyboard" testid="guard-mode" value={prefs.guard} {options} onchoose={(id) => prefs.setGuard(id)} />
</section>
