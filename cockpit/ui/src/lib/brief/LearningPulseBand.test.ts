import { cleanup, render } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import LearningPulseBand from './LearningPulseBand.svelte';
import type { LearningPulse } from './types';

afterEach(cleanup);

const runway: LearningPulse = {
  regime: 'runway',
  regimeLabel: 'Runway',
  weeklyRepsDone: 2,
  weeklyRunGoal: 3,
  weeklyBudgetMinutes: 150,
  slots: [
    { slotId: 'primary', label: 'Primary', bundleId: 'sales-calls', role: 'cash', nextRep: 'Run one discovery call' },
  ],
  sourceDir: 'C:/work/LEARNING',
};

const sovereign: LearningPulse = {
  ...runway,
  regime: 'sovereign',
  regimeLabel: 'Sovereign',
  weeklyRepsDone: 0,
  weeklyRunGoal: 5,
  weeklyBudgetMinutes: null,
  // Two slots with one id, as a hand-written file may have.
  slots: [
    { slotId: 'primary', label: 'Primary', bundleId: 'rust-depth', role: 'craft', nextRep: null },
    { slotId: 'primary', label: 'Second', bundleId: 'drawing', role: 'art', nextRep: 'Draw one hand' },
  ],
};

/** An element's text, with the template's line breaks as single spaces. */
const textOf = (el: HTMLElement) => el.textContent?.replace(/\s+/g, ' ').trim();

describe('LearningPulseBand', () => {
  it('shows the runway loadout with its reps, budget and next rep, and nothing to press', () => {
    const { getByTestId, getAllByTestId, container } = render(LearningPulseBand, { props: { pulse: runway } });
    expect(getByTestId('brief-learning-pulse').querySelector('h2')?.textContent).toBe('Learning Pulse');
    expect(textOf(getByTestId('learning-pulse-regime'))).toBe('Runway');
    expect(textOf(getByTestId('learning-pulse-reps'))).toBe('2 / 3 reps this week · <=2.5h/wk');
    expect(getAllByTestId('learning-pulse-slot').map(textOf)).toEqual(['Primary sales-calls Next: Run one discovery call']);
    expect(container.querySelector('button, input, a')).toBeNull();
  });

  it('shows the sovereign loadout, without a budget or a next rep that is not there', () => {
    const { getByTestId, getAllByTestId } = render(LearningPulseBand, { props: { pulse: sovereign } });
    expect(textOf(getByTestId('learning-pulse-regime'))).toBe('Sovereign');
    expect(textOf(getByTestId('learning-pulse-reps'))).toBe('0 / 5 reps this week');
    expect(getAllByTestId('learning-pulse-slot').map(textOf)).toEqual([
      'Primary rust-depth',
      'Second drawing Next: Draw one hand',
    ]);
  });

  it('shows nothing without a pulse', () => {
    for (const pulse of [null, undefined]) {
      const { queryByTestId, unmount } = render(LearningPulseBand, { props: { pulse } });
      expect(queryByTestId('brief-learning-pulse')).toBeNull();
      unmount();
    }
  });
});
