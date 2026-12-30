<script lang="ts">
  import { Button } from '../../ui';
  // Where a chat is written to. It always takes input, and starts nothing by itself: `onsend` opens
  // the channel where there is none. What is written here stays until it has been sent.
  import Square from '@lucide/svelte/icons/square';
  import { untrack } from 'svelte';
  import type { ChatChannel } from '../chat.svelte';
  import type { Delivery, PermissionMode } from '../chat-types';
  import { platformOf } from '../keys';
  import ModeChip from './ModeChip.svelte';
  import ModelPicker from './ModelPicker.svelte';
  import SlashPanel from './SlashPanel.svelte';
  import {
    APP_COMMANDS,
    appCommandOf,
    buildMenu,
    cacheCommands,
    cachedCommands,
    findCommand,
    NO_COMMANDS_TEXT,
    PANELS,
    type MenuItem,
    type PanelName,
    type SdkCommand,
  } from './slash';

  interface Props {
    channel: ChatChannel | null;
    cwd: string;
    onsend: (text: string, delivery?: Delivery) => Promise<void>;
    /** The mode a session starts in, shown while there is no channel. */
    startMode?: PermissionMode;
    /** While the agent works, Ctrl+Enter (Cmd+Enter on macOS) and Queue hold a message for the end of the turn. */
    steering?: boolean;
    /** Display name of the agent in status hints ("Claude", "Neon", etc.). */
    agentName?: string;
    /** Session source id (`claude-code`, `antigravity`, ...) for the inline model picker. */
    providerSource?: string | null;
    /** Base URL of a local OpenAI-compatible model server, when the active profile targets one. */
    localBaseUrl?: string | null;
    /** Active or pre-selected model id for the inline model picker. */
    model?: string | null;
    /** Shows the inline model picker when provided. */
    onselectmodel?: (model: string) => void;
    /** Opens Vantage's native Spinoff dialog when `/spinoff` (or `/spawn`) is run. */
    onspinoff?: (initialGoal: string) => void;
    /** Opens the Wrap & Roll dialog when `/wrap` (or `/roll`) is run. */
    onwrap?: (initialFocus: string) => void;
    text?: string;
  }
  let {
    channel,
    cwd,
    onsend,
    startMode = 'auto',
    steering = true,
    agentName = 'Claude',
    providerSource = null,
    localBaseUrl = null,
    model = null,
    onselectmodel,
    onspinoff,
    onwrap,
    text = $bindable(''),
  }: Props = $props();

  const uid = $props.id();
  let field = $state<HTMLTextAreaElement | null>(null);
  let list = $state<HTMLElement | null>(null);
  let note = $state<string | null>(null);
  let sending = $state(false);
  let panel = $state<PanelName | null>(null);
  let dismissed = $state(false);
  let active = $state(0);

  const busy = $derived(channel !== null && channel.status !== 'idle');
  const queues = $derived(busy && steering);
  const mac = platformOf() === 'mac';
  const queueKey = mac ? 'Cmd+Enter' : 'Ctrl+Enter';
  const readWhen = $derived.by(() => {
    if (!busy) return '';
    // An ACP agent takes no message during a turn: the helper holds each one until it ends.
    if (channel?.adapter === 'acp') return `${agentName} will read this after this turn · Esc: stop`;
    return queues
      ? `Enter: ${agentName} reads it after its current step · ${queueKey}: after this turn · Esc: stop`
      : `${agentName} will read this after its current step`;
  });
  const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

  // ── the menu ───────────────────────────────────────────────────────────────
  const typing = $derived(!dismissed && /^\/\S*$/.test(text));
  let loaded = $state.raw<{ cwd: string; commands: SdkCommand[] } | null>(null);
  const commands = $derived.by(() => {
    if (loaded?.cwd === cwd) return loaded.commands;
    void typing;
    return cachedCommands(cwd);
  });
  /** What runs each app-level command, by its name in `APP_COMMANDS`. One with nothing here is off. */
  const appActions = $derived<Record<string, ((rest: string) => void) | undefined>>({ spinoff: onspinoff, wrap: onwrap });
  const appCommands = $derived(APP_COMMANDS.filter(({ name }) => appActions[name]));
  const items = $derived(typing ? buildMenu(commands, text, appCommands) : []);
  const menu = $derived(typing && (items.length > 0 || commands === null));

  async function load(from: ChatChannel, folder: string) {
    try {
      const answer = await from.query('supportedCommands');
      if (!Array.isArray(answer)) return;
      cacheCommands(folder, answer as SdkCommand[]);
      loaded = { cwd: folder, commands: answer as SdkCommand[] };
    } catch {
      // The commands kept for the folder stay.
    }
  }
  // When a channel appears, and again each time the menu is asked for (`oninput`).
  $effect(() => {
    const [from, folder] = [channel, cwd];
    if (from) untrack(() => void load(from, folder));
  });

  $effect(() => {
    list?.querySelectorAll('[role="option"]')[active]?.scrollIntoView?.({ block: 'nearest' });
  });

  /** Shows a built-in's panel, such as `/model`'s. */
  export function openPanel(name: string) {
    if (channel) panel = PANELS[name];
    else note = `Send a message first to use ${name}.`;
  }
  function closePanel() {
    panel = null;
    field?.focus();
  }

  function choose(item: MenuItem) {
    if (item.kind === 'unavailable') return;
    if (item.kind === 'app') {
      write('');
      appActions[item.name.slice(1)]?.('');
      return;
    }
    if (item.kind === 'send' && text !== item.name) return write(`${item.name} `);
    if (item.kind === 'panel') {
      write('');
      openPanel(item.name);
    } else if (!sending) {
      write('');
      void send(item.name);
    }
  }

  // ── writing and sending ────────────────────────────────────────────────────
  function write(value: string) {
    text = value;
    note = null;
    dismissed = false;
    active = 0;
  }

  function oninput(value: string) {
    const was = typing;
    write(value);
    if (!was && typing && channel) void load(channel, cwd);
  }

  function submit(delivery?: Delivery) {
    const value = text.trim();
    if (!value || sending) return;
    const name = /^\/\S*/.exec(value)?.[0] ?? '';
    const runApp = appActions[appCommandOf(commands, name) ?? ''];
    if (Object.hasOwn(PANELS, name)) {
      write('');
      openPanel(name);
    } else if (runApp) {
      const rest = value.slice(name.length).trim();
      write('');
      runApp(rest);
    } else if (findCommand(commands, name)?.kind === 'unavailable') {
      note = `${name} is not in chat yet.`;
    } else {
      write('');
      void send(value, delivery);
    }
  }

  async function send(value: string, delivery?: Delivery) {
    if (sending) return;
    sending = true;
    try {
      await (delivery ? onsend(value, delivery) : onsend(value));
    } catch (error) {
      text = [value, text].filter(Boolean).join('\n\n');
      note = `Not sent: ${said(error)}`;
    } finally {
      sending = false;
    }
  }

  // Messages that will not run come back, ahead of what has been written since.
  $effect(() => {
    const from = channel;
    if (!from?.requeued.length) return;
    untrack(() => {
      text = [...from.requeued, text].filter(Boolean).join('\n\n');
      from.requeued = [];
    });
  });

  $effect(() => {
    void channel;
    untrack(() => (panel = null));
  });

  function setMode(mode: PermissionMode) {
    note = null;
    channel?.setMode(mode).catch((error) => (note = `The mode was not changed: ${said(error)}`));
  }

  function interrupt() {
    channel?.interrupt().catch((error) => (note = `Not interrupted: ${said(error)}`));
  }

  // ── the keyboard ───────────────────────────────────────────────────────────
  function onkeydown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return;
    const plain = !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
    const item = menu ? items[active] : undefined;
    if (event.key === 'Escape') {
      if (menu) dismissed = true;
      else if (panel) closePanel();
      else if (busy) interrupt();
      else return;
      event.stopPropagation();
    } else if (item && plain && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      active = (active + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
    } else if (item && plain && event.key === 'Tab') {
      if (item.kind !== 'unavailable') write(`${item.name} `);
    } else if (plain && event.key === 'Enter') {
      if (!event.repeat) {
        if (item) choose(item);
        else submit();
      }
    } else if (
      steering &&
      !menu &&
      event.key === 'Enter' &&
      (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
      !event.shiftKey &&
      !event.altKey
    ) {
      // While the agent works it waits for the end of the turn; while it is idle it is sent.
      if (!event.repeat) submit(queues ? 'queue' : undefined);
    } else return;
    event.preventDefault();
  }
</script>

<div class="composer" data-testid="composer">
  {#if panel && channel}
    {#key panel}
      <SlashPanel {panel} {channel} {localBaseUrl} onclose={closePanel} />
    {/key}
  {/if}
  {#if menu}
    <div class="menu">
      <div id="{uid}-menu" role="listbox" aria-label="Commands" bind:this={list}>
        {#each items as item, at (at)}
          <!-- The keyboard stays in the field, which moves through these. -->
          <!-- svelte-ignore a11y_click_events_have_key_events, a11y_interactive_supports_focus -->
          <div
            id="{uid}-option-{at}"
            class="option"
            role="option"
            aria-selected={at === active}
            aria-disabled={item.kind === 'unavailable'}
            onmousedown={(e) => e.preventDefault()}
            onclick={() => choose(item)}
          >
            <span class="name">{item.name}</span>
            <span class="what">{item.description}</span>
            {#if item.kind === 'unavailable'}<span class="not">not in chat yet</span>{/if}
          </div>
        {/each}
      </div>
      {#if commands === null}<p>{NO_COMMANDS_TEXT}</p>{/if}
    </div>
  {/if}
  <div class="box">
    <textarea
      bind:this={field}
      rows="1"
      aria-label="Message the agent"
      aria-controls={menu ? `${uid}-menu` : undefined}
      aria-activedescendant={menu && items.length ? `${uid}-option-${active}` : undefined}
      placeholder="Message the agent, or / for commands"
      spellcheck="true"
      value={text}
      oninput={(e) => oninput(e.currentTarget.value)}
      {onkeydown}
    ></textarea>
    <div class="actions">
      {#if onselectmodel}
        <ModelPicker
          {channel}
          {providerSource}
          {localBaseUrl}
          {model}
          onselect={onselectmodel}
          onerror={(message) => (note = `The model was not changed: ${message}`)}
        />
      {/if}
      <ModeChip mode={channel?.mode ?? startMode} disabled={!channel} onchange={setMode} />
      {#if busy}
        <Button variant="danger" class="stop"
          data-testid="stop"
          aria-label="Stop"
          title="Stop this turn (Esc)"
          onclick={() => (interrupt(), field?.focus())}
        >
          <Square size={12} aria-hidden="true" />Stop
        </Button>
      {/if}
      {#if queues}
        <Button
          data-testid="queue"
          title="Run it after this turn ({queueKey})"
          disabled={!text.trim() || sending}
          onclick={() => (submit('queue'), field?.focus())}>Queue</Button>
      {/if}
      <Button variant="primary" disabled={!text.trim() || sending} onclick={() => (submit(), field?.focus())}>
        {sending ? 'Sending…' : 'Send'}
      </Button>
    </div>
  </div>
  <p class="hint" role="status">
    {note ?? readWhen}
  </p>
</div>

<style>
  .composer {
    flex: none;
    box-sizing: border-box;
    width: 100%;
    max-width: var(--talk-w);
    margin: 0 auto;
    padding: 0 var(--gutter) var(--sp-3);
  }
  .box {
    display: flex;
    flex-wrap: wrap;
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
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 6px;
    margin-left: auto;
    max-width: 100%;
  }
  .box:focus-within {
    border-color: var(--accent);
    box-shadow: var(--composer-shadow), 0 0 0 3px var(--focus-ring);
  }
  textarea {
    flex: 1 1 180px;
    min-width: min(100%, 160px);
    align-self: center;
    box-sizing: border-box;
    field-sizing: content;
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
  .menu {
    margin-bottom: var(--sp-2);
    padding: var(--sp-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-pop);
    background: var(--surface-2);
    box-shadow: inset 0 1px 0 var(--surface-sheen), var(--shadow-pop);
    font-size: var(--fs-sm);
  }
  [role='listbox'] {
    max-height: min(40vh, 20em);
    overflow-y: auto;
  }
  .option {
    display: flex;
    gap: var(--sp-2);
    padding: 5px var(--sp-2);
    border-radius: var(--radius-sm);
    cursor: pointer;
    transition: background var(--dur-fast) var(--ease-out);
  }
  .option[aria-selected='true'] {
    background: var(--surface-3);
  }
  .option[aria-disabled='true'] {
    color: var(--fg-faint);
    cursor: default;
  }
  .what {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    color: var(--fg-muted);
  }
  .option[aria-disabled='true'] .what {
    color: inherit;
  }
  .not {
    flex: none;
  }
  .menu p,
  .hint {
    margin: 0;
    overflow-wrap: anywhere;
    color: var(--fg-muted);
  }
  .menu p {
    padding: var(--sp-1) var(--sp-2);
  }
  .hint {
    padding-top: var(--sp-1);
    font-size: var(--fs-sm);
  }
  .hint:empty {
    padding: 0;
  }
  :global(.ui-btn.stop) {
    flex: none;
  }
  :global(.ui-btn.stop) :global(svg) {
    fill: currentColor;
  }
</style>
