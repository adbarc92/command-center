<script lang="ts">
  // How a Claude session shows, as a chat or in its terminal, and the mode a chat starts in.
  import { SHOW_AS, START_MODES, type Preferences, type ShowAs } from '../../lib/preferences.svelte';
  import type { PermissionMode } from '../../lib/sessions/chat-types';
  import Choices from './Choices.svelte';

  interface Props {
    prefs: Preferences;
  }
  let { prefs }: Props = $props();

  const WORDS: Record<ShowAs, { label: string; note: string }> = {
    chat: {
      label: 'Chat',
      note: 'Answer permissions and questions on cards, and write in a box. Ctrl+Shift+T switches one to its terminal.',
    },
    terminal: {
      label: 'Terminal',
      note: 'Type at any time, answer permission prompts, and use slash commands, just as in a terminal of your own.',
    },
  };
  const MODES: Record<PermissionMode, { label: string; note: string }> = {
    auto: { label: 'auto', note: 'Claude decides what needs your approval.' },
    plan: { label: 'plan', note: 'Claude plans first, and asks before it changes anything.' },
    default: { label: 'ask', note: 'Claude asks before each edit and command.' },
    acceptEdits: { label: 'accept edits', note: 'Edits go through; commands are asked about.' },
  };
  const options = SHOW_AS.map((id) => ({ id, ...WORDS[id] }));
  const modes = START_MODES.map((id) => ({ id, ...MODES[id] }));
</script>

<section aria-labelledby="set-open" data-testid="settings-open">
  <h2 id="set-open" tabindex="-1">Opening sessions</h2>
  <p class="desc">
    On Windows a Claude session shows as a chat, unless its launch profile passes arguments a chat cannot, or its folder is
    on another computer. Elsewhere, and where it cannot be a chat, “Chat” shows its conversation first.
  </p>
  <Choices legend="Show Claude sessions as" testid="show-as" value={prefs.showAs} {options} onchoose={(id) => prefs.setShowAs(id)} />
  <Choices
    legend="Start Claude sessions in"
    testid="start-mode"
    value={prefs.startMode}
    options={modes}
    onchoose={(id) => prefs.setStartMode(id)}
  />
</section>
