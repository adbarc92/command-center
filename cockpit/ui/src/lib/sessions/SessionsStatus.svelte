<script lang="ts">
  // What the Sessions view contributes to the shell's status bar. It draws nothing itself; the
  // items stay while another view is in front. Next and Return are a component of their own.
  import { untrack } from 'svelte';
  import { statusBar, type StatusItem } from '../shell/statusbar.svelte';
  import type { Standing } from './attention';
  import { sessionTab, type SessionsStore } from './store.svelte';

  interface Props {
    store: SessionsStore;
  }
  let { store }: Props = $props();

  /** Opens the session after the one in front in `list`, so repeated clicks walk through them all. */
  function openNext(list: readonly Standing[]) {
    const at = list.findIndex((s) => sessionTab(s.id) === store.inFront);
    const next = list[(at + 1) % list.length];
    if (next) store.openSession(next.id, { preview: true, pointer: true });
  }

  let lastSignature = '';
  $effect(() => {
    const { waiting, running } = store.sections;
    const items: StatusItem[] = [];
    if (running.length) {
      items.push({
        id: 'working',
        text: `${running.length} working`,
        title: 'Sessions where the agent is busy. Click to open one.',
        tone: 'working',
        onclick: () => openNext(store.sections.running),
      });
    }
    if (waiting.length) {
      items.push({
        id: 'waiting',
        text: `${waiting.length} waiting on you`,
        title: 'Sessions waiting for a reply or an approval. Click to open one.',
        tone: 'waiting',
        onclick: () => openNext(store.sections.waiting),
      });
    }
    const signature = items.map((i) => `${i.id}=${i.text}`).join('|');
    if (signature === lastSignature) return;
    lastSignature = signature;
    untrack(() => statusBar.set('sessions', items));
  });
  $effect(() => () => statusBar.clear('sessions'));
</script>
