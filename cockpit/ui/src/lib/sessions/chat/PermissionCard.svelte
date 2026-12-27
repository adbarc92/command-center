<script lang="ts">
  import { Button } from '../../ui';
  // A tool asks to run. Keys 1 to 4 are the four buttons, in their order, shown or not.
  import type { PendingRequest, PermissionResult } from '../chat-types';
  import { displayText } from '../display';
  import { allowAlways, allowOnce, allowSession, deny } from './answers';
  import DiffLines from '../DiffLines.svelte';
  import { approvalDiff } from './approvalDiff';
  import CardFrame from './CardFrame.svelte';

  interface Props {
    request: PendingRequest;
    onanswer: (result: PermissionResult) => unknown;
    oninterrupt: () => void;
  }
  let { request, onanswer, oninterrupt }: Props = $props();

  interface Suggestion {
    type?: string;
    rules?: { toolName: string; ruleContent?: string }[];
    directories?: string[];
    mode?: string;
    destination?: string;
  }
  const PLACES: Record<string, string> = {
    session: 'this session',
    localSettings: 'this project, only you (local settings)',
    projectSettings: 'this project (shared settings)',
    userSettings: 'all your projects (user settings)',
  };

  /** Line by line, so that nothing hides in it and it keeps its shape. */
  const shown = (text: string) => text.split('\n').map(displayText).join('\n');

  const rows = $derived(approvalDiff(request.toolName, request.input));
  const stale = $derived(request.answeredElsewhere === true);
  const suggestions = $derived((request.suggestions ?? []) as Suggestion[]);
  /** Either keeps the suggested rules; when the SDK says no rule may be kept, there is neither. */
  const canSession = $derived(suggestions.length > 0 && !request.suppressAlwaysAllowRule);
  const canAlways = $derived(canSession);
  /** No one key approves: Deny is the button to go to, and only 4 answers. */
  const defaultToNo = $derived(request.defaultToNo === true);
  let note = $state('');

  /** The command, path or URL; failing those, the whole input. */
  const wanted = $derived.by(() => {
    const input = (request.input ?? {}) as Record<string, unknown>;
    const main = [
      input.command,
      input.CommandLine,
      input.file_path,
      input.Path,
      input.TargetFile,
      input.AbsolutePath,
      input.notebook_path,
      input.url,
      input.Url,
      input.path,
      input.Query,
      request.blockedPath,
    ].find((v) => typeof v === 'string' && v !== '');
    return shown(typeof main === 'string' ? main : JSON.stringify(input, null, 2));
  });

  function describe(s: Suggestion): string {
    const what = s.rules
      ? s.rules.map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)).join(', ')
      : (s.directories?.join(', ') ?? (s.mode ? `mode ${s.mode}` : (s.type ?? 'rule')));
    return displayText(`${what}: ${PLACES[s.destination ?? ''] ?? s.destination ?? ''}`);
  }

  const once = () => onanswer(allowOnce(request));
  const session = () => canSession && onanswer(allowSession(request));
  const always = () => canAlways && onanswer(allowAlways(request));
  const refuse = () => onanswer(deny(request, note.trim()));
</script>

<CardFrame
  label="Permission request"
  {stale}
  ondeny={() => onanswer(deny(request))}
  {oninterrupt}
  onnumber={(n) => (n === 4 || !defaultToNo) && [once, session, always, refuse][n - 1]?.()}
>
  <h3>{displayText(request.title ?? `Allow ${request.toolName ?? 'this tool'}?`)}</h3>
  <pre>{wanted}</pre>
  {#if rows.length}
    <div class="preview"><DiffLines {rows} label="Proposed changes" /></div>
  {/if}
  {#if request.reason}<p>{shown(request.reason)}</p>{/if}
  {#if canSession}
    <p class="saves">Allow for this session keeps these rules until it ends; Always allow saves each where it says:</p>
    <ul aria-label="Rules the allow buttons keep">
      {#each suggestions as s, i (i)}<li>{describe(s)}</li>{/each}
    </ul>
  {/if}
  <input class="ui-input" type="text" aria-label="Note for denying" placeholder="Note, if you deny (optional)" bind:value={note} disabled={stale} />
  <div class="actions">
    <Button variant={!defaultToNo ? 'primary' : undefined} disabled={stale} onclick={once}>{#if !defaultToNo}<kbd class="ui-kbd">1</kbd> {/if}Allow once</Button>
    {#if canSession}<Button disabled={stale} onclick={session}>{#if !defaultToNo}<kbd class="ui-kbd">2</kbd> {/if}Allow for this session</Button>{/if}
    {#if canAlways}<Button disabled={stale} onclick={always}>{#if !defaultToNo}<kbd class="ui-kbd">3</kbd> {/if}Always allow</Button>{/if}
    <Button variant={defaultToNo ? 'primary' : undefined} disabled={stale} onclick={refuse}><kbd class="ui-kbd">4</kbd> Deny</Button>
  </div>
</CardFrame>

<style>
  .preview {
    display: flex;
    min-width: 0;
    max-height: 18em;
    border-radius: var(--radius);
    overflow: hidden;
  }
  pre {
    max-height: 16em;
    overflow: auto;
    margin: 0;
    padding: var(--sp-2) var(--sp-3);
    border-radius: var(--radius);
    background: var(--code-bg);
    font-family: var(--font-mono);
    font-size: var(--fs-sm);
    white-space: pre-wrap;
  }
  .saves {
    margin: 0;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
  ul {
    margin: 0;
    padding-left: 1.5em;
    font-size: var(--fs-sm);
    color: var(--fg-muted);
  }
</style>
