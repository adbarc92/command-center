import { describe, expect, it } from 'vitest';
import { fitSide, squeezed } from './sides';

describe('fitSide', () => {
  it('is the saved width and its own most before anything is laid out', () => {
    expect(fitSide(340, 220, 640, 0, 0)).toEqual({ width: 340, min: 220, max: 640 });
  });

  it('is the width shown, and goes no wider than the sheet can give up', () => {
    // Saved 640, squeezed to 596 with the sheet at its floor.
    expect(fitSide(640, 220, 640, 596.4, 0)).toEqual({ width: 596, min: 220, max: 596 });
    // Never past the room there is, rounding included.
    expect(fitSide(640, 220, 640, 484.6, 10)).toEqual({ width: 485, min: 220, max: 494 });
    expect(fitSide(640, 220, 640, 595.9, 0)).toEqual({ width: 596, min: 220, max: 596 });
    // Room to spare: as wide as the sheet allows, up to its own most.
    expect(fitSide(300, 200, 520, 300, 150)).toEqual({ width: 300, min: 200, max: 450 });
    expect(fitSide(300, 200, 520, 300, 900)).toEqual({ width: 300, min: 200, max: 520 });
  });

  it('squeezed under its least, is held where it is shown until there is room for its least', () => {
    expect(fitSide(520, 200, 520, 150, 0)).toEqual({ width: 150, min: 150, max: 150 });
    expect(fitSide(520, 200, 520, 150, 30)).toEqual({ width: 150, min: 150, max: 150 });
    expect(fitSide(520, 200, 520, 150, 60)).toEqual({ width: 150, min: 150, max: 210 });
  });
});

describe('squeezed', () => {
  it('is a pane shown narrower than it is saved', () => {
    expect(squeezed(640, 596, 0)).toBe(true);
    expect(squeezed(640, 639.6, 0)).toBe(false);
    expect(squeezed(340, 0, 0)).toBe(false);
    // With the sheet above its floor nothing squeezes it, whatever a measure a pixel off says.
    expect(squeezed(640, 596, 40)).toBe(false);
  });
});
