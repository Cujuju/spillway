import { expect, it } from 'vitest';
import { changelog, recommendation, selectCandidate } from './releaseCandidate.mts';

const nightly = {
  tag_name: 'v0.10.0', draft: false, prerelease: true,
  assets: ['linux', 'win32', 'darwin'].map((platform, i) => ({
    name: `update-${platform}.json`, state: 'uploaded', updated_at: `2026-12-21T0${i}:00:00Z`,
  })),
};

it('chooses the highest complete nightly and starts the clock with the final manifest', () => {
  const partial = { ...nightly, tag_name: 'v0.11.0', assets: nightly.assets.slice(1) };
  expect(selectCandidate([{ ...nightly, tag_name: 'v0.9.1' }, nightly, partial], 'v0.9.0')).toEqual({
    tag: nightly.tag_name, ready: Date.parse('2026-12-21T02:00:00Z'), incomplete: ['v0.11.0 missing update-linux.json'],
  });
});

it('never recommends drafts, older versions or unfinished uploads', () => {
  expect(selectCandidate([nightly, { ...nightly, draft: true, tag_name: 'v0.12.0' },
    { ...nightly, tag_name: 'v0.13.0', assets: nightly.assets.map(a => ({ ...a, state: 'starter' })) }],
  'v0.11.0').tag).toBeUndefined();
});

it('holds for missing or failed CI, blockers or less than 48 hours', () => {
  const ci = { status: 'completed', conclusion: 'success', html_url: '' };
  expect(recommendation(48, ci, 0)).toMatch(/^Consider/);
  expect(recommendation(47, ci, 0)).toMatch(/^Hold/);
  expect(recommendation(72, ci, 1)).toMatch(/^Hold/);
  expect(recommendation(72, undefined, 0)).toMatch(/^Hold/);
  expect(recommendation(72, { ...ci, conclusion: 'failure' }, 0)).toMatch(/^Hold/);
});

it('groups scoped and breaking subjects and escapes Markdown', () => {
  const draft = changelog(['fix(ui): text', 'feat!: add <demo>', 'docs: notes']);
  expect(draft).toContain('### Features (1)\n\n- add \\<demo\\>');
  expect(draft).toContain('### Fixes (1)\n\n- text');
  expect(draft).toContain('### Other (1)\n\n- docs: notes');
});
