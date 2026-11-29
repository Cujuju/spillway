export interface CanaryTarget { model: string; effort: string }
export interface CanarySettings { enabled: boolean; intervalHours: number; targets: CanaryTarget[] }
export const CANARY_INTERVALS = [6, 12, 24] as const;
export const CANARY_MAX_TARGETS = 4;
export const DEFAULT_CANARY: CanarySettings = { enabled: false, intervalHours: 24, targets: [] };
export function normalizeCanary(raw: unknown): CanarySettings {
  const r = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const targets: CanaryTarget[] = [];
  for (const t of Array.isArray(r.targets) ? r.targets : []) {
    if (t && typeof t.model === 'string' && t.model.trim() && typeof t.effort === 'string' && t.effort.trim() && !targets.some((v) => v.model === t.model.trim() && v.effort === t.effort.trim())) targets.push({ model: t.model.trim(), effort: t.effort.trim() });
    if (targets.length === CANARY_MAX_TARGETS) break;
  }
  return { enabled: r.enabled === true, intervalHours: CANARY_INTERVALS.includes(r.intervalHours as 24) ? r.intervalHours as number : DEFAULT_CANARY.intervalHours, targets };
}
export interface CanaryProbe { id: string; version: number; title: string; prompt: string; answer: string }
const FINAL_LINE = 'Reply with your final answer on the last line as: ANSWER: <answer>';
export const CANARY_PROBES: CanaryProbe[] = ([
  ['divisible', 1, 'Divisibility', 'How many positive integers less than 1000 are divisible by 3 or by 5, but not by 15?', '400'],
  ['domino-tilings', 2, 'Domino tilings', `Tile a board with 3 rows and 12 columns, numbered from 1, using dominoes that each cover two edge-adjacent cells. Exactly six dominoes are vertical, including one covering rows 1 and 2 in column 5 and one covering rows 2 and 3 in column 10. How many different sets of cell pairs tile the board?`, '26'],
  ['power-towers', 2, 'Modular power towers', 'Let E = 13^(17^19) + 17^(13^19). What is the least nonnegative residue of 11^E modulo 2491?', '331'],
  ['state-reset', 2, 'State machine reset', `A machine can start in any state from 0 to 5. Each input symbol changes its current state using this table:
Current state: 0 1 2 3 4 5
Next on a:     5 3 2 1 4 0
Next on b:     0 5 4 2 3 4
You must send the same input sequence regardless of the starting state. What is the minimum number of symbols that guarantees one common final state for all six possible starts?`, '16'],
  ['red-walk', 2, 'Constrained shortest walk', `These are all directed edges, listed as destination, cost, colour (R = red, B = blue):
S: A 2 B, B 1 R
A: B 1 B, C 4 R
B: A 2 R, C 3 B, D 6 R
C: A 1 B, D 2 R, T 2 B
D: B 1 B, T 1 B
What is the minimum total cost of a walk from S to T that uses exactly three red edges and never traverses two red edges in succession? Vertices and edges may be revisited.`, '13'],
  ['subtraction-game', 2, 'Subtraction game', `Two players alternate removing 1, 3, 4, or 7 stones from a pile of 17. A move cannot remove more stones than remain or repeat the number removed on either of the previous two moves. A player with no legal move loses. Which opening move guarantees a win against optimal play? Give the number removed.`, '1'],
  ['code-pairs', 2, 'Code clues', `A seven-digit code uses each of 1 through 7 exactly once and starts with an even digit. Each clue gives a guess, the number of digits in the correct position, and the number of consecutive ordered digit pairs shared by the guess and code. A pair counts even when it occurs at a different position in the code.
2451637: 1 position, 0 pairs
3514627: 0 positions, 2 pairs
2465731: 0 positions, 3 pairs
3647251: 1 position, 0 pairs
What is the code?`, '4621573'],
  ['triple-partitions', 2, 'Triple partitions', 'Partition the integers 1 through 12 into four disjoint triples. Each triple must sum to either 19 or 20. How many partitions satisfy this condition? Order within a triple and order among the triples do not matter.', '32'],
] as const).map(([id, version, title, prompt, answer]) => ({ id, version, title, prompt: `${prompt}\n${FINAL_LINE}`, answer }));
export interface CanaryResult { id: string; batchId: string; at: string; model: string; effort: string; effectiveModel: string | null; probeId: string; probeVersion: number; outcome: 'pass' | 'fail' | 'error'; answer: string | null; error: string | null; outputTokens: number | null; thinkingTokens: number | null; latencyMs: number | null }
export interface CanaryStatus { running: boolean; lastRunAt: string | null; nextRunAt: string | null; lastError: string | null; callsPerRun: number }
