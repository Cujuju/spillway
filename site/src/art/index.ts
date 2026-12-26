/** The collection. Each work is one function; content.ts hangs it by name. */

import { band, clock, ridges, strata } from './charts';
import { confluence, delta, falls } from './currents';
import { cipher, gauges, pigments } from './objects';
import type { Draw } from './kit';

export const ART = { falls, ridges, clock, strata, delta, band, confluence, gauges, cipher, pigments } satisfies Record<string, Draw>;
export type ArtName = keyof typeof ART;
