import { app } from 'electron';
import path from 'node:path';
import { APP_NAME, IS_DEV_BUILD } from '@shared/app';
import { installElectronRuntime } from './electronRuntime';

// Imported first by index.ts: the data folder must be set before anything reads it.
// `pnpm dev` reads package.json's production name, so the dev build renames itself.
if (IS_DEV_BUILD && app.getName() !== APP_NAME) {
  app.setName(APP_NAME);
  // Honor an explicit --user-data-dir override rather than clobbering it back to the default dev profile.
  if (!app.commandLine.hasSwitch('user-data-dir')) {
    app.setPath('userData', path.join(app.getPath('appData'), APP_NAME));
  }
}

installElectronRuntime();
