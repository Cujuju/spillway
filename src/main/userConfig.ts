import type { Document } from 'yaml';
import { parseForEdit } from './apiProviders';
import { ensureUserConfigFile, readUserConfig, writeUserConfig } from './proxyLaunch';
import { proxy } from './proxySupervisor';

/** Throws when config.user.yaml can't be edited, before a caller changes the proxy. */
export function checkUserConfig(): void {
  parseForEdit(readUserConfig());
}

/** Edits config.user.yaml with comments intact and applies it to a running proxy; returns the file after. */
export async function editUserConfig(edit: (doc: Document) => void): Promise<Document> {
  // A new file starts from the template, so its explanatory header is kept.
  ensureUserConfigFile();
  const doc = parseForEdit(readUserConfig());
  edit(doc);
  writeUserConfig(doc.toString());
  if (!proxy.isRunning()) return doc;
  await proxy.applyConfig();
  // Another save can land while the apply retries.
  return parseForEdit(readUserConfig());
}
