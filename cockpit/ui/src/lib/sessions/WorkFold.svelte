<script lang="ts">
  // What the agent ran, read and changed between two remarks: one line, and the calls behind it.
  // Everything in it is a text node. A question that was answered is a remark, so it is not folded.
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import CopyButton from './CopyButton.svelte';
  import { displayText } from './display';
  import { editDiff, firstLine, UNIT_PARTS, type TalkView } from './talk';
  import { workLabel, type ToolCall, type TurnItem } from './turns';
  import type { ToolKind } from './types';

  interface Props {
    item: Extract<TurnItem, { kind: 'work' }>;
    view: TalkView;
    /** Its turn goes on, so that a call may still get its result. */
    open: boolean;
    /** The agent works on it now. */
    going: boolean;
  }
  let { item, view, open: ongoing, going }: Props = $props();

  const MAX_TEXT = 20_000;
  const MAX_ANSWER = 600;
  const VERBS: Partial<Record<ToolKind, string>> = {
    command: '$', read: 'Read', edit: 'Edit', search: 'Search', web: 'Open', agent: 'Agent', question: 'Asked',
  };
  /** What can be copied. */
  const WHAT: Partial<Record<ToolKind, string>> = { command: 'command', read: 'file name', edit: 'file name', web: 'address' };

  const key = $derived(`f:${item.key}`);
  const open = $derived(view.open(key));
  const label = $derived(ongoing && item.calls.some(({ result }) => result === null) ? workLabel(item.calls, going) : item.label);
  const count = $derived(view.shown(key, item.calls.length));
  const hidden = $derived(item.calls.length - count);
  const shown = $derived(open ? item.calls.slice(-count) : []);
  const keys = $derived.by(() => {
    const seen = new Map<string, number>();
    return shown.map(({ id }, at) => {
      const name = id ?? `#${hidden + at}`;
      const n = seen.get(name) ?? 0;
      seen.set(name, n + 1);
      return `${n}:${name}`;
    });
  });
  const asked = $derived(
    item.calls.slice(-UNIT_PARTS).filter((c) => c.tool === 'question' && c.questions.length > 0 && (c.result !== null || !view.asking)),
  );

  const verb = (call: ToolCall) => VERBS[call.tool] ?? (displayText(call.name) || 'Tool');
  /** The command is on its line already. */
  function saysMore(call: ToolCall): boolean {
    if (call.tool !== 'command' || call.target === null) return call.input !== '';
    try {
      const input: unknown = JSON.parse(call.input);
      const values = typeof input === 'object' && input !== null ? Object.values(input) : [];
      return values.length !== 1 || values[0] !== call.target;
    } catch {
      return call.input !== '';
    }
  }
  /** By its own id, as the fold's first calls may drop out. */
  const detailKey = (i: number) => (item.calls[i].id === null ? `c:${i}:${item.key}` : `c::${item.calls[i].id}`);
  /** One alone needs no second click. */
  const isOpen = (i: number) => view.open(detailKey(i)) !== (item.calls.length === 1);
</script>

