import { describe, expect, it } from 'vitest';
import { fitSide, squeezed } from './sides';

describe('fitSide', () => {
  it('is the saved width and its own most before anything is laid out', () => {
    expect(fitSide(340, 220, 640, 0, 0)).toEqual({ width: 340, max: 640 });
  });

  it('is the width shown, and goes no wider than the sheet can give up', () => {
    // Saved 640, squeezed to 596 with the sheet at its floor.
    expect(fitSide(640, 220, 640, 596.4, 0)).toEqual({ width: 596, max: 596 });
    // Room to spare: as wide as the sheet allows, up to its own most.
    expect(fitSide(300, 200, 520, 300, 150)).toEqual({ width: 300, max: 450 });
    expect(fitSide(300, 200, 520, 300, 900)).toEqual({ width: 300, max: 520 });
  });

  it('never goes under its least, even with no room', () => {
    expect(fitSide(520, 200, 520, 150, 0)).toEqual({ width: 150, max: 200 });
  });
});

describe('squeezed', () => {
  it('is a pane shown narrower than it is saved', () => {
    expect(squeezed(640, 596)).toBe(true);
    expect(squeezed(640, 639.6)).toBe(false);
    expect(squeezed(340, 0)).toBe(false);
  });
});
