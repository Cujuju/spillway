/** Reasoning effort levels, lowest first. */
export const EFFORT_LEVELS: readonly string[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

const rank = (effort: string) => {
  const i = EFFORT_LEVELS.indexOf(effort);
  return i < 0 ? EFFORT_LEVELS.length : i;
};

/** Sorts efforts from lowest to highest; unrecognized ones go last, by name. */
export const compareEfforts = (a: string, b: string): number => rank(a) - rank(b) || a.localeCompare(b);
