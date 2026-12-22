import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const CODE_BYTES = 32;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
export const LOGIN_CODE_TTL_MINUTES = 10;
/** Long enough to carry the URL from an SSH session to a browser. */
export const LOGIN_CODE_TTL_MS = LOGIN_CODE_TTL_MINUTES * 60_000;

const codeFile = (dir: string, code: string) => path.join(dir, createHash('sha256').update(code).digest('hex'));

function expired(file: string): boolean {
  return Date.now() - statSync(file).mtimeMs >= LOGIN_CODE_TTL_MS;
}

/**
 * One-time sign-in codes, shared by the CLI and the running daemon through the private profile.
 * Each file is named by its code's hash and dated by its modification time.
 */
export function issueLoginCode(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    // The daemon may redeem a code between the listing and here.
    try { if (expired(file)) rmSync(file, { force: true }); } catch { /* already gone */ }
  }
  const code = randomBytes(CODE_BYTES).toString('base64url');
  writeFileSync(codeFile(dir, code), '', { mode: PRIVATE_FILE_MODE, flag: 'wx' });
  return code;
}

/** Whether the code was valid. Deleting its file is what spends it, so only one caller can succeed. */
export function redeemLoginCode(dir: string, code: string): boolean {
  const file = codeFile(dir, code);
  try {
    const valid = !expired(file);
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
