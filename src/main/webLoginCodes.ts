import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { LOGIN_CODE_TTL_MINUTES } from '@shared/webAccess';

const CODE_BYTES = 32;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
export const LOGIN_CODE_TTL_MS = LOGIN_CODE_TTL_MINUTES * 60_000;

/** A `link` code only links another Spillway; an `any` code can also sign in a browser. */
export type LoginCodeScope = 'any' | 'link';
export type LoginCodeUse = 'sign-in' | 'link';

const codeFile = (dir: string, code: string) => path.join(dir, createHash('sha256').update(code).digest('hex'));

function expired(file: string): boolean {
  return Date.now() - statSync(file).mtimeMs >= LOGIN_CODE_TTL_MS;
}

/**
 * One-time codes, shared by the CLI and the daemon through the private profile.
 * A file's name is its code's hash, its modification time the issue date, its content the scope.
 */
export function issueLoginCode(dir: string, scope: LoginCodeScope = 'any'): string {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    // The daemon may redeem a code between the listing and here.
    try { if (expired(file)) rmSync(file, { force: true }); } catch { /* already gone */ }
  }
  const code = randomBytes(CODE_BYTES).toString('base64url');
  writeFileSync(codeFile(dir, code), scope, { mode: PRIVATE_FILE_MODE, flag: 'wx' });
  return code;
}

/** Whether the code was valid for `use`. Deleting its file is what spends it, so only one caller can succeed. */
export function redeemLoginCode(dir: string, code: string, use: LoginCodeUse): boolean {
  const file = codeFile(dir, code);
  try {
    const valid = !expired(file) && (use === 'link' || readFileSync(file, 'utf8') !== 'link');
    unlinkSync(file);
    return valid;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function clearLoginCodes(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}
