import { expect, it } from 'vitest';
import { createReconciled } from './reconciled';

it('returns cloneable data when setting an object', () => {
  const [settings, setSettings] = createReconciled({ general: { theme: 'light' } });
  const next = { general: { theme: 'dark' } };

  expect(structuredClone(setSettings(next))).toEqual(next);
  expect(settings()).toEqual(next);
});
