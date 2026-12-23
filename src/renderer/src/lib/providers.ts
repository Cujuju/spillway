/** OAuth providers the proxy can sign in to (v8 /oauth/auth-url `provider` values). */
export const OAUTH_PROVIDERS = [
  { id: 'claude', label: 'Claude', hint: 'Claude Pro / Max subscription' },
  { id: 'codex', label: 'Codex', hint: 'ChatGPT Plus / Pro subscription' },
  { id: 'antigravity-cli', label: 'Antigravity (CLI)', hint: 'Quota via official agy CLI' },
  { id: 'antigravity', label: 'Antigravity (OAuth)', hint: 'Direct API (requires antigravity.direct-api)' },
  { id: 'xai', label: 'xAI', hint: 'Grok subscription' },
  { id: 'kimi', label: 'Kimi', hint: 'kimi.com account' },
  { id: 'kimi-ai', label: 'Kimi.ai', hint: 'kimi.ai account' },
  { id: 'devin', label: 'Devin', hint: 'Devin account' },
  { id: 'meta', label: 'Muse (Meta)', hint: 'Meta account' },
] as const;

import antigravityUrl from '../assets/providers/antigravity.svg';
import claude from '../assets/providers/claude.svg?raw';
import codex from '../assets/providers/codex.svg?raw';
import devin from '../assets/providers/devin.svg?raw';
import gemini from '../assets/providers/gemini.svg?raw';
import kimi from '../assets/providers/kimi.svg?raw';
import meta from '../assets/providers/meta.svg?raw';
import xai from '../assets/providers/xai.svg?raw';

const KNOWN = new Set(['claude', 'codex', 'antigravity', 'xai', 'kimi', 'devin', 'meta', 'gemini']);

/** Brand marks as inline SVG markup for currentColor logos; kimi.ai shares Kimi's mark. */
const LOGOS: Record<string, string> = { claude, codex, xai, kimi, 'kimi-ai': kimi, devin, meta, gemini };
/** Static multi-colour marks rendered via `<img>` so Chromium caches rasterization instead of live SVG `<filter>` trees. */
const LOGO_URLS: Record<string, string> = { antigravity: antigravityUrl };

/** lobe-icons suffix every gradient/mask id with this (a React useId artifact). */
const LOGO_ID_SUFFIX = '_R_0_';

const brandOf = (provider: string) => provider === 'gemini-cli' ? 'gemini' : provider === 'antigravity-cli' ? 'antigravity' : provider;

/** The provider's logo with ids made unique per instance, or undefined when there is none. */
export function providerLogo(provider: string, instanceId: string): string | undefined {
  return LOGOS[brandOf(provider)]?.replaceAll(LOGO_ID_SUFFIX, instanceId);
}

/** Static image URL for filter-heavy brand marks that do not depend on `currentColor`. */
export function providerLogoUrl(provider: string): string | undefined {
  return LOGO_URLS[brandOf(provider)];
}

/** CSS colour for a provider, from the --provider-* tokens. */
export function providerColor(provider: string): string {
  const brand = brandOf(provider);
  const name = KNOWN.has(brand) ? brand : 'other';
  return getComputedStyle(document.documentElement).getPropertyValue(`--provider-${name}`).trim() || '#94a3b8';
}

export function providerVar(provider: string): string {
  const brand = brandOf(provider);
  return `var(--provider-${KNOWN.has(brand) ? brand : 'other'})`;
}
