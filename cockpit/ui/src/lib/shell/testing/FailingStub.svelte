<script lang="ts">
  // Stands in for a view that cannot be drawn, until it can.
  import { failing } from './failing';

  if (failing.now) throw new Error('no such thing');
</script>

<p data-testid="worked">Worked</p>