{#snippet text(value: string, label: string)}
  <!-- Told apart by a line between them, and by what they are called. -->
  <pre aria-label={label}>{value.length > MAX_TEXT ? value.slice(0, MAX_TEXT) : value}</pre>
  {#if value.length > MAX_TEXT}
    <p class="cut">Only the beginning is shown.</p>
  {/if}
{/snippet}

<div class="work" data-testid="fold">
  <button type="button" class="line" aria-expanded={open} onclick={() => view.toggle(key)}>
    <span class="chevron" class:open><ChevronRight size={14} aria-hidden="true" /></span>
    <span>{label}</span>
    {#if item.failed > 0}<span class="failed">{item.failed} failed</span>{/if}
  </button>

  {#if open}
    <div class="calls">
      {#if hidden > 0}
        <button type="button" class="ui-btn ghost small" onclick={() => view.more(key, item.calls.length)}>
          Show {Math.min(hidden, UNIT_PARTS)} more of the {hidden.toLocaleString('en')} before these
        </button>
      {/if}
      {#each shown as call, at (keys[at])}
        {@const i = hidden + at}
        {@const expanded = isOpen(i)}
        <div class="call" data-testid="call">
          <div class="head">
            <button type="button" class="what" aria-expanded={expanded} onclick={() => view.toggle(detailKey(i))}>
              <span class="verb" class:word={call.tool !== 'command'}>{verb(call)}</span>
              <span class="target ui-truncate">{displayText(call.target ?? '') || firstLine(call.input)}</span>
              {#if call.isError}
                <span class="failed">Failed</span>
              {:else if call.result === null}
                <span class="none">No result yet</span>
              {/if}
            </button>
            {#if call.target && WHAT[call.tool]}<CopyButton value={call.target} what={WHAT[call.tool]!} />{/if}
          </div>
          {#if expanded}
            {@const diff = call.tool === 'edit' ? editDiff(call.input) : null}
            <div class="detail">
              {#if call.tool === 'edit' && call.target}
                <!-- The conversation's own handling of links opens it in the editor. -->
                <a class="open" href="#open" data-file={call.target}>Open</a>
              {/if}
              {#if diff}
                <pre class="diff" aria-label="Change" data-testid="diff">{#each diff.lines as line, n (n)}<span data-sign={line.sign}>{line.sign} {line.text}</span>{/each}</pre>
                {#if diff.cut}
                  <p class="cut" data-testid="diff-cut">
                    Only the beginning of this change is shown.{#if call.target}{' '}Open shows the file as it is now.{/if}
                  </p>
                {/if}
              {:else if saysMore(call)}{@render text(call.input, 'Input')}{/if}
              {#if call.result}{@render text(call.result, 'Output')}{/if}
            </div>
          {:else if call.result && firstLine(call.result)}
            <div class="preview ui-truncate">{firstLine(call.result)}</div>
          {/if}
        </div>
      {/each}
    </div>
  {/if}

  {#each asked as call, i (i)}
    <div class="asked" data-testid="asked">
      {#each call.questions as question, q (q)}<p>{displayText(question.text)}</p>{/each}
      <p class="answer">{call.result === null ? 'No answer yet' : displayText(call.result.slice(0, MAX_ANSWER))}</p>
    </div>
  {/each}
</div>

<style>
  .work {
    min-width: 0;
  }
  .line {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 100%;
    margin-left: -6px;
    padding: 3px 10px 3px 6px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    font-size: var(--fs-sm);
    text-align: left;
    color: var(--fg-muted);
    cursor: pointer;
    transition: background var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
  }
  .line:hover {
    background: var(--surface-3);
    color: var(--fg);
  }
  .chevron {
    flex: none;
    display: inline-flex;
    transition: transform var(--dur-fast) var(--ease-out);
  }
  .chevron.open {
    transform: rotate(90deg);
  }
  .failed {
    flex: none;
    font-weight: 500;
    color: var(--st-error);
  }
  .none {
    flex: none;
    color: var(--fg-subtle);
  }
  .calls {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: var(--sp-2);
    padding: 10px 12px;
    border: 1px solid var(--border-subtle);
    border-left: 2px solid var(--border);
    border-radius: var(--radius);
    background: var(--code-bg);
    font-size: var(--fs-sm);
  }
  .calls > .ui-btn {
    align-self: flex-start;
    height: auto;
    min-height: var(--control-sm-h);
    white-space: normal;
    text-align: left;
  }
  .head {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
  }
  .what {
    flex: 1;
    display: flex;
    align-items: baseline;
    gap: var(--sp-2);
    min-width: 0;
    padding: 2px 4px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    font-family: var(--font-mono);
    text-align: left;
    color: var(--fg);
    cursor: pointer;
  }
  .what:hover {
    background: var(--surface-3);
  }
  .what .failed,
  .what .none {
    margin-left: auto;
    font-family: var(--font-ui);
  }
  .verb {
    flex: none;
    color: var(--fg-subtle);
  }
  .verb.word {
    font-family: var(--font-ui);
  }
  .preview {
    padding: 0 4px 0 20px;
    font-family: var(--font-mono);
    color: var(--fg-muted);
  }
  .head :global(.ui-icon-btn) {
    flex: none;
    opacity: 0;
  }
  .call:hover .head :global(.ui-icon-btn),
  .head:focus-within :global(.ui-icon-btn) {
    opacity: 1;
  }
  .detail {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
    padding: 4px 4px 6px 20px;
  }
  pre {
    margin: 0;
    max-height: 340px;
    overflow: auto;
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    line-height: 1.6;
    color: var(--fg-muted);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  pre ~ pre {
    padding-top: 8px;
    border-top: 1px solid var(--border);
  }
  .open {
    justify-self: start;
  }
  .diff span {
    display: block;
    min-height: 1lh;
  }
  .diff [data-sign='-'] {
    color: var(--st-error);
    background: var(--st-error-wash);
  }
  .diff [data-sign='+'] {
    color: var(--fg);
    background: var(--surface-3);
  }
  .cut {
    margin: 0;
    color: var(--fg-subtle);
  }
  .asked {
    max-width: var(--measure);
    margin-top: var(--sp-2);
    padding-left: var(--sp-3);
    border-left: 2px solid var(--border-strong);
    overflow-wrap: anywhere;
  }
  .asked p {
    margin: 0;
    white-space: pre-wrap;
  }
  .answer {
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
</style>
