<script lang="ts" module>
  import { displayText } from '../sessions/format';
  import { ITEM_STATUSES, type KnownStatus } from './types';

  export const STATUS_WORDS: Record<KnownStatus, string> = {
    working: 'Working',
    waiting: 'Waiting',
    idle: 'Idle',
    done: 'Done',
    failed: 'Failed',
  };

  const known = (status: string): status is KnownStatus => (ITEM_STATUSES as readonly string[]).includes(status);

  /** A status as words: the contract's own, or the feed's value as it is. */
  export const statusWords = (status: string): string => (known(status) ? STATUS_WORDS[status] : status);
</script>

<script lang="ts">
  // The mark of an external item's status. Each has a shape of its own, so it reads without its
  // colour; a status the contract does not name gets a neutral one.
  import Circle from '@lucide/svelte/icons/circle';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import CircleDashed from '@lucide/svelte/icons/circle-dashed';
  import CircleX from '@lucide/svelte/icons/circle-x';
  import LoaderCircle from '@lucide/svelte/icons/loader-circle';
  import UserRound from '@lucide/svelte/icons/user-round';

  interface Props {
    status: string;
    size?: number;
  }
  let { status, size = 14 }: Props = $props();
  const Icon = $derived(
    { working: LoaderCircle, waiting: UserRound, idle: Circle, done: CircleCheck, failed: CircleX }[status as KnownStatus] ?? CircleDashed,
  );
</script>

<span class="item-mark" data-status={known(status) ? status : 'other'} title={displayText(statusWords(status))}>
  <Icon {size} aria-hidden="true" />
</span>

<style>
  .item-mark {
    display: inline-flex;
    color: var(--fg-subtle);
  }
  [data-status='working'] {
    color: var(--st-working);
  }
  [data-status='waiting'] {
    color: var(--st-waiting);
  }
  [data-status='done'] {
    color: var(--st-ok);
  }
  [data-status='failed'] {
    color: var(--st-error);
  }
</style>
