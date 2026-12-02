import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, expect, it } from 'vitest';
import { loadSplashTheme, readSplashThemeChoice } from './splashTheme';

const dir = mkdtempSync(path.join(tmpdir(), 'spillway-splash-theme-'));
const settingsFile = path.join(dir, 'settings.json');

afterEach(() => rmSync(settingsFile, { force: true }));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('falls back to system theme when settings.json is absent or unreadable', () => {
  expect(readSplashThemeChoice(dir)).toBe('system');
  expect(loadSplashTheme(dir, true).scheme).toBe('dark');
  expect(loadSplashTheme(dir, false).scheme).toBe('light');

  writeFileSync(settingsFile, '{bad json', 'utf8');
  expect(readSplashThemeChoice(dir)).toBe('system');
  expect(loadSplashTheme(dir, false).scheme).toBe('light');
});

it('reads the saved theme palette from settings.json', () => {
  writeFileSync(settingsFile, JSON.stringify({ general: { theme: 'latte' } }), 'utf8');
  const latte = loadSplashTheme(dir, true);
  expect(latte.scheme).toBe('light');
  expect(latte.vars['--bg']).toBe('#e6e9ef');
  expect(latte.vars['--accent']).toBe('#8839ef');

  writeFileSync(settingsFile, JSON.stringify({ general: { theme: 'oled' } }), 'utf8');
  const oled = loadSplashTheme(dir, false);
  expect(oled.scheme).toBe('dark');
  expect(oled.vars['--bg']).toBe('#000000');
});
