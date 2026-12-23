const FIVE_HOURS_S = 5 * 3600;
const WEEK_S = 7 * 24 * 3600;

export type WindowSpec = { key: string; label: string; scoped: boolean; /** Percent per request. */ cost: number } & (
  | { seconds: number; cadence: 'on_use' | 'fixed' | null }
  | { seconds: null; cadence: null; simulatedSeconds: number }
);
export interface AccountSpec {
  id: string;
  authIndex: string;
  provider: 'claude' | 'codex' | 'gemini' | 'antigravity';
  email: string | null;
  note: string;
  canRefresh: boolean;
  plan: { tier: string; type: string; label: string; multiplier: number | null } | null;
  /** Share of the hour's traffic this account takes. */
  share: number;
  models: string[];
  userAgent: string;
  windows: WindowSpec[];
  /** A config-file API key: written to config.user.yaml; the proxy lists it masked. */
  apiKey?: { family: string; key: string; masked: string };
}
/** Busy day ≈ half a 5-hour window, week ≈ three quarters; `scale` sizes the plan. `fable`: has the Fable weekly. */
const claudeWindows = (scale: number, fable: boolean): WindowSpec[] => [
  { key: 'five_hour', label: '5-hour', seconds: FIVE_HOURS_S, cadence: 'on_use', scoped: false, cost: 1.2 / scale },
  { key: 'seven_day', label: 'Weekly', seconds: WEEK_S, cadence: 'fixed', scoped: false, cost: 0.1 / scale },
  ...(fable ? [{ key: 'seven_day_fable', label: 'Weekly · Fable', seconds: WEEK_S, cadence: 'fixed', scoped: true, cost: 0.13 / scale } as const] : []),
];
const codexWindows = (scale: number): WindowSpec[] => [
  { key: 'primary', label: '5-hour', seconds: FIVE_HOURS_S, cadence: 'on_use', scoped: false, cost: 1.5 / scale },
  { key: 'secondary', label: 'Weekly', seconds: WEEK_S, cadence: null, scoped: false, cost: 0.12 / scale },
];
const CLAUDE_UA = 'claude-cli/2.4.1 (external, cli)';
const CODEX_UA = 'codex_cli_rs/0.62.0 (Windows 10.0.19045; x86_64)';
const GEMINI_UA = 'GeminiCLI/0.9.0 (win32; x64)';
export const ACCOUNTS: AccountSpec[] = [
  { id: 'claude-alex@example.com.json', authIndex: 'a1c3e5', provider: 'claude', email: 'alex@example.com', note: 'Work', share: 0.4, canRefresh: true,
    plan: { tier: 'default_claude_max_20x', type: 'claude_max', label: 'Max 20x', multiplier: 20 }, models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'], userAgent: CLAUDE_UA, windows: claudeWindows(1, true) },
  { id: 'claude-alex@example.org.json', authIndex: 'b2d4f6', provider: 'claude', email: 'alex@example.org', note: 'Personal', share: 0.2, canRefresh: true,
    plan: { tier: 'default_claude_max_5x', type: 'claude_max', label: 'Max 5x', multiplier: 5 }, models: ['claude-opus-5-5', 'claude-sonnet-5-5'], userAgent: CLAUDE_UA, windows: claudeWindows(0.5, false) },
  { id: 'codex-alex@example.com.json', authIndex: 'c3e5a7', provider: 'codex', email: 'alex@example.com', note: 'Work', share: 0.25, canRefresh: true,
    plan: { tier: 'pro', type: 'pro', label: 'Pro', multiplier: null }, models: ['gpt-6.1-sol', 'gpt-6-luna'], userAgent: CODEX_UA, windows: codexWindows(1) },
  { id: 'codex-sam@example.net.json', authIndex: 'd4f6b8', provider: 'codex', email: 'sam@example.net', note: 'Side project', share: 0.1, canRefresh: true,
    plan: { tier: 'plus', type: 'plus', label: 'Plus', multiplier: null }, models: ['gpt-6.1-sol'], userAgent: CODEX_UA, windows: codexWindows(0.25) },
  { id: 'gemini-apikey-1', authIndex: 'e5a7c9', provider: 'gemini', email: null, note: 'Gemini API', share: 0.05, canRefresh: false,
    plan: null, models: ['gemini-3.5-pro'], userAgent: GEMINI_UA, windows: [],
    apiKey: { family: 'gemini', key: 'AIza-demo-not-a-real-key-7f3a', masked: 'AIza…7f3a' } },
  { id: 'antigravity-sam@example.net.json', authIndex: 'f6b8d0', provider: 'antigravity', email: 'sam@example.net', note: 'Antigravity', share: 0.05, canRefresh: true,
    plan: { tier: 'g1-pro-tier', type: 'g1-pro-tier', label: 'AI Pro', multiplier: null }, models: ['gemini-3-flash'], userAgent: 'Antigravity/1.0.0', windows: [
      { key: 'ag_gemini', label: 'Gemini', seconds: null, cadence: null, simulatedSeconds: FIVE_HOURS_S, scoped: true, cost: 4 },
      { key: 'ag_claude', label: 'Claude', seconds: null, cadence: null, simulatedSeconds: WEEK_S, scoped: true, cost: 0.8 },
    ] },
];
