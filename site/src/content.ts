/**
 * Everything the site says. To add a feature, add an entry to a room's `features`.
 * To add a room, append to ROOMS and draw its artwork in art/index.ts.
 */

import type { ArtName } from './art/index.ts';
import type { PlateName } from './plates.ts';

export interface Feature { name: string; text: string }

export interface Room {
  /** Section anchor. */
  id: string;
  /** Name in the navigation. */
  nav: string;
  title: string;
  lede: string;
  /** `wide` hangs the artwork across the page; `left` and `right` hang it beside the features. */
  hang: 'wide' | 'left' | 'right';
  art: { name: ArtName; title: string; text: string };
  features: Feature[];
  plates: { name: PlateName; caption: string }[];
}

export const REPO_URL = 'https://github.com/Cujuju/spillway';
export const DOWNLOAD_URL = `${REPO_URL}/releases/latest`;

export const ROOMS: Room[] = [
  {
    id: 'pool', nav: 'Pool', hang: 'wide',
    title: 'Many accounts, one pool',
    lede: 'Sign in once per account. Spillway routes every request to an account that still has room.',
    art: { name: 'falls', title: 'Sources', text: 'One fall for each sign-in, meeting in one pool.' },
    features: [
      { name: 'Sign-ins', text: 'Claude, Codex, Antigravity, Grok, Kimi, Kimi.ai, Devin and Muse. Import, export or renew a login at any time.' },
      { name: 'API keys', text: 'Add provider keys and OpenAI-compatible endpoints, used before or after your subscriptions.' },
      { name: 'Soonest reset first', text: 'Spends the quota that expires next. Or fill one account first, rotate, or rotate by weight.' },
      { name: 'Session affinity', text: 'Each conversation stays on its account, so its prompt cache stays warm.' },
      { name: 'Manual control', text: 'Set a priority, pin a provider to one account from the tray, or move a single conversation.' },
      { name: 'Wait for a near reset', text: 'Hold a conversation for a limit that resets soon instead of moving it.' },
      { name: 'Rolling windows', text: 'Start the next 5-hour window as soon as the last one ends, within the hours you choose.' },
      { name: 'Server errors', text: 'Retry on the same account to keep the cache, or switch to another.' },
    ],
    plates: [{ name: 'providers', caption: 'Providers: accounts, plans, priority and API keys' }],
  },
  {
    id: 'limits', nav: 'Limits', hang: 'left',
    title: 'See the limit before you reach it',
    lede: 'What is left of every account, when it resets, and when it will run out.',
    art: { name: 'ridges', title: 'Seven days ahead', text: 'Each ridge is an account’s 5-hour limit, draining and resetting. Past the line is forecast.' },
    features: [
      { name: 'Every limit', text: '5-hour, weekly and per-model quota, by provider and by account.' },
      { name: 'Forecast', text: 'Projects remaining quota from your last three weeks of daily rhythm.' },
      { name: 'Pace and lockout', text: 'Shows who is ahead of pace and how long an account would be locked out.' },
      { name: 'Drain rate', text: 'Percent per hour, charted for the whole pool or one account.' },
      { name: 'Past windows', text: 'Which windows ran out, and how long before the reset.' },
      { name: 'Reset credits', text: 'See and spend Claude and Codex reset credits.' },
    ],
    plates: [{ name: 'dashboard', caption: 'Dashboard: every limit, with a seven-day forecast' }],
  },
  {
    id: 'activity', nav: 'Activity', hang: 'right',
    title: 'Every request, on the record',
    lede: 'Model, effort, tokens, cost and timing for everything that passes through, and for local work that didn’t.',
    art: { name: 'clock', title: 'A week, by the hour', text: 'Seven rings for seven days. Midnight is at the top; larger dots are busier.' },
    features: [
      { name: 'Overview', text: 'A board of tiles you arrange: cost, tokens, cache savings, heatmap and Rhythm, your day drawn under the sun and moon.' },
      { name: 'Requests', text: 'A live list with the columns you pick, down to first-token time and stream speed.' },
      { name: 'Totals', text: 'Usage by day, week, month or year.' },
      { name: 'Local logs', text: 'Adds requests from Claude Code, Codex and Antigravity that skipped the proxy.' },
      { name: 'Compare', text: 'Put model and effort combinations side by side, by cost per task.' },
      { name: 'Live health', text: 'Flags rate limits, overloads and slowdowns against a 7-day baseline.' },
    ],
    plates: [
      { name: 'overview', caption: 'Overview: Rhythm, heatmap and per-model totals' },
      { name: 'requests', caption: 'Requests: live, with rate limits and speed above' },
      { name: 'totals', caption: 'Totals: each day by account and model' },
    ],
  },
  {
    id: 'spend', nav: 'Spend', hang: 'wide',
    title: 'Know what your plans are worth',
    lede: 'A subscription doesn’t say what its quota would cost at API prices. Spillway estimates it.',
    art: { name: 'strata', title: 'Cost anatomy', text: 'A sample week of spending, laid down in proportion.' },
    features: [
      { name: 'Plans', text: 'What each subscription is worth in API dollars, against what you pay for it.' },
      { name: 'Waste', text: 'Finds oversized prompts, cold cache misses and the conversations that burn the most.' },
      { name: 'Thinking', text: 'Shows where thinking tokens go, and what a lower effort or cheaper model could save.' },
      { name: 'Test on your turns', text: 'Replays your own recorded turns at cheaper settings and has a model judge the replies.' },
      { name: 'Dated prices', text: 'List prices are checked daily, and past requests keep the price of their day.' },
    ],
    plates: [
      { name: 'plans', caption: 'Plans: capacity against price, per account' },
      { name: 'waste', caption: 'Waste: prompt size, cache misses and top sessions' },
      { name: 'thinking', caption: 'Thinking: where it goes and what could be saved' },
    ],
  },
  {
    id: 'traces', nav: 'Traces', hang: 'left',
    title: 'Follow a conversation to its source',
    lede: 'Subagents, forks and compactions branch from the conversation that started them.',
    art: { name: 'delta', title: 'Delta', text: 'White is the conversation. Blue branches are subagents, violet are forks, gold are compactions.' },
    features: [
      { name: 'Branches', text: 'Each has its own cost, tokens, latency and attempts, retries and account moves included.' },
      { name: 'Exchanges', text: 'Turn on Record bodies to read and search prompts and replies, step by step.' },
      { name: 'Evals', text: 'Pin an exchange with the outcome you expect. Plain-text Chat Completions and Messages calls can be replayed and checked for set phrases.' },
      { name: 'Diagnostic bundles', text: 'Package chosen requests and their logs in one file for a bug report.' },
      { name: 'Agent API', text: 'A read-only local API that tells agents what a set of sessions cost.' },
    ],
    plates: [{ name: 'traces', caption: 'Traces: one conversation and its requests' }],
  },
  {
    id: 'drift', nav: 'Drift', hang: 'wide',
    title: 'Notice when a model changes',
    lede: 'Is it behaving differently from last week? Spillway compares each day with the ones before it.',
    art: { name: 'band', title: 'Out of range', text: 'One point a day. The current is the normal range.' },
    features: [
      { name: 'Daily measures', text: 'Thinking per reply, output per reply, replies without thinking, first-token time and failure rate.' },
      { name: 'Change markers', text: 'Marks client updates and setting changes, so you can rule them out first.' },
      { name: 'Canary probes', text: 'Sends problems with known answers on a schedule. The clearest sign of a change upstream.' },
    ],
    plates: [{ name: 'drift', caption: 'Drift: a flagged model and its daily measures' }],
  },
  {
    id: 'proxy', nav: 'Proxy', hang: 'right',
    title: 'Keep the tools you use',
    lede: 'Point Claude Code and Codex at Spillway with one button. Undo puts everything back.',
    art: { name: 'confluence', title: 'Confluence', text: 'Clients above, accounts below, one local address between them.' },
    features: [
      { name: 'Apply and Undo', text: 'Edits each client’s own config and keeps a backup.' },
      { name: 'Settings watch', text: 'Warns when something overrides a client’s settings, or puts them back.' },
      { name: 'Plugins', text: 'Add sign-in providers and other extras from the proxy’s plugin store.' },
      { name: 'Custom settings', text: 'Your own proxy configuration, kept apart from Spillway’s.' },
      { name: 'Supervision', text: 'Starts with the app, restarts after a crash, and keeps running through app updates.' },
      { name: 'Logs and lockouts', text: 'Read the proxy’s output, record full requests for debugging, and unlock an outside tool.' },
    ],
    plates: [{ name: 'proxy', caption: 'Proxy: endpoint, client key and connected clients' }],
  },
  {
    id: 'devices', nav: 'Devices', hang: 'left',
    title: 'Check it from anywhere',
    lede: 'Your quota on your wrist, in your pocket, and on every machine you run.',
    art: { name: 'gauges', title: 'Ripples', text: 'The Apple Watch gauge: weekly quota outside, 5-hour inside.' },
    features: [
      { name: 'iPhone', text: 'Quota, graphs and activity. Pair by QR code, with several desktops if you like.' },
      { name: 'Live Activity', text: 'Quota on the Lock Screen and in the Dynamic Island.' },
      { name: 'Apple Watch', text: 'An app and a watch face complication for each provider.' },
      { name: 'Linked Spillways', text: 'Control every computer’s Spillway from any of them, over Tailscale or your local network.' },
      { name: 'Any browser', text: 'Turn on remote control on a desktop, then open its Spillway in a browser with a sign-in link.' },
      { name: 'Headless Linux', text: 'Run it on a server without a desktop, and use it from a browser.' },
    ],
    plates: [{ name: 'phone', caption: 'iPhone: quota by provider' }],
  },
  {
    id: 'data', nav: 'Data', hang: 'right',
    title: 'Your history stays yours',
    lede: 'Everything is stored on your computer. Activity records prompts and replies only if you ask.',
    art: { name: 'cipher', title: 'At rest', text: 'A page of text, and the same page as it is stored.' },
    features: [
      { name: 'Encrypted history', text: 'The request database is encrypted on disk.' },
      { name: 'Failed requests', text: 'The proxy logs these in full, prompts included, so you can see what went wrong. The files stay in its folder.' },
      { name: 'Masked emails', text: 'Hides account names in the window, tray and notifications.' },
      { name: 'Retention', text: 'Keep requests for 35 days by default, up to a year. Recorded text has its own limit and budget.' },
      { name: 'ClickHouse', text: 'Send history to a server you run, and read it back in Activity.' },
      { name: 'Export and move', text: 'Save exchanges as JSON Lines, merge history between computers, or change drives.' },
    ],
    plates: [],
  },
  {
    id: 'desktop', nav: 'Desktop', hang: 'wide',
    title: 'At home in the tray',
    lede: 'Runs quietly on Windows, macOS and Linux.',
    art: { name: 'pigments', title: 'Color fields', text: 'One panel for each theme, painted in its own colors.' },
    features: [
      { name: 'Themes', text: 'Nord, Dracula, Catppuccin, Solarized and more, dark and light. Or follow the system.' },
      { name: 'Tray icons', text: 'Show any limit as a number, in the shape and colors you choose.' },
      { name: 'Notifications', text: 'Limit reached, limit reset, account switched, proxy crashed. Three styles, or your system’s own.' },
      { name: 'Updates', text: 'Stable or nightly. Signed, and installed when you say, or on a schedule.' },
      { name: 'Startup', text: 'Launch at login, start minimized, close to the tray.' },
    ],
    plates: [],
  },
];

/** The order matters: each step needs the one before it. */
export const STEPS: Feature[] = [
  { name: 'Add your accounts', text: 'Providers, then Add account. Sign in through the browser.' },
  { name: 'Connect your tools', text: 'Proxy, then Apply for Claude Code and Codex. Restart them, and sign Codex in to an account you added.' },
  { name: 'Work as usual', text: 'Requests spread across your accounts. The Dashboard shows what is left.' },
];

export const PLATFORMS: Feature[] = [
  { name: 'Windows', text: 'x64 installer' },
  { name: 'macOS', text: 'Apple silicon and Intel. Self-signed, so Gatekeeper blocks a downloaded copy; build it on your Mac.' },
  { name: 'Linux', text: 'x64 AppImage' },
  { name: 'Linux server', text: 'Headless x64 tarball for Node.js 24' },
  { name: 'iPhone and Watch', text: 'Build with Xcode. Needs iOS 26 and watchOS 26.' },
];
