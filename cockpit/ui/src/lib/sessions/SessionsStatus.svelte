<script lang="ts">
  // What the Sessions view contributes to the shell's status bar: the counts, while something waits,
  // and the folder. It draws nothing itself; the items stay while another view is in front. Next and Return are a component of their own.
  import { untrack } from 'svelte';
  import { statusBar, type StatusItem } from '../shell/statusbar.svelte';
  import { workbench } from '../shell/workbench.svelte';
  import type { Standing } from './attention';
  import { displayText } from './format';
  import { sessionTab, type ByPointer, type SessionsStore } from './store.svelte';
  import { goTo } from './switcher-go';

  interface Props {
    store: SessionsStore;
  }
  let { store }: Props = $props();

  /** Opens the session after the one in front in `list`, so repeated clicks walk through them all. */
  function openNext(list: readonly Standing[], by: ByPointer = {}) {
    const at = list.findIndex((s) => sessionTab(s.id) === store.inFront);
    const next = list[(at + 1) % list.length];
    if (next) void goTo(store, by, () => store.openSession(next.id, { preview: true, ...by }));
  }

  /** The folder of what is in front. */
  const folder = $derived.by(() => {
    const tab = workbench.view !== 'sessions' || store.inFront === null ? null : store.selected;
    if (!tab) return '';
    return displayText(tab.kind === 'session' ? store.folderOf(tab.sessionId) : tab.pty.cwd);
  });

  let lastSignature = '';
  $effect(() => {
    const { waiting, running } = store.sections;
    const items: StatusItem[] = [];
    if (waiting.length) {
      items.push({
        id: 'waiting',
        text: `${waiting.length} waiting on you`,
        title: 'Sessions waiting for a reply or an approval. Click to open one.',
        glyph: waiting.some((s) => s.need === 'approval') ? 'approval' : 'turn',
        onclick: (by) => openNext(store.sections.waiting, by),
      });
    }
    if (waiting.length && running.length) {
      items.push({
        id: 'working',
        text: `${running.length} working`,
        title: 'Sessions where the agent is busy. Click to open one.',
        glyph: 'working',
        onclick: (by) => openNext(store.sections.running, by),
      });
    }
    if (folder) items.push({ id: 'folder', text: folder, title: `Folder: ${folder}`, mono: true, side: 'right' });
    const signature = items.map((i) => `${i.id}=${i.text}=${i.glyph}`).join('|');
    if (signature === lastSignature) return;
    lastSignature = signature;
    untrack(() => statusBar.set('sessions', items));
  });
  $effect(() => () => statusBar.clear('sessions'));
</script>
