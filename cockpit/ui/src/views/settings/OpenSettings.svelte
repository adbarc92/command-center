<script lang="ts">
  // How a Claude session shows, as a chat or in its terminal, the mode a chat starts in, and the
  // folder a new session starts in.
  import { SHOW_AS, START_MODES, type Preferences, type ShowAs } from '../../lib/preferences.svelte';
  import type { PermissionMode } from '../../lib/sessions/chat-types';
  import { errorText } from '../../lib/sessions/format';
  import Choices from './Choices.svelte';

  interface Props {
    prefs: Preferences;
    /** The native folder picker, opened in `startDir`; none until Sessions has started. */
    pickFolder?: (startDir?: string) => Promise<string | null>;
  }
  let { prefs, pickFolder }: Props = $props();

  const uid = $props.id();
  let browseError = $state<string | null>(null);

  async function browse() {
    if (!pickFolder) return;
    browseError = null;
    try {
      const picked = await pickFolder(prefs.defaultFolder || undefined);
      if (picked) prefs.setDefaultFolder(picked);
    } catch (err) {
      browseError = `Could not open the folder picker: ${errorText(err)}`;
    }
  }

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
  <div class="field">
    <label class="ui-label" for="{uid}-folder">Default folder for new sessions</label>
    <div class="line">
      <input
        id="{uid}-folder"
        class="ui-input mono"
        data-testid="default-folder"
        placeholder="None: the folder of what is in front, or the most recent one"
        spellcheck="false"
        autocomplete="off"
        aria-describedby="{uid}-folder-hint"
        value={prefs.defaultFolder}
        onchange={(e) => prefs.setDefaultFolder(e.currentTarget.value)}
      />
      <button type="button" class="ui-btn" disabled={!pickFolder} onclick={browse}>Browse…</button>
    </div>
    <p id="{uid}-folder-hint" class="hint">
      A new session starts here when nothing is open, and its Browse opens here.
    </p>
    {#if browseError}<p class="problem" role="alert">{browseError}</p>{/if}
  </div>
  <div class="field option">
    <input
      type="checkbox"
      id="{uid}-steering"
      data-testid="steering"
      checked={prefs.steering}
      aria-describedby="{uid}-steering-hint"
      onchange={(e) => prefs.setSteering(e.currentTarget.checked)}
    />
    <div>
      <label for="{uid}-steering">Queue messages while Claude works</label>
      <p id="{uid}-steering-hint" class="hint">
        In a chat, Enter sends a message that Claude reads after its current step. With this on, {prefs.platform === 'mac'
          ? 'Cmd+Enter'
          : 'Ctrl+Enter'} or Queue holds one until Claude has finished the turn.
      </p>
    </div>
  </div>
</section>

<style>
  .field {
    margin-top: var(--sp-3);
  }
  .option {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-2);
  }
  .option .hint {
    margin: 0;
  }
  .line {
    display: flex;
    gap: var(--sp-2);
  }
  .line .ui-input {
    flex: 1;
  }
  .hint,
  .problem {
    margin: var(--sp-1) 0 0;
    font-size: var(--fs-sm);
    color: var(--fg-subtle);
  }
  .problem {
    color: var(--st-error);
  }
</style>
