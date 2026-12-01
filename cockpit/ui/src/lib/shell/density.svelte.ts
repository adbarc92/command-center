// How much room things take. Comfortable is what app.css has by itself.

import { DENSITIES } from '../preferences.svelte';
import { RootChoice } from './root-choice.svelte';

export const density = new RootChoice('density', DENSITIES);
