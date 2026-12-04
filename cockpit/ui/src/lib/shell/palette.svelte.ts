// The colours in effect. Ink and iris is what app.css has by itself.

import { PALETTES } from '../preferences.svelte';
import { RootChoice } from './root-choice.svelte';

export const palette = new RootChoice('palette', PALETTES);
