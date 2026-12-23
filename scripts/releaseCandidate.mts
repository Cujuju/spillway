import { execFileSync } from 'node:child_process';
import { UPDATE_REPO } from '../src/shared/updateFeed.ts';
import { BUILD_MATRIX, git } from './releaseShared.mts';

interface Release {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: { name: string; state: string; updated_at: string }[];
}
interface Check { conclusion: string | null; status: string; html_url: string }
interface Issue { number: number; title: string; pull_request?: unknown }

const HOUR = 3_600_000;
const repo = `https://github.com/${UPDATE_REPO}`;
const version = /^v\d+\.\d+\.\d+$/;

export function selectCandidate(releases: Release[], stable: string) {
  const newer = releases.filter(r => !r.draft && r.prerelease && version.test(r.tag_name)
    && r.tag_name.localeCompare(stable, 'en', { numeric: true }) > 0)
    .sort((a, b) => b.tag_name.localeCompare(a.tag_name, 'en', { numeric: true }));
  const incomplete: string[] = [];
  for (const release of newer) {
    const manifests = BUILD_MATRIX.map(({ platform }) => `update-${platform}.json`);
    const assets = release.assets.filter(a => a.state === 'uploaded' && manifests.includes(a.name));
    const missing = manifests.filter(name => !assets.some(a => a.name === name));
    if (!missing.length) {
      return { tag: release.tag_name, ready: Math.max(...assets.map(a => Date.parse(a.updated_at))), incomplete };
    }
    incomplete.push(`${release.tag_name} missing ${missing.join(', ')}`);
  }
  return { incomplete };
}

export function recommendation(ageHours: number, check: Check | undefined, blockers: number) {
  if (blockers || check?.conclusion !== 'success') return 'Hold until CI passes and release blockers are resolved.';
  if (ageHours < 48) return 'Hold for 48 hours of testing on this build before promotion.';
  return 'Consider promotion after confirming normal use and an upgrade from stable.';
}

// Keep titles and subjects as plain text in the Markdown summary.
const plain = (s: string) => s.replaceAll(/[\r\n]/g, ' ').replaceAll(/[\\`*_{}[\]()<>!#|~]/g, '\\$&');

export function changelog(subjects: string[]) {
  const groups = { Features: [] as string[], Fixes: [] as string[], Other: [] as string[] };
  for (const subject of subjects) {
    const kind = /^(feat|fix)(?:\([^)]*\))?!?:\s*/.exec(subject);
    const group = kind?.[1] === 'feat' ? groups.Features : kind ? groups.Fixes : groups.Other;
    group.push(`- ${plain(subject.slice(kind?.[0].length ?? 0))}`);
  }
  return Object.entries(groups).filter(([, items]) => items.length)
    .map(([title, items]) => `### ${title} (${items.length})\n\n${items.join('\n')}`).join('\n\n');
}

function api<T>(path: string, paginate = false): T {
  return JSON.parse(execFileSync('gh', ['api', `repos/${UPDATE_REPO}/${path}`, ...(paginate ? ['--paginate', '--slurp'] : [])],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })) as T;
}

function report() {
  const stable = api<Release>('releases/latest').tag_name;
  if (!version.test(stable)) throw new Error('Unexpected stable tag');
  const requested = process.env.CANDIDATE_TAG?.trim();
  if (requested && !version.test(requested)) throw new Error('Use a tag like v0.282.1');
  const releases = requested ? [api<Release>(`releases/tags/${requested}`)] : api<Release[]>('releases?per_page=30');
  const { tag, ready, incomplete } = selectCandidate(releases, stable);
  console.log(`# Release candidate review\n\nStable [${stable}](${repo}/releases/tag/${stable})\n`);
  for (const skipped of incomplete) console.log(`- Skipped ${skipped}`);
  if (!tag) {
    console.log(requested ? `\n**Hold.** ${requested} is not a complete nightly newer than stable.`
      : '\n**Hold.** No complete newer nightly among the last 30 releases.');
    return;
  }
  const sha = git(['rev-parse', `refs/tags/${tag}^{commit}`]);
  git(['merge-base', '--is-ancestor', stable, sha]);
  const [ci] = api<{ workflow_runs: Check[] }>(`actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${sha}&per_page=1`).workflow_runs;
  const blockers = api<Issue[][]>('issues?state=open&labels=release-blocker&per_page=100', true).flat().filter(i => !i.pull_request);
  const age = (Date.now() - ready) / HOUR;
  console.log(`\n## [${tag}](${repo}/releases/tag/${tag}) · [${sha.slice(0, 8)}](${repo}/commit/${sha})\n`);
  console.log(`**${recommendation(age, ci, blockers.length)}**\n`);
  console.log(`- All three platform manifests uploaded · ${Math.floor(age)} hours since the last upload`);
  console.log(`- 48-hour mark · ${new Date(ready + 48 * HOUR).toISOString()}`);
  console.log(`- Main CI · ${ci ? `[${ci.conclusion || ci.status}](${ci.html_url})` : 'unknown'}`);
  console.log(`- [Open release blockers](${repo}/issues?q=is%3Aissue+is%3Aopen+label%3Arelease-blocker) · ${blockers.length}`);
  for (const issue of blockers) console.log(`  - [#${issue.number}](${repo}/issues/${issue.number}) ${plain(issue.title)}`);
  console.log('\nBefore promotion, recheck blockers and verify settings, credentials and history after upgrading.');
  const subjects = git(['log', '--no-merges', '--format=%s', `${stable}..${sha}`]).split('\n').filter(Boolean);
  console.log(`\n## Draft changelog · [${subjects.length} commits](${repo}/compare/${stable}...${tag})\n\n${changelog(subjects)}`);
}

if (import.meta.main) report();
