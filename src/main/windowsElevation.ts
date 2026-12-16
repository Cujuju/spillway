import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
/** Windows ERROR_CANCELLED: the user declined the UAC prompt. */
const WIN_CANCELLED = 1223;
export const ELEVATION_DECLINED = 'Administrator approval was declined; nothing changed.';

export const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** Runs `inner` elevated via UAC and exits with its code; a declined prompt exits WIN_CANCELLED. */
export function windowsLauncher(inner: string): string {
  const encoded = Buffer.from(inner, 'utf16le').toString('base64');
  return [
    'try {',
    `  $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encoded}'`,
    '  exit $p.ExitCode',
    '} catch {',
    '  $e = $_.Exception',
    '  while ($e -and -not ($e -is [System.ComponentModel.Win32Exception])) { $e = $e.InnerException }',
    `  if ($e -and $e.NativeErrorCode -eq ${WIN_CANCELLED}) { exit ${WIN_CANCELLED} }`,
    '  throw',
    '}',
  ].join('\n');
}

export async function runWindowsElevated(script: string): Promise<void> {
  try {
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsLauncher(script)], { windowsHide: true });
  } catch (error) {
    if ((error as { code?: number }).code === WIN_CANCELLED) throw new Error(ELEVATION_DECLINED);
    throw error;
  }
}
