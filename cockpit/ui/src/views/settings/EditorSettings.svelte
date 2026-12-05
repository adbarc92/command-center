<script lang="ts">
  // What opens a file named in a terminal or a conversation (`config.editor`, `open_in_editor`).
  import { appConfig } from '../../lib/config.svelte';
  import { platformOf } from '../../lib/sessions/keys';
  import type { EditorPreset } from '../../lib/sessions/types';
  import Choices from './Choices.svelte';

  const OPTIONS: { id: EditorPreset; label: string; note?: string }[] = [
    { id: 'vscode', label: 'VS Code', note: 'Opens right at the line and column the link points to.' },
    { id: 'cursor', label: 'Cursor', note: 'Opens at the line and column too.' },
    { id: 'notepadpp', label: 'Notepad++', note: 'Opens at the line and column too.' },
    { id: 'notepad', label: 'Notepad', note: 'Opens the file at its top.' },
    { id: 'folder', label: 'Show in folder', note: 'Opens the folder with the file picked out, and nothing else.' },
  ];

  const chosen = $derived(appConfig.value.editor?.preset);
  // A program of your own can be set in the config file; it is kept, and shown, but not made here.
  const options = $derived(
    chosen === 'custom'
      ? [...OPTIONS, { id: 'custom' as const, label: `Your own: ${appConfig.value.editor?.program || 'no program set'}`, note: 'Set in the config file.' }]
      : OPTIONS,
  );

  function choose(preset: EditorPreset) {
    appConfig.update((draft) => {
      draft.editor = preset === 'custom' && draft.editor ? draft.editor : { preset };
    });
  }
</script>

<section aria-labelledby="set-editor" data-testid="settings-editor">
  <h2 id="set-editor" tabindex="-1">Opening files</h2>
  <p class="desc">
    {platformOf() === 'mac' ? 'Cmd' : 'Ctrl'}+click a path in a terminal, or click a link to a file in a conversation, to
    open it with the program you pick below. Files are only ever opened for reading and editing, never run. If that
    program isn't on this computer, you'll see the file in its folder instead.
  </p>
  <Choices legend="Open files with" testid="editor-choice" value={chosen ?? 'vscode'} {options} onchoose={choose} />
</section>
