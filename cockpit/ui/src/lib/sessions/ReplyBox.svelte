<script lang="ts">
  // The reply box at the foot of a conversation. How a reply is sent, and when Enter is not, is in
  // reply.ts. It never takes the keyboard by itself. What has been written outlives it, and is only
  // gone once Enter was written. Whatever goes wrong after the text went to the prompt brings up the
  // terminal with its keys held, so an Enter pressed once more cannot answer what is asked there.
  import { onDestroy, tick, untrack } from 'svelte';
  import { workbench } from '../shell/workbench.svelte';
  import { truncate } from './format';
  import { byPointer } from './guard';
  import { draftsOf, placeOf, replyText, sendReply, TEXT_MAX, textProblem, type Why } from './reply';
  import type { ByPointer, SessionsStore } from './store.svelte';
  import type { PtyInfo } from './types';

  interface Props {
    store: SessionsStore;
    /** Its tab. */
    key: string;
    /** The terminal the session runs in here. */
    pty: PtyInfo | null;
    /** Goes to it. */
    onterminal: (by: ByPointer) => void;
  }
  let { store, key, pty, onterminal }: Props = $props();

  const KEPT_CHARS = 300;
  const uid = $props.id();

  let root = $state<HTMLElement | null>(null);
  let field = $state<HTMLTextAreaElement | null>(null);
  let gone = false;
  onDestroy(() => (gone = true));

  const drafts = $derived(draftsOf(store));
  const ptyId = $derived(pty?.ptyId ?? null);
  /** As the store knows it now. */
  const host = $derived(store.ptys.find((p) => p.ptyId === ptyId) ?? null);
  const held = $derived(ptyId !== null && store.guardOf(ptyId) !== null);
  const own = $derived(ptyId !== null && store.runsOwnAgent(ptyId));
  const unsent = $derived(ptyId !== null && store.unsentOf(ptyId) !== null);
  const place = $derived(placeOf({ pty: host, own, held, live: [...store.live.values()] }));
  const asks = $derived(place === 'waiting' || place === 'unknown');

  const text = $derived(drafts.text(key));
  const note = $derived.by(() => {
    const saved = drafts.noteOf(key);
    return saved?.unsent && !unsent ? null : saved;
  });
  const problem = $derived(textProblem(text));
  const sending = $derived(ptyId !== null && drafts.sending.has(ptyId));
  const canSend = $derived(place === 'idle' && !problem && !sending);
  /** The last one was sent, and nothing has been written since. */
  let sent = $state(false);

  // What was written for this terminal when it ran another session.
  $effect.pre(() => {
    const [to, from] = [key, ptyId];
    untrack(() => {
      if (from !== null) drafts.follow(to, from, (other) => !!store.viewOf(other)?.pty?.alive);
      sent = false;
    });
  });

  const hint = $derived.by((): string | null => {
    if (place === 'held') return 'Keys are held in the terminal. Let them through there before you send this.';
    if (problem === 'command') return 'A text that begins with / or ! opens menus. Use the terminal for it.';
    if (problem === 'long') {
      const n = replyText(text).length.toLocaleString('en');
      return `This is too long to send from here: ${n} of at most ${TEXT_MAX.toLocaleString('en')} characters.`;
    }
    if (place === 'busy') return 'You can send this when the agent has finished.';
    if (place === 'waiting') return 'The agent waits for an answer in its terminal.';
    if (place === 'unknown' && !own) return 'This agent was started by hand in a shell, so it is answered there.';
    if (place === 'unknown') return 'What the agent is doing is not known here.';
    return null;
  });
  // Not the comings and goings of an agent nobody is writing to.
  const said = $derived([note?.text, text ? hint : null, sending ? 'Sending…' : sent ? 'Sent.' : null].filter(Boolean).join(' '));

  // ── sending ────────────────────────────────────────────────────────────────
  const KEPT: Partial<Record<Why, string>> = {
    busy: 'The agent has gone to work.',
    waiting: 'The agent waits for an answer in its terminal.',
    unknown: 'What the agent is doing is not known.',
    held: 'The keys of the terminal are held.',
    unsent: 'Something else went to its prompt in between.',
    late: 'It could not be found out in time what the agent is doing.',
    changed: 'The agent has been at work in between.',
    terminal: 'The terminal is still taking something else.',
    write: 'The terminal did not take the text in time.',
  };
  const UNSENT = "There may be unsent text in the terminal's prompt. Send or clear it there first.";
  const IN_PROMPT = 'The text is in the terminal’s prompt, unless it has been sent there, and kept here; sent again from here it may be there twice.';

  /** The button is out of use while it is sent, and would leave the keyboard nowhere. */
  function sendFromButton() {
    void send();
    field?.focus();
  }

  const isShown = (of: string) =>
    store.active && !store.history && store.tabGroups.some((g) => g.selected?.key === of) && store.shownView(of) === 'conversation';
  const shown = $derived(isShown(key));
  /** Counts changes of what is on screen here: who has left and come back has left. */
  let changes = 0;
  $effect(() => {
    void [key, ptyId, host?.sessionId, shown];
    return () => changes++;
  });

  async function send() {
    if (!canSend || ptyId === null || !host?.sessionId) return;
    const from = { key, ptyId, text, changes };
    /** The conversation it is sent from is on screen, and has been all along. */
    const still = () => isShown(from.key) && changes === from.changes;
    sent = false;
    // That an earlier one is in the prompt stays so.
    if (!note?.keeps) drafts.note(key, null);
    const outcome = await sendReply(store, { ptyId, sessionId: host.sessionId, text, still });

    if (outcome.kind === 'sent') {
      drafts.sent(from.key, from.text);
      if (!gone && key === from.key) sent = true;
    } else if (outcome.kind === 'kept') {
      if (outcome.why === 'under-way') return;
      const keeps = noteKeeps(from.key);
      const why = outcome.why === 'unsent' ? UNSENT : `Not sent. ${KEPT[outcome.why] ?? ''}`;
      drafts.note(from.key, { text: `${why} ${keeps ? IN_PROMPT : 'Your text is kept.'}`, keeps, unsent: outcome.why === 'unsent' && !keeps });
    } else if (outcome.kind === 'gone') {
      const alive = store.ptys.some((p) => p.ptyId === from.ptyId && p.alive);
      if (outcome.pasted && alive) {
        drafts.note(from.key, { text: `Not sent: this was left before Enter was pressed. ${IN_PROMPT}`, keeps: true });
      } else if (!noteKeeps(from.key)) {
        const why = alive ? 'this was left before it was.' : 'the process has ended.';
        drafts.note(from.key, { text: `Not sent: ${why} Your text is kept.`, keeps: false });
      }
    } else {
      const words =
        outcome.why === 'enter'
          ? `Enter was pressed, but it is not known whether the terminal took it. ${IN_PROMPT}`
          : outcome.why === 'write'
            ? `Not sent. ${KEPT.write} Enter was not pressed. The text may be in its prompt, and is kept here.`
            : `Not sent. ${KEPT[outcome.why] ?? ''} Enter was not pressed. ${IN_PROMPT}`;
      drafts.note(from.key, { text: words, keeps: true });
      if (!still()) return;
      // Nobody chose to come here, not even with the mouse: the next key is not meant for what is here.
      store.holdKeys(from.ptyId);
      if (!isFloating()) onterminal({ pointer: false });
    }
  }

  /** Something is open over the view, and has the keyboard. */
  const isFloating = () => workbench.blocked || document.querySelector('[role="dialog"], [role="menu"]') !== null;

  const noteKeeps = (of: string) => drafts.noteOf(of)?.keeps ?? false;

  function write(value: string) {
    sent = false;
    if (ptyId !== null) drafts.write(key, ptyId, value);
  }

  function clear() {
    write('');
    field?.focus();
  }

  // ── the keyboard ───────────────────────────────────────────────────────────
  /** An Enter that went down somewhere else and has not been let go of: however it gets here, it sends nothing. */
  let strangeEnter = false;

  function onwindowkeydown(event: KeyboardEvent) {
    // macOS says nothing of a key let go of while Command is down.
    if (event.key !== 'Enter' || event.repeat || event.metaKey) return;
    if (!root?.contains(event.target as Node)) strangeEnter = true;
  }
  function onwindowkeyup(event: KeyboardEvent) {
    if (event.key === 'Enter') strangeEnter = false;
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      leave();
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
    event.preventDefault();
    if (!event.repeat && !strangeEnter) void send();
  }

  /** A button is pressed by Enter, also by one that is held down. */
  function onbuttonkey(event: KeyboardEvent) {
    if (event.key === 'Enter' && (event.repeat || strangeEnter)) event.preventDefault();
  }

  function leave() {
    const attr = '[data-conversation-scroll]';
    for (let el: HTMLElement | null = root; el; el = el.parentElement) {
      const scroller = el.matches(attr) ? el : el.querySelector<HTMLElement>(attr);
      if (scroller) return scroller.focus({ preventScroll: true });
    }
    field?.blur();
  }

  // Where the box cannot be used any more, the keyboard must not be left to what stands in its place.
  const usable = $derived(place === 'idle' || place === 'busy');
  $effect.pre(() => {
    if (usable) return;
    untrack(() => {
      if (!field || document.activeElement !== field) return;
      void tick().then(() => {
        const now = document.activeElement;
        if (!gone && (!now || now === document.body || now === field)) leave();
      });
    });
  });

  // ── its size ───────────────────────────────────────────────────────────────
  function fit() {
    if (!field) return;
    field.style.height = 'auto';
    field.style.height = `${field.scrollHeight}px`;
  }
  $effect(() => {
    void text;
    fit();
  });
  $effect(() => {
    if (!field || typeof ResizeObserver === 'undefined') return;
    let width = field.clientWidth;
    const observer = new ResizeObserver(() => {
      if (!field || field.clientWidth === width) return;
      width = field.clientWidth;
      fit();
    });
    observer.observe(field);
    return () => observer.disconnect();
  });
