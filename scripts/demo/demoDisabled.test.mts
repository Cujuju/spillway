import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { startDemoProxy } from './server.mts';
import { parseForEdit, readGroups, setKeyEnabled } from '../../src/main/apiProviders.ts';
import { disabledKeyAccounts, generate, usageWindows, userConfigYaml } from './fixtures.mts';

type Payload = { credentials: { id: string; provider: string; disabled: boolean; next_pick: boolean }[] };

it('reports an API key switched off in AI Providers as disabled', () => {
  expect(disabledKeyAccounts(userConfigYaml())).toEqual(new Set());
  const doc = parseForEdit(userConfigYaml());
  const group = readGroups(doc).find((g) => g.family === 'gemini')!;
  setKeyEnabled(doc, 'gemini', group.name, group.keys[0]!.id, false);
  expect(disabledKeyAccounts(doc.toString())).toEqual(new Set(['gemini-apikey-1']));
});

it('keeps answering usage when config.user.yaml is broken', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'spillway-demo-yaml-'));
  const file = path.join(dir, 'config.user.yaml');
  writeFileSync(file, 'api-keys: [');
  const proxy = await startDemoProxy(generate(Date.now()), file);
  try {
    expect((await fetch(`${proxy.endpoint}/v8/management/usage/windows`)).status).toBe(200);
  } finally {
    await proxy.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('moves next pick off a disabled preferred account', () => {
  const data = generate(Date.now());
  const preferred = new Map([['claude', 'a1c3e5']]);
  const pick = (disabled: Set<string>) => (usageWindows(data, preferred, undefined, disabled) as Payload).credentials.filter((c) => c.provider === 'claude' && c.next_pick).map((c) => c.id);
  expect(pick(new Set())).toEqual(['claude-alex@example.com.json']);
  expect(pick(new Set(['claude-alex@example.com.json']))).toEqual(['claude-alex@example.org.json']);
});
