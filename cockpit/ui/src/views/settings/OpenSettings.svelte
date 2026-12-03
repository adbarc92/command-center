<script lang="ts">
  // What a session that runs here shows first: its terminal or its conversation.
  import { OPEN_IN, type OpenIn, type Preferences } from '../../lib/preferences.svelte';
  import Choices from './Choices.svelte';

  interface Props {
    prefs: Preferences;
  }
  let { prefs }: Props = $props();

  const WORDS: Record<OpenIn, { label: string; note: string }> = {
    terminal: {
      label: 'Terminal',
      note: 'Type at any time, answer permission prompts, and use slash commands, just as in a terminal of your own.',
    },
    conversation: {
      label: 'Conversation',
      note: 'Easier to read. A new session starts in its terminal; once it has answered, “Show conversation” is offered.',
    },
  };
  const options = OPEN_IN.map((id) => ({ id, ...WORDS[id] }));
</script>

<section aria-labelledby="set-open" data-testid="settings-open">
  <h2 id="set-open" tabindex="-1">Opening sessions</h2>
  <p class="desc">
    A session that runs in this app can show its terminal or its conversation. This is what resumed sessions, and those
    still running when the app opens, show first. Switching one with “Show conversation” or “Show terminal” is remembered
    for that session.
  </p>
  <Choices legend="Open sessions in" testid="open-in" value={prefs.openIn} {options} onchoose={(id) => prefs.setOpenIn(id)} />
</section>