</script>

<svelte:window onkeydowncapture={onwindowkeydown} onkeyupcapture={onwindowkeyup} onblur={() => (strangeEnter = false)} />

{#if place !== 'none'}
  <div class="reply" data-testid="reply-box" data-place={place} bind:this={root}>
    {#if note}
      <div class="line">
        <p data-testid="reply-note">{note.text}</p>
        {#if !asks && (unsent || place === 'held')}
          <button type="button" class="ui-btn small" onkeydown={onbuttonkey} onclick={(e) => onterminal({ pointer: byPointer(e) })}>
            Show terminal
          </button>
        {/if}
        {#if note.keeps && !asks}
          <button type="button" class="ui-btn ghost small" disabled={sending} onclick={clear}>Clear the draft</button>
        {/if}
      </div>
    {/if}
    {#if asks}
      <div class="box">
        <div class="kept">
          <p>{hint}{held ? ' Its keys are held.' : ''}</p>
          {#if text.trim()}
            <p class="draft" data-testid="reply-kept"><span class="ui-sr">Your draft is kept:</span> {truncate(text.trim(), KEPT_CHARS)}</p>
          {/if}
        </div>
        <button type="button" class="ui-btn primary" onkeydown={onbuttonkey} onclick={(e) => onterminal({ pointer: byPointer(e) })}>
          Answer in terminal
        </button>
      </div>
    {:else}
      <div class="box">
        <textarea
          bind:this={field}
          data-reply
          rows="1"
          aria-label="Reply to the agent"
          aria-describedby="{uid}-hint"
          placeholder="Reply to the agent"
          spellcheck="true"
          value={text}
          disabled={place === 'held'}
          oninput={(e) => write(e.currentTarget.value)}
          {onkeydown}
        ></textarea>
        <button type="button" class="ui-btn primary" disabled={!canSend} onkeydown={onbuttonkey} onclick={sendFromButton}>
          {sending ? 'Sending…' : 'Send'}
        </button>
      </div>
      <p class="hint" id="{uid}-hint" data-testid="reply-hint">{hint ?? ''}</p>
    {/if}
    <!-- Always there: what appears together with its words is often not read out. -->
    <p class="ui-sr" role="status" aria-live="polite" data-testid="reply-said">{said}</p>
  </div>
{/if}

<style>
  .reply {
    position: relative;
    flex: none;
    box-sizing: border-box;
    width: 100%;
    max-width: var(--talk-w);
    margin: 0 auto;
    padding: 0 var(--gutter) var(--sp-3);
  }
  .box {
    display: flex;
    align-items: flex-end;
    gap: var(--sp-2);
    min-width: 0;
    min-height: var(--reply-min-h);
    box-sizing: border-box;
    padding: var(--reply-pad);
    border: 1px solid var(--reply-border);
    border-radius: var(--reply-radius);
    background: var(--reply-bg);
    box-shadow: var(--composer-shadow);
    transition:
      border-color var(--dur-fast) var(--ease-out),
      box-shadow var(--dur-fast) var(--ease-out);
  }
  .box:focus-within {
    border-color: var(--accent);
    box-shadow: var(--composer-shadow), 0 0 0 3px var(--focus-ring);
  }
  textarea {
    flex: 1;
    min-width: 0;
    align-self: center;
    box-sizing: border-box;
    max-height: min(30vh, 15em);
    padding: 0;
    border: 0;
    background: transparent;
    font: inherit;
    font-size: var(--fs-read);
    line-height: var(--lh-read);
    color: var(--fg);
    resize: none;
    overflow-y: auto;
  }
  textarea:focus-visible {
    outline: none;
  }
  .box:has(textarea:focus-visible) {
    outline: 1px solid var(--accent);
  }
  textarea::placeholder {
    color: var(--fg-muted);
  }
  textarea:disabled {
    color: var(--fg-muted);
  }
  .kept {
    flex: 1;
    min-width: 0;
    align-self: center;
    font-size: var(--fs-md);
  }
  .kept p,
  .line p,
  .hint {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .draft {
    max-height: 4.5em;
    overflow: hidden;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
    white-space: pre-wrap;
  }
  .line {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: var(--sp-1) 0 var(--sp-2);
    font-size: var(--fs-sm);
    color: var(--st-waiting);
  }
  .hint {
    padding-top: var(--sp-1);
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  .hint:empty {
    padding: 0;
  }
</style>
