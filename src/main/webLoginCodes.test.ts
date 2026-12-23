import { mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { webLoginCode, webLoginUrl } from '@shared/webAccess';
import { clearLoginCodes, issueLoginCode, LOGIN_CODE_TTL_MS, redeemLoginCode } from './webLoginCodes';

let root: string;
let dir: string;
beforeEach(() => { root = mkdtempSync(path.join(os.tmpdir(), 'spillway-codes-')); dir = path.join(root, 'codes'); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function age(ms: number): void {
  const at = (Date.now() - ms) / 1000;
  for (const name of readdirSync(dir)) utimesSync(path.join(dir, name), at, at);
}

it('spends a code once and never stores it readable', () => {
  const code = issueLoginCode(dir);
  expect(readdirSync(dir).join()).not.toContain(code);
  expect(redeemLoginCode(dir, 'unknown', 'sign-in')).toBe(false);
  expect(redeemLoginCode(dir, '../../settings.json', 'sign-in')).toBe(false);
  expect(redeemLoginCode(dir, code, 'sign-in')).toBe(true);
  expect(redeemLoginCode(dir, code, 'sign-in')).toBe(false);
});

it('rejects expired codes and drops them when issuing', () => {
  const code = issueLoginCode(dir);
  age(LOGIN_CODE_TTL_MS + 1000);
  expect(redeemLoginCode(dir, code, 'sign-in')).toBe(false);
  issueLoginCode(dir);
  age(LOGIN_CODE_TTL_MS + 1000);
  issueLoginCode(dir);
  expect(readdirSync(dir)).toHaveLength(1);
});

it('never signs a browser in with a code that only links', () => {
  const code = issueLoginCode(dir, 'link');
  expect(redeemLoginCode(dir, code, 'sign-in')).toBe(false);
  expect(redeemLoginCode(dir, issueLoginCode(dir, 'link'), 'link')).toBe(true);
  expect(redeemLoginCode(dir, issueLoginCode(dir), 'link')).toBe(true);
});

it('clears every code, and works before any was issued', () => {
  expect(redeemLoginCode(dir, 'x', 'sign-in')).toBe(false);
  const code = issueLoginCode(dir);
  clearLoginCodes(dir);
  expect(redeemLoginCode(dir, code, 'sign-in')).toBe(false);
});

it('carries the code in the fragment', () => {
  const url = webLoginUrl({ url: 'https://host.ts.net' }, 'abc');
  expect(url).toBe('https://host.ts.net/#login=abc');
  expect(webLoginCode(new URL(url).hash)).toBe('abc');
  expect(webLoginCode('#login=')).toBeNull();
  expect(webLoginCode('#other')).toBeNull();
});
