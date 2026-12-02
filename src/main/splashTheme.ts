// Resolves the splash theme directly from the profile's settings.json. Pure erasable TS.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { resolveTheme, SYSTEM_THEME, type Theme, type ThemeScheme } from '../shared/themes.ts';

export interface SplashThemePayload {
  scheme: ThemeScheme;
  vars: Record<string, string>;
}

/** Maps a Spillway palette to the CSS variables read by resources/splash/splash.html. */
export function splashThemePayload(theme: Theme): SplashThemePayload {
  const p = theme.palette;
  return {
    scheme: theme.scheme,
    vars: {
      '--bg': p.background,
      '--surface': p.surface,
      '--sunken': p.sunken,
      '--text': p.text,
      '--muted': p.secondary,
      '--accent': p.accent,
      '--warn': p.amber,
      '--edge': p.border,
    },
  };
}

/** Reads `general.theme` from `profileDir/settings.json`, falling back to the OS scheme. */
export function readSplashThemeChoice(profileDir: string): string {
  try {
    const file = path.join(profileDir, 'settings.json');
    if (!existsSync(file)) return SYSTEM_THEME;
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { general?: { theme?: unknown } };
    return typeof raw?.general?.theme === 'string' ? raw.general.theme : SYSTEM_THEME;
  } catch {
    return SYSTEM_THEME;
  }
}

export function loadSplashTheme(profileDir: string, prefersDark: boolean): SplashThemePayload {
  return splashThemePayload(resolveTheme(readSplashThemeChoice(profileDir), prefersDark));
}
