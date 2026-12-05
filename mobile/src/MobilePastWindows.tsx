import { For, Match, Switch } from 'solid-js';
import type { MobilePastTimelineEntry } from '@shared/mobileCompanion';
import { dateTime, quotaPercent } from '@/lib/format';
import { idleStretchNote, isIdleUntracked, pastWindowCoverage, pastWindowOutcome } from './quotaGraphData';

const FULL = 100;
const NO_USE = 0;

/** Finished windows and idle gaps for one account's primary window, newest first. */
export function MobilePastWindows(props: {
  entries: readonly MobilePastTimelineEntry[];
  windowLabel: string;
  maxGapMs: number;
  color: string;
}) {
  return (
    <div class="mpw-list" style={{ '--pool-color': props.color }}>
      <For
        each={props.entries}
        fallback={
          <p class="secondary mpw-empty">
            No finished {props.windowLabel.toLowerCase()} windows yet. Each one appears here after its reset.
          </p>
        }
      >
        {(entry) => (
          <Switch>
            <Match when={entry.kind === 'window' && entry}>
              {(win) => {
                const note = () => [pastWindowOutcome(win()), ...pastWindowCoverage(win(), props.maxGapMs)].join(' · ');
                return (
                  <div class="mpw-row" classList={{ exhausted: win().exhaustedAt !== null }}>
                    <div class="mpw-top">
                      <span class="mpw-span">{dateTime(win().from)} – {dateTime(win().to)}</span>
                      <strong class="mpw-peak">{quotaPercent(win().peak)}</strong>
                    </div>
                    <div class="mpw-bar" aria-hidden="true">
                      <span class="mpw-fill" style={{ width: `${Math.min(FULL, Math.max(0, win().peak))}%` }} />
                    </div>
                    <p class="mpw-note">{note()}</p>
                  </div>
                );
              }}
            </Match>
            <Match when={entry.kind === 'idle' && entry}>
              {(gap) => (
                <div class="mpw-row idle">
                  <div class="mpw-top">
                    <span class="mpw-span">{dateTime(gap().from)} – {dateTime(gap().to)}</span>
                    <strong class="mpw-peak">{isIdleUntracked(gap(), props.maxGapMs) ? quotaPercent(null) : quotaPercent(NO_USE)}</strong>
                  </div>
                  <div class="mpw-bar" aria-hidden="true" />
                  <p class="mpw-note">{idleStretchNote(gap(), props.maxGapMs)}</p>
                </div>
              )}
            </Match>
          </Switch>
        )}
      </For>
    </div>
  );
}
