<script lang="ts">
  import { Button, InlineArtifactCard, Modal } from '../ui';
  import { displayText } from '../sessions/format';

  let { src, title, onclose }: { src: string; title: string; onclose: () => void } = $props();
</script>

<Modal title={displayText(title)} {onclose} large>
  <InlineArtifactCard screenshot={src} title={displayText(title)} />
  <Button data-autofocus onclick={onclose}>Close screenshot</Button>
</Modal>
