/** `pnpm demo [theme]` opens the app on fake data until you quit it; `--screenshots` captures docs/images; `--smoke` (`pnpm smoke`) checks it boots. */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchDemo } from './launch.mts';
import { capture } from './screenshots.mts';
import { smoke } from './smoke.mts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCREENSHOTS_FLAG = '--screenshots';
const SMOKE_FLAG = '--smoke';

const args = process.argv.slice(2);
if (args.includes(SMOKE_FLAG)) {
  console.log(`smoke: ok, opened ${(await smoke()).join(', ')}`);
} else if (args.includes(SCREENSHOTS_FLAG)) {
  for (const file of await capture()) console.log(path.relative(ROOT, file));
} else {
  const app = await launchDemo({
    theme: args.find((a) => !a.startsWith('--')),
    clickhouse: args.includes('--clickhouse'),
    slowClickHouse: args.includes('--slow-clickhouse'),
    mobile: args.includes('--mobile'),
  });
  console.log(`demo: fake proxy at ${app.proxy.endpoint}, ${app.proxy.eventCount} requests`);
  if (app.clickhouse) console.log(`demo: fake ClickHouse at ${app.clickhouse.endpoint}; enter this origin in Settings → Data → ClickHouse`);
  await app.exited;
  await app.close();
}
