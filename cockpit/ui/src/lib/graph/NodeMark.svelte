<script lang="ts" module>
  import type { NodeKind } from './parse';
  import type { DisplayState } from './state';

  /** What a mark stands for: the state, and for one that waits, on whom. */
  export type Mark = Exclude<DisplayState, 'waiting'> | 'you' | 'outside';

  export const markOf = (state: DisplayState, kind: NodeKind): Mark =>
    state === 'waiting' ? (kind === 'external' ? 'outside' : 'you') : state;

  /** In the order the legend lists them. */
  export const MARK_WORDS: Record<Mark, string> = {
    passed: 'Passed',
    running: 'Running',
    ready: 'Ready',
    blocked: 'Blocked',
    failed: 'Failed',
    you: 'Waits on you',
    outside: 'Waits on an outside event',
    dropped: 'Dropped',
  };
</script>

<script lang="ts">
  // The mark of a node's state. Each has a shape of its own, so it reads without its colour; the
  // words are its tooltip and are said to screen readers.
  import Circle from '@lucide/svelte/icons/circle';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import CircleMinus from '@lucide/svelte/icons/circle-minus';
  import CircleX from '@lucide/svelte/icons/circle-x';
  import Clock from '@lucide/svelte/icons/clock';
  import LoaderCircle from '@lucide/svelte/icons/loader-circle';
  import Lock from '@lucide/svelte/icons/lock';
  import UserRound from '@lucide/svelte/icons/user-round';

  interface Props {
    mark: Mark;
    size?: number;
    /** Said to screen readers and shown as the tooltip; the mark's words by default. */
    label?: string;
  }
  let { mark, size = 14, label }: Props = $props();

  const ICONS = {
    passed: CircleCheck,
    running: LoaderCircle,
    ready: Circle,
    blocked: Lock,
    failed: CircleX,
    you: UserRound,
    outside: Clock,
    dropped: CircleMinus,
  } as const;
  const Icon = $derived(ICONS[mark]);
  const words = $derived(label ?? MARK_WORDS[mark]);
</script>

<span class="mark" data-mark={mark} data-testid="node-mark" title={words}>
  <Icon {size} aria-hidden="true" />
  <span class="ui-sr">{words}.</span>
</span>

<style>
  .mark {
    flex: none;
    display: inline-flex;
    color: var(--fg-muted);
  }
  .mark[data-mark='running'] {
    color: var(--st-working);
  }
  .mark[data-mark='ready'] {
    color: var(--fg);
  }
  .mark[data-mark='blocked'],
  .mark[data-mark='dropped'] {
    color: var(--fg-subtle);
  }
  .mark[data-mark='failed'] {
    color: var(--st-error);
  }
  .mark[data-mark='you'],
  .mark[data-mark='outside'] {
    color: var(--wait-mark);
  }
</style>
