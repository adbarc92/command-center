<script lang="ts">
  import { Button } from '../../ui';
  // Why the last turn did not go through, in the SDK's own words, and a way to send it again.
  import { shownError } from '../talk';

  interface Props {
    text: string;
    onretry: () => void;
  }
  let { text, onretry }: Props = $props();
</script>

<div class="failure" role="alert" data-testid="failure">
  <span>{shownError(text)}</span>
  <Button small onclick={onretry}>Retry</Button>
</div>

<style>
  .failure {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: var(--sp-2) var(--sp-3);
    border-radius: var(--radius-sm);
    background: var(--st-error-wash);
    font-size: var(--fs-sm);
    overflow-wrap: anywhere;
  }
  span {
    flex: 1;
    max-height: 20vh;
    overflow: auto;
    white-space: pre-line;
  }
</style>
