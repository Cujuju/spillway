import { expect, it } from 'vitest';
import { compareEfforts } from './effort';

it('sorts efforts from lowest to highest, unrecognized ones last', () => {
  expect(['zeta', 'high', 'low', 'max', 'alpha', 'medium', 'none', 'xhigh', 'ultra', 'minimal'].sort(compareEfforts))
    .toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'alpha', 'zeta']);
});
