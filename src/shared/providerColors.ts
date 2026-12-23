/** Provider identity colours; Claude matches Theo's dashboard orange, Codex OpenAI's green. */
const PROVIDER_COLORS = {
  claude: '#d97757',
  codex: '#10a37f',
  antigravity: '#3b82f6',
  kimi: '#0ea5e9',
  devin: '#14b8a6',
  meta: '#3b82f6',
  gemini: '#8b5cf6',
  other: '#94a3b8',
} as const;

/** Colour key for xAI, whose monochrome mark follows the theme's text. */
const TEXT_COLORED = 'xai';
type ProviderColorKey = keyof typeof PROVIDER_COLORS | typeof TEXT_COLORED;

/** CLI and OAuth variants share their provider's brand. */
export const providerBrand = (provider: string) =>
  provider === 'gemini-cli' ? 'gemini' : provider === 'antigravity-cli' ? 'antigravity' : provider;

export function providerColorKey(provider: string): ProviderColorKey {
  const brand = providerBrand(provider);
  return brand === TEXT_COLORED || Object.hasOwn(PROVIDER_COLORS, brand) ? brand as ProviderColorKey : 'other';
}

/** Every provider colour for a theme whose text is `text`. */
export const providerColors = (text: string): Record<ProviderColorKey, string> => ({ ...PROVIDER_COLORS, [TEXT_COLORED]: text });
