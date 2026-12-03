import { app, crashReporter } from 'electron';

/** Switch the demo and smoke runs pass: a folder for local native crash dumps. */
export const CRASH_DUMPS_SWITCH = 'crash-dumps';

/** Keeps native crash dumps locally, never uploaded, for unpackaged runs that ask for them. */
export function startCrashDumps(): void {
  const dir = app.commandLine.getSwitchValue(CRASH_DUMPS_SWITCH);
  if (app.isPackaged || !dir) return;
  app.setPath('crashDumps', dir);
  crashReporter.start({ uploadToServer: false });
}
